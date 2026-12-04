import { BusinessRuleError } from '@/utils/helpers';
import { desc, eq, sql } from 'drizzle-orm';
import { items, stockPeriodBalances, stockPeriodClosings } from '../../../../../db/tenant/schema';
import { getTenantDb, type TenantDb } from '../../../../../utils/tenant-context';
import { roundMoney, roundQty, toNum, weightedAveragePrice } from './shared/numbers';
import { writeAuditLog } from './shared/audit.service';
import type { AuditActor } from './types';

/**
 * Cierre mensual de stock (como el Stock Closing Balance + "stock frozen upto" de ERPNext):
 * guarda el saldo por insumo y área al último día del mes (hora de Lima) y bloquea lo que cambiaría
 * ese mes: procesar compras con fecha de ingreso en el mes cerrado o anular documentos procesados en él.
 */

const TZ = 'America/Lima';

/** Fecha (YYYY-MM-DD, hora de Lima) de un instante */
function limaDate(d: Date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export async function getLastClosedPeriodEnd(db: TenantDb = getTenantDb()): Promise<string | null> {
  const [row] = await db.select({ end: sql<string>`MAX(${stockPeriodClosings.periodEnd})::text` }).from(stockPeriodClosings);
  return row?.end ?? null;
}

/**
 * Lanza error si `date` cae en un mes ya cerrado. `date`: YYYY-MM-DD o un instante (se toma su día en Lima).
 */
export async function assertPeriodOpen(db: TenantDb, date: string | Date | null | undefined, what: string) {
  if (!date) return;
  const day = typeof date === 'string' ? date.slice(0, 10) : limaDate(date);
  const end = await getLastClosedPeriodEnd(db);
  if (end && day <= end) {
    throw new BusinessRuleError(`No se puede ${what}: el periodo hasta el ${end} está cerrado (stock). Reábrelo desde Almacén → Cierres si es necesario.`);
  }
}

export async function listPeriodClosings() {
  const db = getTenantDb();
  return db.select().from(stockPeriodClosings).orderBy(desc(stockPeriodClosings.periodEnd));
}

export async function getPeriodBalances(closingId: number) {
  const db = getTenantDb();
  return db.select().from(stockPeriodBalances).where(eq(stockPeriodBalances.closingId, closingId));
}

/** Cierra un mes ya terminado (YYYY-MM). Los saldos salen del último movimiento de kardex del mes. */
export async function closePeriod(period: string, actor?: AuditActor) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new BusinessRuleError('Periodo inválido: usa el formato AAAA-MM');
  const [y, m] = period.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const periodEnd = `${period}-${String(lastDay).padStart(2, '0')}`;
  if (periodEnd >= limaDate(new Date())) throw new BusinessRuleError('Solo se puede cerrar un mes que ya terminó');

  const db = getTenantDb();
  const lastEnd = await getLastClosedPeriodEnd(db);
  if (lastEnd && periodEnd <= lastEnd) throw new BusinessRuleError(`El periodo ${period} ya está cerrado`);

  return db.transaction(async (tx) => {
    // Último saldo de cada insumo y área hasta el fin del mes en Lima (cada par vive en un solo kardex)
    const balances = await tx.execute<{ branch_id: number; area_id: number; item_id: number; qty: string; avg_price: string }>(sql`
      SELECT DISTINCT ON (item_id, area_id) branch_id, area_id, item_id, current_stock::text AS qty, avg_price::text AS avg_price
      FROM stock_ledger
      WHERE recorded_at < ((${periodEnd}::date + 1)::timestamp AT TIME ZONE ${TZ})
      ORDER BY item_id, area_id, recorded_at DESC, id DESC`);

    const rows = balances.rows
      .map((b) => {
        const qty = roundQty(toNum(b.qty));
        const avg = toNum(b.avg_price);
        return { branchId: b.branch_id, areaId: b.area_id, itemId: b.item_id, qty, avgPrice: avg, value: roundMoney(qty * avg, 2) };
      })
      .filter((r) => r.qty !== 0);
    const totalValue = roundMoney(rows.reduce((s, r) => s + r.value, 0), 2);

    const [closing] = await tx
      .insert(stockPeriodClosings)
      .values({ period, periodEnd, totalValue: String(totalValue), closedBy: actor?.userName })
      .returning();
    for (let i = 0; i < rows.length; i += 500) {
      await tx.insert(stockPeriodBalances).values(rows.slice(i, i + 500).map((r) => ({
        closingId: closing.id,
        branchId: r.branchId,
        areaId: r.areaId,
        itemId: r.itemId,
        qty: String(r.qty),
        avgPrice: String(r.avgPrice),
        value: String(r.value),
      })));
    }

    await writeAuditLog({
      tableName: 'stock_period_closings',
      operation: 'PROCESS',
      recordId: closing.id,
      afterData: { ...closing, balances: rows.length },
      userId: actor?.userId,
      userName: actor?.userName,
      module: 'cierre_stock',
      description: `Cerró el periodo de stock ${period} (${rows.length} saldos, S/ ${totalValue})`,
      ipAddress: actor?.ip,
    }, tx);
    return { ...closing, balances: rows.length };
  });
}

/** Reabre el último periodo cerrado (solo el último, para no dejar huecos) */
export async function reopenLastPeriod(actor?: AuditActor) {
  const db = getTenantDb();
  const [last] = await db.select().from(stockPeriodClosings).orderBy(desc(stockPeriodClosings.periodEnd)).limit(1);
  if (!last) throw new BusinessRuleError('No hay periodos cerrados');
  await db.delete(stockPeriodClosings).where(eq(stockPeriodClosings.id, last.id));
  await writeAuditLog({
    tableName: 'stock_period_closings',
    operation: 'DELETE',
    recordId: last.id,
    beforeData: last,
    userId: actor?.userId,
    userName: actor?.userName,
    module: 'cierre_stock',
    description: `Reabrió el periodo de stock ${last.period}`,
    ipAddress: actor?.ip,
  });
  return last;
}

// ── Recalcular costo promedio ────────────────────────────────────────────────

/** Movimientos que no cambian el costo del insumo (mismo conjunto que INTERNAL_MOVEMENTS en stock-movement) */
const INTERNAL = new Set(['transferencia', 'requerimiento', 'anulacion_transferencia', 'anulacion_requerimiento']);

/**
 * Recalcula `items.avg_price` recorriendo el kardex en orden: corrige costos que quedaron mal por
 * reglas anteriores (p. ej. compras a áreas no centrales que no actualizaban el promedio).
 * `apply=false` solo informa las diferencias.
 */
export async function recalculateAverageCosts(apply: boolean, actor?: AuditActor) {
  const db = getTenantDb();
  const movements = await db.execute<{
    item_id: number; document_type: string | null; entry_qty: string; exit_qty: string; entry_price: string; exit_price: string; exit_value: string;
  }>(sql`
    SELECT item_id, document_type, entry_qty::text, exit_qty::text, entry_price::text, exit_price::text, exit_value::text
    FROM stock_ledger ORDER BY item_id, recorded_at, ledger, id`);

  const state = new Map<number, { stock: number; avg: number }>();
  for (const m of movements.rows) {
    const s = state.get(m.item_id) ?? { stock: 0, avg: 0 };
    const inQty = toNum(m.entry_qty);
    const outQty = toNum(m.exit_qty);
    const type = m.document_type ?? '';
    if (inQty > 0) {
      if (!INTERNAL.has(type)) s.avg = weightedAveragePrice(s.stock, s.avg, inQty, toNum(m.entry_price));
      s.stock = roundQty(s.stock + inQty);
    }
    if (outQty > 0) {
      const price = toNum(m.exit_price) || (outQty ? toNum(m.exit_value) / outQty : 0);
      // Anular un ingreso (compra, producción, ajuste…) deshace su efecto en el promedio
      if (type.startsWith('anulacion_') && !INTERNAL.has(type) && s.stock - outQty > 0) {
        s.avg = roundMoney(Math.max(0, (s.stock * s.avg - outQty * price) / (s.stock - outQty)));
      }
      s.stock = roundQty(s.stock - outQty);
    }
    state.set(m.item_id, s);
  }

  const current = await db.select({ id: items.id, name: items.shortDescription, avgPrice: items.avgPrice }).from(items);
  const changes = current
    .filter((i) => state.has(i.id))
    .map((i) => ({ itemId: i.id, itemName: i.name, before: toNum(i.avgPrice), after: state.get(i.id)!.avg }))
    .filter((c) => Math.abs(c.before - c.after) >= 0.0001);

  if (apply && changes.length) {
    await db.transaction(async (tx) => {
      for (const c of changes) {
        await tx.update(items).set({ avgPrice: String(c.after), updatedAt: new Date() }).where(eq(items.id, c.itemId));
      }
      await writeAuditLog({
        tableName: 'items',
        operation: 'ADJUST',
        recordId: null,
        afterData: { changes },
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'costos',
        description: `Recalculó el costo promedio de ${changes.length} insumo(s) desde el kardex`,
        ipAddress: actor?.ip,
      }, tx);
    });
  }
  return { applied: apply, changes };
}

import { eq, desc, and } from 'drizzle-orm';
import { stockExits, stockExitLines, items } from '../../../../../db/tenant/schema';
import { getTenantDb, type TenantDb } from '../../../../../utils/tenant-context';
import { toNum } from './shared/numbers';
import { writeAuditLog } from './shared/audit.service';
import { lockDocumentStatus } from './shared/doc-lock';
import { assertWholeQuantities } from './shared/whole-units';
import { reverseSourceMovements } from './shared/stock-reversal.service';
import { assertPeriodOpen } from './periods.service';
import { applyStockExit } from './shared/stock-movement.service';
import type { AuditActor } from './types';

async function getExitWithLines(id: number, tx?: TenantDb) {
  const db = tx ?? getTenantDb();
  const [doc] = await db.select().from(stockExits).where(eq(stockExits.id, id));
  if (!doc) return null;
  const lines = await db.select().from(stockExitLines).where(eq(stockExitLines.exitId, id));
  return { ...doc, lines };
}

export async function listStockExits(filters?: { status?: string; areaId?: number; branchId?: number }) {
  const db = getTenantDb();
  const conditions = [];
  if (filters?.status) conditions.push(eq(stockExits.status, filters.status as 'draft' | 'processed' | 'voided'));
  if (filters?.areaId) conditions.push(eq(stockExits.areaId, filters.areaId));
  if (filters?.branchId) conditions.push(eq(stockExits.branchId, filters.branchId));

  const q = db.select().from(stockExits).orderBy(desc(stockExits.createdAt));
  if (conditions.length) return q.where(and(...conditions));
  return q;
}

export async function getStockExitById(id: number) {
  return getExitWithLines(id);
}

export async function createStockExit(
  header: Omit<typeof stockExits.$inferInsert, 'id' | 'status' | 'createdAt' | 'processedAt'>,
  lines: { itemId: number; exitQty: number; costQty?: number; costValue?: number }[],
  actor?: AuditActor
) {
  const db = getTenantDb();
  await assertWholeQuantities(db, lines.map((l) => ({ itemId: l.itemId, qty: l.exitQty })));

  return db.transaction(async (tx) => {
    const [doc] = await tx.insert(stockExits).values({ ...header, status: 'draft' }).returning();

    if (lines.length) {
      await tx.insert(stockExitLines).values(
        lines.map((l) => ({
          exitId: doc.id,
          itemId: l.itemId,
          exitQty: String(l.exitQty),
          costQty: l.costQty != null ? String(l.costQty) : null,
          costValue: l.costValue != null ? String(l.costValue) : null,
        }))
      );
    }

    await writeAuditLog(
      {
        tableName: 'stock_exits',
        operation: 'INSERT',
        recordId: doc.id,
        afterData: doc,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'salidas',
        description: `Creó salida ${header.exitType} — Área ${header.areaId}`,
        ipAddress: actor?.ip,
      },
      tx
    );

    return getExitWithLines(doc.id, tx);
  });
}

export async function voidStockExit(id: number, actor?: AuditActor) {
  const db = getTenantDb();
  const doc = await getExitWithLines(id);
  if (!doc) throw new Error('Salida no encontrada');
  if (doc.status === 'voided') throw new Error('La salida ya está anulada');
  // Procesado: se anula con movimiento inverso en el kardex (antes no se podía)
  const [voided] = await db.transaction(async (tx) => {
    await lockDocumentStatus(tx, 'stock_exits', id, [doc.status], 'La salida');
    if (doc.status === 'processed') {
      await assertPeriodOpen(tx, doc.processedAt, 'anular un documento procesado en un periodo cerrado');
      await reverseSourceMovements(tx, {
        sourceType: 'exit',
        sourceId: id,
        legacy: { documentType: 'salida', documentNumber: `SX-${id}`, processedAt: doc.processedAt ?? null },
        voidDocumentType: 'anulacion_salida',
        voidDocumentNumber: `ANUL-SX-${id}`,
        originDest: `Anulación salida SX-${id}`,
      });
    }
    return tx.update(stockExits).set({ status: 'voided' }).where(eq(stockExits.id, id)).returning();
  });

  await writeAuditLog({
    tableName: 'stock_exits',
    operation: 'VOID',
    recordId: id,
    beforeData: doc,
    afterData: voided,
    userId: actor?.userId,
    userName: actor?.userName,
    module: 'salidas',
    description: `Anuló salida SX-${id}`,
    ipAddress: actor?.ip,
  });

  return voided;
}

export async function processStockExit(id: number, actor?: AuditActor, opts: { expiredFirst?: boolean } = {}) {
  const db = getTenantDb();
  const doc = await getExitWithLines(id);
  if (!doc) throw new Error('Salida no encontrada');
  if (doc.status !== 'draft') throw new Error('La salida ya fue procesada');

  const docNumber = `SX-${id}`;

  return db.transaction(async (tx) => {
    await lockDocumentStatus(tx, 'stock_exits', id, ['draft'], 'La salida');
    for (const line of doc.lines) {
      const qty = toNum(line.exitQty);
      if (qty <= 0) continue;

      const [item] = await tx.select().from(items).where(eq(items.id, line.itemId));

      await applyStockExit(
        {
          branchId: doc.branchId,
          itemId: line.itemId,
          areaId: doc.areaId,
          qty,
          // Valor indicado en la salida o, si no, el costo del área (valorización por área)
          ...(toNum(line.costValue) > 0 ? { unitPrice: toNum(line.costValue) / qty } : { useAreaCost: true }),
          documentType: 'salida',
          expiredFirst: opts.expiredFirst,
          documentNumber: docNumber,
          sourceType: 'exit', sourceId: id,
          originDest: doc.concept ?? doc.exitType,
        },
        tx
      );
    }

    const [processed] = await tx
      .update(stockExits)
      .set({ status: 'processed', processedAt: new Date() })
      .where(eq(stockExits.id, id))
      .returning();

    await writeAuditLog(
      {
        tableName: 'stock_exits',
        operation: 'PROCESS',
        recordId: id,
        beforeData: doc,
        afterData: processed,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'salidas',
        description: `Procesó salida ${doc.exitType} — Área ${doc.areaId}`,
        ipAddress: actor?.ip,
      },
      tx
    );

    return getExitWithLines(id, tx);
  });
}

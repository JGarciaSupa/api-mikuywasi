import { BusinessRuleError } from '@/utils/helpers';
import { eq, and, sql, asc } from 'drizzle-orm';
import { batches, items, storageAreas, stockSnapshot } from '@/db/tenant/schema';
import { createStockExit, processStockExit } from './stock-exits.service';
import type { AuditActor } from './types';
import { getTenantDb } from '@/utils/tenant-context';
import { toNum } from './shared/numbers';

export async function listBatches(filters?: {
  areaId?: number;
  itemId?: number;
  status?: string;
  expiringOnly?: boolean;
}) {
  const db = getTenantDb();
  // Estados al día sin depender de un cron: se recalculan al consultar
  await refreshBatchStatuses();
  const conditions = [];
  if (filters?.areaId) conditions.push(eq(batches.areaId, filters.areaId));
  if (filters?.itemId) conditions.push(eq(batches.itemId, filters.itemId));
  if (filters?.status) {
    conditions.push(eq(batches.status, filters.status as 'active' | 'expiring_soon' | 'expired' | 'depleted' | 'voided'));
  }

  let q = db
    .select({
      batch: batches,
      itemCode: items.code,
      itemDescription: items.shortDescription,
      areaName: storageAreas.name,
    })
    .from(batches)
    .innerJoin(items, eq(batches.itemId, items.id))
    .innerJoin(storageAreas, eq(batches.areaId, storageAreas.id))
    .orderBy(asc(batches.expiryDate));

  if (filters?.expiringOnly) {
    conditions.push(sql`${batches.status} IN ('expiring_soon', 'expired')`);
  }

  if (conditions.length) return q.where(and(...conditions));
  return q;
}

/** Actualiza estados de lotes según fecha de vencimiento (job manual o cron) */
export async function refreshBatchStatuses(alertDays = 3) {
  const db = getTenantDb();
  // Fechas en hora de Lima (con UTC, después de las 19:00 ya era "mañana")
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima' }).format(new Date());
  const alertDate = new Date(`${today}T12:00:00Z`);
  alertDate.setUTCDate(alertDate.getUTCDate() + alertDays);
  const alertStr = alertDate.toISOString().slice(0, 10);

  const all = await db
    .select()
    .from(batches)
    .where(sql`${batches.status} NOT IN ('depleted', 'voided')`);

  const updates = [];
  for (const batch of all) {
    if (toNum(batch.currentQty) <= 0) {
      updates.push({ id: batch.id, status: 'depleted' as const });
      continue;
    }
    if (!batch.expiryDate) continue;
    const expiry = String(batch.expiryDate);
    let status: 'active' | 'expiring_soon' | 'expired' = 'active';
    if (expiry < today) status = 'expired';
    else if (expiry <= alertStr) status = 'expiring_soon';

    if (status !== batch.status) {
      updates.push({ id: batch.id, status });
    }
  }

  for (const u of updates) {
    await db.update(batches).set({ status: u.status }).where(eq(batches.id, u.id));
  }

  return { updated: updates.length };
}

/**
 * Baja de vencidos de un área: crea y procesa una salida "write_off" con lo que queda en los lotes
 * vencidos, consumiendo esos lotes (no los vigentes). Queda en el kardex y en el reporte de mermas.
 */
export async function writeOffExpiredBatches(params: { branchId: number; areaId: number }, actor?: AuditActor) {
  const db = getTenantDb();
  await refreshBatchStatuses();
  const expired = await db
    .select({ itemId: batches.itemId, qty: sql<string>`SUM(${batches.currentQty})::text` })
    .from(batches)
    .where(and(eq(batches.areaId, params.areaId), eq(batches.status, 'expired'), sql`${batches.currentQty} > 0`))
    .groupBy(batches.itemId);
  if (!expired.length) throw new BusinessRuleError('No hay lotes vencidos con saldo en esta área');

  // Nunca más de lo que hay en el área (un lote puede figurar con saldo aunque el área ya no tenga)
  const lines = [];
  for (const e of expired) {
    const [snap] = await db.select({ stock: stockSnapshot.currentStock }).from(stockSnapshot)
      .where(and(eq(stockSnapshot.itemId, e.itemId), eq(stockSnapshot.areaId, params.areaId)));
    const qty = Math.min(toNum(e.qty), Math.max(0, toNum(snap?.stock)));
    if (qty > 0) lines.push({ itemId: e.itemId, exitQty: qty });
  }
  if (!lines.length) throw new BusinessRuleError('Los lotes vencidos ya no tienen stock en el área');

  const exit = await createStockExit(
    { branchId: params.branchId, areaId: params.areaId, exitType: 'write_off', concept: 'Baja de vencidos', reason: 'Lotes vencidos', createdBy: actor?.userName },
    lines,
    actor,
  );
  if (!exit) throw new Error('No se pudo crear la salida');
  return processStockExit(exit.id, actor, { expiredFirst: true });
}

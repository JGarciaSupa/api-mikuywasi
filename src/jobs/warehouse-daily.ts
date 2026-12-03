import { and, eq, gte, sql } from 'drizzle-orm';
import { requisitions, storageAreas, warehouses } from '../db/tenant/schema';
import { forEachTenant } from '../deploy/tenants';
import type { TenantDb } from '../utils/tenant-context';
import { getSetting } from '../core/tenant/services/admin/warehouse/settings.service';
import { getReorderSuggestions, createSuggestedRequisition } from '../core/tenant/services/admin/warehouse/reorder.service';
import { refreshBatchStatuses } from '../core/tenant/services/admin/warehouse/batches.service';

/**
 * Tarea diaria de almacén (como el "auto material request" diario de ERPNext), a partir de las 6:00 de
 * Lima, una vez por día y por instancia:
 * - Recalcula los estados de los lotes (por vencer / vencidos).
 * - En los tenants con `auto_reorder = true`, crea en borrador el requerimiento sugerido de cada área
 *   de cocina/bar bajo su punto de reorden (si ese día aún no se creó uno automático para el área).
 * Se desactiva con WAREHOUSE_DAILY_JOB=false.
 */

const TZ = 'America/Lima';
const AUTO_REFERENCE = 'Reposición automática';
const CHECK_EVERY_MS = 30 * 60 * 1000;
let lastRunDay: string | null = null;
let running = false;

const limaNow = () => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false })
    .formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
};

/** Trabajo del día en el tenant del contexto actual (también usado por las pruebas) */
export async function runWarehouseDailyForTenant(db: TenantDb, day: string, log: (msg: string) => void = console.log) {
    await refreshBatchStatuses();
    if ((await getSetting('auto_reorder', db)) !== 'true') return;

    const suggestions = (await getReorderSuggestions({})).filter((s) => s.action === 'requisition' && s.suggestedQty > 0);
    const byArea = new Map<number, typeof suggestions>();
    for (const s of suggestions) byArea.set(s.areaId, [...(byArea.get(s.areaId) ?? []), s]);

    for (const [areaId, list] of byArea) {
      // Idempotente: un requerimiento automático por área y día
      const [existing] = await db.select({ id: requisitions.id }).from(requisitions).where(and(
        eq(requisitions.areaId, areaId),
        eq(requisitions.reference, AUTO_REFERENCE),
        gte(requisitions.createdAt, sql`(${day}::date)::timestamp AT TIME ZONE ${TZ}`),
      )).limit(1);
      if (existing) continue;
      const [area] = await db.select({ branchId: warehouses.branchId }).from(storageAreas)
        .innerJoin(warehouses, eq(storageAreas.warehouseId, warehouses.id)).where(eq(storageAreas.id, areaId));
      if (!area?.branchId) continue;
      const rq = await createSuggestedRequisition({
        branchId: area.branchId,
        areaId,
        lines: list.map((s) => ({ itemId: s.itemId, qty: s.suggestedQty })),
        createdBy: 'Sistema',
      });
      if (rq?.id) {
        await db.update(requisitions).set({ reference: AUTO_REFERENCE }).where(eq(requisitions.id, rq.id));
        log(`   requerimiento automático RQ-${rq.id} (área ${areaId}, ${list.length} insumo(s))`);
      }
    }
}

export async function runWarehouseDailyJob(log: (msg: string) => void = console.log) {
  const { day } = limaNow();
  await forEachTenant((db) => runWarehouseDailyForTenant(db, day, log), log)
    .catch((e) => log(`[almacén diario] ${e instanceof Error ? e.message : e}`));
}

export function startWarehouseDailyJob() {
  if (process.env.WAREHOUSE_DAILY_JOB === 'false') return;
  const tick = async () => {
    const { day, hour } = limaNow();
    if (running || hour < 6 || lastRunDay === day) return;
    running = true;
    try {
      console.log(`[almacén diario] ${day}: lotes y reposición automática`);
      await runWarehouseDailyJob((m) => console.log(m));
      lastRunDay = day;
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 60_000);
  setInterval(tick, CHECK_EVERY_MS);
}

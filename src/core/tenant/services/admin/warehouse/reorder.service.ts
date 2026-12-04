import { BusinessRuleError } from '@/utils/helpers';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  itemAreaAssignments,
  items,
  measurementUnits,
  purchaseDocumentLines,
  purchaseDocuments,
  requisitionLines,
  requisitions,
  stockSnapshot,
  storageAreas,
  warehouses,
} from '../../../../../db/tenant/schema';
import { getTenantDb } from '../../../../../utils/tenant-context';
import { roundQty, toNum } from './shared/numbers';
import { createRequisition } from './requisitions.service';
import { createPurchaseOrder, lastPurchasePrices, pendingOrderQty } from './purchase-orders.service';
import type { AuditActor } from './types';

/**
 * Reposición por área (como el "reorder level" por almacén de ERPNext):
 * - Punto de reorden: `item_area_assignments.reorder_level` o, si no se definió, `items.min_stock`.
 * - Se compara contra el **proyectado** = stock actual + lo que ya está en camino (requerimientos y
 *   compras en borrador hacia esa área), para no pedir dos veces.
 * - Cantidad sugerida: `reorder_qty` si se definió; si no, lo necesario para llegar al doble del mínimo.
 *   Nunca menos de lo que falta para volver al mínimo.
 * - Área de un almacén central → orden de compra sugerida; otra área → requerimiento al central.
 * - "En camino" también cuenta lo pendiente de órdenes de compra aprobadas.
 */

const CONSUMPTION_DAYS = 30;

export interface ReorderSuggestion {
  itemId: number;
  itemCode: string;
  itemName: string;
  unit: string;
  areaId: number;
  areaName: string;
  isCentral: boolean;
  action: 'purchase' | 'requisition';
  currentStock: number;
  pendingQty: number;
  projectedQty: number;
  reorderLevel: number;
  reorderQty: number | null;
  suggestedQty: number;
  avgDailyUse: number;
  coverageDays: number | null;
}

export async function getReorderSuggestions(filters: { branchId?: number; areaId?: number; onlyBelow?: boolean } = {}) {
  const db = getTenantDb();
  const lu = alias(measurementUnits, 'lu');

  const conds = [eq(itemAreaAssignments.isActive, true)];
  if (filters.areaId) conds.push(eq(itemAreaAssignments.areaId, filters.areaId));
  if (filters.branchId) conds.push(sql`(${warehouses.branchId} = ${filters.branchId} OR ${warehouses.branchId} IS NULL)`);

  const rows = await db
    .select({
      itemId: items.id,
      itemCode: items.code,
      itemName: items.shortDescription,
      unit: lu.code,
      minStock: items.minStock,
      areaId: storageAreas.id,
      areaName: storageAreas.name,
      isCentral: warehouses.isCentral,
      reorderLevel: itemAreaAssignments.reorderLevel,
      reorderQty: itemAreaAssignments.reorderQty,
      currentStock: stockSnapshot.currentStock,
    })
    .from(itemAreaAssignments)
    .innerJoin(items, eq(itemAreaAssignments.itemId, items.id))
    .innerJoin(storageAreas, eq(itemAreaAssignments.areaId, storageAreas.id))
    .innerJoin(warehouses, eq(storageAreas.warehouseId, warehouses.id))
    .leftJoin(lu, eq(items.ledgerUnitId, lu.id))
    .leftJoin(stockSnapshot, and(eq(stockSnapshot.itemId, items.id), eq(stockSnapshot.areaId, storageAreas.id)))
    .where(and(...conds));

  if (!rows.length) return [];
  const areaIds = [...new Set(rows.map((r) => r.areaId))];
  const key = (itemId: number, areaId: number) => `${itemId}:${areaId}`;

  // En camino: requerimientos en borrador del área y compras en borrador hacia el área
  const pending = new Map<string, number>();
  const reqRows = await db
    .select({ itemId: requisitionLines.itemId, areaId: requisitions.areaId, qty: sql<string>`SUM(${requisitionLines.requestedQty})::text` })
    .from(requisitionLines)
    .innerJoin(requisitions, eq(requisitionLines.requisitionId, requisitions.id))
    .where(and(eq(requisitions.status, 'draft'), inArray(requisitions.areaId, areaIds)))
    .groupBy(requisitionLines.itemId, requisitions.areaId);
  const purRows = await db
    .select({ itemId: purchaseDocumentLines.itemId, areaId: purchaseDocuments.areaId, qty: sql<string>`SUM(${purchaseDocumentLines.qty})::text` })
    .from(purchaseDocumentLines)
    .innerJoin(purchaseDocuments, eq(purchaseDocumentLines.documentId, purchaseDocuments.id))
    // Una compra en borrador que recibe una orden ya está contada en lo pendiente de la orden
    .where(and(eq(purchaseDocuments.status, 'draft'), inArray(purchaseDocuments.areaId, areaIds), isNull(purchaseDocuments.purchaseOrderId)))
    .groupBy(purchaseDocumentLines.itemId, purchaseDocuments.areaId);
  const poRows = await pendingOrderQty(db, areaIds);
  for (const r of [...reqRows, ...purRows, ...poRows]) {
    pending.set(key(r.itemId, r.areaId), roundQty((pending.get(key(r.itemId, r.areaId)) ?? 0) + toNum(r.qty)));
  }

  // Consumo de los últimos 30 días: ventas, salidas y producción (sin traslados ni ajustes)
  const since = new Date(Date.now() - CONSUMPTION_DAYS * 86_400_000);
  const useRows = await db.execute<{ item_id: number; area_id: number; qty: string }>(sql`
    SELECT item_id, area_id, SUM(exit_qty - entry_qty)::text AS qty
    FROM stock_ledger
    WHERE recorded_at >= ${since.toISOString()}
      AND area_id IN (${sql.join(areaIds.map((a) => sql`${a}`), sql`, `)})
      AND document_type IN ('descarga_venta', 'reverso_descarga', 'salida', 'anulacion_salida', 'produccion', 'anulacion_produccion')
    GROUP BY item_id, area_id`);
  const use = new Map<string, number>();
  for (const r of useRows.rows) use.set(key(r.item_id, r.area_id), Math.max(0, toNum(r.qty)));

  const out: ReorderSuggestion[] = [];
  for (const r of rows) {
    const reorderLevel = r.reorderLevel != null ? toNum(r.reorderLevel) : toNum(r.minStock);
    const currentStock = toNum(r.currentStock);
    const pendingQty = pending.get(key(r.itemId, r.areaId)) ?? 0;
    const projectedQty = roundQty(currentStock + pendingQty);
    const avgDailyUse = roundQty((use.get(key(r.itemId, r.areaId)) ?? 0) / CONSUMPTION_DAYS);
    const reorderQty = r.reorderQty != null ? toNum(r.reorderQty) : null;
    const below = reorderLevel > 0 && projectedQty <= reorderLevel;

    let suggestedQty = 0;
    if (below) {
      const missing = reorderLevel - projectedQty;
      suggestedQty = reorderQty && reorderQty > 0 ? Math.max(reorderQty, missing) : reorderLevel * 2 - projectedQty;
      suggestedQty = Math.ceil(roundQty(suggestedQty) * 1000) / 1000;
    }
    if (filters.onlyBelow !== false && !below) continue;

    out.push({
      itemId: r.itemId,
      itemCode: r.itemCode,
      itemName: r.itemName,
      unit: r.unit ?? '',
      areaId: r.areaId,
      areaName: r.areaName,
      isCentral: !!r.isCentral,
      action: r.isCentral ? 'purchase' : 'requisition',
      currentStock,
      pendingQty,
      projectedQty,
      reorderLevel,
      reorderQty,
      suggestedQty,
      avgDailyUse,
      coverageDays: avgDailyUse > 0 ? Math.floor(currentStock / avgDailyUse) : null,
    });
  }
  return out.sort((a, b) => a.areaName.localeCompare(b.areaName) || a.itemName.localeCompare(b.itemName));
}

/** Define el punto de reorden y la cantidad a pedir de un insumo en un área (null = usar el mínimo del insumo) */
export async function updateAreaReorder(itemId: number, areaId: number, data: { reorderLevel: number | null; reorderQty: number | null }) {
  const db = getTenantDb();
  const values = {
    reorderLevel: data.reorderLevel != null ? String(data.reorderLevel) : null,
    reorderQty: data.reorderQty != null ? String(data.reorderQty) : null,
  };
  const [row] = await db
    .insert(itemAreaAssignments)
    .values({ itemId, areaId, isActive: true, ...values })
    .onConflictDoUpdate({ target: [itemAreaAssignments.itemId, itemAreaAssignments.areaId], set: values })
    .returning();
  return row;
}

/** Crea el requerimiento al almacén central con lo sugerido de un área (queda en borrador para revisar) */
export async function createSuggestedRequisition(
  params: { branchId: number; areaId: number; lines?: { itemId: number; qty: number }[]; createdBy?: string },
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const [area] = await db
    .select({ isCentral: warehouses.isCentral })
    .from(storageAreas)
    .innerJoin(warehouses, eq(storageAreas.warehouseId, warehouses.id))
    .where(eq(storageAreas.id, params.areaId));
  if (!area) throw new Error('Área de almacén no encontrada');
  if (area.isCentral) throw new BusinessRuleError('El almacén central se repone con compras, no con requerimientos');

  let lines = params.lines?.filter((l) => l.qty > 0);
  if (!lines?.length) {
    const suggestions = await getReorderSuggestions({ areaId: params.areaId });
    lines = suggestions.filter((s) => s.action === 'requisition' && s.suggestedQty > 0).map((s) => ({ itemId: s.itemId, qty: s.suggestedQty }));
  }
  if (!lines.length) throw new BusinessRuleError('No hay insumos bajo el mínimo en esta área');


  return createRequisition(
    { branchId: params.branchId, areaId: params.areaId, reference: 'Reposición sugerida', createdBy: params.createdBy },
    lines.map((l) => ({ itemId: l.itemId, requestedQty: l.qty, servedQty: l.qty })),
    actor,
  );
}

/** Orden de compra sugerida (borrador) para un área central con lo que está bajo su punto de reorden */
export async function createSuggestedPurchaseOrder(
  params: { branchId: number; areaId: number; supplierId: number; lines?: { itemId: number; qty: number; unitPrice?: number }[] },
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const [area] = await db
    .select({ isCentral: warehouses.isCentral })
    .from(storageAreas)
    .innerJoin(warehouses, eq(storageAreas.warehouseId, warehouses.id))
    .where(eq(storageAreas.id, params.areaId));
  if (!area) throw new Error('Área de almacén no encontrada');
  if (!area.isCentral) throw new BusinessRuleError('Las áreas de cocina o bar se reponen con requerimientos al central');

  let lines = params.lines?.filter((l) => l.qty > 0);
  if (!lines?.length) {
    const suggestions = await getReorderSuggestions({ areaId: params.areaId });
    lines = suggestions.filter((s) => s.suggestedQty > 0).map((s) => ({ itemId: s.itemId, qty: s.suggestedQty }));
  }
  if (!lines.length) throw new BusinessRuleError('No hay insumos bajo el mínimo en esta área');
  const prices = await lastPurchasePrices(db, lines.map((l) => l.itemId));
  return createPurchaseOrder({
    branchId: params.branchId,
    supplierId: params.supplierId,
    areaId: params.areaId,
    source: 'reposicion',
    notes: 'Reposición sugerida',
    lines: lines.map((l) => ({ itemId: l.itemId, qty: l.qty, unitPrice: l.unitPrice ?? prices.get(l.itemId) ?? 0 })),
  }, actor);
}

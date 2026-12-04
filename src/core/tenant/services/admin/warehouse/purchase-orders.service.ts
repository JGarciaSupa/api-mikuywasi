import { BusinessRuleError } from '@/utils/helpers';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  items,
  measurementUnits,
  purchaseDocumentLines,
  purchaseDocuments,
  purchaseOrderLines,
  purchaseOrders,
  storageAreas,
  suppliers,
} from '../../../../../db/tenant/schema';
import { getTenantDb, type TenantDb } from '../../../../../utils/tenant-context';
import { roundMoney, roundQty, toNum } from './shared/numbers';
import { writeAuditLog } from './shared/audit.service';
import { assertWholeQuantities } from './shared/whole-units';
import { createPurchaseDocument } from './purchase-documents.service';
import { getSetting } from './settings.service';
import type { AuditActor } from './types';

/**
 * Órdenes de compra (Purchase Order de ERPNext, adaptado):
 *   borrador → aprobada → parcialmente recibida → recibida   (o cerrada / cancelada)
 * Se reciben con documentos de compra (factura, boleta o guía) que nacen de la orden con lo pendiente;
 * el stock entra recién al PROCESAR ese documento. Se admite recibir de más hasta la tolerancia
 * `over_receipt_allowance_pct` (productos al peso).
 */

type Status = 'draft' | 'approved' | 'partially_received' | 'received' | 'closed' | 'cancelled';

export interface PurchaseOrderInput {
  branchId: number;
  supplierId: number;
  areaId: number;
  expectedDate?: string | null;
  currency?: string;
  exchangeRate?: number;
  notes?: string | null;
  source?: string | null;
  lines: { itemId: number; qty: number; unitPrice: number }[];
}

async function getOrder(id: number, db: TenantDb = getTenantDb()) {
  const [order] = await db
    .select({ order: purchaseOrders, supplierName: suppliers.legalName, areaName: storageAreas.name })
    .from(purchaseOrders)
    .innerJoin(suppliers, eq(purchaseOrders.supplierId, suppliers.id))
    .innerJoin(storageAreas, eq(purchaseOrders.areaId, storageAreas.id))
    .where(eq(purchaseOrders.id, id));
  if (!order) return null;
  const lines = await db
    .select({ line: purchaseOrderLines, itemCode: items.code, itemName: items.shortDescription, unit: measurementUnits.code })
    .from(purchaseOrderLines)
    .innerJoin(items, eq(purchaseOrderLines.itemId, items.id))
    .leftJoin(measurementUnits, eq(items.ledgerUnitId, measurementUnits.id))
    .where(eq(purchaseOrderLines.orderId, id));
  return {
    ...order.order,
    code: `OC-${order.order.id}`,
    supplierName: order.supplierName,
    areaName: order.areaName,
    lines: lines.map((l) => ({
      ...l.line,
      itemCode: l.itemCode,
      itemName: l.itemName,
      unit: l.unit ?? '',
      pendingQty: roundQty(Math.max(0, toNum(l.line.qty) - toNum(l.line.receivedQty))),
    })),
  };
}

export const getPurchaseOrderById = (id: number) => getOrder(id);

export async function listPurchaseOrders(filters: { branchId?: number; status?: string } = {}) {
  const db = getTenantDb();
  const conds = [];
  if (filters.branchId) conds.push(eq(purchaseOrders.branchId, filters.branchId));
  if (filters.status) conds.push(eq(purchaseOrders.status, filters.status as Status));
  const rows = await db
    .select({ order: purchaseOrders, supplierName: suppliers.legalName, areaName: storageAreas.name })
    .from(purchaseOrders)
    .innerJoin(suppliers, eq(purchaseOrders.supplierId, suppliers.id))
    .innerJoin(storageAreas, eq(purchaseOrders.areaId, storageAreas.id))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(purchaseOrders.id))
    .limit(200);
  return rows.map((r) => ({ ...r.order, code: `OC-${r.order.id}`, supplierName: r.supplierName, areaName: r.areaName }));
}

export async function createPurchaseOrder(input: PurchaseOrderInput, actor?: AuditActor) {
  const db = getTenantDb();
  const lines = input.lines.filter((l) => l.qty > 0);
  if (!lines.length) throw new BusinessRuleError('La orden de compra debe tener al menos una línea con cantidad');
  await assertWholeQuantities(db, lines.map((l) => ({ itemId: l.itemId, qty: l.qty })));

  const id = await db.transaction(async (tx) => {
    const total = roundMoney(lines.reduce((s, l) => s + l.qty * l.unitPrice, 0), 2);
    const [order] = await tx
      .insert(purchaseOrders)
      .values({
        branchId: input.branchId,
        supplierId: input.supplierId,
        areaId: input.areaId,
        expectedDate: input.expectedDate ?? null,
        currency: input.currency ?? 'PEN',
        exchangeRate: String(input.exchangeRate ?? 1),
        total: String(total),
        notes: input.notes ?? null,
        source: input.source ?? null,
        createdBy: actor?.userName,
      })
      .returning();
    await tx.insert(purchaseOrderLines).values(lines.map((l) => ({
      orderId: order.id,
      itemId: l.itemId,
      qty: String(roundQty(l.qty)),
      unitPrice: String(roundMoney(l.unitPrice)),
    })));
    await writeAuditLog({
      tableName: 'purchase_orders', operation: 'INSERT', recordId: order.id, afterData: order,
      userId: actor?.userId, userName: actor?.userName, module: 'ordenes_compra',
      description: `Creó la orden de compra OC-${order.id}`, ipAddress: actor?.ip,
    }, tx);
    return order.id;
  });
  return getOrder(id);
}

async function setStatus(id: number, from: Status[], to: Status, actor: AuditActor | undefined, label: string) {
  const db = getTenantDb();
  const order = await getOrder(id);
  if (!order) throw new Error('Orden de compra no encontrada');
  if (!from.includes(order.status as Status)) throw new BusinessRuleError(`La orden OC-${id} está ${order.status} y no se puede ${label}`);
  await db.update(purchaseOrders).set({
    status: to,
    ...(to === 'approved' ? { approvedAt: new Date() } : {}),
    ...(to === 'closed' || to === 'cancelled' ? { closedAt: new Date() } : {}),
  }).where(eq(purchaseOrders.id, id));
  await writeAuditLog({
    tableName: 'purchase_orders', operation: to === 'cancelled' ? 'VOID' : 'UPDATE', recordId: id,
    beforeData: { status: order.status }, afterData: { status: to },
    userId: actor?.userId, userName: actor?.userName, module: 'ordenes_compra',
    description: `${label[0].toUpperCase()}${label.slice(1)} la orden de compra OC-${id}`, ipAddress: actor?.ip,
  });
  return getOrder(id);
}

export const approvePurchaseOrder = (id: number, actor?: AuditActor) => setStatus(id, ['draft'], 'approved', actor, 'aprobar');

/** Cancelar: solo sin recepciones. Con recepciones parciales se "cierra" (lo pendiente ya no se espera). */
export async function cancelPurchaseOrder(id: number, actor?: AuditActor) {
  const order = await getOrder(id);
  if (!order) throw new Error('Orden de compra no encontrada');
  const received = order.lines.some((l) => toNum(l.receivedQty) > 0);
  if (received) return setStatus(id, ['partially_received'], 'closed', actor, 'cerrar');
  return setStatus(id, ['draft', 'approved'], 'cancelled', actor, 'cancelar');
}

/**
 * Crea el documento de compra (borrador) que recibe la orden: por defecto con todo lo pendiente;
 * el almacenero corrige las cantidades reales (peso) y lo procesa desde Documentos de compra.
 */
export async function createReceiptFromOrder(
  id: number,
  doc: {
    documentType: 'invoice' | 'receipt' | 'delivery_note';
    series: string;
    sequential: string;
    issueDate: string;
    entryDate?: string;
    lines?: { orderLineId: number; qty: number; unitPrice?: number }[];
  },
  actor?: AuditActor,
) {
  const order = await getOrder(id);
  if (!order) throw new Error('Orden de compra no encontrada');
  if (!['approved', 'partially_received'].includes(order.status)) {
    throw new BusinessRuleError('Solo se reciben órdenes aprobadas o parcialmente recibidas');
  }
  const byLine = new Map(order.lines.map((l) => [l.id, l]));
  const wanted = doc.lines?.length
    ? doc.lines.filter((l) => l.qty > 0).map((l) => {
        const ol = byLine.get(l.orderLineId);
        if (!ol) throw new BusinessRuleError(`La línea ${l.orderLineId} no pertenece a la orden OC-${id}`);
        return { ol, qty: l.qty, unitPrice: l.unitPrice ?? toNum(ol.unitPrice) };
      })
    : order.lines.filter((l) => l.pendingQty > 0).map((ol) => ({ ol, qty: ol.pendingQty, unitPrice: toNum(ol.unitPrice) }));
  if (!wanted.length) throw new BusinessRuleError('No hay cantidades pendientes por recibir');

  const created = await createPurchaseDocument(
    {
      branchId: order.branchId,
      documentType: doc.documentType,
      series: doc.series,
      sequential: doc.sequential,
      supplierId: order.supplierId,
      issueDate: doc.issueDate,
      entryDate: doc.entryDate ?? doc.issueDate,
      areaId: order.areaId,
      currency: order.currency,
      exchangeRate: order.exchangeRate,
      reference: `OC-${id}`,
      purchaseOrderId: id,
      createdBy: actor?.userName,
    } as Parameters<typeof createPurchaseDocument>[0],
    wanted.map((w) => ({
      itemId: w.ol.itemId,
      orderLineId: w.ol.id,
      qty: String(w.qty),
      unitPrice: String(w.unitPrice),
      lineTotal: String(roundMoney(w.qty * w.unitPrice, 2)),
    })) as Parameters<typeof createPurchaseDocument>[1],
    actor,
  );
  return created;
}

/**
 * Al procesar un documento de compra que viene de una orden: suma lo recibido (con tolerancia) y
 * actualiza el estado de la orden. `sign = -1` al anular el documento.
 */
export async function applyReceiptToOrder(tx: TenantDb, purchaseDocumentId: number, sign: 1 | -1) {
  const [doc] = await tx.select().from(purchaseDocuments).where(eq(purchaseDocuments.id, purchaseDocumentId));
  if (!doc?.purchaseOrderId) return;
  const [order] = await tx.select().from(purchaseOrders).where(eq(purchaseOrders.id, doc.purchaseOrderId)).for('update');
  if (!order) return;
  if (sign === 1 && !['approved', 'partially_received'].includes(order.status)) {
    throw new BusinessRuleError(`La orden OC-${order.id} está ${order.status}: no admite más recepciones`);
  }
  const tolerance = Math.max(0, toNum(await getSetting('over_receipt_allowance_pct', tx))) / 100;

  const docLines = await tx.select().from(purchaseDocumentLines).where(eq(purchaseDocumentLines.documentId, purchaseDocumentId));
  const orderLines = await tx.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.orderId, order.id));
  const olById = new Map(orderLines.map((l) => [l.id, l]));

  for (const dl of docLines) {
    if (!dl.orderLineId) continue;
    const ol = olById.get(dl.orderLineId);
    if (!ol) continue;
    const newReceived = roundQty(toNum(ol.receivedQty) + sign * toNum(dl.qty));
    if (sign === 1 && newReceived > toNum(ol.qty) * (1 + tolerance) + 0.0005) {
      const [it] = await tx.select({ name: items.shortDescription }).from(items).where(eq(items.id, ol.itemId));
      throw new BusinessRuleError(
        `"${it?.name ?? `insumo #${ol.itemId}`}": se pidieron ${toNum(ol.qty)} y con esta recepción serían ${newReceived} ` +
        `(tolerancia ${roundMoney(tolerance * 100, 2)}%). Corrige la cantidad o sube la tolerancia en la configuración del almacén.`,
      );
    }
    await tx.update(purchaseOrderLines).set({ receivedQty: String(Math.max(0, newReceived)) }).where(eq(purchaseOrderLines.id, ol.id));
    ol.receivedQty = String(Math.max(0, newReceived));
  }

  const anyReceived = orderLines.some((l) => toNum(l.receivedQty) > 0);
  const allReceived = orderLines.every((l) => toNum(l.receivedQty) >= toNum(l.qty) - 0.0005);
  let status: Status = order.status as Status;
  if (order.status !== 'closed' && order.status !== 'cancelled') {
    status = allReceived ? 'received' : anyReceived ? 'partially_received' : 'approved';
  }
  if (status !== order.status) await tx.update(purchaseOrders).set({ status }).where(eq(purchaseOrders.id, order.id));
}

/** Pendiente de recibir por insumo y área (órdenes aprobadas o parciales): "en camino" de la reposición */
export async function pendingOrderQty(db: TenantDb, areaIds: number[]) {
  if (!areaIds.length) return [];
  return db
    .select({
      itemId: purchaseOrderLines.itemId,
      areaId: purchaseOrders.areaId,
      qty: sql<string>`SUM(GREATEST(${purchaseOrderLines.qty} - ${purchaseOrderLines.receivedQty}, 0))::text`,
    })
    .from(purchaseOrderLines)
    .innerJoin(purchaseOrders, eq(purchaseOrderLines.orderId, purchaseOrders.id))
    .where(and(inArray(purchaseOrders.status, ['approved', 'partially_received']), inArray(purchaseOrders.areaId, areaIds)))
    .groupBy(purchaseOrderLines.itemId, purchaseOrders.areaId);
}

/** Último precio de compra de cada insumo (para proponer la orden sugerida) */
export async function lastPurchasePrices(db: TenantDb, itemIds: number[]) {
  if (!itemIds.length) return new Map<number, number>();
  const rows = await db.execute<{ item_id: number; price: string }>(sql`
    SELECT DISTINCT ON (item_id) item_id, purchase_price::text AS price
    FROM purchase_price_history
    WHERE item_id IN (${sql.join(itemIds.map((i) => sql`${i}`), sql`, `)})
    ORDER BY item_id, purchase_date DESC, id DESC`);
  return new Map(rows.rows.map((r) => [r.item_id, toNum(r.price)]));
}


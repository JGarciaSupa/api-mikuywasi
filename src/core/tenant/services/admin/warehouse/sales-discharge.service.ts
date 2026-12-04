import { eq, and, desc, ilike, count, sql, isNull, inArray, gte } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  salesDischarge,
  salesDischargeLines,
  orders,
  orderItems,
  recipes,
  recipeLines,
  branchRecipeAreas,
  items,
  products,
  storageAreas,
  measurementUnits,
  mainLedger,
  areaLedger,
} from '../../../../../db/tenant/schema';
import { buildExtrasDischargeLines } from './extras.service';
import { getTenantDb, type TenantDb } from '../../../../../utils/tenant-context';
import { toNum, roundMoney, roundQty } from './shared/numbers';
import { writeAuditLog } from './shared/audit.service';
import { applyStockExit, applyStockEntry, areaAvgCost } from './shared/stock-movement.service';
import { fetchItemWithUnits } from './shared/item-select';
import { toLedgerQty } from './shared/units';
import type { AuditActor } from './types';

async function getDischargeWithLines(id: number) {
  const db = getTenantDb();
  const [doc] = await db.select().from(salesDischarge).where(eq(salesDischarge.id, id));
  if (!doc) return null;
  const lines = await db.select().from(salesDischargeLines).where(eq(salesDischargeLines.dischargeId, id));
  return { ...doc, lines };
}

export async function getSalesDischargeByOrderId(orderId: string) {
  const db = getTenantDb();
  const [doc] = await db.select().from(salesDischarge).where(eq(salesDischarge.orderId, orderId));
  if (!doc) return null;
  return getDischargeWithLines(doc.id);
}

export interface DischargeSkipReason {
  productId: number;
  productName: string;
  reason: string;
}

/** Línea ya descontada de un ítem del pedido (receta congelada al momento de la venta) */
export interface FrozenDischargeLine {
  itemId: number;
  recipeId: number | null;
  areaId: number | null;
  qty: string;
  unit: string | null;
  avgPrice: string;
  lineCost: string;
  orderItemQty: number | null;
}

/**
 * Calcula líneas de descarga a partir de un pedido (cualquier estado activo).
 * `frozen`: líneas ya descontadas por ítem del pedido. Un ítem ya vendido conserva su receta de ese
 * momento (solo se escala si cambia su cantidad); la receta actual se usa solo para ítems nuevos.
 */
export async function buildDischargeFromOrder(
  orderId: string,
  opts: { db?: TenantDb; frozen?: Map<number, FrozenDischargeLine[]> } = {},
) {
  const db = opts.db ?? getTenantDb();
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) throw new Error('Pedido no encontrado');

  const oItems = await db.select().from(orderItems).where(and(eq(orderItems.orderId, orderId), isNull(orderItems.deletedAt)));
  const calculated: {
    itemId: number;
    recipeId: number | null;
    qty: number;
    unit: string;
    avgPrice: number;
    lineCost: number;
    productionAreaId: number;
    orderItemId: number | null;
    orderItemQty: number | null;
  }[] = [];
  const skipped: DischargeSkipReason[] = [];

  for (const oi of oItems) {
    if (!oi.productId) continue;

    const frozen = opts.frozen?.get(oi.id);
    if (frozen?.length && frozen.every((f) => f.orderItemQty && f.orderItemQty > 0 && f.areaId)) {
      const scale = toNum(oi.quantity) / frozen[0].orderItemQty!;
      for (const f of frozen) {
        calculated.push({
          itemId: f.itemId,
          recipeId: f.recipeId,
          qty: roundQty(toNum(f.qty) * scale),
          unit: f.unit ?? '',
          avgPrice: toNum(f.avgPrice),
          lineCost: roundMoney(toNum(f.lineCost) * scale),
          productionAreaId: f.areaId!,
          orderItemId: oi.id,
          orderItemQty: toNum(oi.quantity),
        });
      }
      continue;
    }

    const [recipe] = await db
      .select()
      .from(recipes)
      .where(and(eq(recipes.productId, oi.productId), eq(recipes.isActive, true)))
      .limit(1);

    if (!recipe) {
      skipped.push({
        productId: oi.productId,
        productName: oi.productName,
        reason: 'Sin receta activa configurada',
      });
      continue;
    }

    let [bra] = await db
      .select()
      .from(branchRecipeAreas)
      .where(
        and(
          eq(branchRecipeAreas.productId, oi.productId),
          eq(branchRecipeAreas.branchId, order.branchId)
        )
      )
      .limit(1);

    if (!bra?.areaId) {
      skipped.push({
        productId: oi.productId,
        productName: oi.productName,
        reason: `Sin área de producción configurada para esta sucursal (sucursal #${order.branchId})`,
      });
      continue;
    }

    const lines = await db
      .select()
      .from(recipeLines)
      .where(eq(recipeLines.recipeId, recipe.id));

    const orderQty = toNum(oi.quantity);
    const servings = toNum(recipe.servings) || 1;
    const yieldFactor = (toNum(recipe.yieldPct) || 100) / 100;

    for (const rl of lines) {
      if (rl.isOptional) continue;

      const item = await fetchItemWithUnits(db, rl.itemId);
      if (!item?.recipeDischarge) continue;

      const recipeQty = roundQty((toNum(rl.qty) / servings) * orderQty / yieldFactor);
      const stockQty = toLedgerQty(item, recipeQty, rl.unit);
      const avgPrice = toNum(item.avgPrice);

      calculated.push({
        itemId: rl.itemId,
        recipeId: recipe.id,
        qty: recipeQty,
        unit: rl.unit,
        avgPrice,
        lineCost: roundMoney(stockQty * avgPrice),
        productionAreaId: bra.areaId,
        orderItemId: oi.id,
        orderItemQty: toNum(oi.quantity),
      });
    }

    const extraLines = await buildExtrasDischargeLines(db, oi.id, bra.areaId);
    for (const el of extraLines) {
      calculated.push({ ...el, recipeId: null, productionAreaId: bra.areaId, orderItemId: oi.id, orderItemQty: toNum(oi.quantity) });
    }
  }

  return { order, lines: calculated, skipped };
}

export async function createSalesDischargeFromOrder(orderId: string, areaId?: number | null, actor?: AuditActor) {
  const db = getTenantDb();
  const existing = await getSalesDischargeByOrderId(orderId);
  if (existing) throw new Error('Ya existe una descarga para este pedido');

  const { order, lines, skipped } = await buildDischargeFromOrder(orderId);
  if (!lines.length) throw new Error('No hay ingredientes con receta para descargar');

  const totalCost = roundMoney(lines.reduce((s, l) => s + l.lineCost, 0));

  const docId = await db.transaction(async (tx) => {
    const [doc] = await tx
      .insert(salesDischarge)
      .values({
        orderId,
        branchId: order.branchId,
        areaId: areaId || null,
        status: 'draft',
        totalCost: String(totalCost),
        createdBy: actor?.userName,
      })
      .returning();

    await tx.insert(salesDischargeLines).values(
      lines.map((l) => ({
        dischargeId: doc.id,
        itemId: l.itemId,
        recipeId: l.recipeId,
        areaId: l.productionAreaId,
        qty: String(l.qty),
        unit: l.unit,
        avgPrice: String(l.avgPrice),
        lineCost: String(l.lineCost),
      }))
    );

    return doc.id;
  });

  const discharge = await getDischargeWithLines(docId);
  return { discharge, skipped };
}

export async function processSalesDischarge(id: number, actor?: AuditActor) {
  const db = getTenantDb();
  const doc = await getDischargeWithLines(id);
  if (!doc) throw new Error('Descarga no encontrada');
  if (doc.status !== 'draft') throw new Error('La descarga ya fue procesada');

  const docNumber = `DV-${doc.orderId}`;

  await db.transaction(async (tx) => {
    // Mismo bloqueo por pedido que la descarga automática
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`sales_discharge:${doc.orderId}`}))`);
    for (const line of doc.lines) {
      const recipeQty = toNum(line.qty);
      if (recipeQty <= 0) continue;

      const targetAreaId = line.areaId ?? doc.areaId;
      if (!targetAreaId) {
        const [itemRow] = await tx.select({ name: items.shortDescription }).from(items).where(eq(items.id, line.itemId));
        const itemName = itemRow?.name ?? `insumo #${line.itemId}`;
        throw new Error(`El insumo "${itemName}" no tiene un área de almacenamiento especificada en la descarga.`);
      }

      const lineItem = await fetchItemWithUnits(tx, line.itemId);
      const stockQty = toLedgerQty(lineItem, recipeQty, line.unit);

      await applyStockExit(
        {
          branchId: doc.branchId,
          itemId: line.itemId,
          areaId: targetAreaId,
          qty: stockQty,
          unitPrice: toNum(line.avgPrice),
          documentType: 'descarga_venta',
          documentNumber: docNumber,
          sourceType: 'order', sourceId: doc.orderId,
          allowNegative: true,
          useAreaCost: true,
          originDest: `Pedido ${doc.orderId}`,
        },
        tx
      );
    }

    const [processed] = await tx
      .update(salesDischarge)
      .set({ status: 'processed', processedAt: new Date() })
      .where(eq(salesDischarge.id, id))
      .returning();

    await writeAuditLog(
      {
        tableName: 'sales_discharge',
        operation: 'PROCESS',
        recordId: id,
        beforeData: doc,
        afterData: processed,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'descarga_venta',
        description: `Procesó descarga del pedido ${doc.orderId}`,
        ipAddress: actor?.ip,
      },
      tx
    );
  });

  return getDischargeWithLines(id);
}

// ── Descarga automática de un pedido ─────────────────────────────────────────
//
// Una sola regla para crear, editar, mover, anular ítems y cancelar: la descarga del pedido
// debe quedar igual a lo que el pedido necesita HOY según sus ítems vigentes y recetas.
// Lo ya descontado se lee del kardex (movimientos DV-/DV-ADJ-/DV-VOID- del pedido), así que
// se corrige cualquier diferencia previa y nunca se descuenta dos veces. Una fila de
// sales_discharge por pedido (orderId UNIQUE): se reutiliza en lugar de fallar con "Ya existe".

const dischargeDocNumbers = (orderId: string) => [`DV-${orderId}`, `DV-ADJ-${orderId}`, `DV-VOID-${orderId}`];

/** Cantidad en unidad de kardex de una línea de descarga (misma regla que processSalesDischarge) */
async function lineStockQty(db: TenantDb, itemId: number, recipeQty: number, unit: string) {
  const item = await fetchItemWithUnits(db, itemId);
  return {
    qty: roundQty(toLedgerQty(item, recipeQty, unit)),
    name: item?.shortDescription ?? `insumo #${itemId}`,
  };
}

/** Neto descontado por el pedido, por insumo y área: salidas − reingresos (cantidad y valor) */
async function dischargedByOrder(db: TenantDb, orderId: string, since: Date) {
  const docs = dischargeDocNumbers(orderId);
  const net = new Map<string, { qty: number; value: number }>();
  const add = (rows: { itemId: number; areaId: number; qty: string; value: string }[]) => {
    for (const r of rows) {
      const key = `${r.itemId}:${r.areaId}`;
      const prev = net.get(key) ?? { qty: 0, value: 0 };
      net.set(key, { qty: roundQty(prev.qty + toNum(r.qty)), value: roundMoney(prev.value + toNum(r.value)) });
    }
  };
  add(await db
    .select({
      itemId: mainLedger.itemId,
      areaId: mainLedger.areaId,
      qty: sql<string>`COALESCE(SUM(COALESCE(${mainLedger.exitQty}, 0) - COALESCE(${mainLedger.entryQty}, 0)), 0)::text`,
      value: sql<string>`COALESCE(SUM(COALESCE(${mainLedger.exitValue}, 0) - COALESCE(${mainLedger.entryValue}, 0)), 0)::text`,
    })
    .from(mainLedger)
    .where(and(inArray(mainLedger.documentNumber, docs), gte(mainLedger.recordedAt, since)))
    .groupBy(mainLedger.itemId, mainLedger.areaId));
  add(await db
    .select({
      itemId: areaLedger.itemId,
      areaId: areaLedger.areaId,
      qty: sql<string>`COALESCE(SUM(COALESCE(${areaLedger.exitQty}, 0) - COALESCE(${areaLedger.entryQty}, 0)), 0)::text`,
      value: sql<string>`COALESCE(SUM(COALESCE(${areaLedger.exitValue}, 0) - COALESCE(${areaLedger.entryValue}, 0)), 0)::text`,
    })
    .from(areaLedger)
    .where(and(inArray(areaLedger.documentNumber, docs), gte(areaLedger.recordedAt, since)))
    .groupBy(areaLedger.itemId, areaLedger.areaId));
  return net;
}

export interface OrderDischargeSyncResult {
  discharge: Awaited<ReturnType<typeof getDischargeWithLines>> | null;
  skipped: DischargeSkipReason[];
  /** Insumos que quedaron en negativo (la venta se descuenta igual) */
  warnings: string[];
}

/**
 * Deja la descarga del pedido igual a lo que necesita hoy (`empty`: cancelación → todo se repone).
 * Transaccional y serializada por pedido (advisory lock); el stock se bloquea por fila en
 * applyStockExit/applyStockEntry.
 */
export async function syncOrderDischarge(
  orderId: string,
  actor?: AuditActor,
  opts: { empty?: boolean } = {},
): Promise<OrderDischargeSyncResult> {
  const db = getTenantDb();
  const warnings: string[] = [];
  let skipped: DischargeSkipReason[] = [];

  const docId = await db.transaction(async (tx) => {
    // Un pedido a la vez; el pedido y sus ítems se leen DESPUÉS del bloqueo (dos ediciones
    // simultáneas no pueden dejar la descarga con una versión vieja del pedido)
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`sales_discharge:${orderId}`}))`);
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId));
    if (!order) throw new Error('Pedido no encontrado');
    const [existing] = await tx.select().from(salesDischarge).where(eq(salesDischarge.orderId, orderId));

    // Líneas ya descontadas por ítem del pedido: conservan la receta con la que se vendieron
    const frozen = new Map<number, FrozenDischargeLine[]>();
    if (existing) {
      const prevLines = await tx.select().from(salesDischargeLines).where(eq(salesDischargeLines.dischargeId, existing.id));
      for (const l of prevLines) {
        if (l.orderItemId == null) continue;
        frozen.set(l.orderItemId, [...(frozen.get(l.orderItemId) ?? []), l]);
      }
    }

    // Un pedido cancelado nunca queda con stock descontado
    const empty = opts.empty || order.status === 'cancelled';
    const built = empty
      ? { lines: [] as Awaited<ReturnType<typeof buildDischargeFromOrder>>['lines'], skipped: [] as DischargeSkipReason[] }
      : await buildDischargeFromOrder(orderId, { db: tx, frozen });
    skipped = built.skipped;
    // Los movimientos del pedido son posteriores a su creación (margen de un día por relojes)
    const since = new Date(new Date(order.createdAt ?? Date.now()).getTime() - 24 * 60 * 60 * 1000);

    // Lo que el pedido necesita (unidad de kardex) por insumo y área
    const target = new Map<string, { qty: number; unitPrice: number; name: string }>();
    for (const l of built.lines) {
      const { qty, name } = await lineStockQty(tx, l.itemId, toNum(l.qty), l.unit);
      if (qty <= 0) continue;
      const key = `${l.itemId}:${l.productionAreaId}`;
      target.set(key, { qty: roundQty((target.get(key)?.qty ?? 0) + qty), unitPrice: l.avgPrice, name });
    }

    // Sin fila de descarga, el pedido nunca movió stock
    const done = existing ? await dischargedByOrder(tx, orderId, since) : new Map<string, { qty: number; value: number }>();

    let moved = false;
    for (const key of new Set([...target.keys(), ...done.keys()])) {
      const want = target.get(key);
      const have = done.get(key);
      const delta = roundQty((want?.qty ?? 0) - (have?.qty ?? 0));
      if (Math.abs(delta) < 0.001) continue;
      const [itemId, areaId] = key.split(':').map(Number);
      moved = true;

      if (delta > 0) {
        const r = await applyStockExit(
          {
            branchId: order.branchId,
            itemId,
            areaId,
            qty: delta,
            useAreaCost: true,
            documentType: 'descarga_venta',
            documentNumber: `DV-${orderId}`,
            sourceType: 'order',
            sourceId: orderId,
            originDest: `Pedido ${orderId}`,
            allowNegative: true,
          },
          tx
        );
        if (r.negativeStock) warnings.push(`${want?.name ?? `insumo #${itemId}`}: stock insuficiente, el área quedó en ${r.stockAfter}`);
      } else {
        // Se repone al costo con que se descontó
        const haveQty = have?.qty ?? 0;
        const unitPrice = haveQty > 0 ? Math.max(0, roundMoney((have?.value ?? 0) / haveQty)) : want?.unitPrice;
        await applyStockEntry(
          {
            branchId: order.branchId,
            itemId,
            areaId,
            qty: -delta,
            unitPrice,
            documentType: 'reverso_descarga',
            documentNumber: `${empty ? 'DV-VOID' : 'DV-ADJ'}-${orderId}`,
            sourceType: 'order',
            sourceId: orderId,
            originDest: empty ? `Cancelación pedido ${orderId}` : `Pedido ${orderId} — ajuste por edición`,
          },
          tx
        );
      }
    }

    // Costo de cada línea al costo promedio DEL ÁREA de donde sale (igual que el kardex). Un ítem ya
    // vendido conserva el costo con que se descontó (sus líneas congeladas).
    const areaCost = new Map<string, number>();
    for (const l of built.lines) {
      const frozenLine = l.orderItemId != null && frozen.get(l.orderItemId)?.length;
      if (frozenLine) continue;
      const k = `${l.itemId}:${l.productionAreaId}`;
      if (!areaCost.has(k)) areaCost.set(k, await areaAvgCost(tx, l.itemId, l.productionAreaId));
      const avg = areaCost.get(k)!;
      const { qty } = await lineStockQty(tx, l.itemId, toNum(l.qty), l.unit);
      l.avgPrice = avg;
      l.lineCost = roundMoney(qty * avg);
    }
    const totalCost = roundMoney(built.lines.reduce((s, l) => s + l.lineCost, 0));
    const status = built.lines.length ? 'processed' as const : 'voided' as const;
    const lineRows = (dischargeId: number) => built.lines.map((l) => ({
      dischargeId,
      itemId: l.itemId,
      recipeId: l.recipeId,
      areaId: l.productionAreaId,
      qty: String(l.qty),
      unit: l.unit,
      avgPrice: String(l.avgPrice),
      lineCost: String(l.lineCost),
      orderItemId: l.orderItemId,
      orderItemQty: l.orderItemQty,
    }));

    let id: number;
    if (existing) {
      if (!moved && existing.status === status && status === 'voided') return existing.id;
      id = existing.id;
      await tx.delete(salesDischargeLines).where(eq(salesDischargeLines.dischargeId, id));
      await tx
        .update(salesDischarge)
        .set({
          status,
          totalCost: String(totalCost),
          areaId: built.lines[0]?.productionAreaId ?? existing.areaId,
          ...(status === 'processed' && !existing.processedAt ? { processedAt: new Date() } : {}),
        })
        .where(eq(salesDischarge.id, id));
    } else {
      if (!built.lines.length) return null;
      const [doc] = await tx
        .insert(salesDischarge)
        .values({
          orderId,
          branchId: order.branchId,
          areaId: built.lines[0].productionAreaId,
          status: 'processed',
          totalCost: String(totalCost),
          createdBy: actor?.userName,
          processedAt: new Date(),
        })
        .returning();
      id = doc.id;
    }
    if (built.lines.length) await tx.insert(salesDischargeLines).values(lineRows(id));

    if (moved || !existing || existing.status !== status) {
      await writeAuditLog(
        {
          tableName: 'sales_discharge',
          operation: status === 'voided' ? 'VOID' : existing ? 'UPDATE' : 'PROCESS',
          recordId: id,
          userId: actor?.userId,
          userName: actor?.userName,
          module: 'descarga_venta',
          description: status === 'voided'
            ? `Reverso de la descarga del pedido ${orderId}`
            : `${existing ? 'Actualizó' : 'Procesó'} la descarga del pedido ${orderId}`,
          ipAddress: actor?.ip,
        },
        tx
      );
    }
    return id;
  });

  return { discharge: docId ? await getDischargeWithLines(docId) : null, skipped, warnings };
}

/** Hook al crear un pedido — descuenta stock inmediatamente */
export async function autoDischargeOnOrderCreated(orderId: string, actor?: AuditActor) {
  return syncOrderDischarge(orderId, actor);
}

/** Revierte la descarga de un pedido (cancelación): repone el stock y marca voided */
export async function reverseDischargeForOrder(orderId: string, actor?: AuditActor) {
  return syncOrderDischarge(orderId, actor, { empty: true });
}

export async function listSalesDischarges(filters: {
  page?: number;
  limit?: number;
  status?: string;
  orderId?: string;
  branchId?: number;
}) {
  const db = getTenantDb();
  const page = Math.max(1, filters.page ?? 1);
  const lim = Math.min(50, filters.limit ?? 20);
  const offset = (page - 1) * lim;

  const conditions = [];
  if (filters.status) conditions.push(eq(salesDischarge.status, filters.status as any));
  if (filters.orderId) conditions.push(ilike(salesDischarge.orderId, `%${filters.orderId}%`));
  if (filters.branchId) conditions.push(eq(salesDischarge.branchId, filters.branchId));
  const where = conditions.length ? and(...conditions) : undefined;

  const [{ total }] = await db.select({ total: count() }).from(salesDischarge).where(where);

  const rows = await db
    .select({
      id: salesDischarge.id,
      orderId: salesDischarge.orderId,
      // Número visible del pedido (#20260118) y su importe de venta: costo vs precio cobrado
      orderCode: orders.trackingCode,
      orderTotal: orders.total,
      areaId: salesDischarge.areaId,
      areaName: storageAreas.name,
      date: salesDischarge.date,
      status: salesDischarge.status,
      totalCost: salesDischarge.totalCost,
      createdBy: salesDischarge.createdBy,
      createdAt: salesDischarge.createdAt,
      processedAt: salesDischarge.processedAt,
    })
    .from(salesDischarge)
    .leftJoin(storageAreas, eq(salesDischarge.areaId, storageAreas.id))
    .leftJoin(orders, eq(salesDischarge.orderId, orders.id))
    .where(where)
    .orderBy(desc(salesDischarge.createdAt))
    .limit(lim)
    .offset(offset);

  return {
    data: rows,
    pagination: { total, totalPages: Math.ceil(total / lim), currentPage: page, limit: lim },
  };
}

export async function getSalesDischargeDetail(id: number) {
  const db = getTenantDb();
  const [doc] = await db
    .select({
      id: salesDischarge.id,
      orderId: salesDischarge.orderId,
      areaId: salesDischarge.areaId,
      areaName: storageAreas.name,
      date: salesDischarge.date,
      status: salesDischarge.status,
      totalCost: salesDischarge.totalCost,
      createdBy: salesDischarge.createdBy,
      createdAt: salesDischarge.createdAt,
      processedAt: salesDischarge.processedAt,
    })
    .from(salesDischarge)
    .leftJoin(storageAreas, eq(salesDischarge.areaId, storageAreas.id))
    .where(eq(salesDischarge.id, id));

  if (!doc) return null;

  const lu = alias(measurementUnits, 'lu');
  const lines = await db
    .select({
      id: salesDischargeLines.id,
      itemId: salesDischargeLines.itemId,
      itemName: items.shortDescription,
      itemUnit: sql<string>`COALESCE(${lu.code}, '')`.as('item_unit'),
      recipeId: salesDischargeLines.recipeId,
      areaId: salesDischargeLines.areaId,
      areaName: storageAreas.name,
      qty: salesDischargeLines.qty,
      unit: salesDischargeLines.unit,
      avgPrice: salesDischargeLines.avgPrice,
      lineCost: salesDischargeLines.lineCost,
    })
    .from(salesDischargeLines)
    .leftJoin(items, eq(salesDischargeLines.itemId, items.id))
    .leftJoin(lu, eq(items.ledgerUnitId, lu.id))
    .leftJoin(storageAreas, eq(salesDischargeLines.areaId, storageAreas.id))
    .where(eq(salesDischargeLines.dischargeId, id));

  return { ...doc, lines };
}

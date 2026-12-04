import { BusinessRuleError } from '@/utils/helpers';
import { eq, and, asc, desc, or, inArray, sql } from 'drizzle-orm';
import {
  items,
  storageAreas,
  warehouses,
  stockSnapshot,
  mainLedger,
  areaLedger,
  batches,
  itemAreaAssignments,
  purchasePriceHistory,
  purchaseDocuments,
  requisitions,
  stockTransfers,
  stockExits,
  portionings,
  inventoryAdjustments,
} from '../../../../../../db/tenant/schema';
import { getTenantDb, type TenantDb } from '../../../../../../utils/tenant-context';
import { toNum, roundQty, roundMoney, weightedAveragePrice } from './numbers';

export interface MovementContext {
  branchId: number;
  itemId: number;
  areaId: number;
  qty: number;
  unitPrice?: number;
  documentType: string;
  documentNumber: string;
  originDest: string;
  /** Solo descarga por venta: la venta ya ocurrió, así que se descuenta aunque el área quede en negativo */
  allowNegative?: boolean;
  /** Documento de origen (kardex con origen; permite anular con movimiento inverso) */
  sourceType?: string;
  sourceId?: string | number;
  /** Anulación de una compra: sus lotes se cierran aparte, no se consumen por FIFO */
  skipBatches?: boolean;
  /** Anulación de un ingreso: la salida deshace su efecto en el costo promedio */
  revertEntry?: boolean;
  /** Baja de vencidos: consume primero los lotes vencidos (lo normal es FEFO con vencidos al final) */
  expiredFirst?: boolean;
  /** Venta: sale al costo promedio DEL ÁREA (como la valorización por almacén de ERPNext), no al del insumo */
  useAreaCost?: boolean;
}

/** Movimientos internos: mueven stock entre áreas al costo vigente, no cambian el costo del insumo */
const INTERNAL_MOVEMENTS = new Set(['transferencia', 'requerimiento', 'anulacion_transferencia', 'anulacion_requerimiento']);

const sourceCols = (ctx: MovementContext) => ({
  sourceType: ctx.sourceType ?? null,
  sourceId: ctx.sourceId != null ? String(ctx.sourceId) : null,
});

async function getArea(db: TenantDb, areaId: number) {
  const [area] = await db.select().from(storageAreas).where(eq(storageAreas.id, areaId));
  if (!area) throw new Error('Área de almacén no encontrada');
  return area;
}

async function isMainLedgerArea(db: TenantDb, areaId: number): Promise<boolean> {
  // An area belongs to the main ledger if its warehouse is the central warehouse
  const [area] = await db.select().from(storageAreas).where(eq(storageAreas.id, areaId));
  if (!area) return false;
  const [wh] = await db.select().from(warehouses).where(eq(warehouses.id, area.warehouseId));
  return wh?.isCentral ?? false;
}

async function getItem(db: TenantDb, itemId: number) {
  const [item] = await db.select().from(items).where(eq(items.id, itemId));
  if (!item) throw new Error(`Artículo ${itemId} no encontrado`);
  return item;
}

async function getGlobalStock(db: TenantDb, itemId: number): Promise<number> {
  const [row] = await db
    .select({ total: sql<string>`COALESCE(SUM(current_stock)::text, '0')` })
    .from(stockSnapshot)
    .where(eq(stockSnapshot.itemId, itemId));
  return toNum(row?.total);
}

async function upsertStockSnapshot(
  db: TenantDb,
  branchId: number,
  itemId: number,
  areaId: number,
  qtyDelta: number,
  avgPrice: number
) {
  const [existing] = await db
    .select()
    .from(stockSnapshot)
    .where(and(eq(stockSnapshot.itemId, itemId), eq(stockSnapshot.areaId, areaId)));

  const prevStock = toNum(existing?.currentStock);
  const newStock = roundQty(prevStock + qtyDelta);
  const newAvg = avgPrice;
  const totalValue = roundMoney(newStock * newAvg);

  if (existing) {
    await db
      .update(stockSnapshot)
      .set({
        currentStock: String(newStock),
        avgPrice: String(newAvg),
        totalValue: String(totalValue),
        updatedAt: new Date(),
      })
      .where(eq(stockSnapshot.id, existing.id));
  } else {
    await db.insert(stockSnapshot).values({
      branchId,
      itemId,
      areaId,
      currentStock: String(newStock),
      avgPrice: String(newAvg),
      totalValue: String(totalValue),
    });
  }

  return { newStock, newAvg };
}

/**
 * Inventario físico: mientras un ajuste está abierto en el área, solo se permiten las ventas (no se
 * frena el POS) y el propio ajuste. Compras, traslados, salidas, porcionamientos y producción esperan.
 */
const ALLOWED_DURING_COUNT = new Set(['descarga_venta', 'reverso_descarga', 'ajuste_inventario', 'anulacion_ajuste']);

async function assertAreaNotInCount(db: TenantDb, areaId: number, documentType: string) {
  if (ALLOWED_DURING_COUNT.has(documentType)) return;
  const [open] = await db
    .select({ code: inventoryAdjustments.code })
    .from(inventoryAdjustments)
    .where(and(eq(inventoryAdjustments.areaId, areaId), eq(inventoryAdjustments.status, 'open')))
    .limit(1);
  if (open) {
    throw new BusinessRuleError(`El área está en inventario físico (ajuste ${open.code}): ciérralo o anúlalo antes de mover stock en ella`);
  }
}

/**
 * Bloquea el saldo (insumo, área) y el insumo ANTES de leer kardex, saldo o costo: así dos
 * movimientos simultáneos del mismo insumo se ejecutan uno tras otro. Si el saldo aún no existe se
 * crea en cero (sin esto el FOR UPDATE no bloqueaba nada y dos primeras ventas chocaban).
 */
async function lockStock(db: TenantDb, branchId: number, itemId: number, areaId: number) {
  await db.insert(stockSnapshot)
    .values({ branchId, itemId, areaId, currentStock: '0', avgPrice: '0', totalValue: '0' })
    .onConflictDoNothing();
  await db.select({ id: stockSnapshot.id }).from(stockSnapshot)
    .where(and(eq(stockSnapshot.itemId, itemId), eq(stockSnapshot.areaId, areaId))).for('update');
  await db.select({ id: items.id }).from(items).where(eq(items.id, itemId)).for('update');
}

/** Ingreso de stock (compras, requerimientos atendidos, transferencias destino, ajuste positivo) */
export async function applyStockEntry(ctx: MovementContext, tx?: TenantDb) {
  const db = tx ?? getTenantDb();
  const area = await getArea(db, ctx.areaId);
  await assertAreaNotInCount(db, ctx.areaId, ctx.documentType);
  await lockStock(db, ctx.branchId, ctx.itemId, ctx.areaId);
  const item = await getItem(db, ctx.itemId);
  const qty = roundQty(ctx.qty);
  if (qty <= 0) throw new Error('La cantidad de ingreso debe ser mayor a cero');

  const unitPrice = roundMoney(ctx.unitPrice ?? toNum(item.avgPrice));
  const entryValue = roundMoney(qty * unitPrice);

  const globalStock = await getGlobalStock(db, ctx.itemId);
  const globalAvg = toNum(item.avgPrice);
  const newGlobalAvg = weightedAveragePrice(globalStock, globalAvg, qty, unitPrice);

  // Determine warehouse to get warehouseId and isCentral
  const [wh] = await db.select().from(warehouses).where(eq(warehouses.id, area.warehouseId));
  const isCentral = wh?.isCentral ?? false;

  if (isCentral) {
    const [lastMain] = await db
      .select()
      .from(mainLedger)
      .where(and(eq(mainLedger.itemId, ctx.itemId), eq(mainLedger.areaId, ctx.areaId)))
      .orderBy(desc(mainLedger.id))
      .limit(1);

    const prevLedgerStock = toNum(lastMain?.currentStock);
    const ledgerStock = roundQty(prevLedgerStock + qty);
    // Valorización por área: el kardex del central guarda el costo promedio DEL central
    const [snapPre] = await db.select({ stock: stockSnapshot.currentStock, avg: stockSnapshot.avgPrice }).from(stockSnapshot)
      .where(and(eq(stockSnapshot.itemId, ctx.itemId), eq(stockSnapshot.areaId, ctx.areaId)));
    const centralAvg = weightedAveragePrice(toNum(snapPre?.stock), toNum(snapPre?.avg) || globalAvg, qty, unitPrice);

    await db.insert(mainLedger).values({
      // Hora real de escritura (no la de inicio de la transacción): con movimientos simultáneos del
      // mismo insumo, el que esperó su turno queda después en el kardex
      recordedAt: sql`clock_timestamp()`,
      branchId: ctx.branchId,
      warehouseId: area.warehouseId,
      itemId: ctx.itemId,
      areaId: ctx.areaId,
      documentType: ctx.documentType,
      documentNumber: ctx.documentNumber,
      originDest: ctx.originDest,
      entryQty: String(qty),
      exitQty: '0',
      entryPrice: String(unitPrice),
      exitPrice: '0',
      entryValue: String(entryValue),
      exitValue: '0',
      currentStock: String(ledgerStock),
      avgPrice: String(centralAvg),
      ...sourceCols(ctx),
    });

  } else {
    const [lastArea] = await db
      .select()
      .from(areaLedger)
      .where(and(eq(areaLedger.itemId, ctx.itemId), eq(areaLedger.areaId, ctx.areaId)))
      .orderBy(desc(areaLedger.id))
      .limit(1);

    const prevLedgerStock = toNum(lastArea?.currentStock);
    const prevAvg = toNum(lastArea?.avgPrice) || globalAvg;
    const newAreaAvg = weightedAveragePrice(prevLedgerStock, prevAvg, qty, unitPrice);
    const ledgerStock = roundQty(prevLedgerStock + qty);

    await db.insert(areaLedger).values({
      // Hora real de escritura (no la de inicio de la transacción): con movimientos simultáneos del
      // mismo insumo, el que esperó su turno queda después en el kardex
      recordedAt: sql`clock_timestamp()`,
      branchId: ctx.branchId,
      itemId: ctx.itemId,
      areaId: ctx.areaId,
      documentType: ctx.documentType,
      documentNumber: ctx.documentNumber,
      originDest: ctx.originDest,
      entryQty: String(qty),
      exitQty: '0',
      entryPrice: String(unitPrice),
      entryValue: String(entryValue),
      exitValue: '0',
      currentStock: String(ledgerStock),
      avgPrice: String(newAreaAvg),
      ...sourceCols(ctx),
    });
  }

  // Costo promedio del insumo (el que usan recetas y descargas): toda compra o ingreso externo lo
  // actualiza, sea el área central o no (antes solo el central y las compras a cocina no contaban)
  if (!INTERNAL_MOVEMENTS.has(ctx.documentType)) {
    await db
      .update(items)
      .set({ avgPrice: String(newGlobalAvg), updatedAt: new Date() })
      .where(eq(items.id, ctx.itemId));
  }

  const [snapBefore] = await db
    .select()
    .from(stockSnapshot)
    .where(and(eq(stockSnapshot.itemId, ctx.itemId), eq(stockSnapshot.areaId, ctx.areaId)))
    .for('update');

  const snapStock = toNum(snapBefore?.currentStock);
  const snapAvg = toNum(snapBefore?.avgPrice) || globalAvg;
  const finalSnapAvg = weightedAveragePrice(snapStock, snapAvg, qty, unitPrice);

  await upsertStockSnapshot(db, ctx.branchId, ctx.itemId, ctx.areaId, qty, finalSnapAvg);

  await db
    .insert(itemAreaAssignments)
    .values({ itemId: ctx.itemId, areaId: ctx.areaId, isActive: true })
    .onConflictDoNothing();

  // Perecibles: un ingreso que no es compra (reposición de venta, anulación de salida, traslado,
  // producción, porción) también necesita lote, o los lotes dejan de cuadrar con el saldo
  if (item.expiryDays > 0 && !PURCHASE_TYPES.has(ctx.documentType) && ctx.sourceType !== 'purchase') {
    await createReentryBatch(db, ctx.itemId, ctx.areaId, qty, item.expiryDays);
  }

  return { qty, unitPrice, newAvg: isCentral ? newGlobalAvg : finalSnapAvg };
}

/** Salida de stock (requerimientos, transferencias origen, salidas, descarga venta, ajuste negativo) */
export async function applyStockExit(ctx: MovementContext, tx?: TenantDb) {
  const db = tx ?? getTenantDb();
  const area = await getArea(db, ctx.areaId);
  await assertAreaNotInCount(db, ctx.areaId, ctx.documentType);
  await lockStock(db, ctx.branchId, ctx.itemId, ctx.areaId);
  const item = await getItem(db, ctx.itemId);
  const qty = roundQty(ctx.qty);
  if (qty <= 0) throw new Error('La cantidad de salida debe ser mayor a cero');

  // FOR UPDATE: dos ventas simultáneas del mismo insumo y área esperan su turno (dentro de una transacción)
  const [snap] = await db
    .select()
    .from(stockSnapshot)
    .where(and(eq(stockSnapshot.itemId, ctx.itemId), eq(stockSnapshot.areaId, ctx.areaId)))
    .for('update');

  const unitPrice = roundMoney(
    ctx.useAreaCost ? (toNum(snap?.avgPrice) || toNum(item.avgPrice)) : (ctx.unitPrice ?? toNum(item.avgPrice)),
  );
  const exitValue = roundMoney(qty * unitPrice);

  const available = toNum(snap?.currentStock);
  if (available < qty && !ctx.allowNegative) {
    throw new Error(
      `Stock insuficiente en el área. Disponible: ${available}, solicitado: ${qty}`
    );
  }

  const globalAvg = toNum(item.avgPrice);

  // Determine warehouse to get warehouseId and isCentral
  const [wh] = await db.select().from(warehouses).where(eq(warehouses.id, area.warehouseId));
  const isCentral = wh?.isCentral ?? false;

  if (isCentral) {
    const [lastMain] = await db
      .select()
      .from(mainLedger)
      .where(and(eq(mainLedger.itemId, ctx.itemId), eq(mainLedger.areaId, ctx.areaId)))
      .orderBy(desc(mainLedger.id))
      .limit(1);

    const prevLedgerStock = toNum(lastMain?.currentStock);
    const ledgerStock = roundQty(ctx.allowNegative ? prevLedgerStock - qty : Math.max(0, prevLedgerStock - qty));

    await db.insert(mainLedger).values({
      // Hora real de escritura (no la de inicio de la transacción): con movimientos simultáneos del
      // mismo insumo, el que esperó su turno queda después en el kardex
      recordedAt: sql`clock_timestamp()`,
      branchId: ctx.branchId,
      warehouseId: area.warehouseId,
      itemId: ctx.itemId,
      areaId: ctx.areaId,
      documentType: ctx.documentType,
      documentNumber: ctx.documentNumber,
      originDest: ctx.originDest,
      entryQty: '0',
      exitQty: String(qty),
      entryPrice: '0',
      exitPrice: String(unitPrice),
      entryValue: '0',
      exitValue: String(exitValue),
      currentStock: String(ledgerStock),
      avgPrice: String(toNum(snap?.avgPrice) || globalAvg),
      ...sourceCols(ctx),
    });
  } else {
    const [lastArea] = await db
      .select()
      .from(areaLedger)
      .where(and(eq(areaLedger.itemId, ctx.itemId), eq(areaLedger.areaId, ctx.areaId)))
      .orderBy(desc(areaLedger.id))
      .limit(1);

    const prevLedgerStock = toNum(lastArea?.currentStock);
    const ledgerStock = roundQty(ctx.allowNegative ? prevLedgerStock - qty : Math.max(0, prevLedgerStock - qty));
    const areaAvg = toNum(lastArea?.avgPrice) || globalAvg;

    await db.insert(areaLedger).values({
      // Hora real de escritura (no la de inicio de la transacción): con movimientos simultáneos del
      // mismo insumo, el que esperó su turno queda después en el kardex
      recordedAt: sql`clock_timestamp()`,
      branchId: ctx.branchId,
      itemId: ctx.itemId,
      areaId: ctx.areaId,
      documentType: ctx.documentType,
      documentNumber: ctx.documentNumber,
      originDest: ctx.originDest,
      entryQty: '0',
      exitQty: String(qty),
      entryPrice: '0',
      entryValue: '0',
      exitPrice: String(unitPrice),
      exitValue: String(exitValue),
      currentStock: String(ledgerStock),
      avgPrice: String(areaAvg),
      ...sourceCols(ctx),
    });
  }

  // Anular un ingreso deshace su efecto en el costo DEL ÁREA, también si el ingreso fue un traslado o
  // requerimiento (el destino vuelve a su costo). El costo general solo se revierte en ingresos externos.
  let areaAvgAfter = toNum(snap?.avgPrice) || globalAvg;
  if (ctx.revertEntry) {
    const remaining = available - qty;
    if (remaining > 0) {
      areaAvgAfter = roundMoney(Math.max(0, (available * areaAvgAfter - qty * unitPrice) / remaining));
    }
  }
  await upsertStockSnapshot(db, ctx.branchId, ctx.itemId, ctx.areaId, -qty, areaAvgAfter);

  // Anular un ingreso deshace su efecto en el costo promedio del insumo
  if (ctx.revertEntry && !INTERNAL_MOVEMENTS.has(ctx.documentType)) {
    const globalAfter = await getGlobalStock(db, ctx.itemId);
    if (globalAfter > 0) {
      const reverted = roundMoney(Math.max(0, ((globalAfter + qty) * globalAvg - qty * unitPrice) / globalAfter));
      await db.update(items).set({ avgPrice: String(reverted), updatedAt: new Date() }).where(eq(items.id, ctx.itemId));
    }
  }

  // FIFO en lotes si el artículo es perecible
  if (item.expiryDays > 0 && !ctx.skipBatches) {
    await consumeBatchesFefo(db, ctx.itemId, ctx.areaId, qty, ctx.expiredFirst);
  }

  const stockAfter = roundQty(available - qty);
  return { qty, unitPrice, exitValue, stockAfter, negativeStock: stockAfter < 0 };
}

const PURCHASE_TYPES = new Set(['invoice', 'receipt', 'delivery_note']);

/**
 * Lote de un reingreso. Se le da el vencimiento más próximo que tenga hoy el insumo (criterio
 * conservador: lo que vuelve suele ser lo más antiguo); si no hay lotes, hoy + días de vida.
 */
async function createReentryBatch(db: TenantDb, itemId: number, areaId: number, qty: number, expiryDays: number) {
  const [row] = await db
    .select({ expiry: sql<string | null>`MIN(${batches.expiryDate})::text` })
    .from(batches)
    .where(and(eq(batches.itemId, itemId), inArray(batches.status, ['active', 'expiring_soon', 'expired', 'depleted'])));
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima' }).format(new Date());
  const fallback = new Date(`${today}T12:00:00Z`);
  fallback.setUTCDate(fallback.getUTCDate() + expiryDays);
  const expiry = row?.expiry && row.expiry >= today ? row.expiry : fallback.toISOString().slice(0, 10);
  await db.insert(batches).values({
    itemId,
    areaId,
    batchNumber: 'REINGRESO',
    initialQty: String(qty),
    currentQty: String(qty),
    entryDate: today,
    expiryDate: expiry,
    status: 'active',
  });
}

async function consumeBatchesFefo(db: TenantDb, itemId: number, areaId: number, qty: number, expiredFirst = false) {
  let remaining = qty;
  const activeBatches = await db
    .select()
    .from(batches)
    .where(
      and(
        eq(batches.itemId, itemId),
        eq(batches.areaId, areaId),
        inArray(batches.status, ['active', 'expiring_soon', 'expired'])
      )
    )
    // FEFO: primero lo que vence antes (los vencidos al final: se dan de baja con una salida)
    .orderBy(
      expiredFirst
        ? sql`CASE WHEN ${batches.expiryDate} < CURRENT_DATE THEN 0 ELSE 1 END`
        : sql`CASE WHEN ${batches.expiryDate} < CURRENT_DATE THEN 1 ELSE 0 END`,
      sql`${batches.expiryDate} ASC NULLS LAST`,
      asc(batches.entryDate),
    );

  for (const batch of activeBatches) {
    if (remaining <= 0) break;
    const batchQty = toNum(batch.currentQty);
    const consume = Math.min(remaining, batchQty);
    const newQty = roundQty(batchQty - consume);
    remaining = roundQty(remaining - consume);

    await db
      .update(batches)
      .set({
        currentQty: String(newQty),
        status: newQty <= 0 ? 'depleted' : (batch.status ?? 'active'),
      })
      .where(eq(batches.id, batch.id));
  }
}

export async function createBatchFromPurchase(
  db: TenantDb,
  params: {
    itemId: number;
    areaId: number;
    documentId: number;
    qty: number;
    entryDate: string;
    batchNumber?: string | null;
  }
) {
  const item = await getItem(db, params.itemId);
  if (item.expiryDays <= 0) return null;

  const entry = new Date(params.entryDate);
  const expiry = new Date(entry);
  expiry.setDate(expiry.getDate() + item.expiryDays);

  const [batch] = await db
    .insert(batches)
    .values({
      itemId: params.itemId,
      areaId: params.areaId,
      documentId: params.documentId,
      batchNumber: params.batchNumber ?? null,
      initialQty: String(params.qty),
      currentQty: String(params.qty),
      entryDate: params.entryDate,
      expiryDate: expiry.toISOString().slice(0, 10),
      status: 'active',
    })
    .returning();

  return batch;
}

export async function recordPurchasePriceHistory(
  db: TenantDb,
  params: {
    branchId: number;
    itemId: number;
    supplierId: number;
    documentId: number;
    purchasePrice: number;
    qty: number;
    purchaseDate: string;
    currency?: string;
  }
) {
  await db.insert(purchasePriceHistory).values({
    branchId: params.branchId,
    itemId: params.itemId,
    supplierId: params.supplierId,
    documentId: params.documentId,
    purchasePrice: String(params.purchasePrice),
    qty: String(params.qty),
    purchaseDate: params.purchaseDate,
    currency: params.currency ?? 'PEN',
  });
}

export async function assertNoDraftMovements(db: TenantDb, areaId: number) {
  const draft = 'draft' as const;

  const [purchase] = await db
    .select({ id: purchaseDocuments.id })
    .from(purchaseDocuments)
    .where(and(eq(purchaseDocuments.areaId, areaId), eq(purchaseDocuments.status, draft)))
    .limit(1);
  if (purchase) {
    throw new Error('Existen documentos de compra en estado GENERADO para esta área. Procésalos antes del ajuste.');
  }

  const [requisition] = await db
    .select({ id: requisitions.id })
    .from(requisitions)
    .where(and(eq(requisitions.areaId, areaId), eq(requisitions.status, draft)))
    .limit(1);
  if (requisition) {
    throw new Error('Existen requerimientos en estado GENERADO para esta área. Procésalos antes del ajuste.');
  }

  const [transfer] = await db
    .select({ id: stockTransfers.id })
    .from(stockTransfers)
    .where(
      and(
        or(eq(stockTransfers.sourceAreaId, areaId), eq(stockTransfers.targetAreaId, areaId)),
        eq(stockTransfers.status, draft)
      )
    )
    .limit(1);
  if (transfer) {
    throw new Error('Existen transferencias en estado GENERADO para esta área. Procésalos antes del ajuste.');
  }

  const [exit] = await db
    .select({ id: stockExits.id })
    .from(stockExits)
    .where(and(eq(stockExits.areaId, areaId), eq(stockExits.status, draft)))
    .limit(1);
  if (exit) {
    throw new Error('Existen salidas en estado GENERADO para esta área. Procésalos antes del ajuste.');
  }

  const [portioning] = await db
    .select({ id: portionings.id })
    .from(portionings)
    .where(and(eq(portionings.areaId, areaId), eq(portionings.status, draft)))
    .limit(1);
  if (portioning) {
    throw new Error('Existen porcionamientos en estado GENERADO para esta área. Procésalos antes del ajuste.');
  }
}

/** Costo promedio de un insumo en un área (el del saldo del área; si no tiene, el del insumo) */
export async function areaAvgCost(db: TenantDb, itemId: number, areaId: number): Promise<number> {
  const [snap] = await db.select({ avg: stockSnapshot.avgPrice }).from(stockSnapshot)
    .where(and(eq(stockSnapshot.itemId, itemId), eq(stockSnapshot.areaId, areaId)));
  if (toNum(snap?.avg) > 0) return toNum(snap?.avg);
  const [it] = await db.select({ avg: items.avgPrice }).from(items).where(eq(items.id, itemId));
  return toNum(it?.avg);
}

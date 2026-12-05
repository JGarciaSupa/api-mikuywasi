import { eq, and, inArray, sql, isNull } from 'drizzle-orm';
import { orders, orderItems, orderItemExtras, orderSplits, tables, orderPayments, paymentMethods } from '../../../../../db/tenant/schema';

import { getTenantDb } from '../../../../../utils/tenant-context';
import { type TaxSnapshotEntry, prorateTaxSnapshot } from '../../shared/taxes.service';
import { syncOrderDiscountTotals } from './order-discount-clear';
import { recordSplitSaleIncome, reverseSplitSaleIncome, getActiveSessionForUserInBranch } from './cash.service';
import { findPaymentMethodByName } from '../config-local/payment-method.service';
import type { AuditActor } from '../warehouse/types';

// ── Types ──────────────────────────────────────────────────────────────────────

export interface CreateSplitInput {
  orderId: string;
  label: string;
  splitType?: 'by_item' | 'by_amount';
  customConcept?: string;
  amount?: number;
}

export interface AssignItemsInput {
  itemIds: number[];
  splitId: number | null;
}

export interface UpdateSplitPaymentInput {
  paymentStatus: 'unpaid' | 'paid' | 'review_pending';
  paymentMethod?: string;
  paymentMethodId?: number | null;
  retentionPercentage?: number;
  tipAmount?: number;
  payments?: Array<{
    paymentMethodId?: number | null;
    paymentMethod: string;
    amount: number;
    tipAmount?: number;
    retentionPercentage?: number;
    retentionAmount?: number;
    reference?: string;
    receivedAmount?: number;
    changeAmount?: number;
  }>;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

export async function recalcSplitTotals(db: ReturnType<typeof getTenantDb>, splitId: number) {
  const [split] = await db
    .select()
    .from(orderSplits)
    .where(eq(orderSplits.id, splitId));
  if (!split) return;

  if (split.splitType === 'by_amount') {
    const subtotal = Number(split.subtotal ?? split.total ?? 0);
    const retentionPercentage = Number(split.retentionPercentage ?? 0);
    const retentionAmount = (subtotal * retentionPercentage) / 100;
    await db
      .update(orderSplits)
      .set({
        retentionAmount: String(retentionAmount.toFixed(2)),
        total: String(subtotal.toFixed(2)),
        updatedAt: new Date(),
      })
      .where(eq(orderSplits.id, splitId));
    return;
  }

  const items = await db
    .select({ totalPrice: orderItems.totalPrice })
    .from(orderItems)
    .where(and(eq(orderItems.splitId, splitId), isNull(orderItems.deletedAt)));

  const total = items.reduce((s, i) => s + parseFloat(i.totalPrice), 0);
  const retentionPercentage = Number(split.retentionPercentage ?? 0);
  const retentionAmount = (total * retentionPercentage) / 100;

  // La retención no se le cobra al cliente: `total` es siempre el subtotal de la cuenta.
  await db
    .update(orderSplits)
    .set({
      subtotal: String(total.toFixed(2)),
      retentionAmount: String(retentionAmount.toFixed(2)),
      total: String(total.toFixed(2)),
      updatedAt: new Date(),
    })
    .where(eq(orderSplits.id, splitId));
}

async function assertOrderEditable(db: ReturnType<typeof getTenantDb>, orderId: string) {
  const [order] = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId));
  if (!order) throw new Error('Pedido no encontrado');
  if (['cancelled', 'completed'].includes(order.status)) {
    throw new Error('No se pueden modificar cuentas de un pedido cancelado o completado');
  }
}

export interface SplitCompletionItem {
  splitId: number | null;
  isCourtesy?: boolean | null;
  totalPrice?: string | number | null;
}

export interface SplitCompletionSplit {
  splitType?: string | null;
  paymentStatus: string;
  total?: string | number | null;
}

export interface SplitCompletionResult {
  status: 'unpaid' | 'paid' | 'review_pending';
  isFullyPaid: boolean;
  paidTotal: number;
  targetTotal: number;
  remainingAmount: number;
  unassignedBillableCount: number;
}

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Evalúa si las cuentas divididas cubren realmente el 100% del pedido.
 * - En `by_amount`, los ítems quedan con `split_id = null` por diseño: basta que todas
 *   las cuentas estén pagadas y su suma cubra `baseAmount` (tolerancia S/ 0.05).
 * - En `by_item`, además de tener todas las cuentas pagadas, NO deben quedar ítems
 *   facturables sin asignar (`split_id IS NULL && !isCourtesy && totalPrice > 0`) y la
 *   suma pagada debe cubrir el total de ítems facturables.
 */
export function evaluateSplitsCompletion(input: {
  splits: SplitCompletionSplit[];
  items: SplitCompletionItem[];
  baseAmount: number;
}): SplitCompletionResult {
  const { splits, items } = input;
  const baseAmount = Math.max(0, r2(Number(input.baseAmount ?? 0)));

  const unassignedBillableItems = items.filter(
    (i) => i.splitId == null && !i.isCourtesy && Number(i.totalPrice ?? 0) > 0,
  );
  const billableItemsTotal = r2(
    items
      .filter((i) => !i.isCourtesy)
      .reduce((sum, i) => sum + Math.max(0, Number(i.totalPrice ?? 0)), 0),
  );

  if (splits.length === 0) {
    return {
      status: 'unpaid',
      isFullyPaid: false,
      paidTotal: 0,
      targetTotal: baseAmount,
      remainingAmount: baseAmount,
      unassignedBillableCount: unassignedBillableItems.length,
    };
  }

  const paidTotal = r2(
    splits
      .filter((s) => s.paymentStatus === 'paid')
      .reduce((sum, s) => sum + Math.max(0, Number(s.total ?? 0)), 0),
  );
  const everySplitPaid = splits.every((s) => s.paymentStatus === 'paid');
  const somePaid = splits.some((s) => s.paymentStatus === 'paid');
  const hasAmountSplits = splits.some((s) => s.splitType === 'by_amount');

  const targetTotal = hasAmountSplits
    ? baseAmount
    : (billableItemsTotal > 0 ? billableItemsTotal : baseAmount);
  const coversTotal = targetTotal <= 0 ? everySplitPaid : paidTotal + 0.05 >= targetTotal;
  const isFullyPaid = hasAmountSplits
    ? everySplitPaid && coversTotal
    : everySplitPaid && unassignedBillableItems.length === 0 && coversTotal;

  const status: 'unpaid' | 'paid' | 'review_pending' = isFullyPaid
    ? 'paid'
    : somePaid
      ? 'review_pending'
      : 'unpaid';

  return {
    status,
    isFullyPaid,
    paidTotal,
    targetTotal,
    remainingAmount: Math.max(0, r2(targetTotal - paidTotal)),
    unassignedBillableCount: unassignedBillableItems.length,
  };
}

// ── Create split ───────────────────────────────────────────────────────────────

export async function createSplit(input: CreateSplitInput) {
  const db = getTenantDb();
  await assertOrderEditable(db, input.orderId);

  const splitType = input.splitType ?? 'by_item';
  const existingSplits = await db
    .select({ splitType: orderSplits.splitType, total: orderSplits.total })
    .from(orderSplits)
    .where(eq(orderSplits.orderId, input.orderId));

  if (existingSplits.some((s) => (s.splitType ?? 'by_item') !== splitType)) {
    throw new Error('No se pueden mezclar cuentas por monto y cuentas por productos en el mismo pedido');
  }

  if (splitType === 'by_amount') {
    const amountNum = Number(input.amount ?? 0);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      throw new Error('El monto de la cuenta debe ser mayor a S/ 0.00');
    }
    const [order] = await db
      .select({ subtotal: orders.subtotal, deliveryFee: orders.deliveryFee })
      .from(orders)
      .where(eq(orders.id, input.orderId));
    const baseTotal = r2(Number(order?.subtotal ?? 0) + Number(order?.deliveryFee ?? 0));
    const existingSum = r2(existingSplits.reduce((sum, s) => sum + Number(s.total ?? 0), 0));
    if (existingSum + amountNum > baseTotal + 0.05) {
      throw new Error(
        `El monto ingresado (S/ ${amountNum.toFixed(2)}) excede el saldo disponible del pedido (S/ ${Math.max(0, r2(baseTotal - existingSum)).toFixed(2)})`,
      );
    }
  }

  const customConcept = input.customConcept?.trim() || 'Por consumo de alimentos y bebidas';
  const subtotal = input.amount ? Number(input.amount).toFixed(2) : '0.00';

  const [split] = await db
    .insert(orderSplits)
    .values({
      orderId: input.orderId,
      label: input.label.trim() || 'Cuenta',
      splitType,
      customConcept,
      subtotal,
      total: subtotal,
    })
    .returning();

  await syncOrderPaymentStatus(db, input.orderId);
  return split;
}

// Crear cuentas divididas en partes iguales (÷N) con cálculo y redondeo exacto al céntimo
export async function createEqualSplits(orderId: string, partsCount: number) {
  const db = getTenantDb();
  await assertOrderEditable(db, orderId);

  if (partsCount < 2 || partsCount > 20) {
    throw new Error('El número de partes debe ser entre 2 y 20');
  }

  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) throw new Error('Pedido no encontrado');

  const baseTotal = Number(order.subtotal ?? 0) + Number(order.deliveryFee ?? 0);
  if (baseTotal <= 0) {
    throw new Error('El pedido no tiene un monto válido para dividir');
  }

  const existingSplits = await db.select().from(orderSplits).where(eq(orderSplits.orderId, orderId));
  if (existingSplits.some((s) => s.paymentStatus === 'paid')) {
    throw new Error('No se pueden regenerar cuentas porque ya existen pagos registrados');
  }

  // Desasignar ítems y borrar cuentas previas
  await db.update(orderItems).set({ splitId: null }).where(eq(orderItems.orderId, orderId));
  await db.delete(orderSplits).where(eq(orderSplits.orderId, orderId));

  // Centavos totales para redondeo exacto
  const totalCents = Math.round(baseTotal * 100);
  const baseCents = Math.floor(totalCents / partsCount);
  const remainder = totalCents % partsCount;

  const insertedSplits = [];
  for (let i = 0; i < partsCount; i++) {
    const partCents = baseCents + (i < remainder ? 1 : 0);
    const partAmount = (partCents / 100).toFixed(2);

    const [newSplit] = await db
      .insert(orderSplits)
      .values({
        orderId,
        label: `Comensal ${i + 1}`,
        splitType: 'by_amount',
        customConcept: 'Por consumo de alimentos y bebidas',
        subtotal: partAmount,
        total: partAmount,
      })
      .returning();
    insertedSplits.push(newSplit);
  }

  await syncOrderPaymentStatus(db, orderId);
  return insertedSplits;
}

// Crear cuentas divididas por montos personalizados libres
export async function createCustomAmountSplits(
  orderId: string,
  parts: Array<{ label: string; amount: number; customConcept?: string }>
) {
  const db = getTenantDb();
  await assertOrderEditable(db, orderId);

  if (!Array.isArray(parts) || parts.length < 2) {
    throw new Error('Se requieren al menos 2 cuentas para dividir por monto');
  }

  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) throw new Error('Pedido no encontrado');

  const baseTotal = Number(order.subtotal ?? 0) + Number(order.deliveryFee ?? 0);
  const partsSum = parts.reduce((acc, p) => acc + Number(p.amount || 0), 0);

  if (Math.abs(partsSum - baseTotal) > 0.05) {
    throw new Error(
      `La suma de las cuentas (S/ ${partsSum.toFixed(2)}) no coincide con el total del pedido (S/ ${baseTotal.toFixed(2)})`
    );
  }

  const existingSplits = await db.select().from(orderSplits).where(eq(orderSplits.orderId, orderId));
  if (existingSplits.some((s) => s.paymentStatus === 'paid')) {
    throw new Error('No se pueden regenerar cuentas porque ya existen pagos registrados');
  }

  await db.update(orderItems).set({ splitId: null }).where(eq(orderItems.orderId, orderId));
  await db.delete(orderSplits).where(eq(orderSplits.orderId, orderId));

  const insertedSplits = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const amountStr = Number(p.amount).toFixed(2);
    const [newSplit] = await db
      .insert(orderSplits)
      .values({
        orderId,
        label: p.label?.trim() || `Cuenta ${i + 1}`,
        splitType: 'by_amount',
        customConcept: p.customConcept?.trim() || 'Por consumo de alimentos y bebidas',
        subtotal: amountStr,
        total: amountStr,
      })
      .returning();
    insertedSplits.push(newSplit);
  }

  await syncOrderPaymentStatus(db, orderId);
  return insertedSplits;
}

// ── List splits with their items ───────────────────────────────────────────────

export async function listSplits(orderId: string) {
  const db = getTenantDb();

  const splits = await db
    .select()
    .from(orderSplits)
    .where(eq(orderSplits.orderId, orderId));

  const allItems = await db
    .select()
    .from(orderItems)
    .where(and(eq(orderItems.orderId, orderId), isNull(orderItems.deletedAt)));

  return splits.map((split) => ({
    ...split,
    items: allItems.filter((item) => item.splitId === split.id),
  }));
}

// ── Assign items to a split (or unassign by passing splitId = null) ────────────

export async function assignItems(orderId: string, input: AssignItemsInput) {
  const db = getTenantDb();
  await assertOrderEditable(db, orderId);

  if (input.itemIds.length === 0) throw new Error('Debes indicar al menos un ítem');

  // Validate target split belongs to this order
  if (input.splitId !== null) {
    const [split] = await db
      .select({ id: orderSplits.id })
      .from(orderSplits)
      .where(and(eq(orderSplits.id, input.splitId), eq(orderSplits.orderId, orderId)));
    if (!split) throw new Error('La cuenta no pertenece a este pedido');

    // A split that already has a billing document cannot receive more items
    const { billingDocuments } = await import('../../../../../db/tenant/schema');
    const [existingDoc] = await db
      .select({ id: billingDocuments.id })
      .from(billingDocuments)
      .where(
        and(
          eq(billingDocuments.splitId, input.splitId),
          sql`${billingDocuments.status} != 'voided'`
        )
      )
      .limit(1);
    if (existingDoc) {
      throw new Error('Esta cuenta ya tiene un comprobante emitido y no puede modificarse');
    }
  }

  // Validate all items belong to this order
  const items = await db
    .select({
      id: orderItems.id,
      splitId: orderItems.splitId,
      discountAmount: orderItems.discountAmount,
      discountScope: orderItems.discountScope,
    })
    .from(orderItems)
    .where(and(eq(orderItems.orderId, orderId), inArray(orderItems.id, input.itemIds), isNull(orderItems.deletedAt)));

  if (items.length !== input.itemIds.length) {
    throw new Error('Uno o más ítems no pertenecen a este pedido');
  }

  // Regla de unicidad: si se mueven ítems con descuento a otra cuenta que ya tiene descuento propio, bloquear
  type SplitDiscountMeta = {
    discountScope: string | null;
    discountReasonId: number | null;
    discountMotivo: string | null;
    discountMode: string | null;
    discountValue: string | null;
    discountById: number | null;
    discountAuthorizedById: number | null;
    discountAt: Date | null;
  };
  const movingDiscounted = items.filter((i) => Number(i.discountAmount ?? 0) > 0 && i.splitId !== input.splitId);
  let inheritMeta: SplitDiscountMeta | null = null;
  if (movingDiscounted.length > 0 && input.splitId !== null) {
    const [targetSplit] = await db.select().from(orderSplits).where(eq(orderSplits.id, input.splitId));
    const sourceSplitIds = [...new Set(movingDiscounted.map((i) => i.splitId))];
    if (sourceSplitIds.length > 1) {
      throw new Error('No se pueden mezclar productos con descuentos de cuentas distintas en una misma cuenta');
    }
    const srcSplitId = sourceSplitIds[0];
    let srcMeta: SplitDiscountMeta | null = null;
    if (srcSplitId != null) {
      const [srcSplit] = await db.select().from(orderSplits).where(eq(orderSplits.id, srcSplitId));
      if (srcSplit) {
        srcMeta = {
          discountScope: srcSplit.discountScope,
          discountReasonId: srcSplit.discountReasonId,
          discountMotivo: srcSplit.discountMotivo,
          discountMode: srcSplit.discountMode,
          discountValue: srcSplit.discountValue,
          discountById: srcSplit.discountById,
          discountAuthorizedById: srcSplit.discountAuthorizedById,
          discountAt: srcSplit.discountAt,
        };
      }
    } else {
      const [ord] = await db.select().from(orders).where(eq(orders.id, orderId));
      if (ord) {
        srcMeta = {
          discountScope: ord.discountScope,
          discountReasonId: ord.discountReasonId,
          discountMotivo: ord.discountMotivo,
          discountMode: ord.discountMode,
          discountValue: ord.discountValue,
          discountById: ord.discountById,
          discountAuthorizedById: ord.discountAuthorizedById,
          discountAt: ord.discountAt,
        };
      }
    }
    if (targetSplit && Number(targetSplit.discountAmount ?? 0) > 0) {
      // Solo se permite si provienen exactamente del mismo descuento original heredado del pedido
      const sameInherited = srcSplitId == null && targetSplit.discountReasonId != null && targetSplit.discountReasonId === srcMeta?.discountReasonId && targetSplit.discountAt?.getTime() === srcMeta?.discountAt?.getTime();
      if (!sameInherited) {
        throw new Error('La cuenta destino ya tiene un descuento activo; quita uno antes de mover el producto');
      }
    } else if (srcMeta) {
      inheritMeta = srcMeta;
    }
  }

  // Prevent moving items that are already billed in another split
  const billedSplitIds = [...new Set(items.map((i) => i.splitId).filter(Boolean))] as number[];
  if (billedSplitIds.length > 0) {
    const { billingDocuments } = await import('../../../../../db/tenant/schema');
    const billedDocs = await db
      .select({ splitId: billingDocuments.splitId })
      .from(billingDocuments)
      .where(
        and(
          inArray(billingDocuments.splitId as any, billedSplitIds),
          sql`${billingDocuments.status} != 'voided'`
        )
      );
    const billedSet = new Set(billedDocs.map((d) => d.splitId));
    const hasBilledItem = items.some((i) => i.splitId && billedSet.has(i.splitId));
    if (hasBilledItem) {
      throw new Error('Uno o más ítems pertenecen a una cuenta que ya fue facturada');
    }
  }

  // Collect split ids that will be affected (for recalc)
  const previousSplitIds = [...new Set(items.map((i) => i.splitId).filter((id): id is number => id !== null))];

  await db
    .update(orderItems)
    .set({ splitId: input.splitId })
    .where(inArray(orderItems.id, input.itemIds));

  // Recalculate totals and sync discounts for all affected splits
  if (inheritMeta && input.splitId !== null) {
    await db.update(orderSplits).set({ ...inheritMeta, updatedAt: new Date() }).where(eq(orderSplits.id, input.splitId));
  }
  const splitsToRecalc = new Set([...previousSplitIds, ...(input.splitId !== null ? [input.splitId] : [])]);
  for (const sid of splitsToRecalc) {
    await recalcSplitTotals(db, sid);
    await syncOrderDiscountTotals(db, orderId, sid);
  }
  if (splitsToRecalc.size === 0) {
    await syncOrderDiscountTotals(db, orderId, null);
  }

  await syncOrderPaymentStatus(db, orderId);
  return listSplits(orderId);
}

// ── Sync order-level paymentStatus from splits ────────────────────────────────

export async function syncOrderPaymentStatus(db: ReturnType<typeof getTenantDb>, orderId: string) {
  const splits = await db
    .select({
      splitType: orderSplits.splitType,
      paymentStatus: orderSplits.paymentStatus,
      total: orderSplits.total,
      retentionAmount: orderSplits.retentionAmount,
      tipAmount: orderSplits.tipAmount,
      paymentMethod: orderSplits.paymentMethod,
    })
    .from(orderSplits)
    .where(eq(orderSplits.orderId, orderId));

  if (splits.length === 0) {
    const [order] = await db
      .select({
        subtotal: orders.subtotal,
        deliveryFee: orders.deliveryFee,
      })
      .from(orders)
      .where(eq(orders.id, orderId));
    const baseAmount = Number(order?.subtotal ?? 0) + Number(order?.deliveryFee ?? 0);
    await db
      .update(orders)
      .set({
        paymentStatus: 'unpaid',
        retentionAmount: '0.00',
        total: baseAmount.toFixed(2),
        updatedAt: new Date(),
      })
      .where(eq(orders.id, orderId));
    return;
  }

  const [order] = await db
    .select({
      subtotal: orders.subtotal,
      deliveryFee: orders.deliveryFee,
      tableId: orders.tableId,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
    })
    .from(orders)
    .where(eq(orders.id, orderId));

  const activeItems = await db
    .select({
      splitId: orderItems.splitId,
      isCourtesy: orderItems.isCourtesy,
      totalPrice: orderItems.totalPrice,
    })
    .from(orderItems)
    .where(and(eq(orderItems.orderId, orderId), isNull(orderItems.deletedAt)));

  const baseAmount = Number(order?.subtotal ?? 0) + Number(order?.deliveryFee ?? 0);
  const completion = evaluateSplitsCompletion({
    splits,
    items: activeItems,
    baseAmount,
  });
  const newStatus = completion.status;

  const retentionAmount = splits.reduce((sum, split) => sum + Number(split.retentionAmount ?? 0), 0);
  const totalTip = splits.reduce((sum, split) => sum + Number(split.tipAmount ?? 0), 0);
  // La retención acumulada de las cuentas queda informativa en `retentionAmount`;
  // el total del pedido nunca la incluye (el cliente no la paga).
  const total = baseAmount;

  // Misma regla que el cobro completo (updateOrderPaymentStatus): solo cuando el 100%
  // del pedido (todas las cuentas y sin ítems facturables sin asignar) queda pagado,
  // el pedido se cierra. No se pisa un anulado ni se reescribe uno ya cerrado.
  const shouldComplete =
    newStatus === 'paid' &&
    order?.paymentStatus !== 'paid' &&
    order?.status !== 'cancelled' &&
    order?.status !== 'completed';

  await db
    .update(orders)
    .set({
      paymentStatus: newStatus,
      ...(shouldComplete ? { status: 'completed' as const } : {}),
      retentionAmount: retentionAmount.toFixed(2),
      tipAmount: totalTip.toFixed(2),
      total: total.toFixed(2),
      updatedAt: new Date(),
    })
    .where(eq(orders.id, orderId));

  if (order?.tableId && newStatus === 'paid') {
    await db.update(tables).set({
      statusCode: 'dirty',
      statusUpdatedAt: new Date(),
      updatedAt: new Date()
    }).where(eq(tables.id, order.tableId));
  }

  // El ingreso a caja se registra POR CADA cuenta/split al marcarse pagada
  // (ver updateSplitPayment → recordSplitSaleIncome), no de forma consolidada aquí.
}


// ── Update split payment status ────────────────────────────────────────────────

export async function updateSplitPayment(splitId: number, orderId: string, input: UpdateSplitPaymentInput, actor?: AuditActor) {
  const db = getTenantDb();

  const [split] = await db
    .select()
    .from(orderSplits)
    .where(and(eq(orderSplits.id, splitId), eq(orderSplits.orderId, orderId)));

  if (!split) throw new Error('Cuenta no encontrada');

  // Al cobrar, validar monto > 0 y turno abierto ANTES de tocar la cuenta: si no hay turno
  // válido (o es de otra sucursal), la cuenta no debe quedar pagada sin su ingreso en caja.
  let cajeraSessionId: number | null = null;
  if (input.paymentStatus === 'paid') {
    if (Number(split.total ?? 0) <= 0) {
      throw new Error('Esta cuenta tiene monto S/ 0.00. Asigna productos antes de cobrarla.');
    }
    const [splitOrder] = await db.select({ branchId: orders.branchId }).from(orders).where(eq(orders.id, orderId)).limit(1);
    const cajeraSession = await getActiveSessionForUserInBranch(actor?.userId, splitOrder?.branchId);
    if (!cajeraSession) throw new Error('Necesitas un turno de caja abierto para cobrar esta cuenta');
    cajeraSessionId = cajeraSession.id;
  } else if (input.paymentStatus === 'unpaid' && split.paymentStatus === 'paid') {
    // No permitir desmarcar el pago si la cuenta ya tiene un comprobante activo: debe anularse primero.
    const { billingDocuments } = await import('../../../../../db/tenant/schema');
    const [activeDoc] = await db
      .select({ id: billingDocuments.id, documentNumber: billingDocuments.documentNumber })
      .from(billingDocuments)
      .where(and(eq(billingDocuments.splitId, splitId), sql`${billingDocuments.status} != 'voided'`))
      .limit(1);
    if (activeDoc) {
      throw new Error(
        `Esta cuenta ya tiene el comprobante ${activeDoc.documentNumber} emitido. Anula el comprobante primero para desmarcar el pago.`,
      );
    }
  }

  const baseAmount = Number(split.subtotal ?? 0);
  const retentionPercentage = input.paymentStatus === 'paid'
    ? Number((input.retentionPercentage ?? split.retentionPercentage ?? 0))
    : 0;
  const retentionAmount = input.paymentStatus === 'paid'
    ? (baseAmount * retentionPercentage) / 100
    : 0;

  // Preferir el id enviado (preciso); si no, resolver por nombre (fallback legacy).
  const resolvedMethodId = input.paymentMethodId ?? (
    input.paymentMethod !== undefined ? (await findPaymentMethodByName(input.paymentMethod))?.id ?? null : null
  );

  const splitTip = input.paymentStatus === 'paid'
    ? Number(input.tipAmount ?? input.payments?.reduce((s, p) => s + (p.tipAmount || 0), 0) ?? split.tipAmount ?? 0)
    : 0;

  const [updated] = await db
    .update(orderSplits)
    .set({
      paymentStatus: input.paymentStatus,
      ...(input.paymentMethod !== undefined || input.paymentMethodId !== undefined
        ? { paymentMethod: input.paymentMethod ?? null, paymentMethodId: resolvedMethodId }
        : {}),
      retentionPercentage: retentionPercentage.toFixed(2),
      retentionAmount: retentionAmount.toFixed(2),
      tipAmount: splitTip.toFixed(2),
      // La retención no se le cobra al cliente: total = lo que efectivamente paga.
      total: baseAmount.toFixed(2),
      updatedAt: new Date(),
    })
    .where(eq(orderSplits.id, splitId))
    .returning();

  // Si se enviaron métodos de pago detallados (multi-tender), registrarlos en order_payments vinculados al split
  if (input.paymentStatus === 'paid' && input.payments && input.payments.length > 0) {
    await db.delete(orderPayments).where(eq(orderPayments.splitId, splitId));
    for (const p of input.payments) {
      const [m] = p.paymentMethodId ? await db.select({ isCash: paymentMethods.isCash }).from(paymentMethods).where(eq(paymentMethods.id, p.paymentMethodId)) : [];
      const isCash = m?.isCash ?? (p.paymentMethod.toLowerCase().includes('efectivo') || p.paymentMethod.toLowerCase().includes('cash'));
      await db.insert(orderPayments).values({
        orderId,
        splitId,
        paymentMethodId: p.paymentMethodId ?? null,
        paymentMethod: p.paymentMethod,
        amount: Number(p.amount).toFixed(2),
        tipAmount: Number(p.tipAmount ?? 0).toFixed(2),
        isCash,
        retentionPercentage: Number(p.retentionPercentage ?? 0).toFixed(2),
        retentionAmount: Number(p.retentionAmount ?? 0).toFixed(2),
        reference: p.reference?.trim().slice(0, 50) || null,
        createdById: actor?.userId ?? null,
      });
    }
  } else if (input.paymentStatus === 'unpaid') {
    await db.delete(orderPayments).where(eq(orderPayments.splitId, splitId));
  }

  await syncOrderPaymentStatus(db, orderId);

  // #5: ingreso a caja por cuenta/split. Al pagar registra; al desmarcar revierte.
  // El ingreso va al turno del cajero que cobra (actor), no al del mozo que creó el pedido.
  try {
    if (input.paymentStatus === 'paid' && cajeraSessionId != null) {
      await recordSplitSaleIncome(splitId, actor, cajeraSessionId);
    } else if (input.paymentStatus !== 'paid') {
      await reverseSplitSaleIncome(splitId, actor);
    }
  } catch (e: any) {
    // Relanzar errores de guard (turno cerrado); silenciar errores internos de registro.
    if (e?.message?.includes('turno de caja')) throw e;
    console.error('No se pudo registrar/revertir el ingreso de caja de la cuenta', splitId, e);
  }

  return updated;
}

// ── Delete split (items return to unassigned) ──────────────────────────────────

export async function deleteSplit(splitId: number, orderId: string) {
  const db = getTenantDb();

  const [split] = await db
    .select()
    .from(orderSplits)
    .where(and(eq(orderSplits.id, splitId), eq(orderSplits.orderId, orderId)));

  if (!split) throw new Error('Cuenta no encontrada');

  if (split.paymentStatus === 'paid') {
    throw new Error('No se puede eliminar una cuenta que ya fue cobrada');
  }

  // Block deletion if split has an active billing document
  const { billingDocuments } = await import('../../../../../db/tenant/schema');
  const [existingDoc] = await db
    .select({ id: billingDocuments.id })
    .from(billingDocuments)
    .where(and(eq(billingDocuments.splitId, splitId), sql`${billingDocuments.status} != 'voided'`))
    .limit(1);

  if (existingDoc) {
    throw new Error('No se puede eliminar una cuenta que ya tiene un comprobante emitido');
  }

  // Si la cuenta tiene descuento activo y quedan otras cuentas, pedir retirarlo antes de eliminarla
  // para no dejar ítems huérfanos sin cabecera. Si es la última cuenta, el descuento vuelve al pedido.
  const otherSplits = await db
    .select({ id: orderSplits.id })
    .from(orderSplits)
    .where(and(eq(orderSplits.orderId, orderId), sql`${orderSplits.id} <> ${splitId}`));
  const splitHasDiscount = Number(split.discountAmount ?? 0) > 0;
  if (splitHasDiscount && otherSplits.length > 0) {
    throw new Error('Quita el descuento de esta cuenta antes de eliminarla');
  }

  // Return items to unassigned
  await db.update(orderItems).set({ splitId: null }).where(eq(orderItems.splitId, splitId));

  await db.delete(orderSplits).where(eq(orderSplits.id, splitId));
  if (splitHasDiscount && otherSplits.length === 0) {
    await db.update(orders).set({
      discountAmount: split.discountAmount,
      discountScope: split.discountScope,
      discountReasonId: split.discountReasonId,
      discountMotivo: split.discountMotivo,
      discountMode: split.discountMode,
      discountValue: split.discountValue,
      discountById: split.discountById,
      discountAuthorizedById: split.discountAuthorizedById,
      discountAt: split.discountAt,
      updatedAt: new Date(),
    }).where(eq(orders.id, orderId));
  }
  await syncOrderDiscountTotals(db, orderId, null);
  await syncOrderPaymentStatus(db, orderId);
}

// ── Split item quantity (creates a new item with the given qty, reduces original) ─

export async function splitItemQuantity(
  orderId: string,
  itemId: number,
  qty: number,
  targetSplitId: number | null,
) {
  const db = getTenantDb();
  await assertOrderEditable(db, orderId);

  const [item] = await db
    .select()
    .from(orderItems)
    .where(and(eq(orderItems.id, itemId), eq(orderItems.orderId, orderId), isNull(orderItems.deletedAt)));

  if (!item) throw new Error('Ítem no encontrado en el pedido');
  if (!Number.isInteger(qty) || qty <= 0) throw new Error('La cantidad debe ser un entero mayor a 0');
  if (qty >= item.quantity) throw new Error('La cantidad a dividir debe ser menor a la cantidad total del ítem');

  let inheritSplitMeta: Record<string, any> | null = null;
  if (targetSplitId !== null) {
    const [split] = await db
      .select()
      .from(orderSplits)
      .where(and(eq(orderSplits.id, targetSplitId), eq(orderSplits.orderId, orderId)));
    if (!split) throw new Error('La cuenta no pertenece a este pedido');
    if (Number(item.discountAmount ?? 0) > 0 && item.splitId !== targetSplitId) {
      const srcMeta = item.splitId != null
        ? (await db.select().from(orderSplits).where(eq(orderSplits.id, item.splitId)))[0]
        : (await db.select().from(orders).where(eq(orders.id, orderId)))[0];
      if (Number(split.discountAmount ?? 0) > 0) {
        const sameInherited = item.splitId == null && split.discountReasonId != null && split.discountReasonId === srcMeta?.discountReasonId && split.discountAt?.getTime() === srcMeta?.discountAt?.getTime();
        if (!sameInherited) {
          throw new Error('La cuenta destino ya tiene un descuento activo; quita uno antes de dividir el producto hacia ella');
        }
      } else if (srcMeta) {
        inheritSplitMeta = {
          discountScope: srcMeta.discountScope,
          discountReasonId: srcMeta.discountReasonId,
          discountMotivo: srcMeta.discountMotivo,
          discountMode: srcMeta.discountMode,
          discountValue: srcMeta.discountValue,
          discountById: srcMeta.discountById,
          discountAuthorizedById: srcMeta.discountAuthorizedById,
          discountAt: srcMeta.discountAt,
        };
      }
    }
  }

  const remainQty = item.quantity - qty;
  const origTotal = Number(item.totalPrice);
  const newTotalNum = r2((origTotal * qty) / item.quantity);
  const remainTotalNum = r2(origTotal - newTotalNum);
  const newTotalPrice = newTotalNum.toFixed(2);
  const remainTotalPrice = remainTotalNum.toFixed(2);

  const origDisc = Number(item.discountAmount ?? 0);
  const newDiscNum = r2((origDisc * qty) / item.quantity);
  const remainDiscNum = r2(origDisc - newDiscNum);

  // El importe se reparte por cantidad, así que los impuestos se prorratean con la
  // misma razón. Sin esto la mitad nueva sale sin taxSnapshot y su comprobante cae
  // al IGV por defecto en vez de usar los impuestos con los que se vendió.
  const snapshot = item.taxSnapshot as TaxSnapshotEntry[] | null;
  const newTaxSnapshot = prorateTaxSnapshot(snapshot, qty / item.quantity);
  const remainTaxSnapshot = prorateTaxSnapshot(snapshot, remainQty / item.quantity);

  await db
    .update(orderItems)
    .set({
      quantity: remainQty,
      totalPrice: remainTotalPrice,
      discountAmount: remainDiscNum.toFixed(2),
      discountScope: remainDiscNum > 0 ? item.discountScope : null,
      ...(remainTaxSnapshot ? { taxSnapshot: remainTaxSnapshot as any } : {}),
    })
    .where(eq(orderItems.id, itemId));

  const [newItem] = await db.insert(orderItems).values({
    orderId,
    splitId: targetSplitId,
    productId: item.productId,
    salesChannelId: item.salesChannelId,
    productName: item.productName,
    shortName: item.shortName,
    unitPrice: item.unitPrice,
    quantity: qty,
    selectedAlternatives: item.selectedAlternatives as any,
    packagingFee: item.packagingFee,
    notes: item.notes,
    totalPrice: newTotalPrice,
    unitCost: item.unitCost,
    discountAmount: newDiscNum.toFixed(2),
    discountScope: newDiscNum > 0 ? item.discountScope : null,
    taxSnapshot: newTaxSnapshot as any,
  }).returning();

  // Los extras son POR UNIDAD: la parte nueva lleva los mismos sabores por unidad y el importe
  // cobrado se reparte en proporción (antes quedaba sin extras y el stock de sus insumos se reponía)
  const extras = await db.select().from(orderItemExtras).where(eq(orderItemExtras.orderItemId, itemId));
  for (const ex of extras) {
    const movedTotal = (parseFloat(ex.totalPrice) * qty / item.quantity).toFixed(2);
    await db.insert(orderItemExtras).values({
      orderItemId: newItem.id,
      extraId: ex.extraId,
      qty: ex.qty,
      freeQty: ex.freeQty,
      unitPrice: ex.unitPrice,
      totalPrice: movedTotal,
    });
    await db.update(orderItemExtras)
      .set({ totalPrice: (parseFloat(ex.totalPrice) - parseFloat(movedTotal)).toFixed(2) })
      .where(eq(orderItemExtras.id, ex.id));
  }

  if (inheritSplitMeta && targetSplitId !== null) {
    await db.update(orderSplits).set({ ...inheritSplitMeta, updatedAt: new Date() }).where(eq(orderSplits.id, targetSplitId));
  }

  const splitsToRecalc = new Set<number>();
  if (item.splitId !== null) splitsToRecalc.add(item.splitId);
  if (targetSplitId !== null) splitsToRecalc.add(targetSplitId);
  for (const sid of splitsToRecalc) {
    await recalcSplitTotals(db, sid);
    await syncOrderDiscountTotals(db, orderId, sid);
  }
  if (splitsToRecalc.size === 0) {
    await syncOrderDiscountTotals(db, orderId, null);
  }

  await syncOrderPaymentStatus(db, orderId);
  return listSplits(orderId);
}

// ── Update split label ─────────────────────────────────────────────────────────

export async function updateSplitLabel(splitId: number, orderId: string, label: string) {
  const db = getTenantDb();

  const [split] = await db
    .select()
    .from(orderSplits)
    .where(and(eq(orderSplits.id, splitId), eq(orderSplits.orderId, orderId)));

  if (!split) throw new Error('Cuenta no encontrada');

  const [updated] = await db
    .update(orderSplits)
    .set({ label: label.trim() || split.label, updatedAt: new Date() })
    .where(eq(orderSplits.id, splitId))
    .returning();

  return updated;
}

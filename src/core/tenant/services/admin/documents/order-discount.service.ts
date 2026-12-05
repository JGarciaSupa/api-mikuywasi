import { orders, orderItems, orderSplits, reasons } from '@/db/tenant/schema';
import { eq, and, isNull } from 'drizzle-orm';
import { getTenantDb } from '@/utils/tenant-context';
import { toNum, roundMoney } from '../warehouse/shared/numbers';
import { resolveLineTaxes, type TaxConfig, type TaxSnapshotEntry } from '../../shared/taxes.service';
import { recalcOrderTotals } from '../config-local/waiter-order.service';
import { recalcSplitTotals } from './order-splits.service';
import { clearUnitDiscount, syncOrderDiscountTotals, type DiscountScope } from './order-discount-clear';
import { authorizeVoid } from './void-authorizations.service';
import { writeAuditLog } from '../warehouse/shared/audit.service';
import type { AuditActor } from '../warehouse/types';

export interface ApplyDiscountInput {
  reasonId: number;
  /** Cuenta dividida (by_item) a la que aplica el descuento. Ausente = pedido completo. */
  splitId?: number;
  /** 1 o más productos a descontar dentro del pedido/cuenta. Ausente/vacío = todo el pedido/cuenta (global). */
  orderItemIds?: number[];
  /** Solo para motivos en modo 'manual': importe a descontar (S/) */
  manualAmount?: number;
  password?: string;
  /** Código de 6 dígitos que el supervisor aprobó por WhatsApp (void_authorizations, tipo discount) */
  authCode?: string;
  skipPassword?: boolean;
}

const r2 = (n: number) => roundMoney(n, 2);

async function loadOpenOrderForDiscount(db: ReturnType<typeof getTenantDb>, orderId: string) {
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) throw new Error('Pedido no encontrado');
  if (order.status === 'cancelled' || order.status === 'completed') {
    throw new Error('No se puede aplicar descuento a un pedido anulado o cerrado');
  }
  if (order.paymentStatus === 'paid') throw new Error('El pedido ya está pagado');
  if (order.transferredSessionId != null) {
    throw new Error('El pedido está transferido a caja; regrésalo para modificarlo');
  }
  return order;
}

/**
 * Resuelve la unidad de cobro sobre la que aplica el único descuento:
 * - Pedido sin splits -> splitId = null
 * - Pedido con splits by_item -> splitId obligatorio (o inferido si todos los orderItemIds pertenecen al mismo split)
 * - Pedido con splits by_amount -> bloqueado (debe aplicarse antes de dividir por monto)
 */
async function resolveDiscountUnit(
  db: ReturnType<typeof getTenantDb>,
  orderId: string,
  requestedSplitId?: number,
  requestedItemIds?: number[],
): Promise<{ splitId: number | null; splitLabel: string | null }> {
  const splits = await db.select().from(orderSplits).where(eq(orderSplits.orderId, orderId));

  if (requestedSplitId != null) {
    const split = splits.find((s) => s.id === requestedSplitId);
    if (!split) throw new Error('Cuenta no encontrada en el pedido');
    if (split.paymentStatus === 'paid') throw new Error('La cuenta ya está cobrada');
    if (split.splitType !== 'by_item') {
      throw new Error('Solo se puede aplicar descuento por cuenta cuando la división es por productos');
    }
    return { splitId: split.id, splitLabel: split.label };
  }

  if (splits.length === 0) {
    return { splitId: null, splitLabel: null };
  }

  const hasByItem = splits.some((s) => s.splitType === 'by_item');
  if (!hasByItem) {
    throw new Error('Aplica el descuento antes de dividir la cuenta por monto');
  }

  // Si llegaron orderItemIds (ej. desde POST /items/:itemId/discount), inferir su cuenta si todos comparten el mismo splitId
  if (requestedItemIds?.length) {
    const uniqueIds = [...new Set(requestedItemIds)];
    const items = await db
      .select({ id: orderItems.id, splitId: orderItems.splitId })
      .from(orderItems)
      .where(and(eq(orderItems.orderId, orderId), isNull(orderItems.deletedAt)));
    const matched = items.filter((i) => uniqueIds.includes(i.id));
    if (matched.length !== uniqueIds.length) throw new Error('Alguno de los productos no pertenece al pedido');
    const splitIds = [...new Set(matched.map((m) => m.splitId))];
    if (splitIds.length === 1 && splitIds[0] != null) {
      const split = splits.find((s) => s.id === splitIds[0]);
      if (!split) throw new Error('Cuenta no encontrada en el pedido');
      if (split.paymentStatus === 'paid') throw new Error('La cuenta ya está cobrada');
      return { splitId: split.id, splitLabel: split.label };
    }
  }

  throw new Error('El pedido está dividido por productos: aplica el descuento dentro de cada cuenta');
}

// Contraseña de un supervisor (seguridad.autorizar_descuento) o el código de WhatsApp de ese
// descuento pedido por el mismo usuario; el código se consume al usarlo.
async function authorizeDiscount(
  input: ApplyDiscountInput,
  orderId: string,
  singleItemId: number | undefined,
  requesterId: number | undefined,
): Promise<number | null> {
  if (input.skipPassword) return null;
  const creds = { password: input.password, authCode: input.authCode ?? input.password };
  if (singleItemId != null) {
    const itemAuth = await authorizeVoid(
      { type: 'discount', orderId, orderItemId: singleItemId },
      creds,
      requesterId,
    );
    if (itemAuth) return itemAuth;
  }
  const orderAuth = await authorizeVoid(
    { type: 'discount', orderId },
    creds,
    requesterId,
  );
  if (!orderAuth) throw new Error('Contraseña de autorización inválida o código vencido o ya usado');
  return orderAuth;
}

/**
 * Aplica el ÚNICO descuento del pedido (o de una cuenta dividida by_item) sobre:
 * - 1 o más productos específicos (`orderItemIds`), o
 * - todos los productos vigentes de la unidad (`orderItemIds` vacío/ausente -> global).
 *
 * Reemplaza cualquier descuento previo de esa misma unidad (nunca se apilan dos descuentos).
 * Los productos agregados después entran a precio normal sin perder este descuento.
 * El importe se reparte entre las líneas seleccionadas y se recalculan los impuestos por línea
 * para que SUNAT/Facturador reciba precios ya descontados con IGV exacto.
 */
export async function applyOrderDiscount(orderId: string, input: ApplyDiscountInput, actor?: AuditActor) {
  const db = getTenantDb();
  const order = await loadOpenOrderForDiscount(db, orderId);
  const { splitId, splitLabel } = await resolveDiscountUnit(db, orderId, input.splitId, input.orderItemIds);

  const [reason] = await db.select().from(reasons)
    .where(and(eq(reasons.id, input.reasonId), eq(reasons.branchId, order.branchId), eq(reasons.type, 'discount')));
  if (!reason || !reason.isActive) throw new Error('Motivo de descuento inválido o inactivo');

  const requestedIds = input.orderItemIds?.length ? [...new Set(input.orderItemIds)] : [];
  const scope: DiscountScope = requestedIds.length > 0 ? 'item' : 'global';
  const singleItemId = requestedIds.length === 1 ? requestedIds[0] : undefined;

  // Pre-validación de líneas ANTES de consumir código de WhatsApp
  const unitLinesRaw = await db.select().from(orderItems).where(
    splitId != null
      ? and(eq(orderItems.orderId, orderId), eq(orderItems.splitId, splitId), isNull(orderItems.deletedAt))
      : and(eq(orderItems.orderId, orderId), isNull(orderItems.deletedAt)),
  );
  if (unitLinesRaw.length === 0) {
    throw new Error(splitId != null ? 'La cuenta no tiene productos' : 'El pedido no tiene productos');
  }
  if (scope === 'item') {
    const byId = new Map(unitLinesRaw.map((l) => [l.id, l]));
    for (const id of requestedIds) {
      const line = byId.get(id);
      if (!line) throw new Error('Alguno de los productos seleccionados no pertenece a esta cuenta/pedido');
      if (line.isCourtesy) throw new Error(`No se puede aplicar descuento a "${line.productName}" porque es cortesía`);
    }
  } else {
    const eligible = unitLinesRaw.filter((l) => !l.isCourtesy);
    if (eligible.length === 0) throw new Error('Todos los productos están en cortesía; no se puede aplicar descuento');
  }

  const authorizedById = await authorizeDiscount(input, orderId, singleItemId, actor?.userId);

  const result = await db.transaction(async (tx) => {
    // Partir siempre de los importes sin descuento de ESTA unidad (reemplaza el descuento anterior)
    await clearUnitDiscount(tx as never, orderId, splitId);

    const allUnitLines = await tx.select().from(orderItems).where(
      splitId != null
        ? and(eq(orderItems.orderId, orderId), eq(orderItems.splitId, splitId), isNull(orderItems.deletedAt))
        : and(eq(orderItems.orderId, orderId), isNull(orderItems.deletedAt)),
    );

    const targetLines = scope === 'item'
      ? allUnitLines.filter((l) => requestedIds.includes(l.id) && !l.isCourtesy)
      : allUnitLines.filter((l) => !l.isCourtesy);

    if (targetLines.length === 0) throw new Error('No hay productos elegibles para aplicar descuento');
    if (targetLines.some((l) => !(l.taxSnapshot as TaxSnapshotEntry[] | null)?.length)) {
      throw new Error('Hay productos seleccionados sin desglose de impuestos; no se puede aplicar descuento');
    }

    const gross = r2(targetLines.reduce((s, l) => s + toNum(l.totalPrice), 0));
    let amount: number;
    if (reason.discountMode === 'percentage') {
      const pct = toNum(reason.discountValue);
      if (pct <= 0 || pct > 100) throw new Error('El porcentaje del motivo no es válido');
      amount = r2((gross * pct) / 100);
    } else if (reason.discountMode === 'amount') {
      amount = r2(toNum(reason.discountValue));
    } else {
      if (input.manualAmount == null) throw new Error('Indica el importe del descuento');
      amount = r2(input.manualAmount);
    }
    if (amount <= 0) throw new Error('El descuento debe ser mayor a 0');
    if (reason.maxAmount != null && amount > toNum(reason.maxAmount)) {
      amount = r2(toNum(reason.maxAmount));
    }
    if (amount <= 0) throw new Error('El descuento debe ser mayor a 0');
    if (amount >= gross) {
      throw new Error(`El descuento debe ser menor al importe seleccionado (S/ ${gross.toFixed(2)}). Para 100% usa Cortesía.`);
    }

    // Prorrateo proporcional entre las líneas seleccionadas; la línea mayor absorbe el redondeo.
    // Si es 1 solo producto, recibe el 100% del monto directamente.
    const sorted = [...targetLines].sort((a, b) => toNum(b.totalPrice) - toNum(a.totalPrice));
    const shares = new Map<number, number>();
    let assigned = 0;
    for (const l of sorted.slice(1)) {
      const share = r2((amount * toNum(l.totalPrice)) / gross);
      shares.set(l.id, share);
      assigned = r2(assigned + share);
    }
    shares.set(sorted[0].id, r2(amount - assigned));

    for (const l of targetLines) {
      const share = shares.get(l.id) ?? 0;
      const net = r2(toNum(l.totalPrice) - share);
      if (net < 0) throw new Error('El descuento no se pudo repartir entre los productos');
      await tx.update(orderItems).set({
        totalPrice: net.toFixed(2),
        discountAmount: share.toFixed(2),
        discountScope: scope,
        taxSnapshot: resolveLineTaxes(net, l.quantity, l.taxSnapshot as TaxConfig[]).taxSnapshot as any,
      }).where(eq(orderItems.id, l.id));
    }

    await recalcOrderTotals(tx as never, orderId);
    const now = new Date();
    let updatedSplit: typeof orderSplits.$inferSelect | null = null;

    if (splitId != null) {
      await recalcSplitTotals(tx as never, splitId);
      const [sp] = await tx.update(orderSplits).set({
        discountAmount: amount.toFixed(2),
        discountScope: scope,
        discountReasonId: reason.id,
        discountMotivo: reason.description,
        discountMode: reason.discountMode,
        discountValue: reason.discountValue,
        discountById: actor?.userId ?? null,
        discountAuthorizedById: authorizedById,
        discountAt: now,
        updatedAt: now,
      }).where(eq(orderSplits.id, splitId)).returning();
      updatedSplit = sp ?? null;
      await syncOrderDiscountTotals(tx as never, orderId, splitId);
    } else {
      await tx.update(orders).set({
        discountAmount: amount.toFixed(2),
        discountScope: scope,
        discountReasonId: reason.id,
        discountMotivo: reason.description,
        discountMode: reason.discountMode,
        discountValue: reason.discountValue,
        discountById: actor?.userId ?? null,
        discountAuthorizedById: authorizedById,
        discountAt: now,
        updatedAt: now,
      }).where(eq(orders.id, orderId));
    }

    const [updatedOrder] = await tx.select().from(orders).where(eq(orders.id, orderId));
    return {
      order: updatedOrder,
      split: updatedSplit,
      discountAmount: amount.toFixed(2),
      grossSubtotal: gross.toFixed(2),
      scope,
      affectedItemIds: targetLines.map((l) => l.id),
      productNames: targetLines.map((l) => l.productName),
    };
  });

  const scopeDesc = result.scope === 'item'
    ? `en ${result.productNames.length === 1 ? result.productNames[0] : `${result.productNames.length} productos`}`
    : 'global';
  const unitDesc = splitLabel ? ` de la cuenta "${splitLabel}"` : '';
  await writeAuditLog({
    tableName: splitId != null ? 'order_splits' : 'orders',
    operation: 'UPDATE',
    recordId: splitId ?? null,
    afterData: {
      orderId,
      splitId,
      scope: result.scope,
      orderItemIds: result.affectedItemIds,
      reasonId: reason.id,
      motivo: reason.description,
      discountAmount: result.discountAmount,
      authorizedById,
    },
    userId: actor?.userId,
    userName: actor?.userName,
    module: 'pedidos',
    description: `Descuento ${scopeDesc} (S/ ${result.discountAmount})${unitDesc} en pedido ${order.trackingCode ?? orderId}. Motivo: ${reason.description}`,
  });

  return {
    order: result.order,
    split: result.split,
    discountAmount: result.discountAmount,
    grossSubtotal: result.grossSubtotal,
    scope: result.scope,
    affectedItemIds: result.affectedItemIds,
  };
}

/** Quita el único descuento del pedido (o de la cuenta dividida indicada) y restaura sus líneas. */
export async function removeOrderDiscount(
  orderId: string,
  opts: { splitId?: number } = {},
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const order = await loadOpenOrderForDiscount(db, orderId);
  const { splitId, splitLabel } = await resolveDiscountUnit(db, orderId, opts.splitId);

  const result = await db.transaction(async (tx) => {
    const had = await clearUnitDiscount(tx as never, orderId, splitId);
    if (!had) {
      throw new Error(splitId != null ? 'La cuenta no tiene descuento' : 'El pedido no tiene descuento');
    }
    await recalcOrderTotals(tx as never, orderId);
    let updatedSplit: typeof orderSplits.$inferSelect | null = null;
    if (splitId != null) {
      await recalcSplitTotals(tx as never, splitId);
      const [sp] = await tx.select().from(orderSplits).where(eq(orderSplits.id, splitId));
      updatedSplit = sp ?? null;
    }
    const [updatedOrder] = await tx.select().from(orders).where(eq(orders.id, orderId));
    return { order: updatedOrder, split: updatedSplit };
  });

  await writeAuditLog({
    tableName: splitId != null ? 'order_splits' : 'orders',
    operation: 'UPDATE',
    recordId: splitId ?? null,
    afterData: { orderId, splitId, discount: 'removed' },
    userId: actor?.userId,
    userName: actor?.userName,
    module: 'pedidos',
    description: `Se retiró el descuento${splitLabel ? ` de la cuenta "${splitLabel}"` : ''} en el pedido ${order.trackingCode ?? orderId}`,
  });

  return result;
}

import { orders, orderItems, orderSplits } from '@/db/tenant/schema';
import { eq, and, gt, isNull } from 'drizzle-orm';
import type { TenantDb } from '@/utils/tenant-context';
import { toNum, roundMoney } from '../warehouse/shared/numbers';
import { resolveLineTaxes, type TaxConfig, type TaxSnapshotEntry } from '../../shared/taxes.service';

export type DiscountScope = 'global' | 'item';

/**
 * Sincroniza `discount_amount` (y limpia la cabecera cuando queda en 0) en `order_splits`
 * (si se indica `splitId`) y en `orders` a partir de las líneas vigentes (`deleted_at IS NULL`).
 * Mantiene `orders.discount_amount` siempre igual a la suma real de descuentos del pedido.
 */
export async function syncOrderDiscountTotals(
  db: TenantDb,
  orderId: string,
  splitId?: number | null,
): Promise<void> {
  const now = new Date();

  if (splitId != null) {
    const splitLines = await db
      .select({ discountAmount: orderItems.discountAmount })
      .from(orderItems)
      .where(and(
        eq(orderItems.orderId, orderId),
        eq(orderItems.splitId, splitId),
        isNull(orderItems.deletedAt),
      ));
    const splitTotal = roundMoney(splitLines.reduce((s, l) => s + toNum(l.discountAmount), 0), 2);
    if (splitTotal <= 0) {
      await db.update(orderSplits).set({
        discountAmount: '0.00',
        discountScope: null,
        discountReasonId: null,
        discountMotivo: null,
        discountMode: null,
        discountValue: null,
        discountById: null,
        discountAuthorizedById: null,
        discountAt: null,
        updatedAt: now,
      }).where(eq(orderSplits.id, splitId));
    } else {
      await db.update(orderSplits).set({
        discountAmount: splitTotal.toFixed(2),
        updatedAt: now,
      }).where(eq(orderSplits.id, splitId));
    }
  }

  const allLines = await db
    .select({ discountAmount: orderItems.discountAmount })
    .from(orderItems)
    .where(and(eq(orderItems.orderId, orderId), isNull(orderItems.deletedAt)));
  const orderTotal = roundMoney(allLines.reduce((s, l) => s + toNum(l.discountAmount), 0), 2);

  const byItemSplits = await db
    .select({
      id: orderSplits.id,
      discountAmount: orderSplits.discountAmount,
      discountMotivo: orderSplits.discountMotivo,
    })
    .from(orderSplits)
    .where(and(eq(orderSplits.orderId, orderId), eq(orderSplits.splitType, 'by_item')));

  if (byItemSplits.length > 0) {
    // En pedidos divididos por productos, cada cuenta lleva su metadata en order_splits;
    // orders.discountAmount agrega el total y orders.discountMotivo resume los motivos activos.
    const motivos = [...new Set(
      byItemSplits.filter((s) => toNum(s.discountAmount) > 0 && s.discountMotivo).map((s) => s.discountMotivo!),
    )].join(' / ').slice(0, 200) || null;
    await db.update(orders).set({
      discountAmount: orderTotal.toFixed(2),
      discountMotivo: motivos,
      ...(orderTotal <= 0 ? {
        discountScope: null,
        discountReasonId: null,
        discountMode: null,
        discountValue: null,
        discountById: null,
        discountAuthorizedById: null,
        discountAt: null,
      } : {}),
      updatedAt: now,
    }).where(eq(orders.id, orderId));
    return;
  }

  if (orderTotal <= 0) {
    await db.update(orders).set({
      discountAmount: '0.00',
      discountScope: null,
      discountReasonId: null,
      discountMotivo: null,
      discountMode: null,
      discountValue: null,
      discountById: null,
      discountAuthorizedById: null,
      discountAt: null,
      updatedAt: now,
    }).where(eq(orders.id, orderId));
  } else {
    await db.update(orders).set({
      discountAmount: orderTotal.toFixed(2),
      updatedAt: now,
    }).where(eq(orders.id, orderId));
  }
}

/**
 * Retira el único descuento de una unidad de cobro:
 * - Si `splitId != null`: solo el descuento de esa cuenta dividida (`by_item`).
 * - Si `splitId == null`: el descuento del pedido completo (líneas sin split o todas si no hay splits).
 * Devuelve a cada línea su precio bruto e impuestos recalculados. Devuelve true si había descuento.
 */
export async function clearUnitDiscount(
  db: TenantDb,
  orderId: string,
  splitId?: number | null,
): Promise<boolean> {
  const lineFilter = splitId != null
    ? and(
        eq(orderItems.orderId, orderId),
        eq(orderItems.splitId, splitId),
        isNull(orderItems.deletedAt),
        gt(orderItems.discountAmount, '0'),
      )
    : and(
        eq(orderItems.orderId, orderId),
        isNull(orderItems.deletedAt),
        gt(orderItems.discountAmount, '0'),
      );

  const lines = await db.select().from(orderItems).where(lineFilter);

  if (splitId != null) {
    const [split] = await db
      .select({ discountAmount: orderSplits.discountAmount, subtotal: orderSplits.subtotal, total: orderSplits.total })
      .from(orderSplits)
      .where(and(eq(orderSplits.id, splitId), eq(orderSplits.orderId, orderId)));
    if (!split || (toNum(split.discountAmount) <= 0 && lines.length === 0)) return false;

    for (const line of lines) {
      const gross = roundMoney(toNum(line.totalPrice) + toNum(line.discountAmount), 2);
      const snapshot = line.taxSnapshot as TaxSnapshotEntry[] | null;
      await db.update(orderItems).set({
        totalPrice: gross.toFixed(2),
        discountAmount: '0.00',
        discountScope: null,
        ...(snapshot?.length ? { taxSnapshot: resolveLineTaxes(gross, line.quantity, snapshot as TaxConfig[]).taxSnapshot as any } : {}),
      }).where(eq(orderItems.id, line.id));
    }

    const restored = roundMoney(lines.reduce((s, l) => s + toNum(l.discountAmount), 0), 2);
    await db.update(orderSplits).set({
      subtotal: roundMoney(toNum(split.subtotal) + restored, 2).toFixed(2),
      total: roundMoney(toNum(split.total) + restored, 2).toFixed(2),
      discountAmount: '0.00',
      discountScope: null,
      discountReasonId: null,
      discountMotivo: null,
      discountMode: null,
      discountValue: null,
      discountById: null,
      discountAuthorizedById: null,
      discountAt: null,
      updatedAt: new Date(),
    }).where(eq(orderSplits.id, splitId));

    const [order] = await db
      .select({ subtotal: orders.subtotal, total: orders.total })
      .from(orders)
      .where(eq(orders.id, orderId));
    if (order) {
      await db.update(orders).set({
        subtotal: roundMoney(toNum(order.subtotal) + restored, 2).toFixed(2),
        total: roundMoney(toNum(order.total) + restored, 2).toFixed(2),
        updatedAt: new Date(),
      }).where(eq(orders.id, orderId));
    }

    await syncOrderDiscountTotals(db, orderId, splitId);
    return true;
  }

  const [order] = await db
    .select({ discountAmount: orders.discountAmount, subtotal: orders.subtotal, total: orders.total })
    .from(orders)
    .where(eq(orders.id, orderId));
  if (!order || (toNum(order.discountAmount) <= 0 && lines.length === 0)) return false;

  for (const line of lines) {
    const gross = roundMoney(toNum(line.totalPrice) + toNum(line.discountAmount), 2);
    const snapshot = line.taxSnapshot as TaxSnapshotEntry[] | null;
    await db.update(orderItems).set({
      totalPrice: gross.toFixed(2),
      discountAmount: '0.00',
      discountScope: null,
      ...(snapshot?.length ? { taxSnapshot: resolveLineTaxes(gross, line.quantity, snapshot as TaxConfig[]).taxSnapshot as any } : {}),
    }).where(eq(orderItems.id, line.id));
  }

  const restored = roundMoney(lines.reduce((s, l) => s + toNum(l.discountAmount), 0), 2);
  await db.update(orders).set({
    subtotal: roundMoney(toNum(order.subtotal) + restored, 2).toFixed(2),
    total: roundMoney(toNum(order.total) + restored, 2).toFixed(2),
    discountAmount: '0.00',
    discountScope: null,
    discountReasonId: null,
    discountMotivo: null,
    discountMode: null,
    discountValue: null,
    discountById: null,
    discountAuthorizedById: null,
    discountAt: null,
    updatedAt: new Date(),
  }).where(eq(orders.id, orderId));
  return true;
}

/** Compatibilidad: retira el descuento del pedido completo. */
export async function clearOrderDiscount(db: TenantDb, orderId: string): Promise<boolean> {
  return clearUnitDiscount(db, orderId, null);
}

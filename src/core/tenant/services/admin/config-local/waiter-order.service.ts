import { priceOrderItemExtras } from '../../shared/extras-pricing.service';
import { eq, and, sql, inArray, isNull } from 'drizzle-orm';
import {
  orders,
  orderItems,
  orderSplits,
  products,
  orderItemExtras,
  reasons,
  ordersItemsDeleted,
  branches,
  productSalesChannelPrices,
  billingDocuments,
  cashRegisters,
  cashSessions,
  tables,
} from '@/db/tenant/schema';
import { getTenantDb } from '@/utils/tenant-context';
import { toNum, roundMoney } from './../warehouse/shared/numbers';
import { reverseDischargeForOrder, syncOrderDischarge } from './../warehouse/sales-discharge.service';
import { reverseOrderSaleMovement, getActiveSessionForUser } from './../documents/cash.service';
import { resolveForRegister } from './activation.service';
import { recalcSplitTotals } from './../documents/order-splits.service';
import { authorizeVoid, type VoidTarget } from './../documents/void-authorizations.service';
import type { AuditActor } from './../warehouse/types';
import { syncOrderDiscountTotals } from './../documents/order-discount-clear';
import { assertStockAvailable, adjustProductStock, restoreProductStockForOrder } from './../../shared/product-stock.service';
import {
  type TaxConfig,
  type TaxSnapshotEntry,
  aggregateTaxBreakdown,
  resolveEffectiveTaxes,
  resolveLineTaxes,
} from './../../shared/taxes.service';
import { syncOrderPreparation } from './kitchen.service';

const EDITABLE_STATUSES = ['pending', 'confirmed', 'preparing'] as const;
type EditableStatus = (typeof EDITABLE_STATUSES)[number];

function assertEditable(status: string, orderId: string) {
  if (!(EDITABLE_STATUSES as readonly string[]).includes(status)) {
    throw new Error(
      `No se puede editar el pedido ${orderId} en estado '${status}'. ` +
      `Solo se puede editar en: ${EDITABLE_STATUSES.join(', ')}.`
    );
  }
}

// Un pedido transferido a caja (orders.transferred_session_id != null) queda bloqueado
// para edición de ítems/atributos hasta que se regrese. NO bloquea el cobro.
function assertNotTransferred(
  order: { transferredSessionId: number | null },
  orderId: string,
) {
  if (order.transferredSessionId != null) {
    throw new Error(
      `El pedido ${orderId} está transferido a caja y bloqueado. Debe regresarse para editarlo.`
    );
  }
}


// ── Impuestos de la línea ──────────────────────────────────────────────────────

// Resuelve precio e impuestos de un producto igual que lo hace createOrder, para que
// un ítem agregado después a la comanda no quede con otro precio ni sin taxSnapshot.
async function resolveChannelPricing(
  db: ReturnType<typeof getTenantDb>,
  order: { branchId: number; salesChannelId: number | null },
  product: typeof products.$inferSelect,
) {
  const [branch] = await db.select({ taxes: branches.taxes }).from(branches).where(eq(branches.id, order.branchId)).limit(1);

  const [channelPrice] = order.salesChannelId
    ? await db.select().from(productSalesChannelPrices).where(and(
        eq(productSalesChannelPrices.salesChannelId, order.salesChannelId),
        eq(productSalesChannelPrices.productId, product.id),
      )).limit(1)
    : [undefined];

  const unitPrice = toNum(
    channelPrice?.isActive
      ? (channelPrice.discountPrice ?? channelPrice.price)
      : (product.discountPrice ?? product.price)
  );

  return {
    unitPrice,
    packagingFee: toNum(product.packagingFee ?? 0),
    taxes: resolveEffectiveTaxes(
      (branch?.taxes ?? null) as TaxConfig[] | null,
      (channelPrice?.taxes ?? null) as TaxConfig[] | null,
    ),
  };
}

// Recalcula los importes de un taxSnapshot ya congelado contra un nuevo bruto de línea
// (cambio de cantidad, anulación parcial). Conserva las tasas históricas del snapshot:
// no vuelve a leer la sucursal, porque el ítem ya se vendió con esas tasas.
function rescaleTaxSnapshot(
  snapshot: TaxSnapshotEntry[] | null | undefined,
  grossAmount: number,
  quantity: number,
): TaxSnapshotEntry[] | null {
  if (!snapshot?.length) return null;
  return resolveLineTaxes(grossAmount, quantity, snapshot as TaxConfig[]).taxSnapshot;
}

export async function recalcOrderTotals(
  db: ReturnType<typeof getTenantDb>,
  orderId: string
) {
  // Excluir ítems anulados (soft-delete): no cuentan para los totales.
  const ois = await db.select().from(orderItems).where(and(eq(orderItems.orderId, orderId), isNull(orderItems.deletedAt)));
  const subtotal = ois.reduce((s, i) => s + toNum(i.totalPrice), 0);
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  const deliveryFee = toNum((order as any)?.deliveryFee ?? '0');
  const splits = await db.select({ retentionAmount: orderSplits.retentionAmount }).from(orderSplits).where(eq(orderSplits.orderId, orderId));
  const retentionAmount = splits.length > 0
    ? roundMoney(splits.reduce((sum, split) => sum + toNum(split.retentionAmount), 0))
    : roundMoney(((subtotal + deliveryFee) * toNum((order as any)?.retentionPercentage ?? '0')) / 100);
  const total = roundMoney(subtotal + deliveryFee + retentionAmount);

  // Re-agrega el desglose de impuestos desde los taxSnapshot vigentes: sin esto el
  // pedido conserva el breakdown del momento de creación y deja de cuadrar con las
  // líneas apenas se agrega, anula o cambia de cantidad un ítem.
  const taxBreakdown = aggregateTaxBreakdown(
    ois.map((i) => i.taxSnapshot as TaxSnapshotEntry[] | null)
  );

  await db
    .update(orders)
    .set({
      subtotal: String(roundMoney(subtotal)),
      retentionAmount: String(retentionAmount),
      total: String(total),
      taxBreakdown: taxBreakdown as any,
      updatedAt: new Date(),
    })
    .where(eq(orders.id, orderId));
}

// ── Edit order item ────────────────────────────────────────────────────────────

export type EditAction = 'add' | 'remove' | 'update_qty';

export interface EditOrderItemInput {
  action: EditAction;
  orderItemId?: number;
  productId?: number;
  quantity?: number;
  selectedAlternatives?: { name: string; extraPrice: number }[];
  extras?: { extraId: number; qty: number }[];
  notes?: string;
}

/**
 * Ajusta la descarga de insumos al pedido editado (ver syncOrderDischarge). El ítem ya se guardó:
 * un fallo de almacén no debe deshacer la edición del mozo, solo se registra.
 */
async function syncDischargeSafe(orderId: string) {
  try {
    const r = await syncOrderDischarge(orderId);
    if (r.warnings.length) console.warn(`[stock] Pedido ${orderId}: ${r.warnings.join(' · ')}`);
  } catch (e) {
    console.error(`[stock] No se pudo ajustar la descarga del pedido ${orderId}`, e);
  }
}

export async function editOrderItem(orderId: string, input: EditOrderItemInput, actor?: AuditActor) {
  const db = getTenantDb();

  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) throw new Error(`Pedido ${orderId} no encontrado`);
  assertNotTransferred(order, orderId);
  // Un pedido ya listo en cocina admite AGREGAR productos (la mesa pide algo más):
  // al agregar, el pedido vuelve a la cola de cocina (ver syncOrderPreparation).
  const addingToReadyOrder = input.action === 'add' && order.status === 'ready_for_pickup';
  if (!addingToReadyOrder) assertEditable(order.status, orderId);
  // Los productos agregados después entran a precio normal sin perder el descuento previo.

  switch (input.action) {
    case 'add': {
      if (!input.productId || !input.quantity || input.quantity <= 0) {
        throw new Error('Para agregar un item se requiere productId y quantity > 0');
      }
      const [product] = await db
        .select()
        .from(products)
        .where(and(eq(products.id, input.productId), eq(products.isActive, true)));
      if (!product) throw new Error('Producto no encontrado o inactivo');
      assertStockAvailable(product, input.quantity!);

      const alternativesExtra = (input.selectedAlternatives ?? [])
        .reduce((s: number, a: any) => s + toNum(a.extraPrice) * input.quantity!, 0);

      // Extras por unidad del producto, con unidades gratis y reglas del producto (ver extras-pricing)
      const pricedExtras = await priceOrderItemExtras(db, product, input.quantity!, input.extras ?? [], { validate: true });
      const extrasTotal = pricedExtras.total;

      // Mismo criterio de precio e impuestos que createOrder: precio del canal de
      // venta del pedido (no el precio base del producto) y taxSnapshot congelado.
      const pricing = await resolveChannelPricing(db, order, product);
      const unitPrice = pricing.unitPrice;
      const totalPrice = roundMoney(
        unitPrice * input.quantity! +
        alternativesExtra +
        extrasTotal +
        pricing.packagingFee * input.quantity!
      );
      const lineTax = resolveLineTaxes(totalPrice, input.quantity!, pricing.taxes);

      const [newItem] = await db
        .insert(orderItems)
        .values({
          orderId,
          productId: product.id,
          salesChannelId: order.salesChannelId ?? null,
          productName: product.name,
          shortName: product.shortName ?? null,
          unitPrice: String(unitPrice),
          quantity: input.quantity,
          selectedAlternatives: input.selectedAlternatives ?? [],
          packagingFee: String(pricing.packagingFee),
          notes: input.notes ?? null,
          totalPrice: String(totalPrice),
          taxSnapshot: lineTax.taxSnapshot,
        })
        .returning();

      if (pricedExtras.rows.length) {
        await db.insert(orderItemExtras).values(pricedExtras.rows.map((r) => ({ ...r, orderItemId: newItem.id })));
      }

      await adjustProductStock(db, product.id, -input.quantity!);
      await recalcOrderTotals(db, orderId);

      await syncDischargeSafe(orderId);

      if (addingToReadyOrder) await syncOrderPreparation(db, orderId);

      return newItem;
    }

    case 'remove': {
      if (!input.orderItemId) throw new Error('Para eliminar se requiere orderItemId');
      const [oi] = await db.select().from(orderItems).where(eq(orderItems.id, input.orderItemId));
      if (!oi || oi.orderId !== orderId) throw new Error('Item no encontrado en el pedido');

      // Soft-delete + registro auditable pre/post cocina (conserva trazabilidad en orders_items_deleted)
      await db.update(orderItems).set({ deletedAt: new Date() }).where(eq(orderItems.id, input.orderItemId));
      await db.insert(ordersItemsDeleted).values({
        branchId: order.branchId,
        orderId,
        orderItemId: oi.id,
        quantity: oi.quantity,
        wasSentToKitchen: oi.sentToKitchen,
        productNameSnapshot: oi.productName,
        unitPriceSnapshot: oi.unitPrice,
        motivo: oi.sentToKitchen ? 'Eliminado tras envío a cocina' : 'Eliminado antes de enviar a cocina',
        deletedById: actor?.userId ?? null,
        authorizedById: null,
      });

      if (oi.productId) await adjustProductStock(db, oi.productId, oi.quantity);
      await recalcOrderTotals(db, orderId);
      if (oi.splitId) await recalcSplitTotals(db, oi.splitId);
      await syncOrderDiscountTotals(db, orderId, oi.splitId);
      await syncDischargeSafe(orderId);
      return { removed: input.orderItemId };
    }

    case 'update_qty': {
      if (!input.orderItemId || !input.quantity || input.quantity <= 0) {
        throw new Error('Para modificar cantidad se requiere orderItemId y quantity > 0');
      }
      const [oi] = await db.select().from(orderItems).where(eq(orderItems.id, input.orderItemId));
      if (!oi || oi.orderId !== orderId) throw new Error('Item no encontrado en el pedido');

      const prevQty = oi.quantity;
      const delta = input.quantity - prevQty;

      if (delta > 0 && oi.productId) {
        const [product] = await db.select().from(products).where(eq(products.id, oi.productId));
        if (product) assertStockAvailable(product, delta);
      }

      // El total de la línea incluye extras, alternativas, envase y descuento prorrateado:
      // se escala por unidad para conservar tanto los extras como el descuento de esa línea.
      const perUnitTotal = prevQty > 0 ? toNum(oi.totalPrice) / prevQty : toNum(oi.unitPrice);
      const newTotalPrice = roundMoney(perUnitTotal * input.quantity);
      const newDiscountAmount = prevQty > 0
        ? roundMoney((toNum(oi.discountAmount) * input.quantity) / prevQty, 2)
        : 0;
      const newTaxSnapshot = rescaleTaxSnapshot(
        oi.taxSnapshot as TaxSnapshotEntry[] | null,
        newTotalPrice,
        input.quantity,
      );

      const [updatedItem] = await db
        .update(orderItems)
        .set({
          quantity: input.quantity,
          totalPrice: newTotalPrice.toFixed(2),
          discountAmount: newDiscountAmount.toFixed(2),
          discountScope: newDiscountAmount > 0 ? oi.discountScope : null,
          ...(newTaxSnapshot ? { taxSnapshot: newTaxSnapshot as any } : {}),
        })
        .where(eq(orderItems.id, input.orderItemId))
        .returning();

      // Los extras son por unidad: su importe cobrado se escala con la cantidad
      if (prevQty > 0 && delta !== 0) {
        await db.update(orderItemExtras)
          .set({ totalPrice: sql`ROUND(${orderItemExtras.totalPrice} * ${input.quantity}::numeric / ${prevQty}, 2)` })
          .where(eq(orderItemExtras.orderItemId, input.orderItemId));
      }
      if (oi.productId && delta !== 0) await adjustProductStock(db, oi.productId, -delta);
      await recalcOrderTotals(db, orderId);
      if (oi.splitId) await recalcSplitTotals(db, oi.splitId);
      await syncOrderDiscountTotals(db, orderId, oi.splitId);

      if (delta !== 0) await syncDischargeSafe(orderId);

      return updatedItem;
    }

    default:
      throw new Error('Acción no válida. Use: add | remove | update_qty');
  }
}

// ── Anulación: motivo (catálogo/libre) + contraseña de autorización ──────────────

// skipPassword: el usuario tiene seguridad.anular_sin_contrasena (lo resuelve el controller).
// requireAuthorization: el usuario no tiene permiso para anular; se exige autorización aunque la caja no la pida.
// authCode: código de 6 dígitos de la autorización remota por WhatsApp (alternativa a la contraseña).
export interface DeleteOpts { reasonId?: number; motivo?: string; password?: string; authCode?: string; skipPassword?: boolean; requireAuthorization?: boolean; }

// Caja cuyas activaciones rigen la anulación. Mismo criterio que el POS (MenuPage →
// effectiveRegisterId): la del turno propio del actor; si no tiene (mozo, o sin turno), la
// primera caja activa de la sucursal (por nombre) con turno abierto y, si no hay ninguna,
// la primera caja activa. Antes solo se miraba el turno propio: sin turno no se exigían
// catálogo ni contraseña y el motivo del listado que enviaba el POS se rechazaba.
async function resolveActivationRegisterId(
  db: ReturnType<typeof getTenantDb>,
  actorUserId: number | undefined,
  branchId: number,
): Promise<number | null> {
  const own = actorUserId ? await getActiveSessionForUser(actorUserId) : null;
  if (own?.registerId != null) return own.registerId;

  const activeRegisters = await db
    .select({ id: cashRegisters.id })
    .from(cashRegisters)
    .where(and(eq(cashRegisters.branchId, branchId), eq(cashRegisters.isActive, true)))
    .orderBy(cashRegisters.name);
  if (activeRegisters.length === 0) return null;

  const openRows = await db
    .select({ registerId: cashSessions.registerId })
    .from(cashSessions)
    .where(and(inArray(cashSessions.registerId, activeRegisters.map((r) => r.id)), eq(cashSessions.status, 'open')));
  const withOpenShift = new Set(openRows.map((r) => r.registerId));
  return (activeRegisters.find((r) => withOpenShift.has(r.id)) ?? activeRegisters[0]).id;
}

// Resuelve el motivo y la autorización según las activaciones de la caja efectiva.
// Lanza error si falta el motivo/contraseña exigidos.
async function resolveDeleteAuthorization(
  db: ReturnType<typeof getTenantDb>,
  actorUserId: number | undefined,
  branchId: number,
  opts: DeleteOpts,
  codes: { reasonCatalog: string; password: string },
  target: VoidTarget,
): Promise<{ reasonId: number | null; motivo: string | null; authorizedById: number | null }> {
  let effective: Record<string, boolean> = {};
  const registerId = await resolveActivationRegisterId(db, actorUserId, branchId);
  if (registerId != null) effective = await resolveForRegister(registerId);

  // Motivo: del catálogo (order_cancel de la sucursal) si la activación está ON; si no, libre.
  let reasonId: number | null = null;
  let motivo: string | null = (opts.motivo ?? '').trim() || null;
  if (effective[codes.reasonCatalog]) {
    if (!opts.reasonId) throw new Error('Debes seleccionar un motivo del listado');
    const [r] = await db.select().from(reasons)
      .where(and(eq(reasons.id, opts.reasonId), eq(reasons.branchId, branchId), eq(reasons.type, 'order_cancel')));
    if (!r) throw new Error('Motivo inválido');
    reasonId = r.id;
    motivo = r.description;
  } else if (!motivo && opts.reasonId) {
    // Catálogo no exigido, pero llegó un motivo del listado: se acepta igual
    const [r] = await db.select().from(reasons)
      .where(and(eq(reasons.id, opts.reasonId), eq(reasons.branchId, branchId), eq(reasons.type, 'order_cancel')));
    if (!r) throw new Error('Motivo inválido');
    reasonId = r.id;
    motivo = r.description;
  } else if (!motivo) {
    throw new Error('Debes indicar un motivo');
  }

  // Autorización (contraseña de supervisor o código por WhatsApp) si la activación está ON, salvo
  // quien puede anular sin ella; o siempre, si el usuario no tiene permiso para anular.
  let authorizedById: number | null = null;
  if (opts.requireAuthorization || (effective[codes.password] && !opts.skipPassword)) {
    authorizedById = await authorizeVoid(target, { password: opts.password, authCode: opts.authCode }, actorUserId);
    if (!authorizedById) {
      throw new Error(opts.authCode
        ? 'Contraseña de autorización inválida o código vencido o ya usado. Si el código venció, solicita uno nuevo.'
        : 'Contraseña de autorización inválida');
    }
  }

  return { reasonId, motivo, authorizedById };
}

// ── Cancel order ───────────────────────────────────────────────────────────────

export async function cancelOrder(orderId: string, actor?: AuditActor, opts: DeleteOpts = {}) {
  const db = getTenantDb();

  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) throw new Error(`Pedido ${orderId} no encontrado`);

  assertNotTransferred(order, orderId);
  if (order.status === 'cancelled') throw new Error('El pedido ya está anulado');
  if (order.status === 'completed') throw new Error('No se puede anular un pedido completado');

  // Con un comprobante vigente el pedido se anula desde Documentos (nota de crédito /
  // anulación con "anular pedido"); si no, la boleta o factura seguiría válida ante SUNAT.
  // Las notas de crédito no cuentan: son la anulación de otro comprobante.
  const [activeDoc] = await db
    .select({ documentNumber: billingDocuments.documentNumber })
    .from(billingDocuments)
    .where(and(
      eq(billingDocuments.orderId, orderId),
      eq(billingDocuments.status, 'issued'),
      sql`${billingDocuments.documentType} <> 'nota_de_credito'`,
    ))
    .limit(1);
  if (activeDoc) {
    throw new Error(`El pedido tiene el comprobante ${activeDoc.documentNumber} emitido: anúlalo primero desde Documentos y luego podrás anular el pedido`);
  }

  const gate = await resolveDeleteAuthorization(db, actor?.userId, order.branchId, opts, {
    reasonCatalog: 'ORDER_DELETE_REASON_CATALOG',
    password: 'PASSWORD_DELETE_ORDER',
  }, { type: 'order', orderId });

  await reverseDischargeForOrder(orderId);
  await restoreProductStockForOrder(db, orderId);

  // Revertir el ingreso de caja si el pedido estaba cobrado. No bloquea la cancelación.
  try {
    await reverseOrderSaleMovement(orderId, actor);
  } catch (e) {
    console.error('No se pudo revertir el ingreso de caja del pedido', orderId, e);
  }

  const [updated] = await db
    .update(orders)
    .set({
      status: 'cancelled',
      ...(order.paymentStatus !== 'unpaid' ? {
        paymentStatus: 'unpaid' as const,
        paymentMethod: null,
        paymentMethodId: null,
        collectedSessionId: null,
        retentionPercentage: '0.00',
        retentionAmount: '0.00',
        tipAmount: '0.00',
      } : {}),
      motivo: gate.motivo,
      reasonId: gate.reasonId,
      deletedDate: new Date(),
      deletedById: actor?.userId ?? null,
      authorizedById: gate.authorizedById,
      updatedAt: new Date(),
    })
    .where(eq(orders.id, orderId))
    .returning();

  if (updated?.tableId) {
    await db.update(tables).set({
      statusCode: 'dirty',
      statusUpdatedAt: new Date(),
      updatedAt: new Date(),
    }).where(eq(tables.id, updated.tableId));
  }

  return updated;
}

// ── Anular ítem enviado (soft-delete) ────────────────────────────────────────────

export async function annulOrderItem(
  orderId: string,
  orderItemId: number,
  actor?: AuditActor,
  opts: DeleteOpts = {},
  quantity?: number,
) {
  const db = getTenantDb();

  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) throw new Error(`Pedido ${orderId} no encontrado`);
  assertNotTransferred(order, orderId);
  assertEditable(order.status, orderId);

  const [oi] = await db.select().from(orderItems).where(eq(orderItems.id, orderItemId));
  if (!oi || oi.orderId !== orderId) throw new Error('Ítem no encontrado en el pedido');
  if (oi.deletedAt) throw new Error('El ítem ya está anulado');

  // Cantidad a anular: si no se indica (o cubre toda la línea) → anulación total.
  // Si es menor → anulación parcial (la línea conserva el resto).
  const annulQty = (quantity == null || quantity >= oi.quantity)
    ? oi.quantity
    : Math.floor(quantity);
  if (annulQty <= 0) throw new Error('La cantidad a anular debe ser mayor a 0');
  if (annulQty > oi.quantity) throw new Error('La cantidad a anular supera la del ítem');
  const isPartial = annulQty < oi.quantity;

  const gate = await resolveDeleteAuthorization(db, actor?.userId, order.branchId, opts, {
    reasonCatalog: 'ORDER_PRODUCT_DELETE_REASON_CATALOG',
    password: 'PASSWORD_DELETE_PRODUCT',
  }, { type: 'item', orderId, orderItemId });

  if (oi.productId) await adjustProductStock(db, oi.productId, annulQty);

  if (isPartial) {
    // Anulación parcial: la línea conserva el resto; prorratea totalPrice (con extras),
    // discountAmount e impuestos según la proporción de unidades restantes.
    const remaining = oi.quantity - annulQty;
    const ratio = oi.quantity > 0 ? remaining / oi.quantity : 0;
    const newTotalPrice = roundMoney(toNum(oi.totalPrice) * ratio, 2);
    const newDiscountAmount = roundMoney(toNum(oi.discountAmount) * ratio, 2);
    const newTaxSnapshot = rescaleTaxSnapshot(
      oi.taxSnapshot as TaxSnapshotEntry[] | null,
      newTotalPrice,
      remaining,
    );
    await db.update(orderItems)
      .set({
        quantity: remaining,
        totalPrice: newTotalPrice.toFixed(2),
        discountAmount: newDiscountAmount.toFixed(2),
        discountScope: newDiscountAmount > 0 ? oi.discountScope : null,
        ...(newTaxSnapshot ? { taxSnapshot: newTaxSnapshot as any } : {}),
      })
      .where(eq(orderItems.id, orderItemId));
    await db.update(orderItemExtras)
      .set({ totalPrice: sql`ROUND(${orderItemExtras.totalPrice} * ${remaining}::numeric / ${oi.quantity}, 2)` })
      .where(eq(orderItemExtras.orderItemId, orderItemId));
  } else {
    // Anulación total: soft-delete de la línea (la fila se conserva con deleted_at).
    await db.update(orderItems).set({ deletedAt: new Date() }).where(eq(orderItems.id, orderItemId));
  }

  await db.insert(ordersItemsDeleted).values({
    branchId: order.branchId,
    orderId,
    orderItemId,
    quantity: annulQty,
    wasSentToKitchen: oi.sentToKitchen,
    productNameSnapshot: oi.productName,
    unitPriceSnapshot: oi.unitPrice,
    reasonId: gate.reasonId,
    motivo: gate.motivo,
    deletedById: actor?.userId ?? null,
    authorizedById: gate.authorizedById,
  });

  await recalcOrderTotals(db, orderId);
  if (oi.splitId) {
    await recalcSplitTotals(db, oi.splitId);
  }
  await syncOrderDiscountTotals(db, orderId, oi.splitId);
  // La descarga sigue a los ítems vigentes: repone los insumos de la porción anulada
  await syncDischargeSafe(orderId);
  return { annulled: orderItemId, quantity: annulQty, partial: isPartial };
}

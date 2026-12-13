import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import {
  orderItems,
  orders,
  orderSplits,
  tables,
  users,
} from '../../../../../db/tenant/schema';
import { getTenantDb } from '../../../../../utils/tenant-context';
import { writeAuditLog } from '../warehouse/shared/audit.service';
import type { AuditActor } from '../warehouse/types';

function toNum(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function round2(n: number): string {
  return (Math.round(n * 100) / 100).toFixed(2);
}

async function resolveActorName(actor?: AuditActor): Promise<string> {
  if (actor?.userName) return actor.userName;
  if (actor?.userId) {
    const db = getTenantDb();
    const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, actor.userId));
    if (u?.name) return u.name;
  }
  return 'sistema';
}

// ── 1. UNIR MESAS (CUENTAS AGRUPADAS / MERGE) ──────────────────────────────────
export async function mergeOrdersIntoTarget(
  targetOrderId: string,
  sourceOrderIds: string[],
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const uniqueSources = [...new Set(sourceOrderIds.filter((id) => id && id !== targetOrderId))];
  if (uniqueSources.length === 0) {
    throw new Error('Selecciona al menos una mesa/pedido adicional para unir');
  }

  const [target] = await db.select().from(orders).where(eq(orders.id, targetOrderId));
  if (!target) throw new Error('Pedido destino no encontrado');
  if (target.status === 'cancelled' || target.status === 'completed') {
    throw new Error('El pedido destino ya está cerrado o anulado');
  }
  if (target.paymentStatus === 'paid') {
    throw new Error('No se pueden unir pedidos a una cuenta ya cobrada');
  }
  if (target.transferredSessionId != null) {
    throw new Error('El pedido destino está transferido a caja; devuélvelo antes de unir mesas');
  }

  const sourceOrders = await db.select().from(orders).where(inArray(orders.id, uniqueSources));
  if (sourceOrders.length !== uniqueSources.length) {
    throw new Error('Uno o más pedidos origen no fueron encontrados');
  }

  for (const src of sourceOrders) {
    if (src.branchId !== target.branchId) {
      throw new Error('Solo se pueden unir pedidos de la misma sucursal');
    }
    if (src.salesChannelId !== target.salesChannelId) {
      throw new Error(
        `No se puede unir ${src.tableName || src.trackingCode || src.id} porque pertenece a otro canal de venta (${src.salesChannelName || 'distinto'}). Por regla de precios, solo se unen pedidos del mismo canal.`,
      );
    }
    if (src.status === 'cancelled' || src.status === 'completed' || src.paymentStatus === 'paid') {
      throw new Error(`El pedido ${src.tableName || src.trackingCode || src.id} ya está cerrado, anulado o pagado`);
    }
    if (src.transferredSessionId != null) {
      throw new Error(`El pedido ${src.tableName || src.trackingCode || src.id} está transferido a caja`);
    }
  }

  // Verificar que ninguno tenga splits pagados
  const paidSplits = await db
    .select({ id: orderSplits.id, orderId: orderSplits.orderId })
    .from(orderSplits)
    .where(and(inArray(orderSplits.orderId, [targetOrderId, ...uniqueSources]), eq(orderSplits.paymentStatus, 'paid')));
  if (paidSplits.length > 0) {
    throw new Error('No se pueden unir cuentas que ya tienen divisiones pagadas');
  }

  const actorName = await resolveActorName(actor);
  const now = new Date();

  const result = await db.transaction(async (tx) => {
    // Mover todos los ítems activos de los pedidos origen al pedido destino
    await tx
      .update(orderItems)
      .set({ orderId: targetOrderId, splitId: null })
      .where(and(inArray(orderItems.orderId, uniqueSources), isNull(orderItems.deletedAt)));

    // Recalcular subtotal y total del pedido destino con todos sus ítems activos
    const allTargetItems = await tx
      .select()
      .from(orderItems)
      .where(and(eq(orderItems.orderId, targetOrderId), isNull(orderItems.deletedAt)));

    const newSubtotal = allTargetItems.reduce((acc, i) => acc + toNum(i.totalPrice), 0);
    const deliveryFee = toNum(target.deliveryFee);
    const newTotal = Math.max(0, newSubtotal + deliveryFee);

    const addedAdults = sourceOrders.reduce((acc, s) => acc + (s.paxAdults ?? 0), 0);
    const addedChildren = sourceOrders.reduce((acc, s) => acc + (s.paxChildren ?? 0), 0);
    const nextAdults = target.paxAdults != null || addedAdults > 0 ? (target.paxAdults ?? 0) + addedAdults : null;
    const nextChildren = target.paxChildren != null || addedChildren > 0 ? (target.paxChildren ?? 0) + addedChildren : null;

    const mergedNames = sourceOrders.map((s) => s.tableName || s.trackingCode || s.id).join(', ');

    const [updatedTarget] = await tx
      .update(orders)
      .set({
        subtotal: round2(newSubtotal),
        total: round2(newTotal),
        paxAdults: nextAdults,
        paxChildren: nextChildren,
        updatedAt: now,
      })
      .where(eq(orders.id, targetOrderId))
      .returning();

    // Cerrar pedidos origen con trazabilidad y liberar sus mesas
    for (const src of sourceOrders) {
      await tx
        .update(orders)
        .set({
          status: 'cancelled',
          mergedIntoOrderId: targetOrderId,
          motivo: `Unido a ${target.tableName || target.trackingCode || target.id}`,
          deletedDate: now,
          deletedById: actor?.userId ?? null,
          updatedAt: now,
        })
        .where(eq(orders.id, src.id));

      if (src.tableId != null && src.tableId !== target.tableId) {
        // Solo liberar mesa si no tiene otros pedidos abiertos distintos
        const otherOpen = await tx
          .select({ id: orders.id })
          .from(orders)
          .where(
            and(
              eq(orders.tableId, src.tableId),
              ne(orders.id, src.id),
              inArray(orders.status, ['pending', 'confirmed', 'preparing', 'ready_for_pickup']),
            ),
          )
          .limit(1);
        if (otherOpen.length === 0) {
          await tx
            .update(tables)
            .set({ statusCode: 'available', statusUpdatedAt: now, updatedAt: now })
            .where(eq(tables.id, src.tableId));
        }
      }
    }

    return { updatedTarget, mergedNames };
  });

  await writeAuditLog({
    tableName: 'orders',
    operation: 'UPDATE',
    recordId: 0,
    beforeData: { targetOrderId, sourceOrderIds: uniqueSources },
    afterData: {
      targetOrderId,
      mergedTables: result.mergedNames,
      newTotal: result.updatedTarget.total,
    },
    userId: actor?.userId,
    userName: actorName,
    module: 'pedidos',
    description: `Unió ${result.mergedNames} en pedido ${target.trackingCode || target.id} (nuevo total S/ ${result.updatedTarget.total})`,
    ipAddress: actor?.ip ?? null,
  });

  return result.updatedTarget;
}

// ── 2. CAMBIO DE MOZO (SOLO ADMIN / JEFE DE MOZOS) ─────────────────────────────
export async function changeOrderWaiter(
  orderId: string,
  waiterId: number | null,
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) throw new Error('Pedido no encontrado');
  if (order.status === 'cancelled' || order.status === 'completed') {
    throw new Error('No se puede cambiar el mozo de un pedido cerrado o anulado');
  }

  let newWaiterName: string | null = null;
  if (waiterId != null) {
    const [w] = await db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, waiterId));
    if (!w) throw new Error('El mozo seleccionado no existe');
    newWaiterName = w.name;
  }

  const [updated] = await db
    .update(orders)
    .set({ waiterId, updatedAt: new Date() })
    .where(eq(orders.id, orderId))
    .returning();

  const actorName = await resolveActorName(actor);
  await writeAuditLog({
    tableName: 'orders',
    operation: 'UPDATE',
    recordId: 0,
    beforeData: { orderId, waiterId: order.waiterId },
    afterData: { orderId, waiterId, waiterName: newWaiterName },
    userId: actor?.userId,
    userName: actorName,
    module: 'pedidos',
    description: `Cambió mozo del pedido ${order.trackingCode || order.id} a ${newWaiterName || 'Sin asignar'}`,
    ipAddress: actor?.ip ?? null,
  });

  return updated;
}

// ── 3. HOLD & FIRE (TIEMPOS DE COCINA + MARCHAR FLEXIBLE) ──────────────────────
export async function updateOrderItemCourse(
  orderId: string,
  itemId: number,
  input: { courseNumber?: number; isHeld?: boolean },
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const [item] = await db
    .select()
    .from(orderItems)
    .where(and(eq(orderItems.id, itemId), eq(orderItems.orderId, orderId), isNull(orderItems.deletedAt)));
  if (!item) throw new Error('Ítem del pedido no encontrado');
  if (input.isHeld === true && item.preparedQty > 0) {
    throw new Error('No se puede retener un ítem que cocina ya empezó a preparar');
  }

  const courseNumber =
    input.courseNumber != null
      ? Math.max(1, Math.min(3, Math.floor(input.courseNumber)))
      : item.courseNumber;
  const isHeld = input.isHeld !== undefined ? Boolean(input.isHeld) : item.isHeld;

  const [updated] = await db
    .update(orderItems)
    .set({
      courseNumber,
      isHeld,
      ...(isHeld === false && item.isHeld ? { sentToKitchen: true, sentToKitchenAt: new Date(), firedAt: new Date() } : {}),
    })
    .where(eq(orderItems.id, itemId))
    .returning();

  const actorName = await resolveActorName(actor);
  await writeAuditLog({
    tableName: 'order_items',
    operation: 'UPDATE',
    recordId: itemId,
    beforeData: { courseNumber: item.courseNumber, isHeld: item.isHeld },
    afterData: { courseNumber: updated.courseNumber, isHeld: updated.isHeld },
    userId: actor?.userId,
    userName: actorName,
    module: 'pedidos',
    description: `${isHeld ? 'Retuvo (Hold)' : 'Configuró'} ítem "${item.productName}" en ${courseNumber}° tiempo`,
    ipAddress: actor?.ip ?? null,
  });

  return updated;
}

export async function fireOrderItems(
  orderId: string,
  input: { itemIds?: number[]; courseNumber?: number } = {},
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) throw new Error('Pedido no encontrado');
  if (order.status === 'cancelled' || order.status === 'completed') {
    throw new Error('No se pueden marchar ítems en un pedido cerrado o anulado');
  }

  const conditions = [
    eq(orderItems.orderId, orderId),
    isNull(orderItems.deletedAt),
    eq(orderItems.isHeld, true),
  ];
  if (input.itemIds && input.itemIds.length > 0) {
    conditions.push(inArray(orderItems.id, input.itemIds));
  } else if (input.courseNumber != null) {
    conditions.push(eq(orderItems.courseNumber, input.courseNumber));
  }

  const now = new Date();
  const fired = await db
    .update(orderItems)
    .set({
      isHeld: false,
      sentToKitchen: true,
      sentToKitchenAt: now,
      firedAt: now,
    })
    .where(and(...conditions))
    .returning();

  if (fired.length === 0) {
    throw new Error('No hay ítems retenidos (Hold) que coincidan para marchar');
  }

  // Asegurar que la orden esté al menos en confirmed/preparing para aparecer en KDS
  if (order.status === 'pending') {
    await db
      .update(orders)
      .set({ status: 'confirmed', updatedAt: now })
      .where(eq(orders.id, orderId));
  }

  const actorName = await resolveActorName(actor);
  await writeAuditLog({
    tableName: 'orders',
    operation: 'UPDATE',
    recordId: 0,
    afterData: { orderId, firedItemIds: fired.map((i) => i.id), courseNumber: input.courseNumber ?? null },
    userId: actor?.userId,
    userName: actorName,
    module: 'pedidos',
    description: `Marchó (Fire) ${fired.length} ítem(s) a cocina en pedido ${order.trackingCode || order.id}`,
    ipAddress: actor?.ip ?? null,
  });

  return { firedCount: fired.length, items: fired };
}

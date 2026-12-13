import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import {
  deliveryZones,
  driverSettlements,
  orders,
  orderPayments,
  users,
  userRoles,
  roles,
  cashSessions,
} from '@/db/tenant/schema';
import { getTenantDb } from '@/utils/tenant-context';
import { writeAuditLog } from '../warehouse/shared/audit.service';

export interface DeliveryActor {
  userId?: number;
  username?: string;
}

const toMoney = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
};

// ─────────────────────────────────────────────────────────────────────────────
// 1. ZONAS Y TARIFAS DE DELIVERY
// ─────────────────────────────────────────────────────────────────────────────

export async function listDeliveryZones(branchId: number, includeInactive = false) {
  const db = getTenantDb();
  const conds = [eq(deliveryZones.branchId, branchId)];
  if (!includeInactive) conds.push(eq(deliveryZones.isActive, true));

  return db
    .select()
    .from(deliveryZones)
    .where(and(...conds))
    .orderBy(asc(deliveryZones.sortOrder), asc(deliveryZones.name));
}

export async function createDeliveryZone(input: {
  branchId: number;
  name: string;
  code?: string | null;
  deliveryFee: number;
  freeDeliveryThreshold?: number | null;
  minOrderAmount?: number | null;
  estimatedMinutes?: number;
  coverageNotes?: string | null;
  isActive?: boolean;
  sortOrder?: number;
}) {
  const db = getTenantDb();
  const name = input.name.trim();
  if (!name) throw new Error('El nombre de la zona es obligatorio');
  if (input.deliveryFee < 0) throw new Error('La tarifa de envío no puede ser negativa');

  const [created] = await db
    .insert(deliveryZones)
    .values({
      branchId: input.branchId,
      name,
      code: input.code?.trim() || null,
      deliveryFee: toMoney(input.deliveryFee).toFixed(2),
      freeDeliveryThreshold:
        input.freeDeliveryThreshold != null && input.freeDeliveryThreshold > 0
          ? toMoney(input.freeDeliveryThreshold).toFixed(2)
          : null,
      minOrderAmount:
        input.minOrderAmount != null && input.minOrderAmount > 0
          ? toMoney(input.minOrderAmount).toFixed(2)
          : null,
      estimatedMinutes: Math.max(5, Math.min(240, Math.round(input.estimatedMinutes ?? 30))),
      coverageNotes: input.coverageNotes?.trim() || null,
      isActive: input.isActive ?? true,
      sortOrder: input.sortOrder ?? 0,
    })
    .returning();

  return created;
}

export async function updateDeliveryZone(
  id: number,
  input: Partial<{
    name: string;
    code: string | null;
    deliveryFee: number;
    freeDeliveryThreshold: number | null;
    minOrderAmount: number | null;
    estimatedMinutes: number;
    coverageNotes: string | null;
    isActive: boolean;
    sortOrder: number;
  }>,
) {
  const db = getTenantDb();
  const setData: Record<string, unknown> = { updatedAt: new Date() };
  if (input.name !== undefined) {
    const trimmed = input.name.trim();
    if (!trimmed) throw new Error('El nombre de la zona es obligatorio');
    setData.name = trimmed;
  }
  if (input.code !== undefined) setData.code = input.code?.trim() || null;
  if (input.deliveryFee !== undefined) {
    if (input.deliveryFee < 0) throw new Error('La tarifa de envío no puede ser negativa');
    setData.deliveryFee = toMoney(input.deliveryFee).toFixed(2);
  }
  if (input.freeDeliveryThreshold !== undefined) {
    setData.freeDeliveryThreshold =
      input.freeDeliveryThreshold != null && input.freeDeliveryThreshold > 0
        ? toMoney(input.freeDeliveryThreshold).toFixed(2)
        : null;
  }
  if (input.minOrderAmount !== undefined) {
    setData.minOrderAmount =
      input.minOrderAmount != null && input.minOrderAmount > 0
        ? toMoney(input.minOrderAmount).toFixed(2)
        : null;
  }
  if (input.estimatedMinutes !== undefined) {
    setData.estimatedMinutes = Math.max(5, Math.min(240, Math.round(input.estimatedMinutes)));
  }
  if (input.coverageNotes !== undefined) setData.coverageNotes = input.coverageNotes?.trim() || null;
  if (input.isActive !== undefined) setData.isActive = input.isActive;
  if (input.sortOrder !== undefined) setData.sortOrder = input.sortOrder;

  const [updated] = await db
    .update(deliveryZones)
    .set(setData)
    .where(eq(deliveryZones.id, id))
    .returning();

  if (!updated) throw new Error('Zona de delivery no encontrada');
  return updated;
}

export async function deleteDeliveryZone(id: number) {
  const db = getTenantDb();
  const [updated] = await db
    .update(deliveryZones)
    .set({ isActive: false, updatedAt: new Date() })
    .where(eq(deliveryZones.id, id))
    .returning();
  if (!updated) throw new Error('Zona de delivery no encontrada');
  return updated;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. TABLERO DE DESPACHO Y ASIGNACIÓN DE MOTORIZADOS
// ─────────────────────────────────────────────────────────────────────────────

export async function getDeliveryDispatchBoard(branchId: number) {
  const db = getTenantDb();

  // Pedidos de delivery propio activos o entregados aún sin liquidar
  const rows = await db
    .select({
      id: orders.id,
      trackingCode: orders.trackingCode,
      customerName: orders.customerName,
      customerPhone: orders.customerPhone,
      customerAddress: orders.customerAddress,
      orderFor: orders.orderFor,
      deliveryType: orders.deliveryType,
      salesChannelName: orders.salesChannelName,
      subtotal: orders.subtotal,
      deliveryFee: orders.deliveryFee,
      total: orders.total,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
      paymentMethod: orders.paymentMethod,
      driverId: orders.driverId,
      driverName: users.name,
      deliveryZoneId: orders.deliveryZoneId,
      deliveryZoneName: deliveryZones.name,
      deliveryZoneEstimatedMinutes: deliveryZones.estimatedMinutes,
      dispatchedAt: orders.dispatchedAt,
      deliveredAt: orders.deliveredAt,
      driverCashFloat: orders.driverCashFloat,
      driverSettlementId: orders.driverSettlementId,
      isScheduled: orders.isScheduled,
      scheduledFor: orders.scheduledFor,
      createdAt: orders.createdAt,
    })
    .from(orders)
    .leftJoin(users, eq(users.id, orders.driverId))
    .leftJoin(deliveryZones, eq(deliveryZones.id, orders.deliveryZoneId))
    .where(
      and(
        eq(orders.branchId, branchId),
        inArray(orders.deliveryType, ['direct_delivery', 'aggregator_delivery']),
        ne(orders.status, 'cancelled'),
        isNull(orders.driverSettlementId),
      ),
    )
    .orderBy(desc(orders.createdAt))
    .limit(150);

  // Listar motorizados (rol_repartidor primero; si aún no se creó ninguno, incluir usuarios activos con flag)
  const driverRows = await db
    .select({
      id: users.id,
      name: users.name,
      username: users.username,
      roleCode: roles.code,
      roleName: roles.name,
    })
    .from(users)
    .leftJoin(userRoles, eq(userRoles.userId, users.id))
    .leftJoin(roles, eq(roles.id, userRoles.roleId))
    .where(isNull(users.deletedAt))
    .orderBy(asc(users.name));

  const dedicatedDrivers = driverRows.filter((u) => u.roleCode === 'rol_repartidor');
  const drivers = (dedicatedDrivers.length > 0 ? dedicatedDrivers : driverRows).map((u) => ({
    id: u.id,
    name: u.name,
    username: u.username,
    roleCode: u.roleCode,
    roleName: u.roleName,
    isDedicatedDriver: u.roleCode === 'rol_repartidor',
  }));

  const unassigned = rows.filter((r) => r.driverId == null && r.status !== 'completed');
  const inRoute = rows.filter((r) => r.driverId != null && r.deliveredAt == null && r.status !== 'completed');
  const deliveredUnsettled = rows.filter((r) => r.driverId != null && (r.deliveredAt != null || r.status === 'completed'));

  return {
    unassigned,
    inRoute,
    deliveredUnsettled,
    drivers,
  };
}

export async function assignDriverToOrder(
  orderId: string,
  input: { driverId: number; driverCashFloat?: number },
  actor?: DeliveryActor,
) {
  const db = getTenantDb();

  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) throw new Error('Pedido no encontrado');
  if (order.status === 'cancelled') throw new Error('No se puede asignar motorizado a un pedido anulado');
  if (order.driverSettlementId != null) throw new Error('Este pedido ya fue liquidado');

  const [driver] = await db.select().from(users).where(and(eq(users.id, input.driverId), isNull(users.deletedAt))).limit(1);
  if (!driver) throw new Error('Motorizado no encontrado');

  const cashFloat = Math.max(0, toMoney(input.driverCashFloat ?? 0));
  const now = new Date();

  const [updated] = await db
    .update(orders)
    .set({
      driverId: driver.id,
      driverCashFloat: cashFloat.toFixed(2),
      dispatchedAt: now,
      status: order.status === 'completed' ? 'completed' : 'dispatched',
      updatedAt: now,
    })
    .where(eq(orders.id, orderId))
    .returning();

  await writeAuditLog({
    branchId: order.branchId,
    tableName: 'orders',
    recordId: order.id,
    operation: 'UPDATE',
    userId: actor?.userId ?? null,
    username: actor?.username ?? null,
    afterData: {
      action: 'assign_driver',
      driverId: driver.id,
      driverName: driver.name,
      driverCashFloat: cashFloat,
      dispatchedAt: now.toISOString(),
    },
  }).catch(() => {});

  return { ...updated, driverName: driver.name };
}

export async function markOrderDelivered(orderId: string, actor?: DeliveryActor) {
  const db = getTenantDb();

  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) throw new Error('Pedido no encontrado');
  if (order.status === 'cancelled') throw new Error('Pedido anulado');

  const now = new Date();
  const [updated] = await db
    .update(orders)
    .set({
      deliveredAt: now,
      status: order.paymentStatus === 'paid' ? 'completed' : order.status,
      updatedAt: now,
    })
    .where(eq(orders.id, orderId))
    .returning();

  await writeAuditLog({
    branchId: order.branchId,
    tableName: 'orders',
    recordId: order.id,
    operation: 'UPDATE',
    userId: actor?.userId ?? null,
    username: actor?.username ?? null,
    afterData: {
      action: 'mark_delivered',
      deliveredAt: now.toISOString(),
    },
  }).catch(() => {});

  return updated;
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. LIQUIDACIÓN / RENDICIÓN DE MOTORIZADOS
// ─────────────────────────────────────────────────────────────────────────────

function isCashMethodName(name?: string | null): boolean {
  if (!name) return true; // Sin método aún = pago contra entrega en efectivo por defecto
  const n = name.toLowerCase();
  return n.includes('efectivo') || n.includes('cash');
}

export async function getPendingSettlementsByDriver(branchId: number) {
  const db = getTenantDb();

  const rows = await db
    .select({
      id: orders.id,
      trackingCode: orders.trackingCode,
      customerName: orders.customerName,
      customerAddress: orders.customerAddress,
      subtotal: orders.subtotal,
      deliveryFee: orders.deliveryFee,
      total: orders.total,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
      paymentMethod: orders.paymentMethod,
      driverId: orders.driverId,
      driverName: users.name,
      driverCashFloat: orders.driverCashFloat,
      dispatchedAt: orders.dispatchedAt,
      deliveredAt: orders.deliveredAt,
      createdAt: orders.createdAt,
    })
    .from(orders)
    .innerJoin(users, eq(users.id, orders.driverId))
    .where(
      and(
        eq(orders.branchId, branchId),
        isNotNull(orders.driverId),
        isNull(orders.driverSettlementId),
        ne(orders.status, 'cancelled'),
        sql`(${orders.deliveredAt} IS NOT NULL OR ${orders.status} = 'completed')`,
      ),
    )
    .orderBy(asc(orders.createdAt));

  const orderIds = rows.map((r) => r.id);
  const paymentsByOrder = new Map<string, { cash: number; digital: number }>();

  if (orderIds.length > 0) {
    const payRows = await db
      .select({
        orderId: orderPayments.orderId,
        paymentMethod: orderPayments.paymentMethod,
        amount: orderPayments.amount,
      })
      .from(orderPayments)
      .where(inArray(orderPayments.orderId, orderIds));

    for (const p of payRows) {
      const entry = paymentsByOrder.get(p.orderId) ?? { cash: 0, digital: 0 };
      const amt = toMoney(p.amount);
      if (isCashMethodName(p.paymentMethod)) entry.cash += amt;
      else entry.digital += amt;
      paymentsByOrder.set(p.orderId, entry);
    }
  }

  const byDriver = new Map<
    number,
    {
      driverId: number;
      driverName: string;
      ordersCount: number;
      totalSales: number;
      cashOrdersTotal: number;
      digitalOrdersTotal: number;
      cashFloatGiven: number;
      expectedCash: number;
      orders: typeof rows;
    }
  >();

  for (const r of rows) {
    const dId = r.driverId!;
    const bucket = byDriver.get(dId) ?? {
      driverId: dId,
      driverName: r.driverName,
      ordersCount: 0,
      totalSales: 0,
      cashOrdersTotal: 0,
      digitalOrdersTotal: 0,
      cashFloatGiven: 0,
      expectedCash: 0,
      orders: [],
    };

    const orderTotal = toMoney(r.total);
    const floatAmt = toMoney(r.driverCashFloat);
    const splitPay = paymentsByOrder.get(r.id);

    let cashPart = 0;
    let digitalPart = 0;
    if (splitPay) {
      cashPart = splitPay.cash;
      digitalPart = splitPay.digital;
    } else if (isCashMethodName(r.paymentMethod)) {
      cashPart = orderTotal;
    } else {
      digitalPart = orderTotal;
    }

    bucket.ordersCount += 1;
    bucket.totalSales = toMoney(bucket.totalSales + orderTotal);
    bucket.cashOrdersTotal = toMoney(bucket.cashOrdersTotal + cashPart);
    bucket.digitalOrdersTotal = toMoney(bucket.digitalOrdersTotal + digitalPart);
    bucket.cashFloatGiven = toMoney(bucket.cashFloatGiven + floatAmt);
    bucket.expectedCash = toMoney(bucket.cashOrdersTotal + bucket.cashFloatGiven);
    bucket.orders.push(r);
    byDriver.set(dId, bucket);
  }

  return Array.from(byDriver.values());
}

export async function createDriverSettlement(
  input: {
    branchId: number;
    driverId: number;
    orderIds?: string[];
    declaredCash: number;
    driverCommissionTotal?: number;
    notes?: string | null;
    cashSessionId?: number | null;
  },
  actor?: DeliveryActor,
) {
  const db = getTenantDb();

  const pendingAll = await getPendingSettlementsByDriver(input.branchId);
  const driverBucket = pendingAll.find((b) => b.driverId === input.driverId);
  if (!driverBucket || driverBucket.orders.length === 0) {
    throw new Error('Este motorizado no tiene pedidos entregados pendientes de liquidar');
  }

  const selectedOrders =
    input.orderIds && input.orderIds.length > 0
      ? driverBucket.orders.filter((o) => input.orderIds!.includes(o.id))
      : driverBucket.orders;

  if (selectedOrders.length === 0) {
    throw new Error('Selecciona al menos un pedido entregado para liquidar');
  }

  // Recalcular exactamente para los pedidos seleccionados
  const selectedIds = selectedOrders.map((o) => o.id);
  const payRows = await db
    .select({
      orderId: orderPayments.orderId,
      paymentMethod: orderPayments.paymentMethod,
      amount: orderPayments.amount,
    })
    .from(orderPayments)
    .where(inArray(orderPayments.orderId, selectedIds));

  const payMap = new Map<string, { cash: number; digital: number }>();
  for (const p of payRows) {
    const e = payMap.get(p.orderId) ?? { cash: 0, digital: 0 };
    if (isCashMethodName(p.paymentMethod)) e.cash += toMoney(p.amount);
    else e.digital += toMoney(p.amount);
    payMap.set(p.orderId, e);
  }

  let totalSales = 0;
  let cashOrdersTotal = 0;
  let digitalOrdersTotal = 0;
  let cashFloatGiven = 0;

  for (const o of selectedOrders) {
    const t = toMoney(o.total);
    const f = toMoney(o.driverCashFloat);
    totalSales += t;
    cashFloatGiven += f;
    const sp = payMap.get(o.id);
    if (sp) {
      cashOrdersTotal += sp.cash;
      digitalOrdersTotal += sp.digital;
    } else if (isCashMethodName(o.paymentMethod)) {
      cashOrdersTotal += t;
    } else {
      digitalOrdersTotal += t;
    }
  }

  totalSales = toMoney(totalSales);
  cashOrdersTotal = toMoney(cashOrdersTotal);
  digitalOrdersTotal = toMoney(digitalOrdersTotal);
  cashFloatGiven = toMoney(cashFloatGiven);
  const expectedCash = toMoney(cashOrdersTotal + cashFloatGiven);
  const declaredCash = Math.max(0, toMoney(input.declaredCash));
  const difference = toMoney(declaredCash - expectedCash);
  const commission = Math.max(0, toMoney(input.driverCommissionTotal ?? 0));

  // Resolver sesión de caja abierta si no se envió
  let effectiveSessionId = input.cashSessionId ?? null;
  if (!effectiveSessionId && actor?.userId) {
    const [openSess] = await db
      .select({ id: cashSessions.id })
      .from(cashSessions)
      .where(and(eq(cashSessions.userId, actor.userId), eq(cashSessions.status, 'open')))
      .limit(1);
    effectiveSessionId = openSess?.id ?? null;
  }

  const year = new Date().getFullYear();
  const settlement = await db.transaction(async (tx) => {
    const [{ cnt }] = await tx
      .select({ cnt: sql<number>`count(*)::int` })
      .from(driverSettlements)
      .where(sql`EXTRACT(YEAR FROM ${driverSettlements.settledAt}) = ${year}`);

    const seq = (cnt ?? 0) + 1;
    const settlementNumber = `LIQ-${year}-${String(seq).padStart(5, '0')}`;

    const [created] = await tx
      .insert(driverSettlements)
      .values({
        branchId: input.branchId,
        cashSessionId: effectiveSessionId,
        driverId: input.driverId,
        settlementNumber,
        ordersCount: selectedOrders.length,
        totalSales: totalSales.toFixed(2),
        cashOrdersTotal: cashOrdersTotal.toFixed(2),
        digitalOrdersTotal: digitalOrdersTotal.toFixed(2),
        cashFloatGiven: cashFloatGiven.toFixed(2),
        expectedCash: expectedCash.toFixed(2),
        declaredCash: declaredCash.toFixed(2),
        difference: difference.toFixed(2),
        driverCommissionTotal: commission.toFixed(2),
        notes: input.notes?.trim() || null,
        settledById: actor?.userId ?? null,
      })
      .returning();

    await tx
      .update(orders)
      .set({
        driverSettlementId: created.id,
        updatedAt: new Date(),
      })
      .where(inArray(orders.id, selectedIds));

    return created;
  });

  await writeAuditLog({
    branchId: input.branchId,
    tableName: 'driver_settlements',
    recordId: settlement.id,
    operation: 'CREATE',
    userId: actor?.userId ?? null,
    username: actor?.username ?? null,
    afterData: {
      settlementNumber: settlement.settlementNumber,
      driverId: input.driverId,
      driverName: driverBucket.driverName,
      ordersCount: selectedOrders.length,
      expectedCash,
      declaredCash,
      difference,
    },
  }).catch(() => {});

  return {
    ...settlement,
    driverName: driverBucket.driverName,
    settledByName: actor?.username ?? null,
    orders: selectedOrders,
  };
}

export async function listDriverSettlements(branchId: number, driverId?: number, limit = 50) {
  const db = getTenantDb();
  const conds = [eq(driverSettlements.branchId, branchId)];
  if (driverId) conds.push(eq(driverSettlements.driverId, driverId));

  return db
    .select({
      id: driverSettlements.id,
      branchId: driverSettlements.branchId,
      cashSessionId: driverSettlements.cashSessionId,
      driverId: driverSettlements.driverId,
      driverName: users.name,
      settlementNumber: driverSettlements.settlementNumber,
      ordersCount: driverSettlements.ordersCount,
      totalSales: driverSettlements.totalSales,
      cashOrdersTotal: driverSettlements.cashOrdersTotal,
      digitalOrdersTotal: driverSettlements.digitalOrdersTotal,
      cashFloatGiven: driverSettlements.cashFloatGiven,
      expectedCash: driverSettlements.expectedCash,
      declaredCash: driverSettlements.declaredCash,
      difference: driverSettlements.difference,
      driverCommissionTotal: driverSettlements.driverCommissionTotal,
      notes: driverSettlements.notes,
      settledById: driverSettlements.settledById,
      settledAt: driverSettlements.settledAt,
    })
    .from(driverSettlements)
    .innerJoin(users, eq(users.id, driverSettlements.driverId))
    .where(and(...conds))
    .orderBy(desc(driverSettlements.settledAt))
    .limit(Math.min(limit, 200));
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. AGENDA DE PEDIDOS PROGRAMADOS
// ─────────────────────────────────────────────────────────────────────────────

export async function listScheduledOrders(branchId: number) {
  const db = getTenantDb();
  const nowMs = Date.now();

  const rows = await db
    .select({
      id: orders.id,
      trackingCode: orders.trackingCode,
      customerName: orders.customerName,
      customerPhone: orders.customerPhone,
      customerAddress: orders.customerAddress,
      orderFor: orders.orderFor,
      deliveryType: orders.deliveryType,
      salesChannelName: orders.salesChannelName,
      total: orders.total,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
      isScheduled: orders.isScheduled,
      scheduledFor: orders.scheduledFor,
      scheduleLeadMinutes: orders.scheduleLeadMinutes,
      scheduleReleasedAt: orders.scheduleReleasedAt,
      deliveryZoneId: orders.deliveryZoneId,
      deliveryZoneName: deliveryZones.name,
      notes: orders.notes,
      createdAt: orders.createdAt,
    })
    .from(orders)
    .leftJoin(deliveryZones, eq(deliveryZones.id, orders.deliveryZoneId))
    .where(
      and(
        eq(orders.branchId, branchId),
        eq(orders.isScheduled, true),
        ne(orders.status, 'cancelled'),
        ne(orders.status, 'completed'),
      ),
    )
    .orderBy(asc(orders.scheduledFor));

  return rows.map((r) => {
    const schedMs = r.scheduledFor ? new Date(r.scheduledFor).getTime() : nowMs;
    const leadMin = r.scheduleLeadMinutes ?? 30;
    const releaseAtMs = schedMs - leadMin * 60_000;
    const isReleased = r.scheduleReleasedAt != null || nowMs >= releaseAtMs;
    const minutesUntilRelease = Math.max(0, Math.round((releaseAtMs - nowMs) / 60_000));
    return {
      ...r,
      releaseAt: new Date(releaseAtMs).toISOString(),
      isReleased,
      minutesUntilRelease,
    };
  });
}

export async function releaseScheduledOrderToKitchen(orderId: string, actor?: DeliveryActor) {
  const db = getTenantDb();
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) throw new Error('Pedido programado no encontrado');
  if (!order.isScheduled) throw new Error('Este pedido no es un pedido programado');
  if (order.status === 'cancelled') throw new Error('El pedido está anulado');

  const now = new Date();
  const [updated] = await db
    .update(orders)
    .set({
      scheduleReleasedAt: now,
      status: order.status === 'pending' ? 'confirmed' : order.status,
      updatedAt: now,
    })
    .where(eq(orders.id, orderId))
    .returning();

  await writeAuditLog({
    branchId: order.branchId,
    tableName: 'orders',
    recordId: order.id,
    operation: 'UPDATE',
    userId: actor?.userId ?? null,
    username: actor?.username ?? null,
    afterData: {
      action: 'release_scheduled_to_kitchen',
      scheduleReleasedAt: now.toISOString(),
    },
  }).catch(() => {});

  return updated;
}

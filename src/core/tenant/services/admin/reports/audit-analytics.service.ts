import {
  orders,
  orderItems,
  ordersItemsDeleted,
  prebillPrintLogs,
  comandaReprintLogs,
  branches,
  tables,
  users,
  cashSessions,
  cashMovements,
  cashRegisters,
  auditLog,
} from '@/db/tenant/schema';
import { eq, and, gte, lte, inArray, isNotNull, sql, count, desc } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { getTenantDb } from '@/utils/tenant-context';
import { type AnalyticsFilters, toNum, roundMoney } from './shared';

/**
 * 7. AUDITORÍA DE ANULACIONES Y ELIMINACIONES (Pre-Cocina vs. Post-Cocina)
 */
export async function getVoidsAuditReport(filters: AnalyticsFilters) {
  const db = getTenantDb();
  const { branchIds, startDate, endDate } = filters;
  if (branchIds.length === 0) {
    return {
      kpis: { totalEvents: 0, postKitchenCount: 0, postKitchenAmount: 0, preKitchenCount: 0, preKitchenAmount: 0 },
      rows: [],
    };
  }

  const requester = alias(users, 'requester');
  const authorizer = alias(users, 'authorizer');

  // Ítems anulados/eliminados
  const itemVoids = await db
    .select({
      id: ordersItemsDeleted.id,
      createdAt: ordersItemsDeleted.createdAt,
      branchName: branches.name,
      orderId: orders.id,
      orderCode: orders.trackingCode,
      tableName: orders.tableName,
      productName: sql<string>`COALESCE(${ordersItemsDeleted.productNameSnapshot}, ${orderItems.productName}, 'Producto')`,
      quantity: sql<number>`COALESCE(${ordersItemsDeleted.quantity}, ${orderItems.quantity}, 1)`,
      unitPrice: sql<string>`COALESCE(${ordersItemsDeleted.unitPriceSnapshot}, ${orderItems.unitPrice}, 0)`,
      wasSentToKitchen: ordersItemsDeleted.wasSentToKitchen,
      motivo: ordersItemsDeleted.motivo,
      requestedBy: requester.name,
      authorizedBy: authorizer.name,
    })
    .from(ordersItemsDeleted)
    .innerJoin(orders, eq(ordersItemsDeleted.orderId, orders.id))
    .innerJoin(branches, eq(orders.branchId, branches.id))
    .leftJoin(orderItems, eq(ordersItemsDeleted.orderItemId, orderItems.id))
    .leftJoin(requester, eq(ordersItemsDeleted.deletedById, requester.id))
    .leftJoin(authorizer, eq(ordersItemsDeleted.authorizedById, authorizer.id))
    .where(and(
      inArray(orders.branchId, branchIds),
      gte(ordersItemsDeleted.createdAt, startDate),
      lte(ordersItemsDeleted.createdAt, endDate),
    ))
    .orderBy(desc(ordersItemsDeleted.createdAt))
    .limit(1000);

  // Pedidos completos anulados
  const orderVoids = await db
    .select({
      id: orders.id,
      createdAt: orders.deletedDate,
      branchName: branches.name,
      orderId: orders.id,
      orderCode: orders.trackingCode,
      tableName: orders.tableName,
      total: orders.total,
      motivo: orders.motivo,
      requestedBy: requester.name,
      authorizedBy: authorizer.name,
      hadSentItems: sql<boolean>`EXISTS (SELECT 1 FROM ${orderItems} oi WHERE oi.order_id = ${orders.id} AND oi.sent_to_kitchen = TRUE)`,
    })
    .from(orders)
    .innerJoin(branches, eq(orders.branchId, branches.id))
    .leftJoin(requester, eq(orders.deletedById, requester.id))
    .leftJoin(authorizer, eq(orders.authorizedById, authorizer.id))
    .where(and(
      inArray(orders.branchId, branchIds),
      eq(orders.status, 'cancelled'),
      isNotNull(orders.deletedDate),
      gte(orders.deletedDate, startDate),
      lte(orders.deletedDate, endDate),
    ))
    .orderBy(desc(orders.deletedDate))
    .limit(500);

  const combined = [
    ...itemVoids.map((r) => {
      const qty = toNum(r.quantity);
      const amount = roundMoney(toNum(r.unitPrice) * qty);
      return {
        id: `item-${r.id}`,
        scope: 'item' as const,
        createdAt: r.createdAt,
        branchName: r.branchName,
        orderId: r.orderId,
        orderCode: r.orderCode || r.orderId,
        tableName: r.tableName || '-',
        itemLabel: r.productName,
        quantity: qty,
        amount,
        wasSentToKitchen: r.wasSentToKitchen,
        requestedBy: r.requestedBy || 'Sistema',
        authorizedBy: r.authorizedBy || '-',
        motivo: r.motivo || '-',
      };
    }),
    ...orderVoids.map((r) => ({
      id: `order-${r.id}`,
      scope: 'order' as const,
      createdAt: r.createdAt,
      branchName: r.branchName,
      orderId: r.orderId,
      orderCode: r.orderCode || r.orderId,
      tableName: r.tableName || '-',
      itemLabel: 'Pedido completo anulado',
      quantity: 1,
      amount: roundMoney(toNum(r.total)),
      wasSentToKitchen: Boolean(r.hadSentItems),
      requestedBy: r.requestedBy || 'Sistema',
      authorizedBy: r.authorizedBy || '-',
      motivo: r.motivo || '-',
    })),
  ].sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime());

  const postKitchen = combined.filter((r) => r.wasSentToKitchen);
  const preKitchen = combined.filter((r) => !r.wasSentToKitchen);

  return {
    kpis: {
      totalEvents: combined.length,
      postKitchenCount: postKitchen.length,
      postKitchenAmount: roundMoney(postKitchen.reduce((acc, r) => acc + r.amount, 0)),
      preKitchenCount: preKitchen.length,
      preKitchenAmount: roundMoney(preKitchen.reduce((acc, r) => acc + r.amount, 0)),
    },
    rows: combined,
  };
}

/**
 * 8. CORTESÍAS, DESCUENTOS Y CONSUMO DE PERSONAL
 */
export async function getCourtesiesDiscountsReport(filters: AnalyticsFilters) {
  const db = getTenantDb();
  const { branchIds, startDate, endDate } = filters;
  if (branchIds.length === 0) {
    return {
      kpis: { discountsTotal: 0, discountsCount: 0, courtesiesTotal: 0, courtesiesCount: 0, staffTotal: 0, staffCount: 0 },
      rows: [],
    };
  }

  const actorUser = alias(users, 'actor_user');
  const authUser = alias(users, 'auth_user');
  const beneficiary = alias(users, 'beneficiary_user');

  // Descuentos aplicados a pedidos
  const discountRows = await db
    .select({
      orderId: orders.id,
      orderCode: orders.trackingCode,
      branchName: branches.name,
      tableName: orders.tableName,
      amount: orders.discountAmount,
      mode: orders.discountMode,
      value: orders.discountValue,
      motivo: orders.discountMotivo,
      appliedAt: sql<Date>`COALESCE(${orders.discountAt}, ${orders.createdAt})`,
      appliedBy: actorUser.name,
      authorizedBy: authUser.name,
    })
    .from(orders)
    .innerJoin(branches, eq(orders.branchId, branches.id))
    .leftJoin(actorUser, eq(orders.discountById, actorUser.id))
    .leftJoin(authUser, eq(orders.discountAuthorizedById, authUser.id))
    .where(and(
      inArray(orders.branchId, branchIds),
      sql`CAST(${orders.discountAmount} AS DECIMAL) > 0`,
      gte(orders.createdAt, startDate),
      lte(orders.createdAt, endDate),
    ))
    .orderBy(desc(orders.createdAt))
    .limit(500);

  // Cortesías y consumo de personal a nivel de pedido
  const courtesyOrderRows = await db
    .select({
      orderId: orders.id,
      orderCode: orders.trackingCode,
      branchName: branches.name,
      tableName: orders.tableName,
      amount: orders.courtesyAmount,
      category: orders.courtesyCategory,
      motivo: orders.courtesyMotivo,
      appliedAt: sql<Date>`COALESCE(${orders.courtesyAt}, ${orders.createdAt})`,
      appliedBy: actorUser.name,
      authorizedBy: authUser.name,
      beneficiaryName: beneficiary.name,
    })
    .from(orders)
    .innerJoin(branches, eq(orders.branchId, branches.id))
    .leftJoin(actorUser, eq(orders.courtesyById, actorUser.id))
    .leftJoin(authUser, eq(orders.courtesyAuthorizedById, authUser.id))
    .leftJoin(beneficiary, eq(orders.beneficiaryUserId, beneficiary.id))
    .where(and(
      inArray(orders.branchId, branchIds),
      sql`CAST(${orders.courtesyAmount} AS DECIMAL) > 0`,
      gte(orders.createdAt, startDate),
      lte(orders.createdAt, endDate),
    ))
    .orderBy(desc(orders.createdAt))
    .limit(500);

  const combined = [
    ...discountRows.map((d) => ({
      id: `disc-${d.orderId}`,
      type: 'discount' as const,
      createdAt: d.appliedAt,
      branchName: d.branchName,
      orderId: d.orderId,
      orderCode: d.orderCode || d.orderId,
      tableName: d.tableName || '-',
      amount: roundMoney(toNum(d.amount)),
      detail: d.mode === 'percentage' && d.value ? `${toNum(d.value)}%` : 'Monto fijo',
      beneficiary: '-',
      appliedBy: d.appliedBy || 'Sistema',
      authorizedBy: d.authorizedBy || '-',
      motivo: d.motivo || '-',
    })),
    ...courtesyOrderRows.map((c) => {
      const isStaff = c.category === 'staff_consumption';
      return {
        id: `cort-${c.orderId}`,
        type: isStaff ? ('staff_consumption' as const) : ('courtesy' as const),
        createdAt: c.appliedAt,
        branchName: c.branchName,
        orderId: c.orderId,
        orderCode: c.orderCode || c.orderId,
        tableName: c.tableName || '-',
        amount: roundMoney(toNum(c.amount)),
        detail: isStaff ? 'Consumo personal' : 'Cortesía 100%',
        beneficiary: c.beneficiaryName || '-',
        appliedBy: c.appliedBy || 'Sistema',
        authorizedBy: c.authorizedBy || '-',
        motivo: c.motivo || '-',
      };
    }),
  ].sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime());

  const discounts = combined.filter((r) => r.type === 'discount');
  const courtesies = combined.filter((r) => r.type === 'courtesy');
  const staff = combined.filter((r) => r.type === 'staff_consumption');

  return {
    kpis: {
      discountsCount: discounts.length,
      discountsTotal: roundMoney(discounts.reduce((acc, r) => acc + r.amount, 0)),
      courtesiesCount: courtesies.length,
      courtesiesTotal: roundMoney(courtesies.reduce((acc, r) => acc + r.amount, 0)),
      staffCount: staff.length,
      staffTotal: roundMoney(staff.reduce((acc, r) => acc + r.amount, 0)),
    },
    rows: combined,
  };
}

/**
 * 9. AUDITORÍA DE REIMPRESIONES DE PRE-CUENTA Y COMANDAS
 */
export async function getPrebillReprintsReport(filters: AnalyticsFilters) {
  const db = getTenantDb();
  const { branchIds, startDate, endDate } = filters;
  if (branchIds.length === 0) {
    return {
      kpis: { totalPrebillPrints: 0, suspiciousOrdersCount: 0, comandaReprintsCount: 0 },
      prebillLogs: [],
      comandaReprints: [],
    };
  }

  const prebillRows = await db
    .select({
      id: prebillPrintLogs.id,
      createdAt: prebillPrintLogs.createdAt,
      branchName: branches.name,
      orderId: orders.id,
      orderCode: orders.trackingCode,
      tableName: sql<string>`COALESCE(${tables.name}, ${orders.tableName}, '-')`,
      printNumber: prebillPrintLogs.printNumber,
      orderTotalSnapshot: prebillPrintLogs.orderTotalSnapshot,
      orderCurrentTotal: orders.total,
      orderStatus: orders.status,
      printedBy: users.name,
    })
    .from(prebillPrintLogs)
    .innerJoin(orders, eq(prebillPrintLogs.orderId, orders.id))
    .innerJoin(branches, eq(prebillPrintLogs.branchId, branches.id))
    .leftJoin(tables, eq(prebillPrintLogs.tableId, tables.id))
    .leftJoin(users, eq(prebillPrintLogs.printedById, users.id))
    .where(and(
      inArray(prebillPrintLogs.branchId, branchIds),
      gte(prebillPrintLogs.createdAt, startDate),
      lte(prebillPrintLogs.createdAt, endDate),
    ))
    .orderBy(desc(prebillPrintLogs.createdAt))
    .limit(500);

  const reqUser = alias(users, 'comanda_req');
  const authUser = alias(users, 'comanda_auth');

  const comandaRows = await db
    .select({
      id: comandaReprintLogs.id,
      createdAt: comandaReprintLogs.createdAt,
      branchName: branches.name,
      orderId: orders.id,
      orderCode: orders.trackingCode,
      tableName: orders.tableName,
      reprintNumber: comandaReprintLogs.reprintNumber,
      scope: comandaReprintLogs.scope,
      status: comandaReprintLogs.status,
      motivo: comandaReprintLogs.motivo,
      requestedBy: reqUser.name,
      authorizedBy: authUser.name,
    })
    .from(comandaReprintLogs)
    .innerJoin(orders, eq(comandaReprintLogs.orderId, orders.id))
    .innerJoin(branches, eq(comandaReprintLogs.branchId, branches.id))
    .leftJoin(reqUser, eq(comandaReprintLogs.requestedById, reqUser.id))
    .leftJoin(authUser, eq(comandaReprintLogs.authorizedById, authUser.id))
    .where(and(
      inArray(comandaReprintLogs.branchId, branchIds),
      gte(comandaReprintLogs.createdAt, startDate),
      lte(comandaReprintLogs.createdAt, endDate),
    ))
    .orderBy(desc(comandaReprintLogs.createdAt))
    .limit(500);

  const suspiciousOrders = new Set(prebillRows.filter((r) => r.printNumber > 1).map((r) => r.orderId));

  return {
    kpis: {
      totalPrebillPrints: prebillRows.length,
      suspiciousOrdersCount: suspiciousOrders.size,
      comandaReprintsCount: comandaRows.length,
    },
    prebillLogs: prebillRows.map((r) => ({
      ...r,
      orderCode: r.orderCode || r.orderId,
      orderTotalSnapshot: roundMoney(toNum(r.orderTotalSnapshot)),
      orderCurrentTotal: roundMoney(toNum(r.orderCurrentTotal)),
      totalDelta: roundMoney(toNum(r.orderCurrentTotal) - toNum(r.orderTotalSnapshot)),
      printedBy: r.printedBy || 'Sistema',
    })),
    comandaReprints: comandaRows.map((r) => ({
      ...r,
      orderCode: r.orderCode || r.orderId,
      tableName: r.tableName || '-',
      requestedBy: r.requestedBy || 'Sistema',
      authorizedBy: r.authorizedBy || '-',
      motivo: r.motivo || '-',
    })),
  };
}

/**
 * 10. CONTROL DE CAJA ANTIFRAUDE (Cambios de forma de pago, Reversos, Faltantes por cajero y Geo)
 */
export async function getCashAnomaliesReport(filters: AnalyticsFilters) {
  const db = getTenantDb();
  const { branchIds, startDate, endDate } = filters;
  if (branchIds.length === 0) {
    return {
      kpis: { paymentChangesCount: 0, reversalsCount: 0, reversalsTotal: 0, totalShortage: 0, geoAlertsCount: 0, drawerOpensCount: 0 },
      movements: [],
      cashierDifferences: [],
      geoAlerts: [],
      drawerOpens: [],
    };
  }

  const anomalyMoves = await db
    .select({
      id: cashMovements.id,
      createdAt: cashMovements.createdAt,
      branchName: branches.name,
      sessionCode: cashSessions.code,
      registerName: cashRegisters.name,
      movementType: cashMovements.movementType,
      reference: cashMovements.reference,
      concept: cashMovements.concept,
      paymentMethod: cashMovements.paymentMethod,
      amount: cashMovements.amount,
      orderCode: orders.trackingCode,
      createdBy: cashMovements.createdBy,
    })
    .from(cashMovements)
    .innerJoin(cashSessions, eq(cashMovements.sessionId, cashSessions.id))
    .innerJoin(branches, eq(cashSessions.branchId, branches.id))
    .leftJoin(cashRegisters, eq(cashSessions.registerId, cashRegisters.id))
    .leftJoin(orders, eq(cashMovements.orderId, orders.id))
    .where(and(
      inArray(cashSessions.branchId, branchIds),
      inArray(cashMovements.reference, ['cambio_forma_pago', 'reverso', 'devolucion']),
      gte(cashMovements.createdAt, startDate),
      lte(cashMovements.createdAt, endDate),
    ))
    .orderBy(desc(cashMovements.createdAt))
    .limit(500);

  const cashierDiffs = await db
    .select({
      cashierName: sql<string>`COALESCE(${users.name}, ${cashSessions.openedBy}, 'Sin cajero')`,
      sessionsCount: count(),
      shortagesCount: sql<number>`COUNT(*) FILTER (WHERE CAST(${cashSessions.difference} AS DECIMAL) < 0)::int`,
      overagesCount: sql<number>`COUNT(*) FILTER (WHERE CAST(${cashSessions.difference} AS DECIMAL) > 0)::int`,
      netDifference: sql<string>`COALESCE(SUM(CAST(${cashSessions.difference} AS DECIMAL)), 0)`,
    })
    .from(cashSessions)
    .leftJoin(users, eq(cashSessions.userId, users.id))
    .where(and(
      inArray(cashSessions.branchId, branchIds),
      eq(cashSessions.status, 'closed'),
      gte(cashSessions.openedAt, startDate),
      lte(cashSessions.openedAt, endDate),
    ))
    .groupBy(sql`1`)
    .orderBy(sql`5 ASC`);

  // Desviaciones geográficas (>150m de la sucursal o permiso denegado)
  const geoRows = await db
    .select({
      id: auditLog.id,
      createdAt: auditLog.createdAt,
      userName: auditLog.userName,
      module: auditLog.module,
      description: auditLog.description,
      geoStatus: auditLog.geoStatus,
      distanceToBranch: auditLog.distanceToBranch,
      ipAddress: auditLog.ipAddress,
    })
    .from(auditLog)
    .where(and(
      gte(auditLog.createdAt, startDate),
      lte(auditLog.createdAt, endDate),
      sql`(${auditLog.distanceToBranch} > 150 OR ${auditLog.geoStatus} IN ('denied', 'unavailable'))`,
    ))
    .orderBy(desc(auditLog.createdAt))
    .limit(200);

  // Aperturas manuales de gaveta sin venta
  const drawerOpens = await db
    .select({
      id: auditLog.id,
      createdAt: auditLog.createdAt,
      userName: auditLog.userName,
      description: auditLog.description,
      afterData: auditLog.afterData,
      ipAddress: auditLog.ipAddress,
    })
    .from(auditLog)
    .where(and(
      eq(auditLog.tableName, 'cash_drawer'),
      gte(auditLog.createdAt, startDate),
      lte(auditLog.createdAt, endDate),
    ))
    .orderBy(desc(auditLog.createdAt))
    .limit(200);

  const paymentChangesCount = anomalyMoves.filter((m) => m.reference === 'cambio_forma_pago').length;
  const reversals = anomalyMoves.filter((m) => m.reference === 'reverso' || m.reference === 'devolucion');
  const totalShortage = roundMoney(
    cashierDiffs.filter((c) => toNum(c.netDifference) < 0).reduce((acc, c) => acc + toNum(c.netDifference), 0),
  );

  return {
    kpis: {
      paymentChangesCount,
      reversalsCount: reversals.length,
      reversalsTotal: roundMoney(reversals.reduce((acc, r) => acc + toNum(r.amount), 0)),
      totalShortage,
      geoAlertsCount: geoRows.length,
      drawerOpensCount: drawerOpens.length,
    },
    movements: anomalyMoves.map((m) => ({
      ...m,
      amount: roundMoney(toNum(m.amount)),
    })),
    cashierDifferences: cashierDiffs.map((c) => ({
      ...c,
      netDifference: roundMoney(toNum(c.netDifference)),
    })),
    geoAlerts: geoRows,
    drawerOpens,
  };
}

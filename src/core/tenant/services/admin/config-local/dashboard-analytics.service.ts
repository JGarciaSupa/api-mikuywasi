import {
  orders,
  orderItems,
  orderSplits,
  orderPayments,
  ordersItemsDeleted,
  prebillPrintLogs,
  branches,
  tables,
  salons,
  kitchenStations,
  stockSnapshot,
  items,
  itemAreaAssignments,
  storageAreas,
  cashSessions,
  cashMovements,
  users,
} from '@/db/tenant/schema';
import { eq, and, ne, gte, lte, inArray, isNull, isNotNull, sql, count, desc } from 'drizzle-orm';
import { getTenantDb } from '@/utils/tenant-context';
import {
  type AnalyticsFilters,
  getPreviousPeriod,
  getOrSetDashboardCache,
  toNum,
  roundMoney,
  pctChange,
} from '../reports/shared';
import { notReversedIncomeSql } from '../../shared/cash-reversal.service';

/**
 * A1. TABLERO EJECUTIVO / GERENCIAL (Multi-Sucursal)
 */
export async function getExecutiveDashboard(filters: AnalyticsFilters) {
  const { branchIds, startDate, endDate, dateMode, timezone } = filters;
  if (branchIds.length === 0) {
    return {
      kpis: {
        netSales: 0, prevNetSales: 0, netSalesGrowth: 0,
        grossSales: 0, discountsTotal: 0, courtesiesTotal: 0, retentionsTotal: 0,
        ticketsCount: 0, prevTicketsCount: 0, ticketsGrowth: 0,
        avgTicket: 0, prevAvgTicket: 0, avgTicketGrowth: 0,
        totalPax: 0, avgTicketPerPax: 0,
      },
      byChannel: [],
      byPaymentMethod: [],
      byHour: [],
      byBranch: [],
      series: [],
      heatmap: [],
    };
  }

  const cacheKey = `exec:${branchIds.join('-')}:${dateMode}:${startDate.toISOString()}:${endDate.toISOString()}:${timezone}`;
  return getOrSetDashboardCache(cacheKey, 45, async () => {
    const db = getTenantDb();
    const { prevStart, prevEnd } = getPreviousPeriod(startDate, endDate);

    // Helper para filtrar por fecha calendario (orders.created_at) o día operativo (cash_sessions.opened_at)
    const buildSalesWhere = (from: Date, to: Date) => {
      const conds = [
        inArray(orders.branchId, branchIds),
        ne(orders.status, 'cancelled'),
      ];
      if (dateMode === 'shift') {
        conds.push(gte(cashSessions.openedAt, from), lte(cashSessions.openedAt, to));
      } else {
        conds.push(gte(orders.createdAt, from), lte(orders.createdAt, to));
      }
      if (filters.salesChannelId) conds.push(eq(orders.salesChannelId, filters.salesChannelId));
      return and(...conds);
    };

    const currentWhere = buildSalesWhere(startDate, endDate);
    const prevWhere = buildSalesWhere(prevStart, prevEnd);

    const kpiSelect = {
      ticketsCount: count(),
      netSales: sql<string>`COALESCE(SUM(CASE WHEN ${orders.isCourtesy} THEN 0 ELSE CAST(${orders.total} AS DECIMAL) END), 0)`,
      discountsTotal: sql<string>`COALESCE(SUM(CAST(${orders.discountAmount} AS DECIMAL)), 0)`,
      courtesiesTotal: sql<string>`COALESCE(SUM(CAST(${orders.courtesyAmount} AS DECIMAL)), 0)`,
      retentionsTotal: sql<string>`COALESCE(SUM(CAST(${orders.retentionAmount} AS DECIMAL)), 0)`,
      totalPax: sql<number>`COALESCE(SUM(COALESCE(${orders.paxAdults}, 0) + COALESCE(${orders.paxChildren}, 0)), 0)::int`,
    };

    const [curr] = await db
      .select(kpiSelect)
      .from(orders)
      .innerJoin(cashSessions, eq(orders.cashSessionId, cashSessions.id))
      .where(currentWhere);

    const [prev] = await db
      .select({
        ticketsCount: count(),
        netSales: kpiSelect.netSales,
      })
      .from(orders)
      .innerJoin(cashSessions, eq(orders.cashSessionId, cashSessions.id))
      .where(prevWhere);

    const netSales = roundMoney(toNum(curr?.netSales));
    const prevNetSales = roundMoney(toNum(prev?.netSales));
    const discountsTotal = roundMoney(toNum(curr?.discountsTotal));
    const courtesiesTotal = roundMoney(toNum(curr?.courtesiesTotal));
    const retentionsTotal = roundMoney(toNum(curr?.retentionsTotal));
    const grossSales = roundMoney(netSales + discountsTotal + courtesiesTotal);
    const ticketsCount = curr?.ticketsCount ?? 0;
    const prevTicketsCount = prev?.ticketsCount ?? 0;
    const avgTicket = ticketsCount > 0 ? roundMoney(netSales / ticketsCount) : 0;
    const prevAvgTicket = prevTicketsCount > 0 ? roundMoney(prevNetSales / prevTicketsCount) : 0;
    const totalPax = curr?.totalPax ?? 0;
    const avgTicketPerPax = totalPax > 0 ? roundMoney(netSales / totalPax) : 0;

    // Ventas por canal
    const byChannelRows = await db
      .select({
        channel: sql<string>`COALESCE(${orders.salesChannelName}, ${orders.deliveryType}, 'Sin canal')`,
        tickets: count(),
        total: sql<string>`COALESCE(SUM(CASE WHEN ${orders.isCourtesy} THEN 0 ELSE CAST(${orders.total} AS DECIMAL) END), 0)`,
      })
      .from(orders)
      .innerJoin(cashSessions, eq(orders.cashSessionId, cashSessions.id))
      .where(currentWhere)
      .groupBy(sql`1`)
      .orderBy(desc(sql`3`));

    // Ventas por medio de pago (fuente de verdad: cash_movements de ingresos no revertidos — incluye pagos mixtos y splits)
    const movDateWhere = dateMode === 'shift'
      ? and(gte(cashSessions.openedAt, startDate), lte(cashSessions.openedAt, endDate))
      : and(gte(cashMovements.createdAt, startDate), lte(cashMovements.createdAt, endDate));

    const notReversed = notReversedIncomeSql({
      id: cashMovements.id,
      sessionId: cashMovements.sessionId,
      orderId: cashMovements.orderId,
      splitId: cashMovements.splitId,
      reference: cashMovements.reference,
    });

    const byPaymentRows = await db
      .select({
        method: sql<string>`COALESCE(${cashMovements.paymentMethod}, 'Sin método')`,
        moves: count(),
        total: sql<string>`COALESCE(SUM(CAST(${cashMovements.amount} AS DECIMAL) - CAST(${cashMovements.tipAmount} AS DECIMAL)), 0)`,
        retention: sql<string>`COALESCE(SUM(CAST(${cashMovements.retentionAmount} AS DECIMAL)), 0)`,
      })
      .from(cashMovements)
      .innerJoin(cashSessions, eq(cashMovements.sessionId, cashSessions.id))
      .where(and(
        inArray(cashSessions.branchId, branchIds),
        eq(cashMovements.movementType, 'income'),
        isNotNull(cashMovements.orderId),
        sql`${cashMovements.reference} IS DISTINCT FROM 'cambio_forma_pago'`,
        notReversed,
        movDateWhere,
      ))
      .groupBy(sql`1`)
      .orderBy(desc(sql`3`));

    // Ventas por franja horaria (0-23)
    const hourExpr = sql<number>`EXTRACT(HOUR FROM ${orders.createdAt} AT TIME ZONE ${timezone})::int`;
    const byHourRows = await db
      .select({
        hour: hourExpr,
        tickets: count(),
        total: sql<string>`COALESCE(SUM(CASE WHEN ${orders.isCourtesy} THEN 0 ELSE CAST(${orders.total} AS DECIMAL) END), 0)`,
      })
      .from(orders)
      .innerJoin(cashSessions, eq(orders.cashSessionId, cashSessions.id))
      .where(currentWhere)
      .groupBy(sql`1`)
      .orderBy(sql`1`);

    // Comparativa entre sucursales
    const byBranchRows = await db
      .select({
        branchId: branches.id,
        branchName: branches.name,
        branchCode: branches.code,
        tickets: count(),
        netSales: sql<string>`COALESCE(SUM(CASE WHEN ${orders.isCourtesy} THEN 0 ELSE CAST(${orders.total} AS DECIMAL) END), 0)`,
        discounts: sql<string>`COALESCE(SUM(CAST(${orders.discountAmount} AS DECIMAL)), 0)`,
        retentions: sql<string>`COALESCE(SUM(CAST(${orders.retentionAmount} AS DECIMAL)), 0)`,
      })
      .from(orders)
      .innerJoin(branches, eq(orders.branchId, branches.id))
      .innerJoin(cashSessions, eq(orders.cashSessionId, cashSessions.id))
      .where(currentWhere)
      .groupBy(branches.id, branches.name, branches.code)
      .orderBy(desc(sql`5`));

    // Serie diaria
    const bucketExpr = sql<string>`to_char(${orders.createdAt} AT TIME ZONE ${timezone}, 'YYYY-MM-DD')`;
    const seriesRows = await db
      .select({
        bucket: bucketExpr,
        tickets: count(),
        netSales: sql<string>`COALESCE(SUM(CASE WHEN ${orders.isCourtesy} THEN 0 ELSE CAST(${orders.total} AS DECIMAL) END), 0)`,
      })
      .from(orders)
      .innerJoin(cashSessions, eq(orders.cashSessionId, cashSessions.id))
      .where(currentWhere)
      .groupBy(sql`1`)
      .orderBy(sql`1`);

    // Heatmap día x hora
    const dowExpr = sql<number>`EXTRACT(DOW FROM ${orders.createdAt} AT TIME ZONE ${timezone})::int`;
    const heatmapRows = await db
      .select({
        dow: dowExpr,
        hour: hourExpr,
        tickets: count(),
        total: sql<string>`COALESCE(SUM(CASE WHEN ${orders.isCourtesy} THEN 0 ELSE CAST(${orders.total} AS DECIMAL) END), 0)`,
      })
      .from(orders)
      .innerJoin(cashSessions, eq(orders.cashSessionId, cashSessions.id))
      .where(currentWhere)
      .groupBy(sql`1`, sql`2`);

    return {
      kpis: {
        netSales,
        prevNetSales,
        netSalesGrowth: pctChange(netSales, prevNetSales),
        grossSales,
        discountsTotal,
        courtesiesTotal,
        retentionsTotal,
        netAfterRetentions: roundMoney(netSales - retentionsTotal),
        ticketsCount,
        prevTicketsCount,
        ticketsGrowth: pctChange(ticketsCount, prevTicketsCount),
        avgTicket,
        prevAvgTicket,
        avgTicketGrowth: pctChange(avgTicket, prevAvgTicket),
        totalPax,
        avgTicketPerPax,
      },
      byChannel: byChannelRows.map((r) => ({
        label: r.channel,
        tickets: r.tickets,
        total: roundMoney(toNum(r.total)),
        sharePct: netSales > 0 ? Number(((toNum(r.total) / netSales) * 100).toFixed(1)) : 0,
      })),
      byPaymentMethod: byPaymentRows.map((r) => ({
        label: r.method,
        moves: r.moves,
        total: roundMoney(toNum(r.total)),
        retention: roundMoney(toNum(r.retention)),
        net: roundMoney(toNum(r.total) - toNum(r.retention)),
      })),
      byHour: byHourRows.map((r) => ({
        hour: r.hour,
        label: `${String(r.hour).padStart(2, '0')}:00`,
        tickets: r.tickets,
        total: roundMoney(toNum(r.total)),
      })),
      byBranch: byBranchRows.map((r) => {
        const sales = roundMoney(toNum(r.netSales));
        return {
          branchId: r.branchId,
          branchName: r.branchName,
          branchCode: r.branchCode,
          tickets: r.tickets,
          netSales: sales,
          avgTicket: r.tickets > 0 ? roundMoney(sales / r.tickets) : 0,
          discounts: roundMoney(toNum(r.discounts)),
          retentions: roundMoney(toNum(r.retentions)),
          sharePct: netSales > 0 ? Number(((sales / netSales) * 100).toFixed(1)) : 0,
        };
      }),
      series: seriesRows.map((r) => ({
        bucket: r.bucket,
        tickets: r.tickets,
        netSales: roundMoney(toNum(r.netSales)),
      })),
      heatmap: heatmapRows.map((r) => ({
        dow: r.dow,
        hour: r.hour,
        tickets: r.tickets,
        total: roundMoney(toNum(r.total)),
      })),
    };
  });
}

/**
 * A2. TABLERO OPERATIVO DE SEDE (Admin Local / Supervisor en vivo)
 */
export async function getOperationalDashboard(branchId: number, timezone = 'America/Lima') {
  const cacheKey = `oper:${branchId}:${timezone}`;
  return getOrSetDashboardCache(cacheKey, 25, async () => {
    const db = getTenantDb();
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);

    // 1. Ocupación y rotación de mesas
    const tableRows = await db
      .select({
        id: tables.id,
        statusCode: tables.statusCode,
        capacity: tables.capacity,
        salonName: salons.name,
      })
      .from(tables)
      .leftJoin(salons, eq(tables.salonId, salons.id))
      .where(eq(tables.branchId, branchId));

    const totalTables = tableRows.length;
    const occupiedTables = tableRows.filter((t) => t.statusCode === 'occupied').length;
    const dirtyTables = tableRows.filter((t) => t.statusCode === 'dirty').length;
    const availableTables = tableRows.filter((t) => t.statusCode === 'available').length;
    const occupancyPct = totalTables > 0 ? Number(((occupiedTables / totalTables) * 100).toFixed(1)) : 0;

    // Rotación promedio hoy (minutos desde createdAt hasta completedAt en pedidos de mesa)
    const [rotationAgg] = await db
      .select({
        completedTableOrders: count(),
        avgMinutes: sql<string>`COALESCE(AVG(EXTRACT(EPOCH FROM (${orders.completedAt} - ${orders.createdAt})) / 60.0), 0)`,
      })
      .from(orders)
      .where(and(
        eq(orders.branchId, branchId),
        isNotNull(orders.tableId),
        eq(orders.status, 'completed'),
        isNotNull(orders.completedAt),
        gte(orders.createdAt, todayStart),
      ));

    // 2. Semáforo antifraude (hoy)
    const [postKitchenVoids] = await db
      .select({
        count: count(),
        amount: sql<string>`COALESCE(SUM(COALESCE(${ordersItemsDeleted.quantity}, 1) * COALESCE(CAST(${ordersItemsDeleted.unitPriceSnapshot} AS DECIMAL), CAST(${orderItems.unitPrice} AS DECIMAL), 0)), 0)`,
      })
      .from(ordersItemsDeleted)
      .leftJoin(orderItems, eq(ordersItemsDeleted.orderItemId, orderItems.id))
      .where(and(
        eq(ordersItemsDeleted.branchId, branchId),
        eq(ordersItemsDeleted.wasSentToKitchen, true),
        gte(ordersItemsDeleted.createdAt, todayStart),
      ));

    const [courtesiesToday] = await db
      .select({
        count: count(),
        amount: sql<string>`COALESCE(SUM(CAST(${orders.courtesyAmount} AS DECIMAL)), 0)`,
      })
      .from(orders)
      .where(and(
        eq(orders.branchId, branchId),
        gte(orders.createdAt, todayStart),
        sql`CAST(${orders.courtesyAmount} AS DECIMAL) > 0`,
      ));

    const [discountsToday] = await db
      .select({
        count: count(),
        amount: sql<string>`COALESCE(SUM(CAST(${orders.discountAmount} AS DECIMAL)), 0)`,
      })
      .from(orders)
      .where(and(
        eq(orders.branchId, branchId),
        gte(orders.createdAt, todayStart),
        sql`CAST(${orders.discountAmount} AS DECIMAL) > 0`,
      ));

    const [prebillReprintsToday] = await db
      .select({
        count: count(),
      })
      .from(prebillPrintLogs)
      .where(and(
        eq(prebillPrintLogs.branchId, branchId),
        sql`${prebillPrintLogs.printNumber} > 1`,
        gte(prebillPrintLogs.createdAt, todayStart),
      ));

    const [paymentChangesToday] = await db
      .select({ count: count() })
      .from(cashMovements)
      .innerJoin(cashSessions, eq(cashMovements.sessionId, cashSessions.id))
      .where(and(
        eq(cashSessions.branchId, branchId),
        eq(cashMovements.reference, 'cambio_forma_pago'),
        gte(cashMovements.createdAt, todayStart),
      ));

    const antifraudScore =
      (postKitchenVoids?.count ?? 0) * 3 +
      (prebillReprintsToday?.count ?? 0) * 2 +
      (courtesiesToday?.count ?? 0) +
      (paymentChangesToday?.count ?? 0) * 2;
    const semaphoreLevel: 'green' | 'amber' | 'red' =
      antifraudScore >= 8 ? 'red' : antifraudScore >= 3 ? 'amber' : 'green';

    // 3. Alertas de stock mínimo (top 10 más críticos en la sede)
    const lowStockRows = await db
      .select({
        itemId: items.id,
        itemCode: items.code,
        itemName: items.shortDescription,
        areaName: storageAreas.name,
        currentStock: stockSnapshot.currentStock,
        minStock: sql<string>`COALESCE(${itemAreaAssignments.reorderLevel}, ${items.minStock}, 0)`,
      })
      .from(stockSnapshot)
      .innerJoin(items, eq(stockSnapshot.itemId, items.id))
      .innerJoin(storageAreas, eq(stockSnapshot.areaId, storageAreas.id))
      .leftJoin(
        itemAreaAssignments,
        and(eq(itemAreaAssignments.itemId, stockSnapshot.itemId), eq(itemAreaAssignments.areaId, stockSnapshot.areaId)),
      )
      .where(and(
        eq(stockSnapshot.branchId, branchId),
        eq(items.isActive, true),
        sql`COALESCE(${itemAreaAssignments.reorderLevel}, ${items.minStock}, 0) > 0`,
        sql`CAST(${stockSnapshot.currentStock} AS DECIMAL) <= CAST(COALESCE(${itemAreaAssignments.reorderLevel}, ${items.minStock}, 0) AS DECIMAL)`,
      ))
      .orderBy(sql`CAST(${stockSnapshot.currentStock} AS DECIMAL) - CAST(COALESCE(${itemAreaAssignments.reorderLevel}, ${items.minStock}, 0) AS DECIMAL) ASC`)
      .limit(10);

    // 4. Ranking de mozos en vivo (hoy) — propinas netas desde cash_movements para cuadrar con Reportes
    const waiterRankingRows = await db
      .select({
        waiterId: orders.waiterId,
        waiterName: users.name,
        ordersCount: count(),
        tablesCount: sql<number>`COUNT(DISTINCT ${orders.tableId})::int`,
        totalSales: sql<string>`COALESCE(SUM(CASE WHEN ${orders.isCourtesy} THEN 0 ELSE CAST(${orders.total} AS DECIMAL) END), 0)`,
      })
      .from(orders)
      .innerJoin(users, eq(orders.waiterId, users.id))
      .where(and(
        eq(orders.branchId, branchId),
        ne(orders.status, 'cancelled'),
        isNotNull(orders.waiterId),
        gte(orders.createdAt, todayStart),
      ))
      .groupBy(orders.waiterId, users.name)
      .orderBy(desc(sql`5`))
      .limit(10);

    const notReversedLive = notReversedIncomeSql({
      id: cashMovements.id,
      sessionId: cashMovements.sessionId,
      orderId: cashMovements.orderId,
      splitId: cashMovements.splitId,
      reference: cashMovements.reference,
    });
    const signedTipLive = sql`CASE WHEN ${cashMovements.movementType} = 'income' THEN CAST(${cashMovements.tipAmount} AS DECIMAL) ELSE -CAST(${cashMovements.tipAmount} AS DECIMAL) END`;
    const waiterTipsTodayRows = await db
      .select({
        waiterId: orders.waiterId,
        tipsTotal: sql<string>`COALESCE(SUM(${signedTipLive}), 0)`,
      })
      .from(cashMovements)
      .innerJoin(cashSessions, eq(cashMovements.sessionId, cashSessions.id))
      .innerJoin(orders, eq(cashMovements.orderId, orders.id))
      .where(and(
        eq(cashSessions.branchId, branchId),
        isNotNull(orders.waiterId),
        gte(cashMovements.createdAt, todayStart),
        sql`CAST(${cashMovements.tipAmount} AS DECIMAL) > 0`,
        sql`(
          (${cashMovements.movementType} = 'income' AND ${notReversedLive})
          OR (${cashMovements.movementType} = 'expense' AND ${cashMovements.reference} = 'cambio_forma_pago')
        )`,
      ))
      .groupBy(orders.waiterId);
    const waiterTipsTodayMap = new Map(waiterTipsTodayRows.map((t) => [t.waiterId, toNum(t.tipsTotal)]));

    // Ventas en vivo de hoy
    const [salesToday] = await db
      .select({
        ordersCount: count(),
        totalSales: sql<string>`COALESCE(SUM(CASE WHEN ${orders.isCourtesy} THEN 0 ELSE CAST(${orders.total} AS DECIMAL) END), 0)`,
        activeOrders: sql<number>`COUNT(*) FILTER (WHERE ${orders.status} IN ('pending','confirmed','preparing','ready_for_pickup'))::int`,
      })
      .from(orders)
      .where(and(
        eq(orders.branchId, branchId),
        ne(orders.status, 'cancelled'),
        gte(orders.createdAt, todayStart),
      ));

    return {
      updatedAt: now.toISOString(),
      salesToday: {
        totalSales: roundMoney(toNum(salesToday?.totalSales)),
        ordersCount: salesToday?.ordersCount ?? 0,
        activeOrders: salesToday?.activeOrders ?? 0,
      },
      tables: {
        total: totalTables,
        occupied: occupiedTables,
        available: availableTables,
        dirty: dirtyTables,
        occupancyPct,
        avgRotationMinutes: Number(toNum(rotationAgg?.avgMinutes).toFixed(1)),
        completedTableOrders: rotationAgg?.completedTableOrders ?? 0,
      },
      antifraud: {
        level: semaphoreLevel,
        postKitchenVoidsCount: postKitchenVoids?.count ?? 0,
        postKitchenVoidsAmount: roundMoney(toNum(postKitchenVoids?.amount)),
        courtesiesCount: courtesiesToday?.count ?? 0,
        courtesiesAmount: roundMoney(toNum(courtesiesToday?.amount)),
        discountsCount: discountsToday?.count ?? 0,
        discountsAmount: roundMoney(toNum(discountsToday?.amount)),
        prebillReprintsCount: prebillReprintsToday?.count ?? 0,
        paymentChangesCount: paymentChangesToday?.count ?? 0,
      },
      lowStockAlerts: lowStockRows.map((r) => ({
        itemId: r.itemId,
        itemCode: r.itemCode,
        itemName: r.itemName,
        areaName: r.areaName,
        currentStock: toNum(r.currentStock),
        minStock: toNum(r.minStock),
      })),
      waiterRanking: waiterRankingRows.map((r) => {
        const sales = roundMoney(toNum(r.totalSales));
        return {
          waiterId: r.waiterId,
          waiterName: r.waiterName,
          ordersCount: r.ordersCount,
          tablesCount: r.tablesCount,
          totalSales: sales,
          avgTicket: r.ordersCount > 0 ? roundMoney(sales / r.ordersCount) : 0,
          tipsTotal: roundMoney(waiterTipsTodayMap.get(r.waiterId) ?? 0),
        };
      }),
    };
  });
}

/**
 * A3. TABLERO DE PRODUCCIÓN / KDS (en vivo por estación)
 */
export async function getKdsDashboard(branchId: number) {
  const cacheKey = `kds:${branchId}`;
  return getOrSetDashboardCache(cacheKey, 15, async () => {
    const db = getTenantDb();
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);

    const stations = await db
      .select({
        id: kitchenStations.id,
        name: kitchenStations.name,
        code: kitchenStations.code,
        targetPrepMinutes: kitchenStations.targetPrepMinutes,
      })
      .from(kitchenStations)
      .where(and(eq(kitchenStations.branchId, branchId), eq(kitchenStations.isActive, true)));

    // Ítems despachados hoy con preparedAt para calcular promedios y SLA
    const preparedRows = await db
      .select({
        stationId: orderItems.kitchenStationId,
        dispatchedCount: count(),
        avgPrepMinutes: sql<string>`COALESCE(AVG(EXTRACT(EPOCH FROM (${orderItems.preparedAt} - COALESCE(${orderItems.sentToKitchenAt}, ${orderItems.printedAt}, ${orderItems.createdAt}))) / 60.0), 0)`,
        onTimeCount: sql<number>`COUNT(*) FILTER (WHERE EXTRACT(EPOCH FROM (${orderItems.preparedAt} - COALESCE(${orderItems.sentToKitchenAt}, ${orderItems.printedAt}, ${orderItems.createdAt}))) / 60.0 <= COALESCE(${kitchenStations.targetPrepMinutes}, 15))::int`,
      })
      .from(orderItems)
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .leftJoin(kitchenStations, eq(orderItems.kitchenStationId, kitchenStations.id))
      .where(and(
        eq(orders.branchId, branchId),
        ne(orders.status, 'cancelled'),
        isNull(orderItems.deletedAt),
        isNotNull(orderItems.preparedAt),
        gte(orderItems.createdAt, todayStart),
      ))
      .groupBy(orderItems.kitchenStationId);

    // Cola pendiente actual (ítems enviados a cocina aún no completados)
    const pendingRows = await db
      .select({
        itemId: orderItems.id,
        orderId: orders.id,
        trackingCode: orders.trackingCode,
        tableName: orders.tableName,
        stationId: orderItems.kitchenStationId,
        productName: orderItems.productName,
        quantity: orderItems.quantity,
        preparedQty: orderItems.preparedQty,
        sentAt: sql<Date>`COALESCE(${orderItems.sentToKitchenAt}, ${orderItems.printedAt}, ${orderItems.createdAt})`,
      })
      .from(orderItems)
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .where(and(
        eq(orders.branchId, branchId),
        inArray(orders.status, ['pending', 'confirmed', 'preparing']),
        isNull(orderItems.deletedAt),
        sql`${orderItems.preparedQty} < ${orderItems.quantity}`,
      ))
      .orderBy(sql`COALESCE(${orderItems.sentToKitchenAt}, ${orderItems.printedAt}, ${orderItems.createdAt}) ASC`)
      .limit(100);

    const preparedByStation = new Map(preparedRows.map((r) => [r.stationId, r]));

    const stationSummaries = stations.map((st) => {
      const prep = preparedByStation.get(st.id);
      const pending = pendingRows.filter((p) => p.stationId === st.id);
      const delayed = pending.filter((p) => {
        const mins = (now.getTime() - new Date(p.sentAt).getTime()) / 60_000;
        return mins > st.targetPrepMinutes;
      });
      const dispatchedCount = prep?.dispatchedCount ?? 0;
      const slaPct = dispatchedCount > 0
        ? Number((((prep?.onTimeCount ?? 0) / dispatchedCount) * 100).toFixed(1))
        : 100;

      return {
        stationId: st.id,
        stationName: st.name,
        stationCode: st.code,
        targetPrepMinutes: st.targetPrepMinutes,
        dispatchedToday: dispatchedCount,
        avgPrepMinutes: Number(toNum(prep?.avgPrepMinutes).toFixed(1)),
        slaCompliancePct: slaPct,
        pendingCount: pending.reduce((acc, p) => acc + (p.quantity - p.preparedQty), 0),
        delayedCount: delayed.length,
      };
    });

    const totalPending = pendingRows.reduce((acc, p) => acc + (p.quantity - p.preparedQty), 0);
    const totalDispatched = preparedRows.reduce((acc, r) => acc + r.dispatchedCount, 0);
    const globalAvgPrep = totalDispatched > 0
      ? Number((preparedRows.reduce((acc, r) => acc + toNum(r.avgPrepMinutes) * r.dispatchedCount, 0) / totalDispatched).toFixed(1))
      : 0;

    return {
      updatedAt: now.toISOString(),
      summary: {
        totalPendingItems: totalPending,
        totalDispatchedToday: totalDispatched,
        globalAvgPrepMinutes: globalAvgPrep,
        totalDelayedItems: stationSummaries.reduce((acc, s) => acc + s.delayedCount, 0),
      },
      stations: stationSummaries,
      pendingQueue: pendingRows.slice(0, 30).map((p) => ({
        itemId: p.itemId,
        orderId: p.orderId,
        orderCode: p.trackingCode || p.orderId,
        tableName: p.tableName,
        stationId: p.stationId,
        productName: p.productName,
        remainingQty: p.quantity - p.preparedQty,
        elapsedMinutes: Number(((now.getTime() - new Date(p.sentAt).getTime()) / 60_000).toFixed(1)),
      })),
    };
  });
}

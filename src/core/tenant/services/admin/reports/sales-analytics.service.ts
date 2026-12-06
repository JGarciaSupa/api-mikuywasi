import {
  orders,
  orderItems,
  orderItemExtras,
  orderPayments,
  billingDocuments,
  branches,
  cashSessions,
  cashMovements,
  products,
  users,
} from '@/db/tenant/schema';
import { eq, and, ne, gte, lte, inArray, isNull, isNotNull, sql, count, desc } from 'drizzle-orm';
import { getTenantDb } from '@/utils/tenant-context';
import { type AnalyticsFilters, toNum, roundMoney } from './shared';
import { notReversedIncomeSql } from '../../shared/cash-reversal.service';

/**
 * 1. CONSOLIDADO POR CANAL Y FORMA DE PAGO (con matrices pivote, retenciones y vouchers)
 */
export async function getConsolidatedChannelPaymentReport(filters: AnalyticsFilters) {
  const db = getTenantDb();
  const { branchIds, startDate, endDate, dateMode } = filters;
  if (branchIds.length === 0) {
    return {
      kpis: { grossCollected: 0, tipsTotal: 0, retentionsTotal: 0, netReal: 0, transactionsCount: 0 },
      channelByMethodPivot: { rows: [], columns: [], cells: {} },
      branchByChannelPivot: { rows: [], columns: [], cells: {} },
      voucherReconciliation: [],
    };
  }

  const dateCond = dateMode === 'shift'
    ? and(gte(cashSessions.openedAt, startDate), lte(cashSessions.openedAt, endDate))
    : and(gte(cashMovements.createdAt, startDate), lte(cashMovements.createdAt, endDate));

  const notReversed = notReversedIncomeSql({
    id: cashMovements.id,
    sessionId: cashMovements.sessionId,
    orderId: cashMovements.orderId,
    splitId: cashMovements.splitId,
    reference: cashMovements.reference,
  });

  const rows = await db
    .select({
      branchName: branches.name,
      channel: sql<string>`COALESCE(${orders.salesChannelName}, ${orders.deliveryType}, 'Sin canal')`,
      method: sql<string>`COALESCE(${cashMovements.paymentMethod}, 'Sin método')`,
      amount: cashMovements.amount,
      tipAmount: cashMovements.tipAmount,
      retentionAmount: cashMovements.retentionAmount,
      reference: cashMovements.reference,
      orderId: cashMovements.orderId,
      orderTrackingCode: orders.trackingCode,
      createdAt: cashMovements.createdAt,
      isCash: cashMovements.isCash,
    })
    .from(cashMovements)
    .innerJoin(cashSessions, eq(cashMovements.sessionId, cashSessions.id))
    .innerJoin(branches, eq(cashSessions.branchId, branches.id))
    .leftJoin(orders, eq(cashMovements.orderId, orders.id))
    .where(and(
      inArray(cashSessions.branchId, branchIds),
      eq(cashMovements.movementType, 'income'),
      isNotNull(cashMovements.orderId),
      sql`${cashMovements.reference} IS DISTINCT FROM 'cambio_forma_pago'`,
      notReversed,
      dateCond,
    ))
    .orderBy(desc(cashMovements.createdAt))
    .limit(10000);

  let grossCollected = 0;
  let tipsTotal = 0;
  let retentionsTotal = 0;

  const channelsSet = new Set<string>();
  const methodsSet = new Set<string>();
  const branchesSet = new Set<string>();

  const cmCells: Record<string, Record<string, { amount: number; count: number; retention: number }>> = {};
  const bcCells: Record<string, Record<string, { amount: number; count: number }>> = {};

  const vouchers: Array<{
    createdAt: Date | null;
    branchName: string;
    orderCode: string;
    channel: string;
    method: string;
    reference: string;
    amount: number;
    retention: number;
    net: number;
  }> = [];

  for (const r of rows) {
    const amt = toNum(r.amount) - toNum(r.tipAmount);
    const tip = toNum(r.tipAmount);
    const ret = toNum(r.retentionAmount);

    grossCollected += amt;
    tipsTotal += tip;
    retentionsTotal += ret;

    channelsSet.add(r.channel);
    methodsSet.add(r.method);
    branchesSet.add(r.branchName);

    cmCells[r.channel] ??= {};
    const cm = cmCells[r.channel][r.method] ?? { amount: 0, count: 0, retention: 0 };
    cm.amount = roundMoney(cm.amount + amt);
    cm.count += 1;
    cm.retention = roundMoney(cm.retention + ret);
    cmCells[r.channel][r.method] = cm;

    bcCells[r.branchName] ??= {};
    const bc = bcCells[r.branchName][r.channel] ?? { amount: 0, count: 0 };
    bc.amount = roundMoney(bc.amount + amt);
    bc.count += 1;
    bcCells[r.branchName][r.channel] = bc;

    if (!r.isCash && r.reference) {
      vouchers.push({
        createdAt: r.createdAt,
        branchName: r.branchName,
        orderCode: r.orderTrackingCode || r.orderId || '-',
        channel: r.channel,
        method: r.method,
        reference: r.reference,
        amount: roundMoney(amt),
        retention: roundMoney(ret),
        net: roundMoney(amt - ret),
      });
    }
  }

  return {
    kpis: {
      grossCollected: roundMoney(grossCollected),
      tipsTotal: roundMoney(tipsTotal),
      retentionsTotal: roundMoney(retentionsTotal),
      netReal: roundMoney(grossCollected - retentionsTotal),
      transactionsCount: rows.length,
    },
    channelByMethodPivot: {
      rows: [...channelsSet].sort(),
      columns: [...methodsSet].sort(),
      cells: cmCells,
    },
    branchByChannelPivot: {
      rows: [...branchesSet].sort(),
      columns: [...channelsSet].sort(),
      cells: bcCells,
    },
    voucherReconciliation: vouchers.slice(0, 500),
  };
}

/**
 * 2. CUENTAS POR COBRAR (Documentos con pago pendiente y cartera recuperada)
 */
export async function getAccountsReceivableReport(filters: AnalyticsFilters) {
  const db = getTenantDb();
  const { branchIds, startDate, endDate } = filters;
  if (branchIds.length === 0) {
    return {
      kpis: { pendingCount: 0, pendingTotal: 0, collectedCount: 0, collectedTotal: 0 },
      rows: [],
    };
  }

  const docs = await db
    .select({
      id: billingDocuments.id,
      branchName: branches.name,
      documentNumber: billingDocuments.documentNumber,
      documentType: billingDocuments.documentType,
      buyerName: billingDocuments.buyerName,
      buyerDocNumber: billingDocuments.buyerDocNumber,
      total: billingDocuments.total,
      currency: billingDocuments.currency,
      paymentPending: billingDocuments.paymentPending,
      paymentPendingNote: billingDocuments.paymentPendingNote,
      paymentCollectedAt: billingDocuments.paymentCollectedAt,
      paymentCollectedBy: billingDocuments.paymentCollectedBy,
      paymentCollectedMethod: billingDocuments.paymentCollectedMethod,
      paymentCollectedReference: billingDocuments.paymentCollectedReference,
      issuedAt: billingDocuments.issuedAt,
    })
    .from(billingDocuments)
    .innerJoin(branches, eq(billingDocuments.branchId, branches.id))
    .where(and(
      inArray(billingDocuments.branchId, branchIds),
      eq(billingDocuments.status, 'issued'),
      sql`(${billingDocuments.paymentPending} = TRUE OR ${billingDocuments.paymentCollectedAt} IS NOT NULL)`,
      gte(billingDocuments.issuedAt, startDate),
      lte(billingDocuments.issuedAt, endDate),
    ))
    .orderBy(desc(billingDocuments.issuedAt))
    .limit(1000);

  const now = Date.now();
  let pendingCount = 0;
  let pendingTotal = 0;
  let collectedCount = 0;
  let collectedTotal = 0;

  const mapped = docs.map((d) => {
    const amount = roundMoney(toNum(d.total));
    const isCollected = !d.paymentPending && d.paymentCollectedAt != null;
    if (isCollected) {
      collectedCount += 1;
      collectedTotal += amount;
    } else {
      pendingCount += 1;
      pendingTotal += amount;
    }
    const issuedMs = d.issuedAt ? new Date(d.issuedAt).getTime() : now;
    const endMs = isCollected && d.paymentCollectedAt ? new Date(d.paymentCollectedAt).getTime() : now;
    const agingDays = Math.max(0, Math.floor((endMs - issuedMs) / 86_400_000));

    return {
      id: d.id,
      branchName: d.branchName,
      documentNumber: d.documentNumber,
      documentType: d.documentType,
      customerName: d.buyerName || 'Cliente sin nombre',
      customerDoc: d.buyerDocNumber || '-',
      total: amount,
      currency: d.currency,
      status: isCollected ? 'collected' : 'pending',
      note: d.paymentPendingNote || null,
      issuedAt: d.issuedAt,
      collectedAt: d.paymentCollectedAt,
      collectedBy: d.paymentCollectedBy,
      collectedMethod: d.paymentCollectedMethod,
      collectedReference: d.paymentCollectedReference,
      agingDays,
    };
  });

  return {
    kpis: {
      pendingCount,
      pendingTotal: roundMoney(pendingTotal),
      collectedCount,
      collectedTotal: roundMoney(collectedTotal),
    },
    rows: mapped,
  };
}

/**
 * 3. PRODUCTIVIDAD POR MOZO + LIQUIDACIÓN DE PROPINAS (Efectivo vs. Digital)
 */
export async function getWaiterProductivityReport(filters: AnalyticsFilters) {
  const db = getTenantDb();
  const { branchIds, startDate, endDate, dateMode } = filters;
  if (branchIds.length === 0) {
    return {
      kpis: { totalSales: 0, totalWaiters: 0, totalTips: 0, cashTips: 0, digitalTips: 0, avgUpsellPct: 0 },
      waiters: [],
    };
  }

  const orderDateCond = dateMode === 'shift'
    ? and(gte(cashSessions.openedAt, startDate), lte(cashSessions.openedAt, endDate))
    : and(gte(orders.createdAt, startDate), lte(orders.createdAt, endDate));

  // Ventas, mesas, PAX por mozo
  const salesRows = await db
    .select({
      waiterId: orders.waiterId,
      waiterName: users.name,
      ordersCount: count(),
      tablesAttended: sql<number>`COUNT(DISTINCT ${orders.tableId})::int`,
      paxTotal: sql<number>`COALESCE(SUM(COALESCE(${orders.paxAdults}, 0) + COALESCE(${orders.paxChildren}, 0)), 0)::int`,
      totalSales: sql<string>`COALESCE(SUM(CASE WHEN ${orders.isCourtesy} THEN 0 ELSE CAST(${orders.total} AS DECIMAL) END), 0)`,
    })
    .from(orders)
    .innerJoin(cashSessions, eq(orders.cashSessionId, cashSessions.id))
    .innerJoin(users, eq(orders.waiterId, users.id))
    .where(and(
      inArray(orders.branchId, branchIds),
      ne(orders.status, 'cancelled'),
      isNotNull(orders.waiterId),
      orderDateCond,
    ))
    .groupBy(orders.waiterId, users.name)
    .orderBy(desc(sql`6`));

  // Venta sugestiva: pedidos que incluyen productos marcados is_upsell = true o extras pagados
  const upsellRows = await db
    .select({
      waiterId: orders.waiterId,
      upsellOrdersCount: sql<number>`COUNT(DISTINCT ${orders.id})::int`,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .innerJoin(cashSessions, eq(orders.cashSessionId, cashSessions.id))
    .leftJoin(products, eq(orderItems.productId, products.id))
    .where(and(
      inArray(orders.branchId, branchIds),
      ne(orders.status, 'cancelled'),
      isNull(orderItems.deletedAt),
      isNotNull(orders.waiterId),
      orderDateCond,
      sql`(${products.isUpsell} = TRUE OR EXISTS (SELECT 1 FROM ${orderItemExtras} e WHERE e.order_item_id = ${orderItems.id} AND CAST(e.total_price AS DECIMAL) > 0))`,
    ))
    .groupBy(orders.waiterId);

  const upsellMap = new Map(upsellRows.map((r) => [r.waiterId, r.upsellOrdersCount]));

  // Liquidación de propinas: efectivo vs digital por mozo
  const notReversed = notReversedIncomeSql({
    id: cashMovements.id,
    sessionId: cashMovements.sessionId,
    orderId: cashMovements.orderId,
    splitId: cashMovements.splitId,
    reference: cashMovements.reference,
  });

  const movDateCond = dateMode === 'shift'
    ? and(gte(cashSessions.openedAt, startDate), lte(cashSessions.openedAt, endDate))
    : and(gte(cashMovements.createdAt, startDate), lte(cashMovements.createdAt, endDate));

  const tipsRows = await db
    .select({
      waiterId: orders.waiterId,
      cashTips: sql<string>`COALESCE(SUM(CAST(${cashMovements.tipAmount} AS DECIMAL)) FILTER (WHERE ${cashMovements.isCash} IS TRUE), 0)`,
      digitalTips: sql<string>`COALESCE(SUM(CAST(${cashMovements.tipAmount} AS DECIMAL)) FILTER (WHERE ${cashMovements.isCash} IS NOT TRUE), 0)`,
      tipsCount: count(),
    })
    .from(cashMovements)
    .innerJoin(cashSessions, eq(cashMovements.sessionId, cashSessions.id))
    .innerJoin(orders, eq(cashMovements.orderId, orders.id))
    .where(and(
      inArray(cashSessions.branchId, branchIds),
      eq(cashMovements.movementType, 'income'),
      sql`CAST(${cashMovements.tipAmount} AS DECIMAL) > 0`,
      isNotNull(orders.waiterId),
      notReversed,
      movDateCond,
    ))
    .groupBy(orders.waiterId);

  const tipsMap = new Map(tipsRows.map((r) => [r.waiterId, r]));

  const waiters = salesRows.map((r) => {
    const sales = roundMoney(toNum(r.totalSales));
    const upsellOrders = upsellMap.get(r.waiterId) ?? 0;
    const tip = tipsMap.get(r.waiterId);
    const cashTips = roundMoney(toNum(tip?.cashTips));
    const digitalTips = roundMoney(toNum(tip?.digitalTips));
    const totalTips = roundMoney(cashTips + digitalTips);

    return {
      waiterId: r.waiterId!,
      waiterName: r.waiterName,
      ordersCount: r.ordersCount,
      tablesAttended: r.tablesAttended,
      paxTotal: r.paxTotal,
      totalSales: sales,
      avgTicket: r.ordersCount > 0 ? roundMoney(sales / r.ordersCount) : 0,
      ticketPerPax: r.paxTotal > 0 ? roundMoney(sales / r.paxTotal) : 0,
      upsellOrders,
      upsellPct: r.ordersCount > 0 ? Number(((upsellOrders / r.ordersCount) * 100).toFixed(1)) : 0,
      cashTips,
      digitalTips,
      totalTips,
    };
  });

  const totalSales = roundMoney(waiters.reduce((acc, w) => acc + w.totalSales, 0));
  const cashTips = roundMoney(waiters.reduce((acc, w) => acc + w.cashTips, 0));
  const digitalTips = roundMoney(waiters.reduce((acc, w) => acc + w.digitalTips, 0));
  const totalOrders = waiters.reduce((acc, w) => acc + w.ordersCount, 0);
  const totalUpsell = waiters.reduce((acc, w) => acc + w.upsellOrders, 0);

  return {
    kpis: {
      totalSales,
      totalWaiters: waiters.length,
      totalTips: roundMoney(cashTips + digitalTips),
      cashTips,
      digitalTips,
      avgUpsellPct: totalOrders > 0 ? Number(((totalUpsell / totalOrders) * 100).toFixed(1)) : 0,
    },
    waiters,
  };
}

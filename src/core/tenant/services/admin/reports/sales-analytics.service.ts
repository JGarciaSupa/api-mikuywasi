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
      kpis: { totalSales: 0, totalWaiters: 0, totalTips: 0, cashTips: 0, digitalTips: 0, tipsCount: 0, avgUpsellPct: 0 },
      waiters: [],
      tipsByMethod: [],
      tipsDetail: [],
    };
  }

  const orderDateCond = dateMode === 'shift'
    ? and(gte(cashSessions.openedAt, startDate), lte(cashSessions.openedAt, endDate))
    : and(gte(orders.createdAt, startDate), lte(orders.createdAt, endDate));

  // Ventas, mesas, PAX por mozo (incluyendo pedidos sin mozo asignado bajo id 0)
  const salesRows = await db
    .select({
      waiterId: sql<number>`COALESCE(${orders.waiterId}, 0)::int`,
      waiterName: sql<string>`COALESCE(${users.name}, 'Sin mozo / Caja')`,
      ordersCount: count(),
      tablesAttended: sql<number>`COUNT(DISTINCT ${orders.tableId})::int`,
      paxTotal: sql<number>`COALESCE(SUM(COALESCE(${orders.paxAdults}, 0) + COALESCE(${orders.paxChildren}, 0)), 0)::int`,
      totalSales: sql<string>`COALESCE(SUM(CASE WHEN ${orders.isCourtesy} THEN 0 ELSE CAST(${orders.total} AS DECIMAL) END), 0)`,
    })
    .from(orders)
    .innerJoin(cashSessions, eq(orders.cashSessionId, cashSessions.id))
    .leftJoin(users, eq(orders.waiterId, users.id))
    .where(and(
      inArray(orders.branchId, branchIds),
      ne(orders.status, 'cancelled'),
      orderDateCond,
    ))
    .groupBy(sql`COALESCE(${orders.waiterId}, 0)`, sql`COALESCE(${users.name}, 'Sin mozo / Caja')`)
    .orderBy(desc(sql`6`));

  // Venta sugestiva: pedidos que incluyen productos marcados is_upsell = true o extras pagados
  const upsellRows = await db
    .select({
      waiterId: sql<number>`COALESCE(${orders.waiterId}, 0)::int`,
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
      orderDateCond,
      sql`(${products.isUpsell} = TRUE OR EXISTS (SELECT 1 FROM ${orderItemExtras} e WHERE e.order_item_id = ${orderItems.id} AND CAST(e.total_price AS DECIMAL) > 0))`,
    ))
    .groupBy(sql`COALESCE(${orders.waiterId}, 0)`);

  const upsellMap = new Map(upsellRows.map((r) => [r.waiterId, r.upsellOrdersCount]));

  // Liquidación de propinas: efectivo vs digital por mozo (incluye ajustes cambio_forma_pago y pedidos sin mozo)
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

  const tipEligibleCond = sql`(
    (${cashMovements.movementType} = 'income' AND ${notReversed})
    OR (${cashMovements.movementType} = 'expense' AND ${cashMovements.reference} = 'cambio_forma_pago')
  )`;
  const signedTipExpr = sql`CASE WHEN ${cashMovements.movementType} = 'income' THEN CAST(${cashMovements.tipAmount} AS DECIMAL) ELSE -CAST(${cashMovements.tipAmount} AS DECIMAL) END`;
  const signedAmountExpr = sql`CASE WHEN ${cashMovements.movementType} = 'income' THEN CAST(${cashMovements.amount} AS DECIMAL) ELSE -CAST(${cashMovements.amount} AS DECIMAL) END`;

  const tipsRows = await db
    .select({
      waiterId: sql<number>`COALESCE(${orders.waiterId}, 0)::int`,
      waiterName: sql<string>`COALESCE(${users.name}, 'Sin mozo / Caja')`,
      cashTips: sql<string>`COALESCE(SUM(${signedTipExpr}) FILTER (WHERE ${cashMovements.isCash} IS TRUE), 0)`,
      digitalTips: sql<string>`COALESCE(SUM(${signedTipExpr}) FILTER (WHERE ${cashMovements.isCash} IS NOT TRUE), 0)`,
      tipsCount: sql<number>`COUNT(*) FILTER (WHERE ${cashMovements.movementType} = 'income')::int`,
    })
    .from(cashMovements)
    .innerJoin(cashSessions, eq(cashMovements.sessionId, cashSessions.id))
    .innerJoin(orders, eq(cashMovements.orderId, orders.id))
    .leftJoin(users, eq(orders.waiterId, users.id))
    .where(and(
      inArray(cashSessions.branchId, branchIds),
      sql`CAST(${cashMovements.tipAmount} AS DECIMAL) > 0`,
      tipEligibleCond,
      movDateCond,
    ))
    .groupBy(sql`COALESCE(${orders.waiterId}, 0)`, sql`COALESCE(${users.name}, 'Sin mozo / Caja')`);

  const tipsMap = new Map(tipsRows.map((r) => [r.waiterId, r]));

  // Unión completa: mozos con ventas + mozos que solo cobraron propinas en este rango
  const salesMap = new Map(salesRows.map((r) => [r.waiterId, r]));
  const allWaiterIds = [...new Set([...salesMap.keys(), ...tipsMap.keys()])];

  const waiters = allWaiterIds.map((wid) => {
    const r = salesMap.get(wid);
    const tip = tipsMap.get(wid);
    const waiterName = r?.waiterName ?? tip?.waiterName ?? 'Sin mozo / Caja';
    const ordersCount = r?.ordersCount ?? 0;
    const tablesAttended = r?.tablesAttended ?? 0;
    const paxTotal = r?.paxTotal ?? 0;
    const sales = roundMoney(toNum(r?.totalSales));
    const upsellOrders = upsellMap.get(wid) ?? 0;
    const cashTips = roundMoney(toNum(tip?.cashTips));
    const digitalTips = roundMoney(toNum(tip?.digitalTips));
    const totalTips = roundMoney(cashTips + digitalTips);

    return {
      waiterId: wid,
      waiterName,
      ordersCount,
      tablesAttended,
      paxTotal,
      totalSales: sales,
      avgTicket: ordersCount > 0 ? roundMoney(sales / ordersCount) : 0,
      ticketPerPax: paxTotal > 0 ? roundMoney(sales / paxTotal) : 0,
      upsellOrders,
      upsellPct: ordersCount > 0 ? Number(((upsellOrders / ordersCount) * 100).toFixed(1)) : 0,
      cashTips,
      digitalTips,
      totalTips,
      tipsCount: tip?.tipsCount ?? 0,
    };
  }).sort((a, b) => b.totalSales - a.totalSales || b.totalTips - a.totalTips);

  // Resumen de propinas por medio de pago (para cuadrar con cierre de lote POS)
  const tipsByMethodRows = await db
    .select({
      method: sql<string>`COALESCE(${cashMovements.paymentMethod}, 'Sin método')`,
      isCash: sql<boolean>`COALESCE(${cashMovements.isCash}, FALSE)`,
      tipsCount: sql<number>`COUNT(*) FILTER (WHERE ${cashMovements.movementType} = 'income')::int`,
      tipsTotal: sql<string>`COALESCE(SUM(${signedTipExpr}), 0)`,
      totalCollected: sql<string>`COALESCE(SUM(${signedAmountExpr}), 0)`,
    })
    .from(cashMovements)
    .innerJoin(cashSessions, eq(cashMovements.sessionId, cashSessions.id))
    .where(and(
      inArray(cashSessions.branchId, branchIds),
      sql`CAST(${cashMovements.tipAmount} AS DECIMAL) > 0`,
      tipEligibleCond,
      movDateCond,
    ))
    .groupBy(sql`COALESCE(${cashMovements.paymentMethod}, 'Sin método')`, sql`COALESCE(${cashMovements.isCash}, FALSE)`)
    .orderBy(desc(sql`4`));

  const tipsByMethod = tipsByMethodRows
    .map((m) => {
      const tipsTotalVal = roundMoney(toNum(m.tipsTotal));
      const totalCollectedVal = roundMoney(toNum(m.totalCollected));
      return {
        method: m.method,
        isCash: Boolean(m.isCash),
        tipsCount: m.tipsCount,
        tipsTotal: tipsTotalVal,
        salesWithoutTip: roundMoney(totalCollectedVal - tipsTotalVal),
        totalCollected: totalCollectedVal,
      };
    })
    .filter((m) => Math.abs(m.tipsTotal) > 0.001 || m.tipsCount > 0);

  // Detalle auditable línea por línea de cobros con propina (últimos 500)
  const tipsDetailRows = await db
    .select({
      id: cashMovements.id,
      paidAt: cashMovements.createdAt,
      sessionCode: cashSessions.code,
      orderId: cashMovements.orderId,
      splitId: cashMovements.splitId,
      orderCode: orders.trackingCode,
      tableName: orders.tableName,
      waiterName: sql<string>`COALESCE(${users.name}, 'Sin mozo / Caja')`,
      cashierName: cashMovements.createdBy,
      paymentMethod: sql<string>`COALESCE(${cashMovements.paymentMethod}, 'Sin método')`,
      isCash: sql<boolean>`COALESCE(${cashMovements.isCash}, FALSE)`,
      reference: cashMovements.reference,
      movementType: cashMovements.movementType,
      amount: cashMovements.amount,
      tipAmount: cashMovements.tipAmount,
      documentNumber: sql<string | null>`(
        SELECT bd.document_number FROM billing_documents bd
        WHERE bd.order_id = ${cashMovements.orderId}
          AND (${cashMovements.splitId} IS NULL OR bd.split_id = ${cashMovements.splitId})
          AND bd.status = 'issued'
          AND bd.document_type NOT IN ('nota_de_credito', 'cortesia')
        ORDER BY bd.id DESC LIMIT 1
      )`,
    })
    .from(cashMovements)
    .innerJoin(cashSessions, eq(cashMovements.sessionId, cashSessions.id))
    .leftJoin(orders, eq(cashMovements.orderId, orders.id))
    .leftJoin(users, eq(orders.waiterId, users.id))
    .where(and(
      inArray(cashSessions.branchId, branchIds),
      sql`CAST(${cashMovements.tipAmount} AS DECIMAL) > 0`,
      tipEligibleCond,
      movDateCond,
    ))
    .orderBy(desc(cashMovements.createdAt))
    .limit(500);

  const tipsDetail = tipsDetailRows.map((d) => {
    const sign = d.movementType === 'expense' ? -1 : 1;
    const totalCharged = roundMoney(sign * toNum(d.amount));
    const tipAmt = roundMoney(sign * toNum(d.tipAmount));
    return {
      id: d.id,
      paidAt: d.paidAt,
      sessionCode: d.sessionCode,
      documentNumber: d.documentNumber ?? null,
      orderCode: d.orderCode || d.orderId || '-',
      tableName: d.tableName ?? null,
      waiterName: d.waiterName,
      cashierName: d.cashierName || 'sistema',
      paymentMethod: d.paymentMethod,
      isCash: Boolean(d.isCash),
      reference: d.reference && d.reference !== 'cambio_forma_pago' ? d.reference : null,
      consumptionAmount: roundMoney(totalCharged - tipAmt),
      tipAmount: tipAmt,
      totalCharged,
      isAdjustment: d.reference === 'cambio_forma_pago',
    };
  });

  const totalSales = roundMoney(waiters.reduce((acc, w) => acc + w.totalSales, 0));
  const cashTips = roundMoney(waiters.reduce((acc, w) => acc + w.cashTips, 0));
  const digitalTips = roundMoney(waiters.reduce((acc, w) => acc + w.digitalTips, 0));
  const totalOrders = waiters.reduce((acc, w) => acc + w.ordersCount, 0);
  const totalUpsell = waiters.reduce((acc, w) => acc + w.upsellOrders, 0);
  const tipsCount = waiters.reduce((acc, w) => acc + w.tipsCount, 0);

  return {
    kpis: {
      totalSales,
      totalWaiters: waiters.filter((w) => w.waiterId > 0).length,
      totalTips: roundMoney(cashTips + digitalTips),
      cashTips,
      digitalTips,
      tipsCount,
      avgUpsellPct: totalOrders > 0 ? Number(((totalUpsell / totalOrders) * 100).toFixed(1)) : 0,
    },
    waiters,
    tipsByMethod,
    tipsDetail,
  };
}

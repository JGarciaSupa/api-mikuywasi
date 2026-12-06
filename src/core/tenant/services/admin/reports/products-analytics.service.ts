import {
  orders,
  orderItems,
  products,
  categories,
  kitchenStations,
  cashSessions,
  branches,
} from '@/db/tenant/schema';
import { eq, and, ne, gte, lte, inArray, isNull, isNotNull, sql, count, desc } from 'drizzle-orm';
import { getTenantDb } from '@/utils/tenant-context';
import { resolveRecipeUnitCosts } from '../../client/tenant.service';
import { type AnalyticsFilters, toNum, roundMoney } from './shared';

/**
 * 4. PALOTEO DE PRODUCTOS VALORIZADO (RANKING ABC — PARETO 80/15/5)
 */
export async function getAbcPaloteoReport(filters: AnalyticsFilters) {
  const db = getTenantDb();
  const { branchIds, startDate, endDate, dateMode } = filters;
  if (branchIds.length === 0) {
    return {
      kpis: { totalUnits: 0, grossSales: 0, discountsTotal: 0, netSales: 0, countA: 0, countB: 0, countC: 0 },
      categories: [],
      products: [],
    };
  }

  const dateCond = dateMode === 'shift'
    ? and(gte(cashSessions.openedAt, startDate), lte(cashSessions.openedAt, endDate))
    : and(gte(orders.createdAt, startDate), lte(orders.createdAt, endDate));

  const rawRows = await db
    .select({
      productId: orderItems.productId,
      productName: orderItems.productName,
      categoryName: sql<string>`COALESCE(${categories.name}, 'Sin categoría')`,
      quantity: sql<string>`COALESCE(SUM(${orderItems.quantity}), 0)`,
      avgUnitPrice: sql<string>`COALESCE(AVG(CAST(${orderItems.unitPrice} AS DECIMAL)), 0)`,
      discounts: sql<string>`COALESCE(SUM(CAST(${orderItems.discountAmount} AS DECIMAL)), 0)`,
      courtesies: sql<string>`COALESCE(SUM(CAST(${orderItems.courtesyAmount} AS DECIMAL)), 0)`,
      netSales: sql<string>`COALESCE(SUM(CASE WHEN ${orderItems.isCourtesy} THEN 0 ELSE CAST(${orderItems.totalPrice} AS DECIMAL) END), 0)`,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .innerJoin(cashSessions, eq(orders.cashSessionId, cashSessions.id))
    .leftJoin(products, eq(orderItems.productId, products.id))
    .leftJoin(categories, eq(products.categoryId, categories.id))
    .where(and(
      inArray(orders.branchId, branchIds),
      ne(orders.status, 'cancelled'),
      isNull(orderItems.deletedAt),
      dateCond,
    ))
    .groupBy(orderItems.productId, orderItems.productName, sql`3`)
    .orderBy(desc(sql`8`));

  const totalNet = rawRows.reduce((acc, r) => acc + toNum(r.netSales), 0);
  const totalUnits = rawRows.reduce((acc, r) => acc + toNum(r.quantity), 0);
  const totalDiscounts = rawRows.reduce((acc, r) => acc + toNum(r.discounts), 0);
  const totalCourtesies = rawRows.reduce((acc, r) => acc + toNum(r.courtesies), 0);

  let cumulativePct = 0;
  let countA = 0;
  let countB = 0;
  let countC = 0;

  const productRows = rawRows.map((r) => {
    const net = roundMoney(toNum(r.netSales));
    const disc = roundMoney(toNum(r.discounts));
    const gross = roundMoney(net + disc + toNum(r.courtesies));
    const sharePct = totalNet > 0 ? Number(((net / totalNet) * 100).toFixed(2)) : 0;
    cumulativePct = Number((cumulativePct + sharePct).toFixed(2));

    let abcClass: 'A' | 'B' | 'C' = 'C';
    if (cumulativePct <= 80 || countA === 0) {
      abcClass = 'A';
      countA += 1;
    } else if (cumulativePct <= 95) {
      abcClass = 'B';
      countB += 1;
    } else {
      abcClass = 'C';
      countC += 1;
    }

    return {
      productId: r.productId,
      productName: r.productName,
      categoryName: r.categoryName,
      quantity: toNum(r.quantity),
      unitPrice: roundMoney(toNum(r.avgUnitPrice)),
      grossSales: gross,
      discounts: disc,
      netSales: net,
      sharePct,
      cumulativePct: Math.min(100, cumulativePct),
      abcClass,
    };
  });

  // Agrupación jerárquica por categoría (pivote)
  const catMap = new Map<string, {
    categoryName: string;
    quantity: number;
    grossSales: number;
    discounts: number;
    netSales: number;
    sharePct: number;
    items: typeof productRows;
  }>();

  for (const p of productRows) {
    const entry = catMap.get(p.categoryName) ?? {
      categoryName: p.categoryName,
      quantity: 0,
      grossSales: 0,
      discounts: 0,
      netSales: 0,
      sharePct: 0,
      items: [],
    };
    entry.quantity += p.quantity;
    entry.grossSales = roundMoney(entry.grossSales + p.grossSales);
    entry.discounts = roundMoney(entry.discounts + p.discounts);
    entry.netSales = roundMoney(entry.netSales + p.netSales);
    entry.items.push(p);
    catMap.set(p.categoryName, entry);
  }

  const categoryGroups = [...catMap.values()]
    .map((c) => ({
      ...c,
      sharePct: totalNet > 0 ? Number(((c.netSales / totalNet) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.netSales - a.netSales);

  return {
    kpis: {
      totalUnits,
      grossSales: roundMoney(totalNet + totalDiscounts + totalCourtesies),
      discountsTotal: roundMoney(totalDiscounts),
      netSales: roundMoney(totalNet),
      countA,
      countB,
      countC,
    },
    categories: categoryGroups,
    products: productRows,
  };
}

/**
 * 5. INGENIERÍA DE MENÚ (RENTABILIDAD — MATRIZ KASAVANA / BCG)
 */
export async function getMenuEngineeringReport(filters: AnalyticsFilters) {
  const db = getTenantDb();
  const { branchIds, startDate, endDate, dateMode } = filters;
  if (branchIds.length === 0) {
    return {
      kpis: { totalNetExIgv: 0, totalFoodCost: 0, totalGrossMargin: 0, foodCostPct: 0, avgMargin: 0, popularityBenchmark: 0 },
      counts: { star: 0, plowhorse: 0, puzzle: 0, dog: 0 },
      items: [],
    };
  }

  const dateCond = dateMode === 'shift'
    ? and(gte(cashSessions.openedAt, startDate), lte(cashSessions.openedAt, endDate))
    : and(gte(orders.createdAt, startDate), lte(orders.createdAt, endDate));

  const lines = await db
    .select({
      productId: orderItems.productId,
      productName: orderItems.productName,
      categoryName: sql<string>`COALESCE(${categories.name}, 'Sin categoría')`,
      quantity: orderItems.quantity,
      totalPrice: orderItems.totalPrice,
      unitCost: orderItems.unitCost,
      taxSnapshot: orderItems.taxSnapshot,
      standardCost: products.standardCost,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .innerJoin(cashSessions, eq(orders.cashSessionId, cashSessions.id))
    .leftJoin(products, eq(orderItems.productId, products.id))
    .leftJoin(categories, eq(products.categoryId, categories.id))
    .where(and(
      inArray(orders.branchId, branchIds),
      ne(orders.status, 'cancelled'),
      eq(orderItems.isCourtesy, false),
      isNull(orderItems.deletedAt),
      dateCond,
    ));

  const missingCostIds = [...new Set(
    lines
      .filter((l) => l.unitCost == null && l.standardCost == null && l.productId != null)
      .map((l) => Number(l.productId)),
  )];
  const recipeCosts = missingCostIds.length > 0 ? await resolveRecipeUnitCosts(db, missingCostIds) : new Map<number, number>();

  const aggMap = new Map<string, {
    productId: number | null;
    productName: string;
    categoryName: string;
    units: number;
    netExIgv: number;
    totalCost: number;
    hasCostData: boolean;
  }>();

  for (const l of lines) {
    const key = l.productId != null ? `p:${l.productId}` : `n:${l.productName}`;
    const entry = aggMap.get(key) ?? {
      productId: l.productId,
      productName: l.productName,
      categoryName: l.categoryName,
      units: 0,
      netExIgv: 0,
      totalCost: 0,
      hasCostData: false,
    };

    const lineTotal = toNum(l.totalPrice);
    const igv = Array.isArray(l.taxSnapshot)
      ? l.taxSnapshot.filter((t) => t.key === 'igv').reduce((s, t) => s + toNum(t.amount), 0)
      : lineTotal - lineTotal / 1.18;
    const lineNetExIgv = Math.max(0, lineTotal - igv);

    const resolvedUnitCost =
      l.unitCost != null
        ? toNum(l.unitCost)
        : l.standardCost != null
          ? toNum(l.standardCost)
          : (l.productId != null ? (recipeCosts.get(Number(l.productId)) ?? null) : null);

    entry.units += l.quantity;
    entry.netExIgv += lineNetExIgv;
    if (resolvedUnitCost != null) {
      entry.totalCost += resolvedUnitCost * l.quantity;
      entry.hasCostData = true;
    }
    aggMap.set(key, entry);
  }

  const rawItems = [...aggMap.values()];
  const totalUnits = rawItems.reduce((acc, i) => acc + i.units, 0);
  const totalNetExIgv = rawItems.reduce((acc, i) => acc + i.netExIgv, 0);
  const totalFoodCost = rawItems.reduce((acc, i) => acc + i.totalCost, 0);
  const totalGrossMargin = totalNetExIgv - totalFoodCost;

  // Regla Kasavana-Smith: Popularidad >= 70% * (100 / N), Rentabilidad >= Margen Bruto promedio ponderado
  const avgMargin = totalUnits > 0 ? totalGrossMargin / totalUnits : 0;
  const popularityBenchmark = rawItems.length > 0 ? (100 / rawItems.length) * 0.7 : 0;

  const counts = { star: 0, plowhorse: 0, puzzle: 0, dog: 0 };

  const items = rawItems.map((i) => {
    const unitPriceExIgv = i.units > 0 ? roundMoney(i.netExIgv / i.units) : 0;
    const unitCost = i.units > 0 ? roundMoney(i.totalCost / i.units) : 0;
    const unitMargin = roundMoney(unitPriceExIgv - unitCost);
    const grossMargin = roundMoney(i.netExIgv - i.totalCost);
    const foodCostPct = i.netExIgv > 0 ? Number(((i.totalCost / i.netExIgv) * 100).toFixed(1)) : 0;
    const popularityPct = totalUnits > 0 ? Number(((i.units / totalUnits) * 100).toFixed(2)) : 0;

    const highPop = popularityPct >= popularityBenchmark;
    const highProfit = unitMargin >= avgMargin;

    let quadrant: 'star' | 'plowhorse' | 'puzzle' | 'dog';
    if (highPop && highProfit) quadrant = 'star';
    else if (highPop && !highProfit) quadrant = 'plowhorse';
    else if (!highPop && highProfit) quadrant = 'puzzle';
    else quadrant = 'dog';

    counts[quadrant] += 1;

    return {
      productId: i.productId,
      productName: i.productName,
      categoryName: i.categoryName,
      units: i.units,
      unitPriceExIgv,
      unitCost,
      unitMargin,
      netExIgv: roundMoney(i.netExIgv),
      totalCost: roundMoney(i.totalCost),
      grossMargin,
      foodCostPct,
      popularityPct,
      hasCostData: i.hasCostData,
      quadrant,
    };
  }).sort((a, b) => b.grossMargin - a.grossMargin);

  return {
    kpis: {
      totalNetExIgv: roundMoney(totalNetExIgv),
      totalFoodCost: roundMoney(totalFoodCost),
      totalGrossMargin: roundMoney(totalGrossMargin),
      foodCostPct: totalNetExIgv > 0 ? Number(((totalFoodCost / totalNetExIgv) * 100).toFixed(1)) : 0,
      avgMargin: roundMoney(avgMargin),
      popularityBenchmark: Number(popularityBenchmark.toFixed(2)),
    },
    counts,
    items,
  };
}

/**
 * 6. TIEMPOS DE ATENCIÓN POR ESTACIÓN (kitchen_stations / KDS)
 */
export async function getKitchenStationTimesReport(filters: AnalyticsFilters) {
  const db = getTenantDb();
  const { branchIds, startDate, endDate, dateMode } = filters;
  if (branchIds.length === 0) {
    return {
      kpis: { totalDispatched: 0, globalAvgMinutes: 0, globalSlaPct: 100, delayedCount: 0 },
      stations: [],
      details: [],
    };
  }

  const dateCond = dateMode === 'shift'
    ? and(gte(cashSessions.openedAt, startDate), lte(cashSessions.openedAt, endDate))
    : and(gte(orders.createdAt, startDate), lte(orders.createdAt, endDate));

  const prepMinutesExpr = sql<number>`EXTRACT(EPOCH FROM (${orderItems.preparedAt} - COALESCE(${orderItems.sentToKitchenAt}, ${orderItems.printedAt}, ${orderItems.createdAt}))) / 60.0`;

  const stationRows = await db
    .select({
      branchName: branches.name,
      stationId: kitchenStations.id,
      stationName: sql<string>`COALESCE(${kitchenStations.name}, 'Sin estación')`,
      targetPrepMinutes: sql<number>`COALESCE(${kitchenStations.targetPrepMinutes}, 15)`,
      dispatchedCount: count(),
      avgMinutes: sql<string>`COALESCE(AVG(${prepMinutesExpr}), 0)`,
      p90Minutes: sql<string>`COALESCE(PERCENTILE_CONT(0.9) WITHIN GROUP (ORDER BY ${prepMinutesExpr}), 0)`,
      onTimeCount: sql<number>`COUNT(*) FILTER (WHERE ${prepMinutesExpr} <= COALESCE(${kitchenStations.targetPrepMinutes}, 15))::int`,
      delayedCount: sql<number>`COUNT(*) FILTER (WHERE ${prepMinutesExpr} > COALESCE(${kitchenStations.targetPrepMinutes}, 15))::int`,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .innerJoin(branches, eq(orders.branchId, branches.id))
    .innerJoin(cashSessions, eq(orders.cashSessionId, cashSessions.id))
    .leftJoin(kitchenStations, eq(orderItems.kitchenStationId, kitchenStations.id))
    .where(and(
      inArray(orders.branchId, branchIds),
      ne(orders.status, 'cancelled'),
      isNull(orderItems.deletedAt),
      isNotNull(orderItems.preparedAt),
      dateCond,
    ))
    .groupBy(branches.name, kitchenStations.id, sql`3`, sql`4`)
    .orderBy(desc(sql`6`));

  const detailRows = await db
    .select({
      orderId: orders.id,
      orderCode: orders.trackingCode,
      branchName: branches.name,
      tableName: orders.tableName,
      stationName: sql<string>`COALESCE(${kitchenStations.name}, 'Sin estación')`,
      targetPrepMinutes: sql<number>`COALESCE(${kitchenStations.targetPrepMinutes}, 15)`,
      productName: orderItems.productName,
      quantity: orderItems.quantity,
      orderedAt: orderItems.createdAt,
      sentAt: sql<Date>`COALESCE(${orderItems.sentToKitchenAt}, ${orderItems.printedAt}, ${orderItems.createdAt})`,
      preparedAt: orderItems.preparedAt,
      prepMinutes: prepMinutesExpr,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .innerJoin(branches, eq(orders.branchId, branches.id))
    .innerJoin(cashSessions, eq(orders.cashSessionId, cashSessions.id))
    .leftJoin(kitchenStations, eq(orderItems.kitchenStationId, kitchenStations.id))
    .where(and(
      inArray(orders.branchId, branchIds),
      ne(orders.status, 'cancelled'),
      isNull(orderItems.deletedAt),
      isNotNull(orderItems.preparedAt),
      dateCond,
    ))
    .orderBy(desc(orderItems.preparedAt))
    .limit(500);

  const totalDispatched = stationRows.reduce((acc, r) => acc + r.dispatchedCount, 0);
  const totalOnTime = stationRows.reduce((acc, r) => acc + r.onTimeCount, 0);
  const delayedCount = stationRows.reduce((acc, r) => acc + r.delayedCount, 0);
  const globalAvgMinutes = totalDispatched > 0
    ? Number((stationRows.reduce((acc, r) => acc + toNum(r.avgMinutes) * r.dispatchedCount, 0) / totalDispatched).toFixed(1))
    : 0;

  return {
    kpis: {
      totalDispatched,
      globalAvgMinutes,
      globalSlaPct: totalDispatched > 0 ? Number(((totalOnTime / totalDispatched) * 100).toFixed(1)) : 100,
      delayedCount,
    },
    stations: stationRows.map((r) => ({
      branchName: r.branchName,
      stationId: r.stationId,
      stationName: r.stationName,
      targetPrepMinutes: r.targetPrepMinutes,
      dispatchedCount: r.dispatchedCount,
      avgMinutes: Number(toNum(r.avgMinutes).toFixed(1)),
      p90Minutes: Number(toNum(r.p90Minutes).toFixed(1)),
      slaPct: r.dispatchedCount > 0 ? Number(((r.onTimeCount / r.dispatchedCount) * 100).toFixed(1)) : 100,
      delayedCount: r.delayedCount,
    })),
    details: detailRows.map((d) => ({
      ...d,
      orderCode: d.orderCode || d.orderId,
      prepMinutes: Number(toNum(d.prepMinutes).toFixed(1)),
      withinSla: toNum(d.prepMinutes) <= d.targetPrepMinutes,
    })),
  };
}

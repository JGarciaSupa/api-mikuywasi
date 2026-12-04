import { sql } from 'drizzle-orm';
import { getTenantDb } from '../../../../../utils/tenant-context';
import { roundMoney, roundQty, toNum } from './shared/numbers';
import { toLedgerQty } from './shared/units';

/**
 * Reportes de almacén (inspirados en los de ERPNext, adaptados a restaurante). Leen la vista
 * `stock_ledger` (kardex unificado) y los saldos actuales. Fechas en hora de Lima.
 */

export const TZ = 'America/Lima';
export const startOf = (d: string) => sql`(${d}::date)::timestamp AT TIME ZONE ${TZ}`;
export const endOf = (d: string) => sql`((${d}::date + 1)::timestamp AT TIME ZONE ${TZ})`;
export const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());

export interface ReportFilters {
  from?: string;
  to?: string;
  date?: string;
  areaId?: number;
  branchId?: number;
  days?: number;
}

export const areaFilter = (f: ReportFilters, col = sql`sl.area_id`) => (f.areaId ? sql` AND ${col} = ${f.areaId}` : sql``);
export const branchAreaFilter = (f: ReportFilters) =>
  f.branchId ? sql` AND (w.branch_id = ${f.branchId} OR w.branch_id IS NULL)` : sql``;

/** 1. Stock valorizado a una fecha (o actual): último saldo de cada insumo y área */
export async function stockValued(f: ReportFilters) {
  const db = getTenantDb();
  const date = f.date ?? today();
  const res = await db.execute<{ item_id: number; code: string; name: string; unit: string | null; area_id: number; area: string; qty: string; avg_price: string }>(sql`
    SELECT b.item_id, i.code, i.short_description AS name, mu.code AS unit, b.area_id, a.name AS area, b.qty, b.avg_price
    FROM (
      SELECT DISTINCT ON (sl.item_id, sl.area_id) sl.item_id, sl.area_id, sl.current_stock::text AS qty, sl.avg_price::text AS avg_price
      FROM stock_ledger sl
      WHERE sl.recorded_at < ${endOf(date)}${areaFilter(f)}
      ORDER BY sl.item_id, sl.area_id, sl.recorded_at DESC, sl.id DESC
    ) b
    JOIN items i ON i.id = b.item_id
    JOIN storage_areas a ON a.id = b.area_id
    JOIN warehouses w ON w.id = a.warehouse_id
    LEFT JOIN measurement_units mu ON mu.id = i.ledger_unit_id
    WHERE b.qty::numeric <> 0${branchAreaFilter(f)}
    ORDER BY a.name, i.short_description`);
  const rows = res.rows.map((r) => {
    const qty = toNum(r.qty);
    const avg = toNum(r.avg_price);
    return { itemId: r.item_id, itemCode: r.code, itemName: r.name, unit: r.unit ?? '', areaId: r.area_id, areaName: r.area, qty, avgPrice: avg, value: roundMoney(qty * avg, 2) };
  });
  return { date, totalValue: roundMoney(rows.reduce((s, r) => s + r.value, 0), 2), rows };
}

/** Neto por tipo de documento en un periodo, por insumo y área (salidas − entradas) */
async function netByType(f: ReportFilters & { from: string; to: string }) {
  const db = getTenantDb();
  const res = await db.execute<{ item_id: number; area_id: number; document_type: string | null; net_qty: string; net_value: string }>(sql`
    SELECT sl.item_id, sl.area_id, sl.document_type,
           SUM(sl.exit_qty - sl.entry_qty)::text AS net_qty,
           SUM(sl.exit_value - sl.entry_value)::text AS net_value
    FROM stock_ledger sl
    WHERE sl.recorded_at >= ${startOf(f.from)} AND sl.recorded_at < ${endOf(f.to)}${areaFilter(f)}
    GROUP BY sl.item_id, sl.area_id, sl.document_type`);
  return res.rows;
}

export async function itemAreaNames(itemIds: number[], areaIds: number[]) {
  const db = getTenantDb();
  if (!itemIds.length) return { items: new Map<number, { code: string; name: string; unit: string }>(), areas: new Map<number, string>() };
  const it = await db.execute<{ id: number; code: string; name: string; unit: string | null }>(sql`
    SELECT i.id, i.code, i.short_description AS name, mu.code AS unit FROM items i
    LEFT JOIN measurement_units mu ON mu.id = i.ledger_unit_id
    WHERE i.id IN (${sql.join(itemIds.map((i) => sql`${i}`), sql`, `)})`);
  const ar = await db.execute<{ id: number; name: string }>(sql`
    SELECT id, name FROM storage_areas WHERE id IN (${sql.join(areaIds.map((i) => sql`${i}`), sql`, `)})`);
  return {
    items: new Map(it.rows.map((r) => [r.id, { code: r.code, name: r.name, unit: r.unit ?? '' }])),
    areas: new Map(ar.rows.map((r) => [r.id, r.name])),
  };
}

const SALES = new Set(['descarga_venta', 'reverso_descarga']);
const EXITS = new Set(['salida', 'anulacion_salida']);
const ADJUST = new Set(['ajuste_inventario', 'anulacion_ajuste']);

/**
 * 3. Costo teórico vs real: teórico = lo que las recetas dicen que se consumió con las ventas;
 * real = teórico + bajas/mermas (salidas) + diferencia de inventario (ajustes). La diferencia es lo
 * que se perdió o se usó sin registrar.
 */
export async function theoreticalVsReal(f: ReportFilters & { from: string; to: string }) {
  const rows = await netByType(f);
  const agg = new Map<string, { itemId: number; areaId: number; theoQty: number; theoValue: number; exitQty: number; exitValue: number; adjQty: number; adjValue: number }>();
  for (const r of rows) {
    const type = r.document_type ?? '';
    const bucket = SALES.has(type) ? 'theo' : EXITS.has(type) ? 'exit' : ADJUST.has(type) ? 'adj' : null;
    if (!bucket) continue;
    const key = `${r.item_id}:${r.area_id}`;
    const a = agg.get(key) ?? { itemId: r.item_id, areaId: r.area_id, theoQty: 0, theoValue: 0, exitQty: 0, exitValue: 0, adjQty: 0, adjValue: 0 };
    const q = toNum(r.net_qty);
    const v = toNum(r.net_value);
    if (bucket === 'theo') { a.theoQty += q; a.theoValue += v; }
    if (bucket === 'exit') { a.exitQty += q; a.exitValue += v; }
    if (bucket === 'adj') { a.adjQty += q; a.adjValue += v; }
    agg.set(key, a);
  }
  const list = [...agg.values()];
  const names = await itemAreaNames([...new Set(list.map((a) => a.itemId))], [...new Set(list.map((a) => a.areaId))]);
  const out = list.map((a) => {
    const realQty = a.theoQty + a.exitQty + a.adjQty;
    const realValue = a.theoValue + a.exitValue + a.adjValue;
    const item = names.items.get(a.itemId);
    return {
      itemId: a.itemId,
      itemCode: item?.code ?? '',
      itemName: item?.name ?? `#${a.itemId}`,
      unit: item?.unit ?? '',
      areaId: a.areaId,
      areaName: names.areas.get(a.areaId) ?? `#${a.areaId}`,
      theoreticalQty: roundQty(a.theoQty),
      theoreticalValue: roundMoney(a.theoValue, 2),
      wasteQty: roundQty(a.exitQty),
      wasteValue: roundMoney(a.exitValue, 2),
      countDiffQty: roundQty(a.adjQty),
      countDiffValue: roundMoney(a.adjValue, 2),
      realQty: roundQty(realQty),
      realValue: roundMoney(realValue, 2),
      variancePct: a.theoValue > 0 ? roundMoney(((realValue - a.theoValue) / a.theoValue) * 100, 1) : null,
    };
  }).sort((x, y) => (y.realValue - y.theoreticalValue) - (x.realValue - x.theoreticalValue));
  const sum = (k: 'theoreticalValue' | 'realValue' | 'wasteValue' | 'countDiffValue') => roundMoney(out.reduce((s, r) => s + r[k], 0), 2);
  return {
    from: f.from,
    to: f.to,
    totals: { theoreticalValue: sum('theoreticalValue'), wasteValue: sum('wasteValue'), countDiffValue: sum('countDiffValue'), realValue: sum('realValue') },
    rows: out,
  };
}

/** 4. Mermas y bajas por motivo: salidas por tipo y mermas de porcionamiento, valorizadas */
export async function wasteByReason(f: ReportFilters & { from: string; to: string }) {
  const db = getTenantDb();
  const exits = await db.execute<{ reason: string; item_id: number; area_id: number; qty: string; value: string }>(sql`
    SELECT COALESCE(se.exit_type, 'otro') AS reason, sl.item_id, sl.area_id,
           SUM(sl.exit_qty - sl.entry_qty)::text AS qty, SUM(sl.exit_value - sl.entry_value)::text AS value
    FROM stock_ledger sl
    LEFT JOIN stock_exits se ON (sl.source_type IN ('exit', 'exit_void') AND se.id::text = sl.source_id)
      OR (sl.source_type IS NULL AND sl.document_number = 'SX-' || se.id)
    WHERE sl.document_type IN ('salida', 'anulacion_salida')
      AND sl.recorded_at >= ${startOf(f.from)} AND sl.recorded_at < ${endOf(f.to)}${areaFilter(f)}
    GROUP BY 1, sl.item_id, sl.area_id`);
  const portioning = await db.execute<{ item_id: number; area_id: number; qty: string; value: string }>(sql`
    SELECT wl.item_id, wl.area_id, SUM(wl.waste)::text AS qty, SUM(wl.waste_value)::text AS value
    FROM waste_log wl
    WHERE wl.date BETWEEN ${f.from}::date AND ${f.to}::date${areaFilter(f, sql`wl.area_id`)}
    GROUP BY wl.item_id, wl.area_id`);
  const all = [
    ...exits.rows.map((r) => ({ ...r, reason: r.reason })),
    ...portioning.rows.map((r) => ({ ...r, reason: 'merma_porcionamiento' })),
  ].filter((r) => toNum(r.qty) !== 0);
  const names = await itemAreaNames([...new Set(all.map((r) => r.item_id))], [...new Set(all.map((r) => r.area_id))]);
  const rows = all.map((r) => ({
    reason: r.reason,
    itemId: r.item_id,
    itemName: names.items.get(r.item_id)?.name ?? `#${r.item_id}`,
    unit: names.items.get(r.item_id)?.unit ?? '',
    areaName: names.areas.get(r.area_id) ?? `#${r.area_id}`,
    qty: roundQty(toNum(r.qty)),
    value: roundMoney(toNum(r.value), 2),
  })).sort((a, b) => b.value - a.value);
  const byReason = new Map<string, number>();
  for (const r of rows) byReason.set(r.reason, roundMoney((byReason.get(r.reason) ?? 0) + r.value, 2));
  return {
    from: f.from,
    to: f.to,
    totalValue: roundMoney(rows.reduce((s, r) => s + r.value, 0), 2),
    byReason: [...byReason.entries()].map(([reason, value]) => ({ reason, value })).sort((a, b) => b.value - a.value),
    rows,
  };
}

/** 5. Lotes por vencer (o vencidos) con su valor en riesgo */
export async function expiringBatches(f: ReportFilters) {
  const db = getTenantDb();
  const days = Math.max(0, Math.min(365, f.days ?? 7));
  const res = await db.execute<{ id: number; batch_number: string | null; item_id: number; name: string; unit: string | null; area: string; qty: string; expiry: string; avg: string }>(sql`
    SELECT b.id, b.batch_number, b.item_id, i.short_description AS name, mu.code AS unit, a.name AS area,
           b.current_qty::text AS qty, b.expiry_date::text AS expiry, i.avg_price::text AS avg
    FROM batches b
    JOIN items i ON i.id = b.item_id
    JOIN storage_areas a ON a.id = b.area_id
    JOIN warehouses w ON w.id = a.warehouse_id
    LEFT JOIN measurement_units mu ON mu.id = i.ledger_unit_id
    WHERE b.current_qty > 0 AND b.status NOT IN ('depleted', 'voided') AND b.expiry_date IS NOT NULL
      AND b.expiry_date <= (${today()}::date + ${days}::int)${areaFilter(f, sql`b.area_id`)}${branchAreaFilter(f)}
    ORDER BY b.expiry_date, i.short_description`);
  const t = today();
  const rows = res.rows.map((r) => {
    const qty = toNum(r.qty);
    const daysLeft = Math.round((Date.parse(r.expiry) - Date.parse(t)) / 86_400_000);
    return {
      batchId: r.id, batchNumber: r.batch_number, itemId: r.item_id, itemName: r.name, unit: r.unit ?? '', areaName: r.area,
      qty, expiryDate: r.expiry, daysLeft, expired: daysLeft < 0, valueAtRisk: roundMoney(qty * toNum(r.avg), 2),
    };
  });
  return { days, totalValueAtRisk: roundMoney(rows.reduce((s, r) => s + r.valueAtRisk, 0), 2), rows };
}

/** 6. Porciones posibles por plato con el stock actual del área de producción de la sucursal */
export async function possiblePortions(f: ReportFilters & { branchId: number }) {
  const db = getTenantDb();
  const res = await db.execute<{
    product_id: number; product: string; area_id: number; area: string; servings: string; yield_pct: string;
    item_id: number; item: string; qty: string; unit: string; conversion_factor: string; cost_unit_id: number | null;
    ledger_unit_id: number | null; ledger_unit: string | null; stock: string | null;
  }>(sql`
    SELECT p.id AS product_id, p.name AS product, bra.area_id, a.name AS area, r.servings::text, r.yield_pct::text,
           rl.item_id, i.short_description AS item, rl.qty::text, rl.unit, i.conversion_factor::text, i.cost_unit_id,
           i.ledger_unit_id, mu.code AS ledger_unit, ss.current_stock::text AS stock
    FROM recipes r
    JOIN products p ON p.id = r.product_id AND p.is_active = true
    JOIN branch_recipe_areas bra ON bra.product_id = p.id AND bra.branch_id = ${f.branchId}
    JOIN storage_areas a ON a.id = bra.area_id
    JOIN recipe_lines rl ON rl.recipe_id = r.id AND COALESCE(rl.is_optional, false) = false
    JOIN items i ON i.id = rl.item_id AND i.recipe_discharge = true
    LEFT JOIN measurement_units mu ON mu.id = i.ledger_unit_id
    LEFT JOIN stock_snapshot ss ON ss.item_id = rl.item_id AND ss.area_id = bra.area_id
    WHERE r.is_active = true AND r.type = 'sales'${areaFilter(f, sql`bra.area_id`)}`);

  const byProduct = new Map<number, { productId: number; productName: string; areaName: string; portions: number; limitingItem: string | null }>();
  for (const r of res.rows) {
    const perServing = toLedgerQty(
      { conversionFactor: r.conversion_factor, costUnitId: r.cost_unit_id, ledgerUnitId: r.ledger_unit_id, ledgerUnit: r.ledger_unit },
      toNum(r.qty) / (toNum(r.servings) || 1),
      r.unit,
    ) / ((toNum(r.yield_pct) || 100) / 100);
    if (perServing <= 0) continue;
    const possible = Math.max(0, Math.floor(roundQty(toNum(r.stock) / perServing)));
    const cur = byProduct.get(r.product_id);
    if (!cur || possible < cur.portions) {
      byProduct.set(r.product_id, { productId: r.product_id, productName: r.product, areaName: r.area, portions: possible, limitingItem: r.item });
    }
  }
  return [...byProduct.values()].sort((a, b) => a.portions - b.portions || a.productName.localeCompare(b.productName));
}

export const CONSUMPTION = new Set(['descarga_venta', 'reverso_descarga', 'salida', 'anulacion_salida', 'produccion', 'anulacion_produccion', 'porcionamiento', 'anulacion_porcionamiento']);

/** 7. Rotación y días de cobertura por insumo y área en el periodo */
export async function rotation(f: ReportFilters & { from: string; to: string }) {
  const db = getTenantDb();
  const net = await netByType(f);
  const consumption = new Map<string, number>();
  for (const r of net) {
    if (!CONSUMPTION.has(r.document_type ?? '')) continue;
    const key = `${r.item_id}:${r.area_id}`;
    consumption.set(key, (consumption.get(key) ?? 0) + toNum(r.net_qty));
  }
  const balances = async (bound: ReturnType<typeof startOf>) => {
    const res = await db.execute<{ item_id: number; area_id: number; qty: string }>(sql`
      SELECT DISTINCT ON (sl.item_id, sl.area_id) sl.item_id, sl.area_id, sl.current_stock::text AS qty
      FROM stock_ledger sl WHERE sl.recorded_at < ${bound}${areaFilter(f)}
      ORDER BY sl.item_id, sl.area_id, sl.recorded_at DESC, sl.id DESC`);
    return new Map(res.rows.map((r) => [`${r.item_id}:${r.area_id}`, toNum(r.qty)]));
  };
  const opening = await balances(startOf(f.from));
  const closing = await balances(endOf(f.to));
  const days = Math.max(1, Math.round((Date.parse(f.to) - Date.parse(f.from)) / 86_400_000) + 1);

  const keys = [...new Set([...consumption.keys(), ...closing.keys()])];
  const names = await itemAreaNames(
    [...new Set(keys.map((k) => Number(k.split(':')[0])))],
    [...new Set(keys.map((k) => Number(k.split(':')[1])))],
  );
  return keys.map((k) => {
    const [itemId, areaId] = k.split(':').map(Number);
    const used = Math.max(0, roundQty(consumption.get(k) ?? 0));
    const open = opening.get(k) ?? 0;
    const close = closing.get(k) ?? 0;
    const avgStock = (open + close) / 2;
    const daily = used / days;
    return {
      itemId,
      itemName: names.items.get(itemId)?.name ?? `#${itemId}`,
      unit: names.items.get(itemId)?.unit ?? '',
      areaName: names.areas.get(areaId) ?? `#${areaId}`,
      openingQty: roundQty(open),
      closingQty: roundQty(close),
      consumedQty: used,
      avgDailyUse: roundQty(daily),
      turnover: avgStock > 0 ? roundMoney(used / avgStock, 2) : null,
      coverageDays: daily > 0 ? Math.floor(close / daily) : null,
    };
  }).filter((r) => r.consumedQty > 0 || r.closingQty !== 0)
    .sort((a, b) => (a.coverageDays ?? 1e9) - (b.coverageDays ?? 1e9));
}

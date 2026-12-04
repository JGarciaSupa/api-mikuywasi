import { sql } from 'drizzle-orm';
import { getTenantDb } from '../../../../../utils/tenant-context';
import { roundMoney, roundQty, toNum } from './shared/numbers';
import { CONSUMPTION, TZ, areaFilter, endOf, itemAreaNames, startOf, today, type ReportFilters } from './reports.service';
import { getReorderSuggestions, updateAreaReorder } from './reorder.service';
import { expiringBatches, wasteByReason } from './reports.service';

/**
 * Reportes de almacén tomados de ERPNext (Stock Balance, Stock Ageing, Stock Analytics, Itemwise
 * Recommended Reorder Level, Purchase Analytics / Item-wise Purchase History, Requested Items to
 * Order and Receive, Incorrect Balance Qty y las tarjetas del workspace), adaptados a restaurante.
 * Leen la vista `stock_ledger` (kardex unificado). Fechas en hora de Lima.
 */

type Range = ReportFilters & { from: string; to: string };
const r2 = (n: number) => roundMoney(n, 2);
const key = (itemId: number, areaId: number) => `${itemId}:${areaId}`;

/** Último saldo (cantidad y costo) de cada insumo y área antes de `bound` */
async function balancesBefore(bound: ReturnType<typeof startOf>, f: ReportFilters) {
  const db = getTenantDb();
  const res = await db.execute<{ item_id: number; area_id: number; qty: string; avg: string }>(sql`
    SELECT DISTINCT ON (sl.item_id, sl.area_id) sl.item_id, sl.area_id, sl.current_stock::text AS qty, sl.avg_price::text AS avg
    FROM stock_ledger sl WHERE sl.recorded_at < ${bound}${areaFilter(f)}
    ORDER BY sl.item_id, sl.area_id, sl.recorded_at DESC, sl.id DESC`);
  return new Map(res.rows.map((r) => [key(r.item_id, r.area_id), { qty: toNum(r.qty), avg: toNum(r.avg) }]));
}

// ── 1. Balance de stock (Stock Balance) ──────────────────────────────────────
export async function stockBalance(f: Range) {
  const db = getTenantDb();
  const opening = await balancesBefore(startOf(f.from), f);
  const closing = await balancesBefore(endOf(f.to), f);
  const mov = await db.execute<{ item_id: number; area_id: number; in_qty: string; in_value: string; out_qty: string; out_value: string }>(sql`
    SELECT sl.item_id, sl.area_id, SUM(sl.entry_qty)::text AS in_qty, SUM(sl.entry_value)::text AS in_value,
           SUM(sl.exit_qty)::text AS out_qty, SUM(sl.exit_value)::text AS out_value
    FROM stock_ledger sl
    WHERE sl.recorded_at >= ${startOf(f.from)} AND sl.recorded_at < ${endOf(f.to)}${areaFilter(f)}
    GROUP BY sl.item_id, sl.area_id`);
  const movMap = new Map(mov.rows.map((m) => [key(m.item_id, m.area_id), m]));
  const keys = [...new Set([...opening.keys(), ...closing.keys(), ...movMap.keys()])];
  const names = await itemAreaNames([...new Set(keys.map((k) => +k.split(':')[0]))], [...new Set(keys.map((k) => +k.split(':')[1]))]);
  const rows = keys.map((k) => {
    const [itemId, areaId] = k.split(':').map(Number);
    const o = opening.get(k) ?? { qty: 0, avg: 0 };
    const c = closing.get(k) ?? o;
    const m = movMap.get(k);
    return {
      itemId, itemName: names.items.get(itemId)?.name ?? `#${itemId}`, unit: names.items.get(itemId)?.unit ?? '',
      areaId, areaName: names.areas.get(areaId) ?? `#${areaId}`,
      openingQty: roundQty(o.qty), openingValue: r2(o.qty * o.avg),
      inQty: roundQty(toNum(m?.in_qty)), inValue: r2(toNum(m?.in_value)),
      outQty: roundQty(toNum(m?.out_qty)), outValue: r2(toNum(m?.out_value)),
      closingQty: roundQty(c.qty), avgPrice: c.avg, closingValue: r2(c.qty * c.avg),
    };
  }).filter((r) => r.openingQty || r.inQty || r.outQty || r.closingQty)
    .sort((a, b) => a.areaName.localeCompare(b.areaName) || a.itemName.localeCompare(b.itemName));
  const sum = (k: 'openingValue' | 'inValue' | 'outValue' | 'closingValue') => r2(rows.reduce((s, r) => s + r[k], 0));
  return { from: f.from, to: f.to, totals: { openingValue: sum('openingValue'), inValue: sum('inValue'), outValue: sum('outValue'), closingValue: sum('closingValue') }, rows };
}

// ── 2. Antigüedad del stock (Stock Ageing, cola FIFO) ────────────────────────
export async function stockAgeing(f: ReportFilters & { date?: string; ranges?: number[] }) {
  const db = getTenantDb();
  const date = f.date ?? today();
  const ranges = (f.ranges?.length ? f.ranges : [30, 60, 90]).slice(0, 3).sort((a, b) => a - b);
  const res = await db.execute<{ item_id: number; area_id: number; recorded_at: string; entry_qty: string; exit_qty: string; avg: string }>(sql`
    SELECT sl.item_id, sl.area_id, sl.recorded_at::text, sl.entry_qty::text, sl.exit_qty::text, sl.avg_price::text AS avg
    FROM stock_ledger sl WHERE sl.recorded_at < ${endOf(date)}${areaFilter(f)}
    ORDER BY sl.item_id, sl.area_id, sl.recorded_at, sl.id`);
  // Cola FIFO por insumo y área: las entradas son capas con su fecha, las salidas consumen las más viejas
  const queues = new Map<string, { layers: { qty: number; at: number }[]; avg: number }>();
  for (const r of res.rows) {
    const k = key(r.item_id, r.area_id);
    const q = queues.get(k) ?? { layers: [], avg: 0 };
    const at = Date.parse(r.recorded_at);
    const inQty = toNum(r.entry_qty);
    let outQty = toNum(r.exit_qty);
    if (inQty > 0) q.layers.push({ qty: inQty, at });
    while (outQty > 0.0005 && q.layers.length) {
      const head = q.layers[0];
      const take = Math.min(head.qty, outQty);
      head.qty -= take; outQty -= take;
      if (head.qty <= 0.0005) q.layers.shift();
    }
    q.avg = toNum(r.avg);
    queues.set(k, q);
  }
  const ref = Date.parse(`${date}T23:59:59-05:00`);
  const entries = [...queues.entries()].filter(([, q]) => q.layers.some((l) => l.qty > 0.0005));
  const names = await itemAreaNames([...new Set(entries.map(([k]) => +k.split(':')[0]))], [...new Set(entries.map(([k]) => +k.split(':')[1]))]);
  const labels = [`0-${ranges[0]}`, `${ranges[0] + 1}-${ranges[1]}`, `${ranges[1] + 1}-${ranges[2]}`, `${ranges[2] + 1}+`];
  const rows = entries.map(([k, q]) => {
    const [itemId, areaId] = k.split(':').map(Number);
    const buckets = [0, 0, 0, 0];
    let qty = 0; let weighted = 0; let oldest = 0;
    for (const l of q.layers) {
      const days = Math.max(0, Math.floor((ref - l.at) / 86_400_000));
      const b = days <= ranges[0] ? 0 : days <= ranges[1] ? 1 : days <= ranges[2] ? 2 : 3;
      buckets[b] += l.qty; qty += l.qty; weighted += l.qty * days; oldest = Math.max(oldest, days);
    }
    return {
      itemId, itemName: names.items.get(itemId)?.name ?? `#${itemId}`, unit: names.items.get(itemId)?.unit ?? '',
      areaName: names.areas.get(areaId) ?? `#${areaId}`,
      qty: roundQty(qty), value: r2(qty * q.avg), avgAgeDays: qty ? Math.round(weighted / qty) : 0, oldestDays: oldest,
      range1: roundQty(buckets[0]), range2: roundQty(buckets[1]), range3: roundQty(buckets[2]), range4: roundQty(buckets[3]),
    };
  }).sort((a, b) => b.avgAgeDays - a.avgAgeDays);
  return { date, ranges: labels, rows };
}

// ── 3. Evolución del stock (Stock Analytics) ─────────────────────────────────
export async function stockAnalytics(f: Range & { period?: 'week' | 'month'; measure?: 'qty' | 'value' }) {
  const period = f.period === 'week' ? 'week' : 'month';
  const measure = f.measure === 'value' ? 'value' : 'qty';
  // Fin de cada periodo dentro del rango (hora de Lima)
  const ends: string[] = [];
  const cur = new Date(`${f.from}T12:00:00Z`);
  const last = new Date(`${f.to}T12:00:00Z`);
  while (cur <= last && ends.length < 60) {
    const end = new Date(cur);
    if (period === 'month') { end.setUTCMonth(end.getUTCMonth() + 1, 0); } else { end.setUTCDate(end.getUTCDate() + ((7 - end.getUTCDay()) % 7)); }
    const e = end > last ? last : end;
    ends.push(e.toISOString().slice(0, 10));
    cur.setTime(e.getTime()); cur.setUTCDate(cur.getUTCDate() + 1);
  }
  const snaps = await Promise.all(ends.map((d) => balancesBefore(endOf(d), f)));
  const keys = [...new Set(snaps.flatMap((m) => [...m.keys()]))];
  const names = await itemAreaNames([...new Set(keys.map((k) => +k.split(':')[0]))], [...new Set(keys.map((k) => +k.split(':')[1]))]);
  const columns = ends.map((d) => ({ key: `p_${d}`, label: period === 'month' ? d.slice(0, 7) : d.slice(5) }));
  const rows = keys.map((k) => {
    const [itemId, areaId] = k.split(':').map(Number);
    const row: Record<string, unknown> = {
      itemId, itemName: names.items.get(itemId)?.name ?? `#${itemId}`, unit: names.items.get(itemId)?.unit ?? '', areaName: names.areas.get(areaId) ?? `#${areaId}`,
    };
    ends.forEach((d, i) => {
      const s = snaps[i].get(k);
      row[`p_${d}`] = s ? (measure === 'value' ? r2(s.qty * s.avg) : roundQty(s.qty)) : 0;
    });
    return row;
  }).sort((a, b) => String(a.areaName).localeCompare(String(b.areaName)) || String(a.itemName).localeCompare(String(b.itemName)));
  return { period, measure, columns, rows };
}

// ── 4. Mínimo recomendado (Itemwise Recommended Reorder Level) ───────────────
async function dailyUse(f: ReportFilters, days: number) {
  const db = getTenantDb();
  const res = await db.execute<{ item_id: number; area_id: number; qty: string }>(sql`
    SELECT sl.item_id, sl.area_id, SUM(sl.exit_qty - sl.entry_qty)::text AS qty
    FROM stock_ledger sl
    WHERE sl.recorded_at >= now() - make_interval(days => ${days})
      AND sl.document_type IN (${sql.join([...CONSUMPTION].map((t) => sql`${t}`), sql`, `)})${areaFilter(f)}
    GROUP BY sl.item_id, sl.area_id`);
  return new Map(res.rows.map((r) => [key(r.item_id, r.area_id), Math.max(0, toNum(r.qty)) / days]));
}

export async function recommendedReorder(f: ReportFilters & { days?: number; leadDays?: number; safetyDays?: number }) {
  const days = Math.min(180, Math.max(7, f.days ?? 30));
  const leadDays = Math.min(60, Math.max(0, f.leadDays ?? 2));
  const safetyDays = Math.min(60, Math.max(0, f.safetyDays ?? 1));
  const use = await dailyUse(f, days);
  const current = await getReorderSuggestions({ areaId: f.areaId, branchId: f.branchId, onlyBelow: false });
  const rows = current.map((c) => {
    const daily = use.get(key(c.itemId, c.areaId)) ?? 0;
    const recommended = Math.ceil(daily * (leadDays + safetyDays) * 1000) / 1000;
    return {
      itemId: c.itemId, itemName: c.itemName, unit: c.unit, areaId: c.areaId, areaName: c.areaName,
      avgDailyUse: roundQty(daily), leadDays, safetyDays, currentLevel: c.reorderLevel, recommendedLevel: recommended,
      currentStock: c.currentStock, change: roundQty(recommended - c.reorderLevel),
    };
  }).filter((r) => r.avgDailyUse > 0 || r.currentLevel > 0)
    .sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
  return { days, leadDays, safetyDays, rows };
}

/** Aplica los mínimos recomendados como punto de reorden de cada insumo en su área */
export async function applyRecommendedReorder(f: ReportFilters & { days?: number; leadDays?: number; safetyDays?: number; itemIds?: number[] }) {
  const { rows } = await recommendedReorder(f);
  const pick = rows.filter((r) => r.recommendedLevel > 0 && (!f.itemIds?.length || f.itemIds.includes(r.itemId)));
  for (const r of pick) await updateAreaReorder(r.itemId, r.areaId, { reorderLevel: r.recommendedLevel, reorderQty: null });
  return { updated: pick.length };
}

// ── 5. Compras por proveedor o insumo (Purchase Analytics + Item-wise Purchase History) ──
export async function purchaseAnalytics(f: Range & { groupBy?: 'supplier' | 'item' }) {
  const db = getTenantDb();
  const groupBy = f.groupBy === 'item' ? 'item' : 'supplier';
  const area = f.areaId ? sql` AND pd.area_id = ${f.areaId}` : sql``;
  const branch = f.branchId ? sql` AND pd.branch_id = ${f.branchId}` : sql``;
  // Montos en soles (tipo de cambio del documento); precio unitario en soles por unidad de kardex
  const res = await db.execute<{ id: number; name: string; unit: string | null; docs: string; qty: string; total: string; min_p: string; max_p: string; last_p: string | null }>(groupBy === 'item' ? sql`
      SELECT i.id, i.short_description AS name, mu.code AS unit, COUNT(DISTINCT pd.id)::text AS docs, SUM(pl.qty)::text AS qty,
             SUM(pl.line_total * CASE WHEN pd.currency <> 'PEN' THEN pd.exchange_rate ELSE 1 END)::text AS total,
             MIN(pl.line_total / NULLIF(pl.qty, 0) * CASE WHEN pd.currency <> 'PEN' THEN pd.exchange_rate ELSE 1 END)::text AS min_p,
             MAX(pl.line_total / NULLIF(pl.qty, 0) * CASE WHEN pd.currency <> 'PEN' THEN pd.exchange_rate ELSE 1 END)::text AS max_p,
             (ARRAY_AGG(pl.line_total / NULLIF(pl.qty, 0) * CASE WHEN pd.currency <> 'PEN' THEN pd.exchange_rate ELSE 1 END ORDER BY pd.entry_date DESC, pd.id DESC))[1]::text AS last_p
      FROM purchase_document_lines pl
      JOIN purchase_documents pd ON pd.id = pl.document_id
      JOIN items i ON i.id = pl.item_id
      LEFT JOIN measurement_units mu ON mu.id = i.ledger_unit_id
      WHERE pd.status = 'processed' AND pd.entry_date BETWEEN ${f.from}::date AND ${f.to}::date${area}${branch}
      GROUP BY i.id, i.short_description, mu.code`
    : sql`
      SELECT s.id, s.legal_name AS name, NULL::text AS unit, COUNT(DISTINCT pd.id)::text AS docs, NULL::text AS qty,
             SUM(pl.line_total * CASE WHEN pd.currency <> 'PEN' THEN pd.exchange_rate ELSE 1 END)::text AS total,
             NULL::text AS min_p, NULL::text AS max_p, NULL::text AS last_p
      FROM purchase_document_lines pl
      JOIN purchase_documents pd ON pd.id = pl.document_id
      JOIN suppliers s ON s.id = pd.supplier_id
      WHERE pd.status = 'processed' AND pd.entry_date BETWEEN ${f.from}::date AND ${f.to}::date${area}${branch}
      GROUP BY s.id, s.legal_name`);
  const rows = res.rows.map((r) => ({
    id: r.id, name: r.name, unit: r.unit ?? '', documents: Number(r.docs),
    qty: r.qty != null ? roundQty(toNum(r.qty)) : null, total: r2(toNum(r.total)),
    minPrice: r.min_p != null ? roundMoney(toNum(r.min_p)) : null, maxPrice: r.max_p != null ? roundMoney(toNum(r.max_p)) : null,
    lastPrice: r.last_p != null ? roundMoney(toNum(r.last_p)) : null,
  })).sort((a, b) => b.total - a.total);
  return { from: f.from, to: f.to, groupBy, total: r2(rows.reduce((s, r) => s + r.total, 0)), rows };
}

// ── 6. Pendientes por recibir y atender (Requested Items to Order and Receive) ──
export async function pendingDocuments(f: ReportFilters) {
  const db = getTenantDb();
  const area = (col: string) => (f.areaId ? sql` AND ${sql.raw(col)} = ${f.areaId}` : sql``);
  const branch = (col: string) => (f.branchId ? sql` AND ${sql.raw(col)} = ${f.branchId}` : sql``);
  const res = await db.execute<{ kind: string; doc: string; date: string | null; party: string | null; area: string; item: string; unit: string | null; qty: string; pending: string }>(sql`
    SELECT 'Orden de compra' AS kind, 'OC-' || po.id AS doc, COALESCE(po.expected_date, po.created_at::date)::text AS date, s.legal_name AS party,
           a.name AS area, i.short_description AS item, mu.code AS unit, pol.qty::text AS qty, (pol.qty - pol.received_qty)::text AS pending
    FROM purchase_order_lines pol
    JOIN purchase_orders po ON po.id = pol.order_id
    JOIN suppliers s ON s.id = po.supplier_id
    JOIN storage_areas a ON a.id = po.area_id
    JOIN items i ON i.id = pol.item_id
    LEFT JOIN measurement_units mu ON mu.id = i.ledger_unit_id
    WHERE po.status IN ('approved', 'partially_received') AND pol.qty > pol.received_qty${area('po.area_id')}${branch('po.branch_id')}
    UNION ALL
    SELECT 'Requerimiento' AS kind, 'RQ-' || r.id, r.created_at::date::text, r.reference, a.name, i.short_description, mu.code,
           rl.requested_qty::text, rl.requested_qty::text
    FROM requisition_lines rl
    JOIN requisitions r ON r.id = rl.requisition_id
    JOIN storage_areas a ON a.id = r.area_id
    JOIN items i ON i.id = rl.item_id
    LEFT JOIN measurement_units mu ON mu.id = i.ledger_unit_id
    WHERE r.status = 'draft'${area('r.area_id')}${branch('r.branch_id')}
    ORDER BY 3 NULLS LAST, 2`);
  const t = today();
  return res.rows.map((r) => ({
    kind: r.kind, document: r.doc, date: r.date, party: r.party ?? '', areaName: r.area, itemName: r.item, unit: r.unit ?? '',
    qty: roundQty(toNum(r.qty)), pendingQty: roundQty(toNum(r.pending)), overdue: !!r.date && r.date < t,
  }));
}

// ── 7. Auditoría de saldos (Incorrect Balance Qty / Stock Ledger Invariant Check) ──
export async function balanceAudit(f: ReportFilters) {
  const db = getTenantDb();
  const res = await db.execute<{ item_id: number; area_id: number; snapshot: string | null; last_row: string | null; ledger_sum: string | null }>(sql`
    WITH sums AS (
      SELECT sl.item_id, sl.area_id, SUM(sl.entry_qty - sl.exit_qty) AS ledger_sum FROM stock_ledger sl WHERE true${areaFilter(f)} GROUP BY 1, 2
    ), last_rows AS (
      SELECT DISTINCT ON (sl.item_id, sl.area_id) sl.item_id, sl.area_id, sl.current_stock AS last_row
      FROM stock_ledger sl WHERE true${areaFilter(f)} ORDER BY sl.item_id, sl.area_id, sl.recorded_at DESC, sl.id DESC
    )
    SELECT COALESCE(ss.item_id, s.item_id) AS item_id, COALESCE(ss.area_id, s.area_id) AS area_id,
           ss.current_stock::text AS snapshot, lr.last_row::text, s.ledger_sum::text
    FROM sums s
    FULL OUTER JOIN stock_snapshot ss ON ss.item_id = s.item_id AND ss.area_id = s.area_id
    LEFT JOIN last_rows lr ON lr.item_id = COALESCE(ss.item_id, s.item_id) AND lr.area_id = COALESCE(ss.area_id, s.area_id)
    WHERE true${f.areaId ? sql` AND COALESCE(ss.area_id, s.area_id) = ${f.areaId}` : sql``}`);
  const bad = res.rows.map((r) => ({
    itemId: r.item_id, areaId: r.area_id, snapshotQty: roundQty(toNum(r.snapshot)), lastRowQty: roundQty(toNum(r.last_row)), ledgerSumQty: roundQty(toNum(r.ledger_sum)),
  })).filter((r) => Math.abs(r.snapshotQty - r.lastRowQty) > 0.0005 || Math.abs(r.snapshotQty - r.ledgerSumQty) > 0.0005);
  const names = await itemAreaNames([...new Set(bad.map((r) => r.itemId))], [...new Set(bad.map((r) => r.areaId))]);
  return {
    checked: res.rows.length,
    rows: bad.map((r) => ({
      ...r, itemName: names.items.get(r.itemId)?.name ?? `#${r.itemId}`, unit: names.items.get(r.itemId)?.unit ?? '', areaName: names.areas.get(r.areaId) ?? `#${r.areaId}`,
      // Diagnóstico para el almacenero
      issue: Math.abs(r.snapshotQty - r.lastRowQty) > 0.0005 ? 'El saldo actual no coincide con el último movimiento del kardex' : 'El kardex tiene saldos forzados a cero (registros anteriores a la fase 0)',
    })),
  };
}

// ── 8. Resumen (tarjetas del workspace de Stock) ─────────────────────────────
export async function warehouseSummary(f: ReportFilters) {
  const db = getTenantDb();
  const t = today();
  const monthStart = `${t.slice(0, 7)}-01`;
  const branchCond = f.branchId ? sql` AND (w.branch_id = ${f.branchId} OR w.branch_id IS NULL)` : sql``;
  const byArea = await db.execute<{ area: string; value: string; items: string }>(sql`
    SELECT a.name AS area, SUM(GREATEST(ss.current_stock, 0) * ss.avg_price)::text AS value, COUNT(*) FILTER (WHERE ss.current_stock > 0)::text AS items
    FROM stock_snapshot ss JOIN storage_areas a ON a.id = ss.area_id JOIN warehouses w ON w.id = a.warehouse_id
    WHERE true${branchCond} GROUP BY a.name ORDER BY 2 DESC NULLS LAST`);
  const negatives = await db.execute<{ n: string }>(sql`
    SELECT COUNT(*)::text AS n FROM stock_snapshot ss JOIN storage_areas a ON a.id = ss.area_id JOIN warehouses w ON w.id = a.warehouse_id
    WHERE ss.current_stock < 0${branchCond}`);
  const purchases = await db.execute<{ total: string }>(sql`
    SELECT COALESCE(SUM(pl.line_total * CASE WHEN pd.currency <> 'PEN' THEN pd.exchange_rate ELSE 1 END), 0)::text AS total
    FROM purchase_document_lines pl JOIN purchase_documents pd ON pd.id = pl.document_id
    WHERE pd.status = 'processed' AND pd.entry_date BETWEEN ${monthStart}::date AND ${t}::date${f.branchId ? sql` AND pd.branch_id = ${f.branchId}` : sql``}`);
  const [below, expiring, waste] = await Promise.all([
    getReorderSuggestions({ branchId: f.branchId }),
    expiringBatches({ ...f, days: 7 }),
    wasteByReason({ ...f, from: monthStart, to: t }),
  ]);
  const areas = byArea.rows.map((r) => ({ areaName: r.area, value: r2(toNum(r.value)), items: Number(r.items) }));
  return {
    date: t,
    tz: TZ,
    stockValue: r2(areas.reduce((s, a) => s + a.value, 0)),
    itemsWithStock: areas.reduce((s, a) => s + a.items, 0),
    negativeItems: Number(negatives.rows[0]?.n ?? 0),
    belowReorder: below.length,
    expiringSoon: expiring.rows.length,
    expiringValue: expiring.totalValueAtRisk,
    wasteMonth: waste.totalValue,
    purchasesMonth: r2(toNum(purchases.rows[0]?.total)),
    valueByArea: areas,
  };
}

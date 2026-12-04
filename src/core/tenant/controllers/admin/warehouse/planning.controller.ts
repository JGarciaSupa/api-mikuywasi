import type { Context } from 'hono';
import { z } from 'zod';
import * as reorder from '../../../services/admin/warehouse/reorder.service';
import * as production from '../../../services/admin/warehouse/productions.service';
import * as periods from '../../../services/admin/warehouse/periods.service';
import * as reports from '../../../services/admin/warehouse/reports.service';
import * as erp from '../../../services/admin/warehouse/reports-erp.service';
import * as orders from '../../../services/admin/warehouse/purchase-orders.service';
import * as batchesSvc from '../../../services/admin/warehouse/batches.service';
import { getAuditActor, jsonError } from '@/utils/helpers';

const optInt = (v: string | undefined) => (v ? parseInt(v, 10) || undefined : undefined);

const reorderSchema = z.object({
  reorderLevel: z.number().min(0).nullable(),
  reorderQty: z.number().min(0).nullable(),
});
const suggestedReqSchema = z.object({
  branchId: z.number().int().positive(),
  areaId: z.number().int().positive(),
  lines: z.array(z.object({ itemId: z.number().int().positive(), qty: z.number().positive() })).optional(),
});
const produceSchema = z.object({
  branchId: z.number().int().positive(),
  areaId: z.number().int().positive(),
  batches: z.number().positive().max(10000),
  notes: z.string().max(255).optional(),
});

async function body<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) throw new Error(`Datos inválidos: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
  return parsed.data;
}

// ── Reposición ───────────────────────────────────────────────────────────────
export const getReorderSuggestions = async (c: Context) => {
  try {
    const data = await reorder.getReorderSuggestions({
      branchId: optInt(c.req.query('branchId')),
      areaId: optInt(c.req.query('areaId')),
      onlyBelow: c.req.query('all') !== 'true',
    });
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al calcular la reposición');
  }
};

export const updateAreaReorder = async (c: Context) => {
  try {
    const itemId = parseInt(c.req.param('itemId') || '0', 10);
    const areaId = parseInt(c.req.param('areaId') || '0', 10);
    const data = await reorder.updateAreaReorder(itemId, areaId, await body(c, reorderSchema));
    return c.json({ success: true, message: 'Punto de reorden actualizado', data });
  } catch (e) {
    return jsonError(c, e, 'Error al guardar el punto de reorden');
  }
};

export const createSuggestedRequisition = async (c: Context) => {
  try {
    const input = await body(c, suggestedReqSchema);
    const actor = getAuditActor(c);
    const data = await reorder.createSuggestedRequisition({ ...input, createdBy: actor?.userName }, actor);
    return c.json({ success: true, message: 'Requerimiento sugerido creado (en borrador)', data }, 201);
  } catch (e) {
    return jsonError(c, e, 'Error al crear el requerimiento sugerido');
  }
};

// ── Producción ───────────────────────────────────────────────────────────────
export const produceRecipe = async (c: Context) => {
  try {
    const recipeId = parseInt(c.req.param('id') || '0', 10);
    const input = await body(c, produceSchema);
    const data = await production.produceRecipe({ recipeId, ...input }, getAuditActor(c));
    return c.json({ success: true, message: 'Producción registrada', data }, 201);
  } catch (e) {
    return jsonError(c, e, 'Error al registrar la producción');
  }
};

export const listProductions = async (c: Context) => {
  try {
    const data = await production.listProductions({
      recipeId: optInt(c.req.query('recipeId')),
      branchId: optInt(c.req.query('branchId')),
      limit: optInt(c.req.query('limit')),
    });
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al listar producciones');
  }
};

export const voidProduction = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id') || '0', 10);
    const data = await production.voidProduction(id, getAuditActor(c));
    return c.json({ success: true, message: 'Producción anulada', data });
  } catch (e) {
    return jsonError(c, e, 'Error al anular la producción');
  }
};

// ── Cierre mensual de stock ──────────────────────────────────────────────────
const closeSchema = z.object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'formato AAAA-MM') });

export const listPeriodClosings = async (c: Context) => {
  try {
    return c.json({ success: true, data: await periods.listPeriodClosings() });
  } catch (e) {
    return jsonError(c, e, 'Error al listar cierres');
  }
};

export const getPeriodBalances = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id') || '0', 10);
    return c.json({ success: true, data: await periods.getPeriodBalances(id) });
  } catch (e) {
    return jsonError(c, e, 'Error al obtener los saldos del cierre');
  }
};

export const closePeriod = async (c: Context) => {
  try {
    const { period } = await body(c, closeSchema);
    const data = await periods.closePeriod(period, getAuditActor(c));
    return c.json({ success: true, message: `Periodo ${period} cerrado`, data }, 201);
  } catch (e) {
    return jsonError(c, e, 'Error al cerrar el periodo');
  }
};

export const reopenLastPeriod = async (c: Context) => {
  try {
    const data = await periods.reopenLastPeriod(getAuditActor(c));
    return c.json({ success: true, message: `Periodo ${data.period} reabierto`, data });
  } catch (e) {
    return jsonError(c, e, 'Error al reabrir el periodo');
  }
};

// ── Recalcular costo promedio desde el kardex ────────────────────────────────
export const recalculateCosts = async (c: Context) => {
  try {
    const apply = c.req.query('apply') === 'true';
    const data = await periods.recalculateAverageCosts(apply, getAuditActor(c));
    return c.json({ success: true, message: apply ? `Costo actualizado en ${data.changes.length} insumo(s)` : 'Vista previa', data });
  } catch (e) {
    return jsonError(c, e, 'Error al recalcular costos');
  }
};

// ── Reportes de almacén ──────────────────────────────────────────────────────
const isDate = (v: string | undefined) => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);

function reportFilters(c: Context, needsRange: boolean) {
  const from = c.req.query('from');
  const to = c.req.query('to');
  const date = c.req.query('date');
  if (needsRange && (!isDate(from) || !isDate(to))) throw new Error('Rango de fechas inválido: usa from y to (AAAA-MM-DD)');
  if (needsRange && from! > to!) throw new Error('Rango de fechas inválido: from debe ser menor o igual a to');
  if (date && !isDate(date)) throw new Error('Fecha inválida: usa AAAA-MM-DD');
  return {
    from: from ?? '',
    to: to ?? '',
    date: date || undefined,
    areaId: optInt(c.req.query('areaId')),
    branchId: optInt(c.req.query('branchId')),
    days: optInt(c.req.query('days')),
  };
}

const report = (name: string, run: (c: Context) => Promise<unknown>) => async (c: Context) => {
  try {
    return c.json({ success: true, data: await run(c) });
  } catch (e) {
    return jsonError(c, e, `Error al generar el reporte de ${name}`);
  }
};

export const reportStockValued = report('stock valorizado', (c) => reports.stockValued(reportFilters(c, false)));
export const reportTheoreticalVsReal = report('costo teórico vs real', (c) => reports.theoreticalVsReal(reportFilters(c, true)));
export const reportWaste = report('mermas', (c) => reports.wasteByReason(reportFilters(c, true)));
export const reportExpiring = report('vencimientos', (c) => reports.expiringBatches(reportFilters(c, false)));
export const reportRotation = report('rotación', (c) => reports.rotation(reportFilters(c, true)));
export const reportPossiblePortions = report('porciones posibles', async (c) => {
  const f = reportFilters(c, false);
  if (!f.branchId) throw new Error('branchId requerido');
  return reports.possiblePortions({ ...f, branchId: f.branchId });
});

// ── Órdenes de compra ────────────────────────────────────────────────────────
const poLine = z.object({ itemId: z.number().int().positive(), qty: z.number().positive(), unitPrice: z.number().min(0) });
const poSchema = z.object({
  branchId: z.number().int().positive(),
  supplierId: z.number().int().positive(),
  areaId: z.number().int().positive(),
  expectedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  currency: z.string().max(10).optional(),
  exchangeRate: z.number().positive().optional(),
  notes: z.string().max(255).nullable().optional(),
  lines: z.array(poLine).min(1, 'Agrega al menos un insumo'),
});
const receiptSchema = z.object({
  documentType: z.enum(['invoice', 'receipt', 'delivery_note']),
  series: z.string().min(1).max(10),
  sequential: z.string().min(1).max(20),
  issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  entryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  lines: z.array(z.object({ orderLineId: z.number().int().positive(), qty: z.number().min(0), unitPrice: z.number().min(0).optional() })).optional(),
});
const suggestedPoSchema = z.object({
  branchId: z.number().int().positive(),
  areaId: z.number().int().positive(),
  supplierId: z.number().int().positive(),
  lines: z.array(z.object({ itemId: z.number().int().positive(), qty: z.number().positive(), unitPrice: z.number().min(0).optional() })).optional(),
});

const handle = (fallback: string, run: (c: Context) => Promise<unknown>, okStatus: 200 | 201 = 200, message?: string) => async (c: Context) => {
  try {
    const data = await run(c);
    return c.json({ success: true, ...(message ? { message } : {}), data }, okStatus);
  } catch (e) {
    return jsonError(c, e, fallback);
  }
};
const idParam = (c: Context) => parseInt(c.req.param('id') || '0', 10);

export const listPurchaseOrders = handle('Error al listar órdenes de compra', (c) =>
  orders.listPurchaseOrders({ branchId: optInt(c.req.query('branchId')), status: c.req.query('status') || undefined }));
export const getPurchaseOrder = handle('Error al obtener la orden de compra', async (c) => {
  const o = await orders.getPurchaseOrderById(idParam(c));
  if (!o) throw new Error('Orden de compra no encontrada');
  return o;
});
export const createPurchaseOrder = handle('Error al crear la orden de compra', async (c) =>
  orders.createPurchaseOrder(await body(c, poSchema), getAuditActor(c)), 201, 'Orden de compra creada');
export const approvePurchaseOrder = handle('Error al aprobar la orden de compra', (c) =>
  orders.approvePurchaseOrder(idParam(c), getAuditActor(c)), 200, 'Orden de compra aprobada');
export const cancelPurchaseOrder = handle('Error al cancelar la orden de compra', (c) =>
  orders.cancelPurchaseOrder(idParam(c), getAuditActor(c)), 200, 'Orden de compra cancelada/cerrada');
export const receivePurchaseOrder = handle('Error al registrar la recepción', async (c) =>
  orders.createReceiptFromOrder(idParam(c), await body(c, receiptSchema), getAuditActor(c)), 201, 'Recepción creada en borrador: procésala en Documentos de compra');
export const createSuggestedPurchaseOrder = handle('Error al crear la orden sugerida', async (c) =>
  reorder.createSuggestedPurchaseOrder(await body(c, suggestedPoSchema), getAuditActor(c)), 201, 'Orden de compra sugerida creada (borrador)');

// ── Baja de lotes vencidos ───────────────────────────────────────────────────
const writeOffSchema = z.object({ branchId: z.number().int().positive(), areaId: z.number().int().positive() });
export const writeOffExpired = handle('Error al dar de baja los vencidos', async (c) =>
  batchesSvc.writeOffExpiredBatches(await body(c, writeOffSchema), getAuditActor(c)), 201, 'Vencidos dados de baja');

// ── Reportes estilo ERPNext ──────────────────────────────────────────────────
const optNumList = (v: string | undefined) => (v ? v.split(',').map((x) => parseInt(x, 10)).filter((n) => Number.isFinite(n) && n > 0) : undefined);

export const reportStockBalance = report('balance de stock', (c) => erp.stockBalance(reportFilters(c, true)));
export const reportStockAgeing = report('antigüedad', (c) => erp.stockAgeing({ ...reportFilters(c, false), ranges: optNumList(c.req.query('ranges')) }));
export const reportStockAnalytics = report('evolución', (c) => erp.stockAnalytics({
  ...reportFilters(c, true),
  period: c.req.query('period') === 'week' ? 'week' : 'month',
  measure: c.req.query('measure') === 'value' ? 'value' : 'qty',
}));
const reorderParams = (c: Context) => ({
  ...reportFilters(c, false),
  days: optInt(c.req.query('lookbackDays')),
  leadDays: c.req.query('leadDays') != null ? Number(c.req.query('leadDays')) : undefined,
  safetyDays: c.req.query('safetyDays') != null ? Number(c.req.query('safetyDays')) : undefined,
});
export const reportRecommendedReorder = report('mínimo recomendado', (c) => erp.recommendedReorder(reorderParams(c)));
export const applyRecommendedReorder = handle('Error al aplicar los mínimos recomendados', async (c) => {
  const b = await body(c, z.object({ itemIds: z.array(z.number().int().positive()).optional() }));
  return erp.applyRecommendedReorder({ ...reorderParams(c), itemIds: b.itemIds });
}, 200, 'Mínimos actualizados');
export const reportPurchases = report('compras', (c) => erp.purchaseAnalytics({ ...reportFilters(c, true), groupBy: c.req.query('groupBy') === 'item' ? 'item' : 'supplier' }));
export const reportPending = report('pendientes', (c) => erp.pendingDocuments(reportFilters(c, false)));
export const reportBalanceAudit = report('auditoría de saldos', (c) => erp.balanceAudit(reportFilters(c, false)));
export const reportSummary = report('resumen', (c) => erp.warehouseSummary(reportFilters(c, false)));

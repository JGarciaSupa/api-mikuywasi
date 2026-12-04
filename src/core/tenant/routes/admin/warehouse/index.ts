import { Hono } from 'hono';
import { authMiddleware, requirePermission } from '../../../middleware/auth.middleware';
import {
  validateCreatePurchaseDocument,
  validateCreateRequisition,
  validateCreateStockTransfer,
  validateCreateStockExit,
  validateCreatePortioning,
  validateOpenAdjustment,
  validateUpdateAdjustmentLines,
  validateCreateRecipe,
  validateCreateSalesDischarge,
  validateUpsertSetting,
} from '../../../validations/admin/warehouse/warehouse.validation';
import * as catalog from '../../../controllers/admin/warehouse/catalog.controller';
import * as movements from '../../../controllers/admin/warehouse/movements.controller';
import * as recipesLedger from '../../../controllers/admin/warehouse/recipes-ledger.controller';
import * as planning from '../../../controllers/admin/warehouse/planning.controller';

const routes = new Hono();

routes.use('*', authMiddleware);
// Lo que mueve stock o cambia documentos exige el mismo permiso que la pantalla del admin
// (PermissionGuard en App.tsx). Las lecturas y los maestros siguen abiertos: los usan otras pantallas.

// ── Catálogo / Maestros ──────────────────────────────────────────────────────
routes.get('/categories', catalog.listCategories);
routes.post('/categories', catalog.createCategory);
routes.put('/categories/:id', catalog.updateCategory);
routes.delete('/categories/:id', catalog.deleteCategory);

routes.get('/subcategories', catalog.listSubcategories);
routes.post('/subcategories', catalog.createSubcategory);
routes.put('/subcategories/:id', catalog.updateSubcategory);
routes.delete('/subcategories/:id', catalog.deleteSubcategory);

routes.get('/areas', catalog.listAreas);
routes.post('/areas', catalog.createArea);
routes.put('/areas/:id', catalog.updateArea);
routes.delete('/areas/:id', catalog.deleteArea);

routes.get('/suppliers', catalog.listSuppliers);
routes.get('/suppliers/:id', catalog.getSupplier);
routes.post('/suppliers', catalog.createSupplier);
routes.put('/suppliers/:id', catalog.updateSupplier);

routes.get('/measurement-units', catalog.listMeasurementUnits);
routes.post('/measurement-units', catalog.createMeasurementUnit);
routes.put('/measurement-units/:id', catalog.updateMeasurementUnit);

routes.get('/items', catalog.listItems);
routes.post('/items', catalog.createItem);
// Editar e importar insumos exige gestionar_insumos; crear sigue abierto (alta al vuelo desde Requerimientos/Traslados)
routes.post('/items/import', requirePermission('almacen', 'almacen.gestionar_insumos'), catalog.importItems);
routes.get('/items/:id', catalog.getItem);
routes.put('/items/:id', requirePermission('almacen', 'almacen.gestionar_insumos'), catalog.updateItem);
routes.get('/areas/:areaId/items', catalog.listItemsByArea);
routes.post('/items/:itemId/areas', catalog.assignItemArea);
routes.delete('/items/:itemId/areas/:areaId', requirePermission('almacen', 'almacen.gestionar_insumos'), catalog.removeItemArea);

// ── Flujo 1 — Documentos de compra ───────────────────────────────────────────
routes.get('/purchase-documents', movements.listPurchaseDocuments);
routes.get('/purchase-documents/:id', movements.getPurchaseDocument);
routes.post('/purchase-documents', requirePermission('almacen', 'almacen.compras'), validateCreatePurchaseDocument, movements.createPurchaseDocument);
routes.put('/purchase-documents/:id', requirePermission('almacen', 'almacen.compras'), movements.updatePurchaseDocument);
routes.post('/purchase-documents/:id/process', requirePermission('almacen', 'almacen.compras'), movements.processPurchaseDocument);
routes.post('/purchase-documents/:id/void', requirePermission('almacen', 'almacen.compras'), movements.voidPurchaseDocument);

// ── Flujo 2 — Requerimientos ──────────────────────────────────────────────────
routes.get('/requisitions', movements.listRequisitions);
routes.get('/requisitions/:id', movements.getRequisition);
routes.post('/requisitions', requirePermission('almacen', 'almacen.requerimientos'), validateCreateRequisition, movements.createRequisition);
routes.post('/requisitions/:id/process', requirePermission('almacen', 'almacen.requerimientos'), movements.processRequisition);
routes.post('/requisitions/:id/void', requirePermission('almacen', 'almacen.requerimientos'), movements.voidRequisition);

// ── Flujo 3 — Transferencias de stock ────────────────────────────────────────
routes.get('/stock-transfers', movements.listStockTransfers);
routes.get('/stock-transfers/:id', movements.getStockTransfer);
routes.post('/stock-transfers', requirePermission('almacen', 'almacen.traslados'), validateCreateStockTransfer, movements.createStockTransfer);
routes.post('/stock-transfers/:id/process', requirePermission('almacen', 'almacen.traslados'), movements.processStockTransfer);
routes.post('/stock-transfers/:id/void', requirePermission('almacen', 'almacen.traslados'), movements.voidStockTransfer);

// ── Flujo 4 — Salidas de stock ───────────────────────────────────────────────
routes.get('/stock-exits', movements.listStockExits);
routes.get('/stock-exits/:id', movements.getStockExit);
routes.post('/stock-exits', requirePermission('almacen', 'almacen.salidas'), validateCreateStockExit, movements.createStockExit);
routes.post('/stock-exits/:id/process', requirePermission('almacen', 'almacen.salidas'), movements.processStockExit);
routes.post('/stock-exits/:id/void', requirePermission('almacen', 'almacen.salidas'), movements.voidStockExit);

// ── Flujo 5 — Porcionamientos ────────────────────────────────────────────────
routes.get('/portionings', movements.listPortionings);
routes.get('/portionings/:id', movements.getPortioning);
routes.post('/portionings', requirePermission('almacen', 'almacen.porcionamientos'), validateCreatePortioning, movements.createPortioning);
routes.post('/portionings/:id/process', requirePermission('almacen', 'almacen.porcionamientos'), movements.processPortioning);
routes.post('/portionings/:id/void', requirePermission('almacen', 'almacen.porcionamientos'), movements.voidPortioning);

// ── Flujo 6 — Ajuste de inventarios ─────────────────────────────────────────
routes.get('/inventory-adjustments', movements.listAdjustments);
routes.get('/inventory-adjustments/:id', movements.getAdjustment);
routes.post('/inventory-adjustments/open', requirePermission('almacen', 'almacen.ajustes_inventario'), validateOpenAdjustment, movements.openAdjustment);
routes.patch('/inventory-adjustments/:id/lines', requirePermission('almacen', 'almacen.ajustes_inventario'), validateUpdateAdjustmentLines, movements.updateAdjustmentLines);
routes.post('/inventory-adjustments/:id/close', requirePermission('almacen', 'almacen.ajustes_inventario'), movements.closeAdjustment);
routes.post('/inventory-adjustments/:id/void', requirePermission('almacen', 'almacen.ajustes_inventario'), movements.voidAdjustment);

// ── Flujo 7 — Recetas ────────────────────────────────────────────────────────
routes.get('/recipes', recipesLedger.listRecipes);
routes.get('/recipes/:id', recipesLedger.getRecipe);
routes.get('/products/:productId/recipe', recipesLedger.getRecipeByProduct);
routes.post('/recipes', requirePermission('almacen', 'almacen.recetas'), validateCreateRecipe, recipesLedger.createRecipe);
routes.put('/recipes/:id', requirePermission('almacen', 'almacen.recetas'), recipesLedger.updateRecipe);
routes.post('/recipes/propagate-areas', requirePermission('almacen', 'almacen.recetas'), recipesLedger.propagateRecipeAreas);

// ── Producción (recetas de producción / sub-recetas) ─────────────────────────
routes.post('/recipes/:id/produce', requirePermission('almacen', 'almacen.recetas'), planning.produceRecipe);
routes.get('/productions', planning.listProductions);
routes.post('/productions/:id/void', requirePermission('almacen', 'almacen.recetas'), planning.voidProduction);

// ── Reposición (punto de reorden por área) ───────────────────────────────────
routes.get('/reorder-suggestions', planning.getReorderSuggestions);
routes.post('/reorder-suggestions/requisition', requirePermission('almacen', 'almacen.requerimientos'), planning.createSuggestedRequisition);
routes.put('/items/:itemId/areas/:areaId/reorder', requirePermission('almacen', 'almacen.gestionar_insumos'), planning.updateAreaReorder);

// ── Órdenes de compra (recepción parcial con tolerancia) ─────────────────────
const comprasPerm = requirePermission('almacen', 'almacen.compras');
routes.get('/purchase-orders', planning.listPurchaseOrders);
routes.get('/purchase-orders/:id', planning.getPurchaseOrder);
routes.post('/purchase-orders', comprasPerm, planning.createPurchaseOrder);
routes.post('/purchase-orders/:id/approve', comprasPerm, planning.approvePurchaseOrder);
routes.post('/purchase-orders/:id/cancel', comprasPerm, planning.cancelPurchaseOrder);
routes.post('/purchase-orders/:id/receive', comprasPerm, planning.receivePurchaseOrder);
routes.post('/reorder-suggestions/purchase-order', comprasPerm, planning.createSuggestedPurchaseOrder);

// ── Baja de lotes vencidos ───────────────────────────────────────────────────
routes.post('/batches/write-off-expired', requirePermission('almacen', 'almacen.salidas'), planning.writeOffExpired);

// ── Cierre mensual y costos ──────────────────────────────────────────────────
routes.get('/periods', planning.listPeriodClosings);
routes.get('/periods/:id/balances', planning.getPeriodBalances);
routes.post('/periods/close', requirePermission('almacen', 'almacen.configuracion'), planning.closePeriod);
routes.post('/periods/reopen-last', requirePermission('almacen', 'almacen.configuracion'), planning.reopenLastPeriod);
routes.post('/items/recalculate-costs', requirePermission('almacen', 'almacen.configuracion'), planning.recalculateCosts);

// ── Flujo 8 — Descarga de venta ──────────────────────────────────────────────
routes.get('/sales-discharge', recipesLedger.listSalesDischarges);
routes.get('/sales-discharge/preview/:orderId', recipesLedger.previewSalesDischarge);
routes.get('/sales-discharge/:id', recipesLedger.getSalesDischarge);
routes.post('/sales-discharge', requirePermission('almacen', 'almacen.descargas_venta'), validateCreateSalesDischarge, recipesLedger.createSalesDischarge);
routes.post('/sales-discharge/:id/process', requirePermission('almacen', 'almacen.descargas_venta'), recipesLedger.processSalesDischarge);

// ── Flujo 9 — Lotes ──────────────────────────────────────────────────────────
routes.get('/batches', recipesLedger.listBatches);
routes.post('/batches/refresh-statuses', requirePermission('almacen', 'almacen.kardex'), recipesLedger.refreshBatches);

// ── Reportes y Kardex ────────────────────────────────────────────────────────
routes.get('/kardex/area/:areaId', recipesLedger.getKardex);
routes.get('/stock-snapshot', recipesLedger.getStockSnapshot);
routes.get('/waste-log', recipesLedger.listWaste);
routes.get('/items/:id/movements', recipesLedger.getItemMovements);


// ── Reportes de almacén (valorizado, teórico vs real, mermas, vencimientos, porciones, rotación) ──
const kardexPerm = requirePermission('almacen', 'almacen.kardex');
routes.get('/reports/stock-valued', kardexPerm, planning.reportStockValued);
routes.get('/reports/theoretical-vs-real', kardexPerm, planning.reportTheoreticalVsReal);
routes.get('/reports/waste', kardexPerm, planning.reportWaste);
routes.get('/reports/expiring', kardexPerm, planning.reportExpiring);
routes.get('/reports/possible-portions', kardexPerm, planning.reportPossiblePortions);
routes.get('/reports/rotation', kardexPerm, planning.reportRotation);
// Reportes estilo ERPNext (Stock Balance, Ageing, Analytics, Recommended Reorder, Purchase Analytics, pendientes, auditoría, resumen)
routes.get('/reports/stock-balance', kardexPerm, planning.reportStockBalance);
routes.get('/reports/stock-ageing', kardexPerm, planning.reportStockAgeing);
routes.get('/reports/stock-analytics', kardexPerm, planning.reportStockAnalytics);
routes.get('/reports/recommended-reorder', kardexPerm, planning.reportRecommendedReorder);
routes.post('/reports/recommended-reorder/apply', requirePermission('almacen', 'almacen.gestionar_insumos'), planning.applyRecommendedReorder);
routes.get('/reports/purchases', kardexPerm, planning.reportPurchases);
routes.get('/reports/pending', kardexPerm, planning.reportPending);
routes.get('/reports/balance-audit', kardexPerm, planning.reportBalanceAudit);
routes.get('/reports/summary', kardexPerm, planning.reportSummary);

// ── Configuración del almacén ────────────────────────────────────────────────
routes.get('/settings', recipesLedger.listSettings);
routes.put('/settings/:key', requirePermission('almacen', 'almacen.configuracion'), validateUpsertSetting, recipesLedger.upsertSetting);

export default routes;

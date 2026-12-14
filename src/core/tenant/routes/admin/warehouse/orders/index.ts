import {
  getOrderDispatchPayloadController,
  markOrderItemsDispatchedController,
} from '../../../../controllers/admin/documents/order-dispatch.controller';
import { getOrderVoidTicketController } from '../../../../controllers/admin/documents/order-void-ticket.controller';
import { logOrderPrebillPrintController } from '../../../../controllers/admin/documents/order-prebill.controller';
import {
  getComandaReprintPreviewController,
  requestComandaReprintController,
  reportComandaReprintResultController,
  retryComandaReprintController,
  getComandaReprintLogsController,
} from '../../../../controllers/admin/documents/order-reprint.controller';
import {
  validateRequestComandaReprint,
  validateReportComandaReprintResult,
  validateRetryComandaReprint,
} from '../../../../validations/admin/documents/order-reprint.validation';
import { Hono } from 'hono';
import { authMiddleware, requirePermission } from '../../../../middleware/auth.middleware';
import { auditForeignOrder, orderIdFromParam } from '../../../../middleware/foreign-order-audit.middleware';
import {
  getOrdersController,
  getOrderByIdController,
  updateOrderStatusController,
  updateOrderPaymentStatusController,
  updateOrderPaymentMethodController,
  getOrderStatsController,
  updateOrderCustomerController,
  updateOrderNotesController,
  updateOrderForController
} from '../../../../controllers/admin/documents/order.controller';
import {
  listTransferableOrdersController,
  transferOrderController,
  returnOrderController,
} from '../../../../controllers/admin/documents/order-transfer.controller';
import { moveOrderToTableController } from '../../../../controllers/admin/documents/order-move.controller';
import {
  mergeOrdersController,
  changeOrderWaiterController,
  updateOrderItemCourseController,
  fireOrderItemsController,
  authorizeMinConsumptionWaiverController,
} from '../../../../controllers/admin/documents/order-salon-pro.controller';
import {
  getOrdersReportSummaryController,
  getOrdersReportBreakdownController,
  getOrdersReportProductsController,
  getOrdersReportExportController,
} from '../../../../controllers/admin/documents/order-reports.controller';
import {
  listSplitsController,
  createSplitController,
  createEqualSplitsController,
  createCustomAmountSplitsController,
  updateSplitLabelController,
  assignItemsController,
  splitItemQtyController,
  updateSplitPaymentController,
  deleteSplitController,
} from '../../../../controllers/admin/documents/order-splits.controller';

const routes = new Hono();

// Middlewares de seguridad globales para el módulo de órdenes
routes.use('*', authMiddleware);

// Endpoints
routes.get('/', getOrdersController);
routes.get('/stats', getOrderStatsController);

// Transferencia de pedidos a caja (activación ENABLE_ORDER_TRANSFER + permiso pedidos.transferir).
// Registrado antes de /:id para no colisionar.
routes.get('/transferable', requirePermission('pedidos', 'pedidos.transferir'), listTransferableOrdersController);
routes.post('/:id/transfer', requirePermission('pedidos', 'pedidos.transferir'), transferOrderController);
routes.post('/:id/return', requirePermission('pedidos', 'pedidos.transferir'), returnOrderController);
routes.patch('/:id/move-to-table', requirePermission('pedidos', 'pedidos.mover_mesa'), moveOrderToTableController);
routes.post('/:id/merge', requirePermission('pedidos', 'pedidos.unir_mesas'), mergeOrdersController);
routes.patch('/:id/waiter', requirePermission('pedidos', 'pedidos.cambiar_mozo'), changeOrderWaiterController);
routes.patch('/:id/items/:itemId/course', requirePermission('pedidos', 'pedidos.hold_fire'), updateOrderItemCourseController);
routes.post('/:id/fire-items', requirePermission('pedidos', 'pedidos.hold_fire'), fireOrderItemsController);
routes.post('/authorize-min-consumption', authorizeMinConsumptionWaiverController);

// Reportes agregados (registrados antes de /:id para no colisionar)
routes.get('/reports/summary', getOrdersReportSummaryController);
routes.get('/reports/breakdown', getOrdersReportBreakdownController);
routes.get('/reports/products', getOrdersReportProductsController);
routes.get('/reports/export', getOrdersReportExportController);

// Despacho a cocina e impresión física
routes.get('/:id/dispatch-payload', getOrderDispatchPayloadController);
routes.post('/:id/mark-dispatched', markOrderItemsDispatchedController);
routes.get('/:id/void-ticket', getOrderVoidTicketController);
routes.post('/:id/prebill-log', logOrderPrebillPrintController);

// Reimpresión autorizada de comandas (solo papel; sin efecto en inventario ni KDS)
routes.get('/:id/reprint-preview', getComandaReprintPreviewController);
routes.get('/:id/reprint-comanda/logs', getComandaReprintLogsController);
routes.post('/:id/reprint-comanda', validateRequestComandaReprint, requestComandaReprintController);
routes.post('/:id/reprint-comanda/:logId/result', validateReportComandaReprintResult, reportComandaReprintResultController);
routes.post('/:id/reprint-comanda/:logId/retry', validateRetryComandaReprint, retryComandaReprintController);

routes.get('/:id', getOrderByIdController);
routes.patch('/:id/status', updateOrderStatusController);
routes.patch('/:id/payment-status', updateOrderPaymentStatusController);
// Cambiar la forma de pago de una venta cobrada (cajero, admin; no el mozo)
routes.patch('/:id/payment-method', requirePermission('pedidos', 'pedidos.cambiar_forma_pago'), updateOrderPaymentMethodController);
routes.patch('/:id/customer', updateOrderCustomerController);
routes.patch('/:id/notes', updateOrderNotesController);
routes.patch('/:id/order-for', updateOrderForController);

// Cuentas separadas (splits)
routes.get('/:orderId/splits', listSplitsController);
routes.post('/:orderId/splits', createSplitController);
routes.post('/:orderId/splits/equal', createEqualSplitsController);
routes.post('/:orderId/splits/by-amount', createCustomAmountSplitsController);
routes.patch('/:orderId/splits/:splitId/label', updateSplitLabelController);
routes.patch('/:orderId/splits/items', assignItemsController);
routes.post('/:orderId/splits/items/split-qty', splitItemQtyController);
routes.patch('/:orderId/splits/:splitId/payment', auditForeignOrder('Cobro de cuenta dividida', orderIdFromParam('orderId')), updateSplitPaymentController);
routes.delete('/:orderId/splits/:splitId', deleteSplitController);

export default routes;

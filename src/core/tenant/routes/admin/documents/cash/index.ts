import { Hono } from 'hono';
import { authMiddleware, requirePermission } from '../../../../middleware/auth.middleware';
import * as cash from '../../../../controllers/admin/documents/cash.controller';
import {
  getCashReportSummaryController,
  getCashReportSessionsController,
  getCashReportMovementsController,
  getCashReportVoidsController,
  getCashReportProductionController,
  getCashReportExportController,
} from '../../../../controllers/admin/documents/cash-reports.controller';
import { getCashSessionLiquidationController, getCashierLiquidationController } from '../../../../controllers/admin/documents/cash-liquidation.controller';
import { correctCashSessionController, reopenCashSessionController } from '../../../../controllers/admin/documents/cash-session-corrections.controller';

const routes = new Hono();

routes.use('*', authMiddleware);

// Reportes agregados / histórico
routes.get('/reports/summary', getCashReportSummaryController);
routes.get('/reports/sessions', getCashReportSessionsController);
routes.get('/reports/movements', getCashReportMovementsController);
routes.get('/reports/voids', getCashReportVoidsController);
routes.get('/reports/production', getCashReportProductionController);
routes.get('/reports/export', getCashReportExportController);

routes.get('/registers', cash.listCashRegisters);
routes.post('/registers', cash.createCashRegister);
routes.patch('/registers/:id', cash.updateCashRegister);
routes.post('/registers/:id/close', cash.closeCashRegister);

routes.get('/sessions', cash.listCashSessions);
routes.get('/sessions/current', cash.getCurrentSession);
routes.get('/sessions/mine', cash.getMyCashSession);
routes.get('/sessions/mine/open', cash.getMyOpenCashSessions);
routes.post('/sessions/open', cash.openCashSession);
routes.get('/sessions/:id', cash.getCashSessionById);
routes.get('/sessions/:id/liquidation', getCashSessionLiquidationController);
routes.get('/liquidation/cashier', getCashierLiquidationController);
routes.post('/sessions/:id/close', cash.closeCashSession);
routes.patch('/sessions/:id/correction', requirePermission('caja', 'caja.corregir_turno'), correctCashSessionController);
routes.post('/sessions/:id/reopen', requirePermission('caja', 'caja.reabrir_turno'), reopenCashSessionController);
routes.get('/sessions/:id/close-count', cash.getCloseCountSummary);
routes.post('/sessions/:id/close/verify-authorization', cash.verifyCloseAuthorization);
routes.post('/sessions/:id/email-report', requirePermission('caja', 'caja.cerrar_sesion'), cash.emailCloseReport);
routes.post('/sessions/:id/movements', requirePermission('caja', 'caja.registrar_movimiento'), cash.addCashMovement);
routes.post('/sessions/:id/movements/:movementId/void', requirePermission('caja', 'caja.anular_movimiento'), cash.voidCashMovement);
routes.post('/sessions/:id/drawer/open', requirePermission('caja', 'caja.abrir_gaveta'), cash.openCashDrawer);
routes.post('/refund', cash.refundOrder);

export default routes;

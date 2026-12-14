import { Hono } from 'hono';
import { authMiddleware, requirePermission } from '../../../../middleware/auth.middleware';
import { auditForeignOrder, orderIdFromJsonBody } from '../../../../middleware/foreign-order-audit.middleware';
import { validateCorrectBillingDocument } from '../../../../validations/admin/documents/billing-correct.validation';
import { validatePreflightBillingDocument } from '../../../../validations/admin/documents/billing-preflight.validation';
import {
  listSeriesController,
  createSeriesController,
  updateSeriesController,
  deleteSeriesController,
  listRegisterSeriesController,
  assignRegisterSeriesController,
  unassignRegisterSeriesController,
  createRegisterDocumentController,
  listDocumentsController,
  getAvailableDocumentTypesController,
  getDocumentController,
  getRelatedDocumentsController,
  getDocumentReceiptController,
  previewDocumentController,
  preflightDocumentController,
  createDocumentController,
  voidDocumentController,
  checkVoidStatusController,
  retryVoidSunatController,
  retryDocumentController,
  consultSunatController,
  reconcilePendingController,
  markDocumentCollectedController,
  correctAndRetryController,
  getDocumentPdfController,
  convertCertificateController,
  diagnoseDocumentController,
  createNotaCreditoDirectaController,
  createNotaCreditoExternaController,
} from '../../../../controllers/admin/documents/billing.controller';
import {
  getBillingReportSummaryController,
  getBillingReportBreakdownController,
  getBillingReportExportController,
  getSalesRegisterController,
} from '../../../../controllers/admin/documents/billing-reports.controller';
import {
  registerBillingReprintController,
  listBillingReprintsController,
} from '../../../../controllers/admin/documents/billing-reprints.controller';

const routes = new Hono();

routes.use('*', authMiddleware);

// Reportes agregados
routes.get('/reports/summary', getBillingReportSummaryController);
routes.get('/reports/breakdown', getBillingReportBreakdownController);
routes.get('/reports/export', getBillingReportExportController);
routes.get('/reports/sales-register', getSalesRegisterController);

// Series
routes.get('/series', listSeriesController);
routes.post('/series', createSeriesController);
routes.put('/series/:id', updateSeriesController);
routes.delete('/series/:id', deleteSeriesController);

// Series por caja
routes.get('/series/registers/:registerId', listRegisterSeriesController);
routes.post('/series/registers/:registerId', assignRegisterSeriesController);
routes.post('/series/registers/:registerId/document', createRegisterDocumentController);
routes.delete('/series/registers/:registerId/:documentType', unassignRegisterSeriesController);

// Certificate conversion proxy
routes.post('/certificate/convert', convertCertificateController);

// Documents
routes.get('/documents/available-types', getAvailableDocumentTypesController);
routes.post('/documents/reconcile-pending', requirePermission('facturacion', 'facturacion.emitir'), reconcilePendingController);
routes.get('/documents', listDocumentsController);
routes.get('/documents/:id', getDocumentController);
routes.get('/documents/:id/related', getRelatedDocumentsController);
routes.get('/documents/:id/receipt', getDocumentReceiptController);
routes.put('/documents/:id/correct', requirePermission('facturacion', 'facturacion.anular'), validateCorrectBillingDocument, correctAndRetryController);
routes.get('/documents/:id/pdf', getDocumentPdfController);
routes.get('/preview/:orderId', previewDocumentController);
routes.post('/preflight', requirePermission('facturacion', 'facturacion.emitir'), validatePreflightBillingDocument, preflightDocumentController);
routes.post('/documents', auditForeignOrder('Emisión de comprobante', orderIdFromJsonBody), createDocumentController);
routes.post('/documents/:id/void-status', checkVoidStatusController);
routes.post('/documents/:id/void-retry', retryVoidSunatController);
routes.post('/documents/:id/void', voidDocumentController);
routes.post('/documents/:id/retry', requirePermission('facturacion', 'facturacion.emitir'), retryDocumentController);
routes.post('/documents/:id/consult-sunat', requirePermission('facturacion', 'facturacion.emitir'), consultSunatController);
routes.patch('/documents/:id/collected', markDocumentCollectedController);
routes.get('/documents/:id/diagnose', diagnoseDocumentController);
routes.post('/documents/:id/reprint', registerBillingReprintController);
routes.get('/reprints', listBillingReprintsController);
routes.post('/documents/:id/credit-note', createNotaCreditoDirectaController);
routes.post('/credit-note/external', createNotaCreditoExternaController);

export default routes;

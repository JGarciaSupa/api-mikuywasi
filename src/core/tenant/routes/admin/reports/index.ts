import { Hono } from 'hono';
import { authMiddleware, requirePermission } from '../../../middleware/auth.middleware';
import {
  getConsolidatedChannelPaymentController,
  getAccountsReceivableController,
  getWaiterProductivityController,
  getAbcPaloteoController,
  getMenuEngineeringController,
  getKitchenStationTimesController,
  getVoidsAuditController,
  getCourtesiesDiscountsController,
  getPrebillReprintsController,
  getCashAnomaliesController,
} from '../../../controllers/admin/reports/reports.controller';

const routes = new Hono();

routes.use('*', authMiddleware);

// Bloque Ventas
routes.get('/sales/consolidated', requirePermission('reportes', 'reportes.ventas_caja'), getConsolidatedChannelPaymentController);
routes.get('/sales/receivables', requirePermission('reportes', 'reportes.ventas_caja'), getAccountsReceivableController);
routes.get('/waiters/productivity', requirePermission('reportes', 'reportes.productividad_mozos'), getWaiterProductivityController);

// Bloque Menú y Producción
routes.get('/products/abc', requirePermission('reportes', 'reportes.productos_rentabilidad'), getAbcPaloteoController);
routes.get('/products/menu-engineering', requirePermission('reportes', 'reportes.productos_rentabilidad'), getMenuEngineeringController);
routes.get('/kitchen/station-times', requirePermission('reportes', 'reportes.tiempos_cocina'), getKitchenStationTimesController);

// Bloque Auditoría y Seguridad Antifraude
routes.get('/audit/voids', requirePermission('reportes', 'reportes.auditoria_antifraude'), getVoidsAuditController);
routes.get('/audit/courtesies-discounts', requirePermission('reportes', 'reportes.auditoria_antifraude'), getCourtesiesDiscountsController);
routes.get('/audit/prebill-reprints', requirePermission('reportes', 'reportes.auditoria_antifraude'), getPrebillReprintsController);
routes.get('/audit/cash-anomalies', requirePermission('reportes', 'reportes.auditoria_antifraude'), getCashAnomaliesController);

export default routes;

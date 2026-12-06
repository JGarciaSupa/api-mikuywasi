import { Hono } from 'hono';
import { authMiddleware, requirePermission } from '../../../../middleware/auth.middleware';
import { getTenantDashboardStatsController } from '../../../../controllers/admin/config-local/tenant-dashboard.controller';
import {
  getExecutiveDashboardController,
  getOperationalDashboardController,
  getKdsDashboardController,
} from '../../../../controllers/admin/config-local/dashboard-analytics.controller';

const routes = new Hono();

routes.use('/*', authMiddleware);

routes.get('/tenant-stats', requirePermission('administracion', 'administracion.ver_inicio'), getTenantDashboardStatsController);
routes.get('/executive', requirePermission('reportes', 'reportes.dashboard_ejecutivo'), getExecutiveDashboardController);
routes.get('/operational', requirePermission('reportes', 'reportes.dashboard_operativo'), getOperationalDashboardController);
routes.get('/kds', requirePermission('reportes', 'reportes.dashboard_kds'), getKdsDashboardController);

export default routes;

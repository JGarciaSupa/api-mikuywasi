import { Hono } from 'hono';
import { authMiddleware } from '../../../../middleware/auth.middleware';
import { getActiveAnnouncementsController } from '../../../../controllers/admin/config-local/announcement.controller';

const routes = new Hono();

// Lo ve cualquier usuario del restaurante con sesión: no requiere un permiso específico
routes.use('*', authMiddleware);

routes.get('/active', getActiveAnnouncementsController);

export default routes;

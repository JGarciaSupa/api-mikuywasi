import { Hono } from 'hono';
import { authMiddleware, requirePermission } from '../../../../middleware/auth.middleware';
import * as ctrl from '../../../../controllers/admin/documents/reservations.controller';

const routes = new Hono();

routes.use('*', authMiddleware);

routes.get('/', requirePermission('reservas', 'reservas.ver'), ctrl.listReservations);
routes.get('/calendar', requirePermission('reservas', 'reservas.ver'), ctrl.getCalendar);
routes.get('/availability', requirePermission('reservas', 'reservas.ver'), ctrl.getAvailability);
routes.post('/', requirePermission('reservas', 'reservas.gestionar'), ctrl.createReservation);
routes.patch('/:id', requirePermission('reservas', 'reservas.gestionar'), ctrl.updateReservation);
routes.post('/:id/status', requirePermission('reservas', 'reservas.gestionar'), ctrl.updateReservationStatus);

routes.get('/waitlist', requirePermission('reservas', 'reservas.ver'), ctrl.listWaitlist);
routes.post('/waitlist', requirePermission('reservas', 'reservas.gestionar'), ctrl.createWaitlistEntry);
routes.post('/waitlist/:id/status', requirePermission('reservas', 'reservas.gestionar'), ctrl.updateWaitlistStatus);

export default routes;

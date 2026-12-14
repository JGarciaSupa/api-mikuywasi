import { Hono } from 'hono';
import { authMiddleware, requirePermission } from '../../../../middleware/auth.middleware';
import {
  listZonesController,
  createZoneController,
  updateZoneController,
  deleteZoneController,
  getDispatchBoardController,
  assignDriverController,
  markDeliveredController,
  getPendingSettlementsController,
  createSettlementController,
  listSettlementsController,
  listScheduledOrdersController,
  releaseScheduledOrderController,
} from '../../../../controllers/admin/documents/delivery.controller';

const routes = new Hono();

routes.use('*', authMiddleware);

// Zonas y tarifas (GET abierto a cualquier usuario autenticado para el POS)
routes.get('/zones', listZonesController);
routes.post('/zones', requirePermission('delivery', 'delivery.zonas'), createZoneController);
routes.patch('/zones/:id', requirePermission('delivery', 'delivery.zonas'), updateZoneController);
routes.delete('/zones/:id', requirePermission('delivery', 'delivery.zonas'), deleteZoneController);

// Tablero de despacho
routes.get('/dispatch', requirePermission('delivery', 'delivery.ver'), getDispatchBoardController);
routes.post('/orders/:id/assign-driver', requirePermission('delivery', 'delivery.despachar'), assignDriverController);
routes.post('/orders/:id/mark-delivered', requirePermission('delivery', 'delivery.despachar'), markDeliveredController);

// Liquidación de motorizados
routes.get('/settlements/pending', requirePermission('delivery', 'delivery.liquidar'), getPendingSettlementsController);
routes.post('/settlements', requirePermission('delivery', 'delivery.liquidar'), createSettlementController);
routes.get('/settlements', requirePermission('delivery', 'delivery.ver'), listSettlementsController);

// Pedidos programados
routes.get('/scheduled', requirePermission('delivery', 'delivery.ver'), listScheduledOrdersController);
routes.post('/scheduled/:id/release', requirePermission('delivery', 'delivery.despachar'), releaseScheduledOrderController);

export default routes;

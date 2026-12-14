import type { Context } from 'hono';
import { safeMessage } from '@/utils/errors';
import * as deliveryService from '../../../services/admin/documents/delivery.service';

const actorOf = (c: Context) => {
  const p = c.get('jwtPayload');
  return { userId: p?.userId, username: p?.username };
};

export async function listZonesController(c: Context) {
  try {
    const branchId = parseInt(c.req.query('branchId') ?? '', 10);
    if (isNaN(branchId)) return c.json({ success: false, message: 'branchId es requerido' }, 400);
    const includeInactive = c.req.query('includeInactive') === 'true';
    const data = await deliveryService.listDeliveryZones(branchId, includeInactive);
    return c.json({ success: true, data });
  } catch (e) {
    return c.json({ success: false, message: safeMessage(e, 'Error al listar zonas de delivery') }, 500);
  }
}

export async function createZoneController(c: Context) {
  try {
    const body = await c.req.json();
    const data = await deliveryService.createDeliveryZone({
      branchId: Number(body.branchId),
      name: String(body.name ?? ''),
      code: body.code ?? null,
      deliveryFee: Number(body.deliveryFee ?? 0),
      freeDeliveryThreshold: body.freeDeliveryThreshold != null && body.freeDeliveryThreshold !== '' ? Number(body.freeDeliveryThreshold) : null,
      minOrderAmount: body.minOrderAmount != null && body.minOrderAmount !== '' ? Number(body.minOrderAmount) : null,
      estimatedMinutes: body.estimatedMinutes != null ? Number(body.estimatedMinutes) : 30,
      coverageNotes: body.coverageNotes ?? null,
      isActive: body.isActive ?? true,
      sortOrder: body.sortOrder != null ? Number(body.sortOrder) : 0,
    });
    return c.json({ success: true, message: 'Zona de delivery creada', data }, 201);
  } catch (e) {
    return c.json({ success: false, message: safeMessage(e, 'Error al crear zona de delivery') }, 400);
  }
}

export async function updateZoneController(c: Context) {
  try {
    const id = parseInt(c.req.param('id') ?? '', 10);
    if (isNaN(id)) return c.json({ success: false, message: 'ID de zona inválido' }, 400);
    const body = await c.req.json();
    const data = await deliveryService.updateDeliveryZone(id, {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.code !== undefined ? { code: body.code } : {}),
      ...(body.deliveryFee !== undefined ? { deliveryFee: Number(body.deliveryFee) } : {}),
      ...(body.freeDeliveryThreshold !== undefined
        ? { freeDeliveryThreshold: body.freeDeliveryThreshold === '' || body.freeDeliveryThreshold === null ? null : Number(body.freeDeliveryThreshold) }
        : {}),
      ...(body.minOrderAmount !== undefined
        ? { minOrderAmount: body.minOrderAmount === '' || body.minOrderAmount === null ? null : Number(body.minOrderAmount) }
        : {}),
      ...(body.estimatedMinutes !== undefined ? { estimatedMinutes: Number(body.estimatedMinutes) } : {}),
      ...(body.coverageNotes !== undefined ? { coverageNotes: body.coverageNotes } : {}),
      ...(body.isActive !== undefined ? { isActive: Boolean(body.isActive) } : {}),
      ...(body.sortOrder !== undefined ? { sortOrder: Number(body.sortOrder) } : {}),
    });
    return c.json({ success: true, message: 'Zona actualizada', data });
  } catch (e) {
    return c.json({ success: false, message: safeMessage(e, 'Error al actualizar zona') }, 400);
  }
}

export async function deleteZoneController(c: Context) {
  try {
    const id = parseInt(c.req.param('id') ?? '', 10);
    if (isNaN(id)) return c.json({ success: false, message: 'ID de zona inválido' }, 400);
    const data = await deliveryService.deleteDeliveryZone(id);
    return c.json({ success: true, message: 'Zona desactivada', data });
  } catch (e) {
    return c.json({ success: false, message: safeMessage(e, 'Error al desactivar zona') }, 400);
  }
}

export async function getDispatchBoardController(c: Context) {
  try {
    const branchId = parseInt(c.req.query('branchId') ?? '', 10);
    if (isNaN(branchId)) return c.json({ success: false, message: 'branchId es requerido' }, 400);
    const data = await deliveryService.getDeliveryDispatchBoard(branchId);
    return c.json({ success: true, data });
  } catch (e) {
    return c.json({ success: false, message: safeMessage(e, 'Error al cargar tablero de despacho') }, 500);
  }
}

export async function assignDriverController(c: Context) {
  try {
    const orderId = c.req.param('id') ?? '';
    const body = await c.req.json();
    const driverId = Number(body.driverId);
    if (!Number.isInteger(driverId) || driverId <= 0) {
      return c.json({ success: false, message: 'Selecciona un motorizado válido' }, 400);
    }
    const data = await deliveryService.assignDriverToOrder(
      orderId,
      { driverId, driverCashFloat: body.driverCashFloat != null ? Number(body.driverCashFloat) : 0 },
      actorOf(c),
    );
    return c.json({ success: true, message: 'Motorizado asignado y pedido despachado', data });
  } catch (e) {
    return c.json({ success: false, message: safeMessage(e, 'Error al asignar motorizado') }, 400);
  }
}

export async function markDeliveredController(c: Context) {
  try {
    const orderId = c.req.param('id') ?? '';
    const data = await deliveryService.markOrderDelivered(orderId, actorOf(c));
    return c.json({ success: true, message: 'Entrega confirmada', data });
  } catch (e) {
    return c.json({ success: false, message: safeMessage(e, 'Error al confirmar entrega') }, 400);
  }
}

export async function getPendingSettlementsController(c: Context) {
  try {
    const branchId = parseInt(c.req.query('branchId') ?? '', 10);
    if (isNaN(branchId)) return c.json({ success: false, message: 'branchId es requerido' }, 400);
    const data = await deliveryService.getPendingSettlementsByDriver(branchId);
    return c.json({ success: true, data });
  } catch (e) {
    return c.json({ success: false, message: safeMessage(e, 'Error al consultar liquidaciones pendientes') }, 500);
  }
}

export async function createSettlementController(c: Context) {
  try {
    const body = await c.req.json();
    const data = await deliveryService.createDriverSettlement(
      {
        branchId: Number(body.branchId),
        driverId: Number(body.driverId),
        orderIds: Array.isArray(body.orderIds) ? body.orderIds.map(String) : undefined,
        declaredCash: Number(body.declaredCash ?? 0),
        driverCommissionTotal: body.driverCommissionTotal != null ? Number(body.driverCommissionTotal) : 0,
        notes: body.notes ?? null,
        cashSessionId: body.cashSessionId != null ? Number(body.cashSessionId) : null,
      },
      actorOf(c),
    );
    return c.json({ success: true, message: `Liquidación ${data.settlementNumber} registrada`, data }, 201);
  } catch (e) {
    return c.json({ success: false, message: safeMessage(e, 'Error al registrar liquidación de motorizado') }, 400);
  }
}

export async function listSettlementsController(c: Context) {
  try {
    const branchId = parseInt(c.req.query('branchId') ?? '', 10);
    if (isNaN(branchId)) return c.json({ success: false, message: 'branchId es requerido' }, 400);
    const driverIdQ = c.req.query('driverId');
    const data = await deliveryService.listDriverSettlements(
      branchId,
      driverIdQ ? parseInt(driverIdQ, 10) : undefined,
    );
    return c.json({ success: true, data });
  } catch (e) {
    return c.json({ success: false, message: safeMessage(e, 'Error al listar liquidaciones') }, 500);
  }
}

export async function listScheduledOrdersController(c: Context) {
  try {
    const branchId = parseInt(c.req.query('branchId') ?? '', 10);
    if (isNaN(branchId)) return c.json({ success: false, message: 'branchId es requerido' }, 400);
    const data = await deliveryService.listScheduledOrders(branchId);
    return c.json({ success: true, data });
  } catch (e) {
    return c.json({ success: false, message: safeMessage(e, 'Error al listar pedidos programados') }, 500);
  }
}

export async function releaseScheduledOrderController(c: Context) {
  try {
    const orderId = c.req.param('id') ?? '';
    const data = await deliveryService.releaseScheduledOrderToKitchen(orderId, actorOf(c));
    return c.json({ success: true, message: 'Pedido programado liberado a cocina', data });
  } catch (e) {
    return c.json({ success: false, message: safeMessage(e, 'Error al liberar pedido programado') }, 400);
  }
}

import type { Context } from 'hono';
import { manualOrderStatusError, manualPaymentStatusError } from '../../../services/admin/documents/order-status-rules.service';
import { safeMessage } from '@/utils/errors';
import * as orderService from '../../../services/admin/documents/order.service';
import { getAuditActor } from '@/utils/helpers';
import { hasPermissionLive, getCurrentUserId } from '@/utils/permissions';

/**
 * Listado paginado de órdenes
 */
export const getOrdersController = async (c: Context) => {
  try {
    const page = parseInt(c.req.query('page') || '1');
    const limit = parseInt(c.req.query('limit') || '10');
    const status = c.req.query('status');
    const paymentStatus = c.req.query('paymentStatus');
    const search = c.req.query('search');
    const startDate = c.req.query('startDate');
    const endDate = c.req.query('endDate');
    const branchIdQuery = c.req.query('branchId');
    // La página de Pedidos envía scopeToUser=true para aplicar la visibilidad por
    // usuario. Otros consumidores del mismo endpoint (ej. tickets del menú operativo)
    // no lo envían, por lo que su comportamiento no cambia.
    const scopeToUser = c.req.query('scopeToUser') === 'true';
    // Turno (opcional): pedidos generados o cobrados en ese turno
    const sessionIdRaw = Number(c.req.query('sessionId'));
    const sessionId = Number.isInteger(sessionIdRaw) && sessionIdRaw > 0 ? sessionIdRaw : undefined;

    if (!branchIdQuery) {
      return c.json({
        success: false,
        message: 'El ID de la sucursal (branchId) es requerido'
      }, 400);
    }

    const branchId = parseInt(branchIdQuery, 10);
    if (isNaN(branchId)) {
      return c.json({
        success: false,
        message: 'El ID de la sucursal (branchId) debe ser un número válido'
      }, 400);
    }

    // Si la vista pide scope y el usuario NO tiene 'ver_todos_los_pedidos', se
    // limita a los pedidos que generó o cobró. Se resuelve el permiso "en vivo"
    // (BD cacheada) para que un cambio de permisos aplique sin re-login.
    const canSeeAll = await hasPermissionLive(c, 'administracion.ver_todos_los_pedidos');
    const visibilityUserId = scopeToUser && !canSeeAll ? getCurrentUserId(c) : undefined;

    const result = await orderService.getOrders({
      page,
      limit,
      status,
      paymentStatus,
      search,
      startDate,
      endDate,
      branchId,
      visibilityUserId,
      sessionId,
    });

    return c.json({
      success: true,
      ...result,
    });
  } catch (error: any) {
    console.error('Error in getOrdersController:', error);
    return c.json({
      success: false,
      message: safeMessage(error, 'Error al obtener las órdenes'),
    }, 500);
  }
};

/**
 * Detalle de una orden
 */
export const getOrderByIdController = async (c: Context) => {
  try {
    const id = c.req.param('id');

    if (!id) {
      return c.json({ success: false, message: 'ID de orden no proporcionado' }, 400);
    }

    const result = await orderService.getOrderById(id);

    if (!result) {
      return c.json({ success: false, message: 'Orden no encontrada' }, 404);
    }

    return c.json({
      success: true,
      data: result,
    });
  } catch (error: any) {
    return c.json({
      success: false,
      message: safeMessage(error, 'Error al obtener el detalle'),
    }, 500);
  }
};

/**
 * Actualizar estado de envío
 */
export const updateOrderStatusController = async (c: Context) => {
  try {
    const id = c.req.param('id');
    const { status } = await c.req.json();

    if (!id) {
      return c.json({ success: false, message: 'ID de orden no proporcionado' }, 400);
    }

    if (!status) {
      return c.json({ success: false, message: 'El estado es requerido' }, 400);
    }

    const transitionError = await manualOrderStatusError(id, status);
    if (transitionError) return c.json({ success: false, message: transitionError }, 422);

    const result = await orderService.updateOrderStatus(id, status);

    return c.json({
      success: true,
      message: 'Estado actualizado correctamente',
      data: result,
    });
  } catch (error: any) {
    return c.json({
      success: false,
      message: safeMessage(error, 'Error al actualizar el estado'),
    }, 500);
  }
};

/**
 * Actualizar el cliente de una orden
 */
export const updateOrderCustomerController = async (c: Context) => {
  try {
    const id = c.req.param('id');
    const { customerId, customerPhone, customerAddress } = await c.req.json();

    if (!id) {
      return c.json({ success: false, message: 'ID de orden no proporcionado' }, 400);
    }

    const result = await orderService.updateOrderCustomer(id, customerId || null, customerPhone, customerAddress);

    return c.json({
      success: true,
      message: 'Cliente actualizado correctamente',
      data: result,
    });
  } catch (error: any) {
    return c.json({
      success: false,
      message: safeMessage(error, 'Error al actualizar el cliente'),
    }, 500);
  }
};

/**
 * Actualizar las notas de una orden
 */
export const updateOrderNotesController = async (c: Context) => {
  try {
    const id = c.req.param('id');
    const { notes } = await c.req.json();

    if (!id) {
      return c.json({ success: false, message: 'ID de orden no proporcionado' }, 400);
    }

    const result = await orderService.updateOrderNotes(id, notes);

    return c.json({
      success: true,
      message: 'Notas actualizadas correctamente',
      data: result,
    });
  } catch (error: any) {
    return c.json({
      success: false,
      message: safeMessage(error, 'Error al actualizar las notas'),
    }, 500);
  }
};

/**
 * Actualizar el campo orderFor (entregar a) de una orden
 */
export const updateOrderForController = async (c: Context) => {
  try {
    const id = c.req.param('id');
    const { orderFor } = await c.req.json();

    if (!id) {
      return c.json({ success: false, message: 'ID de orden no proporcionado' }, 400);
    }

    const result = await orderService.updateOrderFor(id, orderFor || null);

    return c.json({
      success: true,
      message: 'Destinatario (Entregar a) actualizado correctamente',
      data: result,
    });
  } catch (error: any) {
    return c.json({
      success: false,
      message: safeMessage(error, 'Error al actualizar el campo entregar a'),
    }, 500);
  }
};

/**
 * Actualizar estado de pago
 */
export const updateOrderPaymentStatusController = async (c: Context) => {
  try {
    const id = c.req.param('id');
    const { paymentStatus, paymentMethod, paymentMethodId, retentionPercentage, tipAmount, payments } = await c.req.json();

    if (!id) {
      return c.json({ success: false, message: 'ID de orden no proporcionado' }, 400);
    }

    if (!paymentStatus) {
      return c.json({ success: false, message: 'El estado de pago es requerido' }, 400);
    }

    const paymentTransitionError = await manualPaymentStatusError(id, paymentStatus);
    if (paymentTransitionError) return c.json({ success: false, message: paymentTransitionError }, 422);

    const result = await orderService.updateOrderPaymentStatus(
      id,
      paymentStatus,
      paymentMethod,
      retentionPercentage,
      paymentMethodId ?? null,
      getAuditActor(c),
      tipAmount !== undefined ? Number(tipAmount) : undefined,
      payments,
    );

    return c.json({
      success: true,
      message: 'Estado de pago actualizado correctamente',
      data: result,
    });
  } catch (error: any) {
    const status =
      error.message?.includes('no encontrado') ? 404
        : error.message?.includes('cuentas divididas') || error.message?.includes('turno de caja') || error.message?.includes('transferir') ? 422
        : 500;
    return c.json({
      success: false,
      message: safeMessage(error, 'Error al actualizar el estado de pago'),
    }, status as any);
  }
};

/**
 * Estadísticas de órdenes para el dashboard
 */
export const updateOrderPaymentMethodController = async (c: Context) => {
  try {
    const id = c.req.param('id');
    const body = await c.req.json();
    const actor = getAuditActor(c);
    const result = await orderService.updateOrderPaymentMethod(id, body, actor);
    return c.json({
      success: true,
      message: 'Forma de pago actualizada correctamente',
      data: result,
    });
  } catch (error: any) {
    const status =
      error.message?.includes('no encontrado') ? 404 :
        error.message?.includes('Contraseña') || error.message?.includes('autorizado') ? 403 :
          error.message?.includes('cerrado') || error.message?.includes('ya cerró') || error.message?.includes('Solo se puede') ? 422 :
            error.message?.includes('motivo') ? 400 :
              500;
    return c.json({
      success: false,
      message: safeMessage(error, 'Error al actualizar forma de pago'),
    }, status as any);
  }
};

export const getOrderStatsController = async (c: Context) => {
  try {
    const branchIdQuery = c.req.query('branchId');
    const branchId = branchIdQuery ? parseInt(branchIdQuery, 10) : undefined;
    const result = await orderService.getOrderStats(branchId);

    return c.json({
      success: true,
      data: result,
    });
  } catch (error: any) {
    return c.json({
      success: false,
      message: safeMessage(error, 'Error al obtener estadísticas'),
    }, 500);
  }
};

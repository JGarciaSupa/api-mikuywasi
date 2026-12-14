import type { Context } from 'hono';
import * as salonProService from '../../../services/admin/documents/order-salon-pro.service';
import { authorizeByPassword } from '../../../services/admin/documents/security-auth.service';
import { getAuditActor, jsonError } from '@/utils/helpers';

export const mergeOrdersController = async (c: Context) => {
  try {
    const id = c.req.param('id') || '';
    const body = await c.req.json();
    const sourceOrderIds = Array.isArray(body.sourceOrderIds) ? body.sourceOrderIds.map(String) : [];
    const data = await salonProService.mergeOrdersIntoTarget(id, sourceOrderIds, getAuditActor(c));
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Mesas unidas correctamente', data });
  } catch (e) {
    return jsonError(c, e, 'Error al unir mesas');
  }
};

export const changeOrderWaiterController = async (c: Context) => {
  try {
    const id = c.req.param('id') || '';
    const body = await c.req.json();
    const waiterId = body.waiterId != null && body.waiterId !== '' ? Number(body.waiterId) : null;
    const data = await salonProService.changeOrderWaiter(id, waiterId, getAuditActor(c));
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Mozo reasignado', data });
  } catch (e) {
    return jsonError(c, e, 'Error al cambiar mozo');
  }
};

export const updateOrderItemCourseController = async (c: Context) => {
  try {
    const id = c.req.param('id') || '';
    const itemId = Number(c.req.param('itemId'));
    const body = await c.req.json();
    const data = await salonProService.updateOrderItemCourse(
      id,
      itemId,
      {
        courseNumber: body.courseNumber != null ? Number(body.courseNumber) : undefined,
        isHeld: body.isHeld !== undefined ? Boolean(body.isHeld) : undefined,
      },
      getAuditActor(c),
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Tiempo de cocina actualizado', data });
  } catch (e) {
    return jsonError(c, e, 'Error al actualizar tiempo del ítem');
  }
};

export const fireOrderItemsController = async (c: Context) => {
  try {
    const id = c.req.param('id') || '';
    const body = await c.req.json().catch(() => ({}));
    const data = await salonProService.fireOrderItems(
      id,
      {
        itemIds: Array.isArray(body.itemIds) ? body.itemIds.map(Number) : undefined,
        courseNumber: body.courseNumber != null ? Number(body.courseNumber) : undefined,
      },
      getAuditActor(c),
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: `${data.firedCount} ítem(s) marchados a cocina`, data });
  } catch (e) {
    return jsonError(c, e, 'Error al marchar ítems a cocina');
  }
};

export const authorizeMinConsumptionWaiverController = async (c: Context) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const secret = typeof body?.password === 'string' ? body.password.trim() : '';
    if (!secret) {
      return c.json({ success: false, message: 'Ingresa el PIN o contraseña del supervisor' }, 400);
    }
    const auth = await authorizeByPassword('seguridad.exonerar_consumo_minimo', secret);
    if (!auth) {
      return c.json({ success: false, message: 'PIN o contraseña incorrectos o sin permiso para exonerar consumo mínimo' }, 403);
    }
    return c.json({ success: true, data: { authorizedById: auth.userId } });
  } catch (e) {
    return jsonError(c, e, 'Error al validar autorización de consumo mínimo');
  }
};

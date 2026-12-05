import { Context } from 'hono';
import { safeMessage } from '@/utils/errors';
import { getAuditActor } from '@/utils/helpers';
import { hasPermission } from '@/utils/permissions';
import * as discountService from '../../../services/admin/documents/order-discount.service';
import type { ApplyDiscountBody } from '../../../validations/admin/config-local/order-discount.validation';

const statusFor = (msg: string) =>
  /Contraseña de autorización inválida|usuario autorizado/i.test(msg) ? 403 : /no encontrado|no encontrada/i.test(msg) ? 404 : 400;

// POST /waiter/orders/:id/discount — aplica (o reemplaza) el único descuento del pedido o cuenta
export async function applyOrderDiscountController(c: Context) {
  try {
    const orderId = c.req.param('id');
    if (!orderId) return c.json({ success: false, message: 'ID de pedido requerido' }, 400);
    const body = c.req.valid('json' as never) as ApplyDiscountBody;
    const data = await discountService.applyOrderDiscount(orderId, {
      ...body,
      skipPassword: hasPermission(c, 'seguridad.descuento_sin_contrasena'),
    }, getAuditActor(c));
    return c.json({ success: true, data, message: 'Descuento aplicado' });
  } catch (error: any) {
    const msg = safeMessage(error, 'Error al aplicar el descuento');
    return c.json({ success: false, message: msg }, statusFor(msg) as any);
  }
}

// POST /waiter/orders/:id/items/:itemId/discount — atajo para descontar un producto específico
export async function applyItemDiscountController(c: Context) {
  try {
    const orderId = c.req.param('id');
    const itemId = Number(c.req.param('itemId'));
    if (!orderId || !Number.isInteger(itemId) || itemId <= 0) {
      return c.json({ success: false, message: 'ID de pedido o producto inválido' }, 400);
    }
    const body = c.req.valid('json' as never) as ApplyDiscountBody;
    const data = await discountService.applyOrderDiscount(orderId, {
      ...body,
      orderItemIds: [itemId],
      skipPassword: hasPermission(c, 'seguridad.descuento_sin_contrasena'),
    }, getAuditActor(c));
    return c.json({ success: true, data, message: 'Descuento aplicado al producto' });
  } catch (error: any) {
    const msg = safeMessage(error, 'Error al aplicar el descuento al producto');
    return c.json({ success: false, message: msg }, statusFor(msg) as any);
  }
}

// POST /waiter/orders/:id/splits/:splitId/discount — aplica (o reemplaza) el único descuento de una cuenta dividida
export async function applySplitDiscountController(c: Context) {
  try {
    const orderId = c.req.param('id');
    const splitId = Number(c.req.param('splitId'));
    if (!orderId || !Number.isInteger(splitId) || splitId <= 0) {
      return c.json({ success: false, message: 'ID de pedido o cuenta inválido' }, 400);
    }
    const body = c.req.valid('json' as never) as ApplyDiscountBody;
    const data = await discountService.applyOrderDiscount(orderId, {
      ...body,
      splitId,
      skipPassword: hasPermission(c, 'seguridad.descuento_sin_contrasena'),
    }, getAuditActor(c));
    return c.json({ success: true, data, message: 'Descuento aplicado a la cuenta' });
  } catch (error: any) {
    const msg = safeMessage(error, 'Error al aplicar el descuento a la cuenta');
    return c.json({ success: false, message: msg }, statusFor(msg) as any);
  }
}

// DELETE /waiter/orders/:id/discount?splitId=X — quita el descuento del pedido o de la cuenta indicada
export async function removeOrderDiscountController(c: Context) {
  try {
    const orderId = c.req.param('id');
    if (!orderId) return c.json({ success: false, message: 'ID de pedido requerido' }, 400);
    const rawSplit = c.req.query('splitId');
    const splitId = rawSplit != null && rawSplit !== '' ? Number(rawSplit) : undefined;
    if (splitId !== undefined && (!Number.isInteger(splitId) || splitId <= 0)) {
      return c.json({ success: false, message: 'ID de cuenta inválido' }, 400);
    }
    const data = await discountService.removeOrderDiscount(orderId, { splitId }, getAuditActor(c));
    return c.json({ success: true, data, message: 'Descuento retirado' });
  } catch (error: any) {
    const msg = safeMessage(error, 'Error al quitar el descuento');
    return c.json({ success: false, message: msg }, statusFor(msg) as any);
  }
}

// DELETE /waiter/orders/:id/splits/:splitId/discount — quita el descuento de una cuenta dividida
export async function removeSplitDiscountController(c: Context) {
  try {
    const orderId = c.req.param('id');
    const splitId = Number(c.req.param('splitId'));
    if (!orderId || !Number.isInteger(splitId) || splitId <= 0) {
      return c.json({ success: false, message: 'ID de pedido o cuenta inválido' }, 400);
    }
    const data = await discountService.removeOrderDiscount(orderId, { splitId }, getAuditActor(c));
    return c.json({ success: true, data, message: 'Descuento retirado de la cuenta' });
  } catch (error: any) {
    const msg = safeMessage(error, 'Error al quitar el descuento de la cuenta');
    return c.json({ success: false, message: msg }, statusFor(msg) as any);
  }
}

import type { Context } from 'hono';
import * as advancesService from '../../../services/admin/documents/advances.service';
import { getAuditActor, jsonError } from '@/utils/helpers';

export const listAdvances = async (c: Context) => {
  try {
    const branchId = c.req.query('branchId') ? Number(c.req.query('branchId')) : undefined;
    const customerId = c.req.query('customerId') ? Number(c.req.query('customerId')) : undefined;
    const status = c.req.query('status') || undefined;
    const search = c.req.query('search') || undefined;
    const onlyAvailable = c.req.query('onlyAvailable') === 'true';
    const data = await advancesService.listAdvances({ branchId, customerId, status, search, onlyAvailable });
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al listar anticipos');
  }
};

export const getAdvanceById = async (c: Context) => {
  try {
    const id = Number(c.req.param('id'));
    const data = await advancesService.getAdvanceById(id);
    if (!data) return c.json({ success: false, message: 'Anticipo no encontrado' }, 404);
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al obtener anticipo');
  }
};

export const createAdvance = async (c: Context) => {
  try {
    const body = await c.req.json();
    const data = await advancesService.createAdvance(
      {
        branchId: Number(body.branchId),
        sessionId: body.sessionId != null ? Number(body.sessionId) : undefined,
        customerId: body.customerId != null ? Number(body.customerId) : null,
        customerName: String(body.customerName ?? ''),
        customerDocType: typeof body.customerDocType === 'string' ? body.customerDocType : null,
        customerDocNumber: typeof body.customerDocNumber === 'string' ? body.customerDocNumber : null,
        customerPhone: typeof body.customerPhone === 'string' ? body.customerPhone : null,
        amount: Number(body.amount),
        currency: typeof body.currency === 'string' ? body.currency : 'PEN',
        paymentMethodId: body.paymentMethodId != null ? Number(body.paymentMethodId) : null,
        paymentMethod: typeof body.paymentMethod === 'string' ? body.paymentMethod : null,
        reference: typeof body.reference === 'string' ? body.reference : null,
        reservationId: body.reservationId != null ? Number(body.reservationId) : null,
        notes: typeof body.notes === 'string' ? body.notes : null,
        expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : null,
        documentType: ['none', 'factura', 'boleta', 'nota_de_venta'].includes(body.documentType) ? body.documentType : 'none',
        buyerAddress: typeof body.buyerAddress === 'string' ? body.buyerAddress : null,
        buyerEmail: typeof body.buyerEmail === 'string' ? body.buyerEmail : null,
      },
      getAuditActor(c),
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Anticipo registrado', data }, 201);
  } catch (e) {
    return jsonError(c, e, 'Error al registrar anticipo');
  }
};

export const applyAdvance = async (c: Context) => {
  try {
    const id = Number(c.req.param('id'));
    const body = await c.req.json();
    const data = await advancesService.applyAdvanceToOrder(
      id,
      {
        orderId: String(body.orderId ?? ''),
        splitId: body.splitId != null ? Number(body.splitId) : null,
        amount: Number(body.amount),
        billingDocumentId: body.billingDocumentId != null ? Number(body.billingDocumentId) : null,
        sessionId: body.sessionId != null ? Number(body.sessionId) : undefined,
      },
      getAuditActor(c),
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Anticipo aplicado al pedido', data });
  } catch (e) {
    return jsonError(c, e, 'Error al aplicar anticipo');
  }
};

export const refundAdvance = async (c: Context) => {
  try {
    const id = Number(c.req.param('id'));
    const body = await c.req.json();
    const data = await advancesService.refundAdvance(
      id,
      {
        amount: body.amount != null && body.amount !== '' ? Number(body.amount) : undefined,
        reason: String(body.reason ?? ''),
        password: typeof body.password === 'string' ? body.password : undefined,
        sessionId: body.sessionId != null ? Number(body.sessionId) : undefined,
      },
      getAuditActor(c),
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Devolución de anticipo registrada', data });
  } catch (e) {
    return jsonError(c, e, 'Error al devolver anticipo');
  }
};

export const getOrderAdvances = async (c: Context) => {
  try {
    const orderId = c.req.param('orderId') || '';
    if (!orderId) return c.json({ success: false, message: 'orderId requerido' }, 400);
    const splitId = c.req.query('splitId') ? Number(c.req.query('splitId')) : null;
    const data = await advancesService.getOrderAppliedAdvances(orderId, splitId);
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al consultar anticipos aplicados');
  }
};

export const unapplyAdvance = async (c: Context) => {
  try {
    const applicationId = Number(c.req.param('applicationId'));
    const data = await advancesService.unapplyAdvanceApplication(applicationId, 'Retirado en modal de cobro', getAuditActor(c));
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Anticipo retirado del pedido', data });
  } catch (e) {
    return jsonError(c, e, 'Error al retirar anticipo');
  }
};

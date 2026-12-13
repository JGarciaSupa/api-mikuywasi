import type { Context } from 'hono';
import * as arService from '../../../services/admin/documents/accounts-receivable.service';
import { getAuditActor, jsonError } from '@/utils/helpers';

export const listReceivables = async (c: Context) => {
  try {
    const branchId = c.req.query('branchId') ? Number(c.req.query('branchId')) : undefined;
    const customerId = c.req.query('customerId') ? Number(c.req.query('customerId')) : undefined;
    const status = c.req.query('status') || undefined;
    const search = c.req.query('search') || undefined;
    const overdueOnly = c.req.query('overdueOnly') === 'true';
    const data = await arService.listReceivables({ branchId, customerId, status, search, overdueOnly });
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al listar cuentas por cobrar');
  }
};

export const getReceivableById = async (c: Context) => {
  try {
    const id = Number(c.req.param('id'));
    const data = await arService.getReceivableById(id);
    if (!data) return c.json({ success: false, message: 'Cuenta por cobrar no encontrada' }, 404);
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al obtener cuenta por cobrar');
  }
};

export const getCustomerStatement = async (c: Context) => {
  try {
    const customerId = Number(c.req.param('customerId'));
    const data = await arService.getCustomerStatement(customerId);
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al obtener estado de cuenta');
  }
};

export const createReceivable = async (c: Context) => {
  try {
    const body = await c.req.json();
    const data = await arService.createReceivable(
      {
        branchId: Number(body.branchId),
        customerId: Number(body.customerId),
        customerDocNumber: typeof body.customerDocNumber === 'string' ? body.customerDocNumber : null,
        orderId: typeof body.orderId === 'string' ? body.orderId : null,
        billingDocumentId: body.billingDocumentId != null ? Number(body.billingDocumentId) : null,
        documentNumber: typeof body.documentNumber === 'string' ? body.documentNumber : null,
        cashSessionId: body.cashSessionId != null ? Number(body.cashSessionId) : null,
        registerId: body.registerId != null ? Number(body.registerId) : null,
        totalAmount: Number(body.totalAmount),
        currency: typeof body.currency === 'string' ? body.currency : 'PEN',
        installments: Array.isArray(body.installments) ? body.installments : undefined,
        notes: typeof body.notes === 'string' ? body.notes : null,
      },
      getAuditActor(c),
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Cuenta por cobrar registrada', data }, 201);
  } catch (e) {
    return jsonError(c, e, 'Error al crear cuenta por cobrar');
  }
};

export const registerPayment = async (c: Context) => {
  try {
    const id = Number(c.req.param('id'));
    const body = await c.req.json();
    const data = await arService.registerPayment(
      id,
      {
        amount: Number(body.amount),
        paymentMethodId: body.paymentMethodId != null ? Number(body.paymentMethodId) : null,
        paymentMethod: typeof body.paymentMethod === 'string' ? body.paymentMethod : null,
        reference: typeof body.reference === 'string' ? body.reference : null,
        notes: typeof body.notes === 'string' ? body.notes : null,
        sessionId: body.sessionId != null ? Number(body.sessionId) : null,
        recordInCash: body.recordInCash !== false,
      },
      getAuditActor(c),
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Abono registrado', data }, 201);
  } catch (e) {
    return jsonError(c, e, 'Error al registrar abono');
  }
};

export const reversePayment = async (c: Context) => {
  try {
    const paymentId = Number(c.req.param('paymentId'));
    const body = await c.req.json();
    const data = await arService.reversePayment(
      paymentId,
      {
        reason: String(body.reason ?? ''),
        password: typeof body.password === 'string' ? body.password : undefined,
      },
      getAuditActor(c),
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Abono revertido', data });
  } catch (e) {
    return jsonError(c, e, 'Error al revertir abono');
  }
};

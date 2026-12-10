import type { Context } from 'hono';
import { getAuditActor, jsonError } from '@/utils/helpers';
import { correctCashSession, reopenCashSession } from '../../../services/admin/documents/cash-session-corrections.service';

const optionalNumber = (v: unknown) => (v === undefined || v === null || v === '' ? undefined : Number(v));

// PATCH /cash/sessions/:id/correction — fondo inicial y/o efectivo contado, con motivo
export const correctCashSessionController = async (c: Context) => {
  try {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return c.json({ success: false, message: 'ID inválido' }, 400);
    const body = await c.req.json();
    const data = await correctCashSession(id, {
      openingBalance: optionalNumber(body.openingBalance),
      openingBalanceForeign: optionalNumber(body.openingBalanceForeign),
      countedCash: optionalNumber(body.countedCash),
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    }, getAuditActor(c));
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Turno corregido', data });
  } catch (e) {
    return jsonError(c, e, 'Error al corregir el turno');
  }
};

// POST /cash/sessions/:id/reopen — reabre el último turno cerrado de la caja, con motivo
export const reopenCashSessionController = async (c: Context) => {
  try {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return c.json({ success: false, message: 'ID inválido' }, 400);
    const body = await c.req.json().catch(() => ({}));
    const data = await reopenCashSession(id, { reason: typeof body.reason === 'string' ? body.reason : undefined }, getAuditActor(c));
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Turno reabierto', data });
  } catch (e) {
    return jsonError(c, e, 'Error al reabrir el turno');
  }
};

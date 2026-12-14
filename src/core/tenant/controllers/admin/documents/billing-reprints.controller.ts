import type { Context } from 'hono';
import { safeMessage } from '@/utils/errors';
import * as billingReprintsService from '../../../services/admin/documents/billing-reprints.service';

export async function registerBillingReprintController(c: Context) {
  try {
    const id = parseInt(c.req.param('id') ?? '', 10);
    if (isNaN(id)) return c.json({ success: false, message: 'ID de comprobante inválido' }, 400);

    const payload = c.get('jwtPayload');
    const body = await c.req.json().catch(() => ({}));
    const data = await billingReprintsService.registerBillingDocumentReprint({
      billingDocumentId: id,
      channel: body?.channel === 'pdf' ? 'pdf' : 'thermal',
      reason: typeof body?.reason === 'string' ? body.reason : null,
      password: typeof body?.password === 'string' ? body.password : null,
      registerId: typeof body?.registerId === 'number' ? body.registerId : null,
      userId: payload?.userId,
      username: payload?.username,
    });

    return c.json({ success: true, data });
  } catch (error: any) {
    const status = error?.code === 'PASSWORD_REQUIRED' || error?.code === 'INVALID_PASSWORD' ? 403 : 400;
    return c.json(
      {
        success: false,
        code: error?.code ?? undefined,
        message: safeMessage(error, 'Error al registrar la reimpresión del comprobante'),
      },
      status,
    );
  }
}

export async function listBillingReprintsController(c: Context) {
  try {
    const branchIdQ = c.req.query('branchId');
    const docIdQ = c.req.query('billingDocumentId');
    const limitQ = c.req.query('limit');
    const data = await billingReprintsService.listBillingDocumentReprints({
      branchId: branchIdQ ? parseInt(branchIdQ, 10) : undefined,
      billingDocumentId: docIdQ ? parseInt(docIdQ, 10) : undefined,
      from: c.req.query('from') || undefined,
      to: c.req.query('to') || undefined,
      limit: limitQ ? parseInt(limitQ, 10) : undefined,
    });
    return c.json({ success: true, data });
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error al obtener historial de reimpresiones') }, 500);
  }
}

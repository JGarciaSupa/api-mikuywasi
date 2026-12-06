import type { Context } from 'hono';
import { logOrderPrebillPrint } from '../../../services/admin/documents/order-prebill.service';

export const logOrderPrebillPrintController = async (c: Context) => {
  try {
    const orderId = c.req.param('id');
    if (!orderId) {
      return c.json({ success: false, message: 'ID de pedido requerido' }, 400);
    }
    const payload = c.get('jwtPayload') as { userId?: number } | undefined;
    let body: { splitId?: number | null; printerId?: number | null } = {};
    try {
      body = await c.req.json();
    } catch {
      // Body opcional
    }

    const result = await logOrderPrebillPrint({
      orderId,
      splitId: body.splitId ?? null,
      printerId: body.printerId ?? null,
      printedById: payload?.userId ?? null,
    });

    return c.json({
      success: true,
      message: 'Impresión de pre-cuenta registrada',
      data: result,
    });
  } catch (error: any) {
    const status = error?.message === 'Pedido no encontrado' ? 404 : 400;
    return c.json({ success: false, message: error?.message || 'Error al registrar impresión de pre-cuenta' }, status);
  }
};

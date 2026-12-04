import type { Context } from 'hono';
import { safeMessage } from '@/utils/errors';
import { getAuditActor } from '@/utils/helpers';
import { hasPermissionLive } from '@/utils/permissions';
import * as reprintService from '../../../services/admin/documents/order-reprint.service';

function reprintError(c: Context, error: unknown, fallback: string) {
  if (error instanceof reprintService.ComandaReprintError) {
    return c.json({ success: false, message: error.message }, error.status);
  }
  return c.json({ success: false, message: safeMessage(error, fallback) }, 500);
}

// GET /orders/:id/reprint-preview?branchId=X
export async function getComandaReprintPreviewController(c: Context) {
  try {
    const orderId = c.req.param('id');
    if (!orderId) return c.json({ success: false, message: 'ID de pedido requerido' }, 400);

    const branchId = Number(c.req.query('branchId'));
    if (!Number.isInteger(branchId) || branchId <= 0) {
      return c.json({ success: false, message: 'branchId es requerido' }, 400);
    }

    const data = await reprintService.getComandaReprintPreview(orderId, branchId);
    return c.json({ success: true, data });
  } catch (error) {
    return reprintError(c, error, 'Error al cargar la vista previa de reimpresión');
  }
}

// POST /orders/:id/reprint-comanda
export async function requestComandaReprintController(c: Context) {
  try {
    const orderId = c.req.param('id');
    if (!orderId) return c.json({ success: false, message: 'ID de pedido requerido' }, 400);

    const body = c.req.valid('json' as never) as reprintService.RequestComandaReprintInput;
    const actor = getAuditActor(c);
    const hasBypassPermission = await hasPermissionLive(c, 'seguridad.reimprimir_comanda_sin_contrasena');

    const data = await reprintService.requestComandaReprint(orderId, body, {
      ...actor,
      hasBypassPermission,
    });
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Reimpresión autorizada', data });
  } catch (error) {
    return reprintError(c, error, 'Error al solicitar la reimpresión de la comanda');
  }
}

// POST /orders/:id/reprint-comanda/:logId/result
export async function reportComandaReprintResultController(c: Context) {
  try {
    const orderId = c.req.param('id');
    const logId = Number(c.req.param('logId'));
    if (!orderId || !Number.isInteger(logId) || logId <= 0) {
      return c.json({ success: false, message: 'Parámetros inválidos' }, 400);
    }

    const body = c.req.valid('json' as never) as { results: reprintService.ComandaReprintAreaResultInput[] };
    const data = await reprintService.reportComandaReprintResult(orderId, logId, body.results);
    return c.json({ success: true, message: 'Resultado de reimpresión registrado', data });
  } catch (error) {
    return reprintError(c, error, 'Error al registrar resultado de reimpresión');
  }
}

// POST /orders/:id/reprint-comanda/:logId/retry
export async function retryComandaReprintController(c: Context) {
  try {
    const orderId = c.req.param('id');
    const logId = Number(c.req.param('logId'));
    if (!orderId || !Number.isInteger(logId) || logId <= 0) {
      return c.json({ success: false, message: 'Parámetros inválidos' }, 400);
    }

    const body = c.req.valid('json' as never) as reprintService.RetryComandaReprintInput;
    const data = await reprintService.retryComandaReprint(orderId, logId, body);
    return c.json({ success: true, message: 'Reintento listo para imprimir', data });
  } catch (error) {
    return reprintError(c, error, 'Error al reintentar la reimpresión de la comanda');
  }
}

// GET /orders/:id/reprint-comanda/logs
export async function getComandaReprintLogsController(c: Context) {
  try {
    const orderId = c.req.param('id');
    if (!orderId) return c.json({ success: false, message: 'ID de pedido requerido' }, 400);

    const data = await reprintService.getComandaReprintLogs(orderId);
    return c.json({ success: true, data });
  } catch (error) {
    return reprintError(c, error, 'Error al obtener historial de reimpresiones');
  }
}

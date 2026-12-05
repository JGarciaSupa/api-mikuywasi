import type { Context } from 'hono';
import { safeMessage } from '@/utils/errors';
import {
  consultarComprobantePublico,
  descargarArchivoComprobantePublico,
  PublicConsultaError,
} from '../../services/client/public-billing.service';
import type {
  ConsultaComprobanteInput,
  DescargaComprobanteInput,
} from '../../validations/client/billing-consulta.validation';

export async function consultarComprobanteController(c: Context) {
  c.header('Cache-Control', 'no-store');
  try {
    const input = c.req.valid('json' as never) as ConsultaComprobanteInput;
    const data = await consultarComprobantePublico(input);
    return c.json({ success: true, data }, 200);
  } catch (error: unknown) {
    if (error instanceof PublicConsultaError) {
      return c.json({ success: false, message: error.message }, error.status as any);
    }
    return c.json(
      { success: false, message: safeMessage(error, 'Error al consultar el comprobante') },
      500,
    );
  }
}

export async function descargarArchivoComprobanteController(c: Context) {
  c.header('Cache-Control', 'no-store');
  try {
    const { token, format } = c.req.valid('json' as never) as DescargaComprobanteInput;
    const file = await descargarArchivoComprobantePublico(token, format);

    return new Response(new Uint8Array(file.buffer), {
      status: 200,
      headers: {
        'Content-Type': file.contentType,
        'Content-Disposition': `attachment; filename="${file.filename}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error: unknown) {
    if (error instanceof PublicConsultaError) {
      return c.json({ success: false, message: error.message }, error.status as any);
    }
    const status = typeof (error as any)?.status === 'number' ? (error as any).status : 500;
    return c.json(
      { success: false, message: safeMessage(error, 'No se pudo descargar el archivo del comprobante') },
      status as any,
    );
  }
}

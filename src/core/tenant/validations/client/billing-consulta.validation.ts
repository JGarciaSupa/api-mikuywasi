import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { validationHook } from '../hook';

const sequentialField = z
  .union([z.number(), z.string()])
  .transform((val) => {
    const raw = typeof val === 'number' ? String(Math.trunc(val)) : val.trim();
    if (!/^\d{1,8}$/.test(raw)) return NaN;
    return Number.parseInt(raw, 10);
  })
  .refine((n) => Number.isInteger(n) && n >= 1 && n <= 99_999_999, {
    message: 'El número del comprobante debe ser un entero entre 1 y 99999999',
  });

const totalField = z
  .union([z.number(), z.string()])
  .transform((val) => {
    const raw = typeof val === 'number' ? String(val) : val.trim().replace(',', '.');
    if (!/^\d+(\.\d{1,2})?$/.test(raw)) return NaN;
    return Number(raw);
  })
  .refine((n) => Number.isFinite(n) && n >= 0 && n <= 999_999_999.99, {
    message: 'El monto total debe ser un número válido con hasta 2 decimales',
  });

export const consultaComprobanteSchema = z.object({
  documentType: z.enum(['01', '03', '07'], {
    error: 'Tipo de comprobante inválido. Solo se consultan Factura (01), Boleta (03) o Nota de Crédito (07).',
  }),
  series: z
    .string({ error: 'La serie es requerida' })
    .trim()
    .toUpperCase()
    .regex(/^[FB][A-Z0-9]{3}$/, 'La serie electrónica debe tener 4 caracteres y empezar con F o B (ej. F001, B001)'),
  sequential: sequentialField,
  issueDate: z
    .string({ error: 'La fecha de emisión es requerida' })
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha de emisión debe tener formato AAAA-MM-DD'),
  total: totalField,
});

export type ConsultaComprobanteInput = z.infer<typeof consultaComprobanteSchema>;

export const descargaComprobanteSchema = z.object({
  token: z.string({ error: 'Token de descarga requerido' }).trim().min(20, 'Token de descarga inválido'),
  format: z.enum(['xml', 'cdr'], {
    error: 'Formato de descarga inválido. Use xml o cdr.',
  }),
});

export type DescargaComprobanteInput = z.infer<typeof descargaComprobanteSchema>;

export const validateConsultaComprobante = zValidator('json', consultaComprobanteSchema, validationHook);
export const validateDescargaComprobante = zValidator('json', descargaComprobanteSchema, validationHook);

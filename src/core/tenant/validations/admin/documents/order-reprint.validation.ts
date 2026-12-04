import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';

export const requestComandaReprintSchema = z.object({
  branchId: z.number({ error: 'branchId es requerido' }).int().positive('branchId inválido'),
  scope: z.enum(['full', 'areas', 'items']).default('items'),
  selections: z
    .array(
      z.object({
        stationId: z.number().int().positive().nullable(),
        itemIds: z.array(z.number().int().positive()).min(1, 'Cada selección debe incluir al menos un ítem'),
        targetPrinterId: z.number().int().positive().nullable().optional(),
      }),
    )
    .min(1, 'Debes seleccionar al menos una estación o ítem'),
  reasonId: z.number().int().positive().optional(),
  motivo: z.string().max(200, 'El motivo no puede exceder 200 caracteres').optional(),
  password: z.string().optional(),
  authCode: z.string().optional(),
});

export const reportComandaReprintResultSchema = z.object({
  results: z
    .array(
      z.object({
        stationId: z.number().int().positive().nullable(),
        itemIds: z.array(z.number().int().positive()).min(1),
        targetPrinterId: z.number().int().positive().nullable(),
        status: z.enum(['printed', 'failed']),
        errorMessage: z.string().max(500).nullable().optional(),
      }),
    )
    .min(1),
});

export const retryComandaReprintSchema = z.object({
  branchId: z.number({ error: 'branchId es requerido' }).int().positive('branchId inválido'),
  printerOverrides: z
    .array(
      z.object({
        stationId: z.number().int().positive().nullable(),
        targetPrinterId: z.number().int().positive().nullable(),
      }),
    )
    .optional(),
});

export const validateRequestComandaReprint = zValidator('json', requestComandaReprintSchema);
export const validateReportComandaReprintResult = zValidator('json', reportComandaReprintResultSchema);
export const validateRetryComandaReprint = zValidator('json', retryComandaReprintSchema);

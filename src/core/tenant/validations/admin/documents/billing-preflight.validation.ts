import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { validationHook } from '../../hook';

export const preflightBillingDocumentSchema = z.object({
  orderId: z.string().trim().min(1, 'El ID del pedido es requerido'),
  splitId: z.number().int().positive().nullable().optional(),
  documentType: z.enum(['factura', 'boleta', 'nota_de_venta']),
  buyerDocType: z.string().trim().max(20).nullable().optional(),
  buyerDocNumber: z.string().trim().max(20).nullable().optional(),
  buyerName: z.string().trim().max(200).nullable().optional(),
  buyerAddress: z.string().trim().max(300).nullable().optional(),
  buyerEmail: z.string().trim().max(150).nullable().optional(),
  paymentPending: z.boolean().optional(),
  paymentPendingNote: z.string().trim().max(200).nullable().optional(),
  paymentPendingCustomerId: z.number().int().positive().nullable().optional(),
});

export type PreflightBillingDocumentInput = z.infer<typeof preflightBillingDocumentSchema>;

export const validatePreflightBillingDocument = zValidator(
  'json',
  preflightBillingDocumentSchema,
  validationHook,
);

import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { validationHook } from '../../hook';

const optionalTrimmedString = (max: number, label: string) =>
  z
    .string()
    .trim()
    .max(max, `${label} no puede superar los ${max} caracteres`)
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional();

export const correctBillingDocumentSchema = z.object({
  buyerDocType: optionalTrimmedString(20, 'El tipo de documento'),
  buyerDocNumber: optionalTrimmedString(20, 'El número de documento'),
  buyerName: optionalTrimmedString(200, 'El nombre o razón social'),
  buyerAddress: optionalTrimmedString(300, 'La dirección'),
  buyerEmail: z
    .string()
    .trim()
    .max(150, 'El email no puede superar los 150 caracteres')
    .refine((v) => v === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), 'El email tiene un formato inválido')
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional(),
});

export type CorrectBillingDocumentInput = z.infer<typeof correctBillingDocumentSchema>;

export const validateCorrectBillingDocument = zValidator(
  'json',
  correctBillingDocumentSchema,
  validationHook,
);

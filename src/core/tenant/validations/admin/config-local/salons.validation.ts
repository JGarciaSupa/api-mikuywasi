import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';

const minConsumptionSchema = z
  .union([z.number(), z.string()])
  .transform((v) => (v === '' ? null : Number(v)))
  .refine((v) => v === null || (Number.isFinite(v) && v >= 0), 'El consumo mínimo debe ser mayor o igual a 0')
  .nullable()
  .optional();

export const createSalonSchema = z.object({
  name: z.string().min(1, 'El nombre es requerido').max(100, 'El nombre no puede exceder los 100 caracteres'),
  branchId: z.number({ error: 'La sucursal es requerida' }).int().positive('La sucursal es requerida'),
  minConsumption: minConsumptionSchema,
});

export const updateSalonSchema = z.object({
  name: z.string().min(1, 'El nombre es requerido').max(100, 'El nombre no puede exceder los 100 caracteres'),
  minConsumption: minConsumptionSchema,
});

export type CreateSalonInput = z.infer<typeof createSalonSchema>;
export type UpdateSalonInput = z.infer<typeof updateSalonSchema>;

export const validateCreateSalon = zValidator('json', createSalonSchema);
export const validateUpdateSalon = zValidator('json', updateSalonSchema);

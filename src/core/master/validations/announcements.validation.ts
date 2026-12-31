import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';
import { validationHook } from '@/core/tenant/validations/hook';

// Fecha ISO 8601 con zona (ej. "2027-01-01T00:00:00-05:00"); null = sin límite
const dateSchema = z.string().datetime({ offset: true, message: 'Fecha inválida (formato ISO con zona horaria)' }).nullable().optional();

const baseFields = {
  title: z.string().trim().min(1, 'El título es obligatorio').max(120, 'El título admite hasta 120 caracteres'),
  message: z.string().trim().min(1, 'El mensaje es obligatorio').max(1000, 'El mensaje admite hasta 1000 caracteres'),
  severity: z.enum(['info', 'warning', 'critical'], { error: 'Tipo inválido (info, warning o critical)' }),
  audience: z.enum(['all', 'selected'], { error: 'Destino inválido (all o selected)' }),
  tenantIds: z.array(z.number().int().positive()).max(500).optional(),
  startsAt: dateSchema,
  endsAt: dateSchema,
  isActive: z.boolean(),
};

// El fin debe ser posterior al inicio y "selected" necesita al menos un restaurante
function checkRules(
  data: { startsAt?: string | null; endsAt?: string | null; audience?: 'all' | 'selected'; tenantIds?: number[] },
  ctx: z.RefinementCtx,
) {
  if (data.startsAt && data.endsAt && new Date(data.endsAt) <= new Date(data.startsAt)) {
    ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'La fecha de fin debe ser posterior a la de inicio' });
  }
  if (data.audience === 'selected' && (!data.tenantIds || data.tenantIds.length === 0)) {
    ctx.addIssue({ code: 'custom', path: ['tenantIds'], message: 'Elige al menos un restaurante' });
  }
}

export const createAnnouncementSchema = z.object({
  ...baseFields,
  severity: baseFields.severity.default('info'),
  audience: baseFields.audience.default('all'),
  isActive: baseFields.isActive.default(true),
}).superRefine(checkRules);

export const updateAnnouncementSchema = z.object({
  title: baseFields.title.optional(),
  message: baseFields.message.optional(),
  severity: baseFields.severity.optional(),
  audience: baseFields.audience.optional(),
  tenantIds: baseFields.tenantIds,
  startsAt: baseFields.startsAt,
  endsAt: baseFields.endsAt,
  isActive: baseFields.isActive.optional(),
}).superRefine((data, ctx) => {
  // En una edición parcial solo se puede comparar lo que viene; el service valida el aviso completo
  if (data.startsAt && data.endsAt && new Date(data.endsAt) <= new Date(data.startsAt)) {
    ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'La fecha de fin debe ser posterior a la de inicio' });
  }
  if (data.audience === 'selected' && data.tenantIds !== undefined && data.tenantIds.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['tenantIds'], message: 'Elige al menos un restaurante' });
  }
});

export type CreateAnnouncementInput = z.infer<typeof createAnnouncementSchema>;
export type UpdateAnnouncementInput = z.infer<typeof updateAnnouncementSchema>;

export const validateCreateAnnouncement = zValidator('json', createAnnouncementSchema, validationHook);
export const validateUpdateAnnouncement = zValidator('json', updateAnnouncementSchema, validationHook);

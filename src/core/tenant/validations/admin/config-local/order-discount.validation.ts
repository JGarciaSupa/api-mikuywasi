import { z } from 'zod';
import { zValidator } from '@hono/zod-validator';

export const applyDiscountSchema = z.object({
  reasonId: z.number().int().positive('Selecciona un motivo de descuento'),
  // Cuenta dividida (by_item) sobre la que aplica este único descuento (opcional)
  splitId: z.number().int().positive('Cuenta inválida').optional(),
  // 1 o más productos sobre los que aplica el descuento; ausente/vacío = todo el pedido o cuenta (global)
  orderItemIds: z.array(z.number().int().positive()).max(500).optional(),
  // Solo para motivos en modo manual
  manualAmount: z.number().positive('El importe del descuento debe ser mayor a 0').max(9_999_999).optional(),
  // Contraseña de un supervisor (seguridad.autorizar_descuento); no la necesita quien puede aplicar descuentos sin ella
  password: z.string().max(255).optional(),
  // Código de 6 dígitos aprobado por WhatsApp (alternativa a la contraseña)
  authCode: z.string().max(10).optional(),
});

export type ApplyDiscountBody = z.infer<typeof applyDiscountSchema>;

export const validateApplyDiscount = zValidator('json', applyDiscountSchema, (result, c) => {
  if (!result.success) {
    return c.json({ success: false, message: result.error.issues[0]?.message ?? 'Datos de descuento inválidos' }, 400);
  }
});

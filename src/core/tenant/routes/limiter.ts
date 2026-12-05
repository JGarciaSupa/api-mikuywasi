import { getClientIp } from '@/utils/ip';
import { rateLimiter } from 'hono-rate-limiter';

export const adminLimiter = rateLimiter({
  windowMs: 60 * 1000,
  limit: 300,
  keyGenerator: (c) => getClientIp(c),
  message: {
    success: false,
    message: 'Demasiadas peticiones (Admin), intente de nuevo en 1 minuto'
  }
});

export const clientLimiter = rateLimiter({
  windowMs: 60 * 1000,
  limit: 500,
  keyGenerator: (c) => getClientIp(c),
  message: {
    success: false,
    message: 'Demasiadas peticiones, intente de nuevo en 1 minuto'
  }
});

// Rate limit estricto para el portal público de consulta de comprobantes electrónicos
export const publicConsultaLimiter = rateLimiter({
  windowMs: 60 * 1000,
  limit: 15,
  keyGenerator: (c) => `${getClientIp(c)}:${c.req.header('X-Tenant-Slug') ?? c.req.header('x-tenant-slug') ?? ''}`,
  message: {
    success: false,
    message: 'Demasiadas consultas seguidas. Intenta nuevamente en 1 minuto.'
  }
});

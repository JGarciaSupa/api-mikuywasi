import type { Context, Next } from 'hono';
import { verifyAccessToken, type JwtPayload } from '../../../utils/jwt';
import { hasPermissionLive } from '../../../utils/permissions';

// Extend Hono context variables
declare module 'hono' {
  interface ContextVariableMap {
    jwtPayload: JwtPayload;
  }
}

export async function authMiddleware(c: Context, next: Next) {
  const authHeader = c.req.header('Authorization');

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ status: false, message: 'Token no proporcionado' }, 401);
  }

  const token = authHeader.slice(7);

  try {
    const payload = await verifyAccessToken(token);
    c.set('jwtPayload', payload);
    await next();
  } catch {
    return c.json({ status: false, message: 'Token inválido o expirado' }, 401);
  }
}

export function roleMiddleware(roles: string[]) {
  return async (c: Context, next: Next) => {
    const payload = c.get('jwtPayload');
    if (!payload || !roles.includes(payload.role)) {
      return c.json({ status: false, message: 'No tienes permisos para realizar esta acción' }, 403);
    }
    await next();
  };
}

export function requirePermission(actionCode: string, subActionCode: string) {
  return async (c: Context, next: Next) => {
    const payload = c.get('jwtPayload');
    
    // Si es admin tiene acceso total
    if (payload?.role === 'rol_admin') {
      await next();
      return;
    }

    // Verificar si tiene el permiso específico en el token; si el token es anterior a un
    // cambio de rol/deploy, respaldar con permisos en vivo (cacheados 90s) antes de rechazar.
    const actionPerms = payload?.permissions?.[actionCode];
    if (!actionPerms || !actionPerms.includes(subActionCode)) {
      const allowedLive = await hasPermissionLive(c, subActionCode).catch(() => false);
      if (!allowedLive) {
        return c.json({ status: false, message: 'No tienes permisos para realizar esta acción' }, 403);
      }
    }
    
    await next();
  };
}

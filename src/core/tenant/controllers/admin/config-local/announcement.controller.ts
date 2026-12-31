import type { Context } from 'hono';
import { safeMessage } from '@/utils/errors';
import { getTenantId } from '@/utils/tenant-context';
import { getActiveAnnouncementsForTenant } from '@/core/master/services/announcements.service';

// Avisos de plataforma vigentes para el restaurante actual (franja superior del admin).
// El tenant sale del contexto de la petición, nunca del cliente.
export const getActiveAnnouncementsController = async (c: Context) => {
  try {
    const data = await getActiveAnnouncementsForTenant(getTenantId());
    return c.json({ success: true, data });
  } catch (error) {
    return c.json({ success: false, message: safeMessage(error, 'Error al obtener los avisos') }, 500);
  }
};

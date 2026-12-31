import type { Context } from 'hono';
import { safeMessage } from '@/utils/errors';
import { parseIdParam } from '@/utils/helpers';
import * as announcementsService from '../services/announcements.service';

export const getAllAnnouncementsController = async (c: Context) => {
  try {
    const result = await announcementsService.getAllAnnouncements();
    return c.json({ success: true, message: 'Avisos obtenidos con éxito', data: result });
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error al obtener los avisos'), data: null }, 500);
  }
};

export const createAnnouncementController = async (c: Context) => {
  try {
    const data = c.req.valid('json' as never);
    const result = await announcementsService.createAnnouncement(data);
    return c.json({ success: true, message: 'Aviso creado con éxito', data: result }, 201);
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error al crear el aviso'), data: null }, 400);
  }
};

export const updateAnnouncementController = async (c: Context) => {
  try {
    const id = parseIdParam(c);
    const data = c.req.valid('json' as never);
    const result = await announcementsService.updateAnnouncement(id, data);
    return c.json({ success: true, message: 'Aviso actualizado con éxito', data: result });
  } catch (error: any) {
    const status = error?.message?.includes('no encontrado') ? 404 : 400;
    return c.json({ success: false, message: safeMessage(error, 'Error al actualizar el aviso'), data: null }, status);
  }
};

export const deleteAnnouncementController = async (c: Context) => {
  try {
    const id = parseIdParam(c);
    await announcementsService.deleteAnnouncement(id);
    return c.json({ success: true, message: 'Aviso eliminado con éxito', data: null });
  } catch (error: any) {
    const status = error?.message?.includes('no encontrado') ? 404 : 400;
    return c.json({ success: false, message: safeMessage(error, 'Error al eliminar el aviso'), data: null }, status);
  }
};

import type { Context } from 'hono';
import { safeMessage, InUseError } from '@/utils/errors';
import { parseIdParam } from '@/utils/helpers';
import * as extrasService from '../../../services/admin/warehouse/extras.service';
import type { BulkAssignGroupByCategoryInput } from '../../../validations/admin/warehouse/extras.validation';

// ─── Grupos ──────────────────────────────────────────────────────────────────

export const listExtraGroups = async (c: Context) => {
  try {
    const brandId = parseInt(c.req.query('brandId') ?? '');
    if (!brandId) return c.json({ success: false, message: 'brandId es requerido' }, 400);
    const data = await extrasService.listExtraGroups(brandId);
    return c.json({ success: true, data });
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error interno del servidor') }, 500);
  }
};

export const getExtraGroup = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id'));
    const data = await extrasService.getExtraGroupById(id);
    if (!data) return c.json({ success: false, message: 'Grupo no encontrado' }, 404);
    return c.json({ success: true, data });
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error interno del servidor') }, 500);
  }
};

export const createExtraGroup = async (c: Context) => {
  try {
    const body = await c.req.json();
    if (!body.brandId) return c.json({ success: false, message: 'brandId es requerido' }, 400);
    const data = await extrasService.createExtraGroup(body);
    return c.json({ success: true, data }, 201);
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error interno del servidor') }, 400);
  }
};

export const updateExtraGroup = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id'));
    const body = await c.req.json();
    const data = await extrasService.updateExtraGroup(id, body);
    return c.json({ success: true, data });
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error interno del servidor') }, 400);
  }
};

export const deleteExtraGroup = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id'));
    const result = await extrasService.deleteExtraGroup(id, c.req.query('force') === 'true');
    if (!result) return c.json({ success: false, message: 'Grupo no encontrado' }, 404);
    return c.json({
      success: true,
      data: result,
      message: result.archived ? 'Grupo archivado: tenía ventas, quedó inactivo y sin productos vinculados' : 'Grupo eliminado',
    });
  } catch (error: any) {
    if (error instanceof InUseError) {
      return c.json({ success: false, requiresConfirmation: true, references: error.references, message: error.message }, 409);
    }
    return c.json({ success: false, message: safeMessage(error, 'No se pudo eliminar el grupo') }, 400);
  }
};

// ─── Extras individuales ─────────────────────────────────────────────────────

export const createExtra = async (c: Context) => {
  try {
    const groupId = parseInt(c.req.param('groupId'));
    const body = await c.req.json();
    const data = await extrasService.createExtra({ ...body, groupId });
    return c.json({ success: true, data }, 201);
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error interno del servidor') }, 400);
  }
};

export const updateExtra = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id'));
    const body = await c.req.json();
    const data = await extrasService.updateExtra(id, body);
    return c.json({ success: true, data });
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error interno del servidor') }, 400);
  }
};

export const deleteExtra = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id'));
    const result = await extrasService.deleteExtra(id, c.req.query('force') === 'true');
    if (!result) return c.json({ success: false, message: 'Opción no encontrada' }, 404);
    return c.json({
      success: true,
      data: result,
      message: result.archived ? 'Opción desactivada: tenía ventas' : 'Opción eliminada',
    });
  } catch (error: any) {
    if (error instanceof InUseError) {
      return c.json({ success: false, requiresConfirmation: true, references: error.references, message: error.message }, 409);
    }
    return c.json({ success: false, message: safeMessage(error, 'No se pudo eliminar la opción') }, 400);
  }
};

// ─── Asignación a productos ──────────────────────────────────────────────────

export const getProductExtraGroups = async (c: Context) => {
  try {
    const productId = parseInt(c.req.param('id'));
    const data = await extrasService.getExtrasForProduct(productId);
    return c.json({ success: true, data });
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error interno del servidor') }, 500);
  }
};

export const assignGroupToProduct = async (c: Context) => {
  try {
    const productId = parseInt(c.req.param('id'));
    const { groupId, extraIds, minSelections, maxSelections, includedQty } = await c.req.json();
    if (minSelections != null && maxSelections != null && Number(minSelections) > Number(maxSelections)) {
      return c.json({ success: false, message: 'El mínimo no puede ser mayor que el máximo' }, 400);
    }
    await extrasService.assignGroupToProduct(productId, groupId, extraIds ?? null, { minSelections, maxSelections, includedQty: includedQty == null ? undefined : Math.max(0, Math.trunc(Number(includedQty)) || 0) });
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error interno del servidor') }, 400);
  }
};

export const unassignGroupFromProduct = async (c: Context) => {
  try {
    const productId = parseInt(c.req.param('id'));
    const groupId = parseInt(c.req.param('groupId'));
    await extrasService.unassignGroupFromProduct(productId, groupId);
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error interno del servidor') }, 400);
  }
};

// ─── Productos vinculados a un grupo (vista inversa, desde el propio grupo) ──

export const getGroupProducts = async (c: Context) => {
  try {
    const groupId = parseInt(c.req.param('id'));
    const data = await extrasService.getProductsForGroup(groupId);
    return c.json({ success: true, data });
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error interno del servidor') }, 500);
  }
};

// ─── Vínculo masivo por categoría / subcategoría ─────────────────────────────

export const bulkAssignGroupByCategory = async (c: Context) => {
  try {
    const groupId = parseIdParam(c);
    const body = c.req.valid('json' as never) as BulkAssignGroupByCategoryInput;
    const data = await extrasService.bulkAssignGroupByCategory(groupId, body);
    return c.json({ success: true, data });
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error interno del servidor') }, 400);
  }
};

export const getCategoryLinks = async (c: Context) => {
  try {
    const groupId = parseIdParam(c);
    const data = await extrasService.listCategoryLinks(groupId);
    return c.json({ success: true, data });
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error interno del servidor') }, 500);
  }
};

export const removeCategoryLink = async (c: Context) => {
  try {
    const groupId = parseIdParam(c);
    const categoryId = parseIdParam(c, 'categoryId');
    await extrasService.removeCategoryLink(groupId, categoryId);
    return c.json({ success: true });
  } catch (error: any) {
    return c.json({ success: false, message: safeMessage(error, 'Error interno del servidor') }, 400);
  }
};

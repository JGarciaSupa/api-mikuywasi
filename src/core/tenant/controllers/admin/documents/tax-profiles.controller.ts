import type { Context } from 'hono';
import * as taxProfilesService from '../../../services/admin/documents/tax-profiles.service';
import { BusinessRuleError, jsonError } from '@/utils/helpers';

// Sin validación de permisos por ahora (a definir más adelante).

export const searchTaxProfilesController = async (c: Context) => {
  try {
    const search = c.req.query('search');
    const data = await taxProfilesService.searchTaxProfiles(search);
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al buscar perfiles fiscales');
  }
};

// Búsqueda exacta por documento (para el flujo "local → SUNAT → guarda" del cobro).
export const findTaxProfileController = async (c: Context) => {
  try {
    const documentType = c.req.query('documentType');
    const documentNumber = c.req.query('documentNumber');
    if (!documentType || !documentNumber) {
      return c.json({ success: false, message: 'Se requiere documentType y documentNumber' }, 400);
    }
    const data = await taxProfilesService.findTaxProfile(documentType, documentNumber);
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al buscar el perfil fiscal');
  }
};

// Busca por documento; reutiliza si existe, crea si no.
export const resolveTaxProfileController = async (c: Context) => {
  try {
    const body = await c.req.json();
    const data = await taxProfilesService.resolveOrCreateTaxProfile(body);
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al resolver perfil fiscal');
  }
};

// Edición manual (razón social, dirección, correo, teléfono); el documento no se cambia.
export const updateTaxProfileController = async (c: Context) => {
  try {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return c.json({ success: false, message: 'ID inválido' }, 400);
    const body = await c.req.json();
    const str = (v: unknown, max: number) => {
      if (v === undefined) return undefined;
      if (v === null) return null;
      if (typeof v !== 'string') throw new BusinessRuleError('Datos inválidos');
      if (v.trim().length > max) throw new BusinessRuleError(`Máximo ${max} caracteres`);
      return v;
    };
    const email = str(body.email, 150);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return c.json({ success: false, message: 'Correo inválido' }, 400);
    }
    const data = await taxProfilesService.updateTaxProfile(id, {
      legalName: str(body.legalName, 200),
      taxAddress: str(body.taxAddress, 500),
      email,
      phone: str(body.phone, 30),
    });
    return c.json({ success: true, data, message: 'Cliente actualizado' });
  } catch (e) {
    return jsonError(c, e, 'Error al actualizar el perfil fiscal');
  }
};

export const deleteTaxProfileController = async (c: Context) => {
  try {
    const id = Number(c.req.param('id'));
    await taxProfilesService.deleteTaxProfile(id);
    return c.json({ success: true });
  } catch (e) {
    return jsonError(c, e, 'Error al eliminar perfil fiscal');
  }
};

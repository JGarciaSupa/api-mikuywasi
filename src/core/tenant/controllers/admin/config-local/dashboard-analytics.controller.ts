import type { Context } from 'hono';
import {
  getExecutiveDashboard,
  getOperationalDashboard,
  getKdsDashboard,
} from '../../../services/admin/config-local/dashboard-analytics.service';
import { parseAnalyticsFilters, resolveAllowedBranchIds, resolveTz } from '../../../services/admin/reports/shared';

export const getExecutiveDashboardController = async (c: Context) => {
  try {
    const filters = await parseAnalyticsFilters(c);
    const data = await getExecutiveDashboard(filters);
    return c.json({ success: true, data });
  } catch (error: any) {
    return c.json({ success: false, message: error?.message || 'Error al cargar el tablero ejecutivo' }, 400);
  }
};

export const getOperationalDashboardController = async (c: Context) => {
  try {
    const branchIdParam = c.req.query('branchId');
    const requested = branchIdParam ? [Number(branchIdParam)] : undefined;
    const allowed = await resolveAllowedBranchIds(c, requested);
    if (allowed.length === 0) {
      return c.json({ success: false, message: 'No se encontró una sucursal activa asignada' }, 400);
    }
    const tz = resolveTz(c.req.query('timezone'));
    const data = await getOperationalDashboard(allowed[0], tz);
    return c.json({ success: true, data });
  } catch (error: any) {
    return c.json({ success: false, message: error?.message || 'Error al cargar el tablero operativo' }, 400);
  }
};

export const getKdsDashboardController = async (c: Context) => {
  try {
    const branchIdParam = c.req.query('branchId');
    const requested = branchIdParam ? [Number(branchIdParam)] : undefined;
    const allowed = await resolveAllowedBranchIds(c, requested);
    if (allowed.length === 0) {
      return c.json({ success: false, message: 'No se encontró una sucursal activa asignada' }, 400);
    }
    const data = await getKdsDashboard(allowed[0]);
    return c.json({ success: true, data });
  } catch (error: any) {
    return c.json({ success: false, message: error?.message || 'Error al cargar el tablero KDS' }, 400);
  }
};

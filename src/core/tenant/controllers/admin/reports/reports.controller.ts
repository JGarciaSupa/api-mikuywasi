import type { Context } from 'hono';
import { parseAnalyticsFilters } from '../../../services/admin/reports/shared';
import {
  getConsolidatedChannelPaymentReport,
  getAccountsReceivableReport,
  getWaiterProductivityReport,
} from '../../../services/admin/reports/sales-analytics.service';
import {
  getAbcPaloteoReport,
  getMenuEngineeringReport,
  getKitchenStationTimesReport,
} from '../../../services/admin/reports/products-analytics.service';
import {
  getVoidsAuditReport,
  getCourtesiesDiscountsReport,
  getPrebillReprintsReport,
  getCashAnomaliesReport,
} from '../../../services/admin/reports/audit-analytics.service';

const runReport = <T>(loader: (filters: Awaited<ReturnType<typeof parseAnalyticsFilters>>) => Promise<T>, errorMsg: string) =>
  async (c: Context) => {
    try {
      const filters = await parseAnalyticsFilters(c);
      const data = await loader(filters);
      return c.json({ success: true, data });
    } catch (error: any) {
      return c.json({ success: false, message: error?.message || errorMsg }, 400);
    }
  };

export const getConsolidatedChannelPaymentController = runReport(
  getConsolidatedChannelPaymentReport,
  'Error al generar consolidado por canal y forma de pago',
);

export const getAccountsReceivableController = runReport(
  getAccountsReceivableReport,
  'Error al generar reporte de cuentas por cobrar',
);

export const getWaiterProductivityController = runReport(
  getWaiterProductivityReport,
  'Error al generar reporte de productividad de mozos',
);

export const getAbcPaloteoController = runReport(
  getAbcPaloteoReport,
  'Error al generar paloteo valorizado ABC',
);

export const getMenuEngineeringController = runReport(
  getMenuEngineeringReport,
  'Error al generar reporte de ingeniería de menú',
);

export const getKitchenStationTimesController = runReport(
  getKitchenStationTimesReport,
  'Error al generar tiempos de atención por estación',
);

export const getVoidsAuditController = runReport(
  getVoidsAuditReport,
  'Error al generar auditoría de anulaciones',
);

export const getCourtesiesDiscountsController = runReport(
  getCourtesiesDiscountsReport,
  'Error al generar reporte de cortesías, descuentos y consumo personal',
);

export const getPrebillReprintsController = runReport(
  getPrebillReprintsReport,
  'Error al generar auditoría de reimpresiones de pre-cuenta',
);

export const getCashAnomaliesController = runReport(
  getCashAnomaliesReport,
  'Error al generar auditoría de anomalías de caja',
);

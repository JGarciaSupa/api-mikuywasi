import { BusinessRuleError } from '@/utils/helpers';
import { and, eq, inArray } from 'drizzle-orm';
import { items, measurementUnits } from '../../../../../../db/tenant/schema';
import type { TenantDb } from '../../../../../../utils/tenant-context';

/**
 * Unidades que no admiten fracciones (`measurement_units.must_be_whole`, como "UOM must be whole
 * number" de ERPNext): rechaza 1.5 botellas o 2.3 unidades en compras, órdenes, requerimientos,
 * traslados y salidas.
 */
export async function assertWholeQuantities(db: TenantDb, lines: { itemId: number; qty: number | string }[]) {
  const fractional = lines.filter((l) => !Number.isInteger(Math.round(Number(l.qty) * 1000) / 1000));
  if (!fractional.length) return;
  const rows = await db
    .select({ id: items.id, name: items.shortDescription, unit: measurementUnits.code })
    .from(items)
    .innerJoin(measurementUnits, eq(items.ledgerUnitId, measurementUnits.id))
    .where(and(inArray(items.id, fractional.map((l) => l.itemId)), eq(measurementUnits.mustBeWhole, true)));
  if (rows.length) {
    const r = rows[0];
    throw new BusinessRuleError(`"${r.name}" se maneja en ${r.unit} y no admite decimales: usa una cantidad entera`);
  }
}

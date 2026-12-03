import { toNum } from './numbers';

/**
 * Unidad de receta → unidad de kardex. ÚNICA regla de conversión del almacén (recetas, costo de
 * receta, descarga por venta y validación de stock antes de vender).
 *
 * `conversionFactor` = unidades de costo/receta que caben en una unidad de kardex
 * (kardex kg, receta g → 1000). Si la línea ya viene en la unidad de kardex, no se convierte.
 */
export interface ConvertibleItem {
  conversionFactor: string | number | null;
  costUnitId: number | null;
  ledgerUnitId: number | null;
  ledgerUnit?: string | null;
}

export function toLedgerQty(item: ConvertibleItem | null | undefined, qty: number, unit?: string | null): number {
  if (!item) return qty;
  const factor = toNum(item.conversionFactor);
  const differentUnits = factor > 0 && item.costUnitId != null && item.ledgerUnitId !== item.costUnitId;
  if (!differentUnits) return qty;
  if (unit && item.ledgerUnit && unit.trim().toLowerCase() === item.ledgerUnit.trim().toLowerCase()) return qty;
  return qty / factor;
}

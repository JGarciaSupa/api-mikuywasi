import { and, eq, inArray } from 'drizzle-orm';
import { productExtraGroupAssignments, productExtraGroups, productExtras } from '../../../../db/tenant/schema';
import { getTenantDb } from '../../../../utils/tenant-context';

/**
 * Precio de los extras de una línea de pedido (único cálculo para POS, mozo y tienda).
 *
 * - Los extras se eligen POR UNIDAD del producto (`qty` = unidades de esa opción en un helado) y
 *   se cobran por cada unidad pedida: 2 PicaHelado con 3 sabores de S/ 3 = 2 × 9.
 * - "Gratis N" (`product_extra_group_assignments.included_qty`): en cada unidad del producto, las
 *   primeras N unidades del grupo no se cobran (si los precios difieren, las más baratas). Solo
 *   cuentan las opciones con `counts_as_included` (ej. solo la Vainilla es gratis; el resto se cobra).
 * - Con `validate`, exige el mínimo/máximo efectivo de cada grupo asignado al producto (mismas
 *   reglas que muestra el POS). La tienda pública no valida, para no romper pedidos ya integrados.
 */

/** Selección de extras que no cumple el mínimo/máximo del producto (el controller responde 422) */
export class ExtrasRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtrasRuleError';
  }
}

export interface ExtraSelection {
  extraId: number;
  qty: number;
}

export interface PricedExtra {
  extraId: number;
  qty: number;          // por unidad del producto
  freeQty: number;      // de esas, cuántas entraron gratis (por unidad del producto)
  unitPrice: string;    // precio de catálogo de la opción
  totalPrice: string;   // lo cobrado en la línea (descuenta las gratis, × cantidad del producto)
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export async function priceOrderItemExtras(
  db: ReturnType<typeof getTenantDb>,
  product: { id: number; name: string },
  quantity: number,
  rawSelections: ExtraSelection[] | null | undefined,
  options: { validate?: boolean } = {},
): Promise<{ rows: PricedExtra[]; total: number }> {
  const selections = (rawSelections ?? [])
    .map((s) => ({ extraId: Number(s.extraId), qty: Math.max(1, Math.round(Number(s.qty) || 1)) }))
    .filter((s) => Number.isFinite(s.extraId) && s.extraId > 0);

  const extraIds = [...new Set(selections.map((s) => s.extraId))];
  const extras = extraIds.length
    ? await db.select().from(productExtras).where(inArray(productExtras.id, extraIds))
    : [];
  const extraMap = new Map(extras.map((e) => [e.id, e]));

  const assignments = await db
    .select({
      groupId: productExtraGroupAssignments.groupId,
      minSelections: productExtraGroupAssignments.minSelections,
      maxSelections: productExtraGroupAssignments.maxSelections,
      includedQty: productExtraGroupAssignments.includedQty,
    })
    .from(productExtraGroupAssignments)
    .where(eq(productExtraGroupAssignments.productId, product.id));
  const assignmentByGroup = new Map(assignments.map((a) => [a.groupId, a]));

  // Unidades por grupo (en el orden elegido) para repartir las gratis
  const valid = selections.filter((s) => extraMap.has(s.extraId));
  const chargedUnits = new Map<number, number>(valid.map((s) => [s.extraId, s.qty]));
  const byGroup = new Map<number, typeof valid>();
  for (const s of valid) {
    const groupId = extraMap.get(s.extraId)!.groupId;
    byGroup.set(groupId, [...(byGroup.get(groupId) ?? []), s]);
  }
  for (const [groupId, sels] of byGroup) {
    let free = Math.max(0, assignmentByGroup.get(groupId)?.includedQty ?? 0);
    if (!free) continue;
    // Solo las opciones marcadas "Entra en lo gratis" consumen las unidades gratis
    const eligible = sels.filter((x) => extraMap.get(x.extraId)!.countsAsIncluded !== false);
    const cheapestFirst = [...eligible].sort((a, b) => Number(extraMap.get(a.extraId)!.price) - Number(extraMap.get(b.extraId)!.price));
    for (const s of cheapestFirst) {
      if (!free) break;
      const take = Math.min(free, chargedUnits.get(s.extraId) ?? 0);
      chargedUnits.set(s.extraId, (chargedUnits.get(s.extraId) ?? 0) - take);
      free -= take;
    }
  }

  if (options.validate && assignments.length) {
    const groups = await db
      .select()
      .from(productExtraGroups)
      .where(and(inArray(productExtraGroups.id, assignments.map((a) => a.groupId)), eq(productExtraGroups.isActive, true)));
    // Como el POS: un grupo sin opciones activas no se exige
    const activeExtras = await db
      .select({ groupId: productExtras.groupId })
      .from(productExtras)
      .where(and(inArray(productExtras.groupId, groups.map((g) => g.id)), eq(productExtras.isActive, true)));
    const groupsWithOptions = new Set(activeExtras.map((e) => e.groupId));
    for (const g of groups) {
      if (!groupsWithOptions.has(g.id)) continue;
      const a = assignmentByGroup.get(g.id);
      const min = a?.minSelections ?? (g.isRequired ? 1 : 0);
      const max = a?.maxSelections ?? g.maxSelections ?? (g.isMultiple ? null : 1);
      const sels = byGroup.get(g.id) ?? [];
      const count = g.allowRepeat ? sels.reduce((acc, s) => acc + s.qty, 0) : sels.length;
      const unit = g.allowRepeat ? 'unidad(es)' : 'opción(es)';
      if (count < min) {
        throw new ExtrasRuleError(`"${product.name}": elige al menos ${min} ${unit} de "${g.name}" (llevas ${count})`);
      }
      if (max != null && count > max) {
        throw new ExtrasRuleError(`"${product.name}": máximo ${max} ${unit} de "${g.name}" (llevas ${count})`);
      }
    }
  }

  const rows: PricedExtra[] = valid.map((s) => {
    const price = Number(extraMap.get(s.extraId)!.price) || 0;
    return {
      extraId: s.extraId,
      qty: s.qty,
      freeQty: s.qty - (chargedUnits.get(s.extraId) ?? 0),
      unitPrice: price.toFixed(2),
      totalPrice: round2(price * (chargedUnits.get(s.extraId) ?? 0) * quantity).toFixed(2),
    };
  });
  return { rows, total: round2(rows.reduce((acc, r) => acc + Number(r.totalPrice), 0)) };
}

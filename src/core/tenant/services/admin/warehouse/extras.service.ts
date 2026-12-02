import { eq, and, asc, inArray, or, isNull, countDistinct, sql } from 'drizzle-orm';
import {
  productExtraGroups,
  productExtraGroupAssignments,
  productExtraGroupCategoryLinks,
  productExtras,
  orderItemExtras,
  orderItems,
  items,
  recipes,
  recipeLines,
  products,
  categories,
  branches,
} from '../../../../../db/tenant/schema';
import { getTenantDb, type TenantDb } from '../../../../../utils/tenant-context';
import { InUseError } from '@/utils/errors';
import { toNum, roundQty, roundMoney } from './shared/numbers';
import { fetchItemWithUnits } from './shared/item-select';

// ─── Grupos ─────────────────────────────────────────────────────────────────

export async function listExtraGroups(brandId: number) {
  const db = getTenantDb();
  const groups = await db
    .select()
    .from(productExtraGroups)
    .where(eq(productExtraGroups.brandId, brandId))
    .orderBy(asc(productExtraGroups.name));

  const groupIds = groups.map((g) => g.id);
  const extras = groupIds.length
    ? await db
        .select()
        .from(productExtras)
        .where(inArray(productExtras.groupId, groupIds))
        .orderBy(asc(productExtras.sortOrder), asc(productExtras.name))
    : [];

  return groups.map((g) => ({
    ...g,
    extras: extras.filter((e) => e.groupId === g.id),
  }));
}

export async function getExtraGroupById(id: number) {
  const db = getTenantDb();
  const [group] = await db.select().from(productExtraGroups).where(eq(productExtraGroups.id, id));
  if (!group) return null;
  const extras = await db
    .select()
    .from(productExtras)
    .where(eq(productExtras.groupId, id))
    .orderBy(asc(productExtras.sortOrder));
  return { ...group, extras };
}

export async function createExtraGroup(data: {
  brandId: number;
  name: string;
  description?: string;
  isMultiple?: boolean;
  maxSelections?: number | null;
  isRequired?: boolean;
  allowRepeat?: boolean;
}) {
  const db = getTenantDb();
  const [row] = await db.insert(productExtraGroups).values({
    brandId: data.brandId,
    name: data.name,
    description: data.description,
    isMultiple: data.isMultiple ?? true,
    maxSelections: data.maxSelections ?? null,
    isRequired: data.isRequired ?? false,
    allowRepeat: data.allowRepeat ?? false,
  }).returning();
  return row;
}

export async function updateExtraGroup(id: number, data: Partial<{
  name: string;
  description: string;
  isMultiple: boolean;
  maxSelections: number | null;
  isRequired: boolean;
  allowRepeat: boolean;
  isActive: boolean;
}>) {
  const db = getTenantDb();
  const [row] = await db
    .update(productExtraGroups)
    .set(data)
    .where(eq(productExtraGroups.id, id))
    .returning();
  return row;
}

// Pedidos que usaron alguna opción de estos extras. order_item_extras referencia product_extras
// sin cascada (es el historial de la venta): un extra vendido no se puede borrar.
async function countOrdersUsingExtras(db: TenantDb, where: ReturnType<typeof eq>) {
  const [row] = await db
    .select({ orders: countDistinct(orderItems.orderId) })
    .from(orderItemExtras)
    .innerJoin(productExtras, eq(productExtras.id, orderItemExtras.extraId))
    .innerJoin(orderItems, eq(orderItems.id, orderItemExtras.orderItemId))
    .where(where);
  return Number(row?.orders ?? 0);
}

/**
 * Borra el grupo. Si alguna de sus opciones ya se vendió, no se puede borrar sin perder el
 * historial: sin `force` lanza InUseError; con `force` lo ARCHIVA (inactivo, sin productos ni
 * categorías vinculadas), y los pedidos antiguos siguen mostrando sus opciones.
 */
export async function deleteExtraGroup(id: number, force = false): Promise<{ archived: boolean } | null> {
  const db = getTenantDb();
  const [group] = await db.select({ id: productExtraGroups.id, name: productExtraGroups.name }).from(productExtraGroups).where(eq(productExtraGroups.id, id));
  if (!group) return null;

  const used = await countOrdersUsingExtras(db, eq(productExtras.groupId, id));
  if (used === 0) {
    await db.delete(productExtraGroups).where(eq(productExtraGroups.id, id));
    return { archived: false };
  }
  if (!force) {
    throw new InUseError(
      `"${group.name}" tiene opciones usadas en ${used} pedido(s). No se puede borrar sin perder ese historial: se archivará (queda inactivo y se quita de todos los productos y categorías). ¿Deseas archivarlo?`,
      used,
    );
  }
  await db.transaction(async (tx) => {
    await tx.update(productExtraGroups).set({ isActive: false }).where(eq(productExtraGroups.id, id));
    await tx.delete(productExtraGroupAssignments).where(eq(productExtraGroupAssignments.groupId, id));
    await tx.delete(productExtraGroupCategoryLinks).where(eq(productExtraGroupCategoryLinks.groupId, id));
  });
  return { archived: true };
}

// ─── Extras individuales ─────────────────────────────────────────────────────

export async function createExtra(data: {
  groupId: number;
  name: string;
  price: number;
  sourceType: 'item' | 'recipe' | 'none';
  itemId?: number | null;
  itemQty?: number;
  recipeId?: number | null;
  sortOrder?: number;
  countsAsIncluded?: boolean;
}) {
  const db = getTenantDb();

  if (data.sourceType === 'item' && !data.itemId) {
    throw new Error('Se requiere itemId cuando sourceType es "item"');
  }
  if (data.sourceType === 'recipe' && !data.recipeId) {
    throw new Error('Se requiere recipeId cuando sourceType es "recipe"');
  }

  const [row] = await db.insert(productExtras).values({
    groupId: data.groupId,
    name: data.name,
    price: String(data.price),
    sourceType: data.sourceType,
    itemId: data.itemId ?? null,
    itemQty: String(data.itemQty ?? 1),
    recipeId: data.recipeId ?? null,
    sortOrder: data.sortOrder ?? 0,
    countsAsIncluded: data.countsAsIncluded ?? true,
  }).returning();
  return row;
}

export async function updateExtra(id: number, data: Partial<{
  name: string;
  price: number;
  sourceType: 'item' | 'recipe' | 'none';
  itemId: number | null;
  itemQty: number;
  recipeId: number | null;
  sortOrder: number;
  isActive: boolean;
  countsAsIncluded: boolean;
}>) {
  const db = getTenantDb();
  const payload: Record<string, unknown> = { ...data };
  if (data.price !== undefined) payload.price = String(data.price);
  if (data.itemQty !== undefined) payload.itemQty = String(data.itemQty);
  const [row] = await db
    .update(productExtras)
    .set(payload)
    .where(eq(productExtras.id, id))
    .returning();
  return row;
}

/** Igual que el grupo: una opción ya vendida no se borra; con `force` se desactiva. */
export async function deleteExtra(id: number, force = false): Promise<{ archived: boolean } | null> {
  const db = getTenantDb();
  const [extra] = await db.select({ id: productExtras.id, name: productExtras.name }).from(productExtras).where(eq(productExtras.id, id));
  if (!extra) return null;

  const used = await countOrdersUsingExtras(db, eq(productExtras.id, id));
  if (used === 0) {
    await db.delete(productExtras).where(eq(productExtras.id, id));
    return { archived: false };
  }
  if (!force) {
    throw new InUseError(
      `"${extra.name}" se usó en ${used} pedido(s). No se puede borrar sin perder ese historial: se desactivará y dejará de ofrecerse. ¿Deseas desactivarla?`,
      used,
    );
  }
  await db.update(productExtras).set({ isActive: false }).where(eq(productExtras.id, id));
  return { archived: true };
}

// ─── Asignación de grupos a productos ───────────────────────────────────────

export async function getExtrasForProduct(productId: number) {
  const db = getTenantDb();

  const assignments = await db
    .select({
      groupId: productExtraGroupAssignments.groupId,
      extraIds: productExtraGroupAssignments.extraIds,
      minSelections: productExtraGroupAssignments.minSelections,
      maxSelections: productExtraGroupAssignments.maxSelections,
      includedQty: productExtraGroupAssignments.includedQty,
    })
    .from(productExtraGroupAssignments)
    .where(eq(productExtraGroupAssignments.productId, productId));

  if (!assignments.length) return [];

  const groupIds = assignments.map((a) => a.groupId);
  const extraIdsByGroup = new Map(assignments.map((a) => [a.groupId, a.extraIds]));
  const rulesByGroup = new Map(assignments.map((a) => [a.groupId, a]));

  const groups = await db
    .select()
    .from(productExtraGroups)
    .where(and(inArray(productExtraGroups.id, groupIds), eq(productExtraGroups.isActive, true)))
    .orderBy(asc(productExtraGroups.name));

  const extras = await db
    .select()
    .from(productExtras)
    .where(and(inArray(productExtras.groupId, groupIds), eq(productExtras.isActive, true)))
    .orderBy(asc(productExtras.sortOrder), asc(productExtras.name));

  return groups.map((g) => {
    const allowedIds = extraIdsByGroup.get(g.id);
    const groupExtras = extras.filter((e) => e.groupId === g.id);
    // Reglas efectivas para este producto: las de la asignación o, si no tiene, las del grupo
    const rules = rulesByGroup.get(g.id);
    const maxSelections = rules?.maxSelections ?? g.maxSelections ?? null;
    const minSelections = rules?.minSelections ?? (g.isRequired ? 1 : 0);
    return {
      ...g,
      maxSelections,
      minSelections,
      isRequired: minSelections > 0,
      includedQty: rules?.includedQty ?? 0,
      extras: allowedIds ? groupExtras.filter((e) => allowedIds.includes(e.id)) : groupExtras,
    };
  });
}

/** Lista los productos que tienen asignado un grupo de extras, para vincular/desvincular desde el propio grupo. */
export async function getProductsForGroup(groupId: number) {
  const db = getTenantDb();

  const rows = await db
    .select({
      id: products.id,
      name: products.name,
      isActive: products.isActive,
      extraIds: productExtraGroupAssignments.extraIds,
      minSelections: productExtraGroupAssignments.minSelections,
      maxSelections: productExtraGroupAssignments.maxSelections,
      includedQty: productExtraGroupAssignments.includedQty,
    })
    .from(productExtraGroupAssignments)
    .innerJoin(products, eq(productExtraGroupAssignments.productId, products.id))
    .where(eq(productExtraGroupAssignments.groupId, groupId))
    .orderBy(asc(products.name));

  return rows;
}

/** Resuelve la marca (brandId) a la que pertenece un producto vía category → branch → brand. */
export async function getBrandIdForProduct(productId: number): Promise<number | null> {
  const db = getTenantDb();
  const [row] = await db
    .select({ brandId: branches.brandId })
    .from(products)
    .innerJoin(categories, eq(products.categoryId, categories.id))
    .innerJoin(branches, eq(categories.branchId, branches.id))
    .where(eq(products.id, productId));
  return row?.brandId ?? null;
}

/**
 * Asigna un grupo de extras a un producto (o actualiza la asignación existente).
 * extraIds = undefined/null → el producto ofrece todos los extras del grupo.
 * extraIds = [..]           → el producto solo ofrece esos extras puntuales del grupo.
 */
export async function assignGroupToProduct(
  productId: number,
  groupId: number,
  extraIds?: number[] | null,
  // undefined = no cambiar; null = usar las del grupo
  rules?: { minSelections?: number | null; maxSelections?: number | null; includedQty?: number },
) {
  const db = getTenantDb();

  const productBrandId = await getBrandIdForProduct(productId);
  const [group] = await db.select().from(productExtraGroups).where(eq(productExtraGroups.id, groupId));
  if (!group) throw new Error('Grupo de extras no encontrado');
  if (productBrandId != null && group.brandId !== productBrandId) {
    throw new Error('El grupo de extras pertenece a otra marca y no puede asignarse a este producto');
  }

  const normalizedExtraIds = extraIds ?? null;

  const [row] = await db
    .insert(productExtraGroupAssignments)
    .values({
      productId, groupId, extraIds: normalizedExtraIds,
      minSelections: rules?.minSelections ?? null,
      maxSelections: rules?.maxSelections ?? null,
      includedQty: rules?.includedQty ?? 0,
    })
    .onConflictDoUpdate({
      target: [productExtraGroupAssignments.productId, productExtraGroupAssignments.groupId],
      set: {
        extraIds: normalizedExtraIds,
        ...(rules?.minSelections !== undefined ? { minSelections: rules.minSelections } : {}),
        ...(rules?.maxSelections !== undefined ? { maxSelections: rules.maxSelections } : {}),
        ...(rules?.includedQty !== undefined ? { includedQty: rules.includedQty } : {}),
      },
    })
    .returning();
  return row;
}

export async function unassignGroupFromProduct(productId: number, groupId: number) {
  const db = getTenantDb();
  await db
    .delete(productExtraGroupAssignments)
    .where(
      and(
        eq(productExtraGroupAssignments.productId, productId),
        eq(productExtraGroupAssignments.groupId, groupId),
      )
    );
}

/**
 * Vincula o desvincula un grupo de extras con todos los productos de una categoría
 * (y, si se indica, de sus subcategorías). Solo considera productos de la misma marca del grupo.
 * Al vincular NO toca las asignaciones existentes ni sus extraIds puntuales.
 * rememberForNewProducts = true → además guarda la regla para los productos que se creen o
 * muevan a esa categoría más adelante. Desvincular siempre quita la regla.
 * dryRun = true → solo cuenta los productos afectados, sin escribir.
 */
export async function bulkAssignGroupByCategory(groupId: number, data: {
  categoryId: number;
  includeSubcategories?: boolean;
  action: 'link' | 'unlink';
  rememberForNewProducts?: boolean;
  dryRun?: boolean;
}) {
  const db = getTenantDb();

  const [group] = await db.select().from(productExtraGroups).where(eq(productExtraGroups.id, groupId));
  if (!group) throw new Error('Grupo de extras no encontrado');

  const [category] = await db
    .select({ id: categories.id, brandId: branches.brandId })
    .from(categories)
    .leftJoin(branches, eq(categories.branchId, branches.id))
    .where(eq(categories.id, data.categoryId));
  if (!category) throw new Error('Categoría no encontrada');
  if (category.brandId != null && category.brandId !== group.brandId) {
    throw new Error('La categoría pertenece a otra marca y no puede usarse con este grupo de extras');
  }

  const includeSubcategories = data.includeSubcategories ?? true;
  const categoryIds = [category.id];
  if (includeSubcategories) {
    const subs = await db.select({ id: categories.id }).from(categories).where(eq(categories.parentId, category.id));
    categoryIds.push(...subs.map((s) => s.id));
  }

  const productRows = await db
    .select({ id: products.id })
    .from(products)
    .innerJoin(categories, eq(products.categoryId, categories.id))
    .leftJoin(branches, eq(categories.branchId, branches.id))
    .where(and(
      inArray(products.categoryId, categoryIds),
      or(isNull(categories.branchId), eq(branches.brandId, group.brandId)),
    ));
  const productIds = productRows.map((p) => p.id);

  const linkedRows = productIds.length
    ? await db
      .select({ productId: productExtraGroupAssignments.productId })
      .from(productExtraGroupAssignments)
      .where(and(
        eq(productExtraGroupAssignments.groupId, groupId),
        inArray(productExtraGroupAssignments.productId, productIds),
      ))
    : [];

  const matched = productIds.length;
  const alreadyLinked = linkedRows.length;
  const affected = data.action === 'link' ? matched - alreadyLinked : alreadyLinked;

  if (data.dryRun) return { matched, alreadyLinked, affected };

  await db.transaction(async (tx) => {
    if (data.action === 'link') {
      if (data.rememberForNewProducts) {
        await tx
          .insert(productExtraGroupCategoryLinks)
          .values({ groupId, categoryId: category.id, includeSubcategories })
          .onConflictDoUpdate({
            target: [productExtraGroupCategoryLinks.groupId, productExtraGroupCategoryLinks.categoryId],
            set: { includeSubcategories },
          });
      }
      if (affected > 0) {
        await tx
          .insert(productExtraGroupAssignments)
          .values(productIds.map((productId) => ({ productId, groupId, extraIds: null })))
          .onConflictDoNothing({ target: [productExtraGroupAssignments.productId, productExtraGroupAssignments.groupId] });
      }
    } else {
      await tx
        .delete(productExtraGroupCategoryLinks)
        .where(and(
          eq(productExtraGroupCategoryLinks.groupId, groupId),
          inArray(productExtraGroupCategoryLinks.categoryId, categoryIds),
        ));
      if (affected > 0) {
        await tx
          .delete(productExtraGroupAssignments)
          .where(and(
            eq(productExtraGroupAssignments.groupId, groupId),
            inArray(productExtraGroupAssignments.productId, productIds),
          ));
      }
    }
  });

  return { matched, alreadyLinked, affected };
}

/** Reglas de vínculo automático por categoría de un grupo (para mostrarlas en el panel). */
export async function listCategoryLinks(groupId: number) {
  const db = getTenantDb();
  return db
    .select({
      categoryId: productExtraGroupCategoryLinks.categoryId,
      categoryName: categories.name,
      parentId: categories.parentId,
      includeSubcategories: productExtraGroupCategoryLinks.includeSubcategories,
    })
    .from(productExtraGroupCategoryLinks)
    .innerJoin(categories, eq(productExtraGroupCategoryLinks.categoryId, categories.id))
    .where(eq(productExtraGroupCategoryLinks.groupId, groupId))
    .orderBy(asc(categories.name));
}

/** Quita la regla automática; los productos ya vinculados se quedan como están. */
export async function removeCategoryLink(groupId: number, categoryId: number) {
  const db = getTenantDb();
  await db
    .delete(productExtraGroupCategoryLinks)
    .where(and(
      eq(productExtraGroupCategoryLinks.groupId, groupId),
      eq(productExtraGroupCategoryLinks.categoryId, categoryId),
    ));
}

/**
 * Asigna a un producto los grupos de extras con regla automática en su categoría
 * (o en la categoría padre, si la regla incluye subcategorías). Respeta la marca del grupo
 * y no toca asignaciones existentes. Se llama al crear, importar o cambiar de categoría un producto.
 */
export async function applyCategoryExtraGroups(tx: Pick<TenantDb, 'select' | 'insert'>, productId: number, categoryId: number | null) {
  if (!categoryId) return;

  const [category] = await tx
    .select({ parentId: categories.parentId, brandId: branches.brandId })
    .from(categories)
    .leftJoin(branches, eq(categories.branchId, branches.id))
    .where(eq(categories.id, categoryId));
  if (!category) return;

  const ruleConditions = [eq(productExtraGroupCategoryLinks.categoryId, categoryId)];
  if (category.parentId) {
    ruleConditions.push(and(
      eq(productExtraGroupCategoryLinks.categoryId, category.parentId),
      eq(productExtraGroupCategoryLinks.includeSubcategories, true),
    )!);
  }

  const rules = await tx
    .select({ groupId: productExtraGroupCategoryLinks.groupId, brandId: productExtraGroups.brandId })
    .from(productExtraGroupCategoryLinks)
    .innerJoin(productExtraGroups, eq(productExtraGroupCategoryLinks.groupId, productExtraGroups.id))
    .where(or(...ruleConditions));

  const groupIds = [...new Set(rules
    .filter((r) => category.brandId == null || r.brandId === category.brandId)
    .map((r) => r.groupId))];
  if (groupIds.length === 0) return;

  await tx
    .insert(productExtraGroupAssignments)
    .values(groupIds.map((groupId) => ({ productId, groupId, extraIds: null })))
    .onConflictDoNothing({ target: [productExtraGroupAssignments.productId, productExtraGroupAssignments.groupId] });
}

// ─── Lógica de extras para órdenes ──────────────────────────────────────────

/**
 * Calcula el stock requerido por los extras de una orden.
 * Retorna un mapa itemId → qty total requerida.
 */
export async function calcExtrasStockRequired(
  orderItemsInput: { extras?: { extraId: number; qty: number }[] }[]
): Promise<Map<number, number>> {
  const db = getTenantDb();
  const required = new Map<number, number>();

  for (const oi of orderItemsInput) {
    if (!oi.extras?.length) continue;

    const extraIds = oi.extras.map((e) => e.extraId);
    const extrasData = await db
      .select()
      .from(productExtras)
      .where(inArray(productExtras.id, extraIds));

    for (const sel of oi.extras) {
      const extra = extrasData.find((e) => e.id === sel.extraId);
      if (!extra) continue;

      if (extra.sourceType === 'item' && extra.itemId) {
        const totalQty = roundQty(sel.qty * toNum(extra.itemQty));
        required.set(extra.itemId, (required.get(extra.itemId) ?? 0) + totalQty);
      } else if (extra.sourceType === 'recipe' && extra.recipeId) {
        const lines = await db
          .select()
          .from(recipeLines)
          .where(eq(recipeLines.recipeId, extra.recipeId));

        for (const rl of lines) {
          if (rl.isOptional) continue;
          const item = await fetchItemWithUnits(db, rl.itemId);
          if (!item?.recipeDischarge) continue;
          let qty = toNum(rl.qty) * sel.qty;
          const factor1 = toNum(item.conversionFactor);
          if (factor1 > 0 && item.costUnitId && item.ledgerUnitId !== item.costUnitId) {
            qty = qty / factor1;
          }
          required.set(rl.itemId, (required.get(rl.itemId) ?? 0) + roundQty(qty));
        }
      }
    }
  }

  return required;
}

/**
 * Calcula las líneas de descarga de stock correspondientes a extras de un pedido.
 * Retorna líneas listas para insertar en sales_discharge_lines.
 */
export async function buildExtrasDischargeLines(
  db: TenantDb,
  orderItemId: number,
  areaId: number,
): Promise<{ itemId: number; qty: number; unit: string; avgPrice: number; lineCost: number }[]> {
  const extras = await db
    .select({
      extra: productExtras,
      // Extras por unidad del producto: lo consumido = unidades por helado × cantidad de la línea
      qty: sql<number>`${orderItemExtras.qty} * ${orderItems.quantity}`.mapWith(Number),
    })
    .from(orderItemExtras)
    .innerJoin(productExtras, eq(orderItemExtras.extraId, productExtras.id))
    .innerJoin(orderItems, eq(orderItems.id, orderItemExtras.orderItemId))
    .where(eq(orderItemExtras.orderItemId, orderItemId));

  const lines: { itemId: number; qty: number; unit: string; avgPrice: number; lineCost: number }[] = [];

  for (const { extra, qty: selQty } of extras) {
    if (extra.sourceType === 'item' && extra.itemId) {
      const totalQty = roundQty(selQty * toNum(extra.itemQty));
      const item = await fetchItemWithUnits(db, extra.itemId);
      if (!item) continue;
      const avgPrice = toNum(item.avgPrice);
      lines.push({
        itemId: extra.itemId,
        qty: totalQty,
        unit: item.ledgerUnit,
        avgPrice,
        lineCost: roundMoney(totalQty * avgPrice),
      });
    } else if (extra.sourceType === 'recipe' && extra.recipeId) {
      const rLines = await db
        .select()
        .from(recipeLines)
        .where(eq(recipeLines.recipeId, extra.recipeId));

      for (const rl of rLines) {
        if (rl.isOptional) continue;
        const item = await fetchItemWithUnits(db, rl.itemId);
        if (!item?.recipeDischarge) continue;
        const recipeQty = roundQty(toNum(rl.qty) * selQty);
        const factor2 = toNum(item.conversionFactor);
        const needsConversion = factor2 > 0 && item.costUnitId && item.ledgerUnitId !== item.costUnitId;
        const stockQty = needsConversion ? recipeQty / factor2 : recipeQty;
        const avgPrice = toNum(item.avgPrice);
        lines.push({
          itemId: rl.itemId,
          qty: recipeQty,
          unit: rl.unit,
          avgPrice,
          lineCost: roundMoney(stockQty * avgPrice),
        });
      }
    }
  }

  return lines;
}

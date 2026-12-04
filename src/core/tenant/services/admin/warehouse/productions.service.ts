import { BusinessRuleError } from '@/utils/helpers';
import { and, desc, eq } from 'drizzle-orm';
import { items, productions, recipeLines, recipes, storageAreas } from '../../../../../db/tenant/schema';
import { getTenantDb } from '../../../../../utils/tenant-context';
import { roundMoney, roundQty, toNum } from './shared/numbers';
import { applyStockEntry, applyStockExit } from './shared/stock-movement.service';
import { reverseSourceMovements } from './shared/stock-reversal.service';
import { assertPeriodOpen } from './periods.service';
import { fetchItemWithUnits } from './shared/item-select';
import { toLedgerQty } from './shared/units';
import { writeAuditLog } from './shared/audit.service';
import { lockDocumentStatus } from './shared/doc-lock';
import type { AuditActor } from './types';

/**
 * Producción con receta de producción (equivale al Manufacture + BOM de ERPNext): una tanda consume
 * los insumos de la receta y da de alta `servings` unidades del insumo producido (en su unidad de
 * kardex). El costo del producido = costo de lo consumido / cantidad producida, así las sub-recetas
 * (salsa usada en un plato) llevan su costo real a la receta de venta.
 */
export async function produceRecipe(
  params: { recipeId: number; areaId: number; branchId: number; batches: number; notes?: string },
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const batches = roundQty(params.batches);
  if (!(batches > 0)) throw new BusinessRuleError('La cantidad de tandas debe ser mayor a cero');

  const [recipe] = await db.select().from(recipes).where(eq(recipes.id, params.recipeId));
  if (!recipe) throw new Error('Receta no encontrada');
  if (recipe.type !== 'production' || !recipe.producedItemId) {
    throw new BusinessRuleError('Solo se producen recetas de producción con insumo producido');
  }
  if (!recipe.isActive) throw new BusinessRuleError('La receta está inactiva');
  const [area] = await db.select({ id: storageAreas.id }).from(storageAreas).where(eq(storageAreas.id, params.areaId));
  if (!area) throw new Error('Área de almacén no encontrada');

  const lines = await db.select().from(recipeLines).where(eq(recipeLines.recipeId, recipe.id));
  if (!lines.length) throw new BusinessRuleError('La receta no tiene ingredientes');

  const outputQty = roundQty((toNum(recipe.servings) || 1) * batches);
  const yieldFactor = (toNum(recipe.yieldPct) || 100) / 100;

  return db.transaction(async (tx) => {
    const [prod] = await tx
      .insert(productions)
      .values({
        branchId: params.branchId,
        areaId: params.areaId,
        recipeId: recipe.id,
        producedItemId: recipe.producedItemId!,
        batches: String(batches),
        outputQty: String(outputQty),
        notes: params.notes ?? null,
        createdBy: actor?.userName,
      })
      .returning();
    const docNumber = `PR-${prod.id}`;

    let totalCost = 0;
    for (const line of lines) {
      if (line.isOptional) continue;
      const item = await fetchItemWithUnits(tx, line.itemId);
      if (!item) continue;
      const qty = roundQty(toLedgerQty(item, toNum(line.qty) * batches, line.unit) / yieldFactor);
      if (qty <= 0) continue;
      const res = await applyStockExit(
        {
          branchId: params.branchId,
          itemId: line.itemId,
          areaId: params.areaId,
          qty,
          unitPrice: toNum(item.avgPrice),
          documentType: 'produccion',
          documentNumber: docNumber,
          originDest: `Producción ${recipe.name ?? ''}`.trim().slice(0, 100),
          sourceType: 'production',
          sourceId: prod.id,
        },
        tx,
      );
      totalCost += res.exitValue;
    }

    const unitCost = outputQty > 0 ? roundMoney(totalCost / outputQty) : 0;
    await applyStockEntry(
      {
        branchId: params.branchId,
        itemId: recipe.producedItemId!,
        areaId: params.areaId,
        qty: outputQty,
        unitPrice: unitCost,
        documentType: 'produccion',
        documentNumber: docNumber,
        originDest: `Producción ${batches} tanda(s)`,
        sourceType: 'production',
        sourceId: prod.id,
      },
      tx,
    );

    const [saved] = await tx
      .update(productions)
      .set({ totalCost: String(roundMoney(totalCost, 2)), unitCost: String(unitCost) })
      .where(eq(productions.id, prod.id))
      .returning();

    await writeAuditLog(
      {
        tableName: 'productions',
        operation: 'PROCESS',
        recordId: prod.id,
        afterData: saved,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'produccion',
        description: `Produjo ${outputQty} de ${recipe.name ?? `receta #${recipe.id}`} (${docNumber})`,
        ipAddress: actor?.ip,
      },
      tx,
    );
    return saved;
  });
}

export async function listProductions(filters: { recipeId?: number; branchId?: number; limit?: number } = {}) {
  const db = getTenantDb();
  const conds = [];
  if (filters.recipeId) conds.push(eq(productions.recipeId, filters.recipeId));
  if (filters.branchId) conds.push(eq(productions.branchId, filters.branchId));
  return db
    .select({ production: productions, producedItemName: items.shortDescription, areaName: storageAreas.name })
    .from(productions)
    .innerJoin(items, eq(productions.producedItemId, items.id))
    .innerJoin(storageAreas, eq(productions.areaId, storageAreas.id))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(productions.id))
    .limit(Math.min(100, filters.limit ?? 20));
}

/** Anula una producción: retira lo producido (si ya se usó, se rechaza) y repone los insumos */
export async function voidProduction(id: number, actor?: AuditActor) {
  const db = getTenantDb();
  const [prod] = await db.select().from(productions).where(eq(productions.id, id));
  if (!prod) throw new Error('Producción no encontrada');
  if (prod.status === 'voided') throw new BusinessRuleError('La producción ya está anulada');

  const [voided] = await db.transaction(async (tx) => {
    await lockDocumentStatus(tx, 'productions', id, ['processed'], 'La producción');
    await assertPeriodOpen(tx, prod.createdAt, 'anular un documento procesado en un periodo cerrado');
    await reverseSourceMovements(tx, {
      sourceType: 'production',
      sourceId: id,
      voidDocumentType: 'anulacion_produccion',
      voidDocumentNumber: `ANUL-PR-${id}`,
      originDest: `Anulación producción PR-${id}`,
    });
    return tx.update(productions).set({ status: 'voided', voidedAt: new Date() }).where(eq(productions.id, id)).returning();
  });

  await writeAuditLog({
    tableName: 'productions',
    operation: 'VOID',
    recordId: id,
    beforeData: prod,
    afterData: voided,
    userId: actor?.userId,
    userName: actor?.userName,
    module: 'produccion',
    description: `Anuló producción PR-${id}`,
    ipAddress: actor?.ip,
  });
  return voided;
}

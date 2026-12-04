import { BusinessRuleError } from '@/utils/helpers';
import { eq, desc, and } from 'drizzle-orm';
import {
  inventoryAdjustments,
  adjustmentLines,
  stockSnapshot,
  items,
} from '@/db/tenant/schema';
import { getTenantDb } from '@/utils/tenant-context';
import { toNum, roundQty, roundMoney } from './shared/numbers';
import { writeAuditLog } from './shared/audit.service';
import { lockDocumentStatus } from './shared/doc-lock';
import { reverseSourceMovements } from './shared/stock-reversal.service';
import { assertPeriodOpen } from './periods.service';
import {
  applyStockEntry,
  applyStockExit,
  assertNoDraftMovements, areaAvgCost } from './shared/stock-movement.service';
import type { AuditActor } from './types';

async function getAdjustmentWithLines(id: number, txClient?: any) {
  const db = txClient || getTenantDb();
  const [adj] = await db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.id, id));
  if (!adj) return null;
  const lines = await db.select().from(adjustmentLines).where(eq(adjustmentLines.adjustmentId, id));
  return { ...adj, lines };
}

export async function listInventoryAdjustments(filters?: { status?: string; areaId?: number; branchId?: number }) {
  const db = getTenantDb();
  const conditions = [];
  if (filters?.status) {
    conditions.push(eq(inventoryAdjustments.status, filters.status as 'open' | 'closed'));
  }
  if (filters?.areaId) {
    conditions.push(eq(inventoryAdjustments.areaId, filters.areaId));
  }
  if (filters?.branchId) {
    conditions.push(eq(inventoryAdjustments.branchId, filters.branchId));
  }

  const q = db.select().from(inventoryAdjustments).orderBy(desc(inventoryAdjustments.createdAt));
  if (conditions.length) {
    return q.where(and(...conditions));
  }
  return q;
}

export async function getInventoryAdjustmentById(id: number) {
  return getAdjustmentWithLines(id);
}

export async function openInventoryAdjustment(
  params: { branchId: number; areaId: number; code: string; createdBy?: string },
  actor?: AuditActor
) {
  const db = getTenantDb();
  await assertNoDraftMovements(db, params.areaId);
  const [openOne] = await db.select({ code: inventoryAdjustments.code }).from(inventoryAdjustments)
    .where(and(eq(inventoryAdjustments.areaId, params.areaId), eq(inventoryAdjustments.status, 'open'))).limit(1);
  if (openOne) throw new BusinessRuleError(`El área ya tiene un inventario abierto (${openOne.code}): ciérralo o anúlalo antes de abrir otro`);

  const snapshots = await db
    .select()
    .from(stockSnapshot)
    .where(eq(stockSnapshot.areaId, params.areaId));

  return db.transaction(async (tx) => {
    const [adj] = await tx
      .insert(inventoryAdjustments)
      .values({
        branchId: params.branchId,
        code: params.code,
        areaId: params.areaId,
        status: 'open',
        createdBy: params.createdBy,
      })
      .returning();

    if (snapshots.length) {
      await tx.insert(adjustmentLines).values(
        snapshots.map((s) => ({
          adjustmentId: adj.id,
          itemId: s.itemId,
          closingStock: s.currentStock,
          finalStock: s.currentStock,
          adjustment: '0',
          avgPrice: s.avgPrice,
          adjustmentValue: '0',
        }))
      );
    }

    await writeAuditLog(
      {
        tableName: 'inventory_adjustments',
        operation: 'INSERT',
        recordId: adj.id,
        afterData: adj,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'ajuste_inventarios',
        description: `Abrió ajuste ${params.code} — Área ${params.areaId}`,
        ipAddress: actor?.ip,
      },
      tx
    );

    return getAdjustmentWithLines(adj.id, tx);
  });
}

export async function updateAdjustmentLines(
  id: number,
  lines: { id: number; finalStock: number }[]
) {
  const db = getTenantDb();
  const adj = await getAdjustmentWithLines(id);
  if (!adj) throw new Error('Ajuste no encontrado');
  if (adj.status !== 'open') throw new Error('El ajuste ya está cerrado');

  for (const line of lines) {
    const existing = adj.lines.find((l: typeof adjustmentLines.$inferSelect) => l.id === line.id);
    if (!existing) continue;
    const closing = toNum(existing.closingStock);
    const adjustment = roundQty(line.finalStock - closing);
    const avg = toNum(existing.avgPrice);
    await db
      .update(adjustmentLines)
      .set({
        finalStock: String(line.finalStock),
        counted: true,
        adjustment: String(adjustment),
        adjustmentValue: String(roundMoney(adjustment * avg)),
      })
      .where(eq(adjustmentLines.id, line.id));
  }

  return getAdjustmentWithLines(id);
}

export async function closeInventoryAdjustment(id: number, actor?: AuditActor) {
  const db = getTenantDb();
  const adj = await getAdjustmentWithLines(id);
  if (!adj) throw new Error('Ajuste no encontrado');
  if (adj.status !== 'open') throw new Error('El ajuste ya está cerrado');

  const docNumber = adj.code;

  return db.transaction(async (tx) => {
    await lockDocumentStatus(tx, 'inventory_adjustments', id, ['open'], 'El ajuste');
    const legacy = !adj.lines.some((l: typeof adjustmentLines.$inferSelect) => l.counted);
    for (const line of adj.lines) {
      // Durante el conteo el POS sigue vendiendo: un insumo contado se ajusta contra el stock de
      // AHORA (antes contra el de la apertura y las ventas del día se descontaban dos veces). Un
      // insumo que no se tocó (conteo = apertura) no se ajusta.
      // Solo las líneas que el almacenero contó (aunque el conteo coincida con la apertura). Un conteo
      // abierto antes de la migración 0115 no tiene la marca: ahí cuenta lo que cambió.
      const counted = legacy ? toNum(line.finalStock) !== toNum(line.closingStock) : line.counted;
      if (!counted) continue;
      const [snap] = await tx
        .select({ stock: stockSnapshot.currentStock })
        .from(stockSnapshot)
        .where(and(eq(stockSnapshot.itemId, line.itemId), eq(stockSnapshot.areaId, adj.areaId)))
        .for('update');
      const diff = roundQty(toNum(line.finalStock) - toNum(snap?.stock));
      if (diff === 0) continue;

      // Faltantes y sobrantes al costo actual del área (valorización por área)
      const price = await areaAvgCost(tx, line.itemId, adj.areaId);

      if (diff > 0) {
        await applyStockEntry(
          {
            branchId: adj.branchId,
            itemId: line.itemId,
            areaId: adj.areaId,
            qty: diff,
            unitPrice: price,
            documentType: 'ajuste_inventario',
            documentNumber: docNumber,
            sourceType: 'adjustment', sourceId: id,
            originDest: 'Cierre de inventario',
          },
          tx
        );
      } else {
        await applyStockExit(
          {
            branchId: adj.branchId,
            itemId: line.itemId,
            areaId: adj.areaId,
            qty: Math.abs(diff),
            unitPrice: price,
            documentType: 'ajuste_inventario',
            documentNumber: docNumber,
            sourceType: 'adjustment', sourceId: id,
            originDest: 'Cierre de inventario',
          },
          tx
        );
      }
    }

    const [closed] = await tx
      .update(inventoryAdjustments)
      .set({ status: 'closed', processedAt: new Date() })
      .where(eq(inventoryAdjustments.id, id))
      .returning();

    await writeAuditLog(
      {
        tableName: 'inventory_adjustments',
        operation: 'ADJUST',
        recordId: id,
        beforeData: adj,
        afterData: closed,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'ajuste_inventarios',
        description: `Cerró ajuste ${adj.code} — Área ${adj.areaId}`,
        ipAddress: actor?.ip,
      },
      tx
    );

    return getAdjustmentWithLines(id, tx);
  });
}

/**
 * Anula un ajuste cerrado con movimiento inverso: el área vuelve al stock que tenía antes del cierre
 * (si un faltante ajustado ya se repuso, o un sobrante ya se consumió, se rechaza indicando el insumo).
 */
export async function voidInventoryAdjustment(id: number, actor?: AuditActor) {
  const db = getTenantDb();
  const adj = await getAdjustmentWithLines(id);
  if (!adj) throw new Error('Ajuste no encontrado');
  if (adj.status === 'voided') throw new Error('El ajuste ya está anulado');

  const [voided] = await db.transaction(async (tx) => {
    await lockDocumentStatus(tx, 'inventory_adjustments', id, [adj.status], 'El ajuste');
    if (adj.status === 'closed') {
      await assertPeriodOpen(tx, adj.processedAt, 'anular un documento procesado en un periodo cerrado');
      await reverseSourceMovements(tx, {
        sourceType: 'adjustment',
        sourceId: id,
        legacy: { documentType: 'ajuste_inventario', documentNumber: adj.code, processedAt: adj.processedAt ?? null },
        voidDocumentType: 'anulacion_ajuste',
        voidDocumentNumber: `ANUL-${adj.code}`.slice(0, 30),
        originDest: `Anulación ajuste ${adj.code}`,
      });
    }
    return tx.update(inventoryAdjustments).set({ status: 'voided' }).where(eq(inventoryAdjustments.id, id)).returning();
  });

  await writeAuditLog({
    tableName: 'inventory_adjustments',
    operation: 'VOID',
    recordId: id,
    beforeData: adj,
    afterData: voided,
    userId: actor?.userId,
    userName: actor?.userName,
    module: 'ajuste_inventarios',
    description: `Anuló ajuste ${adj.code} — Área ${adj.areaId}`,
    ipAddress: actor?.ip,
  });

  return voided;
}

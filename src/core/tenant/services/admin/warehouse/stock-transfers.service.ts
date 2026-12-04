import { eq, desc, and, or } from 'drizzle-orm';
import {
  stockTransfers,
  stockTransferLines,
  storageAreas,
  items,
} from '../../../../../db/tenant/schema';
import { getTenantDb, type TenantDb } from '../../../../../utils/tenant-context';
import { toNum } from './shared/numbers';
import { writeAuditLog } from './shared/audit.service';
import { lockDocumentStatus } from './shared/doc-lock';
import { assertWholeQuantities } from './shared/whole-units';
import { reverseSourceMovements } from './shared/stock-reversal.service';
import { assertPeriodOpen } from './periods.service';
import { applyStockEntry, applyStockExit } from './shared/stock-movement.service';
import type { AuditActor } from './types';

async function getTransferWithLines(id: number, tx?: TenantDb) {
  const db = tx ?? getTenantDb();
  const [tr] = await db.select().from(stockTransfers).where(eq(stockTransfers.id, id));
  if (!tr) return null;
  const lines = await db.select().from(stockTransferLines).where(eq(stockTransferLines.transferId, id));
  return { ...tr, lines };
}

export async function listStockTransfers(filters?: { status?: string; branchId?: number }) {
  const db = getTenantDb();
  const conditions = [];
  if (filters?.status) {
    conditions.push(eq(stockTransfers.status, filters.status as 'draft' | 'processed' | 'voided'));
  }
  if (filters?.branchId) {
    conditions.push(
      or(
        eq(stockTransfers.sourceBranchId, filters.branchId),
        eq(stockTransfers.targetBranchId, filters.branchId)
      )
    );
  }

  const q = db.select().from(stockTransfers).orderBy(desc(stockTransfers.createdAt));
  if (conditions.length) {
    return q.where(and(...conditions));
  }
  return q;
}

export async function getStockTransferById(id: number) {
  return getTransferWithLines(id);
}

export async function createStockTransfer(
  header: {
    sourceAreaId: number;
    targetAreaId: number;
    sourceBranchId: number;
    targetBranchId: number;
    requisitionId?: number;
    reference?: string;
    createdBy?: string;
  },
  lines: { itemId: number; ledgerQty: number; costQty?: number }[],
  actor?: AuditActor
) {
  const db = getTenantDb();
  await assertWholeQuantities(db, lines.map((l) => ({ itemId: l.itemId, qty: l.ledgerQty })));
  if (header.sourceAreaId === header.targetAreaId) {
    throw new Error('El área origen y destino deben ser diferentes');
  }

  return db.transaction(async (tx) => {
    const [tr] = await tx.insert(stockTransfers).values({ ...header, status: 'draft' }).returning();

    if (lines.length) {
      await tx.insert(stockTransferLines).values(
        lines.map((l) => ({
          transferId: tr.id,
          itemId: l.itemId,
          ledgerQty: String(l.ledgerQty),
          costQty: l.costQty != null ? String(l.costQty) : null,
        }))
      );
    }

    await writeAuditLog(
      {
        tableName: 'stock_transfers',
        operation: 'INSERT',
        recordId: tr.id,
        afterData: tr,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'transferencias',
        description: `Creó transferencia TR-${tr.id}`,
        ipAddress: actor?.ip,
      },
      tx
    );

    return getTransferWithLines(tr.id, tx);
  });
}


export async function voidStockTransfer(id: number, actor?: AuditActor) {
  const db = getTenantDb();
  const tr = await getTransferWithLines(id);
  if (!tr) throw new Error('Transferencia no encontrada');
  if (tr.status === 'voided') throw new Error('La transferencia ya está anulada');
  // Procesado: se anula con movimiento inverso en el kardex (antes no se podía)
  const [voided] = await db.transaction(async (tx) => {
    await lockDocumentStatus(tx, 'stock_transfers', id, [tr.status], 'La transferencia');
    if (tr.status === 'processed') {
      await assertPeriodOpen(tx, tr.processedAt, 'anular un documento procesado en un periodo cerrado');
      await reverseSourceMovements(tx, {
        sourceType: 'transfer',
        sourceId: id,
        legacy: { documentType: 'transferencia', documentNumber: `TR-${id}`, processedAt: tr.processedAt ?? null },
        voidDocumentType: 'anulacion_transferencia',
        voidDocumentNumber: `ANUL-TR-${id}`,
        originDest: `Anulación transferencia TR-${id}`,
      });
    }
    return tx.update(stockTransfers).set({ status: 'voided' }).where(eq(stockTransfers.id, id)).returning();
  });

  await writeAuditLog({
    tableName: 'stock_transfers',
    operation: 'VOID',
    recordId: id,
    beforeData: tr,
    afterData: voided,
    userId: actor?.userId,
    userName: actor?.userName,
    module: 'transferencias',
    description: `Anuló transferencia TR-${id}`,
    ipAddress: actor?.ip,
  });

  return voided;
}

export async function processStockTransfer(id: number, actor?: AuditActor) {
  const db = getTenantDb();
  const tr = await getTransferWithLines(id);
  if (!tr) throw new Error('Transferencia no encontrada');
  if (tr.status !== 'draft') throw new Error('La transferencia ya fue procesada');

  const docNumber = `TR-${id}`;

  return db.transaction(async (tx) => {
    await lockDocumentStatus(tx, 'stock_transfers', id, ['draft'], 'La transferencia');
    for (const line of tr.lines) {
      const qty = toNum(line.ledgerQty);
      if (qty <= 0) continue;

      // Valorización por área (como ERPNext): sale al costo del área de origen y entra al destino
      // con ese mismo costo, que se promedia con lo que ya había allí
      const out = await applyStockExit(
        {
          branchId: tr.sourceBranchId,
          itemId: line.itemId,
          areaId: tr.sourceAreaId,
          qty,
          useAreaCost: true,
          documentType: 'transferencia',
          documentNumber: docNumber,
          sourceType: 'transfer', sourceId: id,
          originDest: `→ Área ${tr.targetAreaId}`,
        },
        tx
      );

      await applyStockEntry(
        {
          branchId: tr.targetBranchId,
          itemId: line.itemId,
          areaId: tr.targetAreaId,
          qty,
          unitPrice: out.unitPrice,
          documentType: 'transferencia',
          documentNumber: docNumber,
          sourceType: 'transfer', sourceId: id,
          originDest: `← Área ${tr.sourceAreaId}`,
        },
        tx
      );
    }

    const [processed] = await tx
      .update(stockTransfers)
      .set({ status: 'processed', processedAt: new Date() })
      .where(eq(stockTransfers.id, id))
      .returning();

    const [source] = await tx.select().from(storageAreas).where(eq(storageAreas.id, tr.sourceAreaId));
    const [target] = await tx.select().from(storageAreas).where(eq(storageAreas.id, tr.targetAreaId));

    await writeAuditLog(
      {
        tableName: 'stock_transfers',
        operation: 'PROCESS',
        recordId: id,
        beforeData: tr,
        afterData: processed,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'transferencias',
        description: `Procesó TR-${id} — ${source?.name} → ${target?.name}`,
        ipAddress: actor?.ip,
      },
      tx
    );

    return getTransferWithLines(id, tx);
  });
}

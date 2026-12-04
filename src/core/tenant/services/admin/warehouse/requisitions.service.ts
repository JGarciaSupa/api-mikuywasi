import { eq, desc, and, asc, sql } from 'drizzle-orm';
import {
  requisitions,
  requisitionLines,
  storageAreas,
  warehouses,
  items,
  itemAreaAssignments,
} from '../../../../../db/tenant/schema';
import { getTenantDb, type TenantDb } from '../../../../../utils/tenant-context';
import { toNum } from './shared/numbers';
import { writeAuditLog } from './shared/audit.service';
import { lockDocumentStatus } from './shared/doc-lock';
import { assertWholeQuantities } from './shared/whole-units';
import { reverseSourceMovements } from './shared/stock-reversal.service';
import { assertPeriodOpen } from './periods.service';
import type { AuditActor } from './types';
import { applyStockEntry, applyStockExit } from './shared/stock-movement.service';

async function getRequisitionWithLines(id: number, tx?: TenantDb) {
  const db = tx ?? getTenantDb();
  const [req] = await db.select().from(requisitions).where(eq(requisitions.id, id));
  if (!req) return null;
  const lines = await db
    .select()
    .from(requisitionLines)
    .where(eq(requisitionLines.requisitionId, id));
  return { ...req, lines };
}

export async function listRequisitions(filters?: { status?: string; areaId?: number; branchId?: number }) {
  const db = getTenantDb();
  const conditions = [];
  if (filters?.status) conditions.push(eq(requisitions.status, filters.status as 'draft' | 'processed' | 'voided'));
  if (filters?.areaId) conditions.push(eq(requisitions.areaId, filters.areaId));
  if (filters?.branchId) conditions.push(eq(requisitions.branchId, filters.branchId));

  const q = db
    .select({ requisition: requisitions, areaName: storageAreas.name })
    .from(requisitions)
    .leftJoin(storageAreas, eq(requisitions.areaId, storageAreas.id))
    .orderBy(desc(requisitions.createdAt));

  if (conditions.length) return q.where(and(...conditions));
  return q;
}

export async function getRequisitionById(id: number) {
  return getRequisitionWithLines(id);
}

/**
 * Área central de la sucursal: primero la de un almacén central de esa sucursal, luego la de un
 * central compartido (sin sucursal). Antes se tomaba cualquier central y con dos sucursales se
 * descontaba del central de la otra. Determinístico (por id).
 */
async function findCentralArea(db: TenantDb, branchId: number | null | undefined) {
  const [row] = await db
    .select({ id: storageAreas.id })
    .from(storageAreas)
    .innerJoin(warehouses, eq(storageAreas.warehouseId, warehouses.id))
    .where(and(
      eq(warehouses.isCentral, true),
      branchId ? sql`(${warehouses.branchId} = ${branchId} OR ${warehouses.branchId} IS NULL)` : sql`true`,
    ))
    .orderBy(sql`${warehouses.branchId} IS NULL`, asc(storageAreas.id))
    .limit(1);
  return row;
}

export async function createRequisition(
  header: { branchId: number; areaId: number; areaManager?: string; reference?: string; createdBy?: string },
  lines: { itemId: number; requestedQty: number; servedQty?: number }[],
  actor?: AuditActor
) {
  const db = getTenantDb();
  await assertWholeQuantities(db, lines.map((l) => ({ itemId: l.itemId, qty: l.requestedQty })));

  // El almacén central es aquel cuyo warehouse tiene isCentral=true
  const central = await findCentralArea(db, header.branchId);
  if (!central) throw new Error('No hay almacén central configurado');

  return db.transaction(async (tx) => {
    const [req] = await tx
      .insert(requisitions)
      .values({ ...header, status: 'draft' })
      .returning();

    if (lines.length) {
      await tx.insert(requisitionLines).values(
        lines.map((l) => ({
          requisitionId: req.id,
          itemId: l.itemId,
          requestedQty: String(l.requestedQty),
          servedQty: String(l.servedQty ?? 0),
          pendingQty: String(Math.max(0, l.requestedQty - (l.servedQty ?? 0))),
          referenceStock: '0',
        }))
      );
    }

    await writeAuditLog(
      {
        tableName: 'requisitions',
        operation: 'INSERT',
        recordId: req.id,
        afterData: req,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'requerimientos',
        description: `Creó requerimiento RQ-${req.id}`,
        ipAddress: actor?.ip,
      },
      tx
    );

    return getRequisitionWithLines(req.id, tx);
  });
}

export async function voidRequisition(id: number, actor?: AuditActor) {
  const db = getTenantDb();
  const req = await getRequisitionWithLines(id);
  if (!req) throw new Error('Requerimiento no encontrado');
  if (req.status === 'voided') throw new Error('El requerimiento ya está anulado');
  // Procesado: se anula con movimiento inverso en el kardex (antes no se podía)
  const [voided] = await db.transaction(async (tx) => {
    await lockDocumentStatus(tx, 'requisitions', id, [req.status], 'El requerimiento');
    if (req.status === 'processed') {
      await assertPeriodOpen(tx, req.processedAt, 'anular un documento procesado en un periodo cerrado');
      await reverseSourceMovements(tx, {
        sourceType: 'requisition',
        sourceId: id,
        legacy: { documentType: 'requerimiento', documentNumber: `RQ-${id}`, processedAt: req.processedAt ?? null },
        voidDocumentType: 'anulacion_requerimiento',
        voidDocumentNumber: `ANUL-RQ-${id}`,
        originDest: `Anulación requerimiento RQ-${id}`,
      });
    }
    return tx.update(requisitions).set({ status: 'voided' }).where(eq(requisitions.id, id)).returning();
  });

  await writeAuditLog({
    tableName: 'requisitions',
    operation: 'VOID',
    recordId: id,
    beforeData: req,
    afterData: voided,
    userId: actor?.userId,
    userName: actor?.userName,
    module: 'requerimientos',
    description: `Anuló requerimiento RQ-${id}`,
    ipAddress: actor?.ip,
  });

  return voided;
}

export async function processRequisition(id: number, actor?: AuditActor) {
  const db = getTenantDb();
  const req = await getRequisitionWithLines(id);
  if (!req) throw new Error('Requerimiento no encontrado');
  if (req.status !== 'draft') throw new Error('El requerimiento ya fue procesado');

  // El almacén central es aquel cuyo warehouse tiene isCentral=true
  const central = await findCentralArea(db, req.branchId);
  if (!central) throw new Error('No hay almacén central configurado');

  const docNumber = `RQ-${id}`;

  return db.transaction(async (tx) => {
    await lockDocumentStatus(tx, 'requisitions', id, ['draft'], 'El requerimiento');
    for (const line of req.lines) {
      const served = toNum(line.servedQty);
      if (served <= 0) continue;

      const [assignment] = await tx
        .select()
        .from(itemAreaAssignments)
        .where(
          and(
            eq(itemAreaAssignments.itemId, line.itemId),
            eq(itemAreaAssignments.areaId, req.areaId)
          )
        )
        .limit(1);

      if (!assignment) {
        throw new Error(`El artículo ${line.itemId} no está asignado al área solicitante`);
      }

      // Sale del central a su costo y entra al área solicitante con ese mismo costo (valorización por área)
      const out = await applyStockExit(
        {
          branchId: req.branchId,
          itemId: line.itemId,
          areaId: central.id,
          qty: served,
          useAreaCost: true,
          documentType: 'requerimiento',
          documentNumber: docNumber,
          sourceType: 'requisition', sourceId: id,
          originDest: `Área ${req.areaId}`,
        },
        tx
      );

      await applyStockEntry(
        {
          branchId: req.branchId,
          itemId: line.itemId,
          areaId: req.areaId,
          qty: served,
          unitPrice: out.unitPrice,
          documentType: 'requerimiento',
          documentNumber: docNumber,
          sourceType: 'requisition', sourceId: id,
          originDest: `Almacén central`,
        },
        tx
      );

      await tx
        .update(requisitionLines)
        .set({
          pendingQty: String(Math.max(0, toNum(line.requestedQty) - served)),
        })
        .where(eq(requisitionLines.id, line.id));
    }

    const [processed] = await tx
      .update(requisitions)
      .set({ status: 'processed', processedAt: new Date(), attendedAt: new Date() })
      .where(eq(requisitions.id, id))
      .returning();

    await writeAuditLog(
      {
        tableName: 'requisitions',
        operation: 'PROCESS',
        recordId: id,
        beforeData: req,
        afterData: processed,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'requerimientos',
        description: `Procesó RQ-${id} — Área: ${req.areaId}`,
        ipAddress: actor?.ip,
      },
      tx
    );

    return getRequisitionWithLines(id, tx);
  });
}

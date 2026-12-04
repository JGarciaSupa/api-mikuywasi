import { BusinessRuleError } from '@/utils/helpers';
import { eq, desc, and } from 'drizzle-orm';
import {
  portionings,
  portioningLines,
  items,
  wasteLog,
} from '@/db/tenant/schema';
import { getTenantDb, type TenantDb } from '@/utils/tenant-context';
import { toNum, roundQty, roundMoney } from './shared/numbers';
import { writeAuditLog } from './shared/audit.service';
import { lockDocumentStatus } from './shared/doc-lock';
import { assertWholeQuantities } from './shared/whole-units';
import { reverseSourceMovements } from './shared/stock-reversal.service';
import { assertPeriodOpen } from './periods.service';
import { applyStockEntry, applyStockExit, areaAvgCost } from './shared/stock-movement.service';
import { fetchItemWithUnits } from './shared/item-select';
import type { AuditActor } from './types';

// `tx`: dentro de una transacción hay que leer con ella (antes create/process devolvían null porque
// leían con otra conexión antes del commit)
async function getPortioningWithLines(id: number, tx?: TenantDb) {
  const db = tx ?? getTenantDb();
  const [doc] = await db.select().from(portionings).where(eq(portionings.id, id));
  if (!doc) return null;
  const lines = await db.select().from(portioningLines).where(eq(portioningLines.portioningId, id));
  return { ...doc, lines };
}

export async function listPortionings(filters?: { status?: string; areaId?: number; branchId?: number }) {
  const db = getTenantDb();
  const conditions = [];
  if (filters?.status) conditions.push(eq(portionings.status, filters.status as 'draft' | 'processed' | 'voided'));
  if (filters?.areaId) conditions.push(eq(portionings.areaId, filters.areaId));
  if (filters?.branchId) conditions.push(eq(portionings.branchId, filters.branchId));
  const q = db.select().from(portionings).orderBy(desc(portionings.createdAt));
  if (conditions.length) return q.where(and(...conditions));
  return q;
}

export async function getPortioningById(id: number) {
  return getPortioningWithLines(id);
}

export async function createPortioning(
  header: {
    branchId: number;
    areaId: number;
    sourceItemId: number;
    inputQty: number;
    createdBy?: string;
  },
  lines: { targetItemId: number; equivalent: number; portionCount: number; unitPrice?: number }[],
  actor?: AuditActor
) {
  const db = getTenantDb();
  await assertWholeQuantities(db, lines.map((l) => ({ itemId: l.targetItemId, qty: l.portionCount })));

  const [source] = await db.select().from(items).where(eq(items.id, header.sourceItemId));
  if (!source?.portionable) {
    throw new Error('El artículo origen no está marcado como porcionable');
  }

  return db.transaction(async (tx) => {
    // Lo usado del insumo origen = Σ equivalente (peso por porción) × N° de porciones; la merma es
    // el resto (antes restaba el número de porciones a los kilos de entrada)
    const outputQty = roundQty(lines.reduce((s, l) => s + l.equivalent * l.portionCount, 0));
    if (outputQty > header.inputQty + 0.0005) {
      throw new BusinessRuleError(`Las porciones suman ${outputQty} y la entrada es ${header.inputQty}: revisa el equivalente o el número de porciones`);
    }
    const waste = roundQty(header.inputQty - outputQty);
    const wastePct = header.inputQty > 0 ? roundMoney((waste / header.inputQty) * 100, 2) : 0;

    const [doc] = await tx
      .insert(portionings)
      .values({
        branchId: header.branchId,
        areaId: header.areaId,
        sourceItemId: header.sourceItemId,
        inputQty: String(header.inputQty),
        outputQty: String(outputQty),
        waste: String(waste),
        wastePct: String(wastePct),
        status: 'draft',
        createdBy: header.createdBy,
      })
      .returning();

    if (lines.length) {
      await tx.insert(portioningLines).values(
        lines.map((l) => ({
          portioningId: doc.id,
          targetItemId: l.targetItemId,
          equivalent: String(l.equivalent),
          portionCount: String(l.portionCount),
          unitPrice: l.unitPrice != null ? String(l.unitPrice) : null,
        }))
      );
    }

    return getPortioningWithLines(doc.id, tx);
  });
}

export async function voidPortioning(id: number, actor?: AuditActor) {
  const db = getTenantDb();
  const doc = await getPortioningWithLines(id);
  if (!doc) throw new Error('Porcionamiento no encontrado');
  if (doc.status === 'voided') throw new Error('El porcionamiento ya está anulado');
  // Procesado: se anula con movimiento inverso en el kardex (antes no se podía)
  const [voided] = await db.transaction(async (tx) => {
    await lockDocumentStatus(tx, 'portionings', id, [doc.status], 'El porcionamiento');
    if (doc.status === 'processed') {
      await assertPeriodOpen(tx, doc.processedAt, 'anular un documento procesado en un periodo cerrado');
      await reverseSourceMovements(tx, {
        sourceType: 'portioning',
        sourceId: id,
        legacy: { documentType: 'porcionamiento', documentNumber: `PC-${id}`, processedAt: doc.processedAt ?? null },
        voidDocumentType: 'anulacion_porcionamiento',
        voidDocumentNumber: `ANUL-PC-${id}`,
        originDest: `Anulación porcionamiento PC-${id}`,
      });
      await tx.delete(wasteLog).where(eq(wasteLog.portioningId, id));
    }
    return tx.update(portionings).set({ status: 'voided' }).where(eq(portionings.id, id)).returning();
  });

  await writeAuditLog({
    tableName: 'portionings',
    operation: 'VOID',
    recordId: id,
    beforeData: doc,
    afterData: voided,
    userId: actor?.userId,
    userName: actor?.userName,
    module: 'porcionamientos',
    description: `Anuló porcionamiento PC-${id}`,
    ipAddress: actor?.ip,
  });

  return voided;
}

export async function processPortioning(id: number, actor?: AuditActor) {
  const db = getTenantDb();
  const doc = await getPortioningWithLines(id);
  if (!doc) throw new Error('Porcionamiento no encontrado');
  if (doc.status !== 'draft') throw new Error('El porcionamiento ya fue procesado');

  const docNumber = `PC-${id}`;

  return db.transaction(async (tx) => {
    await lockDocumentStatus(tx, 'portionings', id, ['draft'], 'El porcionamiento');
    const source = await fetchItemWithUnits(tx, doc.sourceItemId);
    const inputQty = toNum(doc.inputQty);
    // Costo del insumo origen en el área donde se porciona (valorización por área)
    const sourcePrice = await areaAvgCost(tx, doc.sourceItemId, doc.areaId);

    await applyStockExit(
      {
        branchId: doc.branchId,
        itemId: doc.sourceItemId,
        areaId: doc.areaId,
        qty: inputQty,
        unitPrice: sourcePrice,
        documentType: 'porcionamiento',
        documentNumber: docNumber,
        sourceType: 'portioning', sourceId: id,
        originDest: 'Porcionamiento origen',
      },
      tx
    );

    // El costo del insumo origen (incluida la merma) se reparte entre las porciones según su peso:
    // costo por porción = costo total × equivalente / lo usado. Un precio unitario explícito manda.
    const used = doc.lines.reduce((s, l) => s + toNum(l.equivalent) * toNum(l.portionCount), 0);
    if (used > inputQty + 0.0005) {
      throw new BusinessRuleError(`Las porciones suman ${roundQty(used)} y la entrada es ${inputQty}: revisa el equivalente o el número de porciones`);
    }
    const sourceCost = inputQty * sourcePrice;
    for (const line of doc.lines) {
      const qty = toNum(line.portionCount);
      const linePrice = toNum(line.unitPrice)
        || (used > 0 ? roundMoney((sourceCost * toNum(line.equivalent)) / used) : sourcePrice);

      await applyStockEntry(
        {
          branchId: doc.branchId,
          itemId: line.targetItemId,
          areaId: doc.areaId,
          qty,
          unitPrice: linePrice,
          documentType: 'porcionamiento',
          documentNumber: docNumber,
          sourceType: 'portioning', sourceId: id,
          originDest: `Derivado de artículo ${doc.sourceItemId}`,
        },
        tx
      );
      // El costo promedio de la porción ya lo actualiza applyStockEntry (antes se recalculaba otra
      // vez aquí con el stock leído fuera de la transacción y quedaba ponderado dos veces)
    }

    const waste = used > 0 ? roundQty(inputQty - used) : toNum(doc.waste);
    if (used > 0) {
      await tx.update(portionings).set({
        outputQty: String(roundQty(used)),
        waste: String(waste),
        wastePct: String(inputQty > 0 ? roundMoney((waste / inputQty) * 100, 2) : 0),
      }).where(eq(portionings.id, id));
    }
    if (waste > 0 && source) {
      await tx.insert(wasteLog).values({
        branchId: doc.branchId,
        portioningId: id,
        itemId: doc.sourceItemId,
        areaId: doc.areaId,
        subcategoryId: source.subcategoryId!,
        date: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima' }).format(new Date()),
        usedQty: String(inputQty),
        waste: String(waste),
        wasteValue: String(roundMoney(waste * sourcePrice)),
        wastePct: String(inputQty > 0 ? roundMoney((waste / inputQty) * 100, 2) : 0),
        unit: source.ledgerUnit,
      });
    }

    const [processed] = await tx
      .update(portionings)
      .set({ status: 'processed', processedAt: new Date() })
      .where(eq(portionings.id, id))
      .returning();

    await writeAuditLog(
      {
        tableName: 'portionings',
        operation: 'PROCESS',
        recordId: id,
        beforeData: doc,
        afterData: processed,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'porcionamientos',
        description: `Porcionó artículo ${doc.sourceItemId} — Merma: ${doc.wastePct}%`,
        ipAddress: actor?.ip,
      },
      tx
    );

    return getPortioningWithLines(id, tx);
  });
}

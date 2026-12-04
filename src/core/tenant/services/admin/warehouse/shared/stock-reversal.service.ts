import { BusinessRuleError } from '@/utils/helpers';
import { and, eq, gte, isNull, lte } from 'drizzle-orm';
import { areaLedger, items, mainLedger } from '../../../../../../db/tenant/schema';
import type { TenantDb } from '../../../../../../utils/tenant-context';
import { applyStockEntry, applyStockExit } from './stock-movement.service';
import { roundMoney, toNum } from './numbers';

/**
 * Anulación con movimiento inverso (como cancelar un documento en ERPNext): se leen del kardex los
 * movimientos que generó el documento y se registra el contrario de cada uno. Nada se borra.
 *
 * - Un ingreso se revierte con una salida que NO puede dejar el área en negativo: si el insumo ya
 *   se consumió, la anulación se rechaza indicando cuál.
 * - Una salida se revierte con un ingreso al mismo costo con que salió.
 * - Movimientos anteriores a la migración 0112 (sin source_type): se ubican por tipo y número de
 *   documento y la hora en que se procesó (`legacy`).
 */
export interface ReverseSourceParams {
  sourceType: string;
  sourceId: string | number;
  legacy?: { documentType: string; documentNumber: string; processedAt: Date | null; originDest?: string };
  voidDocumentType: string;
  voidDocumentNumber: string;
  originDest: string;
  skipBatches?: boolean;
}

interface MovementRow {
  id: number;
  branchId: number;
  itemId: number;
  areaId: number;
  recordedAt: Date | null;
  entryQty: string;
  exitQty: string;
  entryPrice: string;
  exitPrice: string;
  exitValue: string;
}

async function findMovements(tx: TenantDb, p: ReverseSourceParams): Promise<MovementRow[]> {
  const cols = (t: typeof mainLedger | typeof areaLedger) => ({
    id: t.id,
    branchId: t.branchId,
    itemId: t.itemId,
    areaId: t.areaId,
    recordedAt: t.recordedAt,
    entryQty: t.entryQty,
    exitQty: t.exitQty,
    entryPrice: t.entryPrice,
    exitPrice: t.exitPrice,
    exitValue: t.exitValue,
  });
  const sourceId = String(p.sourceId);
  let rows: MovementRow[] = [
    ...(await tx.select(cols(mainLedger)).from(mainLedger)
      .where(and(eq(mainLedger.sourceType, p.sourceType), eq(mainLedger.sourceId, sourceId)))),
    ...(await tx.select(cols(areaLedger)).from(areaLedger)
      .where(and(eq(areaLedger.sourceType, p.sourceType), eq(areaLedger.sourceId, sourceId)))),
  ];

  if (!rows.length && p.legacy?.processedAt) {
    // Los movimientos de un proceso se graban en su misma transacción, antes de marcar el documento
    const to = new Date(p.legacy.processedAt.getTime() + 60_000);
    const from = new Date(p.legacy.processedAt.getTime() - 10 * 60_000);
    const legacyWhere = (t: typeof mainLedger | typeof areaLedger) => and(
      isNull(t.sourceType),
      eq(t.documentType, p.legacy!.documentType),
      eq(t.documentNumber, p.legacy!.documentNumber),
      gte(t.recordedAt, from),
      lte(t.recordedAt, to),
      ...(p.legacy!.originDest ? [eq(t.originDest, p.legacy!.originDest)] : []),
    );
    rows = [
      ...(await tx.select(cols(mainLedger)).from(mainLedger).where(legacyWhere(mainLedger))),
      ...(await tx.select(cols(areaLedger)).from(areaLedger).where(legacyWhere(areaLedger))),
    ];
  }
  return rows;
}

export async function reverseSourceMovements(tx: TenantDb, p: ReverseSourceParams) {
  const voidType = `${p.sourceType}_void`;
  const sourceId = String(p.sourceId);

  const [already] = await tx.select({ id: areaLedger.id }).from(areaLedger)
    .where(and(eq(areaLedger.sourceType, voidType), eq(areaLedger.sourceId, sourceId))).limit(1);
  const [alreadyMain] = await tx.select({ id: mainLedger.id }).from(mainLedger)
    .where(and(eq(mainLedger.sourceType, voidType), eq(mainLedger.sourceId, sourceId))).limit(1);
  if (already || alreadyMain) throw new BusinessRuleError('El documento ya fue anulado en el kardex');

  const rows = await findMovements(tx, p);
  if (!rows.length) {
    throw new BusinessRuleError('No se encontraron los movimientos de este documento en el kardex: no se puede anular automáticamente');
  }

  // Del último al primero (un porcionamiento revierte primero las porciones y luego repone el origen)
  rows.sort((a, b) => (b.recordedAt?.getTime() ?? 0) - (a.recordedAt?.getTime() ?? 0) || b.id - a.id);

  const base = {
    documentType: p.voidDocumentType,
    documentNumber: p.voidDocumentNumber,
    originDest: p.originDest,
    sourceType: voidType,
    sourceId,
  };

  for (const r of rows) {
    const entryQty = toNum(r.entryQty);
    const exitQty = toNum(r.exitQty);
    if (entryQty > 0) {
      try {
        await applyStockExit(
          {
            ...base,
            branchId: r.branchId,
            itemId: r.itemId,
            areaId: r.areaId,
            qty: entryQty,
            unitPrice: toNum(r.entryPrice),
            skipBatches: p.skipBatches,
            revertEntry: true,
          },
          tx
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!msg.startsWith('Stock insuficiente')) throw e;
        const [item] = await tx.select({ name: items.shortDescription }).from(items).where(eq(items.id, r.itemId));
        throw new BusinessRuleError(`No se puede anular: "${item?.name ?? `insumo #${r.itemId}`}" ya se usó después de este documento. ${msg}`);
      }
    }
    if (exitQty > 0) {
      const price = toNum(r.exitPrice) || roundMoney(toNum(r.exitValue) / exitQty);
      await applyStockEntry(
        { ...base, branchId: r.branchId, itemId: r.itemId, areaId: r.areaId, qty: exitQty, unitPrice: price },
        tx
      );
    }
  }
  return rows.length;
}

import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { billingDocuments } from '../../../../../db/tenant/schema';
import { getTenantDb, getTenantId } from '../../../../../utils/tenant-context';
import { resolveFacturadorConfig } from '../../../../../utils/resolve-facturador-config';
import { consultarComprobanteSunat, type ConsultarSunatResponse } from '../../../../../utils/facturador-client';
import { isValidElectronicSeries } from './billing-series.service';
import { writeAuditLog } from '../warehouse/shared/audit.service';
import type { AuditActor } from '../warehouse/types';
import { toNum } from '../warehouse/shared/numbers';

// ── Pure helpers (unit-testable & shared across B1 / B2 / B3 / B4) ────────────

const SUNAT_TYPE_MAP: Record<string, '01' | '03' | '07' | '08' | undefined> = {
  factura: '01',
  boleta: '03',
  nota_de_credito: '07',
};

/**
 * Plazo legal SUNAT en días calendario desde la fecha de emisión (hora Lima):
 * - Facturas (01) y Notas de Crédito (07): hasta 3 días calendario.
 * - Boletas de Venta (03): hasta 7 días calendario.
 */
export function getSunatLegalWindowDays(documentType: string): number {
  if (documentType === 'boleta') return 7;
  return 3;
}

export function isWithinSunatLegalWindow(
  documentType: string,
  issuedAt: Date | string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!issuedAt) return true;
  const issuedDate = issuedAt instanceof Date ? issuedAt : new Date(issuedAt);
  if (Number.isNaN(issuedDate.getTime())) return true;

  // Comparación en días calendario de Lima (UTC-5)
  const LIMA_OFFSET_MS = 5 * 60 * 60 * 1000;
  const issuedLimaDay = Math.floor((issuedDate.getTime() - LIMA_OFFSET_MS) / 86_400_000);
  const nowLimaDay = Math.floor((now.getTime() - LIMA_OFFSET_MS) / 86_400_000);
  const elapsedDays = Math.max(0, nowLimaDay - issuedLimaDay);
  return elapsedDays <= getSunatLegalWindowDays(documentType);
}

/**
 * Detecta código SUNAT 1033 ("El comprobante fue registrado previamente con otros datos" /
 * "fue informado anteriormente"). Puede deberse a un timeout nuestro previo O a colisión real
 * con otra venta — siempre debe consultarse en SUNAT antes de reenviar o reemitir.
 */
export function isSunatDuplicateCode(doc: {
  sunatCode?: string | null;
  sunatMessage?: string | null;
}): boolean {
  if (doc.sunatCode?.trim() === '1033') return true;
  const msg = (doc.sunatMessage ?? '').toLowerCase();
  return (
    msg.includes('[sunat_duplicate]') ||
    msg.includes('registrado previamente') ||
    msg.includes('fue informado anteriormente')
  );
}

export function isDefinitiveCdrRejection(doc: {
  sunatCode?: string | null;
  sunatMessage?: string | null;
}): boolean {
  const code = doc.sunatCode?.trim() ?? '';
  if (/^\d+$/.test(code)) {
    const num = Number(code);
    if (num >= 2000 && num <= 3999) return true;
  }
  return Boolean(doc.sunatMessage?.includes('[CDR_RECHAZO]'));
}

function limaIsoDate(d: Date): string {
  const lima = new Date(d.getTime() - 5 * 60 * 60 * 1000);
  return lima.toISOString().slice(0, 10);
}

// ── B2–B4 Extension Hook (no-op en B1; cambiar solo aquí al activar cola/worker) ──

export interface SunatReconcileQueueMeta {
  tenantId: number;
  documentId: number;
  documentType: string;
  documentNumber: string;
  sunatStatus: string | null;
  sunatCode: string | null;
}

/**
 * Punto único de desacople para B2 (cron horario valle), B3 (worker masterDb) y B4 (Redis/BullMQ).
 * En Fase A + B1 es un no-op para garantizar 0% overhead en el POS.
 */
export function enqueueSunatReconcile(_meta: SunatReconcileQueueMeta): void {
  // B1: 100% On-Demand (sin cola en background).
  // B2/B3: insertar/actualizar aquí en masterDb.sunat_reconcile_queue.
  // B4: publicar job aquí en BullMQ/cola externa.
}

// ── Per-document lock (evita doble ejecución concurrente en B1 y futuros B2–B4) ──

const activeDocumentLocks = new Set<string>();

async function withDocumentLock<T>(documentId: number, fn: () => Promise<T>): Promise<T> {
  let tenantId = 0;
  try {
    tenantId = getTenantId();
  } catch {
    tenantId = 0;
  }
  const key = `${tenantId}:${documentId}`;
  if (activeDocumentLocks.has(key)) {
    throw new Error('Este comprobante ya está siendo consultado o reenviado en otro proceso. Intenta en unos segundos.');
  }
  activeDocumentLocks.add(key);
  try {
    return await fn();
  } finally {
    activeDocumentLocks.delete(key);
  }
}

// ── Consult single document against SUNAT ─────────────────────────────────────

export type ConsultOutcome =
  | 'already_accepted'
  | 'reconciled_accepted'
  | 'not_in_sunat'
  | 'definitive_rejected'
  | 'unsupported'
  | 'inconclusive';

export interface ConsultDocumentResult {
  outcome: ConsultOutcome;
  message: string;
  document: typeof billingDocuments.$inferSelect;
  consult: ConsultarSunatResponse | null;
}

export async function consultDocumentSunat(
  documentId: number,
  opts?: { actor?: AuditActor; skipLock?: boolean },
): Promise<ConsultDocumentResult> {
  const run = async (): Promise<ConsultDocumentResult> => {
    const db = getTenantDb();
    const [doc] = await db.select().from(billingDocuments).where(eq(billingDocuments.id, documentId));
    if (!doc) throw new Error('Documento no encontrado');
    if (doc.status === 'voided') throw new Error('No se puede consultar un documento anulado');

    const tipoDoc = SUNAT_TYPE_MAP[doc.documentType];
    if (!tipoDoc) {
      throw new Error('Solo se pueden consultar comprobantes electrónicos (Factura, Boleta o Nota de Crédito)');
    }
    if (doc.sunatStatus === 'ACEPTADO') {
      return {
        outcome: 'already_accepted',
        message: 'El comprobante ya figura como ACEPTADO por SUNAT.',
        document: doc,
        consult: null,
      };
    }
    if (!isValidElectronicSeries(doc.documentType, doc.series)) {
      throw new Error(
        `La serie '${doc.series}' no es una serie electrónica SUNAT válida y no existe en SUNAT. Corrige la serie en Cajas y reemite.`,
      );
    }

    const { ruc } = await resolveFacturadorConfig(db, doc.branchId);
    const consult = await consultarComprobanteSunat({
      ruc,
      tipo_doc: tipoDoc,
      serie: doc.series,
      correlativo: String(doc.sequential).padStart(8, '0'),
      fecha_emision: doc.issuedAt ? limaIsoDate(new Date(doc.issuedAt)) : undefined,
      monto_total: toNum(doc.total),
      voucher_id: doc.facturadorComprobanteId ?? null,
    });

    if (!consult.supported) {
      return {
        outcome: 'unsupported',
        message: consult.message || 'La consulta de estado en SUNAT no está disponible para este entorno o tipo de documento.',
        document: doc,
        consult,
      };
    }

    if (consult.reconciled && consult.status === 'ACEPTADO') {
      const nextMessage = consult.message || 'Comprobante confirmado como ACEPTADO tras consulta directa en SUNAT.';
      const [updated] = await db
        .update(billingDocuments)
        .set({
          sunatStatus: 'ACEPTADO',
          sunatCode: consult.code ?? '0',
          sunatMessage: nextMessage,
          // Recuperar vínculo con Greenter si se había perdido en un timeout previo
          ...(consult.voucherId && !doc.facturadorComprobanteId ? { facturadorComprobanteId: consult.voucherId } : {}),
          ...(consult.hash && !doc.xmlHash ? { xmlHash: consult.hash } : {}),
          ...(consult.xmlFilename && !doc.xmlFilename ? { xmlFilename: consult.xmlFilename } : {}),
          updatedAt: new Date(),
        })
        .where(eq(billingDocuments.id, doc.id))
        .returning();

      // Si es una Nota de Crédito de anulación, sincronizar también el documento padre anulado
      if (doc.documentType === 'nota_de_credito' && doc.referencedDocumentId != null) {
        await db
          .update(billingDocuments)
          .set({
            voidedSunatStatus: 'ACEPTADO',
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(billingDocuments.id, doc.referencedDocumentId),
              eq(billingDocuments.voidedTicket, doc.documentNumber),
            ),
          );
      }

      await writeAuditLog({
        tableName: 'billing_documents',
        operation: 'UPDATE',
        recordId: doc.id,
        module: 'facturacion',
        description: `Conciliación SUNAT: ${doc.documentNumber} confirmado como ACEPTADO`,
        beforeData: {
          sunatStatus: doc.sunatStatus,
          sunatCode: doc.sunatCode,
          facturadorComprobanteId: doc.facturadorComprobanteId,
        },
        afterData: {
          sunatStatus: 'ACEPTADO',
          sunatCode: consult.code ?? '0',
          hasCdr: consult.hasCdr,
          facturadorComprobanteId: updated.facturadorComprobanteId,
        },
        userId: opts?.actor?.userId,
        userName: opts?.actor?.userName,
      });

      return {
        outcome: 'reconciled_accepted',
        message: consult.hasCdr
          ? `${doc.documentNumber} confirmado como ACEPTADO en SUNAT y CDR oficial descargado.`
          : `${doc.documentNumber} confirmado como ACEPTADO en SUNAT.`,
        document: updated,
        consult,
      };
    }

    if (consult.mismatchOrRejected) {
      const rejectMsg = consult.message || 'SUNAT confirmó que este comprobante está rechazado o dado de baja.';
      const [updated] = await db
        .update(billingDocuments)
        .set({
          sunatStatus: 'RECHAZADO',
          sunatCode: consult.code ?? doc.sunatCode,
          sunatMessage: `[CDR_RECHAZO] — ${rejectMsg}`,
          updatedAt: new Date(),
        })
        .where(eq(billingDocuments.id, doc.id))
        .returning();

      await writeAuditLog({
        tableName: 'billing_documents',
        operation: 'UPDATE',
        recordId: doc.id,
        module: 'facturacion',
        description: `Conciliación SUNAT: ${doc.documentNumber} confirmado como RECHAZADO/BAJA`,
        beforeData: { sunatStatus: doc.sunatStatus, sunatCode: doc.sunatCode },
        afterData: { sunatStatus: 'RECHAZADO', sunatCode: updated.sunatCode, sunatMessage: updated.sunatMessage },
        userId: opts?.actor?.userId,
        userName: opts?.actor?.userName,
      });

      return {
        outcome: 'definitive_rejected',
        message: rejectMsg,
        document: updated,
        consult,
      };
    }

    if (consult.existsInSunat === false) {
      return {
        outcome: 'not_in_sunat',
        message: consult.message || 'El comprobante aún no figura registrado en SUNAT.',
        document: doc,
        consult,
      };
    }

    return {
      outcome: 'inconclusive',
      message: consult.message || 'No se pudo determinar el estado definitivo en SUNAT.',
      document: doc,
      consult,
    };
  };

  return opts?.skipLock ? run() : withDocumentLock(documentId, run);
}

// ── Reconcile single document (consult first, resend only if safe) ────────────

export type ReconcileDocumentOutcome =
  | 'reconciled_accepted'
  | 'resent_accepted'
  | 'definitive_rejected'
  | 'expired_window'
  | 'duplicate_unverified'
  | 'still_pending'
  | 'skipped';

export interface ReconcileDocumentResult {
  documentId: number;
  documentNumber: string;
  outcome: ReconcileDocumentOutcome;
  message: string;
}

export async function reconcileDocument(
  documentId: number,
  opts?: {
    actor?: AuditActor;
    allowResend?: boolean;
    resendFn?: (id: number) => Promise<{ document: typeof billingDocuments.$inferSelect }>;
  },
): Promise<ReconcileDocumentResult> {
  return withDocumentLock(documentId, async () => {
    const db = getTenantDb();
    const [doc] = await db.select().from(billingDocuments).where(eq(billingDocuments.id, documentId));
    if (!doc) throw new Error('Documento no encontrado');

    if (doc.status === 'voided' || doc.sunatStatus === 'ACEPTADO' || !SUNAT_TYPE_MAP[doc.documentType]) {
      return {
        documentId: doc.id,
        documentNumber: doc.documentNumber,
        outcome: 'skipped',
        message: 'Documento no elegible para conciliación.',
      };
    }

    if (!isValidElectronicSeries(doc.documentType, doc.series) || isDefinitiveCdrRejection(doc)) {
      return {
        documentId: doc.id,
        documentNumber: doc.documentNumber,
        outcome: 'definitive_rejected',
        message: 'Rechazo definitivo o serie inválida: debe anularse y emitirse un número nuevo.',
      };
    }

    // 1. Consultar primero en SUNAT (Producción)
    const consultRes = await consultDocumentSunat(documentId, { actor: opts?.actor, skipLock: true });
    if (consultRes.outcome === 'reconciled_accepted' || consultRes.outcome === 'already_accepted') {
      return {
        documentId: doc.id,
        documentNumber: doc.documentNumber,
        outcome: 'reconciled_accepted',
        message: consultRes.message,
      };
    }

    if (consultRes.outcome === 'definitive_rejected') {
      return {
        documentId: doc.id,
        documentNumber: doc.documentNumber,
        outcome: 'definitive_rejected',
        message: consultRes.message,
      };
    }

    // Si SUNAT reportó 1033 (ya informado) y no pudimos confirmar por API (ej. boleta sin credenciales Validez),
    // nunca reenviar a ciegas para evitar duplicar o insistir en un correlativo ocupado.
    if (isSunatDuplicateCode(doc) && consultRes.outcome === 'unsupported') {
      return {
        documentId: doc.id,
        documentNumber: doc.documentNumber,
        outcome: 'duplicate_unverified',
        message:
          'SUNAT reportó código 1033 (ya informado) y no hay credenciales de Validez CPE para verificarlo automáticamente. Verifica en Portal SOL antes de anular o reemitir.',
      };
    }

    if (isSunatDuplicateCode(doc) && consultRes.outcome === 'not_in_sunat') {
      // En Boletas, estadoCp = 0 con nuestra fecha/monto tras un 1033 significa que el comprobante
      // existente en SUNAT tiene OTROS datos (otra fecha o monto) → colisión real de correlativo.
      return {
        documentId: doc.id,
        documentNumber: doc.documentNumber,
        outcome: 'definitive_rejected',
        message:
          'SUNAT indicó código 1033 y la consulta de validez no coincide con la fecha/monto de esta venta. Ese correlativo pertenece a otro comprobante en SUNAT: anula y emite con un número nuevo.',
      };
    }

    // 2. Solo si SUNAT dice que NO existe (o consulta no soportada en Beta) y allowResend es true
    if (opts?.allowResend && opts.resendFn) {
      if (consultRes.outcome === 'not_in_sunat' && !isWithinSunatLegalWindow(doc.documentType, doc.issuedAt)) {
        const days = getSunatLegalWindowDays(doc.documentType);
        return {
          documentId: doc.id,
          documentNumber: doc.documentNumber,
          outcome: 'expired_window',
          message: `No existe en SUNAT y superó el plazo legal de ${days} días. Anula y emite con fecha actual.`,
        };
      }

      const resent = await opts.resendFn(documentId);
      if (resent.document.sunatStatus === 'ACEPTADO') {
        return {
          documentId: doc.id,
          documentNumber: doc.documentNumber,
          outcome: 'resent_accepted',
          message: `${doc.documentNumber} reenviado y aceptado por SUNAT.`,
        };
      }
      return {
        documentId: doc.id,
        documentNumber: doc.documentNumber,
        outcome: isDefinitiveCdrRejection(resent.document) ? 'definitive_rejected' : 'still_pending',
        message: resent.document.sunatMessage || 'El documento sigue pendiente tras el reintento.',
      };
    }

    return {
      documentId: doc.id,
      documentNumber: doc.documentNumber,
      outcome: 'still_pending',
      message: consultRes.message,
    };
  });
}

// ── Batch reconciliation for current tenant (B1 On-Demand + reutilizable por B2–B4) ──

export interface BatchReconcileResult {
  processed: number;
  reconciled: number;
  resent: number;
  rejected: number;
  expired: number;
  stillPending: number;
  circuitBroken: boolean;
  items: ReconcileDocumentResult[];
}

export function isNetworkOrTimeoutError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('facturador no disponible') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('econnrefused') ||
    msg.includes('fetch failed') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504') ||
    msg.includes('could not connect')
  );
}

export async function reconcilePendingForCurrentTenant(opts: {
  branchId?: number;
  limit?: number;
  concurrency?: number;
  actor?: AuditActor;
  resendFn: (id: number) => Promise<{ document: typeof billingDocuments.$inferSelect }>;
}): Promise<BatchReconcileResult> {
  const db = getTenantDb();
  const limit = Math.min(30, Math.max(1, opts.limit ?? 15));
  const concurrency = Math.min(3, Math.max(1, opts.concurrency ?? 2));
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);

  const conditions = [
    eq(billingDocuments.status, 'issued'),
    inArray(billingDocuments.documentType, ['factura', 'boleta', 'nota_de_credito']),
    inArray(billingDocuments.sunatStatus, ['ERROR', 'RECHAZADO']),
    gte(billingDocuments.issuedAt, tenDaysAgo),
  ];
  if (opts.branchId) {
    conditions.push(eq(billingDocuments.branchId, opts.branchId));
  }

  const candidates = await db
    .select({
      id: billingDocuments.id,
      documentType: billingDocuments.documentType,
      series: billingDocuments.series,
      documentNumber: billingDocuments.documentNumber,
      sunatCode: billingDocuments.sunatCode,
      sunatMessage: billingDocuments.sunatMessage,
    })
    .from(billingDocuments)
    .where(and(...conditions))
    .orderBy(desc(billingDocuments.issuedAt))
    .limit(limit * 2);

  // Filtrar solo los elegibles (serie electrónica válida y no rechazo CDR definitivo 2000-3999)
  const eligible = candidates
    .filter((d) => isValidElectronicSeries(d.documentType, d.series) && !isDefinitiveCdrRejection(d))
    .slice(0, limit);

  const result: BatchReconcileResult = {
    processed: 0,
    reconciled: 0,
    resent: 0,
    rejected: 0,
    expired: 0,
    stillPending: 0,
    circuitBroken: false,
    items: [],
  };

  let consecutiveNetworkFailures = 0;
  let index = 0;

  const worker = async () => {
    while (index < eligible.length) {
      if (consecutiveNetworkFailures >= 3) {
        result.circuitBroken = true;
        return;
      }
      const current = eligible[index++];
      if (!current) return;

      try {
        const itemRes = await reconcileDocument(current.id, {
          actor: opts.actor,
          allowResend: true,
          resendFn: opts.resendFn,
        });
        consecutiveNetworkFailures = 0;
        result.processed++;
        result.items.push(itemRes);

        if (itemRes.outcome === 'reconciled_accepted') result.reconciled++;
        else if (itemRes.outcome === 'resent_accepted') result.resent++;
        else if (itemRes.outcome === 'definitive_rejected') result.rejected++;
        else if (itemRes.outcome === 'expired_window') result.expired++;
        else result.stillPending++;
      } catch (err) {
        result.processed++;
        const msg = err instanceof Error ? err.message : 'Error al conciliar comprobante';
        if (isNetworkOrTimeoutError(err)) {
          consecutiveNetworkFailures++;
          if (consecutiveNetworkFailures >= 3) {
            result.circuitBroken = true;
          }
        } else {
          consecutiveNetworkFailures = 0;
        }
        result.stillPending++;
        result.items.push({
          documentId: current.id,
          documentNumber: current.documentNumber,
          outcome: 'still_pending',
          message: msg,
        });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, eligible.length)) }, () => worker()));
  return result;
}

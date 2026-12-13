import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import { billingDocumentReprints, billingDocuments, cashSessions, users } from '@/db/tenant/schema';
import { getTenantDb } from '@/utils/tenant-context';
import { resolveForRegister } from '../config-local/activation.service';
import { authorizeByPassword } from './security-auth.service';
import { writeAuditLog } from '../warehouse/shared/audit.service';

export interface RegisterReprintInput {
  billingDocumentId: number;
  channel?: 'thermal' | 'pdf';
  reason?: string | null;
  password?: string | null;
  registerId?: number | null;
  userId?: number;
  username?: string;
}

/**
 * Registra una reimpresión auditada de un comprobante de venta (Boleta / Factura / Ticket).
 * Incrementa `billing_documents.reprint_count` y devuelve `copyNumber` para estampar `*** COPIA #N ***`.
 * Si la caja tiene activa `PASSWORD_REPRINT_COMPROBANTE`, exige PIN/contraseña de supervisor.
 */
export async function registerBillingDocumentReprint(input: RegisterReprintInput) {
  const db = getTenantDb();

  const [doc] = await db
    .select()
    .from(billingDocuments)
    .where(eq(billingDocuments.id, input.billingDocumentId))
    .limit(1);

  if (!doc) {
    throw new Error('Comprobante no encontrado');
  }

  // Determinar si la caja activa exige PIN/contraseña para reimprimir comprobantes
  let effectiveRegisterId = input.registerId ?? null;
  if (!effectiveRegisterId && input.userId) {
    const [openSession] = await db
      .select({ registerId: cashSessions.registerId })
      .from(cashSessions)
      .where(and(eq(cashSessions.userId, input.userId), eq(cashSessions.status, 'open')))
      .limit(1);
    effectiveRegisterId = openSession?.registerId ?? null;
  }

  let requiresPassword = false;
  if (effectiveRegisterId) {
    const acts = await resolveForRegister(effectiveRegisterId);
    requiresPassword = Boolean(acts['PASSWORD_REPRINT_COMPROBANTE']);
  }

  let authorizedById: number | null = null;
  if (requiresPassword) {
    const secret = (input.password ?? '').trim();
    if (!secret) {
      const err: any = new Error('Se requiere PIN o contraseña de supervisor para reimprimir este comprobante');
      err.code = 'PASSWORD_REQUIRED';
      throw err;
    }
    const auth = await authorizeByPassword('seguridad.autorizar_reimprimir_comprobante', secret);
    if (!auth) {
      const err: any = new Error('PIN o contraseña de supervisor incorrectos o sin permiso para reimprimir comprobantes');
      err.code = 'INVALID_PASSWORD';
      throw err;
    }
    authorizedById = auth.userId;
  }

  const channel: 'thermal' | 'pdf' = input.channel === 'pdf' ? 'pdf' : 'thermal';
  const documentNumber = doc.fullNumber || `${doc.series}-${String(doc.correlative ?? '').padStart(8, '0')}`;

  const result = await db.transaction(async (tx) => {
    const [updatedDoc] = await tx
      .update(billingDocuments)
      .set({
        reprintCount: sql`${billingDocuments.reprintCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(billingDocuments.id, doc.id))
      .returning({ reprintCount: billingDocuments.reprintCount });

    const copyNumber = updatedDoc?.reprintCount ?? (doc.reprintCount ?? 0) + 1;

    const [log] = await tx
      .insert(billingDocumentReprints)
      .values({
        branchId: doc.branchId,
        billingDocumentId: doc.id,
        orderId: doc.orderId,
        documentNumber,
        copyNumber,
        channel,
        reason: input.reason?.trim() || null,
        reprintedById: input.userId ?? null,
        authorizedById,
      })
      .returning();

    return { log, copyNumber };
  });

  await writeAuditLog({
    branchId: doc.branchId,
    tableName: 'billing_document_reprints',
    recordId: result.log.id,
    operation: 'CREATE',
    userId: input.userId ?? null,
    username: input.username ?? null,
    afterData: {
      billingDocumentId: doc.id,
      documentNumber,
      copyNumber: result.copyNumber,
      channel,
      reason: input.reason?.trim() || null,
      authorizedById,
    },
  }).catch(() => {});

  return {
    reprintId: result.log.id,
    billingDocumentId: doc.id,
    documentNumber,
    copyNumber: result.copyNumber,
    reprintCount: result.copyNumber,
    reprintedAt: result.log.reprintedAt,
  };
}

export async function listBillingDocumentReprints(params: {
  branchId?: number;
  billingDocumentId?: number;
  from?: string;
  to?: string;
  limit?: number;
}) {
  const db = getTenantDb();
  const conditions = [];
  if (params.branchId) conditions.push(eq(billingDocumentReprints.branchId, params.branchId));
  if (params.billingDocumentId) conditions.push(eq(billingDocumentReprints.billingDocumentId, params.billingDocumentId));
  if (params.from) conditions.push(gte(billingDocumentReprints.reprintedAt, new Date(params.from)));
  if (params.to) conditions.push(lte(billingDocumentReprints.reprintedAt, new Date(params.to)));

  const rows = await db
    .select({
      id: billingDocumentReprints.id,
      branchId: billingDocumentReprints.branchId,
      billingDocumentId: billingDocumentReprints.billingDocumentId,
      orderId: billingDocumentReprints.orderId,
      documentNumber: billingDocumentReprints.documentNumber,
      copyNumber: billingDocumentReprints.copyNumber,
      channel: billingDocumentReprints.channel,
      reason: billingDocumentReprints.reason,
      reprintedById: billingDocumentReprints.reprintedById,
      authorizedById: billingDocumentReprints.authorizedById,
      reprintedAt: billingDocumentReprints.reprintedAt,
      reprintedByName: users.name,
    })
    .from(billingDocumentReprints)
    .leftJoin(users, eq(users.id, billingDocumentReprints.reprintedById))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(billingDocumentReprints.reprintedAt))
    .limit(Math.min(params.limit ?? 100, 300));

  return rows;
}

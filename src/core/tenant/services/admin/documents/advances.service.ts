import { and, desc, eq, gt, ilike, isNull, or, sql } from 'drizzle-orm';
import {
  billingDocuments,
  cashMovements,
  cashSessions,
  customerAdvanceApplications,
  customerAdvances,
  customerAdvanceSequences,
  orders,
  paymentMethods,
  users,
} from '../../../../../db/tenant/schema';
import { getTenantDb } from '../../../../../utils/tenant-context';
import { writeAuditLog } from '../warehouse/shared/audit.service';
import type { AuditActor } from '../warehouse/types';
import { resolveForRegister } from '../config-local/activation.service';
import { authorizeByPassword } from './security-auth.service';
import { getActiveSessionForUserInBranch, recomputeSessionTotals } from './cash.service';
import { createAdvanceBillingDocument } from './billing.service';

function toNum(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function round2(n: number): string {
  return (Math.round(n * 100) / 100).toFixed(2);
}

type TxClient = Parameters<Parameters<ReturnType<typeof getTenantDb>['transaction']>[0]>[0];

async function nextAdvanceCode(tx: TxClient, branchId: number): Promise<string> {
  const year = new Date().getFullYear();
  const [row] = await tx
    .insert(customerAdvanceSequences)
    .values({ branchId, year, lastSequence: 1 })
    .onConflictDoUpdate({
      target: [customerAdvanceSequences.branchId, customerAdvanceSequences.year],
      set: { lastSequence: sql`${customerAdvanceSequences.lastSequence} + 1` },
    })
    .returning({ lastSequence: customerAdvanceSequences.lastSequence });

  return `ANT-${year}-${row.lastSequence.toString().padStart(5, '0')}`;
}

async function resolveActorName(actor?: AuditActor): Promise<string> {
  if (actor?.userName) return actor.userName;
  if (actor?.userId) {
    const db = getTenantDb();
    const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, actor.userId));
    if (u?.name) return u.name;
  }
  return 'sistema';
}

export interface CreateAdvanceInput {
  branchId: number;
  sessionId?: number;
  customerId?: number | null;
  customerName: string;
  customerDocType?: string | null;
  customerDocNumber?: string | null;
  customerPhone?: string | null;
  amount: number;
  currency?: string;
  paymentMethodId?: number | null;
  paymentMethod?: string | null;
  reference?: string | null;
  reservationId?: number | null;
  notes?: string | null;
  expiresAt?: string | null;
  documentType?: 'none' | 'factura' | 'boleta' | 'nota_de_venta';
  buyerAddress?: string | null;
  buyerEmail?: string | null;
}

export async function createAdvance(input: CreateAdvanceInput, actor?: AuditActor) {
  const db = getTenantDb();
  const customerName = (input.customerName ?? '').trim();
  if (!customerName) throw new Error('Ingresa el nombre del cliente para registrar el anticipo');
  if (!Number.isFinite(input.amount) || input.amount <= 0) throw new Error('El monto del anticipo debe ser mayor a 0');

  const session = input.sessionId
    ? (await db.select().from(cashSessions).where(eq(cashSessions.id, input.sessionId)))[0]
    : await getActiveSessionForUserInBranch(actor?.userId, input.branchId);
  if (!session) throw new Error('Necesitas un turno de caja abierto para registrar un anticipo');
  if (session.status !== 'open') throw new Error('El turno de caja seleccionado está cerrado');

  if (session.registerId != null) {
    const acts = await resolveForRegister(session.registerId);
    if (!acts.ENABLE_CUSTOMER_ADVANCES) {
      throw new Error('El módulo de Anticipos no está habilitado para esta caja');
    }
  }

  let pmName = input.paymentMethod?.trim() || 'Efectivo';
  let pmId = input.paymentMethodId ?? null;
  let isCash = true;
  if (pmId) {
    const [pm] = await db.select().from(paymentMethods).where(eq(paymentMethods.id, pmId));
    if (pm) {
      pmName = pm.name;
      isCash = pm.isCash;
    }
  } else if (pmName) {
    const [pm] = await db.select().from(paymentMethods).where(ilike(paymentMethods.name, pmName)).limit(1);
    if (pm) {
      pmId = pm.id;
      pmName = pm.name;
      isCash = pm.isCash;
    } else {
      const low = pmName.toLowerCase();
      isCash = low === 'efectivo' || low === 'cash' || low === '';
    }
  }

  const actorName = await resolveActorName(actor);
  const amountStr = round2(input.amount);
  const currency = (input.currency || 'PEN').toUpperCase().slice(0, 3);

  const created = await db.transaction(async (tx) => {
    const code = await nextAdvanceCode(tx, session.branchId);

    const [movement] = await tx
      .insert(cashMovements)
      .values({
        sessionId: session.id,
        movementType: 'income',
        concept: `Anticipo ${code} — ${customerName}`.slice(0, 200),
        amount: amountStr,
        paymentMethod: pmName,
        isCash,
        reference: input.reference?.trim().slice(0, 100) || code,
        receiptNumber: code,
        beneficiaryName: customerName.slice(0, 150),
        beneficiaryDoc: input.customerDocNumber?.trim().slice(0, 25) || null,
        createdBy: actorName,
      })
      .returning();

    const updatedSession = await recomputeSessionTotals(tx, session.id);

    const [advance] = await tx
      .insert(customerAdvances)
      .values({
        branchId: session.branchId,
        code,
        customerId: input.customerId ?? null,
        customerName: customerName.slice(0, 150),
        customerDocType: input.customerDocType?.trim().slice(0, 20) || null,
        customerDocNumber: input.customerDocNumber?.trim().slice(0, 25) || null,
        customerPhone: input.customerPhone?.trim().slice(0, 30) || null,
        amount: amountStr,
        appliedAmount: '0.00',
        refundedAmount: '0.00',
        balance: amountStr,
        currency,
        paymentMethodId: pmId,
        paymentMethod: pmName,
        reference: input.reference?.trim().slice(0, 100) || null,
        cashSessionId: session.id,
        cashMovementId: movement.id,
        reservationId: input.reservationId ?? null,
        status: 'available',
        notes: input.notes?.trim() || null,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        createdBy: actorName,
      })
      .returning();

    await writeAuditLog({
      tableName: 'customer_advances',
      operation: 'INSERT',
      recordId: advance.id,
      afterData: advance,
      userId: actor?.userId,
      userName: actorName,
      module: 'caja',
      description: `Anticipo registrado [${code}] de ${customerName} por S/ ${amountStr} (${pmName})`,
      ipAddress: actor?.ip ?? null,
    });

    return { advance, movement, session: updatedSession };
  });

  // Emisión fiscal / comprobante de anticipo si el usuario seleccionó boleta, factura o nota_de_venta
  let billingDocument: typeof billingDocuments.$inferSelect | null = null;
  if (input.documentType && input.documentType !== 'none' && session.registerId != null) {
    billingDocument = await createAdvanceBillingDocument({
      branchId: session.branchId,
      registerId: session.registerId,
      documentType: input.documentType,
      advanceCode: created.advance.code,
      amount: input.amount,
      currency,
      buyerDocType: input.customerDocType,
      buyerDocNumber: input.customerDocNumber,
      buyerName: customerName,
      buyerAddress: input.buyerAddress,
      buyerEmail: input.buyerEmail,
      notes: input.notes,
      createdBy: actorName,
    });

    if (billingDocument) {
      const [linked] = await db
        .update(customerAdvances)
        .set({ billingDocumentId: billingDocument.id, updatedAt: new Date() })
        .where(eq(customerAdvances.id, created.advance.id))
        .returning();
      return { ...created, advance: linked, billingDocument };
    }
  }

  return { ...created, billingDocument };
}

export async function listAdvances(filters: {
  branchId?: number;
  status?: string;
  customerId?: number;
  search?: string;
  onlyAvailable?: boolean;
}) {
  const db = getTenantDb();
  const conditions = [];
  if (filters.branchId) conditions.push(eq(customerAdvances.branchId, filters.branchId));
  if (filters.customerId) conditions.push(eq(customerAdvances.customerId, filters.customerId));
  if (filters.onlyAvailable) {
    conditions.push(gt(customerAdvances.balance, '0'));
    conditions.push(or(eq(customerAdvances.status, 'available'), eq(customerAdvances.status, 'partially_applied')));
  } else if (filters.status && filters.status !== 'all') {
    conditions.push(eq(customerAdvances.status, filters.status as typeof customerAdvances.$inferSelect['status']));
  }
  if (filters.search?.trim()) {
    const q = `%${filters.search.trim()}%`;
    conditions.push(or(
      ilike(customerAdvances.code, q),
      ilike(customerAdvances.customerName, q),
      ilike(customerAdvances.customerDocNumber, q),
      ilike(customerAdvances.customerPhone, q),
    ));
  }

  const rawRows = await db
    .select({
      advance: customerAdvances,
      billingDocumentType: billingDocuments.documentType,
      billingDocumentNumber: billingDocuments.documentNumber,
    })
    .from(customerAdvances)
    .leftJoin(billingDocuments, eq(customerAdvances.billingDocumentId, billingDocuments.id))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(customerAdvances.createdAt), desc(customerAdvances.id))
    .limit(300);

  const rows = rawRows.map((r) => ({
    ...r.advance,
    billingDocumentType: r.billingDocumentType ?? null,
    billingDocumentNumber: r.billingDocumentNumber ?? null,
  }));

  let availableCount = 0;
  let availableTotal = 0;
  let appliedTotal = 0;
  let refundedTotal = 0;
  for (const r of rows) {
    const bal = toNum(r.balance);
    if (bal > 0 && (r.status === 'available' || r.status === 'partially_applied')) {
      availableCount += 1;
      availableTotal += bal;
    }
    appliedTotal += toNum(r.appliedAmount);
    refundedTotal += toNum(r.refundedAmount);
  }

  return {
    rows,
    kpis: {
      totalCount: rows.length,
      availableCount,
      availableTotal: Number(round2(availableTotal)),
      appliedTotal: Number(round2(appliedTotal)),
      refundedTotal: Number(round2(refundedTotal)),
    },
  };
}

export async function getAdvanceById(id: number) {
  const db = getTenantDb();
  const [advance] = await db.select().from(customerAdvances).where(eq(customerAdvances.id, id));
  if (!advance) return null;

  const applications = await db
    .select({
      id: customerAdvanceApplications.id,
      advanceId: customerAdvanceApplications.advanceId,
      orderId: customerAdvanceApplications.orderId,
      splitId: customerAdvanceApplications.splitId,
      billingDocumentId: customerAdvanceApplications.billingDocumentId,
      cashSessionId: customerAdvanceApplications.cashSessionId,
      amount: customerAdvanceApplications.amount,
      appliedBy: customerAdvanceApplications.appliedBy,
      appliedAt: customerAdvanceApplications.appliedAt,
      reversedAt: customerAdvanceApplications.reversedAt,
      reversedReason: customerAdvanceApplications.reversedReason,
      orderTrackingCode: orders.trackingCode,
    })
    .from(customerAdvanceApplications)
    .leftJoin(orders, eq(customerAdvanceApplications.orderId, orders.id))
    .where(eq(customerAdvanceApplications.advanceId, id))
    .orderBy(desc(customerAdvanceApplications.appliedAt));

  return { ...advance, applications };
}

// Aplica parte o el 100% del saldo de un anticipo a un pedido/split.
// Regla contable crítica: NO crea un ingreso en cash_movements (el dinero ya entró en el turno original).
export async function applyAdvanceToOrder(
  advanceId: number,
  input: { orderId: string; splitId?: number | null; amount: number; billingDocumentId?: number | null; sessionId?: number },
  actor?: AuditActor,
) {
  const db = getTenantDb();
  if (!Number.isFinite(input.amount) || input.amount <= 0) throw new Error('El monto a aplicar debe ser mayor a 0');

  const [advance] = await db.select().from(customerAdvances).where(eq(customerAdvances.id, advanceId));
  if (!advance) throw new Error('Anticipo no encontrado');
  if (advance.status === 'refunded' || advance.status === 'voided' || advance.status === 'applied') {
    throw new Error('Este anticipo ya no tiene saldo disponible');
  }
  const currentBalance = toNum(advance.balance);
  if (input.amount > currentBalance + 0.009) {
    throw new Error(`El monto a aplicar (S/ ${round2(input.amount)}) supera el saldo disponible del anticipo (S/ ${round2(currentBalance)})`);
  }

  const [order] = await db.select().from(orders).where(eq(orders.id, input.orderId));
  if (!order) throw new Error('Pedido no encontrado');
  if (order.status === 'cancelled') throw new Error('No se puede aplicar un anticipo a un pedido anulado');

  const session = input.sessionId
    ? (await db.select().from(cashSessions).where(eq(cashSessions.id, input.sessionId)))[0]
    : await getActiveSessionForUserInBranch(actor?.userId, order.branchId);
  if (!session || session.status !== 'open') {
    throw new Error('Necesitas un turno de caja abierto para aplicar el anticipo');
  }

  const actorName = await resolveActorName(actor);
  const applyAmt = Math.min(input.amount, currentBalance);
  const nextApplied = toNum(advance.appliedAmount) + applyAmt;
  const nextBalance = Math.max(0, currentBalance - applyAmt);
  const nextStatus = nextBalance <= 0.009 ? 'applied' : 'partially_applied';

  return db.transaction(async (tx) => {
    const [application] = await tx
      .insert(customerAdvanceApplications)
      .values({
        advanceId,
        orderId: input.orderId,
        splitId: input.splitId ?? null,
        billingDocumentId: input.billingDocumentId ?? null,
        cashSessionId: session.id,
        amount: round2(applyAmt),
        appliedBy: actorName,
      })
      .returning();

    const [updatedAdvance] = await tx
      .update(customerAdvances)
      .set({
        appliedAmount: round2(nextApplied),
        balance: round2(nextBalance),
        status: nextStatus,
        updatedAt: new Date(),
      })
      .where(eq(customerAdvances.id, advanceId))
      .returning();

    await writeAuditLog({
      tableName: 'customer_advance_applications',
      operation: 'INSERT',
      recordId: application.id,
      afterData: application,
      userId: actor?.userId,
      userName: actorName,
      module: 'caja',
      description: `Anticipo ${advance.code} aplicado al pedido #${order.trackingCode ?? order.id} por S/ ${round2(applyAmt)} (saldo restante S/ ${round2(nextBalance)})`,
      ipAddress: actor?.ip ?? null,
    });

    return { advance: updatedAdvance, application };
  });
}

// Devolución o anulación controlada del saldo disponible de un anticipo.
// Genera un egreso real en el turno de caja abierto y marca el anticipo como refunded/voided.
export async function refundAdvance(
  advanceId: number,
  input: { amount?: number; reason: string; password?: string; sessionId?: number },
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const reason = (input.reason ?? '').trim();
  if (!reason) throw new Error('Indica el motivo de la devolución/anulación del anticipo');

  const [advance] = await db.select().from(customerAdvances).where(eq(customerAdvances.id, advanceId));
  if (!advance) throw new Error('Anticipo no encontrado');
  const currentBalance = toNum(advance.balance);
  if (currentBalance <= 0) throw new Error('El anticipo no tiene saldo disponible para devolver');

  const refundAmt = input.amount != null ? input.amount : currentBalance;
  if (!Number.isFinite(refundAmt) || refundAmt <= 0 || refundAmt > currentBalance + 0.009) {
    throw new Error(`El monto a devolver debe estar entre S/ 0.01 y S/ ${round2(currentBalance)}`);
  }

  const session = input.sessionId
    ? (await db.select().from(cashSessions).where(eq(cashSessions.id, input.sessionId)))[0]
    : await getActiveSessionForUserInBranch(actor?.userId, advance.branchId);
  if (!session || session.status !== 'open') {
    throw new Error('Necesitas un turno de caja abierto para devolver el anticipo');
  }

  let authorizedById: number | null = null;
  const acts = session.registerId != null ? await resolveForRegister(session.registerId) : {};
  if (acts.PASSWORD_REFUND_ADVANCE ?? true) {
    const pwd = (input.password ?? '').trim();
    if (!pwd) throw new Error('Se requiere contraseña de supervisor para devolver o anular un anticipo');
    const auth = (await authorizeByPassword('caja.devolver_anticipo', pwd))
      ?? (await authorizeByPassword('seguridad.autorizar_cierre_turno', pwd));
    if (!auth) throw new Error('Contraseña de autorización inválida');
    authorizedById = auth.userId;
  }

  const actorName = await resolveActorName(actor);
  const nextRefunded = toNum(advance.refundedAmount) + refundAmt;
  const nextBalance = Math.max(0, currentBalance - refundAmt);
  const nextStatus = toNum(advance.appliedAmount) === 0 && nextBalance <= 0.009
    ? 'voided'
    : (nextBalance <= 0.009 ? 'refunded' : 'partially_applied');

  return db.transaction(async (tx) => {
    const [refundMovement] = await tx
      .insert(cashMovements)
      .values({
        sessionId: session.id,
        movementType: 'expense',
        concept: `Devolución anticipo ${advance.code} — ${advance.customerName} (${reason})`.slice(0, 200),
        amount: round2(refundAmt),
        paymentMethod: 'Efectivo',
        isCash: true,
        reference: advance.code,
        beneficiaryName: advance.customerName,
        beneficiaryDoc: advance.customerDocNumber,
        createdBy: actorName,
      })
      .returning();

    const updatedSession = await recomputeSessionTotals(tx, session.id);

    const [updatedAdvance] = await tx
      .update(customerAdvances)
      .set({
        refundedAmount: round2(nextRefunded),
        balance: round2(nextBalance),
        status: nextStatus,
        refundedAt: new Date(),
        refundedBy: actorName,
        refundReason: reason.slice(0, 200),
        refundCashMovementId: refundMovement.id,
        authorizedById,
        updatedAt: new Date(),
      })
      .where(eq(customerAdvances.id, advanceId))
      .returning();

    await writeAuditLog({
      tableName: 'customer_advances',
      operation: 'VOID',
      recordId: advanceId,
      beforeData: advance,
      afterData: updatedAdvance,
      userId: actor?.userId,
      userName: actorName,
      module: 'caja',
      description: `Devolución de anticipo ${advance.code} por S/ ${round2(refundAmt)} — Motivo: ${reason}`,
      ipAddress: actor?.ip ?? null,
    });

    return { advance: updatedAdvance, refundMovement, session: updatedSession };
  });
}

// Reverso automático cuando se anula un pedido que tenía anticipos aplicados: devuelve el saldo al cliente.
export async function reverseOrderAdvanceApplications(orderId: string, reason: string, actor?: AuditActor) {
  const db = getTenantDb();
  const activeApps = await db
    .select()
    .from(customerAdvanceApplications)
    .where(and(eq(customerAdvanceApplications.orderId, orderId), isNull(customerAdvanceApplications.reversedAt)));
  if (activeApps.length === 0) return { reversedCount: 0 };

  const actorName = await resolveActorName(actor);
  await db.transaction(async (tx) => {
    for (const app of activeApps) {
      const [adv] = await tx.select().from(customerAdvances).where(eq(customerAdvances.id, app.advanceId));
      if (!adv) continue;
      const amt = toNum(app.amount);
      const nextApplied = Math.max(0, toNum(adv.appliedAmount) - amt);
      const nextBalance = toNum(adv.balance) + amt;
      const nextStatus = nextApplied <= 0.009 && toNum(adv.refundedAmount) <= 0.009
        ? 'available'
        : 'partially_applied';

      await tx
        .update(customerAdvanceApplications)
        .set({ reversedAt: new Date(), reversedReason: reason.slice(0, 200) })
        .where(eq(customerAdvanceApplications.id, app.id));

      await tx
        .update(customerAdvances)
        .set({
          appliedAmount: round2(nextApplied),
          balance: round2(nextBalance),
          status: nextStatus,
          updatedAt: new Date(),
        })
        .where(eq(customerAdvances.id, adv.id));

      await writeAuditLog({
        tableName: 'customer_advance_applications',
        operation: 'VOID',
        recordId: app.id,
        userId: actor?.userId,
        userName: actorName,
        module: 'caja',
        description: `Reverso de anticipo ${adv.code} (S/ ${round2(amt)}) por anulación de pedido ${orderId}`,
      });
    }
  });
  return { reversedCount: activeApps.length };
}

// Retira una aplicación puntual de anticipo antes de cerrar/pagar el pedido (botón X en modal de cobro).
export async function unapplyAdvanceApplication(applicationId: number, reason = 'Retirado en modal de cobro', actor?: AuditActor) {
  const db = getTenantDb();
  const [app] = await db.select().from(customerAdvanceApplications).where(eq(customerAdvanceApplications.id, applicationId));
  if (!app) throw new Error('Aplicación de anticipo no encontrada');
  if (app.reversedAt) throw new Error('Esta aplicación ya fue retirada');

  const [order] = await db.select({ paymentStatus: orders.paymentStatus }).from(orders).where(eq(orders.id, app.orderId));
  if (order && order.paymentStatus === 'paid') {
    throw new Error('No se puede quitar el anticipo de un pedido que ya fue cobrado');
  }

  const [adv] = await db.select().from(customerAdvances).where(eq(customerAdvances.id, app.advanceId));
  if (!adv) throw new Error('Anticipo no encontrado');

  const actorName = await resolveActorName(actor);
  const amt = toNum(app.amount);
  const nextApplied = Math.max(0, toNum(adv.appliedAmount) - amt);
  const nextBalance = toNum(adv.balance) + amt;
  const nextStatus = nextApplied <= 0.009 && toNum(adv.refundedAmount) <= 0.009 ? 'available' : 'partially_applied';

  return db.transaction(async (tx) => {
    await tx
      .update(customerAdvanceApplications)
      .set({ reversedAt: new Date(), reversedReason: reason.slice(0, 200) })
      .where(eq(customerAdvanceApplications.id, applicationId));

    const [updatedAdvance] = await tx
      .update(customerAdvances)
      .set({
        appliedAmount: round2(nextApplied),
        balance: round2(nextBalance),
        status: nextStatus,
        updatedAt: new Date(),
      })
      .where(eq(customerAdvances.id, adv.id))
      .returning();

    await writeAuditLog({
      tableName: 'customer_advance_applications',
      operation: 'VOID',
      recordId: applicationId,
      userId: actor?.userId,
      userName: actorName,
      module: 'caja',
      description: `Anticipo ${adv.code} (S/ ${round2(amt)}) retirado del pedido ${app.orderId}: ${reason}`,
      ipAddress: actor?.ip ?? null,
    });

    return { advance: updatedAdvance, removedAmount: amt };
  });
}

// Obtiene aplicaciones vigentes de un pedido/split (para deducción SUNAT si el anticipo tuvo comprobante).
export async function getOrderAppliedAdvances(orderId: string, splitId?: number | null) {
  const db = getTenantDb();
  const conds = [
    eq(customerAdvanceApplications.orderId, orderId),
    isNull(customerAdvanceApplications.reversedAt),
  ];
  if (splitId != null) conds.push(eq(customerAdvanceApplications.splitId, splitId));

  return db
    .select({
      applicationId: customerAdvanceApplications.id,
      advanceId: customerAdvances.id,
      code: customerAdvances.code,
      amount: customerAdvanceApplications.amount,
      advanceDocumentNumber: billingDocuments.documentNumber,
      advanceDocumentType: billingDocuments.documentType,
      advanceBuyerDocNumber: billingDocuments.buyerDocNumber,
    })
    .from(customerAdvanceApplications)
    .innerJoin(customerAdvances, eq(customerAdvanceApplications.advanceId, customerAdvances.id))
    .leftJoin(billingDocuments, eq(customerAdvances.billingDocumentId, billingDocuments.id))
    .where(and(...conds));
}

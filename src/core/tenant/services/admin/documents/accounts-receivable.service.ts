import { and, asc, desc, eq, ilike, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  accountsReceivable,
  arInstallments,
  arPayments,
  arSequences,
  cashMovements,
  cashSessions,
  customers,
  paymentMethods,
  users,
} from '../../../../../db/tenant/schema';
import { getTenantDb } from '../../../../../utils/tenant-context';
import { writeAuditLog } from '../warehouse/shared/audit.service';
import type { AuditActor } from '../warehouse/types';
import { resolveForRegister } from '../config-local/activation.service';
import { authorizeByPassword } from './security-auth.service';
import { getActiveSessionForUserInBranch, recomputeSessionTotals } from './cash.service';

function toNum(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function round2Num(n: number): number {
  return Math.round(n * 100) / 100;
}

function round2(n: number): string {
  return round2Num(n).toFixed(2);
}

export function limaTodayIso(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
}

export function addDaysIso(baseIso: string, days: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function daysBetweenIso(earlierIso: string, laterIso: string): number {
  const [y1, m1, d1] = earlierIso.split('-').map(Number);
  const [y2, m2, d2] = laterIso.split('-').map(Number);
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.floor((t2 - t1) / (1000 * 60 * 60 * 24));
}

type TxClient = Parameters<Parameters<ReturnType<typeof getTenantDb>['transaction']>[0]>[0];

async function nextReceivableCode(tx: TxClient, branchId: number): Promise<string> {
  const year = Number(limaTodayIso().slice(0, 4));
  const [row] = await tx
    .insert(arSequences)
    .values({ branchId, year, lastSequence: 1 })
    .onConflictDoUpdate({
      target: [arSequences.branchId, arSequences.year],
      set: { lastSequence: sql`${arSequences.lastSequence} + 1` },
    })
    .returning({ lastSequence: arSequences.lastSequence });

  return `CXC-${year}-${row.lastSequence.toString().padStart(5, '0')}`;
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

export interface CreditInstallmentInput {
  amount: number;
  dueDate: string; // YYYY-MM-DD
}

export function normalizeAndValidateInstallments(
  totalAmount: number,
  creditDays: number,
  installments?: CreditInstallmentInput[],
  issueDateIso = limaTodayIso(),
): { number: number; amount: number; dueDate: string }[] {
  const expectedTotal = round2Num(totalAmount);
  if (expectedTotal <= 0) throw new Error('El monto al crédito debe ser mayor a 0');

  if (!installments || installments.length === 0) {
    const days = Math.max(1, Math.floor(creditDays || 15));
    return [{ number: 1, amount: expectedTotal, dueDate: addDaysIso(issueDateIso, days) }];
  }

  const normalized = installments.map((inst, idx) => {
    const amount = round2Num(Number(inst.amount));
    const dueDate = String(inst.dueDate ?? '').trim();
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error(`La cuota #${idx + 1} debe tener un monto mayor a 0`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
      throw new Error(`La cuota #${idx + 1} debe tener una fecha válida (YYYY-MM-DD)`);
    }
    if (dueDate <= issueDateIso) {
      throw new Error(`La cuota #${idx + 1} (${dueDate}) debe vencer después de hoy (${issueDateIso}) según normativa SUNAT`);
    }
    return { number: idx + 1, amount, dueDate };
  });

  const sum = round2Num(normalized.reduce((acc, i) => acc + i.amount, 0));
  if (Math.abs(sum - expectedTotal) > 0.01) {
    throw new Error(`La suma de cuotas (${sum.toFixed(2)}) no coincide con el monto al crédito (${expectedTotal.toFixed(2)})`);
  }

  return normalized.sort((a, b) => a.dueDate.localeCompare(b.dueDate)).map((inst, idx) => ({
    ...inst,
    number: idx + 1,
  }));
}

export async function getCustomerCreditSummary(customerId: number) {
  const db = getTenantDb();
  const [customer] = await db.select().from(customers).where(eq(customers.id, customerId));
  if (!customer) throw new Error('Cliente no encontrado');

  const today = limaTodayIso();
  const openRows = await db
    .select()
    .from(accountsReceivable)
    .where(
      and(
        eq(accountsReceivable.customerId, customerId),
        inArray(accountsReceivable.status, ['pending', 'partial', 'overdue']),
      ),
    );

  let currentDebt = 0;
  let overdueDebt = 0;
  let overdueCount = 0;
  for (const row of openRows) {
    const bal = toNum(row.balance);
    currentDebt = round2Num(currentDebt + bal);
    if (String(row.dueDate) < today && bal > 0) {
      overdueDebt = round2Num(overdueDebt + bal);
      overdueCount += 1;
    }
  }

  const creditLimit = toNum(customer.creditLimit);
  const availableCredit = Math.max(0, round2Num(creditLimit - currentDebt));

  return {
    customer,
    customerName: [customer.firstName, customer.lastName].filter(Boolean).join(' ').trim(),
    creditEnabled: customer.creditEnabled,
    creditBlocked: customer.creditBlocked,
    creditLimit,
    creditDays: customer.creditDays,
    creditAccountType: customer.creditAccountType,
    currentDebt,
    overdueDebt,
    overdueCount,
    availableCredit,
  };
}

export async function validateCustomerCreditEligibility(
  customerId: number,
  amount: number,
  registerId?: number | null,
) {
  const summary = await getCustomerCreditSummary(customerId);
  if (!summary.creditEnabled) {
    throw new Error(`El cliente ${summary.customerName} no tiene línea de crédito habilitada`);
  }
  if (summary.creditBlocked) {
    throw new Error(`La línea de crédito de ${summary.customerName} está bloqueada`);
  }

  let blockOnOverdue = true;
  if (registerId != null) {
    const acts = await resolveForRegister(registerId);
    if (acts['ENABLE_ACCOUNTS_RECEIVABLE'] === false) {
      throw new Error('Las Cuentas por Cobrar y Ventas al Crédito no están habilitadas en esta caja');
    }
    blockOnOverdue = acts['BLOCK_CREDIT_ON_OVERDUE'] !== false;
  }

  if (blockOnOverdue && summary.overdueCount > 0) {
    throw new Error(
      `El cliente ${summary.customerName} tiene ${summary.overdueCount} documento(s) vencido(s) por S/ ${summary.overdueDebt.toFixed(2)}. Regularice antes de otorgar nuevo crédito.`,
    );
  }

  const requested = round2Num(amount);
  if (summary.creditLimit > 0 && requested > summary.availableCredit + 0.009) {
    throw new Error(
      `Crédito insuficiente para ${summary.customerName}: disponible S/ ${summary.availableCredit.toFixed(2)}, solicitado S/ ${requested.toFixed(2)} (límite S/ ${summary.creditLimit.toFixed(2)})`,
    );
  }

  return summary;
}

export interface CreateReceivableInput {
  branchId: number;
  customerId: number;
  customerDocNumber?: string | null;
  orderId?: string | null;
  billingDocumentId?: number | null;
  documentNumber?: string | null;
  cashSessionId?: number | null;
  registerId?: number | null;
  totalAmount: number;
  currency?: string;
  installments?: CreditInstallmentInput[];
  notes?: string | null;
  skipEligibilityCheck?: boolean;
}

export async function createReceivable(input: CreateReceivableInput, actor?: AuditActor) {
  const db = getTenantDb();
  const summary = input.skipEligibilityCheck
    ? await getCustomerCreditSummary(input.customerId)
    : await validateCustomerCreditEligibility(input.customerId, input.totalAmount, input.registerId);

  const issueDate = limaTodayIso();
  const installments = normalizeAndValidateInstallments(
    input.totalAmount,
    summary.creditDays,
    input.installments,
    issueDate,
  );
  const finalDueDate = installments[installments.length - 1].dueDate;
  const actorName = await resolveActorName(actor);

  const created = await db.transaction(async (tx) => {
    const code = await nextReceivableCode(tx, input.branchId);
    const totalStr = round2(input.totalAmount);

    const [ar] = await tx
      .insert(accountsReceivable)
      .values({
        branchId: input.branchId,
        code,
        customerId: input.customerId,
        customerName: summary.customerName,
        customerDocNumber: input.customerDocNumber?.trim() || null,
        orderId: input.orderId ?? null,
        billingDocumentId: input.billingDocumentId ?? null,
        documentNumber: input.documentNumber ?? null,
        cashSessionId: input.cashSessionId ?? null,
        totalAmount: totalStr,
        paidAmount: '0.00',
        balance: totalStr,
        currency: (input.currency || 'PEN').toUpperCase(),
        issueDate,
        dueDate: finalDueDate,
        status: 'pending',
        notes: input.notes?.trim() || null,
        createdBy: actorName,
      })
      .returning();

    const insertedInstallments = await tx
      .insert(arInstallments)
      .values(
        installments.map((inst) => ({
          receivableId: ar.id,
          installmentNumber: inst.number,
          dueDate: inst.dueDate,
          amount: round2(inst.amount),
          paidAmount: '0.00',
          status: 'pending' as const,
        })),
      )
      .returning();

    return { ...ar, installments: insertedInstallments };
  });

  await writeAuditLog({
    tableName: 'accounts_receivable',
    operation: 'INSERT',
    recordId: created.id,
    afterData: {
      code: created.code,
      customerId: created.customerId,
      totalAmount: created.totalAmount,
      documentNumber: created.documentNumber,
      installments: installments.length,
    },
    userId: actor?.userId,
    userName: actorName,
    module: 'cxc',
    description: `Cuenta por cobrar ${created.code} creada para ${summary.customerName} por S/ ${created.totalAmount}`,
    ipAddress: actor?.ip ?? null,
  });

  return created;
}

export interface ListReceivablesFilters {
  branchId?: number;
  customerId?: number;
  status?: string;
  search?: string;
  overdueOnly?: boolean;
}

export async function listReceivables(filters: ListReceivablesFilters = {}) {
  const db = getTenantDb();
  const today = limaTodayIso();

  // Sincroniza estado 'overdue' en vivo para cuentas vencidas con saldo > 0
  await db
    .update(accountsReceivable)
    .set({ status: 'overdue', updatedAt: new Date() })
    .where(
      and(
        inArray(accountsReceivable.status, ['pending', 'partial']),
        sql`${accountsReceivable.dueDate} < ${today}`,
        sql`${accountsReceivable.balance}::numeric > 0`,
      ),
    );

  const conditions = [];
  if (filters.branchId) conditions.push(eq(accountsReceivable.branchId, filters.branchId));
  if (filters.customerId) conditions.push(eq(accountsReceivable.customerId, filters.customerId));
  if (filters.status && filters.status !== 'all') {
    conditions.push(eq(accountsReceivable.status, filters.status as any));
  }
  if (filters.overdueOnly) {
    conditions.push(eq(accountsReceivable.status, 'overdue'));
  }
  if (filters.search?.trim()) {
    const q = `%${filters.search.trim()}%`;
    conditions.push(
      or(
        ilike(accountsReceivable.code, q),
        ilike(accountsReceivable.customerName, q),
        ilike(accountsReceivable.customerDocNumber, q),
        ilike(accountsReceivable.documentNumber, q),
      )!,
    );
  }

  const rows = await db
    .select()
    .from(accountsReceivable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(accountsReceivable.createdAt))
    .limit(200);

  const ids = rows.map((r) => r.id);
  const [installmentRows, paymentRows] = ids.length
    ? await Promise.all([
        db
          .select()
          .from(arInstallments)
          .where(inArray(arInstallments.receivableId, ids))
          .orderBy(asc(arInstallments.installmentNumber)),
        db
          .select()
          .from(arPayments)
          .where(inArray(arPayments.receivableId, ids))
          .orderBy(desc(arPayments.paidAt)),
      ])
    : [[], []];

  // KPIs & Aging buckets
  const aging = {
    current: { count: 0, amount: 0 },
    days1to15: { count: 0, amount: 0 },
    days16to30: { count: 0, amount: 0 },
    days31to60: { count: 0, amount: 0 },
    daysOver60: { count: 0, amount: 0 },
  };
  let totalPortfolio = 0;
  let totalOverdue = 0;
  let totalCollected = 0;
  let openCount = 0;
  let overdueCount = 0;

  const items = rows.map((r) => {
    const bal = toNum(r.balance);
    const paid = toNum(r.paidAmount);
    const daysOverdue =
      r.status !== 'paid' && r.status !== 'voided' && String(r.dueDate) < today
        ? daysBetweenIso(String(r.dueDate), today)
        : 0;

    if (r.status !== 'voided') {
      totalCollected = round2Num(totalCollected + paid);
    }

    if (r.status === 'pending' || r.status === 'partial' || r.status === 'overdue') {
      openCount += 1;
      totalPortfolio = round2Num(totalPortfolio + bal);
      if (daysOverdue <= 0) {
        aging.current.count += 1;
        aging.current.amount = round2Num(aging.current.amount + bal);
      } else {
        overdueCount += 1;
        totalOverdue = round2Num(totalOverdue + bal);
        if (daysOverdue <= 15) {
          aging.days1to15.count += 1;
          aging.days1to15.amount = round2Num(aging.days1to15.amount + bal);
        } else if (daysOverdue <= 30) {
          aging.days16to30.count += 1;
          aging.days16to30.amount = round2Num(aging.days16to30.amount + bal);
        } else if (daysOverdue <= 60) {
          aging.days31to60.count += 1;
          aging.days31to60.amount = round2Num(aging.days31to60.amount + bal);
        } else {
          aging.daysOver60.count += 1;
          aging.daysOver60.amount = round2Num(aging.daysOver60.amount + bal);
        }
      }
    }

    return {
      ...r,
      daysOverdue,
      installments: installmentRows.filter((i) => i.receivableId === r.id),
      payments: paymentRows.filter((p) => p.receivableId === r.id),
    };
  });

  return {
    items,
    summary: {
      totalPortfolio,
      totalOverdue,
      totalCollected,
      openCount,
      overdueCount,
      aging,
    },
  };
}

export async function getReceivableById(id: number) {
  const db = getTenantDb();
  const [row] = await db.select().from(accountsReceivable).where(eq(accountsReceivable.id, id));
  if (!row) return null;

  const [installments, payments] = await Promise.all([
    db.select().from(arInstallments).where(eq(arInstallments.receivableId, id)).orderBy(asc(arInstallments.installmentNumber)),
    db.select().from(arPayments).where(eq(arPayments.receivableId, id)).orderBy(desc(arPayments.paidAt)),
  ]);

  const today = limaTodayIso();
  const daysOverdue =
    row.status !== 'paid' && row.status !== 'voided' && String(row.dueDate) < today
      ? daysBetweenIso(String(row.dueDate), today)
      : 0;

  return { ...row, daysOverdue, installments, payments };
}

export async function getCustomerStatement(customerId: number) {
  const summary = await getCustomerCreditSummary(customerId);
  const list = await listReceivables({ customerId });
  return {
    customer: {
      id: summary.customer.id,
      name: summary.customerName,
      customerType: summary.customer.customerType,
      creditEnabled: summary.creditEnabled,
      creditBlocked: summary.creditBlocked,
      creditLimit: summary.creditLimit,
      creditDays: summary.creditDays,
      creditAccountType: summary.creditAccountType,
      currentDebt: summary.currentDebt,
      overdueDebt: summary.overdueDebt,
      overdueCount: summary.overdueCount,
      availableCredit: summary.availableCredit,
    },
    receivables: list.items,
    summary: list.summary,
    generatedAt: new Date().toISOString(),
  };
}

export interface RegisterArPaymentInput {
  amount: number;
  paymentMethodId?: number | null;
  paymentMethod?: string | null;
  reference?: string | null;
  notes?: string | null;
  sessionId?: number | null;
  recordInCash?: boolean;
}

export async function registerPayment(
  receivableId: number,
  input: RegisterArPaymentInput,
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const [ar] = await db.select().from(accountsReceivable).where(eq(accountsReceivable.id, receivableId));
  if (!ar) throw new Error('Cuenta por cobrar no encontrada');
  if (ar.status === 'voided') throw new Error('No se puede abonar a una cuenta por cobrar anulada');
  if (ar.status === 'paid' || toNum(ar.balance) <= 0) {
    throw new Error('Esta cuenta por cobrar ya está cancelada');
  }

  const amount = round2Num(Number(input.amount));
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('El monto del abono debe ser mayor a 0');
  const currentBalance = toNum(ar.balance);
  if (amount > currentBalance + 0.009) {
    throw new Error(`El monto del abono (S/ ${amount.toFixed(2)}) excede el saldo pendiente (S/ ${currentBalance.toFixed(2)})`);
  }

  const recordInCash = input.recordInCash !== false;
  let session: typeof cashSessions.$inferSelect | null = null;
  if (recordInCash) {
    session = input.sessionId
      ? (await db.select().from(cashSessions).where(eq(cashSessions.id, input.sessionId)))[0] ?? null
      : (await getActiveSessionForUserInBranch(actor?.userId, ar.branchId)) ?? null;
    if (!session) throw new Error('Necesitas un turno de caja abierto para registrar el cobro en caja');
    if (session.status !== 'open') throw new Error('El turno de caja seleccionado está cerrado');
  }

  let methodName = (input.paymentMethod ?? '').trim();
  let methodId = input.paymentMethodId ?? null;
  if (methodId != null) {
    const [pm] = await db.select().from(paymentMethods).where(eq(paymentMethods.id, methodId));
    if (pm) methodName = pm.name;
  }
  if (!methodName) methodName = 'Efectivo';

  const actorName = await resolveActorName(actor);
  const today = limaTodayIso();

  const result = await db.transaction(async (tx) => {
    let cashMovementId: number | null = null;
    if (recordInCash && session) {
      const [mov] = await tx
        .insert(cashMovements)
        .values({
          sessionId: session.id,
          movementType: 'income',
          amount: round2(amount),
          paymentMethod: methodName,
          concept: `Abono CxC ${ar.code}${ar.documentNumber ? ` (${ar.documentNumber})` : ''} — ${ar.customerName}`,
          reference: input.reference?.trim() || ar.code,
          beneficiaryName: ar.customerName,
          beneficiaryDoc: ar.customerDocNumber,
          createdBy: actorName,
        })
        .returning({ id: cashMovements.id });
      cashMovementId = mov.id;
      await recomputeSessionTotals(tx, session.id);
    }

    // Aplicar abono en orden FIFO sobre las cuotas pendientes/parciales
    const installments = await tx
      .select()
      .from(arInstallments)
      .where(eq(arInstallments.receivableId, ar.id))
      .orderBy(asc(arInstallments.installmentNumber));

    let remaining = amount;
    let firstAffectedInstallmentId: number | null = null;
    for (const inst of installments) {
      if (remaining <= 0.001) break;
      const instAmt = toNum(inst.amount);
      const instPaid = toNum(inst.paidAmount);
      const instPending = round2Num(instAmt - instPaid);
      if (instPending <= 0) continue;

      const apply = Math.min(remaining, instPending);
      const newInstPaid = round2Num(instPaid + apply);
      const newInstStatus: 'pending' | 'partial' | 'paid' =
        newInstPaid >= instAmt - 0.009 ? 'paid' : newInstPaid > 0 ? 'partial' : 'pending';

      await tx
        .update(arInstallments)
        .set({ paidAmount: round2(newInstPaid), status: newInstStatus })
        .where(eq(arInstallments.id, inst.id));

      if (firstAffectedInstallmentId == null) firstAffectedInstallmentId = inst.id;
      remaining = round2Num(remaining - apply);
    }

    const [payment] = await tx
      .insert(arPayments)
      .values({
        receivableId: ar.id,
        installmentId: firstAffectedInstallmentId,
        cashSessionId: session?.id ?? null,
        cashMovementId,
        paymentMethodId: methodId,
        paymentMethod: methodName,
        amount: round2(amount),
        reference: input.reference?.trim() || null,
        notes: input.notes?.trim() || null,
        createdBy: actorName,
      })
      .returning();

    const newPaid = round2Num(toNum(ar.paidAmount) + amount);
    const newBalance = Math.max(0, round2Num(toNum(ar.totalAmount) - newPaid));
    const newStatus: 'pending' | 'partial' | 'paid' | 'overdue' =
      newBalance <= 0.009
        ? 'paid'
        : String(ar.dueDate) < today
          ? 'overdue'
          : newPaid > 0
            ? 'partial'
            : 'pending';

    const [updatedAr] = await tx
      .update(accountsReceivable)
      .set({
        paidAmount: round2(newPaid),
        balance: round2(newBalance),
        status: newStatus,
        updatedAt: new Date(),
      })
      .where(eq(accountsReceivable.id, ar.id))
      .returning();

    return { payment, receivable: updatedAr };
  });

  await writeAuditLog({
    tableName: 'ar_payments',
    operation: 'INSERT',
    recordId: result.payment.id,
    afterData: {
      receivableId: ar.id,
      code: ar.code,
      amount: result.payment.amount,
      paymentMethod: methodName,
      newBalance: result.receivable.balance,
    },
    userId: actor?.userId,
    userName: actorName,
    module: 'cxc',
    description: `Abono de S/ ${result.payment.amount} (${methodName}) a CxC ${ar.code}`,
    ipAddress: actor?.ip ?? null,
  });

  return result;
}

export interface ReverseArPaymentInput {
  reason: string;
  password?: string;
}

export async function reversePayment(
  paymentId: number,
  input: ReverseArPaymentInput,
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const reason = (input.reason ?? '').trim();
  if (!reason) throw new Error('Ingresa el motivo para revertir el abono');

  const [payment] = await db.select().from(arPayments).where(eq(arPayments.id, paymentId));
  if (!payment) throw new Error('Abono no encontrado');
  if (payment.reversedAt) throw new Error('Este abono ya fue revertido');

  const [ar] = await db.select().from(accountsReceivable).where(eq(accountsReceivable.id, payment.receivableId));
  if (!ar) throw new Error('Cuenta por cobrar asociada no encontrada');

  let session: typeof cashSessions.$inferSelect | null = null;
  if (payment.cashSessionId) {
    const [s] = await db.select().from(cashSessions).where(eq(cashSessions.id, payment.cashSessionId));
    session = s ?? null;
  }

  // Verificar contraseña de supervisor si la activación está encendida
  let requirePassword = true;
  if (session?.registerId != null) {
    const acts = await resolveForRegister(session.registerId);
    requirePassword = acts['PASSWORD_REVERSE_AR_PAYMENT'] !== false;
  }

  let authorizedById: number | null = actor?.userId ?? null;
  if (requirePassword) {
    if (!input.password?.trim()) {
      throw new Error('Se requiere contraseña de supervisor para revertir un abono de CxC');
    }
    const authUser = await authorizeByPassword(input.password, 'cxc.anular_abono');
    if (!authUser) {
      throw new Error('Contraseña de supervisor inválida o sin permiso para revertir abonos de CxC');
    }
    authorizedById = authUser.userId;
  }

  const actorName = await resolveActorName(actor);
  const today = limaTodayIso();

  const updated = await db.transaction(async (tx) => {
    await tx
      .update(arPayments)
      .set({
        reversedAt: new Date(),
        reversedBy: actorName,
        reverseReason: reason,
        authorizedById,
      })
      .where(eq(arPayments.id, payment.id));

    // Anular movimiento de caja original si existe y su turno sigue abierto; si está cerrado, registrar egreso compensatorio en turno actual si hubiera
    if (payment.cashMovementId && session?.status === 'open') {
      await tx
        .update(cashMovements)
        .set({
          voidedAt: new Date(),
          voidedBy: actorName,
          voidReason: `Reverso abono CxC ${ar.code}: ${reason}`,
          voidAuthorizedById: authorizedById,
        })
        .where(eq(cashMovements.id, payment.cashMovementId));
      await recomputeSessionTotals(tx, session.id);
    }

    // Recalcular saldo y cuotas desde todos los abonos vigentes
    const activePayments = await tx
      .select()
      .from(arPayments)
      .where(and(eq(arPayments.receivableId, ar.id), isNull(arPayments.reversedAt)))
      .orderBy(asc(arPayments.paidAt));

    const totalPaid = round2Num(activePayments.reduce((acc, p) => acc + toNum(p.amount), 0));
    const totalAmount = toNum(ar.totalAmount);
    const newBalance = Math.max(0, round2Num(totalAmount - totalPaid));
    const newStatus: 'pending' | 'partial' | 'paid' | 'overdue' =
      newBalance <= 0.009
        ? 'paid'
        : String(ar.dueDate) < today
          ? 'overdue'
          : totalPaid > 0
            ? 'partial'
            : 'pending';

    // Re-aplicar FIFO limpio a las cuotas
    const installments = await tx
      .select()
      .from(arInstallments)
      .where(eq(arInstallments.receivableId, ar.id))
      .orderBy(asc(arInstallments.installmentNumber));

    let pool = totalPaid;
    for (const inst of installments) {
      const instAmt = toNum(inst.amount);
      const apply = Math.min(pool, instAmt);
      const st: 'pending' | 'partial' | 'paid' =
        apply >= instAmt - 0.009 ? 'paid' : apply > 0 ? 'partial' : 'pending';
      await tx
        .update(arInstallments)
        .set({ paidAmount: round2(apply), status: st })
        .where(eq(arInstallments.id, inst.id));
      pool = round2Num(pool - apply);
    }

    const [updatedAr] = await tx
      .update(accountsReceivable)
      .set({
        paidAmount: round2(totalPaid),
        balance: round2(newBalance),
        status: newStatus,
        updatedAt: new Date(),
      })
      .where(eq(accountsReceivable.id, ar.id))
      .returning();

    return updatedAr;
  });

  await writeAuditLog({
    tableName: 'ar_payments',
    operation: 'DELETE',
    recordId: payment.id,
    beforeData: { amount: payment.amount, receivableId: ar.id },
    afterData: { reversedReason: reason, newBalance: updated.balance, authorizedById },
    userId: actor?.userId,
    userName: actorName,
    module: 'cxc',
    description: `Reverso de abono de S/ ${payment.amount} en CxC ${ar.code}: ${reason}`,
    ipAddress: actor?.ip ?? null,
  });

  return updated;
}

export async function voidReceivableByBillingDocument(billingDocumentId: number, reason?: string) {
  const db = getTenantDb();
  const [ar] = await db
    .select()
    .from(accountsReceivable)
    .where(eq(accountsReceivable.billingDocumentId, billingDocumentId));
  if (!ar || ar.status === 'voided') return null;

  if (toNum(ar.paidAmount) > 0) {
    throw new Error(
      `No se puede anular el comprobante porque la cuenta por cobrar ${ar.code} ya tiene abonos registrados (S/ ${ar.paidAmount}). Revierta los abonos primero.`,
    );
  }

  const [voided] = await db
    .update(accountsReceivable)
    .set({
      status: 'voided',
      balance: '0.00',
      notes: [ar.notes, reason ? `Anulado: ${reason}` : 'Comprobante anulado'].filter(Boolean).join(' · '),
      updatedAt: new Date(),
    })
    .where(eq(accountsReceivable.id, ar.id))
    .returning();

  return voided;
}

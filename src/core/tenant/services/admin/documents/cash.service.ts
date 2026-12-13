import { eq, desc, asc, and, gte, lte, sql, ilike, isNull, or, ne, inArray } from 'drizzle-orm';
import { cashSessions, cashMovements, orders, cashRegisters, cashSessionSequences, cashMovementSequences, users, paymentMethods, orderSplits, branches, orderPayments, cashSessionParticipants, cashRegisterDocumentSeries, printers, reasons, customerAdvanceApplications } from '../../../../../db/tenant/schema';
import { getTenantDb } from '../../../../../utils/tenant-context';
import { writeAuditLog } from '../warehouse/shared/audit.service';
import type { AuditActor } from '../warehouse/types';
import { createExchangeRate } from '../config-local/exchange-rate.service';
import { ensureDefaultRegisterSeries } from '../../shared/tenant-defaults.service';
import { assertPlanLimit } from '../../shared/plan-limits.service';
import { authorizeByPassword } from './security-auth.service';
import { getSessionCourtesies } from './courtesy.service';
import { consumeCloseAuthorizationCode, isTerminalLinkedToRegister, TerminalRequiredError, getTerminalByToken } from './cash-terminals.service';
import { getCashOperationContext } from '../../../../../utils/cash-operation-context';
import { buildPermissionsForUser } from '../users/rbac.service';
import { geoAuditFields, MAX_CASH_ACCURACY_M, type GeoInput } from '../../../../../utils/geo';
import { resolveForRegister } from '../config-local/activation.service';
import { orderCodeSql, movementDocumentSql } from '../../shared/order-code.service';
import { notReversedIncomeSql } from '../../shared/cash-reversal.service';

// ─── helpers ──────────────────────────────────────────────────────────────────

function toNum(v: unknown): number {
  return parseFloat(String(v ?? '0')) || 0;
}

function round2(n: number): string {
  return n.toFixed(2);
}

// Referencias que marcan movimientos automáticos (no los registra el cajero a mano)
export const AUTOMATIC_MOVEMENT_REFERENCES = ['reverso', 'devolucion', 'cambio_forma_pago'];

/**
 * Formatea el concepto de venta amigable para arqueos y movimientos de caja:
 * ej. "Venta Pedido #2026-0012 (Mesa 3)", "Venta Pedido #2026-0012 (Delivery)", "Venta Mesa 4".
 */
function formatOrderConcept(
  order?: {
    trackingCode?: string | null;
    tableName?: string | null;
    deliveryType?: string | null;
  } | null,
  fallbackId?: string,
): string {
  const table = order?.tableName?.trim();
  const tracking = order?.trackingCode?.trim();

  if (tracking) {
    if (table) {
      return `Venta Pedido #${tracking} (${table})`;
    }
    if (order?.deliveryType === 'delivery') {
      return `Venta Pedido #${tracking} (Delivery)`;
    }
    if (order?.deliveryType === 'pickup') {
      return `Venta Pedido #${tracking} (Para llevar)`;
    }
    return `Venta Pedido #${tracking}`;
  }

  if (table) {
    return /^mesa/i.test(table) ? `Venta ${table}` : `Venta Mesa ${table}`;
  }

  if (fallbackId) {
    return `Venta pedido ${fallbackId}`;
  }

  return 'Venta pedido';
}

// ¿El movimiento afecta el EFECTIVO físico de la caja? (para el arqueo)
// Efectivo = método vacío/null (movimientos manuales, retiros, depósitos) o 'cash'/'efectivo'.
// Yape/tarjeta/transferencia NO afectan el efectivo físico (van al banco).
function isCashMethod(method?: string | null): boolean {
  const m = (method ?? '').toLowerCase().trim();
  return m === '' || m === 'cash' || m === 'efectivo';
}

// Resuelve si un método de pago cuenta como EFECTIVO físico, usando la tabla
// payment_methods (fuente de verdad: flag isCash). Si no hay método (retiros/
// depósitos/manuales) => efectivo. Si el método no existe en la tabla => heurística por texto.
async function resolveIsCash(methodName?: string | null): Promise<boolean> {
  const m = (methodName ?? '').trim();
  if (!m) return true;
  const db = getTenantDb();
  const [pm] = await db
    .select({ isCash: paymentMethods.isCash })
    .from(paymentMethods)
    .where(ilike(paymentMethods.name, m))
    .limit(1);
  if (pm) return pm.isCash;
  return isCashMethod(m);
}

// Resuelve isCash por id del método (relación estable). Si no hay id, cae al nombre.
async function resolveIsCashByMethod(methodId?: number | null, methodName?: string | null): Promise<boolean> {
  if (methodId) {
    const db = getTenantDb();
    const [pm] = await db.select({ isCash: paymentMethods.isCash }).from(paymentMethods).where(eq(paymentMethods.id, methodId)).limit(1);
    if (pm) return pm.isCash;
  }
  return resolveIsCash(methodName);
}

type TxClient = Parameters<Parameters<ReturnType<typeof getTenantDb>['transaction']>[0]>[0];

// Recalcula los acumulados del turno a partir de TODOS sus movimientos.
// totalIncome/totalExpense = todos los métodos (cifras de negocio);
// expectedBalance = SOLO EFECTIVO (apertura + ingresos efectivo - egresos efectivo),
// para que el arqueo físico cuadre con el conteo de billetes.
export async function recomputeSessionTotals(tx: TxClient, sessionId: number) {
  const [session] = await tx.select().from(cashSessions).where(eq(cashSessions.id, sessionId));
  if (!session) return null;
  const movements = await tx.select().from(cashMovements).where(eq(cashMovements.sessionId, sessionId));

  let totalIncome = 0, totalExpense = 0, cashIn = 0, cashOut = 0;
  for (const m of movements) {
    // Movimientos manuales anulados no suman ni restan al arqueo ni a los totales del turno.
    if (m.voidedAt) continue;
    const amt = toNum(m.amount);
    const isIn = m.movementType === 'income' || m.movementType === 'deposit';
    // Usa el flag congelado del movimiento; si es null (legacy) cae al reconocimiento por texto.
    const cash = m.isCash != null ? m.isCash : isCashMethod(m.paymentMethod);
    if (isIn) { totalIncome += amt; if (cash) cashIn += amt; }
    else { totalExpense += amt; if (cash) cashOut += amt; }
  }
  const expected = toNum(session.openingBalance) + cashIn - cashOut;

  const [updated] = await tx
    .update(cashSessions)
    .set({
      totalIncome: round2(totalIncome),
      totalExpense: round2(totalExpense),
      expectedBalance: round2(expected),
    })
    .where(eq(cashSessions.id, sessionId))
    .returning();
  return updated;
}

// Correlativo del turno: YY + 7 dígitos (ej: '260000001'), reiniciado cada año por sucursal.
// Usa un contador atómico (UPSERT) por (sucursal, año) para evitar duplicados/huecos en concurrencia.
// Debe ejecutarse dentro de una transacción (recibe el tx).
async function nextSessionCorrelative(
  tx: Parameters<Parameters<ReturnType<typeof getTenantDb>['transaction']>[0]>[0],
  branchId: number,
  year: number,
): Promise<{ sequence: number; code: string }> {
  const [row] = await tx
    .insert(cashSessionSequences)
    .values({ branchId, year, lastSequence: 1 })
    .onConflictDoUpdate({
      target: [cashSessionSequences.branchId, cashSessionSequences.year],
      set: { lastSequence: sql`${cashSessionSequences.lastSequence} + 1` },
    })
    .returning({ lastSequence: cashSessionSequences.lastSequence });

  const sequence = row.lastSequence;
  const yy = (year % 100).toString().padStart(2, '0');
  const code = `${yy}${sequence.toString().padStart(7, '0')}`;
  return { sequence, code };
}

const MOVEMENT_RECEIPT_PREFIX: Record<'income' | 'expense' | 'withdrawal' | 'deposit', string> = {
  income: 'RI',
  expense: 'RE',
  withdrawal: 'RT',
  deposit: 'DP',
};

// Correlativo atómico de recibos manuales de caja: RI-2026-00001, RE-2026-00001, RT-..., DP-...
async function nextMovementReceiptNumber(
  tx: TxClient,
  branchId: number,
  movementType: 'income' | 'expense' | 'withdrawal' | 'deposit',
): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = MOVEMENT_RECEIPT_PREFIX[movementType];
  const [row] = await tx
    .insert(cashMovementSequences)
    .values({ branchId, year, prefix, lastSequence: 1 })
    .onConflictDoUpdate({
      target: [cashMovementSequences.branchId, cashMovementSequences.year, cashMovementSequences.prefix],
      set: { lastSequence: sql`${cashMovementSequences.lastSequence} + 1` },
    })
    .returning({ lastSequence: cashMovementSequences.lastSequence });

  return `${prefix}-${year}-${row.lastSequence.toString().padStart(5, '0')}`;
}

// ─── registers crud ──────────────────────────────────────────────────────────

export async function listCashRegisters(branchId?: number) {
  const db = getTenantDb();
  const conditions = [];
  if (branchId) conditions.push(eq(cashRegisters.branchId, branchId));

  const registers = await (conditions.length
    ? db.select().from(cashRegisters).where(and(...conditions)).orderBy(cashRegisters.name)
    : db.select().from(cashRegisters).orderBy(cashRegisters.name));

  // If no registers exist and branchId is provided, seed a default one
  if (registers.length === 0 && branchId) {
    const defaultReg = await createCashRegister({
      branchId,
      name: 'Caja Principal',
    });
    registers.push(defaultReg);
  }

  // Una caja puede tener VARIOS turnos abiertos a la vez (de distintos cajeros).
  const result = [];
  for (const reg of registers) {
    const openSessions = await db
      .select()
      .from(cashSessions)
      .where(and(
        eq(cashSessions.registerId, reg.id),
        eq(cashSessions.status, 'open')
      ))
      .orderBy(desc(cashSessions.openedAt));
    result.push({
      ...reg,
      openSessions: await attachSessionParticipants(openSessions),
    });
  }

  return result;
}

/** Límite de cajas del plan para altas manuales (la "Caja Principal" automática no se limita). */
export async function assertCanCreateCashRegister() {
  const db = getTenantDb();
  const [active] = await db.select({ count: sql<number>`count(*)` }).from(cashRegisters).where(eq(cashRegisters.isActive, true));
  await assertPlanLimit('maxCashRegisters', Number(active?.count ?? 0));
}

export async function createCashRegister(data: {
  branchId: number; name: string; userId?: number | null; exchangeRate?: number;
}) {
  const db = getTenantDb();
  const [reg] = await db
    .insert(cashRegisters)
    .values({
      branchId: data.branchId,
      name: data.name,
      userId: data.userId ?? null, // dueño/creador de la caja
      exchangeRate: data.exchangeRate != null && data.exchangeRate > 0 ? data.exchangeRate.toFixed(4) : '1',
      isActive: true,
    })
    .returning();
  // Series estándar (boleta, factura y cuenta interna) para poder cobrar sin configurar nada antes
  await ensureDefaultRegisterSeries(db, reg.id);
  return reg;
}

const MAX_REPORT_EMAILS = 10;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Correos de los reportes del cierre: sin vacíos ni repetidos, todos válidos.
function normalizeReportEmails(emails: unknown): string[] {
  if (!Array.isArray(emails)) throw new Error('Los correos de reportes deben ser una lista');
  const list = [...new Set(emails.map((e) => String(e ?? '').trim().toLowerCase()).filter(Boolean))];
  const invalid = list.find((e) => e.length > 254 || !EMAIL_RE.test(e));
  if (invalid) throw new Error(`Correo inválido: ${invalid}`);
  if (list.length > MAX_REPORT_EMAILS) throw new Error(`Máximo ${MAX_REPORT_EMAILS} correos por caja`);
  return list;
}

export async function updateCashRegister(
  id: number,
  data: {
    name?: string; isActive?: boolean; userId?: number | null; exchangeRate?: number;
    reportPrinterId?: number | null; reportEmails?: unknown;
  }
) {
  const db = getTenantDb();
  const patch: Record<string, unknown> = { updatedAt: new Date() };
  if (data.name !== undefined) patch.name = data.name;
  if (data.isActive !== undefined) patch.isActive = data.isActive;
  if (data.userId !== undefined) patch.userId = data.userId;
  if (data.exchangeRate !== undefined && data.exchangeRate > 0) patch.exchangeRate = data.exchangeRate.toFixed(4);
  if (data.reportPrinterId !== undefined) {
    if (data.reportPrinterId !== null) {
      // La impresora debe ser de la misma sucursal que la caja
      const [reg] = await db.select({ branchId: cashRegisters.branchId }).from(cashRegisters).where(eq(cashRegisters.id, id)).limit(1);
      if (!reg) throw new Error('Caja no encontrada');
      const [printer] = await db.select({ id: printers.id }).from(printers)
        .where(and(eq(printers.id, data.reportPrinterId), eq(printers.branchId, reg.branchId)))
        .limit(1);
      if (!printer) throw new Error('La impresora no existe en la sucursal de la caja');
    }
    patch.reportPrinterId = data.reportPrinterId;
  }
  if (data.reportEmails !== undefined) patch.reportEmails = normalizeReportEmails(data.reportEmails);

  const [reg] = await db
    .update(cashRegisters)
    .set(patch)
    .where(eq(cashRegisters.id, id))
    .returning();
  return reg;
}

// Cerrar la caja (B3): solo si NO tiene turnos abiertos. Desactiva la caja.
export async function closeCashRegister(id: number, actor?: AuditActor) {
  const db = getTenantDb();
  const [reg] = await db.select().from(cashRegisters).where(eq(cashRegisters.id, id)).limit(1);
  if (!reg) throw new Error('Caja no encontrada');

  const open = await db
    .select({ code: cashSessions.code })
    .from(cashSessions)
    .where(and(eq(cashSessions.registerId, id), eq(cashSessions.status, 'open')));

  if (open.length > 0) {
    throw new Error(
      `No puedes cerrar la caja: tiene ${open.length} turno(s) abierto(s) (${open.map((o) => o.code).join(', ')}). Ciérralos primero.`,
    );
  }

  const [updated] = await db
    .update(cashRegisters)
    .set({ isActive: false, updatedAt: new Date() })
    .where(eq(cashRegisters.id, id))
    .returning();

  await writeAuditLog({
    tableName: 'cash_registers',
    operation: 'UPDATE',
    recordId: id,
    beforeData: reg,
    afterData: updated,
    userId: actor?.userId,
    userName: actor?.userName,
    module: 'caja',
    description: `Caja cerrada (desactivada): ${reg.name}`,
  });

  return updated;
}

// ─── queries ──────────────────────────────────────────────────────────────────

export async function listCashSessions(filters?: { registerId?: number; status?: string; from?: string; to?: string; userId?: number }) {
  const db = getTenantDb();
  const conditions = [];
  if (filters?.registerId) conditions.push(eq(cashSessions.registerId, filters.registerId));
  if (filters?.status) conditions.push(eq(cashSessions.status, filters.status as 'open' | 'closed'));
  if (filters?.from) conditions.push(gte(cashSessions.openedAt, new Date(filters.from)));
  if (filters?.to) conditions.push(lte(cashSessions.openedAt, new Date(filters.to + 'T23:59:59')));
  if (filters?.userId) {
    // Sus turnos y los turnos compartidos que continuó
    const joined = db.select({ id: cashSessionParticipants.sessionId }).from(cashSessionParticipants)
      .where(eq(cashSessionParticipants.userId, filters.userId));
    conditions.push(or(eq(cashSessions.userId, filters.userId), inArray(cashSessions.id, joined))!);
  }

  const q = db.select().from(cashSessions).orderBy(desc(cashSessions.openedAt));
  return attachSessionParticipants(await (conditions.length ? q.where(and(...conditions)) : q));
}

// Turno compartido: agrega a cada turno los usuarios que lo continuaron ([] si nadie se unió).
async function attachSessionParticipants<T extends { id: number }>(sessions: T[]) {
  if (sessions.length === 0) return sessions.map((s) => ({ ...s, participants: [] as SessionParticipant[] }));
  const db = getTenantDb();
  const rows = await db
    .select({ sessionId: cashSessionParticipants.sessionId, userId: cashSessionParticipants.userId, name: users.name, joinedAt: cashSessionParticipants.joinedAt })
    .from(cashSessionParticipants)
    .leftJoin(users, eq(cashSessionParticipants.userId, users.id))
    .where(inArray(cashSessionParticipants.sessionId, sessions.map((s) => s.id)))
    .orderBy(cashSessionParticipants.joinedAt);
  return sessions.map((s) => ({
    ...s,
    participants: rows.filter((r) => r.sessionId === s.id).map(({ userId, name, joinedAt }) => ({ userId, name, joinedAt })),
  }));
}

type SessionParticipant = { userId: number; name: string | null; joinedAt: Date | null };

/** El usuario participa en el turno: es su cajero o lo continuó (turno compartido). */
export async function isSessionParticipant(sessionId: number, userId?: number | null) {
  if (!userId) return false;
  const db = getTenantDb();
  const [row] = await db
    .select({ id: cashSessions.id })
    .from(cashSessions)
    .leftJoin(cashSessionParticipants, and(eq(cashSessionParticipants.sessionId, cashSessions.id), eq(cashSessionParticipants.userId, userId)))
    .where(and(eq(cashSessions.id, sessionId), or(eq(cashSessions.userId, userId), eq(cashSessionParticipants.userId, userId))))
    .limit(1);
  return !!row;
}

export async function getCurrentCashSession(registerId?: number) {
  const db = getTenantDb();
  if (!registerId) return null;
  const [session] = await db
    .select()
    .from(cashSessions)
    .where(and(
      eq(cashSessions.registerId, registerId),
      eq(cashSessions.status, 'open')
    ))
    .orderBy(desc(cashSessions.openedAt))
    .limit(1);
  return session ?? null;
}

export async function getCashSessionById(id: number) {
  const db = getTenantDb();
  const [session] = await db.select().from(cashSessions).where(eq(cashSessions.id, id));
  if (!session) return null;

  // Movimientos RECIBIDOS en esta sesión (cajero: ingresos cobrados)
  const rows = await db
    .select({
      movement: cashMovements,
      orderTotal: orders.total,
      orderTrackingCode: orders.trackingCode,
      // Categoría del ingreso/egreso manual (para el comprobante firmado y el ticket de cierre)
      reasonName: reasons.description,
      // Código con sufijo de cuenta dividida (#20260090-1) y comprobante del cobro
      orderCode: orderCodeSql(orders.trackingCode, cashMovements.orderId, cashMovements.splitId),
      documentNumber: movementDocumentSql('document_number', cashMovements.orderId, cashMovements.splitId, cashMovements.createdAt, cashMovements.reference),
      documentType: movementDocumentSql('document_type', cashMovements.orderId, cashMovements.splitId, cashMovements.createdAt, cashMovements.reference),
    })
    .from(cashMovements)
    .leftJoin(orders, eq(cashMovements.orderId, orders.id))
    .leftJoin(reasons, eq(cashMovements.reasonId, reasons.id))
    .where(eq(cashMovements.sessionId, id))
    .orderBy(desc(cashMovements.createdAt));

  // Libro de caja (ledger): se usan los valores CONGELADOS del movimiento
  // (monto/método tal como se registraron al cobrar). orderTotal va solo como
  // referencia informativa; cambios posteriores al pedido NO alteran el arqueo.
  const movements = rows.map((r) => ({
    ...r.movement,
    orderTotal: r.orderTotal,
    orderTrackingCode: r.orderTrackingCode,
    reasonName: r.reasonName,
    orderCode: r.orderCode,
    documentNumber: r.documentNumber,
    documentType: r.documentType,
  }));

  // Ventas GENERADAS por esta sesión: ingresos de órdenes donde el usuario de
  // esta sesión fue quien creó el pedido (orders.cashSessionId = id).
  // Permite ver cuánto vendió el mozo aunque el cobro lo haya procesado el cajero.
  const generatedRows = await db
    .select({
      movement: cashMovements,
      orderTotal: orders.total,
      orderTrackingCode: orders.trackingCode,
    })
    .from(orders)
    .innerJoin(
      cashMovements,
      and(eq(cashMovements.orderId, orders.id), eq(cashMovements.movementType, 'income')),
    )
    .where(eq(orders.cashSessionId, id))
    .orderBy(desc(cashMovements.createdAt));

  const generatedMovements = generatedRows.map((r) => ({ ...r.movement, orderTotal: r.orderTotal, orderTrackingCode: r.orderTrackingCode }));

  // Desglose de INGRESOS por método de pago (valores congelados)
  const totalsByMethod: Record<string, number> = {};
  for (const m of movements) {
    if (m.movementType === 'income' || m.movementType === 'deposit') {
      const key = (m.paymentMethod ?? '').trim() || 'efectivo';
      totalsByMethod[key] = round2ToNum((totalsByMethod[key] ?? 0) + toNum(m.amount));
    }
  }

  // Propinas cobradas en el turno (ya incluidas en los ingresos; las de efectivo, también en el esperado)
  const tips = (await getSessionTips([id])).get(id) ?? { totalTips: '0.00', cashTips: '0.00' };

  const [withParticipants] = await attachSessionParticipants([session]);
  // Cortesías del turno: informativas (no suman a ventas ni al efectivo)
  const { count: courtesyCount, amount: courtesyAmount } = await getSessionCourtesies(id);
  return { ...withParticipants, movements, generatedMovements, totalsByMethod, ...tips, courtesies: { count: courtesyCount, amount: courtesyAmount } };
}

/**
 * Propinas por turno: tip_amount de los ingresos, sin contar los cobros revertidos
 * (el reverso es un egreso 'reverso' del mismo pedido/cuenta en el turno y no copia la propina).
 */
export async function getSessionTips(sessionIds: number[]) {
  const result = new Map<number, { totalTips: string; cashTips: string }>();
  if (sessionIds.length === 0) return result;
  const db = getTenantDb();
  const signedTip = sql`CASE WHEN ${cashMovements.movementType} = 'income' THEN CAST(${cashMovements.tipAmount} AS DECIMAL) ELSE -CAST(${cashMovements.tipAmount} AS DECIMAL) END`;
  const rows = await db
    .select({
      sessionId: cashMovements.sessionId,
      totalTips: sql<string>`COALESCE(SUM(${signedTip}), 0)`,
      cashTips: sql<string>`COALESCE(SUM(${signedTip}) FILTER (WHERE ${cashMovements.isCash} IS TRUE), 0)`,
    })
    .from(cashMovements)
    .where(and(
      inArray(cashMovements.sessionId, sessionIds),
      sql`(
        (${cashMovements.movementType} = 'income' AND ${notReversedIncomeSql({ id: cashMovements.id, sessionId: cashMovements.sessionId, orderId: cashMovements.orderId, splitId: cashMovements.splitId, reference: cashMovements.reference })})
        OR (${cashMovements.movementType} = 'expense' AND ${cashMovements.reference} = 'cambio_forma_pago' AND CAST(${cashMovements.tipAmount} AS DECIMAL) > 0)
      )`,
    ))
    .groupBy(cashMovements.sessionId);
  for (const r of rows) {
    result.set(r.sessionId, { totalTips: round2(toNum(r.totalTips)), cashTips: round2(toNum(r.cashTips)) });
  }
  return result;
}

function round2ToNum(n: number): number {
  return Math.round(n * 100) / 100;
}

// ─── mutations ────────────────────────────────────────────────────────────────

export async function openCashSession(
  data: {
    registerId: number;
    openingBalance: number;
    openingBalanceForeign?: number;
    exchangeRate?: number;
    sellExchangeRate?: number;
    hotelExchangeRate?: number;
    officialExchangeRate?: number;
    baseCurrency?: string;
    foreignCurrency?: string;
    // Solo quien tiene el permiso caja.configurar_tipo_cambio (el cajero real, quien
    // cobra y hace la conversión) puede/debe fijar el T/C. A un mozo u otro usuario
    // sin el permiso no se le pide ni se le exige — el turno abre con T/C=1.
    allowCustomRate?: boolean;
    userId?: number;
    notes?: string;
    geo?: GeoInput | null;
  } & CashDeviceInput,
  actor?: AuditActor
) {
  // La ubicación del dispositivo solo es obligatoria si la sucursal lo exige (require_cash_location).
  // Si llega (válida o no) se registra en la auditoría con su estado; si no, se omite.

  const db = getTenantDb();

  // Validate register exists and is active
  const [reg] = await db.select().from(cashRegisters).where(eq(cashRegisters.id, data.registerId)).limit(1);
  if (!reg) throw new Error('Caja no encontrada');
  if (!reg.isActive) throw new Error('La caja está inactiva');

  await assertCashDevice(reg.branchId, reg.id, data);

  // Cajero del turno: el seleccionado al abrir; si no se envía, el que realiza la apertura.
  const cashierId = data.userId ?? actor?.userId ?? null;
  if (!cashierId) throw new Error('Debes seleccionar el cajero del turno');

  // Regla A: un usuario está como máximo en un turno por caja. Estar a la vez en turnos de
  // varias cajas exige caja.turnos_multiples; sin él, un solo turno abierto (la caja sí puede
  // tener varios turnos abiertos, pero de distintos cajeros).
  const userOpen = await getOpenSessionsForUser(cashierId);
  const sameRegister = userOpen.find((s) => s.registerId === reg.id);
  if (sameRegister) throw new Error(`El cajero ya está en el turno ${sameRegister.code} de esta caja.`);
  if (userOpen.length > 0 && !(await userHasPermission(cashierId, 'caja.turnos_multiples'))) {
    throw new Error(`El cajero ya tiene un turno abierto: ${userOpen[0].code}. Debe cerrarlo antes de abrir otro (o tener el permiso "Abrir turnos en varias cajas").`);
  }

  // Turno compartido (branches.shared_cash_session): si la caja ya tiene un turno abierto, el usuario
  // lo continúa en lugar de abrir otro (sin saldo inicial; una sola liquidación por caja).
  const [sharedBranch] = await db.select({ sharedCashSession: branches.sharedCashSession }).from(branches).where(eq(branches.id, reg.branchId)).limit(1);
  if (sharedBranch?.sharedCashSession) {
    const current = await getCurrentCashSession(reg.id);
    if (current) return joinCashSession(current, reg.name, cashierId, data.geo ?? null, actor);
  }

  let openedByName = actor?.userName ?? 'sistema';
  const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, cashierId)).limit(1);
  if (u?.name) openedByName = u.name;

  // Si la sede tiene moneda extranjera habilitada, el tipo de cambio es obligatorio
  // para abrir turno — pero SOLO para quien tiene el permiso caja.configurar_tipo_cambio
  // (el cajero real). Un mozo u otro usuario sin el permiso no cobra ni convierte, así
  // que no se le pide: el turno abre igual, con T/C=1.
  const [branch] = await db.select({ foreignCurrency: branches.foreignCurrency }).from(branches).where(eq(branches.id, reg.branchId)).limit(1);
  const requiresExchangeRate = !!branch?.foreignCurrency && !!data.allowCustomRate;

  if (requiresExchangeRate && !(data.exchangeRate != null && data.exchangeRate > 0)) {
    throw new Error(`Esta sucursal opera con moneda extranjera (${branch!.foreignCurrency}); debes ingresar el tipo de cambio para abrir el turno.`);
  }

  const rate = data.allowCustomRate && data.exchangeRate != null && data.exchangeRate > 0
    ? data.exchangeRate.toFixed(4)
    : '1';

  if (data.allowCustomRate && data.exchangeRate != null && data.exchangeRate > 0) {
    const officialRate = data.officialExchangeRate != null && data.officialExchangeRate > 0
      ? data.officialExchangeRate.toFixed(4)
      : rate;
    const sellRate = data.sellExchangeRate != null && data.sellExchangeRate > 0
      ? data.sellExchangeRate.toFixed(4)
      : 0;
    const hotelRate = data.hotelExchangeRate != null && data.hotelExchangeRate > 0
      ? data.hotelExchangeRate.toFixed(4)
      : 0;
    await createExchangeRate({
      dateExchangeRate: new Date().toISOString(),
      currencyFrom: data.baseCurrency || 'PEN',
      currencyTo: data.foreignCurrency || 'USD',
      buyExchangeRate: rate,
      sellExchangeRate: sellRate,
      hotelExchangeRate: hotelRate,
      officialExchangeRate: officialRate,
      branchId: reg.branchId,
      userId: cashierId,
    });
  }

  const year = new Date().getFullYear();

  return db.transaction(async (tx) => {
    const { sequence, code } = await nextSessionCorrelative(tx, reg.branchId, year);

    const [session] = await tx
      .insert(cashSessions)
      .values({
        code,
        year,
        sequence,
        registerId: data.registerId,
        branchId: reg.branchId,
        userId: cashierId,
        openedBy: openedByName,
        openingBalance: round2(data.openingBalance),
        openingBalanceForeign: data.openingBalanceForeign ? round2(data.openingBalanceForeign) : '0.00',
        expectedBalance: round2(data.openingBalance),
        notes: data.notes,
        status: 'open',
      })
      .returning();

    await writeAuditLog({
      tableName: 'cash_sessions',
      operation: 'INSERT',
      recordId: session.id,
      afterData: session,
      userId: actor?.userId,
      userName: actor?.userName,
      module: 'caja',
      description: `Turno de caja abierto en "${reg.name}": ${code} (cajero: ${openedByName}) con saldo inicial S/ ${round2(data.openingBalance)}`,
      ipAddress: actor?.ip ?? null,
      geo: await geoAuditFields(data.geo ?? null, reg.branchId),
    });

    return session;
  });
}

// Une al usuario a un turno abierto de otro cajero (turno compartido). Devuelve el turno con `joined: true`.
async function joinCashSession(
  session: typeof cashSessions.$inferSelect,
  registerName: string,
  userId: number,
  geo: GeoInput | null,
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1);
  await db.insert(cashSessionParticipants).values({ sessionId: session.id, userId }).onConflictDoNothing();

  await writeAuditLog({
    tableName: 'cash_sessions',
    operation: 'UPDATE',
    recordId: session.id,
    afterData: { sessionId: session.id, joinedUserId: userId },
    userId: actor?.userId,
    userName: actor?.userName,
    module: 'caja',
    description: `${u?.name ?? `Usuario ${userId}`} continúa el turno compartido ${session.code} de "${registerName}" (abierto por ${session.openedBy})`,
    ipAddress: actor?.ip ?? null,
    geo: await geoAuditFields(geo, session.branchId),
  });

  return { ...session, joined: true as const };
}

type CashSessionRow = typeof cashSessions.$inferSelect;

/** El usuario (cajero del turno) tiene el permiso. rol_admin siempre lo tiene. */
export async function userHasPermission(userId: number, code: string) {
  const { roleCode, permissions } = await buildPermissionsForUser(userId);
  if (roleCode === 'rol_admin') return true;
  const [actionCode] = code.split('.');
  return permissions[actionCode]?.includes(code) ?? false;
}

/**
 * Turnos ABIERTOS en los que participa el usuario: los que abrió como cajero y los turnos
 * compartidos que continuó. Más recientes primero. Con caja.turnos_multiples puede estar en
 * un turno por caja a la vez.
 */
export async function getOpenSessionsForUser(userId?: number): Promise<CashSessionRow[]> {
  const db = getTenantDb();
  if (!userId) return [];
  const own = await db
    .select()
    .from(cashSessions)
    .where(and(eq(cashSessions.userId, userId), eq(cashSessions.status, 'open')))
    .orderBy(desc(cashSessions.openedAt));
  const joined = await db
    .select({ session: cashSessions })
    .from(cashSessionParticipants)
    .innerJoin(cashSessions, eq(cashSessionParticipants.sessionId, cashSessions.id))
    .where(and(eq(cashSessionParticipants.userId, userId), eq(cashSessions.status, 'open')))
    .orderBy(desc(cashSessionParticipants.joinedAt));
  const seen = new Set(own.map((s) => s.id));
  return [...own, ...joined.map((j) => j.session).filter((s) => !seen.has(s.id))];
}

/** Turnos abiertos del usuario con su caja y las series de la caja (selector "Vendiendo en" del POS). */
export async function getOpenSessionsWithRegisterForUser(userId?: number) {
  const sessions = await getOpenSessionsForUser(userId);
  const registerIds = [...new Set(sessions.map((s) => s.registerId).filter((id): id is number => id != null))];
  if (registerIds.length === 0) return sessions.map((s) => ({ ...s, registerName: null as string | null, series: [] as string[] }));
  const db = getTenantDb();
  const [registers, series] = await Promise.all([
    db.select({ id: cashRegisters.id, name: cashRegisters.name }).from(cashRegisters).where(inArray(cashRegisters.id, registerIds)),
    db.select({ registerId: cashRegisterDocumentSeries.registerId, series: cashRegisterDocumentSeries.series })
      .from(cashRegisterDocumentSeries)
      .where(inArray(cashRegisterDocumentSeries.registerId, registerIds)),
  ]);
  const nameById = new Map(registers.map((r) => [r.id, r.name]));
  return sessions.map((s) => ({
    ...s,
    registerName: s.registerId != null ? nameById.get(s.registerId) ?? null : null,
    series: series.filter((x) => x.registerId === s.registerId).map((x) => x.series).sort(),
  }));
}

/** La sucursal permite elegir la caja en el POS (branches.allow_cash_session_choice). */
async function branchAllowsCashChoice(branchId: number) {
  const db = getTenantDb();
  const [row] = await db.select({ allow: branches.allowCashSessionChoice }).from(branches).where(eq(branches.id, branchId)).limit(1);
  return !!row?.allow;
}

/**
 * Entre varios turnos del usuario, el que indica el equipo: la caja vinculada al equipo físico
 * (X-Cash-Terminal) y, solo si la sucursal permite elegir la caja en el POS, el turno elegido
 * (X-Cash-Session). null si no indica ninguno.
 */
async function pickSessionFromContext(sessions: CashSessionRow[]) {
  const ctx = getCashOperationContext();
  if (ctx.cashSessionId) {
    const chosen = sessions.find((s) => s.id === ctx.cashSessionId);
    if (chosen && (await branchAllowsCashChoice(chosen.branchId))) return chosen;
  }
  if (ctx.terminalToken) {
    const terminal = await getTerminalByToken(ctx.terminalToken);
    const byTerminal = terminal ? sessions.find((s) => s.registerId === terminal.registerId) : undefined;
    if (byTerminal) return byTerminal;
  }
  return null;
}

// Devuelve el turno de caja ABIERTO del usuario (cajero), o null. Si participa en varios, el que
// indica el equipo (turno elegido o caja vinculada); si no indica ninguno, el más reciente.
// Se usa para bloquear la creación de pedidos si el usuario no tiene caja aperturada.
export async function getActiveSessionForUser(userId?: number): Promise<CashSessionRow | null> {
  const sessions = await getOpenSessionsForUser(userId);
  if (sessions.length <= 1) return sessions[0] ?? null;
  return (await pickSessionFromContext(sessions)) ?? sessions[0];
}

/** El usuario tiene su turno abierto en otra sucursal (ya no se lanza: el turno manda; se conserva por compatibilidad). */
export class ForeignBranchSessionError extends Error {
  constructor(code: string) {
    super(`Tu turno de caja abierto (${code}) es de otra sucursal. Vuelve a esa sucursal y ciérralo para operar aquí.`);
  }
}

/** El usuario está en varios turnos de la sucursal y el equipo no indicó en cuál opera. */
export class CashSessionChoiceRequiredError extends Error {
  constructor(codes: string[], allowChoice: boolean) {
    super(allowChoice
      ? `Estás en varios turnos de esta sucursal (${codes.join(', ')}). Elige en qué caja estás vendiendo.`
      : `Estás en varios turnos de esta sucursal (${codes.join(', ')}) y este equipo no está vinculado a una caja. Vincúlalo en Configuración de Cajas para vender aquí.`);
  }
}

// Turno del usuario para operar en `branchId` (el turno manda, no el cajero): solo cuentan sus
// turnos de ESA sucursal; si está en varios, el de la caja vinculada al equipo (o el elegido en el
// POS si la sucursal lo permite) y, si no hay ninguno, se rechaza. Un turno en otra sucursal no se usa ni bloquea (devuelve null).
export async function getActiveSessionForUserInBranch(userId: number | undefined, branchId: number | null | undefined): Promise<CashSessionRow | null> {
  const sessions = (await getOpenSessionsForUser(userId)).filter((s) => branchId == null || s.branchId === branchId);
  if (sessions.length <= 1) return sessions[0] ?? null;
  const chosen = await pickSessionFromContext(sessions);
  if (chosen) return chosen;
  throw new CashSessionChoiceRequiredError(sessions.map((s) => s.code), await branchAllowsCashChoice(sessions[0].branchId));
}

// Devuelve la primera sesión/turno de caja ABIERTO de una sucursal (para comandas de mozo), o null.
export async function getActiveSessionForBranch(branchId?: number) {
  const db = getTenantDb();
  if (!branchId) return null;
  const [row] = await db
    .select()
    .from(cashSessions)
    .innerJoin(cashRegisters, eq(cashSessions.registerId, cashRegisters.id))
    .where(and(eq(cashRegisters.branchId, branchId), eq(cashSessions.status, 'open')))
    .orderBy(desc(cashSessions.openedAt))
    .limit(1);
  return row ? row.cash_sessions : null;
}

export const SUPPORTING_DOC_TYPES = ['boleta', 'factura', 'rxh', 'vale', 'ticket', 'otro'] as const;
export type SupportingDocType = (typeof SUPPORTING_DOC_TYPES)[number];

export async function addCashMovement(
  sessionId: number,
  data: {
    movementType: 'income' | 'expense' | 'withdrawal' | 'deposit';
    concept: string;
    amount: number;
    paymentMethod?: string;
    orderId?: string;
    reference?: string;
    reasonId?: number;
    beneficiaryName?: string;
    beneficiaryDoc?: string;
    supportingDocType?: string;
    supportingDocNumber?: string;
    originalCurrency?: string;
    originalAmount?: number;
    appliedExchangeRate?: number;
  },
  actor?: AuditActor
) {
  const db = getTenantDb();

  if (!['income', 'expense', 'withdrawal', 'deposit'].includes(data.movementType)) throw new Error('Tipo de movimiento inválido');
  if (!(data.amount > 0)) throw new Error('El monto debe ser mayor a 0');
  // Estas referencias marcan los ajustes automáticos (reverso, devolución, cambio de forma de pago)
  if (data.reference && AUTOMATIC_MOVEMENT_REFERENCES.includes(data.reference.trim().toLowerCase())) {
    throw new Error('Esa referencia está reservada para los ajustes automáticos; usa otra');
  }

  const [session] = await db.select().from(cashSessions).where(eq(cashSessions.id, sessionId));
  if (!session) throw new Error('Sesión no encontrada');
  if (session.status !== 'open') throw new Error('La sesión ya está cerrada');

  // Categoría: de la sucursal del turno y del sentido del movimiento (egreso / ingreso)
  let concept = (data.concept ?? '').trim();
  if (data.reasonId) {
    const isOut = data.movementType === 'expense' || data.movementType === 'withdrawal';
    const [reason] = await db
      .select({ id: reasons.id, description: reasons.description })
      .from(reasons)
      .where(and(eq(reasons.id, data.reasonId), eq(reasons.branchId, session.branchId), eq(reasons.type, isOut ? 'cash_expense' : 'cash_income')));
    if (!reason) throw new Error('Categoría inválida para este movimiento');
    if (!concept) concept = reason.description;
  }
  if (!concept) throw new Error('Indica el concepto o la categoría del movimiento');

  const supportingDocType = data.supportingDocType?.trim().toLowerCase() || null;
  if (supportingDocType && !SUPPORTING_DOC_TYPES.includes(supportingDocType as SupportingDocType)) {
    throw new Error('Tipo de documento sustentatorio inválido');
  }

  // Retiros/depósitos son efectivo por naturaleza; el resto según el método configurado.
  const isCash = (data.movementType === 'withdrawal' || data.movementType === 'deposit')
    ? true
    : await resolveIsCash(data.paymentMethod);

  const origCurrency = data.originalCurrency?.trim().toUpperCase().slice(0, 3) || null;
  const hasForeign = !!origCurrency && data.originalAmount != null && data.originalAmount > 0 && data.appliedExchangeRate != null && data.appliedExchangeRate > 0;

  return db.transaction(async (tx) => {
    const receiptNumber = await nextMovementReceiptNumber(tx, session.branchId, data.movementType);
    const [movement] = await tx
      .insert(cashMovements)
      .values({
        sessionId,
        movementType: data.movementType,
        concept: concept.slice(0, 200),
        amount: round2(data.amount),
        paymentMethod: data.paymentMethod,
        isCash,
        orderId: data.orderId ?? null,
        reference: data.reference?.trim().slice(0, 100) || null,
        reasonId: data.reasonId ?? null,
        receiptNumber,
        beneficiaryName: data.beneficiaryName?.trim().slice(0, 150) || null,
        beneficiaryDoc: data.beneficiaryDoc?.trim().slice(0, 25) || null,
        supportingDocType,
        supportingDocNumber: data.supportingDocNumber?.trim().slice(0, 40) || null,
        originalCurrency: hasForeign ? origCurrency : null,
        originalAmount: hasForeign ? round2(data.originalAmount!) : null,
        appliedExchangeRate: hasForeign ? data.appliedExchangeRate!.toFixed(6) : null,
        createdBy: actor?.userName ?? 'sistema',
      })
      .returning();

    // Recalcular acumulados del turno (efectivo-only en expectedBalance)
    const updated = await recomputeSessionTotals(tx, sessionId);

    await writeAuditLog({
      tableName: 'cash_movements',
      operation: 'INSERT',
      recordId: movement.id,
      afterData: movement,
      userId: actor?.userId,
      userName: actor?.userName,
      module: 'caja',
      description: `Movimiento de caja [${receiptNumber} · ${data.movementType}]: ${concept} — S/ ${round2(data.amount)}`,
    });

    return { movement, session: updated };
  });
}

// Anulación controlada de un movimiento manual (RI/RE/RT/DP) dentro de un turno abierto.
// No se elimina físicamente: se marca voidedAt/voidReason y se excluye del arqueo.
export async function voidCashMovement(
  sessionId: number,
  movementId: number,
  data: { reason: string; password?: string },
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const reason = (data.reason ?? '').trim();
  if (!reason) throw new Error('Indica el motivo de la anulación');

  const [session] = await db.select().from(cashSessions).where(eq(cashSessions.id, sessionId));
  if (!session) throw new Error('Sesión no encontrada');
  if (session.status !== 'open') throw new Error('Solo se pueden anular movimientos en un turno abierto');

  const [movement] = await db
    .select()
    .from(cashMovements)
    .where(and(eq(cashMovements.id, movementId), eq(cashMovements.sessionId, sessionId)));
  if (!movement) throw new Error('Movimiento no encontrado en este turno');
  if (movement.voidedAt) throw new Error('El movimiento ya fue anulado');
  if (movement.orderId || (movement.reference && AUTOMATIC_MOVEMENT_REFERENCES.includes(movement.reference.trim().toLowerCase()))) {
    throw new Error('Solo se pueden anular movimientos manuales (RI/RE/RT/DP), no ventas ni ajustes automáticos');
  }

  let authorizedById: number | null = null;
  if (data.password?.trim()) {
    const auth = await authorizeByPassword('caja.anular_movimiento', data.password.trim());
    if (!auth) throw new Error('Contraseña de autorización inválida');
    authorizedById = auth.userId;
  }

  let voidedByName = actor?.userName ?? null;
  if (!voidedByName && actor?.userId) {
    const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, actor.userId));
    voidedByName = u?.name ?? null;
  }

  return db.transaction(async (tx) => {
    const [voided] = await tx
      .update(cashMovements)
      .set({
        voidedAt: new Date(),
        voidedBy: voidedByName ?? 'sistema',
        voidReason: reason.slice(0, 200),
        voidAuthorizedById: authorizedById,
      })
      .where(eq(cashMovements.id, movementId))
      .returning();

    const updated = await recomputeSessionTotals(tx, sessionId);

    await writeAuditLog({
      tableName: 'cash_movements',
      operation: 'VOID',
      recordId: movementId,
      beforeData: movement,
      afterData: voided,
      userId: actor?.userId,
      userName: voidedByName ?? actor?.userName,
      module: 'caja',
      description: `Anulación de movimiento ${movement.receiptNumber ?? `#${movementId}`}: ${movement.concept} (S/ ${movement.amount}) — Motivo: ${reason}`,
      ipAddress: actor?.ip ?? null,
    });

    return { movement: voided, session: updated };
  });
}

// Ingresos de venta vigentes de un pedido (splitId null) o de una cuenta: los que aún no tienen
// reverso. El reverso no enlaza al ingreso: se emparejan por orden (los primeros N quedan revertidos).
// Los movimientos de cambio de forma de pago (otro turno) no cuentan como cobro ni como reverso.
async function unreversedSaleIncomes(orderId: string | null, splitId: number | null) {
  const db = getTenantDb();
  const keyCond = splitId != null
    ? eq(cashMovements.splitId, splitId)
    : and(eq(cashMovements.orderId, orderId ?? ''), isNull(cashMovements.splitId));
  const rows = await db
    .select()
    .from(cashMovements)
    .where(and(keyCond, or(isNull(cashMovements.reference), ne(cashMovements.reference, 'cambio_forma_pago'))))
    .orderBy(asc(cashMovements.id));
  const incomes = rows.filter((r) => r.movementType === 'income');
  const reversed = rows.filter((r) => r.movementType === 'expense' && r.reference === 'reverso').length;
  return incomes.slice(reversed);
}

// Crea automáticamente el INGRESO de caja al cobrar un pedido.
// Se atribuye al turno del CAJERO que cobró (orders.collectedSessionId), NO al del mozo.
// Idempotente: si ya existe un ingreso vigente (sin reverso) para ese pedido, no duplica.
// No lanza error: si el turno no existe/está cerrado, devuelve created=false (el pago no se bloquea).
export async function recordOrderSaleIncome(
  orderId: string,
  data: { amount: number; paymentMethod?: string | null; tipAmount?: number; reference?: string | null },
  actor?: AuditActor,
): Promise<{ created: boolean; reason?: string }> {
  const db = getTenantDb();

  // Tras anular el comprobante (cambio de documento) el ingreso anterior ya tiene reverso: el
  // nuevo cobro sí se registra.
  if ((await unreversedSaleIncomes(orderId, null)).length > 0) return { created: false, reason: 'already_recorded' };

  // Atribución al turno del cajero que cobró (collectedSessionId), no al del mozo creador.
  const [order] = await db
    .select({
      collectedSessionId: orders.collectedSessionId,
      paymentMethodId: orders.paymentMethodId,
      retentionPercentage: orders.retentionPercentage,
      retentionAmount: orders.retentionAmount,
      trackingCode: orders.trackingCode,
      tableName: orders.tableName,
      deliveryType: orders.deliveryType,
    })
    .from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order?.collectedSessionId) return { created: false, reason: 'no_session_linked' };
  const [session] = await db.select().from(cashSessions).where(eq(cashSessions.id, order.collectedSessionId)).limit(1);
  if (!session) return { created: false, reason: 'session_not_found' };
  if (session.status !== 'open') return { created: false, reason: 'session_closed' };

  // Descontar anticipos ya aplicados al pedido (el dinero del anticipo ya entró en su turno original).
  const appliedRows = await db
    .select({ amount: customerAdvanceApplications.amount })
    .from(customerAdvanceApplications)
    .where(and(eq(customerAdvanceApplications.orderId, orderId), isNull(customerAdvanceApplications.reversedAt)));
  const appliedAdvancesTotal = appliedRows.reduce((acc, r) => acc + toNum(r.amount), 0);
  const netSaleAmount = Math.max(0, data.amount - appliedAdvancesTotal);
  const tipNumCheck = toNum(data.tipAmount);
  if (netSaleAmount + tipNumCheck <= 0.009) {
    return { created: false, reason: 'covered_by_advance' };
  }

  // isCash por id del método del pedido (estable); fallback al nombre.
  const isCash = await resolveIsCashByMethod(order.paymentMethodId, data.paymentMethod);

  await db.transaction(async (tx) => {
    const tipNum = toNum(data.tipAmount);
    const totalCharged = round2(netSaleAmount + tipNum);
    const tipNote = tipNum > 0 ? ` (propina S/ ${round2(tipNum)})` : '';
    const advanceNote = appliedAdvancesTotal > 0 ? ` · anticipo S/ ${round2(appliedAdvancesTotal)}` : '';

    const [movement] = await tx
      .insert(cashMovements)
      .values({
        sessionId: session.id,
        movementType: 'income',
        concept: `${formatOrderConcept(order, orderId)}${advanceNote}${tipNote}`.slice(0, 200),
        amount: totalCharged,
        tipAmount: round2(tipNum),
        paymentMethod: data.paymentMethod ?? null,
        retentionPercentage: order.retentionPercentage ?? '0.00',
        retentionAmount: order.retentionAmount ?? '0.00',
        isCash,
        orderId,
        reference: data.reference?.trim().slice(0, 50) || null,
        createdBy: actor?.userName ?? 'sistema',
      })
      .returning();

    await recomputeSessionTotals(tx, session.id);

    const retentionNote = toNum(order.retentionAmount) > 0 ? ` (retención S/ ${order.retentionAmount})` : '';
    await writeAuditLog({
      tableName: 'cash_movements',
      operation: 'INSERT',
      recordId: movement.id,
      afterData: movement,
      userId: actor?.userId,
      userName: actor?.userName,
      module: 'caja',
      description: `Ingreso por venta ${orderId} (${data.paymentMethod ?? 'efectivo'}) — S/ ${totalCharged}${tipNote}${retentionNote}`,
    });
  });

  return { created: true };
}

// Pago mixto: un ingreso por cada método (cada uno con su isCash y su retención) en el
// turno del cajero que cobró. Mismo criterio de idempotencia que recordOrderSaleIncome:
// si el pedido ya tiene un ingreso a nivel pedido, no registra nada.
export async function recordOrderMultiPaymentIncome(
  orderId: string,
  lines: Array<{
    amount: number;
    tipAmount?: number;
    paymentMethod: string;
    isCash: boolean;
    retentionPercentage: string;
    retentionAmount: string;
    reference?: string | null;
    originalCurrency?: string | null;
    originalAmount?: number | null;
    appliedExchangeRate?: number | null;
  }>,
  actor?: AuditActor,
): Promise<{ created: boolean; reason?: string }> {
  const db = getTenantDb();

  if ((await unreversedSaleIncomes(orderId, null)).length > 0) return { created: false, reason: 'already_recorded' };

  const [order] = await db
    .select({
      collectedSessionId: orders.collectedSessionId,
      trackingCode: orders.trackingCode,
      tableName: orders.tableName,
      deliveryType: orders.deliveryType,
    })
    .from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order?.collectedSessionId) return { created: false, reason: 'no_session_linked' };
  const [session] = await db.select().from(cashSessions).where(eq(cashSessions.id, order.collectedSessionId)).limit(1);
  if (!session) return { created: false, reason: 'session_not_found' };
  if (session.status !== 'open') return { created: false, reason: 'session_closed' };

  await db.transaction(async (tx) => {
    for (const [i, line] of lines.entries()) {
      // Como en el cobro simple y en la cuenta dividida: `amount` es lo cobrado al cliente con
      // la propina incluida (cuenta en el efectivo de la caja) y la propina va aparte en tipAmount.
      const tipNum = toNum(line.tipAmount);
      const totalCharged = round2(line.amount + tipNum);
      const tipNote = tipNum > 0 ? ` (propina S/ ${round2(tipNum)})` : '';
      const [movement] = await tx
        .insert(cashMovements)
        .values({
          sessionId: session.id,
          movementType: 'income',
          concept: `${formatOrderConcept(order, orderId)} · pago ${i + 1}/${lines.length}${tipNote}`,
          amount: totalCharged,
          tipAmount: round2(tipNum),
          paymentMethod: line.paymentMethod,
          retentionPercentage: line.retentionPercentage,
          retentionAmount: line.retentionAmount,
          isCash: line.isCash,
          orderId,
          reference: line.reference?.trim().slice(0, 50) || null,
          originalCurrency: line.originalCurrency?.trim().toUpperCase().slice(0, 3) || null,
          originalAmount: line.originalAmount != null && line.originalAmount > 0 ? round2(line.originalAmount) : null,
          appliedExchangeRate: line.appliedExchangeRate != null && line.appliedExchangeRate > 0 ? line.appliedExchangeRate.toFixed(6) : null,
          createdBy: actor?.userName ?? 'sistema',
        })
        .returning();

      await writeAuditLog({
        tableName: 'cash_movements',
        operation: 'INSERT',
        recordId: movement.id,
        afterData: movement,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'caja',
        description: `Ingreso por venta ${orderId} (pago mixto ${i + 1}/${lines.length}: ${line.paymentMethod}) — S/ ${totalCharged}${tipNote}`,
      });
    }
    await recomputeSessionTotals(tx, session.id);
  });

  return { created: true };
}

// Revierte TODOS los ingresos vigentes de un pedido anulado/cancelado (nivel pedido y por split).
// Inserta un egreso de reverso por cada ingreso sin reverso: en su turno si sigue abierto; si ya
// cerró, en el turno abierto de quien anula en la sucursal del pedido (como el cambio de forma de pago).
// Idempotente: los ingresos ya revertidos no se vuelven a revertir.
export async function reverseOrderSaleMovement(
  orderId: string,
  actor?: AuditActor,
): Promise<{ reversed: boolean; reason?: string }> {
  const db = getTenantDb();

  const allIncomes = await db
    .select({ splitId: cashMovements.splitId })
    .from(cashMovements)
    .where(and(eq(cashMovements.orderId, orderId), eq(cashMovements.movementType, 'income')));
  if (allIncomes.length === 0) return { reversed: false, reason: 'no_income' };

  const splitKeys = [...new Set(allIncomes.map((r) => r.splitId))];
  const incomes = (await Promise.all(splitKeys.map((sid) => unreversedSaleIncomes(orderId, sid)))).flat();

  const [order] = await db.select({ branchId: orders.branchId }).from(orders).where(eq(orders.id, orderId)).limit(1);
  const actorSession = await getActiveSessionForUserInBranch(actor?.userId, order?.branchId);

  const sessionsToRecompute = new Set<number>();
  let any = false;

  await db.transaction(async (tx) => {
    for (const income of incomes) {
      const [session] = await tx.select().from(cashSessions).where(eq(cashSessions.id, income.sessionId));
      const targetSessionId = session?.status === 'open' ? income.sessionId : actorSession?.id;
      if (!targetSessionId) continue; // turno cerrado y quien anula no tiene turno abierto
      const fromClosed = targetSessionId !== income.sessionId;
      const [movement] = await tx
        .insert(cashMovements)
        .values({
          sessionId: targetSessionId,
          movementType: 'expense',
          concept: `Reverso venta ${orderId} (anulada)${fromClosed ? ' · cobrada en un turno ya cerrado' : ''}`,
          amount: income.amount,
          paymentMethod: income.paymentMethod,
          retentionPercentage: income.retentionPercentage,
          retentionAmount: income.retentionAmount,
          isCash: income.isCash,
          orderId,
          splitId: income.splitId,
          reference: 'reverso',
          createdBy: actor?.userName ?? 'sistema',
        })
        .returning();
      sessionsToRecompute.add(targetSessionId);
      any = true;
      await writeAuditLog({
        tableName: 'cash_movements',
        operation: 'INSERT',
        recordId: movement.id,
        afterData: movement,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'caja',
        description: `Reverso de venta ${orderId}${income.splitId ? ` (cuenta ${income.splitId})` : ''} — S/ ${income.amount}`,
      });
    }
    for (const sid of sessionsToRecompute) await recomputeSessionTotals(tx, sid);
  });

  return { reversed: any, reason: any ? undefined : 'nothing_to_reverse' };
}

// Registra el ingreso de UNA cuenta/split al marcarse pagada (#5: un movimiento por split).
// Idempotente por splitId. Atribuye al turno del cajero que cobró (collectedSessionId explícito),
// con fallback a order.collectedSessionId si no se pasa.
export async function recordSplitSaleIncome(
  splitId: number,
  actor?: AuditActor,
  collectedSessionId?: number,
): Promise<{ created: boolean; reason?: string }> {
  const db = getTenantDb();

  if ((await unreversedSaleIncomes(null, splitId)).length > 0) return { created: false, reason: 'already_recorded' };

  const [split] = await db.select().from(orderSplits).where(eq(orderSplits.id, splitId)).limit(1);
  if (!split) return { created: false, reason: 'split_not_found' };

  const [order] = await db.select({ collectedSessionId: orders.collectedSessionId, trackingCode: orders.trackingCode, tableName: orders.tableName, deliveryType: orders.deliveryType }).from(orders).where(eq(orders.id, split.orderId)).limit(1);
  const targetSessionId = collectedSessionId ?? order?.collectedSessionId;
  if (!targetSessionId) return { created: false, reason: 'no_session_linked' };
  const [session] = await db.select().from(cashSessions).where(eq(cashSessions.id, targetSessionId)).limit(1);
  if (!session) return { created: false, reason: 'session_not_found' };
  if (session.status !== 'open') return { created: false, reason: 'session_closed' };

  const splitPayments = await db
    .select()
    .from(orderPayments)
    .where(eq(orderPayments.splitId, splitId));

  await db.transaction(async (tx) => {
    if (splitPayments.length > 0) {
      for (const sp of splitPayments) {
        const itemAmount = toNum(sp.amount);
        const itemTip = toNum(sp.tipAmount);
        const totalCharged = round2(itemAmount + itemTip);
        const tipNote = itemTip > 0 ? ` (propina S/ ${itemTip.toFixed(2)})` : '';

        const [movement] = await tx
          .insert(cashMovements)
          .values({
            sessionId: session.id,
            movementType: 'income',
            concept: `${formatOrderConcept(order, split.orderId)} · ${split.label ?? 'cuenta'} (${sp.paymentMethod})${tipNote}`,
            amount: totalCharged,
            tipAmount: itemTip.toFixed(2),
            paymentMethod: sp.paymentMethod,
            retentionPercentage: sp.retentionPercentage ?? '0.00',
            retentionAmount: sp.retentionAmount ?? '0.00',
            isCash: sp.isCash,
            orderId: split.orderId,
            splitId,
            reference: sp.reference?.trim().slice(0, 50) || null,
            createdBy: actor?.userName ?? 'sistema',
          })
          .returning();

        const retentionNote = toNum(sp.retentionAmount) > 0 ? ` (retención S/ ${sp.retentionAmount})` : '';
        await writeAuditLog({
          tableName: 'cash_movements',
          operation: 'INSERT',
          recordId: movement.id,
          afterData: movement,
          userId: actor?.userId,
          userName: actor?.userName,
          module: 'caja',
          description: `Ingreso por venta ${split.orderId} (cuenta ${split.label ?? splitId}, ${sp.paymentMethod}) — S/ ${totalCharged}${tipNote}${retentionNote}`,
        });
      }
    } else {
      const amount = toNum(split.total);
      const tip = toNum(split.tipAmount);
      const totalCharged = round2(amount + tip);
      const tipNote = tip > 0 ? ` (propina S/ ${tip.toFixed(2)})` : '';
      const isCash = await resolveIsCashByMethod(split.paymentMethodId, split.paymentMethod);
      const [movement] = await tx
        .insert(cashMovements)
        .values({
          sessionId: session.id,
          movementType: 'income',
          concept: `${formatOrderConcept(order, split.orderId)} · ${split.label ?? 'cuenta'}${tipNote}`,
          amount: totalCharged,
          tipAmount: tip.toFixed(2),
          paymentMethod: split.paymentMethod ?? null,
          retentionPercentage: split.retentionPercentage ?? '0.00',
          retentionAmount: split.retentionAmount ?? '0.00',
          isCash,
          orderId: split.orderId,
          splitId,
          createdBy: actor?.userName ?? 'sistema',
        })
        .returning();

      const retentionNote = toNum(split.retentionAmount) > 0 ? ` (retención S/ ${split.retentionAmount})` : '';
      await writeAuditLog({
        tableName: 'cash_movements',
        operation: 'INSERT',
        recordId: movement.id,
        afterData: movement,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'caja',
        description: `Ingreso por venta ${split.orderId} (cuenta ${split.label ?? splitId}, ${split.paymentMethod ?? 'efectivo'}) — S/ ${round2(amount)}${retentionNote}`,
      });
    }

    await recomputeSessionTotals(tx, session.id);
  });

  return { created: true };
}

// Revierte el ingreso de UNA cuenta/split (cuando se desmarca el pago).
export async function reverseSplitSaleIncome(
  splitId: number,
  actor?: AuditActor,
): Promise<{ reversed: boolean; reason?: string }> {
  const db = getTenantDb();

  const [anyIncome] = await db
    .select({ id: cashMovements.id })
    .from(cashMovements)
    .where(and(eq(cashMovements.splitId, splitId), eq(cashMovements.movementType, 'income')))
    .limit(1);
  if (!anyIncome) return { reversed: false, reason: 'no_income' };

  const [income] = await unreversedSaleIncomes(null, splitId);
  if (!income) return { reversed: false, reason: 'already_reversed' };

  const [session] = await db.select().from(cashSessions).where(eq(cashSessions.id, income.sessionId));
  if (!session || session.status !== 'open') return { reversed: false, reason: 'session_closed' };

  await db.transaction(async (tx) => {
    const [movement] = await tx
      .insert(cashMovements)
      .values({
        sessionId: income.sessionId,
        movementType: 'expense',
        concept: `Reverso cuenta ${income.orderId ?? ''} (pago revertido)`,
        amount: income.amount,
        paymentMethod: income.paymentMethod,
        retentionPercentage: income.retentionPercentage,
        retentionAmount: income.retentionAmount,
        isCash: income.isCash,
        orderId: income.orderId,
        splitId,
        reference: 'reverso',
        createdBy: actor?.userName ?? 'sistema',
      })
      .returning();
    await recomputeSessionTotals(tx, income.sessionId);
    await writeAuditLog({
      tableName: 'cash_movements',
      operation: 'INSERT',
      recordId: movement.id,
      afterData: movement,
      userId: actor?.userId,
      userName: actor?.userName,
      module: 'caja',
      description: `Reverso de cuenta ${splitId} — S/ ${income.amount}`,
    });
  });

  return { reversed: true };
}

// #6 Devolución/reembolso de un pedido: egreso ligado al pedido en el turno abierto
// del que registra la devolución (de ahí sale físicamente el dinero). Monto total o parcial.
export async function refundOrder(
  orderId: string,
  data: { amount: number; reason?: string },
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const [order] = await db
    .select({ paymentMethodId: orders.paymentMethodId, paymentMethod: orders.paymentMethod, total: orders.total, trackingCode: orders.trackingCode, branchId: orders.branchId })
    .from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) throw new Error('Pedido no encontrado');

  const amount = toNum(data.amount);
  if (amount <= 0) throw new Error('Monto de devolución inválido');
  if (amount > toNum(order.total)) throw new Error('La devolución no puede superar el total del pedido');

  const session = await getActiveSessionForUserInBranch(actor?.userId, order.branchId);
  if (!session) throw new Error('Necesitas un turno de caja abierto para registrar la devolución');

  const isCash = await resolveIsCashByMethod(order.paymentMethodId, order.paymentMethod);

  return db.transaction(async (tx) => {
    const [movement] = await tx
      .insert(cashMovements)
      .values({
        sessionId: session.id,
        movementType: 'expense',
        concept: `Devolución pedido ${order.trackingCode ?? orderId}${data.reason ? ` — ${data.reason}` : ''}`,
        amount: round2(amount),
        paymentMethod: order.paymentMethod,
        isCash,
        orderId,
        reference: 'devolucion',
        createdBy: actor?.userName ?? 'sistema',
      })
      .returning();
    const updated = await recomputeSessionTotals(tx, session.id);
    await writeAuditLog({
      tableName: 'cash_movements',
      operation: 'INSERT',
      recordId: movement.id,
      afterData: movement,
      userId: actor?.userId,
      userName: actor?.userName,
      module: 'caja',
      description: `Devolución pedido ${orderId} — S/ ${round2(amount)}`,
    });
    return { movement, session: updated };
  });
}

/**
 * Cierre de turno con pedidos abiertos sin una contraseña de autorización válida.
 * El controller responde 409 con `requiresAuthorization` y la lista de pedidos.
 */
// Ubicación del dispositivo obligatoria para abrir/cerrar caja cuando la sucursal lo exige: el navegador
// debe entregar lat/lng reales (geo.status === 'ok'). El controller responde 422 con requiresLocation.
export class LocationRequiredError extends Error {
  constructor(message = 'Se requiere la ubicación del dispositivo (activa la ubicación) para operar la caja') {
    super(message);
  }
}

// Se exigen lat, lng y precisión; una precisión mayor a 5 km no sirve como ubicación de caja.
// No se confía solo en el admin: la API aplica la misma regla.
function assertDeviceLocation(geo?: GeoInput | null) {
  if (!geo || geo.status !== 'ok' || geo.lat == null || geo.lng == null || geo.accuracy == null) {
    throw new LocationRequiredError();
  }
  if (geo.accuracy > MAX_CASH_ACCURACY_M) {
    throw new LocationRequiredError(
      `La ubicación es demasiado imprecisa (±${Math.round(geo.accuracy / 1000)} km). Activa el WiFi o el GPS del dispositivo y reintenta`,
    );
  }
}

/** Datos del equipo que opera la caja (los arma el controller con la cabecera y los permisos). */
export interface CashDeviceInput {
  geo?: GeoInput | null;
  // Token del equipo vinculado (cabecera X-Cash-Terminal)
  terminalToken?: string | null;
  // Quien gestiona cajas (caja.gestionar_cajas) opera desde cualquier equipo
  canOperateAnyRegister?: boolean;
}

// Control de equipos por sucursal (apagado por defecto): equipo vinculado a la caja y/o ubicación.
async function assertCashDevice(branchId: number, registerId: number | null, device: CashDeviceInput) {
  if (device.canOperateAnyRegister) return;
  const db = getTenantDb();
  const [cfg] = await db
    .select({ requireCashTerminal: branches.requireCashTerminal, requireCashLocation: branches.requireCashLocation })
    .from(branches)
    .where(eq(branches.id, branchId))
    .limit(1);
  if (!cfg) return;
  if (cfg.requireCashTerminal && registerId != null && !(await isTerminalLinkedToRegister(device.terminalToken, registerId))) {
    throw new TerminalRequiredError();
  }
  if (cfg.requireCashLocation) assertDeviceLocation(device.geo);
}

export class OpenOrdersOnCloseError extends Error {
  openOrders: { id: string; trackingCode: string | null }[];
  constructor(message: string, openOrders: { id: string; trackingCode: string | null }[]) {
    super(message);
    this.openOrders = openOrders;
  }
}

// ─── Conteo del cierre por medio de pago ────────────────────────────────────────────────

export interface CloseCountInput { method: string; amount: number }
export const CASH_COUNT_METHOD = 'Efectivo';

// Filas del conteo: "Efectivo" (fondo + cobros en efectivo - egresos en efectivo, es decir el
// expectedBalance) y cada medio no efectivo activo de la sucursal o usado en el turno, con su neto.
async function buildCloseCountRows(session: typeof cashSessions.$inferSelect) {
  const db = getTenantDb();
  const methods = await db
    .select({ name: paymentMethods.name, isCash: paymentMethods.isCash, isActive: paymentMethods.isActive })
    .from(paymentMethods)
    .where(or(eq(paymentMethods.branchId, session.branchId), isNull(paymentMethods.branchId)));
  const movements = await db.select().from(cashMovements).where(eq(cashMovements.sessionId, session.id));

  const nonCash = new Map<string, { method: string; expected: number }>();
  for (const pm of methods) {
    if (pm.isActive && !pm.isCash) nonCash.set(pm.name.trim().toLowerCase(), { method: pm.name.trim(), expected: 0 });
  }
  for (const m of movements) {
    if (m.voidedAt) continue;
    const cash = m.isCash != null ? m.isCash : isCashMethod(m.paymentMethod);
    if (cash) continue;
    const name = (m.paymentMethod ?? '').trim() || 'Otro';
    const row = nonCash.get(name.toLowerCase()) ?? { method: name, expected: 0 };
    const amt = toNum(m.amount);
    row.expected += m.movementType === 'income' || m.movementType === 'deposit' ? amt : -amt;
    nonCash.set(name.toLowerCase(), row);
  }
  return [
    { method: CASH_COUNT_METHOD, isCash: true, expected: toNum(session.expectedBalance) },
    ...[...nonCash.values()].map((r) => ({ method: r.method, isCash: false, expected: r.expected })),
  ];
}

async function isBlindClose(registerId: number | null) {
  if (registerId == null) return false;
  return !!(await resolveForRegister(registerId)).CLOSE_BLIND_COUNT;
}

/**
 * Qué debe mostrar el diálogo de cierre. A ciegas: solo los medios a contar (sin montos).
 * Declarado: los montos registrados, tal cual se declararán (también para quien no ve la contabilidad).
 */
export async function getCloseCountSummary(sessionId: number) {
  const db = getTenantDb();
  const [session] = await db.select().from(cashSessions).where(eq(cashSessions.id, sessionId));
  if (!session) throw new Error('Sesión no encontrada');
  const blind = await isBlindClose(session.registerId);
  const rows = await buildCloseCountRows(session);
  return {
    mode: blind ? 'blind' as const : 'declared' as const,
    methods: rows.map((r) => ({ method: r.method, isCash: r.isCash, amount: blind ? null : round2(r.expected) })),
  };
}

async function resolveCloseCount(session: typeof cashSessions.$inferSelect, counted?: CloseCountInput[]) {
  const blind = await isBlindClose(session.registerId);
  const rows = await buildCloseCountRows(session);
  let countedFor: (r: { method: string; expected: number }) => number = (r) => r.expected;
  if (blind) {
    if (!Array.isArray(counted) || counted.length === 0) {
      throw new Error('Cierre a ciegas: ingresa el efectivo contado y lo cobrado con cada medio de pago');
    }
    const byMethod = new Map<string, number>();
    for (const c of counted) {
      if (typeof c?.method !== 'string' || !Number.isFinite(c.amount) || c.amount < 0) {
        throw new Error('Los montos contados deben ser números mayores o iguales a 0');
      }
      byMethod.set(c.method.trim().toLowerCase(), c.amount);
    }
    if (!byMethod.has(CASH_COUNT_METHOD.toLowerCase())) throw new Error('Cierre a ciegas: ingresa el efectivo contado');
    countedFor = (r) => byMethod.get(r.method.toLowerCase()) ?? 0;
  }
  const methods = rows.map((r) => {
    const value = countedFor(r);
    return { method: r.method, isCash: r.isCash, expected: round2(r.expected), counted: round2(value), difference: round2(value - r.expected) };
  });
  return {
    closingBalance: countedFor(rows[0]),
    breakdown: { mode: blind ? 'blind' as const : 'declared' as const, methods },
  };
}

/**
 * Verifica la autorización para cerrar un turno con pedidos abiertos (código de WhatsApp o
 * contraseña de supervisor) sin consumirla: el diálogo de cierre la valida antes de imprimir el
 * arqueo; el cierre la vuelve a validar y consume el código.
 */
export async function verifyCloseAuthorization(id: number, data: { password?: string; authCode?: string }) {
  const db = getTenantDb();
  const [session] = await db.select({ status: cashSessions.status }).from(cashSessions).where(eq(cashSessions.id, id));
  if (!session) throw new Error('Sesión no encontrada');
  if (session.status !== 'open') throw new Error('La sesión ya está cerrada');

  const authCode = data.authCode?.trim() ?? '';
  const pwd = data.password?.trim() ?? '';
  let authorizedById: number | null = null;
  if (authCode) authorizedById = await consumeCloseAuthorizationCode(id, authCode, false);
  if (!authorizedById && pwd) {
    const auth = await authorizeByPassword('seguridad.autorizar_cierre_turno', pwd);
    authorizedById = auth?.userId ?? null;
  }
  if (!authorizedById) {
    throw new OpenOrdersOnCloseError(
      authCode
        ? 'Código de autorización o contraseña inválidos. Si el código venció o ya se usó, solicita uno nuevo.'
        : 'Contraseña de autorización inválida',
      [],
    );
  }
  const [user] = await db.select({ name: users.name }).from(users).where(eq(users.id, authorizedById));
  return { authorizedById, authorizedByName: user?.name ?? null };
}

export interface CloseDenominationInput {
  currency: 'PEN' | 'USD';
  counts: Record<string, number>;
  total: number;
}

export async function closeCashSession(
  id: number,
  data: {
    closingBalance: number;
    notes?: string;
    password?: string;
    authCode?: string;
    counted?: CloseCountInput[];
    denominations?: CloseDenominationInput[];
  } & CashDeviceInput,
  actor?: AuditActor
) {
  const db = getTenantDb();

  const [session] = await db.select().from(cashSessions).where(eq(cashSessions.id, id));
  if (!session) throw new Error('Sesión no encontrada');
  if (session.status !== 'open') throw new Error('La sesión ya está cerrada');

  // Equipo vinculado y/o ubicación, según la configuración de la sucursal
  await assertCashDevice(session.branchId, session.registerId, data);

  // Conteo por medio de pago (antes de consumir una autorización): a ciegas, lo que escribe el
  // cajero; declarado, lo registrado. El efectivo contado lo calcula siempre el servidor.
  const count = await resolveCloseCount(session, data.counted);

  // Pedidos abiertos del turno (creados en él o transferidos a él): sin cobrar o sin terminar.
  // Se puede cerrar igual con contraseña de autorización; los pedidos siguen abiertos y los
  // cobra el siguiente turno (el ingreso va al turno de quien cobra: collectedSessionId).
  const openOrders = await db
    .select({ id: orders.id, trackingCode: orders.trackingCode })
    .from(orders)
    .where(and(
      eq(orders.branchId, session.branchId),
      ne(orders.status, 'cancelled'),
      or(ne(orders.status, 'completed'), ne(orders.paymentStatus, 'paid')),
    ));

  let authorizedById: number | null = null;
  if (openOrders.length > 0) {
    // Autoriza el código de 6 dígitos del cierre remoto o la contraseña de un supervisor presente.
    // Un mismo texto puede llegar como ambos (una contraseña numérica de 6 dígitos): primero el código.
    const authCode = data.authCode?.trim() ?? '';
    const pwd = data.password?.trim() ?? '';
    if (authCode) authorizedById = await consumeCloseAuthorizationCode(id, authCode);
    if (!authorizedById && pwd) {
      const auth = await authorizeByPassword('seguridad.autorizar_cierre_turno', pwd);
      authorizedById = auth?.userId ?? null;
    }
    if (!authorizedById) {
      throw new OpenOrdersOnCloseError(
        authCode
          ? 'Código de autorización o contraseña inválidos. Si el código venció o ya se usó, solicita uno nuevo.'
          : pwd
            ? 'Contraseña de autorización inválida'
            : `Hay ${openOrders.length} pedido(s) abierto(s) en este turno: se requiere contraseña de autorización para cerrarlo`,
        openOrders,
      );
    }
  }
  const [authorizer] = authorizedById
    ? await db.select({ name: users.name }).from(users).where(eq(users.id, authorizedById))
    : [];

  // Nombre de quien cierra: el token del tenant solo trae userId
  let closedByName = actor?.userName ?? null;
  if (!closedByName && actor?.userId) {
    const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, actor.userId));
    closedByName = u?.name ?? null;
  }

  const [closingRegister] = session.registerId != null
    ? await db.select({ branchId: cashRegisters.branchId }).from(cashRegisters).where(eq(cashRegisters.id, session.registerId))
    : [];

  const difference = count.closingBalance - toNum(session.expectedBalance);

  const sanitizedDenoms = Array.isArray(data.denominations)
    ? data.denominations
        .filter((d) => (d.currency === 'PEN' || d.currency === 'USD') && d.counts && typeof d.counts === 'object')
        .map((d) => ({
          currency: d.currency,
          counts: Object.fromEntries(
            Object.entries(d.counts).filter(([, qty]) => Number.isFinite(Number(qty)) && Number(qty) > 0).map(([k, qty]) => [k, Math.floor(Number(qty))]),
          ),
          total: Number(Number(d.total || 0).toFixed(2)),
        }))
        .filter((d) => Object.keys(d.counts).length > 0)
    : [];

  const breakdownWithDenoms = sanitizedDenoms.length > 0
    ? { ...count.breakdown, denominations: sanitizedDenoms }
    : count.breakdown;

  const [closed] = await db
    .update(cashSessions)
    .set({
      status: 'closed',
      closedBy: closedByName ?? 'sistema',
      closingBalance: round2(count.closingBalance),
      difference: round2(difference),
      closingBreakdown: breakdownWithDenoms,
      notes: data.notes ?? session.notes,
      closedAt: new Date(),
    })
    .where(eq(cashSessions.id, id))
    .returning();

  await writeAuditLog({
    tableName: 'cash_sessions',
    operation: 'UPDATE',
    recordId: id,
    beforeData: session,
    afterData: openOrders.length > 0 ? { ...closed, openOrders, authorizedById } : closed,
    userId: actor?.userId,
    userName: closedByName,
    module: 'caja',
    description: `Sesión de caja cerrada: ${session.code}. Diferencia: S/ ${round2(difference)}`
      + (openOrders.length > 0 ? `. Cerrada con ${openOrders.length} pedido(s) abierto(s), autorizado por ${authorizer?.name ?? `usuario ${authorizedById}`}` : ''),
    ipAddress: actor?.ip ?? null,
    geo: await geoAuditFields(data.geo ?? null, closingRegister?.branchId),
  });

  return closed;
}

// Apertura manual de gaveta sin venta (auditada y parametrizada).
// Valida turno abierto, impresora de la sucursal con `openDrawer = true`, activación
// `ENABLE_DRAWER_OPEN_WITHOUT_SALE` y, si `PASSWORD_DRAWER_OPEN` está activa, contraseña de supervisor.
export async function openCashDrawerWithoutSale(
  sessionId: number,
  data: { printerId: number; reason: string; password?: string },
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const reason = (data.reason ?? '').trim();
  if (!reason) throw new Error('Indica el motivo para abrir la gaveta');

  const [session] = await db.select().from(cashSessions).where(eq(cashSessions.id, sessionId));
  if (!session) throw new Error('Sesión no encontrada');
  if (session.status !== 'open') throw new Error('El turno debe estar abierto para abrir la gaveta');

  const activationsMap = session.registerId != null ? await resolveForRegister(session.registerId) : {};
  if (!activationsMap.ENABLE_DRAWER_OPEN_WITHOUT_SALE) {
    throw new Error('La apertura manual de gaveta sin venta no está habilitada para esta caja');
  }

  const [printer] = await db
    .select()
    .from(printers)
    .where(and(eq(printers.id, data.printerId), eq(printers.branchId, session.branchId), eq(printers.isActive, true)));
  if (!printer) throw new Error('Impresora no encontrada o inactiva en esta sucursal');
  if (!printer.openDrawer) throw new Error(`La impresora "${printer.name}" no tiene gaveta configurada`);

  let authorizedById: number | null = null;
  if (activationsMap.PASSWORD_DRAWER_OPEN) {
    const pwd = (data.password ?? '').trim();
    if (!pwd) throw new Error('Se requiere contraseña de supervisor para abrir la gaveta sin venta');
    const auth = (await authorizeByPassword('caja.abrir_gaveta', pwd))
      ?? (await authorizeByPassword('seguridad.autorizar_cierre_turno', pwd));
    if (!auth) throw new Error('Contraseña de autorización inválida');
    authorizedById = auth.userId;
  }

  let userName = actor?.userName ?? null;
  if (!userName && actor?.userId) {
    const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, actor.userId));
    userName = u?.name ?? null;
  }

  await writeAuditLog({
    tableName: 'cash_drawer',
    operation: 'INSERT',
    recordId: sessionId,
    afterData: {
      sessionId,
      sessionCode: session.code,
      branchId: session.branchId,
      registerId: session.registerId,
      printerId: printer.id,
      printerName: printer.name,
      reason: reason.slice(0, 200),
      authorizedById,
    },
    userId: actor?.userId,
    userName: userName ?? 'sistema',
    module: 'caja',
    description: `Apertura manual de gaveta sin venta (${printer.name}): ${reason.slice(0, 180)}`,
    ipAddress: actor?.ip ?? null,
  });

  return {
    ok: true,
    sessionId,
    printer: {
      id: printer.id,
      name: printer.name,
      connectionType: printer.connectionType,
      target: printer.target,
      paperColumns: printer.paperColumns,
    },
    authorizedById,
  };
}

type PaymentChangeLine = {
  amount: number;
  tipAmount?: number;
  paymentMethod: string;
  paymentMethodId?: number | null;
  isCash?: boolean;
  retentionPercentage?: string;
  retentionAmount?: string;
  reference?: string | null;
};

// Turno donde se cobró la venta (o la cuenta) y sus ingresos en él. Las correcciones de cambios de
// forma de pago anteriores (reference 'cambio_forma_pago', en otro turno) no cuentan como el cobro.
export async function getOrderPaymentSession(orderId: string, splitId: number | null, actor?: AuditActor) {
  const db = getTenantDb();
  const movements = (await db
    .select()
    .from(cashMovements)
    .where(and(
      eq(cashMovements.orderId, orderId),
      splitId != null ? eq(cashMovements.splitId, splitId) : isNull(cashMovements.splitId),
      eq(cashMovements.movementType, 'income'),
    ))
    .orderBy(asc(cashMovements.id)))
    .filter((m) => m.reference !== 'cambio_forma_pago');

  let sessionId: number;
  if (movements.length > 0) {
    sessionId = movements[0].sessionId;
  } else {
    const [order] = await db.select({ collectedSessionId: orders.collectedSessionId }).from(orders).where(eq(orders.id, orderId));
    if (order?.collectedSessionId) {
      sessionId = order.collectedSessionId;
    } else {
      const activeSession = actor?.userId ? await getActiveSessionForUser(actor.userId) : null;
      if (!activeSession) throw new Error('No se encontró una sesión de caja activa vinculada a esta venta.');
      sessionId = activeSession.id;
    }
  }

  const [session] = await db.select().from(cashSessions).where(eq(cashSessions.id, sessionId));
  if (!session) throw new Error('Sesión de caja no encontrada.');
  return { session, movements: movements.filter((m) => m.sessionId === sessionId) };
}

// Actualiza los movimientos de ingreso de caja por un cambio de forma de pago en un pedido cobrado.
// Turno abierto: se reemplazan sus ingresos. Turno cerrado (solo con `closedSessionAuthorizedById`,
// la contraseña ya validada): su cuadre no se toca y la corrección va al turno abierto de quien cambia.
export async function updateOrderPaymentCashMovements(
  orderId: string,
  splitId: number | null,
  payments: PaymentChangeLine[],
  actor?: AuditActor,
  closedSessionAuthorizedById?: number | null,
): Promise<{ updated: boolean; reason?: string; correctionSessionId?: number }> {
  const db = getTenantDb();
  const { session, movements } = await getOrderPaymentSession(orderId, splitId, actor);
  const sessionId = session.id;
  if (session.status !== 'open') {
    if (!closedSessionAuthorizedById) throw new Error('No se puede cambiar la forma de pago porque el turno de caja donde se cobró ya fue cerrado.');
    return recordClosedSessionPaymentCorrection(orderId, splitId, session, movements, payments, actor, closedSessionAuthorizedById);
  }

  const [order] = await db
    .select({
      trackingCode: orders.trackingCode,
      tableName: orders.tableName,
      deliveryType: orders.deliveryType,
    })
    .from(orders).where(eq(orders.id, orderId)).limit(1);

  let splitLabel = '';
  if (splitId != null) {
    const [sp] = await db.select({ label: orderSplits.label }).from(orderSplits).where(eq(orderSplits.id, splitId)).limit(1);
    splitLabel = ` · ${sp?.label ?? `cuenta #${splitId}`}`;
  }

  await db.transaction(async (tx) => {
    // Eliminar movimientos de ingreso anteriores de este pedido/split en esta sesión
    await tx.delete(cashMovements).where(and(
      eq(cashMovements.orderId, orderId),
      splitId != null ? eq(cashMovements.splitId, splitId) : isNull(cashMovements.splitId),
      eq(cashMovements.sessionId, sessionId),
      eq(cashMovements.movementType, 'income'),
    ));

    // Insertar los nuevos movimientos según los métodos indicados
    for (const [i, p] of payments.entries()) {
      const tipNum = toNum(p.tipAmount);
      const totalCharged = round2(toNum(p.amount) + tipNum);
      const tipNote = tipNum > 0 ? ` (propina S/ ${round2(tipNum)})` : '';
      const multiNote = payments.length > 1 ? ` · pago ${i + 1}/${payments.length}` : '';
      const isCash = p.isCash ?? await resolveIsCashByMethod(p.paymentMethodId, p.paymentMethod);

      const [movement] = await tx
        .insert(cashMovements)
        .values({
          sessionId,
          movementType: 'income',
          concept: `${formatOrderConcept(order, orderId)}${splitLabel}${multiNote}${tipNote}`,
          amount: totalCharged,
          tipAmount: round2(tipNum),
          paymentMethod: p.paymentMethod,
          retentionPercentage: p.retentionPercentage ?? '0.00',
          retentionAmount: p.retentionAmount ?? '0.00',
          isCash,
          orderId,
          splitId,
          reference: p.reference?.trim().slice(0, 50) || null,
          createdBy: actor?.userName ?? 'sistema',
        })
        .returning();

      await writeAuditLog({
        tableName: 'cash_movements',
        operation: 'UPDATE',
        recordId: movement.id,
        afterData: movement,
        userId: actor?.userId,
        userName: actor?.userName,
        module: 'caja',
        description: `Actualización de ingreso por cambio de forma de pago en venta ${orderId} (${p.paymentMethod}) — S/ ${totalCharged}`,
      });
    }

    await recomputeSessionTotals(tx, sessionId);
  });

  return { updated: true };
}

// Cambio de forma de pago de una venta cuyo turno ya cerró (autorizado por contraseña). El turno
// cerrado conserva su cuadre y su liquidación; en el turno abierto de quien hace el cambio, en la
// misma sucursal, sale lo cobrado con los métodos anteriores (egreso) y entra con los nuevos
// (ingreso), como una devolución seguida de un cobro: el total no cambia, solo el reparto por método.
async function recordClosedSessionPaymentCorrection(
  orderId: string,
  splitId: number | null,
  closedSession: CashSessionRow,
  previous: Array<typeof cashMovements.$inferSelect>,
  payments: PaymentChangeLine[],
  actor: AuditActor | undefined,
  authorizedById: number,
): Promise<{ updated: boolean; correctionSessionId: number }> {
  const db = getTenantDb();
  // Lo que sale es la forma de pago VIGENTE (order_payments, que refleja cambios anteriores);
  // sin registros (ventas antiguas), los ingresos del turno cerrado.
  const currentPayments = await db
    .select()
    .from(orderPayments)
    .where(and(
      eq(orderPayments.orderId, orderId),
      splitId != null ? eq(orderPayments.splitId, splitId) : isNull(orderPayments.splitId),
    ));
  const outgoing = currentPayments.length > 0
    ? currentPayments.map((p) => ({
        baseAmount: toNum(p.amount),
        tipAmount: toNum(p.tipAmount),
        amount: toNum(p.amount) + toNum(p.tipAmount),
        paymentMethod: p.paymentMethod,
        isCash: p.isCash,
      }))
    : previous.map((m) => {
        const tip = toNum(m.tipAmount);
        const amt = toNum(m.amount);
        return {
          baseAmount: Math.max(0, amt - tip),
          tipAmount: tip,
          amount: amt,
          paymentMethod: m.paymentMethod,
          isCash: m.isCash ?? isCashMethod(m.paymentMethod),
        };
      });
  if (outgoing.length === 0) {
    throw new Error('No se encontraron los cobros de esta venta en el turno cerrado: no se puede corregir la forma de pago.');
  }

  const current = await getActiveSessionForUserInBranch(actor?.userId, closedSession.branchId);
  if (!current) {
    throw new Error('El turno donde se cobró ya cerró: abre tu turno de caja en esta sucursal para registrar la corrección de la forma de pago.');
  }

  // En turno cerrado el consumo facturado debe coincidir; la propina voluntaria sí puede agregarse o corregirse.
  const previousBase = outgoing.reduce((acc, m) => acc + m.baseAmount, 0);
  const newBase = payments.reduce((acc, p) => acc + toNum(p.amount), 0);
  if (Math.abs(previousBase - newBase) > 0.01) {
    throw new Error(`El turno donde se cobró ya cerró: el consumo base debe sumar lo mismo que la venta (S/ ${previousBase.toFixed(2)}).`);
  }
  const previousTotal = outgoing.reduce((acc, m) => acc + m.amount, 0);
  const newTotal = payments.reduce((acc, p) => acc + toNum(p.amount) + toNum(p.tipAmount), 0);

  const [order] = await db
    .select({ trackingCode: orders.trackingCode, tableName: orders.tableName, deliveryType: orders.deliveryType })
    .from(orders).where(eq(orders.id, orderId)).limit(1);
  const base = `Cambio de forma de pago · ${formatOrderConcept(order, orderId)} (turno ${closedSession.code})`;

  await db.transaction(async (tx) => {
    const rows = [
      ...outgoing.map((m) => ({
        movementType: 'expense' as const,
        concept: `${base} — sale ${m.paymentMethod ?? 'sin método'}${m.tipAmount > 0 ? ` (propina S/ ${round2(m.tipAmount)})` : ''}`,
        amount: round2(m.amount),
        tipAmount: round2(m.tipAmount),
        paymentMethod: m.paymentMethod,
        isCash: m.isCash,
      })),
      ...await Promise.all(payments.map(async (p) => {
        const tipNum = toNum(p.tipAmount);
        return {
          movementType: 'income' as const,
          concept: `${base} — entra ${p.paymentMethod}${tipNum > 0 ? ` (propina S/ ${round2(tipNum)})` : ''}`,
          amount: round2(toNum(p.amount) + tipNum),
          tipAmount: round2(tipNum),
          paymentMethod: p.paymentMethod,
          isCash: p.isCash ?? await resolveIsCashByMethod(p.paymentMethodId, p.paymentMethod),
        };
      })),
    ];

    // Se registra el tipAmount real en egreso (propina anterior) e ingreso (propina nueva)
    // para que el turno actual refleje el ajuste neto de propinas (Efectivo vs Digital).
    const inserted = await tx.insert(cashMovements).values(rows.map((r) => ({
      sessionId: current.id,
      movementType: r.movementType,
      concept: r.concept,
      amount: r.amount,
      tipAmount: r.tipAmount,
      paymentMethod: r.paymentMethod,
      isCash: r.isCash,
      orderId,
      splitId,
      reference: 'cambio_forma_pago',
      createdBy: actor?.userName ?? 'sistema',
    }))).returning();

    await recomputeSessionTotals(tx, current.id);

    await writeAuditLog({
      tableName: 'cash_movements',
      operation: 'INSERT',
      recordId: inserted[0]?.id ?? null,
      afterData: { orderId, splitId, closedSessionId: closedSession.id, correctionSessionId: current.id, authorizedById, movements: inserted },
      userId: actor?.userId,
      userName: actor?.userName,
      module: 'caja',
      description: `Cambio de forma de pago de la venta ${orderId} cobrada en el turno cerrado ${closedSession.code}: `
        + `corrección en el turno ${current.code} (antes S/ ${previousTotal.toFixed(2)} ➔ nuevo S/ ${newTotal.toFixed(2)}), autorizada por el usuario ${authorizedById}`,
    });
  });

  return { updated: true, correctionSessionId: current.id };
}

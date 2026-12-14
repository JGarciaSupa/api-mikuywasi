import { getSessionCourtesies } from './courtesy.service';
import {
  cashSessions, cashMovements, cashRegisters, branches, orders, orderSplits, billingDocuments, paymentMethods,
  cashSessionParticipants, cashRegisterDocumentSeries, orderPayments, users as usersTable,
  customerAdvances, customerAdvanceApplications, accountsReceivable, arPayments,
} from '../../../../../db/tenant/schema';
import { eq, and, ne, inArray, asc, gte, lte, isNull } from 'drizzle-orm';
import { getTenantDb } from '../../../../../utils/tenant-context';
import { orderCodeSql } from '../../shared/order-code.service';

// ─── Liquidación de cajero (por turno) ──────────────────────────────────────
// Solo lectura. Arma, a partir del libro de caja (cash_movements, valores congelados al cobrar)
// y de los comprobantes, el detalle que se imprime al cerrar el turno: documentos generados,
// cobros por medio de pago (con propina, retención y N.º de operación), egresos, descuentos,
// pedidos de otro turno cobrados aquí, correlativos y el resumen.
//
// Un comprobante pertenece al turno si su pedido (o cuenta dividida) se cobró en el turno;
// si no tiene cobro (pago pendiente), si el pedido se generó en el turno. Las notas de crédito
// van al turno en que se emitieron: serie de la caja del turno y hora dentro del turno.
//
// Montos: cash_movements.amount es lo que pagó el cliente INCLUIDA la propina (tip_amount);
// la retención se calcula sobre la venta. Usuario de cada cobro: quien registró el pago
// (order_payments.created_by_id); cash_movements.created_by suele quedar como 'sistema'.

const toNum = (value: unknown) => {
  const num = Number(value ?? 0);
  return Number.isFinite(num) ? num : 0;
};
const round2 = (value: number) => Math.round(value * 100) / 100;

type Movement = typeof cashMovements.$inferSelect;
type Document = typeof billingDocuments.$inferSelect;

export interface LiquidationPaymentRow {
  movementId: number;
  documentNumber: string | null;
  orderTrackingCode: string | null;
  saleTotal: number | null;
  paidAt: Date | null;
  /** Cobrado al cliente, propina incluida */
  amount: number;
  tip: number;
  retention: number;
  reference: string | null;
  user: string | null;
}

export interface LiquidationMethodGroup {
  method: string;
  isCash: boolean;
  count: number;
  /** Cobrado, propina incluida */
  amount: number;
  tips: number;
  retention: number;
  /** Cobrado − retención */
  net: number;
  rows: LiquidationPaymentRow[];
}

const docKey = (orderId: string | null, splitId: number | null) => `${orderId ?? ''}:${splitId ?? ''}`;

/**
 * Liquidación del turno `sessionId`. `user` (opcional) filtra por el usuario que registró
 * cada operación (nombre tal como se guarda en created_by); los totales del arqueo
 * (fondo, esperado, declarado) son siempre los del turno completo.
 */
export async function getCashSessionLiquidation(sessionId: number, user?: string | null) {
  const db = getTenantDb();

  const [row] = await db
    .select({ session: cashSessions, registerName: cashRegisters.name, branchName: branches.name })
    .from(cashSessions)
    .leftJoin(cashRegisters, eq(cashSessions.registerId, cashRegisters.id))
    .leftJoin(branches, eq(cashSessions.branchId, branches.id))
    .where(eq(cashSessions.id, sessionId))
    .limit(1);
  if (!row) return null;
  const session = row.session;
  const participants = await db
    .select({ userId: cashSessionParticipants.userId, name: usersTable.name, joinedAt: cashSessionParticipants.joinedAt })
    .from(cashSessionParticipants)
    .leftJoin(usersTable, eq(cashSessionParticipants.userId, usersTable.id))
    .where(eq(cashSessionParticipants.sessionId, sessionId))
    .orderBy(asc(cashSessionParticipants.joinedAt));

  // Libro de caja del turno (excluyendo movimientos manuales anulados)
  const movements = await db
    .select({ movement: cashMovements, trackingCode: orderCodeSql(orders.trackingCode, cashMovements.orderId, cashMovements.splitId), orderTotal: orders.total, orderSessionId: orders.cashSessionId })
    .from(cashMovements)
    .leftJoin(orders, eq(cashMovements.orderId, orders.id))
    .where(and(eq(cashMovements.sessionId, sessionId), isNull(cashMovements.voidedAt)))
    .orderBy(asc(cashMovements.createdAt), asc(cashMovements.id));

  // Usuarios que registraron operaciones (para el filtro del panel)
  const users = new Set<string>();

  // Pedidos cobrados en el turno + pedidos generados en el turno (para pagos pendientes)
  const paidOrderIds = [...new Set(movements.map((m) => m.movement.orderId).filter((id): id is string => !!id))];
  const generatedOrders = await db
    .select({ id: orders.id })
    .from(orders)
    .where(eq(orders.cashSessionId, sessionId));
  const orderIds = [...new Set([...paidOrderIds, ...generatedOrders.map((o) => o.id)])];

  const docs: (Document & { trackingCode: string | null; orderSessionId: number | null })[] = orderIds.length
    ? await db
      .select({ doc: billingDocuments, trackingCode: orderCodeSql(orders.trackingCode, billingDocuments.orderId, billingDocuments.splitId), orderSessionId: orders.cashSessionId })
      .from(billingDocuments)
      .innerJoin(orders, eq(billingDocuments.orderId, orders.id))
      .where(and(inArray(billingDocuments.orderId, orderIds), ne(billingDocuments.documentType, 'nota_de_credito'), ne(billingDocuments.documentType, 'cortesia')))
      .orderBy(asc(billingDocuments.series), asc(billingDocuments.sequential))
      .then((rows) => rows.map((r) => ({ ...r.doc, trackingCode: r.trackingCode, orderSessionId: r.orderSessionId })))
    : [];

  // Notas de crédito emitidas durante el turno con una serie de su caja
  const creditNoteDocs: typeof docs = session.registerId != null && session.openedAt
    ? await db
      .select({ doc: billingDocuments, trackingCode: orderCodeSql(orders.trackingCode, billingDocuments.orderId, billingDocuments.splitId), orderSessionId: orders.cashSessionId })
      .from(billingDocuments)
      .innerJoin(cashRegisterDocumentSeries, eq(billingDocuments.seriesId, cashRegisterDocumentSeries.id))
      .leftJoin(orders, eq(billingDocuments.orderId, orders.id))
      .where(and(
        eq(billingDocuments.documentType, 'nota_de_credito'),
        eq(cashRegisterDocumentSeries.registerId, session.registerId),
        gte(billingDocuments.issuedAt, session.openedAt),
        lte(billingDocuments.issuedAt, session.closedAt ?? new Date()),
      ))
      .orderBy(asc(billingDocuments.series), asc(billingDocuments.sequential))
      .then((rows) => rows.map((r) => ({ ...r.doc, trackingCode: r.trackingCode, orderSessionId: r.orderSessionId })))
    : [];

  // Comprobante de cada cobro (pedido o cuenta dividida); el primero vigente gana
  const docByKey = new Map<string, Document>();
  for (const d of docs) {
    const key = docKey(d.orderId, d.splitId);
    const prev = docByKey.get(key);
    if (!prev || (prev.status === 'voided' && d.status !== 'voided')) docByKey.set(key, d);
  }
  const docFor = (orderId: string | null, splitId: number | null) => {
    if (!orderId) return null;
    return docByKey.get(docKey(orderId, splitId)) ?? docByKey.get(docKey(orderId, null)) ?? null;
  };

  // Quién registró cada pago (por pedido / cuenta dividida)
  const payers = orderIds.length
    ? await db
      .select({ orderId: orderPayments.orderId, splitId: orderPayments.splitId, name: usersTable.name })
      .from(orderPayments)
      .innerJoin(usersTable, eq(orderPayments.createdById, usersTable.id))
      .where(inArray(orderPayments.orderId, orderIds))
      .orderBy(asc(orderPayments.id))
    : [];
  const payerByKey = new Map<string, string>();
  for (const p of payers) {
    if (!p.name) continue;
    payerByKey.set(docKey(p.orderId, p.splitId), p.name);
    if (!payerByKey.has(docKey(p.orderId, null))) payerByKey.set(docKey(p.orderId, null), p.name);
  }
  const userOf = (orderId: string | null, splitId: number | null, fallback: string | null) => {
    const known = orderId ? payerByKey.get(docKey(orderId, splitId)) ?? payerByKey.get(docKey(orderId, null)) : undefined;
    if (known) return known;
    return fallback && fallback !== 'sistema' && fallback !== 'system' ? fallback : null;
  };

  // ¿El documento pertenece a este turno? Cobrado aquí, o sin cobro y generado aquí.
  const paidKeys = new Set(movements
    .filter((m) => m.movement.movementType === 'income' && m.movement.orderId)
    .map((m) => docKey(m.movement.orderId!, m.movement.splitId)));
  const paidOrders = new Set(paidOrderIds);
  const belongs = (d: (typeof docs)[number]) => {
    if (!d.orderId) return false;
    if (paidKeys.has(docKey(d.orderId, d.splitId)) || (d.splitId == null && paidOrders.has(d.orderId))) return true;
    return d.orderSessionId === sessionId && d.paymentPending;
  };

  // Medio de pago → efectivo (congelado en el movimiento; si es antiguo, del catálogo o por nombre)
  const methods = await db.select({ name: paymentMethods.name, isCash: paymentMethods.isCash }).from(paymentMethods);
  const cashByName = new Map(methods.map((m) => [m.name.trim().toLowerCase(), m.isCash]));
  const isCashMovement = (m: Movement) => {
    if (m.isCash != null) return m.isCash;
    const name = (m.paymentMethod ?? '').trim().toLowerCase();
    return cashByName.get(name) ?? (name === '' || name === 'efectivo' || name === 'cash');
  };

  const matchesUser = (name: string | null) => !user || (name ?? '') === user;

  // Reversos (anular el comprobante de un cobro): cada uno anula el cobro MÁS ANTIGUO aún vigente de
  // su pedido/cuenta (misma regla que unreversedSaleIncomes). El cobro revertido y su reverso no
  // cuentan como cobrado ni como egreso: así una cuenta anulada y vuelta a cobrar no se duplica.
  const reversedIncomeIds = new Set<number>();
  const matchedReversalIds = new Set<number>();
  {
    const byId = (a: Movement, b: Movement) => a.id - b.id;
    const incByKey = new Map<string, Movement[]>();
    const revByKey = new Map<string, Movement[]>();
    for (const { movement: m } of movements) {
      if (!m.orderId) continue;
      const key = docKey(m.orderId, m.splitId);
      if (m.movementType === 'income' && m.reference !== 'cambio_forma_pago') incByKey.set(key, [...(incByKey.get(key) ?? []), m]);
      else if (m.movementType === 'expense' && m.reference === 'reverso') revByKey.set(key, [...(revByKey.get(key) ?? []), m]);
    }
    for (const [key, revs] of revByKey) {
      const incomes = [...(incByKey.get(key) ?? [])].sort(byId);
      const sortedRevs = [...revs].sort(byId);
      const n = Math.min(incomes.length, sortedRevs.length);
      for (let i = 0; i < n; i++) {
        reversedIncomeIds.add(incomes[i].id);
        matchedReversalIds.add(sortedRevs[i].id);
      }
    }
  }

  // Comprobante de cada cobro: el del mismo pedido/cuenta (anulado si el cobro fue revertido,
  // vigente si no), emitido más cerca del momento del cobro
  const docsByKey = new Map<string, Document[]>();
  for (const d of docs) {
    if (d.documentType === 'nota_de_credito') continue;
    const key = docKey(d.orderId, d.splitId);
    docsByKey.set(key, [...(docsByKey.get(key) ?? []), d]);
  }
  const docForMovement = (m: Movement): Document | null => {
    if (!m.orderId) return null;
    const list = docsByKey.get(docKey(m.orderId, m.splitId)) ?? docsByKey.get(docKey(m.orderId, null));
    if (!list?.length) return null;
    const wantVoided = reversedIncomeIds.has(m.id);
    const pool = list.filter((d) => (d.status === 'voided') === wantVoided);
    const candidates = pool.length ? pool : list;
    const at = m.createdAt ? new Date(m.createdAt).getTime() : 0;
    return candidates.reduce((best, d) => {
      const dist = Math.abs((d.issuedAt ? new Date(d.issuedAt).getTime() : 0) - at);
      const bestDist = Math.abs((best.issuedAt ? new Date(best.issuedAt).getTime() : 0) - at);
      return dist < bestDist ? d : best;
    });
  };

  // ── 00 Documentos generados ──
  // Cobrado por documento (propina incluida) y la propina aparte, para que Venta + Propina = Cobrado.
  // Cada cobro suma solo a SU comprobante (una cuenta anulada y vuelta a cobrar tiene dos).
  const paidByDocId = new Map<number, { at: Date | null; amount: number; tip: number }>();
  for (const m of movements) {
    if (m.movement.movementType !== 'income' || !m.movement.orderId) continue;
    const doc = docForMovement(m.movement);
    if (!doc) continue;
    const key = doc.id;
    const prev = paidByDocId.get(key);
    paidByDocId.set(key, {
      at: prev?.at ?? m.movement.createdAt,
      amount: round2((prev?.amount ?? 0) + toNum(m.movement.amount)),
      tip: round2((prev?.tip ?? 0) + toNum(m.movement.tipAmount)),
    });
  }
  const sessionDocs = [...docs.filter(belongs), ...creditNoteDocs]
    .map((d) => ({ ...d, user: d.documentType === 'nota_de_credito' ? userOf(null, null, d.createdBy) : userOf(d.orderId, d.splitId, d.createdBy) }));
  for (const d of sessionDocs) if (d.user) users.add(d.user);

  const documentRows = sessionDocs
    .filter((d) => matchesUser(d.user))
    .map((d) => {
      const paid = paidByDocId.get(d.id) ?? null;
      return {
        id: d.id,
        documentType: d.documentType,
        documentNumber: d.documentNumber,
        issuedAt: d.issuedAt,
        total: toNum(d.total),
        subtotal: toNum(d.subtotal),
        taxAmount: toNum(d.taxAmount),
        paidAt: paid?.at ?? null,
        paidAmount: paid?.amount ?? null,
        paidTip: paid?.tip ?? null,
        user: d.user,
        status: d.status,
        paymentPending: d.paymentPending && !d.paymentCollectedAt,
        orderTrackingCode: d.trackingCode,
      };
    });
  const validDocs = documentRows.filter((d) => d.status !== 'voided' && d.documentType !== 'nota_de_credito');
  const creditNotes = documentRows.filter((d) => d.status !== 'voided' && d.documentType === 'nota_de_credito');

  // ── 01 Efectivo / 02 Otros medios de pago ──
  const groups = new Map<string, LiquidationMethodGroup>();
  for (const { movement: m, trackingCode, orderTotal } of movements) {
    if (m.movementType !== 'income' || !m.orderId) continue;
    // Cobro revertido (comprobante anulado): no es cobrado; el documento figura como ANULADO
    if (reversedIncomeIds.has(m.id)) continue;
    const payer = userOf(m.orderId, m.splitId, m.createdBy);
    if (payer) users.add(payer);
    if (!matchesUser(payer)) continue;
    const method = (m.paymentMethod ?? '').trim() || 'Efectivo';
    const cash = isCashMovement(m);
    const key = `${cash ? 1 : 0}:${method.toLowerCase()}`;
    const group = groups.get(key) ?? { method, isCash: cash, count: 0, amount: 0, tips: 0, retention: 0, net: 0, rows: [] };
    const doc = docForMovement(m);
    const amount = toNum(m.amount);
    const tip = toNum(m.tipAmount);
    const retention = toNum(m.retentionAmount);
    group.rows.push({
      movementId: m.id,
      documentNumber: doc?.documentNumber ?? null,
      orderTrackingCode: trackingCode,
      saleTotal: doc ? toNum(doc.total) : orderTotal != null ? toNum(orderTotal) : null,
      paidAt: m.createdAt,
      amount,
      tip,
      retention,
      reference: m.reference,
      user: payer,
    });
    group.count += 1;
    group.amount = round2(group.amount + amount);
    group.tips = round2(group.tips + tip);
    group.retention = round2(group.retention + retention);
    group.net = round2(group.amount - group.retention);
    groups.set(key, group);
  }
  const byMethod = [...groups.values()].sort((a, b) => Number(b.isCash) - Number(a.isCash) || b.amount - a.amount);

  // ── Egresos e ingresos manuales (recibos) ──
  const manual = movements
    .filter(({ movement: m }) => !m.orderId || m.movementType !== 'income')
    // El reverso de un cobro de este turno no es un egreso: se anula con su cobro
    .filter(({ movement: m }) => !matchedReversalIds.has(m.id))
    .filter(({ movement: m }) => {
      const who = userOf(null, null, m.createdBy);
      if (who) users.add(who);
      return matchesUser(who);
    })
    .map(({ movement: m, trackingCode }) => ({
      orderTrackingCode: trackingCode,
      id: m.id,
      type: m.movementType,
      concept: m.concept,
      amount: toNum(m.amount),
      paymentMethod: m.paymentMethod,
      reference: m.reference,
      createdAt: m.createdAt,
      user: userOf(null, null, m.createdBy),
    }));
  const expenses = manual.filter((m) => m.type === 'expense' || m.type === 'withdrawal');
  const incomes = manual.filter((m) => m.type === 'income' || m.type === 'deposit');

  // ── Descuentos (pedidos y cuentas divididas con descuento cobrados o generados en el turno) ──
  const discountRows = orderIds.length
    ? await db
      .select({
        id: orders.id,
        trackingCode: orders.trackingCode,
        amount: orders.discountAmount,
        motivo: orders.discountMotivo,
        scope: orders.discountScope,
        total: orders.total,
        at: orders.discountAt,
      })
      .from(orders)
      .where(inArray(orders.id, orderIds))
    : [];
  const splitDiscountRows = orderIds.length
    ? await db
      .select({
        orderId: orderSplits.orderId,
        label: orderSplits.label,
        splitType: orderSplits.splitType,
        amount: orderSplits.discountAmount,
        motivo: orderSplits.discountMotivo,
        scope: orderSplits.discountScope,
        total: orderSplits.total,
        at: orderSplits.discountAt,
      })
      .from(orderSplits)
      .where(inArray(orderSplits.orderId, orderIds))
    : [];
  const trackingByOrderId = new Map(discountRows.map((d) => [d.id, d.trackingCode]));
  const ordersWithSplitDiscounts = new Set(
    splitDiscountRows.filter((s) => s.splitType === 'by_item' && toNum(s.amount) > 0).map((s) => s.orderId),
  );
  const discounts = [
    ...discountRows
      .filter((d) => toNum(d.amount) > 0 && !ordersWithSplitDiscounts.has(d.id))
      .map((d) => ({
        orderTrackingCode: d.trackingCode,
        amount: toNum(d.amount),
        reason: d.motivo,
        scope: d.scope,
        orderTotal: toNum(d.total),
        at: d.at,
      })),
    ...splitDiscountRows
      .filter((s) => s.splitType === 'by_item' && toNum(s.amount) > 0)
      .map((s) => ({
        orderTrackingCode: trackingByOrderId.get(s.orderId) ? `${trackingByOrderId.get(s.orderId)} (${s.label})` : s.label,
        amount: toNum(s.amount),
        reason: s.motivo,
        scope: s.scope,
        orderTotal: toNum(s.total),
        at: s.at,
      })),
  ];

  // ── Pedidos generados en otro turno y cobrados en este ──
  const foreignOrderIds = new Set(movements
    .filter((m) => m.movement.movementType === 'income' && m.movement.orderId && m.orderSessionId != null && m.orderSessionId !== sessionId)
    .map((m) => m.movement.orderId!));
  const foreignSessionIds = [...new Set(movements.filter((m) => m.movement.orderId && foreignOrderIds.has(m.movement.orderId)).map((m) => m.orderSessionId!))];
  const foreignSessions = foreignSessionIds.length
    ? await db.select({ id: cashSessions.id, code: cashSessions.code }).from(cashSessions).where(inArray(cashSessions.id, foreignSessionIds))
    : [];
  const codeBySession = new Map(foreignSessions.map((s) => [s.id, s.code]));
  const otherShiftOrders = [...foreignOrderIds].map((orderId) => {
    const m = movements.find((x) => x.movement.orderId === orderId)!;
    const doc = docFor(orderId, null);
    return {
      orderTrackingCode: m.trackingCode,
      generatedInSession: m.orderSessionId != null ? codeBySession.get(m.orderSessionId) ?? null : null,
      documentNumber: doc?.documentNumber ?? null,
      total: m.orderTotal != null ? toNum(m.orderTotal) : 0,
    };
  });

  // ── Cortesías del turno (documento interno CT): informativas, no suman a ventas ni a caja ──
  const courtesyData = await getSessionCourtesies(sessionId);
  const courtesies = courtesyData.rows.filter((r) => matchesUser(r.user));
  for (const c of courtesyData.rows) if (c.user) users.add(c.user);

  // ── Correlativos por serie ──
  const bySeries = new Map<string, { documentType: string; series: string; from: string; to: string; fromSeq: number; toSeq: number; issued: number; voided: number }>();
  const courtesySeriesDocs = courtesyData.rows.map((c) => {
    const [series, seq] = c.documentNumber.split('-');
    return { series, sequential: Number(seq), documentNumber: c.documentNumber, documentType: 'cortesia', status: c.status };
  });
  for (const d of [...sessionDocs, ...courtesySeriesDocs]) {
    const entry = bySeries.get(d.series) ?? {
      documentType: d.documentType, series: d.series, from: d.documentNumber, to: d.documentNumber,
      fromSeq: d.sequential, toSeq: d.sequential, issued: 0, voided: 0,
    };
    if (d.sequential < entry.fromSeq) { entry.fromSeq = d.sequential; entry.from = d.documentNumber; }
    if (d.sequential > entry.toSeq) { entry.toSeq = d.sequential; entry.to = d.documentNumber; }
    if (d.status === 'voided') entry.voided += 1; else entry.issued += 1;
    bySeries.set(d.series, entry);
  }
  const correlatives = [...bySeries.values()]
    .sort((a, b) => a.series.localeCompare(b.series))
    .map(({ fromSeq: _f, toSeq: _t, ...c }) => c);

  // ── Resumen ──
  const sum = <T>(rows: T[], pick: (r: T) => number) => round2(rows.reduce((acc, r) => acc + pick(r), 0));
  const cashGroups = byMethod.filter((g) => g.isCash);
  const otherGroups = byMethod.filter((g) => !g.isCash);
  const pending = validDocs.filter((d) => d.paymentPending);

  // Propinas descontadas por egresos de cambio de forma de pago de turnos cerrados
  const paymentChangeOutTips = round2(
    movements
      .filter(({ movement: m }) =>
        m.movementType === 'expense' &&
        m.reference === 'cambio_forma_pago' &&
        toNum(m.tipAmount) > 0 &&
        matchesUser(userOf(null, null, m.createdBy)),
      )
      .reduce((acc, { movement: m }) => acc + toNum(m.tipAmount), 0),
  );
  const netTips = round2(sum(byMethod, (g) => g.tips) - paymentChangeOutTips);

  const summary = {
    collected: sum(byMethod, (g) => g.amount),
    collectedCash: sum(cashGroups, (g) => g.amount),
    collectedOther: sum(otherGroups, (g) => g.amount),
    tips: netTips,
    // Cobrado sin propinas (lo que corresponde a ventas)
    collectedSales: round2(sum(byMethod, (g) => g.amount) - sum(byMethod, (g) => g.tips)),
    retention: sum(byMethod, (g) => g.retention),
    documents: {
      count: validDocs.length,
      voidedCount: documentRows.filter((d) => d.status === 'voided').length,
      subtotal: sum(validDocs, (d) => d.subtotal),
      taxAmount: sum(validDocs, (d) => d.taxAmount),
      total: sum(validDocs, (d) => d.total),
      average: validDocs.length ? round2(sum(validDocs, (d) => d.total) / validDocs.length) : 0,
    },
    creditNotes: { count: creditNotes.length, total: sum(creditNotes, (d) => d.total) },
    pendingPayment: { count: pending.length, total: sum(pending, (d) => d.total) },
    discounts: { count: discounts.length, total: sum(discounts, (d) => d.amount) },
    courtesies: {
      count: courtesies.filter((c) => c.status === 'issued').length,
      amount: sum(courtesies.filter((c) => c.status === 'issued'), (c) => c.amount),
    },
    expenses: sum(expenses, (e) => e.amount),
    manualIncomes: sum(incomes, (e) => e.amount),
    // Arqueo del turno completo (no depende del filtro de usuario)
    openingBalance: toNum(session.openingBalance),
    expectedCash: toNum(session.expectedBalance),
    declaredCash: session.closingBalance != null ? toNum(session.closingBalance) : null,
    difference: session.difference != null ? toNum(session.difference) : null,
  };

  // Desglose de efectivo recibido en moneda extranjera (ej. USD)
  const foreignCashMap = new Map<string, { currency: string; originalTotal: number; baseTotal: number; count: number }>();
  for (const { movement: m } of movements) {
    if (!m.originalCurrency || !m.originalAmount) continue;
    const isCash = m.isCash != null ? m.isCash : true;
    if (!isCash) continue;
    const sign = m.movementType === 'income' || m.movementType === 'deposit' ? 1 : -1;
    const cur = m.originalCurrency.toUpperCase();
    const prev = foreignCashMap.get(cur) ?? { currency: cur, originalTotal: 0, baseTotal: 0, count: 0 };
    prev.originalTotal = round2(prev.originalTotal + sign * toNum(m.originalAmount));
    prev.baseTotal = round2(prev.baseTotal + sign * toNum(m.amount));
    prev.count += 1;
    foreignCashMap.set(cur, prev);
  }
  const foreignCurrencyCash = [...foreignCashMap.values()];

  // Anticipos recibidos y aplicados durante este turno (los aplicados NO suman efectivo duplicado)
  const receivedAdvances = await db
    .select({
      id: customerAdvances.id,
      code: customerAdvances.code,
      customerName: customerAdvances.customerName,
      amount: customerAdvances.amount,
      paymentMethod: customerAdvances.paymentMethod,
      createdAt: customerAdvances.createdAt,
      createdBy: customerAdvances.createdBy,
    })
    .from(customerAdvances)
    .where(eq(customerAdvances.cashSessionId, sessionId))
    .orderBy(asc(customerAdvances.createdAt));

  const appliedAdvances = await db
    .select({
      id: customerAdvanceApplications.id,
      advanceCode: customerAdvances.code,
      customerName: customerAdvances.customerName,
      orderId: customerAdvanceApplications.orderId,
      amount: customerAdvanceApplications.amount,
      appliedAt: customerAdvanceApplications.appliedAt,
      appliedBy: customerAdvanceApplications.appliedBy,
    })
    .from(customerAdvanceApplications)
    .innerJoin(customerAdvances, eq(customerAdvanceApplications.advanceId, customerAdvances.id))
    .where(and(eq(customerAdvanceApplications.cashSessionId, sessionId), isNull(customerAdvanceApplications.reversedAt)))
    .orderBy(asc(customerAdvanceApplications.appliedAt));

  const advancesSummary = {
    received: receivedAdvances.map((a) => ({ ...a, amount: toNum(a.amount) })),
    applied: appliedAdvances.map((a) => ({ ...a, amount: toNum(a.amount) })),
    receivedTotal: round2(receivedAdvances.reduce((acc, a) => acc + toNum(a.amount), 0)),
    appliedTotal: round2(appliedAdvances.reduce((acc, a) => acc + toNum(a.amount), 0)),
  };

  // Ventas al crédito originadas en este turno (informativo: no suman efectivo al turno)
  const sessionCreditSales = await db
    .select({
      id: accountsReceivable.id,
      code: accountsReceivable.code,
      customerName: accountsReceivable.customerName,
      documentNumber: accountsReceivable.documentNumber,
      totalAmount: accountsReceivable.totalAmount,
      dueDate: accountsReceivable.dueDate,
      createdAt: accountsReceivable.createdAt,
      createdBy: accountsReceivable.createdBy,
    })
    .from(accountsReceivable)
    .where(and(eq(accountsReceivable.cashSessionId, sessionId), ne(accountsReceivable.status, 'voided')))
    .orderBy(asc(accountsReceivable.createdAt));

  // Abonos de cuentas por cobrar recibidos en este turno (sí ingresan dinero real al turno)
  const sessionArCollections = await db
    .select({
      id: arPayments.id,
      receivableCode: accountsReceivable.code,
      customerName: accountsReceivable.customerName,
      documentNumber: accountsReceivable.documentNumber,
      paymentMethod: arPayments.paymentMethod,
      amount: arPayments.amount,
      reference: arPayments.reference,
      paidAt: arPayments.paidAt,
      createdBy: arPayments.createdBy,
    })
    .from(arPayments)
    .innerJoin(accountsReceivable, eq(arPayments.receivableId, accountsReceivable.id))
    .where(and(eq(arPayments.cashSessionId, sessionId), isNull(arPayments.reversedAt)))
    .orderBy(asc(arPayments.paidAt));

  const creditSalesSummary = {
    count: sessionCreditSales.length,
    total: round2(sessionCreditSales.reduce((acc, r) => acc + toNum(r.totalAmount), 0)),
    items: sessionCreditSales.map((r) => ({ ...r, totalAmount: toNum(r.totalAmount) })),
  };

  const arCollectionsSummary = {
    count: sessionArCollections.length,
    total: round2(sessionArCollections.reduce((acc, r) => acc + toNum(r.amount), 0)),
    items: sessionArCollections.map((r) => ({ ...r, amount: toNum(r.amount) })),
  };

  return {
    session: {
      id: session.id,
      code: session.code,
      status: session.status,
      branchId: session.branchId,
      branchName: row.branchName,
      registerName: row.registerName,
      openedAt: session.openedAt,
      closedAt: session.closedAt,
      openedBy: session.openedBy,
      closedBy: session.closedBy,
      participants,
    },
    isFinal: session.status === 'closed',
    userFilter: user || null,
    users: [...users].sort((a, b) => a.localeCompare(b)),
    documents: documentRows,
    payments: { cash: cashGroups, other: otherGroups },
    foreignCurrencyCash,
    denominations: session.closingBreakdown?.denominations ?? [],
    advances: advancesSummary,
    creditSales: creditSalesSummary,
    arCollections: arCollectionsSummary,
    expenses,
    incomes,
    discounts,
    courtesies,
    otherShiftOrders,
    correlatives,
    summary,
  };
}

// ─── Liquidación por cajero ─────────────────────────────────────────────────
// Todo lo que cobró un cajero en los turnos de la sucursal que tuvieron actividad en el rango,
// sea cual sea la caja: un cajero puede estar en varios turnos (uno por caja). Por turno se
// reutiliza la liquidación del turno filtrada por ese usuario; el arqueo de efectivo es de cada
// turno (su caja) y no se reparte por cajero.

export async function getCashierLiquidation(params: { userId: number; branchId: number; from: Date; to: Date }) {
  const db = getTenantDb();
  const [user] = await db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable).where(eq(usersTable.id, params.userId)).limit(1);
  if (!user) return null;

  // Turnos de la sucursal abiertos durante el rango (los que siguen abiertos cuentan hasta hoy)
  const sessions = await db
    .select({ id: cashSessions.id, openedAt: cashSessions.openedAt, closedAt: cashSessions.closedAt })
    .from(cashSessions)
    .where(and(eq(cashSessions.branchId, params.branchId), lte(cashSessions.openedAt, params.to)))
    .orderBy(asc(cashSessions.openedAt));
  const inRange = sessions.filter((s) => !s.closedAt || s.closedAt >= params.from);

  const turnos: NonNullable<Awaited<ReturnType<typeof getCashSessionLiquidation>>>[] = [];
  for (const s of inRange) {
    const liq = await getCashSessionLiquidation(s.id, user.name);
    if (!liq) continue;
    const hasActivity = liq.documents.length > 0 || liq.summary.collected > 0 || liq.expenses.length > 0 || liq.incomes.length > 0;
    if (!hasActivity) continue;
    turnos.push(liq);
  }

  // Totales por medio de pago sumando los turnos
  const byMethod = new Map<string, { method: string; isCash: boolean; count: number; amount: number; tips: number; retention: number; net: number }>();
  for (const t of turnos) {
    for (const g of [...t.payments.cash, ...t.payments.other]) {
      const key = `${g.isCash ? 1 : 0}:${g.method.toLowerCase()}`;
      const acc = byMethod.get(key) ?? { method: g.method, isCash: g.isCash, count: 0, amount: 0, tips: 0, retention: 0, net: 0 };
      acc.count += g.count;
      acc.amount = round2(acc.amount + g.amount);
      acc.tips = round2(acc.tips + g.tips);
      acc.retention = round2(acc.retention + g.retention);
      acc.net = round2(acc.amount - acc.retention);
      byMethod.set(key, acc);
    }
  }
  const sumT = (pick: (t: (typeof turnos)[number]) => number) => round2(turnos.reduce((a, t) => a + pick(t), 0));

  return {
    user,
    branchId: params.branchId,
    from: params.from,
    to: params.to,
    turnos: turnos.map((t) => ({
      session: t.session,
      isFinal: t.isFinal,
      series: [...new Set(t.correlatives.map((c) => c.series))],
      documents: t.documents,
      payments: t.payments,
      expenses: t.expenses,
      incomes: t.incomes,
      summary: {
        documentsCount: t.summary.documents.count,
        documentsTotal: t.summary.documents.total,
        collected: t.summary.collected,
        collectedSales: t.summary.collectedSales,
        tips: t.summary.tips,
        retention: t.summary.retention,
        expenses: t.summary.expenses,
        courtesiesCount: t.summary.courtesies.count,
        courtesiesAmount: t.summary.courtesies.amount,
      },
    })),
    byMethod: [...byMethod.values()].sort((a, b) => Number(b.isCash) - Number(a.isCash) || b.amount - a.amount),
    totals: {
      turnos: turnos.length,
      documentsCount: sumT((t) => t.summary.documents.count),
      documentsTotal: sumT((t) => t.summary.documents.total),
      collected: sumT((t) => t.summary.collected),
      collectedSales: sumT((t) => t.summary.collectedSales),
      tips: sumT((t) => t.summary.tips),
      retention: sumT((t) => t.summary.retention),
      expenses: sumT((t) => t.summary.expenses),
      courtesiesCount: sumT((t) => t.summary.courtesies.count),
      courtesiesAmount: sumT((t) => t.summary.courtesies.amount),
    },
  };
}

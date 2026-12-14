import { and, asc, desc, eq, ilike, inArray, ne, or, sql } from 'drizzle-orm';
import {
  customerAdvances,
  reservations,
  reservationSequences,
  salons,
  tables,
  users,
  waitlistEntries,
} from '../../../../../db/tenant/schema';
import { getTenantDb } from '../../../../../utils/tenant-context';
import { writeAuditLog } from '../warehouse/shared/audit.service';
import type { AuditActor } from '../warehouse/types';

function limaTodayIso(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
}

function parseTimeToMinutes(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) throw new Error(`Hora inválida: "${hhmm}". Usa formato HH:mm (ej. 20:00)`);
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    throw new Error(`Hora fuera de rango: "${hhmm}"`);
  }
  return hh * 60 + mm;
}

function minutesToHHMM(totalMin: number): string {
  const clamped = ((totalMin % (24 * 60)) + 24 * 60) % (24 * 60);
  const hh = Math.floor(clamped / 60);
  const mm = clamped % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function computeEndTime(startTime: string, durationMinutes: number): string {
  const start = parseTimeToMinutes(startTime);
  const dur = Math.max(15, Math.min(720, Math.floor(durationMinutes || 120)));
  // Cap at 23:59 on the same day for clean string overlap comparisons
  const end = Math.min(23 * 60 + 59, start + dur);
  return minutesToHHMM(end);
}

function timesOverlap(startA: string, endA: string, startB: string, endB: string): boolean {
  const sA = parseTimeToMinutes(startA);
  const eA = parseTimeToMinutes(endA);
  const sB = parseTimeToMinutes(startB);
  const eB = parseTimeToMinutes(endB);
  return sA < eB && sB < eA;
}

type TxClient = Parameters<Parameters<ReturnType<typeof getTenantDb>['transaction']>[0]>[0];

async function nextReservationCode(tx: TxClient, branchId: number): Promise<string> {
  const year = Number(limaTodayIso().slice(0, 4));
  const [row] = await tx
    .insert(reservationSequences)
    .values({ branchId, year, lastSequence: 1 })
    .onConflictDoUpdate({
      target: [reservationSequences.branchId, reservationSequences.year],
      set: { lastSequence: sql`${reservationSequences.lastSequence} + 1` },
    })
    .returning({ lastSequence: reservationSequences.lastSequence });

  return `RES-${year}-${row.lastSequence.toString().padStart(5, '0')}`;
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

// ── Disponibilidad de mesas ────────────────────────────────────────────────────

export async function getTableAvailability(params: {
  branchId: number;
  date: string;
  startTime: string;
  durationMinutes?: number;
  partySize?: number;
  excludeReservationId?: number;
}) {
  const db = getTenantDb();
  const duration = Math.max(15, Math.min(720, params.durationMinutes || 120));
  const startTime = minutesToHHMM(parseTimeToMinutes(params.startTime));
  const endTime = computeEndTime(startTime, duration);
  const partySize = Math.max(1, params.partySize || 1);

  const [branchTables, branchSalons, dayReservations] = await Promise.all([
    db.select().from(tables).where(eq(tables.branchId, params.branchId)).orderBy(asc(tables.name)),
    db.select().from(salons).where(eq(salons.branchId, params.branchId)),
    db
      .select()
      .from(reservations)
      .where(
        and(
          eq(reservations.branchId, params.branchId),
          eq(reservations.reservationDate, params.date),
          inArray(reservations.status, ['pending', 'confirmed', 'seated']),
          ...(params.excludeReservationId ? [ne(reservations.id, params.excludeReservationId)] : []),
        ),
      ),
  ]);

  const salonMap = new Map(branchSalons.map((s) => [s.id, s.name]));

  const items = branchTables.map((t) => {
    const conflicting = dayReservations.find(
      (r) => r.tableId === t.id && timesOverlap(startTime, endTime, r.startTime, r.endTime),
    );
    const capacity = t.capacity ?? 1;
    return {
      id: t.id,
      name: t.name,
      capacity,
      salonId: t.salonId,
      salonName: t.salonId ? (salonMap.get(t.salonId) ?? null) : null,
      statusCode: t.statusCode,
      available: !conflicting,
      fitsParty: capacity >= partySize,
      conflictCode: conflicting?.code ?? null,
      conflictTime: conflicting ? `${conflicting.startTime}-${conflicting.endTime}` : null,
      conflictCustomer: conflicting?.customerName ?? null,
    };
  });

  return {
    date: params.date,
    startTime,
    endTime,
    durationMinutes: duration,
    partySize,
    tables: items,
  };
}

// ── Reservas CRUD + Estados ────────────────────────────────────────────────────

export interface ListReservationsFilters {
  branchId: number;
  date?: string;
  status?: string;
  salonId?: string;
  search?: string;
}

export async function listReservations(filters: ListReservationsFilters) {
  const db = getTenantDb();
  const date = filters.date?.trim() || limaTodayIso();

  const conditions = [
    eq(reservations.branchId, filters.branchId),
    eq(reservations.reservationDate, date),
  ];
  if (filters.status && filters.status !== 'all') {
    conditions.push(eq(reservations.status, filters.status as any));
  }
  if (filters.salonId && filters.salonId !== 'all') {
    conditions.push(eq(reservations.salonId, filters.salonId));
  }
  if (filters.search?.trim()) {
    const q = `%${filters.search.trim()}%`;
    conditions.push(
      or(
        ilike(reservations.code, q),
        ilike(reservations.customerName, q),
        ilike(reservations.customerPhone, q),
        ilike(reservations.occasion, q),
      )!,
    );
  }

  const rows = await db
    .select()
    .from(reservations)
    .where(and(...conditions))
    .orderBy(asc(reservations.startTime), asc(reservations.id));

  const [branchTables, branchSalons] = await Promise.all([
    db.select({ id: tables.id, name: tables.name, capacity: tables.capacity }).from(tables).where(eq(tables.branchId, filters.branchId)),
    db.select({ id: salons.id, name: salons.name }).from(salons).where(eq(salons.branchId, filters.branchId)),
  ]);

  const advanceIds = rows.map((r) => r.advanceId).filter((id): id is number => id != null);
  const advanceRows = advanceIds.length
    ? await db
        .select({
          id: customerAdvances.id,
          code: customerAdvances.code,
          amount: customerAdvances.amount,
          balance: customerAdvances.balance,
          status: customerAdvances.status,
        })
        .from(customerAdvances)
        .where(inArray(customerAdvances.id, advanceIds))
    : [];

  const tableMap = new Map(branchTables.map((t) => [t.id, t]));
  const salonMap = new Map(branchSalons.map((s) => [s.id, s.name]));
  const advanceMap = new Map(advanceRows.map((a) => [a.id, a]));

  const items = rows.map((r) => {
    const t = r.tableId ? tableMap.get(r.tableId) : null;
    const adv = r.advanceId ? advanceMap.get(r.advanceId) : null;
    return {
      ...r,
      tableName: t?.name ?? null,
      tableCapacity: t?.capacity ?? null,
      salonName: r.salonId ? (salonMap.get(r.salonId) ?? null) : null,
      advance: adv ?? null,
    };
  });

  // KPIs del día (sobre todas las reservas del día para la sucursal)
  const allDay = await db
    .select({
      status: reservations.status,
      partySize: reservations.partySize,
      advanceId: reservations.advanceId,
    })
    .from(reservations)
    .where(and(eq(reservations.branchId, filters.branchId), eq(reservations.reservationDate, date)));

  const kpis = {
    total: allDay.length,
    activeCount: allDay.filter((r) => r.status === 'pending' || r.status === 'confirmed').length,
    seatedCount: allDay.filter((r) => r.status === 'seated' || r.status === 'completed').length,
    noShowCount: allDay.filter((r) => r.status === 'no_show').length,
    totalCovers: allDay
      .filter((r) => r.status !== 'cancelled' && r.status !== 'no_show')
      .reduce((acc, r) => acc + (r.partySize || 0), 0),
    withAdvanceCount: allDay.filter((r) => r.advanceId != null && r.status !== 'cancelled').length,
  };

  return { date, items, kpis };
}

export async function getCalendarSummary(branchId: number, month?: string) {
  const db = getTenantDb();
  const resolvedMonth =
    month && /^\d{4}-\d{2}$/.test(month.trim()) ? month.trim() : limaTodayIso().slice(0, 7);
  const [yStr, mStr] = resolvedMonth.split('-');
  const year = Number(yStr);
  const mon = Number(mStr);
  const firstDay = `${resolvedMonth}-01`;
  const lastDayNum = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  const lastDay = `${resolvedMonth}-${String(lastDayNum).padStart(2, '0')}`;

  const rows = await db
    .select({
      id: reservations.id,
      code: reservations.code,
      reservationDate: reservations.reservationDate,
      startTime: reservations.startTime,
      customerName: reservations.customerName,
      partySize: reservations.partySize,
      status: reservations.status,
      advanceId: reservations.advanceId,
    })
    .from(reservations)
    .where(
      and(
        eq(reservations.branchId, branchId),
        sql`${reservations.reservationDate} >= ${firstDay}`,
        sql`${reservations.reservationDate} <= ${lastDay}`,
        inArray(reservations.status, ['pending', 'confirmed', 'seated', 'completed']),
      ),
    )
    .orderBy(asc(reservations.reservationDate), asc(reservations.startTime));

  const byDate = new Map<
    string,
    {
      date: string;
      count: number;
      covers: number;
      withAdvanceCount: number;
      preview: { id: number; code: string; startTime: string; customerName: string; partySize: number; status: string }[];
    }
  >();

  for (const r of rows) {
    const d = String(r.reservationDate);
    const entry = byDate.get(d) ?? { date: d, count: 0, covers: 0, withAdvanceCount: 0, preview: [] };
    entry.count += 1;
    entry.covers += r.partySize || 0;
    if (r.advanceId != null) entry.withAdvanceCount += 1;
    if (entry.preview.length < 3) {
      entry.preview.push({
        id: r.id,
        code: r.code,
        startTime: r.startTime,
        customerName: r.customerName,
        partySize: r.partySize,
        status: r.status,
      });
    }
    byDate.set(d, entry);
  }

  return {
    month: resolvedMonth,
    days: Array.from(byDate.values()),
  };
}

export interface CreateReservationInput {
  branchId: number;
  customerId?: number | null;
  customerName: string;
  customerPhone?: string | null;
  customerEmail?: string | null;
  reservationDate: string;
  startTime: string;
  durationMinutes?: number;
  partySize: number;
  salonId?: string | null;
  tableId?: number | null;
  source?: 'phone' | 'whatsapp' | 'walkin' | 'web' | 'social';
  occasion?: string | null;
  status?: 'pending' | 'confirmed';
  advanceId?: number | null;
  depositRequired?: number;
  notes?: string | null;
}

export async function createReservation(input: CreateReservationInput, actor?: AuditActor) {
  const db = getTenantDb();
  const customerName = (input.customerName ?? '').trim();
  if (!customerName) throw new Error('Ingresa el nombre del cliente para la reserva');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.reservationDate ?? '')) {
    throw new Error('Fecha de reserva inválida (YYYY-MM-DD)');
  }
  const startTime = minutesToHHMM(parseTimeToMinutes(input.startTime));
  const durationMinutes = Math.max(15, Math.min(720, Math.floor(input.durationMinutes || 120)));
  const endTime = computeEndTime(startTime, durationMinutes);
  const partySize = Math.max(1, Math.min(200, Math.floor(input.partySize || 2)));

  let resolvedSalonId = input.salonId ?? null;
  if (input.tableId != null) {
    const [tableRow] = await db.select().from(tables).where(eq(tables.id, input.tableId));
    if (!tableRow || tableRow.branchId !== input.branchId) {
      throw new Error('La mesa seleccionada no pertenece a esta sucursal');
    }
    if (!resolvedSalonId && tableRow.salonId) resolvedSalonId = tableRow.salonId;

    // Validar anti-traslape
    const conflicts = await db
      .select()
      .from(reservations)
      .where(
        and(
          eq(reservations.tableId, input.tableId),
          eq(reservations.reservationDate, input.reservationDate),
          inArray(reservations.status, ['pending', 'confirmed', 'seated']),
        ),
      );
    const clash = conflicts.find((r) => timesOverlap(startTime, endTime, r.startTime, r.endTime));
    if (clash) {
      throw new Error(
        `La mesa ${tableRow.name} ya tiene la reserva ${clash.code} (${clash.customerName}) de ${clash.startTime} a ${clash.endTime}`,
      );
    }
  }

  const actorName = await resolveActorName(actor);
  const created = await db.transaction(async (tx) => {
    const code = await nextReservationCode(tx, input.branchId);
    const [res] = await tx
      .insert(reservations)
      .values({
        branchId: input.branchId,
        code,
        customerId: input.customerId ?? null,
        customerName: customerName.slice(0, 150),
        customerPhone: input.customerPhone?.trim().slice(0, 30) || null,
        customerEmail: input.customerEmail?.trim().slice(0, 150) || null,
        reservationDate: input.reservationDate,
        startTime,
        durationMinutes,
        endTime,
        partySize,
        salonId: resolvedSalonId,
        tableId: input.tableId ?? null,
        source: input.source ?? 'phone',
        occasion: input.occasion?.trim().slice(0, 80) || null,
        status: input.status ?? 'confirmed',
        advanceId: input.advanceId ?? null,
        depositRequired: (Math.round(Math.max(0, Number(input.depositRequired || 0)) * 100) / 100).toFixed(2),
        notes: input.notes?.trim() || null,
        createdBy: actorName,
      })
      .returning();

    // Sincronizar enlace en customer_advances.reservation_id si se vinculó un anticipo
    if (input.advanceId != null) {
      await tx
        .update(customerAdvances)
        .set({ reservationId: res.id, updatedAt: new Date() })
        .where(eq(customerAdvances.id, input.advanceId));
    }

    // Si es para hoy y la mesa está libre, anotar referencia en la mesa
    if (input.tableId != null && input.reservationDate === limaTodayIso()) {
      await tx
        .update(tables)
        .set({
          currentReservationNote: `${res.startTime} · ${res.customerName} (${res.partySize}p)`,
          updatedAt: new Date(),
        })
        .where(eq(tables.id, input.tableId));
    }

    return res;
  });

  await writeAuditLog({
    tableName: 'reservations',
    operation: 'INSERT',
    recordId: created.id,
    afterData: created,
    userId: actor?.userId,
    userName: actorName,
    module: 'reservas',
    description: `Reserva ${created.code} registrada para ${created.customerName} (${created.reservationDate} ${created.startTime}, ${created.partySize}p)`,
    ipAddress: actor?.ip ?? null,
  });

  return created;
}

export async function updateReservation(
  id: number,
  input: Partial<CreateReservationInput>,
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const [existing] = await db.select().from(reservations).where(eq(reservations.id, id));
  if (!existing) throw new Error('Reserva no encontrada');

  const reservationDate = input.reservationDate ?? existing.reservationDate;
  const startTime = input.startTime ? minutesToHHMM(parseTimeToMinutes(input.startTime)) : existing.startTime;
  const durationMinutes =
    input.durationMinutes != null
      ? Math.max(15, Math.min(720, Math.floor(input.durationMinutes)))
      : existing.durationMinutes;
  const endTime = computeEndTime(startTime, durationMinutes);
  const tableId = input.tableId !== undefined ? input.tableId : existing.tableId;
  let salonId = input.salonId !== undefined ? input.salonId : existing.salonId;

  if (tableId != null) {
    const [tableRow] = await db.select().from(tables).where(eq(tables.id, tableId));
    if (!tableRow || tableRow.branchId !== existing.branchId) {
      throw new Error('La mesa seleccionada no pertenece a esta sucursal');
    }
    if (!salonId && tableRow.salonId) salonId = tableRow.salonId;

    const conflicts = await db
      .select()
      .from(reservations)
      .where(
        and(
          eq(reservations.tableId, tableId),
          eq(reservations.reservationDate, reservationDate),
          inArray(reservations.status, ['pending', 'confirmed', 'seated']),
          ne(reservations.id, id),
        ),
      );
    const clash = conflicts.find((r) => timesOverlap(startTime, endTime, r.startTime, r.endTime));
    if (clash) {
      throw new Error(
        `La mesa ${tableRow.name} ya tiene la reserva ${clash.code} (${clash.customerName}) de ${clash.startTime} a ${clash.endTime}`,
      );
    }
  }

  const [updated] = await db
    .update(reservations)
    .set({
      ...(input.customerName !== undefined && { customerName: input.customerName.trim().slice(0, 150) }),
      ...(input.customerPhone !== undefined && { customerPhone: input.customerPhone?.trim().slice(0, 30) || null }),
      ...(input.customerEmail !== undefined && { customerEmail: input.customerEmail?.trim().slice(0, 150) || null }),
      reservationDate,
      startTime,
      durationMinutes,
      endTime,
      ...(input.partySize !== undefined && { partySize: Math.max(1, Math.min(200, Math.floor(input.partySize))) }),
      salonId,
      tableId,
      ...(input.source !== undefined && { source: input.source }),
      ...(input.occasion !== undefined && { occasion: input.occasion?.trim().slice(0, 80) || null }),
      ...(input.advanceId !== undefined && { advanceId: input.advanceId }),
      ...(input.depositRequired !== undefined && {
        depositRequired: (Math.round(Math.max(0, Number(input.depositRequired)) * 100) / 100).toFixed(2),
      }),
      ...(input.notes !== undefined && { notes: input.notes?.trim() || null }),
      updatedAt: new Date(),
    })
    .where(eq(reservations.id, id))
    .returning();

  if (input.advanceId !== undefined && input.advanceId != null) {
    await db
      .update(customerAdvances)
      .set({ reservationId: id, updatedAt: new Date() })
      .where(eq(customerAdvances.id, input.advanceId));
  }

  const actorName = await resolveActorName(actor);
  await writeAuditLog({
    tableName: 'reservations',
    operation: 'UPDATE',
    recordId: id,
    beforeData: existing,
    afterData: updated,
    userId: actor?.userId,
    userName: actorName,
    module: 'reservas',
    description: `Reserva ${existing.code} actualizada`,
    ipAddress: actor?.ip ?? null,
  });

  return updated;
}

export async function updateReservationStatus(
  id: number,
  input: {
    status: 'pending' | 'confirmed' | 'seated' | 'completed' | 'cancelled' | 'no_show';
    tableId?: number | null;
    reason?: string | null;
  },
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const [existing] = await db.select().from(reservations).where(eq(reservations.id, id));
  if (!existing) throw new Error('Reserva no encontrada');

  const finalTableId = input.tableId !== undefined ? input.tableId : existing.tableId;
  if (input.status === 'seated' && finalTableId == null) {
    throw new Error('Selecciona una mesa para sentar al cliente (check-in)');
  }

  const now = new Date();
  const updated = await db.transaction(async (tx) => {
    let salonId = existing.salonId;
    if (finalTableId != null) {
      const [t] = await tx.select().from(tables).where(eq(tables.id, finalTableId));
      if (!t || t.branchId !== existing.branchId) {
        throw new Error('Mesa inválida para esta sucursal');
      }
      if (!salonId && t.salonId) salonId = t.salonId;

      if (input.status === 'seated') {
        await tx
          .update(tables)
          .set({
            statusCode: 'occupied',
            statusUpdatedAt: now,
            currentReservationNote: null,
            updatedAt: now,
          })
          .where(eq(tables.id, finalTableId));
      } else if (input.status === 'cancelled' || input.status === 'no_show') {
        if (t.statusCode === 'reserved') {
          await tx
            .update(tables)
            .set({
              statusCode: 'available',
              statusUpdatedAt: now,
              currentReservationNote: null,
              updatedAt: now,
            })
            .where(eq(tables.id, finalTableId));
        } else {
          await tx
            .update(tables)
            .set({ currentReservationNote: null, updatedAt: now })
            .where(eq(tables.id, finalTableId));
        }
      }
    }

    const [row] = await tx
      .update(reservations)
      .set({
        status: input.status,
        tableId: finalTableId,
        salonId,
        ...(input.status === 'seated' ? { seatedAt: now } : {}),
        ...(input.status === 'cancelled' || input.status === 'no_show'
          ? { cancelledAt: now, cancellationReason: input.reason?.trim() || null }
          : {}),
        updatedAt: now,
      })
      .where(eq(reservations.id, id))
      .returning();

    return row;
  });

  const actorName = await resolveActorName(actor);
  await writeAuditLog({
    tableName: 'reservations',
    operation: 'UPDATE',
    recordId: id,
    beforeData: { status: existing.status, tableId: existing.tableId },
    afterData: { status: updated.status, tableId: updated.tableId, reason: input.reason ?? null },
    userId: actor?.userId,
    userName: actorName,
    module: 'reservas',
    description: `Reserva ${existing.code} cambió a estado "${input.status}"`,
    ipAddress: actor?.ip ?? null,
  });

  return updated;
}

// ── Lista de Espera (Waitlist) ─────────────────────────────────────────────────

export async function listWaitlist(branchId: number, includeClosed = false) {
  const db = getTenantDb();
  const todayStart = new Date(`${limaTodayIso()}T00:00:00-05:00`);

  const rows = await db
    .select()
    .from(waitlistEntries)
    .where(
      and(
        eq(waitlistEntries.branchId, branchId),
        includeClosed
          ? sql`${waitlistEntries.createdAt} >= ${todayStart}`
          : inArray(waitlistEntries.status, ['waiting', 'notified']),
      ),
    )
    .orderBy(asc(waitlistEntries.createdAt));

  const [branchSalons, branchTables] = await Promise.all([
    db.select({ id: salons.id, name: salons.name }).from(salons).where(eq(salons.branchId, branchId)),
    db.select({ id: tables.id, name: tables.name, statusCode: tables.statusCode, capacity: tables.capacity })
      .from(tables)
      .where(eq(tables.branchId, branchId))
      .orderBy(asc(tables.name)),
  ]);

  const salonMap = new Map(branchSalons.map((s) => [s.id, s.name]));
  const tableMap = new Map(branchTables.map((t) => [t.id, t.name]));
  const nowMs = Date.now();

  const items = rows.map((r) => ({
    ...r,
    preferredSalonName: r.preferredSalonId ? (salonMap.get(r.preferredSalonId) ?? null) : null,
    assignedTableName: r.assignedTableId ? (tableMap.get(r.assignedTableId) ?? null) : null,
    waitedMinutes: r.createdAt ? Math.max(0, Math.floor((nowMs - new Date(r.createdAt).getTime()) / 60000)) : 0,
  }));

  return {
    items,
    availableTables: branchTables.filter((t) => t.statusCode === 'available'),
    waitingCount: items.filter((i) => i.status === 'waiting' || i.status === 'notified').length,
  };
}

export async function createWaitlistEntry(
  input: {
    branchId: number;
    customerName: string;
    customerPhone?: string | null;
    partySize: number;
    preferredSalonId?: string | null;
    estimatedWaitMinutes?: number;
    notes?: string | null;
  },
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const name = (input.customerName ?? '').trim();
  if (!name) throw new Error('Ingresa el nombre del cliente para la lista de espera');

  const actorName = await resolveActorName(actor);
  const [created] = await db
    .insert(waitlistEntries)
    .values({
      branchId: input.branchId,
      customerName: name.slice(0, 150),
      customerPhone: input.customerPhone?.trim().slice(0, 30) || null,
      partySize: Math.max(1, Math.min(100, Math.floor(input.partySize || 2))),
      preferredSalonId: input.preferredSalonId ?? null,
      estimatedWaitMinutes: Math.max(5, Math.min(240, Math.floor(input.estimatedWaitMinutes || 20))),
      status: 'waiting',
      notes: input.notes?.trim() || null,
      createdBy: actorName,
    })
    .returning();

  return created;
}

export async function updateWaitlistStatus(
  id: number,
  input: {
    status: 'waiting' | 'notified' | 'seated' | 'left' | 'cancelled';
    assignedTableId?: number | null;
  },
  actor?: AuditActor,
) {
  const db = getTenantDb();
  const [existing] = await db.select().from(waitlistEntries).where(eq(waitlistEntries.id, id));
  if (!existing) throw new Error('Registro de lista de espera no encontrado');

  if (input.status === 'seated' && input.assignedTableId == null) {
    throw new Error('Selecciona una mesa para sentar al cliente');
  }

  const now = new Date();
  const updated = await db.transaction(async (tx) => {
    if (input.status === 'seated' && input.assignedTableId != null) {
      await tx
        .update(tables)
        .set({ statusCode: 'occupied', statusUpdatedAt: now, updatedAt: now })
        .where(eq(tables.id, input.assignedTableId));
    }

    const [row] = await tx
      .update(waitlistEntries)
      .set({
        status: input.status,
        ...(input.assignedTableId !== undefined ? { assignedTableId: input.assignedTableId } : {}),
        ...(input.status === 'notified' ? { notifiedAt: now } : {}),
        ...(input.status === 'seated' ? { seatedAt: now } : {}),
        updatedAt: now,
      })
      .where(eq(waitlistEntries.id, id))
      .returning();

    return row;
  });

  const actorName = await resolveActorName(actor);
  await writeAuditLog({
    tableName: 'waitlist_entries',
    operation: 'UPDATE',
    recordId: id,
    beforeData: { status: existing.status },
    afterData: { status: updated.status, assignedTableId: updated.assignedTableId },
    userId: actor?.userId,
    userName: actorName,
    module: 'reservas',
    description: `Waitlist #${id} (${existing.customerName}) cambió a "${input.status}"`,
    ipAddress: actor?.ip ?? null,
  });

  return updated;
}

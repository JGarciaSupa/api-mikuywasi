import { and, desc, eq, sql } from 'drizzle-orm';
import { cashSessions } from '../../../../../db/tenant/schema';
import { getTenantDb } from '../../../../../utils/tenant-context';
import { BusinessRuleError } from '@/utils/helpers';
import { writeAuditLog } from '../warehouse/shared/audit.service';
import type { AuditActor } from '../warehouse/types';
import { CASH_COUNT_METHOD, getOpenSessionsForUser, recomputeSessionTotals, userHasPermission } from './cash.service';

/**
 * Correcciones de turnos de caja (permisos caja.corregir_turno y caja.reabrir_turno).
 * Todo queda en la auditoría con el antes, el después y el motivo.
 */

const round2 = (n: number) => (Math.round((n + Number.EPSILON) * 100) / 100).toFixed(2);

function assertReason(reason: string | undefined) {
  const r = reason?.trim() ?? '';
  if (r.length < 5) throw new BusinessRuleError('Indica el motivo de la corrección (mínimo 5 caracteres)');
  if (r.length > 300) throw new BusinessRuleError('El motivo admite como máximo 300 caracteres');
  return r;
}

function assertAmount(value: number | undefined, label: string) {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || value < 0) throw new BusinessRuleError(`${label}: ingresa un monto mayor o igual a 0`);
  if (value > 99_999_999) throw new BusinessRuleError(`${label}: monto demasiado alto`);
  return value;
}

/**
 * Corrige el fondo inicial (moneda base y extranjera) de un turno abierto o cerrado y, si está
 * cerrado, el efectivo contado. Recalcula el efectivo esperado y la diferencia del cierre.
 */
export async function correctCashSession(
  id: number,
  data: { openingBalance?: number; openingBalanceForeign?: number; countedCash?: number; reason?: string },
  actor?: AuditActor,
) {
  const reason = assertReason(data.reason);
  const openingBalance = assertAmount(data.openingBalance, 'Fondo inicial');
  const openingBalanceForeign = assertAmount(data.openingBalanceForeign, 'Fondo en moneda extranjera');
  const countedCash = assertAmount(data.countedCash, 'Efectivo contado');
  if (openingBalance === undefined && openingBalanceForeign === undefined && countedCash === undefined) {
    throw new BusinessRuleError('No hay nada que corregir');
  }

  const db = getTenantDb();
  return db.transaction(async (tx) => {
    // Bloquea el turno: evita cruzarse con un cobro o un cierre en curso
    const [before] = await tx.select().from(cashSessions).where(eq(cashSessions.id, id)).for('update');
    if (!before) throw new BusinessRuleError('Turno no encontrado');
    if (countedCash !== undefined && before.status !== 'closed') {
      throw new BusinessRuleError('El efectivo contado solo se corrige en un turno cerrado');
    }

    if (openingBalance !== undefined || openingBalanceForeign !== undefined) {
      await tx.update(cashSessions).set({
        ...(openingBalance !== undefined ? { openingBalance: round2(openingBalance) } : {}),
        ...(openingBalanceForeign !== undefined ? { openingBalanceForeign: round2(openingBalanceForeign) } : {}),
      }).where(eq(cashSessions.id, id));
    }

    // Efectivo esperado = fondo + cobros en efectivo − egresos en efectivo (misma regla que el cierre)
    let after = await recomputeSessionTotals(tx, id);
    if (!after) throw new BusinessRuleError('Turno no encontrado');

    if (after.status === 'closed') {
      const expected = Number(after.expectedBalance);
      const counted = countedCash ?? Number(after.closingBalance ?? 0);
      const breakdown = after.closingBreakdown
        ? {
          ...after.closingBreakdown,
          methods: after.closingBreakdown.methods.map((m) => (m.isCash && m.method === CASH_COUNT_METHOD
            ? { ...m, expected: round2(expected), counted: round2(counted), difference: round2(counted - expected) }
            : m)),
        }
        : null;
      [after] = await tx.update(cashSessions).set({
        closingBalance: round2(counted),
        difference: round2(counted - expected),
        closingBreakdown: breakdown,
      }).where(eq(cashSessions.id, id)).returning();
    }

    const changes: string[] = [];
    if (openingBalance !== undefined) changes.push(`fondo S/ ${before.openingBalance} → ${round2(openingBalance)}`);
    if (openingBalanceForeign !== undefined) changes.push(`fondo extranjero ${before.openingBalanceForeign} → ${round2(openingBalanceForeign)}`);
    if (countedCash !== undefined) changes.push(`efectivo contado ${before.closingBalance ?? '0'} → ${round2(countedCash)}`);

    await writeAuditLog({
      tableName: 'cash_sessions',
      operation: 'ADJUST',
      recordId: id,
      beforeData: before,
      afterData: { ...after, reason },
      userId: actor?.userId,
      userName: actor?.userName,
      module: 'caja',
      description: `Corrigió el turno ${before.code} (${before.status === 'closed' ? 'cerrado' : 'abierto'}): ${changes.join(', ')}. Motivo: ${reason}`,
      ipAddress: actor?.ip ?? null,
    }, tx);

    return after;
  });
}

/**
 * Reabre el último turno de una caja. Solo si es el más reciente de esa caja, la caja no tiene otro
 * turno abierto y el cajero no quedaría en dos turnos sin el permiso caja.turnos_multiples.
 * El cierre anterior (conteo, diferencia) queda en la auditoría; al volver a cerrar se recalcula.
 */
export async function reopenCashSession(id: number, data: { reason?: string }, actor?: AuditActor) {
  const reason = assertReason(data.reason);
  const db = getTenantDb();

  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(cashSessions).where(eq(cashSessions.id, id)).for('update');
    if (!before) throw new BusinessRuleError('Turno no encontrado');
    if (before.status !== 'closed') throw new BusinessRuleError('El turno ya está abierto');
    if (before.registerId == null) throw new BusinessRuleError('El turno no tiene caja asociada');

    // Serializa reaperturas y aperturas de la misma caja
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('cash_register_reopen'), ${before.registerId})`);

    const [latest] = await tx.select({ id: cashSessions.id, code: cashSessions.code })
      .from(cashSessions)
      .where(eq(cashSessions.registerId, before.registerId))
      .orderBy(desc(cashSessions.openedAt), desc(cashSessions.id))
      .limit(1);
    if (latest && latest.id !== id) {
      throw new BusinessRuleError(`Solo se puede reabrir el último turno de la caja (el último es ${latest.code})`);
    }
    const [openInRegister] = await tx.select({ code: cashSessions.code })
      .from(cashSessions)
      .where(and(eq(cashSessions.registerId, before.registerId), eq(cashSessions.status, 'open')))
      .limit(1);
    if (openInRegister) throw new BusinessRuleError(`La caja ya tiene el turno ${openInRegister.code} abierto`);

    if (before.userId) {
      const userOpen = await getOpenSessionsForUser(before.userId);
      if (userOpen.length > 0 && !(await userHasPermission(before.userId, 'caja.turnos_multiples'))) {
        throw new BusinessRuleError(`El cajero ya tiene el turno ${userOpen[0].code} abierto: ciérralo antes de reabrir este`);
      }
    }

    const [after] = await tx.update(cashSessions).set({
      status: 'open',
      closedAt: null,
      closedBy: null,
      closingBalance: null,
      difference: null,
      closingBreakdown: null,
    }).where(eq(cashSessions.id, id)).returning();

    await writeAuditLog({
      tableName: 'cash_sessions',
      operation: 'UPDATE',
      recordId: id,
      beforeData: before,
      afterData: { ...after, reason },
      userId: actor?.userId,
      userName: actor?.userName,
      module: 'caja',
      description: `Reabrió el turno ${before.code} (cerrado por ${before.closedBy ?? '—'}, diferencia S/ ${before.difference ?? '0.00'}). Motivo: ${reason}`,
      ipAddress: actor?.ip ?? null,
    }, tx);

    return after;
  });
}

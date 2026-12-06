import type { Context } from 'hono';
import { branches, userBranches } from '@/db/tenant/schema';
import { eq, and, inArray } from 'drizzle-orm';
import { getTenantDb, getTenantId } from '@/utils/tenant-context';
import { redis } from '@/utils/redis';

export const TZ_REGEX = /^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){0,2}$/;
export const DEFAULT_TZ = 'America/Lima';

export const resolveTz = (tz?: string | null) => (tz && TZ_REGEX.test(tz) ? tz : DEFAULT_TZ);

export const toNum = (value: unknown): number => {
  const num = Number(value ?? 0);
  return Number.isFinite(num) ? num : 0;
};

export const roundMoney = (value: number): number => Number(value.toFixed(2));

export const pctChange = (current: number, previous: number): number => {
  if (previous === 0) return current > 0 ? 100 : 0;
  return Number((((current - previous) / Math.abs(previous)) * 100).toFixed(1));
};

export type DateMode = 'calendar' | 'shift';

export interface AnalyticsFilters {
  branchIds: number[];
  startDate: Date;
  endDate: Date;
  dateMode: DateMode;
  timezone: string;
  sessionId?: number;
  salesChannelId?: number;
  paymentMethodId?: number;
}

/**
 * Calcula el periodo anterior equivalente en duración para comparativas ejecutivas.
 */
export function getPreviousPeriod(startDate: Date, endDate: Date) {
  const durationMs = Math.max(endDate.getTime() - startDate.getTime(), 60_000);
  const prevEnd = new Date(startDate.getTime() - 1);
  const prevStart = new Date(prevEnd.getTime() - durationMs);
  return { prevStart, prevEnd };
}

/**
 * Resuelve las sucursales permitidas para el usuario autenticado (aislamiento estricto por branch_id).
 * - Si `requestedIds` está vacío o es `'all'`, devuelve todas las sedes accesibles para el usuario.
 * - Si el usuario no es `rol_admin`, intersecta siempre con `user_branches`.
 */
export async function resolveAllowedBranchIds(
  c: Context,
  requestedIds?: number[] | 'all',
): Promise<number[]> {
  const db = getTenantDb();
  const payload = c.get('jwtPayload') as { userId?: number; role?: string } | undefined;

  const activeBranches = await db
    .select({ id: branches.id })
    .from(branches)
    .where(eq(branches.isActive, true));
  const allActiveIds = activeBranches.map((b) => b.id);

  let allowedIds = allActiveIds;
  if (payload?.role !== 'rol_admin' && payload?.userId) {
    const assigned = await db
      .select({ branchId: userBranches.branchId })
      .from(userBranches)
      .where(eq(userBranches.userId, payload.userId));
    const assignedIds = assigned.map((a) => a.branchId);
    if (assignedIds.length > 0) {
      allowedIds = allActiveIds.filter((id) => assignedIds.includes(id));
    }
  }

  if (!requestedIds || requestedIds === 'all' || requestedIds.length === 0) {
    return allowedIds;
  }

  const allowedSet = new Set(allowedIds);
  const filtered = requestedIds.filter((id) => allowedSet.has(id));
  if (filtered.length === 0 && allowedIds.length > 0) {
    throw new Error('No tienes acceso a las sucursales solicitadas');
  }
  return filtered;
}

/**
 * Parsea los parámetros estándar de analítica/reportes desde el request Hono.
 */
export async function parseAnalyticsFilters(c: Context): Promise<AnalyticsFilters> {
  const q = c.req.query();

  let requestedBranchIds: number[] | 'all' | undefined;
  if (q.branchIds === 'all' || q.branchId === 'all') {
    requestedBranchIds = 'all';
  } else if (q.branchIds) {
    requestedBranchIds = q.branchIds
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
  } else if (q.branchId) {
    const id = Number(q.branchId);
    if (Number.isInteger(id) && id > 0) requestedBranchIds = [id];
  }

  const branchIds = await resolveAllowedBranchIds(c, requestedBranchIds);

  const now = new Date();
  const defaultStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const defaultEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

  const startDate = q.startDate ? new Date(q.startDate) : defaultStart;
  const endDate = q.endDate ? new Date(q.endDate) : defaultEnd;

  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
    throw new Error('Rango de fechas inválido');
  }

  const dateMode: DateMode = q.dateMode === 'shift' ? 'shift' : 'calendar';
  const timezone = resolveTz(q.timezone);
  const sessionId = q.sessionId ? Number(q.sessionId) : undefined;
  const salesChannelId = q.salesChannelId ? Number(q.salesChannelId) : undefined;
  const paymentMethodId = q.paymentMethodId ? Number(q.paymentMethodId) : undefined;

  return {
    branchIds,
    startDate,
    endDate,
    dateMode,
    timezone,
    sessionId: sessionId && Number.isInteger(sessionId) ? sessionId : undefined,
    salesChannelId: salesChannelId && Number.isInteger(salesChannelId) ? salesChannelId : undefined,
    paymentMethodId: paymentMethodId && Number.isInteger(paymentMethodId) ? paymentMethodId : undefined,
  };
}

/**
 * Caché corta en Redis para tableros en vivo (TTL 30-60s).
 * Si Redis no está disponible o falla, continúa directo contra PostgreSQL.
 */
export async function getOrSetDashboardCache<T>(
  cacheKeySuffix: string,
  ttlSeconds: number,
  loader: () => Promise<T>,
): Promise<T> {
  let tenantKey = 'default';
  try {
    tenantKey = String(getTenantId() ?? 'default');
  } catch {
    // ignore
  }
  const key = `dash:${tenantKey}:${cacheKeySuffix}`;

  try {
    if (redis) {
      const cached = await redis.get(key);
      if (cached) return JSON.parse(cached) as T;
    }
  } catch {
    // fallback silencioso a BD
  }

  const data = await loader();

  try {
    if (redis) {
      await redis.set(key, JSON.stringify(data), 'EX', ttlSeconds);
    }
  } catch {
    // fallback silencioso
  }

  return data;
}

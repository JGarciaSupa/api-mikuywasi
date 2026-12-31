import { desc, eq, inArray } from 'drizzle-orm';
import { masterDb } from '@/db';
import { platformAnnouncements, platformAnnouncementTenants, tenants } from '@/db/master/schema';
import type { CreateAnnouncementInput, UpdateAnnouncementInput } from '../validations/announcements.validation';

type AnnouncementRow = typeof platformAnnouncements.$inferSelect;
export type AnnouncementStatus = 'active' | 'scheduled' | 'expired' | 'inactive';

// Avisos que los tenants piden cada pocos minutos: se guardan en memoria 60 s para no
// consultar master en cada pantalla. Crear, editar o borrar limpia la caché de esta instancia;
// en otras instancias el cambio se ve como máximo 60 s después.
const CACHE_TTL_MS = 60_000;
let activeCache: { at: number; list: (AnnouncementRow & { tenantIds: number[] })[] } | null = null;

function invalidateActiveCache() {
  activeCache = null;
}

export function getAnnouncementStatus(a: Pick<AnnouncementRow, 'isActive' | 'startsAt' | 'endsAt'>, now = new Date()): AnnouncementStatus {
  if (!a.isActive) return 'inactive';
  if (a.endsAt && a.endsAt <= now) return 'expired';
  if (a.startsAt && a.startsAt > now) return 'scheduled';
  return 'active';
}

async function getTenantIdsByAnnouncement(ids: number[]) {
  const map = new Map<number, number[]>();
  if (!ids.length) return map;
  const rows = await masterDb
    .select({ announcementId: platformAnnouncementTenants.announcementId, tenantId: platformAnnouncementTenants.tenantId })
    .from(platformAnnouncementTenants)
    .where(inArray(platformAnnouncementTenants.announcementId, ids));
  for (const row of rows) {
    const list = map.get(row.announcementId) ?? [];
    list.push(row.tenantId);
    map.set(row.announcementId, list);
  }
  return map;
}

// ── Super Admin ──────────────────────────────────────────────────────────────

export async function getAllAnnouncements() {
  const rows = await masterDb.select().from(platformAnnouncements).orderBy(desc(platformAnnouncements.createdAt));
  const tenantMap = await getTenantIdsByAnnouncement(rows.map((r) => r.id));

  const allTenantIds = [...new Set([...tenantMap.values()].flat())];
  const tenantRows = allTenantIds.length
    ? await masterDb.select({ id: tenants.id, name: tenants.name, slug: tenants.slug }).from(tenants).where(inArray(tenants.id, allTenantIds))
    : [];
  const tenantById = new Map(tenantRows.map((t) => [t.id, t]));

  const now = new Date();
  return rows.map((r) => ({
    ...r,
    status: getAnnouncementStatus(r, now),
    tenants: (tenantMap.get(r.id) ?? []).map((id) => tenantById.get(id)).filter((t): t is NonNullable<typeof t> => Boolean(t)),
  }));
}

async function assertTenantsExist(tenantIds: number[]) {
  const unique = [...new Set(tenantIds)];
  const found = await masterDb.select({ id: tenants.id }).from(tenants).where(inArray(tenants.id, unique));
  if (found.length !== unique.length) throw new Error('Uno o más restaurantes elegidos no existen');
  return unique;
}

export async function createAnnouncement(data: CreateAnnouncementInput) {
  const tenantIds = data.audience === 'selected' ? await assertTenantsExist(data.tenantIds ?? []) : [];

  const created = await masterDb.transaction(async (tx) => {
    const [row] = await tx
      .insert(platformAnnouncements)
      .values({
        title: data.title,
        message: data.message,
        severity: data.severity,
        audience: data.audience,
        startsAt: data.startsAt ? new Date(data.startsAt) : null,
        endsAt: data.endsAt ? new Date(data.endsAt) : null,
        isActive: data.isActive,
      })
      .returning();
    if (tenantIds.length) {
      await tx.insert(platformAnnouncementTenants).values(tenantIds.map((tenantId) => ({ announcementId: row.id, tenantId })));
    }
    return row;
  });

  invalidateActiveCache();
  return { ...created, tenantIds };
}

export async function updateAnnouncement(id: number, data: UpdateAnnouncementInput) {
  const [current] = await masterDb.select().from(platformAnnouncements).where(eq(platformAnnouncements.id, id));
  if (!current) throw new Error('Aviso no encontrado');

  const startsAt = data.startsAt !== undefined ? (data.startsAt ? new Date(data.startsAt) : null) : current.startsAt;
  const endsAt = data.endsAt !== undefined ? (data.endsAt ? new Date(data.endsAt) : null) : current.endsAt;
  if (startsAt && endsAt && endsAt <= startsAt) throw new Error('La fecha de fin debe ser posterior a la de inicio');

  const audience = data.audience ?? current.audience;
  let tenantIds: number[] | null = null; // null = no se cambian los restaurantes
  if (audience === 'all') {
    tenantIds = [];
  } else if (data.tenantIds !== undefined) {
    tenantIds = await assertTenantsExist(data.tenantIds);
  } else if (current.audience !== 'selected') {
    throw new Error('Elige al menos un restaurante');
  }

  const updated = await masterDb.transaction(async (tx) => {
    const [row] = await tx
      .update(platformAnnouncements)
      .set({
        ...(data.title !== undefined && { title: data.title }),
        ...(data.message !== undefined && { message: data.message }),
        ...(data.severity !== undefined && { severity: data.severity }),
        ...(data.isActive !== undefined && { isActive: data.isActive }),
        audience,
        startsAt,
        endsAt,
        updatedAt: new Date(),
      })
      .where(eq(platformAnnouncements.id, id))
      .returning();

    if (tenantIds !== null) {
      await tx.delete(platformAnnouncementTenants).where(eq(platformAnnouncementTenants.announcementId, id));
      if (tenantIds.length) {
        await tx.insert(platformAnnouncementTenants).values(tenantIds.map((tenantId) => ({ announcementId: id, tenantId })));
      }
    }
    return row;
  });

  invalidateActiveCache();
  const tenantMap = await getTenantIdsByAnnouncement([id]);
  return { ...updated, tenantIds: tenantMap.get(id) ?? [] };
}

export async function deleteAnnouncement(id: number) {
  const [deleted] = await masterDb.delete(platformAnnouncements).where(eq(platformAnnouncements.id, id)).returning();
  if (!deleted) throw new Error('Aviso no encontrado');
  invalidateActiveCache();
  return deleted;
}

// ── Admin del restaurante ────────────────────────────────────────────────────

async function getActiveAnnouncementsCached() {
  if (activeCache && Date.now() - activeCache.at < CACHE_TTL_MS) return activeCache.list;

  const rows = await masterDb.select().from(platformAnnouncements).where(eq(platformAnnouncements.isActive, true));
  const tenantMap = await getTenantIdsByAnnouncement(rows.filter((r) => r.audience === 'selected').map((r) => r.id));
  const list = rows.map((r) => ({ ...r, tenantIds: tenantMap.get(r.id) ?? [] }));
  activeCache = { at: Date.now(), list };
  return list;
}

const SEVERITY_ORDER: Record<AnnouncementRow['severity'], number> = { critical: 0, warning: 1, info: 2 };

/** Avisos vigentes ahora para un tenant: los de "todos" y los que lo eligen a él. Más críticos primero. */
export async function getActiveAnnouncementsForTenant(tenantId: number) {
  const now = new Date();
  const list = await getActiveAnnouncementsCached();
  return list
    .filter((a) => getAnnouncementStatus(a, now) === 'active')
    .filter((a) => a.audience === 'all' || a.tenantIds.includes(tenantId))
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.updatedAt.getTime() - a.updatedAt.getTime())
    .map((a) => ({
      id: a.id,
      title: a.title,
      message: a.message,
      severity: a.severity,
      startsAt: a.startsAt,
      endsAt: a.endsAt,
      updatedAt: a.updatedAt,
    }));
}

import { users, userRoles, roles, refreshTokens } from '@/db/tenant/schema';
import { eq, and, like, desc, count, isNull } from 'drizzle-orm';
import { uploadToR2, deleteFromR2, getImageUrl } from '@/utils/r2';
import { getTenantDb } from '@/utils/tenant-context';
import { assertPlanLimit } from '@/core/tenant/services/shared/plan-limits.service';
import type { CreateStaffInput, UpdateStaffInput, StaffQueryInput } from '../../../validations/admin/users/staff.validation';
import { assertCanAssignRole, assertCanManageUser, type RbacActor } from './rbac.service';

export async function createStaff(data: CreateStaffInput, imageFile?: File, actor?: RbacActor) {
  const db = getTenantDb();
  if (data.roleId) await assertCanAssignRole(actor, data.roleId);

  const [existing] = await db.select().from(users).where(eq(users.username, data.username));

  // Ya existe un usuario ACTIVO con ese username → conflicto real.
  if (existing && !existing.deletedAt) {
    throw new Error('El username ya está en uso');
  }

  // Límite de usuarios del plan (alta y reactivación cuentan igual; no cuenta los eliminados)
  const [activeUsers] = await db.select({ count: count() }).from(users).where(isNull(users.deletedAt));
  await assertPlanLimit('maxUsers', Number(activeUsers?.count ?? 0));

  const hashedPassword = await Bun.password.hash(data.password, 'bcrypt');

  // Existe pero fue eliminado lógicamente → reactivar con los nuevos datos.
  if (existing && existing.deletedAt) {
    let imageKey = existing.image;
    if (imageFile) {
      if (existing.image) await deleteFromR2(existing.image);
      imageKey = await uploadToR2(imageFile, 'profile', 250);
    }

    const [reactivated] = await db
      .update(users)
      .set({
        name: data.name,
        password: hashedPassword,
        image: imageKey,
        deletedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, existing.id))
      .returning();

    // Reasignar rol: reemplaza el que tuviera antes de ser eliminado.
    await db.delete(userRoles).where(eq(userRoles.userId, existing.id));
    if (data.roleId) {
      await db.insert(userRoles).values({ userId: existing.id, roleId: data.roleId });
    }

    const { password: _, ...safeUser } = reactivated;
    return { ...safeUser, image: getImageUrl(safeUser.image), reactivated: true };
  }

  // Alta normal.
  let imageKey = null;
  if (imageFile) {
    imageKey = await uploadToR2(imageFile, 'profile', 250);
  }

  const [newUser] = await db.insert(users).values({
    username: data.username,
    password: hashedPassword,
    name: data.name,
    image: imageKey,
  }).returning();

  if (data.roleId) {
    await db.insert(userRoles).values({
      userId: newUser.id,
      roleId: data.roleId,
    });
  }

  const { password: _, ...safeUser } = newUser;
  return { ...safeUser, image: getImageUrl(safeUser.image), reactivated: false };
}

export async function getStaffList(currentUserId: number, params: StaffQueryInput) {
  const db = getTenantDb();
  const offset = (params.page - 1) * params.limit;

  const whereClause = and(
    isNull(users.deletedAt), // excluir usuarios eliminados lógicamente
    params.name ? like(users.name, `%${params.name}%`) : undefined,
    params.roleCode ? eq(roles.code, params.roleCode) : undefined
  );

  // El join a roles se necesita también acá cuando se filtra por roleCode.
  // userRoles.userId es unique, así que el left join no duplica filas del count.
  const [totalResult] = await db
    .select({ total: count() })
    .from(users)
    .leftJoin(userRoles, eq(users.id, userRoles.userId))
    .leftJoin(roles, eq(userRoles.roleId, roles.id))
    .where(whereClause);

  const items = await db
    .select({
      id: users.id,
      name: users.name,
      username: users.username,
      image: users.image,
      posPinUpdatedAt: users.posPinUpdatedAt,
      createdAt: users.createdAt,
      updatedAt: users.updatedAt,
      role: {
        id: roles.id,
        name: roles.name,
        code: roles.code,
      }
    })
    .from(users)
    .leftJoin(userRoles, eq(users.id, userRoles.userId))
    .leftJoin(roles, eq(userRoles.roleId, roles.id))
    .where(whereClause)
    .limit(params.limit)
    .offset(offset)
    .orderBy(desc(users.createdAt));

  return {
    items: items.map(item => ({
      ...item,
      hasPosPin: item.posPinUpdatedAt != null,
      image: getImageUrl(item.image),
    })),
    total: totalResult.total,
    pages: Math.ceil(totalResult.total / params.limit),
    currentPage: params.page,
    limit: params.limit,
  };
}

export async function updateStaff(id: number, data: UpdateStaffInput, imageFile?: File, actor?: RbacActor) {
  const db = getTenantDb();

  const [existingUser] = await db.select().from(users).where(eq(users.id, id));
  if (!existingUser) throw new Error('Usuario no encontrado');
  await assertCanManageUser(actor, id);
  if (data.roleId) await assertCanAssignRole(actor, data.roleId, id);

  if (data.username && data.username !== existingUser.username) {
    const [taken] = await db.select().from(users).where(eq(users.username, data.username));
    if (taken) throw new Error('El username ya está en uso');
  }

  let imageKey = existingUser.image;
  if (imageFile) {
    if (existingUser.image) await deleteFromR2(existingUser.image);
    imageKey = await uploadToR2(imageFile, 'profile', 250);
  }

  const [updatedUser] = await db
    .update(users)
    .set({
      name: data.name ?? existingUser.name,
      username: data.username ?? existingUser.username,
      image: imageKey,
      updatedAt: new Date(),
      ...(data.password ? { password: await Bun.password.hash(data.password, 'bcrypt') } : {}),
    })
    .where(eq(users.id, id))
    .returning();

  if (data.roleId) {
    const [existingUserRole] = await db.select().from(userRoles).where(eq(userRoles.userId, id));
    if (existingUserRole) {
      await db.update(userRoles).set({ roleId: data.roleId }).where(eq(userRoles.userId, id));
    } else {
      await db.insert(userRoles).values({ userId: id, roleId: data.roleId });
    }
  }

  const { password: _, ...safeUser } = updatedUser;
  return { ...safeUser, image: getImageUrl(safeUser.image) };
}

export async function deleteStaff(id: number, actor?: RbacActor) {
  const db = getTenantDb();

  const [existingUser] = await db.select().from(users).where(eq(users.id, id));
  if (!existingUser) throw new Error('Usuario no encontrado');
  await assertCanManageUser(actor, id);
  if (existingUser.deletedAt) throw new Error('El usuario ya está eliminado');

  // Borrado lógico: se marca deletedAt y se conserva la fila (username, historial,
  // referencias de auditoría/pedidos quedan intactas). Se puede reactivar al
  // volver a darlo de alta con el mismo username.
  const [deletedUser] = await db
    .update(users)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(eq(users.id, id))
    .returning();

  // Cerrar sesiones activas: revocar sus refresh tokens para que no pueda renovar.
  await db.update(refreshTokens).set({ isRevoked: true }).where(eq(refreshTokens.userId, id));

  const { password: _, ...safeUser } = deletedUser;
  return safeUser;
}

/**
 * Configura o elimina el PIN rápido táctil (4–6 dígitos) de autorización POS para un usuario.
 * Permite que un supervisor autorice anulaciones, descuentos, gaveta o reimpresiones en 1 segundo.
 */
export async function updateStaffPosPin(
  id: number,
  pin: string | null,
  actor?: RbacActor & { userId?: number },
) {
  const db = getTenantDb();

  const [existingUser] = await db.select().from(users).where(eq(users.id, id));
  if (!existingUser || existingUser.deletedAt) throw new Error('Usuario no encontrado');

  // El propio usuario puede configurar su PIN, o un administrador que gestione al usuario
  if (actor?.userId !== id) {
    await assertCanManageUser(actor, id);
  }

  const trimmed = pin == null ? null : String(pin).trim();
  if (trimmed !== null && trimmed !== '' && !/^\d{4,6}$/.test(trimmed)) {
    throw new Error('El PIN rápido debe tener entre 4 y 6 dígitos numéricos');
  }

  const clearPin = trimmed === null || trimmed === '';
  const now = new Date();
  const [updated] = await db
    .update(users)
    .set({
      posPinHash: clearPin ? null : await Bun.password.hash(trimmed!, 'bcrypt'),
      posPinUpdatedAt: clearPin ? null : now,
      updatedAt: now,
    })
    .where(eq(users.id, id))
    .returning({ id: users.id, name: users.name, posPinUpdatedAt: users.posPinUpdatedAt });

  return {
    id: updated.id,
    name: updated.name,
    hasPosPin: updated.posPinUpdatedAt != null,
    posPinUpdatedAt: updated.posPinUpdatedAt,
  };
}

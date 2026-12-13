import { salons, tables, orders } from '@/db/tenant/schema';
import { eq, sql, count, and, inArray } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { getTenantDb } from '@/utils/tenant-context';
import { getCachedTableStatusesMap } from '@/core/master/services/table-statuses.service';
import { InUseError } from '@/utils/errors';

/**
 * Verificar que el salón exista y pertenezca a la sucursal de la mesa.
 * Evita asignar mesas a salones de otra sede.
 */
export async function assertSalonInBranch(salonId: string, branchId: number) {
  const db = getTenantDb();
  const [salon] = await db.select().from(salons).where(eq(salons.id, salonId));
  if (!salon) {
    throw new Error('El salón no existe');
  }
  if (salon.branchId !== branchId) {
    throw new Error('El salón pertenece a otra sucursal');
  }
}

/**
 * Obtener las mesas de UNA sucursal. branchId es obligatorio — sin esto, un
 * tenant con varias sedes filtraría (o mezclaría) mesas de sucursales ajenas.
 */
export async function getAllTables(branchId: number) {
  const db = getTenantDb();
  const rawTables = await db.select().from(tables)
    .where(eq(tables.branchId, branchId))
    .orderBy(tables.createdAt);

  const statusesMap = await getCachedTableStatusesMap();
  const defaultStatus = statusesMap.get('available') || {
    code: 'available',
    name: 'Disponible',
    colorHex: '#10B981',
    bgColorClass: 'bg-emerald-500',
    isOperational: true
  };

  return rawTables.map(t => {
    const s = statusesMap.get(t.statusCode) || defaultStatus;
    return {
      ...t,
      status: {
        code: s.code,
        name: s.name,
        colorHex: s.colorHex,
        bgColorClass: s.bgColorClass,
        isOperational: s.isOperational,
        updatedAt: t.statusUpdatedAt
      }
    };
  });
}

/**
 * Obtener una mesa por ID
 */
export async function getTableById(id: number) {
  const db = getTenantDb();
  const [table] = await db.select().from(tables).where(eq(tables.id, id));
  return table;
}

/**
 * Crear una nueva mesa con slug autogenerado y reintentos en caso de colisión
 */
export async function createTable(data: { name: string; branchId: number; capacity?: number; shape?: 'square' | 'round'; salonId: string; minConsumption?: number | null }) {
  const db = getTenantDb();
  const branchId = data.branchId;

  if (!data.salonId) {
    throw new Error('Es obligatorio asignar un salón a cada mesa');
  }
  await assertSalonInBranch(data.salonId, branchId);

  let attempts = 0;
  const maxAttempts = 5;

  while (attempts < maxAttempts) {
    try {
      const slug = nanoid(8);
      const [newTable] = await db.insert(tables).values({
        name: data.name,
        branchId,
        slug,
        capacity: data.capacity ?? 1,
        shape: data.shape ?? 'square',
        salonId: data.salonId,
        minConsumption: data.minConsumption != null && data.minConsumption > 0 ? data.minConsumption.toFixed(2) : null,
      }).returning();

      return newTable;
    } catch (error: any) {
      const dbError = error.cause || error;
      if (dbError.code === '23505' && dbError.constraint === 'restaurant_tables_branch_name_unique_idx') {
        throw new Error('Ya existe una mesa con este nombre en la sucursal');
      }
      // Si el error es de unicidad (slug o tenant_slug_unique)
      if (dbError.code === '23505') {
        attempts++;
        if (attempts === maxAttempts) {
          throw new Error('No se pudo generar un identificador único para la mesa después de varios intentos');
        }
        continue;
      }
      throw error;
    }
  }
}

/**
 * Actualizar una mesa existente
 */
export async function updateTable(id: number, data: { name: string; capacity?: number; shape?: 'square' | 'round'; salonId?: string | null; minConsumption?: number | null }) {
  const db = getTenantDb();

  if (data.salonId === null) {
    throw new Error('No es posible remover el salón de la mesa; todas las mesas deben mantener un salón asignado');
  }

  // salonId: undefined = no tocar; string = validar y asignar
  if (data.salonId) {
    const table = await getTableById(id);
    if (!table) return undefined;
    await assertSalonInBranch(data.salonId, table.branchId);
  }

  const { minConsumption, ...rest } = data;
  const setData: Record<string, unknown> = { ...rest, updatedAt: new Date() };
  if (minConsumption !== undefined) {
    setData.minConsumption = minConsumption != null && minConsumption > 0 ? minConsumption.toFixed(2) : null;
  }

  try {
    const [updatedTable] = await db
      .update(tables)
      .set(setData)
      .where(eq(tables.id, id))
      .returning();
    return updatedTable;
  } catch (error: any) {
    const dbError = error.cause || error;
    if (dbError.code === '23505' && dbError.constraint === 'restaurant_tables_branch_name_unique_idx') {
      throw new Error('Ya existe una mesa con este nombre en la sucursal');
    }
    throw error;
  }
}

/**
 * Actualizar solo la posición de una mesa en el mapa visual (arrastrar y soltar).
 * Separado de updateTable para no revalidar/reenviar nombre, capacidad o salón en cada suelto.
 */
export async function updateTablePosition(id: number, data: { posX: number; posY: number }) {
  const db = getTenantDb();
  const [updatedTable] = await db
    .update(tables)
    .set({ posX: data.posX, posY: data.posY, updatedAt: new Date() })
    .where(eq(tables.id, id))
    .returning();
  return updatedTable;
}

/**
 * Eliminar una mesa
 */
export async function deleteTable(id: number, force = false) {
  const db = getTenantDb();

  const [existing] = await db.select({ id: tables.id }).from(tables).where(eq(tables.id, id));
  if (!existing) throw new Error('Mesa no encontrada');

  // Contar pedidos que referencian esta mesa.
  const [{ refs }] = await db
    .select({ refs: count() })
    .from(orders)
    .where(eq(orders.tableId, id));

  if (refs > 0 && !force) {
    throw new InUseError(
      `Esta mesa está asociada a ${refs} pedido(s). Si la eliminas, esos pedidos conservarán el nombre de la mesa pero perderán el vínculo. ¿Deseas eliminarla de todas formas?`,
      refs,
    );
  }

  // Forzado (o sin referencias): se desvincula de los pedidos (conservan tableName) y se elimina.
  if (refs > 0) {
    await db.update(orders).set({ tableId: null }).where(eq(orders.tableId, id));
  }

  const [deletedTable] = await db.delete(tables).where(eq(tables.id, id)).returning();
  return deletedTable;
}

/**
 * Actualizar el estado operativo o administrativo de una mesa en tiempo real.
 * Re-inicia el cronómetro (statusUpdatedAt) al instante actual.
 */
export async function updateTableStatus(id: number, statusCode: string, reservationNote?: string | null) {
  const db = getTenantDb();
  const statusesMap = await getCachedTableStatusesMap();
  if (!statusesMap.has(statusCode)) {
    throw new Error(`El estado '${statusCode}' no existe en el catálogo principal`);
  }

  const [updatedTable] = await db
    .update(tables)
    .set({
      statusCode,
      statusUpdatedAt: new Date(),
      currentReservationNote: statusCode === 'reserved' ? (reservationNote || null) : null,
      updatedAt: new Date(),
    })
    .where(eq(tables.id, id))
    .returning();

  if (!updatedTable) return undefined;

  const s = statusesMap.get(updatedTable.statusCode)!;
  return {
    ...updatedTable,
    status: {
      code: s.code,
      name: s.name,
      colorHex: s.colorHex,
      bgColorClass: s.bgColorClass,
      isOperational: s.isOperational,
      updatedAt: updatedTable.statusUpdatedAt
    }
  };
}

/**
 * Juntar mesas físicas ANTES de consumir (ej. familia de 10 junta Mesa 1 + Mesa 2 + Mesa 3).
 * Las mesas secundarias quedan bloqueadas/ocupadas y apuntando a la mesa principal via parent_table_id.
 */
export async function groupTables(parentTableId: number, childTableIds: number[]) {
  const db = getTenantDb();
  const uniqueChildIds = [...new Set(childTableIds.filter((id) => Number.isInteger(id) && id > 0 && id !== parentTableId))];
  if (uniqueChildIds.length === 0) {
    throw new Error('Selecciona al menos una mesa adicional para juntar');
  }

  const [parent] = await db.select().from(tables).where(eq(tables.id, parentTableId));
  if (!parent) throw new Error('Mesa principal no encontrada');
  if (parent.parentTableId != null) {
    throw new Error(`"${parent.name}" ya está unida a otra mesa; sepárala primero o agrupa desde la mesa principal`);
  }

  const children = await db.select().from(tables).where(inArray(tables.id, uniqueChildIds));
  if (children.length !== uniqueChildIds.length) {
    throw new Error('Una o más mesas seleccionadas no existen');
  }

  for (const ch of children) {
    if (ch.branchId !== parent.branchId) {
      throw new Error(`La mesa "${ch.name}" pertenece a otra sucursal`);
    }
    if (parent.salonId && ch.salonId && ch.salonId !== parent.salonId) {
      throw new Error(`Solo se pueden juntar mesas físicas del mismo salón ("${ch.name}" pertenece a otro salón)`);
    }
    if (ch.parentTableId != null && ch.parentTableId !== parentTableId) {
      throw new Error(`La mesa "${ch.name}" ya está unida a otra mesa`);
    }
    // Verificar que la mesa secundaria no tenga un pedido abierto
    const [activeOrder] = await db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.tableId, ch.id), inArray(orders.status, ['pending', 'confirmed', 'preparing', 'ready_for_pickup'])))
      .limit(1);
    if (activeOrder) {
      throw new Error(`La mesa "${ch.name}" ya tiene un pedido activo; usa "Unir mesas" desde el pedido para fusionar cuentas`);
    }
  }

  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(tables)
      .set({
        parentTableId,
        statusCode: 'seated',
        currentReservationNote: `Unida a ${parent.name}`,
        statusUpdatedAt: now,
        updatedAt: now,
      })
      .where(inArray(tables.id, uniqueChildIds));

    if (parent.statusCode === 'available' || parent.statusCode === 'dirty') {
      await tx
        .update(tables)
        .set({ statusCode: 'seated', statusUpdatedAt: now, updatedAt: now })
        .where(eq(tables.id, parentTableId));
    }
  });

  const combinedCapacity = (parent.capacity ?? 1) + children.reduce((acc, c) => acc + (c.capacity ?? 1), 0);
  return {
    parentTableId,
    parentName: parent.name,
    childTableIds: uniqueChildIds,
    childNames: children.map((c) => c.name),
    combinedCapacity,
  };
}

/**
 * Separar mesas físicas: si se llama sobre una mesa secundaria, la suelta a ella;
 * si se llama sobre la mesa principal, suelta todas las mesas unidas a ella.
 */
export async function ungroupTables(tableId: number) {
  const db = getTenantDb();
  const [target] = await db.select().from(tables).where(eq(tables.id, tableId));
  if (!target) throw new Error('Mesa no encontrada');

  const now = new Date();
  if (target.parentTableId != null) {
    await db
      .update(tables)
      .set({
        parentTableId: null,
        statusCode: 'available',
        currentReservationNote: null,
        statusUpdatedAt: now,
        updatedAt: now,
      })
      .where(eq(tables.id, tableId));
    return { ungroupedCount: 1 };
  }

  const released = await db
    .update(tables)
    .set({
      parentTableId: null,
      statusCode: 'available',
      currentReservationNote: null,
      statusUpdatedAt: now,
      updatedAt: now,
    })
    .where(eq(tables.parentTableId, tableId))
    .returning({ id: tables.id });

  return { ungroupedCount: released.length };
}


import { and, eq, inArray, desc, sql, isNull } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import {
  orders,
  orderItems,
  orderItemExtras,
  orderSplits,
  tables,
  billingDocuments,
  cashSessions,
  salesChannels,
} from '@/db/tenant/schema';
import { getTenantDb } from '@/utils/tenant-context';
import { getActiveSessionForBranch, getActiveSessionForUserInBranch } from './cash.service';
import { resolveForRegister } from '../config-local/activation.service';
import { writeAuditLog } from '../warehouse/shared/audit.service';
import { syncOrderDischarge } from '../warehouse/sales-discharge.service';
import { syncOrderDiscountTotals } from './order-discount-clear';

const ENABLE_TABLE_MOVE = 'ENABLE_TABLE_MOVE';
const ACTIVE_STATUSES = ['pending', 'confirmed', 'preparing', 'ready_for_pickup', 'dispatched'] as const;
// Se permite mover cualquier pedido abierto (incluso listo/despachado) mientras no esté cobrado,
// transferido a caja ni facturado.
const EDITABLE_STATUSES = ['pending', 'confirmed', 'preparing', 'ready_for_pickup', 'dispatched'];

const toNum = (v: unknown) => { const n = Number(v ?? 0); return Number.isFinite(n) ? n : 0; };
const round = (v: number) => Number(v.toFixed(2));

type Db = ReturnType<typeof getTenantDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type DbOrTx = Db | Tx;

type TaxSnap = { key: string; label: string; sunatCode?: string; rate: number; calculationType?: string; defaultActive?: boolean; isActive: boolean; amount?: number };

export interface MoveItemInput { orderItemId: number; quantity: number }
export interface MoveOrderInput {
  orderId: string;
  targetTableId: number;
  items?: MoveItemInput[]; // ausente/vacío = mover TODO el pedido
  userId: number;
  ownWaiterId?: number | null; // restringido a sus mesas ("Meseros solo ven sus mesas")
  // Comensales que pasan a la mesa destino en un movimiento PARCIAL (se restan del origen).
  // Ausentes = sin traslado de pax (comportamiento anterior). En la fusión total pasan todos.
  paxAdults?: number | null;
  paxChildren?: number | null;
  ip?: string | null;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// Pedido activo (dine_in, no terminal, más reciente) de una mesa, o null.
async function getActiveOrderForTable(
  db: DbOrTx,
  tableId: number,
  branchId: number,
) {
  const [row] = await db
    .select()
    .from(orders)
    .where(and(
      eq(orders.tableId, tableId),
      eq(orders.branchId, branchId),
      eq(orders.deliveryType, 'dine_in'),
      inArray(orders.status, [...ACTIVE_STATUSES]),
    ))
    .orderBy(desc(orders.createdAt))
    .limit(1);
  return row ?? null;
}

// Bloquea el movimiento si el pedido ya tiene un comprobante emitido.
async function assertNoBilling(db: ReturnType<typeof getTenantDb>, orderId: string) {
  const docs = await db.select({ id: billingDocuments.id }).from(billingDocuments).where(eq(billingDocuments.orderId, orderId));
  if (docs.length > 0) {
    throw new Error('El pedido ya tiene un comprobante emitido; no se puede mover');
  }
}

// Recalcula subtotal/retención/total del pedido (mismo criterio que waiter-order.recalcOrderTotals).
async function recalcTotals(db: DbOrTx, orderId: string) {
  const ois = await db.select().from(orderItems).where(and(eq(orderItems.orderId, orderId), isNull(orderItems.deletedAt)));
  const subtotal = ois.reduce((s, i) => s + toNum(i.totalPrice), 0);
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  const deliveryFee = toNum(order?.deliveryFee ?? '0');
  const splits = await db.select({ retentionAmount: orderSplits.retentionAmount }).from(orderSplits).where(eq(orderSplits.orderId, orderId));
  const retentionAmount = splits.length > 0
    ? round(splits.reduce((sum, s) => sum + toNum(s.retentionAmount), 0))
    : round(((subtotal + deliveryFee) * toNum(order?.retentionPercentage ?? '0')) / 100);
  const total = round(subtotal + deliveryFee + retentionAmount);

  // Re-agrega taxBreakdown desde los taxSnapshot de los ítems (recalcOrderTotals no lo hace).
  const taxMap = new Map<string, TaxSnap>();
  for (const it of ois) {
    for (const t of (it.taxSnapshot as TaxSnap[] | null) ?? []) {
      const prev = taxMap.get(t.key);
      if (prev) prev.amount = round(toNum(prev.amount) + toNum(t.amount));
      else taxMap.set(t.key, { ...t, amount: round(toNum(t.amount)) });
    }
  }
  const taxBreakdown = taxMap.size > 0 ? Array.from(taxMap.values()) : null;

  await db.update(orders).set({
    subtotal: String(round(subtotal)),
    retentionAmount: String(retentionAmount),
    total: String(total),
    taxBreakdown: taxBreakdown as any,
    updatedAt: new Date(),
  }).where(eq(orders.id, orderId));
}

// Prorratea los montos del taxSnapshot por una razón (movedQty/originalQty).
function prorateTax(snapshot: TaxSnap[] | null, ratio: number): TaxSnap[] | null {
  if (!snapshot) return null;
  return snapshot.map((t) => ({ ...t, amount: round(toNum(t.amount) * ratio) }));
}

// Genera un trackingCode único (año + secuencia), mismo criterio que createOrder.
async function genTrackingCode(db: DbOrTx): Promise<string> {
  const year = String(new Date().getFullYear());
  const [row] = await db
    .select({ maxSeq: sql<number>`COALESCE(MAX(CAST(SUBSTRING(${orders.trackingCode} FROM 5) AS INTEGER)), 0)` })
    .from(orders)
    .where(sql`${orders.trackingCode} ~ ${`^${year}[0-9]+$`}`);
  const nextSeq = Number(row?.maxSeq ?? 0) + 1;
  return `${year}${String(nextSeq).padStart(4, '0')}`;
}

// Mueve ítems (total o parcial) del pedido origen al destino, clonando la fila completa
// (impuestos/costo/extras/descuento) y prorrateando cuando es cantidad parcial.
async function moveItems(
  db: DbOrTx,
  sourceOrderId: string,
  targetOrderId: string,
  moves: MoveItemInput[],
): Promise<{ movedDiscount: boolean }> {
  let movedDiscount = false;
  for (const mv of moves) {
    const [item] = await db.select().from(orderItems)
      .where(and(eq(orderItems.id, mv.orderItemId), eq(orderItems.orderId, sourceOrderId)));
    if (!item) throw new Error(`El ítem ${mv.orderItemId} no pertenece al pedido`);

    const moveQty = Math.min(Math.max(1, Math.floor(mv.quantity)), item.quantity);
    const full = moveQty >= item.quantity;
    const perUnit = item.quantity > 0 ? toNum(item.totalPrice) / item.quantity : 0;
    const movedTotal = full ? round(toNum(item.totalPrice)) : round(perUnit * moveQty);
    const ratio = item.quantity > 0 ? moveQty / item.quantity : 1;
    const origDisc = toNum(item.discountAmount);
    const movedDisc = full ? round(origDisc) : round(origDisc * ratio);
    const remDisc = round(origDisc - movedDisc);
    if (movedDisc > 0) movedDiscount = true;

    const [newItem] = await db.insert(orderItems).values({
      orderId: targetOrderId,
      splitId: null,
      productId: item.productId,
      salesChannelId: item.salesChannelId,
      productName: item.productName,
      shortName: item.shortName ?? null,
      unitPrice: item.unitPrice,
      quantity: moveQty,
      selectedAlternatives: item.selectedAlternatives,
      packagingFee: item.packagingFee,
      notes: item.notes,
      totalPrice: movedTotal.toFixed(2),
      unitCost: item.unitCost,
      discountAmount: movedDisc.toFixed(2),
      discountScope: movedDisc > 0 ? item.discountScope : null,
      taxSnapshot: prorateTax(item.taxSnapshot as TaxSnap[] | null, ratio) as any,
    }).returning();

    const extras = await db.select().from(orderItemExtras).where(eq(orderItemExtras.orderItemId, item.id));

    if (full) {
      // Reasigna los extras al ítem nuevo y elimina el ítem origen.
      if (extras.length) {
        await db.update(orderItemExtras).set({ orderItemId: newItem.id }).where(eq(orderItemExtras.orderItemId, item.id));
      }
      await db.delete(orderItems).where(eq(orderItems.id, item.id));
    } else {
      // Los extras son POR UNIDAD del producto: cada parte conserva los mismos sabores por unidad
      // (2 Fresa + 1 Vainilla por helado) y el importe cobrado se reparte en proporción.
      for (const ex of extras) {
        const movedExTotal = round(toNum(ex.totalPrice) * ratio);
        await db.insert(orderItemExtras).values({
          orderItemId: newItem.id,
          extraId: ex.extraId,
          qty: ex.qty,
          freeQty: ex.freeQty,
          unitPrice: ex.unitPrice,
          totalPrice: String(movedExTotal),
        });
        await db.update(orderItemExtras)
          .set({ totalPrice: String(round(toNum(ex.totalPrice) - movedExTotal)) })
          .where(eq(orderItemExtras.id, ex.id));
      }
      const remQty = item.quantity - moveQty;
      await db.update(orderItems).set({
        quantity: remQty,
        totalPrice: round(toNum(item.totalPrice) - movedTotal).toFixed(2),
        discountAmount: remDisc.toFixed(2),
        discountScope: remDisc > 0 ? item.discountScope : null,
        taxSnapshot: prorateTax(item.taxSnapshot as TaxSnap[] | null, remQty / item.quantity) as any,
      }).where(eq(orderItems.id, item.id));
    }
  }
  return { movedDiscount };
}

// Ajusta la descarga de stock de un pedido a sus ítems tras moverlos (ver syncOrderDischarge).
// Antes revertía y volvía a crear, pero la segunda parte fallaba con "Ya existe una descarga"
// (orderId único) y el pedido quedaba sin descontar. Best-effort.
async function rebuildDischarge(orderId: string, actor: { userId?: number }) {
  try {
    await syncOrderDischarge(orderId, actor);
  } catch (e) {
    console.error('[order-move] No se pudo rearmar la descarga de', orderId, e);
  }
}

// Turno abierto cuya caja decide si se puede mover (ver moveOrderToTable).
async function resolveMoveSession(
  db: ReturnType<typeof getTenantDb>,
  orderSessionId: number | null,
  userId: number,
  branchId: number,
) {
  if (orderSessionId != null) {
    const [own] = await db.select().from(cashSessions).where(eq(cashSessions.id, orderSessionId));
    if (own?.status === 'open') return own;
  }
  const mine = await getActiveSessionForUserInBranch(userId, branchId).catch(() => null);
  return mine ?? (await getActiveSessionForBranch(branchId));
}

// ── Servicio principal ───────────────────────────────────────────────────────

export async function moveOrderToTable(input: MoveOrderInput) {
  const db = getTenantDb();
  const { orderId, targetTableId, items, userId, ownWaiterId, ip } = input;
  const reqPaxAdults = input.paxAdults == null ? null : Math.floor(Number(input.paxAdults));
  const reqPaxChildren = input.paxChildren == null ? null : Math.floor(Number(input.paxChildren));
  if ((reqPaxAdults != null && (!Number.isFinite(reqPaxAdults) || reqPaxAdults < 0)) || (reqPaxChildren != null && (!Number.isFinite(reqPaxChildren) || reqPaxChildren < 0))) {
    throw new Error('Los comensales deben ser números enteros positivos');
  }

  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) throw new Error(`Pedido ${orderId} no encontrado`);
  if (order.transferredSessionId != null) throw new Error('El pedido está transferido a caja y bloqueado');
  if (!EDITABLE_STATUSES.includes(order.status)) throw new Error(`No se puede mover un pedido en estado '${order.status}'`);
  if (order.paymentStatus === 'paid') throw new Error('El pedido ya está cobrado');
  await assertNoBilling(db, orderId);

  // Activación por caja: la del turno del pedido; si ya cerró, la del turno del usuario en la
  // sucursal o la de cualquier turno abierto de la sucursal (el mozo no tiene turno propio).
  const session = await resolveMoveSession(db, order.cashSessionId, userId, order.branchId);
  if (!session) throw new Error('No hay un turno de caja abierto en la sucursal');
  if (session.registerId != null) {
    const effective = await resolveForRegister(session.registerId);
    if (!effective[ENABLE_TABLE_MOVE]) throw new Error('Mover pedidos entre mesas no está habilitado para esta caja');
  }

  // Mesa destino.
  const [target] = await db.select().from(tables).where(eq(tables.id, targetTableId));
  if (!target) throw new Error('Mesa destino no encontrada');
  if (target.branchId !== order.branchId) throw new Error('La mesa destino es de otra sucursal');
  if (target.statusCode === 'disabled') throw new Error('La mesa destino está inhabilitada');
  if (order.tableId === targetTableId) throw new Error('El pedido ya está en esa mesa');

  const destActive = await getActiveOrderForTable(db, targetTableId, order.branchId);
  if (destActive && destActive.transferredSessionId != null) {
    throw new Error('El pedido de la mesa destino está transferido a caja');
  }
  if (ownWaiterId != null && destActive && destActive.waiterId !== ownWaiterId) {
    throw new Error('La mesa destino la atiende otro mozo');
  }

  const isTotal = !items || items.length === 0;

  // ¿El canal exige pax? Se valida que ninguna mesa con productos quede sin comensales.
  const [channel] = order.salesChannelId != null
    ? await db.select({ requirePax: salesChannels.requirePax }).from(salesChannels).where(eq(salesChannels.id, order.salesChannelId))
    : [];
  const requirePax = !!channel?.requirePax;

  // Todo en una transacción: pedido destino, ítems, totales, comensales y mesas, o nada.
  const { targetOrderId, movedPax } = await db.transaction(async (tx) => {
    let targetOrderId: string;
    let movedPax: { adults: number; children: number } | null = null;

    if (isTotal && !destActive) {
      // TOTAL → mesa LIBRE: reasignar la mesa del mismo pedido (conserva el pedido y sus pax).
      await tx.update(orders).set({ tableId: targetTableId, tableName: target.name, updatedAt: new Date() }).where(eq(orders.id, orderId));
      targetOrderId = orderId;
    } else {
      // Los demás casos mueven ítems. Determinar el pedido destino.
      if (destActive) {
        targetOrderId = destActive.id;
      } else {
        // PARCIAL → mesa LIBRE: crear pedido destino con cabecera clonada del origen.
        targetOrderId = nanoid(12);
        const trackingCode = await genTrackingCode(tx);
        await tx.insert(orders).values({
          id: targetOrderId,
          branchId: order.branchId,
          customerId: order.customerId,
          customerName: order.customerName,
          customerPhone: order.customerPhone,
          customerAddress: order.customerAddress,
          orderFor: order.orderFor,
          deliveryType: 'dine_in',
          deliveryInfo: order.deliveryInfo,
          salesChannelId: order.salesChannelId,
          salesChannelName: order.salesChannelName,
          tableId: target.id,
          tableName: target.name,
          waiterId: order.waiterId,
          cashSessionId: order.cashSessionId,
          subtotal: '0.00',
          deliveryFee: '0.00',
          retentionPercentage: order.retentionPercentage ?? '0.00',
          retentionAmount: '0.00',
          total: '0.00',
          trackingCode,
          status: order.status,
          paymentStatus: 'unpaid',
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }

      // Ítems a mover: los indicados o todos (total → ocupada).
      let moves: MoveItemInput[];
      if (isTotal) {
        const all = await tx.select({ id: orderItems.id, quantity: orderItems.quantity }).from(orderItems).where(and(eq(orderItems.orderId, orderId), isNull(orderItems.deletedAt)));
        moves = all.map((i) => ({ orderItemId: i.id, quantity: i.quantity }));
      } else {
        moves = items!;
      }

      // Regla de unicidad: no fusionar productos con descuento hacia una mesa que ya tiene descuento activo
      if (destActive && toNum(destActive.discountAmount) > 0) {
        const movingIds = moves.map((m) => m.orderItemId);
        const movingRows = movingIds.length
          ? await tx.select({ discountAmount: orderItems.discountAmount }).from(orderItems).where(and(eq(orderItems.orderId, orderId), inArray(orderItems.id, movingIds)))
          : [];
        if (movingRows.some((r) => toNum(r.discountAmount) > 0)) {
          throw new Error('Ambas mesas tienen un descuento activo; quita uno antes de fusionar para mantener un solo descuento por pedido');
        }
      }

      const { movedDiscount } = await moveItems(tx, orderId, targetOrderId, moves);

      // Si se movieron ítems con descuento a un pedido destino sin descuento previo, migrar su metadata
      if (movedDiscount && (!destActive || toNum(destActive.discountAmount) <= 0)) {
        await tx.update(orders).set({
          discountScope: order.discountScope ?? 'item',
          discountReasonId: order.discountReasonId,
          discountMotivo: order.discountMotivo,
          discountMode: order.discountMode,
          discountValue: order.discountValue,
          discountById: order.discountById,
          discountAuthorizedById: order.discountAuthorizedById,
          discountAt: order.discountAt,
          updatedAt: new Date(),
        }).where(eq(orders.id, targetOrderId));
      }

      // Recalcular totales/impuestos y sincronizar descuentos de ambos pedidos.
      await recalcTotals(tx, targetOrderId);
      await recalcTotals(tx, orderId);
      await syncOrderDiscountTotals(tx as never, targetOrderId);
      await syncOrderDiscountTotals(tx as never, orderId);

      // Si el origen quedó sin ítems, se cierra (sin revertir stock: los ítems se movieron).
      const remaining = await tx.select({ id: orderItems.id }).from(orderItems).where(and(eq(orderItems.orderId, orderId), isNull(orderItems.deletedAt))).limit(1);
      const sourceEmpty = remaining.length === 0;
      if (sourceEmpty) {
        await tx.update(orders).set({ status: 'cancelled', updatedAt: new Date() }).where(eq(orders.id, orderId));
      }

      // Comensales: si el origen queda vacío pasan todos al destino. En movimiento parcial,
      // se restan del origen sin dejarlo por debajo de 1 adulto si el canal exige pax (permite
      // corregir errores de comanda en mesas de 1 adulto sin bloquear la operación).
      const srcAdults = order.paxAdults != null && order.paxAdults > 0 ? order.paxAdults : null;
      const srcChildren = order.paxChildren ?? 0;
      let moveAdults: number;
      let moveChildren: number;
      let deductAdults = 0;
      let deductChildren = 0;
      if (sourceEmpty) {
        // El origen se cierra: todos sus comensales pasan al destino.
        moveAdults = srcAdults ?? (reqPaxAdults ?? 0);
        moveChildren = order.paxChildren ?? (reqPaxChildren ?? 0);
      } else {
        moveAdults = reqPaxAdults ?? 0;
        moveChildren = reqPaxChildren ?? 0;
        if (srcAdults != null) {
          deductAdults = requirePax
            ? Math.min(moveAdults, Math.max(0, srcAdults - 1))
            : Math.min(moveAdults, srcAdults);
          deductChildren = Math.min(moveChildren, srcChildren);
        }
      }
      if (requirePax && !destActive && !sourceEmpty && reqPaxAdults != null && moveAdults < 1) {
        throw new Error('Indica al menos un comensal adulto para la mesa destino');
      }

      if (moveAdults > 0 || moveChildren > 0) {
        movedPax = { adults: moveAdults, children: moveChildren };
        const destBase = destActive
          ? { adults: destActive.paxAdults, children: destActive.paxChildren }
          : { adults: null as number | null, children: null as number | null };
        await tx.update(orders).set({
          paxAdults: (destBase.adults ?? 0) + moveAdults || null,
          paxChildren: (destBase.children ?? 0) + moveChildren || null,
          updatedAt: new Date(),
        }).where(eq(orders.id, targetOrderId));
        if (!sourceEmpty && srcAdults != null && (deductAdults > 0 || deductChildren > 0)) {
          await tx.update(orders).set({
            paxAdults: (srcAdults - deductAdults) || null,
            paxChildren: (srcChildren - deductChildren) || null,
            updatedAt: new Date(),
          }).where(eq(orders.id, orderId));
        }
      }
    }

    // Sincronizar estado de mesas.
    await tx.update(tables).set({ statusCode: 'in_kitchen', statusUpdatedAt: new Date(), updatedAt: new Date() }).where(eq(tables.id, targetTableId));
    if (order.tableId != null && order.tableId !== targetTableId) {
      const sourceStillActive = await getActiveOrderForTable(tx, order.tableId, order.branchId);
      if (!sourceStillActive) {
        await tx.update(tables).set({ statusCode: 'available', statusUpdatedAt: new Date(), updatedAt: new Date() }).where(eq(tables.id, order.tableId));
      }
    }

    return { targetOrderId, movedPax };
  });

  // Rearmar descargas de stock para coherencia de costos (best-effort, fuera de la transacción).
  if (targetOrderId !== orderId) {
    await rebuildDischarge(orderId, { userId });
    await rebuildDischarge(targetOrderId, { userId });
  }

  await writeAuditLog({
    tableName: 'orders',
    operation: 'UPDATE',
    recordId: null,
    module: 'Pedidos',
    userId,
    description: `Movimiento de pedido ${orderId} a la mesa ${target.name}${isTotal ? ' (todo)' : ' (parcial)'}`,
    afterData: { sourceOrderId: orderId, targetOrderId, targetTableId, items: items ?? 'all', movedPax },
    ipAddress: ip ?? null,
  });

  return { sourceOrderId: orderId, targetOrderId };
}

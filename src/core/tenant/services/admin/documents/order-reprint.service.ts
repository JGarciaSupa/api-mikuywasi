import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import {
  comandaReprintLogItems,
  comandaReprintLogs,
  kitchenStations,
  orderItemExtras,
  orderItems,
  orders,
  printers,
  productExtraGroups,
  productExtras,
  reasons,
  users,
} from '@/db/tenant/schema';
import { getTenantDb } from '@/utils/tenant-context';
import { resolveEffectiveStations } from '../config-local/kitchen-station.service';
import { writeAuditLog } from '../warehouse/shared/audit.service';
import type { AuditActor } from '../warehouse/types';
import { authorizeVoid } from './void-authorizations.service';

const RETRY_WINDOW_MS = 5 * 60 * 1000;

export class ComandaReprintError extends Error {
  status: 400 | 403 | 404 | 409 | 410;
  constructor(message: string, status: 400 | 403 | 404 | 409 | 410 = 400) {
    super(message);
    this.status = status;
  }
}

const stationKeyOf = (stationId: number | null) => (stationId == null ? 'unassigned' : String(stationId));
const itemStationKeyOf = (orderItemId: number, stationId: number | null) => `${orderItemId}::${stationKeyOf(stationId)}`;

export interface ComandaReprintSelectionInput {
  stationId: number | null;
  itemIds: number[];
  targetPrinterId?: number | null;
}

export interface RequestComandaReprintInput {
  branchId: number;
  scope: 'full' | 'areas' | 'items';
  selections: ComandaReprintSelectionInput[];
  reasonId?: number;
  motivo?: string;
  password?: string;
  authCode?: string;
}

export interface ComandaReprintAreaResultInput {
  stationId: number | null;
  itemIds: number[];
  targetPrinterId: number | null;
  status: 'printed' | 'failed';
  errorMessage?: string | null;
}

export interface RetryComandaReprintInput {
  branchId: number;
  printerOverrides?: Array<{ stationId: number | null; targetPrinterId: number | null }>;
}

/**
 * Carga de solo lectura del pedido, ítems vigentes, estaciones actuales, impresoras activas
 * y modificadores/extras (mismo serializador que `order-dispatch.service.ts`).
 */
async function loadOrderLiveAreas(orderId: string, branchId: number) {
  const db = getTenantDb();

  const [order] = await db
    .select({
      id: orders.id,
      trackingCode: orders.trackingCode,
      branchId: orders.branchId,
      tableName: orders.tableName,
      customerName: orders.customerName,
      deliveryType: orders.deliveryType,
      notes: orders.notes,
      waiterId: orders.waiterId,
      salesChannelName: orders.salesChannelName,
      createdAt: orders.createdAt,
      status: orders.status,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);

  if (!order) {
    throw new ComandaReprintError('Pedido no encontrado', 404);
  }

  let waiterName: string | null = null;
  if (order.waiterId) {
    const [waiter] = await db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, order.waiterId))
      .limit(1);
    if (waiter) waiterName = waiter.name;
  }

  const activeItems = await db
    .select()
    .from(orderItems)
    .where(and(eq(orderItems.orderId, orderId), isNull(orderItems.deletedAt)))
    .orderBy(asc(orderItems.createdAt), asc(orderItems.id));

  const branchStations = await db
    .select({
      id: kitchenStations.id,
      name: kitchenStations.name,
      code: kitchenStations.code,
      printerId: kitchenStations.printerId,
    })
    .from(kitchenStations)
    .where(eq(kitchenStations.branchId, branchId));
  const stationMap = new Map(branchStations.map((s) => [s.id, s]));

  const branchPrinters = await db
    .select()
    .from(printers)
    .where(and(eq(printers.branchId, branchId), eq(printers.isActive, true)));
  const printerMap = new Map(branchPrinters.map((p) => [p.id, p]));
  const defaultPrinter = branchPrinters[0] || null;

  const productIds = [...new Set(activeItems.map((i) => i.productId).filter((id): id is number => id != null))];
  const stationsByProduct = productIds.length > 0
    ? await resolveEffectiveStations(db, productIds, branchId)
    : new Map<number, number[]>();

  const itemIds = activeItems.map((i) => i.id);
  const extrasRows = itemIds.length > 0
    ? await db
        .select({
          orderItemId: orderItemExtras.orderItemId,
          extraName: productExtras.name,
          groupName: productExtraGroups.name,
          qty: orderItemExtras.qty,
        })
        .from(orderItemExtras)
        .leftJoin(productExtras, eq(orderItemExtras.extraId, productExtras.id))
        .leftJoin(productExtraGroups, eq(productExtras.groupId, productExtraGroups.id))
        .where(inArray(orderItemExtras.orderItemId, itemIds))
        .orderBy(orderItemExtras.id)
    : [];

  const groupsByItem = new Map<number, Map<string, string[]>>();
  for (const row of extrasRows) {
    if (!row.extraName) continue;
    const groups = groupsByItem.get(row.orderItemId) ?? new Map<string, string[]>();
    const key = row.groupName?.trim() ?? '';
    const names = groups.get(key) ?? [];
    names.push(`${row.qty > 1 ? row.qty + 'x ' : ''}${row.extraName}`);
    groups.set(key, names);
    groupsByItem.set(row.orderItemId, groups);
  }
  const extrasByItem = new Map<number, string[]>();
  const extraGroupsByItem = new Map<number, { group: string; options: { name: string; qty: number }[] }[]>();
  for (const row of extrasRows) {
    if (!row.extraName) continue;
    const list = extraGroupsByItem.get(row.orderItemId) ?? [];
    const groupName = row.groupName?.trim() ?? '';
    let entry = list.find((g) => g.group === groupName);
    if (!entry) {
      entry = { group: groupName, options: [] };
      list.push(entry);
    }
    entry.options.push({ name: row.extraName, qty: row.qty });
    extraGroupsByItem.set(row.orderItemId, list);
  }
  for (const [orderItemId, groups] of groupsByItem) {
    extrasByItem.set(
      orderItemId,
      [...groups].map(([group, names]) => (group ? `${group}: ${names.join(', ')}` : names.join(', '))),
    );
  }

  // Conteos de reimpresiones confirmadas (solo status = 'printed')
  const logsRows = await db
    .select({
      id: comandaReprintLogs.id,
      status: comandaReprintLogs.status,
    })
    .from(comandaReprintLogs)
    .where(eq(comandaReprintLogs.orderId, orderId));

  const orderReprintCount = logsRows.filter((l) => l.status === 'printed' || l.status === 'partial').length;
  const logIds = logsRows.map((l) => l.id);

  const printedItemRows = logIds.length > 0
    ? await db
        .select({
          orderItemId: comandaReprintLogItems.orderItemId,
          stationId: comandaReprintLogItems.stationId,
        })
        .from(comandaReprintLogItems)
        .where(
          and(
            inArray(comandaReprintLogItems.reprintLogId, logIds),
            eq(comandaReprintLogItems.status, 'printed'),
          ),
        )
    : [];

  const extraReprintsByItemStation = new Map<string, number>();
  for (const r of printedItemRows) {
    const key = itemStationKeyOf(r.orderItemId, r.stationId ?? null);
    extraReprintsByItemStation.set(key, (extraReprintsByItemStation.get(key) ?? 0) + 1);
  }

  type LiveAreaItem = {
    id: number;
    productId: number | null;
    productName: string;
    shortName: string | null;
    quantity: number;
    notes: string | null;
    modifiers: string[];
    extraGroups: { group: string; options: { name: string; qty: number }[] }[];
    alternatives: string[];
    selectedAlternatives: { name: string; extraPrice: number }[];
    createdAt: Date | null;
    sentToKitchen: boolean;
    printedAt: Date | null;
    printCount: number;
  };

  type LiveArea = {
    stationId: number | null;
    stationName: string;
    printer: (typeof branchPrinters)[number] | null;
    items: LiveAreaItem[];
  };

  const areasMap = new Map<string, LiveArea>();

  for (const item of activeItems) {
    const sIds = item.productId ? (stationsByProduct.get(item.productId) ?? []) : [];
    const effectiveStationIds: (number | null)[] = sIds.length > 0 ? sIds : [null];

    const itemExtras = extrasByItem.get(item.id) ?? [];
    const alternativeNames = Array.isArray(item.selectedAlternatives)
      ? item.selectedAlternatives.map((a) => a.name).filter(Boolean)
      : [];

    for (const stationId of effectiveStationIds) {
      const station = stationId != null ? (stationMap.get(stationId) ?? null) : null;
      const effectiveStationId = station?.id ?? null;
      const printer = station?.printerId ? (printerMap.get(station.printerId) ?? null) : defaultPrinter;
      const key = stationKeyOf(effectiveStationId);

      let group = areasMap.get(key);
      if (!group) {
        group = {
          stationId: effectiveStationId,
          stationName: station?.name || 'Cocina General',
          printer,
          items: [],
        };
        areasMap.set(key, group);
      }

      const reprintsForPair = extraReprintsByItemStation.get(itemStationKeyOf(item.id, effectiveStationId)) ?? 0;
      const printCount = (item.sentToKitchen ? 1 : 0) + reprintsForPair;

      group.items.push({
        id: item.id,
        productId: item.productId,
        productName: item.productName,
        shortName: item.shortName ?? null,
        quantity: item.quantity,
        notes: item.notes,
        modifiers: [...itemExtras, ...alternativeNames],
        extraGroups: extraGroupsByItem.get(item.id) ?? [],
        alternatives: alternativeNames,
        selectedAlternatives: item.selectedAlternatives || [],
        createdAt: item.createdAt,
        sentToKitchen: item.sentToKitchen,
        printedAt: item.printedAt,
        printCount,
      });
    }
  }

  return {
    order: { ...order, waiterName, reprintCount: orderReprintCount },
    areas: Array.from(areasMap.values()),
    areasByKey: areasMap,
    printerMap,
    defaultPrinter,
  };
}

function serializePrinter(p: {
  id: number;
  name: string;
  connectionType: string;
  target: string;
  paperColumns: number;
  enableBeep: boolean;
  cutPaper: boolean;
  openDrawer: boolean;
  ticketLayout?: unknown;
} | null) {
  if (!p) return null;
  return {
    id: p.id,
    name: p.name,
    connectionType: p.connectionType as 'network' | 'usb' | 'bluetooth_serial',
    target: p.target,
    paperColumns: p.paperColumns,
    enableBeep: p.enableBeep,
    cutPaper: p.cutPaper,
    openDrawer: false, // Nunca abrir gaveta en comandas de cocina
    ticketLayout: p.ticketLayout ?? {},
  };
}

/** GET /orders/:id/reprint-preview?branchId=X — solo lectura (cero efecto en stock ni KDS). */
export async function getComandaReprintPreview(orderId: string, branchId: number) {
  const { order, areas } = await loadOrderLiveAreas(orderId, branchId);
  return {
    order: {
      id: order.id,
      trackingCode: order.trackingCode,
      branchId: order.branchId,
      tableName: order.tableName,
      customerName: order.customerName,
      deliveryType: order.deliveryType,
      notes: order.notes,
      waiterName: order.waiterName,
      salesChannelName: order.salesChannelName,
      createdAt: order.createdAt?.toISOString() ?? new Date().toISOString(),
      status: order.status,
      reprintCount: order.reprintCount,
    },
    areas: areas.map((a) => ({
      stationId: a.stationId,
      stationName: a.stationName,
      printer: serializePrinter(a.printer),
      items: a.items.map((it) => ({
        id: it.id,
        productId: it.productId,
        productName: it.productName,
        shortName: it.shortName,
        quantity: it.quantity,
        notes: it.notes,
        modifiers: it.modifiers,
        extraGroups: it.extraGroups,
        alternatives: it.alternatives,
        selectedAlternatives: it.selectedAlternatives,
        createdAt: it.createdAt?.toISOString() ?? new Date().toISOString(),
        sentToKitchen: it.sentToKitchen,
        printedAt: it.printedAt?.toISOString() ?? null,
        printCount: it.printCount,
      })),
    })),
  };
}

/**
 * POST /orders/:id/reprint-comanda
 * Valida pedido abierto, motivo y autorización (siempre obligatoria salvo permiso bypass),
 * registra auditoría en estado `pending` y devuelve el payload por estación para imprimir.
 * NO modifica stock, kardex, totales, splits ni KDS.
 */
export async function requestComandaReprint(
  orderId: string,
  input: RequestComandaReprintInput,
  actor: AuditActor & { hasBypassPermission: boolean },
) {
  const db = getTenantDb();
  const live = await loadOrderLiveAreas(orderId, input.branchId);

  if (live.order.status === 'completed' || live.order.status === 'cancelled') {
    throw new ComandaReprintError(
      'Solo se permite reimprimir comandas de pedidos abiertos (no completados ni anulados).',
      409,
    );
  }

  // Resolver motivo (catálogo o libre)
  let resolvedMotivo = input.motivo?.trim().slice(0, 200) || '';
  let resolvedReasonId: number | null = null;
  if (input.reasonId != null) {
    const [reasonRow] = await db
      .select({ id: reasons.id, description: reasons.description, branchId: reasons.branchId, type: reasons.type })
      .from(reasons)
      .where(eq(reasons.id, input.reasonId))
      .limit(1);
    if (!reasonRow || reasonRow.type !== 'comanda_reprint') {
      throw new ComandaReprintError('Motivo de reimpresión no válido', 400);
    }
    resolvedReasonId = reasonRow.id;
    resolvedMotivo = reasonRow.description;
  }
  if (!resolvedMotivo) {
    throw new ComandaReprintError('El motivo de la reimpresión es obligatorio', 400);
  }

  // Construir y validar áreas seleccionadas antes de consumir autorización
  const dispatchAreas: Array<{
    stationId: number | null;
    stationName: string;
    configuredPrinterId: number | null;
    printer: ReturnType<typeof serializePrinter>;
    redirectedPrinterName: string | null;
    items: Array<{
      id: number;
      productId: number | null;
      productName: string;
      shortName: string | null;
      quantity: number;
      notes: string | null;
      modifiers: string[];
      extraGroups: { group: string; options: { name: string; qty: number }[] }[];
      alternatives: string[];
      selectedAlternatives: { name: string; extraPrice: number }[];
    }>;
  }> = [];

  for (const sel of input.selections) {
    const sKey = stationKeyOf(sel.stationId ?? null);
    const area = live.areasByKey.get(sKey);
    if (!area) continue;

    const wantedIds = new Set(sel.itemIds);
    const chosenItems = area.items.filter((it) => wantedIds.has(it.id));
    if (chosenItems.length === 0) continue;

    let targetPrinter = area.printer;
    let redirectedPrinterName: string | null = null;
    if (sel.targetPrinterId != null) {
      const overridePrinter = live.printerMap.get(sel.targetPrinterId);
      if (!overridePrinter) {
        throw new ComandaReprintError('La impresora destino seleccionada no existe o está inactiva', 400);
      }
      targetPrinter = overridePrinter;
      if (!area.printer || overridePrinter.id !== area.printer.id) {
        redirectedPrinterName = overridePrinter.name;
      }
    }

    dispatchAreas.push({
      stationId: area.stationId,
      stationName: area.stationName,
      configuredPrinterId: area.printer?.id ?? null,
      printer: serializePrinter(targetPrinter),
      redirectedPrinterName,
      items: chosenItems.map((it) => ({
        id: it.id,
        productId: it.productId,
        productName: it.productName,
        shortName: it.shortName,
        quantity: it.quantity,
        notes: it.notes,
        modifiers: it.modifiers,
        extraGroups: it.extraGroups,
        alternatives: it.alternatives,
        selectedAlternatives: it.selectedAlternatives,
      })),
    });
  }

  if (dispatchAreas.length === 0) {
    throw new ComandaReprintError('Selecciona al menos un ítem vigente para reimprimir', 400);
  }

  // Autorización (siempre obligatoria salvo permiso bypass explícito)
  let authorizedById: number | null = null;
  let authMethod: 'password' | 'whatsapp_code' | 'bypass' = 'password';

  if (actor.hasBypassPermission && !input.password?.trim() && !input.authCode?.trim()) {
    authorizedById = actor.userId ?? null;
    authMethod = 'bypass';
  } else {
    const isCodeShape = !!(input.authCode && /^\d{6}$/.test(input.authCode.trim()));
    const approverId = await authorizeVoid(
      { type: 'comanda_reprint', orderId },
      { password: input.password, authCode: input.authCode },
      actor.userId,
      true,
    );
    if (!approverId) {
      throw new ComandaReprintError(
        'Contraseña de autorización inválida o código vencido o ya usado. Si el código venció, solicita uno nuevo.',
        403,
      );
    }
    authorizedById = approverId;
    authMethod = isCodeShape ? 'whatsapp_code' : 'password';
  }

  const [approver] = authorizedById
    ? await db.select({ name: users.name }).from(users).where(eq(users.id, authorizedById)).limit(1)
    : [];

  const now = new Date();
  const retryExpiresAt = new Date(now.getTime() + RETRY_WINDOW_MS);
  const reprintNumber = live.order.reprintCount + 1;

  const [logRow] = await db
    .insert(comandaReprintLogs)
    .values({
      orderId,
      branchId: input.branchId,
      reprintNumber,
      scope: input.scope,
      requestedById: actor.userId ?? null,
      authorizedById,
      authMethod,
      reasonId: resolvedReasonId,
      motivo: resolvedMotivo,
      status: 'pending',
      retryExpiresAt,
    })
    .returning({ id: comandaReprintLogs.id });

  const itemLogValues = dispatchAreas.flatMap((area) =>
    area.items.map((it) => ({
      reprintLogId: logRow.id,
      orderItemId: it.id,
      stationId: area.stationId,
      stationNameSnapshot: area.stationName,
      productNameSnapshot: it.productName,
      configuredPrinterId: area.configuredPrinterId,
      targetPrinterId: area.printer?.id ?? null,
      quantitySnapshot: it.quantity,
      status: 'pending' as const,
    })),
  );

  if (itemLogValues.length > 0) {
    await db.insert(comandaReprintLogItems).values(itemLogValues);
  }

  await writeAuditLog({
    tableName: 'comanda_reprint_logs',
    operation: 'INSERT',
    recordId: logRow.id,
    afterData: {
      orderId,
      reprintNumber,
      scope: input.scope,
      areas: dispatchAreas.map((a) => ({
        stationId: a.stationId,
        stationName: a.stationName,
        printerId: a.printer?.id ?? null,
        itemIds: a.items.map((i) => i.id),
      })),
      authorizedById,
      authMethod,
      motivo: resolvedMotivo,
    },
    userId: actor.userId ?? null,
    userName: actor.userName ?? null,
    module: 'pedidos',
    description: `Reimpresión de comanda #${reprintNumber} del pedido ${live.order.trackingCode ?? orderId} autorizada por ${approver?.name ?? 'supervisor'} (${resolvedMotivo})`,
  });

  return {
    reprintLogId: logRow.id,
    reprintNumber,
    reprintedAt: now.toISOString(),
    retryExpiresAt: retryExpiresAt.toISOString(),
    authorizedByName: approver?.name ?? null,
    motivo: resolvedMotivo,
    order: {
      id: live.order.id,
      trackingCode: live.order.trackingCode,
      branchId: live.order.branchId,
      tableName: live.order.tableName,
      customerName: live.order.customerName,
      deliveryType: live.order.deliveryType,
      notes: live.order.notes,
      waiterName: live.order.waiterName,
      salesChannelName: live.order.salesChannelName,
      createdAt: live.order.createdAt?.toISOString() ?? now.toISOString(),
      status: live.order.status,
    },
    areas: dispatchAreas,
  };
}

/**
 * POST /orders/:id/reprint-comanda/:logId/result
 * Actualiza el estado físico de cada estación. Solo las exitosas suman al contador.
 * Si un ítem estaba con sentToKitchen=false y se imprimió bien, lo marca true sin alterar stock ni KDS.
 */
export async function reportComandaReprintResult(
  orderId: string,
  logId: number,
  results: ComandaReprintAreaResultInput[],
) {
  const db = getTenantDb();

  const [logRow] = await db
    .select()
    .from(comandaReprintLogs)
    .where(and(eq(comandaReprintLogs.id, logId), eq(comandaReprintLogs.orderId, orderId)))
    .limit(1);

  if (!logRow) {
    throw new ComandaReprintError('Registro de reimpresión no encontrado', 404);
  }

  const now = new Date();
  const newlyPrintedItemIds = new Set<number>();

  for (const res of results) {
    if (!res.itemIds || res.itemIds.length === 0) continue;
    const stationCond =
      res.stationId == null
        ? isNull(comandaReprintLogItems.stationId)
        : eq(comandaReprintLogItems.stationId, res.stationId);

    await db
      .update(comandaReprintLogItems)
      .set({
        status: res.status,
        targetPrinterId: res.targetPrinterId ?? undefined,
        errorMessage: res.status === 'failed' ? (res.errorMessage?.slice(0, 500) ?? 'Error de impresión') : null,
        printedAt: res.status === 'printed' ? now : null,
      })
      .where(
        and(
          eq(comandaReprintLogItems.reprintLogId, logId),
          stationCond,
          inArray(comandaReprintLogItems.orderItemId, res.itemIds),
        ),
      );

    if (res.status === 'printed') {
      res.itemIds.forEach((id) => newlyPrintedItemIds.add(id));
    }
  }

  // Si algún ítem impreso tenía sentToKitchen=false, marcarlo como enviado sin tocar stock ni KDS
  if (newlyPrintedItemIds.size > 0) {
    await db
      .update(orderItems)
      .set({
        sentToKitchen: true,
        printedAt: now,
      })
      .where(
        and(
          eq(orderItems.orderId, orderId),
          eq(orderItems.sentToKitchen, false),
          inArray(orderItems.id, [...newlyPrintedItemIds]),
        ),
      );
  }

  // Recalcular estado global del log
  const allItems = await db
    .select({ status: comandaReprintLogItems.status })
    .from(comandaReprintLogItems)
    .where(eq(comandaReprintLogItems.reprintLogId, logId));

  const printedCount = allItems.filter((i) => i.status === 'printed').length;
  const failedCount = allItems.filter((i) => i.status === 'failed').length;
  const pendingCount = allItems.filter((i) => i.status === 'pending').length;

  let nextStatus: 'pending' | 'printed' | 'partial' | 'failed' = 'pending';
  if (pendingCount === 0) {
    if (failedCount === 0 && printedCount > 0) nextStatus = 'printed';
    else if (printedCount === 0) nextStatus = 'failed';
    else nextStatus = 'partial';
  } else if (printedCount > 0) {
    nextStatus = 'partial';
  }

  await db
    .update(comandaReprintLogs)
    .set({
      status: nextStatus,
      completedAt: nextStatus === 'printed' ? now : logRow.completedAt,
    })
    .where(eq(comandaReprintLogs.id, logId));

  return { status: nextStatus, printedCount, failedCount };
}

/**
 * POST /orders/:id/reprint-comanda/:logId/retry
 * Reintenta únicamente las estaciones/ítems que quedaron en `failed` dentro de la ventana de gracia
 * sin exigir una segunda contraseña de supervisor.
 */
export async function retryComandaReprint(
  orderId: string,
  logId: number,
  input: RetryComandaReprintInput,
) {
  const db = getTenantDb();

  const [logRow] = await db
    .select()
    .from(comandaReprintLogs)
    .where(and(eq(comandaReprintLogs.id, logId), eq(comandaReprintLogs.orderId, orderId)))
    .limit(1);

  if (!logRow) {
    throw new ComandaReprintError('Registro de reimpresión no encontrado', 404);
  }

  if (logRow.status === 'printed') {
    throw new ComandaReprintError('Todas las estaciones de esta reimpresión ya fueron impresas', 409);
  }

  if (logRow.retryExpiresAt && logRow.retryExpiresAt.getTime() < Date.now()) {
    throw new ComandaReprintError(
      'La ventana de reintento venció. Solicita una nueva autorización para reimprimir.',
      410,
    );
  }

  const failedRows = await db
    .select()
    .from(comandaReprintLogItems)
    .where(
      and(
        eq(comandaReprintLogItems.reprintLogId, logId),
        eq(comandaReprintLogItems.status, 'failed'),
      ),
    );

  if (failedRows.length === 0) {
    throw new ComandaReprintError('No hay estaciones fallidas pendientes por reintentar', 409);
  }

  const live = await loadOrderLiveAreas(orderId, input.branchId);
  if (live.order.status === 'completed' || live.order.status === 'cancelled') {
    throw new ComandaReprintError('El pedido ya fue cerrado o anulado', 409);
  }

  const overrideMap = new Map<string, number | null>();
  for (const ov of input.printerOverrides ?? []) {
    overrideMap.set(stationKeyOf(ov.stationId ?? null), ov.targetPrinterId ?? null);
  }

  // Agrupar los ítems fallidos por estación
  const failedByStation = new Map<string, { stationId: number | null; itemIds: Set<number>; prevTargetPrinterId: number | null }>();
  for (const r of failedRows) {
    const key = stationKeyOf(r.stationId ?? null);
    let entry = failedByStation.get(key);
    if (!entry) {
      entry = { stationId: r.stationId ?? null, itemIds: new Set(), prevTargetPrinterId: r.targetPrinterId ?? null };
      failedByStation.set(key, entry);
    }
    entry.itemIds.add(r.orderItemId);
  }

  const dispatchAreas: Array<{
    stationId: number | null;
    stationName: string;
    configuredPrinterId: number | null;
    printer: ReturnType<typeof serializePrinter>;
    redirectedPrinterName: string | null;
    items: Array<{
      id: number;
      productId: number | null;
      productName: string;
      shortName: string | null;
      quantity: number;
      notes: string | null;
      modifiers: string[];
      extraGroups: { group: string; options: { name: string; qty: number }[] }[];
      alternatives: string[];
      selectedAlternatives: { name: string; extraPrice: number }[];
    }>;
  }> = [];

  for (const [sKey, entry] of failedByStation) {
    const liveArea = live.areasByKey.get(sKey);
    if (!liveArea) continue;

    const chosenItems = liveArea.items.filter((it) => entry.itemIds.has(it.id));
    if (chosenItems.length === 0) continue;

    const requestedPrinterId = overrideMap.has(sKey) ? overrideMap.get(sKey) : entry.prevTargetPrinterId;
    let targetPrinter = liveArea.printer;
    let redirectedPrinterName: string | null = null;
    if (requestedPrinterId != null) {
      const found = live.printerMap.get(requestedPrinterId);
      if (!found) {
        throw new ComandaReprintError('La impresora destino seleccionada para el reintento no existe o está inactiva', 400);
      }
      targetPrinter = found;
      if (!liveArea.printer || found.id !== liveArea.printer.id) {
        redirectedPrinterName = found.name;
      }
    }

    // Marcar estos ítems de nuevo como pending con la impresora elegida
    const stationCond =
      entry.stationId == null
        ? isNull(comandaReprintLogItems.stationId)
        : eq(comandaReprintLogItems.stationId, entry.stationId);

    await db
      .update(comandaReprintLogItems)
      .set({
        status: 'pending',
        targetPrinterId: targetPrinter?.id ?? null,
        errorMessage: null,
      })
      .where(
        and(
          eq(comandaReprintLogItems.reprintLogId, logId),
          stationCond,
          inArray(comandaReprintLogItems.orderItemId, chosenItems.map((i) => i.id)),
        ),
      );

    dispatchAreas.push({
      stationId: liveArea.stationId,
      stationName: liveArea.stationName,
      configuredPrinterId: liveArea.printer?.id ?? null,
      printer: serializePrinter(targetPrinter),
      redirectedPrinterName,
      items: chosenItems.map((it) => ({
        id: it.id,
        productId: it.productId,
        productName: it.productName,
        shortName: it.shortName,
        quantity: it.quantity,
        notes: it.notes,
        modifiers: it.modifiers,
        extraGroups: it.extraGroups,
        alternatives: it.alternatives,
        selectedAlternatives: it.selectedAlternatives,
      })),
    });
  }

  const [approver] = logRow.authorizedById
    ? await db.select({ name: users.name }).from(users).where(eq(users.id, logRow.authorizedById)).limit(1)
    : [];

  const now = new Date();
  return {
    reprintLogId: logRow.id,
    reprintNumber: logRow.reprintNumber,
    reprintedAt: now.toISOString(),
    retryExpiresAt: logRow.retryExpiresAt?.toISOString() ?? null,
    authorizedByName: approver?.name ?? null,
    motivo: logRow.motivo,
    order: {
      id: live.order.id,
      trackingCode: live.order.trackingCode,
      branchId: live.order.branchId,
      tableName: live.order.tableName,
      customerName: live.order.customerName,
      deliveryType: live.order.deliveryType,
      notes: live.order.notes,
      waiterName: live.order.waiterName,
      salesChannelName: live.order.salesChannelName,
      createdAt: live.order.createdAt?.toISOString() ?? now.toISOString(),
      status: live.order.status,
    },
    areas: dispatchAreas,
  };
}

/** GET /orders/:id/reprint-comanda/logs — historial de auditoría de reimpresiones del pedido. */
export async function getComandaReprintLogs(orderId: string) {
  const db = getTenantDb();

  const logs = await db
    .select()
    .from(comandaReprintLogs)
    .where(eq(comandaReprintLogs.orderId, orderId))
    .orderBy(desc(comandaReprintLogs.createdAt), desc(comandaReprintLogs.id));

  if (logs.length === 0) return [];

  const logIds = logs.map((l) => l.id);
  const itemRows = await db
    .select()
    .from(comandaReprintLogItems)
    .where(inArray(comandaReprintLogItems.reprintLogId, logIds))
    .orderBy(asc(comandaReprintLogItems.id));

  const userIds = [
    ...new Set(
      logs.flatMap((l) => [l.requestedById, l.authorizedById]).filter((id): id is number => id != null),
    ),
  ];
  const userRows = userIds.length > 0
    ? await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds))
    : [];
  const userMap = new Map(userRows.map((u) => [u.id, u.name]));

  const printerIds = [
    ...new Set(
      itemRows
        .flatMap((i) => [i.configuredPrinterId, i.targetPrinterId])
        .filter((id): id is number => id != null),
    ),
  ];
  const printerRows = printerIds.length > 0
    ? await db.select({ id: printers.id, name: printers.name }).from(printers).where(inArray(printers.id, printerIds))
    : [];
  const printerMap = new Map(printerRows.map((p) => [p.id, p.name]));

  const itemsByLog = new Map<number, typeof itemRows>();
  for (const row of itemRows) {
    const list = itemsByLog.get(row.reprintLogId) ?? [];
    list.push(row);
    itemsByLog.set(row.reprintLogId, list);
  }

  return logs.map((log) => ({
    id: log.id,
    orderId: log.orderId,
    reprintNumber: log.reprintNumber,
    scope: log.scope,
    status: log.status,
    requestedByName: log.requestedById ? (userMap.get(log.requestedById) ?? null) : null,
    authorizedByName: log.authorizedById ? (userMap.get(log.authorizedById) ?? null) : null,
    authMethod: log.authMethod,
    motivo: log.motivo,
    createdAt: log.createdAt.toISOString(),
    completedAt: log.completedAt?.toISOString() ?? null,
    items: (itemsByLog.get(log.id) ?? []).map((it) => ({
      id: it.id,
      orderItemId: it.orderItemId,
      productName: it.productNameSnapshot ?? null,
      stationId: it.stationId ?? null,
      stationName: it.stationNameSnapshot,
      configuredPrinterName: it.configuredPrinterId ? (printerMap.get(it.configuredPrinterId) ?? null) : null,
      targetPrinterName: it.targetPrinterId ? (printerMap.get(it.targetPrinterId) ?? null) : null,
      quantitySnapshot: it.quantitySnapshot,
      status: it.status,
      errorMessage: it.errorMessage ?? null,
      printedAt: it.printedAt?.toISOString() ?? null,
    })),
  }));
}

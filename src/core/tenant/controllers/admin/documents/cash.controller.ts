import type { Context } from 'hono';
import * as cash from '../../../services/admin/documents/cash.service';
import { getAuditActor, jsonError } from '@/utils/helpers';
import { hasPermission, hasPermissionLive, getCurrentUserId } from '@/utils/permissions';
import { PlanLimitError } from '../../../services/shared/plan-limits.service';
import { parseGeo } from '@/utils/geo';
import { TerminalRequiredError } from '../../../services/admin/documents/cash-terminals.service';
import { sendCloseReportEmail } from '../../../services/admin/documents/cash-report-email.service';
import { MailError } from '@/utils/mailer';

// Retira los campos contables sensibles de una sesión para usuarios sin caja.ver_contabilidad.
function stripAccountingFields<T extends Record<string, unknown>>(session: T) {
  const { totalIncome, totalExpense, expectedBalance, openingBalance, closingBalance, difference, movements, totalsByMethod, totalTips, cashTips, ...safe } = session as any;
  return safe;
}

// ─── Registers CRUD ──────────────────────────────────────────────────────────

export const listCashRegisters = async (c: Context) => {
  try {
    const branchId = c.req.query('branchId') ? parseInt(c.req.query('branchId')!) : undefined;
    const canSeeAccounting = (await hasPermissionLive(c, 'caja.ver_contabilidad'));
    const canSeeAllSessions = (await hasPermissionLive(c, 'caja.ver_todos_turnos'));
    const currentUserId = getCurrentUserId(c);
    const registers = await cash.listCashRegisters(branchId);
    const data = registers.map((reg) => {
      // Los campos contables sensibles (saldos, ingresos, egresos) solo los ve quien tiene
      // permiso de contabilidad (o en su propio turno si es el cajero asignado).
      // Las sesiones abiertas permanecen visibles como metadatos seguros (status, openedBy, code)
      // para que mozos y otros cajeros sepan qué cajas están operativas en la sucursal.
      const sessions = reg.openSessions.map((s) => {
        const canSeeThisSessionAccounting = canSeeAccounting && (canSeeAllSessions || s.userId === currentUserId
          || s.participants.some((p) => p.userId === currentUserId));
        return canSeeThisSessionAccounting ? s : stripAccountingFields(s);
      });
      return { ...reg, openSessions: sessions };
    });
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al listar cajas');
  }
};

export const createCashRegister = async (c: Context) => {
  try {
    const body = await c.req.json();
    if (!body.branchId || !body.name?.trim()) {
      return c.json({ success: false, message: 'Sucursal y nombre son requeridos' }, 400);
    }
    await cash.assertCanCreateCashRegister();
    const actor = getAuditActor(c);
    const data = await cash.createCashRegister({
      branchId: parseInt(body.branchId),
      name: body.name.trim(),
      userId: actor.userId ?? null, // dueño = usuario que crea la caja (automático)
      exchangeRate: body.exchangeRate !== undefined ? parseFloat(body.exchangeRate) : undefined,
    });
    return c.json({ success: true, message: 'Caja creada', data }, 201);
  } catch (e) {
    if (e instanceof PlanLimitError) return c.json({ success: false, message: e.message }, 400);
    return jsonError(c, e, 'Error al crear caja');
  }
};

export const updateCashRegister = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id') || '0');
    const body = await c.req.json();
    const data = await cash.updateCashRegister(id, {
      name: body.name?.trim(),
      isActive: body.isActive !== undefined ? !!body.isActive : undefined,
      exchangeRate: body.exchangeRate !== undefined ? parseFloat(body.exchangeRate) : undefined,
      reportPrinterId: body.reportPrinterId === undefined ? undefined
        : body.reportPrinterId === null || body.reportPrinterId === '' ? null : Number(body.reportPrinterId),
      reportEmails: body.reportEmails,
    });
    return c.json({ success: true, message: 'Caja actualizada', data });
  } catch (e) {
    return jsonError(c, e, 'Error al actualizar caja');
  }
};

export const closeCashRegister = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id') || '0');
    const data = await cash.closeCashRegister(id, getAuditActor(c));
    return c.json({ success: true, message: 'Caja cerrada', data });
  } catch (e) {
    return jsonError(c, e, 'Error al cerrar caja');
  }
};

// ─── Sessions ───────────────────────────────────────────────────────────────

export const listCashSessions = async (c: Context) => {
  try {
    const registerId = c.req.query('registerId') ? parseInt(c.req.query('registerId')!) : undefined;
    const canSeeAccounting = (await hasPermissionLive(c, 'caja.ver_contabilidad'));
    const canSeeAllSessions = (await hasPermissionLive(c, 'caja.ver_todos_turnos'));
    const currentUserId = getCurrentUserId(c);
    const sessions = await cash.listCashSessions({
      registerId,
      status: c.req.query('status'),
      from: c.req.query('from'),
      to: c.req.query('to'),
      userId: canSeeAllSessions ? undefined : currentUserId,
    });
    const data = canSeeAccounting ? sessions : sessions.map(stripAccountingFields);
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al listar sesiones de caja');
  }
};

export const getCurrentSession = async (c: Context) => {
  try {
    const registerId = c.req.query('registerId') ? parseInt(c.req.query('registerId')!) : undefined;
    const data = await cash.getCurrentCashSession(registerId);
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al obtener sesión actual');
  }
};

export const getMyCashSession = async (c: Context) => {
  try {
    const { userId } = c.get('jwtPayload') ?? {};
    const data = await cash.getActiveSessionForUser(userId);
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al obtener mi caja activa');
  }
};

// Turnos abiertos en los que participa el usuario (selector "Vendiendo en" del POS).
// Solo datos del turno y su caja; los importes requieren caja.ver_contabilidad.
export const getMyOpenCashSessions = async (c: Context) => {
  try {
    const { userId } = c.get('jwtPayload') ?? {};
    const sessions = await cash.getOpenSessionsWithRegisterForUser(userId);
    const canSeeAccounting = (await hasPermissionLive(c, 'caja.ver_contabilidad'));
    const data = canSeeAccounting ? sessions : sessions.map((s) => stripAccountingFields(s));
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al obtener mis turnos abiertos');
  }
};

export const getCashSessionById = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id') || '0');
    const session = await cash.getCashSessionById(id);
    if (!session) return c.json({ success: false, message: 'Sesión no encontrada' }, 404);
    const canSeeAllSessions = (await hasPermissionLive(c, 'caja.ver_todos_turnos'));
    const currentUserId = getCurrentUserId(c);
    if (!canSeeAllSessions && session.userId !== currentUserId && !(await cash.isSessionParticipant(id, currentUserId))) {
      return c.json({ success: false, message: 'No tienes acceso a esta sesión' }, 403);
    }
    const canSeeAccounting = (await hasPermissionLive(c, 'caja.ver_contabilidad'));
    const data = canSeeAccounting ? session : stripAccountingFields(session);
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al obtener sesión');
  }
};

export const openCashSession = async (c: Context) => {
  try {
    const body = await c.req.json();
    if (!body.registerId) {
      return c.json({ success: false, message: 'Caja (registerId) es requerida' }, 400);
    }
    const canSetRate = hasPermission(c, 'caja.configurar_tipo_cambio');
    const data = await cash.openCashSession(
      {
        registerId: parseInt(body.registerId),
        openingBalance: parseFloat(body.openingBalance) || 0,
        openingBalanceForeign: parseFloat(body.openingBalanceForeign) || 0,
        // El servicio decide si es obligatorio (sede con moneda extranjera) o si solo
        // se respeta cuando el usuario tiene caja.configurar_tipo_cambio.
        exchangeRate: body.exchangeRate ? parseFloat(body.exchangeRate) : undefined,
        sellExchangeRate: body.sellExchangeRate ? parseFloat(body.sellExchangeRate) : undefined,
        hotelExchangeRate: body.hotelExchangeRate ? parseFloat(body.hotelExchangeRate) : undefined,
        officialExchangeRate: body.officialExchangeRate ? parseFloat(body.officialExchangeRate) : undefined,
        baseCurrency: body.baseCurrency,
        foreignCurrency: body.foreignCurrency,
        allowCustomRate: canSetRate,
        userId: body.userId !== undefined && body.userId !== null ? parseInt(body.userId) : undefined,
        notes: body.notes,
        geo: parseGeo(body.geo),
        terminalToken: c.req.header('X-Cash-Terminal') ?? null,
        canOperateAnyRegister: hasPermission(c, 'caja.gestionar_cajas'),
      },
      getAuditActor(c)
    );
    // El service ya escribe su propio registro (con ubicación) en audit_log
    c.set('auditLogged', true);
    if ('joined' in data) {
      return c.json({ success: true, message: `Continúas el turno compartido ${data.code}`, data }, 200);
    }
    return c.json({ success: true, message: 'Sesión de caja abierta', data }, 201);
  } catch (e) {
    if (e instanceof cash.LocationRequiredError) {
      return c.json({ success: false, message: e.message, requiresLocation: true }, 422);
    }
    if (e instanceof TerminalRequiredError) {
      return c.json({ success: false, message: e.message, requiresTerminal: true }, 403);
    }
    return jsonError(c, e, 'Error al abrir sesión');
  }
};

// POST /cash/sessions/:id/close/verify-authorization — valida la contraseña o el código de
// autorización del cierre con pedidos abiertos, sin consumirlo (antes de imprimir el arqueo)
export const verifyCloseAuthorization = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id') || '0');
    const body = await c.req.json();
    const data = await cash.verifyCloseAuthorization(id, {
      password: typeof body.password === 'string' ? body.password : undefined,
      authCode: typeof body.authCode === 'string' ? body.authCode : undefined,
    });
    return c.json({ success: true, message: 'Autorización válida', data });
  } catch (e) {
    if (e instanceof cash.OpenOrdersOnCloseError) {
      return c.json({ success: false, message: e.message, requiresAuthorization: true }, 403);
    }
    const msg = e instanceof Error ? e.message : '';
    if (msg === 'Sesión no encontrada') return c.json({ success: false, message: msg }, 404);
    if (msg === 'La sesión ya está cerrada') return c.json({ success: false, message: msg }, 409);
    return jsonError(c, e, 'Error al validar la autorización');
  }
};

// GET /cash/sessions/:id/close-count — modo del cierre (a ciegas / declarado) y medios de pago a
// contar; en modo declarado incluye los montos registrados aunque no se tenga caja.ver_contabilidad.
export const getCloseCountSummary = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id') || '0');
    const session = await cash.getCashSessionById(id);
    if (!session) return c.json({ success: false, message: 'Sesión no encontrada' }, 404);
    const currentUserId = getCurrentUserId(c);
    if (!(await hasPermissionLive(c, 'caja.ver_todos_turnos')) && session.userId !== currentUserId && !(await cash.isSessionParticipant(id, currentUserId))) {
      return c.json({ success: false, message: 'No tienes acceso a esta sesión' }, 403);
    }
    const data = await cash.getCloseCountSummary(id);
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al obtener el conteo del cierre');
  }
};

export const closeCashSession = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id') || '0');
    const body = await c.req.json();
    const data = await cash.closeCashSession(
      id,
      {
        closingBalance: parseFloat(body.closingBalance) || 0,
        notes: body.notes,
        password: body.password,
        authCode: typeof body.authCode === 'string' ? body.authCode : undefined,
        counted: Array.isArray(body.counted)
          ? body.counted.map((x: { method?: unknown; amount?: unknown }) => ({ method: String(x?.method ?? ''), amount: Number(x?.amount) }))
          : undefined,
        denominations: Array.isArray(body.denominations) ? body.denominations : undefined,
        geo: parseGeo(body.geo),
        terminalToken: c.req.header('X-Cash-Terminal') ?? null,
        canOperateAnyRegister: hasPermission(c, 'caja.gestionar_cajas'),
      },
      getAuditActor(c)
    );
    // El service ya escribe su propio registro en audit_log
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Sesión de caja cerrada', data });
  } catch (e) {
    if (e instanceof cash.LocationRequiredError) {
      return c.json({ success: false, message: e.message, requiresLocation: true }, 422);
    }
    if (e instanceof TerminalRequiredError) {
      return c.json({ success: false, message: e.message, requiresTerminal: true }, 403);
    }
    if (e instanceof cash.OpenOrdersOnCloseError) {
      return c.json({ success: false, message: e.message, requiresAuthorization: true, openOrders: e.openOrders }, 409);
    }
    return jsonError(c, e, 'Error al cerrar sesión');
  }
};

export const refundOrder = async (c: Context) => {
  try {
    const body = await c.req.json();
    if (!body.orderId) return c.json({ success: false, message: 'orderId es requerido' }, 400);
    const data = await cash.refundOrder(
      body.orderId,
      { amount: parseFloat(body.amount) || 0, reason: body.reason },
      getAuditActor(c),
    );
    return c.json({ success: true, message: 'Devolución registrada', data }, 201);
  } catch (e) {
    return jsonError(c, e, 'Error al registrar la devolución');
  }
};

export const addCashMovement = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id') || '0');
    const body = await c.req.json();
    const data = await cash.addCashMovement(
      id,
      {
        movementType: body.movementType,
        concept: body.concept,
        amount: parseFloat(body.amount) || 0,
        paymentMethod: body.paymentMethod,
        orderId: body.orderId,
        reference: body.reference,
        reasonId: body.reasonId != null && body.reasonId !== '' ? Number(body.reasonId) : undefined,
        beneficiaryName: typeof body.beneficiaryName === 'string' ? body.beneficiaryName : undefined,
        beneficiaryDoc: typeof body.beneficiaryDoc === 'string' ? body.beneficiaryDoc : undefined,
        supportingDocType: typeof body.supportingDocType === 'string' ? body.supportingDocType : undefined,
        supportingDocNumber: typeof body.supportingDocNumber === 'string' ? body.supportingDocNumber : undefined,
        originalCurrency: typeof body.originalCurrency === 'string' ? body.originalCurrency : undefined,
        originalAmount: body.originalAmount != null && body.originalAmount !== '' ? parseFloat(body.originalAmount) : undefined,
        appliedExchangeRate: body.appliedExchangeRate != null && body.appliedExchangeRate !== '' ? parseFloat(body.appliedExchangeRate) : undefined,
      },
      getAuditActor(c)
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Movimiento registrado', data }, 201);
  } catch (e) {
    return jsonError(c, e, 'Error al registrar movimiento');
  }
};

// POST /cash/sessions/:id/movements/:movementId/void — anulación controlada de RI/RE manual
export const voidCashMovement = async (c: Context) => {
  try {
    const sessionId = parseInt(c.req.param('id') || '0');
    const movementId = parseInt(c.req.param('movementId') || '0');
    const body = await c.req.json();
    const data = await cash.voidCashMovement(
      sessionId,
      movementId,
      {
        reason: typeof body.reason === 'string' ? body.reason : '',
        password: typeof body.password === 'string' ? body.password : undefined,
      },
      getAuditActor(c),
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Movimiento anulado', data });
  } catch (e) {
    return jsonError(c, e, 'Error al anular movimiento');
  }
};

// POST /cash/sessions/:id/drawer/open — apertura manual de gaveta sin venta (auditada)
export const openCashDrawer = async (c: Context) => {
  try {
    const sessionId = parseInt(c.req.param('id') || '0');
    const body = await c.req.json();
    const data = await cash.openCashDrawerWithoutSale(
      sessionId,
      {
        printerId: Number(body.printerId),
        reason: typeof body.reason === 'string' ? body.reason : '',
        password: typeof body.password === 'string' ? body.password : undefined,
      },
      getAuditActor(c),
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Apertura de gaveta autorizada', data });
  } catch (e) {
    return jsonError(c, e, 'Error al autorizar apertura de gaveta');
  }
};


// POST /cash/sessions/:id/email-report — multipart con los PDF del cierre (campo "files").
// Los destinatarios son los correos configurados en la caja del turno.
export const emailCloseReport = async (c: Context) => {
  try {
    const id = parseInt(c.req.param('id') || '0');
    const session = await cash.getCashSessionById(id);
    if (!session) return c.json({ success: false, message: 'Sesión no encontrada' }, 404);
    const currentUserId = getCurrentUserId(c);
    if (!(await hasPermissionLive(c, 'caja.ver_todos_turnos')) && session.userId !== currentUserId && !(await cash.isSessionParticipant(id, currentUserId))) {
      return c.json({ success: false, message: 'No tienes acceso a esta sesión' }, 403);
    }
    const body = await c.req.parseBody({ all: true });
    const raw = body['files'];
    const files = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((f): f is File => f instanceof File);
    const attachments = await Promise.all(files.map(async (f) => ({
      filename: f.name || 'reporte.pdf',
      content: Buffer.from(await f.arrayBuffer()),
      contentType: 'application/pdf',
    })));
    const data = await sendCloseReportEmail(id, attachments, getAuditActor(c));
    c.set('auditLogged', true);
    return c.json({ success: true, message: `Reportes enviados a ${data.sentTo.join(', ')}`, data });
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (e instanceof MailError || /correo de envío|no tiene correos|aún no está cerrado|no es un PDF|supera|Máximo|No se recibieron/.test(msg)) {
      return c.json({ success: false, message: msg }, 422);
    }
    return jsonError(c, e, 'Error al enviar los reportes por correo');
  }
};

import type { Context } from 'hono';
import * as reservationsService from '../../../services/admin/documents/reservations.service';
import { getAuditActor, jsonError } from '@/utils/helpers';

export const listReservations = async (c: Context) => {
  try {
    const branchId = Number(c.req.query('branchId'));
    if (!Number.isFinite(branchId) || branchId <= 0) {
      return c.json({ success: false, message: 'branchId requerido' }, 400);
    }
    const data = await reservationsService.listReservations({
      branchId,
      date: c.req.query('date') || undefined,
      status: c.req.query('status') || undefined,
      salonId: c.req.query('salonId') || undefined,
      search: c.req.query('search') || undefined,
    });
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al listar reservas');
  }
};

export const getCalendar = async (c: Context) => {
  try {
    const branchId = Number(c.req.query('branchId'));
    if (!Number.isFinite(branchId) || branchId <= 0) {
      return c.json({ success: false, message: 'branchId requerido' }, 400);
    }
    const month = c.req.query('month') || undefined;
    const data = await reservationsService.getCalendarSummary(branchId, month);
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al cargar calendario de reservas');
  }
};

export const getAvailability = async (c: Context) => {
  try {
    const branchId = Number(c.req.query('branchId'));
    const date = c.req.query('date') || '';
    const startTime = c.req.query('startTime') || '';
    const durationMinutes = c.req.query('durationMinutes') ? Number(c.req.query('durationMinutes')) : 120;
    const partySize = c.req.query('partySize') ? Number(c.req.query('partySize')) : 2;
    const excludeReservationId = c.req.query('excludeReservationId')
      ? Number(c.req.query('excludeReservationId'))
      : undefined;

    if (!branchId || !date || !startTime) {
      return c.json({ success: false, message: 'branchId, date y startTime son requeridos' }, 400);
    }
    const data = await reservationsService.getTableAvailability({
      branchId,
      date,
      startTime,
      durationMinutes,
      partySize,
      excludeReservationId,
    });
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al consultar disponibilidad');
  }
};

export const createReservation = async (c: Context) => {
  try {
    const body = await c.req.json();
    const data = await reservationsService.createReservation(
      {
        branchId: Number(body.branchId),
        customerId: body.customerId != null ? Number(body.customerId) : null,
        customerName: String(body.customerName ?? ''),
        customerPhone: typeof body.customerPhone === 'string' ? body.customerPhone : null,
        customerEmail: typeof body.customerEmail === 'string' ? body.customerEmail : null,
        reservationDate: String(body.reservationDate ?? ''),
        startTime: String(body.startTime ?? ''),
        durationMinutes: body.durationMinutes != null ? Number(body.durationMinutes) : 120,
        partySize: Number(body.partySize ?? 2),
        salonId: typeof body.salonId === 'string' && body.salonId ? body.salonId : null,
        tableId: body.tableId != null && body.tableId !== '' ? Number(body.tableId) : null,
        source: body.source,
        occasion: typeof body.occasion === 'string' ? body.occasion : null,
        status: body.status,
        advanceId: body.advanceId != null && body.advanceId !== '' ? Number(body.advanceId) : null,
        depositRequired: body.depositRequired != null ? Number(body.depositRequired) : 0,
        notes: typeof body.notes === 'string' ? body.notes : null,
      },
      getAuditActor(c),
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Reserva registrada', data }, 201);
  } catch (e) {
    return jsonError(c, e, 'Error al registrar reserva');
  }
};

export const updateReservation = async (c: Context) => {
  try {
    const id = Number(c.req.param('id'));
    const body = await c.req.json();
    const data = await reservationsService.updateReservation(id, body, getAuditActor(c));
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Reserva actualizada', data });
  } catch (e) {
    return jsonError(c, e, 'Error al actualizar reserva');
  }
};

export const updateReservationStatus = async (c: Context) => {
  try {
    const id = Number(c.req.param('id'));
    const body = await c.req.json();
    const data = await reservationsService.updateReservationStatus(
      id,
      {
        status: body.status,
        tableId: body.tableId !== undefined ? (body.tableId ? Number(body.tableId) : null) : undefined,
        reason: typeof body.reason === 'string' ? body.reason : null,
      },
      getAuditActor(c),
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Estado de reserva actualizado', data });
  } catch (e) {
    return jsonError(c, e, 'Error al cambiar estado de reserva');
  }
};

export const listWaitlist = async (c: Context) => {
  try {
    const branchId = Number(c.req.query('branchId'));
    if (!Number.isFinite(branchId) || branchId <= 0) {
      return c.json({ success: false, message: 'branchId requerido' }, 400);
    }
    const includeClosed = c.req.query('includeClosed') === 'true';
    const data = await reservationsService.listWaitlist(branchId, includeClosed);
    return c.json({ success: true, data });
  } catch (e) {
    return jsonError(c, e, 'Error al listar lista de espera');
  }
};

export const createWaitlistEntry = async (c: Context) => {
  try {
    const body = await c.req.json();
    const data = await reservationsService.createWaitlistEntry(
      {
        branchId: Number(body.branchId),
        customerName: String(body.customerName ?? ''),
        customerPhone: typeof body.customerPhone === 'string' ? body.customerPhone : null,
        partySize: Number(body.partySize ?? 2),
        preferredSalonId: typeof body.preferredSalonId === 'string' && body.preferredSalonId ? body.preferredSalonId : null,
        estimatedWaitMinutes: body.estimatedWaitMinutes != null ? Number(body.estimatedWaitMinutes) : 20,
        notes: typeof body.notes === 'string' ? body.notes : null,
      },
      getAuditActor(c),
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Cliente agregado a lista de espera', data }, 201);
  } catch (e) {
    return jsonError(c, e, 'Error al agregar a lista de espera');
  }
};

export const updateWaitlistStatus = async (c: Context) => {
  try {
    const id = Number(c.req.param('id'));
    const body = await c.req.json();
    const data = await reservationsService.updateWaitlistStatus(
      id,
      {
        status: body.status,
        assignedTableId: body.assignedTableId != null ? Number(body.assignedTableId) : null,
      },
      getAuditActor(c),
    );
    c.set('auditLogged', true);
    return c.json({ success: true, message: 'Lista de espera actualizada', data });
  } catch (e) {
    return jsonError(c, e, 'Error al actualizar lista de espera');
  }
};

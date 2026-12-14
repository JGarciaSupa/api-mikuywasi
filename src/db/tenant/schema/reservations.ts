import { relations } from 'drizzle-orm';
import {
	pgTable,
	serial,
	varchar,
	integer,
	decimal,
	timestamp,
	date,
	uuid,
	index,
	uniqueIndex,
	text,
} from 'drizzle-orm/pg-core';
import { branches, orders, salons, tables } from './core';
import { customers } from './customers';
import { customerAdvances } from './advances';

// ==========================================
// 📅 RESERVAS + LISTA DE ESPERA (WAITLIST)
// ==========================================
// Correlativo atómico por (sucursal, año): RES-2026-00001
export const reservationSequences = pgTable('reservation_sequences', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	year: integer('year').notNull(),
	lastSequence: integer('last_sequence').notNull().default(0),
}, (table) => ({
	branchYearUnique: uniqueIndex('reservation_sequences_branch_year_idx').on(table.branchId, table.year),
}));

export const reservations = pgTable('reservations', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	code: varchar('code', { length: 30 }).notNull(), // RES-2026-00001

	customerId: integer('customer_id').references(() => customers.id, { onDelete: 'set null' }),
	customerName: varchar('customer_name', { length: 150 }).notNull(),
	customerPhone: varchar('customer_phone', { length: 30 }),
	customerEmail: varchar('customer_email', { length: 150 }),

	reservationDate: date('reservation_date').notNull(), // YYYY-MM-DD (Lima)
	startTime: varchar('start_time', { length: 5 }).notNull(), // HH:mm
	durationMinutes: integer('duration_minutes').notNull().default(120),
	endTime: varchar('end_time', { length: 5 }).notNull(), // HH:mm
	partySize: integer('party_size').notNull().default(2),

	salonId: uuid('salon_id').references(() => salons.id, { onDelete: 'set null' }),
	tableId: integer('table_id').references(() => tables.id, { onDelete: 'set null' }),

	source: varchar('source', {
		length: 20,
		enum: ['phone', 'whatsapp', 'walkin', 'web', 'social'] as const,
	}).notNull().default('phone'),
	occasion: varchar('occasion', { length: 80 }),

	status: varchar('status', {
		length: 20,
		enum: ['pending', 'confirmed', 'seated', 'completed', 'cancelled', 'no_show'] as const,
	}).notNull().default('confirmed'),

	// Enlace directo con Bloque 1B (Anticipos / Señas)
	advanceId: integer('advance_id').references(() => customerAdvances.id, { onDelete: 'set null' }),
	depositRequired: decimal('deposit_required', { precision: 12, scale: 2 }).notNull().default('0.00'),
	orderId: varchar('order_id', { length: 12 }).references(() => orders.id, { onDelete: 'set null' }),

	notes: text('notes'),
	cancellationReason: varchar('cancellation_reason', { length: 200 }),
	seatedAt: timestamp('seated_at', { withTimezone: true }),
	cancelledAt: timestamp('cancelled_at', { withTimezone: true }),

	createdBy: varchar('created_by', { length: 100 }),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
	branchCodeUnique: uniqueIndex('reservations_branch_code_idx').on(table.branchId, table.code),
	branchDateIdx: index('reservations_branch_date_idx').on(table.branchId, table.reservationDate),
	tableDateIdx: index('reservations_table_date_idx').on(table.tableId, table.reservationDate),
	statusIdx: index('reservations_status_idx').on(table.status),
}));

// Lista de espera en recepción (Walk-in Waitlist)
export const waitlistEntries = pgTable('waitlist_entries', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	customerName: varchar('customer_name', { length: 150 }).notNull(),
	customerPhone: varchar('customer_phone', { length: 30 }),
	partySize: integer('party_size').notNull().default(2),

	preferredSalonId: uuid('preferred_salon_id').references(() => salons.id, { onDelete: 'set null' }),
	assignedTableId: integer('assigned_table_id').references(() => tables.id, { onDelete: 'set null' }),
	estimatedWaitMinutes: integer('estimated_wait_minutes').notNull().default(20),

	status: varchar('status', {
		length: 20,
		enum: ['waiting', 'notified', 'seated', 'left', 'cancelled'] as const,
	}).notNull().default('waiting'),

	notes: text('notes'),
	notifiedAt: timestamp('notified_at', { withTimezone: true }),
	seatedAt: timestamp('seated_at', { withTimezone: true }),
	createdBy: varchar('created_by', { length: 100 }),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
	branchStatusIdx: index('waitlist_branch_status_idx').on(table.branchId, table.status),
	branchCreatedIdx: index('waitlist_branch_created_idx').on(table.branchId, table.createdAt),
}));

export const reservationsRelations = relations(reservations, ({ one }) => ({
	branch: one(branches, { fields: [reservations.branchId], references: [branches.id] }),
	customer: one(customers, { fields: [reservations.customerId], references: [customers.id] }),
	salon: one(salons, { fields: [reservations.salonId], references: [salons.id] }),
	table: one(tables, { fields: [reservations.tableId], references: [tables.id] }),
	advance: one(customerAdvances, { fields: [reservations.advanceId], references: [customerAdvances.id] }),
	order: one(orders, { fields: [reservations.orderId], references: [orders.id] }),
}));

export const waitlistEntriesRelations = relations(waitlistEntries, ({ one }) => ({
	branch: one(branches, { fields: [waitlistEntries.branchId], references: [branches.id] }),
	preferredSalon: one(salons, { fields: [waitlistEntries.preferredSalonId], references: [salons.id] }),
	assignedTable: one(tables, { fields: [waitlistEntries.assignedTableId], references: [tables.id] }),
}));

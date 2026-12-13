import { relations } from 'drizzle-orm';
import {
	pgTable,
	serial,
	varchar,
	integer,
	decimal,
	timestamp,
	index,
	uniqueIndex,
	text,
} from 'drizzle-orm/pg-core';
import { branches, orders, orderSplits, paymentMethods, users } from './core';
import { customers } from './customers';
import { cashMovements, cashSessions } from './warehouse';
import { billingDocuments } from './billing';

// ==========================================
// 💵 ANTICIPOS DE CLIENTES (Adelantos / Señas)
// ==========================================
// Contador atómico del correlativo de anticipos por (sucursal, año): ANT-2026-00001.
export const customerAdvanceSequences = pgTable('customer_advance_sequences', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	year: integer('year').notNull(),
	lastSequence: integer('last_sequence').notNull().default(0),
}, (table) => ({
	branchYearUnique: uniqueIndex('customer_advance_sequences_branch_year_idx').on(table.branchId, table.year),
}));

export const customerAdvances = pgTable('customer_advances', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	code: varchar('code', { length: 30 }).notNull(), // ANT-2026-00001
	customerId: integer('customer_id').references(() => customers.id, { onDelete: 'set null' }),
	customerName: varchar('customer_name', { length: 150 }).notNull(),
	customerDocType: varchar('customer_doc_type', { length: 20 }),
	customerDocNumber: varchar('customer_doc_number', { length: 25 }),
	customerPhone: varchar('customer_phone', { length: 30 }),

	amount: decimal('amount', { precision: 12, scale: 2 }).notNull(),
	appliedAmount: decimal('applied_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
	refundedAmount: decimal('refunded_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
	balance: decimal('balance', { precision: 12, scale: 2 }).notNull(),
	currency: varchar('currency', { length: 3 }).notNull().default('PEN'),

	paymentMethodId: integer('payment_method_id').references(() => paymentMethods.id, { onDelete: 'set null' }),
	paymentMethod: varchar('payment_method', { length: 100 }),
	reference: varchar('reference', { length: 100 }),

	// Turno y movimiento donde ingresó físicamente el dinero del anticipo
	cashSessionId: integer('cash_session_id').notNull().references(() => cashSessions.id),
	cashMovementId: integer('cash_movement_id').references(() => cashMovements.id, { onDelete: 'set null' }),
	// Comprobante SUNAT de anticipo si se emitió (Boleta/Factura de anticipo)
	billingDocumentId: integer('billing_document_id').references(() => billingDocuments.id, { onDelete: 'set null' }),
	// Reservado para enlace directo con Bloque 1D (Reservas)
	reservationId: integer('reservation_id'),

	status: varchar('status', {
		length: 25,
		enum: ['available', 'partially_applied', 'applied', 'refunded', 'voided'] as const,
	}).notNull().default('available'),

	notes: text('notes'),
	expiresAt: timestamp('expires_at', { withTimezone: true }),

	refundedAt: timestamp('refunded_at', { withTimezone: true }),
	refundedBy: varchar('refunded_by', { length: 100 }),
	refundReason: varchar('refund_reason', { length: 200 }),
	refundCashMovementId: integer('refund_cash_movement_id').references(() => cashMovements.id, { onDelete: 'set null' }),
	authorizedById: integer('authorized_by_id').references(() => users.id, { onDelete: 'set null' }),

	createdBy: varchar('created_by', { length: 100 }),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
	branchCodeUnique: uniqueIndex('customer_advances_branch_code_idx').on(table.branchId, table.code),
	branchIdx: index('customer_advances_branch_idx').on(table.branchId),
	customerIdx: index('customer_advances_customer_idx').on(table.customerId),
	statusIdx: index('customer_advances_status_idx').on(table.status),
	sessionIdx: index('customer_advances_session_idx').on(table.cashSessionId),
}));

// Historial de aplicaciones de un anticipo a pedidos / splits.
// Al aplicar un anticipo NO se genera ingreso duplicado en caja; si el pedido se anula, se revierte aquí.
export const customerAdvanceApplications = pgTable('customer_advance_applications', {
	id: serial('id').primaryKey(),
	advanceId: integer('advance_id').notNull().references(() => customerAdvances.id, { onDelete: 'cascade' }),
	orderId: varchar('order_id', { length: 12 }).notNull().references(() => orders.id, { onDelete: 'cascade' }),
	splitId: integer('split_id').references(() => orderSplits.id, { onDelete: 'set null' }),
	billingDocumentId: integer('billing_document_id').references(() => billingDocuments.id, { onDelete: 'set null' }),
	cashSessionId: integer('cash_session_id').notNull().references(() => cashSessions.id),
	amount: decimal('amount', { precision: 12, scale: 2 }).notNull(),
	appliedBy: varchar('applied_by', { length: 100 }),
	appliedAt: timestamp('applied_at', { withTimezone: true }).defaultNow(),
	reversedAt: timestamp('reversed_at', { withTimezone: true }),
	reversedReason: varchar('reversed_reason', { length: 200 }),
}, (table) => ({
	advanceIdx: index('customer_advance_apps_advance_idx').on(table.advanceId),
	orderIdx: index('customer_advance_apps_order_idx').on(table.orderId),
	sessionIdx: index('customer_advance_apps_session_idx').on(table.cashSessionId),
}));

export const customerAdvancesRelations = relations(customerAdvances, ({ one, many }) => ({
	branch: one(branches, { fields: [customerAdvances.branchId], references: [branches.id] }),
	customer: one(customers, { fields: [customerAdvances.customerId], references: [customers.id] }),
	session: one(cashSessions, { fields: [customerAdvances.cashSessionId], references: [cashSessions.id] }),
	billingDocument: one(billingDocuments, { fields: [customerAdvances.billingDocumentId], references: [billingDocuments.id] }),
	applications: many(customerAdvanceApplications),
}));

export const customerAdvanceApplicationsRelations = relations(customerAdvanceApplications, ({ one }) => ({
	advance: one(customerAdvances, { fields: [customerAdvanceApplications.advanceId], references: [customerAdvances.id] }),
	order: one(orders, { fields: [customerAdvanceApplications.orderId], references: [orders.id] }),
	split: one(orderSplits, { fields: [customerAdvanceApplications.splitId], references: [orderSplits.id] }),
	session: one(cashSessions, { fields: [customerAdvanceApplications.cashSessionId], references: [cashSessions.id] }),
}));

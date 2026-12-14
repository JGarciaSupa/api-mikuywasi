import { relations } from 'drizzle-orm';
import {
	pgTable,
	serial,
	varchar,
	integer,
	decimal,
	timestamp,
	date,
	index,
	uniqueIndex,
	text,
} from 'drizzle-orm/pg-core';
import { branches, orders, paymentMethods, users } from './core';
import { customers } from './customers';
import { cashMovements, cashSessions } from './warehouse';
import { billingDocuments } from './billing';

// ==========================================
// 🧾 CUENTAS POR COBRAR (CxC) + CRÉDITO CORPORATIVO
// ==========================================
// Correlativo atómico por (sucursal, año): CXC-2026-00001
export const arSequences = pgTable('ar_sequences', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	year: integer('year').notNull(),
	lastSequence: integer('last_sequence').notNull().default(0),
}, (table) => ({
	branchYearUnique: uniqueIndex('ar_sequences_branch_year_idx').on(table.branchId, table.year),
}));

// Título de deuda originado por una venta al crédito (factura, boleta o nota de venta)
export const accountsReceivable = pgTable('accounts_receivable', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	code: varchar('code', { length: 30 }).notNull(), // CXC-2026-00001
	customerId: integer('customer_id').notNull().references(() => customers.id),
	customerName: varchar('customer_name', { length: 150 }).notNull(),
	customerDocNumber: varchar('customer_doc_number', { length: 25 }),

	orderId: varchar('order_id', { length: 12 }).references(() => orders.id, { onDelete: 'set null' }),
	billingDocumentId: integer('billing_document_id').references(() => billingDocuments.id, { onDelete: 'set null' }),
	documentNumber: varchar('document_number', { length: 30 }), // Snapshot ej. F001-00000045
	cashSessionId: integer('cash_session_id').references(() => cashSessions.id, { onDelete: 'set null' }),

	totalAmount: decimal('total_amount', { precision: 12, scale: 2 }).notNull(),
	paidAmount: decimal('paid_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
	balance: decimal('balance', { precision: 12, scale: 2 }).notNull(),
	currency: varchar('currency', { length: 3 }).notNull().default('PEN'),

	issueDate: date('issue_date').notNull(),
	dueDate: date('due_date').notNull(),
	status: varchar('status', {
		length: 20,
		enum: ['pending', 'partial', 'paid', 'overdue', 'voided'] as const,
	}).notNull().default('pending'),

	notes: text('notes'),
	createdBy: varchar('created_by', { length: 100 }),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
	branchCodeUnique: uniqueIndex('accounts_receivable_branch_code_idx').on(table.branchId, table.code),
	branchIdx: index('accounts_receivable_branch_idx').on(table.branchId),
	customerIdx: index('accounts_receivable_customer_idx').on(table.customerId),
	statusIdx: index('accounts_receivable_status_idx').on(table.status),
	dueDateIdx: index('accounts_receivable_due_date_idx').on(table.dueDate),
	sessionIdx: index('accounts_receivable_session_idx').on(table.cashSessionId),
}));

// Cronograma de cuotas (1 a N cuotas — sincronizado con Cuota001..N de SUNAT cuando es Factura)
export const arInstallments = pgTable('ar_installments', {
	id: serial('id').primaryKey(),
	receivableId: integer('receivable_id').notNull().references(() => accountsReceivable.id, { onDelete: 'cascade' }),
	installmentNumber: integer('installment_number').notNull(),
	dueDate: date('due_date').notNull(),
	amount: decimal('amount', { precision: 12, scale: 2 }).notNull(),
	paidAmount: decimal('paid_amount', { precision: 12, scale: 2 }).notNull().default('0.00'),
	status: varchar('status', {
		length: 20,
		enum: ['pending', 'partial', 'paid'] as const,
	}).notNull().default('pending'),
}, (table) => ({
	receivableIdx: index('ar_installments_receivable_idx').on(table.receivableId),
	dueDateIdx: index('ar_installments_due_date_idx').on(table.dueDate),
}));

// Abonos / amortizaciones recibidas contra una Cuenta por Cobrar
export const arPayments = pgTable('ar_payments', {
	id: serial('id').primaryKey(),
	receivableId: integer('receivable_id').notNull().references(() => accountsReceivable.id, { onDelete: 'cascade' }),
	installmentId: integer('installment_id').references(() => arInstallments.id, { onDelete: 'set null' }),
	cashSessionId: integer('cash_session_id').references(() => cashSessions.id, { onDelete: 'set null' }),
	cashMovementId: integer('cash_movement_id').references(() => cashMovements.id, { onDelete: 'set null' }),
	paymentMethodId: integer('payment_method_id').references(() => paymentMethods.id, { onDelete: 'set null' }),
	paymentMethod: varchar('payment_method', { length: 100 }).notNull(),
	amount: decimal('amount', { precision: 12, scale: 2 }).notNull(),
	reference: varchar('reference', { length: 100 }),
	notes: text('notes'),
	paidAt: timestamp('paid_at', { withTimezone: true }).defaultNow().notNull(),
	createdBy: varchar('created_by', { length: 100 }),
	reversedAt: timestamp('reversed_at', { withTimezone: true }),
	reversedBy: varchar('reversed_by', { length: 100 }),
	reverseReason: varchar('reverse_reason', { length: 200 }),
	authorizedById: integer('authorized_by_id').references(() => users.id, { onDelete: 'set null' }),
}, (table) => ({
	receivableIdx: index('ar_payments_receivable_idx').on(table.receivableId),
	sessionIdx: index('ar_payments_session_idx').on(table.cashSessionId),
}));

export const accountsReceivableRelations = relations(accountsReceivable, ({ one, many }) => ({
	branch: one(branches, { fields: [accountsReceivable.branchId], references: [branches.id] }),
	customer: one(customers, { fields: [accountsReceivable.customerId], references: [customers.id] }),
	order: one(orders, { fields: [accountsReceivable.orderId], references: [orders.id] }),
	billingDocument: one(billingDocuments, { fields: [accountsReceivable.billingDocumentId], references: [billingDocuments.id] }),
	session: one(cashSessions, { fields: [accountsReceivable.cashSessionId], references: [cashSessions.id] }),
	installments: many(arInstallments),
	payments: many(arPayments),
}));

export const arInstallmentsRelations = relations(arInstallments, ({ one }) => ({
	receivable: one(accountsReceivable, { fields: [arInstallments.receivableId], references: [accountsReceivable.id] }),
}));

export const arPaymentsRelations = relations(arPayments, ({ one }) => ({
	receivable: one(accountsReceivable, { fields: [arPayments.receivableId], references: [accountsReceivable.id] }),
	installment: one(arInstallments, { fields: [arPayments.installmentId], references: [arInstallments.id] }),
	session: one(cashSessions, { fields: [arPayments.cashSessionId], references: [cashSessions.id] }),
}));

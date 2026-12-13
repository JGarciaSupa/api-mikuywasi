import { pgTable, serial, integer, varchar, text, decimal, boolean, timestamp, index } from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { branches, users } from './core';
import { cashSessions } from './warehouse';

// ==========================================
// 🛵 DELIVERY PRO: ZONAS Y LIQUIDACIÓN DE MOTORIZADOS
// ==========================================

export const deliveryZones = pgTable('delivery_zones', {
  id: serial('id').primaryKey(),
  branchId: integer('branch_id').notNull().references(() => branches.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 100 }).notNull(),
  code: varchar('code', { length: 30 }),
  deliveryFee: decimal('delivery_fee', { precision: 10, scale: 2 }).default('0.00').notNull(),
  freeDeliveryThreshold: decimal('free_delivery_threshold', { precision: 10, scale: 2 }),
  minOrderAmount: decimal('min_order_amount', { precision: 10, scale: 2 }),
  estimatedMinutes: integer('estimated_minutes').default(30).notNull(),
  coverageNotes: text('coverage_notes'),
  isActive: boolean('is_active').default(true).notNull(),
  sortOrder: integer('sort_order').default(0).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  branchIdx: index('delivery_zones_branch_idx').on(table.branchId, table.isActive),
}));

export const driverSettlements = pgTable('driver_settlements', {
  id: serial('id').primaryKey(),
  branchId: integer('branch_id').notNull().references(() => branches.id, { onDelete: 'cascade' }),
  cashSessionId: integer('cash_session_id').references(() => cashSessions.id, { onDelete: 'set null' }),
  driverId: integer('driver_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  settlementNumber: varchar('settlement_number', { length: 30 }).notNull().unique(),
  ordersCount: integer('orders_count').default(0).notNull(),
  totalSales: decimal('total_sales', { precision: 12, scale: 2 }).default('0.00').notNull(),
  cashOrdersTotal: decimal('cash_orders_total', { precision: 12, scale: 2 }).default('0.00').notNull(),
  digitalOrdersTotal: decimal('digital_orders_total', { precision: 12, scale: 2 }).default('0.00').notNull(),
  cashFloatGiven: decimal('cash_float_given', { precision: 12, scale: 2 }).default('0.00').notNull(),
  expectedCash: decimal('expected_cash', { precision: 12, scale: 2 }).default('0.00').notNull(),
  declaredCash: decimal('declared_cash', { precision: 12, scale: 2 }).default('0.00').notNull(),
  difference: decimal('difference', { precision: 12, scale: 2 }).default('0.00').notNull(),
  driverCommissionTotal: decimal('driver_commission_total', { precision: 12, scale: 2 }).default('0.00').notNull(),
  notes: text('notes'),
  settledById: integer('settled_by_id').references(() => users.id, { onDelete: 'set null' }),
  settledAt: timestamp('settled_at', { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  branchDateIdx: index('driver_settlements_branch_date_idx').on(table.branchId, table.settledAt),
  driverIdx: index('driver_settlements_driver_idx').on(table.driverId, table.settledAt),
}));

export const deliveryZonesRelations = relations(deliveryZones, ({ one }) => ({
  branch: one(branches, { fields: [deliveryZones.branchId], references: [branches.id] }),
}));

export const driverSettlementsRelations = relations(driverSettlements, ({ one }) => ({
  branch: one(branches, { fields: [driverSettlements.branchId], references: [branches.id] }),
  driver: one(users, { fields: [driverSettlements.driverId], references: [users.id] }),
  settledBy: one(users, { fields: [driverSettlements.settledById], references: [users.id] }),
}));

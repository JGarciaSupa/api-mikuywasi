import { sql, relations } from 'drizzle-orm';
import { pgTable, serial, text, decimal, integer, timestamp, index, varchar, boolean, jsonb, uniqueIndex, date, bigserial } from 'drizzle-orm/pg-core';
import { users, products, orders, branches, orderSplits, printers } from './core';
import { reasons } from './reasons';

// ==========================================
// 🏬 WAREHOUSE — CATALOGUE
// ==========================================

export const itemCategories = pgTable('item_categories', {
	id: serial('id').primaryKey(),
	name: varchar('name', { length: 100 }).notNull().unique(),
	description: varchar('description', { length: 255 }),
	isActive: boolean('is_active').default(true).notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
});

export const itemSubcategories = pgTable('item_subcategories', {
	id: serial('id').primaryKey(),
	categoryId: integer('category_id').notNull().references(() => itemCategories.id),
	name: varchar('name', { length: 100 }).notNull(),
	description: varchar('description', { length: 255 }),
	isActive: boolean('is_active').default(true).notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
	categoryNameUnique: uniqueIndex('item_subcategories_category_name_idx').on(table.categoryId, table.name),
}));

// Almacenes físicos. Pueden ser centrales (isCentral=true, branchId=null)
// o propios de una sucursal (branchId=X).
export const warehouses = pgTable('warehouses', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').references(() => branches.id), // null = almacén central
	name: varchar('name', { length: 100 }).notNull(),
	code: varchar('code', { length: 20 }).notNull().unique(), // Ej: 'ALM-CENTRAL', 'ALM-MFL'
	isCentral: boolean('is_central').default(false).notNull(), // true = abastece a todas las sedes
	description: varchar('description', { length: 255 }),
	isActive: boolean('is_active').default(true).notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
	branchIdx: index('warehouses_branch_idx').on(table.branchId),
	codeIdx: index('warehouses_code_idx').on(table.code),
}));

// Áreas de almacenamiento dentro de un almacén (ej: Cámara Fría, Ambiente, Congelado).
// El nombre es único por almacén (no globalmente).
export const storageAreas = pgTable('storage_areas', {
	id: serial('id').primaryKey(),
	warehouseId: integer('warehouse_id').notNull().references(() => warehouses.id),
	name: varchar('name', { length: 100 }).notNull(),
	type: varchar('type', { length: 50, enum: ['ambient', 'cold', 'frozen', 'sub_warehouse'] as const })
		.notNull().default('ambient'),
	description: varchar('description', { length: 255 }),
	isActive: boolean('is_active').default(true).notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
	warehouseIdx: index('storage_areas_warehouse_idx').on(table.warehouseId),
	nameWarehouseUnique: uniqueIndex('storage_areas_name_warehouse_idx').on(table.warehouseId, table.name),
}));

export const suppliers = pgTable('suppliers', {
	id: serial('id').primaryKey(),
	taxId: varchar('tax_id', { length: 20 }).unique(),
	legalName: varchar('legal_name', { length: 200 }).notNull(),
	tradeName: varchar('trade_name', { length: 200 }),
	contactPerson: varchar('contact_person', { length: 100 }),
	phone: varchar('phone', { length: 30 }).notNull().default('-'),
	email: varchar('email', { length: 150 }).notNull().default('-'),
	isActive: boolean('is_active').default(true).notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	updatedAt: timestamp('updated_at', { withTimezone: true }),
});

// ==========================================
// 🏬 WAREHOUSE — MEASUREMENT UNITS CATALOG
// ==========================================

export const measurementUnits = pgTable('measurement_units', {
	id: serial('id').primaryKey(),
	code: varchar('code', { length: 30 }).notNull().unique(),
	name: varchar('name', { length: 100 }).notNull(),
	dimension: varchar('dimension', { length: 50 }).notNull(),
	baseFactor: decimal('base_factor', { precision: 14, scale: 6 }),
	// Unidad que no admite fracciones (und, botella, caja): las cantidades de documentos deben ser enteras
	mustBeWhole: boolean('must_be_whole').default(false).notNull(),
	isActive: boolean('is_active').default(true).notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	updatedAt: timestamp('updated_at', { withTimezone: true }),
});

// ==========================================
// 🏬 WAREHOUSE — ITEM MASTER
// ==========================================

export const items = pgTable('items', {
	id: serial('id').primaryKey(),
	image: varchar('image', { length: 255 }).default(''),
	code: varchar('code', { length: 20 }).notNull().unique(),
	shortDescription: varchar('short_description', { length: 100 }).notNull(),
	subcategoryId: integer('subcategory_id').references(() => itemSubcategories.id),
	ledgerUnitId: integer('ledger_unit_id').references(() => measurementUnits.id),
	costUnitId: integer('cost_unit_id').references(() => measurementUnits.id),
	conversionFactor: decimal('conversion_factor', { precision: 12, scale: 4 }).notNull().default('1'),
	minStock: decimal('min_stock', { precision: 12, scale: 3 }).notNull().default('0'),
	expiryDays: integer('expiry_days').notNull().default(0),
	marketPrice: decimal('market_price', { precision: 12, scale: 4 }).notNull().default('0'),
	avgPrice: decimal('avg_price', { precision: 12, scale: 4 }).notNull().default('0'),
	transferPrice: decimal('transfer_price', { precision: 12, scale: 4 }).notNull().default('0'),
	costValue: decimal('cost_value', { precision: 12, scale: 4 }).notNull().default('0'),
	isActive: boolean('is_active').default(true).notNull(),
	dailyControl: boolean('daily_control').default(true).notNull(),
	portionable: boolean('portionable').default(false).notNull(),
	useMarketPrice: boolean('use_market_price').default(false).notNull(),
	recipeDischarge: boolean('recipe_discharge').default(false).notNull(), // true = se descarga por receta al vender
	printCriteria: varchar('print_criteria', { length: 100 }),
	externalCode: varchar('external_code', { length: 50 }),
	taxCode: varchar('tax_code', { length: 30 }),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	updatedAt: timestamp('updated_at', { withTimezone: true }),
	updatedBy: varchar('updated_by', { length: 100 }),
}, (table) => ({
	subcategoryIdx: index('items_subcategory_idx').on(table.subcategoryId),
	codeIdx: index('items_code_idx').on(table.code),
	activeIdx: index('items_active_idx').on(table.isActive),
}));

export const itemAreaAssignments = pgTable('item_area_assignments', {
	id: serial('id').primaryKey(),
	itemId: integer('item_id').notNull().references(() => items.id, { onDelete: 'cascade' }),
	areaId: integer('area_id').notNull().references(() => storageAreas.id),
	isActive: boolean('is_active').default(true).notNull(),
	// Punto de reorden del insumo en esta área (si es null se usa items.min_stock) y cantidad a pedir
	reorderLevel: decimal('reorder_level', { precision: 12, scale: 3 }),
	reorderQty: decimal('reorder_qty', { precision: 12, scale: 3 }),
}, (table) => ({
	itemAreaUnique: uniqueIndex('item_area_assignments_unique_idx').on(table.itemId, table.areaId),
}));

// Producción con receta de producción (salsas, fondos, sub-recetas): consume insumos y da de alta el
// insumo producido. Sus movimientos van al kardex con source_type 'production'.
export const productions = pgTable('productions', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	areaId: integer('area_id').notNull().references(() => storageAreas.id),
	recipeId: integer('recipe_id').notNull().references(() => recipes.id),
	producedItemId: integer('produced_item_id').notNull().references(() => items.id),
	batches: decimal('batches', { precision: 12, scale: 3 }).notNull(),
	outputQty: decimal('output_qty', { precision: 12, scale: 3 }).notNull(),
	totalCost: decimal('total_cost', { precision: 12, scale: 2 }).notNull().default('0'),
	unitCost: decimal('unit_cost', { precision: 12, scale: 4 }).notNull().default('0'),
	status: varchar('status', { length: 20, enum: ['processed', 'voided'] as const }).notNull().default('processed'),
	notes: varchar('notes', { length: 255 }),
	createdBy: varchar('created_by', { length: 100 }),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	voidedAt: timestamp('voided_at', { withTimezone: true }),
}, (table) => ({
	branchIdx: index('productions_branch_idx').on(table.branchId),
	recipeIdx: index('productions_recipe_idx').on(table.recipeId),
}));

// ==========================================
// 🏬 WAREHOUSE — PURCHASE DOCUMENTS
// ==========================================

export const purchaseDocuments = pgTable('purchase_documents', {
	id: serial('id').primaryKey(),
	// Orden de compra que recibe este documento (null = compra directa)
	purchaseOrderId: integer('purchase_order_id'),
	branchId: integer('branch_id').notNull().references(() => branches.id), // Qué sede realiza la compra
	documentType: varchar('document_type', { length: 30, enum: ['invoice', 'receipt', 'delivery_note'] as const }).notNull(),
	series: varchar('series', { length: 10 }).notNull(),
	sequential: varchar('sequential', { length: 20 }).notNull(),
	supplierId: integer('supplier_id').notNull().references(() => suppliers.id),
	issueDate: date('issue_date').notNull(),
	entryDate: date('entry_date').notNull().default(sql`CURRENT_DATE`),
	paymentDate: date('payment_date'),
	areaId: integer('area_id').notNull().references(() => storageAreas.id),
	entryType: varchar('entry_type', { length: 30, enum: ['goods', 'service', 'fixed_asset'] as const })
		.notNull().default('goods'),
	taxOperation: varchar('tax_operation', { length: 20, enum: ['taxed', 'exempt', 'unaffected'] as const })
		.notNull().default('taxed'),
	currency: varchar('currency', { length: 10 }).notNull().default('PEN'),
	exchangeRate: decimal('exchange_rate', { precision: 8, scale: 4 }).notNull().default('1'),
	notes: varchar('notes', { length: 200 }),
	reference: varchar('reference', { length: 100 }),
	subtotal: decimal('subtotal', { precision: 12, scale: 2 }).notNull().default('0'),
	tax: decimal('tax', { precision: 12, scale: 2 }).notNull().default('0'),
	total: decimal('total', { precision: 12, scale: 2 }).notNull().default('0'),
	rounding: decimal('rounding', { precision: 8, scale: 4 }).notNull().default('0'),
	totalDiscount: decimal('total_discount', { precision: 12, scale: 2 }).notNull().default('0'),
	status: varchar('status', { length: 20, enum: ['draft', 'processed', 'voided'] as const })
		.notNull().default('draft'),
	internalNumber: varchar('internal_number', { length: 30 }),
	createdBy: varchar('created_by', { length: 100 }),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	processedAt: timestamp('processed_at', { withTimezone: true }),
}, (table) => ({
	seriesSeqSupplierUnique: uniqueIndex('purchase_docs_series_seq_supplier_idx')
		.on(table.series, table.sequential, table.supplierId),
	branchIdx: index('purchase_docs_branch_idx').on(table.branchId),
	supplierIdx: index('purchase_docs_supplier_idx').on(table.supplierId),
	areaIdx: index('purchase_docs_area_idx').on(table.areaId),
	statusIdx: index('purchase_docs_status_idx').on(table.status),
	dateIdx: index('purchase_docs_date_idx').on(table.entryDate),
}));

export const purchaseDocumentLines = pgTable('purchase_document_lines', {
	id: serial('id').primaryKey(),
	// Línea de la orden de compra que recibe (null = compra directa)
	orderLineId: integer('order_line_id'),
	documentId: integer('document_id').notNull().references(() => purchaseDocuments.id, { onDelete: 'cascade' }),
	itemId: integer('item_id').notNull().references(() => items.id),
	qty: decimal('qty', { precision: 12, scale: 3 }).notNull(),
	unitPrice: decimal('unit_price', { precision: 12, scale: 4 }).notNull(),
	lineTotal: decimal('line_total', { precision: 12, scale: 2 }).notNull(),
	taxPct: decimal('tax_pct', { precision: 5, scale: 2 }).notNull().default('18'),
	taxAmount: decimal('tax_amount', { precision: 12, scale: 2 }).notNull().default('0'),
	discount: decimal('discount', { precision: 12, scale: 2 }).notNull().default('0'),
	otherCharges: decimal('other_charges', { precision: 12, scale: 2 }).notNull().default('0'),
	notes: varchar('notes', { length: 200 }),
});

// ==========================================
// 🏬 WAREHOUSE — REQUISITIONS
// ==========================================

export const requisitions = pgTable('requisitions', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id), // Qué sede solicita
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	attendedAt: timestamp('attended_at', { withTimezone: true }),
	areaId: integer('area_id').notNull().references(() => storageAreas.id),
	areaManager: varchar('area_manager', { length: 100 }),
	reference: varchar('reference', { length: 100 }),
	status: varchar('status', { length: 20, enum: ['draft', 'processed', 'voided'] as const })
		.notNull().default('draft'),
	createdBy: varchar('created_by', { length: 100 }),
	processedAt: timestamp('processed_at', { withTimezone: true }),
}, (table) => ({
	branchIdx: index('requisitions_branch_idx').on(table.branchId),
	areaIdx: index('requisitions_area_idx').on(table.areaId),
	statusIdx: index('requisitions_status_idx').on(table.status),
	dateIdx: index('requisitions_date_idx').on(table.createdAt),
}));

export const requisitionLines = pgTable('requisition_lines', {
	id: serial('id').primaryKey(),
	requisitionId: integer('requisition_id').notNull().references(() => requisitions.id, { onDelete: 'cascade' }),
	itemId: integer('item_id').notNull().references(() => items.id),
	requestedQty: decimal('requested_qty', { precision: 12, scale: 3 }).notNull().default('0'),
	servedQty: decimal('served_qty', { precision: 12, scale: 3 }).notNull().default('0'),
	pendingQty: decimal('pending_qty', { precision: 12, scale: 3 }).notNull().default('0'),
	referenceStock: decimal('reference_stock', { precision: 12, scale: 3 }).notNull().default('0'),
	ledgerUnit: varchar('ledger_unit', { length: 30 }),
	costUnit: varchar('cost_unit', { length: 30 }),
});

// ==========================================
// 🏬 WAREHOUSE — STOCK TRANSFERS
// ==========================================

// Traslados de stock entre áreas/almacenes/sucursales.
// sourceBranchId/targetBranchId desnormalizados para reportes cross-branch eficientes.
export const stockTransfers = pgTable('stock_transfers', {
	id: serial('id').primaryKey(),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	sourceAreaId: integer('source_area_id').notNull().references(() => storageAreas.id),
	targetAreaId: integer('target_area_id').notNull().references(() => storageAreas.id),
	sourceBranchId: integer('source_branch_id').notNull().references(() => branches.id),
	targetBranchId: integer('target_branch_id').notNull().references(() => branches.id),
	requisitionId: integer('requisition_id').references(() => requisitions.id),
	reference: varchar('reference', { length: 100 }),
	status: varchar('status', { length: 20, enum: ['draft', 'processed', 'voided'] as const })
		.notNull().default('draft'),
	createdBy: varchar('created_by', { length: 100 }),
	processedAt: timestamp('processed_at', { withTimezone: true }),
}, (table) => ({
	sourceIdx: index('stock_transfers_source_idx').on(table.sourceAreaId),
	targetIdx: index('stock_transfers_target_idx').on(table.targetAreaId),
	sourceBranchIdx: index('stock_transfers_source_branch_idx').on(table.sourceBranchId),
	targetBranchIdx: index('stock_transfers_target_branch_idx').on(table.targetBranchId),
	statusIdx: index('stock_transfers_status_idx').on(table.status),
}));

export const stockTransferLines = pgTable('stock_transfer_lines', {
	id: serial('id').primaryKey(),
	transferId: integer('transfer_id').notNull().references(() => stockTransfers.id, { onDelete: 'cascade' }),
	itemId: integer('item_id').notNull().references(() => items.id),
	ledgerQty: decimal('ledger_qty', { precision: 12, scale: 3 }).notNull(),
	costQty: decimal('cost_qty', { precision: 12, scale: 3 }),
	ledgerUnit: varchar('ledger_unit', { length: 30 }),
	costUnit: varchar('cost_unit', { length: 30 }),
});

// ==========================================
// 🏬 WAREHOUSE — STOCK EXITS
// ==========================================

export const stockExits = pgTable('stock_exits', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	areaId: integer('area_id').notNull().references(() => storageAreas.id),
	exitType: varchar('exit_type', {
		length: 30, enum: [
			'consumption', 'write_off', 'quality_control',
			'kitchen_test', 'invoice_transfer',
			'fruit_cleaning', 'expense', 'customer_return',
		] as const
	}).notNull().default('consumption'),
	concept: varchar('concept', { length: 100 }),
	reason: varchar('reason', { length: 200 }),
	destinationAreaId: integer('destination_area_id').references(() => storageAreas.id),
	date: timestamp('date', { withTimezone: true }).defaultNow(),
	attendant: varchar('attendant', { length: 100 }),
	process: varchar('process', { length: 100 }),
	opReference: varchar('op_reference', { length: 50 }),
	status: varchar('status', { length: 20, enum: ['draft', 'processed', 'voided'] as const })
		.notNull().default('draft'),
	createdBy: varchar('created_by', { length: 100 }),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	processedAt: timestamp('processed_at', { withTimezone: true }),
}, (table) => ({
	branchIdx: index('stock_exits_branch_idx').on(table.branchId),
	areaIdx: index('stock_exits_area_idx').on(table.areaId),
	dateIdx: index('stock_exits_date_idx').on(table.date),
}));

export const stockExitLines = pgTable('stock_exit_lines', {
	id: serial('id').primaryKey(),
	exitId: integer('exit_id').notNull().references(() => stockExits.id, { onDelete: 'cascade' }),
	itemId: integer('item_id').notNull().references(() => items.id),
	exitQty: decimal('exit_qty', { precision: 12, scale: 3 }).notNull(),
	costQty: decimal('cost_qty', { precision: 12, scale: 3 }),
	costValue: decimal('cost_value', { precision: 12, scale: 4 }),
	ledgerUnit: varchar('ledger_unit', { length: 30 }),
	costUnit: varchar('cost_unit', { length: 30 }),
});

// ==========================================
// 🏬 WAREHOUSE — PORTIONINGS
// ==========================================

export const portionings = pgTable('portionings', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	date: timestamp('date', { withTimezone: true }).defaultNow(),
	areaId: integer('area_id').notNull().references(() => storageAreas.id),
	sourceItemId: integer('source_item_id').notNull().references(() => items.id),
	inputQty: decimal('input_qty', { precision: 12, scale: 3 }).notNull(),
	outputQty: decimal('output_qty', { precision: 12, scale: 3 }).notNull().default('0'),
	waste: decimal('waste', { precision: 12, scale: 3 }).notNull().default('0'),
	wastePct: decimal('waste_pct', { precision: 6, scale: 2 }).notNull().default('0'),
	status: varchar('status', { length: 20, enum: ['draft', 'processed', 'voided'] as const })
		.notNull().default('draft'),
	createdBy: varchar('created_by', { length: 100 }),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	processedAt: timestamp('processed_at', { withTimezone: true }),
}, (table) => ({
	branchIdx: index('portionings_branch_idx').on(table.branchId),
}));

export const portioningLines = pgTable('portioning_lines', {
	id: serial('id').primaryKey(),
	portioningId: integer('portioning_id').notNull().references(() => portionings.id, { onDelete: 'cascade' }),
	targetItemId: integer('target_item_id').notNull().references(() => items.id),
	equivalent: decimal('equivalent', { precision: 12, scale: 3 }).notNull(),
	portionCount: decimal('portion_count', { precision: 12, scale: 3 }).notNull(),
	totalWeight: decimal('total_weight', { precision: 12, scale: 3 }),
	unitPrice: decimal('unit_price', { precision: 12, scale: 4 }),
	ledgerUnit: varchar('ledger_unit', { length: 30 }),
});

// ==========================================
// 🏬 WAREHOUSE — INVENTORY ADJUSTMENTS
// ==========================================

export const inventoryAdjustments = pgTable('inventory_adjustments', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	code: varchar('code', { length: 30 }).notNull().unique(),
	areaId: integer('area_id').notNull().references(() => storageAreas.id),
	date: date('date').notNull().default(sql`CURRENT_DATE`),
	status: varchar('status', { length: 20, enum: ['open', 'closed', 'voided'] as const })
		.notNull().default('open'),
	createdBy: varchar('created_by', { length: 100 }),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	processedAt: timestamp('processed_at', { withTimezone: true }),
}, (table) => ({
	branchIdx: index('inventory_adjustments_branch_idx').on(table.branchId),
}));

export const adjustmentLines = pgTable('adjustment_lines', {
	id: serial('id').primaryKey(),
	adjustmentId: integer('adjustment_id').notNull().references(() => inventoryAdjustments.id, { onDelete: 'cascade' }),
	itemId: integer('item_id').notNull().references(() => items.id),
	closingStock: decimal('closing_stock', { precision: 12, scale: 3 }).notNull().default('0'),
	finalStock: decimal('final_stock', { precision: 12, scale: 3 }).notNull().default('0'),
	adjustment: decimal('adjustment', { precision: 12, scale: 3 }).notNull().default('0'),
	// El almacenero registró un conteo para esta línea (aunque coincida con la apertura)
	counted: boolean('counted').default(false).notNull(),
	avgPrice: decimal('avg_price', { precision: 12, scale: 4 }).notNull().default('0'),
	adjustmentValue: decimal('adjustment_value', { precision: 12, scale: 4 }).notNull().default('0'),
});

// ==========================================
// 📊 LEDGER (KARDEX)
// ==========================================

// Kardex global del restaurante: todos los movimientos de todos los almacenes.
export const mainLedger = pgTable('main_ledger', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	warehouseId: integer('warehouse_id').notNull().references(() => warehouses.id),
	itemId: integer('item_id').notNull().references(() => items.id),
	areaId: integer('area_id').notNull().references(() => storageAreas.id),
	recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow(),
	documentType: varchar('document_type', { length: 50 }),
	documentNumber: varchar('document_number', { length: 30 }),
	originDest: varchar('origin_dest', { length: 100 }),
	// Documento que generó el movimiento (purchase, transfer, exit, portioning, adjustment, requisition, order…)
	sourceType: varchar('source_type', { length: 30 }),
	sourceId: varchar('source_id', { length: 40 }),
	entryQty: decimal('entry_qty', { precision: 12, scale: 3 }).notNull().default('0'),
	exitQty: decimal('exit_qty', { precision: 12, scale: 3 }).notNull().default('0'),
	entryPrice: decimal('entry_price', { precision: 12, scale: 4 }).notNull().default('0'),
	exitPrice: decimal('exit_price', { precision: 12, scale: 4 }).notNull().default('0'),
	entryValue: decimal('entry_value', { precision: 12, scale: 2 }).notNull().default('0'),
	exitValue: decimal('exit_value', { precision: 12, scale: 2 }).notNull().default('0'),
	currentStock: decimal('current_stock', { precision: 12, scale: 3 }).notNull().default('0'),
	avgPrice: decimal('avg_price', { precision: 12, scale: 4 }).notNull().default('0'),
}, (table) => ({
	branchIdx: index('main_ledger_branch_idx').on(table.branchId),
	warehouseIdx: index('main_ledger_warehouse_idx').on(table.warehouseId),
	itemIdx: index('main_ledger_item_idx').on(table.itemId),
	areaIdx: index('main_ledger_area_idx').on(table.areaId),
	dateIdx: index('main_ledger_date_idx').on(table.recordedAt),
	sourceIdx: index('main_ledger_source_idx').on(table.sourceType, table.sourceId),
}));

// Kardex por área de almacenamiento (segmentado).
export const areaLedger = pgTable('area_ledger', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	itemId: integer('item_id').notNull().references(() => items.id),
	areaId: integer('area_id').notNull().references(() => storageAreas.id),
	recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow(),
	documentType: varchar('document_type', { length: 50 }),
	documentNumber: varchar('document_number', { length: 30 }),
	originDest: varchar('origin_dest', { length: 100 }),
	sourceType: varchar('source_type', { length: 30 }),
	sourceId: varchar('source_id', { length: 40 }),
	entryQty: decimal('entry_qty', { precision: 12, scale: 3 }).notNull().default('0'),
	exitQty: decimal('exit_qty', { precision: 12, scale: 3 }).notNull().default('0'),
	entryPrice: decimal('entry_price', { precision: 12, scale: 4 }).notNull().default('0'),
	exitPrice: decimal('exit_price', { precision: 12, scale: 4 }).notNull().default('0'),
	entryValue: decimal('entry_value', { precision: 12, scale: 2 }).notNull().default('0'),
	exitValue: decimal('exit_value', { precision: 12, scale: 2 }).notNull().default('0'),
	currentStock: decimal('current_stock', { precision: 12, scale: 3 }).notNull().default('0'),
	avgPrice: decimal('avg_price', { precision: 12, scale: 4 }).notNull().default('0'),
}, (table) => ({
	branchIdx: index('area_ledger_branch_idx').on(table.branchId),
	itemIdx: index('area_ledger_item_idx').on(table.itemId),
	areaIdx: index('area_ledger_area_idx').on(table.areaId),
	dateIdx: index('area_ledger_date_idx').on(table.recordedAt),
	sourceIdx: index('area_ledger_source_idx').on(table.sourceType, table.sourceId),
}));

// ==========================================
// 📊 SNAPSHOTS / PIVOTS
// ==========================================

export const purchasePriceHistory = pgTable('purchase_price_history', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	itemId: integer('item_id').notNull().references(() => items.id),
	supplierId: integer('supplier_id').notNull().references(() => suppliers.id),
	documentId: integer('document_id').notNull().references(() => purchaseDocuments.id),
	purchasePrice: decimal('purchase_price', { precision: 12, scale: 4 }).notNull(),
	qty: decimal('qty', { precision: 12, scale: 3 }).notNull(),
	purchaseDate: date('purchase_date').notNull(),
	currency: varchar('currency', { length: 10 }).notNull().default('PEN'),
});

// Snapshot del stock actual por ítem + área (desnormalizado para performance).
export const stockSnapshot = pgTable('stock_snapshot', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	itemId: integer('item_id').notNull().references(() => items.id),
	areaId: integer('area_id').notNull().references(() => storageAreas.id),
	currentStock: decimal('current_stock', { precision: 12, scale: 3 }).notNull().default('0'),
	avgPrice: decimal('avg_price', { precision: 12, scale: 4 }).notNull().default('0'),
	totalValue: decimal('total_value', { precision: 14, scale: 2 }).notNull().default('0'),
	updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
	itemAreaUnique: uniqueIndex('stock_snapshot_item_area_idx').on(table.itemId, table.areaId),
	branchIdx: index('stock_snapshot_branch_idx').on(table.branchId),
	areaIdx: index('stock_snapshot_area_idx').on(table.areaId),
	itemIdx: index('stock_snapshot_item_idx').on(table.itemId),
}));

export const wasteLog = pgTable('waste_log', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	portioningId: integer('portioning_id').notNull().references(() => portionings.id),
	itemId: integer('item_id').notNull().references(() => items.id),
	areaId: integer('area_id').notNull().references(() => storageAreas.id),
	subcategoryId: integer('subcategory_id').notNull().references(() => itemSubcategories.id),
	date: date('date').notNull(),
	usedQty: decimal('used_qty', { precision: 12, scale: 3 }).notNull(),
	waste: decimal('waste', { precision: 12, scale: 3 }).notNull(),
	wasteValue: decimal('waste_value', { precision: 12, scale: 4 }).notNull(),
	wastePct: decimal('waste_pct', { precision: 6, scale: 2 }).notNull(),
	unit: varchar('unit', { length: 30 }),
}, (table) => ({
	branchIdx: index('waste_log_branch_idx').on(table.branchId),
	dateIdx: index('waste_log_date_idx').on(table.date),
	areaIdx: index('waste_log_area_idx').on(table.areaId),
}));

// ==========================================
// 🍳 RECIPES & SALES DISCHARGE
// ==========================================

// Receta de un producto: qué insumos y en qué cantidad se consumen al prepararlo.
// Las recetas son GLOBALES (compartidas entre sucursales).
// El área de producción por sucursal se configura en branch_recipe_areas.
export const recipes = pgTable('recipes', {
	id: serial('id').primaryKey(),
	productId: integer('product_id').references(() => products.id),
	producedItemId: integer('produced_item_id').references(() => items.id),
	type: varchar('type', { length: 30 }).default('sales').notNull(),
	name: varchar('name', { length: 200 }),
	preparation: text('preparation'),
	servings: decimal('servings', { precision: 8, scale: 3 }).notNull().default('1'),
	yieldPct: decimal('yield_pct', { precision: 6, scale: 2 }).notNull().default('100'),
	isActive: boolean('is_active').default(true).notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	updatedAt: timestamp('updated_at', { withTimezone: true }),
}, (table) => ({
	productIdx: index('recipes_product_idx').on(table.productId),
	producedItemIdx: index('recipes_produced_item_idx').on(table.producedItemId),
}));

export const recipeLines = pgTable('recipe_lines', {
	id: serial('id').primaryKey(),
	recipeId: integer('recipe_id').notNull().references(() => recipes.id, { onDelete: 'cascade' }),
	itemId: integer('item_id').notNull().references(() => items.id),
	qty: decimal('qty', { precision: 12, scale: 4 }).notNull(),
	unit: varchar('unit', { length: 30 }).notNull(),
	isCost: boolean('is_cost').default(false).notNull(),
	isOptional: boolean('is_optional').default(false).notNull(),
	notes: varchar('notes', { length: 200 }),
}, (table) => ({
	recipeItemUnique: uniqueIndex('recipe_lines_recipe_item_idx').on(table.recipeId, table.itemId),
	recipeIdx: index('recipe_lines_recipe_idx').on(table.recipeId),
	itemIdx: index('recipe_lines_item_idx').on(table.itemId),
}));

// Mapeo de área de producción por sucursal y producto.
// Determina de qué área de almacén se descuenta el stock cuando se vende
// un producto en una sucursal específica.
export const branchRecipeAreas = pgTable('branch_recipe_areas', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id, { onDelete: 'cascade' }),
	productId: integer('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
	areaId: integer('area_id').notNull().references(() => storageAreas.id),
}, (table) => ({
	branchProductUnique: uniqueIndex('branch_recipe_areas_unique_idx').on(table.branchId, table.productId),
	branchIdx: index('branch_recipe_areas_branch_idx').on(table.branchId),
	productIdx: index('branch_recipe_areas_product_idx').on(table.productId),
}));

export const batches = pgTable('batches', {
	id: serial('id').primaryKey(),
	itemId: integer('item_id').notNull().references(() => items.id),
	areaId: integer('area_id').notNull().references(() => storageAreas.id),
	documentId: integer('document_id').references(() => purchaseDocuments.id),
	batchNumber: varchar('batch_number', { length: 50 }),
	initialQty: decimal('initial_qty', { precision: 12, scale: 3 }).notNull(),
	currentQty: decimal('current_qty', { precision: 12, scale: 3 }).notNull(),
	entryDate: date('entry_date').notNull().default(sql`CURRENT_DATE`),
	expiryDate: date('expiry_date'),
	status: varchar('status', { length: 20, enum: ['active', 'expiring_soon', 'expired', 'depleted', 'voided'] as const })
		.notNull().default('active'),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
	itemIdx: index('batches_item_idx').on(table.itemId),
	areaIdx: index('batches_area_idx').on(table.areaId),
	statusIdx: index('batches_status_idx').on(table.status),
	expiryIdx: index('batches_expiry_idx').on(table.expiryDate),
}));

// Descarga de stock generada automáticamente al procesar un pedido.
// Se dispara cuando order.status cambia a 'preparing'.
// Usa branch_recipe_areas para saber de qué área descontar por sucursal.
export const salesDischarge = pgTable('sales_discharge', {
	id: serial('id').primaryKey(),
	orderId: varchar('order_id', { length: 12 }).notNull().references(() => orders.id).unique(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	areaId: integer('area_id').references(() => storageAreas.id),
	date: timestamp('date', { withTimezone: true }).defaultNow(),
	status: varchar('status', { length: 20, enum: ['draft', 'processed', 'voided'] as const })
		.notNull().default('draft'),
	totalCost: decimal('total_cost', { precision: 12, scale: 4 }).notNull().default('0'),
	createdBy: varchar('created_by', { length: 100 }),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	processedAt: timestamp('processed_at', { withTimezone: true }),
}, (table) => ({
	orderIdx: index('sales_discharge_order_idx').on(table.orderId),
	branchIdx: index('sales_discharge_branch_idx').on(table.branchId),
	areaIdx: index('sales_discharge_area_idx').on(table.areaId),
	statusIdx: index('sales_discharge_status_idx').on(table.status),
	branchDateIdx: index('sales_discharge_branch_date_idx').on(table.branchId, table.date),
}));

export const salesDischargeLines = pgTable('sales_discharge_lines', {
	id: serial('id').primaryKey(),
	// Ítem del pedido y su cantidad al descontar: congela la receta usada (cambiarla después no
	// reescribe lo ya vendido); null en descargas anteriores a 0115
	orderItemId: integer('order_item_id'),
	orderItemQty: integer('order_item_qty'),
	dischargeId: integer('discharge_id').notNull().references(() => salesDischarge.id, { onDelete: 'cascade' }),
	itemId: integer('item_id').notNull().references(() => items.id),
	recipeId: integer('recipe_id').references(() => recipes.id), // nullable: null cuando la descarga proviene de extra directo (item)
	areaId: integer('area_id').references(() => storageAreas.id),
	qty: decimal('qty', { precision: 12, scale: 4 }).notNull(),
	unit: varchar('unit', { length: 30 }),
	avgPrice: decimal('avg_price', { precision: 12, scale: 4 }).notNull().default('0'),
	lineCost: decimal('line_cost', { precision: 12, scale: 4 }).notNull().default('0'),
}, (table) => ({
	dischargeIdx: index('sales_discharge_lines_discharge_idx').on(table.dischargeId),
	itemIdx: index('sales_discharge_lines_item_idx').on(table.itemId),
	areaIdx: index('sales_discharge_lines_area_idx').on(table.areaId),
}));

// ==========================================
// 💵 CAJA — GESTIÓN DE SESIONES Y MOVIMIENTOS
// ==========================================

export const cashRegisters = pgTable('cash_registers', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	// Dueño/creador de la caja (se asigna automáticamente al usuario que la crea).
	userId: integer('user_id').references(() => users.id),
	name: varchar('name', { length: 100 }).notNull(),
	// Tipo de cambio de la caja, registrado por quien la crea (editable).
	exchangeRate: decimal('exchange_rate', { precision: 8, scale: 4 }).notNull().default('1'),
	// Impresora de los reportes del cierre (arqueo, paloteo, anulaciones): con la activación
	// CLOSE_AUTO_PRINT_REPORTS se imprimen ahí sin preguntar.
	reportPrinterId: integer('report_printer_id').references(() => printers.id, { onDelete: 'set null' }),
	// Correos que reciben los reportes del cierre (liquidación, paloteo y anulaciones en PDF).
	reportEmails: jsonb('report_emails').$type<string[]>().default([]).notNull(),
	isActive: boolean('is_active').default(true).notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	updatedAt: timestamp('updated_at', { withTimezone: true }),
}, (table) => ({
	branchIdx: index('cash_registers_branch_idx').on(table.branchId),
	userIdx: index('cash_registers_user_idx').on(table.userId),
}));

export const cashSessions = pgTable('cash_sessions', {
	id: serial('id').primaryKey(),
	registerId: integer('register_id').references(() => cashRegisters.id),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	// Cajero del turno, capturado al abrir (denormalizado desde cash_registers.userId para histórico)
	userId: integer('user_id').references(() => users.id),
	// Correlativo del turno: YY + 7 dígitos (ej: '260000001'), reiniciado cada año por sucursal.
	// El código NO es único global (se repite entre sucursales); la unicidad es por (branchId, code).
	code: varchar('code', { length: 30 }).notNull(),
	year: integer('year'), // año del correlativo (para el reinicio anual)
	sequence: integer('sequence'), // secuencia cruda por (sucursal, año)
	openedBy: varchar('opened_by', { length: 100 }).notNull(),
	closedBy: varchar('closed_by', { length: 100 }),
	openingBalance: decimal('opening_balance', { precision: 12, scale: 2 }).notNull().default('0'),
	openingBalanceForeign: decimal('opening_balance_foreign', { precision: 12, scale: 2 }).notNull().default('0'),
	closingBalance: decimal('closing_balance', { precision: 12, scale: 2 }),
	// sum of all income movements
	totalIncome: decimal('total_income', { precision: 12, scale: 2 }).notNull().default('0'),
	// sum of all expense + withdrawal movements
	totalExpense: decimal('total_expense', { precision: 12, scale: 2 }).notNull().default('0'),
	// opening + totalIncome - totalExpense (calculated on each movement)
	expectedBalance: decimal('expected_balance', { precision: 12, scale: 2 }).notNull().default('0'),
	// closingBalance - expectedBalance (filled on close)
	difference: decimal('difference', { precision: 12, scale: 2 }),
	// Conteo del cierre por medio de pago: efectivo (agrupado) y cada medio no efectivo, con lo que
	// hay en el sistema (expected), lo contado/declarado (counted) y la diferencia. Null en turnos antiguos.
	closingBreakdown: jsonb('closing_breakdown').$type<{
		mode: 'blind' | 'declared';
		methods: { method: string; isCash: boolean; expected: string; counted: string; difference: string }[];
		denominations?: { currency: 'PEN' | 'USD'; counts: Record<string, number>; total: number }[];
	}>(),
	status: varchar('status', { length: 20, enum: ['open', 'closed'] as const }).notNull().default('open'),
	notes: varchar('notes', { length: 300 }),
	openedAt: timestamp('opened_at', { withTimezone: true }).defaultNow(),
	closedAt: timestamp('closed_at', { withTimezone: true }),
}, (table) => ({
	branchCodeUnique: uniqueIndex('cash_sessions_branch_code_idx').on(table.branchId, table.code),
	branchYearSeqUnique: uniqueIndex('cash_sessions_branch_year_seq_idx').on(table.branchId, table.year, table.sequence),
	branchIdx: index('cash_sessions_branch_idx').on(table.branchId),
	registerIdx: index('cash_sessions_register_idx').on(table.registerId),
	userIdx: index('cash_sessions_user_idx').on(table.userId),
	statusIdx: index('cash_sessions_status_idx').on(table.status),
	openedAtIdx: index('cash_sessions_opened_at_idx').on(table.openedAt),
}));

// Equipo (navegador) vinculado a una caja. El token lo guarda el equipo; aquí solo su hash SHA-256.
export const cashTerminals = pgTable('cash_terminals', {
	id: serial('id').primaryKey(),
	registerId: integer('register_id').notNull().references(() => cashRegisters.id),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	name: varchar('name', { length: 100 }),
	tokenHash: varchar('token_hash', { length: 64 }).notNull(),
	pairedById: integer('paired_by_id').references(() => users.id),
	pairedAt: timestamp('paired_at', { withTimezone: true }).defaultNow(),
	lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
	revokedAt: timestamp('revoked_at', { withTimezone: true }),
	revokedById: integer('revoked_by_id').references(() => users.id),
}, (table) => ({
	tokenHashUnique: uniqueIndex('cash_terminals_token_hash_idx').on(table.tokenHash),
	registerIdx: index('cash_terminals_register_idx').on(table.registerId),
	branchIdx: index('cash_terminals_branch_idx').on(table.branchId),
}));

// Usuarios que continúan un turno abierto por otro (sucursal con turno compartido, branches.shared_cash_session).
// El dueño del turno sigue en cash_sessions.user_id; aquí solo quienes se unieron.
export const cashSessionParticipants = pgTable('cash_session_participants', {
	id: serial('id').primaryKey(),
	sessionId: integer('session_id').notNull().references(() => cashSessions.id),
	userId: integer('user_id').notNull().references(() => users.id),
	joinedAt: timestamp('joined_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
	sessionUserUnique: uniqueIndex('cash_session_participants_session_user_idx').on(table.sessionId, table.userId),
	userIdx: index('cash_session_participants_user_idx').on(table.userId),
}));

// Código de vinculación de un equipo: PIN de 6 dígitos o enlace (token), de un solo uso y con vencimiento.
export const cashTerminalPairingCodes = pgTable('cash_terminal_pairing_codes', {
	id: serial('id').primaryKey(),
	registerId: integer('register_id').notNull().references(() => cashRegisters.id),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	codeHash: varchar('code_hash', { length: 64 }).notNull(),
	tokenHash: varchar('token_hash', { length: 64 }).notNull(),
	createdById: integer('created_by_id').references(() => users.id),
	expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
	usedAt: timestamp('used_at', { withTimezone: true }),
	terminalId: integer('terminal_id').references(() => cashTerminals.id),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
	tokenHashUnique: uniqueIndex('cash_terminal_pairing_codes_token_hash_idx').on(table.tokenHash),
	codeHashIdx: index('cash_terminal_pairing_codes_code_hash_idx').on(table.codeHash),
	registerIdx: index('cash_terminal_pairing_codes_register_idx').on(table.registerId),
}));

// Autorización remota para cerrar un turno con pedidos abiertos: el supervisor valida su contraseña
// en su celular (enlace con token) y la API genera un código de 6 dígitos de un solo uso para el cajero.
export const cashCloseAuthorizations = pgTable('cash_close_authorizations', {
	id: serial('id').primaryKey(),
	sessionId: integer('session_id').notNull().references(() => cashSessions.id),
	requestTokenHash: varchar('request_token_hash', { length: 64 }).notNull(),
	requestedById: integer('requested_by_id').references(() => users.id),
	status: varchar('status', { length: 20, enum: ['pending', 'approved', 'used', 'locked'] as const }).notNull().default('pending'),
	codeHash: varchar('code_hash', { length: 64 }),
	approvedById: integer('approved_by_id').references(() => users.id),
	approvedAt: timestamp('approved_at', { withTimezone: true }),
	usedAt: timestamp('used_at', { withTimezone: true }),
	// Intentos fallidos (contraseña del supervisor o código del cajero); al llegar al tope queda bloqueada
	failedAttempts: integer('failed_attempts').notNull().default(0),
	expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
	requestTokenHashUnique: uniqueIndex('cash_close_authorizations_request_token_hash_idx').on(table.requestTokenHash),
	sessionIdx: index('cash_close_authorizations_session_idx').on(table.sessionId),
}));

export const cashMovements = pgTable('cash_movements', {
	id: serial('id').primaryKey(),
	sessionId: integer('session_id').notNull().references(() => cashSessions.id),
	// income = dinero que entra; expense = gasto; withdrawal = retiro de fondo; deposit = depósito adicional
	movementType: varchar('movement_type', { length: 20, enum: ['income', 'expense', 'withdrawal', 'deposit'] as const }).notNull(),
	concept: varchar('concept', { length: 200 }).notNull(),
	amount: decimal('amount', { precision: 12, scale: 2 }).notNull(),
	paymentMethod: varchar('payment_method', { length: 100 }),
	// Retención del método de pago (ej. comisión de Izipay) congelada al momento del cobro,
	// desde payment_methods.retentionPercentage. `amount` es SIEMPRE lo que pagó el cliente
	// (no incluye la retención); `retentionAmount` es lo que el negocio no recibe neto de
	// ese cobro — informativo para reportes, no se descuenta de `amount`.
	retentionPercentage: decimal('retention_percentage', { precision: 5, scale: 2 }).default('0.00').notNull(),
	retentionAmount: decimal('retention_amount', { precision: 12, scale: 2 }).default('0.00').notNull(),
	tipAmount: decimal('tip_amount', { precision: 12, scale: 2 }).default('0.00').notNull(),
	// Congelado al crear: ¿este movimiento afecta el efectivo físico? (resuelto desde payment_methods.isCash)
	// Nullable: en movimientos antiguos (null) el arqueo cae al reconocimiento por texto.
	isCash: boolean('is_cash'),
	orderId: varchar('order_id', { length: 12 }).references(() => orders.id),
	splitId: integer('split_id').references(() => orderSplits.id), // cuenta/split del pedido (ingreso por split)
	reference: varchar('reference', { length: 100 }),
	// Categoría del movimiento manual (reasons cash_expense / cash_income); null en ventas y ajustes automáticos
	reasonId: integer('reason_id').references(() => reasons.id, { onDelete: 'set null' }),
	// Recibo numerado de caja (solo movimientos manuales: RI-2026-00001, RE-2026-00001, RT-..., DP-...)
	receiptNumber: varchar('receipt_number', { length: 30 }),
	// Beneficiario y comprobante sustentatorio del movimiento manual (opcionales)
	beneficiaryName: varchar('beneficiary_name', { length: 150 }),
	beneficiaryDoc: varchar('beneficiary_doc', { length: 25 }),
	supportingDocType: varchar('supporting_doc_type', { length: 30 }), // boleta | factura | rxh | vale | ticket | otro
	supportingDocNumber: varchar('supporting_doc_number', { length: 40 }),
	// Anulación controlada de movimiento manual (no se borra físicamente; se excluye del arqueo)
	voidedAt: timestamp('voided_at', { withTimezone: true }),
	voidedBy: varchar('voided_by', { length: 100 }),
	voidReason: varchar('void_reason', { length: 200 }),
	voidAuthorizedById: integer('void_authorized_by_id').references(() => users.id, { onDelete: 'set null' }),
	// Multimoneda: cuando el pago/movimiento físico se recibió en divisa extranjera (ej. USD)
	originalCurrency: varchar('original_currency', { length: 3 }),
	originalAmount: decimal('original_amount', { precision: 12, scale: 2 }),
	appliedExchangeRate: decimal('applied_exchange_rate', { precision: 12, scale: 6 }),
	createdBy: varchar('created_by', { length: 100 }),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
	sessionIdx: index('cash_movements_session_idx').on(table.sessionId),
	typeIdx: index('cash_movements_type_idx').on(table.movementType),
	orderIdx: index('cash_movements_order_idx').on(table.orderId),
	receiptIdx: index('cash_movements_receipt_number_idx').on(table.receiptNumber),
	// Los reportes de caja filtran el histórico global por rango de fechas
	createdAtIdx: index('cash_movements_created_at_idx').on(table.createdAt),
}));

// Contador atómico de recibos manuales de caja por (sucursal, año, prefijo RI/RE/RT/DP).
export const cashMovementSequences = pgTable('cash_movement_sequences', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	year: integer('year').notNull(),
	prefix: varchar('prefix', { length: 5 }).notNull(), // RI | RE | RT | DP
	lastSequence: integer('last_sequence').notNull().default(0),
}, (table) => ({
	branchYearPrefixUnique: uniqueIndex('cash_movement_sequences_branch_year_prefix_idx').on(table.branchId, table.year, table.prefix),
}));

// Contador atómico del correlativo de turnos de caja por (sucursal, año).
// Se incrementa dentro de la transacción de apertura para evitar duplicados/huecos.
// El correlativo se reinicia cada año por sucursal.
export const cashSessionSequences = pgTable('cash_session_sequences', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	year: integer('year').notNull(),
	lastSequence: integer('last_sequence').notNull().default(0),
}, (table) => ({
	branchYearUnique: uniqueIndex('cash_session_sequences_branch_year_idx').on(table.branchId, table.year),
}));

export const exchangeRate = pgTable("exchange_rate", {
	id: serial("id").primaryKey(),
	dateExchangeRate: date("date_exchange_rate").notNull(),
	currencyFrom: varchar("currency_from", { length: 3 }).notNull(),
	currencyTo: varchar("currency_to", { length: 3 }).notNull(),
	buyExchangeRate: decimal("buy_exchange_rate", { precision: 18, scale: 6 }),
	sellExchangeRate: decimal("sell_exchange_rate", { precision: 18, scale: 6 }),
	hotelExchangeRate: decimal("hotel_exchange_rate", { precision: 18, scale: 6 }),
	officialExchangeRate: decimal("official_exchange_rate", { precision: 18, scale: 6 }),

	branchId: integer("branch_id").references(() => branches.id),
	userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),

	createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true })
});

// ==========================================
// ⚙️ SUPPORT — SETTINGS & AUDIT
// ==========================================

export const systemSettings = pgTable('system_settings', {
	key: varchar('key', { length: 100 }).primaryKey(),
	value: text('value').notNull(),
	description: varchar('description', { length: 255 }),
	updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
	userId: integer('user_id').references(() => users.id),
});

export const auditLog = pgTable('audit_log', {
	id: bigserial('id', { mode: 'number' }).primaryKey(),
	tableName: varchar('table_name', { length: 100 }).notNull(),
	operation: varchar('operation', { length: 20, enum: ['INSERT', 'UPDATE', 'DELETE', 'PROCESS', 'VOID', 'ADJUST'] as const }).notNull(),
	recordId: integer('record_id'),
	beforeData: jsonb('before_data'),
	afterData: jsonb('after_data'),
	userId: integer('user_id').references(() => users.id),
	userName: varchar('user_name', { length: 100 }),
	module: varchar('module', { length: 100 }),
	description: varchar('description', { length: 300 }),
	ipAddress: varchar('ip_address', { length: 45 }),
	// Ubicación del dispositivo (login y apertura/cierre de caja). geo_status: ok | denied | unavailable | timeout
	latitude: decimal('latitude', { precision: 10, scale: 7 }),
	longitude: decimal('longitude', { precision: 10, scale: 7 }),
	geoAccuracy: integer('geo_accuracy'), // metros
	geoStatus: varchar('geo_status', { length: 20 }),
	distanceToBranch: integer('distance_to_branch'), // metros a la sucursal (si tiene coordenadas)
	geoCapturedAt: timestamp('geo_captured_at', { withTimezone: true }), // cuándo tomó la posición el dispositivo
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
}, (table) => ({
	tableIdx: index('audit_log_table_idx').on(table.tableName),
	dateIdx: index('audit_log_date_idx').on(table.createdAt),
	userIdx: index('audit_log_user_idx').on(table.userId),
	moduleIdx: index('audit_log_module_idx').on(table.module),
	recordIdx: index('audit_log_record_idx').on(table.tableName, table.recordId),
}));

// ==========================================
// 🔗 RELATIONS — WAREHOUSE
// ==========================================

export const measurementUnitsRelations = relations(measurementUnits, ({ many }) => ({
	itemsAsLedger: many(items, { relationName: 'ledgerUnit' }),
	itemsAsCost: many(items, { relationName: 'costUnit' }),
}));

export const itemCategoriesRelations = relations(itemCategories, ({ many }) => ({
	subcategories: many(itemSubcategories),
}));

export const itemSubcategoriesRelations = relations(itemSubcategories, ({ one, many }) => ({
	category: one(itemCategories, { fields: [itemSubcategories.categoryId], references: [itemCategories.id] }),
	items: many(items),
}));

export const warehousesRelations = relations(warehouses, ({ one, many }) => ({
	branch: one(branches, { fields: [warehouses.branchId], references: [branches.id] }),
	storageAreas: many(storageAreas),
}));

export const storageAreasRelations = relations(storageAreas, ({ one, many }) => ({
	warehouse: one(warehouses, { fields: [storageAreas.warehouseId], references: [warehouses.id] }),
	itemAssignments: many(itemAreaAssignments),
	purchaseDocuments: many(purchaseDocuments),
	requisitions: many(requisitions),
	stockExits: many(stockExits),
	portionings: many(portionings),
	mainLedger: many(mainLedger),
	areaLedger: many(areaLedger),
}));

export const suppliersRelations = relations(suppliers, ({ many }) => ({
	purchaseDocuments: many(purchaseDocuments),
}));

export const itemsRelations = relations(items, ({ one, many }) => ({
	subcategory: one(itemSubcategories, { fields: [items.subcategoryId], references: [itemSubcategories.id] }),
	ledgerUnitRef: one(measurementUnits, { fields: [items.ledgerUnitId], references: [measurementUnits.id], relationName: 'ledgerUnit' }),
	costUnitRef: one(measurementUnits, { fields: [items.costUnitId], references: [measurementUnits.id], relationName: 'costUnit' }),
	areaAssignments: many(itemAreaAssignments),
	recipeLines: many(recipeLines),
	batches: many(batches),
}));

export const itemAreaAssignmentsRelations = relations(itemAreaAssignments, ({ one }) => ({
	item: one(items, { fields: [itemAreaAssignments.itemId], references: [items.id] }),
	area: one(storageAreas, { fields: [itemAreaAssignments.areaId], references: [storageAreas.id] }),
}));

export const purchaseDocumentsRelations = relations(purchaseDocuments, ({ one, many }) => ({
	branch: one(branches, { fields: [purchaseDocuments.branchId], references: [branches.id] }),
	supplier: one(suppliers, { fields: [purchaseDocuments.supplierId], references: [suppliers.id] }),
	area: one(storageAreas, { fields: [purchaseDocuments.areaId], references: [storageAreas.id] }),
	lines: many(purchaseDocumentLines),
	batches: many(batches),
}));

export const requisitionsRelations = relations(requisitions, ({ one, many }) => ({
	branch: one(branches, { fields: [requisitions.branchId], references: [branches.id] }),
	area: one(storageAreas, { fields: [requisitions.areaId], references: [storageAreas.id] }),
	lines: many(requisitionLines),
	stockTransfers: many(stockTransfers),
}));

export const stockTransfersRelations = relations(stockTransfers, ({ one, many }) => ({
	sourceArea: one(storageAreas, { fields: [stockTransfers.sourceAreaId], references: [storageAreas.id] }),
	targetArea: one(storageAreas, { fields: [stockTransfers.targetAreaId], references: [storageAreas.id] }),
	sourceBranch: one(branches, { fields: [stockTransfers.sourceBranchId], references: [branches.id] }),
	targetBranch: one(branches, { fields: [stockTransfers.targetBranchId], references: [branches.id] }),
	requisition: one(requisitions, { fields: [stockTransfers.requisitionId], references: [requisitions.id] }),
	lines: many(stockTransferLines),
}));

export const stockExitsRelations = relations(stockExits, ({ one, many }) => ({
	branch: one(branches, { fields: [stockExits.branchId], references: [branches.id] }),
	area: one(storageAreas, { fields: [stockExits.areaId], references: [storageAreas.id] }),
	lines: many(stockExitLines),
}));

export const portioningsRelations = relations(portionings, ({ one, many }) => ({
	branch: one(branches, { fields: [portionings.branchId], references: [branches.id] }),
	area: one(storageAreas, { fields: [portionings.areaId], references: [storageAreas.id] }),
	sourceItem: one(items, { fields: [portionings.sourceItemId], references: [items.id] }),
	lines: many(portioningLines),
}));

export const inventoryAdjustmentsRelations = relations(inventoryAdjustments, ({ one, many }) => ({
	branch: one(branches, { fields: [inventoryAdjustments.branchId], references: [branches.id] }),
	area: one(storageAreas, { fields: [inventoryAdjustments.areaId], references: [storageAreas.id] }),
	lines: many(adjustmentLines),
}));

export const recipesRelations = relations(recipes, ({ one, many }) => ({
	product: one(products, { fields: [recipes.productId], references: [products.id] }),
	producedItem: one(items, { fields: [recipes.producedItemId], references: [items.id] }),
	lines: many(recipeLines),
	branchAreas: many(branchRecipeAreas),
}));

export const recipeLinesRelations = relations(recipeLines, ({ one }) => ({
	recipe: one(recipes, { fields: [recipeLines.recipeId], references: [recipes.id] }),
	item: one(items, { fields: [recipeLines.itemId], references: [items.id] }),
}));

export const branchRecipeAreasRelations = relations(branchRecipeAreas, ({ one }) => ({
	branch: one(branches, { fields: [branchRecipeAreas.branchId], references: [branches.id] }),
	product: one(products, { fields: [branchRecipeAreas.productId], references: [products.id] }),
	area: one(storageAreas, { fields: [branchRecipeAreas.areaId], references: [storageAreas.id] }),
}));

export const batchesRelations = relations(batches, ({ one }) => ({
	item: one(items, { fields: [batches.itemId], references: [items.id] }),
	area: one(storageAreas, { fields: [batches.areaId], references: [storageAreas.id] }),
	document: one(purchaseDocuments, { fields: [batches.documentId], references: [purchaseDocuments.id] }),
}));

export const salesDischargeRelations = relations(salesDischarge, ({ one, many }) => ({
	order: one(orders, { fields: [salesDischarge.orderId], references: [orders.id] }),
	branch: one(branches, { fields: [salesDischarge.branchId], references: [branches.id] }),
	area: one(storageAreas, { fields: [salesDischarge.areaId], references: [storageAreas.id] }),
	lines: many(salesDischargeLines),
}));

export const salesDischargeLinesRelations = relations(salesDischargeLines, ({ one }) => ({
	discharge: one(salesDischarge, { fields: [salesDischargeLines.dischargeId], references: [salesDischarge.id] }),
	item: one(items, { fields: [salesDischargeLines.itemId], references: [items.id] }),
	recipe: one(recipes, { fields: [salesDischargeLines.recipeId], references: [recipes.id] }),
	area: one(storageAreas, { fields: [salesDischargeLines.areaId], references: [storageAreas.id] }),
}));

export const cashRegistersRelations = relations(cashRegisters, ({ one, many }) => ({
	branch: one(branches, { fields: [cashRegisters.branchId], references: [branches.id] }),
	user: one(users, { fields: [cashRegisters.userId], references: [users.id] }),
	sessions: many(cashSessions),
}));

export const cashSessionsRelations = relations(cashSessions, ({ one, many }) => ({
	register: one(cashRegisters, { fields: [cashSessions.registerId], references: [cashRegisters.id] }),
	branch: one(branches, { fields: [cashSessions.branchId], references: [branches.id] }),
	user: one(users, { fields: [cashSessions.userId], references: [users.id] }),
	movements: many(cashMovements),
}));

export const cashMovementsRelations = relations(cashMovements, ({ one }) => ({
	session: one(cashSessions, { fields: [cashMovements.sessionId], references: [cashSessions.id] }),
	order: one(orders, { fields: [cashMovements.orderId], references: [orders.id] }),
}));

export const productsWarehouseRelations = relations(products, ({ many }) => ({
	recipes: many(recipes),
	branchRecipeAreas: many(branchRecipeAreas),
}));

export const ordersWarehouseRelations = relations(orders, ({ one }) => ({
	salesDischarge: one(salesDischarge, { fields: [orders.id], references: [salesDischarge.orderId] }),
}));

// ==========================================
// 🔒 CIERRE MENSUAL DE STOCK
// ==========================================

// Cierre de un mes: congela los saldos por insumo y área al último día del mes. Después del cierre
// no se procesan compras con fecha de ingreso de ese mes ni se anulan documentos procesados en él.
export const stockPeriodClosings = pgTable('stock_period_closings', {
	id: serial('id').primaryKey(),
	period: varchar('period', { length: 7 }).notNull().unique(),
	periodEnd: date('period_end').notNull(),
	totalValue: decimal('total_value', { precision: 14, scale: 2 }).notNull().default('0'),
	closedBy: varchar('closed_by', { length: 100 }),
	closedAt: timestamp('closed_at', { withTimezone: true }).defaultNow(),
});

export const stockPeriodBalances = pgTable('stock_period_balances', {
	id: serial('id').primaryKey(),
	closingId: integer('closing_id').notNull().references(() => stockPeriodClosings.id, { onDelete: 'cascade' }),
	branchId: integer('branch_id').notNull(),
	areaId: integer('area_id').notNull(),
	itemId: integer('item_id').notNull(),
	qty: decimal('qty', { precision: 12, scale: 3 }).notNull(),
	avgPrice: decimal('avg_price', { precision: 12, scale: 4 }).notNull().default('0'),
	value: decimal('value', { precision: 14, scale: 2 }).notNull().default('0'),
}, (table) => ({
	closingIdx: index('stock_period_balances_closing_idx').on(table.closingId),
}));

// ==========================================
// 📝 ÓRDENES DE COMPRA
// ==========================================

// Orden de compra (Purchase Order de ERPNext): lo pedido al proveedor. Se recibe con uno o varios
// documentos de compra (recepción parcial) con tolerancia de exceso configurable.
export const purchaseOrders = pgTable('purchase_orders', {
	id: serial('id').primaryKey(),
	branchId: integer('branch_id').notNull().references(() => branches.id),
	supplierId: integer('supplier_id').notNull().references(() => suppliers.id),
	areaId: integer('area_id').notNull().references(() => storageAreas.id),
	status: varchar('status', { length: 20, enum: ['draft', 'approved', 'partially_received', 'received', 'closed', 'cancelled'] as const })
		.notNull().default('draft'),
	expectedDate: date('expected_date'),
	currency: varchar('currency', { length: 10 }).notNull().default('PEN'),
	exchangeRate: decimal('exchange_rate', { precision: 8, scale: 4 }).notNull().default('1'),
	total: decimal('total', { precision: 12, scale: 2 }).notNull().default('0'),
	notes: varchar('notes', { length: 255 }),
	source: varchar('source', { length: 30 }),
	createdBy: varchar('created_by', { length: 100 }),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	approvedAt: timestamp('approved_at', { withTimezone: true }),
	closedAt: timestamp('closed_at', { withTimezone: true }),
}, (table) => ({
	branchIdx: index('purchase_orders_branch_idx').on(table.branchId),
	statusIdx: index('purchase_orders_status_idx').on(table.status),
}));

export const purchaseOrderLines = pgTable('purchase_order_lines', {
	id: serial('id').primaryKey(),
	orderId: integer('order_id').notNull().references(() => purchaseOrders.id, { onDelete: 'cascade' }),
	itemId: integer('item_id').notNull().references(() => items.id),
	qty: decimal('qty', { precision: 12, scale: 3 }).notNull(),
	unitPrice: decimal('unit_price', { precision: 12, scale: 4 }).notNull().default('0'),
	receivedQty: decimal('received_qty', { precision: 12, scale: 3 }).notNull().default('0'),
}, (table) => ({
	orderIdx: index('purchase_order_lines_order_idx').on(table.orderId),
}));

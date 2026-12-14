-- Bloque 2B: Delivery Pro (Zonas/Tarifas · Despacho y Liquidación de Motorizados · Pedidos Programados)
-- Migración 100% aditiva (IF NOT EXISTS)

CREATE TABLE IF NOT EXISTS "delivery_zones" (
  "id" serial PRIMARY KEY NOT NULL,
  "branch_id" integer NOT NULL REFERENCES "branches"("id") ON DELETE CASCADE,
  "name" varchar(100) NOT NULL,
  "code" varchar(30),
  "delivery_fee" numeric(10, 2) DEFAULT '0.00' NOT NULL,
  "free_delivery_threshold" numeric(10, 2),
  "min_order_amount" numeric(10, 2),
  "estimated_minutes" integer DEFAULT 30 NOT NULL,
  "coverage_notes" text,
  "is_active" boolean DEFAULT true NOT NULL,
  "sort_order" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "delivery_zones_branch_idx" ON "delivery_zones" ("branch_id", "is_active");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "driver_settlements" (
  "id" serial PRIMARY KEY NOT NULL,
  "branch_id" integer NOT NULL REFERENCES "branches"("id") ON DELETE CASCADE,
  "cash_session_id" integer REFERENCES "cash_sessions"("id") ON DELETE SET NULL,
  "driver_id" integer NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
  "settlement_number" varchar(30) NOT NULL UNIQUE,
  "orders_count" integer DEFAULT 0 NOT NULL,
  "total_sales" numeric(12, 2) DEFAULT '0.00' NOT NULL,
  "cash_orders_total" numeric(12, 2) DEFAULT '0.00' NOT NULL,
  "digital_orders_total" numeric(12, 2) DEFAULT '0.00' NOT NULL,
  "cash_float_given" numeric(12, 2) DEFAULT '0.00' NOT NULL,
  "expected_cash" numeric(12, 2) DEFAULT '0.00' NOT NULL,
  "declared_cash" numeric(12, 2) DEFAULT '0.00' NOT NULL,
  "difference" numeric(12, 2) DEFAULT '0.00' NOT NULL,
  "driver_commission_total" numeric(12, 2) DEFAULT '0.00' NOT NULL,
  "notes" text,
  "settled_by_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "settled_at" timestamp with time zone DEFAULT now() NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "driver_settlements_branch_date_idx" ON "driver_settlements" ("branch_id", "settled_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "driver_settlements_driver_idx" ON "driver_settlements" ("driver_id", "settled_at");
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "delivery_zone_id" integer REFERENCES "delivery_zones"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "dispatched_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "delivered_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "driver_cash_float" numeric(10, 2) DEFAULT '0.00' NOT NULL;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "driver_settlement_id" integer REFERENCES "driver_settlements"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "is_scheduled" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "scheduled_for" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "schedule_lead_minutes" integer DEFAULT 30 NOT NULL;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "schedule_released_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "orders_driver_settlement_idx" ON "orders" ("driver_id", "driver_settlement_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "orders_scheduled_idx" ON "orders" ("branch_id", "is_scheduled", "scheduled_for");

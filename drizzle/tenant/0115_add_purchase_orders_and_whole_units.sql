ALTER TABLE "measurement_units" ADD COLUMN IF NOT EXISTS "must_be_whole" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "purchase_orders" (
  "id" serial PRIMARY KEY NOT NULL,
  "branch_id" integer NOT NULL REFERENCES "branches"("id"),
  "supplier_id" integer NOT NULL REFERENCES "suppliers"("id"),
  "area_id" integer NOT NULL REFERENCES "storage_areas"("id"),
  "status" varchar(20) DEFAULT 'draft' NOT NULL,
  "expected_date" date,
  "currency" varchar(10) DEFAULT 'PEN' NOT NULL,
  "exchange_rate" numeric(8, 4) DEFAULT '1' NOT NULL,
  "total" numeric(12, 2) DEFAULT '0' NOT NULL,
  "notes" varchar(255),
  "source" varchar(30),
  "created_by" varchar(100),
  "created_at" timestamp with time zone DEFAULT now(),
  "approved_at" timestamp with time zone,
  "closed_at" timestamp with time zone
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "purchase_order_lines" (
  "id" serial PRIMARY KEY NOT NULL,
  "order_id" integer NOT NULL REFERENCES "purchase_orders"("id") ON DELETE CASCADE,
  "item_id" integer NOT NULL REFERENCES "items"("id"),
  "qty" numeric(12, 3) NOT NULL,
  "unit_price" numeric(12, 4) DEFAULT '0' NOT NULL,
  "received_qty" numeric(12, 3) DEFAULT '0' NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_orders_branch_idx" ON "purchase_orders" ("branch_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_orders_status_idx" ON "purchase_orders" ("status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_order_lines_order_idx" ON "purchase_order_lines" ("order_id");--> statement-breakpoint
ALTER TABLE "purchase_documents" ADD COLUMN IF NOT EXISTS "purchase_order_id" integer REFERENCES "purchase_orders"("id");--> statement-breakpoint
ALTER TABLE "purchase_document_lines" ADD COLUMN IF NOT EXISTS "order_line_id" integer REFERENCES "purchase_order_lines"("id");
--> statement-breakpoint
ALTER TABLE "sales_discharge_lines" ADD COLUMN IF NOT EXISTS "order_item_id" integer;--> statement-breakpoint
ALTER TABLE "sales_discharge_lines" ADD COLUMN IF NOT EXISTS "order_item_qty" integer;--> statement-breakpoint
ALTER TABLE "adjustment_lines" ADD COLUMN IF NOT EXISTS "counted" boolean DEFAULT false NOT NULL;

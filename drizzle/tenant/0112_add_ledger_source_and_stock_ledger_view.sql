ALTER TABLE "main_ledger" ADD COLUMN IF NOT EXISTS "source_type" varchar(30);--> statement-breakpoint
ALTER TABLE "main_ledger" ADD COLUMN IF NOT EXISTS "source_id" varchar(40);--> statement-breakpoint
ALTER TABLE "area_ledger" ADD COLUMN IF NOT EXISTS "source_type" varchar(30);--> statement-breakpoint
ALTER TABLE "area_ledger" ADD COLUMN IF NOT EXISTS "source_id" varchar(40);--> statement-breakpoint
ALTER TABLE "area_ledger" ADD COLUMN IF NOT EXISTS "exit_price" numeric(12, 4) DEFAULT '0' NOT NULL;--> statement-breakpoint
UPDATE "area_ledger" SET "exit_price" = ROUND("exit_value" / "exit_qty", 4) WHERE "exit_qty" > 0 AND "exit_price" = 0;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "main_ledger_source_idx" ON "main_ledger" ("source_type", "source_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "area_ledger_source_idx" ON "area_ledger" ("source_type", "source_id");--> statement-breakpoint
CREATE OR REPLACE VIEW "stock_ledger" AS
  SELECT 'main'::varchar(4) AS "ledger", "id", "branch_id", "item_id", "area_id", "recorded_at", "document_type", "document_number",
         "origin_dest", "source_type", "source_id", "entry_qty", "exit_qty", "entry_price", "exit_price", "entry_value", "exit_value",
         "current_stock", "avg_price"
  FROM "main_ledger"
  UNION ALL
  SELECT 'area'::varchar(4), "id", "branch_id", "item_id", "area_id", "recorded_at", "document_type", "document_number",
         "origin_dest", "source_type", "source_id", "entry_qty", "exit_qty", "entry_price", "exit_price", "entry_value", "exit_value",
         "current_stock", "avg_price"
  FROM "area_ledger";

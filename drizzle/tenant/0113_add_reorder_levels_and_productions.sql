ALTER TABLE "item_area_assignments" ADD COLUMN IF NOT EXISTS "reorder_level" numeric(12, 3);--> statement-breakpoint
ALTER TABLE "item_area_assignments" ADD COLUMN IF NOT EXISTS "reorder_qty" numeric(12, 3);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "productions" (
  "id" serial PRIMARY KEY NOT NULL,
  "branch_id" integer NOT NULL REFERENCES "branches"("id"),
  "area_id" integer NOT NULL REFERENCES "storage_areas"("id"),
  "recipe_id" integer NOT NULL REFERENCES "recipes"("id"),
  "produced_item_id" integer NOT NULL REFERENCES "items"("id"),
  "batches" numeric(12, 3) NOT NULL,
  "output_qty" numeric(12, 3) NOT NULL,
  "total_cost" numeric(12, 2) DEFAULT '0' NOT NULL,
  "unit_cost" numeric(12, 4) DEFAULT '0' NOT NULL,
  "status" varchar(20) DEFAULT 'processed' NOT NULL,
  "notes" varchar(255),
  "created_by" varchar(100),
  "created_at" timestamp with time zone DEFAULT now(),
  "voided_at" timestamp with time zone
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "productions_branch_idx" ON "productions" ("branch_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "productions_recipe_idx" ON "productions" ("recipe_id");

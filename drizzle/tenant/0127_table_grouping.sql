-- Bloque 2A (complemento): Juntar mesas físicas antes de consumir (parent_table_id)
ALTER TABLE "restaurant_tables" ADD COLUMN IF NOT EXISTS "parent_table_id" integer;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "restaurant_tables_parent_idx" ON "restaurant_tables" USING btree ("parent_table_id");

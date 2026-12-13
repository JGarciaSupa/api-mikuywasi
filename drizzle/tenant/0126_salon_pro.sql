-- Bloque 2A: Salón Pro + KDS Pro (Unir Mesas, Cambio de Mozo, Hold & Fire, Tiempo prep producto)
-- Migración 100% aditiva e idempotente (cero impacto en clientes de producción).

ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "prep_time_minutes" integer;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "merged_into_order_id" varchar(12);
--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "course_number" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "is_held" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "fired_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "order_items_is_held_idx" ON "order_items" USING btree ("order_id","is_held");

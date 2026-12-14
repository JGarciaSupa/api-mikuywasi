-- Bloque 2A (Parte 2): Seguridad POS (PIN táctil, Auditoría de Reimpresión de Comprobantes, Consumo Mínimo) & Caja Rápida
-- Migración 100% aditiva (IF NOT EXISTS)

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "pos_pin_hash" varchar(255);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "pos_pin_updated_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "salons" ADD COLUMN IF NOT EXISTS "min_consumption" numeric(10, 2);
--> statement-breakpoint
ALTER TABLE "restaurant_tables" ADD COLUMN IF NOT EXISTS "min_consumption" numeric(10, 2);
--> statement-breakpoint
ALTER TABLE "billing_documents" ADD COLUMN IF NOT EXISTS "reprint_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "billing_document_reprints" (
  "id" serial PRIMARY KEY NOT NULL,
  "branch_id" integer NOT NULL REFERENCES "branches"("id") ON DELETE CASCADE,
  "billing_document_id" integer NOT NULL REFERENCES "billing_documents"("id") ON DELETE CASCADE,
  "order_id" varchar(12) REFERENCES "orders"("id") ON DELETE SET NULL,
  "document_number" varchar(40) NOT NULL,
  "copy_number" integer NOT NULL,
  "channel" varchar(20) DEFAULT 'thermal' NOT NULL,
  "reason" varchar(250),
  "reprinted_by_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "authorized_by_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "reprinted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_doc_reprints_branch_date_idx" ON "billing_document_reprints" ("branch_id", "reprinted_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_doc_reprints_doc_idx" ON "billing_document_reprints" ("billing_document_id");

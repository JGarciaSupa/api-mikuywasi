-- Bloque 1C (Puente Clientes Facturados ↔ Cuenta Corriente CxC)
-- Agrega RUC/DNI opcional en customers para auto-detectar cuenta corriente al facturar al crédito.
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "tax_doc_type" varchar(20);
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "tax_doc_number" varchar(25);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customers_tax_doc_idx" ON "customers" USING btree ("tax_doc_number");

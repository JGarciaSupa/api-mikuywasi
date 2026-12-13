-- Bloque 1C: Cuentas por Cobrar (CxC) + Factura al Crédito SUNAT
-- Migración 100% aditiva e idempotente (cero impacto en clientes de producción).

-- 1. Perfil crediticio en customers
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "tax_doc_type" varchar(20);
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "tax_doc_number" varchar(25);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customers_tax_doc_idx" ON "customers" USING btree ("tax_doc_number");
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "credit_enabled" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "credit_limit" numeric(12, 2) DEFAULT '0.00' NOT NULL;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "credit_days" integer DEFAULT 15 NOT NULL;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "credit_account_type" varchar(25) DEFAULT 'corporate' NOT NULL;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "credit_blocked" boolean DEFAULT false NOT NULL;
--> statement-breakpoint

-- 2. Condición de pago y cuotas snapshot en billing_documents
ALTER TABLE "billing_documents" ADD COLUMN IF NOT EXISTS "payment_condition" varchar(15) DEFAULT 'cash' NOT NULL;
--> statement-breakpoint
ALTER TABLE "billing_documents" ADD COLUMN IF NOT EXISTS "credit_installments" jsonb;
--> statement-breakpoint

-- 3. Secuenciador de correlativos CXC por (branch_id, year)
CREATE TABLE IF NOT EXISTS "ar_sequences" (
	"id" serial PRIMARY KEY NOT NULL,
	"branch_id" integer NOT NULL,
	"year" integer NOT NULL,
	"last_sequence" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ar_sequences_branch_year_idx" ON "ar_sequences" USING btree ("branch_id","year");
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ar_sequences" ADD CONSTRAINT "ar_sequences_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint

-- 4. Cuentas por cobrar (títulos de deuda)
CREATE TABLE IF NOT EXISTS "accounts_receivable" (
	"id" serial PRIMARY KEY NOT NULL,
	"branch_id" integer NOT NULL,
	"code" varchar(30) NOT NULL,
	"customer_id" integer NOT NULL,
	"customer_name" varchar(150) NOT NULL,
	"customer_doc_number" varchar(25),
	"order_id" varchar(12),
	"billing_document_id" integer,
	"document_number" varchar(30),
	"cash_session_id" integer,
	"total_amount" numeric(12, 2) NOT NULL,
	"paid_amount" numeric(12, 2) DEFAULT '0.00' NOT NULL,
	"balance" numeric(12, 2) NOT NULL,
	"currency" varchar(3) DEFAULT 'PEN' NOT NULL,
	"issue_date" date NOT NULL,
	"due_date" date NOT NULL,
	"status" varchar(20) DEFAULT 'pending' NOT NULL,
	"notes" text,
	"created_by" varchar(100),
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "accounts_receivable_branch_code_idx" ON "accounts_receivable" USING btree ("branch_id","code");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "accounts_receivable_branch_idx" ON "accounts_receivable" USING btree ("branch_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "accounts_receivable_customer_idx" ON "accounts_receivable" USING btree ("customer_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "accounts_receivable_status_idx" ON "accounts_receivable" USING btree ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "accounts_receivable_due_date_idx" ON "accounts_receivable" USING btree ("due_date");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "accounts_receivable_session_idx" ON "accounts_receivable" USING btree ("cash_session_id");
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "accounts_receivable" ADD CONSTRAINT "accounts_receivable_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "accounts_receivable" ADD CONSTRAINT "accounts_receivable_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "accounts_receivable" ADD CONSTRAINT "accounts_receivable_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "accounts_receivable" ADD CONSTRAINT "accounts_receivable_billing_document_id_billing_documents_id_fk" FOREIGN KEY ("billing_document_id") REFERENCES "public"."billing_documents"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "accounts_receivable" ADD CONSTRAINT "accounts_receivable_cash_session_id_cash_sessions_id_fk" FOREIGN KEY ("cash_session_id") REFERENCES "public"."cash_sessions"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint

-- 5. Cronograma de cuotas
CREATE TABLE IF NOT EXISTS "ar_installments" (
	"id" serial PRIMARY KEY NOT NULL,
	"receivable_id" integer NOT NULL,
	"installment_number" integer NOT NULL,
	"due_date" date NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"paid_amount" numeric(12, 2) DEFAULT '0.00' NOT NULL,
	"status" varchar(20) DEFAULT 'pending' NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ar_installments_receivable_idx" ON "ar_installments" USING btree ("receivable_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ar_installments_due_date_idx" ON "ar_installments" USING btree ("due_date");
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ar_installments" ADD CONSTRAINT "ar_installments_receivable_id_accounts_receivable_id_fk" FOREIGN KEY ("receivable_id") REFERENCES "public"."accounts_receivable"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint

-- 6. Abonos / amortizaciones
CREATE TABLE IF NOT EXISTS "ar_payments" (
	"id" serial PRIMARY KEY NOT NULL,
	"receivable_id" integer NOT NULL,
	"installment_id" integer,
	"cash_session_id" integer,
	"cash_movement_id" integer,
	"payment_method_id" integer,
	"payment_method" varchar(100) NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"reference" varchar(100),
	"notes" text,
	"paid_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" varchar(100),
	"reversed_at" timestamp with time zone,
	"reversed_by" varchar(100),
	"reverse_reason" varchar(200),
	"authorized_by_id" integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ar_payments_receivable_idx" ON "ar_payments" USING btree ("receivable_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ar_payments_session_idx" ON "ar_payments" USING btree ("cash_session_id");
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ar_payments" ADD CONSTRAINT "ar_payments_receivable_id_accounts_receivable_id_fk" FOREIGN KEY ("receivable_id") REFERENCES "public"."accounts_receivable"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ar_payments" ADD CONSTRAINT "ar_payments_installment_id_ar_installments_id_fk" FOREIGN KEY ("installment_id") REFERENCES "public"."ar_installments"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ar_payments" ADD CONSTRAINT "ar_payments_cash_session_id_cash_sessions_id_fk" FOREIGN KEY ("cash_session_id") REFERENCES "public"."cash_sessions"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ar_payments" ADD CONSTRAINT "ar_payments_cash_movement_id_cash_movements_id_fk" FOREIGN KEY ("cash_movement_id") REFERENCES "public"."cash_movements"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ar_payments" ADD CONSTRAINT "ar_payments_payment_method_id_payment_methods_id_fk" FOREIGN KEY ("payment_method_id") REFERENCES "public"."payment_methods"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ar_payments" ADD CONSTRAINT "ar_payments_authorized_by_id_users_id_fk" FOREIGN KEY ("authorized_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;

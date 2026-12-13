CREATE TABLE IF NOT EXISTS "customer_advance_sequences" (
	"id" serial PRIMARY KEY NOT NULL,
	"branch_id" integer NOT NULL,
	"year" integer NOT NULL,
	"last_sequence" integer DEFAULT 0 NOT NULL
);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "customer_advance_sequences" ADD CONSTRAINT "customer_advance_sequences_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "customer_advance_sequences_branch_year_idx" ON "customer_advance_sequences" USING btree ("branch_id","year");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "customer_advances" (
	"id" serial PRIMARY KEY NOT NULL,
	"branch_id" integer NOT NULL,
	"code" varchar(30) NOT NULL,
	"customer_id" integer,
	"customer_name" varchar(150) NOT NULL,
	"customer_doc_type" varchar(20),
	"customer_doc_number" varchar(25),
	"customer_phone" varchar(30),
	"amount" numeric(12, 2) NOT NULL,
	"applied_amount" numeric(12, 2) DEFAULT '0.00' NOT NULL,
	"refunded_amount" numeric(12, 2) DEFAULT '0.00' NOT NULL,
	"balance" numeric(12, 2) NOT NULL,
	"currency" varchar(3) DEFAULT 'PEN' NOT NULL,
	"payment_method_id" integer,
	"payment_method" varchar(100),
	"reference" varchar(100),
	"cash_session_id" integer NOT NULL,
	"cash_movement_id" integer,
	"billing_document_id" integer,
	"reservation_id" integer,
	"status" varchar(25) DEFAULT 'available' NOT NULL,
	"notes" text,
	"expires_at" timestamp with time zone,
	"refunded_at" timestamp with time zone,
	"refunded_by" varchar(100),
	"refund_reason" varchar(200),
	"refund_cash_movement_id" integer,
	"authorized_by_id" integer,
	"created_by" varchar(100),
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now()
);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_payment_method_id_payment_methods_id_fk" FOREIGN KEY ("payment_method_id") REFERENCES "public"."payment_methods"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_cash_session_id_cash_sessions_id_fk" FOREIGN KEY ("cash_session_id") REFERENCES "public"."cash_sessions"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_cash_movement_id_cash_movements_id_fk" FOREIGN KEY ("cash_movement_id") REFERENCES "public"."cash_movements"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_billing_document_id_billing_documents_id_fk" FOREIGN KEY ("billing_document_id") REFERENCES "public"."billing_documents"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_refund_cash_movement_id_cash_movements_id_fk" FOREIGN KEY ("refund_cash_movement_id") REFERENCES "public"."cash_movements"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "customer_advances" ADD CONSTRAINT "customer_advances_authorized_by_id_users_id_fk" FOREIGN KEY ("authorized_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "customer_advances_branch_code_idx" ON "customer_advances" USING btree ("branch_id","code");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_advances_branch_idx" ON "customer_advances" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_advances_customer_idx" ON "customer_advances" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_advances_status_idx" ON "customer_advances" USING btree ("status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_advances_session_idx" ON "customer_advances" USING btree ("cash_session_id");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "customer_advance_applications" (
	"id" serial PRIMARY KEY NOT NULL,
	"advance_id" integer NOT NULL,
	"order_id" varchar(12) NOT NULL,
	"split_id" integer,
	"billing_document_id" integer,
	"cash_session_id" integer NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"applied_by" varchar(100),
	"applied_at" timestamp with time zone DEFAULT now(),
	"reversed_at" timestamp with time zone,
	"reversed_reason" varchar(200)
);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "customer_advance_applications" ADD CONSTRAINT "customer_advance_apps_advance_id_fk" FOREIGN KEY ("advance_id") REFERENCES "public"."customer_advances"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "customer_advance_applications" ADD CONSTRAINT "customer_advance_apps_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "customer_advance_applications" ADD CONSTRAINT "customer_advance_apps_split_id_fk" FOREIGN KEY ("split_id") REFERENCES "public"."order_splits"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "customer_advance_applications" ADD CONSTRAINT "customer_advance_apps_billing_doc_id_fk" FOREIGN KEY ("billing_document_id") REFERENCES "public"."billing_documents"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "customer_advance_applications" ADD CONSTRAINT "customer_advance_apps_session_id_fk" FOREIGN KEY ("cash_session_id") REFERENCES "public"."cash_sessions"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null; END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_advance_apps_advance_idx" ON "customer_advance_applications" USING btree ("advance_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_advance_apps_order_idx" ON "customer_advance_applications" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_advance_apps_session_idx" ON "customer_advance_applications" USING btree ("cash_session_id");

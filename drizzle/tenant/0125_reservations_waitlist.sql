-- Bloque 1D: Reservas + Lista de Espera (Waitlist)
-- Migración 100% aditiva e idempotente (cero impacto en clientes de producción).

CREATE TABLE IF NOT EXISTS "reservation_sequences" (
	"id" serial PRIMARY KEY NOT NULL,
	"branch_id" integer NOT NULL,
	"year" integer NOT NULL,
	"last_sequence" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "reservation_sequences_branch_year_idx" ON "reservation_sequences" USING btree ("branch_id","year");
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "reservation_sequences" ADD CONSTRAINT "reservation_sequences_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "reservations" (
	"id" serial PRIMARY KEY NOT NULL,
	"branch_id" integer NOT NULL,
	"code" varchar(30) NOT NULL,
	"customer_id" integer,
	"customer_name" varchar(150) NOT NULL,
	"customer_phone" varchar(30),
	"customer_email" varchar(150),
	"reservation_date" date NOT NULL,
	"start_time" varchar(5) NOT NULL,
	"duration_minutes" integer DEFAULT 120 NOT NULL,
	"end_time" varchar(5) NOT NULL,
	"party_size" integer DEFAULT 2 NOT NULL,
	"salon_id" uuid,
	"table_id" integer,
	"source" varchar(20) DEFAULT 'phone' NOT NULL,
	"occasion" varchar(80),
	"status" varchar(20) DEFAULT 'confirmed' NOT NULL,
	"advance_id" integer,
	"deposit_required" numeric(12, 2) DEFAULT '0.00' NOT NULL,
	"order_id" varchar(12),
	"notes" text,
	"cancellation_reason" varchar(200),
	"seated_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"created_by" varchar(100),
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "reservations_branch_code_idx" ON "reservations" USING btree ("branch_id","code");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "reservations_branch_date_idx" ON "reservations" USING btree ("branch_id","reservation_date");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "reservations_table_date_idx" ON "reservations" USING btree ("table_id","reservation_date");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "reservations_status_idx" ON "reservations" USING btree ("status");
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "reservations" ADD CONSTRAINT "reservations_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "reservations" ADD CONSTRAINT "reservations_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "reservations" ADD CONSTRAINT "reservations_salon_id_salons_id_fk" FOREIGN KEY ("salon_id") REFERENCES "public"."salons"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "reservations" ADD CONSTRAINT "reservations_table_id_restaurant_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "public"."restaurant_tables"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "reservations" ADD CONSTRAINT "reservations_advance_id_customer_advances_id_fk" FOREIGN KEY ("advance_id") REFERENCES "public"."customer_advances"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "reservations" ADD CONSTRAINT "reservations_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "waitlist_entries" (
	"id" serial PRIMARY KEY NOT NULL,
	"branch_id" integer NOT NULL,
	"customer_name" varchar(150) NOT NULL,
	"customer_phone" varchar(30),
	"party_size" integer DEFAULT 2 NOT NULL,
	"preferred_salon_id" uuid,
	"assigned_table_id" integer,
	"estimated_wait_minutes" integer DEFAULT 20 NOT NULL,
	"status" varchar(20) DEFAULT 'waiting' NOT NULL,
	"notes" text,
	"notified_at" timestamp with time zone,
	"seated_at" timestamp with time zone,
	"created_by" varchar(100),
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "waitlist_branch_status_idx" ON "waitlist_entries" USING btree ("branch_id","status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "waitlist_branch_created_idx" ON "waitlist_entries" USING btree ("branch_id","created_at");
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_preferred_salon_id_salons_id_fk" FOREIGN KEY ("preferred_salon_id") REFERENCES "public"."salons"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_assigned_table_id_restaurant_tables_id_fk" FOREIGN KEY ("assigned_table_id") REFERENCES "public"."restaurant_tables"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;

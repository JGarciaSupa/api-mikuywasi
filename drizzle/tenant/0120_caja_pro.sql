CREATE TABLE IF NOT EXISTS "cash_movement_sequences" (
	"id" serial PRIMARY KEY NOT NULL,
	"branch_id" integer NOT NULL,
	"year" integer NOT NULL,
	"prefix" varchar(5) NOT NULL,
	"last_sequence" integer DEFAULT 0 NOT NULL
);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "cash_movement_sequences" ADD CONSTRAINT "cash_movement_sequences_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cash_movement_sequences_branch_year_prefix_idx" ON "cash_movement_sequences" USING btree ("branch_id","year","prefix");--> statement-breakpoint
ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "receipt_number" varchar(30);--> statement-breakpoint
ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "beneficiary_name" varchar(150);--> statement-breakpoint
ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "beneficiary_doc" varchar(25);--> statement-breakpoint
ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "supporting_doc_type" varchar(30);--> statement-breakpoint
ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "supporting_doc_number" varchar(40);--> statement-breakpoint
ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "voided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "voided_by" varchar(100);--> statement-breakpoint
ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "void_reason" varchar(200);--> statement-breakpoint
ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "void_authorized_by_id" integer;--> statement-breakpoint
ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "original_currency" varchar(3);--> statement-breakpoint
ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "original_amount" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "cash_movements" ADD COLUMN IF NOT EXISTS "applied_exchange_rate" numeric(12, 6);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "cash_movements" ADD CONSTRAINT "cash_movements_void_authorized_by_id_users_id_fk" FOREIGN KEY ("void_authorized_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cash_movements_receipt_number_idx" ON "cash_movements" USING btree ("receipt_number");--> statement-breakpoint
ALTER TABLE "order_payments" ADD COLUMN IF NOT EXISTS "original_currency" varchar(3);--> statement-breakpoint
ALTER TABLE "order_payments" ADD COLUMN IF NOT EXISTS "original_amount" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "order_payments" ADD COLUMN IF NOT EXISTS "applied_exchange_rate" numeric(12, 6);

CREATE TABLE IF NOT EXISTS "comanda_reprint_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"order_id" varchar(12) NOT NULL,
	"branch_id" integer NOT NULL,
	"reprint_number" integer NOT NULL,
	"scope" varchar(16) DEFAULT 'items' NOT NULL,
	"requested_by_id" integer,
	"authorized_by_id" integer,
	"auth_method" varchar(24) DEFAULT 'password' NOT NULL,
	"reason_id" integer,
	"motivo" varchar(200),
	"status" varchar(16) DEFAULT 'pending' NOT NULL,
	"retry_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "comanda_reprint_log_items" (
	"id" serial PRIMARY KEY NOT NULL,
	"reprint_log_id" integer NOT NULL,
	"order_item_id" integer NOT NULL,
	"station_id" integer,
	"station_name_snapshot" varchar(100) NOT NULL,
	"product_name_snapshot" varchar(150),
	"configured_printer_id" integer,
	"target_printer_id" integer,
	"quantity_snapshot" integer NOT NULL,
	"status" varchar(16) DEFAULT 'pending' NOT NULL,
	"error_message" text,
	"printed_at" timestamp with time zone
);
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comanda_reprint_logs_order_id_orders_id_fk') THEN
		ALTER TABLE "comanda_reprint_logs" ADD CONSTRAINT "comanda_reprint_logs_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comanda_reprint_logs_branch_id_branches_id_fk') THEN
		ALTER TABLE "comanda_reprint_logs" ADD CONSTRAINT "comanda_reprint_logs_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comanda_reprint_logs_requested_by_id_users_id_fk') THEN
		ALTER TABLE "comanda_reprint_logs" ADD CONSTRAINT "comanda_reprint_logs_requested_by_id_users_id_fk" FOREIGN KEY ("requested_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comanda_reprint_logs_authorized_by_id_users_id_fk') THEN
		ALTER TABLE "comanda_reprint_logs" ADD CONSTRAINT "comanda_reprint_logs_authorized_by_id_users_id_fk" FOREIGN KEY ("authorized_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comanda_reprint_log_items_reprint_log_id_comanda_reprint_logs_id_fk') THEN
		ALTER TABLE "comanda_reprint_log_items" ADD CONSTRAINT "comanda_reprint_log_items_reprint_log_id_comanda_reprint_logs_id_fk" FOREIGN KEY ("reprint_log_id") REFERENCES "public"."comanda_reprint_logs"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comanda_reprint_log_items_order_item_id_order_items_id_fk') THEN
		ALTER TABLE "comanda_reprint_log_items" ADD CONSTRAINT "comanda_reprint_log_items_order_item_id_order_items_id_fk" FOREIGN KEY ("order_item_id") REFERENCES "public"."order_items"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comanda_reprint_log_items_station_id_kitchen_stations_id_fk') THEN
		ALTER TABLE "comanda_reprint_log_items" ADD CONSTRAINT "comanda_reprint_log_items_station_id_kitchen_stations_id_fk" FOREIGN KEY ("station_id") REFERENCES "public"."kitchen_stations"("id") ON DELETE set null ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comanda_reprint_log_items_configured_printer_id_printers_id_fk') THEN
		ALTER TABLE "comanda_reprint_log_items" ADD CONSTRAINT "comanda_reprint_log_items_configured_printer_id_printers_id_fk" FOREIGN KEY ("configured_printer_id") REFERENCES "public"."printers"("id") ON DELETE set null ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comanda_reprint_log_items_target_printer_id_printers_id_fk') THEN
		ALTER TABLE "comanda_reprint_log_items" ADD CONSTRAINT "comanda_reprint_log_items_target_printer_id_printers_id_fk" FOREIGN KEY ("target_printer_id") REFERENCES "public"."printers"("id") ON DELETE set null ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "comanda_reprint_logs_order_idx" ON "comanda_reprint_logs" USING btree ("order_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "comanda_reprint_logs_branch_created_idx" ON "comanda_reprint_logs" USING btree ("branch_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "comanda_reprint_log_items_log_idx" ON "comanda_reprint_log_items" USING btree ("reprint_log_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "comanda_reprint_log_items_item_station_idx" ON "comanda_reprint_log_items" USING btree ("order_item_id","station_id");

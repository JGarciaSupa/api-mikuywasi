CREATE TABLE "prebill_print_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"branch_id" integer NOT NULL,
	"order_id" varchar(12) NOT NULL,
	"split_id" integer,
	"table_id" integer,
	"print_number" integer DEFAULT 1 NOT NULL,
	"printed_by_id" integer,
	"printer_id" integer,
	"order_total_snapshot" numeric(10, 2) DEFAULT '0.00' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "kitchen_stations" ADD COLUMN "target_prep_minutes" integer DEFAULT 15 NOT NULL;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "sent_to_kitchen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "kitchen_station_id" integer;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "courtesy_category" varchar(30);--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "beneficiary_user_id" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "courtesy_category" varchar(30);--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "beneficiary_user_id" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "prebill_print_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "orders_items_deleted" ADD COLUMN "branch_id" integer;--> statement-breakpoint
ALTER TABLE "orders_items_deleted" ADD COLUMN "was_sent_to_kitchen" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "orders_items_deleted" ADD COLUMN "product_name_snapshot" varchar(150);--> statement-breakpoint
ALTER TABLE "orders_items_deleted" ADD COLUMN "unit_price_snapshot" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "standard_cost" numeric(10, 4);--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "is_upsell" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "prebill_print_logs" ADD CONSTRAINT "prebill_print_logs_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prebill_print_logs" ADD CONSTRAINT "prebill_print_logs_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prebill_print_logs" ADD CONSTRAINT "prebill_print_logs_split_id_order_splits_id_fk" FOREIGN KEY ("split_id") REFERENCES "public"."order_splits"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prebill_print_logs" ADD CONSTRAINT "prebill_print_logs_table_id_restaurant_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "public"."restaurant_tables"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prebill_print_logs" ADD CONSTRAINT "prebill_print_logs_printed_by_id_users_id_fk" FOREIGN KEY ("printed_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prebill_print_logs" ADD CONSTRAINT "prebill_print_logs_printer_id_printers_id_fk" FOREIGN KEY ("printer_id") REFERENCES "public"."printers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "prebill_print_logs_branch_created_idx" ON "prebill_print_logs" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE INDEX "prebill_print_logs_order_idx" ON "prebill_print_logs" USING btree ("order_id");--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_kitchen_station_id_kitchen_stations_id_fk" FOREIGN KEY ("kitchen_station_id") REFERENCES "public"."kitchen_stations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_beneficiary_user_id_users_id_fk" FOREIGN KEY ("beneficiary_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_beneficiary_user_id_users_id_fk" FOREIGN KEY ("beneficiary_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders_items_deleted" ADD CONSTRAINT "orders_items_deleted_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "order_items_station_sent_idx" ON "order_items" USING btree ("kitchen_station_id","sent_to_kitchen_at");--> statement-breakpoint
CREATE INDEX "orders_branch_status_created_idx" ON "orders" USING btree ("branch_id","status","created_at");--> statement-breakpoint
CREATE INDEX "orders_branch_channel_created_idx" ON "orders" USING btree ("branch_id","sales_channel_id","created_at");--> statement-breakpoint
CREATE INDEX "orders_branch_waiter_created_idx" ON "orders" USING btree ("branch_id","waiter_id","created_at");--> statement-breakpoint
CREATE INDEX "orders_items_deleted_branch_created_idx" ON "orders_items_deleted" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE INDEX "sales_discharge_branch_date_idx" ON "sales_discharge" USING btree ("branch_id","date");--> statement-breakpoint
UPDATE "orders" SET "completed_at" = "updated_at" WHERE "status" = 'completed' AND "completed_at" IS NULL;--> statement-breakpoint
UPDATE "order_items" SET "sent_to_kitchen_at" = COALESCE("printed_at", "created_at") WHERE "sent_to_kitchen" = true AND "sent_to_kitchen_at" IS NULL;--> statement-breakpoint
UPDATE "orders_items_deleted" oid SET "branch_id" = o."branch_id", "was_sent_to_kitchen" = COALESCE(oi."sent_to_kitchen", true), "product_name_snapshot" = oi."product_name", "unit_price_snapshot" = oi."unit_price" FROM "orders" o, "order_items" oi WHERE oid."order_id" = o."id" AND oid."order_item_id" = oi."id" AND oid."branch_id" IS NULL;
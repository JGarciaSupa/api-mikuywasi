ALTER TABLE "order_items" ADD COLUMN "discount_scope" varchar(10);--> statement-breakpoint
ALTER TABLE "order_splits" ADD COLUMN "discount_amount" numeric(12, 2) DEFAULT '0.00' NOT NULL;--> statement-breakpoint
ALTER TABLE "order_splits" ADD COLUMN "discount_scope" varchar(10);--> statement-breakpoint
ALTER TABLE "order_splits" ADD COLUMN "discount_reason_id" integer;--> statement-breakpoint
ALTER TABLE "order_splits" ADD COLUMN "discount_motivo" varchar(200);--> statement-breakpoint
ALTER TABLE "order_splits" ADD COLUMN "discount_mode" varchar(20);--> statement-breakpoint
ALTER TABLE "order_splits" ADD COLUMN "discount_value" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "order_splits" ADD COLUMN "discount_by_id" integer;--> statement-breakpoint
ALTER TABLE "order_splits" ADD COLUMN "discount_authorized_by_id" integer;--> statement-breakpoint
ALTER TABLE "order_splits" ADD COLUMN "discount_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "discount_scope" varchar(10);--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "discount_authorized_by_id" integer;--> statement-breakpoint
ALTER TABLE "order_splits" ADD CONSTRAINT "order_splits_discount_by_id_users_id_fk" FOREIGN KEY ("discount_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_splits" ADD CONSTRAINT "order_splits_discount_authorized_by_id_users_id_fk" FOREIGN KEY ("discount_authorized_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_discount_authorized_by_id_users_id_fk" FOREIGN KEY ("discount_authorized_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
UPDATE "orders" SET "discount_scope" = 'global' WHERE CAST("discount_amount" AS NUMERIC) > 0 AND "discount_scope" IS NULL;--> statement-breakpoint
UPDATE "order_items" SET "discount_scope" = 'global' WHERE CAST("discount_amount" AS NUMERIC) > 0 AND "discount_scope" IS NULL;

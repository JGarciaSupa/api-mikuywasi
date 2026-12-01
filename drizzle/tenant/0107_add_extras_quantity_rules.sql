ALTER TABLE "product_extra_groups" ADD COLUMN IF NOT EXISTS "allow_repeat" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "product_extra_group_assignments" ADD COLUMN IF NOT EXISTS "min_selections" integer;
--> statement-breakpoint
ALTER TABLE "product_extra_group_assignments" ADD COLUMN IF NOT EXISTS "max_selections" integer;

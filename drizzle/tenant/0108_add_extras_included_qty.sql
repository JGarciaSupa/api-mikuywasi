ALTER TABLE "product_extra_group_assignments" ADD COLUMN IF NOT EXISTS "included_qty" integer DEFAULT 0 NOT NULL;

ALTER TABLE "order_item_extras" ADD COLUMN IF NOT EXISTS "free_qty" integer DEFAULT 0 NOT NULL;

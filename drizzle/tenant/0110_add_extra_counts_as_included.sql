ALTER TABLE "product_extras" ADD COLUMN IF NOT EXISTS "counts_as_included" boolean DEFAULT true NOT NULL;

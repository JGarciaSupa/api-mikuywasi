ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "require_own_shift_to_order" boolean DEFAULT true NOT NULL;

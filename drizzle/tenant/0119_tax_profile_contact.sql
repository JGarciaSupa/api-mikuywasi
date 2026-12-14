ALTER TABLE "customer_tax_profiles" ADD COLUMN IF NOT EXISTS "email" varchar(150);--> statement-breakpoint
ALTER TABLE "customer_tax_profiles" ADD COLUMN IF NOT EXISTS "phone" varchar(30);

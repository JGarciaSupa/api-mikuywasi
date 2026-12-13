ALTER TABLE "billing_documents" ALTER COLUMN "order_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_documents" ADD COLUMN IF NOT EXISTS "is_advance_document" boolean DEFAULT false NOT NULL;

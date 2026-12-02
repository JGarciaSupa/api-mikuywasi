ALTER TABLE "printers" ADD COLUMN IF NOT EXISTS "ticket_layout" jsonb DEFAULT '{}'::jsonb NOT NULL;

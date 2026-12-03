CREATE TABLE IF NOT EXISTS "stock_period_closings" (
  "id" serial PRIMARY KEY NOT NULL,
  "period" varchar(7) NOT NULL,
  "period_end" date NOT NULL,
  "total_value" numeric(14, 2) DEFAULT '0' NOT NULL,
  "closed_by" varchar(100),
  "closed_at" timestamp with time zone DEFAULT now(),
  CONSTRAINT "stock_period_closings_period_unique" UNIQUE ("period")
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "stock_period_balances" (
  "id" serial PRIMARY KEY NOT NULL,
  "closing_id" integer NOT NULL REFERENCES "stock_period_closings"("id") ON DELETE CASCADE,
  "branch_id" integer NOT NULL,
  "area_id" integer NOT NULL,
  "item_id" integer NOT NULL,
  "qty" numeric(12, 3) NOT NULL,
  "avg_price" numeric(12, 4) DEFAULT '0' NOT NULL,
  "value" numeric(14, 2) DEFAULT '0' NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_period_balances_closing_idx" ON "stock_period_balances" ("closing_id");

-- Avisos de plataforma: el Super Admin publica mensajes que se ven en la franja superior del admin.
-- starts_at NULL = desde ya; ends_at NULL = indefinido. audience 'selected' = solo los tenants enlazados.
CREATE TABLE IF NOT EXISTS "platform_announcements" (
	"id" serial PRIMARY KEY NOT NULL,
	"title" varchar(120) NOT NULL,
	"message" text NOT NULL,
	"severity" varchar(20) DEFAULT 'info' NOT NULL,
	"audience" varchar(20) DEFAULT 'all' NOT NULL,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "platform_announcements_active_idx" ON "platform_announcements" USING btree ("is_active");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "platform_announcement_tenants" (
	"id" serial PRIMARY KEY NOT NULL,
	"announcement_id" integer NOT NULL REFERENCES "platform_announcements"("id") ON DELETE cascade,
	"tenant_id" integer NOT NULL REFERENCES "tenants"("id") ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "platform_announcement_tenants_announcement_tenant_idx" ON "platform_announcement_tenants" USING btree ("announcement_id","tenant_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "platform_announcement_tenants_tenant_idx" ON "platform_announcement_tenants" USING btree ("tenant_id");

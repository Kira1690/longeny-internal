CREATE TYPE "public"."rro_domain" AS ENUM('metabolic', 'cardiovascular', 'liver', 'gut', 'muscle_function', 'brain_mental', 'sleep_recovery', 'nutrition_lifestyle');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "marker_domain" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"marker_code" varchar(64) NOT NULL,
	"domain" "rro_domain" NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"rationale" text NOT NULL,
	"needs_review" boolean DEFAULT false NOT NULL,
	"mapping_version" varchar(40) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "marker_domain_marker_domain_unique" UNIQUE("marker_code","domain"),
	CONSTRAINT "marker_domain_code_format" CHECK ("marker_domain"."marker_code" ~ '^[a-z][a-z0-9_]*$')
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rro_domain_config" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" varchar(40) NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"config" jsonb NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"activated_at" timestamp with time zone,
	CONSTRAINT "rro_domain_config_version_unique" UNIQUE("version"),
	CONSTRAINT "rro_domain_config_status_valid" CHECK ("rro_domain_config"."status" IN ('draft', 'active', 'retired')),
	CONSTRAINT "rro_domain_config_active_stamped" CHECK ("rro_domain_config"."status" <> 'active' OR "rro_domain_config"."activated_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "marker_domain_one_primary" ON "marker_domain" USING btree ("marker_code") WHERE "marker_domain"."is_primary";--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "marker_domain_domain_idx" ON "marker_domain" USING btree ("domain");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "rro_domain_config_one_active" ON "rro_domain_config" USING btree ("status") WHERE "rro_domain_config"."status" = 'active';
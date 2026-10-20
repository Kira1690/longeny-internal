CREATE TYPE "public"."report_section_severity" AS ENUM('info', 'attention', 'critical');--> statement-breakpoint
CREATE TYPE "public"."report_section_type" AS ENUM('summary', 'red_flag', 'flag', 'marker_card', 'suggestion', 'next_step');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "report_sections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"document_id" uuid NOT NULL,
	"profile_id" uuid NOT NULL,
	"section_type" "report_section_type" NOT NULL,
	"sort_order" integer NOT NULL,
	"marker_code" varchar(64),
	"title" varchar(160) NOT NULL,
	"body" text NOT NULL,
	"severity" "report_section_severity",
	"model" varchar(200) NOT NULL,
	"prompt_version" varchar(60) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "report_sections_document_order_unique" UNIQUE("document_id","sort_order"),
	CONSTRAINT "report_sections_code_format" CHECK ("report_sections"."marker_code" IS NULL OR "report_sections"."marker_code" ~ '^[a-z][a-z0-9_]*$')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "report_sections_document_type_order_idx" ON "report_sections" USING btree ("document_id","section_type","sort_order");
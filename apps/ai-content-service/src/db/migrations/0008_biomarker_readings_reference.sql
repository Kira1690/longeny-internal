CREATE TYPE "public"."extraction_method" AS ENUM('parser', 'model');--> statement-breakpoint
CREATE TYPE "public"."range_sex" AS ENUM('any', 'male', 'female');--> statement-breakpoint
CREATE TYPE "public"."reading_entry_method" AS ENUM('manual', 'extracted');--> statement-breakpoint
CREATE TYPE "public"."reading_status" AS ENUM('proposed', 'confirmed', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."reference_kind" AS ENUM('numeric', 'qualitative');--> statement-breakpoint
CREATE TYPE "public"."reference_review_status" AS ENUM('ok', 'needs_review');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "biomarker_readings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"page_number" integer,
	"source_snippet" text,
	"printed_name" varchar(200) NOT NULL,
	"marker_code" varchar(64),
	"raw_value" varchar(40) NOT NULL,
	"comparator" varchar(1) DEFAULT '=' NOT NULL,
	"value" numeric(14, 4) NOT NULL,
	"unit" varchar(40) NOT NULL,
	"normalised_value" numeric(14, 4),
	"normalised_unit" varchar(40),
	"lab_range_low" numeric(14, 4),
	"lab_range_high" numeric(14, 4),
	"lab_range_text" varchar(120),
	"measured_at" timestamp with time zone,
	"status" "reading_status" DEFAULT 'proposed' NOT NULL,
	"entry_method" "reading_entry_method" NOT NULL,
	"extraction_method" "extraction_method",
	"confidence" numeric(4, 3),
	"uncertain" boolean DEFAULT false NOT NULL,
	"uncertain_reason" text,
	"model_id" varchar(200),
	"prompt_version" varchar(60),
	"rro_state_at_reading" "rro_state_value",
	"created_by_auth_id" uuid NOT NULL,
	"reviewed_by_auth_id" uuid,
	"reviewed_at" timestamp with time zone,
	"supersedes_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "biomarker_reading_supersedes_unique" UNIQUE("supersedes_id"),
	CONSTRAINT "biomarker_reading_code_format" CHECK ("biomarker_readings"."marker_code" IS NULL OR "biomarker_readings"."marker_code" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "biomarker_reading_comparator" CHECK ("biomarker_readings"."comparator" IN ('=', '<', '>')),
	CONSTRAINT "biomarker_reading_confirmed_is_mapped" CHECK ("biomarker_readings"."status" <> 'confirmed' OR "biomarker_readings"."marker_code" IS NOT NULL),
	CONSTRAINT "biomarker_reading_review_pair" CHECK (("biomarker_readings"."status" = 'proposed') = ("biomarker_readings"."reviewed_at" IS NULL)),
	CONSTRAINT "biomarker_reading_extracted_has_source" CHECK ("biomarker_readings"."entry_method" <> 'extracted' OR ("biomarker_readings"."page_number" IS NOT NULL AND "biomarker_readings"."source_snippet" IS NOT NULL AND "biomarker_readings"."extraction_method" IS NOT NULL)),
	CONSTRAINT "biomarker_reading_model_has_version" CHECK ("biomarker_readings"."extraction_method" IS DISTINCT FROM 'model' OR ("biomarker_readings"."model_id" IS NOT NULL AND "biomarker_readings"."prompt_version" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "biomarker_reference" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"panel_name" varchar(120) NOT NULL,
	"marker_code" varchar(64) NOT NULL,
	"marker_name" varchar(200) NOT NULL,
	"unit" varchar(40) NOT NULL,
	"sex" "range_sex" DEFAULT 'any' NOT NULL,
	"age_min_years" integer,
	"age_max_years" integer,
	"time_context" varchar(60),
	"lab_reference" text,
	"kind" "reference_kind" DEFAULT 'numeric' NOT NULL,
	"tiers" json DEFAULT '[]'::json NOT NULL,
	"qualitative_labels" json DEFAULT '[]'::json NOT NULL,
	"review_status" "reference_review_status" DEFAULT 'ok' NOT NULL,
	"review_note" text,
	"source" varchar(120) NOT NULL,
	"source_row_id" integer,
	"raw_labels" text,
	"raw_ranges" text,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "biomarker_reference_source_row_unique" UNIQUE("source","source_row_id"),
	CONSTRAINT "biomarker_reference_code_format" CHECK ("biomarker_reference"."marker_code" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "biomarker_reference_age_ordered" CHECK ("biomarker_reference"."age_min_years" IS NULL OR "biomarker_reference"."age_max_years" IS NULL OR "biomarker_reference"."age_min_years" <= "biomarker_reference"."age_max_years"),
	CONSTRAINT "biomarker_reference_review_noted" CHECK ("biomarker_reference"."review_status" = 'ok' OR "biomarker_reference"."review_note" IS NOT NULL)
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "biomarker_readings" ADD CONSTRAINT "biomarker_readings_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "biomarker_readings" ADD CONSTRAINT "biomarker_readings_supersedes_id_biomarker_readings_id_fk" FOREIGN KEY ("supersedes_id") REFERENCES "public"."biomarker_readings"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "biomarker_reading_profile_marker_idx" ON "biomarker_readings" USING btree ("profile_id","marker_code","measured_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "biomarker_reading_document_idx" ON "biomarker_readings" USING btree ("document_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "biomarker_reference_marker_idx" ON "biomarker_reference" USING btree ("marker_code","retired_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "biomarker_reference_panel_idx" ON "biomarker_reference" USING btree ("panel_name");
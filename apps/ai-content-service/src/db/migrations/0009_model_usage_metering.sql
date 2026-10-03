CREATE TYPE "public"."ai_usage_kind" AS ENUM('model', 'textract');--> statement-breakpoint
CREATE TYPE "public"."ai_usage_status" AS ENUM('ok', 'error', 'timeout');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ai_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" "ai_usage_kind" NOT NULL,
	"profile_id" uuid,
	"document_id" uuid,
	"actor_auth_id" uuid,
	"purpose" varchar(60) NOT NULL,
	"model_id" varchar(120),
	"prompt_version" varchar(60),
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"pages" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6),
	"status" "ai_usage_status" NOT NULL,
	"error_code" varchar(60),
	"duration_ms" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "ai_usage_model_has_id" CHECK ("ai_usage"."kind" <> 'model' OR "ai_usage"."model_id" IS NOT NULL),
	CONSTRAINT "ai_usage_textract_shape" CHECK ("ai_usage"."kind" <> 'textract' OR ("ai_usage"."pages" > 0 AND "ai_usage"."input_tokens" = 0 AND "ai_usage"."output_tokens" = 0))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_usage_document_idx" ON "ai_usage" USING btree ("document_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_usage_profile_time_idx" ON "ai_usage" USING btree ("profile_id","occurred_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ai_usage_status_time_idx" ON "ai_usage" USING btree ("status","occurred_at");
--> statement-breakpoint
CREATE VIEW "ai_usage_by_report" AS
SELECT
  document_id,
  count(*) FILTER (WHERE kind = 'model')::int AS model_calls,
  COALESCE(sum(input_tokens) FILTER (WHERE kind = 'model'), 0)::int AS input_tokens,
  COALESCE(sum(output_tokens) FILTER (WHERE kind = 'model'), 0)::int AS output_tokens,
  COALESCE(sum(cost_usd) FILTER (WHERE kind = 'model'), 0) AS model_cost_usd,
  COALESCE(sum(pages) FILTER (WHERE kind = 'textract'), 0)::int AS textract_pages,
  COALESCE(sum(cost_usd) FILTER (WHERE kind = 'textract'), 0) AS textract_cost_usd,
  COALESCE(sum(cost_usd), 0) AS total_cost_usd,
  count(*) FILTER (WHERE cost_usd IS NULL AND status = 'ok')::int AS unpriced_calls,
  count(*) FILTER (WHERE status <> 'ok')::int AS failed_calls,
  min(occurred_at) AS first_at,
  max(occurred_at) AS last_at
FROM ai_usage
WHERE document_id IS NOT NULL
GROUP BY document_id;
--> statement-breakpoint
CREATE VIEW "ai_usage_by_profile_day" AS
SELECT
  profile_id,
  date_trunc('day', occurred_at) AS day,
  count(*) FILTER (WHERE kind = 'model')::int AS model_calls,
  COALESCE(sum(input_tokens), 0)::int AS input_tokens,
  COALESCE(sum(output_tokens), 0)::int AS output_tokens,
  COALESCE(sum(pages) FILTER (WHERE kind = 'textract'), 0)::int AS textract_pages,
  COALESCE(sum(cost_usd), 0) AS total_cost_usd,
  count(*) FILTER (WHERE status <> 'ok')::int AS failed_calls
FROM ai_usage
WHERE profile_id IS NOT NULL
GROUP BY profile_id, date_trunc('day', occurred_at);
--> statement-breakpoint
CREATE VIEW "ai_usage_by_profile" AS
SELECT
  profile_id,
  sum(model_calls)::int AS model_calls,
  sum(input_tokens)::int AS input_tokens,
  sum(output_tokens)::int AS output_tokens,
  sum(textract_pages)::int AS textract_pages,
  sum(total_cost_usd) AS total_cost_usd,
  sum(failed_calls)::int AS failed_calls
FROM ai_usage_by_profile_day
GROUP BY profile_id;

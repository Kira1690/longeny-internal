-- P-W11-10 / G56: fake OCR pages were metered as paid Textract. Record who served each call and
-- keep fake rows out of every cost figure.
--
-- Existing rows are classified here, once, so no row is left 'unknown':
--   * model rows                                   -> 'bedrock'
--   * textract rows, duration_ms <= 5, no model_id -> 'fake', cost 0
--       The fake OCR returns in 0-2 ms; a real Textract call takes seconds (the real rows in the
--       local database are 2.6-3.6 s). This heuristic only corrects LOCAL test history: production
--       has no ai_usage textract rows yet.
--   * every other textract row                     -> 'textract'
-- The column has no default afterwards: every writer must say which provider it used.
ALTER TABLE "ai_usage" ADD COLUMN "provider" varchar(20) NOT NULL DEFAULT 'unknown';--> statement-breakpoint
UPDATE "ai_usage" SET "provider" = 'bedrock' WHERE "kind" = 'model';--> statement-breakpoint
UPDATE "ai_usage" SET "provider" = 'fake', "cost_usd" = 0
  WHERE "kind" = 'textract' AND "duration_ms" <= 5 AND "model_id" IS NULL;--> statement-breakpoint
UPDATE "ai_usage" SET "provider" = 'textract' WHERE "provider" = 'unknown';--> statement-breakpoint
ALTER TABLE "ai_usage" ALTER COLUMN "provider" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_provider_valid" CHECK (("ai_usage"."kind" = 'model' AND "ai_usage"."provider" = 'bedrock') OR ("ai_usage"."kind" = 'textract' AND "ai_usage"."provider" IN ('textract', 'fake')));--> statement-breakpoint
-- A fake row can never carry a cost (NULL is refused too: a CHECK alone would let it through).
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_fake_is_free" CHECK ("ai_usage"."provider" <> 'fake' OR ("ai_usage"."cost_usd" IS NOT NULL AND "ai_usage"."cost_usd" = 0));--> statement-breakpoint
-- Views: cost and real page counts exclude provider 'fake'; fake_pages is appended (existing
-- columns keep their names, types and order, so CREATE OR REPLACE is enough).
CREATE OR REPLACE VIEW "ai_usage_by_report" AS
SELECT
  document_id,
  count(*) FILTER (WHERE kind = 'model')::int AS model_calls,
  COALESCE(sum(input_tokens) FILTER (WHERE kind = 'model'), 0)::int AS input_tokens,
  COALESCE(sum(output_tokens) FILTER (WHERE kind = 'model'), 0)::int AS output_tokens,
  COALESCE(sum(cost_usd) FILTER (WHERE kind = 'model' AND provider <> 'fake'), 0) AS model_cost_usd,
  COALESCE(sum(pages) FILTER (WHERE kind = 'textract' AND provider <> 'fake'), 0)::int AS textract_pages,
  COALESCE(sum(cost_usd) FILTER (WHERE kind = 'textract' AND provider <> 'fake'), 0) AS textract_cost_usd,
  COALESCE(sum(cost_usd) FILTER (WHERE provider <> 'fake'), 0) AS total_cost_usd,
  count(*) FILTER (WHERE cost_usd IS NULL AND status = 'ok')::int AS unpriced_calls,
  count(*) FILTER (WHERE status <> 'ok')::int AS failed_calls,
  min(occurred_at) AS first_at,
  max(occurred_at) AS last_at,
  COALESCE(sum(pages) FILTER (WHERE provider = 'fake'), 0)::int AS fake_pages
FROM ai_usage
WHERE document_id IS NOT NULL
GROUP BY document_id;--> statement-breakpoint
CREATE OR REPLACE VIEW "ai_usage_by_profile_day" AS
SELECT
  profile_id,
  date_trunc('day', occurred_at) AS day,
  count(*) FILTER (WHERE kind = 'model')::int AS model_calls,
  COALESCE(sum(input_tokens), 0)::int AS input_tokens,
  COALESCE(sum(output_tokens), 0)::int AS output_tokens,
  COALESCE(sum(pages) FILTER (WHERE kind = 'textract' AND provider <> 'fake'), 0)::int AS textract_pages,
  COALESCE(sum(cost_usd) FILTER (WHERE provider <> 'fake'), 0) AS total_cost_usd,
  count(*) FILTER (WHERE status <> 'ok')::int AS failed_calls,
  COALESCE(sum(pages) FILTER (WHERE provider = 'fake'), 0)::int AS fake_pages
FROM ai_usage
WHERE profile_id IS NOT NULL
GROUP BY profile_id, date_trunc('day', occurred_at);--> statement-breakpoint
CREATE OR REPLACE VIEW "ai_usage_by_profile" AS
SELECT
  profile_id,
  sum(model_calls)::int AS model_calls,
  sum(input_tokens)::int AS input_tokens,
  sum(output_tokens)::int AS output_tokens,
  sum(textract_pages)::int AS textract_pages,
  sum(total_cost_usd) AS total_cost_usd,
  sum(failed_calls)::int AS failed_calls,
  sum(fake_pages)::int AS fake_pages
FROM ai_usage_by_profile_day
GROUP BY profile_id;

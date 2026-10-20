-- V-W13-8: one notification per event. A row that carries metadata.idempotency_key is claimed by
-- inserting it (INSERT ... ON CONFLICT DO NOTHING), so a retry, a replay or two concurrent calls
-- send the account-holder email once. Rows without the key (every older message) are unaffected.
-- Rollback: DROP INDEX "notification_log_idempotency_idx";
CREATE UNIQUE INDEX IF NOT EXISTS "notification_log_idempotency_idx" ON "notification_log" USING btree ((("metadata"->>'idempotency_key'))) WHERE "notification_log"."metadata"->>'idempotency_key' IS NOT NULL;
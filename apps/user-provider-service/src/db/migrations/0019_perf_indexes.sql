CREATE INDEX IF NOT EXISTS "admin_actions_created_idx" ON "admin_actions" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "notification_log_failed_idx" ON "notification_log" USING btree ("created_at","channel") WHERE "notification_log"."status" = 'failed';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "phi_access_log_admin_read_idx" ON "phi_access_log" USING btree ("occurred_at") WHERE "phi_access_log"."success" AND "phi_access_log"."action" LIKE 'admin.%';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "profile_outcome_latest_idx" ON "profile_outcome" USING btree ("profile_id","period_end" DESC NULLS FIRST,"computed_at" DESC NULLS FIRST,"id","adherence_pct");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "provider_verification_provider_idx" ON "provider_verification" USING btree ("provider_id","status");--> statement-breakpoint
-- M-W13-1 (docs/35-performance.md): JIT compilation off for this database. The provider queue's one
-- statement is planned at a cost of about 1.6 billion (the planner cannot estimate its aggregated
-- sub-selects), which switches JIT on; compiling 188 functions took 1.4 s of the 1.5 s the queue
-- took with a 1,500-patient caseload, and 0.1 s without. The same statement runs in 134 ms with
-- jit = off. Nothing here is a long analytical scan that JIT would speed up. A role that does not own
-- the database cannot run this; it warns and the setting belongs in the parameter group instead.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET jit = off', current_database());
EXCEPTION WHEN insufficient_privilege THEN
  RAISE WARNING 'M-W13-1: could not set jit = off on this database (the database owner must); set it in the parameter group, see docs/35-performance.md';
END
$$;

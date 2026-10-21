-- Make this service's audit table append-only in the database, not just by
-- convention. Same reasoning as user-provider's copy: the process that writes
-- the access record must not be able to rewrite it.
--
-- The trigger stops the application, an ORM mistake and an ad-hoc UPDATE alike.
-- It does not stop a superuser, who can drop it — which is why the service must
-- not connect as one. The dev database still runs the app as `longeny`, a
-- superuser; a dedicated least-privilege role is an infrastructure change.
--
-- Apply:
--   docker exec -i w7pg psql -U longeny -d longeny_ai_content \
--     < apps/ai-content-service/src/db/enforce-append-only.sql

-- V-W14-1: the one exception is the GDPR erasure role, which reaches this function only through
-- gdpr_privileged_apply() (migration 0019). Keep this body identical to the migration's.
CREATE OR REPLACE FUNCTION reject_audit_mutation() RETURNS trigger AS $$
BEGIN
  IF current_user = 'longeny_gdpr_eraser' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Table % is append-only: % is not permitted',
    TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS phi_access_log_append_only ON phi_access_log;
CREATE TRIGGER phi_access_log_append_only
  BEFORE UPDATE OR DELETE ON phi_access_log
  FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();

-- One row per care plan draft generation (P-W11-2): the record of what was read, who wrote
-- the draft and what it cost to ask. Corrected by a new row, never by rewriting this one.
DROP TRIGGER IF EXISTS care_plan_drafts_log_append_only ON care_plan_drafts_log;
CREATE TRIGGER care_plan_drafts_log_append_only
  BEFORE UPDATE OR DELETE ON care_plan_drafts_log
  FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();

-- One row per outcome-review narrative (P-W13-1): what the care team was shown, who wrote it and
-- who asked. Corrected by a new row, never by rewriting this one.
DROP TRIGGER IF EXISTS outcome_narratives_log_append_only ON outcome_narratives_log;
CREATE TRIGGER outcome_narratives_log_append_only
  BEFORE UPDATE OR DELETE ON outcome_narratives_log
  FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();

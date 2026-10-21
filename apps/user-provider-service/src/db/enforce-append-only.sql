-- Make the audit tables append-only in the database, not just by convention.
--
-- `phi_access_log` and `caregiver_consent_audit` are documented as append-only,
-- but nothing enforced it: the service role held UPDATE and DELETE on both, so
-- the same process that writes the access record could rewrite it. An audit
-- trail a compliance reviewer relies on has to be harder to change than the data
-- it describes.
--
-- A trigger is the portable half of the fix. It stops the application, an ORM
-- mistake and an ad-hoc UPDATE alike. It does not stop a superuser, who can drop
-- the trigger — which is why the service must not connect as one. See
-- plan/rro/a4-parent-delivery-design.md and the Week-6 audit notes: the dev
-- database currently runs the app as `longeny`, a superuser, and that is an
-- infrastructure change (a dedicated least-privilege role) rather than a code
-- one.
--
-- Apply:
--   docker exec -i w7pg psql -U longeny -d longeny_core \
--     < apps/user-provider-service/src/db/enforce-append-only.sql

-- V-W14-1: the one exception is the GDPR erasure role, which reaches this function only through
-- gdpr_privileged_apply() (migration 0020). Keep this body identical to the migration's.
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

DROP TRIGGER IF EXISTS caregiver_consent_audit_append_only ON caregiver_consent_audit;
CREATE TRIGGER caregiver_consent_audit_append_only
  BEFORE UPDATE OR DELETE ON caregiver_consent_audit
  FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();

DROP TRIGGER IF EXISTS clinician_note_append_only ON clinician_note;
CREATE TRIGGER clinician_note_append_only
  BEFORE UPDATE OR DELETE ON clinician_note
  FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();

DROP TRIGGER IF EXISTS care_plan_check_in_append_only ON care_plan_check_in;
CREATE TRIGGER care_plan_check_in_append_only
  BEFORE UPDATE OR DELETE ON care_plan_check_in
  FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();

-- V-W13-4: every step of a verified-consent request (request, reminder, resend, verify, decline,
-- expire, revoke) is evidence of who agreed to what and when.
DROP TRIGGER IF EXISTS consent_verification_audit_append_only ON consent_verification_audit;
CREATE TRIGGER consent_verification_audit_append_only
  BEFORE UPDATE OR DELETE ON consent_verification_audit
  FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();

-- V-W14-1: the erasure certificate is evidence; written once.
DROP TRIGGER IF EXISTS gdpr_erasure_certificate_append_only ON gdpr_erasure_certificate;
CREATE TRIGGER gdpr_erasure_certificate_append_only
  BEFORE UPDATE OR DELETE ON gdpr_erasure_certificate
  FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();

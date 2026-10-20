-- V-W13-9 / G114: an account has at most ONE active self profile.
--
-- Cause: two user-provider instances sharing a database both consumed the same user.registered
-- event; each looked for the self profile, found none, and inserted one.
--
-- This migration does two things, in order, in ONE statement so it is atomic:
--   1. DEDUPE (never deletes, never touches a dependent row). For every account with more than one
--      ACTIVE self profile the OLDEST (created_at, then id) is kept. A newer one is set
--      status = 'inactive' ONLY IF it carries nothing: no row in ANY table with a profile_id column
--      (found from information_schema, so a table added later is covered too) except the rows the
--      product writes when a profile is created (rro_state at 'intake' with no goal/suggestion/
--      review, the creation row of rro_transition, an untouched onboarding_state) and the
--      append-only phi_access_log (history; it stays attached to the now-inactive profile).
--      A duplicate that DOES carry something stays active: it is listed in a WARNING below and the
--      account needs a human decision (which record wins, and a merge), not a migration.
--      No FK exists on profile_id anywhere, so nothing can break; no care team seat, plan, consent or
--      reading is moved or ended. A retired duplicate is recognisable afterwards as
--      is_self = true AND status = 'inactive' (the API cannot deactivate a self profile).
--   2. THE INDEX. profiles_one_active_self_idx is created only when no account is left with two
--      active self profiles. If any is (WARNING above), the index is NOT created and the migration
--      still succeeds, so a database with a dependent duplicate is never bricked or data-damaged;
--      the application stays safe regardless (ProfileService.ensureSelfProfile serialises on an
--      advisory lock and inserts ON CONFLICT DO NOTHING). Once the listed accounts are resolved,
--      create the index by hand:
--        CREATE UNIQUE INDEX IF NOT EXISTS "profiles_one_active_self_idx" ON "profiles"
--          USING btree ("account_user_id") WHERE "profiles"."is_self" AND "profiles"."status" = 'active';
--      test/self-profile-unique.e2e.ts fails loudly while the index is missing.
--   Cross-database references (ai-content / booking / payment keep profile ids with no join) cannot
--   be seen from here; a retired duplicate's id may still appear there. They are read-only history.
DO $$
DECLARE
  t record;
  retired integer := 0;
  kept_dependent integer := 0;
  blocked integer := 0;
  blocked_list text;
BEGIN
  CREATE TEMP TABLE _self_dupes ON COMMIT DROP AS
    SELECT x.id, x.account_user_id
      FROM (
        SELECT p.id, p.account_user_id,
               row_number() OVER (PARTITION BY p.account_user_id ORDER BY p.created_at, p.id) AS rn
          FROM profiles p
         WHERE p.is_self AND p.status = 'active'
      ) x
     WHERE x.rn > 1;

  CREATE TEMP TABLE _self_dupes_dep (id uuid) ON COMMIT DROP;

  -- Every table that scopes rows by profile_id, except the ones judged specially below.
  FOR t IN
    SELECT c.table_name
      FROM information_schema.columns c
      JOIN information_schema.tables tb
        ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name AND tb.table_type = 'BASE TABLE'
     WHERE c.table_schema = current_schema()
       AND c.column_name = 'profile_id'
       AND c.table_name NOT IN ('profiles', 'phi_access_log', 'rro_state', 'rro_transition', 'onboarding_state')
  LOOP
    EXECUTE format(
      'INSERT INTO _self_dupes_dep SELECT d.id FROM _self_dupes d WHERE EXISTS (SELECT 1 FROM %I x WHERE x.profile_id = d.id)',
      t.table_name);
  END LOOP;

  -- Rows written when a profile is created count only if they hold more than their defaults.
  INSERT INTO _self_dupes_dep
    SELECT d.id FROM _self_dupes d
     WHERE EXISTS (SELECT 1 FROM rro_state s WHERE s.profile_id = d.id
                    AND (s.current_state <> 'intake' OR s.goal IS NOT NULL OR s.review_required
                         OR s.suggested_state IS NOT NULL));
  INSERT INTO _self_dupes_dep
    SELECT d.id FROM _self_dupes d
     WHERE EXISTS (SELECT 1 FROM rro_transition r WHERE r.profile_id = d.id AND r.from_state IS NOT NULL);
  INSERT INTO _self_dupes_dep
    SELECT d.id FROM _self_dupes d
     WHERE EXISTS (SELECT 1 FROM onboarding_state o WHERE o.profile_id = d.id
                    AND (o.is_completed OR o.completed_steps <> '[]'::jsonb OR o.step_data <> '{}'::jsonb));

  UPDATE profiles
     SET status = 'inactive', updated_at = now()
   WHERE id IN (SELECT id FROM _self_dupes)
     AND id NOT IN (SELECT id FROM _self_dupes_dep);
  GET DIAGNOSTICS retired = ROW_COUNT;

  SELECT count(*) INTO kept_dependent FROM _self_dupes WHERE id IN (SELECT id FROM _self_dupes_dep);

  SELECT count(*), string_agg(account_user_id::text, ', ')
    INTO blocked, blocked_list
    FROM (
      SELECT account_user_id FROM profiles
       WHERE is_self AND status = 'active'
       GROUP BY account_user_id HAVING count(*) > 1
    ) s;

  RAISE NOTICE 'self profile dedupe: % duplicate(s) retired (set inactive), % kept active because they carry data', retired, kept_dependent;

  IF blocked = 0 THEN
    CREATE UNIQUE INDEX IF NOT EXISTS "profiles_one_active_self_idx" ON "profiles"
      USING btree ("account_user_id") WHERE "profiles"."is_self" AND "profiles"."status" = 'active';
  ELSE
    RAISE WARNING 'profiles_one_active_self_idx NOT created: % account(s) still hold more than one active self profile with data: %. Resolve them, then create the index (see the comment at the top of this migration).', blocked, blocked_list;
  END IF;
END
$$;

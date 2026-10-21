-- Synthetic volume for the user-provider (core) scratch database. FICTITIOUS DATA ONLY: names are
-- "Person N", emails are @perf.invalid, ids are derived from counters. Never run this against a
-- real database: scripts/perf-seed.ts only runs it on the scratch container's perf_core.
--
-- psql variables (set by the script, scale 1 = the sizes in docs/35-performance.md):
--   nA accounts (patients), nP profiles, nProv providers (at least 200), nLog access-log rows,
--   nAdminActions, nNotif notification rows
--   perfProviderAuth / perfAdminAuth / perfPatientAuth: the auth ids of the three real logins
--   today: the date the history ends on
--
-- Deterministic: no random(); every spread is arithmetic on the counter, so two runs give the same
-- database and the same timings (apart from the machine).

\set ON_ERROR_STOP on
\timing off

-- id of the n-th row of a kind: stable, readable, joinable without lookups.
CREATE OR REPLACE FUNCTION perf_id(kind int, n bigint) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4' || lpad(kind::text, 3, '0') || '-8000-' || lpad(to_hex(n), 12, '0'))::uuid
$$;
-- kinds: 1 users, 2 profiles, 3 providers, 4 care plans, 5 plan versions

-- ── users: nA patients, nProv providers, 1 admin ───────────────────────────────────────────────
INSERT INTO users (id, auth_id, email, first_name, last_name, timezone, status, created_at, updated_at)
SELECT perf_id(1, i),
       CASE WHEN i = 1 THEN :'perfPatientAuth'::uuid ELSE perf_id(9, i) END,
       'person' || i || '@perf.invalid', 'Person', 'N' || i, 'Asia/Kolkata', 'active',
       :'today'::date - (150 - (i % 140))::int, :'today'::date - (i % 100)::int
  FROM generate_series(1, :nA) i;

INSERT INTO users (id, auth_id, email, first_name, last_name, timezone, status, created_at, updated_at)
SELECT perf_id(1, :nA + j),
       CASE WHEN j = 1 THEN :'perfProviderAuth'::uuid ELSE perf_id(9, :nA + j) END,
       'clinician' || j || '@perf.invalid', 'Clinician', 'C' || j, 'Asia/Kolkata', 'active',
       :'today'::date - 200, :'today'::date - 5
  FROM generate_series(1, :nProv) j;

INSERT INTO users (id, auth_id, email, first_name, last_name, timezone, status)
VALUES (perf_id(1, :nA + :nProv + 1), :'perfAdminAuth'::uuid, 'admin1@perf.invalid', 'Admin', 'One', 'Asia/Kolkata', 'active');

-- ── providers: 60% verified, 15% pending, 5% suspended, 10% rejected, 10% deactivated ──────────
INSERT INTO providers (id, user_id, business_name, display_name, status, created_at, updated_at)
SELECT perf_id(3, j), perf_id(1, :nA + j), 'Practice ' || j, 'Clinician ' || j,
       (ARRAY['verified','verified','verified','verified','verified','verified','pending','pending','pending','suspended','rejected','deactivated'])[1 + (j % 12)]::provider_status,
       :'today'::date - (200 - j % 150), :'today'::date - (j % 60)
  FROM generate_series(1, :nProv) j;

INSERT INTO provider_verification (provider_id, document_type, document_url, status, reviewed_at, created_at)
SELECT perf_id(3, j), (ARRAY['licence','identity','registration'])[d], 'https://perf.invalid/doc/' || j || '/' || d,
       (ARRAY['pending','approved','approved','rejected'])[1 + ((j + d) % 4)]::verification_status,
       CASE WHEN (j + d) % 4 = 0 THEN NULL ELSE :'today'::date - (j % 30) END,
       :'today'::date - (100 - j % 90)
  FROM generate_series(1, :nProv) j, generate_series(1, 3) d;

-- ── profiles: the first nA are the account's own (self); the rest are dependents ───────────────
-- Every 1000th dependent belongs to account 1 (the real patient login), so its dashboard has a
-- realistic family list.
INSERT INTO profiles (id, account_user_id, relation, is_self, first_name, last_name, email, gender, status, created_at, updated_at)
SELECT perf_id(2, i),
       perf_id(1, CASE WHEN i <= :nA THEN i WHEN i % 1000 = 0 THEN 1 ELSE 1 + (i % :nA) END),
       CASE WHEN i <= :nA THEN 'self' ELSE (ARRAY['father','mother','spouse','child','sibling','other'])[1 + (i % 6)] END::profile_relation,
       i <= :nA,
       'Person', 'P' || i, 'person' || i || '@perf.invalid',
       (ARRAY['male','female','non_binary','prefer_not_to_say'])[1 + (i % 4)]::gender,
       CASE WHEN i % 40 = 0 THEN 'inactive' ELSE 'active' END::profile_status,
       :'today'::date - (140 - (i % 130))::int, :'today'::date - (i % 60)::int
  FROM generate_series(1, :nP) i;

-- ── rro_state: one row per profile; stage mix intake 30 / reverse 35 / restore 25 / optimise 10 ─
INSERT INTO rro_state (profile_id, current_state, goal, entered_at, created_at, updated_at, review_required)
SELECT perf_id(2, i),
       (CASE WHEN i % 20 < 6 THEN 'intake' WHEN i % 20 < 13 THEN 'reverse' WHEN i % 20 < 18 THEN 'restore' ELSE 'optimise' END)::rro_state_value,
       'Goal ' || (i % 9),
       :'today'::date - (i % 90)::int, :'today'::date - (140 - (i % 130))::int, :'today'::date - (i % 40)::int,
       i % 17 = 0
  FROM generate_series(1, :nP) i;

-- ── rro_domain_state: eight domains for every profile past intake ──────────────────────────────
INSERT INTO rro_domain_state (profile_id, domain, score, status, baseline_status, status_90d, set_by, set_at, created_at, updated_at)
SELECT perf_id(2, i), d.name::rro_domain, (i + d.ord) % 5,
       (ARRAY['reverse','restore','optimise','acute','insufficient_data'])[1 + ((i + d.ord) % 5)]::rro_domain_status,
       'reverse'::rro_domain_status, 'restore'::rro_domain_status, 'system',
       :'today'::date - (i % 60)::int, :'today'::date - 100, :'today'::date - (i % 60)::int
  FROM generate_series(1, :nP) i,
       (VALUES (1,'metabolic'),(2,'cardiovascular'),(3,'liver'),(4,'gut'),(5,'muscle_function'),(6,'brain_mental'),(7,'sleep_recovery'),(8,'nutrition_lifestyle')) AS d(ord, name)
 WHERE i % 20 >= 6;

-- ── care team: three seats per profile (nP * 3 = 60,000 at scale 1) ─────────────────────────────
-- Provider 1 (the real provider login) is the lead on every 13th profile, so its caseload is about
-- nP/13 (1,540 at scale 1), the heavy case; every other provider sits near 300 seats.
-- slot A: provider 1 or 2..(2+65); slot B: 67..132; slot C: 133..nProv-ish (ranges never overlap, so
-- the unique live-seat index (profile, provider) holds).
INSERT INTO care_team_member (profile_id, provider_user_id, role, is_lead, status, added_by, removed_by, removed_at, removed_reason, created_at, updated_at)
SELECT perf_id(2, i),
       perf_id(1, :nA + prov),
       role::care_team_role,
       slot = 'A' AND st = 'active',
       st::care_team_status,
       perf_id(1, :nA + prov),
       CASE WHEN st = 'removed' THEN perf_id(1, :nA + prov) END,
       CASE WHEN st = 'removed' THEN :'today'::date - (i % 50)::int END,
       CASE WHEN st = 'removed' THEN 'owner_removed'::care_team_removed_reason END,
       :'today'::date - (120 - (i % 100))::int, :'today'::date - (i % 50)::int
  FROM (
    SELECT i, slot,
           CASE slot WHEN 'A' THEN CASE WHEN i % 13 = 0 THEN 1 ELSE 2 + (i * 7) % 66 END
                     WHEN 'B' THEN 68 + (i * 11) % 66
                     ELSE 134 + (i * 13) % (:nProv - 133) END AS prov,
           CASE slot WHEN 'A' THEN 'lead' WHEN 'B' THEN (ARRAY['doctor','nutrition','physiotherapist'])[1 + (i % 3)] ELSE (ARRAY['coach','ancillary'])[1 + (i % 2)] END AS role,
           CASE WHEN slot = 'A' AND (i % 13 = 0 OR i % 20 <> 7) THEN 'active'
                WHEN i % 20 IN (3, 11) THEN 'pending_consent'
                WHEN i % 20 = 15 THEN 'removed'
                ELSE 'active' END AS st
      FROM generate_series(1, :nP) i, (VALUES ('A'),('B'),('C')) AS s(slot)
  ) x;

-- ── care plans: an active plan with one approved version and five tasks for 85% of profiles ────
INSERT INTO care_plans (id, profile_id, status, current_version, created_by, created_at, updated_at)
SELECT perf_id(4, i), perf_id(2, i), CASE WHEN i % 20 < 17 THEN 'active' ELSE 'draft' END::care_plan_status, 1,
       perf_id(1, :nA + 1 + (i % :nProv)), :'today'::date - (90 - i % 80)::int, :'today'::date - (i % 50)::int
  FROM generate_series(1, :nP) i WHERE i % 20 >= 3;

INSERT INTO care_plan_versions (id, care_plan_id, version, status, title, summary, items, created_by, approved_by, approved_at, created_at)
SELECT perf_id(5, i), perf_id(4, i), 1,
       CASE WHEN i % 20 < 17 THEN 'approved' ELSE 'draft' END::care_plan_version_status,
       'Plan ' || i, 'Synthetic plan',
       CASE WHEN i % 20 < 17 THEN '[]'::jsonb
            ELSE '[{"item_key":"walk","label":"Walk","clinician_to_complete":"true"},{"item_key":"sleep","label":"Sleep"}]'::jsonb END,
       perf_id(1, :nA + 1 + (i % :nProv)), CASE WHEN i % 20 < 17 THEN perf_id(1, :nA + 1 + (i % :nProv)) END,
       CASE WHEN i % 20 < 17 THEN :'today'::date - (85 - i % 70)::int END, :'today'::date - (90 - i % 80)::int
  FROM generate_series(1, :nP) i WHERE i % 20 >= 3;

INSERT INTO care_plan_task (profile_id, care_plan_id, plan_version_id, version, item_key, label, category, frequency, target_count, status, active_from)
SELECT perf_id(2, i), perf_id(4, i), perf_id(5, i), 1, k.key, k.label, k.cat, k.freq, k.tgt, 'active', :'today'::date - (85 - i % 70)::int
  FROM generate_series(1, :nP) i,
       (VALUES ('walk','Walk 30 minutes','movement','daily',1),('water','Water','nutrition','daily',1),
               ('sleep','Sleep by 11','sleep','daily',1),('meds','Medication','medication','daily',1),
               ('weigh','Weigh in','tracking','weekly',2)) AS k(key, label, cat, freq, tgt)
 WHERE i % 20 >= 3 AND i % 20 < 17;

-- ── check-ins: about 20 per planned profile over the last 90 days (400,000 at scale 1) ──────────
INSERT INTO care_plan_check_in (profile_id, care_plan_id, checked_in_by_user_id, check_in_date, entries, wellbeing_score, source, created_at)
SELECT perf_id(2, i), perf_id(4, i), perf_id(1, CASE WHEN i <= :nA THEN i ELSE 1 END),
       :'today'::date - d,
       jsonb_build_array(jsonb_build_object('item_key','walk','done_count',1), jsonb_build_object('item_key','water','done_count',(i + d) % 2),
                         jsonb_build_object('item_key','sleep','done_count',1)),
       1 + (i + d) % 5, 'patient', (:'today'::date - d)::timestamptz + interval '9 hours'
  FROM generate_series(1, :nP) i, generate_series(0, 89) d
 WHERE i % 20 >= 3 AND i % 20 < 17 AND (i + d * 7) % 9 < 2 + (i % 4);

-- ── transitions: the creation row plus about nine moves per profile (200,000 at scale 1) ───────
INSERT INTO rro_transition (profile_id, from_state, to_state, reason, source, created_at)
SELECT perf_id(2, i), NULL, 'intake', 'created', 'system', :'today'::date - (140 - i % 130)::int
  FROM generate_series(1, :nP) i;
INSERT INTO rro_transition (profile_id, from_state, to_state, reason, source, metadata, created_at)
SELECT perf_id(2, i),
       (ARRAY['intake','reverse','restore','optimise','restore','reverse'])[1 + (m % 6)]::rro_state_value,
       (ARRAY['reverse','restore','optimise','restore','reverse','intake'])[1 + (m % 6)]::rro_state_value,
       'review ' || m, (ARRAY['clinician','clinician','admin','patient','system'])[1 + ((i + m) % 5)],
       CASE WHEN (i + m) % 5 = 0 THEN '{"via":"physician_confirm"}'::jsonb END,
       :'today'::date::timestamptz - make_interval(days => ((i * 3 + m * 13) % 365), hours => (i + m) % 24)
  FROM generate_series(1, :nP) i, generate_series(1, 9) m
 WHERE i % 20 >= 3 AND (i + m) % 10 <> 0;

-- ── red flags (about 4% open), reassessments (pending ~8%), outcome reviews, notes ─────────────
INSERT INTO profile_red_flags (profile_id, flag_key, source, raised_by_auth_id, raised_at, status, cleared_by_auth_id, cleared_at, clear_note)
SELECT perf_id(2, i), (ARRAY['very_abnormal_glucose','severe_hypertension','unexplained_weight_loss','other'])[1 + (i % 4)],
       'clinician', perf_id(9, :nA + 1 + (i % :nProv)), :'today'::date::timestamptz - make_interval(days => (i % 70)),
       CASE WHEN i % 25 = 0 THEN 'open' ELSE 'cleared' END,
       CASE WHEN i % 25 <> 0 THEN perf_id(9, :nA + 1 + (i % :nProv)) END,
       CASE WHEN i % 25 <> 0 THEN :'today'::date::timestamptz - make_interval(days => (i % 30)) END,
       CASE WHEN i % 25 <> 0 THEN 'reviewed' END
  FROM generate_series(1, :nP) i WHERE i % 8 = 0;
UPDATE profile_red_flags SET note = 'synthetic' WHERE flag_key = 'other';

INSERT INTO reassessment_trigger (profile_id, reason, source_ref, status, created_at, done_at, done_by_user_id)
SELECT perf_id(2, i), (ARRAY['observation_period','new_report','check_in'])[1 + (i % 3)], 'ref-' || i,
       CASE WHEN i % 12 = 0 THEN 'pending' ELSE 'done' END,
       :'today'::date::timestamptz - make_interval(days => (i % 90)),
       CASE WHEN i % 12 <> 0 THEN :'today'::date::timestamptz - make_interval(days => (i % 40)) END,
       CASE WHEN i % 12 <> 0 THEN perf_id(1, :nA + 1 + (i % :nProv)) END
  FROM generate_series(1, :nP) i WHERE i % 4 = 0;

INSERT INTO care_outcome_review (profile_id, decision, note, reviewed_by_user_id, rro_state, plan_version, review_point, created_at)
SELECT perf_id(2, i), (ARRAY['continue','adjust_plan','step_back_review','discharge_to_optimise_monitoring'])[1 + (i % 4)], 'synthetic review',
       perf_id(1, :nA + 1 + (i % :nProv)), 'reverse', 1, '{}'::jsonb, :'today'::date::timestamptz - make_interval(days => (i % 120))
  FROM generate_series(1, :nP) i WHERE i % 7 = 0;

INSERT INTO clinician_note (profile_id, author_user_id, author_role, body, created_at)
SELECT perf_id(2, i), perf_id(1, :nA + 1 + (i % :nProv)), 'doctor', 'Synthetic note ' || n, :'today'::date::timestamptz - make_interval(days => ((i + n * 9) % 100))
  FROM generate_series(1, :nP) i, generate_series(1, 2) n WHERE i % 3 = 0;

-- ── stored outcomes: weekly rows for the last 8 weeks for planned profiles (the compute job) ───
INSERT INTO profile_outcome (profile_id, period_start, period_end, adherence_pct, check_in_count, rro_state, domain_statuses, plan_version, computed_at)
SELECT perf_id(2, i), (:'today'::date - 7 * w - 6), (:'today'::date - 7 * w), CASE WHEN (i + w) % 11 = 0 THEN NULL ELSE ((i * 7 + w * 13) % 101)::numeric END,
       (i + w) % 8, 'reverse', '{"metabolic":"reverse"}'::jsonb, 1, (:'today'::date - 7 * w + 1)::timestamptz + interval '21 hours'
  FROM generate_series(1, :nP) i, generate_series(1, 8) w
 WHERE i % 20 >= 3 AND i % 20 < 17;

-- ── access log (the table that grows with every read), admin actions, notifications ─────────────
INSERT INTO phi_access_log (actor_id, actor_role, profile_id, action, resource_type, purpose, method, path, status_code, success, duration_ms, occurred_at, detail)
SELECT perf_id(9, :nA + 1 + (n % :nProv))::text, (ARRAY['provider','provider','patient','admin'])[1 + (n % 4)], perf_id(2, 1 + (n % :nP)),
       CASE WHEN n % 50 = 0 THEN 'admin.console.summary.read' ELSE 'case.read' END, 'profile', 'treatment', 'GET', '/profiles/x',
       CASE WHEN n % 40 = 0 THEN 403 ELSE 200 END, n % 40 <> 0, 5 + n % 90,
       :'today'::date::timestamptz - make_interval(secs => (n * 17) % (86400 * 150)), NULL
  FROM generate_series(1, :nLog) n;

INSERT INTO admin_actions (admin_id, action_type, target_type, target_id, reason, created_at)
SELECT perf_id(1, :nA + :nProv + 1), (ARRAY['verify_provider','suspend_provider','suspend_user','update_settings','export_data'])[1 + (n % 5)]::admin_action_type,
       'provider', perf_id(3, 1 + (n % :nProv)), 'synthetic', :'today'::date::timestamptz - make_interval(secs => (n * 53) % (86400 * 120))
  FROM generate_series(1, :nAdminActions) n;

INSERT INTO notification_log (profile_id, channel, subject, status, sent_at, error, metadata, created_at)
SELECT perf_id(2, 1 + (n % :nP)), (ARRAY['email','email','sms'])[1 + (n % 3)]::notification_channel, 'Synthetic',
       (ARRAY['sent','sent','sent','sent','failed','queued'])[1 + (n % 6)]::notification_status, NULL, CASE WHEN n % 6 = 4 THEN 'smtp' END,
       jsonb_build_object('idempotency_key', 'perf-' || n),
       :'today'::date::timestamptz - make_interval(secs => (n * 31) % (86400 * 100))
  FROM generate_series(1, :nNotif) n;

-- ── consent: four caregiver consents per profile, verified-consent requests for some ───────────
INSERT INTO caregiver_consent (profile_id, account_user_id, consent_type, status, granted_by, granted_at, created_at, updated_at)
SELECT p.id, p.account_user_id, t::caregiver_consent_type, 'granted', p.account_user_id, p.created_at, p.created_at, p.created_at
  FROM profiles p, unnest(ARRAY['care_coordination','health_data','ai_analysis','notifications']) t
 WHERE p.is_self = false;

INSERT INTO consent_verification (profile_id, requester_user_id, respondent, recipient_email, jurisdiction, threshold_age, age_band, scope, status, token_hash, expires_at, created_at, updated_at, verified_at, declined_at)
SELECT perf_id(2, i), p.account_user_id, 'subject', 'person' || i || '@perf.invalid', 'IN-DPDP', 18, 'adult',
       '["care_coordination","health_data","ai_analysis","notifications"]'::jsonb,
       CASE WHEN i % 5 = 0 THEN 'pending' WHEN i % 5 = 1 THEN 'declined' ELSE 'verified' END,
       md5('perf-token-' || i) || md5('perf-token2-' || i),
       :'today'::date::timestamptz + make_interval(days => (i % 14)), :'today'::date::timestamptz - make_interval(days => (i % 14)),
       :'today'::date::timestamptz - make_interval(days => (i % 14)),
       CASE WHEN i % 5 > 1 THEN :'today'::date::timestamptz - make_interval(days => (i % 14)) END,
       CASE WHEN i % 5 = 1 THEN :'today'::date::timestamptz - make_interval(days => (i % 14)) END
  FROM generate_series(:nA + 1, :nP) i
  JOIN profiles p ON p.id = perf_id(2, i)
 WHERE i % 7 = 1;

ANALYZE;

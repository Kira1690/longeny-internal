-- Synthetic volume for the ai-content scratch database (perf_ai). FICTITIOUS DATA ONLY.
-- The profile ids are the same counters as core.sql (perf_id(2, n)), so user-provider's calls into
-- ai-content (queue dates, case read) find rows for the same profiles.
--   nP profiles, nClass classifications (about 3.5 for each profile past intake)
\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION perf_id(kind int, n bigint) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4' || lpad(kind::text, 3, '0') || '-8000-' || lpad(to_hex(n), 12, '0'))::uuid
$$;

INSERT INTO rro_classifications (profile_id, provider, contract_version, prompt_version, state, confidence,
                                 pillar_priorities, missing_data, transitioned, created_at, domain_scores,
                                 suggested_state, config_version, rules_version)
SELECT perf_id(2, 1 + (n % :nP)), 'rules', 'v1', 'perf-1',
       (ARRAY['reverse','restore','optimise'])[1 + (n % 3)]::rro_state_value, 0.800,
       '[]'::json, '[]'::json, false,
       :'today'::date::timestamptz - make_interval(secs => (n * 211) % (86400 * 140)),
       jsonb_build_object('overall', 'reverse', 'reviewRequired', n % 17 = 0, 'reviewReason', NULL, 'domains', '[]'::jsonb),
       (ARRAY['reverse','restore','optimise'])[1 + (n % 3)]::rro_state_value, 'cfg-1', 'rules-1'
  FROM generate_series(1, :nClass) n
 WHERE (1 + (n % :nP)) % 20 >= 6;

ANALYZE;

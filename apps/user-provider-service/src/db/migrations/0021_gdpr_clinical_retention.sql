ALTER TABLE "care_outcome_review" ADD COLUMN "anonymised_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "clinician_note" ADD COLUMN "anonymised_at" timestamp with time zone;--> statement-breakpoint
-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- V-W14-1 follow-up (G210): clinical notes are RETAINED BY LAW, not erased.
--
-- At a patient's erasure `clinician_note` and `care_outcome_review` keep their clinical text; the
-- patient link (profile_id) is replaced by a fresh random uuid that is stored nowhere (no key, no
-- mapping table: it cannot be reversed by anyone, this service included), one token per replaced
-- profile so one patient's notes stay grouped under one pseudonym. `anonymised_at` marks the rows;
-- the retention job deletes them CLINICAL_RECORD_RETENTION_YEARS after the note was written
-- (default 10, Vijay to set), through the same function, by row id.
-- The function gains two vocabulary words: 'pseudonym' (only for the key column itself) and 'now'.
-- Rollback: restore the 0020 function body, delete the four allow-list rows below, drop the columns.
-- ─────────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION gdpr_privileged_apply(
  p_op text, p_table text, p_column text, p_ids text[], p_set jsonb
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  target gdpr_privileged_target%ROWTYPE;
  affected bigint := 0;
  step bigint;
  k text;
  v text;
  expr text;
  sets text := '';
  needed text := '';
  pseudo_col text := NULL;
  one_id text;
BEGIN
  SELECT * INTO target FROM gdpr_privileged_target
   WHERE table_name = p_table AND column_name = p_column AND operation = p_op;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gdpr_privileged_apply: % on %.% is not allowed', p_op, p_table, p_column
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_ids IS NULL OR cardinality(p_ids) = 0 THEN
    RETURN 0;
  END IF;

  IF p_op = 'delete' THEN
    EXECUTE format('DELETE FROM %I WHERE %I::text = ANY($1)', p_table, p_column) USING p_ids;
    GET DIAGNOSTICS affected = ROW_COUNT;
    RETURN affected;
  END IF;

  IF p_set IS NULL OR p_set = '{}'::jsonb THEN
    RETURN 0;
  END IF;
  FOR k, v IN SELECT key, value FROM jsonb_each_text(p_set) LOOP
    IF NOT (target.settable ? k) THEN
      RAISE EXCEPTION 'gdpr_privileged_apply: column % of % may not be changed', k, p_table
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v = 'pseudonym' THEN
      IF k <> p_column THEN
        RAISE EXCEPTION 'gdpr_privileged_apply: a pseudonym may only replace the key column itself'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      pseudo_col := k;
      CONTINUE;
    END IF;
    expr := CASE v
      WHEN 'null' THEN 'NULL'
      WHEN 'nil_uuid' THEN quote_literal('00000000-0000-0000-0000-000000000000')
      WHEN 'empty_object' THEN quote_literal('{}')
      WHEN 'erased_text' THEN quote_literal('[erased]')
      WHEN 'now' THEN 'now()'
      ELSE NULL END;
    IF expr IS NULL THEN
      RAISE EXCEPTION 'gdpr_privileged_apply: value % is not in the vocabulary', v
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    sets := sets || CASE WHEN sets = '' THEN '' ELSE ', ' END || format('%I = %s', k, expr);
    needed := needed || CASE WHEN needed = '' THEN '' ELSE ' OR ' END
              || format('%I::text IS DISTINCT FROM (%s)::text', k, expr);
  END LOOP;

  IF pseudo_col IS NULL THEN
    EXECUTE format('UPDATE %I SET %s WHERE %I::text = ANY($1) AND (%s)', p_table, sets, p_column, needed)
      USING p_ids;
    GET DIAGNOSTICS affected = ROW_COUNT;
    RETURN affected;
  END IF;

  -- One fresh token per id. The token is never returned, logged or stored anywhere else.
  FOREACH one_id IN ARRAY p_ids LOOP
    EXECUTE format(
      'UPDATE %I SET %I = %L::uuid%s WHERE %I::text = $1',
      p_table, pseudo_col, gen_random_uuid()::text,
      CASE WHEN sets = '' THEN '' ELSE ', ' || sets END, p_column
    ) USING one_id;
    GET DIAGNOSTICS step = ROW_COUNT;
    affected := affected + step;
  END LOOP;
  RETURN affected;
END;
$$;--> statement-breakpoint
-- The two tables are no longer erased by profile; they are updated by profile and deleted by row id.
DELETE FROM gdpr_privileged_target
 WHERE table_name IN ('clinician_note','care_outcome_review') AND column_name = 'profile_id' AND operation = 'delete';--> statement-breakpoint
INSERT INTO gdpr_privileged_target (table_name, column_name, operation, settable) VALUES
  ('clinician_note',      'profile_id', 'update', '["profile_id","anonymised_at"]'::jsonb),
  ('care_outcome_review', 'profile_id', 'update', '["profile_id","anonymised_at"]'::jsonb),
  ('clinician_note',      'id',         'delete', NULL),
  ('care_outcome_review', 'id',         'delete', NULL)
ON CONFLICT DO NOTHING;--> statement-breakpoint
GRANT UPDATE ON clinician_note, care_outcome_review TO longeny_gdpr_eraser;

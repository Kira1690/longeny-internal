# V-W14-4 — Final migration list (PREPARED, NOT EXECUTED)

> ## NOT EXECUTED
> **Nothing in this file has been run.** No migration was applied to any database, no seed was run,
> no SSH, no AWS call, no deploy. It was written by reading the migration folders, the journals, the
> seed scripts and the earlier runbooks. Every command below is for the person named in section 1,
> after the approvals in section 1.
>
> | Role | Who |
> |---|---|
> | **Runs it** | **Milan** (DevOps), on the target database host, with the migration database role |
> | **Approves the scope and the go** | **Vijay** (which commit, which cards are Done; clinical and legal settings in the runbook) |
> | **Approves the production action itself** | **The user** (SSH, billing, any change to a database that holds real patient data) |
>
> Prepared 2026-10-21, state of the folders at that time (re-listed at the end of the preparation, section 12).
> `longeny-internal` is private and is never deployed; the tree that reaches a server is `BraveLabs/` (root
> `CLAUDE.md`, two-repo rule). Section 2 shows how far `BraveLabs/` is behind this list.

Companion documents: [M-W14-1 production runbook](./week-14-m-w14-1-production-runbook.md) (environment, timers,
grants, monitoring), [M-W12-1 dev deploy runbook](./week-12-m-w12-1-dev-deploy-runbook.md) (box facts, rollback of code),
[docs/37](../../docs/37-gdpr-export-erase.md) (GDPR mechanism), [docs/35](../../docs/35-performance.md) (volumes and timings).

---

## 1. Approval gates (nothing starts before every row says yes)

| Gate | Who | What they confirm | Evidence to keep |
|---|---|---|---|
| **A. Scope** | Vijay | The `BraveLabs/` commit to deploy, and that every Trello card whose files it contains is Done. The migrations in that tree are the list actually applied (section 2 shows the gap today). | commit sha, card list |
| **B. Data** | Vijay + Milan | The pre-checks of section 6 were run on the target and their results read, in particular G136 (duplicate self profiles) and the ai-content rows of 0006/0007/0017 | query output, no patient data pasted |
| **C. Backup** | Milan | A restorable backup of every database exists and a restore was rehearsed once on a scratch database (section 7) | backup id, rehearsal note |
| **D. Rehearsal** | Milan | The complete sequence ran clean on a scratch copy built like production (same Postgres major, same role set), including the migration role that is NOT a superuser (open question Q1) | log of the rehearsal |
| **E. Go** | The user | Production action: who connects, when, billing impact, window | written yes |

If a check in section 9 fails twice: stop and report. Do not try a third variation (same rule as M-W12-1 section 8).

---

## 2. What exists today (facts, with sources)

### 2.1 Databases, variables, folders, counts

| Service | Database (local/dev name, `infrastructure/docker/init-databases.sql`) | Env var read by `drizzle.config.ts` | Folder | `.sql` files | Journal entries | Last tag |
|---|---|---|---|---|---|---|
| auth | `longeny_auth` | `AUTH_DATABASE_URL` | `apps/auth-service/src/db/migrations` | 1 | 1 | `0000_baseline` |
| user-provider (the "core" DB) | `longeny_core` | `CORE_DATABASE_URL` | `apps/user-provider-service/src/db/migrations` | 22 | 22 | `0021_gdpr_clinical_retention` |
| ai-content | `longeny_ai_content` (needs the `vector` extension) | `AI_CONTENT_DATABASE_URL` | `apps/ai-content-service/src/db/migrations` | 21 | 21 | `0020_onboarding_emergency_flag` |
| booking | `longeny_bookings` | `BOOKING_DATABASE_URL` | `apps/booking-service/src/db/migrations` | 2 | 2 | `0001_damp_ozymandias` |
| payment | `longeny_payments` | `PAYMENT_DATABASE_URL` | `apps/payment-service/src/db/migrations` | 2 | 2 | `0001_woozy_enchantress` |

48 files in total (an ai-content `0020` was added by another session while this list was being written, 2026-10-21 14:15 IST, and is included). In every service the `meta/_journal.json` is monotonic in `when` and its tags equal the file names.
Production database names are not decided (open question Q2).

### 2.2 How a migration is applied (read in `node_modules/drizzle-orm/pg-core/dialect.js`, `migrate`)

* `bunx drizzle-kit migrate` (run in the service folder with the variable above exported) creates schema `drizzle` and table
  `drizzle.__drizzle_migrations (id, hash, created_at)` if absent, reads the row with the **highest `created_at`**, and applies
  every journal entry whose `when` is greater.
* **All pending migrations of one service run inside ONE transaction** (`session.transaction`). Any failing statement rolls the
  whole batch back and the database is as it was. Consequences: (a) the sequence is all-or-nothing per service; (b) nothing in
  these files may need to run outside a transaction (no `CREATE INDEX CONCURRENTLY`, none is used); (c) the `ON COMMIT DROP`
  temp tables of user-provider 0016 live until the end of the batch.
* **There are no down migrations.** Rollback is by restoring the backup (section 8).
* A database built earlier with `drizzle-kit push` has the right schema and an empty `__drizzle_migrations`, so a plain `migrate`
  would replay `0000` and fail on the first `CREATE TYPE`. `scripts/baseline-migrations.ts <service-dir> <DATABASE_URL_VAR> --through <tag>`
  records hashes without running anything (header of that script). **For a new production database this is not needed**: run
  `migrate` on the empty database. If production is ever built from a copy of the dev box, use the script with `--through` set to
  the last migration the copy really contains.
* The dev hook `infrastructure/deploy/post-receive` migrates only user-provider and ai-content, and a failing `drizzle-kit migrate`
  there prints no `ok` line but does **not** stop the hook (no `exit` on that path), so it continues to restart services. It is a
  dev mechanism; production migrations are run by hand as below, one service at a time, and the output is read.

### 2.3 Where the client repo stands (`BraveLabs/`, listed read-only on 2026-10-21)

| Service | In `longeny-internal` | In `BraveLabs/` today | Not yet in the client repo |
|---|---|---|---|
| auth | 0000 | 0000 | none |
| user-provider | 0000 to 0021 | 0000 to 0004 | **0005 to 0021 (17 files)** |
| ai-content | 0000 to 0020 | 0000 to 0009 | **0010 to 0020 (11 files)** |
| booking | 0000 to 0001 | no migrations folder | **both** |
| payment | 0000 to 0001 | no migrations folder | **both** |

So the "final list" below is what a production database will need **when the last card is Done and migrated**. Until a card's files
are in `BraveLabs/`, its migration is not part of any deployable tree (root `CLAUDE.md`). Gate A exists for this.

---

## 3. Order across services

There are no foreign keys between databases (profile ids are kept as plain uuids; user-provider 0016 header: "No FK exists on
profile_id anywhere", cross-database ids are read-only history). So the databases are independent as far as schema is concerned.
Recommended order, each step finished and checked (section 9) before the next:

| Step | Action | Why here |
|---|---|---|
| 0 | Gates A to D. Services stopped or in maintenance, or at least no writer on the databases being changed | migrations before restart (post-receive comment) |
| 1 | Prerequisites on each database: extensions (ai-content: `vector`), roles and privileges (section 5.1) | ai-content 0019 and user-provider 0020 create a role; 0000 of ai-content needs `vector(1024)` |
| 2 | **user-provider** (core): pre-checks 6.1, then `migrate` | holds the data-affecting G136 migration; if it needs a human decision it is found first |
| 3 | **ai-content**: pre-checks 6.2, then `migrate` | |
| 4 | **auth**: `migrate` (baseline only), then **seed** (section 10.1) | the seed must run after every release that adds a permission |
| 5 | **booking**, **payment**: `migrate`, only if those services are deployed (they are absent by design on the dev box: `GATEWAY_ABSENT_SERVICES=booking,payment`) | |
| 6 | `apps/user-provider-service/src/db/enforce-append-only.sql` on core and `apps/ai-content-service/src/db/enforce-append-only.sql` on ai-content (section 5.3) | three core triggers exist only in this file |
| 7 | `GRANT EXECUTE ON FUNCTION gdpr_privileged_apply(...)` to the application role, core and ai-content (section 5.2) | without it every erasure fails |
| 8 | ai-content reference seeds (section 10.2) | an empty `rro_domain_config` means the domain engine has no config |
| 9 | Restart auth, user-provider, ai-content, gateway (last); then the checks of section 9 | |
| 10 | Install the timers (runbook section 6) | not part of a deploy |

user-provider 0019 sets `jit = off` on the database; it reaches **new connections only**, so restart user-provider after step 2
(docs/35 section 3.1).

---

## 4. The migrations, in order

Legend for "Data": **none** = adds structure only; **DATA** = reads or changes existing rows, drops data, or installs a function or
role. "Reversible" means by a hand-written statement, not by a down file (there are none).

### 4.1 auth — `apps/auth-service/src/db/migrations`

| File | What it does | Data | Reversible |
|---|---|---|---|
| `0000_baseline.sql` | Creates the 10 tables (`audit_logs`, `consents`, `credentials`, `oauth_accounts`, `permissions`, `processed_events`, `role_permissions`, `roles`, `sessions`, `user_roles`) and their enums and indexes. No row is inserted. Roles and permissions come from the **seed**, not from SQL (CARRY-FORWARD D11). | none | drop the database (empty at this point) |

### 4.2 user-provider (core) — `apps/user-provider-service/src/db/migrations`

| # | File | What it does (one line) | Data | Reversible |
|---|---|---|---|---|
| 0000 | `0000_rro_multi_profile.sql` | Baseline of the core database: all enums and 47 tables (users, providers, marketplace, profiles, caregiver consent, `rro_state`, notifications, GDPR request tables, PHI log...) with `profile_id` columns and indexes. No data statements. | none | drop (empty) |
| 0001 | `0001_onboarding_state_per_profile.sql` | `onboarding_state`: drops unique `(user_id)`, adds unique `(user_id, profile_id)` | constraint swap; fails if duplicates exist on the new pair | re-add the old unique (fails if a user now has several rows) |
| 0002 | `0002_habit_checkins_profile_id.sql` | `habit_checkins.profile_id` (nullable) and index | none | drop column |
| 0003 | `0003_handy_mad_thinker.sql` | Enum `check_in_status`; tables `adherence`, `check_ins` | none | drop tables |
| 0004 | `0004_caregiver_consent_type_enum.sql` | **Rewrites `caregiver_consent.consent_type`** from varchar to enum `caregiver_consent_type`; first maps any out-of-taxonomy value to `care_coordination` and appends `[migration 0004] consent_type migrated from <old>` to `notes`; then a `DO` block aborts the transaction if any stray value is left | **DATA** (UPDATE of consent rows, column type change) | the mapping is recorded in `notes`; type change reversible by `ALTER ... TYPE varchar`, the old value is only in `notes` |
| 0005 | `0005_care_team_and_care_plans.sql` | Enums and tables `care_plans`, `care_plan_versions`, `care_team_member`, `care_team_audit`; partial unique indexes (one active plan, one active lead, one live seat) | none | drop tables |
| 0006 | `0006_rro_domain_state.sql` | Enums `rro_domain`, `rro_domain_status`; tables `rro_domain_state`, `rro_domain_transition`; five new columns on `rro_state` (review/suggestion) | none | drop tables, columns |
| 0007 | `0007_rro_transition_no_ai_source.sql` | Two `rro_state` columns; `CHECK (source <> 'ai_classifier') NOT VALID` on `rro_transition` (framework section 13: the classifier only suggests). `NOT VALID` keeps old rows, checks every new INSERT/UPDATE | structure; **old `ai_classifier` rows survive** (G46: 62 locally) | `ALTER TABLE ... DROP CONSTRAINT rro_transition_no_ai_source` |
| 0008 | `0008_care_tasks_check_ins_outcomes.sql` | Tables `care_plan_task`, `care_plan_check_in`, `check_in_reminder_log`, `clinician_note`, `profile_outcome`; **backfills `care_plan_task` from every active plan's approved current version** (`INSERT ... SELECT ... jsonb_array_elements`, `ON CONFLICT DO NOTHING`); creates function `reject_audit_mutation()` and append-only triggers on `clinician_note` and `care_plan_check_in` | **DATA** (INSERT backfill, function, triggers) | delete the inserted tasks (identifiable by `active_from` = approval time and no check-in), drop triggers/function/tables |
| 0009 | `0009_care_plan_version_generation.sql` | `care_plan_versions.generation` jsonb | none | drop column |
| 0010 | `0010_red_flags.sql` | Table `profile_red_flags` (CHECK constraints, partial unique indexes) and trigger function `profile_red_flags_guard()` (only open to cleared allowed, no delete) | function + trigger | drop trigger, function, table |
| 0011 | `0011_transition_review_snapshot.sql` | `rro_transition.review_snapshot` jsonb, `override_of_review` boolean default false not null, CHECK that an override carries a snapshot | none | drop constraint, columns |
| 0012 | `0012_care_outcome_review_reassessment.sql` | Tables `care_outcome_review`, `reassessment_trigger`; functions `care_outcome_review_guard()` (append-only) and `reassessment_trigger_guard()` (only pending to done); triggers; partial unique indexes | function + triggers | drop |
| 0013 | `0013_provider_queue_case_audit_detail.sql` | `phi_access_log.detail` jsonb (`ADD COLUMN IF NOT EXISTS`) | none | drop column |
| 0014 | `0014_health_map_goals_baseline.sql` | Table `profile_domain_goal` (append-only trigger), view `profile_domain_goal_current`, three `rro_domain_state` baseline columns; **backfills `baseline_at` and `baseline_score`** from the first clinician-written `rro_domain_transition` that reached the baseline status (V-W13-5); `baseline_classification_id` stays NULL for those rows | **DATA** (UPDATE backfill, function, trigger, view) | set the two columns back to NULL for rows that had a `baseline_status`; drop the rest |
| 0015 | `0015_outcomes_reporting_indexes.sql` | Three indexes (`care_outcome_review.created_at`, `profile_outcome.period_end`, `rro_transition.created_at`) | none | drop indexes |
| 0016 | `0016_self_profile_unique.sql` | **Retires duplicate active self profiles, then creates `profiles_one_active_self_idx`.** One `DO` block. See 5.4 | **DATA** (G136) | see 5.4 |
| 0017 | `0017_verified_consent.sql` | Tables `consent_verification`, `consent_verification_audit` (state-coherence CHECKs), partial unique indexes (one open request per profile, unique token hash) | none | drop tables |
| 0018 | `0018_parent_notifications.sql` | Unique partial expression index `notification_log_idempotency_idx` on `metadata->>'idempotency_key'`. Its header gives the rollback | none | `DROP INDEX "notification_log_idempotency_idx"` |
| 0019 | `0019_perf_indexes.sql` | Five indexes (`admin_actions_created_idx`, `notification_log_failed_idx`, `phi_access_log_admin_read_idx`, `profile_outcome_latest_idx`, `provider_verification_provider_idx`) and **`ALTER DATABASE <current database> SET jit = off`** in a `DO` block that downgrades to a WARNING when the role does not own the database (M-W13-1, docs/35 3.1) | **DATA-ish** (database-level setting) | drop indexes; `ALTER DATABASE <db> RESET jit` |
| 0020 | `0020_gdpr_verified_consent_part2.sql` | Tables `gdpr_erasure_certificate`, `gdpr_privileged_target`; new columns (`care_team_member.consent_basis`, `caregiver_consent.verification_method`, `consent_verification.verification_method` and three attestation columns, `gdpr_erasure_requests.certificate_id/executed_by/last_error`); relaxes `recipient_email` and `token_hash` to nullable; new CHECKs; **creates role `longeny_gdpr_eraser` (NOLOGIN), replaces the guard functions of 0008/0010/0012/0014 so that role passes, inserts 8 allow-list rows, creates `SECURITY DEFINER` function `gdpr_privileged_apply(text,text,text,text[],jsonb)`, grants table privileges to the eraser, changes the function owner to the eraser, revokes EXECUTE from PUBLIC, and grants EXECUTE to the migrating role (`current_user`)** | **DATA** (role, functions, privileged grants) | see 5.2 (rollback in the file header) |
| 0021 | `0021_gdpr_clinical_retention.sql` | `anonymised_at` on `clinician_note` and `care_outcome_review`; **redefines `gdpr_privileged_apply`** (adds vocabulary `pseudonym`, `now`); **deletes 2 allow-list rows and inserts 4** (notes and reviews are pseudonymised by profile and deleted by row id); `GRANT UPDATE` on the two tables to the eraser | **DATA** (function, allow-list rows, grants) | header of the file: restore the 0020 function body, delete the four rows, drop the columns |

### 4.3 ai-content — `apps/ai-content-service/src/db/migrations`

| # | File | What it does (one line) | Data | Reversible |
|---|---|---|---|---|
| 0000 | `0000_baseline.sql` | Enums and 13 tables (`ai_requests`, `ai_usage_log`, `document_access`, `document_access_log`, `document_tags`, `document_versions`, `documents`, `embeddings` with `vector(1024)`, `generated_documents`, `processed_events`, `prompt_templates`, `recommendation_cache`, `safety_logs`). **Needs the `vector` extension to exist first.** | none | drop (empty) |
| 0001 | `0001_easy_killer_shrike.sql` | Enums; tables `care_plans`, `intake_submissions`, `plan_versions`, `rro_classifications`, `rro_summaries`; `documents.profile_id` and `reported_at` (nullable) | none (legacy documents keep `profile_id` NULL, see 6.4) | drop |
| 0002 | `0002_light_thunderbolts.sql` | Table `phi_access_log` and indexes | none | drop |
| 0003 | `0003_chilly_the_captain.sql` | Table `onboarding_sessions` | none | drop |
| 0004 | `0004_biomarker_readings_reference_ranges.sql` | Enums and tables `biomarker_readings`, `reference_ranges` (first design) | none | superseded by 0006/0008 |
| 0005 | `0005_rro_scores.sql` | Table `rro_scores` | none | superseded by 0006 |
| 0006 | `0006_drop_readings_benchmarks_scores.sql` | **`DROP TABLE biomarker_readings, reference_ranges, rro_scores CASCADE`** and drops enums `range_sex`, `reading_entry_method` (Week 8 refocus) | **DATA, destructive** | **NOT reversible**: only the backup brings rows back |
| 0007 | `0007_report_processing.sql` | Enums, table `report_pages`, nine new `documents` columns (`processing_status` default `awaiting_upload` ...), FK, queue index; then **two UPDATEs on `documents`**: every non-deleted patient-owned document with a profile and an allowed mime type (`pdf, jpeg, png, tiff`) becomes `uploaded` (queued to be read once), all other `awaiting_upload` rows become `not_applicable` | **DATA** (see 5.5: queues existing documents for the paid reader) | the two UPDATEs cannot be undone from the data alone; restore the backup |
| 0008 | `0008_biomarker_readings_reference.sql` | Recreates `biomarker_readings` (reviewed design) and creates `biomarker_reference` with the enums | none | drop tables |
| 0009 | `0009_model_usage_metering.sql` | Table `ai_usage` and three views (`ai_usage_by_report`, `ai_usage_by_profile_day`, `ai_usage_by_profile`) | none | drop views, table |
| 0010 | `0010_report_sections.sql` | Table `report_sections` and enums | none | drop |
| 0011 | `0011_rro_domain_config.sql` | Enum `rro_domain`, tables `marker_domain`, `rro_domain_config` (one active version enforced by a partial unique index). **Empty until the seed of 10.2 runs** | none | drop |
| 0012 | `0012_intake_functional.sql` | `intake_submissions.functional` jsonb | none | drop column |
| 0013 | `0013_rro_classification_domain_scores.sql` | `rro_classifications`: `domain_scores`, `suggested_state`, `config_version`, `rules_version` | none | drop columns |
| 0014 | `0014_rro_classification_floor_flag.sql` | `rro_classifications.below_confidence_floor` boolean | none | drop column |
| 0015 | `0015_rro_classification_fallback.sql` | `rro_classifications.fallback_from`, `fallback_reason` | none | drop columns |
| 0016 | `0016_care_plan_drafts_log.sql` | Table `care_plan_drafts_log` (provider enum `ai_provider`) | none | drop |
| 0017 | `0017_usage_provider.sql` | `ai_usage.provider` NOT NULL (added with default `unknown`, then default dropped); **three UPDATEs classify existing rows** (model rows `bedrock`; textract rows with `duration_ms <= 5` and no `model_id` become `fake` with cost 0; other textract rows `textract`); two CHECK constraints; replaces the three views (cost and real page counts exclude `fake`, new `fake_pages`) | **DATA** (UPDATEs on metering rows) | the heuristic is irreversible without the backup; the migration comment says it only corrects local test history ("production has no ai_usage textract rows yet"), which must be **verified**, not assumed (6.2) |
| 0018 | `0018_outcome_narratives_log.sql` | Table `outcome_narratives_log` | none | drop |
| 0019 | `0019_gdpr_privileged_erasure.sql` | Table `gdpr_privileged_target`; **creates role `longeny_gdpr_eraser` if absent**; replaces `reject_audit_mutation()`; **installs the three append-only triggers on `phi_access_log`, `care_plan_drafts_log`, `outcome_narratives_log`**; inserts 4 allow-list rows; creates `gdpr_privileged_apply(...)` (`SECURITY DEFINER`, owned by the eraser); grants; revokes EXECUTE from PUBLIC; grants EXECUTE to `current_user` | **DATA** (role, function, triggers) | header of the file: drop the function and table, restore `reject_audit_mutation()` from `enforce-append-only.sql` |
| 0020 | `0020_onboarding_emergency_flag.sql` | `onboarding_sessions.emergency_flagged_at` (timestamptz) and `emergency_cue` (varchar 40), both nullable. Added by the prompt/emergency-language work (G228, G230), not by this card | none (nullable columns, no default) | drop columns |

### 4.4 booking — `apps/booking-service/src/db/migrations`

| File | What it does | Data | Reversible |
|---|---|---|---|
| `0000_baseline.sql` | 11 tables (`booking_reminders`, `bookings`, `calendar_sync`, `notification_preferences`, `notification_templates`, `notifications`, `processed_events`, `push_tokens`, `recurring_bookings`, `scheduled_notifications`, `waitlist`) | none | drop (empty) |
| `0001_damp_ozymandias.sql` | `bookings.profile_id` (nullable) and two indexes | none | drop column |

### 4.5 payment — `apps/payment-service/src/db/migrations`

| File | What it does | Data | Reversible |
|---|---|---|---|
| `0000_baseline.sql` | 10 tables (`gateway_customers`, `gateway_webhook_events`, `invoices`, `order_items`, `orders`, `payments`, `payouts`, `processed_events`, `refunds`, `subscriptions`) and FKs in `DO` blocks | none | drop (empty) |
| `0001_woozy_enchantress.sql` | `orders.profile_id` (nullable) and index | none | drop column |

---

## 5. The data-affecting parts in detail

### 5.1 Prerequisites a migration cannot create for itself

| Need | Needed by | Check |
|---|---|---|
| Extension `vector` in the ai-content database | ai-content `0000` (`embedding vector(1024)`) | `SELECT extname FROM pg_extension WHERE extname='vector';` (the dev init script creates it, `init-databases.sql`; on a managed Postgres the privileged user creates it) |
| The migration role may `CREATE ROLE` | user-provider `0020`, ai-content `0019` (`longeny_gdpr_eraser`) | `SELECT rolcreaterole, rolsuper FROM pg_roles WHERE rolname = current_user;`. If the role already exists (created by an administrator), the migration skips creation |
| The migration role may become the function owner's member | the same two files `GRANT longeny_gdpr_eraser TO current_user` inside an exception block that **swallows every error**, then `ALTER FUNCTION ... OWNER TO longeny_gdpr_eraser` | If the grant was swallowed and the role is not a superuser the `ALTER FUNCTION` fails and the whole batch rolls back. Rehearse with the real (non-superuser) role: **open question Q1** |
| The migration role owns the database | user-provider `0019` (`ALTER DATABASE ... SET jit = off`) | otherwise a WARNING and the setting goes to the parameter group (RDS: `jit = 0`, docs/35 3.1) |
| Postgres major version | all | the perf rehearsal ran Postgres 16 (docs/35 section 1); the dev box runs Postgres 16 + pgvector (`DEPLOYMENT.md`) |

### 5.2 The GDPR privileged function (user-provider 0020 and 0021, ai-content 0019)

What is created and the exact end state (sources: the three files, docs/37 sections 4.1 and 8):

* Role `longeny_gdpr_eraser`, `NOLOGIN`. Owner of `gdpr_privileged_apply`. Holds `SELECT` on `gdpr_privileged_target`; `SELECT, DELETE` (core: `clinician_note`, `care_plan_check_in`, `care_outcome_review`, `profile_domain_goal`, `profile_red_flags`, `reassessment_trigger`; ai-content: `care_plan_drafts_log`, `outcome_narratives_log`); `SELECT, UPDATE` on `phi_access_log`; and, core only, after 0021 `UPDATE` on `clinician_note` and `care_outcome_review`.
* Allow-list rows: core 8 after 0020, then 8 - 2 + 4 = **10** after 0021; ai-content **4**.
* `EXECUTE` is revoked from PUBLIC and granted by the migration to the **migrating role only**. The application role needs its own grant (migration comment: "elsewhere grant EXECUTE to the application role by hand"):

```sql
-- run once on the core database and once on the ai-content database, as the owner of the function or a superuser
GRANT EXECUTE ON FUNCTION gdpr_privileged_apply(text, text, text, text[], jsonb) TO <application role>;
```

Verification query is in section 9. Without the grant an erasure fails at the first append-only table with `permission denied`
and erases nothing locally (docs/37 section 8; gap **G212**).

Rollback: the file headers (core 0020: drop the function and the two tables, restore the trigger functions from 0008/0010/0012/0014;
0021: restore the 0020 body, delete the four rows, drop the columns; ai-content 0019: drop the function and table, restore
`reject_audit_mutation()` from `enforce-append-only.sql`). The role itself is not dropped by any file.

### 5.3 The append-only SQL files are a manual step (and three triggers depend on them)

`apps/user-provider-service/src/db/enforce-append-only.sql` installs triggers on `phi_access_log`, `caregiver_consent_audit`,
`clinician_note`, `care_plan_check_in`, `consent_verification_audit`, `gdpr_erasure_certificate`. Of these only `clinician_note`,
`care_plan_check_in` (migration 0008) and `gdpr_erasure_certificate` (0020) are also created by a migration (checked with `grep
"CREATE TRIGGER"` over the migration folders). **`phi_access_log`, `caregiver_consent_audit` and `consent_verification_audit`
become append-only only when this file is applied.** For ai-content the three triggers are created by migration 0019, and its
`enforce-append-only.sql` is idempotent (`CREATE OR REPLACE`, `DROP TRIGGER IF EXISTS`).

Apply after all migrations (the file references tables created by 0008 to 0020), and re-apply is safe (every statement is
`CREATE OR REPLACE` or `DROP ... IF EXISTS` followed by `CREATE`). It runs in a single `psql -f`; use `-v ON_ERROR_STOP=1`.

### 5.4 user-provider 0016 — duplicate self profiles (G114, G136)

What it does (header of the file): for every account with more than one **active** self profile it keeps the oldest (`created_at`, then
`id`); a newer one is set `status = 'inactive'` **only if nothing depends on it** (no row in any table with a `profile_id` column,
found from `information_schema`, except the creation-time defaults of `rro_state`, `rro_transition`, `onboarding_state`, and the
append-only `phi_access_log`). A duplicate that carries data stays active and is listed in a `WARNING`; then the unique index
`profiles_one_active_self_idx` is created **only if no account is left with two active self profiles**. The migration succeeds either
way; nothing is deleted or merged.

* Retired duplicates are recognisable afterwards as `is_self = true AND status = 'inactive'` (the API cannot deactivate a self profile).
* It cannot see other databases (G136 part 1). **Run the cross-database check of 6.1 before.**
* If it warned, the index does not exist; the application stays safe (advisory lock + `ON CONFLICT DO NOTHING`) and
  `test/self-profile-unique.e2e.ts` fails until the listed accounts are resolved by a human and the index is created by hand with the
  statement in the file header.
* Rollback after the fact: `DROP INDEX profiles_one_active_self_idx;` then `UPDATE profiles SET status='active' WHERE id IN (<ids saved before>)`.
  The ids must be captured in 6.1 step 2 **before** the migration; afterwards the retired set can be re-derived only as "inactive self
  profiles", which also includes profiles a user deactivated.

### 5.5 ai-content 0007 queues existing documents for the paid reader

After 0007, every existing patient document of an allowed type is `processing_status = 'uploaded'`. The background reader picks up
`uploaded` rows (partial index `documents_processing_queue_idx`) when `REPORT_READER_ENABLED` is true (default, `packages/config/src/env.ts`),
and a page without a text layer goes to Textract (paid) and then possibly the extraction model (paid). On a database with existing patient
documents, start ai-content the first time with `REPORT_READER_ENABLED=false`, count the queue (6.2), and decide with the user whether to
let it run. On an empty production database this is a no-op.

### 5.6 Locks and time (what is known, what is not)

* The only migration timings in this repo are the **daily-job** timings and the endpoint timings of docs/35 (a 612 MB core database,
  20,000 profiles). The perf run applied all migrations to an **empty** database (docs/35 section 1) and recorded no per-migration time.
  **No migration was timed on a database with data. Do not quote a duration.** Measure in the rehearsal (gate D).
* Index sizes from docs/35 section 3.2 at that volume: `profile_outcome_latest_idx` 16 MB, `phi_access_log_admin_read_idx` 192 kB,
  `admin_actions_created_idx` 456 kB, `notification_log_failed_idx` 528 kB, `provider_verification_provider_idx` 40 kB.
* PostgreSQL behaviour (general knowledge, not measured here): `CREATE INDEX` without `CONCURRENTLY` blocks writes to that table for the
  build; `ALTER TABLE ... ADD CONSTRAINT ... CHECK` (validated) scans the table under an exclusive lock; `ADD COLUMN` with a constant default
  or none is metadata only. At pilot size these are short; on a table with millions of rows (`phi_access_log`, `care_plan_check_in`) build
  the indexes by hand with `CONCURRENTLY` first (M-W12-1 section 12 point 4), which is possible because `CREATE INDEX IF NOT EXISTS` in the
  migration then finds them. Because all pending migrations of a service share one transaction, **locks taken by an early migration are held
  until the last one of the batch commits**.
* `0020` replaces trigger functions with `CREATE OR REPLACE`, which does not lock the tables for long.

---

## 6. Pre-checks

Run on the target (read-only), results read by Milan and Vijay (gate B). Paste counts only, never rows with patient data.

### 6.1 user-provider (core)

1. State of the database:
   ```sql
   SELECT count(*) FROM drizzle.__drizzle_migrations;            -- 0 / missing = fresh; N = how far it is
   SELECT max(created_at) FROM drizzle.__drizzle_migrations;
   SELECT count(*) FROM profiles;  SELECT count(*) FROM users;    -- empty database = nothing below applies
   ```
2. **G136 (before 0016)**, from M-W12-1 section 12 and the gap row. Save the output (ids only) for the rollback in 5.4:
   ```sql
   SELECT account_user_id, array_agg(id ORDER BY created_at, id) AS profile_ids
     FROM profiles WHERE is_self AND status = 'active'
    GROUP BY 1 HAVING count(*) > 1;
   ```
   If this returns no rows: 0016 changes no data and creates the index. If it returns rows, for **each id that is not the oldest**
   look for references in the other databases, by `profile_id`. Tables that carry `profile_id` (from the three `schema.ts` files):
   * ai-content: `documents`, `intake_submissions`, `rro_classifications`, `rro_summaries`, `care_plans`, `onboarding_sessions`, `biomarker_readings`,
     `report_pages`, `report_sections`, `care_plan_drafts_log`, `outcome_narratives_log`, `ai_usage`, `phi_access_log`
   * booking: `bookings` (the only table with `profile_id`)
   * payment: `orders` (the only table with `profile_id`)
   ```sql
   -- template, one per table and database; $1 = the duplicate id
   SELECT count(*) FROM documents WHERE profile_id = $1;
   ```
   (M-W12-1 section 12 also names booking reminders and payment subscriptions; the schemas have no `profile_id` there. This list
   follows the code.) Any hit: decide with Vijay before running (the migration would still retire a duplicate that only other services
   reference).
3. **0004 stray consent types** (the migration maps them; know how many):
   ```sql
   SELECT consent_type, count(*) FROM caregiver_consent
    WHERE consent_type NOT IN ('care_coordination','health_data','ai_analysis','notifications') GROUP BY 1;
   ```
4. **0007 / G46** rows the new CHECK does not cover: `SELECT count(*) FROM rro_transition WHERE source = 'ai_classifier';` (they stay; the
   physician-confirm gate applies to new rows).
5. **0001 duplicates**: `SELECT user_id, profile_id, count(*) FROM onboarding_state GROUP BY 1,2 HAVING count(*) > 1;` must be empty.
6. **0008 backfill size**: `SELECT count(*) FROM care_plans WHERE status = 'active';`
7. **0014 backfill size**: `SELECT count(*) FROM rro_domain_state WHERE baseline_status IS NOT NULL;`
8. **0019**: who owns the database and may the role alter it: `SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database();` equals `current_user`?
9. **0020**: the role questions of 5.1.
10. **0021 (gdpr_clinical_retention)**, which rewrites `gdpr_privileged_apply` and the allow-list: it must run after 0020 in the same batch or after it. Check the allow-list is at its 0020 state first: `SELECT count(*) FROM gdpr_privileged_target;` (8 before 0021, 10 after), that the role owns the function (`SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE proname='gdpr_privileged_apply';`), and that `clinician_note` and `care_outcome_review` exist with no `anonymised_at` column yet. The migration changes no existing note: `anonymised_at` is a nullable column, and the retained-clinical-record behaviour starts only at the next erasure. Re-grant is not needed (EXECUTE on the replaced function is kept by `CREATE OR REPLACE`); verify with the query in section 9 anyway.
11. Legacy rows from before the multi-profile model (only if the database existed before Week 6): rows with `profile_id IS NULL` in
    `onboarding_state`, `progress_entries`, `habits`, `goals`, `habit_checkins` need the one-off `apps/user-provider-service/src/db/backfill-profile-ids.ts`
    (header: safe to re-run, only touches NULL rows). Not needed for a new database.

### 6.2 ai-content

1. `SELECT count(*) FROM drizzle.__drizzle_migrations;` and the `vector` extension (5.1).
2. **0006 destroys tables**: if the database has run 0004/0005 before, count what is lost:
   `SELECT count(*) FROM biomarker_readings; SELECT count(*) FROM reference_ranges; SELECT count(*) FROM rro_scores;` (tables exist only between 0004 and 0006). Expected on a database being created now: nothing exists yet, 0004 creates and 0006 drops in the same batch.
3. **0007** queue size: `SELECT count(*) FROM documents WHERE owner_type='user' AND profile_id IS NOT NULL AND status <> 'deleted' AND mime_type IN ('application/pdf','image/jpeg','image/png','image/tiff');` (the rows that will become `uploaded`; see 5.5).
4. **0017** claim "production has no textract rows": `SELECT kind, count(*) FROM ai_usage GROUP BY 1;` before the migration, if `ai_usage` exists. The `duration_ms <= 5` rule is a heuristic for local fake OCR; any real fast call would be mislabelled `fake` and zeroed.
5. **0020 (onboarding_emergency_flag)**: additive, two nullable columns on `onboarding_sessions`, no default, no data change. Pre-check only that the table exists and the batch is at 0019: `SELECT count(*) FROM onboarding_sessions;` (informational). After: `SELECT column_name FROM information_schema.columns WHERE table_name='onboarding_sessions' AND column_name IN ('emergency_flagged_at','emergency_cue');` expects 2 rows. Rollback: drop the two columns.
6. Legacy documents without a profile (pre-multi-profile): `SELECT count(*) FROM documents WHERE owner_type='user' AND profile_id IS NULL;`. If non-zero run `apps/ai-content-service/src/db/backfill-document-profiles.ts [--dry-run]` after the core migrations (it asks user-provider which self profile each account has; header: only touches NULL rows, skips accounts it cannot resolve).

### 6.3 auth, booking, payment

Only the existence check of 6.1 step 1. Their migrations are structure only on an empty database. Auth: the permission seed (10.1) is the data step.

### 6.4 Everywhere

| Check | How |
|---|---|
| Disk free on the data volume at least the size of a full dump plus the largest table | `df -h`, `SELECT pg_size_pretty(pg_database_size(current_database()));` |
| No other writer: the services of the database being migrated are stopped or drained; no second copy of a service points at it (two user-provider instances sharing a database caused G114) | `ss -lntp`, service list |
| Clock and window agreed; Milan has a rollback owner | |
| `NODE_ENV=production` set in the shell that runs the seeds (the auth seed then creates no default administrator, G180) | `echo $NODE_ENV` |

---

## 7. Backups (before the first migration)

| What | How | Notes |
|---|---|---|
| Every database | `pg_dump` (custom format) per database, or a managed snapshot taken immediately before; record the id | PHI: stored encrypted, not copied to a laptop without the user's yes (M-W12-1 R0) |
| `drizzle.__drizzle_migrations` of each database | included in the dump (schema `drizzle`) | |
| `profiles` before 0016 | the ids from 6.1 step 2 plus a CSV of the affected rows | the local run kept `/tmp/profiles_backup_0016.csv` in the container (M-W12-1 section 12) |
| Server `.env` | copied aside on the server, mode 600 | |
| Restore rehearsal | restore the dump into a scratch database and run `SELECT count(*)` on the largest tables | gate C |

---

## 8. Rollback notes

* **Schema and data**: there are no down files. For a failed batch nothing to do: the transaction rolled back (section 2.2). For a
  batch that committed and is then found wrong: restore from the backup of section 7 into a scratch database first, never over the
  live one without the user's yes (M-W12-1 section 8).
* **Code only**: if no migration was applied, `infrastructure/deploy/deploy-rollback` returns to the previous commit. After additive
  migrations the old code runs on the new schema (new columns are nullable or defaulted; 0004 and 0017 are the exceptions that change a
  column type or add a NOT NULL column).
* **Not reversible without the backup**: ai-content `0006` (dropped tables), `0007` (document status updates), `0017` (metering
  classification), user-provider `0004` (column type; the old text survives only in `notes`), `0016` (retired set is only
  approximately re-derivable), `0014` (backfill; re-derivable by re-running the statement), `0008` (inserted tasks).
* **Reversible by a hand-written statement**: every pure `ADD COLUMN`, `CREATE INDEX`, `CREATE TABLE` (drop it; drops its data), the NOT
  VALID constraint (drop), `jit = off` (`ALTER DATABASE ... RESET jit`).
* **Seeds** are idempotent and non-destructive (10): nothing to roll back; a wrong `rro_domain_config` v1 is replaced by activating another
  version, not by deleting rows.
* The `longeny_gdpr_eraser` role is created by a migration and removed by none. Dropping it needs the function and the grants removed first.

---

## 9. Post-migration verification

Run after step 9 of section 3. Expected values are from the files cited; `<app role>` is the application's database role.

```sql
-- every database: the journal
SELECT count(*) FROM drizzle.__drizzle_migrations;
--   auth 1 | core 22 | ai-content 21 | booking 2 | payment 2

-- core: structure and the GDPR door
SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname = 'longeny_gdpr_eraser';               -- one row, f
SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner)
  FROM pg_proc p WHERE p.proname = 'gdpr_privileged_apply';                                     -- t, longeny_gdpr_eraser
SELECT has_function_privilege('<app role>', 'gdpr_privileged_apply(text,text,text,text[],jsonb)', 'EXECUTE');  -- t (after the grant)
SELECT has_function_privilege('public', 'gdpr_privileged_apply(text,text,text,text[],jsonb)', 'EXECUTE');      -- f
SELECT count(*) FROM gdpr_privileged_target;                                                    -- core 10, ai-content 4
SELECT tgname, tgrelid::regclass FROM pg_trigger WHERE NOT tgisinternal ORDER BY 2, 1;
--   core: 10 triggers = clinician_note_append_only, care_plan_check_in_append_only, profile_red_flags_guard,
--         care_outcome_review_guard, reassessment_trigger_guard, profile_domain_goal_guard,
--         gdpr_erasure_certificate_append_only (migrations) + phi_access_log_append_only,
--         caregiver_consent_audit_append_only, consent_verification_audit_append_only (enforce-append-only.sql)
--   ai-content: 3 = phi_access_log_append_only, care_plan_drafts_log_append_only, outcome_narratives_log_append_only
SELECT conname, convalidated FROM pg_constraint WHERE conname = 'rro_transition_no_ai_source'; -- core: one row, convalidated = f (NOT VALID by design)
SELECT indexname FROM pg_indexes WHERE indexname = 'profiles_one_active_self_idx';             -- core: one row; none = 0016 warned (5.4)
SELECT account_user_id, count(*) FROM profiles WHERE is_self AND status='active'
  GROUP BY 1 HAVING count(*) > 1;                                                               -- core: no rows
SELECT d.datname, s.setconfig FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase
 WHERE s.setrole = 0;                                                                           -- core: jit=off (else parameter group, 5.1)
SHOW jit;                                                                                       -- on a NEW connection after restart: off

-- ai-content: seeds (section 10.2)
SELECT version, status, activated_at FROM rro_domain_config;                                    -- v1, active
SELECT count(*), count(DISTINCT marker_code) FROM marker_domain;                                -- 205, 162 (marker-domain.seed.json: 205 mappings over 162 markers)
SELECT count(*) FROM biomarker_reference;                                                       -- 169 if every (source, source_row_id) is distinct (biomarker-reference.seed.json: 169 rows, 1 rejected)
SELECT column_name FROM information_schema.columns WHERE table_name='ai_usage' AND column_name='provider';  -- present

-- auth: seeds (section 10.1)
SELECT count(*) FROM roles;          -- 4 (user, provider, admin, super_admin)
SELECT count(*) FROM permissions;    -- 54 at the time of writing (permissionDefs in seed.ts)
```

Then, on the server, with the project's `.env` sourced and `AUTH_DATABASE_URL` set:

```bash
bun run infrastructure/ops/verify-permissions.ts     # exits 1 listing every demanded permission that is missing or ungranted (it only SELECTs: grep for insert/update/delete returns 0)
curl -s http://localhost:<auth port>/health ; curl -s http://localhost:<user-provider port>/health ; curl -s http://localhost:<ai-content port>/health
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:<gateway port>/health      # 200; booking and payment appear under notDeployed when listed in GATEWAY_ABSENT_SERVICES
```

Behavioural proof that the erasure door works after the grant, with the application role (no real data): an erasure of a scratch
account created for the purpose through the API, then the certificate row. Do not use a real account.

---

## 10. Seeds

Roles, permissions, reference data and configuration are **seeded, not migrated** (CARRY-FORWARD D11). A seed process imports the
service's validated config, so it needs the service's environment, including the production rules of `packages/config/src/env.ts`
(for ai-content that means a real `S3_DOCUMENTS_BUCKET` and `REPORT_OCR_PROVIDER` of `textract` or `disabled` even to run a seed). Source
the same `.env` the service uses and set `NODE_ENV=production`.

### 10.1 auth — permissions (G139)

`cd apps/auth-service && bun run db:seed` (`package.json`: `bun run src/db/seed.ts`).

* Upserts 4 roles (`user`, `provider`, `admin`, `super_admin`), the 54 permissions of `permissionDefs`, and the role-to-permission mappings;
  it checks before every insert and deletes nothing, so it is idempotent. **A release that adds a permission must run it again**, otherwise
  every correct request is answered 403 (`admin_console:read` is the G139 example; `post-receive` runs it on every dev deploy).
* The process does not close its pool: wrap in `timeout 120` (the hook does).
* With `NODE_ENV` of `production` or `staging` it creates **no** `admin@` / `superadmin@` accounts (`seed-guard.ts`, `seedTestCredentials`
  throws otherwise; G180). The first real administrator is created by registering and assigning the role through the RBAC routes: **the
  procedure is an open item for Vijay** (G180, row "CLOSED, first-admin procedure open").

### 10.2 ai-content

| Seed | Command (in `apps/ai-content-service`) | What it writes | Idempotent because |
|---|---|---|---|
| Reference tiers | `bun run db:seed-reference` | `biomarker_reference` rows from `src/db/reference-data/biomarker-reference.seed.json` (169 rows, 1 rejected, 162 marker codes) | keyed by `(source, source_row_id)`, updated in place |
| Marker dictionary + domain config | `bun run db:seed-rro-domain` | `marker_domain` (205 mappings over 162 markers, mapping version in the JSON) and `rro_domain_config` **v1** from `rro-domain-config.v1.ts` | marker rows are upserted on `(marker_code, domain)`; v1 is inserted `active` **only if no active config exists**, otherwise `draft`; an existing v1 row is updated in place. All in one transaction |
| `bun run db:seed` | | nothing ("no default seed data" in the file) | |
| **Prompt registry** | **no seed.** It is code: `src/services/prompt-versions.ts` lists every prompt version, and `test/prompt-versions.test.ts` checks a hash snapshot so a prompt cannot change without a version bump. Nothing to run in the database. `prompt_templates` (baseline table) is not seeded by any script. | | |

117 of the 205 marker mappings carry `needs_review` and feed no score until a clinician reviews them (sign-off sheet
`../../../prep/planning/14-scoring-signoff.md`, row 40; G9, G227). Seeding does not change that; it is a clinical sign-off item.

### 10.3 user-provider, booking, payment

| Service | Command | Writes | Needed in production? |
|---|---|---|---|
| user-provider | `bun run db:seed` (`src/db/seed.ts`) | marketplace `categories`, `provider_categories`, `specialties`, `platform_settings`; every insert has `onConflictDoNothing()` | Product reference data; Vijay to confirm the lists are the wanted production values (open question Q6) |
| user-provider | `bun run db:seed:providers` (`seed-providers.ts`, `providers.seed.json`) | fictitious demo provider records for development | **No**, unless Vijay says so; check the file first |
| booking | `bun run db:seed` | `notification_templates` | only if booking is deployed |
| payment | `bun run db:seed` | nothing (file says no default data) | no |

The one-off repair scripts `rehash-lookup-columns.ts` and `repair-saved-item-user-ids.ts` (user-provider `src/db`) fix rows written by old code;
they are for databases that existed before those fixes and have no purpose on a new production database.

---

## 11. Open questions (each needs an answer before gate D)

Related gap rows written by this card: G240 (migration role privileges, Q1), G241 (triggers installed by a manual file, 5.3), G246 (corrections to the dev runbook, Q8), G247 (data-touching migrations and the missing timings, 5.6 and 6).

| # | Question | Why it matters | Who |
|---|---|---|---|
| Q1 | Will the production migration role be a superuser? If not, does `GRANT longeny_gdpr_eraser TO <role>` followed by `ALTER FUNCTION ... OWNER TO longeny_gdpr_eraser` succeed on the chosen platform? Not verified anywhere in the repo: the dev and perf runs use a superuser (docs/37 section 4.1) | the GDPR migrations (core 0020, ai-content 0019) swallow a failed grant and then need ownership; a failure rolls the batch back | Milan (rehearse) |
| Q2 | Production database names and whether a managed Postgres is used. `infrastructure/terraform/` has a security group for RDS but no database resource (grep of the `.tf` files); the dev box runs Postgres in Docker | env var values, extensions, `jit` parameter group, snapshots | Milan, the user |
| Q3 | Which `BraveLabs/` commit is deployed first, and in what order do the 17 + 11 + 2 + 2 missing migration files reach it (section 2.3)? | the deployed tree decides which migrations can run | Vijay, the user |
| Q4 | Is there any production or pilot database that already holds real data (the dev box does not count as production)? If yes: run all of section 6 on it; if it was built with `db:push`, use the baseline script | pre-checks only matter on data | the user |
| Q5 | G136: if the duplicates query returns rows with references in another service, who decides which profile wins and how a merge is done | the migration deliberately never merges | Vijay |
| Q6 | Are the user-provider seed values (categories, specialties, `platform_settings`) the wanted production values? | `seed.ts` was written for development | Vijay |
| Q7 | How is the first production administrator created (G180) and who holds the credentials | the seed creates none in production | Vijay |
| Q8 | M-W12-1 section 12 says migration 0019 adds "six indexes"; the file creates **five** (this document counts the file). Confirm and correct the older text | accuracy of the earlier runbook | author of M-W12-1 |
| Q9 | Does the hook-less production path need a migration step for auth/booking/payment in the deploy tool the user chooses? `post-receive` covers only user-provider and ai-content | a new auth migration would silently not run | Milan |
| Q10 | The first `reassessment-scan` on a database with data queued 6,813 reassessments in the synthetic volume (docs/35 section 4, "a flood by design"). Is that acceptable on day one of the pilot, or should the first run be supervised? | clinician backlog | Vijay |

---

## 12. Re-listed at the end of preparation

Folders re-read on 2026-10-21 after all other files of this card were written: auth 1 file, user-provider 22 (0000 to 0021), **ai-content 21 (0000 to 0020: `0020_onboarding_emergency_flag` appeared while this list was being written and was added)**, booking 2, payment 2 = 48. Journals are monotonic and match the file names in every service. If another session adds a file later, update the counts in sections 2.1, 2.3 and 9 and the table in section 4 before gate A is asked.

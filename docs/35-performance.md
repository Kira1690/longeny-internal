# Performance on seeded volume, and monitoring (M-W13-1)

Reference for operators and for the developers who own the queries. Written for card M-W13-1 (Milan, DevOps); gaps G122, G133,
G165 to G175; spec lines: `plan/rro/week-13-health-map-dashboard.md` (M-W13-1: "index/query performance on seeded data,
monitoring") and the framework diagram section "Shared infrastructure". Nothing here is deployed.

## 1. What was measured, and how to repeat it

`scripts/perf-seed.ts` builds a scratch database from the real migrations, fills it with fictitious volume, starts a real
user-provider and a real ai-content against it, and times the heavy endpoints over HTTP with real logins.

```bash
set -a; source .env; set +a
AUTH_URL=http://localhost:3001 bun run scripts/perf-seed.ts --scale 1 --phase all      # about 25 minutes
bun run scripts/perf-seed.ts --scale 0.1 --phase both --samples 5                       # 3 minutes, a smoke run
```

* It never touches the dev database. It starts its own Postgres 16 (`longeny-perf-pg`, port 5546, pg_stat_statements and
  auto_explain loaded) and Redis (`longeny-perf-redis`, port 6391), creates `perf_core` and `perf_ai`, applies the migrations of
  user-provider and ai-content (empty database, all 20 and 19), seeds the reference data the product never creates through an API
  (the domain config and the marker dictionary, with the same seed commands a deployment runs), and **drops the databases and
  removes both containers afterwards** (`--keep` leaves them for inspection).
* The data is fictitious and deterministic (`scripts/perf-seed/core.sql`, `ai.sql`: `generate_series`, no `random()`, names are
  "Person N", addresses end in `@perf.invalid`). Two runs give the same database.
* Three real accounts are created through auth-service (a provider, an admin, a patient; `perf-*@longeny.test`), and the
  synthetic `users` rows carry their auth ids, so every request is a real login and a real token. The scratch services run on
  :3326 and :3327 with their own Redis; the check-in reminder job is switched off (`CHECKIN_REMINDER_POLL_MS=0`) so the
  synthetic recipients get no mail. The six per-account budgets of the heavy routes are relaxed on the scratch instance only,
  because the run times one route 25 times a minute.
* Each endpoint: 2 warm-up requests, then 25 timed ones, sequential, one caller. The server side comes from
  `pg_stat_statements` (which statements ran, calls, mean and max time) and `auto_explain` (the plan of every statement over 50
  ms, with buffers). The services restart for each phase because a database setting reaches new connections only.
* Phases: **before** (migration 0019 absent: its indexes dropped, JIT on), **jit** (JIT off, still no indexes), **after**
  (the migration as shipped). So each effect has its own column.

### Volume (scale 1)

| Table | Rows |
|---|---|
| users | 14,201 |
| profiles | 20,000 |
| providers | 200 |
| care_team_member | 60,000 |
| care_plan_task | 70,000 |
| care_plan_check_in | 490,000 |
| rro_transition | 157,000 |
| rro_domain_state | 112,000 |
| profile_outcome | 112,000 |
| profile_red_flags | 2,500 |
| reassessment_trigger | 5,000 |
| phi_access_log | 500,000 |
| admin_actions | 20,000 |
| notification_log | 100,000 |
| rro_classifications | 49,999 |
| caseload(provider 1, active) | 1,538 |

The database is 612 MB (`phi_access_log` 215 MB, `care_plan_check_in` 179 MB). The busiest provider holds 1,538 active
patients (the other 199 hold about 300 each). One caller at a time; this is a plan-and-latency test, not a concurrency test (G175).

## 2. Results: p50 / p95 in ms (25 requests each)

| Endpoint | Before | JIT off | After (0019) | p95 < 300 ms |
|---|---|---|---|---|
| provider queue (my-patients) | 1611 / 1731 | 161 / 176 | 162 / 173 | met |
| provider transitions report | 153 / 162 | 156 / 169 | 151 / 163 | met |
| provider adherence report | 208 / 221 | 210 / 234 | 205 / 223 | met |
| admin outcomes report | 269 / 285 | 262 / 276 | 272 / 281 | met |
| admin outcomes report (366 days) | 1001 / 1022 | 987 / 1003 | 992 / 1011 | **not met** |
| admin console summary | 32 / 38 | 32 / 39 | 32 / 37 | met |
| admin console providers (pending) | 27 / 33 | 28 / 36 | 15 / 17 | met |
| admin console audit (all types) | 130 / 148 | 115 / 135 | 71 / 81 | met |
| admin console audit (access_denied) | 13 / 16 | 16 / 17 | 13 / 18 | met |
| dashboard account list | 17 / 19 | 16 / 21 | 16 / 21 | met |
| dashboard (one profile) | 45 / 54 | 45 / 55 | 45 / 51 | met |
| health map (one profile) | 27 / 32 | 28 / 33 | 25 / 29 | met |
| case detail (provider, one profile) | 50 / 64 | 57 / 64 | 51 / 57 | met |

All 13 answered 200. Two numbers are worth reading twice:

* **The provider queue went from 1.7 s to 0.17 s without an index** (section 3.1).
* **The admin outcomes report is not met for a 366-day range, and borderline (281 ms) for the default 90 days**, and no index
  fixes it (section 3.3). Everything else is under 300 ms with room: the next slowest is the provider adherence report at 223 ms,
  most of it the 430 KB it returns (one row per patient of the caseload, no paging).

## 3. What was found

### 3.1 The provider queue: JIT compilation, not a missing index (migration 0019, G166)

The queue is one statement. The planner cannot estimate its aggregated sub-selects and prices the plan at about **1.6 billion**
(it believes the final join returns 89 million rows; it returns 1,500). That crosses `jit_above_cost`, so Postgres compiles 188
functions for every request: `JIT: Timing: Generation 8.5 ms, Inlining 28 ms, Optimization 790 ms, Emission 600 ms, Total 1,426 ms`
inside a statement that took 1,541 ms on average. The same statement with `jit = off`: **134 ms** (`EXPLAIN (ANALYZE)` on the
same database, only the setting changed). A provider with a few dozen patients never reaches the threshold; one with 1,500 does,
on every refresh.

Fix, in migration `0019_perf_indexes.sql`: `ALTER DATABASE <this database> SET jit = off`, written as a `DO` block that warns
instead of failing when the migration role does not own the database (then the setting belongs in the parameter group: RDS
`jit = 0`). It reaches NEW connections: restart user-provider after the migration. Nothing in this service is a long analytical
scan that JIT would speed up. The cause stays: the statement's row estimate is wrong, which is a query-shape problem for its
owner (G166); with JIT off it costs nothing visible. ai-content is not changed (its statements are single-profile index
lookups).

### 3.2 Indexes added (migration 0019, G167)

Only where a plan was a sequential scan or a slow plan at this volume. Median of 7 runs of the very statement, warm, `jit = off`,
indexes dropped then created on the same database (`EXPLAIN (ANALYZE)`):

| Index | Serves | Before ms | After ms | Plan change | Size |
|---|---|---|---|---|---|
| `profile_outcome_latest_idx (profile_id, period_end DESC, computed_at DESC, id, adherence_pct)` | admin adherence distribution: the newest stored outcome of each active profile | 184 | 75 | Index Scan + heap fetch + sort, to Index Only Scan in profile order | 16 MB |
| `phi_access_log_admin_read_idx (occurred_at) WHERE success AND action LIKE 'admin.%'` | admin console audit, type `admin_read` | 98 (page), 98 (count) | 55, 54 | Parallel Seq Scan of 500,000 rows, to Index Scan | 192 kB |
| `admin_actions_created_idx (created_at)` | audit page and summary: admin actions by date | 11 | 8 | Seq Scan, to Index Scan | 456 kB |
| `notification_log_failed_idx (created_at, channel) WHERE status = 'failed'` | summary: failed sends in the last 7 days | 20 | 1.8 | Seq Scan of 100,000 rows, to Index Only Scan | 528 kB |
| `provider_verification_provider_idx (provider_id, status)` | console provider queue: documents by status per provider | 7.7 | 1.1 | two Seq Scans, to index scans | 40 kB |

Endpoint effect (p95): audit page 148 ms to 81 ms, providers page 33 ms to 17 ms. The distribution query is one of six that run
in parallel for the admin report, so its gain (110 ms) shows only when it is the slowest one.

**Looked at and not added.** `profile_red_flags (profile_id, flag_key) WHERE status = 'open'`: the existing
`profile_red_flags_profile_status_idx` already gives an Index Only Scan after VACUUM (1.5 ms against 1.4 ms). A partial index on
`care_team_member WHERE status = 'pending_consent'`: no measurable win, not worth a write cost. The provider transitions report
(163 ms p95 at a 1,538-patient caseload) is under target, so its plan was not steered.

The new indexes slow writes slightly: `phi_access_log` and `profile_outcome` take one more entry per insert. The outcome index is
the only large one (16 MB at 112,000 rows).

### 3.3 Not an index problem: the admin outcomes report (G165)

`GET /admin/reports/outcomes` runs six statements in parallel; the slowest, "moves per period", scans `rro_transition` for the range
and classifies each row. 366 days: **991 ms** (137,000 rows), 90 days: 257 ms. A sequential scan is the right plan (the range is
most of the table) and no index removes the cost. The cost is in `DIRECTION_SQL` (`outcomes-reporting.service.ts`):
`array_position(enum_range(NULL::rro_state_value), t.to_state) > array_position(enum_range(NULL::rro_state_value), t.from_state)` calls
`enum_range` twice for every row, and each call reads the enum catalog: the scan hit **550,224 buffers for a 1,000-page table**.
The same statement with the enum compared directly (`t.to_state > t.from_state`; an enum sorts in declaration order, which is
the order `enum_range` returns, so the direction is identical) runs in **176 ms** against 1,058 ms, same database, same range.
This is a two-line change in a file that was not part of this card, so it was **not applied**: the owner (Vishal) decides, and
`outcomes-reporting.e2e.ts` (independent SQL and JS classification of every move) is the test that proves it unchanged. After
it, the 366-day report would be about 0.35 s in total (the distribution statement, 75 ms with the new index, then runs beside it);
if that is still too slow for a year-long range, the next step is a pre-aggregated table per period filled by the outcome job, not
more indexes.

### 3.4 What stayed fast, and why

The per-profile endpoints (dashboard 51 ms, health map 29 ms, case detail 57 ms) and the account dashboard list (21 ms) read one
profile or one account through indexes that already exist; nothing grows with the platform's size. The provider reports scale
with the caseload, not with the table (adherence 223 ms, transitions 163 ms for 1,538 patients).

## 4. The daily jobs at this volume (the numbers behind the timers)

Through `infrastructure/ops/internal-job.sh`, exactly as the timers call them, 14,000 active patients:

| Job | Run | Seconds | Note |
|---|---|---|---|
| outcomes-compute | 1 | 119 | first run of the week (creates the rows) |
| outcomes-compute | 2 | 69 | rerun: every row exists |
| reassessment-scan | 1 | 30 |  |
| consent-scan | 1 | 5 |  |

* `outcomes-compute` is sequential per profile (about 8.5 ms a profile to create, 5 ms to find it exists). It recomputes the
  measurement before it discovers the row exists, so a rerun costs 70 of the 119 seconds (G170). Headroom against the 900 s client
  timeout: about 7x, so up to roughly 100,000 active patients. Beyond that it needs a set-based "skip the profiles that already have a
  row for the period" step; until then it is fine.
* `reassessment-scan` 30 s: its default client timeout was 60 s (double); it is now 300 s and the unit's `TimeoutStartSec` 600.
* `consent-scan` 5 s for 172 open requests.
* Reassessment-scan queued 6,813 reassessments in this synthetic data in one run: the first run on a database that has never run it
  is a flood by design (G73 said it never ran); the clinicians' backlog check below watches for that.

## 5. Monitoring (no external service, no deploy)

`infrastructure/ops/alert-check.sh` already runs every two minutes (model, OCR, audit, internal HMAC, services) and publishes to the
one SNS topic when a condition starts firing, again after a cooldown, and when it clears. M-W13-1 adds the checks the Week 10 to 13
work introduced. Counts, ages and error codes only; nothing patient-identifying is read or sent.

| Alert key | Fires when | Default | Why it exists |
|---|---|---|---|
| `job_timer_<job>` (three jobs) | the timer is not installed, not active, its last run failed, or there is no `ok http=` line in the journal (`journalctl -t longeny-<job>`) for the allowed age | 36 h (`ALERT_JOB_MAX_AGE_H`); jobs in `ALERT_JOB_TIMERS` | G73, G127, G145 were silent: nothing noticed a scheduler that never ran. A timer installed less than 36 h ago gets that long before it can be called stale |
| `reassessments_growing` | pending reassessments grew by 50 % and by at least 50 over the sample 24 h ago (one sample per run, kept in the state directory) | `ALERT_REASSESS_GROWTH_PCT`, `ALERT_REASSESS_GROWTH_MIN` | clinicians not keeping up, or the scan queueing a flood |
| `outcomes_data_stale` | the newest `profile_outcome.computed_at` is older than 216 h | `ALERT_OUTCOMES_MAX_AGE_H` | the admin adherence figures are stale. See below for why not 36 h |
| `consent_overdue` | a verified-consent request is still `pending` more than a day past its 14-day expiry | fixed | the consent scan is not expiring them, so a `pending` row blocks a profile for ever |
| `red_flag_open_long` | a red flag has been open 7 days or more on an active profile (count and age of the oldest, no ids) | `ALERT_REDFLAG_DAYS` | the patient is paused until the lead clears it |
| `errors_5xx` | 10 or more `"status":5xx` request-log lines across auth, user-provider, ai-content and the gateway in the window | `ALERT_5XX`, window `ALERT_WINDOW_MIN` (10) | server errors as a rate, from the services' own log |

**Why `outcomes_data_stale` is 216 hours (9 days, reviewer decision G169: keep the weekly grid) and not 36.** The stored outcome rows are WEEKLY (docs/22, docs/30: a stored period is
never recomputed, so the period is a fixed Monday-to-Sunday grid, otherwise every day would add an overlapping row per profile).
On six days of seven a healthy job creates nothing, so `max(computed_at)` is up to a week old by design; a 36-hour rule on the
data would page five days a week. The 36 hours apply to the JOB (`job_timer_outcomes-compute`: has it succeeded in 36 h?); the
data rule (8 days = one week plus a day) catches a job that runs and succeeds but computes nothing. If the product wants daily
freshness, the outcome period has to change (a decision for Vijay, G169) and this default with it.

New settings go in `/etc/longeny-alerts.env` next to the topic; `core_q` reads the core database as `longeny_core` through the
same container as the existing checks (`ALERT_CORE_DB` overrides the name). Nothing here is installed by this card:
`install-alerting.sh` is unchanged and the new checks start working the next time the script on the box is updated.

**Proof without installing anything.** `alert-check.sh --dry-run` prints what it would send. On the dev box
(`ALERT_PG_CONTAINER=w7pg ALERT_STATE_DIR=<tmp>`) it fired `job_timer_*` ("not installed" for each of the three) and
`red_flag_open_long` (with `ALERT_REDFLAG_DAYS` lowered) against the real database; with
canned `systemctl` and `journalctl` in front of the PATH it fired `job_timer_*` for a failed unit and for a stale journal,
`errors_5xx` for 12 server errors out of 24 log lines, and `reassessments_growing` for a sample file claiming 100 pending a day
ago against 800 now. The canned binaries are a shell-level unit test of the branches; the database queries ran for real.

## 6. Gaps found by this card

G165 to G175 in `plan/rro/week-10-gaps.md`. In short: the admin direction SQL (G165, not applied), JIT (G166, fixed in 0019 with a
follow-up), the five indexes (G167), the p95 table (G168), the weekly outcome period (G169), the job cost at volume (G170),
the gateway closures (G171, G172), the monitoring defaults (G173), the freshness field (G174), and what this run does not prove
(G175).

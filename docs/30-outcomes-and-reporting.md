# Outcomes and reporting

Frontend-facing reference for Week 13 (V-W13-2). Base path through the gateway: `/api/v1`. Every route needs `Authorization: Bearer <JWT>` and answers with the usual envelope, `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message", "details"? } }`.

Sources: the client's framework section 12 workflow, step 8 "Continuous measurement" (symptoms, biomarkers, function, adherence and outcomes), step 9 "Formal reassessment" and step 10 "Physician-approved transition" (Reverse to Restore to Optimise, or movement backward when clinically appropriate); diagram sections "9 Review, adjust & optimise" and "Shared infrastructure" (admin reporting); plan rows 17 to 19 (`week-10-dashboards-reporting` section 10.2: how many profiles moved over a date range, adherence across the profiles a provider is responsible for, and the numbers must reconcile with the underlying tables).

Three read-only routes:

| Route | Who | What |
|---|---|---|
| `GET /providers/me/reports/transitions` | a provider, for their own patients | stage moves over time |
| `GET /providers/me/reports/adherence` | a provider, for their own patients | adherence across the caseload |
| `GET /admin/reports/outcomes` | an admin | platform-wide **aggregates only**, small cells masked |

Reading writes nothing but access-log rows. None of these is the provider queue ([26](./26-provider-queue-and-case-detail.md)): there are no flags, review state, plan state or "last activity" here, and no worklist order. The case detail of one patient is [26](./26-provider-queue-and-case-detail.md); the patient's own screen is [29](./29-user-dashboard.md).

## Who may do what

| Caller | provider reports | admin report |
|---|---|---|
| Provider | **200**, own active seats only | **403** |
| Admin or super admin | **403** (no seats, no caseload) | **200** |
| Account holder (user role) | **403** | **403** |
| A custom role holding `reports:read` without the provider role | **403** | **403** |
| A custom role holding `admin_reports:read` without the admin role | **403** | **403** |
| No token, bad token | **401** | **401** |
| Revoked token (after `POST /auth/logout`) | **401** `TOKEN_REVOKED` | **401** `TOKEN_REVOKED` |

Permissions (seeded, not migrated): `reports:read` (provider role) and `admin_reports:read` (admin and super admin only). An admin also holds `reports:read` because admins hold every permission; the service refuses them on the provider routes because they have no care team seats. There is no profile id in any route, so there is no 404: another provider's patient is simply not in your answer.

Rate limit: **60 requests a minute per account**, one counter for the two provider reports and a separate one for the admin report (`429 RATE_LIMITED`).

## Which profiles a provider report covers

The same rule as the provider queue: the caller's **active** care team seats (lead or member) on **active** profiles. Not covered: a seat that is `pending_consent`, a removed seat, a deactivated profile, another provider's patient. The whole transition history of a covered profile is included, including moves before the caller joined the team. A provider with no seats gets zeros and empty lists, never an error. Each profile shows its **id and first name only**; no last name, date of birth, contact detail or free text.

## Date range (transitions and admin reports)

| Parameter | Meaning |
|---|---|
| `from` | first day, `YYYY-MM-DD`, UTC. Default: 89 days before `to` |
| `to` | last day, `YYYY-MM-DD`, UTC, **inclusive**. Default: today |
| `granularity` | `week` (Monday to Sunday) or `month` (calendar), UTC. Default `week` |

The default is the last 90 days, today included. At most **366 days**; a future range is valid and answers zeros. A datetime, a wrong format, an impossible date (`2026-02-30`), a reversed range, more than 366 days, an unknown `granularity` or an unknown parameter is **400** (`VALIDATION_ERROR`, or `INVALID_RANGE` for a reversed or too wide range). A lone `from` in the future is reversed against today and is a 400.

A move is in range when its instant is on or after `from` 00:00:00 UTC and before the day after `to`. Period series are **dense**: every period that touches the range is present, with zeros, and the first and last may start before `from` or end after `to` (only moves inside the range are counted).

## 1. Transitions over time

### `GET /providers/me/reports/transitions?from=&to=&granularity=&limit=&offset=`

`limit` 1-200 (default 50) and `offset` page the list of moves only. Response `200`, abridged:

```json
{
  "success": true,
  "data": {
    "generated_at": "2026-11-12T09:30:00.000Z",
    "range": { "from": "2026-08-15", "to": "2026-11-12", "days": 90 },
    "granularity": "week",
    "profiles_in_scope": 3,
    "totals": {
      "transitions": 8,
      "by_direction": { "forward": 5, "step_back": 1, "override_of_review": 1, "red_flag_step_back": 1, "hold": 0 },
      "by_stage_entered": { "intake": 0, "reverse": 5, "restore": 2, "optimise": 1 }
    },
    "periods": [
      {
        "period_start": "2026-11-09", "period_end": "2026-11-15", "total": 8,
        "by_direction": { "forward": 5, "step_back": 1, "override_of_review": 1, "red_flag_step_back": 1, "hold": 0 },
        "by_stage_entered": { "intake": 0, "reverse": 5, "restore": 2, "optimise": 1 }
      }
    ],
    "median_days_in_stage": {
      "intake":   { "median_days": 0.01, "transitions": 3 },
      "reverse":  { "median_days": 12.5, "transitions": 2 },
      "restore":  { "median_days": null, "transitions": 0 },
      "optimise": { "median_days": 40, "transitions": 1 }
    },
    "transitions": [
      {
        "id": "301a33f8-e890-4e29-a418-be8c691c17c1",
        "profile": { "id": "66de1c77-160a-4ca4-b674-53275dc0b66e", "first_name": "Mohan" },
        "from_state": "optimise", "to_state": "reverse",
        "direction": "red_flag_step_back",
        "at": "2026-11-12T09:12:44.000Z",
        "reason_class": "red_flag_step_back",
        "actor_role": "lead",
        "override_of_review": false
      }
    ]
  },
  "meta": { "total": 8, "limit": 50, "offset": 0 }
}
```

`meta.total` is the number of moves in range (all pages). The list is **newest first**, ties broken by move id, so a page boundary is stable between calls.

### Definitions

- **Move.** A row of `rro_transition` with a `from_state`. A profile's first row ("Profile created", no `from_state`) is not a move and is in no count or list.
- **Direction.** Mutually exclusive, first match wins: `red_flag_step_back` (the lead's step back to Reverse under an open red flag), `override_of_review` (the lead confirmed a stage the transition review did not support), `hold` (same stage; only the internal route can write one), `forward` (to a later stage), `step_back` (to an earlier stage). Each listed move also carries `from_state`, `to_state` and `override_of_review`, so an override that went backwards is visible.
- **Stages entered.** Counts by `to_state`, in total and per period.
- **Median days in stage.** For each stage that was **left** in the range: the median number of days the profile had spent in it, counted from the previous transition of the same profile (over its whole history) to the move. Holds are left out; `transitions` is how many moves the median is over; `median_days` is `null` with none. Two decimals.
- **Reason class (never the text).** `red_flag_step_back`, `review_override`, `physician_confirm` (the lead confirmed a stage), `clinician`, `admin`, `patient`, `system`, `other`. The clinician's free-text reason, the review snapshot and the metadata are never returned.
- **Actor role.** `lead` for a physician confirm; otherwise the source of the move (`clinician`, `system`, `patient`, `admin`).

## 2. Adherence across my patients

### `GET /providers/me/reports/adherence?window=28&stage=&lead_only=`

| Parameter | |
|---|---|
| `window` | days, 1-366, default 28, ending today (UTC) |
| `stage` | `intake`, `reverse`, `restore`, `optimise`: only profiles at that confirmed stage |
| `lead_only` | `true`: only profiles where the caller is the lead. `false` is the same as absent |

Response `200`, abridged:

```json
{
  "success": true,
  "data": {
    "generated_at": "2026-11-12T09:30:00.000Z",
    "window": { "days": 28, "from": "2026-10-16", "to": "2026-11-12" },
    "filters": { "stage": null, "lead_only": false },
    "cohort": {
      "profiles": 3, "with_data": 2, "no_data": 1,
      "mean_pct": 21.11, "median_pct": 21.11,
      "distribution": { "0-25": 2, "25-50": 0, "50-75": 0, "75-100": 0 },
      "overdue": 1
    },
    "profiles": [
      {
        "profile_id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
        "first_name": "Mohan",
        "is_lead": true,
        "stage": "reverse",
        "adherence_pct": 13.33,
        "check_in_count": 3,
        "check_in_streak_days": 0,
        "last_check_in_date": "2026-11-08",
        "overdue": true,
        "tasks": { "total": 3, "completed": 0, "expected_total": 45, "done_total": 6 }
      }
    ]
  }
}
```

### Definitions

- **Adherence %.** The V-W11-3 definition, the same number as `GET /profiles/{id}/adherence` and the case detail: per active task, `expected` = `target_count` × days (daily), × ceil(days/7) (weekly) or `target_count` (custom, monthly); `done` = the check-in entries for that task in the window, capped at `expected`; overall = sum(done) / sum(expected). `null` when nothing was expected (no plan, no active task). **A profile with no data is never 0 %**: it is `null`, counted under `cohort.no_data`, and listed last.
- **Check-in streak.** Consecutive check-in days ending at the latest check-in, only while that is today or yesterday; otherwise 0. Over the whole history, not just the window.
- **Overdue.** The provider queue's rule: the profile has an active task and its last check-in (or, with none, the day its tasks began) is `CHECKIN_REMINDER_AFTER_DAYS` (default 2) or more days ago.
- **Tasks.** `total` active tasks; `completed` tasks whose done reached expected in the window; `expected_total` and `done_total` the counts behind the percentage.
- **Buckets.** `0-25` is [0, 25), `25-50` is [25, 50), `50-75` is [50, 75), `75-100` is [75, 100] (100 included). `mean_pct` and `median_pct` are over the profiles with data, two decimals, `null` with none.
- **Order.** Worst first: lowest percentage, ties by profile id, profiles with no data last. The cohort covers the filtered profiles. The list is not paged.

## 3. Admin: platform outcomes

### `GET /admin/reports/outcomes?from=&to=&granularity=`

**Aggregates only.** No profile id, name or row. Response `200`, abridged (note the `"<5"` strings):

```json
{
  "success": true,
  "data": {
    "generated_at": "2026-11-12T09:30:00.000Z",
    "range": { "from": "2026-08-15", "to": "2026-11-12", "days": 90 },
    "granularity": "week",
    "suppression": {
      "rule": "A count from 1 to 4 is returned as '<5'; 0 stays 0. No total is published next to a breakdown.",
      "threshold": 5, "mask": "<5"
    },
    "profiles_by_stage": { "intake": 6855, "reverse": 254, "restore": 32, "optimise": "<5" },
    "transitions": {
      "periods": [
        { "period_start": "2026-11-09", "period_end": "2026-11-15",
          "by_direction": { "forward": 39, "step_back": "<5", "override_of_review": 0, "red_flag_step_back": "<5", "hold": 0 } }
      ]
    },
    "adherence": {
      "source": "profile_outcome",
      "computed_at": "2026-11-12T21:00:41.318Z",
      "distribution": { "0-25": 40, "25-50": 31, "50-75": 22, "75-100": "<5" },
      "no_data": 12
    },
    "reassessments_pending": { "observation_period": 7, "new_report": "<5", "check_in": 0 },
    "open_red_flags": { "gi_bleeding": "<5", "major_deterioration": 0, "…": 0 },
    "outcome_review_decisions": { "continue": 9, "adjust_plan": 5, "step_back_review": "<5", "discharge_to_optimise_monitoring": 0 }
  }
}
```

| Block | What it counts | As of |
|---|---|---|
| `profiles_by_stage` | active profiles by confirmed stage | now |
| `transitions.periods` | moves per period by direction (every profile; the creation row is not a move) | the range |
| `adherence` | the newest stored outcome row (`profile_outcome`) of each active profile whose period ended in the range, by bucket; `no_data` is a row with no adherence | the range |
| `reassessments_pending` | pending reassessments of active profiles, by reason | now |
| `open_red_flags` | open red flags of active profiles, by flag key (every key is present) | now |
| `outcome_review_decisions` | lead decisions by type | the range |

The adherence block is only as fresh as the outcome compute job (`POST /internal/outcomes/compute`, service-to-service): a profile that never had an outcome row is not in it.

**`adherence.computed_at` (G127).** The newest `computed_at` among exactly the stored rows the distribution was built from (the newest row of each active profile whose period ended in the range), as an ISO instant, or `null` when the block used no row. Compare it with `generated_at` to see how stale the figures are; a client should show it next to the chart. A timestamp says nothing about the size of any bucket, so it is not subject to the small-cell rule. The provider adherence report has no such field: it is computed live from the check-ins (window ending today UTC) and reads no stored row.

**The compute job (M-W13-1).** `infrastructure/ops/internal-job.sh outcomes-compute`, run by `longeny-outcomes-compute.timer` daily at 02:30 Asia/Kolkata, sends `{ "periodStart", "periodEnd" }` for the most recent COMPLETE calendar week (Monday to Sunday, UTC: the last Sunday strictly before today UTC). A stored period is never recomputed, so the period has to be a fixed grid; a rolling window would store a new, overlapping row per profile every day. Every run in the same week asks for the same period and answers `created: 0`, so the job is idempotent and a catch-up after downtime is harmless (`OUTCOMES_WEEKS=N` also asks for the N-1 weeks before it, to backfill). Consequence for the report: a profile's newest stored row is at most about eight days old, and `computed_at` moves forward once a week, not daily. See docs/35-performance.md for what the job costs at 14,000 patients.

### Small-cell suppression

To keep a rare combination from identifying a person, **every count from 1 to 4 is returned as the string `"<5"`**. `0` is returned as `0`; `5` and above are exact numbers. A client must treat each cell as `number | "<5"`. **No total is published beside a breakdown**, so a masked cell cannot be recovered by subtracting the visible cells from a total. The rule is stated in `data.suppression`. It is cell-level only: it does not stop someone who asks for overlapping ranges from differencing them (see G129).

## Errors

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | malformed or unknown parameter (`details.issues` lists them) |
| 400 | `INVALID_RANGE` | `from` after `to`, or more than 366 days |
| 401 | `UNAUTHORIZED` / `TOKEN_REVOKED` | no, bad or revoked token |
| 403 | `FORBIDDEN` | wrong role or missing permission (see the table above) |
| 429 | `RATE_LIMITED` | more than 60 requests a minute |

## For backend and operations

### Audit

Every request is written to `phi_access_log`. A successful read writes one row with what it covered, never profile ids: `reports.transitions.read` (`detail`: range, granularity, `profiles_in_scope`, `rows_total`, `rows_returned`), `reports.adherence.read` (`window`, `stage`, `lead_only`, `profiles_returned`) and, for the admin, `admin.reports.outcomes.read` (`purpose` `platform_reporting`, `detail`: range, granularity, `aggregates_only: true`); `profile_id` is null. Refusals (400, 401, 403, 429) are written by the audit middleware as `reports.provider.denied` and `admin.reports.outcomes.denied` with `success = false`.

### Queries

A fixed number of set-based statements however large the caseload (no per-profile query): transitions 2 (caseload, moves with a window function for the days in stage), adherence 4 (caseload, tasks, check-ins in the window, streaks by gaps and islands), admin 6 (stage, moves by period, outcome distribution, reassessments, red flags, decisions), plus one audit insert. The direction, reason class and actor role are one SQL definition (`DIRECTION_SQL` and friends in `outcomes-reporting.service.ts`) used by both the provider and the admin report; periods, medians, buckets, suppression and ordering are the pure functions in `outcomes-reporting.ts` (unit tested on hand-written rows).

Migration `0015_outcomes_reporting_indexes`: `rro_transition(created_at)`, `care_outcome_review(created_at)`, `profile_outcome(period_end)`.

`EXPLAIN (ANALYZE)` on the local database (about 10,000 transitions, 2,100 outcome rows, 9,000 profiles, 2,000 seats), the two heaviest queries:

1. **Admin moves per period, 366 days.** 8 ms. Sequential scan of `rro_transition` (1,017 of 10,160 rows qualify; at 10 % of the table the planner rightly prefers it). `rro_transition_created_idx` becomes the plan when the range is a small part of a larger table.
2. **Admin newest outcome per active profile.** 3.5 ms. Bitmap index scan on `profile_outcome_period_end_idx` (163 rows), hash join to active profiles, distinct on profile.

For comparison, the provider transitions query for the largest local caseload (11 seats) runs in 3 ms (a sequential scan at this size; `rro_transition_profile_idx` is the access path on a larger table) and the streak query in 0.4 ms. None of this is a load test (G133). The load test on synthetic volume (20,000 profiles, 60,000 seats, 200,000 transitions) is in docs/35-performance.md; it found that the "8 ms" admin moves query is 1 second at that size because of how the direction is computed, not because of a missing index (G165).

### Where each number comes from

| Number | Source |
|---|---|
| move, direction, stage entered, reason class, actor role | `rro_transition` (`from_state`, `to_state`, `override_of_review`, `metadata`, `source`, `created_at`) |
| days in stage | difference of `rro_transition.created_at` between consecutive rows of one profile |
| caseload | `care_team_member` (`status = 'active'`) joined to `profiles` (`status = 'active'`) |
| adherence, tasks | `care_plan_task` (`active`) and `care_plan_check_in` through `computeAdherence` |
| streak, last check-in | `care_plan_check_in.check_in_date` |
| admin adherence | `profile_outcome` |
| reassessments, red flags, decisions | `reassessment_trigger`, `profile_red_flags`, `care_outcome_review` |

### Tests

`apps/user-provider-service/test/outcomes-reporting.e2e.ts` (real logins and routes; every number compared with independently written SQL and classification) and `test/outcomes-reporting.test.ts` (pure maths: range, periods, median, buckets, suppression, builders).

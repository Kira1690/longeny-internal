# User dashboard

Frontend-facing reference for Week 13 (V-W13-1). Base path through the gateway: `/api/v1`. Every route needs `Authorization: Bearer <JWT>` and answers with the usual envelope, `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message", "details"? } }`.

Sources: the client's framework workflow step 12 "Delivery and monitoring" and step 2 "Intake and health data", diagram sections "8 Delivery & monitoring" and "2 Intake & health data", plan rows 17 to 19 (one aggregated response per profile, so the frontend does not need six calls per profile switch).

Two routes, both for the **account holder**:

1. **The home screen of one profile, in one call**: `GET /profiles/{id}/dashboard`.
2. **The profile switcher**: `GET /dashboard`, every profile of the account with a one-line status.

Both are read only. Reading writes nothing but audit rows.

## Who may do what

The dashboard is the **account holder's** screen. It is deliberately not a care team view: the care team has the case detail ([26](./26-provider-queue-and-case-detail.md)) and the health map ([27](./27-health-map.md)).

| Caller | `GET /profiles/{id}/dashboard` | `GET /dashboard` |
|---|---|---|
| Account holder of the profile | **200**, `view: "owner"` | **200**, their own active profiles |
| Provider with an active seat on the profile (even holding `dashboard:read`) | **403** | their own account's profiles (none of this patient's) |
| Admin without a seat | **403** | their own account's profiles |
| Provider whose seat is `pending_consent` or was removed, a stranger, another account's profile, an unknown or deactivated profile | **404** (indistinguishable) | n/a |
| Token without `dashboard:read` (for example a plain provider token) | **403** | **403** |
| No token, bad or revoked token | **401** | **401** |

Permission: `dashboard:read`, seeded to the `user` role (admins hold all). It is necessary and never sufficient: the service judges that the caller is the account holder of the profile.

Both routes share one rate limit: **60 requests a minute per account** (`429 RATE_LIMITED`). Neither route takes a query parameter (an unknown one is `400 VALIDATION_ERROR`; `?view=care_team` does not exist).

## The owner view

Everything in the answer is what the account holder may already read on their own routes. The following are **absent** (the keys are not there, they are not empty):

- red flag keys, notes and ids; `review_required`; the list of open flags (only a **count** inside the health map block);
- clinician notes; the care team's draft plan lines; the evidence lines behind a score;
- reassessments and outcome reviews (there is no section for them);
- any AI result a physician has not confirmed (see "Awaiting your doctor" below);
- contact details of the care team (names and roles only), date of birth, phone, email.

## 1. The profile dashboard

### `GET /profiles/{id}/dashboard`

Response `200`, abridged:

```json
{
  "success": true,
  "data": {
    "view": "owner",
    "generated_at": "2026-11-12T09:30:00.000Z",
    "profile": {
      "id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
      "display_name": "Mohan Rao", "first_name": "Mohan", "last_name": "Rao",
      "relation": "father", "is_self": false, "avatar_url": null
    },
    "stage": {
      "key": "restore", "label": "Restore",
      "description": "The focus is on rebuilding what has been lost and bringing it back to health.",
      "goal": null, "entered_at": "2026-10-20T15:12:55.823Z",
      "review_pending": true
    },
    "care_team": {
      "lead": { "name": "Asha Verma", "role": "lead", "is_lead": true },
      "members": [
        { "name": "Asha Verma", "role": "lead", "is_lead": true },
        { "name": "Ravi Menon", "role": "doctor", "is_lead": false }
      ]
    },
    "health_map": {
      "generated_at": "2026-11-12T09:30:00.000Z",
      "overall": { "stage": "restore", "open_flag_count": 1, "next_check_in": { "last_check_in_date": "2026-11-12", "overdue": false, "due_date": "2026-11-14" }, "next_review_due": "2027-01-18T15:12:55.804Z", "unassigned_task_count": 0 },
      "domains": [ { "domain": "metabolic", "label": "Metabolism", "baseline": { "status": "reverse", "score": 3, "at": "…", "classification_id": "…" }, "current": { "available": true, "reason": null, "state": "confirmed", "status": "restore", "score": 2, "at": "…", "confirmed": true, "awaiting_confirmation": false }, "ninety_day": { "status": null, "score": null, "at": null, "classification_id": null, "reason": "not_enough_history" }, "trend_vs_baseline": "improved", "goal": null, "why": { "available": true, "summary": "…" }, "working_on": { "tasks": [] }, "next": { "pending_tasks": [] } } ],
      "sections_status": { "domain_state": "ok", "goals": "ok", "classification": "ok", "basis": "ok", "history": "ok", "plan": "ok", "check_in": "ok", "flags": "ok" },
      "unavailable_reasons": {}
    },
    "care_plan": {
      "status": "approved", "plan_id": "…", "version": 1, "title": "Metabolic reset, phase 1",
      "approved_at": "2026-11-10T08:00:00.000Z", "items_count": 4,
      "next_items": [ { "item_key": "sleep_recovery_wind_down", "label": "Evening wind-down", "frequency": "daily", "target_count": 1 } ]
    },
    "tasks": {
      "counts": { "overdue": 0, "due_today": 1, "upcoming": 1, "done": 2, "total": 4 },
      "next": [
        { "item_key": "sleep_recovery_wind_down", "label": "Evening wind-down", "frequency": "daily", "target_count": 1, "done": 0, "expected": 1, "bucket": "due_today" },
        { "item_key": "nutrition_lifestyle_greens", "label": "Leafy greens", "frequency": "weekly", "target_count": 5, "done": 2, "expected": 5, "bucket": "upcoming" }
      ]
    },
    "check_ins": {
      "last": { "id": "…", "check_in_date": "2026-11-12", "wellbeing_score": 4, "source": "patient" },
      "streak_days": 3, "next_due_date": "2026-11-14", "overdue": false,
      "adherence_28d": { "from": "2026-10-16", "to": "2026-11-12", "overall_pct": 11.9, "expected_total": 143, "done_total": 17, "check_in_count": 3 }
    },
    "reports": {
      "total": 4,
      "items": [ { "id": "…", "name": "Panel 4", "type": "lab_report", "date": "2026-09-01T00:00:00.000Z", "status": "read" } ]
    },
    "readings": {
      "highlights": [ { "reading_id": "…", "report_id": "…", "marker_code": "hba1c", "marker_name": "HbA1c", "panel": "Diabetes", "value": 6.2, "unit": "%", "measured_at": null, "tier": "high", "optimal_band": { "min": 5.2, "max": 5.4, "unit": "%" }, "distance_to_optimal": { "direction": "above", "amount": 0.8, "unit": "%" } } ]
    },
    "bookings": {
      "total": 1,
      "items": [ { "id": "…", "title": null, "session_type": "consultation", "status": "pending", "start_time": "2026-11-13T09:00:00.000Z", "end_time": "2026-11-13T10:00:00.000Z", "timezone": "Asia/Kolkata", "is_virtual": true, "provider_id": "…" } ]
    },
    "notifications": { "total_count": 2, "recent_count": 2, "recent_days": 7, "unread_count": null, "unread_tracked": false },
    "consent": { "verified": false, "consents": [ { "consent_type": "care_coordination", "status": "granted", "granted_at": "…", "revoked_at": null } ] },
    "sections_status": { "stage": "ok", "care_team": "ok", "health_map": "ok", "care_plan": "ok", "tasks": "ok", "check_ins": "ok", "reports": "ok", "readings": "ok", "bookings": "ok", "notifications": "ok", "consent": "ok" },
    "unavailable_reasons": {}
  }
}
```

The sections, always in `sections_status`: `stage`, `care_team`, `health_map`, `care_plan`, `tasks`, `check_ins`, `reports`, `readings`, `bookings`, `notifications`, `consent`. A section that was read and is empty is `ok` with empty content (a new profile returns all eleven, empty, no error).

### What each section holds

| Section | Content | Notes |
|---|---|---|
| `profile` | id, display name, relation, `is_self` | always present |
| `stage` | `key` (`intake`, `reverse`, `restore`, `optimise`), plain `label` and `description`, the free-text `goal`, `entered_at`, `review_pending` | `review_pending` is a **boolean only**: the care team has a review to do (an open red flag) or a stage suggestion waits for the lead. The owner is never told which or why. Show it as "your care team is reviewing your plan". |
| `care_team` | `lead` and `members`: display name, role, `is_lead` | Active members only (pending proposals and removed members are not listed). No contact details. |
| `health_map` | The **owner view** of `GET /profiles/{id}/health-map` ([27](./27-health-map.md)), called in-process: `overall`, the eight `domains`, its own `sections_status` | See "Awaiting your doctor". The dashboard's `health_map` status is `unavailable` when the map or any part of it is; the inner `sections_status` says which. |
| `care_plan` | The approved plan in effect: `status` (`approved` or `none`), version, title, `approved_at`, `items_count`, `next_items` (up to 3 open tasks) | A draft is never shown. |
| `tasks` | `counts` and `next` (up to 5 open tasks) | See "Task buckets". |
| `check_ins` | `last` (date, wellbeing score, source), `streak_days`, `next_due_date`, `overdue`, `adherence_28d` | Streak: consecutive days with a check-in counted back from today, still alive on the day after the last one (looks back 365 days). Next due: last check-in (else the day the first task began) plus 2 days (`CHECKIN_REMINDER_AFTER_DAYS`). Adherence is the 28 days to today, as `GET …/adherence`. |
| `reports` | `total` and the 3 newest: id, `name`, `type`, `date` (the report date, else the upload date), `status` | From ai-content. |
| `readings` | `highlights`: up to 5 readings the physician has **confirmed** and that sit outside the Optimal tier, newest measurement first | From ai-content's benchmarks, with the profile's sex and age. A reading read from a report is a proposal until a clinician confirms it and is never shown here. `tier` is one of `low`, `sub_optimal`, `above_optimal`, `high`. Show `optimal_band` and `distance_to_optimal` rather than inferring from the tier name ([11](./11-readings-and-benchmarks.md)). |
| `bookings` | `total` and the next 3 upcoming (pending or confirmed): id, title, session type, status, times, timezone, `is_virtual`, `provider_id` | From booking-service. No meeting link, price or notes: open the booking for those. |
| `notifications` | `total_count` and `recent_count` (last `recent_days` days) of the messages the family may read | `unread_count` is **`null`** and `unread_tracked` is `false`: nothing records that a notification was read yet, so a badge cannot be given. Messages for the care team are never counted. |
| `consent` | Every consent row of the profile, and `verified: false` | Consent is the account holder's own attestation until verified consent ships. |

### Awaiting your doctor

The AI classifier only **suggests**; a physician confirms. In the health map block, for each domain:

| `current.state` | Meaning | `status` / `score` |
|---|---|---|
| `confirmed` | A physician confirmed the domain and nothing newer waits | the confirmed ones |
| `awaiting_clinician_review` | The AI has a newer result the lead has not confirmed | the last **confirmed** values, or `null` when nothing was ever confirmed. The AI result itself is never shown. |
| `no_data` | No evidence yet | `null` |
| `unavailable` | Could not be read | `null` |

`trend_vs_baseline`, the plain-language `why.summary` and the `ninety_day` cell follow the same rule: they are built from confirmed values only (a 90-day cell is shown only when it is the classification the physician confirmed as the baseline; otherwise it is empty with `reason: "not_confirmed"`). After the lead confirms, the next call shows the confirmed status and score.

### Task buckets

A plan line has a frequency, not a due date, so "due" is derived. For each active task of the approved plan:

| Bucket | Rule |
|---|---|
| `overdue` | The task was already active for the whole **previous** period of its frequency (yesterday for `daily`, the 7 days before this week for `weekly`, the 28 before for `custom`) and that period closed below its target |
| `due_today` | A `daily` task still short of its target today |
| `upcoming` | A `weekly` or `custom` task whose current period (7 or 28 days) is still short of its target |
| `done` | The current period is complete |

A task is in one bucket (overdue first). `next` lists the open ones in the order overdue, due today, upcoming, then by `item_key`. `done` and `expected` are the completions in the current period against the target.

### When another service is down

Each section is read on its own; the call is still **200**. `sections_status` says, per section, `ok` or `unavailable`; `unavailable_reasons` gives a short code for each unavailable one (for example `UNAVAILABLE`, `TIMEOUT`, `UPSTREAM_503`, or a database code). An unavailable section is `null`.

| When down | Unavailable | Still returned |
|---|---|---|
| ai-content | `reports`, `readings`, and `health_map` (inside it the classification, basis and history parts) | everything else, including the confirmed status and baseline held by this service |
| booking-service | `bookings` | everything else |

Render "unavailable, try again" for a `null` section; do not render it as empty.

### Errors

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | the profile id is not a UUID, or a query parameter was sent |
| 401 | `UNAUTHORIZED` / `TOKEN_REVOKED` | no, bad, expired or revoked token |
| 403 | `FORBIDDEN` | the token lacks `dashboard:read`, or the caller is not the account holder (care team member, admin) |
| 404 | `NOT_FOUND` | unknown or deactivated profile, or no standing on it (indistinguishable) |
| 429 | `RATE_LIMITED` | more than 60 requests a minute from this account |

## 2. The profile switcher

### `GET /dashboard`

No parameters. Response `200`:

```json
{
  "success": true,
  "data": {
    "generated_at": "2026-11-12T09:30:00.000Z",
    "profiles": [
      {
        "profile_id": "…", "display_name": "Asha Rao", "relation": "self", "is_self": true,
        "stage": { "key": "intake", "label": "Getting started" },
        "review_pending": false,
        "next_task": null,
        "task_counts": { "overdue": 0, "due_today": 0, "upcoming": 0 },
        "last_check_in_date": null, "check_in_overdue": false
      },
      {
        "profile_id": "…", "display_name": "Mohan Rao", "relation": "father", "is_self": false,
        "stage": { "key": "restore", "label": "Restore" },
        "review_pending": true,
        "next_task": { "item_key": "sleep_recovery_wind_down", "label": "Evening wind-down", "bucket": "due_today" },
        "task_counts": { "overdue": 0, "due_today": 1, "upcoming": 1 },
        "last_check_in_date": "2026-11-12", "check_in_overdue": false
      }
    ],
    "sections_status": { "profiles": "ok", "stage": "ok", "tasks": "ok", "check_ins": "ok" },
    "unavailable_reasons": {}
  }
}
```

- The **active profiles of the caller's account**, the account holder's own first, then oldest first. Another account's profiles are never listed; a deactivated one drops out.
- One line per profile, read with a **fixed set of queries** (profiles, stages, tasks, recent check-ins, last check-ins) however many profiles the account has. Use it to draw the switcher, then call the profile dashboard for the profile the user opens.
- The lines use the same definitions as the profile dashboard (`next_task` is its first `tasks.next`; `task_counts` its `counts` without `done`).
- It needs no other service, so it is available when ai-content or booking-service is down. A field that could not be read is `null` and its section is `unavailable`.

Errors: `401`, `403` (token lacks `dashboard:read`), `400` (a query parameter was sent), `429`.

---

## For backend and operations

### Audit

The route middleware writes one `phi_access_log` row per request (`action: dashboard.access`, `resource_type: dashboard`, `purpose: care_delivery`), refusals included. A successful profile read adds a row `dashboard.read.sections` whose `detail` holds the `view`, `sections_returned` and the `sections_status`; a successful account read adds one `dashboard.account.read` row **per profile listed** (`detail.profiles_listed`, `detail.sections_status`), because an access review is per patient.

### Where each field comes from

| Field | Source |
|---|---|
| `profile` | `profiles` |
| `stage` | `rro_state` (`current_state`, `goal`, `entered_at`; `review_pending` from `review_required` and `suggested_state`) |
| `care_team` | `care_team_member` (active) joined to `users` and `providers` |
| `health_map` | `HealthMapService.build(profileId, 'owner')`, in process (no HTTP hop, no extra audit row) |
| `care_plan` | `care_plans` (active) and its approved `care_plan_versions` row |
| `tasks`, `check_ins` | `care_plan_task` (active), `care_plan_check_in` |
| `reports`, `readings` | ai-content `GET /profiles/{id}/reports?limit=3` and `GET /profiles/{id}/benchmarks`, called with the **owner's own bearer token** so ai-content applies its own access rules and audit |
| `bookings` | booking-service `GET /bookings?profileId=…&timeframe=upcoming&limit=3`, with the owner's token |
| `notifications` | `notification_log` (rows whose `metadata.audience` is `care_team` are excluded) |
| `consent` | `caregiver_consent` |

### Environment

No new variables. `AI_CONTENT_SERVICE_URL`, `BOOKING_SERVICE_URL`, `HMAC_SECRET` and `CHECKIN_REMINDER_AFTER_DAYS` are used as elsewhere.

### Database

No migration. Permission `dashboard:read` is **seeded** (`bun run db:seed` in auth-service), not migrated; existing users need a new login to carry it.

### Tests

`apps/user-provider-service/test/dashboard.e2e.ts` (real logins, API-created fixtures, real reports and readings, every field cross-checked against the tables, the negative matrix, PHI audit, rate limit, ai-content down, booking-service down) and `apps/user-provider-service/test/dashboard.test.ts` (task buckets including `overdue`, streak, review pending, next check-in date, highlights).

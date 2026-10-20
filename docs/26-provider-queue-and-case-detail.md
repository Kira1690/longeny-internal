# Provider patient queue and case detail

Frontend-facing reference for Week 12 (V-W12-1 and V-W12-2). Base path through the gateway: `/api/v1`. Every route needs `Authorization: Bearer <JWT>` and answers with the usual envelope, `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message", "details"? } }`.

Sources: `plan/rro/week-08-workspace.md` sections 8.1 (queue) and 8.2 (case detail), framework section 12 step 5 (clinical review and the RRO pathway), diagram "6 Care team assignment" and "8 Delivery & monitoring".

Two reads for the clinician workspace:

1. **The queue**: the provider's own patients, what needs attention first (`GET /care-team/my-patients`).
2. **The case detail**: everything about one patient on one screen (`GET /profiles/{id}/case`).

Neither writes anything but audit rows, and neither moves the RRO stage (that is the lead's confirm, [24](./24-transition-criteria.md)).

## Who may do what

| Caller | Queue | Case detail |
|---|---|---|
| Provider, active seat on the profile | their own seats only | **200** |
| Provider, seat still `pending_consent` or removed | not listed | 404 |
| Provider with no seat, or an unknown / deactivated / other account's profile | not listed | 404 |
| Account holder (owner) | 403 | **403** (they use their own routes) |
| Admin without a seat | 403 | 403 |
| Any token without the permission | 403 | 403 |
| No token, bad or revoked token | 401 | 401 |

Access follows the **seat**, never the role: a provider sees a patient only through an active care team seat (the account holder confirmed them, see [22](./22-care-team-and-care-plans.md)). Permissions: the queue needs `care_team:read` and the `provider` role; the case needs the new `case:read` (seeded to `provider`; admins hold all, and are refused by the service). A permission is necessary and never sufficient.

The queue is rate limited to 120 requests a minute per account, the case to 60 (`429 RATE_LIMITED`). Every call, refusals included, is written to the PHI access log.

---

## 1. The queue

### `GET /care-team/my-patients`

> **Changed in Week 12 (approved, G79/G80):** the default order is now the queue order (acute flag, review required, oldest activity), the default `limit` is 100 (max 200), and an account holder or an admin without a seat now gets 403 instead of an empty list.

The same path as before, extended **additively**: `data` is still an array of the caller's patients (the original keys are unchanged), each row gained fields, and a `meta` object was added.

Query (all optional, combinable; an unknown parameter is `400`):

| Parameter | Values | Meaning |
|---|---|---|
| `stage` | `intake`, `reverse`, `restore`, `optimise` | the confirmed RRO stage |
| `flag` | `open`, `acute`, `none` | open red flags / an acute one / no open flag |
| `review_required` | `true`, `false` | clinical review is required |
| `lead_only` | `true` | only profiles where the caller is the active lead |
| `q` | 1 to 100 characters | case-insensitive substring of the patient's first name, last name or both (a `%` or `_` is literal) |
| `limit` | 1 to 200, default 100 | page size |
| `offset` | 0 or more, default 0 | |

Order (total and stable across pages): **acute flag first**, then `review_required`, then the **longest-waiting** patient (oldest `last_activity_at`), then profile id. The order used to be "oldest seat first"; it is now the queue order.

Response `200`:

```json
{
  "success": true,
  "data": [
    {
      "membership_id": "0b7f3c52-5d0e-4a27-9a67-2d9a1f7b6c10",
      "profile_id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
      "role": "lead",
      "is_lead": true,
      "added_at": "2026-10-07T09:00:00.000Z",
      "profile": { "id": "66de…", "first_name": "Ramesh", "last_name": "Iyer", "relation": "father", "is_self": false, "gender": "male" },
      "rro_state": { "current_state": "reverse", "goal": "Reverse type-2 diabetes", "entered_at": "2026-10-01T08:00:00.000Z" },

      "stage": "reverse",
      "review_required": true,
      "red_flags": { "open_count": 2, "acute": true },
      "reassessments": { "pending_count": 1 },
      "check_in": { "last_check_in_date": "2026-10-17", "overdue": true },
      "plan": { "status": "approved", "current_version": 1, "has_draft": true, "pending_clinician_items": 1 },
      "last_classification_at": "2026-10-15T10:12:00.000Z",
      "last_activity_at": "2026-10-18T07:30:00.000Z"
    }
  ],
  "meta": { "total": 14, "limit": 100, "offset": 0, "classification_dates": "ok" }
}
```

The first seven keys are the pre-existing shape. The rest:

* `stage`: the confirmed stage (`rro_state.current_state`); `null` with no RRO state.
* `review_required`: the patient is in clinical review (an open red flag); the stage cannot move and a plan cannot be approved until the lead clears it ([23](./23-red-flags-and-clinical-review.md)).
* `red_flags`: `open_count`, and `acute`: an open flag with key `acute` (the classifier scored a domain 4) **or** a confirmed domain whose status is `acute`.
* `reassessments.pending_count`: reassessments waiting for the team ([25](./25-care-team-change-outcome-review-reassessment.md)).
* `check_in`: the last check-in date, and `overdue`: the profile has an active care plan task and no check-in for at least `CHECKIN_REMINDER_AFTER_DAYS` days (the same threshold as the patient reminder; with no check-in yet it counts from when the plan took effect). A profile with no active task is never overdue.
* `plan`: `status` is `approved` (a plan is in effect), `draft` (one is being written, never approved) or `none`; `has_draft`: the newest version is an unapproved draft (also while an approved version is in effect); `pending_clinician_items`: placeholders in that draft the lead still has to write (`clinician_to_complete`, for example the prescription line).
* `last_classification_at`: the latest domain classification of the patient; `null` if never classified **or** ai-content could not be asked (see `meta`).
* `last_activity_at`: the latest of the seat start, the last RRO state update, the last check-in and the last clinician note.
* `meta.total`: rows after the filters, before `limit`/`offset`. `meta.classification_dates`: `ok`, or `unavailable` when ai-content could not be reached; then every `last_classification_at` is `null` and the rest of the queue is intact.

What the queue contains: **only** the caller's seats that are `active` on profiles that are `active`. A seat awaiting the owner's confirmation, a removed seat and a deactivated profile are not listed, and deactivating a profile removes it from the queue at once. A provider with no seats gets `200` with an empty list.

Names are shown as the account holder entered them. The queue carries no email, phone, date of birth or notes.

Errors: `400 VALIDATION_ERROR` (any parameter; `error.details.issues` names it); `401`; `403 FORBIDDEN` (not a provider, an admin, or a token without `care_team:read`); `429`.

---

## 2. The case detail

### `GET /profiles/{id}/case`

One aggregated read for the care team. Query (all optional): `notes_limit` (1 to 50, default 10), `check_ins_limit` (1 to 90, default 14), `outcome_reviews_limit` (1 to 20, default 5), `reports_limit` (1 to 10, default 3, each with its sections). Unknown parameters are `400`.

Every section is read **on its own**. One that cannot be read is `null` and `unavailable`; the answer is still `200`. `sections_status` says, per section, `ok` (read; possibly empty) or `unavailable`, and `unavailable_reasons` gives a short code for each unavailable one (`AI_CONTENT_UNAVAILABLE`, `TIMEOUT`, `UPSTREAM_503`, …).

```json
{
  "success": true,
  "data": {
    "profile": { "id": "…", "first_name": "Ramesh", "last_name": "Iyer", "relation": "father", "is_self": false, "gender": "male", "age_years": 46, "status": "active", "created_at": "…" },
    "caller": { "membership_id": "…", "role": "lead", "is_lead": true },
    "consent": { "verified": false, "care_team_consent": { "consent_type": "care_coordination", "status": "granted", "granted_at": "…", "revoked_at": null }, "consents": [ … ] },
    "rro": { "current_state": "reverse", "goal": null, "entered_at": "…", "review_required": true, "review_reason": "Open red flag (1): …", "suggested_state": "reverse", "suggested_by": "rules", "suggested_at": "…", "suggested_rationale": "…", "history": [ { "id", "from_state", "to_state", "reason", "source", "override_of_review", "created_at" } ] },
    "intake": { "id", "profile_id", "version": 2, "symptoms": [], "goals": [], "conditions": [], "medications": [], "pillar_priorities": [], "functional": null, "notes": null, "submitted_at": "…" },
    "readings": { "profile_id": "…", "subject": { "sex": "male", "age": 46 }, "panels": [ { "panel": "Diabetes", "markers": [ { "marker_code": "hba1c", "value": 6.2, "provisional": true, "benchmark": { "tier": "high", "optimal_band": { … } } } ] } ], "unmapped": [], "summary": { "markers": 5, "proposed": 5, "unmapped": 0 } },
    "reports": { "total": 2, "items": [ { "id", "title", "processing_status", "reported_at", "…": "the report as the timeline shows it", "sections_status": "ok", "sections": [ { "section_type": "flag", "marker_code": "hba1c", "title": "…", "body": "…", "severity": "attention" } ] } ] },
    "plan": { "status": "approved", "plan_id": "…", "current_version": 1, "in_effect": { "version": 1, "status": "approved", "title": "…", "items": [ … ], "items_count": 2, "pending_clinician_items": 0, "approved_by": "…", "approved_at": "…" }, "draft": { "version": 2, "status": "draft", "items": [ … ], "pending_clinician_items": 1, "generation": { "provider": "rules", … } } },
    "tasks": [ { "id", "item_key", "label", "category", "frequency", "target_count", "instructions", "version", "status", "active_from" } ],
    "notes": { "total": 2, "items": [ { "id", "author_user_id", "author_role", "body", "created_at" } ] },
    "check_ins": { "total": 3, "last_check_in_date": "2026-10-19", "overdue": false, "items": [ { "id", "check_in_date", "entries", "wellbeing_score", "note", "source", "checked_in_by_user_id", "created_at" } ] },
    "adherence": { "from", "to", "days": 28, "check_in_count": 3, "overall_pct": 37.5, "expected_total", "done_total", "items": [ … ] },
    "domain_map": { "classification": { "available": true, "id", "created_at", "config_version", "suggested_state", "overall": { … } }, "domains": [ { "domain": "metabolic", "baseline_status": "reverse", "confirmed": { "score": 3, "status": "reverse", "set_by", "set_at", "basis" }, "latest_classification": { "score": 3, "status": "reverse", "basis": [ { "kind", "input", "score", "ruleId", "text", … } ] }, "status_90d": null, "goal_status": null, "trend_vs_baseline": "unchanged" } ] },
    "transition_review": { "evaluated_at": "…", "current_state": "reverse", "outcome": "criteria_not_met", "forward": { … }, "step_back": null, "blocked_by": [], "basis": { … } },
    "red_flags": { "open_count": 1, "cleared_count": 1, "open": [ { "id", "flag_key", "source", "raised_at", "note", … } ] },
    "reassessments": { "pending_count": 1, "pending": [ { "id", "reason", "source_ref", "status", "created_at" } ] },
    "outcome_reviews": { "total": 1, "items": [ { "id", "decision", "note", "reviewed_by_user_id", "rro_state", "plan_version", "review_point", "created_at" } ] },
    "care_team": [ { "id", "role", "is_lead", "status", "provider": { "user_id", "provider_id", "name" }, "added_at", "since" } ],
    "sections_status": { "consent": "ok", "rro": "ok", "intake": "ok", "readings": "ok", "reports": "ok", "plan": "ok", "tasks": "ok", "notes": "ok", "check_ins": "ok", "adherence": "ok", "domain_map": "ok", "transition_review": "ok", "red_flags": "ok", "reassessments": "ok", "outcome_reviews": "ok", "care_team": "ok" },
    "unavailable_reasons": {}
  }
}
```

The 16 sections: `consent`, `rro`, `intake`, `readings`, `reports`, `plan`, `tasks`, `notes`, `check_ins`, `adherence`, `domain_map`, `transition_review`, `red_flags`, `reassessments`, `outcome_reviews`, `care_team`.

Where each comes from, and what "empty" looks like:

| Section | Source | Empty profile |
|---|---|---|
| `profile` | `profiles`; `age_years` computed from the encrypted date of birth (the date itself is never returned) | `age_years: null` without a date of birth |
| `consent` | `caregiver_consent`; `care_team_consent` is the consent behind the caller's seat. `verified` is `false`: the account holder's attestation until verified consent ships | `consents: []` |
| `rro` | `rro_state` and the last 10 `rro_transition` rows | stage `intake` |
| `intake` | ai-content (the latest stored version) | `null` and **ok** |
| `readings` | ai-content benchmarks: the latest value per marker, its tier, the distance to the optimal band; `sex` and `age` come from the profile. A reading read from a report but not confirmed is flagged `provisional: true` | empty `panels`, `summary.markers: 0` |
| `reports` | ai-content: the newest reports with, for each read report, its narrative sections | `items: []`, `total: 0` |
| `plan` | `care_plans` / `care_plan_versions`: `in_effect` is the approved version, `draft` the team's working copy (with an AI draft's `generation` provenance) | `status: "none"`, both `null` |
| `tasks` | the active `care_plan_task` rows | `[]` |
| `notes` | `clinician_note`, newest first | `total: 0` |
| `check_ins` | `care_plan_check_in`, newest first, with `last_check_in_date` and `overdue` (as in the queue) | `total: 0` |
| `adherence` | the 28 days up to today, as `GET /profiles/{id}/adherence` | `overall_pct: null` |
| `domain_map` | the confirmed `rro_domain_state` (score, status, baseline) and the **latest classification** from ai-content with its evidence (`basis`). `trend_vs_baseline`: `improved`, `worse`, `unchanged` or `null` | `domains: []`, `classification.available: false` |
| `transition_review` | the same review as `GET /profiles/{id}/rro-state/transition-review` ([24](./24-transition-criteria.md)) without `reassessment_pending` | `outcome: "not_applicable"` at intake |
| `red_flags` | open flags and the number cleared | `open_count: 0` |
| `reassessments` | the pending reassessments | `pending_count: 0` |
| `outcome_reviews` | the newest decisions with their frozen review point | `total: 0` |
| `care_team` | the same list as `GET /profiles/{id}/care-team` for the caller: the lead sees seats still pending the owner's consent, other members do not | the lead alone |

**When ai-content is down.** `intake`, `readings`, `reports`, the classification half of `domain_map` and `transition_review` are the sections that need it. They come back `unavailable` (`intake`, `readings`, `reports` and `transition_review` are `null`; `domain_map` still lists the confirmed domains and baseline, with `classification.available: false`), and every other section is unaffected. The answer stays `200`.

**Drafts, notes, flags and reassessments are the team's record.** The account holder never receives this response (403), and their own routes still hide the draft version, the notes and the flags.

Errors: `400 VALIDATION_ERROR` (the profile id is not a UUID, or a query parameter is out of range); `401 UNAUTHORIZED` (also a token revoked by logout); `403 FORBIDDEN` (account holder, admin without a seat, no `case:read`); `404 NOT_FOUND` (unknown, deactivated, no active seat; deliberately indistinguishable); `429 RATE_LIMITED`.

---

## For backend and operations

### Audit

* Every request to either route is written to `phi_access_log` by the middleware (`care_team.my_patients`, `case.access`), refusals included.
* A **successful** case read adds one more row, action `case.read.sections`, whose new `detail` column (`jsonb`) lists `sections_returned` and `sections_status`: names and states only, never patient data. A degraded read lists only the sections actually returned. The write is best effort: a failure is logged and the read is not lost.
* ai-content applies its own PHI audit to the clinician's reads of benchmarks, reports and sections (those calls carry the clinician's own token, see below).

### How the case reads ai-content

* `intake` and the latest classification: `GET /internal/profiles/{profileId}/case-read` (HMAC). The existing `GET /intake/{profileId}` is the account holder's route (a provider is refused there), so this read exists for the care team.
* Last classification dates for a queue page: `POST /internal/classifications/latest-dates` (HMAC, `{ "profileIds": [ …up to 200 ] }`), one call per page.
* Transition review evidence: the existing `GET /internal/profiles/{profileId}/classifications`.
* `readings` and `reports` (with sections): ai-content's own `GET /profiles/{id}/benchmarks`, `GET /profiles/{id}/reports` and `GET /reports/{id}/sections`, called **with the clinician's bearer token**, so ai-content applies its access rule (an active care team seat, asked of user-provider on every call) and its audit to the clinician. The token is forwarded only to `AI_CONTENT_SERVICE_URL`.

### Environment

No new variable. Uses `AI_CONTENT_SERVICE_URL`, `HMAC_SECRET`, `ENCRYPTION_KEY` (the date of birth, for `age_years`) and `CHECKIN_REMINDER_AFTER_DAYS` (the overdue threshold, default 2).

### Database

Migration `0013_provider_queue_case_audit_detail`: `phi_access_log.detail jsonb` (nullable). No other table changed; the queue is one aggregated statement over existing indexes. The new permission `case:read` is **seeded** (`apps/auth-service/src/db/seed.ts`, run `bun run db:seed` in auth-service), not migrated.

### Tests

`apps/user-provider-service/test/provider-queue-case.e2e.ts` (real logins and routes; the ai-content-down case runs against a second user-provider the suite starts) and `provider-queue.test.ts` (the pure derivations: acute, overdue, plan status, filters, order, paging).

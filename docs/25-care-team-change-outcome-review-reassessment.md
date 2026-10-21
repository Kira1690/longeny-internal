# Care team change, outcome review and reassessment

Frontend-facing reference for Week 12 (V-W12-3). Base path through the gateway: `/api/v1`. Every route needs `Authorization: Bearer <JWT>` and answers with the usual envelope, `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message", "details"? } }`.

Framework sources: section 12 step 9 (review, adjust and optimise: a formal reassessment at the observation period and on every new report or check-in, decision F8), step 6 (care team assignment), section 13 (the lead physician decides).

Three features, one theme: the lead physician keeps the team right and looks back at how the patient is doing.

1. **Change the team** in one auditable request (`POST /profiles/{id}/care-team/change`).
2. **Outcome review**: what the physician looks at (`GET /profiles/{id}/outcome-review`) and the decision recorded afterwards (`POST /profiles/{id}/outcome-review`).
3. **Reassessments**: a queue the platform fills (observation period, new report, new check-in) and the lead empties (`GET /profiles/{id}/reassessments`, `POST …/{rid}/done`).

None of these moves the RRO stage. The stage changes only through `POST /profiles/{id}/rro-state/confirm` ([24](./24-transition-criteria.md)).

## Who may do what

| Caller | Change team | Read outcome review / reassessments | Record a review / close a reassessment |
|---|---|---|---|
| Active lead | yes (with `care_team:manage`) | yes | yes |
| Other active care team member | 403 | yes | 403 |
| Admin | yes (with `care_team:manage`) | yes | 403 |
| Account holder (owner) | 403 | 403 (they are told nothing about reassessments or reviews) | 403 |
| Anyone else, unknown or deactivated profile | 404 | 404 | 404 |

Permissions (seeded to the `provider` role; admins hold all): `care_team:manage`, `outcome_review:read`, `outcome_review:write`, `reassessment:read`, `reassessment:resolve`. A permission is necessary and never sufficient: the seat on this profile decides. All routes are rate limited to 120 requests per minute per account (`429 RATE_LIMITED`, the care team routes share one budget) and every call, refusals included, is written to the PHI access log.

---

## 1. Change the team

### `POST /profiles/{id}/care-team/change`

Body:

```json
{
  "reason": "Dr. Rao is going on leave; Dr. Iyer takes over and a physiotherapist joins.",
  "changes": [
    { "op": "add", "providerId": "9d3e1f60-2b7a-4c85-a1d4-5e6f7a8b9c0d", "role": "physiotherapist" },
    { "op": "change_role", "memberId": "0b7f3c52-5d0e-4a27-9a67-2d9a1f7b6c10", "role": "nutrition" },
    { "op": "transfer_lead", "memberId": "7a1d2e44-0c3b-4f58-8e6d-3b9c5a4d7e21", "previous_lead_role": "coach" },
    { "op": "remove", "memberId": "5e14ab05-cbaa-4fa4-809c-87a2a4e268bc" }
  ]
}
```

* `reason`: required, 1 to 1000 characters, trimmed. It goes into the audit trail.
* `changes`: 1 to 10 operations, applied **in order**, **all or none** in one transaction. `add` (`providerId` is the provider's marketplace id, `role`), `remove` (`memberId`), `change_role` (`memberId`, `role`), `transfer_lead` (`memberId`, optional `previous_lead_role`, default `doctor`). Unknown fields are refused.
* This is the single entry point over the single-step routes (`POST/PATCH/DELETE …/care-team`); both keep working and follow the same rules.

Rules (identical to the single-step routes):

* **Consent is respected.** An added member is `pending_consent` and has **no access** until the account owner confirms them (`POST …/care-team/{mid}/consent`). A new lead must already be `active`, so a handover to a just-added member needs the owner's confirmation first (a separate request).
* **Exactly one active lead at all times.** A team that had an active lead before the request has exactly one after it, or the whole request is refused `409 LAST_LEAD` and nothing changes (for example the sole lead removing themselves). To replace the lead, put `transfer_lead` before the `remove`.
* The lead's own role cannot be changed (`LEAD_ROLE_FIXED`); a role change to `lead` is `422 USE_TRANSFER_LEAD`.
* **An open red flag does not block it**: a team must be changeable precisely when a patient is in trouble. `CLINICAL_REVIEW_REQUIRED` never applies here.

Response `200`:

```json
{
  "success": true,
  "data": {
    "change_id": "3a5c7e90-1b2d-4f68-9a0c-d1e2f3a4b5c6",
    "reason": "Dr. Rao is going on leave; …",
    "applied": [
      { "op": "add", "membership_id": "…", "before": null, "after": { "role": "physiotherapist", "is_lead": false, "status": "pending_consent" } },
      { "op": "transfer_lead", "membership_id": "…", "before": { "role": "physiotherapist", "is_lead": false, "status": "active" }, "after": { "role": "lead", "is_lead": true, "status": "active" } }
    ],
    "team": [ /* same shape as GET …/care-team, as the caller sees it */ ]
  }
}
```

Errors: `400 VALIDATION_ERROR` (body); `401`; `403 FORBIDDEN` (owner, non-lead member, token without `care_team:manage`); `404 NOT_FOUND` (profile or provider or member unknown, deactivated, no standing, or a member id from another profile); `409` `ALREADY_ON_TEAM`, `LEAD_EXISTS`, `MEMBER_NOT_ACTIVE`, `ALREADY_LEAD`, `LEAD_ROLE_FIXED`, `LEAD_HAS_TEAM`, `LAST_LEAD`; `422` `LEAD_REQUIRED`, `USE_TRANSFER_LEAD`; `429`.

Audit (`care_team_audit`): each operation writes its usual row (`added`, `role_changed`, `lead_transferred`, `removed`) plus `change_id`, `change_reason`, `before` and `after` in `metadata`; one `team_change` summary row carries `change_id`, `reason`, `acted_as` (`member` or `admin`), the `operations` list (same as `applied`) and `lead_before` / `lead_after`. It is filed under the acting lead's seat (an admin's: the first affected seat). Group a change with `metadata->>'change_id'`.

---

## 2. Outcome review

### `GET /profiles/{id}/outcome-review?history=5`

Permission `outcome_review:read`; active care team members and admins only. Read-only. `history` (0 to 50, default 5) is how many past decisions to include.

```json
{
  "success": true,
  "data": {
    "profile_id": "…",
    "evaluated_at": "2026-11-03T09:14:22.000Z",
    "current_state": "reverse",
    "review_required": false,
    "plan_version": 2,
    "outcomes": [ { "id": "…", "period_start": "2026-10-07", "period_end": "2026-11-03", "adherence_pct": 71.43, "check_in_count": 20, "rro_state": "reverse", "domain_statuses": { "metabolic": "reverse" }, "plan_version": 2, "computed_at": "…" } ],
    "adherence": { "from": "2026-10-07", "to": "2026-11-03", "days": 28, "overall_pct": 71.43, "check_in_count": 20, "expected_total": 28, "done_total": 20 },
    "check_in_streak": { "current_days": 3, "last_check_in_date": "2026-11-03", "check_ins_in_window": 20 },
    "classification": { "available": true, "id": "…", "created_at": "…", "config_version": "v1", "suggested_state": "reverse" },
    "domains": [
      { "domain": "metabolic", "baseline_status": "reverse", "confirmed": { "score": 3, "status": "reverse" }, "latest_classification": { "score": 2, "status": "restore" }, "status_90d": null, "goal_status": null, "trend_vs_baseline": "improved" }
    ],
    "transition_review": { "outcome": "criteria_not_met", "forward_target": "restore", "meets_suggested_criteria": false, "step_back_target": null, "blocked_by_count": 0, "criteria_version": "tc-1" },
    "open_red_flags": [ { "id": "…", "flag_key": "severe_hypertension", "source": "clinician", "raised_at": "…" } ],
    "reassessments": { "pending_count": 1, "pending": [ /* reassessment objects, below */ ] },
    "reviews": [ /* most recent decisions, newest first, same shape as the POST response */ ]
  }
}
```

| Field | Meaning |
|---|---|
| `outcomes` | The six most recent stored `profile_outcome` rows (V-W11-3), newest period first |
| `adherence` | The same figures as `GET …/adherence` for the 28 days up to today (V-W11-3 code). `overall_pct` is `null` when nothing was expected, never 0 |
| `check_in_streak` | Consecutive check-in days ending at the latest check-in; `0` unless that is today or yesterday |
| `domains[].trend_vs_baseline` | The latest classification's status (or the confirmed one when there is none) against the baseline the lead first confirmed: `improved`, `unchanged`, `worse`, or `null` when either side is unknown |
| `transition_review` | A summary of [24](./24-transition-criteria.md). If ai-content cannot be reached, `classification` is `{ "available": false, "reason": … }` and `transition_review` is `{ "unavailable": true, "reason": … }`; the rest is still returned |

Errors: `400` (`history`), `401`, `403` (owner, token without `outcome_review:read`), `404`, `429`.

### `POST /profiles/{id}/outcome-review`

Permission `outcome_review:write`; the **active lead only**.

```json
{ "decision": "adjust_plan", "note": "Adherence 60%; reduce the evening walk and review in two weeks.", "reassessment_id": "…" }
```

| Field | Rule |
|---|---|
| `decision` | `continue`, `adjust_plan`, `step_back_review`, `discharge_to_optimise_monitoring` |
| `note` | Required, 1 to 2000 characters, trimmed |
| `reassessment_id` | Optional. A pending reassessment of this profile to close in the same step |

Response `201`: the stored decision (`id`, `profile_id`, `decision`, `note`, `reviewed_by_user_id`, `rro_state`, `plan_version`, `review_point`, `resolved_reassessment_id`, `created_at`). `review_point` freezes what the lead was shown (stage, adherence, check-in streak, classification id, transition outcome, open flag ids, pending reassessments, per-domain status and trend).

* **A decision is a record.** It never changes the stage, the plan or the team; follow-up goes through `confirm`, the care plan routes and the change route.
* **Append-only**: no edit, no delete (database trigger). A later review supersedes by being newer.
* **Not blocked by an open red flag**: `step_back_review` is what a flagged patient needs.
* A review **restarts the observation period** (below).

Errors: `400 VALIDATION_ERROR`; `401`; `403` (owner, non-lead member, admin, token without `outcome_review:write`); `404` (profile, or the named reassessment, unknown or of another profile); `409 ALREADY_DONE` (the named reassessment is closed already); `429`.

---

## 3. Reassessments

A reassessment is a note to the care team that a formal look is due. A row is `{ id, profile_id, reason, source_ref, status, created_at, done_at, done_by_user_id, done_note, resolved_by_review_id }`.

| `reason` | Queued when | `source_ref` |
|---|---|---|
| `check_in` | A check-in is submitted for the profile (`POST …/check-ins`, 201) | the check-in id |
| `new_report` | ai-content finishes reading an uploaded report (`processing_status: read`) | the report id |
| `observation_period` | The observation period has elapsed (daily scan, below) | `period:<ISO instant the period started>` |

**Idempotency.** At most one reassessment is **pending** per profile and reason: a burst of check-ins or reports queues one. When the lead closes it, the next event queues a new one. An observation period is queued at most once per period, even after it is closed.

### `GET /profiles/{id}/reassessments?status=all`

Permission `reassessment:read`; care team and admins. `status`: `pending`, `done`, `all` (default). Newest first. The account holder gets 403.

### `POST /profiles/{id}/reassessments/{rid}/done`

Permission `reassessment:resolve`; the active lead. Optional body `{ "note": "…" }` (1 to 2000 characters). Returns the closed row. To record a decision and close in one step use `POST …/outcome-review` with `reassessment_id`.

Errors: `400`, `401`, `403`, `404` (also an id that belongs to another profile), `409 ALREADY_DONE`, `429`.

### The transition review shows the count

`GET /profiles/{id}/rro-state/transition-review` ([24](./24-transition-criteria.md)) gains `reassessment_pending` (a number) for the care team and admins. The account holder's summary is unchanged: `{ current_state, evaluated_at, review_pending }`.

### The observation period

`observation_period_days` (90) comes from ai-content's active `rro_domain_config`, the same source as [24](./24-transition-criteria.md). The period of a profile past `intake` starts at the later of its last **clinician-confirmed stage change** and its last **outcome review** (so a review restarts it); with neither, at the time its baseline was first confirmed. Profiles still at `intake` and deactivated profiles are never queued.

---

## For backend and operations

### `POST /internal/profiles/{profileId}/reassessment-trigger` (HMAC)

Service to service, signed like every `/internal` call, never proxied by the gateway. Body `{ "reason": "new_report" | "check_in", "sourceRef": "<id>" }`. ai-content calls it with `new_report` when a report is read, from the report reader, **best effort**: a failed call is logged and never fails or retries the report. Answer `200 { profile_id, reason, source_ref, queued, id }` (`queued: false`, `id: null` while one is pending). `observation_period` is refused 400 (only the scan queues it). An unknown or deactivated profile is 404.

### `POST /internal/reassessment-scan` (HMAC)

Queues `observation_period` reassessments for every profile whose period has elapsed. Idempotent. Returns `{ as_of, observation_period_days, evaluated, due, queued, already_queued, not_due, no_reference }`. `502 AI_CONTENT_UNAVAILABLE` if the period cannot be read (nothing is queued).

**Scheduling.** The check-in reminder job runs in-process, but this scan does not: an operator job must call this route once a day or observation-period reassessments are never queued (report and check-in triggers work without it). The job is `longeny-reassessment-scan.timer` (daily 02:00 Asia/Kolkata), which runs `infrastructure/ops/internal-job.sh reassessment-scan`; it signs `POST /internal/reassessment-scan` like every internal caller, body `{}`. Installing it on a box is a manual step (runbook section 11 in `plan/rro/week-12-m-w12-1-dev-deploy-runbook.md`); the alert check pages when it is missing or stale (docs/35-performance.md).

The optional body `{ "asOf": "<ISO instant>" }` is the **test clock**: it evaluates the scan as of another instant so the 90 days can be exercised. It exists only on this HMAC route; it is not reachable by users and not used in production.

### Tables (migration `0012_care_outcome_review_reassessment`)

* `care_outcome_review`: append-only (UPDATE and DELETE refused by trigger); CHECKs on the decision vocabulary and a non-blank note of at most 2000 characters; index `(profile_id, created_at)`.
* `reassessment_trigger`: DELETE refused; the only UPDATE is `pending` to `done`, and identity columns never change; CHECKs on reason, status, done fields and note length; partial unique indexes: one pending per `(profile_id, reason)`, one `observation_period` per `(profile_id, source_ref)`.
* No foreign keys to `profiles`, like every neighbouring care table (the append-only triggers would turn a cascade from account erasure into a failed erasure).

### Environment

No new variables. user-provider uses `AI_CONTENT_SERVICE_URL`; ai-content uses the existing `USER_PROVIDER_SERVICE_URL` and `HMAC_SECRET`. The new permissions are **seeded** (`bun run db:seed` in auth-service), not migrated.

### Failure visibility of the report trigger

The `new_report` call from the report reader is still best effort with no retry. A failure is no longer silent: ai-content writes one append-only `phi_access_log` row per failed call (`action = reassessment_trigger_failed`, `actor_id = system:report-reader`, the profile id, the document id as `resource_id`, `status_code` = the HTTP status or `0` for a network error or the 5 second timeout, `purpose = reassessment_trigger:<network|timeout|http_NNN>`) and logs a warning with ids only. No reply text or report content is stored. The report completes normally either way. To find triggers that never arrived: `SELECT occurred_at, profile_id, resource_id, purpose FROM phi_access_log WHERE action = 'reassessment_trigger_failed' ORDER BY occurred_at DESC;` in the ai-content database, then re-drive with `POST /internal/profiles/:id/reassessment-trigger`.

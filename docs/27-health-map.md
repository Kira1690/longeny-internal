# RRO Health Map

Frontend-facing reference for Week 13 (V-W13-5). Base path through the gateway: `/api/v1`. Every route needs `Authorization: Bearer <JWT>` and answers with the usual envelope, `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message", "details"? } }`.

Sources: framework section 14 (the Health Map: baseline, current status and target by domain, and "why they are there, what is being worked on, what has improved and what needs to happen next"), section 3 (the baseline is the first confirmed status), section 6 (the four inputs behind a score), diagram "8 Delivery & monitoring" and "9 Review, adjust & optimise".

Two routes:

1. **Read the map**: `GET /profiles/{id}/health-map`, one call per profile.
2. **Set a goal**: `PUT /profiles/{id}/health-map/goals/{domain}`, the lead only.

Reading writes nothing but audit rows. Neither route moves the RRO stage or a domain status (that is the lead's confirm, see [24](./24-transition-criteria.md)).

## Who may do what

| Caller | `GET` health map | `PUT` goal |
|---|---|---|
| Account holder of the profile | **200**, `view: "owner"` (plain language) | 403 |
| Provider with an active seat on the care team | **200**, `view: "care_team"` (full) | 403, except the **active lead**: 200 |
| Provider whose seat is still `pending_consent` or was removed | 404 | 404 (same as the read) |
| Provider with no seat, a stranger, another account's profile, an unknown or deactivated profile | 404 | 404 |
| Admin without a seat | 403 | 403 |
| Token without the permission | 403 | 403 |
| No token, bad or revoked token | 401 | 401 |

A caller who is both the account holder and an active team member gets the `care_team` view.

Permissions: `health_map:read` (seeded to `user` and `provider`; admins hold all) and `health_map:write` (seeded to `provider`). A permission is necessary and never sufficient: the service judges the profile relationship and, for the goal, the lead's seat.

Both routes share one rate limit: **60 requests a minute per account** (`429 RATE_LIMITED`). Every call, refusals included, is written to the PHI access log.

---

## 1. The health map

### `GET /profiles/{id}/health-map`

No query parameters (an unknown one is `400 VALIDATION_ERROR`). Response `200`, care team view, abridged to one domain:

```json
{
  "success": true,
  "data": {
    "view": "care_team",
    "profile_id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
    "generated_at": "2026-11-12T09:30:00.000Z",
    "overall": {
      "stage": "restore",
      "open_flag_count": 0,
      "next_check_in": { "last_check_in_date": "2026-11-11", "overdue": false, "due_date": "2026-11-13" },
      "next_review_due": "2027-01-18T15:12:55.804Z",
      "unassigned_task_count": 1,
      "review_required": false,
      "open_flags": [],
      "reassessment_pending": 1,
      "next_review_counted_from": "stage_change"
    },
    "domains": [
      {
        "domain": "metabolic",
        "label": "Metabolism",
        "baseline": {
          "status": "reverse", "score": 3,
          "at": "2026-10-20T15:12:54.638Z",
          "classification_id": "6292c4fb-fab3-46af-a6e2-b1a4328df652"
        },
        "current": {
          "available": true, "reason": null,
          "status": "restore", "score": 2,
          "at": "2026-10-20T15:12:55.685Z",
          "classification_id": "bd011d80-782d-4271-acbd-e67634355423",
          "confirmed": true,
          "confirmed_state": { "status": "restore", "score": 2, "at": "2026-10-20T15:12:55.823Z", "set_by": "clinician" },
          "awaiting_confirmation": false
        },
        "ninety_day": { "status": "reverse", "score": 3, "at": "2026-08-02T10:00:00.000Z", "classification_id": "…", "reason": null },
        "trend_vs_baseline": "improved",
        "goal": { "target": "optimise", "set_by": "a0719621-7335-49cf-b49b-75813a4b0343", "set_at": "2026-10-21T08:00:00.000Z", "note": "Hold Optimise by the next review." },
        "why": {
          "available": true,
          "summary": "Metabolism has some lasting impairment that your care team is helping you rebuild. This is based on the symptoms you reported.",
          "lines": [
            { "kind": "keyword", "input": "B", "score": 2, "ruleId": "kw.metabolic.2.ab", "text": "symptoms: \"overweight\" matched \"overweight\"", "sourceIds": [], "markerCode": null, "reason": null }
          ]
        },
        "working_on": {
          "tasks": [ { "item_key": "metabolic_walk_after_meals", "label": "Walk after a main meal", "frequency": "daily", "target_count": 1 } ],
          "draft_items": [ { "item_key": "metabolic_limit_refined_sugar", "label": "Limit refined sugar", "clinician_to_complete": false } ]
        },
        "next": { "pending_tasks": [] }
      }
    ],
    "sections_status": { "domain_state": "ok", "goals": "ok", "classification": "ok", "basis": "ok", "history": "ok", "plan": "ok", "check_in": "ok", "flags": "ok", "reassessment": "ok" },
    "unavailable_reasons": {}
  }
}
```

`domains` always holds **all eight**, in this fixed order, with these exact keys: `metabolic`, `cardiovascular`, `liver`, `gut`, `muscle_function`, `brain_mental`, `sleep_recovery`, `nutrition_lifestyle`. `label` is the plain-language name for display (Metabolism, Heart and circulation, Liver, Gut, Muscle and movement, Brain and mood, Sleep and recovery, Nutrition and lifestyle). A domain with no evidence is still present, with `insufficient_data`.

Status values everywhere: `reverse`, `restore`, `optimise`, `acute`, `insufficient_data`. Scores are 0 to 4 or `null`.

### The four columns

| Field | What it is |
|---|---|
| `baseline` | The domain's **first physician-confirmed status** (framework section 3), fixed once and never overwritten. `{ status, score, at, classification_id }`, or **`null`** until a physician has confirmed a status for the domain. An AI suggestion never sets it. `score` is what the lead confirmed (the lead may modify a score); `at` is the confirm; `classification_id` is the classification the confirm cited, **`null`** when the lead confirmed domains of their own with none, or for a baseline fixed before this feature (its `score` and `at` were recovered from the history where possible). A domain that had no status at the first confirm gets its baseline at the first confirm that gives it one. |
| `current` | **Care team view:** the **latest classification** for the domain, plus the physician's state. `status` / `score` / `at` / `classification_id` come from the most recent classification (`insufficient_data` and nulls when there is none or it does not cover the domain). `confirmed` is `true` when a physician has confirmed a state for the domain; `confirmed_state` is that state `{ status, score, at }` (the care team view adds `set_by`). `awaiting_confirmation` is `true` when the classification has a real status that the confirmed state does not match (or none exists): show it as "suggested, awaiting your doctor". |
| `current` (owner view) | **Only what a physician confirmed.** `{ available, reason, state, status, score, at, confirmed, awaiting_confirmation }`. `state` is `confirmed` (a physician has confirmed the domain and nothing newer waits), `awaiting_clinician_review` (a newer AI result exists that the lead has not confirmed), `no_data` (no evidence yet) or `unavailable`. `status`, `score` and `at` are the **confirmed** state (or `null` when none was ever confirmed). An AI result that is not confirmed is never shown: no status, no score, no classification id, no `confirmed_state`. Show `awaiting_clinician_review` as "your doctor is reviewing this". `trend_vs_baseline` and `why.summary` are also built from the confirmed status only. |
| `ninety_day` | The **newest classification made at least 90 days ago** (`created_at <= now - 90 days`) that covers the domain: `{ status, score, at, classification_id, reason: null }`. If there is none, every field is `null` and `reason` is `not_enough_history`. `history_truncated` means the profile has more than 50 recent classifications and none of the 50 fetched is old enough to say; `unavailable` means ai-content could not be read. In the **owner view** a past classification is shown only when it is the one the physician confirmed as the baseline; otherwise the cell is empty with `reason: "not_confirmed"`. It is not "the closest to 90 days": a classification 120 days old and one 60 days old are both history, only the first was "90 days ago". |
| `goal` | The **lead's target** for the domain: `{ target: "restore" \| "optimise", set_by, set_at, note }` or `null`. The latest `PUT` wins. The owner view carries `{ target, set_at }` only. |

`trend_vs_baseline` is `improved`, `unchanged` or `worse` comparing `baseline.status` with `current.status` (reverse is worse than restore, which is worse than optimise; acute is worst), or `null` when either is missing or `insufficient_data`.

### why, working on, next

| Field | Care team view | Owner view |
|---|---|---|
| `why` | `{ available, summary, lines }`: `summary` is a plain sentence, `lines` are the **evidence lines stored with the latest classification** for the domain (kind, §6 input A to D, score, rule, the text that was matched, source row ids, marker) | `{ available, summary }`: a plain sentence naming the **kinds** of evidence that decided the score ("your health conditions and test results", "the symptoms you reported", "how your body is working", "your daily habits and recovery"). Never the evidence text, rule ids or marker codes |
| `working_on` | `{ tasks, draft_items }`: the **active tasks of the approved care plan** for the domain, plus the lines of the plan's **draft** (the team's working copy) | `{ tasks }` only: the approved plan, never a draft |
| `next` | `{ pending_tasks }` | the same |

**How a plan line is tied to a domain.** Care plan lines carry no domain field, so the map uses the key: a line whose `item_key` starts with `<domain>_` (for example `metabolic_walk_after_meals`, `sleep_recovery_wind_down`) belongs to that domain. The AI plan drafter names its lines that way. This prefix rule is a contract: the plan drafter and any clinician who wants a line to show under a domain must name it `<domain>_<something>` (the domain keys are the eight listed above, lower case, underscore). A line without such a prefix (a clinician's own `morning_walk`) belongs to no domain and is counted in `overall.unassigned_task_count` instead.

**Pending.** A task is pending when the current period of its frequency has fewer completions than its target: `daily` is today, `weekly` the last 7 days, `custom` and `monthly` the last 28 days. Each entry is `{ item_key, label, frequency, target_count, done, expected }`, sorted by `item_key`.

### The overall block

| Field | Both views | Care team only |
|---|---|---|
| `stage` | the confirmed RRO stage (`intake`, `reverse`, `restore`, `optimise`) | |
| `open_flag_count` | the **number** of open red flags | |
| `next_check_in` | `{ last_check_in_date, overdue, due_date }`: the next check-in is due `last check-in + 2 days` (the reminder interval); `overdue` as in the queue | |
| `next_review_due` | when the observation period ends for the next formal review: from the later of the last confirmed stage change and the last outcome review, else from the first baseline, plus the observation period (90 days by default); `null` if there is nothing to count from or ai-content is down | |
| `unassigned_task_count` | active tasks tied to no domain | |
| `review_required` | | clinical review is required (an open red flag) |
| `open_flags` | | `[{ id, flag_key, source, raised_at }]` |
| `reassessment_pending` | | pending reassessments |
| `next_review_counted_from` | | `stage_change`, `outcome_review`, `baseline` or `null` |

The owner never receives flag keys, flag notes, `review_required`, reassessments, clinician notes, draft plan lines, a goal's note or author, or the evidence lines. Those keys are **absent**, not empty.

### When ai-content is down

The classifications are ai-content's; everything else is this service's. Each section is read on its own and the call is still **200**. `sections_status` says, per section, `ok` or `unavailable`, and `unavailable_reasons` gives a short code for each unavailable one (for example `AI_CONTENT_UNAVAILABLE`, `TIMEOUT`, `UPSTREAM_503`).

| Section | Feeds | When unavailable |
|---|---|---|
| `domain_state` | `baseline`, `confirmed`, `confirmed_state` | `baseline` and `confirmed_state` are `null`, `confirmed` is `null` (unknown, not `false`) |
| `goals` | `goal` | `null` |
| `classification` | `current.status/score/at/classification_id`, `trend_vs_baseline`, `why.summary` | `current.available: false`, `current.reason` set, the fields `null` |
| `basis` | `why.lines` | `why.available: false`, `lines: []` |
| `history` | `ninety_day` | `ninety_day.reason: "unavailable"`, and `next_review_due` is `null` |
| `plan` | `working_on`, `next.pending_tasks`, `unassigned_task_count` | empty lists, `unassigned_task_count: null` |
| `check_in` | `next_check_in`, `pending` | `next_check_in: null` |
| `flags` | `open_flag_count`, `open_flags` | `open_flag_count` is `null`, `open_flags` is `[]` |
| `reassessment` (care team only) | `reassessment_pending` | `null` |

Baseline, confirmed state, goals, plan, check-ins and flags are all still returned while ai-content is down. Render an "unavailable, try again" state for the cells that are `null` with a reason; do not render them as `insufficient_data`.

### Errors

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | the profile id is not a UUID, or a query parameter was sent |
| 401 | `UNAUTHORIZED` / `TOKEN_REVOKED` | no, bad, expired or revoked token |
| 403 | `FORBIDDEN` | the token lacks `health_map:read`, or an admin without a seat |
| 404 | `NOT_FOUND` | unknown or deactivated profile, or no standing on it (indistinguishable) |
| 429 | `RATE_LIMITED` | more than 60 requests a minute from this account |

---

## 2. Setting a goal

### `PUT /profiles/{id}/health-map/goals/{domain}`

The **active lead** sets where a domain should get to. `{domain}` is one of the eight keys.

```json
{ "target": "optimise", "note": "Hold Optimise by the next review." }
```

| Field | Rules |
|---|---|
| `target` | required, `restore` or `optimise`. `reverse` and `acute` describe active dysfunction, not somewhere to aim for, so they are refused |
| `note` | optional, 1 to 1000 characters after trimming. Clinician-facing: the owner never sees it |

Unknown keys are refused (`400`).

Response `200`:

```json
{
  "success": true,
  "data": {
    "recorded": true,
    "goal": {
      "id": "…", "profile_id": "66de…", "domain": "metabolic",
      "target": "optimise", "note": "Hold Optimise by the next review.",
      "set_by": "a0719621-7335-49cf-b49b-75813a4b0343", "set_at": "2026-10-21T08:00:00.000Z"
    },
    "previous": { "target": "restore", "set_at": "2026-10-20T15:12:57.119Z" }
  }
}
```

- Goals are **append-only**. A change is a new row; the newest row per profile and domain is the goal in force. Nothing is edited or deleted, and the database refuses it.
- Repeating the goal already in force (same target and same note) records nothing: `200` with `recorded: false` and the goal in force. A new note on the same target is a change.
- `previous` is the goal in force before this one (`null` for the first).
- Every recorded change is written to the care team audit trail (`domain_goal_set`) as well as the PHI access log.
- A goal can be set while ai-content is down; it is this service's own data.

Errors: `400 VALIDATION_ERROR` (unknown domain, bad target or note, bad profile id, malformed JSON), `401`, `403 FORBIDDEN` (not the active lead: an active non-lead member, the account holder or an admin; or the token lacks `health_map:write`), `404 NOT_FOUND` (no standing on the profile, including a seat that is still `pending_consent` or was removed; unknown or deactivated profile), `429`.

---

## For backend and operations

### Audit

The route middleware writes one `phi_access_log` row per request (`action: health_map.access`, `resource_type: health_map`, `purpose: care_delivery`), refusals included. A successful `GET` adds a second row (`health_map.read.sections`) whose `detail` holds the `view` and the `sections_status` returned.

### Where each field comes from

| Field | Source |
|---|---|
| baseline | `rro_domain_state.baseline_status / baseline_score / baseline_at / baseline_classification_id`, written by the lead's confirm (`POST /profiles/{id}/rro-state/confirm`) |
| `current.confirmed_state` | `rro_domain_state.status / score / set_at / set_by` |
| `current` (classification) and `why.lines` | ai-content: `GET /internal/profiles/{id}/case-read` (the latest classification in full) |
| `ninety_day` | ai-content: `GET /internal/profiles/{id}/classifications?limit=50` (HMAC, the same read the transition review uses) |
| goal | the view `profile_domain_goal_current` over the append-only table `profile_domain_goal` |
| `working_on`, `next` | `care_plan_task` (active), `care_plan_versions` (latest draft), `care_plan_check_in` |
| flags, reassessments, stage | `profile_red_flags`, `reassessment_trigger`, `rro_state` |

### Environment

No new variables. `AI_CONTENT_SERVICE_URL`, `HMAC_SECRET` and `CHECKIN_REMINDER_AFTER_DAYS` are used as elsewhere.

### Database

Migration `0014_health_map_goals_baseline`: table `profile_domain_goal` (append-only trigger, CHECKs on target and note), view `profile_domain_goal_current` (latest wins), and three new nullable columns on `rro_domain_state` (`baseline_score`, `baseline_at`, `baseline_classification_id`). Existing baselines are backfilled with the score and moment of the first clinician-written transition that reached that status; their classification id stays `null`. Permissions `health_map:read` and `health_map:write` are **seeded** (`bun run db:seed` in auth-service), not migrated.

### Tests

`apps/user-provider-service/test/health-map.e2e.ts` (real logins, API-created fixtures, real classifications and confirms, DB cross-check of every field, the negative matrix, PHI audit, rate limit, ai-content down) and `apps/user-provider-service/test/health-map.test.ts` (the 90-day picker and the other pure rules).

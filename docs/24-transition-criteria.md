# Transition criteria (both ways)

Frontend-facing reference for Week 12 (V-W12-6). Base path through the gateway: `/api/v1`. Every route needs `Authorization: Bearer <JWT>` and answers with the usual envelope, `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message", "details"? } }`.

Framework sources: section 9 (Reverse to Restore), section 10 (Restore to Optimise), section 11 (Optimise is a loop; stages can move backwards), section 12 steps 9 and 10, section 13 (the platform suggests, the lead physician approves).

The platform **never moves a stage by itself**. `GET /profiles/{id}/rro-state/transition-review` evaluates the profile against fixed criteria and says either **"meets suggested criteria"** for the next stage or **"step-back suggested"**. The lead physician then approves (or decides otherwise) through the existing `POST /profiles/{id}/rro-state/confirm`. No AI is involved in the evaluation: it is deterministic, over data already in the system.

## Endpoint

### `GET /profiles/{id}/rro-state/transition-review`

Permission `rro:read`. Rate limit 60 requests per minute per account. Every call is written to the PHI access log (`rro.transition_review`), refusals included. The call writes nothing else.

**Who sees what**

| Caller | Answer |
|---|---|
| Active care team member (lead or not), admin | The full review below |
| The account holder (owner) | Summary only: `{ current_state, evaluated_at, review_pending }`. `review_pending` is true when the outcome is `meets_suggested_criteria` or `step_back_suggested`. No criteria, reasons or flags |
| Anyone else, a profile that does not exist, a deactivated profile | 404 (indistinguishable) |

**Full review**

```json
{
  "success": true,
  "data": {
    "current_state": "reverse",
    "evaluated_at": "2026-11-03T09:14:22.000Z",
    "outcome": "meets_suggested_criteria",
    "forward": {
      "target": "restore",
      "meets_suggested_criteria": true,
      "criteria": [
        { "key": "no_open_red_flag", "met": true, "detail": "No open red flag (section 8, section 9 \"no major red flags remain\")" },
        { "key": "driving_domains_improved", "met": true, "detail": "Improved since confirmed: metabolic 3 to 2" }
      ]
    },
    "step_back": null,
    "blocked_by": [],
    "basis": {
      "classification_id": "3b0f7a52-9d3e-4f0e-9c64-0f4f1d6b9a11",
      "classification_created_at": "2026-11-03T09:00:00.000Z",
      "classifications_considered": 3,
      "config_version": "v1",
      "criteria_version": "tc-1"
    }
  }
}
```

| Field | Meaning |
|---|---|
| `current_state` | The confirmed stage: `intake`, `reverse`, `restore`, `optimise` |
| `outcome` | `not_applicable` (intake: nothing to review), `insufficient_data` (no classification on record), `step_back_suggested`, `meets_suggested_criteria`, `criteria_not_met`, `no_change` (Optimise and nothing points backwards) |
| `forward` | The next stage up and every criterion with `met` and a plain-text `detail`. `null` at `optimise` and at `intake`. `meets_suggested_criteria` is true only when **every** criterion is met |
| `step_back` | Present when the latest classification or an open red flag points to a worse stage. `target` is the stage the lead can confirm; `supported_stage` is the worst stage the data supports (they differ only from Optimise when the data points to Reverse and no red flag is open: Optimise then steps down one stage at a time, and `reasons` includes `reverse_not_directly_reachable`). `reasons` is a list of `{ key, detail }` |
| `blocked_by` | The open red flags (`id`, `flag_key`, `source`, `raised_at`) |
| `basis` | The newest classification used, how many were considered (at most the 20 newest), the `rro_domain_config` version it was derived under, and the criteria version |
| `reassessment_pending` | Care team and admins only: how many reassessments are waiting ([25](./25-care-team-change-outcome-review-reassessment.md)). Not in the account holder's summary |

When a step-back is suggested, `forward` is still shown so the screen can say what is missing; its criteria are naturally unmet.

## The criteria

Everything is read from: the confirmed stage and domains (`rro_domain_state`), the open red flags, and ai-content's stored domain classifications (newest first). Scores are the framework's section 7 scale. A **Reverse-level** domain is a critical domain at 3 or any domain at 4; a **Restore-level** domain is at 2; Optimise level is at 1 or below.

### Reverse to Restore (section 9: exit criteria, not elapsed time)

No minimum time applies.

| Key | Met when |
|---|---|
| `no_open_red_flag` | No red flag is open (section 8; section 9 "no major red flags remain") |
| `classification_available` | A domain classification exists |
| `no_reverse_level_domain` | The latest classification has no Reverse-level domain |
| `clinical_markers_controlled` | Clinical-risk evidence (input A) is below 3 (section 9 "markers materially improve") |
| `symptoms_improved` | Symptom evidence (input B) is below 3 (section 9 "symptoms improve") |
| `driving_domains_improved` | Every domain the lead confirmed at Reverse level now scores strictly lower than when it was confirmed. Not met when no such domain is on record |
| `stable_across_classifications` | The latest N classifications (N = 1) all lack a Reverse-level domain (section 9 "clinically stable") |

### Restore to Optimise (section 10: four areas plus the observation period)

| Key | Area (section 10) | Met when |
|---|---|---|
| `no_open_red_flag` | (section 4) | No red flag is open |
| `classification_available` | | A domain classification exists |
| `all_domains_optimise_level` | Clinical stability | Every scored domain is at 1 or below (section 7: no domain at 3, no significant domain at 2) |
| `sufficient_evidence` | | At least 2 domains carry a score |
| `clinical_stability` | Clinical stability | Clinical-risk evidence (input A) is at 1 or below |
| `functional_recovery` | Functional recovery | Function evidence (input C) is present and at 1 or below |
| `symptom_stability` | Symptom stability | Symptom evidence (input B) is at 1 or below |
| `stable_across_classifications` | | The latest 2 classifications both qualify (no scored domain above 1) |
| `observation_period_elapsed` | Behavioural sustainability | The consecutive run of qualifying classifications ending at the latest began at least `observation_period_days` ago (90 by default) |

### Step back (section 11)

Only the latest classification and the open flags decide.

| Reason key | From | Points to |
|---|---|---|
| `open_red_flag` | Restore, Optimise | Reverse |
| `acute_domain` (a domain at 4) | Restore, Optimise | Reverse |
| `reverse_level_domain` (a critical domain at 3) | Restore, Optimise | Reverse |
| `restore_level_domain` (a domain at 2) | Optimise | Restore |
| `reverse_not_directly_reachable` | Optimise, no open flag | informational: `target` is Restore |

From Restore, Reverse is always a direct `target`; from Optimise it is a direct `target` only while a red flag is open. Under an open flag the lead's confirm of that move (from either stage) is not refused by the clinical-review gate (see [23](./23-red-flags-and-clinical-review.md), "Step back to Reverse under an open flag").

## Confirm and the review

`POST /profiles/{id}/rro-state/confirm` is unchanged for the caller (active lead only; `state`, `reason` required, optional `classificationId` and `domains`). What changed:

* When the stage changes, the confirm re-evaluates the review inside the call and stores it on the transition (`rro_transition.review_snapshot`, same shape as the GET plus `evaluated_at`): the audit shows what the physician saw. If ai-content could not be reached the snapshot is `{ "unavailable": true, "reason": "…" }`.
* If the confirmed stage is **not** what the review supported (a forward target whose criteria are not all met, or a stage other than the step-back target) it is an **override**: `rro_transition.override_of_review = true`, the response carries `overrideOfReview: true`, and a `transition_override` row is written to the care team audit (lead, transition id, from, to, note, review outcome, classification id). The lead's clinical judgement is always allowed, and the note is the `reason` field, which is required (a missing or blank `reason` is 400).
* The first move out of `intake` is the first classification, not an override.
* Response `data` gains `overrideOfReview` (boolean).
* If the stage changed while the confirm was being prepared: 409 `STATE_CHANGED`.

## Errors

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | The profile id is not a UUID; on confirm, a missing or blank `reason`, an unknown key, `state: "intake"` |
| 401 | `UNAUTHORIZED` / `TOKEN_REVOKED` | No, invalid or revoked token |
| 403 | `FORBIDDEN` | The token lacks `rro:read` (review) or the caller is not the active lead (confirm) |
| 404 | `NOT_FOUND` | Profile missing, deactivated, or no relationship to the caller |
| 409 | `CLINICAL_REVIEW_REQUIRED` | A confirm while a red flag is open (except Restore or Optimise to Reverse by the lead) |
| 409 | `NOTHING_TO_CONFIRM`, `STATE_CHANGED` | Confirm only |
| 422 | `INVALID_TRANSITION` | The taxonomy does not allow the move (e.g. Optimise to Reverse with no open flag) |
| 429 | `RATE_LIMITED` | More than 60 review requests per minute per account |
| 502 | `AI_CONTENT_UNAVAILABLE` | The review needs ai-content's classifications and could not reach it (GET only; a confirm without `classificationId` still succeeds and records `unavailable`) |

## Configuration

* `observation_period_days` (90) and the critical domains come from ai-content's active `rro_domain_config`, one source, returned by `GET /internal/profiles/{profileId}/classifications` (service to service, HMAC, not proxied).
* The remaining numbers (stable classification counts, Optimise score ceiling, minimum scored domains, function evidence required) are `TRANSITION_CRITERIA_V1` in `packages/types/src/rro-transition-review.ts`, version `tc-1`. They are engineering proposals pending the clinical owner (gap rows G64 to G66).
* Environment: no new variables. user-provider uses the existing `AI_CONTENT_SERVICE_URL` and `HMAC_SECRET`.

## Audit

* PHI access log: every review request, refusals included (`rro.transition_review`); confirms as before (`rro.confirm`).
* Care team audit (`care_team_audit`): `transition_override` for an override, `red_flag_step_back` for the lead's Restore or Optimise to Reverse under an open flag.
* `rro_transition`: `review_snapshot` and `override_of_review` on every stage change made through the confirm. The platform never writes `ai_classifier` as a transition source.

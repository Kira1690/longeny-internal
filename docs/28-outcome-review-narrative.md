# Outcome-review narrative

Frontend-facing reference for Week 13 (P-W13-1). Base path of the service: ai-content (`/profiles/{id}/outcome-review/narrative`). Every route needs `Authorization: Bearer <JWT>` and answers with the usual envelope, `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message", "details"? } }`.

Sources: framework section 12 step 9 (review, adjust and optimise), diagram "9 Review, adjust & optimise", [25](./25-care-team-change-outcome-review-reassessment.md) (the outcome review this reads) and section 13 (the lead physician decides).

**What it is.** A short plain-language briefing for the care team at a review point: what improved or worsened in each domain against baseline, how well the patient followed the plan, the open red flags, what the transition review says, and points the team might discuss. It is written from `GET /profiles/{id}/outcome-review` ([25](./25-care-team-change-outcome-review-reassessment.md)).

**What it is not.** It is **not a decision and not a diagnosis, and it never names a medicine**. It moves no stage, edits no plan, changes no team and records no review decision. The lead physician decides, with `POST /profiles/{id}/outcome-review` and the other routes of [25](./25-care-team-change-outcome-review-reassessment.md). Show it as a briefing, never as an outcome, and always show the `notice`.

## Who may do what

| Caller | Write a narrative (`POST`) | Read the history (`GET`) |
|---|---|---|
| The profile's lead | yes (even if the token lacks `care_plan:write`) | yes |
| Other active care team member, token holds `care_plan:write` | yes | yes |
| Other active care team member, token lacks `care_plan:write` | **403** | yes |
| Admin without a seat on the profile | **403** | yes |
| Account holder (owner) | **403**, even if their token carries `outcome_review:read`: the owner never sees a narrative | **403** |
| Provider with no active seat, other account's profile, unknown or deactivated profile | 404 (indistinguishable) | 404 |
| Token without `outcome_review:read` | 403 | 403 |
| No token, bad or revoked token | 401 | 401 |

Access is decided by user-provider: ai-content reads the outcome review **with the caller's own bearer token** (forwarded to `USER_PROVIDER_SERVICE_URL` only), so the seat check, the owner refusal and the deactivated-profile rule are exactly those of `GET /profiles/{id}/outcome-review`. ai-content additionally needs the token to hold `outcome_review:read`. **Writing is narrower than reading** (it spends a model call and adds to the record): after the review is read, ai-content asks user-provider's internal provider-access read for the caller's seat and requires an active membership that is either the lead or paired with `care_plan:write` in the token. This is checked before anything is generated, stored or metered. Note that today every provider role is seeded with `care_plan:write`, so for ordinary providers the rule reduces to "any active seat"; it bites for custom roles and for admins without a seat. Writing is rate limited to **6 requests a minute per account**, reading the history to 60 (`429 RATE_LIMITED`). Every call, refusals included, is written to the PHI access log (`outcome_narrative.access`, purpose `care_delivery`).

---

## `POST /profiles/{profileId}/outcome-review/narrative`

No body. Writes one narrative from the current outcome review, stores it and returns it.

Response `201`:

```json
{
  "success": true,
  "data": {
    "id": "5b1e3c2a-8d47-4f09-a6c1-3e7d9b2f4a10",
    "profile_id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
    "provider": "rules",
    "modelId": null,
    "promptVersion": "outcome-narrative-rules-1",
    "narrative": {
      "contract": "outcome-narrative-v1",
      "summary": "Against baseline, 1 improved, 1 worse of 2 compared domains. Adherence over the last 28 days was 71.43% across 20 check-ins. The current check-in streak is 3 days. 1 open red flag: severe hypertension. The transition review finds the criteria for moving to restore are not met yet.",
      "domain_notes": [
        { "domain": "metabolic", "change": "improved", "text": "metabolic: reverse at baseline, restore now. It is better than at baseline." },
        { "domain": "cardiovascular", "change": "worse", "text": "cardiovascular: restore at baseline, reverse now. It is worse than at baseline." },
        { "domain": "liver", "change": "unknown", "text": "liver: no evidence recorded yet." }
      ],
      "discussion_points": [
        "Review the open red flags first and whether each is still current.",
        "Discuss what may be behind the change in cardiovascular since baseline."
      ]
    },
    "notice": "A summary written to help the care team prepare for a review. It is not a decision and not a diagnosis; the physician decides.",
    "created_at": "2026-11-12T09:30:11.000Z"
  }
}
```

| Field | Meaning |
|---|---|
| `id` | The stored row (`outcome_narratives_log`). Every request makes a new row; nothing is overwritten |
| `provider` | Who wrote it: `rules` (a fixed template over the figures) or `bedrock` (the model). It is `rules` after a fallback |
| `modelId` | The model id when `provider` is `bedrock`, else `null` |
| `promptVersion` | `outcome-narrative-rules-1` for the template, `outcome-narrative-1` for the model |
| `fallbackFrom`, `fallbackReason` | Present **only** when the model could not deliver a valid narrative and the template answered instead: `fallbackFrom: "bedrock"`, `fallbackReason` a reason code and short detail (`model_unreachable`, `model_refused`, `malformed_output`, `invalid_output`), never patient text. Not an error: show the narrative as usual, and optionally a small "written from a template" hint |
| `notice` | A fixed reminder to show next to the text |

### The narrative (contract `outcome-narrative-v1`)

| Field | Rule |
|---|---|
| `summary` | 1 to 700 characters, a few plain sentences |
| `domain_notes[]` | At most one per domain **of this review**, each domain once. `change` is `improved`, `unchanged`, `worse` or `unknown` and **always equals** the review's `trend_vs_baseline` (`null` there is `unknown` here). Domains with no evidence yet are listed with `unknown`. `text` 1 to 300 characters |
| `discussion_points[]` | 1 to 6 prompts for the team, each 1 to 260 characters, phrased as things to discuss or check |

Every narrative, whoever wrote it, passes the same checks before it is stored: no medicine or supplement name, no dose, no diagnosis, cure or "you have ..." wording, no sentence that states a decision (a stage, plan, team or discharge as done), no markup or link, and no change the figures do not show. A model reply that fails any check is thrown away (not repaired) and the template answers; that is the `fallbackFrom` case.

Which writer runs follows the server setting `RRO_AI_PROVIDER`. The template adds no clinical judgement: it restates the figures and what the transition review already computed, and says plainly that only the lead physician can confirm a stage change.

### Errors

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | The profile id is not a UUID |
| 401 | `UNAUTHORIZED` / `TOKEN_REVOKED` | No token, bad token, or a token revoked by logout |
| 403 | `FORBIDDEN` | The account holder, a token without `outcome_review:read`, an admin with no seat (write), or a non-lead seat whose token lacks `care_plan:write` (write) |
| 404 | `NOT_FOUND` | No such profile, deactivated, or the caller has no active care team seat (indistinguishable) |
| 422 | `INSUFFICIENT_DATA` | No domain has a status to review yet (classify the profile first): nothing is invented |
| 429 | `RATE_LIMITED` | More than 6 requests in a minute from this account |
| 503 | `SERVICE_UNAVAILABLE` | user-provider could not be reached; nothing is stored |

When the model is configured and cannot be reached, the request still succeeds (201, `fallbackFrom` set). There is no 502 for a bad model reply.

---

## `GET /profiles/{profileId}/outcome-review/narratives?limit=10`

The latest narratives written for the profile, newest first. `limit` 1 to 50, default 10 (anything else is `400`). Same access and the same shape per item as above (`data` is an array, `[]` when none). Use it to show the history next to the review and to compare one review point with the previous.

Errors: `400`, `401`, `403`, `404`, `429` (60 a minute), `503`, as above.

---

## Behaviour to rely on

* **Append-only.** A narrative is never edited or deleted (database trigger). Asking again writes a new row; with unchanged data the template gives the same text.
* **Nothing else changes.** No stage, transition, plan, task, team member, reassessment or review decision is touched. Closing a reassessment or recording the decision stays with the lead ([25](./25-care-team-change-outcome-review-reassessment.md)).
* **What the writer sees.** Only the structured figures of the review: statuses and trends per domain, adherence and streak, the transition review summary, open flag codes, pending reassessment reasons and the names of recent decisions. It never receives a name, an id, the intake text or the clinician's decision notes, and none appear in the output.
* **Metering.** The template costs nothing and writes no usage row. A model call is metered under purpose `outcome_narrative` (tokens and cost; a failed attempt is a row with status `error` and no cost).
* **Not the patient's.** The account holder has no route to a narrative, and the narrative must not be shown to them as part of the app's patient view.

Env vars for operators: `RRO_AI_PROVIDER` (`rules` default, `bedrock`), `USER_PROVIDER_SERVICE_URL` (where the review is read), `BEDROCK_MODEL_ID_RRO` (the model), `REJECTED_REPLY_DIR` (diagnostic only: keeps the raw text of rejected model replies, never set in production).

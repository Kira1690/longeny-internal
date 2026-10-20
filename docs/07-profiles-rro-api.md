# Multi-Profile / Family (RRO) API

The platform is multi-tenant at the **profile** level. One authenticated **account**
(a `users` row, identified by the JWT `sub`) owns many **profiles**. A profile is the
*subject* of care — the account owner themselves (`self`), or a dependent such as a
parent. Dependent profiles have **no login**; they are reached only through
notification channels (SMS / email / calendar).

All health data is scoped by `profile_id`. A `null` `profile_id` on legacy user-scoped
rows means "the account owner's own (self) record".

- Base URL (local): `http://localhost:3002`
- Swagger: `http://localhost:3002/docs` (tag **Profiles**)
- Auth: `Authorization: Bearer <access token>` on all `/profiles/*` routes.
- Active profile: after `POST /profiles/:id/activate`, the client sends
  `X-Active-Profile-Id: <id>` on subsequent scoped requests. Every profile route
  independently re-checks ownership, so a stolen/guessed id from another account is
  rejected with `403`.

Standard envelope: `{ "success": true, "data": ... }` on success;
`{ "success": false, "error": { "code", "message" } }` on failure.

---

## Profiles

### `GET /profiles`
List all profiles under the account. The account's `self` profile is created
automatically on first call.

```json
{ "success": true, "data": [
  { "id": "…", "relation": "self", "is_self": true, "first_name": "Vishal",
    "status": "active", "has_phone": false, "has_date_of_birth": false },
  { "id": "…", "relation": "father", "is_self": false, "first_name": "Ramesh",
    "status": "active", "has_phone": true }
] }
```

### `POST /profiles`
Create a dependent (no-login) profile.

| Field | Type | Notes |
|-------|------|-------|
| `relation` | `self\|father\|mother\|spouse\|child\|sibling\|other` | required |
| `firstName` | string | required |
| `lastName`, `email`, `phone`, `dateOfBirth` (YYYY-MM-DD), `gender`, `avatarUrl`, `notes` | string | optional |
| `goal` | string | optional — seeds the RRO state goal |

`phone` and `dateOfBirth` are encrypted at rest and never returned; the response
exposes `has_phone` / `has_date_of_birth` booleans instead. `201` on success. A new
profile starts in RRO state `intake`. Only one `self` profile is allowed per account.

### `GET /profiles/:id`
One profile plus its current RRO state (`data.rroState`). `403` if the profile is not
owned by the caller, `404` if it does not exist.

### `PATCH /profiles/:id`
Partial update. Same fields as create (all optional); nullable fields accept `null`.

### `DELETE /profiles/:id`
Soft-deactivate (`status: "inactive"`). The `self` profile cannot be deactivated
(`400`).

### `POST /profiles/:id/activate`
Validate that the account may act as this profile and return the active context:

```json
{ "success": true, "data": {
  "accountUserId": "…", "activeProfileId": "…",
  "profile": { … }, "rroState": { "current_state": "reverse", … } } }
```

`400` if the profile is inactive, `403`/`404` on ownership failure.

---

## Caregiver consent

### `POST /profiles/:id/consent`
Record consent the account owner grants on the dependent's behalf. Upserts by
`consentType`, so re-posting the same type flips status rather than duplicating; every
change is written to an audit trail.

| Field | Type | Notes |
|-------|------|-------|
| `consentType` | string | e.g. `health_data`, `ai_analysis`, `care_coordination`, `notifications` |
| `status` | `granted\|revoked` | default `granted` |
| `documentUrl`, `notes` | string | optional |

`201`. Response includes `granted_at` / `revoked_at`.

### `GET /profiles/:id/consent`
List all consent records for the profile (most-recently-updated first).

---

## RRO state

### `GET /profiles/:id/rro-state`
Current RRO state, any pending suggestion, + the last 20 transitions. Account owner (and
the profile's other permitted readers) only; another account's profile answers 404.

```json
{ "success": true, "data": {
  "id": "…", "profile_id": "…",
  "current_state": "intake", "goal": "Reverse type-2 diabetes", "entered_at": "…",
  "review_required": false, "review_reason": null,
  "suggested_state": "reverse",
  "suggested_by": "rules",
  "suggested_at": "2026-10-20T09:14:22.000Z",
  "suggested_classification_id": "3b0f7a52-…",
  "suggested_rationale": "Reverse: critical domain at 3 or above: metabolic 3",
  "history": [
    { "from_state": null, "to_state": "intake", "source": "system", … }
  ] } }
```

`suggested_*` are all `null` when nothing is pending. A suggestion is a proposal for the
lead physician: it never changes `current_state`. Show it as "suggested, awaiting your
physician", not as the person's stage. `suggested_by` is `ai_classifier` (model) or `rules`
(deterministic engine). `source` on a transition is `system`, `clinician`, `patient` or
`admin`; history written before the gate may still show `ai_classifier`.

States: `intake → reverse → restore → optimise`. Allowed moves: forward one step, hold, or
back one step (`optimise → restore`, `restore → reverse`, `reverse → intake`). A move that
skips (e.g. `intake → optimise`) is refused with `422 INVALID_TRANSITION`.

### `POST /profiles/:id/rro-state/confirm` — the physician-confirm gate (framework section 13)
The AI and the rules engine only **suggest**. This is the one route that moves the stage.

| | |
|---|---|
| Auth | Bearer token with `rro:write` **and** the caller must be the profile's **active lead** (care team member with `is_lead = true`, `status = active`) |
| Rate limit | 60 / minute / account |
| Audit | every call, including refusals, is written to `phi_access_log` (`action: rro.confirm`) |

Request (strict: unknown fields are a 400):

```json
{
  "state": "reverse",
  "classificationId": "3b0f7a52-9d3e-4f0e-9c64-0f4f1d6b9a11",
  "domains": [ { "domain": "liver", "status": "restore", "score": 2 } ],
  "reason": "Agree with the engine except the liver, which I score as restore."
}
```

| Field | Type | Notes |
|---|---|---|
| `state` | `reverse\|restore\|optimise` | required: the **final** decision, whether or not it matches the suggestion (`intake` is never a target) |
| `reason` | string 1..1000 | required, trimmed; stored on the transition and on every domain transition |
| `classificationId` | uuid | optional: an AI-content classification **of this profile**; supplies the eight domain statuses. Another profile's id is a 404 |
| `domains[]` | `{ domain, status, score? }` | optional, each domain at most once. `domain` ∈ metabolic, cardiovascular, liver, gut, muscle_function, brain_mental, sleep_recovery, nutrition_lifestyle; `status` ∈ reverse, restore, optimise, acute, insufficient_data; `score` integer 0-4. Overrides, per domain, what `classificationId` supplies |

Behaviour, all in one database transaction (all or nothing):

1. The move is validated against the taxonomy (`422 INVALID_TRANSITION`).
2. `rro_state.current_state` changes and the pending suggestion is cleared; one
   `rro_transition` row is written with `source: clinician`. Its `metadata` names the lead
   (`actorUserId`, `careTeamMemberId`), the `classificationId`, the suggestion
   (`suggestedState`, `suggestedBy`), `modifiedSuggestion` (did the lead change the stage or
   any domain) and `modifiedDomains`.
3. Each domain is written to `rro_domain_state` (`set_by: clinician`) with a
   `rro_domain_transition` row when its status or score changed.
4. `baseline_status` is set to the confirmed status for every domain that has none yet, and
   is never overwritten by a later confirm. A domain confirmed as `insufficient_data` gets no
   baseline (it is not a status the physician decided).

Confirming the stage the profile is already in is allowed when it changes something (a
domain status, a first baseline, or it answers a pending suggestion): then `stateChanged` is
false and `transitionId` is null. If it would change nothing the answer is `409
NOTHING_TO_CONFIRM`.

Response `200`:

```json
{ "success": true, "data": {
  "rroState": { "current_state": "reverse", "suggested_state": null, … },
  "domains": [ { "domain": "metabolic", "status": "reverse", "score": 3,
                 "baseline_status": "reverse", "set_by": "clinician", … } ],
  "transitionId": "301a33f8-…",
  "previousState": "intake",
  "stateChanged": true
} }
```

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | malformed body or profile id |
| 401 | `UNAUTHORIZED` | no or invalid token |
| 403 | `FORBIDDEN` | token lacks `rro:write`; or the caller is not the active lead: the account owner, an admin, a non-lead member, or someone whose seat is pending or was removed |
| 404 | `NOT_FOUND` | profile unknown, deactivated, or the caller has no relationship to it; or `classificationId` is not a classification of this profile |
| 409 | `NOTHING_TO_CONFIRM` | the confirm would change nothing |
| 422 | `INVALID_TRANSITION` | the taxonomy does not allow the move |
| 502 | `AI_CONTENT_UNAVAILABLE` | `classificationId` was sent and ai-content could not be read; nothing was changed |

How the frontend should use it: show the suggestion (`suggested_state`, and the domain
scores from the classification) to the lead; on accept send the same `state` and the
`classificationId`; on modify send the changed `state` and/or the changed `domains` too. The
owner and non-lead team members see the suggestion read-only.

---

## Parent notifications

### `POST /profiles/:id/notification-targets`
Register a channel for reaching a no-login dependent.

| Field | Type | Notes |
|-------|------|-------|
| `channel` | `sms\|email\|calendar` | required |
| `destination` | string | phone / email / calendar address — encrypted at rest |
| `calendarId` | string | optional |

### `GET /profiles/:id/notifications`
Delivery history for the profile (most recent 50).

---

## Internal endpoints (service-to-service, HMAC)

These require the `X-Service-Name` / `X-Timestamp` / `X-Signature` HMAC headers, not a
JWT. Called by the AI classifier and other backend services — **not** from the browser.

### `POST /internal/rro-state/transition`
Body: `{ profileId, toState, reason?, source?, goal?, metadata? }` where
`source` ∈ `clinician|system|patient|admin` (default `system`). Updates the current state,
clears any pending suggestion and appends a transition. Returns
`{ profileId, fromState, toState, transitionId }`. `source: "ai_classifier"` is refused
with `422 AI_SOURCE_NOT_ALLOWED`, and the database refuses it too (CHECK
`rro_transition_no_ai_source`, added NOT VALID so older history survives). Errors: 400, 401,
404 (unknown or inactive profile), 422 `INVALID_TRANSITION`.

### `POST /internal/rro-state/suggestion`
Called by ai-content after every classification (legacy classifier and domain engine).
Body (strict): `{ profileId, suggestedState: reverse|restore|optimise,
suggestedBy: ai_classifier|rules, classificationId, rationale (≤2000) }`. Sets
`rro_state.suggested_state / suggested_by / suggested_at / suggested_classification_id /
suggested_rationale`; it never changes `current_state`, never writes a transition and never
writes a baseline. A newer suggestion replaces an older one. Returns
`{ profileId, recorded: true, currentState, suggestedState, suggestedBy, suggestedAt,
classificationId }`, or `{ recorded: false, reason: "same_as_current", currentState }` (and
nothing is written or cleared) when the suggestion equals the current stage. Errors: 400, 401,
404 (unknown or inactive profile), 422 `INVALID_TRANSITION` (state unreachable from the
current one).

### ai-content: `GET /internal/classifications/:id?profileId=<uuid>`
HMAC, served by ai-content-service (not user-provider). Read by user-provider when the lead
confirms with a `classificationId`. Returns the stored `rro_classifications` row
(`domain_scores`, `suggested_state`, `state`, `confidence`, …). A row that belongs to a
different profile answers 404, exactly like an unknown id. The signature covers the path
including the query string.

### `POST /internal/notify/profile`
Body: `{ profileId, channel?, subject?, body, metadata? }`. Fans out to the profile's
active targets (all channels if `channel` omitted) and records each send in the
notification log. Returns `{ profileId, delivered, entries }`.

---

## Domain-level RRO: stored model (no endpoints yet)

The database now holds a per-domain status for each profile. **No HTTP endpoints expose
it yet**; this section describes what is stored so later endpoints have a fixed shape.

- `rro_domain_state`: one row per profile per domain (unique on `profile_id, domain`).
  `domain` is one of `metabolic, cardiovascular, liver, gut, muscle_function, brain_mental,
  sleep_recovery, nutrition_lifestyle`. `score` is 0-4 or null (null means no evidence yet);
  `status` is `reverse|restore|optimise|acute|insufficient_data` (default
  `insufficient_data`). Also `baseline_status`, `status_90d`, `goal_status` (nullable),
  `basis` (jsonb), `set_by` (same vocabulary as transition `source`) and `set_at`.
- `rro_domain_transition`: append-only-by-convention history of status/score changes
  (`from_status`, `to_status`, `from_score`, `to_score`, `reason`, `source`, `metadata`).
- `rro_state` gains `review_required` (boolean, default false), `review_reason`, and the
  suggestion fields `suggested_state`, `suggested_by`, `suggested_at`,
  `suggested_classification_id`, `suggested_rationale` (written by the suggestion route,
  cleared by a confirm or any state move).
- `baseline_status` is written only by `POST /profiles/:id/rro-state/confirm`.
- A deactivated profile keeps its domain rows readable; writes through the service are refused.

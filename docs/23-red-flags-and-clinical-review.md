# Red flags and clinical review

Frontend-facing reference for Week 12. Base path through the gateway: `/api/v1`. Every route needs `Authorization: Bearer <JWT>` and answers with the usual envelope, `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message", "details"? } }`.

A **red flag** is a clinical warning on one patient (a profile): a section 8 term such as severe hypertension or GI bleeding, an acute finding (a domain scored 4), or anything else a clinician wants a human to look at. While a profile has an **open** flag it is in **clinical review**: routine RRO management is paused until the **lead** clinician clears the flag. Nothing else is locked: the record stays readable and the team keeps working.

## What is paused, and what is not

| While a flag is open | Result |
|---|---|
| Approve a care plan version (`POST /profiles/{id}/care-plans/{planId}/approve`) | **409 `CLINICAL_REVIEW_REQUIRED`** |
| Confirm / change the RRO stage (`POST /profiles/{id}/rro-state/confirm`, and every internal stage transition) | **409 `CLINICAL_REVIEW_REQUIRED`**, with one exception: the lead's step back from `optimise` to `reverse` (see "Step back from Optimise under an open flag") |
| Read anything, clinician notes, tasks, check-ins, draft a new care plan version, raise more flags | Work as usual |

The 409 lists what is blocking, so the screen can say why:

```json
{
  "success": false,
  "error": {
    "code": "CLINICAL_REVIEW_REQUIRED",
    "message": "Clinical review is required: a red flag is open on this profile. The lead clinician must clear it first.",
    "details": {
      "openFlags": [
        {
          "id": "0b6f6a4e-35a2-4f55-8b38-2a9c5f6d7e10",
          "flag_key": "severe_hypertension",
          "source": "clinician",
          "raised_at": "2026-11-03T09:14:22.000Z",
          "note": "BP 190/120 at the clinic visit, repeated after rest."
        }
      ]
    }
  }
}
```

Clearing the **last** open flag is the way out: approval and stage confirmation work again straight away.

The stage itself never moves because of a flag. While a flag is open the pending suggestion for the lead is **Reverse** (framework section 7), so the lead sees it when they review; the lead still confirms it, or not, with `POST /profiles/{id}/rro-state/confirm` after clearing.

## Flags

| `flag_key` | Meaning | Raised by |
|---|---|---|
| `very_abnormal_glucose`, `severe_hypertension`, `acute_neurological_symptoms`, `unexplained_weight_loss`, `gi_bleeding`, `major_deterioration`, `severe_depression_or_suicidality`, `suspected_serious_disease`, `significant_medication_complication` | The nine section 8 red flags | A clinician, or the classifier when it detects the term |
| `other` | Anything else a clinician wants reviewed. The note says what | A clinician |
| `acute` | A domain was scored 4 (acute, section 7). The note names the domains | The classifier only |

| `source` | Meaning |
|---|---|
| `clinician` | Raised through the API by a care team member. `raised_by_auth_id` is set |
| `classifier` | Delivered by the classification (rules or model). `classification_id` is set, `raised_by_auth_id` is null |

| `status` | Meaning |
|---|---|
| `open` | Blocks approval and stage changes |
| `cleared` | Answered by the lead: `cleared_by_auth_id`, `cleared_at` and `clear_note` are always set. Never edited afterwards |

A flag is the same shape everywhere:

```json
{
  "id": "0b6f6a4e-35a2-4f55-8b38-2a9c5f6d7e10",
  "profile_id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
  "flag_key": "severe_hypertension",
  "source": "clinician",
  "raised_by_auth_id": "8a3a0d0e-5d2b-4c44-8d7e-0f4a7c4b1d22",
  "raised_at": "2026-11-03T09:14:22.000Z",
  "note": "BP 190/120 at the clinic visit, repeated after rest.",
  "classification_id": null,
  "status": "open",
  "cleared_by_auth_id": null,
  "cleared_at": null,
  "clear_note": null
}
```

The ids are account (login) ids, the JWT `sub`, not care team membership ids.

## Who may do what

| Action | Who | Permission |
|---|---|---|
| Raise a flag | Any **active** care team member of the profile | `red_flag:raise` |
| List flags | Any **active** care team member, an admin | `red_flag:read` |
| Clear a flag | The profile's **active lead** only | `red_flag:clear` |

The account holder holds none of these permissions and is told only how much, not what: `GET /profiles/{id}/rro-state` carries `review_required` and `open_red_flag_count`.

Holding the permission is necessary but not enough. Admins may read but cannot raise or clear: they have no seat on the team. A care team member who is not the lead cannot clear. Anyone with no standing on the profile (another account, a provider with no seat, a pending or removed member), an unknown profile and a deactivated profile all answer **404**, never 403.

## Endpoints

`{id}` is the profile id. `{flagId}` is the flag id.

### `POST /profiles/{id}/red-flags`

Body (strict, no other fields):

```json
{ "flag": "severe_hypertension", "note": "BP 190/120 at the clinic visit, repeated after rest." }
```

`flag` is one of the nine section 8 keys or `other` (not `acute`). `note` is 1 to 2000 characters and always required.

**201** with the stored flag. In one transaction the flag is stored, the profile becomes `review_required`, Reverse becomes the pending suggestion where the taxonomy can reach it, and a `red_flag_raised` row is added to the care team audit. Afterwards the **lead is emailed** (unless the lead raised it).

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Unknown or `acute` flag, missing, blank or over-long note, extra field, profile id not a UUID, unparseable JSON |
| 401 | `UNAUTHORIZED` / `TOKEN_REVOKED` | No, invalid or logged-out token |
| 403 | `FORBIDDEN` | Token lacks `red_flag:raise`, or the caller is the account holder or an admin |
| 404 | `NOT_FOUND` | No relationship to the profile, unknown or deactivated profile |
| 429 | `RATE_LIMITED` | More than 120 requests per minute per account |

### `GET /profiles/{id}/red-flags?status=open|cleared|all`

`status` defaults to `all`. Newest first, at most 200 rows.

```json
{
  "success": true,
  "data": {
    "review_required": true,
    "review_reason": "Open red flag (1): severe_hypertension",
    "open_count": 1,
    "flags": [ { "id": "0b6f6a4e-…", "flag_key": "severe_hypertension", "status": "open", "…": "…" } ]
  }
}
```

`open_count` always counts the open flags, whatever the filter. Errors: 400 for a bad `status` or profile id; 401, 403 (no `red_flag:read`, or the account holder), 404, 429 as above. Every call is written to the PHI access log.

### `POST /profiles/{id}/red-flags/{flagId}/clear`

Lead only. Body:

```json
{ "note": "Seen in clinic; BP 128/80 on a repeat reading, medication adjusted." }
```

**200** with the cleared flag. A `red_flag_cleared` row (with how many flags remain open) is added to the care team audit. When the last open flag is cleared, `review_required` goes back to `false`. A pending Reverse suggestion is left for the lead to confirm or answer.

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Missing or blank note, extra field, an id not a UUID |
| 401 | `UNAUTHORIZED` / `TOKEN_REVOKED` | |
| 403 | `FORBIDDEN` | Not the active lead (other members, the account holder, admins), or the token lacks `red_flag:clear` |
| 404 | `NOT_FOUND` | No relationship to the profile; the flag does not exist or belongs to another profile |
| 409 | `RED_FLAG_ALREADY_CLEARED` | The flag was cleared before |
| 429 | `RATE_LIMITED` | |

## The profile's RRO state

`GET /profiles/{id}/rro-state` (account holder) now carries:

| Field | Meaning |
|---|---|
| `review_required` | `true` while any flag is open |
| `review_reason` | For the account holder: `clinical_review` while review is required, `null` otherwise. It never names a flag. The specific text (e.g. `Open red flags (2): acute, gi_bleeding`) is for the care team: `review_reason` on `GET /profiles/{id}/red-flags` and `rro.review_reason` on the case detail (G77) |
| `open_red_flag_count` | Number of open flags. Only the count: what they say is for the care team |

The same applies to `rroState` on `GET /profiles/{id}` and `POST /profiles/{id}/activate`. While a flag is open, `suggested_rationale` on these account-holder reads is `Clinical review required` instead of the rule text that names the flag.

## Flags found by a classification

When the classifier (rules or model) detects a section 8 term, or scores a domain 4, ai-content hands the finding to user-provider with the stage suggestion (`POST /internal/rro-state/suggestion`, service to service, HMAC-signed, never proxied by the gateway). It is stored as a `classifier` flag, idempotently:

* The same classification and flag is one row, however often it is delivered.
* A flag still open from an earlier classification is not stacked a second time; once it is cleared, a new classification that finds it again raises a new one.
* While any flag is open the suggestion is Reverse whatever the classification said. This includes a profile in `optimise`: with a flag open Reverse is reachable from Optimise in one step (carry-forward D19, below), so the suggestion is placed (`recorded: true`). Without an open flag a suggestion of Reverse for a profile in `optimise` is refused 422 `INVALID_TRANSITION`, as before.

Frontend engineers do not call this route. The lead sees the result in `GET /profiles/{id}/red-flags`.

## Step back to Reverse under an open flag (from Restore or Optimise)

Framework section 11 lets any stage step back, and an acute flag (a domain scored 4, or any open red flag) is the one case where Reverse must be reachable directly. The override takes priority over routine management (section 8), and Reverse is the review path, so it is reachable from every stage that can step back. Rule (carry-forward D19, widened from Optimise only to Restore as well):

* **With an open flag**, `restore` to `reverse` and `optimise` to `reverse` are permitted for the **lead's** `POST /profiles/{id}/rro-state/confirm`, and that one move is not refused by the clinical-review gate: it is the answer to the flag. Nothing else is opened up: forward moves (`restore` to `optimise`, `reverse` to `restore`), `optimise` to `restore` and every other stage change stay **409 `CLINICAL_REVIEW_REQUIRED`** until the flag is cleared.
* The transition row's `reason` is `Open red flag <flag id(s)>: <the lead's note>` and its `metadata` holds `red_flag_step_back: true` and `red_flag_ids`. A `red_flag_step_back` row is written to the care team audit (lead, transition id, flag ids, note). The flag itself stays open; the lead clears it separately.
* The classifier suggestion route places the Reverse suggestion for a flagged profile in `restore` or `optimise` instead of answering `not_reachable_from_current`.
* **Without an open flag** the taxonomy is unchanged: `optimise` to `reverse` is 422 `INVALID_TRANSITION`, and `restore` to `reverse` is an ordinary allowed move. A non-lead (member, account holder) is 403.
* `GET /profiles/{id}/rro-state/transition-review` ([24](./24-transition-criteria.md)) shows this as `step_back.target: "reverse"` with reason `open_red_flag`.

## The lead's notification

Every new flag, from a classifier or from a team member other than the lead, sends the lead an email ("Clinical review required for {first name}", prefixed `ACUTE:` when an acute flag is among them) and writes a `notification_log` row for the patient's profile (`metadata.kind = red_flag_lead_alert`, `audience = care_team`). The email names the flags and says what is paused; it never carries the clinical note. If the profile has no active lead the row is recorded as `failed` with that reason. These rows are not shown in the account holder's `GET /profiles/{id}/notifications`.

The account holder of a **dependent** profile also gets a short email when a flag is raised, but only with the `notifications` caregiver consent granted, once per flag, with the first name and the event type only (no flag key, no note): see [34-parent-notifications.md](./34-parent-notifications.md).

## Audit

* PHI access log: every call to the three routes above, refusals included, and the 409s on approve and confirm.
* Care team audit (`care_team_audit`): `red_flag_raised`, `red_flag_cleared`, `red_flag_step_back` (the lead's Restore or Optimise to Reverse under an open flag), and `red_flag_blocked` for each refused approval, confirmation or transition (what was attempted and which flags blocked it).
* The flags themselves are append-only in the database: the only change a row accepts is `open` to `cleared`, once; nothing is deleted.

## Environment

No new variables. The lead's email uses the existing SMTP settings (`SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`).

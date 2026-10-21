# Care team and care plans

Frontend-facing reference for Week 10. Base path through the gateway: `/api/v1`. Every route needs `Authorization: Bearer <JWT>` and answers with the usual envelope, `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message" } }`.

## Care team

A care team is the group of providers looking after **one profile** (the patient). It belongs to the profile, never to the account: a nutritionist added for the father cannot see the mother.

Adding a member only **proposes** them. A new member is `pending_consent` and has no access at all. The account holder then confirms that specific member, the seat becomes `active`, and only then does the provider see anything about the patient.

### Roles and statuses

| `role` | Meaning |
|---|---|
| `lead` | Runs the team. Exactly one active lead per profile, enforced by the database |
| `doctor`, `physiotherapist` | Clinicians. May draft care plans |
| `nutrition`, `coach`, `ancillary` | Supporting members. Read only |

| `status` | Meaning |
|---|---|
| `pending_consent` | Proposed. Sees nothing, is not on the patient's list |
| `active` | Confirmed by the account holder. Has access to this profile and no other |
| `removed` | Ended. Kept for audit. `removed_reason` is `lead_removed`, `owner_removed`, `admin_removed` or `profile_deactivated` |

### Who may do what

| Action | Who | Permission |
|---|---|---|
| List the team | Account holder, any **active** member, admin | `care_team:read` |
| Propose a member | The profile's **active lead**, or an admin | `care_team:manage` |
| Confirm a member | The **account holder** only | `consent:grant` |
| Change a role, transfer the lead | The active lead, or an admin | `care_team:manage` |
| Remove a member | The **account holder** (no permission needed), the active lead, or an admin | none for the holder, otherwise `care_team:manage` |
| List my patients | A provider | `care_team:read` |

Holding `care_team:manage` is necessary but never enough: a provider who is not the lead of *this* profile cannot add, change or remove anyone, and gets **403** if they are on the team, **404** if they are not.

Anyone with no standing on a profile (another account, a provider with no seat, a member still pending, a removed member) gets **404**, never 403, and so does a profile that does not exist or was deactivated. Treat 404 as "not yours".

### Endpoints

All paths are under `/api/v1`. `{id}` is the profile id. `{mid}` is the membership id (the `id` of a row in the list).

#### `GET /profiles/{id}/care-team`

Lists the team, oldest first. The account holder, an admin and the lead also see members still `pending_consent`. Other members see only `active` ones.

```json
{
  "success": true,
  "data": [
    {
      "id": "0b7f3c52-5d0e-4a27-9a67-2d9a1f7b6c10",
      "profile_id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
      "role": "lead",
      "is_lead": true,
      "status": "active",
      "provider": {
        "user_id": "7a1d2e44-0c3b-4f58-8e6d-3b9c5a4d7e21",
        "provider_id": "9d3e1f60-2b7a-4c85-a1d4-5e6f7a8b9c0d",
        "name": "Dr. Asha Rao"
      },
      "added_at": "2026-10-07T09:00:00.000Z",
      "since": "2026-10-07T09:05:00.000Z"
    }
  ]
}
```

`since` is when the account holder confirmed the member and is `null` while pending.

#### `POST /profiles/{id}/care-team`

Proposes a member. Lead or admin only.

```json
{ "providerId": "9d3e1f60-2b7a-4c85-a1d4-5e6f7a8b9c0d", "role": "nutrition" }
```

`providerId` is the provider's marketplace id (`providers.id`). Returns **201** with the new membership (`status: "pending_consent"`).

Rules:

- The first member an admin adds must have `role: "lead"`, otherwise **422** `LEAD_REQUIRED`.
- A profile has one lead. Adding another returns **409** `LEAD_EXISTS`. Use `transfer_lead` instead.
- The same provider twice returns **409** `ALREADY_ON_TEAM`. A previously removed provider can be proposed again.
- An unknown, suspended, rejected or deactivated provider returns **404**.

#### `POST /profiles/{id}/care-team/{mid}/consent`

The account holder confirms the member. No body. Returns **200** with the membership, now `status: "active"` and `consent_id` set. A care-coordination consent granted by the account holder is recorded for that member.

An admin or a member calling this gets **403**. A member already confirmed returns **409** `ALREADY_ACTIVE`.

#### `PATCH /profiles/{id}/care-team/{mid}`

Send **either** a role change or a lead transfer, never both (otherwise **400**).

```json
{ "role": "physiotherapist" }
```

```json
{ "transfer_lead": true, "previous_lead_role": "doctor" }
```

`transfer_lead` makes this member the lead and demotes the current lead in one step, so there is always exactly one lead. The outgoing lead becomes `doctor` unless `previous_lead_role` says otherwise, and stays on the team. Returns **200** with the updated membership.

| Status | `error.code` | When |
|---|---|---|
| 409 | `MEMBER_NOT_ACTIVE` | The new lead has not been confirmed yet |
| 409 | `ALREADY_LEAD` | The member is already the lead |
| 409 | `LEAD_ROLE_FIXED` | A role change was sent for the lead. Transfer the lead instead |
| 422 | `USE_TRANSFER_LEAD` | `role: "lead"` was sent. Use `transfer_lead` |

#### `DELETE /profiles/{id}/care-team/{mid}`

Removes a member. Returns **200** with the membership, `status: "removed"` and `removed_reason` set from who acted (`owner_removed`, `admin_removed`, `lead_removed`). The account holder needs no permission.

Removing the lead while other active members remain returns **409** `LEAD_HAS_TEAM`, for everyone including the account holder. Transfer the lead first, or remove the other members first. Removing a member who is already removed returns **404**.

#### `GET /care-team/my-patients`

For a provider. Every profile where the caller has an **active** seat. A provider with no seats gets `[]`, not an error. Pending seats, removed seats and deactivated profiles are not listed.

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
      "profile": {
        "id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
        "first_name": "Ramesh",
        "last_name": "Iyer",
        "relation": "father",
        "is_self": false,
        "gender": "male"
      },
      "rro_state": {
        "current_state": "reverse",
        "goal": "Reverse type-2 diabetes",
        "entered_at": "2026-10-01T08:00:00.000Z"
      }
    }
  ]
}
```

### Errors

| Status | When |
|---|---|
| 400 | Body or `{id}` / `{mid}` is not valid |
| 401 | Missing or invalid token |
| 403 | The token lacks the permission, or the caller can see the profile but is not allowed to do this (not the lead, not an admin, not the account holder) |
| 404 | Profile or member not found, deactivated, or the caller has no standing on it |
| 409 | `LEAD_EXISTS`, `ALREADY_ON_TEAM`, `ALREADY_ACTIVE`, `MEMBER_NOT_ACTIVE`, `ALREADY_LEAD`, `LEAD_ROLE_FIXED`, `LEAD_HAS_TEAM` |
| 422 | `LEAD_REQUIRED`, `USE_TRANSFER_LEAD` |
| 429 | Rate limit (120 requests a minute per account) |

### What the patient and the team can see

- A member sees a profile only while their seat is `active`. Removing the member, or deactivating the profile, ends access immediately. Deactivating a profile removes every seat with `removed_reason: "profile_deactivated"`.
- Reports and other clinical records are served to a provider on one of two grounds: an `active` seat on that profile, or an active booking with that profile. Anyone with neither gets **404**.
- Every read of a team, including refused ones, is written to the access log.

### Environment variables (backend)

`user-provider-service` asks `booking-service` whether a provider has a booking with the patient.

| Variable | Notes |
|---|---|
| `BOOKING_SERVICE_URL` | Required when `NODE_ENV` is `production` or `staging`: the service refuses to start without it. Defaults to `http://localhost:3003` in development |

No new variable is needed by the frontend.

## Care plans

A care plan is the clinician-authored programme for one profile (the patient). It is **versioned**: an approved version is never edited. Changing it creates a new draft version, and the lead approves that draft when it is ready. Each plan item carries a stable `item_key` that adherence tracking joins on in Week 11.

### Who sees what

| Caller | Reads | Writes |
|---|---|---|
| Account holder (owner of the profile) | The **approved** version of the **active** plan only. Never a draft, never a superseded version, nothing once the plan is archived | Nothing |
| Care team member, role `lead`, `doctor` or `physiotherapist` | Every plan and every version, drafts included | Create, revise. Only the lead may also approve and archive |
| Care team member, role `nutrition`, `coach` or `ancillary` | Every plan and every version, drafts included | Nothing |
| Admin | Every plan and every version | Archive only |
| Anyone else, a member still `pending_consent`, a removed member, another account | Nothing: **404** | Nothing: **404** |

A member is someone with an `active` seat on that profile's care team. "Lead" means the member whose seat has `is_lead = true`, checked against that profile every time. Holding the `care_plan:approve` permission is necessary but not enough.

The account holder never receives `created_by` on a version. Care team members and admins do.

### Permissions

| Route | Permission |
|---|---|
| `GET` routes | `care_plan:read` |
| `POST /care-plans`, `PUT /care-plans/{planId}` | `care_plan:write` |
| `approve`, `archive` | `care_plan:approve` |

A token without the permission gets **403**. A caller with the permission but no relationship to the profile gets **404**, never 403.

### Endpoints

All paths are under `/profiles/{id}/care-plans`, where `{id}` is the profile id.

| Method and path | Purpose | Success |
|---|---|---|
| `GET /profiles/{id}/care-plans` | Plans with the versions the caller may see, newest plan first | 200, array |
| `POST /profiles/{id}/care-plans` | Create a plan with version 1 as a draft | 201, plan |
| `GET /profiles/{id}/care-plans/{planId}` | One plan with its versions | 200, plan |
| `GET /profiles/{id}/care-plans/{planId}/versions/{version}` | One version (integer, starting at 1) | 200, version |
| `PUT /profiles/{id}/care-plans/{planId}` | Revise the plan | 200, the draft version |
| `POST /profiles/{id}/care-plans/{planId}/approve` | Approve the current draft (lead) | 200, plan |
| `POST /profiles/{id}/care-plans/{planId}/archive` | Retire the plan (lead or admin) | 200, plan |

After an approval commits, the account holder of a **dependent** profile gets one short email ("A care plan was approved for {first name}") when the `notifications` caregiver consent is granted; it never fails the approval and carries no plan content. See [34-parent-notifications.md](./34-parent-notifications.md). Request budgets for every plan route are in [33-rate-limits.md](./33-rate-limits.md).

### Request body (create and revise)

`POST` and `PUT` take the same body. `PUT` is **not a patch**: send the whole content of the version.

```json
{
  "title": "Knee rehabilitation, phase 1",
  "summary": "Low-impact strengthening for six weeks.",
  "items": [
    {
      "item_key": "morning_walk",
      "label": "Morning walk",
      "category": "movement",
      "frequency": "daily",
      "target_count": 1,
      "instructions": "20 minutes, flat ground."
    }
  ],
  "notes_for_patient": "Stop and tell us if the knee swells."
}
```

| Field | Rule |
|---|---|
| `title` | Required, 1 to 200 characters |
| `summary`, `notes_for_patient` | Optional, up to 5000 characters |
| `items` | Optional array, up to 100. Defaults to `[]` |
| `items[].item_key` | Required. snake_case (`^[a-z][a-z0-9]*(_[a-z0-9]+)*$`), 1 to 120 characters, **unique within the version**. Do not change the key of an item that means the same thing from one version to the next: it is the identity adherence is recorded against |
| `items[].label` | Required, 1 to 200 characters. Free to reword between versions |
| `items[].frequency` | Required: `daily`, `weekly` or `custom` |
| `items[].target_count` | Required integer, 1 to 1000 |
| `items[].category` | Optional, up to 60 characters |
| `items[].instructions` | Optional, up to 2000 characters |
| `items[].clinician_to_complete` | Optional boolean. Set (true) only on the placeholder an AI draft leaves for the lead clinician. A version holding one cannot be approved until it is completed or removed, and it never becomes a task |

### Response shapes

A **version**:

```json
{
  "id": "0c7b3f43-6a1e-4d0b-8a52-6f7a9a4f3d10",
  "version": 2,
  "status": "draft",
  "title": "Knee rehabilitation, phase 1",
  "summary": null,
  "items": [ { "item_key": "morning_walk", "label": "Morning walk", "category": "movement", "frequency": "daily", "target_count": 1, "instructions": null } ],
  "notes_for_patient": null,
  "created_by": "8a3a0d0e-5d2b-4c44-8d7e-0f4a7c4b1d22",
  "approved_by": null,
  "approved_at": null,
  "created_at": "2026-10-07T09:00:00.000Z"
}
```

`status` is `draft`, `approved` or `superseded`. `created_by` is absent for the account holder.

A **plan**:

```json
{
  "id": "5b1f3c52-7d0e-4a1b-9a53-0c1c9f6a2e11",
  "profile_id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
  "status": "active",
  "current_version": 2,
  "created_at": "2026-10-07T09:00:00.000Z",
  "updated_at": "2026-10-07T10:00:00.000Z",
  "versions": [ /* versions the caller may see, oldest first */ ]
}
```

`status` is `draft` (never approved), `active` or `archived`. `current_version` is the version in effect: the latest approved one, or `1` while the plan has never been approved. `approved_by` is a user id; `approved_by` and `created_by` are not resolved to names yet.

### How versions behave

- **Create** makes version 1 as a `draft`. A profile may have only one plan that is not archived, so create answers **409 `CARE_PLAN_EXISTS`** while a draft or active plan exists. Revise it with `PUT`.
- **Revise (`PUT`)** never changes an approved version. If the latest version is approved, a new version `n+1` is created as a draft. If the latest version is **already a draft**, that draft's content is replaced, so a plan never holds two drafts. Show the draft version number returned in the response.
- **Approve** turns the current draft into `approved`, turns the previously approved version into `superseded`, makes the plan `active`, sets `current_version`, and records who approved it. Answers **409 `NO_DRAFT_VERSION`** when the latest version is not a draft.
- **The urgent-care line.** Every plan, AI-drafted or made by hand, must carry an item with `item_key` `general_urgent_care_clinician_line` (category `safety`) whose `instructions` the lead clinician has written (at least 10 characters after trimming, and no longer flagged `clinician_to_complete`). Approval is refused with **409 `CARE_PLAN_URGENT_CARE_LINE_REQUIRED`** until it is. An AI draft already contains the line as an empty placeholder (`clinician_to_complete: true`, no text); the lead writes the text with `PUT` and approves. A hand-made plan must add the item itself. The line is shown to the patient as part of the plan but is **not a task**: approval creates no task row for it, so it never appears in check-ins or adherence. It is part of the version's `items`, so the data export includes it.
- **Archive** sets the plan to `archived` and leaves every version as it was. The account holder stops seeing it; care team members still can. A new plan may be created afterwards.
- Deactivating the profile archives its active plan automatically.

### Errors

| Status | `error.code` | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Body failed the rules above (the response lists the failing fields) |
| 400 | `BAD_REQUEST` | A path id is not a UUID, or `version` is not a positive integer |
| 401 | `UNAUTHORIZED` | Missing, invalid or expired token |
| 403 | `FORBIDDEN` | Missing permission, or the caller's place on the team does not allow the action: a member who is not a drafting role tries to create or revise, a non-lead tries to approve or archive, an admin tries to draft or approve, the account holder tries to write |
| 404 | `NOT_FOUND` | Profile or plan missing or deactivated, the plan belongs to another profile, or the caller has no relationship to the profile. The account holder also gets 404 for a draft, a superseded version or an archived plan. These cases are deliberately indistinguishable |
| 409 | `CARE_PLAN_EXISTS` | Create while a draft or active plan exists |
| 409 | `NO_DRAFT_VERSION` | Approve with nothing to approve |
| 409 | `CARE_PLAN_CLINICIAN_ITEMS_PENDING` | Approve a draft that still holds a `clinician_to_complete` line (the prescription placeholder of an AI draft) |
| 409 | `CARE_PLAN_URGENT_CARE_LINE_REQUIRED` | Approve a draft that has no `general_urgent_care_clinician_line` item, or whose line is still a placeholder or has no written text |
| 409 | `CARE_PLAN_ARCHIVED` | Revise, approve or archive a plan that is already archived |
| 429 | | More than 120 requests a minute per account |

Every request to these routes, refusals included, is written to the PHI access log under the profile.

### AI-drafted versions

A clinician can ask ai-content for a draft (`POST /profiles/{profileId}/care-plan/draft`, see `10-intake-reports-and-rro-ai.md`). The result is an ordinary **draft** version, with these differences you will see as a care team member or admin:

- the version has a `generation` object: `provider`, `model`, `promptVersion`, `sourceIds`, `generatedAt`, and `fallbackFrom` / `fallbackReason` after a model fallback. It is `null` on a version a clinician wrote, and it is **not** shown to the account holder. Editing the draft keeps it.
- one item has `category: "prescription"` and `clinician_to_complete: true` (*"Prescription — to be written by the lead clinician"*). The lead replaces it with their own line or deletes it with `PUT`, then approves. The draft also carries `general_urgent_care_clinician_line` (category `safety`, `clinician_to_complete: true`, no text): the lead writes the urgent-care wording into it and it must stay, because approval needs it (see the urgent-care line above). It is never AI text.
- if the profile has no open plan, the draft creates the plan and version 1; if the plan's latest version is approved, it is version `n+1`; if the latest version is already a draft, the request is refused (`CARE_PLAN_DRAFT_EXISTS`).

### Service-to-service

`POST /internal/profiles/{profileId}/care-plan/draft` stores an AI-drafted version (called by ai-content, never by a browser). Body: `title`, `summary?`, `items` (1 to 100, same rules as above plus `clinician_to_complete`), `generatedBy` (`provider`, `model`, `promptVersion`, `sourceIds`, `fallbackFrom?`, `fallbackReason?`) and `requestedByAuthId` (the clinician's JWT `sub`). The clinician must be an **active** member of the profile in a drafting role (404 otherwise; 403 for a role that may not draft). It answers 201 with `care_plan_id`, `plan_status` and the `version`, 409 `CARE_PLAN_DRAFT_EXISTS` when the plan's latest version is already a draft, and 404 when the profile is missing or deactivated. It writes a `care_plan_draft_generated` row to `care_team_audit` and never approves, supersedes or creates tasks. `GET /internal/profiles/{profileId}/care-plan/draft-state` returns `{ care_plan_id, has_draft, latest_version }` so a caller can refuse before spending a model call.

`GET /internal/profiles/{profileId}/care-plan/active` (HMAC-signed, not reachable through the gateway) returns the approved, in-effect version of the profile's active plan: `care_plan_id`, `profile_id`, `version`, `title`, `summary`, `items`, `notes_for_patient`, `approved_by`, `approved_at`. It answers 404 when the profile is missing or deactivated, or has no active plan.

---

# Week 11 — tasks, clinician notes, check-ins, adherence, outcomes

Frontend-facing reference for what happens **after** a care plan is approved: the plan becomes a checklist (tasks), the care team keeps notes, the patient or a family member checks in daily, and the platform turns check-ins into an adherence number. Same base path (`/api/v1`), same envelope, same JWT. Paged lists answer `{ "success": true, "data": [...], "pagination": { "page", "limit", "total", "totalPages" } }` and take `?page=` (default 1) and `?limit=` (1 to 100, default 20).

All dates in this section are **UTC calendar dates** written `YYYY-MM-DD`. "Today" is today in UTC; a patient in India checking in before 05:30 local time is still on the previous UTC date, so send `check_in_date` explicitly if your app knows the patient's local date and it differs.

## Who can do what

| Caller | Tasks | Clinician notes | Check-ins | Adherence and outcomes |
|---|---|---|---|---|
| Account holder (owner of the profile) | Read active | **No access (403)** | Read, record | Read |
| Active care team member (any role) | Read, incl. superseded | Read, write | Read, record | Read |
| Admin | Read, incl. superseded | **403** | **403** | **403** |
| Anyone else, a pending or removed member, another account | **404** | **404** | **404** | **404** |

"Account holder" means the account that owns the profile, whether the profile is their own or a dependent (a parent, a child). A caller with the permission but no relationship to the profile gets **404**, never 403. A deactivated or unknown profile is 404 for everyone.

Permissions (the token must carry the permission **and** have the relationship above):

| Route | Permission | Roles that hold it |
|---|---|---|
| `GET /profiles/{id}/care-plan/tasks` | `care_plan_task:read` | user, provider, admin |
| `POST /profiles/{id}/clinician-notes` | `clinician_note:write` | provider, admin |
| `GET /profiles/{id}/clinician-notes` | `clinician_note:read` | provider, admin |
| `POST /profiles/{id}/check-ins` | `check_in:write` | user, provider, admin |
| `GET /profiles/{id}/check-ins` | `check_in:read` | user, provider, admin |
| `GET /profiles/{id}/adherence`, `GET /profiles/{id}/outcomes` | `adherence:read` | user, provider, admin |

These permissions are seeded data (`bun run db:seed` in `auth-service`, idempotent). A token minted before the seed ran does not carry them: log in again.

Every request to these routes, refusals included, is written to the PHI access log under the profile (`care_plan_task.access`, `clinician_note.access`, `check_in.access`, `adherence.access`, `profile_outcome.access`). Each route allows 120 requests a minute per account and then answers **429 `RATE_LIMITED`**.

## Tasks

A task is one line of an **approved** care plan version. They are created in the same transaction that approves the version, copied from the version's `items`, and are what check-ins and adherence refer to through `item_key`. Drafts create nothing.

- Approving version *n+1* supersedes every task of version *n*; the new version's items become the active tasks.
- Archiving the plan, or deactivating the profile, supersedes all active tasks.
- A task is never edited. A superseded task keeps its row for history.

### `GET /profiles/{id}/care-plan/tasks`

Query: `status=active` (default) or `status=all`. `all` also returns superseded tasks and is for the care team and admins; the account holder gets **403**. Any other value is 400. Not paged (a version has at most 100 items). Order: newest version first, then `item_key`.

```json
{
  "success": true,
  "data": [
    {
      "id": "3f6b1c1e-8a52-4b9a-9d4e-0a1c2b3d4e5f",
      "profile_id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
      "care_plan_id": "5b1f3c52-7d0e-4a1b-9a53-0c1c9f6a2e11",
      "plan_version_id": "0c7b3f43-6a1e-4d0b-8a52-6f7a9a4f3d10",
      "version": 2,
      "item_key": "morning_walk",
      "label": "Morning walk",
      "category": "movement",
      "frequency": "daily",
      "target_count": 1,
      "instructions": "20 minutes, flat ground.",
      "status": "active",
      "active_from": "2026-10-20T09:00:00.000Z",
      "superseded_at": null
    }
  ]
}
```

`frequency` is `daily`, `weekly` or `custom` (as in the care plan). `category` and `instructions` may be `null`. A profile with no approved plan gets `[]`.

## Clinician notes

Free-text notes the care team keeps on a patient. **Append-only**: there is no edit and no delete, in the API or in the database. Notes are never shown to the account holder or to admins.

### `POST /profiles/{id}/clinician-notes`

Body: `{ "body": "…" }`, 1 to 5000 characters after trimming; anything else in the body is rejected (400). The author and the `author_role` come from the token and the caller's seat, never from the body. `author_role` is the care team role **at the time of writing**; changing the member's role later does not rewrite old notes.

```json
{ "success": true, "data": {
  "id": "9d2c7e10-4b8a-4c3f-8e21-5a6b7c8d9e0f",
  "profile_id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
  "author_user_id": "8a3a0d0e-5d2b-4c44-8d7e-0f4a7c4b1d22",
  "author_role": "doctor",
  "body": "Knee swelling reduced since last week. Continue phase 1; review in two weeks.",
  "created_at": "2026-10-21T10:15:00.000Z"
} }
```

Answers **201**. `author_user_id` is a user id; it is not resolved to a name yet.

### `GET /profiles/{id}/clinician-notes`

Paged, newest first. Same note shape.

## Check-ins

One record per profile per day of what was done against the active plan. Once saved a check-in is never changed.

### `POST /profiles/{id}/check-ins`

```json
{
  "check_in_date": "2026-10-21",
  "entries": [
    { "item_key": "morning_walk", "done_count": 1 },
    { "item_key": "quad_strength_set", "done_count": 2 }
  ],
  "wellbeing_score": 4,
  "note": "Knee felt stiff in the morning, fine by noon."
}
```

| Field | Rule |
|---|---|
| `check_in_date` | Optional, default today (UTC). Not in the future and not more than **14 days** ago |
| `entries` | Optional (default `[]`), at most 100. Each `item_key` must be an **active** task of the profile and appear once. `done_count` is an integer from 0 to 1000 |
| `wellbeing_score` | Optional integer 1 (worst) to 5 (best) |
| `note` | Optional, up to 2000 characters. A blank note is stored as `null` |

Unknown fields are rejected with 400. In particular **`source` cannot be sent**: the server sets it from who is calling, `patient` for the owner of their own profile, `caregiver` for the owner of a dependent, `clinician` for a care team member.

Answers **201** with the stored check-in:

```json
{ "success": true, "data": {
  "id": "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
  "profile_id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
  "care_plan_id": "5b1f3c52-7d0e-4a1b-9a53-0c1c9f6a2e11",
  "checked_in_by_user_id": "8a3a0d0e-5d2b-4c44-8d7e-0f4a7c4b1d22",
  "check_in_date": "2026-10-21",
  "entries": [ { "item_key": "morning_walk", "done_count": 1 } ],
  "wellbeing_score": 4,
  "note": "Knee felt stiff in the morning, fine by noon.",
  "source": "patient",
  "created_at": "2026-10-21T18:00:00.000Z"
} }
```

### `GET /profiles/{id}/check-ins`

Query: optional `from` and `to` (inclusive dates), `page`, `limit`. Newest date first. `from` after `to` is 400 `INVALID_RANGE`.

## Adherence

### `GET /profiles/{id}/adherence`

Query: optional `from` and `to` (inclusive). Default window: the **28 days ending today**. Given only `to`, `from` is 27 days earlier; given only `from`, `to` is today. The window may be at most **366 days**, `to` may not be in the future and `from` may not be after `to` (400 `INVALID_RANGE`).

**How the number is worked out.** Over the plan's **active tasks** and the whole window of *D* days:

| Task frequency | Expected |
|---|---|
| `daily` | `target_count` × *D* |
| `weekly` | `target_count` × ceil(*D* / 7) |
| `custom` | `target_count` (a total for the window) |

*Done* is the sum of `done_count` for that item across the window's check-ins, **capped at expected** (doing extra never hides a missed item). Per item: `pct = done / expected × 100`. Overall: `overall_pct = total done / total expected × 100`, two decimals. If nothing was expected (no plan, no tasks) `overall_pct` is **`null`, not 0**; show "no plan" rather than "0%". A task with a frequency this maths does not know is left out and listed under `excluded`. The window is not shortened to the day the plan started, so a plan approved yesterday shows a low number over 28 days; show `check_in_count` beside it.

```json
{ "success": true, "data": {
  "profile_id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
  "from": "2026-09-24", "to": "2026-10-21", "days": 28,
  "check_in_count": 20,
  "overall_pct": 71.43,
  "expected_total": 28, "done_total": 20,
  "items": [
    { "item_key": "morning_walk", "label": "Morning walk", "frequency": "daily",
      "target_count": 1, "expected": 28, "done": 20, "pct": 71.43 }
  ],
  "excluded": []
} }
```

Only the active plan's items appear: when a new version drops an item, its history stops counting.

## Outcomes

A stored measurement per profile per period, for reporting. Rows are written by the platform (see below), never by a client, and a stored row is never recomputed.

### `GET /profiles/{id}/outcomes`

Paged, newest period first.

```json
{ "success": true, "data": [ {
  "id": "7e8f9a0b-1c2d-4e3f-8a4b-5c6d7e8f9a0b",
  "profile_id": "66de1c77-160a-4ca4-b674-53275dc0b66e",
  "period_start": "2026-10-01", "period_end": "2026-10-28",
  "adherence_pct": 71.43,
  "check_in_count": 20,
  "rro_state": "reverse",
  "domain_statuses": { "liver": "reverse", "metabolic": "restore" },
  "plan_version": 2,
  "computed_at": "2026-10-29T02:00:00.000Z"
} ], "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 } }
```

`adherence_pct` is `null` when the profile had no tasks. `rro_state` and `domain_statuses` are the profile's state **when the row was computed** (`domain_statuses` is `{}` before any domain classification). `plan_version` is the version in effect then, or `null`.

## Errors

| Status | `error.code` | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Body or query failed the rules above (the response lists the failing fields, never the values) |
| 400 | `BAD_REQUEST` | A path id is not a UUID |
| 400 | `INVALID_CHECK_IN_DATE` | `check_in_date` in the future or more than 14 days ago |
| 400 | `UNKNOWN_ITEM_KEYS` | An entry names an item that is not an active task (including one from an older plan version). `error.details.unknown_item_keys` lists them; nothing is saved |
| 400 | `INVALID_RANGE` | `from` after `to`, `to` in the future, or a window over 366 days |
| 401 | `UNAUTHORIZED` | Missing, invalid, expired or logged-out token |
| 403 | `FORBIDDEN` | Missing permission, or the relationship does not allow it (see the table at the top) |
| 404 | `NOT_FOUND` | Profile missing, deactivated, or the caller has no relationship to it |
| 409 | `CHECK_IN_EXISTS` | A check-in already exists for that profile and date. Nothing is overwritten |
| 409 | `NO_ACTIVE_CARE_PLAN` | Check-in for a profile that has no active tasks |
| 429 | `RATE_LIMITED` | More than 120 requests a minute per account |

## Service-to-service routes (HMAC-signed, not reachable through the gateway)

These use the same HMAC scheme as the other `/internal` routes (`X-Service-Name`, `X-Timestamp`, `X-Signature`). A user JWT is not accepted.

### `POST /internal/check-ins/run-reminders`

Sends the missed check-in reminder. Every **active** profile that has at least one active task and has had no check-in for `CHECKIN_REMINDER_AFTER_DAYS` days (counted from the day the plan took effect when there has never been one) gets **one plain email** through its notification targets: it greets the profile by first name and carries no clinical detail. A profile is reminded at most once per UTC day, so a second run the same day sends nothing; deactivated profiles are skipped. A profile with no notification target gets a `failed` row in the reminder log and is tried again the next day. Optional body `{ "now": "<ISO-8601 instant>" }` evaluates the job as of another instant. Returns counts: `evaluated`, `due`, `sent`, `failed`, `already_reminded`, `not_due`, `skipped_inactive`, plus `as_of`, `reminder_date`, `after_days`.

The same job also runs inside `user-provider-service` on a timer.

### `POST /internal/outcomes/compute`

Body `{ "periodStart", "periodEnd", "profileId"? }` (dates `YYYY-MM-DD`, at most 366 days, not in the future). With `profileId`: computes that profile's row (404 if it is missing or deactivated) and returns it as `outcome`. Without: computes a row for every active profile that has an active task or a check-in in the period. **Idempotent**: an existing row for `(profile, periodStart, periodEnd)` is returned exactly as stored and counted under `existing`. Returns `profiles_considered`, `created`, `existing` (and `skipped_inactive` for the batch). The Week 13 outcomes report reads these rows. **Scheduled** (M-W13-1): `longeny-outcomes-compute.timer` calls it daily at 02:30 Asia/Kolkata for the last complete Monday-to-Sunday UTC week (docs/30); a rerun answers `created: 0`.

## Environment variables (backend)

| Variable | Default | Notes |
|---|---|---|
| `CHECKIN_REMINDER_AFTER_DAYS` | `2` | Days without a check-in before the reminder is sent (1 to 60) |
| `CHECKIN_REMINDER_POLL_MS` | `3600000` | How often the in-process reminder job runs. `0` turns it off. It never runs when `NODE_ENV=test` |

Email goes out through the existing `SMTP_*` settings. The frontend needs no new variable.

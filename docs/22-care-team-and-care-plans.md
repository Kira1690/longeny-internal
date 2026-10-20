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
        "last_name": "Dafada",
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
| 409 | `CARE_PLAN_ARCHIVED` | Revise, approve or archive a plan that is already archived |
| 429 | | More than 120 requests a minute per account |

Every request to these routes, refusals included, is written to the PHI access log under the profile.

### Service-to-service

`GET /internal/profiles/{profileId}/care-plan/active` (HMAC-signed, not reachable through the gateway) returns the approved, in-effect version of the profile's active plan: `care_plan_id`, `profile_id`, `version`, `title`, `summary`, `items`, `notes_for_patient`, `approved_by`, `approved_at`. It answers 404 when the profile is missing or deactivated, or has no active plan.

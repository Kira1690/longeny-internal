# Adding a Family Member

**Covers:** creating the people under one account, from the dashboard
**Swagger UI:** http://localhost:4001/docs
**Full endpoint reference:** [Family Profiles API](./16-family-profiles-api.md)

---

The question this page answers: *I am logged into my own account and I am on my
dashboard. How do I add my mother?*

One call. Your normal login token. Nothing else.

---

## 1. The call

```http
POST /api/v1/profiles
Authorization: Bearer <accessToken>
Content-Type: application/json
```

Two fields are required. This is a complete, valid request:

```json
{
  "relation": "mother",
  "firstName": "Sunita"
}
```

Everything else is optional. A fuller one:

```json
{
  "relation": "mother",
  "firstName": "Sunita",
  "lastName": "Sharma",
  "email": "sunita@example.com",
  "phone": "+919812345678",
  "dateOfBirth": "1962-03-04",
  "gender": "female",
  "goal": "walk without knee pain",
  "notes": "Lives in Pune. Prefers morning calls."
}
```

`relation` is one of `father`, `mother`, `spouse`, `child`, `sibling`, `other`.
Field limits and formats are in
[16-family-profiles-api.md](./16-family-profiles-api.md#post-profiles) — that table
is the single source of truth, so check it there rather than trusting a copy.

---

## 2. What comes back

`201 Created`, with the new person:

```json
{
  "success": true,
  "data": {
    "id": "c4d411e1-ba1e-41af-b67d-4428f9b73691",
    "account_user_id": "4debf23d-4784-44c3-aaa0-9bc318c76690",
    "relation": "mother",
    "is_self": false,
    "first_name": "Sunita",
    "last_name": "Sharma",
    "status": "active",
    "has_phone": true,
    "has_date_of_birth": true,
    "created_at": "2026-09-03T09:14:22.104Z"
  }
}
```

**Keep `data.id`.** That is the member. Every other call about this person uses it:
`/profiles/{id}`, `/profiles/{id}/consent`, `/profiles/{id}/rro-state`,
`/profiles/{id}/notification-targets`, `/profiles/{id}/notifications`.

Notice there is no `phone` field in the response even though one was sent, and
`has_phone` is `true` instead. Phone and date of birth are encrypted at rest and never
come back out. Render "Phone on file" from the boolean; the dashboard never holds the
number.

---

## 3. You do not send an account id

Ownership comes from the token. There is no field for "which account" because the
backend reads it from the caller, so a profile always lands under the person who is
logged in. You cannot create a profile on somebody else's account, and the API has no
way to express the attempt.

Two consequences worth designing around:

- **The list is flat.** A profile has no sub-profiles. One account, one level, as many
  people as you like.
- **Do not send `relation: "self"`.** The account holder's own profile is created
  automatically at registration. A second one is refused with
  `400 A self profile already exists for this account`.

---

## 4. What happens on its own

You do not call anything for these:

| Happens automatically | When |
|---|---|
| The account holder's own profile (`relation: "self"`, `is_self: true`) | at registration |
| The new member's care stage, opened at `intake` | as the profile is created |
| A first care-stage history row reading "Profile created" | with it |

So immediately after a `201`, `GET /profiles/{id}/rro-state` already returns a real
answer. There is no second setup call and no empty state to handle.

---

## 5. The dashboard flow

```
POST /api/v1/profiles          → keep data.id
GET  /api/v1/profiles          → refresh the member list
```

That is the whole of "add a member". Two further calls are worth offering in the same
screen, but only for a person whose care is actually being managed:

```
POST /api/v1/profiles/{id}/consent                → permission to manage their care
POST /api/v1/profiles/{id}/notification-targets   → where to reach someone with no app
```

Both are optional and neither blocks anything. See
[16-family-profiles-api.md](./16-family-profiles-api.md) for their bodies.

There are **four** caregiver consent types. Offer them as a dropdown, not a text box —
the API stores `consentType` as free text, so a typo is accepted and saved as a new
type rather than rejected:

| `consentType` | What the person agreed to |
|---------------|---------------------------|
| `care_coordination` | Someone else may manage their appointments and care |
| `health_data` | Their health information may be stored and used for their care |
| `ai_analysis` | Their information may be analysed to suggest a care stage |
| `notifications` | They may be contacted by email, SMS or calendar invite |

These are separate from the **seven** account-level consent types
(`terms_of_service`, `privacy_policy`, `health_data_processing`, `ai_profiling`,
`data_sharing_providers`, `marketing_email`, `marketing_sms`), which belong to a login
rather than a profile and *are* enforced by the database.

To act as that person for the rest of the session:

```
POST /api/v1/profiles/{id}/activate      body: {}
```

---

## 6. Errors you will actually hit

| Code | HTTP | Cause | What to show |
|---|---|---|---|
| `VALIDATION_ERROR` | 400 | `relation` missing or not in the list, `firstName` empty | Highlight the field named in `details.fields` |
| `VALIDATION_ERROR` | 400 | `dateOfBirth` not `YYYY-MM-DD` | "Use a date like 1962-03-04" |
| `UNAUTHORIZED` | 401 | Token missing or older than 15 minutes | Refresh the token and retry once |
| `NOT_FOUND` | 404 | An `{id}` that is not yours, or does not exist | The same screen either way — see below |
| `RATE_LIMITED` | 429 | More than 120 profile requests in a minute | `details.retryAfterSeconds` says how long |

Full envelope shape: [Error Handling](./09-error-handling.md).

The limit is **120 requests per minute, counted per account** rather than per IP — a
whole family behind one address does not share a budget, and one account cannot escape
its own by reconnecting. It applies across all the profile routes, not to creation
alone.

---

## 7. The mistake most people make once

Every profile response also carries `account_user_id`. That is the **account**, not a
profile. Paste it into an `{id}` box and you get `404`, which looks like a bug and is
not one. The id you want is the top-level `id`.

The `404` is deliberate in the other direction too: a profile belonging to another
account answers `404`, never `403`. `403` would confirm the record exists, which tells
a stranger that a given family are customers. Treat `404` as "not yours or not there"
and show the same screen either way.

---

## 8. What this is not

Adding a member does **not** create a login. Members have no password and never will —
that is the point of the model. The people being cared for never install anything; the
account holder runs everything from one login, and each member still has their own
private record and their own care journey.

There is currently no way to give a second person their own login into the same
family — a spouse who also wants to manage a parent would need shared access to one
account's profiles, which is not built. Registering them a second account gives them a
separate, empty tenancy that returns `404` for every profile on the first.

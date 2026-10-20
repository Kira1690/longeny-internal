# Family Profiles API

One login. Many people.

A person signs up and gets an account. Under that account they can add the people they
look after — a mother, a father, a child. Those people never sign in. They have no
password and never will. The person who signed up manages their care.

Each of those people is called a **profile**. Health data belongs to a profile, not to
the account that pays.

Base URL: `http://localhost:4001/api/v1`
Swagger: [http://localhost:4001/docs](http://localhost:4001/docs)

---

## 1. What you need before any call

Every endpoint on this page needs a login token.

```http
Authorization: Bearer <accessToken>
```

You get that token from `POST /api/v1/auth/login`. It lasts 15 minutes. See
[JWT Token Guide](./08-jwt-token-guide.md) for the refresh flow.

---

## 2. The self profile is made for you

When someone registers, the backend creates their own profile automatically. You do not
have to create it. `GET /profiles` right after registration already returns one row with
`"relation": "self"` and `"is_self": true`.

---

## 3. The endpoints

| Method | Path | What it does |
|--------|------|--------------|
| `GET` | `/profiles` | Everyone under this account |
| `POST` | `/profiles` | Add a family member |
| `GET` | `/profiles/{id}` | One person, plus their care stage |
| `PATCH` | `/profiles/{id}` | Change their details |
| `DELETE` | `/profiles/{id}` | Remove them from the list |
| `POST` | `/profiles/{id}/activate` | Switch who you are acting for |
| `POST` | `/profiles/{id}/consent` | Record permission to manage their care |
| `GET` | `/profiles/{id}/consent` | Read that permission back |
| `GET` | `/profiles/{id}/rro-state` | Where they are in their care journey |
| `POST` | `/profiles/{id}/notification-targets` | Where to reach a person with no app |
| `GET` | `/profiles/{id}/notifications` | What was sent to them, and whether it arrived |

---

### GET /profiles

No body. Returns every profile on the account.

```json
{
  "success": true,
  "data": [
    {
      "id": "9bc6c895-1a92-492a-901c-52bbd1d31f40",
      "account_user_id": "b84af070-b711-443c-b64d-0a9388d06b4d",
      "relation": "self",
      "is_self": true,
      "first_name": "Priya",
      "last_name": "Sharma",
      "email": null,
      "gender": null,
      "avatar_url": null,
      "notes": null,
      "status": "active",
      "created_at": "2026-08-31T07:36:00.000Z",
      "updated_at": "2026-08-31T07:36:00.000Z",
      "has_phone": false,
      "has_date_of_birth": false
    }
  ]
}
```

**Read `has_phone` and `has_date_of_birth` carefully.** Phone and date of birth are
encrypted in the database and are never returned. These two booleans tell you whether a
value exists so you can render "Phone: •••• (set)" without ever holding the number.

---

### POST /profiles

Only two fields are required.

```json
{
  "relation": "mother",
  "firstName": "Sunita",
  "lastName": "Sharma",
  "email": "sunita@example.com",
  "phone": "+919876543210",
  "dateOfBirth": "1962-03-04",
  "gender": "female",
  "goal": "walk without knee pain"
}
```

| Field | Required | Allowed values |
|-------|----------|----------------|
| `relation` | yes | `self`, `father`, `mother`, `spouse`, `child`, `sibling`, `other` |
| `firstName` | yes | 1–100 characters |
| `lastName` | no | up to 100 characters |
| `email` | no | valid email |
| `phone` | no | 5–30 characters, stored encrypted |
| `dateOfBirth` | no | `YYYY-MM-DD`, stored encrypted |
| `gender` | no | `male`, `female`, `non_binary`, `prefer_not_to_say` |
| `avatarUrl` | no | valid URL |
| `notes` | no | up to 2000 characters |
| `goal` | no | up to 1000 characters |

Returns `201` with the created profile. Keep the `id` — the other endpoints need it.

Building the "add a member" screen? [17-adding-family-members.md](./17-adding-family-members.md) walks the whole flow, including what the backend creates on its own and the errors worth handling.

---

### GET /profiles/{id}

Returns the profile plus its current care stage in one answer, so a profile page needs
one call, not two.

---

### PATCH /profiles/{id}

Send only the fields you are changing. Same field rules as `POST`. Fields marked
nullable in Swagger accept `null` to clear them.

---

### DELETE /profiles/{id}

The profile disappears from `GET /profiles`. It is switched off, not erased — health
history has to stay auditable. Returns `200`.

---

### POST /profiles/{id}/activate

No body needed (send `{}`). Marks this profile as the one the account is currently acting
for — like switching profiles on a streaming service.

---

### POST /profiles/{id}/consent

Permission to manage somebody else's care.

```json
{
  "consentType": "care_coordination",
  "status": "granted",
  "notes": "Verbal consent recorded on call, 31 Aug."
}
```

| Field | Required | Notes |
|-------|----------|-------|
| `consentType` | yes | one of the four below — free text at the API, 1–100 characters |
| `status` | no | `granted` (default) or `revoked` |
| `documentUrl` | no | link to a signed form |
| `notes` | no | up to 2000 characters |

Every grant and every withdrawal is written to an audit table that the database itself
refuses to update or delete. Nobody can quietly rewrite who agreed to what.

#### The four caregiver consent types

These are the values the platform uses. **The API does not enforce them** —
`consentType` is stored as free text up to 100 characters, so a typo is accepted and
saved as a new type. Send one of these four exactly, from a dropdown rather than a text
box:

| `consentType` | What the person agreed to |
|---------------|---------------------------|
| `care_coordination` | Someone else may manage their appointments and care |
| `health_data` | Their health information may be stored and used for their care |
| `ai_analysis` | Their information may be analysed to suggest a care stage |
| `notifications` | They may be contacted by email, SMS or calendar invite |

Ask for each separately. Agreeing to be contacted is not agreeing to be analysed.

#### Not the same as account consent

There are **two** consent systems and they answer different questions.

| | Caregiver consent (this endpoint) | Account consent |
|---|---|---|
| Question | May *I* manage *this person's* care? | What did *this account holder* agree to? |
| Attached to | A profile | A login |
| Endpoint | `POST /profiles/{id}/consent` | `POST /api/v1/auth/consents` |
| Types | the 4 above, **not enforced** | 7, enforced by the database |

The seven account consent types are `terms_of_service`, `privacy_policy`,
`health_data_processing`, `ai_profiling`, `data_sharing_providers`, `marketing_email`
and `marketing_sms`. Those are a real enum — an unknown value is rejected. Do not send
one of them to the caregiver endpoint, or the other way round.

---

### GET /profiles/{id}/consent

Returns the consent records for that profile — who agreed, to what, when, and whether it
is still in force.

One profile can hold several records, one per `consentType`, each with its own status
and history. Read `status` per record rather than treating the profile as consented or
not.

---

### GET /profiles/{id}/rro-state

Care runs through four stages, in order:

`intake` → `reverse` → `restore` → `optimise`

```json
{
  "success": true,
  "data": {
    "id": "9ca8d4e8-fbe5-4ac3-9026-949399286879",
    "profile_id": "9bc6c895-1a92-492a-901c-52bbd1d31f40",
    "current_state": "intake",
    "goal": null,
    "entered_at": "2026-08-31T07:36:00.000Z",
    "history": [
      {
        "from_state": null,
        "to_state": "intake",
        "source": "system",
        "created_at": "2026-08-31T07:36:00.000Z"
      }
    ]
  }
}
```

A new profile starts at `intake`. Movement is one step at a time — forward, held, or one
step back. Nothing skips. An attempt to skip is refused with `422 INVALID_TRANSITION`.

Use `current_state` to drive the UI, and `history` to draw a timeline.

---

### POST /profiles/{id}/notification-targets

How to reach a person who has no app.

```json
{
  "channel": "email",
  "destination": "sunita@example.com"
}
```

| Field | Required | Notes |
|-------|----------|-------|
| `channel` | yes | `email`, `sms`, or `calendar` |
| `destination` | yes | address or number, 1–500 characters |
| `calendarId` | no | up to 255 characters |

The response gives back the channel but **never the destination** — it is encrypted the
moment it arrives and does not come out again. Show the user "Email on file", not the
address.

`email` and `calendar` send today. `sms` has no carrier connected yet and is recorded as
failed rather than pretending it went out.

---

### GET /profiles/{id}/notifications

The 50 most recent messages sent to this profile, newest first.

```json
{
  "success": true,
  "data": [
    {
      "id": "c9cd9c8f-2acb-424f-b98b-ec8d5935c352",
      "profile_id": "50f016c3-0a81-476e-8ffb-3009666d6b41",
      "channel": "email",
      "subject": "Consult with Dr Rao",
      "status": "sent",
      "sent_at": "2026-08-31T07:36:51.815Z",
      "error": null,
      "created_at": "2026-08-31T07:36:51.700Z"
    }
  ]
}
```

`status` is one of `sent` or `failed`. When it is `failed`, `error` says why. There is no
"queued" state — a message is either delivered or it is not, and the log says which.

---

## 4. Acting for somebody else

Some endpoints elsewhere in the API belong to a person rather than to an account —
onboarding is one. Those accept a header:

```http
X-Active-Profile-Id: 50f016c3-0a81-476e-8ffb-3009666d6b41
```

Send it to act for a dependent. Leave it out and the request acts as the account owner's
own profile. Swagger shows a field for it on every endpoint that reads it.

The backend re-checks ownership of that header on **every single request**. A stale or
borrowed id does not work.

---

## 5. Errors

Standard envelope, same as the rest of the API (see [Error Handling](./09-error-handling.md)):

```json
{
  "success": false,
  "error": {
    "code": "NOT_FOUND",
    "message": "Profile not found",
    "details": { "resource": "Profile" }
  },
  "meta": {
    "timestamp": "2026-08-31T07:36:00.000Z",
    "requestId": "3228b855-1f2a-4d98-a304-eac86624f7b3"
  }
}
```

| Code | HTTP | When |
|------|------|------|
| `VALIDATION_ERROR` | 400 | A field is missing or the wrong shape. `details.fields` lists each one |
| `UNAUTHORIZED` | 401 | Token missing, expired, or revoked |
| `FORBIDDEN` | 403 | Logged in, but this kind of user may not do this |
| `NOT_FOUND` | 404 | No such profile **for you** |
| `INVALID_TRANSITION` | 422 | A care-stage move that skips a step |
| `RATE_LIMITED` | 429 | Too many attempts. `details.retryAfterSeconds` says how long to wait |

### The one rule worth building around

**A profile that belongs to somebody else answers `404`, never `403`.**

`403` would confirm the record exists. `404` says nothing at all — a stranger cannot even
learn that an account has a mother on it. Do not treat `404` here as "deleted"; treat it
as "not yours or not there", and show the same screen either way.

---

## 6. Trying it in Swagger

1. Open [http://localhost:4001/docs](http://localhost:4001/docs).
2. `POST /api/v1/auth/login` → **Try it out** → **Execute**.
3. Copy the value of `accessToken` from the response, without the quotes.
4. Click **Authorize** at the top right, paste it, **Authorize**, **Close**.
5. `GET /api/v1/profiles` → **Execute**. Your own profile comes back.

Everything on this page is now clickable. Endpoints under **Profiles** in the sidebar.

### Demo family for local testing

A worked example is seeded in local development: one account with three dependent
relatives who have no login of their own, plus a second unrelated account for checking
that data does not leak between them.

| Account | Email | Password |
|---------|-------|----------|
| Priya — owns the family | `demo.longeny@example.com` | `DemoPass123!` |
| Unrelated stranger | `stranger.longeny@example.com` | `DemoPass123!` |

Log in as Priya and these are the profile ids to paste into the `{id}` box:

| Person | Relation | Care stage | Profile id |
|--------|----------|-----------|------------|
| Priya | `self` | `intake` | `9bc6c895-1a92-492a-901c-52bbd1d31f40` |
| Sunita | `mother` | `intake` | `50f016c3-0a81-476e-8ffb-3009666d6b41` |
| Rajesh | `father` | `restore` | `cdfd53ba-4c18-434f-aea3-be99511d5947` |
| Mohan | `other` (father-in-law) | `reverse` | `2d6864f4-0eff-4411-bc2f-8ac0115a2b95` |

Rajesh is two clinician moves into his care journey and Mohan is one, so
`GET /profiles/{id}/rro-state` returns a real history for them rather than a single
"profile created" line. Sunita and Rajesh both have consent recorded and an email
notification target on file.

**Two ids that are easy to confuse.** Every profile response also carries
`account_user_id` — that is the *account*, not a profile, and putting it in the `{id}`
box returns `404`. The id you want is the top-level `id` field.

**If your ids differ**, the database was re-seeded. Never guess — list your own:

```bash
curl -s http://localhost:4001/api/v1/profiles \
  -H "Authorization: Bearer $TOKEN" \
  | jq -r '.data[] | "\(.first_name)\t\(.relation)\t\(.id)"'
```

### Checking a notification really arrived

Local development sends through a mail catcher instead of a real provider. Open
[http://localhost:8026](http://localhost:8026) to read what was delivered. The
`GET /profiles/{id}/notifications` log and that inbox should always agree — if the log
says `sent`, the message is in there.

---

## 7. Environment variables

Nothing new for the frontend. The backend needs these; they are already in
`.env.example`:

| Variable | Purpose |
|----------|---------|
| `CORE_DATABASE_URL` | Where profiles, consent, care stage and the notification log live |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM` | Sending notifications to people with no app |
| `ENCRYPTION_KEY` | Encrypts phone numbers, dates of birth and notification destinations |

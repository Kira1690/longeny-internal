# User API Reference

All requests go through the Gateway at `http://localhost:4001`.

User endpoints are under `/api/v1/users/`. All require `Authorization: Bearer <accessToken>` unless noted.

---

## Response envelope

Every response uses this shape:

```json
{
  "success": true | false,
  "data": { ... },
  "error": { "code": "ERROR_CODE", "message": "Human readable" },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

`data` present on success. `error` present on failure. `meta.timestamp` always present.

---

## Profile

### GET /api/v1/users/me

Fetch the authenticated user's profile.

**Auth required:** Yes

**Success — 200 OK:**

```json
{
  "success": true,
  "data": {
    "id": "85588813-2a28-47a9-bcc6-763e25de1542",
    "auth_id": "a0cbc300-d3b9-4cc5-be4d-1585622cd989",
    "email": "alice@example.com",
    "first_name": "Alice",
    "last_name": "Tester",
    "avatar_url": null,
    "gender": null,
    "timezone": "America/New_York",
    "status": "active",
    "created_at": "2026-04-16T07:01:01.166Z",
    "updated_at": "2026-04-16T07:38:30.674Z"
  },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 401 | `UNAUTHORIZED` | Missing or invalid token |
| 404 | `NOT_FOUND` | Profile not yet created (registration event not processed) |

**curl:**

```bash
curl http://localhost:4001/api/v1/users/me \
  -H "Authorization: Bearer <accessToken>"
```

---

### PUT /api/v1/users/me

Update the authenticated user's profile fields.

**Auth required:** Yes

**Request body** (all fields optional):

```json
{
  "firstName": "Alice",
  "lastName": "Tester",
  "timezone": "Asia/Kolkata",
  "gender": "female",
  "phone": "+91-9876543210",
  "dateOfBirth": "1995-06-15",
  "language": "en"
}
```

Valid `gender` values: `male`, `female`, `non_binary`, `prefer_not_to_say`.

`phone` and `dateOfBirth` are encrypted at rest (AES-256). `email` is read-only — cannot be changed here.

**Success — 200 OK:**

```json
{
  "success": true,
  "data": { "message": "Profile updated" },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 400 | `VALIDATION_ERROR` | Invalid field value |
| 401 | `UNAUTHORIZED` | Missing or invalid token |

**curl:**

```bash
curl -X PUT http://localhost:4001/api/v1/users/me \
  -H "Authorization: Bearer <accessToken>" \
  -H "Content-Type: application/json" \
  -d '{"firstName":"Alice","lastName":"Tester","timezone":"Asia/Kolkata"}'
```

---

### DELETE /api/v1/users/me

Soft-delete the account. Sets status to `deactivated` and flags the record for GDPR retention. Data is not immediately erased — use the GDPR erasure endpoint for full deletion.

**Auth required:** Yes

**Request body:** none

**Success — 200 OK:**

```json
{
  "success": true,
  "data": { "message": "Account deactivated" },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

---

### POST /api/v1/users/me/avatar

Get a presigned S3 URL to upload a profile photo. Upload directly to S3 using the returned URL, then the `avatarUrl` field on the profile updates automatically.

**Auth required:** Yes

**Request body:** none

**Success — 200 OK:**

```json
{
  "success": true,
  "data": {
    "uploadUrl": "https://s3.amazonaws.com/bucket/avatars/...",
    "avatarUrl": "https://cdn.longeny.com/avatars/..."
  },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

---

## Health Profile

### GET /api/v1/users/me/health-profile

**Auth required:** Yes

**Success — 200 OK:**

```json
{
  "success": true,
  "data": {
    "id": "...",
    "user_id": "85588813-...",
    "height_cm": null,
    "weight_kg": null,
    "blood_type": null,
    "notes": null,
    "last_checkup_date": null,
    "consent_health_sharing": false,
    "consent_ai_analysis": false,
    "created_at": "2026-04-16T07:01:01.166Z",
    "updated_at": "2026-04-16T07:01:01.166Z"
  },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

**curl:**

```bash
curl http://localhost:4001/api/v1/users/me/health-profile \
  -H "Authorization: Bearer <accessToken>"
```

---

### PUT /api/v1/users/me/health-profile

**Auth required:** Yes

**Request body** (all optional):

```json
{
  "heightCm": 170,
  "weightKg": 65.5,
  "bloodType": "O+",
  "notes": "Lactose intolerant",
  "lastCheckupDate": "2026-01-15",
  "consentHealthSharing": true,
  "consentAiAnalysis": false
}
```

**Success — 200 OK:**

```json
{
  "success": true,
  "data": { "message": "Health profile updated" },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

---

## Preferences

### GET /api/v1/users/me/preferences

**Auth required:** Yes

**Success — 200 OK:**

```json
{
  "success": true,
  "data": {
    "id": "...",
    "user_id": "85588813-...",
    "conditions": [],
    "preferred_provider_type": null,
    "preferred_session_format": null,
    "max_budget": null,
    "language": "en",
    "location_radius_km": null,
    "notifications_email": true,
    "notifications_push": true,
    "notifications_sms": false
  },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

**curl:**

```bash
curl http://localhost:4001/api/v1/users/me/preferences \
  -H "Authorization: Bearer <accessToken>"
```

---

### PUT /api/v1/users/me/preferences

**Auth required:** Yes

**Request body** (all optional):

```json
{
  "conditions": ["diabetes", "hypertension"],
  "preferredProviderType": "nutritionist",
  "preferredSessionFormat": "online",
  "maxBudget": 5000,
  "language": "en",
  "locationRadiusKm": 25,
  "notificationsEmail": true,
  "notificationsPush": true,
  "notificationsSms": false
}
```

Valid `preferredSessionFormat` values: `online`, `in_person`, `both`.

**Success — 200 OK:**

```json
{
  "success": true,
  "data": { "message": "Preferences updated" },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

---

## Onboarding

New users go through a 5-step onboarding flow. Steps must be completed in order. State persists — user can resume from last completed step.

**Steps:** `1` profile_complete → `2` goals_set → `3` preferences_set → `4` location_added → `5` completed

### GET /api/v1/users/me/onboarding

**Auth required:** Yes

**Success — 200 OK:**

```json
{
  "success": true,
  "data": {
    "id": "ae7d13b4-...",
    "user_id": "85588813-...",
    "current_step": 2,
    "total_steps": 5,
    "completed_steps": [1],
    "step_data": {
      "1": { "firstName": "Alice", "lastName": "Tester" }
    },
    "completed_at": null
  },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

**curl:**

```bash
curl http://localhost:4001/api/v1/users/me/onboarding \
  -H "Authorization: Bearer <accessToken>"
```

---

### POST /api/v1/users/me/onboarding

Submit data for a step and advance onboarding state.

**Auth required:** Yes

**Request body:**

```json
{
  "step": 1,
  "data": {
    "firstName": "Alice",
    "lastName": "Tester"
  }
}
```

Step data shape per step:

| Step | Required data fields |
|------|---------------------|
| 1 (profile_complete) | `firstName`, `lastName` |
| 2 (goals_set) | `goals` (array of goal strings) |
| 3 (preferences_set) | `conditions`, `preferredSessionFormat` |
| 4 (location_added) | `city`, `country`, `locationRadiusKm` |

**Success — 200 OK:**

```json
{
  "success": true,
  "data": { "message": "Onboarding step saved", "nextStep": 2 },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

---

### POST /api/v1/users/me/onboarding/complete

Mark onboarding as complete. Can be called after step 4 or to skip remaining steps.

**Auth required:** Yes

**Request body:** none

**Success — 200 OK:**

```json
{
  "success": true,
  "data": { "message": "Onboarding completed" },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

---

## GDPR

### GET /api/v1/users/me/consents

Read-only view of consent flags from the user profile side. For full consent management (grant/revoke), use `/api/v1/auth/consents` — see Auth API doc.

**Auth required:** Yes

**Success — 200 OK:**

```json
{
  "success": true,
  "data": {
    "consent_health_sharing": false,
    "consent_ai_analysis": false
  },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

---

### GET /api/v1/users/me/data-export

Request a DSAR (Data Subject Access Request) export. Returns a download URL once processed.

**Auth required:** Yes

**Success — 200 OK:**

```json
{
  "success": true,
  "data": {
    "requestId": "...",
    "status": "pending",
    "estimatedCompletionTime": "2026-04-16T08:00:00.000Z"
  },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

---

### POST /api/v1/users/me/data-export/portable

Get a portable export (JSON or CSV) of all user data immediately.

**Auth required:** Yes

**Request body:**

```json
{
  "format": "json"
}
```

Valid `format` values: `json`, `csv`.

---

### DELETE /api/v1/users/me/gdpr-erase

Request full GDPR erasure. Queues irreversible deletion of all personal data. Status can be checked and cancelled before processing starts.

**Auth required:** Yes

**Request body:** none

**Success — 200 OK:**

```json
{
  "success": true,
  "data": {
    "requestId": "...",
    "status": "pending",
    "scheduledFor": "2026-04-23T07:00:00.000Z"
  },
  "meta": { "timestamp": "2026-04-16T07:00:00.000Z" }
}
```

---

### GET /api/v1/users/me/gdpr-erase

Check status of a pending erasure request.

---

### POST /api/v1/users/me/gdpr-erase/cancel

Cancel a pending erasure request before it is processed.

---

## Admin-only

### GET /api/v1/users/:id

Fetch any user profile by UUID. Requires `admin` role.

**Auth required:** Yes (`admin` role)

**Path param:** `id` — user UUID

**curl:**

```bash
curl http://localhost:4001/api/v1/users/85588813-2a28-47a9-bcc6-763e25de1542 \
  -H "Authorization: Bearer <adminAccessToken>"
```

---

### GET /api/v1/users/

List all users with optional filters. Requires `admin` role.

**Auth required:** Yes (`admin` role)

**Query params:** `page`, `limit`, `status`, `search`

**curl:**

```bash
curl "http://localhost:4001/api/v1/users/?page=1&limit=20" \
  -H "Authorization: Bearer <adminAccessToken>"
```

# Auth API Reference

All requests go through the Gateway at `http://localhost:4001`.

Auth endpoints are under `/api/v1/auth/`.

---

## Token Lifetimes

| Token | Lifetime | Storage |
|-------|----------|---------|
| Access token (JWT) | 15 minutes | Memory / httpOnly cookie |
| Refresh token (opaque hex) | 7 days | httpOnly cookie (recommended) |

Access tokens are JWTs signed with `JWT_ACCESS_SECRET`. Refresh tokens are 64-byte random hex strings stored as SHA-256 hashes in the `sessions` table.

---

## Rate Limiting

| Scope | Limit |
|-------|-------|
| Login endpoint | 5 requests per 15 minutes per IP |
| Global (gateway) | 100 requests per 60 seconds per IP |

Exceeds → `429 Too Many Requests`.

---

## Validation Rules (from Zod schemas)

**Email:** valid RFC email address, lowercased and trimmed.

**Password:** minimum 8 characters, maximum 128, must contain at least one uppercase letter, one lowercase letter, one digit, and one special character (non-alphanumeric).

**Names (firstName, lastName):** 1–100 characters, trimmed.

**Consent types (enum):** `terms_of_service`, `privacy_policy`, `health_data_processing`, `ai_profiling`, `data_sharing_providers`, `marketing_email`, `marketing_sms`.

---

## Public Endpoints (no auth required)

### POST /api/v1/auth/register

Register a new user account.

**Auth required:** No

**Request body:**

```json
{
  "email": "alice@example.com",          // string — valid email
  "password": "TestPass1!",              // string — see password rules above
  "firstName": "Alice",                  // string — 1–100 chars
  "lastName": "Tester"                   // string — 1–100 chars
}
```

**Success — 201 Created:**

```json
{
  "success": true,
  "data": {
    "user": {
      "id": "b3e5f2a1-1234-4abc-8def-000000000001",
      "email": "alice@example.com",
      "status": "pending_verification",
      "emailVerified": false,
      "firstName": "Alice",
      "lastName": "Tester"
    },
    "accessToken": "eyJhbGciOiJIUzI1NiJ9...",
    "refreshToken": "a1b2c3d4e5f6...",
    "expiresIn": 900
  },
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

Note: `expiresIn` is in seconds (900 = 15 minutes). Users start in `pending_verification` status but can log in immediately. Email verification is sent but not enforced.

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 400 | `VALIDATION_ERROR` | Missing or invalid field |
| 409 | `CONFLICT` | Email already registered |

**curl example:**

```bash
curl -X POST http://localhost:4001/api/v1/auth/register \
  -H "Content-Type: application/json" \
  -d '{"email":"alice@example.com","password":"TestPass1!","firstName":"Alice","lastName":"Tester"}'
```

---

### POST /api/v1/auth/login

**Rate limited: 5 requests per 15 minutes per IP.**

**Auth required:** No

**Request body:**

```json
{
  "email": "alice@example.com",
  "password": "TestPass1!"
}
```

**Success — 200 OK:**

```json
{
  "success": true,
  "data": {
    "user": {
      "id": "b3e5f2a1-1234-4abc-8def-000000000001",
      "email": "alice@example.com",
      "status": "pending_verification",
      "emailVerified": false,
      "role": "user"
    },
    "accessToken": "eyJhbGciOiJIUzI1NiJ9...",
    "refreshToken": "a1b2c3d4e5f6...",
    "expiresIn": 900
  },
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 400 | `VALIDATION_ERROR` | Missing field |
| 401 | `UNAUTHORIZED` | Wrong password or email not found |
| 423 | `ACCOUNT_LOCKED` | 5+ failed attempts — locked for 15 minutes |
| 429 | `RATE_LIMITED` | Too many login attempts |

Account lockout: after 5 consecutive failed attempts, account locks for 15 minutes. A successful login resets the counter.

**curl example:**

```bash
curl -X POST http://localhost:4001/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"alice@example.com","password":"TestPass1!"}'
```

---

### POST /api/v1/auth/refresh

Rotate the refresh token. Returns a new access token and a new refresh token. The old refresh token is immediately invalidated (reuse detection: using it again returns 401).

**Auth required:** No

**Request body:**

```json
{
  "refreshToken": "a1b2c3d4e5f6..."
}
```

**Success — 200 OK:**

```json
{
  "success": true,
  "data": {
    "accessToken": "eyJhbGciOiJIUzI1NiJ9...",
    "refreshToken": "f6e5d4c3b2a1...",
    "expiresIn": 900
  },
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 400 | `VALIDATION_ERROR` | Missing refreshToken |
| 401 | `UNAUTHORIZED` | Invalid, expired, or already-used refresh token |

**curl example:**

```bash
curl -X POST http://localhost:4001/api/v1/auth/refresh \
  -H "Content-Type: application/json" \
  -d '{"refreshToken":"<your-refresh-token>"}'
```

---

### POST /api/v1/auth/logout

Blacklists the current access token in Redis. The token cannot be used after this.

**Auth required:** No (reads Bearer token from header if present — safe to call without auth)

**Request body:** none required

**Success — 200 OK:**

```json
{
  "success": true,
  "data": { "message": "Logged out successfully" },
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

**curl example:**

```bash
curl -X POST http://localhost:4001/api/v1/auth/logout \
  -H "Authorization: Bearer <accessToken>"
```

---

### POST /api/v1/auth/verify-token

Verify an access token and return its decoded payload. Useful for server-side validation.

**Auth required:** No

**Request body:**

```json
{
  "token": "eyJhbGciOiJIUzI1NiJ9..."
}
```

**Success — 200 OK:**

```json
{
  "success": true,
  "data": {
    "valid": true,
    "payload": {
      "sub": "b3e5f2a1-1234-4abc-8def-000000000001",
      "email": "alice@example.com",
      "role": "user",
      "permissions": ["auth:read", "auth:write"],
      "iat": 1712822400,
      "exp": 1712823300
    }
  },
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 401 | `UNAUTHORIZED` | Token is invalid or expired |

**curl example:**

```bash
curl -X POST http://localhost:4001/api/v1/auth/verify-token \
  -H "Content-Type: application/json" \
  -d '{"token":"<access-token>"}'
```

---

### POST /api/v1/auth/forgot-password

Trigger a password reset email. Always returns 200 regardless of whether the email exists (prevents user enumeration).

**Auth required:** No

**Request body:**

```json
{
  "email": "alice@example.com"
}
```

**Success — 200 OK:**

```json
{
  "success": true,
  "data": { "message": "If the email exists, a reset link has been sent" },
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

**curl example:**

```bash
curl -X POST http://localhost:4001/api/v1/auth/forgot-password \
  -H "Content-Type: application/json" \
  -d '{"email":"alice@example.com"}'
```

---

### POST /api/v1/auth/reset-password

Complete a password reset using the token from the email link.

**Auth required:** No

**Request body:**

```json
{
  "token": "<token-from-email>",
  "password": "NewPass2@"
}
```

**Success — 200 OK:**

```json
{
  "success": true,
  "data": { "message": "Password has been reset successfully" },
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 400 | `BAD_REQUEST` | Token expired or already used |
| 400 | `VALIDATION_ERROR` | Password doesn't meet requirements |

**curl example:**

```bash
curl -X POST http://localhost:4001/api/v1/auth/reset-password \
  -H "Content-Type: application/json" \
  -d '{"token":"<reset-token>","password":"NewPass2@"}'
```

---

### POST /api/v1/auth/verify-email

Verify email address using the token sent during registration.

**Auth required:** No

**Request body:**

```json
{
  "token": "<token-from-email>"
}
```

**Success — 200 OK:**

```json
{
  "success": true,
  "data": { "message": "Email verified successfully" },
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

---

### POST /api/v1/auth/google (or POST /api/v1/auth/oauth/google)

Authenticate with a Google OAuth token. Both paths are equivalent.

**Auth required:** No

**Request body:** Google OAuth credential/token (passed as-is to the OAuth service)

**Success — 200 OK (existing user) or 201 Created (new user):**

```json
{
  "success": true,
  "data": {
    "user": { ... },
    "accessToken": "...",
    "refreshToken": "...",
    "expiresIn": 900,
    "isNewUser": false
  },
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

---

## Authenticated Endpoints

All endpoints below require `Authorization: Bearer <accessToken>` header.

A `401 TOKEN_REVOKED` is returned if the token has been blacklisted (post-logout).

---

### POST /api/v1/auth/logout-all

Revokes all active sessions for the current user in the database. Blacklists the current access token.

Tokens issued before the logout-all call are rejected at every service via a per-user Redis key (`user_invalidated_before:{userId}`). Any token with `iat` earlier than that timestamp is treated as revoked. The key TTL matches the access token lifetime (900s), so it auto-expires once no old tokens can be valid. This is enforced in the shared `requireAuth` middleware — all 6 services check it on every authenticated request.

**Auth required:** Yes

**Request body:** none

**Success — 200 OK:**

```json
{
  "success": true,
  "data": { "message": "All sessions revoked" },
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

**curl example:**

```bash
curl -X POST http://localhost:4001/api/v1/auth/logout-all \
  -H "Authorization: Bearer <accessToken>"
```

---

### POST /api/v1/auth/change-password

**Auth required:** Yes

**Request body:**

```json
{
  "currentPassword": "TestPass1!",
  "newPassword": "NewPass2@"
}
```

Note: the field is `currentPassword` (not `oldPassword`).

**Success — 200 OK:**

```json
{
  "success": true,
  "data": { "message": "Password changed successfully" },
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 400 | `VALIDATION_ERROR` | New password doesn't meet requirements |
| 401 | `UNAUTHORIZED` | Current password is wrong |

**curl example:**

```bash
curl -X POST http://localhost:4001/api/v1/auth/change-password \
  -H "Authorization: Bearer <accessToken>" \
  -H "Content-Type: application/json" \
  -d '{"currentPassword":"TestPass1!","newPassword":"NewPass2@"}'
```

---

### GET /api/v1/auth/sessions

List all active sessions for the current user.

**Auth required:** Yes

**Success — 200 OK:**

```json
{
  "success": true,
  "data": [
    {
      "id": "191f4450-1a28-4df9-82a3-9a98c7e52118",
      "ip_address": "127.0.0.1",
      "user_agent": "Mozilla/5.0 ...",
      "last_used_at": "2026-04-11T06:00:00.000Z",
      "created_at": "2026-04-11T05:45:00.000Z",
      "expires_at": "2026-04-18T05:45:00.000Z"
    }
  ],
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

**curl example:**

```bash
curl http://localhost:4001/api/v1/auth/sessions \
  -H "Authorization: Bearer <accessToken>"
```

---

### DELETE /api/v1/auth/sessions/:id

Revoke a specific session by its UUID.

**Auth required:** Yes (can only revoke sessions belonging to the authenticated user)

**Path param:** `id` — session UUID from the sessions list

**Success — 200 OK:**

```json
{
  "success": true,
  "data": { "message": "Session revoked" },
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 404 | `NOT_FOUND` | Session not found or belongs to another user |

**curl example:**

```bash
curl -X DELETE http://localhost:4001/api/v1/auth/sessions/191f4450-1a28-4df9-82a3-9a98c7e52118 \
  -H "Authorization: Bearer <accessToken>"
```

---

### GET /api/v1/auth/consents

List all consent records for the current user.

**Auth required:** Yes

**Success — 200 OK:**

```json
{
  "success": true,
  "data": [
    {
      "id": "c1d2e3f4-...",
      "credential_id": "b3e5f2a1-...",
      "consent_type": "data_sharing_providers",
      "granted": true,
      "version": "1.0",
      "ip_address": "127.0.0.1",
      "created_at": "2026-04-11T06:00:00.000Z",
      "revoked_at": null
    }
  ],
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

**curl example:**

```bash
curl http://localhost:4001/api/v1/auth/consents \
  -H "Authorization: Bearer <accessToken>"
```

---

### POST /api/v1/auth/consents

Grant a consent of a specific type.

**Auth required:** Yes

**Request body:**

```json
{
  "consentType": "data_sharing_providers",
  "granted": true,
  "version": "1.0"
}
```

Valid `consentType` values: `terms_of_service`, `privacy_policy`, `health_data_processing`, `ai_profiling`, `data_sharing_providers`, `marketing_email`, `marketing_sms`.

`version` defaults to `"1.0"` if omitted.

**Success — 201 Created:**

```json
{
  "success": true,
  "data": {
    "id": "c1d2e3f4-...",
    "credential_id": "b3e5f2a1-...",
    "consent_type": "data_sharing_providers",
    "granted": true,
    "version": "1.0",
    "ip_address": "127.0.0.1",
    "created_at": "2026-04-11T06:00:00.000Z",
    "revoked_at": null
  },
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 400 | `INVALID_CONSENT_TYPE` | Unknown consent type value |

**curl example:**

```bash
curl -X POST http://localhost:4001/api/v1/auth/consents \
  -H "Authorization: Bearer <accessToken>" \
  -H "Content-Type: application/json" \
  -d '{"consentType":"data_sharing_providers","granted":true,"version":"1.0"}'
```

---

### DELETE /api/v1/auth/consents/:type

Revoke a consent by type. Sets `granted = false` and records `revoked_at`.

**Auth required:** Yes

**Path param:** `type` — one of the valid consent type values (e.g. `data_sharing_providers`)

**Success — 200 OK:**

```json
{
  "success": true,
  "data": {
    "id": "c1d2e3f4-...",
    "consent_type": "data_sharing_providers",
    "granted": false,
    "revoked_at": "2026-04-11T06:10:00.000Z"
  },
  "meta": { "timestamp": "2026-04-11T06:00:00.000Z" }
}
```

**curl example:**

```bash
curl -X DELETE http://localhost:4001/api/v1/auth/consents/data_sharing_providers \
  -H "Authorization: Bearer <accessToken>"
```

---

## Admin Endpoints

### GET /api/v1/auth/audit-log

Requires `admin` role.

**Query params:** `page`, `limit`, `event_type`, `credential_id`, `start_date`, `end_date`

**Success — 200 OK:**

```json
{
  "success": true,
  "data": [ ... ],
  "meta": {
    "timestamp": "...",
    "pagination": { "page": 1, "limit": 50, "total": 200 }
  }
}
```

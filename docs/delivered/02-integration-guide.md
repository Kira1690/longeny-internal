# Frontend Integration Guide

## Complete Auth Flow

### 1. Register

```js
const res = await fetch('http://localhost:4001/api/v1/auth/register', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    email: 'alice@example.com',
    password: 'TestPass1!',
    firstName: 'Alice',
    lastName: 'Tester',
  }),
});
const { data } = await res.json();
// data.accessToken, data.refreshToken, data.user
```

After registration, the user receives an email verification link. Email verification is not enforced for login — users with `pending_verification` status can log in and use the API. Prompt users to verify their email separately.

### 2. Login

```js
const res = await fetch('http://localhost:4001/api/v1/auth/login', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: 'alice@example.com', password: 'TestPass1!' }),
});
const { data } = await res.json();
// data.accessToken, data.refreshToken, data.user.role
```

### 3. Use Access Token

Include the access token in the `Authorization` header for all protected requests:

```js
const res = await fetch('http://localhost:4001/api/v1/auth/sessions', {
  headers: { Authorization: `Bearer ${accessToken}` },
});
```

### 4. Refresh Tokens

Access tokens expire after 15 minutes. Call `/refresh` before making requests when the token is near expiry, or reactively on receiving a 401.

```js
const res = await fetch('http://localhost:4001/api/v1/auth/refresh', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ refreshToken: storedRefreshToken }),
});
const { data } = await res.json();
// Replace stored accessToken and refreshToken with data.accessToken and data.refreshToken
```

The old refresh token is immediately invalidated. Always store the new refresh token returned.

### 5. Logout

```js
await fetch('http://localhost:4001/api/v1/auth/logout', {
  method: 'POST',
  headers: { Authorization: `Bearer ${accessToken}` },
});
// Clear stored tokens
```

---

## Token Storage Recommendations

### httpOnly Cookie (recommended for web)

Store both tokens in `httpOnly`, `Secure`, `SameSite=Strict` cookies. The browser never exposes them to JavaScript, preventing XSS theft.

Tradeoff: requires the backend to set cookies (or a BFF layer), and CSRF protection must be in place.

### localStorage / sessionStorage

Storing tokens in localStorage is simple but exposes them to XSS attacks. Any script running on the page can read them.

Recommendation: if you must use localStorage, ensure a strict Content Security Policy and sanitize all user-generated content.

### In-memory (most secure for SPAs)

Store the access token in a JavaScript variable (module scope or React state). The refresh token is stored in an httpOnly cookie. On page refresh, use the cookie to silently re-authenticate.

---

## Auto-Refresh Interceptor Pattern

A fetch wrapper that automatically refreshes the token on 401 and retries the original request:

```js
let accessToken = null;
let refreshToken = null;  // or read from cookie

async function authFetch(url, options = {}) {
  // Attach current access token
  const headers = {
    'Content-Type': 'application/json',
    ...options.headers,
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
  };

  let res = await fetch(url, { ...options, headers });

  // If unauthorized, try to refresh
  if (res.status === 401 && refreshToken) {
    const refreshRes = await fetch('http://localhost:4001/api/v1/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });

    if (refreshRes.ok) {
      const { data } = await refreshRes.json();
      accessToken = data.accessToken;
      refreshToken = data.refreshToken;

      // Retry original request with new token
      res = await fetch(url, {
        ...options,
        headers: { ...headers, Authorization: `Bearer ${accessToken}` },
      });
    } else {
      // Refresh failed — user must log in again
      accessToken = null;
      refreshToken = null;
      window.location.href = '/login';
      return res;
    }
  }

  return res;
}
```

For production, use a queue to prevent multiple simultaneous refresh calls (race condition when several requests fire at the same time with an expired token).

---

## Error Handling Pattern

All API errors follow this shape:

```json
{
  "success": false,
  "error": {
    "code": "UNAUTHORIZED",
    "message": "Missing or invalid Authorization header"
  },
  "meta": { "timestamp": "..." }
}
```

Recommended handling:

```js
async function apiCall(url, options) {
  const res = await authFetch(url, options);
  const body = await res.json();

  if (!body.success) {
    const code = body.error?.code;

    switch (code) {
      case 'TOKEN_REVOKED':
      case 'UNAUTHORIZED':
        // Redirect to login
        break;
      case 'ACCOUNT_LOCKED':
        // Show lockout message with retry time
        break;
      case 'RATE_LIMITED':
        // Show "too many requests" message
        break;
      case 'VALIDATION_ERROR':
        // Show field-level validation errors
        break;
      case 'CONFLICT':
        // Email already in use
        break;
      default:
        // Generic error
    }

    throw new Error(body.error?.message ?? 'Request failed');
  }

  return body.data;
}
```

---

## Google OAuth Flow

Google OAuth is handled server-side via a POST to the auth service with the Google credential token. The typical web flow:

1. Load the Google Identity Services script and render the Sign In button.
2. On credential callback, receive the Google `credential` (ID token).
3. POST it to the auth service:

```js
google.accounts.id.initialize({
  client_id: 'YOUR_GOOGLE_CLIENT_ID',
  callback: async ({ credential }) => {
    const res = await fetch('http://localhost:4001/api/v1/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential }),
    });
    const { data } = await res.json();
    // data.accessToken, data.refreshToken, data.isNewUser
  },
});
```

Response includes `isNewUser: true` on first login (201 status), `false` on subsequent logins (200 status).

The Google callback URL (for redirect-based OAuth if used): `http://localhost:4001/api/v1/auth/google/callback`.

---

## RBAC — Roles and Permissions

### Roles

Every user has exactly one role. The default role assigned at registration is `user`.

| Role | Description |
|------|-------------|
| `user` | Standard platform user (can book, view content) |
| `provider` | Service provider (can list services, manage bookings) |
| `admin` | Platform administrator (full access, audit log) |

The role is embedded in the access token payload:

```js
// Decode without verification (client-side, for display only)
const payload = JSON.parse(atob(accessToken.split('.')[1]));
const role = payload.role;  // "user", "provider", or "admin"
```

For security-critical decisions, always verify server-side with `POST /api/v1/auth/verify-token`.

### Permissions

Permissions are strings like `auth:read`, `auth:write`, `bookings:create`. They are listed in the access token payload under `permissions`.

The gateway enforces role checks on admin routes. Service-level permission checks are done inside each microservice.

---

## Consent Management

Consents represent explicit user agreements to specific data processing activities.

### When to Prompt

Prompt users to grant the following at registration or first login:

| Consent Type | When | Required by |
|-------------|------|-------------|
| `terms_of_service` | Account creation | Legal |
| `privacy_policy` | Account creation | Legal |
| `health_data_processing` | First use of health features | GDPR |
| `ai_profiling` | Enabling AI recommendations | GDPR |
| `data_sharing_providers` | When booking a provider | GDPR |
| `marketing_email` | Newsletter signup | CAN-SPAM |
| `marketing_sms` | SMS notification opt-in | CAN-SPAM |

### Granting a Consent

```js
await authFetch('http://localhost:4001/api/v1/auth/consents', {
  method: 'POST',
  body: JSON.stringify({
    consentType: 'terms_of_service',
    granted: true,
    version: '1.0',
  }),
});
```

### Revoking a Consent

```js
await authFetch('http://localhost:4001/api/v1/auth/consents/marketing_email', {
  method: 'DELETE',
});
```

### Listing Consents

```js
const consents = await authFetch('http://localhost:4001/api/v1/auth/consents');
// Array of consent records with consent_type, granted (bool), revoked_at
```

Show users their current consent status in privacy settings. `granted: false` means revoked. Records are kept for audit purposes even after revocation.

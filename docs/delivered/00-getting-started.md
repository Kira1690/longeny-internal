# Getting Started — LONGENY Backend API

## What's Live (Week 4)

| Service | Port | Status |
|---------|------|--------|
| Gateway | 4001 | Live — aggregated Swagger + routing all traffic |
| Auth Service | 4002 | Live — all auth, RBAC, session, consent endpoints |
| User/Provider | 4003 | Live — users, providers, 12-section onboarding |
| Booking | 4004 | Week 5 — not yet |
| AI/Content | 4005 | Week 5 — not yet |
| Payment | 4006 | Week 5 — not yet |

**All frontend requests go through the Gateway on port 4001.**
Direct service ports are internal only.

---

## Prerequisites

- **Bun** >= 1.2 — [https://bun.sh](https://bun.sh)
- **Docker** (for PostgreSQL and Redis)
- PostgreSQL on `localhost:5434`
- Redis on `localhost:6380`

---

## Infrastructure Setup

```bash
docker compose up -d postgres redis
```

Run migrations:

```bash
# Auth DB
cd apps/auth-service && bun run db:migrate

# Core DB (users, providers, onboarding)
cd apps/user-provider-service && bun run db:migrate
```

Seed reference data (provider categories, specialties):

```bash
cd apps/user-provider-service && bun run db:seed
```

---

## Environment Variables

Create `.env` at the repo root:

```dotenv
NODE_ENV=development
LOG_LEVEL=info

# Ports
GATEWAY_PORT=4001
AUTH_SERVICE_PORT=4002
USER_PROVIDER_SERVICE_PORT=4003
BOOKING_SERVICE_PORT=4004
AI_CONTENT_SERVICE_PORT=4005
PAYMENT_SERVICE_PORT=4006

# Downstream service URLs (used by gateway)
AUTH_SERVICE_URL=http://localhost:4002
USER_PROVIDER_SERVICE_URL=http://localhost:4003
BOOKING_SERVICE_URL=http://localhost:4004
AI_CONTENT_SERVICE_URL=http://localhost:4005
PAYMENT_SERVICE_URL=http://localhost:4006

# JWT — generate secure random secrets for production
JWT_ACCESS_SECRET=<64-byte hex secret>
JWT_REFRESH_SECRET=<64-byte hex secret>
JWT_ACCESS_EXPIRY=15m
JWT_REFRESH_EXPIRY=7d

# Bcrypt
BCRYPT_SALT_ROUNDS=12

# Google OAuth
GOOGLE_CLIENT_ID=<your-google-client-id>
GOOGLE_CLIENT_SECRET=<your-google-client-secret>
GOOGLE_CALLBACK_URL=http://localhost:4001/api/v1/auth/google/callback

# Database URLs
AUTH_DATABASE_URL=postgresql://longeny:longeny_dev_password@localhost:5434/longeny_auth
CORE_DATABASE_URL=postgresql://longeny:longeny_dev_password@localhost:5434/longeny_core
BOOKING_DATABASE_URL=postgresql://longeny:longeny_dev_password@localhost:5434/longeny_bookings
AI_CONTENT_DATABASE_URL=postgresql://longeny:longeny_dev_password@localhost:5434/longeny_ai_content
PAYMENT_DATABASE_URL=postgresql://longeny:longeny_dev_password@localhost:5434/longeny_payments

# Redis
REDIS_HOST=localhost
REDIS_PORT=6380
REDIS_PASSWORD=

# Encryption
ENCRYPTION_KEY=<64-byte hex key>
HMAC_SECRET=<64-byte hex secret>
HMAC_TOLERANCE_SECONDS=30

# CORS
CORS_ORIGIN=http://localhost:5173,http://localhost:4001

# Rate limiting
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX_REQUESTS=100

# Email (MailHog for local dev)
SMTP_HOST=localhost
SMTP_PORT=1025
SMTP_FROM=noreply@longeny.com
SENDGRID_API_KEY=placeholder

# AWS / S3 (LocalStack for local dev)
AWS_REGION=ap-south-1
AWS_ACCESS_KEY_ID=test
AWS_SECRET_ACCESS_KEY=test
AWS_ENDPOINT_URL=http://localhost:4566
S3_UPLOADS_BUCKET=longeny-uploads
S3_DOCUMENTS_BUCKET=longeny-documents
```

Generate secrets:

```bash
openssl rand -hex 64
```

---

## Starting Services

```bash
set -a && source .env && set +a

# Auth service
bun run apps/auth-service/src/index.ts > /tmp/auth.log 2>&1 &

# User/Provider service
bun run apps/user-provider-service/src/index.ts > /tmp/user-provider.log 2>&1 &

# Gateway (start last)
bun run apps/gateway/src/index.ts > /tmp/gateway.log 2>&1 &
```

Verify all services are up:

```bash
curl http://localhost:4001/health
```

Expected when auth + user-provider are running:

```json
{
  "status": "degraded",
  "gateway": "healthy",
  "services": [
    { "name": "auth", "status": "healthy", "statusCode": 200 },
    { "name": "user-provider", "status": "healthy", "statusCode": 200 },
    { "name": "booking", "status": "unreachable" },
    { "name": "ai-content", "status": "unreachable" },
    { "name": "payment", "status": "unreachable" }
  ]
}
```

`"degraded"` is expected for Week 4 — booking/AI/payment are Week 5.

---

## Swagger UI

The Gateway exposes an aggregated Swagger UI combining all live services:

| URL | Description |
|-----|-------------|
| http://localhost:4001/docs | Aggregated Swagger (all services) |
| http://localhost:4001/docs/json | Raw OpenAPI JSON |
| http://localhost:4002/docs | Auth service only |
| http://localhost:4003/docs | User/Provider service only |

**To authenticate in Swagger:**
1. Call `POST /api/v1/auth/login`
2. Copy the `accessToken` from the response
3. Click **Authorize** (lock icon, top right)
4. Select **BearerAuth**, paste the token, click **Authorize**
5. All endpoints are now authenticated — no per-request setup needed

---

## Test Accounts

Pre-seeded accounts for local development:

| Role | Email | Password |
|------|-------|----------|
| Provider | `dr.demo@longeny.com` | `Demo@12345` |
| Admin | `admin@longeny.com` | `Admin@12345` |

Create additional accounts via `POST /api/v1/auth/register`.

To assign a role after registering:

```bash
psql postgresql://longeny:longeny_dev_password@localhost:5434/longeny_auth -c "
  INSERT INTO user_roles (credential_id, role_id)
  SELECT c.id, r.id FROM credentials c, roles r
  WHERE c.email='you@example.com' AND r.name='provider'
  ON CONFLICT DO NOTHING;
"
```

---

## Base URL and Auth Header

```
Base URL:       http://localhost:4001
All endpoints:  /api/v1/...
Auth header:    Authorization: Bearer <accessToken>
```

---

## Standard Response Envelope

```json
{
  "success": true,
  "data": { ... },
  "meta": { "timestamp": "2026-05-01T10:00:00.000Z" }
}
```

Error:

```json
{
  "success": false,
  "error": {
    "code": "UNAUTHORIZED",
    "message": "Missing or invalid Authorization header"
  },
  "meta": { "timestamp": "2026-05-01T10:00:00.000Z" }
}
```

---

## Common Error Codes

| HTTP | Code | When |
|------|------|------|
| 400 | `VALIDATION_ERROR` | Request body fails schema validation |
| 401 | `UNAUTHORIZED` | Missing/invalid/expired token |
| 401 | `TOKEN_REVOKED` | Token blacklisted after logout |
| 401 | `INVALID_CREDENTIALS` | Wrong email or password |
| 403 | `FORBIDDEN` | Insufficient role |
| 404 | `NOT_FOUND` | Resource not found |
| 409 | `CONFLICT` | Duplicate resource |
| 423 | `ACCOUNT_LOCKED` | Too many failed logins |
| 429 | `RATE_LIMITED` | Too many requests |
| 500 | `INTERNAL_ERROR` | Unexpected server error |

---

## Rate Limits

| Endpoint | Limit |
|----------|-------|
| Login | 5 attempts per 15 minutes per IP |
| All other endpoints | 100 requests per 60 seconds |

---

## Password Rules

- Minimum 8 characters
- At least one uppercase letter
- At least one lowercase letter
- At least one number
- At least one special character (`!@#$%^&*`)

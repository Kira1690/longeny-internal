# Infrastructure and Deployment — Week 1 to Week 4

Complete record of what is deployed, where it runs, and how it was set up. Covers all backend and infrastructure work from project start through Week 4.

---

## Production Server

| Property | Value |
|----------|-------|
| Provider | AWS EC2 |
| Instance type | t3.medium |
| Region | ap-south-1 (Mumbai) |
| OS | Ubuntu 24.04 LTS |
| Public IP | `13.126.33.146` |
| SSH user | `ubuntu` |
| Primary port | 4001 (Gateway, public) |

**Public entry point:** `http://13.126.33.146:4001`

**Swagger UI:** `http://13.126.33.146:4001/docs`

---

## Week 1 — Foundation

### What Was Built

Week 1 established the monorepo skeleton and the core Node.js runtime that all later services extend.

**Monorepo layout:**

```
BraveLabs/
├── apps/
│   ├── auth-service/          # Port 4002 — auth, sessions, RBAC
│   ├── user-provider-service/ # Port 4003 — users, providers, onboarding
│   ├── gateway/               # Port 4001 — API gateway, aggregated Swagger
│   ├── ai-content-service/    # Port 4005 — AI proxy (live Week 3)
│   ├── booking-service/       # Port 4004 — Week 5
│   └── payment-service/       # Port 4006 — Week 5
├── packages/
│   ├── config/                # Shared env validation (zod)
│   ├── types/                 # Shared TypeScript types and event names
│   └── errors/                # Shared error classes
├── docker-compose.yml
└── .env
```

**Runtime:**

- **Bun** >= 1.2 — package manager and runtime for all Node services
- **Elysia** — HTTP framework (all services)
- **Drizzle ORM** + `postgres-js` — database access
- **TypeBox** — request/response schema validation
- **Zod** — environment variable validation (`packages/config`)

**Local infrastructure (Docker Compose):**

```yaml
services:
  postgres:
    image: postgres:16-alpine
    port: 5434
    databases: longeny_auth, longeny_core, longeny_bookings, longeny_ai_content, longeny_payments

  redis:
    image: redis:7-alpine
    port: 6380
```

**Databases provisioned:**

| Database | Used by |
|----------|---------|
| `longeny_auth` | auth-service — credentials, roles, sessions, audit logs |
| `longeny_core` | user-provider-service — users, providers, onboarding |
| `longeny_bookings` | booking-service (Week 5) |
| `longeny_ai_content` | ai-content-service |
| `longeny_payments` | payment-service (Week 5) |

**Gateway routing (Week 1 skeleton):**

All traffic enters on port 4001. The gateway forwards `/api/v1/auth/*` to auth-service and `/api/v1/users/*`, `/api/v1/providers/*` to user-provider-service using HTTP proxy.

---

## Week 2 — Authentication, Security, and GDPR

### What Was Built (Backend)

#### Auth Service — Full Authentication Stack

- `POST /api/v1/auth/register` — email + password registration with argon2 hashing
- `POST /api/v1/auth/login` — returns access token (15 min JWT) + refresh token (7-day rotating)
- `POST /api/v1/auth/refresh` — refresh rotation with reuse detection → full session revocation on replay
- `POST /api/v1/auth/logout` — blacklists token in Redis
- `GET /api/v1/auth/google` — OAuth2 Google login
- `GET /api/v1/auth/google/callback` — OAuth2 callback, issues JWT on success

**Token format:**

```json
{
  "sub": "<credential_uuid>",
  "email": "user@example.com",
  "role": "user | provider | admin",
  "jti": "<unique token id>"
}
```

#### RBAC — 35 Permissions

- 35 granular permissions seeded in DB (not just admin/user binary)
- 3 roles: `user`, `provider`, `admin`
- Every endpoint has explicit permission guard
- Non-admin cannot access another user's data (403 enforced)

#### HMAC Inter-Service Signing

- HMAC-SHA256 signs every internal service-to-service call
- `X-Service-Signature` header on all internal requests
- Timing-safe comparison prevents side-channel attacks
- `HMAC_TOLERANCE_SECONDS=30` — replay window

#### Rate Limiting

- Redis-backed rate limiter
- Login: 5 attempts per 15 minutes per IP → `423 ACCOUNT_LOCKED` after threshold
- General: 100 requests per 60 seconds

#### PII Field Encryption

- **Algorithm:** AES-256-GCM (NIST-approved, same as banking)
- **Per-field encryption** — not full-disk, not per-table
- **Unique IV per row** — same plaintext produces different ciphertext each write
- **Auth tag** — detects tampering on decrypt
- **Key** in `ENCRYPTION_KEY` env var (64-byte hex), never in code

**Encrypted fields:** phone, date of birth, address, allergies, medical conditions, medications, emergency contact, session tokens

#### Immutable Audit Logs

- SHA-256 hash chain — each row hashes the previous row's hash
- Append-only — no UPDATE or DELETE permitted on audit table
- Tamper detection — breaking the chain is cryptographically detectable
- **Logged events:** login, logout, register, password change, consent grant/revoke, token refresh
- Admin-only read endpoint: `GET /api/v1/auth/audit-log`

#### GDPR Consent APIs

- 7 consent types: `terms_of_service`, `privacy_policy`, `health_data_processing`, `ai_profiling`, `provider_data_sharing`, `marketing_communications`, `analytics`
- Append-only `consent_records` table — both grant and revoke stored with full history
- Versioned (consent version 1.0)
- Withdrawal triggers immediate processing halt
- Consent middleware blocks health operations without valid grant

**GDPR article coverage:**

| Article | Requirement | Implementation |
|---------|-------------|----------------|
| Art. 5(1)(f) | Encryption | AES-256-GCM at rest + TLS in transit |
| Art. 7 | Consent | Append-only, versioned, grant + revoke history |
| Art. 15 | Right to access | `GET /users/me/data-export` |
| Art. 17 | Right to erasure | `DELETE /users/me/gdpr-erase` |
| Art. 25 | Privacy by design | Encryption at service layer, not disk |
| Art. 30 | Processing records | Immutable audit logs |
| Art. 32 | Pseudonymization | Hashed + encrypted PII |

#### User Service — Profile and Onboarding

- `GET/PUT/DELETE /api/v1/users/me` — own profile CRUD with soft-delete + GDPR retention flag
- 5-step onboarding state machine: `profile → goals → preferences → location → complete`
- State machine enforced — steps cannot be skipped
- Health profile: medical conditions, allergies, medications (all AES-256-GCM encrypted)
- Avatar upload via S3 presigned URL

#### Event-Driven Architecture

- Redis pub/sub between services
- `user.registered` event → auth-service publishes → user-provider-service auto-creates user profile
- Decoupled — no direct HTTP calls between services for cross-domain data

#### Provider Registration (Week 2)

- `POST /api/v1/providers/register` — initial registration
- Fields: specialties, qualifications, licence number, address, session formats
- 4-state verification flow: `pending_verification → documents_submitted → verified → active`
- State transitions enforced (cannot skip)
- Admin webhook on status change

---

## Week 3 — AI Layer (Backend)

### What Was Built (Backend — AI Content Service)

New service: `ai-content-service` on port 4005. Sits between gateway and the Python AI engine. Handles JWT auth, S3 uploads, Redis job tracking, and SSE streaming.

#### Patient Onboarding — Aria AI Agent

- `POST /ai/onboarding/start` — creates session, returns Aria's first intake question
- `POST /ai/onboarding/step` — patient submits answer, Aria responds via live SSE stream (tokens arrive in real time)
- `GET /ai/onboarding/session/:id` — returns final structured patient profile when session is complete

Aria collects: name, who appointment is for, age, symptoms, conditions, urgency level. Output feeds the provider-matching service.

#### Knowledge Base Upload Pipeline

- `POST /ai/kb/upload` — provider uploads PDF or text (max 50 MB), returns job ID in under 1 second
- S3 upload is immediate; processing is background (Python downloads → parses → chunks 800 chars → Titan V2 embeddings → ChromaDB)
- `GET /ai/kb/status/:jobId` — poll until `completed`

#### Patient RAG Query

- `POST /ai/patient/query` — embeds query via Titan V2, searches ChromaDB, feeds top matches to Nova Pro, returns grounded answer with citations
- Response includes: answer text, source file, excerpt, relevance score
- Emergency detection: queries matching emergency patterns return `emergency: true`
- Answers are grounded — model is constrained to KB content only

#### Security

- All AI endpoints require JWT — no token returns 401
- KB upload restricted to `provider` and `admin` roles
- Medical guardrail on every query: strips PII (email, phone, Aadhaar), blocks prompt injection, flags emergencies

---

## Week 3 — AWS Infrastructure (Milan)

### M1 — ChromaDB on EC2

- **Container:** `longeny-chroma` — Docker, `chromadb/chroma:latest`, `restart: unless-stopped`
- **Port:** `127.0.0.1:8001` — internal only, not exposed to public internet
- **Persistent volume:** `/home/ubuntu/chroma-data` → `/chroma/chroma` inside container
- **Memory limit:** 512 MB
- **Collections created on first write:** `knowledge_base`, `health_user_profiles`, `medical_conditions`

ChromaDB v2 API. Heartbeat endpoint verified responding. Local `./data/chroma` remains for local development; EC2 is the production target.

### M2 — S3 + KMS Encryption

- **Bucket:** `longeny-uploads` in `ap-south-1`
- **AWS account:** `730732747913`
- **KMS key alias:** `alias/longeny-kb-uploads`
- **KMS key ARN:** `arn:aws:kms:ap-south-1:730732747913:key/9e62c735-96d4-42b0-812e-068d7e76be80`
- **Encryption:** SSE-KMS — all new objects encrypted with the customer-managed key
- **Bucket Key enabled** — reduces KMS API call volume by ~99%
- Previous SSE-S3 (AES256) replaced with customer-managed SSE-KMS

Patient documents and knowledge base uploads land in the same bucket under separate key prefixes.

### M3 — Bedrock Full Model Suite

Region: `ap-south-1` (Mumbai). APAC inference profiles required (prefix `apac.` not `us.`).

**Active models and their inference profile IDs:**

| Model | Profile ID |
|-------|-----------|
| Amazon Nova Pro | `apac.amazon.nova-pro-v1:0` |
| Amazon Nova Lite | `apac.amazon.nova-lite-v1:0` |
| Amazon Nova Micro | `apac.amazon.nova-micro-v1:0` |
| Amazon Titan Embed Text V2 | `amazon.titan-embed-text-v2:0` (no profile needed) — 1024-dim |
| Claude 3.5 Sonnet v2 | `apac.anthropic.claude-3-5-sonnet-20241022-v2:0` |
| Claude 3.7 Sonnet | `apac.anthropic.claude-3-7-sonnet-20250219-v1:0` |
| Claude 3 Haiku | `apac.anthropic.claude-3-haiku-20240307-v1:0` |
| Claude Opus 4.6 | `global.anthropic.claude-opus-4-6-v1` |
| Claude Sonnet 4.6 | `global.anthropic.claude-sonnet-4-6` |
| Claude Haiku 4.5 | `global.anthropic.claude-haiku-4-5-20251001-v1:0` |
| Meta Llama 3 (8B + 70B) | Direct model IDs, no profile |
| Mistral (7B, Mixtral 8x7B, Large) | Direct model IDs, no profile |

**Claude 4.x note:** Use `global.` prefix inference profiles from `ap-south-1`. Request body format:

```json
{
  "anthropic_version": "bedrock-2023-05-31",
  "max_tokens": 1024,
  "messages": [{ "role": "user", "content": "..." }]
}
```

### M4 — Redis ElastiCache (Terraform Ready)

- **Terraform config:** `infrastructure/terraform/elasticache.tf`
- **Cluster spec:** `cache.t3.micro`, Redis 7.1, single node, private subnet
- **Security group:** `longeny-dev-redis-sg` — port 6379 accessible from ECS tasks only
- **Encryption:** at-rest + in-transit both enabled
- **Snapshot:** 1-day retention, 03:00–04:00 UTC window
- **Status:** Terraform `apply` pending ECS cluster provisioning (planned production phase)
- Dev Redis on EC2 (`localhost:6379`, Docker `longeny-redis`) remains active for staging

### M5 — Macie + CloudTrail PHI Guardrail

**CloudTrail trail:** `longeny-phi-audit`

- Multi-region, log file validation enabled
- Logs bucket: `longeny-cloudtrail-730732747913` in `ap-south-1`
- Data events: ALL read/write operations on `arn:aws:s3:::longeny-uploads/` tracked
- Management events: included
- Status: logging active

**Amazon Macie:**

- Status: `ENABLED`, publishing frequency 15 minutes
- Service role: `AWSServiceRoleForAmazonMacie`
- Classification job: `longeny-kb-phi-scan` — one-time scan, 100% sampling on `longeny-uploads` bucket
- PII/PHI detected in uploaded documents surfaces in Macie console

**Audit trail flow:** S3 PutObject on KB uploads → logged in CloudTrail → Macie scans for PHI → findings in AWS console.

---

## Week 4 — Physician Onboarding API (Backend)

### What Was Built (Backend)

Full 12-section physician onboarding form with admin verification workflow.

**New database tables:**

- `provider_onboarding` — 12 section jsonb columns + per-section status, overall onboarding status
- `provider_admin_checks` — 10-item admin verification checklist

**New enums:** `onboarding_status` (draft/submitted/under_review/approved/rejected), `section_status` (not_started/in_progress/completed)

#### Provider Onboarding Endpoints (6)

Auth: `provider` role required.

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/v1/providers/me/onboarding/init` | Create draft onboarding record (idempotent) |
| GET | `/api/v1/providers/me/onboarding` | Full onboarding state with all section data |
| GET | `/api/v1/providers/me/onboarding/progress` | 12/12 counter + per-section statuses |
| GET | `/api/v1/providers/me/onboarding/sections/:section` | Single section data |
| PUT | `/api/v1/providers/me/onboarding/sections/:section` | Save section (partial auto-save or full complete) |
| POST | `/api/v1/providers/me/onboarding/submit` | Submit for review (requires all 12 sections completed) |

**Section keys:** `basic_identity`, `professional_credentials`, `license_verification`, `practice_services`, `scheduling_setup`, `marketplace_profile`, `banking_commercial`, `platform_readiness`, `document_capability`, `compliance_consents`, `legal_declarations`, `trust_layer`

**Save behavior:**

- `mark_complete: false` — partial save, validates `.partial()` schema, sets status = `in_progress`
- `mark_complete: true` — full save, validates all required fields, sets status = `completed`

**Guards:**

- `PUT /sections/:section` returns `409 CONFLICT` if onboarding status is `submitted` or `approved`
- `POST /submit` returns `409 CONFLICT` if any section is not `completed`

**Consent section:** 15 consent keys all mandatory. Server stamps `granted_at` ISO timestamp on save.

**Legal declarations:** 6 declaration keys all mandatory. Server stamps `declared_at` ISO timestamp on save.

#### Admin Verification Endpoints (4)

Auth: `admin` role required.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/admin/onboarding/:providerId` | View provider's full onboarding |
| GET | `/api/v1/admin/onboarding/:providerId/checks` | 10-item verification checklist (auto-creates on first call) |
| PUT | `/api/v1/admin/onboarding/:providerId/checks` | Tick or untick a check item |
| PUT | `/api/v1/admin/onboarding/:providerId/status` | Approve or reject — approval sets provider status to `verified` |

**10 admin check keys:** `credential_verified`, `license_verified`, `identity_verified`, `banking_verified`, `profile_reviewed`, `fees_confirmed`, `availability_confirmed`, `documents_reviewed`, `compliance_confirmed`, `admin_activated`

#### Provider Status Flow

```
pending_verification
  → (onboarding submitted)  → submitted
  → (admin reviewing)       → under_review
  → (admin approves)        → verified
  → (admin rejects)         → rejected
```

#### Gateway — Aggregated Swagger UI

- `GET /docs` — Scalar UI merging Auth + User/Provider OpenAPI specs
- `GET /docs/json` — merged OpenAPI JSON (60-second cache)
- Path rewriting: adds `/api/v1/` prefix to all downstream paths
- Component schema prefixing: prevents name collisions between services
- `GATEWAY_PUBLIC_URL` env var: when set, used as primary server URL in the spec so Swagger "Try it out" works from any host

**Seed data added:**

- 6 marketplace categories
- 7 provider categories
- 10 medical specialties
- Demo provider: `dr.demo@longeny.com` with `provider` role

#### Provider Table Enrichment

Provider table extended with: `bio`, `specialties` (jsonb), `credentials` (jsonb)

---

## Week 4 — AWS Infrastructure (Milan)

### M-W5-1 — S3 Buckets + KMS for Onboarding Documents

Two new S3 buckets on the Longeny AWS account (`836533914754`, separate from the Week 3 global account `730732747913`):

| Bucket | Purpose |
|--------|---------|
| `longeny-uploads-836533914754` | Provider documents — govt ID, insurance, photos |
| `longeny-exports-836533914754` | Reports and generated files |

- **KMS key alias:** `alias/longeny-uploads-key` — customer-managed, symmetric
- **Encryption:** SSE-KMS on both buckets
- **Versioning:** enabled on uploads bucket
- **CORS:** configured on uploads bucket for presigned URL uploads from browser

Week 4 onboarding form uses string placeholder fields (`profile_photo_url`, `govt_id_proof_url`, etc.) — actual S3 presigned upload wired in Week 5.

### M-W5-2 — Bedrock Access (Longeny Account)

- Bedrock enabled in `ap-south-1` on account `836533914754`
- Models requested/enabled: Nova Pro, Titan Embed, Claude
- Separate from Week 3 Bedrock setup (which was on account `730732747913`)

### M-W5-3 — Secrets Manager

- AWS Secrets Manager configured in `ap-south-1` for the Longeny account (`836533914754`)
- Stores: DB credentials, JWT secrets, HMAC secrets, API keys
- Services pull secrets at runtime — no hardcoded credentials in `.env` files on EC2

### M-W5-4 — All Services as Systemd Units

All three Node services run as managed systemd services on EC2. They survive reboots and auto-restart on crash.

**Service files:**

| Service | Unit file | Port |
|---------|-----------|------|
| longeny-auth | `/etc/systemd/system/longeny-auth.service` | 4002 |
| longeny-user-provider | `/etc/systemd/system/longeny-user-provider.service` | 4003 |
| longeny-gateway | `/etc/systemd/system/longeny-gateway.service` | 4001 |

**Gateway unit configuration:**

```ini
[Unit]
Description=Longeny Gateway Service
After=network.target longeny-auth.service longeny-user-provider.service

[Service]
EnvironmentFile=/home/ubuntu/longeny/.env
ExecStart=/home/ubuntu/.bun/bin/bun run /home/ubuntu/longeny/apps/gateway/src/index.ts
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

**Common operations:**

```bash
# Check status
systemctl status longeny-gateway
systemctl status longeny-auth
systemctl status longeny-user-provider

# Restart a service
sudo systemctl restart longeny-gateway

# View logs
journalctl -u longeny-gateway -f
```

**Env file location on EC2:** `/home/ubuntu/longeny/.env`

### M-W5-5 — Postgres Backups to S3

- **Script:** `/opt/longeny/backups/pg-backup.sh`
- Dumps three databases: `longeny_auth`, `longeny_core`, `longeny_bookings`
- Uses `docker exec pg_dump` against the `longeny-postgres` container
- Each dump is gzipped and uploaded to S3:

```
s3://longeny-uploads-836533914754/backups/postgres/YYYY-MM-DD/<db>.sql.gz
```

- **Cron schedule:** daily at 2:00 AM UTC (`0 2 * * *` in root crontab)
- AWS credentials sourced from `/home/ubuntu/longeny/.env`

---

## Current EC2 State (End of Week 4)

| Component | Status | Detail |
|-----------|--------|--------|
| Postgres | Running | Docker `longeny-postgres`, port 5432 |
| Redis | Running | Docker `longeny-redis`, port 6379 |
| Auth service | Active (systemd) | Port 4002 |
| User-Provider service | Active (systemd) | Port 4003 |
| Gateway | Active (systemd) | Port 4001, public |
| ChromaDB | Running | Docker `longeny-chroma`, `127.0.0.1:8001` (internal) |
| S3 uploads bucket (global account) | Live | `longeny-uploads` — KB documents, KMS encrypted |
| S3 uploads bucket (Longeny account) | Live | `longeny-uploads-836533914754` — provider docs, KMS encrypted |
| S3 exports bucket (Longeny account) | Live | `longeny-exports-836533914754` — reports |
| Postgres backup cron | Live | Daily 2AM UTC → S3 |
| CloudTrail | Live | `longeny-phi-audit` — all S3 data events logged |
| Macie | Enabled | PHI scan active on `longeny-uploads` |
| Secrets Manager | Live | DB creds + JWT + HMAC in `ap-south-1` |

---

## AWS Accounts

| Account ID | Purpose |
|-----------|---------|
| `730732747913` | Global/shared — Week 3 ChromaDB, S3 KB bucket, Macie, CloudTrail |
| `836533914754` | Longeny-specific — Week 4 S3 buckets, Secrets Manager, Bedrock |

---

## Deployments — Step by Step

### Deploying a Service Update to EC2

1. Build and test locally — `bun run typecheck && bun run lint`
2. Copy changed files to EC2:

```bash
scp -i pemKey/longeny.pem apps/user-provider-service/src/services/onboarding.service.ts \
  ubuntu@13.126.33.146:/home/ubuntu/longeny/apps/user-provider-service/src/services/
```

3. Restart the systemd service:

```bash
ssh -i pemKey/longeny.pem ubuntu@13.126.33.146 \
  "sudo systemctl restart longeny-user-provider"
```

4. Verify it came back up:

```bash
curl http://13.126.33.146:4001/health
```

### Applying a Schema Migration

On EC2 after deploying new schema files:

```bash
ssh -i pemKey/longeny.pem ubuntu@13.126.33.146
cd /home/ubuntu/longeny/apps/user-provider-service
set -a && source /home/ubuntu/longeny/.env && set +a
/home/ubuntu/.bun/bin/bunx drizzle-kit push
```

### Checking Service Logs

```bash
# Last 50 lines
journalctl -u longeny-gateway -n 50

# Follow live
journalctl -u longeny-user-provider -f

# Since last boot
journalctl -u longeny-auth -b
```

---

## Test Credentials (EC2 — Week 4)

| Role | Email | Password |
|------|-------|----------|
| Provider | `dr.demo@longeny.com` | `Demo@12345` |
| Admin | `admin@longeny.com` | `Admin123!@#` |

---

## Environment Variables Reference (EC2 `.env`)

Key variables in `/home/ubuntu/longeny/.env`:

| Variable | Description |
|----------|-------------|
| `GATEWAY_PUBLIC_URL` | Set to `http://13.126.33.146:4001` — makes Swagger UI point to public IP |
| `CORE_DATABASE_URL` | Postgres connection string for `longeny_core` |
| `AUTH_DATABASE_URL` | Postgres connection string for `longeny_auth` |
| `JWT_ACCESS_SECRET` | 64-byte hex secret for access tokens |
| `JWT_REFRESH_SECRET` | 64-byte hex secret for refresh tokens |
| `HMAC_SECRET` | Inter-service signing key |
| `ENCRYPTION_KEY` | AES-256-GCM field encryption key |
| `AWS_ACCESS_KEY_ID` | Longeny account AWS key |
| `AWS_SECRET_ACCESS_KEY` | Longeny account AWS secret |
| `AWS_REGION` | `ap-south-1` |
| `S3_UPLOADS_BUCKET` | `longeny-uploads-836533914754` |
| `REDIS_HOST` | `localhost` |
| `REDIS_PORT` | `6379` |

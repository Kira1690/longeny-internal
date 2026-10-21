# M-W14-1 — Production readiness runbook (NO DEPLOY)

> ## NOT DEPLOYED, NOT INSTALLED, NOT EXECUTED
> This is a plan and a reference, written from the code and the earlier runbooks. **No production environment exists yet.** No server was
> reached, no AWS call was made, no unit was installed, no migration was run. Every command is for **Milan**, after the approvals in section 15
> (Vijay for clinical and legal settings, **the user** for any production action, SSH, spend).
>
> The dev-box deploy is already written up in [week-12-m-w12-1-dev-deploy-runbook.md](./week-12-m-w12-1-dev-deploy-runbook.md) (box facts, per-service steps,
> health table, suites, the three daily job timers in its section 11). **This document extends it and does not repeat it.** Where a topic is
> already there, the section here says "see M-W12-1 section N".
>
> Migrations, their order, pre-checks, seeds and verification SQL: [week-14-v-w14-4-migration-list.md](./week-14-v-w14-4-migration-list.md).
> GDPR mechanism: [docs/37](../../docs/37-gdpr-export-erase.md). Security residuals: [docs/38](../../docs/38-security-review.md) section 9 (G188).
> Performance and monitoring defaults: [docs/35](../../docs/35-performance.md).

Prepared 2026-10-21. `longeny-internal` is private and is never deployed; production runs the `BraveLabs/` tree at a commit the user names,
card by card (root `CLAUDE.md`).

---

## 1. Architecture, services and ports

```
Browser / app
   |  HTTPS (to be terminated at the load balancer: not yet configured)
   v
Gateway  --- /api/v1 --->  auth | user-provider | ai-content | booking* | payment*      (* absent by design on the dev box)
   |                          |        |             |
   |                          |        |             +--> AI agent (Python, bravelabs-agent, :8000, AI_AGENT_URL)
   v                          v        v
Redis (rate limits, token revocation, events)        Postgres (one database per service)       S3 (reports, uploads, exports)  KMS
                                                      AWS Bedrock (model) , AWS Textract (OCR)   SMTP (email)
```

| Component | Repo default port | Dev box port | Terraform draft port | Database | Notes |
|---|---|---|---|---|---|
| gateway | 3000 (`GATEWAY_PORT`) | 4001 | 4001 | none | the only process a browser talks to; `/health` aggregates downstreams (503 when one fails), `/health/live` is the process alone (M-W12-1 section 4.5) |
| auth-service | 3001 (`AUTH_SERVICE_PORT`) | 4002 | 4002 | auth | logins, tokens, RBAC; seeds roles and permissions |
| user-provider-service | 3002 (`USER_PROVIDER_SERVICE_PORT`) | 4003 | 4003 | core | profiles, consent, care team, plans, red flags, dashboards, admin console, **GDPR orchestrator**, the HMAC job routes |
| booking-service | 3003 (`BOOKING_SERVICE_PORT`) | not deployed | 4004 | booking | internal, descoped from the client (CARRY-FORWARD A4) |
| ai-content-service | 3004 (`AI_CONTENT_SERVICE_PORT`) | 3004 | 4006 | ai-content | reports, OCR, extraction, classification, narratives; Bedrock and Textract |
| payment-service | 3005 (`PAYMENT_SERVICE_PORT`) | not deployed | 4005 | payment | Stripe or Razorpay |
| AI agent (Python) | 8000 | 8000 (per project notes it runs on the dev box) | none | none | `AI_AGENT_URL`; outside this runbook |
| Redis 7 | 6379 | Docker, localhost | ElastiCache (draft) | | |
| Postgres 16 | 5432 | Docker, localhost | **no database resource in the draft** | | ai-content needs `vector` |

Three different port schemes exist (repo defaults 3000-3005, dev box 4001-4003 + 3004, Terraform 4001-4006). Production needs one;
every `*_SERVICE_URL` must match it (open question O3).

Only the gateway should be reachable from outside. All service-to-service calls are HMAC-signed (`X-Service-Name`, `X-Timestamp`, `X-Signature`);
`/internal/*` answers 404 through the gateway (docs/36).

**systemd units on the dev box** (names from `post-receive`): `longeny-auth`, `longeny-user-provider`, `longeny-ai-content`, `longeny-gateway`. They are
not in the repository (they exist only on the box); see open question O12.

---

## 2. Environment variables

Sources: `packages/config/src/env.ts` (shared and per-service schemas), `apps/user-provider-service/src/config/index.ts` (service-owned settings),
`packages/middleware/src/{trusted-proxy,security-headers,rate-limit-policy,cors}.ts`, `apps/payment-service/src/gdpr/gdpr.service.ts`.
**Names and rules only; values live in the server's untracked `.env` or a secrets manager, never in git.**

Key to the "Boot check" column: **refuses** = the service stops at start in `NODE_ENV` of production or staging if the rule is broken;
**none** = nothing checks it, a wrong value fails later or silently.

### 2.1 Shared by every service

| Variable | Default | Secret? | Production rule | Boot check |
|---|---|---|---|---|
| `NODE_ENV` | `development` | no | `production` (enum: development, staging, production, test) | the enum |
| `LOG_LEVEL` | `info` | no | `info` | enum |
| `HMAC_SECRET` | `dev-hmac-secret` (public) | **yes** | a real secret, **the same value in every service and in `/etc/longeny-internal-jobs.env`** | **refuses** the dev default |
| `ENCRYPTION_KEY` | `dev-encryption-key` (public) | **yes** | a real key; **losing or changing it makes encrypted columns (names, phone, health fields) unreadable** (export returns null for a value under a retired key) | **refuses** the dev default |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` | localhost, 6379, empty | password yes | the production Redis; set a password | none |
| `CORS_ORIGIN` | `http://localhost:5173` | no | the real frontend origin(s), comma list; `*` and `null` are rejected because credentials are enabled | rejects `*`; **does not** reject the localhost default |
| `TRUSTED_PROXY_CIDRS` | empty (trust nothing) | no | **the VPC range the load balancer and the gateway live in.** Empty behind an ALB makes every user share the balancer's address in the rate limits and the audit | none (a malformed entry stops the service) |
| `HSTS_MAX_AGE_SECONDS` | unset (header off) | no | `0` until HTTPS serves the real domain; then `300`, later `31536000` (docs/38 section 9) | none |
| `LIMITS_*` (`LIMITS_<NAME>_MAX`, `LIMITS_<NAME>_WINDOW_MS`, `LIMITS_WINDOW_MS`, `LIMITS_MULTIPLIER`) | unset | no | **leave ALL unset in production** (no multiplier; the e2e runner sets `LIMITS_MULTIPLIER=1000`, `scripts/run-e2e.sh`) | none |
| `JWT_ACCESS_SECRET` | none | **yes** | strong, not a dev value; **read from the environment by the shared auth middleware (`packages/middleware/src/auth.ts`) and the gateway, so every service that mounts it needs the same value as auth** | auth requires it; the others do not validate it at boot (a missing value answers 500 `JWT_ACCESS_SECRET is not configured`) |

### 2.2 auth-service

| Variable | Default | Secret? | Production rule | Boot check |
|---|---|---|---|---|
| `AUTH_SERVICE_PORT` | 3001 | no | per port scheme | |
| `AUTH_DATABASE_URL` | none | **yes** (credentials) | required | refuses when missing |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | none | **yes** | required, long random, **different from every value ever used in dev or shared in chat** | required, but a dev-looking value is accepted |
| `JWT_ACCESS_EXPIRY`, `JWT_REFRESH_EXPIRY` | `15m`, `7d` | no | keep (docs/README: 15 minutes, 7 days) | |
| `BCRYPT_SALT_ROUNDS` | 12 | no | 12 | |
| `LOGIN_RATE_LIMIT_MAX` | 5 per 15 minutes per IP | no | **5** (the e2e runner raises it; auth-rbac asserts the sixth login is refused) | |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL` | empty, empty, `http://localhost:3000/api/v1/auth/google/callback` | secret yes | only if Google login is on; callback must be the public gateway URL | none |
| `AUTH_SWAGGER_SERVERS` | unset | no | the public gateway URL if Swagger stays on | |
| `SEED_ADMIN_PASSWORD`, `SEED_SUPER_ADMIN_PASSWORD` | unset | yes | **ignored in production**: the seeder creates no default administrator when `NODE_ENV` is not development or test (`seed-guard.ts`, G180) | guard |

### 2.3 user-provider-service

| Variable | Default | Secret? | Production rule | Boot check |
|---|---|---|---|---|
| `USER_PROVIDER_SERVICE_PORT` | 3002 | no | | |
| `CORE_DATABASE_URL` | none | **yes** | required; the application role (not the migration role, not a superuser) | refuses when missing |
| `AUTH_SERVICE_URL`, `AI_CONTENT_SERVICE_URL`, `PAYMENT_SERVICE_URL` | localhost 3001, 3004, 3005 | no | the real internal addresses | none (a localhost default sends calls to nothing) |
| `BOOKING_SERVICE_URL` | none | no | **required** even when booking is absent (G30) | **refuses** |
| `S3_UPLOADS_BUCKET`, `S3_EXPORTS_BUCKET` | `longeny-uploads`, `longeny-exports` (LocalStack names) | no | the account's real buckets (section 7). **No script creates them** | none |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`, `SMTP_USER`, `SMTP_PASSWORD` | localhost, 1025, `noreply@longeny.com`, empty, empty | password yes | the real relay (section 8). Default would send to nothing | none |
| `KMS_KEY_ID` | empty | no | the key id for SSE-KMS of uploads (used when set, `onboarding.service.ts`) | none |
| `AWS_REGION` | `us-east-1` | no | **`ap-south-1`**. The S3 URLs built in `onboarding.service.ts` use it | none |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | `test`, `test` | **yes** | see warning below | none |
| `AWS_ENDPOINT_URL` | `http://localhost:4566` (LocalStack) | no | see warning below | none |
| `CHECKIN_REMINDER_AFTER_DAYS`, `CHECKIN_REMINDER_POLL_MS` | 2, 3,600,000 | no | keep (0 disables the in-process reminder job) | |
| `CONSENT_JURISDICTION` | `IN-DPDP` (threshold 18; the only other key is the PROPOSED `EU-GDPR`, 16; `consent-policy.ts`) | no | **Vijay confirms with counsel** (written onto every consent request row) | unknown key refused |
| `CONSENT_EXPIRY_DAYS`, `CONSENT_REMINDER_DAYS` | 14 (1 to 90), `3,10` (`consent-policy.ts`) | no | keep unless Vijay changes | |
| `CONSENT_LINK_BASE_URL` | `http://localhost:5173/consent` | no | the real frontend consent page; **a localhost default would email patients a dead link** | none |
| `CONSENT_AUTO_REQUEST` | `true` | no | `true` unless Vijay decides otherwise (`false`, `0`, `off` disable; existing profiles are never backfilled) | |
| `CONSENT_PUBLIC_RATE_MAX`, `CONSENT_RESEND_RATE_MAX` | 20, 5 per minute | no | keep | |
| `APP_LINK_BASE_URL` | `http://localhost:5173` | no | the real app address (the "open Longeny" link of the account-holder email) | none |
| `CLINICAL_RECORD_RETENTION_YEARS` | 10 (integer 1 to 50) | no | **Vijay sets it for the jurisdiction (G232).** The purge is irreversible | invalid value stops the service |

> **Warning (new finding, gap G239): the user-provider S3 clients cannot work in production with the defaults, and `M-W12-1` is wrong to say
> `AWS_ENDPOINT_URL` "must be unset".** Unset means the config default `http://localhost:4566`. `user.service.ts` (data export upload, about line 882) and
> `gdpr.service.ts` (`deleteExportFiles`, about line 573) build the S3 client with `endpoint: config.AWS_ENDPOINT_URL` and `forcePathStyle: true` on every
> call, and every S3 client in user-provider (including `onboarding.service.ts` presigned uploads and downloads) passes `config.AWS_ACCESS_KEY_ID/SECRET`
> explicitly, so an instance role is ignored (the exact defect `ai-content/src/config/aws.ts` documents for the dev box). Consequences if nothing is changed:
> the erasure of every account fails in `deleteExportFiles` (it only tolerates `NoSuchBucket`), leaves the request `processing`, and the account export link
> built from `AWS_ENDPOINT_URL` is not a signed URL. **Until Kira fixes the code, production needs `AWS_ENDPOINT_URL=https://s3.ap-south-1.amazonaws.com`,
> real static keys for a least-privilege IAM user, and an existing exports bucket.** That is the opposite of the secrets-manager goal of section 12, so the fix
> (use the default credential chain and region endpoint when not `development`, as ai-content does) belongs before go-live.

### 2.4 ai-content-service

| Variable | Default | Secret? | Production rule | Boot check |
|---|---|---|---|---|
| `AI_CONTENT_SERVICE_PORT` | 3004 | no | | |
| `AI_CONTENT_DATABASE_URL` | none | **yes** | required; `vector` extension present | refuses when missing |
| `AI_AGENT_URL` | `http://localhost:8000` | no | the agent's internal address | none |
| `USER_PROVIDER_SERVICE_URL`, `BOOKING_SERVICE_URL` | localhost 3002, 3003 | no | real internal addresses | none |
| `RRO_AI_PROVIDER` | `rules` | no | **`bedrock`** for the model, `rules` for the free deterministic baseline (advisory only, never moves a stage). A decision for the user: bedrock is paid and sends patient text to the model | enum |
| `BEDROCK_MODEL_ID_RRO`, `BEDROCK_MODEL_ID_EXTRACTION` | `global.anthropic.claude-sonnet-4-5-20250929-v1:0` | no | residency open: a `global.` profile may serve outside India (G8, docs/12). Vijay and the client decide | none |
| `BEDROCK_MODEL_ID_PRIMARY`, `BEDROCK_MODEL_ID_LIGHT`, `BEDROCK_EMBEDDING_MODEL_ID` | Llama 3.1 70B / 8B ids, `amazon.titan-embed-text-v2:0` | no | used by the older RAG surface; confirm what is still used | none |
| `AWS_BEDROCK_REGION` | `ap-south-1` | no | keep | |
| `AWS_ACCOUNT_ID` | the project account id (default in `env.ts`) | no | the project account; **checked by STS at boot whenever a paid provider is on, mismatch is fatal** | boot guard |
| `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL` | `us-east-1`, `test`, `test`, `http://localhost:4566` | keys yes | **leave the keys at the placeholder and use the instance/task role** (`explicitAwsCredentials()` hands over to the default chain). The endpoint is used only when `NODE_ENV=development`, so the default is harmless here. `install-alerting.sh` also adds a drop-in that points `AWS_SHARED_CREDENTIALS_FILE` and `AWS_CONFIG_FILE` at `/dev/null` so `~/.aws` is never read | |
| `S3_ENDPOINT_URL` | unset | no | **unset** (LocalStack override for tests) | |
| `S3_UPLOADS_BUCKET` | `longeny-uploads` | no | real bucket | none |
| `S3_DOCUMENTS_BUCKET` | `longeny-documents` (local) | no | the reports bucket (section 7) | **refuses** the local default |
| `REPORT_OCR_PROVIDER` | `fake` | no | **`textract`** (paid) or `disabled`; `fake` puts invented text on a real report | **refuses** `fake` |
| `TEXTRACT_REGION` | `ap-south-1` | no | keep (data stays in India) | |
| `REPORT_OCR_MAX_PAGES` | 30 | no | keep or lower: every page costs money | |
| `REPORT_READER_ENABLED`, `REPORT_READER_POLL_MS` | `true`, 5000 | no | `true`; set `false` for the first start on a database that already holds documents (migration list 5.5) | |

### 2.5 payment-service (only if deployed)

| Variable | Default | Secret? | Production rule | Boot check |
|---|---|---|---|---|
| `PAYMENT_SERVICE_PORT`, `PAYMENT_DATABASE_URL` | 3005, none | URL yes | | URL required |
| `USER_PROVIDER_SERVICE_URL` | localhost 3002 | no | real | none |
| `PAYMENT_GATEWAY` | `stripe` | no | `stripe` or `razorpay` | enum |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | empty | **yes** | the live keys of the chosen gateway only | none |
| `PAYMENT_RETENTION_YEARS` | 7 (integer 1 to 30) | no | **Vijay confirms the tax period (G216, G235)** | invalid value stops the service |

### 2.6 booking-service (only if deployed)

`BOOKING_SERVICE_PORT`, `BOOKING_DATABASE_URL` (required), `USER_PROVIDER_SERVICE_URL`, `GOOGLE_CALENDAR_CLIENT_ID` / `GOOGLE_CALENDAR_CLIENT_SECRET`
(secret), `SMTP_HOST` / `SMTP_PORT` / `SMTP_FROM`, `TWILIO_*` (declared, **no code reads them**, M-W12-2), `PUBLIC_URL` (read directly for the calendar
callback, `calendar.service.ts`).

### 2.7 gateway

`GATEWAY_PORT`, `GATEWAY_PUBLIC_URL`, the five `*_SERVICE_URL` (defaults localhost 3001 to 3005), `GATEWAY_ABSENT_SERVICES` (comma list of `booking`, `payment`;
an unknown name stops the gateway), `RATE_LIMIT_WINDOW_MS` (60000), `RATE_LIMIT_MAX_REQUESTS` (100), and the shared variables of 2.1.

### 2.8 Operator jobs (`/etc/longeny-internal-jobs.env`, mode 600, owner root)

`HMAC_SECRET` (same as the services), `USER_PROVIDER_SERVICE_URL`, optional `SCAN_SERVICE_NAME` (default `longeny-scheduler`), `SCAN_TIMEOUT_SEC`, `OUTCOMES_WEEKS`.
Alerting: `/etc/longeny-alerts.env` with `ALERT_TOPIC_ARN` and the `ALERT_*` thresholds (section 10).

### 2.9 What MUST differ from development (checklist)

| Item | Dev value | Production |
|---|---|---|
| `HMAC_SECRET`, `ENCRYPTION_KEY` | public defaults | generated, stored in the secrets manager, identical across services (HMAC) |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | shared in dev and in e2e | new values; rotate any that was ever pasted (docs/38 section 9) |
| Default administrator | `admin@` / `superadmin@` with a published password (dev, test only) | none seeded; first admin procedure (open, G180) |
| `TRUSTED_PROXY_CIDRS` | `127.0.0.1/32,::1/128` in the e2e runner | the VPC range |
| `HSTS_MAX_AGE_SECONDS` | unset | after TLS: 300, then 31536000 |
| `CORS_ORIGIN`, `CONSENT_LINK_BASE_URL`, `APP_LINK_BASE_URL`, `GOOGLE_CALLBACK_URL` | localhost | the real origins |
| `LIMITS_*`, `LOGIN_RATE_LIMIT_MAX` | raised by the e2e runner | unset / 5 |
| `REPORT_OCR_PROVIDER`, `RRO_AI_PROVIDER` | `fake`, `rules` | `textract`, `bedrock` (user decision, paid) |
| `S3_*` buckets, `KMS_KEY_ID`, `AWS_REGION` | LocalStack names, `us-east-1` | real buckets, KMS key, `ap-south-1` |
| `AWS_ENDPOINT_URL` | LocalStack | see the warning in 2.3 |
| `SMTP_*` | Mailpit on localhost | a real relay |
| `CONSENT_JURISDICTION`, `CLINICAL_RECORD_RETENTION_YEARS`, `PAYMENT_RETENTION_YEARS` | placeholders | Vijay's decisions (G232, G235) |

---

## 3. Databases

See the [migration list](./week-14-v-w14-4-migration-list.md): inventory (section 2), order (section 3), the data-affecting migrations (section 5), pre-checks
(section 6), backups (section 7), verification SQL (section 9), seeds (section 10). Production runs the migrations by hand, one service at a time
(`post-receive` is a dev mechanism and covers only two services).

**The application connects as a normal role, not a superuser.** Three things then need explicit action (the dev stack hides them because it runs as a superuser):

1. **GRANT EXECUTE on the erasure function (G212)**, once on the core database and once on the ai-content database, after the migrations and before the first erasure:

   ```sql
   GRANT EXECUTE ON FUNCTION gdpr_privileged_apply(text, text, text, text[], jsonb) TO <application role>;
   ```

   Verification (expect `t`, and `f` for public):

   ```sql
   SELECT has_function_privilege('<application role>', 'gdpr_privileged_apply(text,text,text,text[],jsonb)', 'EXECUTE');
   SELECT has_function_privilege('public', 'gdpr_privileged_apply(text,text,text,text[],jsonb)', 'EXECUTE');
   SELECT p.prosecdef, pg_get_userbyid(p.proowner) FROM pg_proc p WHERE p.proname = 'gdpr_privileged_apply';   -- t, longeny_gdpr_eraser
   SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname = 'longeny_gdpr_eraser';                         -- f
   ```

   Without the grant an erasure fails at the first append-only table with `permission denied`, the request stays `processing` with `last_error`, nothing is erased
   locally (docs/37 section 8).
2. **The append-only SQL files** (`enforce-append-only.sql` in user-provider and ai-content) after the migrations; three core triggers exist only there (migration list 5.3).
3. **`jit = off`** on the core database: by the migration if the role owns the database, else in the parameter group (`jit = 0` on RDS) (docs/35 3.1).

Backups and restore: section 11.

---

## 4. Redis

Used for: fixed-window rate limits (`ratelimit:*` keys, `rate-limit.ts`), access-token revocation (`user_invalidated_before:<credentialId>`, 15-minute life, deliberately kept by the
erasure, G213), the recommendation cache, and **service events over pub/sub** (`packages/events`: `redis.publish` / `subscribe` on one channel).
Pub/sub is not durable: an event published while a subscriber is down is lost, and two copies of a service on one Redis both receive it (the cause of G114). Handlers keep
`processed_events` tables for idempotency. Consequences for production: one Redis for all services; a password; persistence is not needed for correctness of rate limits but
a flush resets every window; running more than one task per service (the Terraform draft sets 2 in prod) multiplies event handling, so confirm the `processed_events` claim
per handler before scaling out (open question O9). The erasure also deletes `ratelimit:*:account:<id>` and `recommendations:<id>:*` (docs/37 section 4).

---

## 5. Gateway, load balancer, TLS

* TLS ends at the load balancer. The Terraform draft has an HTTP listener only (`alb.tf`; its own comment says "redirects to HTTPS in prod" but there is no HTTPS listener or certificate resource).
  Needed: ACM certificate, HTTPS listener, 80 to 443 redirect, then `HSTS_MAX_AGE_SECONDS` (Milan, G188).
* **`TRUSTED_PROXY_CIDRS` must be the VPC range** the balancer and the gateway live in. The gateway rewrites `X-Forwarded-For` and `X-Real-IP` to the resolved client (docs/38 section 4).
  If it stays empty, rate limits and the audit key on the balancer's address instead of the client's (G176).
* Health checks: `GET /health` on a service answers `"status":"healthy"` (`post-receive` greps it). On the **gateway**, `/health` answers 503 when any deployed downstream is unhealthy and
  `/health/live` is the process alone. The Terraform draft points every target group, the gateway included, at `/health`: with the ALB deregistering a target that returns 503 a downstream
  outage would take the gateway out as well. Use `/health/live` for the load balancer and `/health` for monitoring (O5).
* Security groups: only the balancer public; the gateway reachable from the balancer; service ports reachable only from the gateway and each other; SSH from Milan's address only (M-W12-1 A6, G188).
* Swagger UI (`/docs`) is served by the gateway; decide whether it is public in production (O10).
* Booking and payment: if not deployed set `GATEWAY_ABSENT_SERVICES=booking,payment` (gateway then reports `not_deployed`).

---

## 6. The four daily jobs (timers)

Nothing in a deploy installs a timer. Three exist as files and are **not installed on any box** (G73, G127, G145, G173 "BUILT, NOT INSTALLED"). The fourth does not exist as a file; its text is below as a **proposal for Milan**.

| # | Job | Route (user-provider, HMAC) | Time (Asia/Kolkata) | Timer unit | State |
|---|---|---|---|---|---|
| 1 | `reassessment-scan` | `POST /internal/reassessment-scan` | 02:00 | `longeny-reassessment-scan.timer` | file exists, not installed |
| 2 | `outcomes-compute` | `POST /internal/outcomes/compute` (last complete Monday to Sunday UTC week) | 02:30 | `longeny-outcomes-compute.timer` | file exists, not installed |
| 3 | `consent-scan` | `POST /internal/consent-scan` | 03:00 | `longeny-consent-scan.timer` | file exists, not installed |
| 4 | `gdpr-erasure-scan` | `POST /internal/gdpr/erasure-scan` (also deletes retained clinical records past `CLINICAL_RECORD_RETENTION_YEARS`) | **03:30 (proposed)** | `longeny-gdpr-erasure-scan.timer` | **proposal, G211 open** |

Jobs 1 to 3: install and test steps are in M-W12-1 section 11 (env file `/etc/longeny-internal-jobs.env`, `install -m 644`, `systemctl enable --now`, test each with `systemctl start`,
expected log lines, failure meanings). They share `infrastructure/ops/internal-job.sh`, which signs the request and exits non-zero on anything but 2xx. **Never send `asOf`** (the test clock).
Idempotent: a repeat or a catch-up run is harmless. Volumes: docs/35 section 4 (119 s for outcomes-compute at 14,000 profiles).

### 6.1 Job 4: GDPR erasure scan and retention purge (PROPOSAL, nothing below is installed or applied to the ops scripts)

Facts it rests on: the route exists and is HMAC-signed (`apps/user-provider-service/src/routes/gdpr.routes.ts`); body optional, never send `asOf` or `userId` in the daily job; answer
`{ as_of, evaluated, erased, failed }` plus `retention_purged` when no `userId` is given (`gdpr.service.ts` `scan`); idempotent; "alert on `failed > 0`; the same request is retried by the next run"
(docs/37 section 8). `internal-job.sh` treats any 2xx as success, so **a scan that answers 200 with `failed > 0` would show as a green unit**; the patch below makes the job exit non-zero in that case.

**(a) New unit pair** (copy to `/etc/systemd/system/`; `ExecStart` path is the dev box checkout, adjust if different). `systemd-analyze verify` on temporary copies of both is clean (systemd 255, 2026-10-21, nothing installed):

```ini
# longeny-gdpr-erasure-scan.service
[Unit]
Description=LONGENY daily GDPR erasure scan and clinical-record retention purge
After=network-online.target longeny-user-provider.service
Wants=network-online.target

[Service]
Type=oneshot
User=ubuntu
# Same file and variables as the other internal jobs; never in git.
EnvironmentFile=-/etc/longeny-internal-jobs.env
EnvironmentFile=-/etc/longeny-reassessment-scan.env
ExecStart=/home/ubuntu/longeny/infrastructure/ops/internal-job.sh gdpr-erasure-scan
# One request erases every account whose grace period ended, across five services and S3.
TimeoutStartSec=1800
```

```ini
# longeny-gdpr-erasure-scan.timer
[Unit]
Description=Run the LONGENY GDPR erasure scan daily at 03:30 IST

[Timer]
# systemd accepts a timezone suffix on OnCalendar (v235+; Ubuntu 24.04 has 255).
# Equivalent without the suffix: *-*-* 22:00:00 UTC (the previous UTC day).
OnCalendar=*-*-* 03:30:00 Asia/Kolkata
# A box that was off at 03:30 runs the scan once on boot instead of skipping the day.
Persistent=true
RandomizedDelaySec=300
AccuracySec=1min

[Install]
WantedBy=timers.target
```

**(b) Patch to `infrastructure/ops/internal-job.sh`** (a proposal; the script was NOT edited; `bash -n` is clean on a patched temporary copy). It adds the job name, a 900 s default client timeout
(an assumption: no measurement of an erasure scan at volume exists, G211), and the non-zero exit on `failed > 0`:

```diff
--- a/infrastructure/ops/internal-job.sh
+++ b/infrastructure/ops/internal-job.sh
@@ -5,6 +5,7 @@
 #   internal-job.sh reassessment-scan   POST /internal/reassessment-scan   daily 02:00 IST (docs/25)
 #   internal-job.sh outcomes-compute    POST /internal/outcomes/compute    daily 02:30 IST (docs/22, docs/30)
 #   internal-job.sh consent-scan        POST /internal/consent-scan        daily 03:00 IST (docs/32)
+#   internal-job.sh gdpr-erasure-scan   POST /internal/gdpr/erasure-scan   daily 03:30 IST (docs/37 section 8)
 #
 # One signing function for all three, the same way every other internal caller signs
@@ -43,7 +44,8 @@
   reassessment-scan) PATH_="/internal/reassessment-scan"; DEFAULT_TIMEOUT=300 ;;
   consent-scan)      PATH_="/internal/consent-scan";      DEFAULT_TIMEOUT=120 ;;
   outcomes-compute)  PATH_="/internal/outcomes/compute";  DEFAULT_TIMEOUT=900 ;;
-  *) echo "usage: internal-job.sh reassessment-scan|outcomes-compute|consent-scan" >&2; exit 2 ;;
+  gdpr-erasure-scan) PATH_="/internal/gdpr/erasure-scan"; DEFAULT_TIMEOUT=900 ;;
+  *) echo "usage: internal-job.sh reassessment-scan|outcomes-compute|consent-scan|gdpr-erasure-scan" >&2; exit 2 ;;
 esac
@@ -88,8 +90,13 @@
 if [[ "$JOB" != "outcomes-compute" ]]; then
-  post_signed '{}' && exit 0
-  exit 1
+  post_signed '{}' || exit 1
+  # The scan answers 200 even when some erasures failed (they are retried by the next run); the unit
+  # must still show as failed so alert-check pages. docs/37 section 8: alert on failed > 0.
+  if [[ "$JOB" == "gdpr-erasure-scan" ]] && grep -Eq '"failed":[1-9]' "$OUT"; then
+    log "FAILED: some erasure requests failed (gdpr_erasure_requests.last_error)"; exit 1
+  fi
+  exit 0
 fi
```

**(c) Monitoring needs no code change, only configuration.** `alert-check.sh` loops over `ALERT_JOB_TIMERS` (default `reassessment-scan outcomes-compute consent-scan`) and derives
`longeny-<job>.timer` / `.service` and the journal tag `longeny-<job>` from the name. Add the job to `/etc/longeny-alerts.env`:

```
ALERT_JOB_TIMERS="reassessment-scan outcomes-compute consent-scan gdpr-erasure-scan"
```

**(d) Install and test** (same pattern as M-W12-1 section 11): `install -m 644` the two units, `systemctl daemon-reload`, `systemctl enable --now longeny-gdpr-erasure-scan.timer`,
`systemctl list-timers 'longeny-*' --no-pager`, then `systemctl start longeny-gdpr-erasure-scan.service` and `journalctl -t longeny-gdpr-erasure-scan -n 20 --no-pager`. A good line is
`gdpr-erasure-scan: ok http=200 {"success":true,"data":{"as_of":...,"evaluated":N,"erased":N,"failed":0,"retention_purged":N}}`. `401` is a wrong `HMAC_SECRET` or clock skew over 30 s,
`could not reach` the wrong URL, `curl: (28)` the scan outran `SCAN_TIMEOUT_SEC`. Test with no real accounts due: `evaluated: 0` is the expected first answer.

Order of the four daily runs: 02:00, 02:30, 03:00, 03:30 IST, each independent. **The first `reassessment-scan` on a database with data is a flood by design** (docs/35 section 4, 6,813 queued in the synthetic volume): supervise it.

Retention caution: the purge inside this job deletes clinical records past `CLINICAL_RECORD_RETENTION_YEARS` irreversibly. Do not enable the timer before Vijay has set the period (G232).

---

## 7. S3, KMS

| Bucket | Used by | Variable | Status |
|---|---|---|---|
| Reports (`longeny-reports-<account>` in the dev account) | ai-content: patient lab reports, presigned PUT/GET | `S3_DOCUMENTS_BUCKET` | script `infrastructure/s3/reports-bucket.sh verify|apply <bucket> <cors-origins> [role]` (idempotent, read the README first): ap-south-1, public access blocked, ACLs off, SSE-KMS with bucket key, versioning (superseded versions kept 30 days), deny non-TLS, access logs to `longeny-access-logs-<account>`, abandoned multipart upload cleanup after 1 day, CORS from named origins, role grant on this bucket's objects only. **Retention of current reports not decided** (`CURRENT_EXPIRY_DAYS` empty, the period must match the consent text) |
| Uploads (`longeny-uploads` is the LocalStack name) | user-provider onboarding documents (presigned, `ServerSideEncryption: aws:kms`, key from `KMS_KEY_ID`); ai-content `S3_UPLOADS_BUCKET` | `S3_UPLOADS_BUCKET` | no script creates it in AWS (only `localstack-init.sh` for local); policy not written |
| Exports | user-provider data export (`gdpr-exports/<userId>/<requestId>.json`) and its purge at erasure | `S3_EXPORTS_BUCKET` | no script; **must exist, or erasure behaves as in the warning of 2.3**; note that nothing writes `gdpr-exports/` in the erasure path itself (G215) but the legacy export route does |
| Access logs | `longeny-access-logs-<account>` | | created by the reports script |

Role grants: the service role needs Put/Get/Delete on the reports bucket objects (script), and Textract's two synchronous read actions (`infrastructure/textract/role-policy.json`, resource `*` because Textract does not scope; pages go in the request body so Textract reads no bucket).
The dev role is `longeny-dev-bedrock`; production role names are not decided. AWS actions use the **project credentials** (`source internal-notes/aws/env.sh`), never the global `~/.aws`, which is a different account (root `CLAUDE.md`).

Bucket policy for exports and uploads (encryption, deny non-TLS, public access block, lifecycle for exports): to be written by Milan modelled on `reports-bucket.sh` (O6).

---

## 8. Email and SMS

* **SMTP**: user-provider sends the account-holder notifications, consent emails, check-in reminders and red-flag alerts to the lead (`mailer.service.ts`; `SMTP_*`). Dev uses Mailpit. Production needs a relay account (credentials, sender domain, SPF/DKIM) and a bounce story. With the localhost default every send fails visibly as `notification_log.status = 'failed'` (M-W12-1 A8). Decision: the user.
* **Consent wording**: every word of the verified-consent email and landing page is a draft marked `(PROPOSED)` in `apps/user-provider-service/src/config/consent-wording.ts` (G150, **VG-W13-1**). It must not go to a real person before the clinical owner has read it. `CONSENT_LINK_BASE_URL` plus a real relay would send drafts to real people: do not point them at real patients until Vijay has signed off.
* **SMS is not built.** `deliver()` returns `{ delivered: false, error: 'No SMS transport is configured' }` for every SMS target; those rows are recorded `failed`. Options are written up in [week-12-m-w12-2-sms-options.md](./week-12-m-w12-2-sms-options.md) (M-W12-2); no carrier is chosen. `TWILIO_*` exists in booking config and nothing reads it. Red flags and reminders go by email only; the framework's calls-and-SMS routing is outside the pilot unless Vijay says otherwise (sign-off sheet row 26).

---

## 9. Secrets management

Today: files on the box (`.env`, mode 600, owner `ubuntu`, untracked, survives deploys; `/etc/longeny-internal-jobs.env`, `/etc/longeny-alerts.env`). Target (docs/38 section 9, G188): a secrets manager for `JWT_*`, `HMAC_SECRET`, `ENCRYPTION_KEY`, database URLs, payment keys, SMTP password.
The Terraform draft passes no secrets to tasks (only `NODE_ENV`, `PORT`, `AWS_REGION`), so injection has to be designed (O4).

Inventory of secrets (names only): `HMAC_SECRET`, `ENCRYPTION_KEY`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `REDIS_PASSWORD`, five database URLs, `SMTP_PASSWORD`, `GOOGLE_CLIENT_SECRET`,
Stripe or Razorpay keys, `GOOGLE_CALENDAR_CLIENT_SECRET`, (user-provider) static AWS keys until G239 is fixed, the SSH key in `pemKey/`.

Rules: never in git or chat; `scripts/security-scan.sh [--history]` runs in CI and was clean at the V-W14-2 pass (G180); `.gitignore` lacks `.env.*`, `*.pem`, `*.tfstate*`, `*.tfplan` and `plan.tfplan` is tracked (G183, open).

### 9.1 Rotation

| Secret | Effect of rotating | Procedure notes |
|---|---|---|
| **Development credentials** that were shared or committed | | rotate all of them before production uses anything of the same family (docs/38 section 9). Not done |
| `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` | every issued token becomes invalid, every user logs in again | change in auth and in every service that verifies tokens at the same moment (the shared middleware reads `JWT_ACCESS_SECRET` from the environment) |
| `HMAC_SECRET` | internal calls and the three/four timers fail with 401 until all agree | change services, then `/etc/longeny-internal-jobs.env`; clock skew over 30 s also gives 401 |
| `ENCRYPTION_KEY` | **encrypted columns become unreadable** | do not rotate without a re-encryption plan; there is none in the repository (O7). Keep a sealed backup of the key |
| Database passwords | | rotate the application role; the migration role separately |
| SMTP / payment / OAuth | | provider consoles; webhooks secrets with the gateway |

---

## 10. Monitoring

`infrastructure/ops/alert-check.sh` runs every two minutes (`longeny-alert-check.timer`, `OnBootSec=2min`, `OnUnitActiveSec=2min`), looks back `ALERT_WINDOW_MIN` (10) minutes, and publishes to **one SNS topic**
(`ALERT_TOPIC_ARN`) when a condition starts firing, again after `ALERT_COOLDOWN_MIN` (30) minutes while it keeps firing, and when it clears. It reads counts, ages and error codes only, nothing patient-identifying.
Install: `sudo infrastructure/ops/install-alerting.sh <sns-topic-arn>` (also installs the ai-content drop-in that stops it reading `~/.aws`). `alert-check.sh --test` publishes one message; `--dry-run` prints what it would send.
**G11: the dev topic `longeny-dev-alerts` has no subscriber, so nobody is paged.** G173: the Week 10 to 13 checks are built and not installed on any box.

| Alert key | Fires when | Threshold (env, default) | Source |
|---|---|---|---|
| `model_errors` | model calls failing or timing out in the window | `ALERT_MODEL_ERRORS`=2 (or any timeout) | `ai_usage` |
| `textract_errors` | OCR failures in the window | same | `ai_usage` |
| `reports_failed` | reports that could not be read in the window | same | `documents.processing_status='failed'` |
| `hmac_rejected` | internal calls refused | `ALERT_HMAC`=5 | journal "HMAC rejected" |
| `audit_failed` | an audit row could not be written | 1 | journal "Audit sink write failed" / "Extraction audit write failed" |
| `metering_failed` | usage rows not written (spend unknown) | 1 | journal "usage metering write failed" |
| `service_down_<unit>` | `longeny-auth`, `-user-provider`, `-ai-content`, `-gateway` not active | | `systemctl is-active` |
| `service_down_gateway_health` | gateway `/health` on `localhost:4001` fails | | `curl` |
| `errors_5xx` | 10 or more `"status":5xx` lines in the window | `ALERT_5XX`=10 | journal |
| `job_timer_<job>` | timer missing, inactive, last run failed, or no `ok http=` line in `ALERT_JOB_MAX_AGE_H` (36) | `ALERT_JOB_TIMERS` | systemd + journal |
| `reassessments_growing` | pending reassessments grew 50 % and at least 50 over the 24 h sample | `ALERT_REASSESS_GROWTH_PCT`, `_MIN` | core DB |
| `outcomes_data_stale` | newest `profile_outcome.computed_at` older than 216 h (weekly rows, G169) | `ALERT_OUTCOMES_MAX_AGE_H`=216 | core DB |
| `consent_overdue` | verified-consent request still `pending` a day past its 14-day expiry | fixed | core DB |
| `red_flag_open_long` | a red flag open 7 days or more on an active profile | `ALERT_REDFLAG_DAYS`=7 | core DB |
| `alert_check_broken` | the metering database cannot be queried | | |

**What this monitoring cannot do in the Terraform/ECS design:** `alert-check.sh` reads the databases by `docker exec <container> psql -U longeny ...` (`ALERT_PG_CONTAINER`, default `longeny-postgres`), reads the journal with `journalctl -u longeny-*`, and checks `systemctl`. It works on the EC2 box. On
ECS Fargate or a managed database none of those exist; production monitoring there needs CloudWatch alarms and a database read path (the draft `cloudwatch.tf` creates log groups only) (O8, G243).
Other signals worth adding that no script covers: disk and memory of the box (4 GB is tight with four Bun services, Postgres and Redis, M-W12-1 A3), backup success, certificate expiry, the SNS subscription itself.
(G173's row says the outcomes age is 192 h; code and docs/35 say 216 h. The code value is what applies.)

---

## 11. Backup and restore

Nothing is scheduled today (the dev box has only the manual R0 dumps of M-W12-1 section 8). Needed for production, to be decided by Milan and the user:

| Need | Notes |
|---|---|
| Automated database backups with point-in-time recovery, per database | managed Postgres snapshots, or `pg_dump` on a timer if self-hosted. **Not covered by the application**: backups and replicas outlive an erasure, so the privacy notice must say so and the retention of backups must be set (docs/37 sections 8 and 10) |
| S3 | versioning is on in the reports bucket script (superseded versions 30 days); exports and uploads buckets undefined |
| Redis | no backup needed for correctness; rate-limit windows reset on loss |
| Secrets and `ENCRYPTION_KEY` | sealed copy outside the box |
| Restore rehearsal | restore the latest backup into a scratch database, check `drizzle.__drizzle_migrations` counts and row counts of the largest tables; at least once before go-live and after each schema change. **Never over the live database without the user's yes** |
| Restore vs erasure | restoring a backup resurrects erased accounts; keep a log of erasure certificates (`gdpr_erasure_certificate.subject_hash`) to re-apply them after a restore (a process point, not built) |

---

## 12. WAF and the other security residuals (docs/38 section 9, G188)

| Item | State |
|---|---|
| TLS at the ALB (certificate, HTTPS listener, redirect) then HSTS | not done (Milan) |
| WAF in front of the ALB (rate rules, managed rule sets) | not done |
| Secrets manager instead of files | not done |
| Rotate shared/committed development credentials | not done |
| Security groups: only the ALB and the gateway reach service ports; services currently listen on all interfaces | not done |
| `TRUSTED_PROXY_CIDRS` = VPC range in every environment file | per environment, at deploy (G176) |
| AI agent (`:8000`) routes outside the route matrix; 503 when the agent is down | residual |
| F-02 admin suspend/deactivate does not revoke the session (G181) | open in user-provider; auth side built |
| F-14 `DELETE /users/me` and erasure act on a bare access token (G184) | open |
| F-13 repository hygiene `.gitignore` / `plan.tfplan` (G183) | open |
| `requireConsent` middleware unsigned and unused (G187) | open, delete or sign it before anyone wires it |
| 2 moderate dependency advisories accepted (G179) | accepted |
| Login rate limit 5 per 15 minutes per IP is shared by login, forgot and reset | by design |

---

## 13. Cost notes (estimates from existing documents; nothing was priced for production)

| Item | Figure | Source |
|---|---|---|
| Terraform draft, dev, idle | about **$95 / month** (NAT $32, ALB $16, Fargate 6 small tasks about $40, CloudWatch $5, ECR $1) | `infrastructure/terraform/README.md` |
| Terraform draft, prod base | about $180 to $250 / month (2 tasks per service, 2 NAT gateways) | same. **Excludes a database** (none in the draft) and Redis sizing |
| Current dev EC2 | t3.medium, about $30 / month | `DEPLOYMENT.md` |
| Textract tables | $0.015 per page for the first million pages a month (Price List API, ap-south-1, 2026-10-07); text-layer PDFs cost nothing | `infrastructure/textract/README.md`, `pricing-verification.md` |
| Bedrock, Claude Sonnet 4.5 `global.` profile | $3 input / $15 output per million tokens; Haiku 4.5 `global.` $1 / $5, non-global $1.10 / $5.50; the `apac.` Sonnet 4.5 has no ap-south-1 SKU (G20) | `pricing-verification.md`, code in `usage/pricing.ts` |
| Metering | every model and OCR call is a row in `ai_usage` with tokens, pages and `cost_usd`; views `ai_usage_by_report`, `ai_usage_by_profile_day`, `ai_usage_by_profile` exclude provider `fake` | migrations 0009, 0017 |
| Monthly spend query | `SELECT date_trunc('month', occurred_at) m, kind, provider, sum(cost_usd), count(*) FROM ai_usage WHERE provider <> 'fake' GROUP BY 1,2,3 ORDER BY 1;` (read-only, counts and sums) | |
| Paid acceptance runs | `./scripts/run-e2e.sh --real --yes-spend`, hard ceiling `PIPELINE_COST_CEILING_USD` (default $3.00), refuses in CI; approved ceilings are recorded in CARRY-FORWARD D18/D21 | `run-e2e.sh` |
| Not priced | database hosting, ElastiCache, WAF, KMS, S3 storage and requests, SMTP, SMS, data transfer, the Python agent | |

---

## 14. Rollback plan

* **Code only** (no migration applied): previous commit with `deploy-rollback` (dev mechanism) or the production equivalent; same health table as M-W12-1 section 6.
* **Migrations applied**: no down files; additive migrations let the old code run on the new schema; anything else is a restore into a scratch database first (migration list 8).
* **Config**: restore the aside copy of the environment file, restart the unit.
* **Timers**: `systemctl disable --now longeny-<job>.timer`; every job is idempotent, so a missed day is caught up by the next run (`Persistent=true`), except that a disabled **erasure** timer lets grace-period-expired requests wait.
* **Security group / DNS / listener changes**: record the old rules before changing; never close SSH before confirming access from the new source.
* **A paid provider misbehaving**: set `RRO_AI_PROVIDER=rules` and `REPORT_OCR_PROVIDER=disabled`, restart ai-content (documents then stay unreadable/`failed` visibly; classification is advisory only).
* Stop rule: a check that fails twice means stop and report.

---

## 15. Go-live checklist and owners

Nothing below is done. "Done" means evidence recorded in the Trello card, not a tick here.

| # | Item | Owner | Blocks |
|---|---|---|---|
| 1 | Pilot scope statement: which cards are Done, which `BraveLabs/` commit | Vijay, the user | everything |
| 2 | **Clinical configuration sign-off**: `../../../prep/planning/14-scoring-signoff.md` (41 clauses reviewed: 20 match, 4 match with an open part, 17 below; the open ones are questions to Vijay, rows 4 to 40) and the review [week-14-v-w14-5-scoring-review.md](./week-14-v-w14-5-scoring-review.md) | Vijay (and the client clinician) | real patients (CARRY-FORWARD A2 "needs a human") |
| 3 | **Consent wording VG-W13-1** read and approved; the 18 / DPDP threshold confirmed with counsel (`CONSENT_JURISDICTION`) | Vijay, counsel | emailing real people |
| 4 | **Retention periods**: clinical records `CLINICAL_RECORD_RETENTION_YEARS` (G232, placeholder 10) and `PAYMENT_RETENTION_YEARS` (G235, placeholder 7) | Vijay | enabling the erasure timer |
| 5 | Which tables are clinical records (docs/37 section 5.1 table, G233); privacy notice wording (docs/37 section 10, G218, G234, G237) | Vijay, counsel | privacy notice |
| 6 | First production administrator procedure (G180) | Vijay | operating the console |
| 7 | Model residency decision: `global.` profile may serve outside India (G8, docs/12); paid providers on | Vijay, the user | `RRO_AI_PROVIDER=bedrock` |
| 8 | S3 report retention and the consent text agree (reports script `CURRENT_EXPIRY_DAYS`) | Vijay, Milan | |
| 9 | Infrastructure decision: EC2 + Docker, or Fargate; database platform; one port scheme (O1 to O3) | Milan, the user | |
| 10 | TLS, WAF, security groups, `TRUSTED_PROXY_CIDRS`, then HSTS | Milan | public traffic |
| 11 | Secrets generated and stored; dev credentials rotated | Milan | |
| 12 | Buckets (reports, uploads, exports) created and verified; KMS key; role grants | Milan (AWS writes need the user's yes) | |
| 13 | User-provider S3 fix (G239) or the workaround of 2.3 | Kira (Milan for the workaround) | erasure, exports |
| 14 | Migration list executed under its gates; GRANT EXECUTE; append-only SQL; seeds | Milan | |
| 15 | Four timers installed and tested; alerting installed with a **subscribed** SNS topic (G11) | Milan | |
| 16 | Backups and one restore rehearsal | Milan | |
| 17 | Smoke test through the gateway (M-W12-1 section 7.3) and the security suites (docs/38 section 10) on the deployed stack | Kira, Milan | |
| 18 | Paid acceptance runs still pending where the Week 14 plan needs them (prompt tuning eval, final `--real`, see `week-14-p-w14-1-prompt-tuning.md`, G231) | the user (spend) | |
| 19 | Load test results read and accepted (docs/39, written by another session) | Vijay | |
| 20 | Open gaps reviewed one last time: [week-14-handover.md](./week-14-handover.md) section 8 | Vijay | |

---

## 16. Incident basics

| Symptom | First look | Notes |
|---|---|---|
| Everyone is refused with 401 on internal calls, timers failing | `journalctl -u longeny-<name> -n 50 --no-pager`; `journalctl -t longeny-<job> -n 20` | `HMAC rejected`: wrong `HMAC_SECRET` or clock skew over 30 s |
| Gateway `/health` 503 | the body lists `failing` services by name; `notDeployed` is by configuration | `systemctl is-active longeny-*`; `ss -lntp | grep bun` for duplicate listeners (Bun allows two on one port and splits traffic silently) |
| Every route 403 after a release | the permission seed was not run | `bun run db:seed` in auth, then `bun run infrastructure/ops/verify-permissions.ts` |
| Reports stay unread | `alert: textract_errors` / `model_errors`; `ai_usage` rows with `status <> 'ok'` and their `error_code` | provider switch in section 14 |
| An erasure is stuck | `SELECT id, status, last_error, services_completed FROM gdpr_erasure_requests WHERE status = 'processing';` | usual causes: missing GRANT EXECUTE (G212), a service down, the S3 defect (G239). Fix the cause, run the scan again; it resumes and nothing is erased twice (docs/37 section 8) |
| Rate limits hit everyone at once | `TRUSTED_PROXY_CIDRS` empty behind the balancer | G176 |
| A patient says they were not asked for consent | `consent_verification` rows and `consent_overdue` alert; the consent scan timer | docs/32 |
| Suspected data exposure | stop, preserve logs, do not delete; the breach tables exist in the core schema (`breach_severity`, `remediation_status` enums in the baseline) but **no breach procedure is written** | needs Vijay and counsel (O11) |

Contacts and escalation: not recorded in the repository (O11).

---

## 17. What is NOT done (honest list)

* **No production deploy, no production environment, no production database, no production secrets.** Nothing in this document was run.
* The three existing job timers are **not installed anywhere**; the fourth (GDPR erasure) **does not exist as a file in the repository** (proposal in 6.1); alert-check's Week 10 to 13 checks are **not installed**; the SNS topic has **no subscriber** (G11).
* GDPR: the erasure cannot run unattended without the timer; the grant (G212) and the S3 behaviour (G239) are open; the privacy notice text is not placed (G237); financial rows aging past the period are never swept (G236).
* Terraform is a **draft**: region default `us-east-1` (patient data must stay in India), no database, no HTTPS listener, no secrets injection, `NODE_ENV` set to `dev` or `prod` which the config enum rejects (valid: development, staging, production, test), a `PORT` variable the services do not read (they read `GATEWAY_PORT`, `AUTH_SERVICE_PORT`, ...), a different port scheme from the services, all target groups on `/health`, and no CloudWatch alarms. It has never been applied (G242).
* Paid acceptance runs are still pending where noted in the Week 14 plan; the Week 14 eval estimate ($3.255) is above the approved ceiling ($3.14) (G231).
* Clinical sign-off (scoring sheet), consent wording, retention periods and the first-administrator procedure are **Vijay's and not decided**.
* SMS is not built (M-W12-2). Booking and payment have never been deployed.
* No backup, restore, WAF, TLS or secrets manager exists for production.
* The load test (docs/39) is being written by another session; its results are not summarised here.

---

## 18. Open questions

Gap rows written by this card: G239 (user-provider S3), G240 (migration role), G241 (manual append-only triggers), G242 (Terraform draft), G243 (EC2-specific monitoring), G244 (unenforced config), G245 (erasure timer text), G246 (corrections to the dev runbook), G247 (data-touching migrations), G248 (restore vs erasure), G249 (decisions before go-live).

| # | Question | Who |
|---|---|---|
| O1 | EC2 + Docker (as dev) or ECS Fargate (Terraform draft) for the pilot? Terraform is not production-ready (section 17) | Milan, the user |
| O2 | Managed Postgres or self-hosted; names of the production databases and roles (migration list Q1, Q2) | Milan |
| O3 | One port scheme for production; update every `*_SERVICE_URL`, the units, the health checks | Milan |
| O4 | Secrets manager and how it injects into the runtime | Milan |
| O5 | Load balancer health check on `/health/live`, monitoring on `/health` | Milan |
| O6 | Policies for the exports and uploads buckets; KMS key policy | Milan |
| O7 | `ENCRYPTION_KEY` rotation plan (none exists) | Kira, Milan |
| O8 | Monitoring on the chosen platform (alert-check is EC2-specific) | Milan |
| O9 | Is event handling safe with more than one task per service (pub/sub, `processed_events` per handler)? | Kira |
| O10 | Is gateway Swagger UI (`/docs`) public in production? | Vijay, Milan |
| O11 | Incident contacts, breach procedure, who is paged | Vijay |
| O12 | Put the service unit files under version control (they exist only on the dev box) | Milan |
| O13 | Does the AI agent (`:8000`, Python) get its own runbook and environment inventory? | Pushparaj, Milan |

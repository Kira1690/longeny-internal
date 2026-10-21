# M-W12-1 — Full-stack dev deploy, flows re-run (runbook)

**Owner:** Milan (DevOps). **Prepared by:** the implementing agent, documents only.
**Status: Waiting (user).** Nothing in this file has been executed. No SSH, no deploy, no AWS call
was made while writing it. Every command below is for Milan or the user to run, after the
approvals in section 2.

Sources read: `../CLAUDE.md`, `infrastructure/DEPLOYMENT.md`, `infrastructure/deploy/*`,
`infrastructure/s3/README.md`, `packages/config/src/env.ts`, `scripts/run-e2e.sh`,
`testing/real-api.ts`, the migration folders, `plan/rro/CARRY-FORWARD.md`. The `.env`,
`pemKey/` and `internal-notes/aws/` were not opened. No secret value appears here.

---

## 0. Read this first: the repo rule

- `longeny-internal` is **private and is never deployed.** Only `BraveLabs/` is deployed, card by
  card, after the Trello card is Done and its files are copied across and pushed (root
  `CLAUDE.md`, "Two-Repo Rule").
- Therefore this runbook describes **what the deploy must achieve and how to verify it**. The
  code that lands on the box is the `BraveLabs/` tree at the commit the user names, never a
  push from `longeny-internal`.
- `infrastructure/deploy/README.md` documents a `git push production main` flow into a bare repo
  on the box. That mechanism is fine; the **source repo pushed must be `BraveLabs/`**. Do not add
  a `production` remote to `longeny-internal`.
- Consequence for scope: the box can only run what `BraveLabs/` contains. Week 10 to 12 work
  (care team, plans, red flags, transition review, domain engine) lives in `longeny-internal`
  today. Which of it is in `BraveLabs/` at deploy time is the user's call, card by card. Section 6
  therefore has a column "needs code present in the deployed tree".

## 1. Current state of the box (from the docs, to be re-confirmed by Milan)

| Item | Value (source) |
|---|---|
| Host | `13.126.33.146`, t3.medium (2 vCPU, 4 GB), ap-south-1, Ubuntu 24.04, user `ubuntu` (`DEPLOYMENT.md`, root `CLAUDE.md`) |
| Infra | Postgres 16 + pgvector and Redis 7 in Docker (`longeny-postgres`, `longeny-redis`) |
| systemd units | `longeny-auth`, `longeny-user-provider`, `longeny-ai-content`, `longeny-gateway` (`post-receive`). `DEPLOYMENT.md` still lists only auth and user-provider: **doc is stale, confirm with `systemctl list-units 'longeny-*'`** |
| Ports on the box | gateway 4001, auth 4002, user-provider 4003, ai-content 3004 (`post-receive`, `deploy-rollback`). The repo defaults are 3000 to 3005. The box overrides them in its own `.env` |
| Not deployed by design | `booking-service`, `payment-service`, through `GATEWAY_ABSENT_SERVICES=booking,payment` |
| Deploy mechanism | bare repo `/home/ubuntu/longeny-repo.git`, work tree `/home/ubuntu/longeny`, `post-receive` hook, `deploy-rollback` script |
| Security group | `sg-05d1caba308f2280f`; open: 22, 80, 4001, 4002, 4003 (all 0.0.0.0/0). **3004 is not in the documented list** |
| Terraform | `infrastructure/terraform/` is planned only, not applied. Not part of this card |

Open questions to answer on the box before anything else (read-only):
1. Which units exist and which are active? 2. Is port 3004 reachable from outside, or only
localhost (gateway talks to it locally)? 3. What commit is running (`git --git-dir ... rev-parse HEAD`)?
4. Does the box `.env` already hold every name in section 5?

## 2. What the user must approve before any step runs

Nothing proceeds until each line below has an explicit yes from the user.

| # | Approval | Why it needs a yes |
|---|---|---|
| A1 | **Which BraveLabs commit/tag is deployed**, and that every card in it is Done on Trello | Two-repo rule. Client sees Done = deployed |
| A2 | **SSH to the box** by Milan, using the key in `pemKey/` | The key is the only way in. Agents must not use it |
| A3 | **Billing: none expected for a redeploy on the existing t3.medium.** Any of the following is new spend and needs a separate yes: bigger instance (4 GB is tight with 4 Bun services, Postgres, Redis), EBS growth, a new S3 bucket/KMS key, a NAT/ALB, Terraform apply (~$95/mo) | CLAUDE.md: Terraform is planned only |
| A4 | **ai-content real mode on the box**: `RRO_AI_PROVIDER=bedrock` and `REPORT_OCR_PROVIDER=textract` make **paid** Bedrock/Textract calls. Decide: `rules` + `fake`/`disabled` (free; but `fake` is refused when `NODE_ENV=production|staging`) or real (paid, per-run ceiling applies only to the e2e `--real` mode, not to live traffic) | Cost and PHI processing |
| A5 | **S3 reports bucket**: `S3_DOCUMENTS_BUCKET` must name a real bucket in `NODE_ENV=production|staging` (config refuses the local default). Creating it is an AWS write (`infrastructure/s3/reports-bucket.sh apply`). Needs the project AWS credentials | AWS resource creation |
| A6 | **Security-group changes**: opening 3004 (not recommended; keep it internal), closing 22/4002/4003 to the world (recommended: gateway only public, SSH from Milan's IP), adding 443/80 for TLS | `DEPLOYMENT.md` itself says "tighten before prod" |
| A7 | **New services on the box**: booking (3003) and payment (3005) are *not* deployed today. Deploying them means Stripe/Razorpay and Google Calendar secrets, extra memory, and removing them from `GATEWAY_ABSENT_SERVICES`. Default recommendation: leave them absent for this card | Scope and secrets |
| A8 | **Mail transport on the box**: there is no Mailpit there. Pick: a real SMTP relay (account, credentials, billing) or leave email delivery failing visibly (`notification_log.status = failed`). Needed for the profile-notification flows | New account |
| A9 | **Database writes on the dev box**: migrations 0000 to 0011 / 0000 to 0017 and the auth seed run against the box's Postgres. Confirm no data on it must be preserved without a backup (section 8) | Data safety |
| A10 | **Running e2e suites against the box creates real test users and rows** in its databases (they register and log in real accounts). Confirm the box DB may hold test data, or use disposable databases | Data hygiene |

## 3. Preconditions (all must be true)

1. A1 to A10 answered in writing (a Trello comment is enough).
2. `BraveLabs/` at the chosen commit passes, locally: `bun run typecheck`, `bun run lint`,
   Service boots and `/health` answers (root `CLAUDE.md`, Testing Gate).
3. A backup exists (section 8, step R0).
4. Box has the free disk and memory to run: `df -h /`, `free -m` (4 GB total; Bun x4 + Postgres +
   Redis; watch swap).
5. Milan's current public IP is known if A6 narrows SSH.
6. Nobody else is using the box (Aurora demo, client demo) during the window.

## 4. Per-service steps

Run in this order. Migrations before restart: a service booting against an old schema fails in a
way that looks like a code bug (`post-receive` comment). All commands run **on the box** as
`ubuntu` after `cd /home/ubuntu/longeny && set -a; . ./.env; set +a`.

Env var **names** only. Values live in the box's untracked `.env`. A name marked *required (deployed)* makes the
service refuse to boot when `NODE_ENV` is `production` or `staging`.

### 4.0 Infrastructure containers
- Postgres 16 + pgvector (`longeny-postgres`, 5432, localhost only) and Redis 7 (`longeny-redis`,
  6379, localhost only). `sudo docker ps` shows both `Up`.
- Databases required: `longeny_auth`-type DB (`AUTH_DATABASE_URL`), core (`CORE_DATABASE_URL`),
  ai-content (`AI_CONTENT_DATABASE_URL`). Booking/payment DBs only if A7 is yes.
  `infrastructure/docker/init-databases.sql` is the creation script. **Check exact database
  names in the box `.env`; the local test names (`longeny_core`, `longeny_ai_content`) are not
  guaranteed to match.**
- Audit tables must be append-only: apply `apps/user-provider-service/src/db/enforce-append-only.sql`
  to the core DB and `apps/ai-content-service/src/db/enforce-append-only.sql` to the ai-content
  DB after migrations. `run-e2e.sh` does this locally via `docker exec ... psql`; on the box use
  `psql "$CORE_DATABASE_URL" -f ...`. (Idempotence of these files: **to verify** before re-running.)

### 4.1 auth-service (box port 4002; repo default 3001)
- Env names: `AUTH_SERVICE_PORT`, `AUTH_DATABASE_URL` *(required)*, `JWT_ACCESS_SECRET` *(required)*,
  `JWT_REFRESH_SECRET` *(required)*, `JWT_ACCESS_EXPIRY`, `JWT_REFRESH_EXPIRY`, `BCRYPT_SALT_ROUNDS`,
  `LOGIN_RATE_LIMIT_MAX` (default 5 per 15 min; raise only for the e2e window, then restore),
  `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `HMAC_SECRET`, `ENCRYPTION_KEY`, `CORS_ORIGIN`,
  `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL` (only if Google login is on),
  `SEED_ADMIN_PASSWORD`, `SEED_SUPER_ADMIN_PASSWORD` (min 12 chars), `AUTH_SWAGGER_SERVERS`.
- Migrations (`apps/auth-service/src/db/migrations`): `0000_baseline.sql` only.
  `bunx drizzle-kit migrate`.
- Seed (roles and permissions are **seeded, not migrated**; CARRY-FORWARD D11):
  `cd apps/auth-service && timeout 120 bun run src/db/seed.ts` (idempotent; does not close its
  pool, hence the timeout; `run-e2e.sh` uses `bun run db:seed`). A release that adds a permission
  without re-seeding returns 403 to correct requests.
- Restart: `sudo systemctl restart longeny-auth`.
- Health: `curl -s http://localhost:4002/health` -> body names the service and status healthy.

### 4.2 user-provider-service (box port 4003; repo default 3002)
- Env names: `USER_PROVIDER_SERVICE_PORT`, `CORE_DATABASE_URL` *(required)*,
  `AUTH_SERVICE_URL`, `AI_CONTENT_SERVICE_URL`, `PAYMENT_SERVICE_URL`,
  `BOOKING_SERVICE_URL` *(required when deployed: set it even if booking is absent; behaviour
  with an unreachable booking is exercised by `care-team.e2e.ts` section using
  `DEAD_BOOKING_UP_PORT`)*, `S3_UPLOADS_BUCKET`, `S3_EXPORTS_BUCKET`, `SMTP_HOST`, `SMTP_PORT`,
  `SMTP_FROM`, `SMTP_USER`, `SMTP_PASSWORD`, `KMS_KEY_ID`, `AWS_REGION`, `AWS_ACCESS_KEY_ID`,
  `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL` (**must be unset on the box**: its default points
  at LocalStack `localhost:4566`), `REDIS_*`, `HMAC_SECRET`, `ENCRYPTION_KEY`, `CORS_ORIGIN`.
  Also any check-in reminder variables (`CHECKIN_REMINDER_AFTER_DAYS` is referenced in code;
  **exact set to verify in `check-in-reminder.service.ts` / config**).
- Migrations (`apps/user-provider-service/src/db/migrations`), applied in this order by
  `bunx drizzle-kit migrate`: 0000_rro_multi_profile, 0001_onboarding_state_per_profile,
  0002_habit_checkins_profile_id, 0003_handy_mad_thinker, 0004_caregiver_consent_type_enum,
  0005_care_team_and_care_plans, 0006_rro_domain_state, 0007_rro_transition_no_ai_source,
  0008_care_tasks_check_ins_outcomes, 0009_care_plan_version_generation, 0010_red_flags,
  0011_transition_review_snapshot. **That is 12 files, 0000 to 0011** (not 0012; there is no 0012 today).
  Compare with `drizzle.__drizzle_migrations` on the box to see where it currently stands.
- Then the append-only SQL (4.0).
- Restart: `sudo systemctl restart longeny-user-provider`. Health: `curl -s http://localhost:4003/health`.

### 4.3 ai-content-service (box port 3004)
- Env names: `AI_CONTENT_SERVICE_PORT`, `AI_CONTENT_DATABASE_URL` *(required)*,
  `AI_AGENT_URL`, `USER_PROVIDER_SERVICE_URL`, `BOOKING_SERVICE_URL`,
  `RRO_AI_PROVIDER` (`rules` or `bedrock`), `BEDROCK_MODEL_ID_RRO`, `BEDROCK_MODEL_ID_EXTRACTION`,
  `AWS_BEDROCK_REGION`, `AWS_ACCOUNT_ID` (account guard checked at boot when `bedrock`),
  `BEDROCK_MODEL_ID_PRIMARY`, `BEDROCK_MODEL_ID_LIGHT`, `BEDROCK_EMBEDDING_MODEL_ID`,
  `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (prefer an instance role if one is
  attached: **to verify**; the placeholder defaults `test`/`test` must not be left in place),
  `AWS_ENDPOINT_URL` and `S3_ENDPOINT_URL` (**unset on the box**), `S3_UPLOADS_BUCKET`,
  `S3_DOCUMENTS_BUCKET` *(required, non-default, when deployed)*, `REPORT_OCR_PROVIDER`
  (`textract` or `disabled`; `fake` refused when deployed), `TEXTRACT_REGION`, `REPORT_OCR_MAX_PAGES`,
  `REPORT_READER_ENABLED`, `REPORT_READER_POLL_MS`, `REDIS_*`, `HMAC_SECRET`, `ENCRYPTION_KEY`, `CORS_ORIGIN`.
- Migrations (`apps/ai-content-service/src/db/migrations`), in order: 0000_baseline,
  0001_easy_killer_shrike, 0002_light_thunderbolts, 0003_chilly_the_captain,
  0004_biomarker_readings_reference_ranges, 0005_rro_scores, 0006_drop_readings_benchmarks_scores,
  0007_report_processing, 0008_biomarker_readings_reference, 0009_model_usage_metering,
  0010_report_sections, 0011_rro_domain_config, 0012_intake_functional,
  0013_rro_classification_domain_scores, 0014_rro_classification_floor_flag,
  0015_rro_classification_fallback, 0016_care_plan_drafts_log, 0017_usage_provider.
  **18 files, 0000 to 0017** at the time of writing; `ls` the folder in the deployed tree and
  use that as the truth, since new migrations may be added.
- Then the append-only SQL (4.0).
- Real mode only (A4): the Textract role and bucket are in `infrastructure/textract/` and
  `infrastructure/s3/`. Do not create them from this runbook.
- Restart: `sudo systemctl restart longeny-ai-content`. Health: `curl -s http://localhost:3004/health`
  (body contains `"service":"ai-content-service"`).

### 4.4 booking-service (3003) and payment-service (3005): default NOT deployed (A7)
- If approved: booking env names `BOOKING_SERVICE_PORT`, `BOOKING_DATABASE_URL`,
  `USER_PROVIDER_SERVICE_URL`, `GOOGLE_CALENDAR_CLIENT_ID`, `GOOGLE_CALENDAR_CLIENT_SECRET`,
  `SMTP_HOST/PORT/FROM`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`
  (declared in config; **no code reads them today**, see M-W12-2).
  Migrations: `0000_baseline`, `0001_damp_ozymandias`.
- Payment env names: `PAYMENT_SERVICE_PORT`, `PAYMENT_DATABASE_URL`, `USER_PROVIDER_SERVICE_URL`,
  `PAYMENT_GATEWAY` (`stripe`|`razorpay`), `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`,
  `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`.
  Migrations: `0000_baseline`, `0001_woozy_enchantress`.
- There are no systemd units for these today; creating them is a new-service approval.
- If not approved, keep `GATEWAY_ABSENT_SERVICES=booking,payment`. The gateway then reports them
  `not_deployed`, not failing. An unknown name in that variable stops the gateway at boot.

### 4.5 gateway (box port 4001; repo default 3000)
- Env names: `GATEWAY_PORT`, `GATEWAY_PUBLIC_URL`, `AUTH_SERVICE_URL`, `USER_PROVIDER_SERVICE_URL`,
  `BOOKING_SERVICE_URL`, `AI_CONTENT_SERVICE_URL`, `PAYMENT_SERVICE_URL`, `GATEWAY_ABSENT_SERVICES`,
  `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX_REQUESTS`, `CORS_ORIGIN`, `REDIS_*`, `HMAC_SECRET`,
  `ENCRYPTION_KEY`.
  The four `*_SERVICE_URL` values must point at the **box ports** (4002, 4003, 3004), not the repo defaults.
- No migrations.
- Restart last: `sudo systemctl restart longeny-gateway`.
- Health: `curl -s -o /dev/null -w '%{http_code}\n' http://localhost:4001/health` -> `200`;
  `/health/live` is the gateway process alone. A 503 body lists `failing` services by name.

### 4.6 Delivery of the code (once A1 is yes)
Either of:
- (a) `git push production main` **from the BraveLabs working copy** (`post-receive` does checkout,
  `bun install --frozen-lockfile`, migrations for user-provider and ai-content only, role seed,
  restart of the four units, health gate). Note that the hook does **not** migrate auth,
  booking or payment: auth has one baseline migration; if a new auth migration ever ships, add it.
- (b) manual steps 4.1 to 4.5 in order (use when diagnosing).
`post-receive` does not roll back on its own failure; it prints the rollback command.

## 5. Secrets checklist (names only, never values)

Must exist in the box `.env` (untracked, survives deploys) before the deploy, none printed or pasted anywhere:

- Shared: `HMAC_SECRET`, `ENCRYPTION_KEY` (both must differ from the `dev-` defaults when deployed; config refuses otherwise), `REDIS_PASSWORD`, `CORS_ORIGIN` (the real frontend origin).
- auth: `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `SEED_ADMIN_PASSWORD`, `SEED_SUPER_ADMIN_PASSWORD`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`.
- Databases: `AUTH_DATABASE_URL`, `CORE_DATABASE_URL`, `AI_CONTENT_DATABASE_URL` (+ `BOOKING_DATABASE_URL`, `PAYMENT_DATABASE_URL` if A7), `POSTGRES_USER`, `POSTGRES_PASSWORD`.
- AWS (only the services that need it; project account only; global `~/.aws` is a different account): `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` or an instance role, `AWS_ACCOUNT_ID`, `KMS_KEY_ID`, `S3_DOCUMENTS_BUCKET`.
- Mail: `SMTP_USER`, `SMTP_PASSWORD` (A8).
- Payment (A7 only): `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`.
- Booking (A7 only): `GOOGLE_CALENDAR_CLIENT_ID`, `GOOGLE_CALENDAR_CLIENT_SECRET`.
- SSH: the dev-box key in `pemKey/` (never copied into either repo, never pasted).
- Verify `.env` mode is `600`, owner `ubuntu`. Rotate any secret that was ever pasted in chat, a ticket or a log.

## 6. Health checks (the go/no-go gate)

On the box (localhost) and then from outside (only what the SG exposes):

| Check | Command | Expect |
|---|---|---|
| Containers | `sudo docker ps` | postgres and redis `Up`, bound to localhost |
| Units | `systemctl is-active longeny-auth longeny-user-provider longeny-ai-content longeny-gateway` | four `active` |
| auth | `curl -s localhost:4002/health` | healthy |
| user-provider | `curl -s localhost:4003/health` | healthy |
| ai-content | `curl -s localhost:3004/health` | healthy, `"service":"ai-content-service"` |
| gateway | `curl -s localhost:4001/health` | 200; `notDeployed` lists booking, payment only |
| Schema level | user-provider: 12 rows in `drizzle.__drizzle_migrations`; ai-content: 18 | counts match section 4 |
| Permissions | `bun run infrastructure/ops/verify-permissions.ts` (**read it first; confirm it only reads**) | roles map matches seed |
| Logs clean | `sudo journalctl -u longeny-<name> -n 50 --no-pager` | no boot-time config errors |
| Duplicate listeners | `ss -lntp \| grep bun` | one listener per port. Bun allows two on one port and splits traffic silently |
| Alerting | `infrastructure/ops/alert-check.sh` (timer installed by `install-alerting.sh`) | not firing |

If any line fails twice: stop and report; do not improvise (section 8).

## 7. Flows to re-run, mapped to e2e suites

### 7.1 How the suites find a base URL (checked in code)

All suites share `testing/real-api.ts`, which reads: `AUTH_URL`, `TEST_BASE_URL` (the service under
test, default `:3002`), `BOOKING_URL`, `AI_CONTENT_URL`, `PAYMENT_URL`, `GATEWAY_URL`,
`TEST_MAILPIT_URL`. **Every suite accepts a base URL by env.** What stops a plain remote run is
the next point:

**Blocker for "from my laptop to the box":** `testing/real-api.ts` refuses to load without
`CORE_DATABASE_URL`, `AUTH_DATABASE_URL` and `HMAC_SECRET`. The suites verify database-first and
mint tokens/signatures themselves. So a remote run needs either
1. **run the suites on the box** (preferred): `bun` is already installed there; checkout is the
   deployed tree; DB URLs point at localhost. Needs `bun install` of dev deps; **to verify** that
   the deployed tree includes `testing/` and `*/test/`; if BraveLabs omits them, they will not
   exist on the box, or
2. an SSH tunnel to Postgres (5432) and Redis (6379) from the laptop, with the DB URLs pointing at
   `localhost:<tunnelled port>`. That is an SSH session and a decision for Milan. It also leaves
   `HMAC_SECRET` on the laptop: the box's value, handled as a secret.

Additional facts that affect a remote run:
- `scripts/run-e2e.sh` itself is **local only**: it requires Docker containers `w7pg`, `w7redis`,
  `w7mail`, `w8s3`, a local `.env`, starts services on 3000 to 3005 and refuses if foreign bun
  listeners exist. It has **no remote mode**; do not point it at the box. Use the suites directly.
- `LOGIN_RATE_LIMIT_MAX` defaults to 5 per 15 min; suites that log in many accounts get throttled.
  Raise it on the box auth only for the run (`.env` change + restart auth) and restore it after.
- No Mailpit on the box: email-delivery assertions (profile notification, calendar invite,
  check-in reminders) cannot read a delivered message. They need A8 and a mail catcher, or are
  expected to fail/skip. Mark them out of scope for the box unless a catcher is added.
- No LocalStack S3 on the box: report suites need the real reports bucket (A5) and use
  `AWS_ENDPOINT_URL`/`S3_DOCUMENTS_BUCKET`; they would then write to real S3.
- `AWS_ENDPOINT_URL` unset on the box, set to LocalStack only in local runs.

### 7.2 Suite map

Env column lists the **overrides** beyond the three mandatory DB/HMAC variables. "Code present" =
the BraveLabs tree must contain the feature (A1). Ports below are the box ports (4001/4002/4003/3004);
substitute `http://localhost:<port>` when running on the box, `http://13.126.33.146:<port>` only for the
ports the SG exposes.

| Flow | Suite | Base URL env | Other env | Notes |
|---|---|---|---|---|
| Auth, RBAC, rate limit | `apps/auth-service/test/auth-rbac.e2e.ts` | `AUTH_URL` | `REDIS_HOST/PORT/PASSWORD` (direct Redis), `TEST_OAUTH_PROBE_PORTS` | Asserts the sixth login is refused: run with **default** limit, first |
| Profiles + RRO, scoping, compliance | `user-provider-service/test/profiles-rro.e2e.ts`, `profile-scoping.e2e.ts`, `compliance.e2e.ts` | `AUTH_URL`, `TEST_BASE_URL` | none beyond mandatory | `profiles-rro` needs a mail catcher for the notification assertions |
| Care team, care plans, tasks/notes | `care-team-schema`, `care-team`, `care-plan`, `care-plan-tasks` (`.e2e.ts`) | `AUTH_URL`, `TEST_BASE_URL` | `care-team`: `DEAD_BOOKING_UP_PORT` (a port with nothing on it) | Exercises booking-unreachable path; fine with booking absent |
| RRO domain schema, confirm gate | `rro-domain-schema`, `rro-confirm` | `AUTH_URL`, `TEST_BASE_URL` | `rro-confirm`: `AI_URL`, `UP_DEAD_AI_URL`, `AI_CONTENT_DATABASE_URL` | Needs ai-content reachable |
| Check-ins, adherence, outcomes | `check-ins`, `adherence` | `AUTH_URL`, `TEST_BASE_URL` | none | Reminder email path needs a catcher |
| Red flags, transition review | `red-flags`, `transition-review` | `AUTH_URL`, `TEST_BASE_URL` | `transition-review`: `UP_DEAD_AI_URL` | Code present: Week 11 to 12 cards |
| Intake, classify, guardrails | `ai-content-service/test/intake-rro`, `ai-classify`, `guardrails` | `AUTH_URL`, `TEST_BASE_URL` (= ai-content), `USER_PROVIDER_URL` | `guardrails`: `AI_CONTENT_DATABASE_URL`, `HMAC_SECRET` | With `RRO_AI_PROVIDER=rules` these are free |
| Reports, storage, timeline, sections, biomarkers | `reports`, `report-storage`, `reports-timeline`, `report-sections`, `biomarkers` | `TEST_BASE_URL` (ai-content), `USER_PROVIDER_URL`, `GATEWAY_URL` (reports, biomarkers, usage) | `AWS_ENDPOINT_URL`, `S3_DOCUMENTS_BUCKET`; OCR provider `fake` locally | **On the box**: real bucket, `REPORT_OCR_PROVIDER` not `fake`. Local assumptions (LocalStack, fake OCR) do not hold. Treat as a separate approval (A4, A5) |
| Domain engine, provider fallback | `domain-engine`, `domain-provider-fallback` | `AUTH_URL`, `TEST_BASE_URL`, `USER_PROVIDER_URL` | `AUTH_DATABASE_URL`, `CORE_DATABASE_URL`, `AI_CONTENT_DATABASE_URL`; fallback: `RRO_AI_PROVIDER` and AWS creds forced invalid | The fallback suites start their **own** services with broken AWS; they are not meant to hit the box |
| Care plan draft (+fallback), usage | `care-plan-draft`, `care-plan-draft-fallback`, `usage` | `AUTH_URL`, `TEST_BASE_URL`, `USER_PROVIDER_URL`, `GATEWAY_URL` | as above | Same caveat |
| Gateway routing and health | `apps/gateway/test/gateway-routing.e2e.ts`, `gateway-health.e2e.ts` | `GATEWAY_URL`, `TEST_BASE_URL`, `AUTH_URL`, `USER_PROVIDER_URL` | `RATE_LIMIT_MAX_REQUESTS`, `TEST_PROBE_PORT`; health: `AUTH_SERVICE_URL`, `GATEWAY_HEALTH_PORT_BASE` | Both **spawn their own gateway/probe processes** on local ports. They test gateway code, so run them on the box checkout, not at the live gateway; confirm in the file before relying on remote use (**to verify**) |
| Booking, payments | `booking-profile`, `bookings-ownership`, `payments-rbac` | `BOOKING_URL`, `PAYMENT_URL`, `USER_PROVIDER_URL`, `AUTH_URL` | `TEST_MAILPIT_URL`, `STRIPE_WEBHOOK_SECRET` | **Skip** unless A7 is yes |
| Pure unit / bun test | `*.test.ts` (parser, guardrails, domain, transition criteria, eval scorers) | none | none | They need no server; no point running them on the box. They are part of the local gate |
| AI eval (rules, free) | `cd apps/ai-content-service && bun run eval` | none | none | Local gate |

Not to re-run on the box under this card: `./scripts/run-e2e.sh --real --yes-spend` (paid Textract and Bedrock,
guarded by `PIPELINE_COST_CEILING_USD`, refuses in CI). That is the acceptance bar for a
different card and a separate spend approval.

### 7.3 Minimal acceptance if full suites are not possible

Where DB access or a mail catcher is missing, the minimum that still proves the deploy:
1. Register, log in, refresh through the **gateway** (`/api/v1/auth/...`; paths per `docs/01-auth-api-reference.md`).
2. Create a self profile and a parent profile; check `GET /profiles`.
3. Intake submit -> RRO classification suggestion (rules provider).
4. Care team add + lead; draft plan -> approve; check-in; red flag raise -> `CLINICAL_REVIEW_REQUIRED` on approval.
5. Gateway `/health` 200 with `notDeployed: [booking, payment]`.
Record the result as a table in the card (pass/fail per step, with the commit sha).

## 8. Rollback

- **R0 (before deploy):** record the running sha (`cat /home/ubuntu/longeny-repo.git/PREVIOUS_DEPLOY` and `git rev-parse HEAD`
  on the work tree), copy the box `.env` aside **on the box** with mode 600, and take a Postgres dump
  of each database (`docker exec longeny-postgres pg_dump -U <user> <db> > ~/backup-<db>-<date>.sql`; keep it on the
  box or an encrypted location the user names. It contains PHI: do not copy to a laptop without the user's yes).
- **Code only (no new migration):** `deploy-rollback` (previous deploy) or `deploy-rollback <sha>`. The script
  checks out, `bun install`, restarts the four units, and prints `ok/UNHEALTHY` per port.
  Note it prints ports 4002, 4003, 3004, 4001 (hard-coded).
- **With a migration applied:** `deploy-rollback` does **not** revert schema. Drizzle migrations here are forward-only
  (no down files). Migrations so far are additive in intent, but check each new one: if it only adds
  tables/columns, old code runs fine on the new schema, so a code-only rollback is enough. If it drops or alters, restore the R0
  dump into a scratch DB first, never over the live one without the user's yes.
- **Seed:** idempotent and non-destructive; nothing to roll back.
- **Config change** (`.env`): restore the R0 copy, restart the affected unit.
- **SG change:** record the old rules before changing; re-adding a rule restores them. Never close 22 before confirming
  access from the new source.
- **Stop rule:** if a step's check fails twice, stop and report the output; do not try a third variation.
- Rollback done = same health table as section 6, on the previous sha.

## 9. Order of work, as a checklist

1. User answers A1 to A10. 2. Milan: read-only inspection of the box (section 1 questions). 3. R0 backups.
4. Fill the box `.env` for missing names (section 5). 5. Deliver code (4.6) from `BraveLabs/` only.
6. Migrations + seed + append-only SQL. 7. Restart auth, user-provider, ai-content, then gateway.
8. Health table (section 6). 9. Suites per 7.2, or minimal 7.3. 10. Write results into the Trello card and
`week-12-review-and-transitions.md` status line. 11. Restore any temporary rate-limit change.
12. Only then move the card toward Done.

## 10. Known discrepancies found while reading (for the user to rule on)

1. `DEPLOYMENT.md` lists two services and three open ports; `post-receive` manages four units. The doc is stale.
2. Port scheme differs between repo (3000 to 3005) and box (4001 to 4003 + 3004). 3004 is the odd one out and may not be in the SG.
3. `post-receive` migrates only user-provider and ai-content. Auth, booking, payment migrations are manual.
4. `deploy/README.md` says the hook deploys "the repo"; with the two-repo rule, the pushing repo must be `BraveLabs/`.
5. `scripts/run-e2e.sh` and `testing/real-api.ts` assume local DB and Redis; there is no supported "run against a remote box" mode.
6. `TWILIO_*` names exist in booking config but no code uses them (relevant to M-W12-2).

## 11. M-W12-3 / M-W13-1: the three daily jobs (G73, G127, G145)

Nothing in the repo called three user-provider routes, so three things never happened: observation-period reassessments were
never queued (G73), the admin adherence figures had no data (G127), and verified-consent reminders and the 14-day expiry never
ran (G145). One signed client, `infrastructure/ops/internal-job.sh <job>`, and one service/timer pair per job fix that. Not
deployed by the cards; install is Milan's step. The timers are independent: each can be installed, run and fail alone.

| Job (`internal-job.sh <job>`) | Route | Timer | Time (Asia/Kolkata = UTC) | Body | Idempotent because |
|---|---|---|---|---|---|
| `reassessment-scan` | `POST /internal/reassessment-scan` | `longeny-reassessment-scan.timer` | 02:00 (20:30 UTC, the day before) | `{}` | one trigger per profile and period |
| `outcomes-compute` | `POST /internal/outcomes/compute` | `longeny-outcomes-compute.timer` | 02:30 (21:00 UTC, the day before) | `{"periodStart","periodEnd"}` of the last complete Monday-Sunday UTC week | a stored period is never recomputed: a rerun answers `created: 0` |
| `consent-scan` | `POST /internal/consent-scan` | `longeny-consent-scan.timer` | 03:00 (21:30 UTC, the day before) | `{}` | a reminder is claimed before it is sent |

Files (all under `infrastructure/ops/`): `internal-job.sh` (the client; `reassessment-scan.sh` is now a two-line wrapper kept so a unit
installed before this card keeps working), and `longeny-{reassessment-scan,outcomes-compute,consent-scan}.{service,timer}`. Each
service is a oneshot; each timer has `Persistent=true` (a box that was off at the time runs the job once on boot) and up to 5 min of
random delay. `systemd-analyze verify` is clean on all six units (checked on systemd 255 with temporary copies, nothing installed).

**What a job does.** It signs the request like every internal caller (`X-Service-Name`, `X-Timestamp`, `X-Signature`, HMAC-SHA256 over
`METHOD\nPATH\nTIMESTAMP_MS\nsha256(body)`) and exits non-zero on any non-2xx or a connection failure, so the unit shows as failed in
`systemctl --failed`. **The scans never send `asOf`** (the test clock; it would evaluate a date that is not today). `outcomes-compute`
does not take one either. For `outcomes-compute` the period is the last complete week: the last Sunday strictly before today UTC
(run on any day of a week, the same period) and `OUTCOMES_WEEKS=N` also asks for the N-1 weeks before it (backfill after a long
outage; existing rows are untouched). `OUTCOMES_DRY_RUN=1 OUTCOMES_TODAY_UTC=2026-10-21 internal-job.sh outcomes-compute` prints the
period(s) without calling anything.

**Install (on the box, as root).**
1. Create `/etc/longeny-internal-jobs.env`, mode 600, owner root (systemd reads it as root before dropping to `ubuntu`). Variable
   NAMES only, values come from the box `.env`: `HMAC_SECRET` (the same value user-provider and ai-content use) and
   `USER_PROVIDER_SERVICE_URL` (e.g. `http://127.0.0.1:4003`, the box port). Optional: `SCAN_SERVICE_NAME`, `SCAN_TIMEOUT_SEC`
   (default 300 / 900 / 120 for reassessment-scan / outcomes-compute / consent-scan), `OUTCOMES_WEEKS`. Never committed. An install made before this card keeps its
   `/etc/longeny-reassessment-scan.env`; the units and the script read it as well (same variables), so nothing has to be renamed.
2. `install -m 644 infrastructure/ops/longeny-{reassessment-scan,outcomes-compute,consent-scan}.{service,timer} /etc/systemd/system/`
   (each unit's `ExecStart` is `/home/ubuntu/longeny/infrastructure/ops/internal-job.sh <job>`; adjust if the checkout path
   differs, and make sure the scripts are executable).
3. `systemctl daemon-reload && systemctl enable --now longeny-reassessment-scan.timer longeny-outcomes-compute.timer longeny-consent-scan.timer`
4. `systemctl list-timers 'longeny-*-scan.timer' longeny-outcomes-compute.timer --no-pager` shows the next 02:00, 02:30 and 03:00 IST.

**Test each now.** `systemctl start longeny-<job>.service` (blocks until done), then `systemctl status longeny-<job>.service`
(expect `status=0/SUCCESS`). Logs: `journalctl -t longeny-<job> -n 20 --no-pager`. A good line:
* `reassessment-scan: ok http=200 {"data":{"as_of":..,"evaluated":N,"due":..,"queued":..,"already_queued":..,"not_due":..,"no_reference":..}}`
* `outcomes-compute: ok http=200 period=2026-10-12..2026-10-18 {"data":{"profiles_considered":N,"created":..,"existing":..,"skipped_inactive":0}}` (the first run of a week creates, every later run says `existing`)
* `consent-scan: ok http=200 {"data":{"evaluated":N,"reminded":..,"expired":..,"failed":0,"skipped_inactive":..,"not_due":..}}`

Failures: `http=401` wrong `HMAC_SECRET` or clock skew over 30 s; `http=502` (reassessment-scan) ai-content unreachable, start it and rerun;
`could not reach` wrong URL or user-provider down; `curl: (28)` the job outran `SCAN_TIMEOUT_SEC` (outcomes-compute at very large volume,
see docs/35-performance.md). A failed day is not lost: rerun by hand, every job is idempotent.

**Monitoring.** `alert-check.sh` (every two minutes) pages when a timer is missing, stopped or its last run failed, or a job has no
`ok http=` line for 36 hours; plus the data signals listed in docs/35-performance.md (outcomes data age, reassessments growing, consent
requests past expiry, red flags open too long, 5xx rate).

**Local proof (2026-10-20, M-W13-1).** Against real auth (3321), user-provider (3322), ai-content (3324) and booking (3323) on the dev
database, with `LOGIN_RATE_LIMIT_MAX=1000`: reassessment-scan, outcomes-compute and consent-scan each answered 200 with counts on
two runs in a row (outcomes: `created 503`, then `created 0 existing 503`; 503 equals an independent SQL count of the eligible
profiles and of the stored rows for that period), a wrong secret gave 401 and exit 1 for each, a dead URL gave exit 1.
Suite: `infrastructure/ops/test/internal-jobs.e2e.ts`.

## 12. Pre-migration checks and upgrade notes added in Week 13 (read before running migrations on any deployed database)

1. **Migration 0016 (user-provider) retires duplicate self profiles — check the other services first (G136).**
   The migration keeps the OLDEST active self profile per account and sets a newer duplicate to `inactive`
   only when nothing in user-provider references it. It cannot see rows in other databases. Before running it
   on a deployed database, list the duplicate ids and look for rows that reference them in ai-content
   (`documents`, `biomarker_readings`, `rro_classifications`, `report_sections`, `care_plan_drafts_log`,
   `outcome_narratives_log`, `ai_usage`, `phi_access_log` by `profile_id`), booking (`bookings`, reminders)
   and payment (orders/subscriptions carrying a profile id). Duplicate ids come from:
   `SELECT account_user_id, array_agg(id ORDER BY created_at, id) FROM profiles WHERE is_self AND status='active' GROUP BY 1 HAVING count(*) > 1;`
   Any hit means that duplicate holds data in another service: decide with the owner of the data before the
   migration (the migration skips the unique index and raises a WARNING for accounts it cannot dedupe, but
   it would still retire dependent-free duplicates that another service does reference).
   Take a backup of `profiles` first (the local run kept it as `/tmp/profiles_backup_0016.csv` inside the
   Postgres container).
2. **New permissions are seeded, not migrated (G139).** After deploying a release that adds permissions
   (`admin_console:read`, `reports:read`, `admin_reports:read`, `health_map:read|write`, `dashboard:read`,
   `case:read`, `outcome_review:*`, `reassessment:*`, `red_flag:*`, and later ones), run the auth-service
   seed on that database: `cd apps/auth-service && bun run db:seed` (idempotent). Without it the new routes
   answer 403 for every token.
3. **Timers.** The three daily job timers (section 11: reassessment scan, outcomes compute, consent scan) are not
   installed by any deploy; Milan installs them from `infrastructure/ops/`.
4. **Migration 0019 (performance, M-W13-1).** Six indexes (all `IF NOT EXISTS`, none locks writers for long at pilot size; on a
   table that already holds millions of rows create them with `CREATE INDEX CONCURRENTLY` by hand first) and one database
   setting: `ALTER DATABASE <db> SET jit = off`. The migration role must own the database for the setting; otherwise it raises a
   WARNING and the setting has to be put in the parameter group (RDS: `jit = 0`). Existing connections keep JIT on until they
   reconnect: restart user-provider after the migration. Why: docs/35-performance.md.

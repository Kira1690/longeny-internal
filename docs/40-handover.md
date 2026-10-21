# 40. Engineer handover

For an engineer who joins the backend and did not build it. Internal: this file lives in the private repository and is not part of the client's documentation set.
It points at the documents that hold the detail and does not repeat them. Written 2026-10-21 (card VG-W14-1 / handover); the plan-side companion, with the open
items by owner, is [plan/rro/week-14-handover.md](../plan/rro/week-14-handover.md).

---

## 1. The rules that come first

| Rule | Detail | Source |
|---|---|---|
| **Two repositories** | `longeny-internal/` (this one) is private, always ahead of Trello, and **is never deployed**. `BraveLabs/` is the client's repository: it receives work one Trello card at a time, after the card is verified Done here. `BraveLabs/` is never ahead of Trello | root `CLAUDE.md` "The Two-Repo Rule" |
| **Sibling folders** | `../BraveLabs/` (client repo), `../bravelabs-agent/` (Python AI agent), `../prep/` (planning: the XLS, `planning/`, `implementation/`, `testing/`), `../internal-notes/` (internal-only notes, AWS helpers; never committed to the client repo), `../trello/` (board scripts), `../pemKey/` (SSH keys, gitignored) | root `CLAUDE.md` "Folder Layout" |
| **Client repo content** | no mention of Claude, AI assistance or Anthropic anywhere (commits, comments, docs, file names); no internal progress, test logs or `internal-notes/` content; commit messages are one plain line describing the shipped card | root `CLAUDE.md` "Client Repo Content Rules" |
| **Commits** | no AI co-author trailer in either repo; the author identity matches the role that did the work (Backend work as the backend developer, infrastructure as DevOps). Git author "Kira" is the backend developer; do not re-author | root `CLAUDE.md` "Team & Attribution" |
| **Scope** | work is driven by the Gantt XLS, then the Trello board; the board holds only the current week; do not pull future-week cards forward; sprint caps 6 h/day, 35 h/week per person, cards of at most 10 h | root `CLAUDE.md` "Weekly Trello Workflow" |
| **Gate before anything moves to the client repo** | `bun run typecheck` zero errors, `bun run lint` passing, the phase test plan for the touched area, the service boots and answers its health endpoint, infra cards verified on the dev box, then copy, re-run both in the client repo, push | root `CLAUDE.md` "Testing Gate Before Migrating" |
| **Secrets and AWS** | never committed. AWS access is **project-scoped**: `source ../internal-notes/aws/env.sh`; the machine's global `~/.aws` is a different account | root `CLAUDE.md` "Secrets & Infra" |
| **Python agent** | uses the conda environment the root `CLAUDE.md` names (`brave`) | root `CLAUDE.md` "Python Environment" |

Where things stand relative to the client repo today (migration folders) is in [the migration list](../plan/rro/week-14-v-w14-4-migration-list.md) section 2.3.

---

## 2. Repository layout (`longeny-internal/`)

| Path | What is in it |
|---|---|
| `apps/gateway` | the only process a browser talks to: proxy, auth layer, merged Swagger (`/docs`), aggregated `/health` and `/health/live` |
| `apps/auth-service` | credentials, sessions, JWT, RBAC (roles, permissions), OAuth; **seeds** roles and permissions (`src/db/seed.ts`) |
| `apps/user-provider-service` | the core: users, providers, profiles (multi-profile tenancy), caregiver and verified consent, care team, care plans, red flags, transitions, health map, dashboards, outcomes, admin console, marketplace, **GDPR export and erasure orchestrator**, the HMAC job routes |
| `apps/ai-content-service` | reports (upload, text layer, Textract OCR, parser, model extraction), biomarker reference and benchmarks, intake and RRO classification, domain engine, care plan draft, outcome narrative, usage metering |
| `apps/booking-service`, `apps/payment-service` | internal; never deployed to the dev box; absent by design (`GATEWAY_ABSENT_SERVICES`) |
| `packages/config` | **all environment schemas** (`src/env.ts`) and the production boot rules |
| `packages/middleware` | request context (WeakMap), auth guards, rate limits and their policy registry, trusted proxy, security headers, CORS, audit |
| `packages/{errors,events,openapi,types,utils,validators,chroma}` | error envelope, Redis pub/sub events, the `documented()` Swagger helper (`openapi/src/index.ts`), shared types, utilities (crypto, HMAC client), Zod validators, vector store client |
| `scripts/` | `run-e2e.sh` (the test runner), `perf-seed.ts` + `perf-seed/`, `load-test.ts` (docs/39), `security-scan.sh`, `security-stack.sh`, `gateway-route-audit.ts`, `audit-rate-limits.ts`, `baseline-migrations.ts` |
| `testing/` | shared test support (`real-api.ts`: base URLs, DB access, token helpers) and the cross-service security suites |
| `apps/*/test/` | the service e2e suites (`*.e2e.ts`, 51 of them at the time of writing) and unit tests (`*.test.ts`) |
| `infrastructure/` | `deploy/` (dev box hook and rollback), `ops/` (alert check, internal job client, timers), `s3/`, `textract/`, `docker/`, `terraform/` (draft, never applied), `DEPLOYMENT.md` |
| `docs/` | the reference documents (section 6) |
| `plan/rro/` | the execution plan, designs, week files and the gap register (section 7; **internal, never migrates to the client repo**) |

Every service: `src/config/`, `src/db/{schema.ts,migrations/,seed*.ts}`, `src/routes/` (Elysia), `src/controllers/`, `src/services/`, `src/gdpr/registry.ts` (what happens to every table at export and erasure).

---

## 3. The services and their ports

| Service | Repo default port | Variable | Database (local name) |
|---|---|---|---|
| gateway | 3000 | `GATEWAY_PORT` | none |
| auth | 3001 | `AUTH_SERVICE_PORT` | `longeny_auth` |
| user-provider | 3002 | `USER_PROVIDER_SERVICE_PORT` | `longeny_core` |
| booking | 3003 | `BOOKING_SERVICE_PORT` | `longeny_bookings` |
| ai-content | 3004 | `AI_CONTENT_SERVICE_PORT` | `longeny_ai_content` |
| payment | 3005 | `PAYMENT_SERVICE_PORT` | `longeny_payments` |
| AI agent (Python, `../bravelabs-agent`) | 8000 | `AI_AGENT_URL` in ai-content | none |

The dev box uses other ports (gateway 4001, auth 4002, user-provider 4003, ai-content 3004): see [the dev deploy runbook](../plan/rro/week-12-m-w12-1-dev-deploy-runbook.md) section 1.
Service-to-service calls are HMAC-signed (`X-Service-Name`, `X-Timestamp`, `X-Signature` over `METHOD\nPATH\nTIMESTAMP_MS\nsha256(body)`) and never pass through the gateway (`/internal/*` is 404 there).
Environment of every service, with the production rules: [the production runbook](../plan/rro/week-14-m-w14-1-production-runbook.md) section 2.

---

## 4. Running the stack locally

Two paths exist; use the second for anything that is not a first look.

**A. First look at one service** (auth only): [00-getting-started.md](./00-getting-started.md). Its own containers and ports, `drizzle-kit push`, then the auth service.

**B. The full stack, the way the test runner does it.**

1. `bun install` (Bun 1.2.18, `package.json`). Copy `.env.example` to `.env` and fill it; the runner stops with a message if `.env` is missing, and the suites need `JWT_ACCESS_SECRET` and `HMAC_SECRET`.
2. Four containers must be running (the runner checks and prints the `docker run` line for a missing one):

   | Container | What | Why |
   |---|---|---|
   | `w7pg` | the Postgres the runner and `.env` point at (the repo's local stack is Postgres 16 with pgvector; database names from `infrastructure/docker/init-databases.sql`) | real Postgres; the runner runs `psql` inside it to install the append-only triggers |
   | `w7redis` | Redis 7 | rate limits, token revocation, events |
   | `w7mail` | Mailpit (`axllent/mailpit`, SMTP 1026, web 8026) | suites read the delivered message out of it: a fake transport would let a broken send pass |
   | `w8s3` | LocalStack S3 with signature validation on (`localstack/localstack:3`, port 4566) | "S3 refused the upload" must be S3 checking the signed size and type |

3. Schemas: `cd apps/<service> && bunx drizzle-kit migrate` for user-provider, ai-content, booking, payment, auth (the runner does the first four and the auth seed; run auth's migrate yourself on a new database). Seeds: `cd apps/auth-service && bun run db:seed` (roles and permissions; **rerun whenever a permission is added**), and in ai-content `bun run db:seed-reference` and `bun run db:seed-rro-domain`. Details and order: [the migration list](../plan/rro/week-14-v-w14-4-migration-list.md) sections 3 and 10.
4. Start a service by hand: `cd apps/<service> && <PORT_VAR>=<port> bun run src/index.ts`; check `curl localhost:<port>/health`.
5. Quality commands from the root: `bun run typecheck` (turbo), `bun run lint` (Biome), `bun run test` (unit tests).

---

## 5. The end-to-end runner: `scripts/run-e2e.sh`

```bash
./scripts/run-e2e.sh                       # start what is needed, migrate, seed, run every suite in dependency order, stop what it started
./scripts/run-e2e.sh --keep                # leave the services running afterwards
./scripts/run-e2e.sh --real                # DRY RUN of the paid real-pipeline acceptance: prints the cost estimate, exits 0
./scripts/run-e2e.sh --real --yes-spend    # runs ONLY test/real-pipeline.e2e.ts against real Textract and Bedrock (paid)
```

* **Phase 1** migrates (user-provider, ai-content, booking, payment), seeds auth, installs the append-only triggers on core and ai-content. **Phase 2** starts auth 3001, user-provider 3002, booking 3003, ai-content 3004, payment 3005, gateway 3000, and extra instances where a suite needs a different setting (user-provider 3012 with `CONSENT_AUTO_REQUEST=false`, auth with a raised login limit). **Phase 3** runs the suites (auth first: the others trust its tokens) and prints pass/fail counts; it only stops services it started, so a dev server you already have on a port survives.
* **The foreign-process guard.** Bun lets two listeners share a port, and every service subscribes to the same Redis, so a Bun left over from an earlier session (another agent's ports, a `--keep` run) silently splits traffic and doubles event handling. The runner **refuses to start** while any `bun` process listens on a port in 3000-3099, 3190-3199 or 3961-3962, and prints the pids. Stop them (`kill <pid>`) and rerun. `healthy_service` also requires the `/health` body to name the expected service, because a plain 200 proves nothing.
* **What the runner exports for the services it starts** (so suites that make hundreds of requests from one account are not throttled): `LIMITS_MULTIPLIER=1000`, `TRUSTED_PROXY_CIDRS=127.0.0.1/32,::1/128`, `REPORT_READER_POLL_MS=300`, `REPORT_OCR_PROVIDER=fake`, `MAILPIT_URL=http://localhost:8026`. The dedicated rate-limit and proxy suites start their own instances without these and prove the production numbers.
* **One suite alone**: `AUTH_URL=http://localhost:3001 TEST_BASE_URL=http://localhost:<service port> bun run apps/<service>/test/<name>.e2e.ts` with `.env` sourced. `testing/real-api.ts` refuses to load without `CORE_DATABASE_URL`, `AUTH_DATABASE_URL` and `HMAC_SECRET`: the suites verify database-first. There is no supported mode against a remote box.
* **Paid runs.** `--real` is guarded: refused when `CI=true` (override `ALLOW_PAID_RUN_IN_CI=1`), refuses without `../internal-notes/aws/env.sh`, prints the estimate first, and aborts above `PIPELINE_COST_CEILING_USD` (default 3.00). The same rule is in code (`apps/ai-content-service/src/config/paid-run-guard.ts`). Report storage stays on LocalStack; only Textract and Bedrock are real. Do not run it without the user's explicit yes; approvals so far are recorded in CARRY-FORWARD D18 and D21.

---

## 6. How we test (summary)

The principle is binding for every card since Week 11: [../../prep/testing/README.md](../../prep/testing/README.md) "Testing improvement principle". In short:

* **Zero mock, zero stub, zero seeding.** A suite calls the real endpoint (through the gateway where one exists) with a **real token from a real login**, asserts status and body shape, **queries the real database** and cross-checks every field, confirms for updates and deletes that only the intended row changed, and checks side effects (audit row, PHI audit, transition row, notification log, metering row, S3 object, Mailpit message).
* **Negative cases are mandatory** for every route: wrong account (404), wrong role (403), no token (401), inactive profile, malformed body (400), and the cross-tenant case for every profile-scoped route.
* **No-seed policy.** Accounts, providers, profiles and team members are created through the same API calls a client would make; direct `INSERT` is allowed only for reference data no API creates (marker dictionary, reference tiers, domain config), with a comment saying so.
* **Real-pipeline acceptance.** A card that touches intake, reports, OCR, extraction, benchmarks, classification or scoring is accepted only when `apps/ai-content-service/test/real-pipeline.e2e.ts` passes on the original documents through real Textract and real Sonnet, with every reading, tier and domain score asserted against a gold expectation. Design: [plan/rro/real-pipeline.md](../plan/rro/real-pipeline.md). Rules-provider and fake-OCR suites are regression only.
* **Evidence**: a card's report names the suite, the count and the tables verified. Status codes alone are not finished.
* The per-card engineering gates (RBAC end to end, security, single source of truth, code quality): [plan/rro/00-engineering-standards.md](../plan/rro/00-engineering-standards.md).

---

## 7. Documentation index (pointers only)

* **`docs/README.md`** is the index (numbers 00 to 39 plus this file; 13 to 21 are unused). Start there for the "seven facts that apply to every route" table.
* Reference by topic: auth and tokens 01 to 04 and 09; AI and onboarding 05, 06, 10, 11, 12; profiles and consent 07, 08, 32; care team, plans, red flags, transitions 22 to 25; clinician surfaces 26, 27, 28; account holder 29, 34; outcomes and admin 30, 31; rate limits 33; **operators and security: 35 performance, 36 gateway routes, 37 GDPR export and erasure, 38 security review**; 39 load test (written by another session when this was prepared).
* `docs/delivered/` holds the earlier numbered set already handed to the client.
* Operations: [dev deploy runbook](../plan/rro/week-12-m-w12-1-dev-deploy-runbook.md), [production runbook](../plan/rro/week-14-m-w14-1-production-runbook.md), [migration list](../plan/rro/week-14-v-w14-4-migration-list.md), `infrastructure/DEPLOYMENT.md` (partly stale; see the dev runbook section 10).

---

## 8. The plan folder and the gap register (pointers)

All in [plan/rro/](../plan/rro/README.md); how to use them is in [week-14-handover.md](../plan/rro/week-14-handover.md): read **CARRY-FORWARD.md** first, append to **week-10-gaps.md** (never rewrite a row), find designs by name, find the scoring review and the clinical sign-off sheet. The decision register (D-numbers) is in CARRY-FORWARD.

---

## 9. Conventions and traps

| Convention | Why | Where |
|---|---|---|
| **Path parameters**: user-provider routes use `:id` (`/profiles/:id/...`); **ai-content profile routes use `:profileId`**. Elysia refuses to boot with `/profiles/:id/...` beside `/profiles/:profileId/...` in one service | boot failure | CARRY-FORWARD item 16 |
| **Per-request state lives in a `WeakMap` keyed on the `Request`** (`packages/middleware/src/request-context.ts`). Elysia's `.state()` is a singleton per instance, not per request; using it leaked one account's identity into another's concurrent request | cross-tenant exposure | that file's header |
| **Swagger bodies go through `documented()`** (`packages/openapi/src/index.ts`); if `_def` or `ZodNever` shows in a spec the route bypassed it | raw Zod internals leak into OpenAPI | docs/README |
| **Permissions are seeded, not migrated.** A release that adds a `permissionGuard('x:y')` must re-run the auth seed, then `bun run infrastructure/ops/verify-permissions.ts`; the e2e suites mint nothing that would catch a missing row | every correct request answered 403 | CARRY-FORWARD item 11 |
| **A new table needs an entry in its service's `src/gdpr/registry.ts`** in the same change; a table behind an append-only trigger needs `privileged: true`, an allow-list row in the service's migration, and the eraser exception in its guard function | the completeness test fails, naming the table | docs/37 section 7 |
| **Free text a person typed is personal data wherever it ends up** (audit metadata included): clear it in the registry or do not copy it there | the e2e sweeps every database for the run's marker text after an erasure | docs/37 section 7 |
| **Every route has a request budget from one registry** (`packages/middleware/src/rate-limit-policy.ts`, table in docs/33); production leaves every `LIMITS_*` unset | one place for the numbers | docs/33 |
| **The client's address comes from one function** (`trusted-proxy.ts`), never from reading `X-Forwarded-For` directly; six files that did are tracked (G185) | spoofable rate-limit key | docs/38 |
| **Config comes from `packages/config`**, not from `Bun.env` at the call site; service-owned settings are read beside the shared schema (`apps/user-provider-service/src/config/index.ts`) | typo fails at boot, not at request time | `env.ts` |
| **An explicit AWS credential beats an instance role, including a placeholder one.** ai-content hands over to the default chain when the keys are the placeholders (`config/aws.ts`); user-provider does not (gap G239) | silent wrong signing | CARRY-FORWARD item 10 |
| **Bun allows two listeners on one port**; a health body must name the service | traffic split silently | `run-e2e.sh` |
| **Presigned S3 uploads**: SDK 3.729+ needs `requestChecksumCalculation: 'WHEN_REQUIRED'`; size and type are enforced only if both are signed headers | uploads rejected | CARRY-FORWARD items 12 and 14 |
| **The classifier only suggests.** No AI-sourced `rro_transition` row may exist (DB CHECK `rro_transition_no_ai_source`, `NOT VALID` for old rows); a clinician confirms (framework section 13) | clinical safety | docs/24, G46 |
| **Migrations**: `drizzle-kit generate` then review the SQL; forward-only, no down files; all pending migrations of a service run in one transaction | | migration list section 2.2 |
| **No AI attribution** in the client repo; plain one-line commits describing the card | | root `CLAUDE.md` |

---

## 10. Where to look when something is wrong

Operations symptoms and first looks: [production runbook](../plan/rro/week-14-m-w14-1-production-runbook.md) section 16. The honest list of what is not done: the same file, section 17. The open decisions and gaps by owner: [week-14-handover.md](../plan/rro/week-14-handover.md) section 8.

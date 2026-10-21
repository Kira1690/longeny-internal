# Rate limits (V-W13-7)

Reference for frontend engineers and operators: which request budgets exist, how a client sees one, how to change one. Written for Week 13 card V-W13-7 "Rate limits"; spec lines: `week-11-domain-rro.md` ("Rate limits moved to Week 13 as V-W13-7"), G42, framework diagram "Shared infrastructure".

## What a client sees

A limit is a **fixed window** (default 60 seconds) counted per **account** (authenticated routes) or per **address** (public routes). Request number `limit + 1` inside the window is refused:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 37
X-RateLimit-Limit: 30
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 1792520213743

{ "success": false,
  "error": { "code": "RATE_LIMITED", "message": "Too many requests", "details": { "retryAfterSeconds": 37 } },
  "meta": { "timestamp": "2026-10-20T18:12:34.314Z", "requestId": "..." } }
```

* `Retry-After` is whole seconds and always equals `error.details.retryAfterSeconds`; wait that long, then retry.
* Every answer from a limited route (not only the 429) carries `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (epoch milliseconds). When several limiters guard one route (a read budget and a write budget, an address budget and an account budget) the headers describe the **tightest** one.
* The 429 body names nothing about the account or the resource: no id, no address, no data.
* A body that fails the route's schema (400) is answered before the limiter and does **not** use budget. Everything after that does, including 403/404 answers and ids the handler itself rejects: probing routes you cannot use spends your budget.
* A write budget (`writes only`) counts POST, PUT, PATCH and DELETE; the same router's reads are counted by the read budget and are not spent by it.
* Exempt: `GET /health`, `/docs`, and every HMAC-signed `/internal/*` route (service-to-service, authenticated by signature, no account to count). Those never carry the headers above.

## Where limits are defined

ONE module, `packages/middleware/src/rate-limit-policy.ts`. Every limiter in user-provider, auth and ai-content is `rateLimit(limit('<key>'))`; the keys and numbers are the table below, and `apps/user-provider-service/test/rate-limits.test.ts` fails if this table and the code disagree. The limiter itself is `packages/middleware/src/rate-limit.ts`; the Redis key rule (`ratelimit:<key>:account:<id>`, `ratelimit:<key>:ip:<address>` or, for HMAC service routes, `ratelimit:<key>:service:<name>`) is the single exported function `rateLimitKey`, and the address is decided by the single exported function `clientAddress`.

**Through the gateway.** A browser reaches these budgets through the gateway, which forwards the caller's address in `X-Forwarded-For` (the address the per-address budgets count) and passes the `X-RateLimit-*` headers back. The public verified-consent link routes (`/api/v1/consent/verify`, `/api/v1/consent/decline`) have no login and no auth middleware at the gateway; their budget is `consent-public` (20 a minute per address), proven through the gateway by `apps/gateway/test/gateway-routing.e2e.ts` (G144, docs/36-gateway-routes.md).

Not in the registry (kept as they were): `login` (login / forgot-password / reset-password, 5 per 15 minutes per address, `LOGIN_RATE_LIMIT_MAX`) and the gateway's own `gateway` budget (100 per minute per address, `RATE_LIMIT_MAX_REQUESTS` / `RATE_LIMIT_WINDOW_MS`).

### Environment overrides (`LIMITS_*`)

Production leaves all of these unset.

| Variable | Effect |
|---|---|
| `LIMITS_<KEY>_MAX` | Max for one entry. `<KEY>` is the key upper-cased with every non-alphanumeric character as `_`: `care-plans.write` is `LIMITS_CARE_PLANS_WRITE_MAX`. Always applies. |
| `LIMITS_<KEY>_WINDOW_MS` | Window for one entry. |
| `LIMITS_WINDOW_MS` | Window for every entry. **Test instances only**: the rate-limit suite uses 4000 to watch a window reset in seconds. |
| `LIMITS_MULTIPLIER` | Multiplies the max of every entry marked "V-W13-7" in the Added column (default 1). `scripts/run-e2e.sh` sets it to 1000 (`E2E_LIMITS_MULTIPLIER`) so the many suites that make hundreds of requests from one account are not throttled by limits they are not testing. Entries marked "earlier" ignore it: older suites assert them at their exact production number. |
| `CONSENT_PUBLIC_RATE_MAX`, `CONSENT_RESEND_RATE_MAX` | The older, narrower knobs for `consent-public` and `consent-resend`. Unset, the registry number applies. |
| `LOGIN_RATE_LIMIT_MAX` | The credential budget (login, forgot-password, reset-password). |

`apps/user-provider-service/test/rate-limits.e2e.ts` starts its **own** service instances without `LIMITS_MULTIPLIER`, so it proves the production numbers while the other suites run on relaxed instances.

## The registry

| Key | Limit | Window | Counted per | Counts | Kind | Added | Why |
|---|---|---|---|---|---|---|---|
| `profiles` | 120 | 60 s | account | every request | read | earlier | Profile routes; one account, any number of devices. |
| `care-plans` | 120 | 60 s | account | every request | read | earlier | Care plan routes. |
| `care-team` | 120 | 60 s | account | every request | read | earlier | Care team routes. |
| `care-team-mine` | 120 | 60 s | account | every request | read | earlier | Provider patient list. |
| `red-flags` | 120 | 60 s | account | every request | read | earlier | Red flag routes. |
| `care-plan-tasks` | 120 | 60 s | account | every request | read | earlier | Care plan task routes. |
| `clinician-notes` | 120 | 60 s | account | every request | read | earlier | Clinician note routes. |
| `check-ins` | 120 | 60 s | account | every request | read | earlier | Check-in routes. |
| `adherence` | 120 | 60 s | account | every request | read | earlier | Adherence reads. |
| `outcomes` | 120 | 60 s | account | every request | read | earlier | Stored per-period outcome reads. |
| `outcome-review` | 120 | 60 s | account | every request | read | earlier | Outcome review routes. |
| `reassessments` | 120 | 60 s | account | every request | read | earlier | Reassessment routes. |
| `rro-confirm` | 60 | 60 s | account | every request | sensitive-write | earlier | Physician confirm: lead only. |
| `transition-review` | 60 | 60 s | account | every request | heavy-read | earlier | Transition criteria evaluation reads several tables. |
| `case-detail` | 60 | 60 s | account | every request | heavy-read | earlier | Case detail fans out to every section. |
| `health-map` | 60 | 60 s | account | every request | heavy-read | earlier | Health map computes baseline, current and 90-day per domain. |
| `dashboard` | 60 | 60 s | account | every request | heavy-read | earlier | Dashboard assembles the health map and plan. |
| `reports` | 60 | 60 s | account | every request | heavy-read | earlier | Provider outcomes and adherence reports. |
| `admin-reports` | 60 | 60 s | account | every request | heavy-read | earlier | Admin aggregates across every profile. |
| `admin-console` | 60 | 60 s | account | every request | heavy-read | earlier | Admin console counts. |
| `consent-owner` | 120 | 60 s | account | every request | read | earlier | Verified consent: account holder routes. |
| `consent-resend` | 5 | 60 s | account | every request | sensitive-write | earlier | One re-send is allowed; the rest are refused cheaply. |
| `consent-public` | 20 | 60 s | ip | every request | public | earlier | Emailed link routes, no login: counted per address. |
| `profiles.write` | 30 | 60 s | account | writes only | write | V-W13-7 | Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script. |
| `care-plans.write` | 30 | 60 s | account | writes only | write | V-W13-7 | Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script. |
| `care-team.write` | 30 | 60 s | account | writes only | write | V-W13-7 | Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script. |
| `red-flags.write` | 30 | 60 s | account | writes only | write | V-W13-7 | Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script. |
| `care-review.write` | 30 | 60 s | account | writes only | write | V-W13-7 | Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script. |
| `care-tracking.write` | 30 | 60 s | account | writes only | write | V-W13-7 | Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script. |
| `rro-confirm.write` | 30 | 60 s | account | writes only | write | V-W13-7 | Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script. |
| `health-map.write` | 30 | 60 s | account | writes only | write | V-W13-7 | Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script. |
| `consent-request` | 10 | 60 s | account | every request | sensitive-write | V-W13-7 | Each request sends an email to a person who did not ask for one. |
| `users` | 120 | 60 s | account | every request | read | V-W13-7 | Own account routes. |
| `users.write` | 30 | 60 s | account | writes only | write | V-W13-7 | Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script. |
| `users.sensitive` | 5 | 60 s | account | every request | sensitive-write | V-W13-7 | Data export, portable export, erasure: expensive and irreversible. |
| `users.admin` | 60 | 60 s | account | every request | read | V-W13-7 | Admin user lookups. |
| `providers.public` | 120 | 60 s | ip | every request | public | V-W13-7 | Public provider listing, counted per address. |
| `providers.me` | 120 | 60 s | account | every request | read | V-W13-7 | Provider own routes. |
| `providers.write` | 30 | 60 s | account | writes only | write | V-W13-7 | Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script. |
| `marketplace.public` | 120 | 60 s | ip | every request | public | V-W13-7 | Public marketplace search, counted per address. |
| `marketplace.me` | 120 | 60 s | account | every request | read | V-W13-7 | Saved items and recommendations. |
| `marketplace.write` | 30 | 60 s | account | writes only | write | V-W13-7 | Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script. |
| `admin` | 120 | 60 s | account | every request | read | V-W13-7 | Admin moderation and analytics reads. |
| `admin.write` | 30 | 60 s | account | writes only | write | V-W13-7 | Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script. |
| `progress` | 120 | 60 s | account | every request | read | V-W13-7 | Progress tracking reads. |
| `progress.write` | 60 | 60 s | account | writes only | write | V-W13-7 | Logging entries and habit check-ins can be rapid taps. |
| `provider-onboarding` | 120 | 60 s | account | every request | read | V-W13-7 | Provider onboarding form reads. |
| `provider-onboarding.write` | 30 | 60 s | account | writes only | write | V-W13-7 | Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script. |
| `provider-onboarding.admin` | 60 | 60 s | account | every request | read | V-W13-7 | Admin onboarding review. |
| `auth.register` | 20 | 60 s | ip | every request | credential | V-W13-7 | Account creation per address. |
| `auth.refresh` | 60 | 60 s | ip | every request | credential | V-W13-7 | Token refresh per address. |
| `auth.logout` | 60 | 60 s | ip | every request | credential | V-W13-7 | Logout per address. |
| `auth.oauth` | 20 | 60 s | ip | every request | credential | V-W13-7 | Google sign-in per address. |
| `auth.verify-email` | 20 | 60 s | ip | every request | credential | V-W13-7 | Email verification token guessing, per address. |
| `auth.verify-token` | 60 | 60 s | ip | every request | credential | V-W13-7 | Token introspection per address. |
| `auth.change-password` | 5 | 60 s | account | every request | sensitive-write | V-W13-7 | The current password is the guess target. |
| `auth.account` | 120 | 60 s | account | every request | read | V-W13-7 | Authenticated account routes (sessions, consents, logout-all). |
| `auth.rbac` | 60 | 60 s | account | every request | read | V-W13-7 | Role and permission reads (admin). |
| `auth.rbac.write` | 10 | 60 s | account | writes only | sensitive-write | V-W13-7 | Role and permission changes decide who can do what: 10 a minute. |
| `auth.admin` | 60 | 60 s | account | every request | read | V-W13-7 | Admin audit log. |
| `ai.generate` | 10 | 60 s | account | writes only | ai | V-W13-7 | Each call is a model call (cost and latency): 10 a minute per account. |
| `ai.converse` | 20 | 60 s | account | writes only | ai | V-W13-7 | A conversation turn is a model call, but people reply in bursts: 20 a minute. |
| `ai.admin` | 10 | 60 s | account | writes only | ai | V-W13-7 | Admin embedding generation and prompt edits. |
| `care_plan.draft` | 6 | 60 s | account | every request | ai | earlier | Care plan draft: a model call per request, refusals counted too. |
| `outcome.narrative` | 6 | 60 s | account | every request | ai | earlier | Outcome review narrative: a model call per request. |
| `outcome.narrative.list` | 60 | 60 s | account | every request | read | earlier | Stored narrative list. |
| `rro.domain_classification` | 30 | 60 s | account | every request | ai | earlier | Domain classification: a model call per request. |
| `report_sections.generate` | 10 | 60 s | account | every request | ai | earlier | Section generation: a model call per request. |
| `readings.extract` | 10 | 60 s | account | every request | ai | earlier | Biomarker extraction: parser plus model fallback. |
| `reports.declare` | 10 | 60 s | account | every request | write | earlier | Declaring a report creates an upload. |
| `reports.complete` | 20 | 60 s | account | every request | write | earlier | Completing an upload starts reading. |
| `reports.retry` | 10 | 60 s | account | every request | write | earlier | Retry re-runs OCR. |
| `reports.download` | 30 | 60 s | account | every request | read | earlier | Presigned download links. |
| `intake` | 60 | 60 s | account | every request | write | earlier | Intake submission is the input to a paid model call. |
| `ai-content.read` | 120 | 60 s | account | every request | read | V-W13-7 | Document, session and notification reads. |
| `ai-content.write` | 30 | 60 s | account | writes only | write | V-W13-7 | Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script. |
| `internal-ai.classify` | 60 | 60 s | service | every request | ai | V-W13-7 | Service call, a model call per request: 60 a minute per calling service. |
| `internal-ai.summary` | 60 | 60 s | service | every request | ai | V-W13-7 | Service call, a model call per request: 60 a minute per calling service. |
| `rro-ai.read` | 60 | 60 s | account | every request | read | V-W13-7 | Stored classification and summary reads. |

## Every route

Generated from the compiled route tables of the running code (`bun run scripts/audit-rate-limits.ts <service> --markdown`, run with no `LIMITS_*` set), not from the route files. "Limited before V-W13-7" says whether the route already had a limiter before this card: **NO** rows are the gaps this card closed.

### user-provider-service

| Route | Limiter key | Limit / window | Counted per | Limited before V-W13-7 |
|---|---|---|---|---|
| `GET /docs` | none | exempt (liveness or documentation) | - | exempt |
| `GET /docs/json` | none | exempt (liveness or documentation) | - | exempt |
| `GET /health` | none | exempt (liveness or documentation) | - | exempt |
| `GET /users/me` | `users` + `users.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PUT /users/me` | `users` + `users.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `DELETE /users/me` | `users` + `users.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /users/me/avatar` | `users` + `users.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /users/me/health-profile` | `users` + `users.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PUT /users/me/health-profile` | `users` + `users.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /users/me/preferences` | `users` + `users.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PUT /users/me/preferences` | `users` + `users.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /users/me/onboarding` | `users` + `users.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /users/me/onboarding` | `users` + `users.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /users/me/onboarding/complete` | `users` + `users.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /users/me/consents` | `users` + `users.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /users/me/data-export` | `users` + `users.write` + `users.sensitive` | 120/1 min + 30/1 min writes + 5/1 min | account | **NO** |
| `POST /users/me/data-export/portable` | `users` + `users.write` + `users.sensitive` | 120/1 min + 30/1 min writes + 5/1 min | account | **NO** |
| `DELETE /users/me/gdpr-erase` | `users` + `users.write` + `users.sensitive` | 120/1 min + 30/1 min writes + 5/1 min | account | **NO** |
| `GET /users/me/gdpr-erase` | `users` + `users.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /users/me/gdpr-erase/cancel` | `users` + `users.write` + `users.sensitive` | 120/1 min + 30/1 min writes + 5/1 min | account | **NO** |
| `GET /users/:id` | `users` + `users.write` + `users.admin` | 120/1 min + 30/1 min writes + 60/1 min | account | **NO** |
| `GET /users` | `users` + `users.write` + `users.admin` | 120/1 min + 30/1 min writes + 60/1 min | account | **NO** |
| `GET /providers/categories` | `providers.public` | 120/1 min | ip | **NO** |
| `GET /providers` | `providers.public` | 120/1 min | ip | **NO** |
| `GET /providers/:id` | `providers.public` | 120/1 min | ip | **NO** |
| `GET /providers/:id/slots` | `providers.public` | 120/1 min | ip | **NO** |
| `GET /providers/:id/programs` | `providers.public` | 120/1 min | ip | **NO** |
| `GET /providers/:id/products` | `providers.public` | 120/1 min | ip | **NO** |
| `GET /providers/:id/availability` | `providers.public` | 120/1 min | ip | **NO** |
| `POST /providers/register` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `GET /providers/me` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `PUT /providers/me` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `POST /providers/me/verification` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `GET /providers/me/availability` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `PUT /providers/me/availability` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `POST /providers/me/availability/overrides` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `DELETE /providers/me/availability/overrides/:id` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `GET /providers/me/programs` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `POST /providers/me/programs` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `PUT /providers/me/programs/:id` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `DELETE /providers/me/programs/:id` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `POST /providers/me/products` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `PUT /providers/me/products/:id` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `DELETE /providers/me/products/:id` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `GET /providers/me/products` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `GET /providers/me/stats` | `providers.public` + `providers.me` + `providers.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `GET /marketplace/search` | `marketplace.public` | 120/1 min | ip | **NO** |
| `GET /marketplace/search/suggestions` | `marketplace.public` | 120/1 min | ip | **NO** |
| `GET /marketplace/featured` | `marketplace.public` | 120/1 min | ip | **NO** |
| `GET /marketplace/trending` | `marketplace.public` | 120/1 min | ip | **NO** |
| `GET /marketplace/providers` | `marketplace.public` | 120/1 min | ip | **NO** |
| `GET /marketplace/providers/:slug` | `marketplace.public` | 120/1 min | ip | **NO** |
| `GET /marketplace/programs` | `marketplace.public` | 120/1 min | ip | **NO** |
| `GET /marketplace/programs/:id` | `marketplace.public` | 120/1 min | ip | **NO** |
| `GET /marketplace/products` | `marketplace.public` | 120/1 min | ip | **NO** |
| `GET /marketplace/products/:id` | `marketplace.public` | 120/1 min | ip | **NO** |
| `GET /marketplace/categories` | `marketplace.public` | 120/1 min | ip | **NO** |
| `GET /marketplace/categories/:slug` | `marketplace.public` | 120/1 min | ip | **NO** |
| `GET /marketplace/facets` | `marketplace.public` | 120/1 min | ip | **NO** |
| `GET /marketplace/recommendations` | `marketplace.public` + `marketplace.me` + `marketplace.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `POST /marketplace/saved` | `marketplace.public` + `marketplace.me` + `marketplace.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `GET /marketplace/saved` | `marketplace.public` + `marketplace.me` + `marketplace.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `DELETE /marketplace/saved/:id` | `marketplace.public` + `marketplace.me` + `marketplace.write` | 120/1 min + 120/1 min + 30/1 min writes | ip + account | **NO** |
| `GET /admin/dashboard` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/providers/pending` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/providers` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PATCH /admin/providers/:id/status` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /admin/providers/:id/verify` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PUT /admin/providers/:id/suspend` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/users` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/users/:id` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PATCH /admin/users/:id/status` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/programs` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PATCH /admin/programs/:id/status` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/moderation` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PATCH /admin/moderation/:id` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/analytics/overview` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/analytics/users` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/analytics/revenue` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/analytics/bookings` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/analytics/ai` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/analytics/providers` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/settings` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PUT /admin/settings` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /admin/reports/export` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/content-flags` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PUT /admin/content-flags/:id` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/audit-logs` | `admin` + `admin.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /progress/dashboard` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `POST /progress/entries` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `GET /progress/entries` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `DELETE /progress/entries/:id` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `POST /progress/habits` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `GET /progress/habits` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `PUT /progress/habits/:id` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `DELETE /progress/habits/:id` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `POST /progress/habits/:id/checkin` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `GET /progress/habits/:id/history` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `GET /progress/achievements` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `GET /progress/trends` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `POST /progress/goals` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `GET /progress/goals` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `PUT /progress/goals/:id` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `PUT /progress/goals/:id/progress` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `POST /progress/reviews` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `GET /progress/reviews` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `GET /progress/reviews/provider/:providerId` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `PUT /progress/reviews/:id` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `DELETE /progress/reviews/:id` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `POST /progress/reviews/:id/response` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `POST /progress/reviews/:id/helpful` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `POST /progress/reminders` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `GET /progress/reminders` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `PUT /progress/reminders/:id` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `DELETE /progress/reminders/:id` | `progress` + `progress.write` | 120/1 min + 60/1 min writes | account | **NO** |
| `GET /profiles` | `profiles` + `profiles.write` | 120/1 min + 30/1 min writes | account | yes (`profiles`) |
| `POST /profiles` | `profiles` + `profiles.write` | 120/1 min + 30/1 min writes | account | yes (`profiles`) |
| `GET /profiles/:id` | `profiles` + `profiles.write` | 120/1 min + 30/1 min writes | account | yes (`profiles`) |
| `PATCH /profiles/:id` | `profiles` + `profiles.write` | 120/1 min + 30/1 min writes | account | yes (`profiles`) |
| `DELETE /profiles/:id` | `profiles` + `profiles.write` | 120/1 min + 30/1 min writes | account | yes (`profiles`) |
| `POST /profiles/:id/activate` | `profiles` + `profiles.write` | 120/1 min + 30/1 min writes | account | yes (`profiles`) |
| `POST /profiles/:id/consent` | `profiles` + `profiles.write` | 120/1 min + 30/1 min writes | account | yes (`profiles`) |
| `GET /profiles/:id/consent` | `profiles` + `profiles.write` | 120/1 min + 30/1 min writes | account | yes (`profiles`) |
| `GET /profiles/:id/rro-state` | `profiles` + `profiles.write` | 120/1 min + 30/1 min writes | account | yes (`profiles`) |
| `POST /profiles/:id/notification-targets` | `profiles` + `profiles.write` | 120/1 min + 30/1 min writes | account | yes (`profiles`) |
| `GET /profiles/:id/notifications` | `profiles` + `profiles.write` | 120/1 min + 30/1 min writes | account | yes (`profiles`) |
| `GET /internal/users/by-auth/:authId` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/users/:id` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/users/:id/health-profile` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/providers` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/providers/:id` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/providers/:id/full` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/providers/:id/availability` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/gdpr/user-data/:userId` | none | HMAC-signed service call: exempt by design | - | exempt |
| `DELETE /internal/gdpr/user-data/:userId` | none | HMAC-signed service call: exempt by design | - | exempt |
| `POST /internal/profiles/resolve` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/profiles/:profileId/rro-state` | none | HMAC-signed service call: exempt by design | - | exempt |
| `POST /internal/rro-state/transition` | none | HMAC-signed service call: exempt by design | - | exempt |
| `POST /internal/rro-state/suggestion` | none | HMAC-signed service call: exempt by design | - | exempt |
| `POST /internal/notify/profile` | none | HMAC-signed service call: exempt by design | - | exempt |
| `POST /profiles/:id/consent-verification` | `consent-owner` + `consent-request` | 120/1 min + 10/1 min | account | yes (`consent-owner`) |
| `GET /profiles/:id/consent-verification` | `consent-owner` | 120/1 min | account | yes (`consent-owner`) |
| `POST /profiles/:id/consent-verification/resend` | `consent-owner` + `consent-resend` | 120/1 min + 5/1 min | account | yes (`consent-owner`, `consent-resend`) |
| `GET /consent/verify` | `consent-public` | 20/1 min | ip | yes (`consent-public`) |
| `POST /consent/verify` | `consent-public` | 20/1 min | ip | yes (`consent-public`) |
| `POST /consent/decline` | `consent-public` | 20/1 min | ip | yes (`consent-public`) |
| `POST /internal/consent-scan` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/profiles/:profileId/consent-gate` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /profiles/:id/care-team` | `care-team` + `care-team.write` | 120/1 min + 30/1 min writes | account | yes (`care-team`) |
| `POST /profiles/:id/care-team` | `care-team` + `care-team.write` | 120/1 min + 30/1 min writes | account | yes (`care-team`) |
| `POST /profiles/:id/care-team/change` | `care-team` + `care-team.write` | 120/1 min + 30/1 min writes | account | yes (`care-team`) |
| `POST /profiles/:id/care-team/:mid/consent` | `care-team` + `care-team.write` | 120/1 min + 30/1 min writes | account | yes (`care-team`) |
| `PATCH /profiles/:id/care-team/:mid` | `care-team` + `care-team.write` | 120/1 min + 30/1 min writes | account | yes (`care-team`) |
| `DELETE /profiles/:id/care-team/:mid` | `care-team` + `care-team.write` | 120/1 min + 30/1 min writes | account | yes (`care-team`) |
| `GET /care-team/my-patients` | `care-team-mine` | 120/1 min | account | yes (`care-team-mine`) |
| `POST /profiles/:id/rro-state/confirm` | `rro-confirm` + `rro-confirm.write` | 60/1 min + 30/1 min writes | account | yes (`rro-confirm`) |
| `POST /profiles/:id/red-flags` | `red-flags` + `red-flags.write` | 120/1 min + 30/1 min writes | account | yes (`red-flags`) |
| `GET /profiles/:id/red-flags` | `red-flags` + `red-flags.write` | 120/1 min + 30/1 min writes | account | yes (`red-flags`) |
| `POST /profiles/:id/red-flags/:flagId/clear` | `red-flags` + `red-flags.write` | 120/1 min + 30/1 min writes | account | yes (`red-flags`) |
| `GET /profiles/:id/rro-state/transition-review` | `transition-review` | 60/1 min | account | yes (`transition-review`) |
| `GET /profiles/:id/case` | `case-detail` | 60/1 min | account | yes (`case-detail`) |
| `GET /profiles/:id/health-map` | `health-map` + `health-map.write` | 60/1 min + 30/1 min writes | account | yes (`health-map`) |
| `PUT /profiles/:id/health-map/goals/:domain` | `health-map` + `health-map.write` | 60/1 min + 30/1 min writes | account | yes (`health-map`) |
| `GET /dashboard` | `dashboard` | 60/1 min | account | yes (`dashboard`) |
| `GET /profiles/:id/dashboard` | `dashboard` | 60/1 min | account | yes (`dashboard`) |
| `GET /providers/me/reports/transitions` | `reports` | 60/1 min | account | yes (`reports`) |
| `GET /providers/me/reports/adherence` | `reports` | 60/1 min | account | yes (`reports`) |
| `GET /admin/reports/outcomes` | `admin-reports` | 60/1 min | account | yes (`admin-reports`) |
| `GET /admin/console/summary` | `admin-console` | 60/1 min | account | yes (`admin-console`) |
| `GET /admin/console/providers` | `admin-console` | 60/1 min | account | yes (`admin-console`) |
| `GET /admin/console/audit` | `admin-console` | 60/1 min | account | yes (`admin-console`) |
| `GET /profiles/:id/outcome-review` | `outcome-review` + `care-review.write` | 120/1 min + 30/1 min writes | account | yes (`outcome-review`) |
| `POST /profiles/:id/outcome-review` | `outcome-review` + `care-review.write` | 120/1 min + 30/1 min writes | account | yes (`outcome-review`) |
| `GET /profiles/:id/reassessments` | `reassessments` + `care-review.write` | 120/1 min + 30/1 min writes | account | yes (`reassessments`) |
| `POST /profiles/:id/reassessments/:rid/done` | `reassessments` + `care-review.write` | 120/1 min + 30/1 min writes | account | yes (`reassessments`) |
| `POST /internal/profiles/:profileId/reassessment-trigger` | none | HMAC-signed service call: exempt by design | - | exempt |
| `POST /internal/reassessment-scan` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/profiles/:profileId/provider-access` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /profiles/:id/care-plans` | `care-plans` + `care-plans.write` | 120/1 min + 30/1 min writes | account | yes (`care-plans`) |
| `POST /profiles/:id/care-plans` | `care-plans` + `care-plans.write` | 120/1 min + 30/1 min writes | account | yes (`care-plans`) |
| `GET /profiles/:id/care-plans/:planId` | `care-plans` + `care-plans.write` | 120/1 min + 30/1 min writes | account | yes (`care-plans`) |
| `GET /profiles/:id/care-plans/:planId/versions/:version` | `care-plans` + `care-plans.write` | 120/1 min + 30/1 min writes | account | yes (`care-plans`) |
| `PUT /profiles/:id/care-plans/:planId` | `care-plans` + `care-plans.write` | 120/1 min + 30/1 min writes | account | yes (`care-plans`) |
| `POST /profiles/:id/care-plans/:planId/approve` | `care-plans` + `care-plans.write` | 120/1 min + 30/1 min writes | account | yes (`care-plans`) |
| `POST /profiles/:id/care-plans/:planId/archive` | `care-plans` + `care-plans.write` | 120/1 min + 30/1 min writes | account | yes (`care-plans`) |
| `GET /internal/profiles/:profileId/care-plan/active` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/profiles/:profileId/care-plan/draft-state` | none | HMAC-signed service call: exempt by design | - | exempt |
| `POST /internal/profiles/:profileId/care-plan/draft` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /profiles/:id/care-plan/tasks` | `care-plan-tasks` + `care-tracking.write` | 120/1 min + 30/1 min writes | account | yes (`care-plan-tasks`) |
| `POST /profiles/:id/clinician-notes` | `clinician-notes` + `care-tracking.write` | 120/1 min + 30/1 min writes | account | yes (`clinician-notes`) |
| `GET /profiles/:id/clinician-notes` | `clinician-notes` + `care-tracking.write` | 120/1 min + 30/1 min writes | account | yes (`clinician-notes`) |
| `POST /profiles/:id/check-ins` | `check-ins` + `care-tracking.write` | 120/1 min + 30/1 min writes | account | yes (`check-ins`) |
| `GET /profiles/:id/check-ins` | `check-ins` + `care-tracking.write` | 120/1 min + 30/1 min writes | account | yes (`check-ins`) |
| `GET /profiles/:id/adherence` | `adherence` + `care-tracking.write` | 120/1 min + 30/1 min writes | account | yes (`adherence`) |
| `GET /profiles/:id/outcomes` | `outcomes` + `care-tracking.write` | 120/1 min + 30/1 min writes | account | yes (`outcomes`) |
| `POST /internal/check-ins/run-reminders` | none | HMAC-signed service call: exempt by design | - | exempt |
| `POST /internal/outcomes/compute` | none | HMAC-signed service call: exempt by design | - | exempt |
| `POST /providers/me/onboarding/init` | `provider-onboarding` + `provider-onboarding.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /providers/me/onboarding/` | `provider-onboarding` + `provider-onboarding.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /providers/me/onboarding/progress` | `provider-onboarding` + `provider-onboarding.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /providers/me/onboarding/sections/:section` | `provider-onboarding` + `provider-onboarding.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PUT /providers/me/onboarding/sections/:section` | `provider-onboarding` + `provider-onboarding.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /providers/me/onboarding/submit` | `provider-onboarding` + `provider-onboarding.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /providers/me/onboarding/upload-url` | `provider-onboarding` + `provider-onboarding.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /admin/onboarding/` | `provider-onboarding.admin` | 60/1 min | account | **NO** |
| `GET /admin/onboarding/:providerId` | `provider-onboarding.admin` | 60/1 min | account | **NO** |
| `GET /admin/onboarding/:providerId/documents` | `provider-onboarding.admin` | 60/1 min | account | **NO** |
| `GET /admin/onboarding/:providerId/checks` | `provider-onboarding.admin` | 60/1 min | account | **NO** |
| `PUT /admin/onboarding/:providerId/checks` | `provider-onboarding.admin` | 60/1 min | account | **NO** |
| `PUT /admin/onboarding/:providerId/status` | `provider-onboarding.admin` | 60/1 min | account | **NO** |

### ai-content-service

| Route | Limiter key | Limit / window | Counted per | Limited before V-W13-7 |
|---|---|---|---|---|
| `GET /docs` | none | exempt (liveness or documentation) | - | exempt |
| `GET /docs/json` | none | exempt (liveness or documentation) | - | exempt |
| `GET /health` | none | exempt (liveness or documentation) | - | exempt |
| `POST /ai/onboarding/start` | `ai.converse` + `ai-content.read` | 20/1 min writes + 120/1 min | account | **NO** |
| `POST /ai/onboarding/step` | `ai.converse` + `ai-content.read` | 20/1 min writes + 120/1 min | account | **NO** |
| `GET /ai/onboarding/session/:id` | `ai.converse` + `ai-content.read` | 20/1 min writes + 120/1 min | account | **NO** |
| `POST /ai/sessions/start` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /ai/sessions/history` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /ai/sessions/:id` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /ai/provider/profile` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /ai/provider/profile/:id` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /ai/provider/profiles` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PUT /ai/provider/profile/:id/deactivate` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /ai/kb/upload` | `ai.generate` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `GET /ai/kb/status/:jobId` | `ai.generate` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `POST /ai/patient/query` | `ai.generate` | 10/1 min writes | account | **NO** |
| `GET /ai/recommendations/` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /ai/recommendations/providers` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /ai/recommendations/programs` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /ai/recommendations/products` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /ai/recommendations/:id/feedback` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /ai/documents/prescription` | `ai.generate` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `POST /ai/documents/nutrition-plan` | `ai.generate` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `POST /ai/documents/training-plan` | `ai.generate` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `GET /ai/documents/` | `ai.generate` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `GET /ai/documents/:id` | `ai.generate` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `PATCH /ai/documents/:id/finalize` | `ai.generate` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `POST /ai/documents/:id/share` | `ai.generate` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `GET /ai/documents/:id/download` | `ai.generate` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `POST /ai/embeddings/generate` | `ai.admin` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `GET /ai/embeddings/status` | `ai.admin` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `GET /ai/usage` | `ai.admin` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `GET /ai/prompts` | `ai.admin` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `PUT /ai/prompts/:id` | `ai.admin` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `GET /documents/shared-with-me` | `ai-content.read` | 120/1 min | account | **NO** |
| `GET /documents/provider/:providerId/accessible` | `ai-content.read` | 120/1 min | account | **NO** |
| `GET /documents/tags` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /documents/timeline` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /documents/upload` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /documents/` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /documents/:id` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PUT /documents/:id` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /documents/:id/download` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /documents/:id/access-log` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `DELETE /documents/:id` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `DELETE /documents/:id/share/:grantId` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /documents/:id/tags` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `DELETE /documents/:id/tags/:tag` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /documents/:id/share` | `ai-content.write` | 30/1 min writes | account | **NO** |
| `POST /profiles/:profileId/reports` | `reports.declare` | 10/1 min | account | yes (`reports.declare`) |
| `GET /profiles/:profileId/reports` | `ai-content.read` | 120/1 min | account | **NO** |
| `POST /reports/:reportId/complete` | `reports.complete` | 20/1 min | account | yes (`reports.complete`) |
| `GET /reports/:reportId/download` | `reports.download` | 30/1 min | account | yes (`reports.download`) |
| `GET /reports/:reportId/text` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /reports/:reportId/ocr/retry` | `reports.retry` | 10/1 min | account | yes (`reports.retry`) |
| `GET /reports/:reportId/access-log` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /reports/:reportId` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PATCH /reports/:reportId` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `DELETE /reports/:reportId` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /reports/:reportId/extract` | `readings.extract` | 10/1 min | account | yes (`readings.extract`) |
| `GET /reports/:reportId/readings` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /profiles/:profileId/benchmarks` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /profiles/:profileId/readings` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PATCH /readings/:readingId` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /readings/:readingId/confirm` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /readings/:readingId/reject` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /biomarkers/panels` | `ai-content.read` | 120/1 min | account | **NO** |
| `GET /biomarkers/reference` | `ai-content.read` | 120/1 min | account | **NO** |
| `POST /reports/:reportId/sections/generate` | `report_sections.generate` | 10/1 min | account | yes (`report_sections.generate`) |
| `GET /reports/:reportId/sections` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /internal/embeddings/generate` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/gdpr/user-data/:userId` | none | HMAC-signed service call: exempt by design | - | exempt |
| `DELETE /internal/gdpr/user-data/:userId` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/usage/reports/:reportId` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/usage/profiles/:profileId` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/usage/summary` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/classifications/:id` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/profiles/:profileId/classifications` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/profiles/:profileId/case-read` | none | HMAC-signed service call: exempt by design | - | exempt |
| `POST /internal/classifications/latest-dates` | none | HMAC-signed service call: exempt by design | - | exempt |
| `POST /internal/reports/:reportId/extract` | none | HMAC-signed service call: exempt by design | - | exempt |
| `POST /ai/matching/match` | `ai.generate` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `GET /ai/matching/match/:matchId` | `ai.generate` + `ai-content.read` | 10/1 min writes + 120/1 min | account | **NO** |
| `POST /ai/post-onboarding/start` | `ai.converse` | 20/1 min writes | account | **NO** |
| `POST /ai/post-onboarding/step` | `ai.converse` | 20/1 min writes | account | **NO** |
| `POST /ai/scheduling/check` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /ai/scheduling/book` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /ai/scheduling/:id` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `GET /ai/notifications/pending` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `PUT /ai/notifications/:id/status` | `ai-content.read` + `ai-content.write` | 120/1 min + 30/1 min writes | account | **NO** |
| `POST /intake` | `intake` | 60/1 min | account | yes (`intake`) |
| `GET /intake/:profileId` | `intake` | 60/1 min | account | yes (`intake`) |
| `GET /intake/:profileId/history` | `intake` | 60/1 min | account | yes (`intake`) |
| `POST /internal/ai/classify` | `internal-ai.classify` | 60/1 min | service | **NO** |
| `POST /internal/ai/summary` | `internal-ai.summary` | 60/1 min | service | **NO** |
| `GET /rro/:profileId/classification` | `rro-ai.read` | 60/1 min | account | **NO** |
| `GET /rro/:profileId/summary` | `rro-ai.read` | 60/1 min | account | **NO** |
| `POST /profiles/:profileId/rro/domain-classification` | `rro.domain_classification` | 30/1 min | account | yes (`rro.domain_classification`) |
| `POST /profiles/:profileId/care-plan/draft` | `care_plan.draft` | 6/1 min | account | yes (`care_plan.draft`) |
| `POST /profiles/:profileId/outcome-review/narrative` | `outcome.narrative` | 6/1 min | account | yes (`outcome.narrative`) |
| `GET /profiles/:profileId/outcome-review/narratives` | `outcome.narrative.list` | 60/1 min | account | yes (`outcome.narrative.list`) |

### auth-service

| Route | Limiter key | Limit / window | Counted per | Limited before V-W13-7 |
|---|---|---|---|---|
| `GET /docs` | none | exempt (liveness or documentation) | - | exempt |
| `GET /docs/json` | none | exempt (liveness or documentation) | - | exempt |
| `GET /health` | none | exempt (liveness or documentation) | - | exempt |
| `POST /auth/register` | `auth.register` | 20/1 min | ip | **NO** |
| `POST /auth/login` | `login` | 5/15 min | ip | yes (`login`) |
| `POST /auth/refresh` | `auth.refresh` | 60/1 min | ip | **NO** |
| `POST /auth/logout` | `auth.logout` | 60/1 min | ip | **NO** |
| `POST /auth/google` | `auth.oauth` | 20/1 min | ip | **NO** |
| `POST /auth/oauth/google` | `auth.oauth` | 20/1 min | ip | **NO** |
| `POST /auth/verify-email` | `auth.verify-email` | 20/1 min | ip | **NO** |
| `POST /auth/forgot-password` | `login` | 5/15 min | ip | yes (`login`) |
| `POST /auth/reset-password` | `login` | 5/15 min | ip | yes (`login`) |
| `POST /auth/verify-token` | `auth.verify-token` | 60/1 min | ip | **NO** |
| `POST /auth/logout-all` | `auth.account` | 120/1 min | account | **NO** |
| `POST /auth/change-password` | `auth.account` + `auth.change-password` | 120/1 min + 5/1 min | account | **NO** |
| `GET /auth/sessions` | `auth.account` | 120/1 min | account | **NO** |
| `DELETE /auth/sessions/:id` | `auth.account` | 120/1 min | account | **NO** |
| `GET /auth/consents` | `auth.account` | 120/1 min | account | **NO** |
| `POST /auth/consents` | `auth.account` | 120/1 min | account | **NO** |
| `DELETE /auth/consents/:type` | `auth.account` | 120/1 min | account | **NO** |
| `GET /auth/audit-log` | `auth.account` + `auth.admin` | 120/1 min + 60/1 min | account | **NO** |
| `GET /auth/roles` | `auth.rbac` + `auth.rbac.write` | 60/1 min + 10/1 min writes | account | **NO** |
| `POST /auth/roles` | `auth.rbac` + `auth.rbac.write` | 60/1 min + 10/1 min writes | account | **NO** |
| `GET /auth/roles/:id/permissions` | `auth.rbac` + `auth.rbac.write` | 60/1 min + 10/1 min writes | account | **NO** |
| `GET /auth/users/:userId/roles` | `auth.rbac` + `auth.rbac.write` | 60/1 min + 10/1 min writes | account | **NO** |
| `PUT /auth/users/:userId/roles` | `auth.rbac` + `auth.rbac.write` | 60/1 min + 10/1 min writes | account | **NO** |
| `PUT /auth/roles/:id/permissions` | `auth.rbac` + `auth.rbac.write` | 60/1 min + 10/1 min writes | account | **NO** |
| `GET /internal/auth/verify` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/auth/consents/:userId` | none | HMAC-signed service call: exempt by design | - | exempt |
| `GET /internal/gdpr/user-data/:credentialId` | none | HMAC-signed service call: exempt by design | - | exempt |
| `DELETE /internal/gdpr/user-data/:credentialId` | none | HMAC-signed service call: exempt by design | - | exempt |

## Findings of the audit

* Before this card, 125 user-provider, 72 ai-content and 21 auth routes (outside health, docs and `/internal`) had no limiter. The Week 10 to 13 clinical routes all had a **read** budget (60 or 120 per minute) that also counted their writes; none had a smaller write budget. They now do (30 per minute per router), so a script cannot raise red flags, change a care team or approve plans at 120 a minute.
* The user-provider account routes (`/users/me`, GDPR export and erasure), providers, marketplace, admin, progress and provider onboarding, auth `register`, `refresh`, `logout`, `google`, `verify-email`, `change-password`, the role routes (`/auth/roles`, `/auth/users/:id/roles`) and the legacy ai-content surfaces (`/ai/*`, `/documents/*`, report reads and writes) had none.
* AI-triggering routes: care plan draft (6), outcome review narrative (6), section generation (10), biomarker extraction (10), domain classification (30) already had one; the legacy `/ai/*` model routes (knowledge-base upload, patient query, matching, document generation, embeddings) now have 10 per minute per account, onboarding and post-onboarding conversation turns 20.
* The `/internal/ai/classify` and `/internal/ai/summary` routes make a model call per request and are HMAC-only. There is no account, so they are counted **per calling service** (G157): 60 a minute each, keyed on `X-Service-Name` (`ratelimit:internal-ai.classify:service:<name>`). The key is read only AFTER the signature verified, so an unsigned or mis-signed request is a 401 that never reaches the limiter and cannot choose or spend a bucket (a verified call always has a name; the fallback bucket `unknown-service` exists for completeness). A refusal is the standard 429 with `Retry-After`, and every one is **logged**: a warn line (`Service rate limit hit`: service, route, count, max) and one `phi_access_log` row in ai-content (`action rate_limited`, actor `system:<service>`, status 429, `purpose rate_limit:<key>`, no body, no profile). Find them with `SELECT * FROM phi_access_log WHERE action = 'rate_limited'`. Overrides: `LIMITS_INTERNAL_AI_CLASSIFY_MAX`, `LIMITS_INTERNAL_AI_SUMMARY_MAX` (+ `_WINDOW_MS`); `LIMITS_MULTIPLIER` applies. Suite: `apps/ai-content-service/test/internal-ai-limit.e2e.ts`.
* `/internal/embeddings/generate` is still exempt (open as G157's remainder).

## Known limits of this protection

* **G42 (open, V-W14-2): the address is the client's own claim.** `clientAddress` reads the first `X-Forwarded-For`, then `X-Real-IP`, with no trusted-proxy check. A caller can send a fresh `X-Forwarded-For` on every request and never meet an address-keyed budget (`login`, `auth.register`, `consent-public`, `providers.public`, the gateway). Account-keyed budgets are not affected. The fix changes `clientAddress` and nothing else: trust the header only behind the gateway or the load balancer, otherwise the socket address. The rate-limit suite pins that the counter is keyed on `X-Forwarded-For` today so V-W14-2 has to update one assertion on purpose.
* Fixed window, not sliding: a client can send `limit` requests at the end of one window and `limit` at the start of the next. Acceptable for abuse control, not for billing.
* Redis down: the limiter cannot count and the request errors rather than passing unmetered (fail closed, as the authenticated PHI routes already do for revocation checks). Not exercised by the suite: stopping Redis would break every other suite sharing it.
* A limiter that cannot see an account falls back to the address; `by: account` placed before authentication would silently become an address budget. The rate-limit suite proves, for one representative of each class, that the counter in Redis is under the account key.

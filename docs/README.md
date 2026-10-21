# LONGENY — Frontend Developer Documentation

## Quick Links

| Resource | URL |
|----------|-----|
| **Swagger UI — Gateway (everything a client can call)** | [http://localhost:3000/docs](http://localhost:3000/docs) |
| Swagger JSON — Gateway | [http://localhost:3000/docs/json](http://localhost:3000/docs/json) |
| Swagger UI — auth-service | [http://localhost:3001/docs](http://localhost:3001/docs) |
| Swagger UI — user-provider-service | [http://localhost:3002/docs](http://localhost:3002/docs) |
| Swagger UI — booking-service | [http://localhost:3003/docs](http://localhost:3003/docs) |
| Swagger UI — payment-service | [http://localhost:3005/docs](http://localhost:3005/docs) |
| Swagger UI — ai-content-service | [http://localhost:3004/docs](http://localhost:3004/docs) |
| Health check (aggregated) | [http://localhost:3000/health](http://localhost:3000/health) |

**Start at the gateway spec.** It merges every service into one document with the
`/api/v1` prefix a client actually calls, and it deliberately omits the `/internal/*`
routes — those are HMAC-signed service-to-service calls that answer 404 through the
gateway. A per-service spec is the right place to look when you are debugging that
service directly.

Every request body renders as a real JSON Schema; if you ever see `_def` or `ZodNever`
in a spec, that route bypassed the `documented()` helper — report it rather than coding
against it.

## Start here (frontend engineers)

Seven facts that apply to every route, each with the document that holds the detail. Nothing is repeated
here on purpose: if a number below matters to you, follow the link.

| Topic | What to know | Detail |
|---|---|---|
| **Base URL** | Call the gateway only: `http://localhost:3000/api/v1` locally (`GATEWAY_PORT`). The service ports (3001 auth, 3002 user-provider, 3003 booking, 3004 ai-content, 3005 payment) are for debugging; `/internal/*` answers 404 through the gateway. A route that is in a service but not on the gateway does not exist for you. | [36 Gateway routes](./36-gateway-routes.md) |
| **Auth flow** | `POST /auth/register`, then `POST /auth/login`: the answer carries `data.accessToken` (15 minutes) and `data.refreshToken` (7 days). Send `Authorization: Bearer <accessToken>`; when it expires call `POST /auth/refresh`. A token revoked by logout or by a role change answers `401 TOKEN_REVOKED`. The token lists `roles` and `permissions`; use them to decide which buttons to show, the server checks again on every request. | [01](./01-auth-api-reference.md), [02](./02-jwt-token-guide.md), [09](./09-auth-permissions-and-profile-context.md) |
| **Profile switching** | An account owns several profiles (its own `self` one and dependents). Profile routes carry the id in the path (`/profiles/{id}/...`). Routes that act "as" a profile but have no id in the path (`/progress/*`, `/users/me/onboarding`) read the header `X-Active-Profile-Id`; without it they act as the `self` profile; a profile that is not the account's is `404`, never `403`. `POST /profiles/{id}/activate` checks the choice up front; `GET /dashboard` is the account's switcher list. | [07](./07-profiles-rro-api.md), [09](./09-auth-permissions-and-profile-context.md), [29](./29-user-dashboard.md) |
| **Consent states** | Every profile carries `consent_status`: `not_required`, `not_requested`, `self_attested`, `pending`, `verified`, `declined`, `expired`, `revoked`. `pending`, `declined`, `expired` and `revoked` block AI analysis and every provider surface with `403 CONSENT_PENDING`; the owner's own screens stay open. | [32 Verified consent](./32-verified-consent.md) |
| **Rate limits** | Fixed 60-second windows per account (per address on public routes). Over the limit: `429 RATE_LIMITED` with `Retry-After`; every answer from a limited route carries `X-RateLimit-Limit`, `-Remaining`, `-Reset`. | [33 Rate limits](./33-rate-limits.md) |
| **Error envelope** | `{ "success": false, "error": { "code", "message", "details"? }, "meta": { "timestamp", "requestId" } }`. A body that fails validation is `400 VALIDATION_ERROR` with `error.details.fields[] = { field, message }`. Success is `{ "success": true, "data": ... }`. Branch on `error.code`, never on the message. Codes per feature are in each document's "Errors" section. | [10 section 6](./10-intake-reports-and-rro-ai.md) is current; [03](./03-error-handling.md) still shows the older raw validation body (gap G265) |
| **Pagination** | Two conventions. Most lists take `page` (default 1) and `limit` (default 20, max 100) and answer `pagination: { page, limit, total, totalPages, hasNext, hasPrev }`. The clinical queues and reports (provider queue, admin console, provider reports) take `limit` and `offset` and answer `meta: { total, limit, offset }`; their default and maximum `limit` differ per route, so read the route's own document. | [26](./26-provider-queue-and-case-detail.md), [30](./30-outcomes-and-reporting.md), [31](./31-admin-console.md) |

**Auth requirement per route** is in the "Who may do what" section of documents 22 to 32 (role, permission,
and whether an account holder, a care team member or an admin may call it). **Error codes per route** are in the
"Errors" section of the same documents. The interactive version of both is the gateway Swagger above; it lists every Week 10
to 14 route (checked against a running stack on 2026-10-21, see [39](./39-load-test.md) section 8). It leaves out `/progress`,
`/marketplace`, `/notifications` and the provider self-service groups, which the gateway does route (gap G266).

**Known gaps in these documents** (register: `plan/rro/week-10-gaps.md`): documents 00, 01 and 02 still describe the
auth service on `:3011` and call the gateway "coming soon" (the stack uses `:3001` behind the gateway on `:3000`); document 03
shows the older validation error body; the OpenAPI examples of the paged care routes omit `hasNext` and `hasPrev` (gap G265).

## Documentation Index

| # | Document | Description |
|---|----------|-------------|
| 00 | [Getting Started](./00-getting-started.md) | Setup, install, run locally, ports, test accounts |
| 01 | [Auth API Reference](./01-auth-api-reference.md) | Every endpoint — request/response, codes, examples |
| 02 | [JWT & Token Guide](./02-jwt-token-guide.md) | Token structure, decode, refresh flow, permissions, React interceptor |
| 03 | [Error Handling](./03-error-handling.md) | Error formats, codes, validation errors, handler example |
| 04 | [Frontend Integration](./04-frontend-integration-examples.md) | AuthContext, login/register pages, protected routes, consent banner |
| 05 | [AI Content Service](./05-ai-content-service.md) | Onboarding, KB upload, RAG query — endpoints, auth, error codes, env vars |
| 06 | [Onboarding Persistence & Greeting](./06-onboarding-persistence-and-greeting.md) | Onboarding data persisted to the profile; Aria greets by name; `GET /users/me` new fields |
| 07 | [Multi-Profile / Family (RRO) API](./07-profiles-rro-api.md) | Account→profiles tenancy, ownership guard, caregiver consent, RRO state, parent notifications |
| 08 | [RRO API Testing Guide](./08-profiles-rro-api-testing.md) | Run every Profiles/RRO endpoint locally — setup, curl per endpoint, HMAC signing, negative tests, one-shot suite |
| 09 | [Permissions, Roles & Profile Context](./09-auth-permissions-and-profile-context.md) | What the token carries, 403 vs 404, acting as a family profile via `X-Active-Profile-Id`, rate limits |
| 10 | [Intake, AI Results & Report Timeline](./10-intake-reports-and-rro-ai.md) | Submitting intake, reading the RRO classification and pre-consult summary, the report timeline, calendar invites for dependents |
| 11 | [Lab Values & Benchmarks](./11-readings-and-benchmarks.md) | Extracted readings, confirming them, the benchmark view; written for a frontend engineer |
| 12 | [Model Access & Data Residency](./12-model-access-and-residency.md) | Which model calls leave the region, status of access; read before real patient data goes through a model |
| 13 to 21 | (none) | Numbers not used; the Week 10 to 14 references start at 22 |
| 22 | [Care Team & Care Plans](./22-care-team-and-care-plans.md) | Proposing and consenting care team members, plan versions, approval, the active tasks |
| 23 | [Red Flags & Clinical Review](./23-red-flags-and-clinical-review.md) | Raising, acute flags, clearing by a named clinician |
| 24 | [Transition Criteria](./24-transition-criteria.md) | Moving a profile between stages in both directions; what the lead confirms |
| 25 | [Care Team Change, Outcome Review & Reassessment](./25-care-team-change-outcome-review-reassessment.md) | Changing the team, the outcome review, reassessment triggers |
| 26 | [Provider Queue & Case Detail](./26-provider-queue-and-case-detail.md) | The provider's patient queue (`limit`/`offset`) and the one-call case view |
| 27 | [Health Map](./27-health-map.md) | Eight domains: baseline, current, 90-day status, goals |
| 28 | [Outcome-Review Narrative](./28-outcome-review-narrative.md) | The model-written narrative (ai-content); budgets and refusals |
| 29 | [User Dashboard](./29-user-dashboard.md) | The account holder's home screen and the profile switcher list |
| 30 | [Outcomes & Reporting](./30-outcomes-and-reporting.md) | Stored outcomes, adherence, provider transition and adherence reports |
| 31 | [Admin Console](./31-admin-console.md) | Summary, providers, audit; admin only |
| 32 | [Verified Consent](./32-verified-consent.md) | Consent states, the emailed link routes (no login), attestation |
| 33 | [Rate Limits](./33-rate-limits.md) | Every budget, the 429 contract, the `LIMITS_*` overrides |
| 34 | [Parent Notifications](./34-parent-notifications.md) | The one email an account holder gets for a dependent, and what it never contains |
| 35 | [Performance & Monitoring](./35-performance.md) | Query timings on 20,000 profiles, the indexes, JIT; operators and query owners |
| 36 | [Gateway Routes](./36-gateway-routes.md) | What the gateway proxies, with which token; the route audit |
| 37 | [GDPR Export & Erasure](./37-gdpr-export-erase.md) | Art. 15/17/20 export and erase, the table registry, the operator runbook |
| 38 | [Security Review](./38-security-review.md) | Internal. Findings and fixes of the Week 14 security pass |
| 39 | [Load Test](./39-load-test.md) | HTTP load through the gateway: how to run it, results, criteria, bottlenecks, limits |

## Auth Service — Endpoint Summary

### Public (no token needed)
| Method | Path | Description |
|--------|------|-------------|
| POST | `/auth/register` | Create account |
| POST | `/auth/login` | Login (rate limited: 5/15min) |
| POST | `/auth/refresh` | Refresh tokens |
| POST | `/auth/logout` | Logout |
| POST | `/auth/google` | Google OAuth |
| POST | `/auth/verify-email` | Verify email token |
| POST | `/auth/forgot-password` | Request password reset |
| POST | `/auth/reset-password` | Reset with token |
| POST | `/auth/verify-token` | Check if token is valid |

### Authenticated (Bearer token required)
| Method | Path | Description |
|--------|------|-------------|
| POST | `/auth/logout-all` | Revoke all sessions |
| POST | `/auth/change-password` | Change password |
| GET | `/auth/sessions` | List active sessions |
| DELETE | `/auth/sessions/:id` | Revoke a session |
| GET | `/auth/consents` | List GDPR consents |
| POST | `/auth/consents` | Grant consent |
| DELETE | `/auth/consents/:type` | Revoke consent |

### Admin only (admin role required)
| Method | Path | Description |
|--------|------|-------------|
| GET | `/auth/audit-log` | Query audit trail |
| GET | `/auth/roles` | List roles |
| POST | `/auth/roles` | Create role |
| GET | `/auth/roles/:id/permissions` | Get role permissions |
| PUT | `/auth/roles/:id/permissions` | Update role permissions (**super_admin only**) |
| GET | `/auth/users/:userId/roles` | Get user roles |
| PUT | `/auth/users/:userId/roles` | Assign roles |

## Test Accounts

| Email | Password | Role |
|-------|----------|------|
| `admin@longeny.com` | `Admin123!@#` | admin |
| `superadmin@longeny.com` | `SuperAdmin123!@#` | super_admin |

These accounts are seeded **only when `NODE_ENV` is `development` or `test`**. Any other
environment seeds roles and permissions but no credentials. Set `SEED_ADMIN_PASSWORD` and
`SEED_SUPER_ADMIN_PASSWORD` (12+ characters) to override the development defaults — a
shared dev box should use them rather than the published literals.

Create new accounts via `POST /auth/register`.

## Architecture

A browser talks to the gateway (`:3000`, `/api/v1`), which calls the services below. The diagram
shows one of them, the auth service, as an example of how each service sits on its own database and Redis.

```
Frontend (React/Next.js)
    │
    ▼
┌─────────────────┐     ┌──────────────────┐
│  Auth Service    │────>│  PostgreSQL 16   │
│  :3001           │     │  longeny_auth    │
│                  │────>│                  │
│  Elysia + Bun   │     └──────────────────┘
│  JWT + bcrypt    │     ┌──────────────────┐
│  Drizzle ORM    │────>│  Redis 7         │
│                  │     │  Token blacklist  │
└─────────────────┘     │  Rate limiting    │
                        └──────────────────┘
```

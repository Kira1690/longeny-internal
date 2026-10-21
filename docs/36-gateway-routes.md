# Gateway routes: what the frontend can reach (M-W13-1)

Reference for frontend engineers and operators. Written for card M-W13-1; gaps G99, G121, G144. The gateway is the only
process a browser talks to, so a route that exists in a service but not here does not exist for the frontend.

## How the table below was produced

`scripts/gateway-route-audit.ts` reads the OpenAPI document of every service (auth, user-provider, booking, ai-content,
payment), and for each route asks the REAL gateway one question: is `METHOD /api/v1<path>` routed? No token, no body, so
nothing past the edge runs. The gateway's catch-all answers an unrouted path with
`404 NOT_FOUND "Route <METHOD> /api/v1/<path> not found"`; a routed path is answered by the gateway's auth layer (401/403)
or by the service. The script exits 1 when a route that is not on its `NOT_EXPOSED` list (each entry carries its reason)
is unrouted, so a new route added to a service without a gateway entry fails the audit.

```bash
set -a; source .env; set +a
GATEWAY_URL=... AUTH_URL=... USER_PROVIDER_URL=... BOOKING_URL=... AI_CONTENT_URL=... PAYMENT_URL=... \
  bun run scripts/gateway-route-audit.ts [--markdown]
```

What it cannot see: a path that IS routed but to the wrong service. `/api/v1/profiles/*` sends everything under a
profile to user-provider, so an ai-content path under `/profiles/:id/` looked routed while user-provider answered 404.
That case is covered by real requests in `apps/gateway/test/gateway-routing.e2e.ts` section 5e, which compares the
gateway's answer with the owning service's own port.

## Result

397 routes were audited on 2026-10-20 (297 routed, 100 deliberately not exposed). Before the card:

| Service | Method | Path | State before | Cause | Fixed by |
|---|---|---|---|---|---|
| ai-content | POST | `/profiles/{id}/outcome-review/narrative` | reached user-provider, which answered 404 | swallowed by the `/profiles/*` wildcard (G99) | `profileAiProxy` |
| ai-content | GET | `/profiles/{id}/outcome-review/narratives` | same | same | `profileAiProxy` |
| ai-content | POST | `/profiles/{id}/care-plan/draft` | same | same | `profileAiProxy` |
| ai-content | POST | `/profiles/{id}/rro/domain-classification` | same (found by this audit) | same | `profileAiProxy` |
| user-provider | GET | `/dashboard` | gateway 404 | not routed (G121) | `profilesProxy` |
| user-provider | GET | `/consent/verify` | gateway 404 | not routed (G144) | `consentPublicProxy` |
| user-provider | POST | `/consent/verify` | gateway 404 | not routed (G144) | `consentPublicProxy` |
| user-provider | POST | `/consent/decline` | gateway 404 | not routed (G144) | `consentPublicProxy` |
| user-provider | GET | `/users` | gateway 404 (`/users/*` does not match `/users`) | not routed | `usersListProxy` |

After: 0 unrouted. The four ai-content paths are matched by exact path before the profile wildcard, never by a wildcard,
because user-provider owns `GET /profiles/:id/outcome-review` and `GET /profiles/:id/care-plan/tasks`, which share a prefix
(the e2e proves both still reach user-provider).

## The proxy table (what each family goes to)

| Gateway path | Service | Token | Notes |
|---|---|---|---|
| `/api/v1/auth/*` | auth | none (public) | login, register, refresh... |
| `/api/v1/payments/webhooks/*` | payment | none | provider signature checked by the service |
| `/api/v1/consent/verify`, `/api/v1/consent/decline` | user-provider | **none (public)** | the emailed link; the single-use token is the credential (docs/32). `GET`/`POST /verify`, `POST /decline`. Nothing else under `/consent` is routed |
| `/api/v1/users`, `/api/v1/users/*` | user-provider | required | `/users` (the list) needs the admin role at the edge |
| `/api/v1/providers`, `/api/v1/providers/*`, `/api/v1/marketplace*` | user-provider | optional | public listing, personalised when a token is sent |
| `/api/v1/admin/*` | user-provider | admin or super_admin | admin console, admin reports, moderation |
| `/api/v1/intake*`, `/api/v1/rro/*` | ai-content | required | intake, classification, summary |
| `/api/v1/profiles/{id}/reports`, `/benchmarks`, `/readings`; `/api/v1/reports/*`, `/readings/*`, `/biomarkers/*` | ai-content | required | reports, readings, benchmarks |
| `/api/v1/profiles/{id}/outcome-review/narrative`, `.../narratives`, `/care-plan/draft`, `/rro/domain-classification` | ai-content | required | model calls; their own budgets (docs/33) |
| `/api/v1/profiles`, `/api/v1/profiles/*` | user-provider | required | everything else under a profile: care team, care plans, check-ins, health map, dashboard, outcome review, consent-verification (owner side)... |
| `/api/v1/dashboard` | user-provider | required | the account's profile switcher |
| `/api/v1/care-team/my-patients` | user-provider | provider role | the provider queue |
| `/api/v1/progress/*` | user-provider | required | |
| `/api/v1/bookings*`, `/api/v1/notifications*` | booking | required | |
| `/api/v1/ai/onboarding*`, `/ai/sessions/*`, `/ai/patient-agent/...` | ai-content | required | the three AI paths that are exposed |
| `/api/v1/payments/*` | payment | required | |
| `/internal/*` (any service) | nobody | n/a | HMAC only; a request through the gateway is a 404 |

### Public consent routes and their rate limit (G144)

There is no auth middleware on `consent/verify` and `consent/decline`: the person has no account. Abuse is bounded twice:
the gateway's own per-address budget (100 requests a minute, every route, `RATE_LIMIT_MAX_REQUESTS`), and user-provider's
`consent-public` budget (20 a minute per address, docs/33), which is the one a client sees: every answer carries
`X-RateLimit-Limit: 20` and the 21st request in a minute is `429 RATE_LIMITED` with `Retry-After`. The gateway forwards the
caller's address in `X-Forwarded-For`, which is what the service counts. The gateway-routing e2e drives all of this with real
requests (an owner asks for consent, the token is read from the delivered email, the person agrees and another declines with
no login, and the database row is checked) and burns one dedicated address to prove the 429. G154 (the address header is
trusted without a proxy check, V-W14-2) applies here as it does to every per-address budget.

## Routes deliberately not exposed

Not a finding: each is on `NOT_EXPOSED` in the audit script with its reason.

* **Internal, HMAC only** (ai-content 13, auth 4, booking 3, payment 2, user-provider 24; 46 routes, every `/internal/*` path): never reachable from outside.
* **`GET /health`** of each service: the gateway serves its own aggregate `GET /health`.
* **The AI surface outside the MVP** (`/ai/provider*`, `/ai/kb*`, `/ai/patient/query`, `/ai/recommendations*`, `/ai/documents*`,
  `/ai/embeddings*`, `/ai/usage`, `/ai/prompts*`, `/ai/matching*`, `/ai/post-onboarding*`, `/ai/scheduling*`,
  `/ai/notifications*`): predates Week 10; the gateway exposes only `/ai/onboarding`, `/ai/sessions` and `/ai/patient-agent`.
  A product decision, not a gap of Weeks 10 to 13.
* **The document vault** (`/documents*`): outside the MVP; also left out of the merged Swagger.

54 routes:

| Service | Method | Path | Why |
|---|---|---|---|
| auth | GET | `/health` | service health: the gateway serves its own /health |
| user-provider | GET | `/health` | service health: the gateway serves its own /health |
| booking | GET | `/health` | service health: the gateway serves its own /health |
| ai-content | GET | `/health` | service health: the gateway serves its own /health |
| ai-content | POST | `/ai/provider/profile` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/provider/profile/{id}` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/provider/profiles` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | PUT | `/ai/provider/profile/{id}/deactivate` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | POST | `/ai/kb/upload` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/kb/status/{jobId}` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | POST | `/ai/patient/query` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/recommendations/` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/recommendations/providers` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/recommendations/programs` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/recommendations/products` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | POST | `/ai/recommendations/{id}/feedback` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | POST | `/ai/documents/prescription` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | POST | `/ai/documents/nutrition-plan` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | POST | `/ai/documents/training-plan` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/documents/` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/documents/{id}` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | PATCH | `/ai/documents/{id}/finalize` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | POST | `/ai/documents/{id}/share` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/documents/{id}/download` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | POST | `/ai/embeddings/generate` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/embeddings/status` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/usage` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/prompts` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | PUT | `/ai/prompts/{id}` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/documents/shared-with-me` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | GET | `/documents/provider/{providerId}/accessible` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | GET | `/documents/tags` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | GET | `/documents/timeline` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | POST | `/documents/upload` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | GET | `/documents/` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | GET | `/documents/{id}` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | PUT | `/documents/{id}` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | DELETE | `/documents/{id}` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | GET | `/documents/{id}/download` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | GET | `/documents/{id}/access-log` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | DELETE | `/documents/{id}/share/{grantId}` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | POST | `/documents/{id}/tags` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | DELETE | `/documents/{id}/tags/{tag}` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | POST | `/documents/{id}/share` | document vault outside the MVP scope (also left out of the merged spec) |
| ai-content | POST | `/ai/matching/match` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/matching/match/{matchId}` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | POST | `/ai/post-onboarding/start` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | POST | `/ai/post-onboarding/step` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | POST | `/ai/scheduling/check` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | POST | `/ai/scheduling/book` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/scheduling/{id}` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | GET | `/ai/notifications/pending` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| ai-content | PUT | `/ai/notifications/{id}/status` | AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent |
| payment | GET | `/health` | service health: the gateway serves its own /health |

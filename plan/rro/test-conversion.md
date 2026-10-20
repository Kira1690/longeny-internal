# V-W11-9 part A: converting the Week 7-10 user-provider suites onto the testing principle

Internal only. Rule: `prep/testing/README.md`, "Testing improvement principle". Zero mock, zero stub,
zero seeding: every actor comes from auth register -> login (providers add `POST /providers/register`,
admin verify, super admin role assignment, re-login), every token is a real login token, every
response is cross-checked against the database, every route has its negative matrix.

## What exists now

- `testing/real-api.ts` - the shared helper (API documented at the top of the file; keep it stable).
  Used by the seven converted suites; `apps/user-provider-service/test/support/tracking-fixture.ts`
  re-exports its generic half so `check-ins`, `care-plan-tasks` and `adherence` keep working unchanged.
- Seven suites converted in place (names and paths unchanged, so `scripts/run-e2e.sh` needed no edit).
- No `jsonwebtoken` import, no `mintToken`/`token()`, no JWT secret in any converted suite or in the helper.

Env for a suite run (all optional, defaults in the helper): `AUTH_URL`, `TEST_BASE_URL`, `BOOKING_URL`,
`AI_CONTENT_URL`, `TEST_MAILPIT_URL`, `DEAD_BOOKING_UP_PORT` (care-team only, default 3065).

## Counts

| Suite | Before | After | Notes |
|---|---|---|---|
| profiles-rro | 86 | 209 | |
| profile-scoping | 54 | 123 (+1 skipped) | skip = known defect below |
| compliance | 87 | 123 (+1 skipped) | skip = known defect below |
| care-team | 102 (99 + 3 ai-content, when up) | 166 (+1 skipped) | needs booking; ai-content optional |
| care-plan | 87 | 151 | |
| care-team-schema | 18 | 44 | |
| rro-domain-schema | 25 | 66 | |

Unchanged and still green: rro-confirm 142, care-plan-tasks 174, check-ins 195, adherence 144.
Every converted suite was run twice in a row against fresh services (own data each run).

## Tables verified, per suite

- **profiles-rro**: users, profiles, rro_state, rro_transition, caregiver_consent, caregiver_consent_audit,
  notification_targets, notification_log, phi_access_log; delivered email read from Mailpit.
- **profile-scoping**: profiles, progress_entries, habits, goals, phi_access_log.
- **compliance**: users, profiles, notification_targets, notification_log, caregiver_consent(+audit),
  rro_state, rro_transition, onboarding_state, health_profiles, progress_entries, habits, habit_checkins,
  goals, gdpr_erasure_requests, phi_access_log (append-only triggers), Redis rate-limit key.
- **care-team**: care_team_member, care_team_audit, caregiver_consent, rro_state, phi_access_log,
  booking-service booking; ai-content reports route when up.
- **care-plan**: care_plans, care_plan_versions, care_plan_task, care_team_member, care_team_audit, phi_access_log.
- **care-team-schema**: care_team_member, care_plans, care_plan_versions, care_plan_task, care_team_audit,
  profiles, phi_access_log.
- **rro-domain-schema**: rro_domain_state, rro_domain_transition, rro_state, rro_transition, profiles,
  phi_access_log, pg_enum.

## Negative cases

Covered (per route, where the route has the dimension):

| Suite | 401 | revoked token | 403 wrong permission/role | 404 cross-tenant | inactive profile | 400 malformed | 429 |
|---|---|---|---|---|---|---|---|
| profiles-rro | all 11 routes | all 11 | all 11 (+ exact-permission sets) | all id routes | all id routes | id + body + JSON | in compliance s7 |
| profile-scoping | 4 GET + 3 POST + DELETE | 3 POST, 4 GET, DELETE | read-only / no-progress tokens | all, incl. writes and delete | all 4 GET + POST | bodies, JSON, bad profile header | none (route has no limiter) |
| compliance | export, erase, internal GDPR | export, read | users:read-only role | read by another account | n/a | internal erase id | profiles limiter, reads and writes, audit of the 429 |
| care-team | all 6 routes | all 6 | all (except DELETE: no permission by design) | all id routes | add, consent, patch, delete, read, resolver | ids, bodies, JSON, query | both limiters |
| care-plan | every route | 5 routes | no-read, no-write, owner/admin/nutrition | every route, two kinds of outsider | public + internal route | item rules, JSON, ids | care-plans limiter |
| care-team-schema (DELETE /profiles/:id) | yes | yes | yes | yes | idempotent re-delete | yes | n/a |
| rro-domain-schema (confirm) | yes | yes | owner, admin, non-lead, no-permission | seatless provider, other account | yes | body, domain, score, duplicate domain | covered by rro-confirm |

Not covered, on purpose: 429 for `profile-scoping` (the progress routes have no limiter);
an expired access token (see below).

## Not convertible (and what replaced it)

1. **Expired access token.** None of the seven suites had one, and the principle forbids signing a token
   in the test. A real expiry needs a 15 minute wait or a service restart with a short
   `JWT_ACCESS_EXPIRY`. Revoked tokens (real `POST /auth/logout`) are covered instead.
2. **care-team: "resolver accepts a users.id too".** Only the library call took a `users.id`; the route
   (`provider-access?providerId=`) takes the credential id. No route reaches it. Dropped.
3. **care-team: "a token whose account has no users row -> 200 []".** Registration always creates the
   row (checked: present immediately after `POST /auth/register`), so the state cannot be reached
   through the product. A freshly registered provider with no seat (P5/P3) is asserted instead.
4. **care-team: "membership active but profile inactive" via `UPDATE profiles SET status`.** The
   deactivation sweep ends the memberships in the same transaction, so a stale row cannot be produced
   through the API; the direct UPDATE is not a constraint probe. Replaced by the real
   `DELETE /profiles/:id` flow (resolver 404, memberships ended, `profile_deactivated` audit rows).
5. **care-plan: "profile inactive" via `UPDATE profiles`, and the lead swap via `UPDATE care_team_member`.**
   Now the real `DELETE /profiles/:id` (on a second profile with an active plan) and the real
   `PATCH ... transfer_lead`.
6. **rro-domain-schema: "a later write keeps an existing `basis`".** No route writes `basis`
   (`confirm` never passes it); the check needed a hand-written UPDATE. The suite now proves the routes
   keep the baseline and never invent a basis; the keep-existing-basis rule stays unproven until a
   writer for `basis` exists.
7. **rro-domain-schema: `upsertDomainState` refusing a deactivated profile (service guard).** Through the
   routes the lead's seat is ended first, so `confirm` answers 404 on the lead check; the guard inside
   the service is unreachable from outside. The route-level result (404, no row or transition changed,
   history kept, account-facing read 404) is asserted.
8. **care-team 3.6 ("booking unreachable") built a `CareTeamService` with a dead client.** Replaced by a
   real second user-provider process whose `BOOKING_SERVICE_URL` is a closed port (started and stopped by
   the suite on `DEAD_BOOKING_UP_PORT`).

## Direct SQL that remains in the converted suites

Read-only SELECTs everywhere, plus:

- constraint / trigger probes (each commented in the suite): care-team-schema (partial unique indexes
  on `care_team_member`, `care_plans`, `care_plan_versions`), rro-domain-schema (enum, unique key,
  score CHECK, column defaults, `suggested_state` enum), compliance s4 (UPDATE/DELETE on the two
  append-only audit tables must be refused);
- cleanup of the run's own rows: those probe rows, the custom roles created through the RBAC routes
  (auth database), Redis rate-limit keys.

## Defects found while converting (suites report them as SKIPPED, not green)

| Route | Behaviour | Expected |
|---|---|---|
| `DELETE /progress/entries/:id` with a non-uuid id | 500 INTERNAL_ERROR | 400 |
| `DELETE /internal/gdpr/user-data/:userId` with a non-uuid id | 500 | 400 |
| `GET /internal/profiles/:profileId/provider-access` with a non-uuid profile id | 500 | 400 |

Observations (no failing check): `progress_entries/habits/goals.user_id` holds the auth credential id
while every other table holds `users.id`; the portable export carries a null `address_encrypted` key
(no route writes an address today; the suite asserts no `*_encrypted` key ever has a value);
a repeated `DELETE /profiles/:id` returns 200 and re-stamps `updated_at`.

## Auth-service gaps met while setting up (no workaround hidden)

- No route lists the permission catalogue: the helper reads the `admin` role's permissions
  (`GET /auth/roles/:id/permissions`; admin holds all of them) to resolve names to ids for
  `PUT /auth/roles/:id/permissions`.
- No route deletes a role or an account: custom roles made by `withPermissions` are removed from the
  auth database by `finish()` (cleanup of the run's own rows); test accounts are left, unique per run.
- No route shortens or expires a token (see "Not convertible" 1).
- `PUT /auth/users/:id/roles` replaces the set and signs the target out everywhere; the helper's
  `assignRoles` / `withPermissions` return the fresh token and callers must use it.

## Operating notes for the next converters

- Login volume: the converted suites log in often (every `expectRevoked` is a fresh session). Run auth
  with `LOGIN_RATE_LIMIT_MAX=1000` as the runner already does.
- The user-provider limiters allow 120 requests/min per account; request-heavy sections call
  `clearRateLimit(prefix, credentialId)` first.
- Profile-scoped permission order on `/progress/*`: profile context (404) runs before the permission
  guard (403), so a 403 case must not name another account's profile.

## Part D — stub sweep (2026-10-20)

Scope: the ai-content unit tests that stubbed the AWS SDK client's `send` or injected a fake client
object. Principle: zero mock, zero stub, zero seeding (`prep/testing/README.md`).

Each site was either a pure function in disguise (rewritten over reply text, no client), a failure
path (rewritten with the real SDK client at a dead local port, placeholder keys, one attempt), or
only verifiable by a real answer (deleted, listed in `real-pipeline.md` "Paid-run-only checks").

Source changes, behaviour unchanged: the reply handling that sat inline in `generate()`/`assess()`/`write()`
is now exported as pure functions: `interpretDraftReply` (bedrock-generator.ts), `interpretDomainReply`
and `buildDomainRequestBody` (domain providers/bedrock-provider.ts), `sectionsFromReply`
(bedrock-writer.ts). The `client?` constructor option and the `DraftModelClient` / `DomainModelClient`
interfaces (a seam that existed only for stubs) were removed; the generators build the real
`BedrockRuntimeClient` on first use as before.

| File | Old site | Decision | New |
|---|---|---|---|
| care-plan-draft.test.ts | `fakeClient`, `describe('bedrock drafter (SDK boundary stubbed)')` | pure / delete | `describe('bedrock drafter')` (no client at construction) and `describe('model reply interpretation')` over `interpretDraftReply` |
| report-sections.test.ts | `writerWith(send)` (3 tests) | pure / delete | `sectionsFromReply` tests; outage covered by usage-metering.test.ts (real SDK, dead port) |
| usage-metering.test.ts | `modelWith(send)` (4 tests) and the Textract hook with a fake OCR provider | failure path / delete | `describe('Bedrock hooks on a real failure')` (extraction, report sections), `describe('Textract hook on a real failure')` (real `TextractOcr` + `TextractClient`) |
| domain-assessment.test.ts | `providerWith(send)` / `client: { send }` (6 tests) | pure / failure path / delete | `interpretDomainReply`, `buildDomainRequestBody`, one real-unreachable test, no-evidence test |

Left in place, not AWS-client stubs (decision for the owner): `setUsageSink` with a throwing sink
(proves the recorder swallows a failed write; the real DB cannot be made to fail on demand), and in
domain-assessment.test.ts the `CliDeps` injections of the eval CLI (`assertAccount` returning a fixed
account, a rules provider standing in for the model in `a confirmed run with the guard passing...`).
Those test the CLI's spend gates and would need the STS guard bypassed or a paid run to be stub-free.

## Part D — extraction (V-W11-9, 2026-10-20)

Scope: `biomarker-extraction.test.ts`, which ran the extraction orchestrator on `createFakeExtractionModel`
(a test-only stub that lived in product `extraction-model.ts`), an in-memory `memoryStore`, `stubDictionary`
and fake `loadReport`/`audit` callbacks.

Source changes, behaviour unchanged. `createFakeExtractionModel` and `FakeExtractionModel` are deleted from
`extraction-model.ts` (the real `BedrockExtractionModel` keeps its lazy client). The decisions after the model
reply moved out of `ExtractionService.run()` into pure exported functions in the new
`src/services/biomarkers/extraction-logic.ts`: `routePages` (parser pages kept vs pages for the model,
including the snippet-trace check), `validateModelOutput` (drop fabricated readings, dictionary decides the
code, unmapped kept as unmapped, unreadable declared) and `buildNewRows` (skip readings already stored,
provenance columns: model id, prompt version, extraction_method). The service now only sequences them around
the one model call and the one store transaction. `NewReading`/`ExistingReading` live in the logic file and
are re-exported from `extraction.service.ts`. The service's `store`/`loadReport`/`audit` dependencies stay:
production wires them differently for the HTTP and the internal route (the HTTP route's audit is the
middleware's), and `src/scripts/gold-eval.ts` (offline evaluator, own tests unchanged) uses them.

The last test of `extraction-prompt.test.ts` also used the fake model; it now runs the same recorded reply
through `validateModelOutput` (the assertions are unchanged).

Tests: `biomarker-extraction.test.ts` (pure: 7 shared checks kept, routing over the five real PDFs read by
the real text-layer reader and the real stored Drlogy pages, validation and rows over hand-written
`ReadingExtractionOutput` data with the real dictionary) and the new `extraction-store.test.ts` (real
PostgreSQL, real store, real service, real `BedrockExtractionModel` with its client on a dead local port).

| # | Old test | New test |
|---|---|---|
| 1 | parser reads everything: model never called | routing: the five real PDFs ...; store: parser-only run (service holds the dead-port model, succeeds, `ai_usage` has no row) |
| 2 | only the unreadable page goes to the model; both paths store their method | routing: old-order pages; rows: provenance; store: model path through the real store. The model ANSWERING: paid-run-only #10 |
| 3 | model reading traced to the page text is stored with model, version and tokens | validate: a reading on the page is kept; rows: provenance; store: model rows carry model id and prompt version, CHECKs hold. Tokens/cost/usage row of an answered call: paid-run-only #9 |
| 4 | fabricated model output is dropped and declared | validate: fabricated output |
| 5 | invented code not trusted | validate: invented code, unknown name, qualitative marker |
| 6 | parsed page whose snippets do not trace goes to the model | routing: a parsed page whose snippets do not trace |
| 7 | unmapped printed names reported | rows: unmapped; store: unmapped name stored with no code |
| 8 | model unreachable: 503, nothing written, audit failed | store: model unreachable (real Bedrock client, dead port): 503, 0 readings, one `ai_usage` error row, `phi_access_log` 503 failed |
| 9 | re-running is safe | rows: a second pass; store: a second run proposes nothing and leaves rows as they were; two concurrent runs store each reading once |
| 10 | already stored (even confirmed) skipped, new one added | rows: already stored; store: confirmed skipped, rejected and deleted come back as proposals |
| 11-13 | 409 not read, 404 other profile, 404 loader refusal | store: refusals (real documents row, the same lookup the API wires) |
| 14 | success writes one audit row | store: parser-only run (`phi_access_log` row, real sink) |

Tables verified: `biomarker_readings` (values, provenance columns, both CHECKs refused on bad rows,
review states), `report_pages` (read by the real store), `phi_access_log` (200, 409, 404, 503 rows),
`ai_usage` (none on a parser-only run; one error row on an unreachable model), `documents` (real lookup).

Setup exception, stated plainly: the test inserts the `documents` row (FK parent; the upload route that
creates it is covered by `reports.e2e.ts`) and its `report_pages` (the real reader's output for the real
PDFs). The review-state tests perform the one UPDATE the clinician route makes; the route itself is
covered by `biomarkers.e2e.ts`. `phi_access_log` is append-only in the database, so each run leaves a few
small audit rows with random ids; every other row is deleted by id.

---

# V-W11-9 part B: the Week 7-10 ai-content suites

Same rule, same helper (`testing/real-api.ts`, unchanged). Eight suites in `apps/ai-content-service/test/`
converted in place (names and paths unchanged, `scripts/run-e2e.sh` needed no edit). No `jsonwebtoken`,
`jwt.sign` or `mintToken` in any of them, no inserted users, profiles, providers, reports, documents,
bookings or intakes. `marker-domain.e2e.ts` never minted a token and is untouched (27, green).

One new file, `apps/ai-content-service/test/support/real-reports.ts`: the real report flow (declare ->
PUT bytes to the presigned URL -> complete -> poll the reader worker), the fixture builders, and
`setStage()`, which moves a profile's care stage through user-provider's service route
`POST /internal/rro-state/transition` (HMAC-signed, `source: clinician`) instead of an INSERT into `rro_state`.

Because these suites run with `TEST_BASE_URL` = ai-content (the runner passes it), each suite keeps that base
aside and points the helper at user-provider before importing it (`process.env.TEST_BASE_URL = USER_PROVIDER_URL`),
the pattern `care-plan-draft.e2e.ts` already uses. Optional env: `USER_PROVIDER_URL`, `AUTH_URL`, `BOOKING_URL`,
`GATEWAY_URL`.

## Counts (before = measured on a fresh stack before touching anything)

| Suite | Before | After | Notes |
|---|---|---|---|
| ai-classify | 67 | 126 | |
| biomarkers | 98 | 191 | |
| intake-rro | 80 | 137 (+1 skipped) | skip = needs the Python agent, see below |
| reports | 125 | 287 | |
| report-sections | 48 | 73 | |
| reports-timeline | 25 | 67 | |
| report-storage | 13 | 51 | |
| usage | 29 | 53 | 2 seeded model-row checks removed, see below |

Each suite was run twice in a row against the same services (own data every run): all green both times.
Gates: typecheck 15/15; biome clean on every file touched; `bun test test/*.test.ts` in ai-content 944 pass;
domain-engine 97 and guardrails 66 untouched and green.

## Tables verified, per suite

- **ai-classify**: rro_classifications, rro_summaries (every returned field against the row, refusals stored),
  intake_submissions, rro_state (suggestion, no auto-move), rro_transition, ai_usage (none from the rules
  provider), phi_access_log (`rro.ai.read`).
- **biomarkers**: biomarker_readings (every shaped field against the row; confirm / reject / correct touch only
  their row; the superseded original is untouched), biomarker_reference (tiers, flagged rows), documents,
  report_pages, ai_usage, bookings, rro_state / rro_transition (no stage movement), phi_access_log (all
  `readings.*` actions, attributed to the right actor).
- **intake-rro**: intake_submissions (versions, functional block, byte-identical old versions), phi_access_log
  (refusals attributed, append-only trigger), onboarding_sessions (absence), profiles; Redis limiter.
- **reports**: documents (all 17 fields of the report shape, storage key shape, soft delete, stage snapshot),
  report_pages (text, method, confidence, tables), ai_usage (Textract pages per report), phi_access_log (per action,
  per actor, profile attribution), bookings, S3 (object absent before the PUT, exact bytes after, file kept after delete).
- **report-sections**: report_sections (every field, ordering, replace-not-double), biomarker_readings, ai_usage
  (none for the deterministic writer), phi_access_log, bookings.
- **reports-timeline**: documents, phi_access_log, document_access_log, bookings (created and cancelled through
  the booking routes).
- **report-storage**: documents, document_access_log, S3 (refused PUTs leave no object, accepted PUT leaves the
  exact bytes).
- **usage**: ai_usage rows, `ai_usage_by_report` and `ai_usage_by_profile_day` views against every figure the
  three internal routes return.

## Negative cases

Covered, per route (where the route has the dimension): 401 (no token and a garbage token), revoked token through
the real `POST /auth/logout` (`expectRevoked`), 403 for a token missing the exact permission (custom roles built
with `withPermissions`), 404 for another account and for a provider with no booking (and the made-up id answers
identically), 404 for a deactivated profile (real `DELETE /profiles/:id`), 400 for a malformed id / body / query /
JSON, and 429 where a limiter exists.

| Suite | Routes | 429 |
|---|---|---|
| reports | all 10 report routes: 401 / 403 / revoked / malformed id on each, other-account 404 on 9, inactive profile on 7 | declare 10, complete 20, retry 10 (+3 per report per hour), download 30 |
| report-sections | generate, list | generate 10 |
| biomarkers | extract, 3 reads, 3 decisions, 2 reference routes, signed internal extract (bad signature, wrong profile, malformed body) | extract 10 |
| intake-rro | POST, GET, GET history, sessions (404 / 401 / revoked), profile resolve (HMAC) | intake 60, reads and writes |
| ai-classify | classify, summary (unsigned, bad signature, stale timestamp, user token, malformed, missing), both reads | none (no limiter on these) |
| reports-timeline | timeline (16 query / id cases), upload, download | none (no limiter on the timeline) |
| report-storage | POST /documents/upload, download, list | none (no limiter on these routes) |
| usage | the 3 internal routes (unsigned, wrong secret, other path, stale, malformed, unknown), gateway 404, user tokens refused | none |

Observed order, as in part A: profile resolution (404) runs before the permission guard (403) on profile-scoped
routes, so a 403 case must use the account's own profile.

## Not convertible (and what replaced it)

1. **Model-call usage rows (usage.e2e).** Only the Bedrock providers write `kind = 'model'` rows; a local run never
   calls Bedrock, and the suite used to INSERT them. Removed (seeding). Lost at HTTP level: the "two model calls,
   one failed, cost 0.0165" aggregation and "summary lists the failure by kind". Still covered by
   `usage-metering.test.ts` (recording and pricing) and, against the real model, by `real-pipeline.e2e.ts`.
   The Textract half is real and now stronger (two reports, view and per-day figures cross-checked).
2. **Onboarding session claimed by the agent (intake-rro section 8).** The `onboarding_sessions` row is written by
   `POST /ai/sessions/start`, which creates the conversation in the Python agent (real model, not running locally).
   The INSERT is gone. Kept: unknown id 404, other account 404, 401, revoked, own history empty. The positive
   (owner reads it, history carries its profile) is a SKIPPED check.
3. **Empty legacy intake (ai-classify section 4).** The old suite INSERTed an empty intake row to reach
   "classifier refuses insufficient data". Replaced by the real route: a functional-only intake is storable and the
   AI paths decline it as `insufficient_data`.
4. **Expired access token.** None of the suites had one (same as part A).
5. **Fake OCR provider.** `REPORT_OCR_PROVIDER=fake` is how the service runs locally; reports, usage and
   report-sections therefore read scans through the fake. It is service configuration, not a test double; real
   Textract is `real-pipeline.e2e.ts`.

Deliberate exception for you to decide: **reports.e2e section 6** still does one
`UPDATE documents SET created_at = now() - interval '25 hours'` on its own row, to test "an upload declared a day
ago and never sent is hidden". There is no route that ages a row and waiting 24 h is not a test; it is a clock, not
seeded data, and it is commented. Delete the check if you want the rule strict.

Other direct SQL that remains: read-only SELECTs; the seven biomarker constraint probes (each must be refused; commented);
the append-only `DELETE FROM phi_access_log` trigger probe; cleanup of the run's own rows. Reference data (marker
dictionary, `biomarker_reference`) is only read - the product loads it (`seed-reference`).

Service-to-service routes signed like the caller (legitimate): `/internal/ai/classify`, `/internal/ai/summary`,
`/internal/usage/*`, `/internal/reports/:id/extract`, user-provider `/internal/profiles/resolve` and
`/internal/rro-state/transition`.

## Defects found while converting

Fixed (minimal, covered by the converted suites):

| Route | Behaviour | Now |
|---|---|---|
| any route behind `remoteProfileContext` with a malformed `X-Active-Profile-Id` | 503 "Profile context could not be established" (user-provider answered 400, the middleware turned every non-404 into 503) | 400 (`packages/middleware/src/remote-profile-context.ts`) |
| `GET /intake/:profileId`, `/history`, `GET /rro/:profileId/{classification,summary}` with a non-uuid id | 503 "user-provider unavailable" | 400 (`ProfileAccessService.resolve` maps user-provider's 400; intake routes also validate the uuid param) |
| `GET /intake/:profileId?version=abc` | 500 | 400 (`version` is a positive integer in the route schema) |

Reported, not changed:

- **Validation failures are audited with actor `anonymous`.** On the report routes a 400 (bad query, bad id) writes its
  `phi_access_log` row with `actor_id = 'anonymous'` and often no profile, even for an authenticated caller: validation
  runs before the audit hook sees the token. Access reviews cannot attribute those attempts.
- **A clinician-rejected reading comes back after a re-extraction.** `extraction-store` dedupes against non-rejected rows
  only (documented in `extraction.service.ts`), so `POST /reports/:id/extract` (or the signed route) proposes the rejected
  value again. Looks intentional; it deserves a product decision (the suite asserts it and says so).
- `documents.tags` is stored as a JSON string inside a `json` column (`JSON.stringify` into a json field), so every read
  returns a string, not an array. `addTags` / `removeTag` parse it, so it is consistent, just odd.

## Auth-service / user-provider gaps met while setting up

None new. Everything needed (register, login, providers, role assignment, custom roles, profiles, deactivation, logout)
exists. Same gaps as part A: no route lists the permission catalogue, deletes a role or account, or shortens a token.

---

# Part C - booking, payment, gateway and auth suites (V-W11-9)

Same rule as parts A and B: zero mock, zero stub, zero seeding. Accounts come from `POST /auth/register`, roles from the
real RBAC routes, tokens from real login, the revoked-token case from the real `POST /auth/logout`. Every response is
cross-checked against the owning database (`rowDiff` in `testing/real-api.ts`, additive helpers only: `setUserProviderUrl`,
`setAuthHeaders`, `rowDiff`). Each suite was green twice in a row.

## Counts

| Suite | Before | After |
|---|---|---|
| `booking-service/test/booking-profile.e2e.ts` | 46 | 105 passed, 3 skipped |
| `booking-service/test/bookings-ownership.e2e.ts` | 58 | 158 passed, 1 skipped |
| `payment-service/test/payments-rbac.e2e.ts` | 39 | 184 passed, 3 skipped |
| `gateway/test/gateway-routing.e2e.ts` | 50 | 104 passed |
| `gateway/test/gateway-health.e2e.ts` | 12 | 25 passed |
| `auth-service/test/auth-rbac.e2e.ts` | 104 | 239 passed, 3 skipped |

## Tables verified against the database

auth: `credentials`, `sessions`, `user_roles`, `roles`, `role_permissions`, `consents`, `audit_logs`, `oauth_accounts`, plus Redis
(`blacklist:*`, `user_invalidated_before:*`, `ratelimit:login:ip:*`). booking: `bookings`, reminders, `notification_log`, Mailpit
invites. payment: orders, payments, refunds, invoices, subscriptions, provider earnings and payouts, in-app notifications, and the
booking row the `payment.completed` event confirms. gateway: the target service's rows through each route family.

## Negatives

Covered per route: 401 (no token), 403 (wrong role), 404 cross-tenant (byte-identical to not-found), 400 malformed (bad json,
non-uuid ids, wrong types), revoked token through real logout, 429 where a limiter exists (auth login/forgot/reset shared 5 per
15 min, gateway 100/min). Forged tokens in auth-rbac section 10: wrong secret, payload edited after signing, alg none, garbage.

Not covered: see the next list.

## Not convertible (listed with `skip()` in the suites)

- Stripe: no local Stripe. The webhook is signed exactly as Stripe signs it (`t=<ts>,v1=HMAC-SHA256(STRIPE_WEBHOOK_SECRET, "<t>.<body>")`)
  with the configured secret. This is a judgment call for you: it is the real verification path, but the test is the signer.
  Provider-calling happy paths (checkout session, refund execution, portal) and refund approve happy path are skipped.
- Payment: "admin without payments:refund" cannot be built with real tokens (custom roles cannot be named admin).
- Booking: slots/availability (see defects), provider confirm via the marketplace id, malformed `X-Active-Profile-Id` (503).
- Gateway: the optionalAuth middleware is not observable through the proxy, so one probe mounts the real middleware in-process
  on port 3025 (commented); the same behaviour is also checked through the gateway.
- Auth: a Google sign-in (calls Google), an expired access token (15 min life, no way to shorten, may not sign one), the reset
  e-mail (no mail transport). The reset token is read with a read-only SELECT because nothing delivers it.
- Gateway-health boots its own gateways: ports come from `GATEWAY_HEALTH_PORT_BASE` (default 3091).

## Product defects

Fixed (minimal, each covered by the converted suites):

| Where | Was | Now |
|---|---|---|
| booking `POST /calendar/invite` | any account could mail another family's profile target | resolves the profile through user-provider first (404 / 503) |
| booking routes with a non-uuid booking, provider or profile id | 500 | 400 |
| booking `payment.completed` subscriber | read only `payload.bookingId`; payment sends it in `metadata` | accepts both |
| payment `constructWebhookEvent` | sync Stripe verification throws under Bun, so EVERY genuine webhook was rejected | `constructEventAsync` |
| payment webhook for an unknown order | invoice step threw 404, Stripe would retry forever | acknowledged 200 |
| payment `processCheckout` on another account's order | 400 "does not belong to user" (existence oracle) | 404 |
| payment ids on approve refund / order detail / invoice / subscription routes | 500 | 400 |
| gateway `GET/POST /api/v1/bookings`, `GET /api/v1/notifications` (roots) | fell through to the gateway 404 | routed |
| auth `DELETE /auth/consents/:type` unknown type, `DELETE /auth/sessions/:id` non-uuid | 500 | 400 |
| auth `GET /auth/users/:id/roles`, `GET/PUT /auth/roles/:id/permissions`, `PUT /auth/users/:id/roles` (bad ids, non-list body) | 500 | 400 |
| auth `POST /auth/roles` with no name | 500 | 400 |
| auth `POST /auth/verify-token` with a bad signature | 500 | 401 INVALID_TOKEN |

Reported, not changed:

- Booking: availability rules vs computed slots mismatch (slots always empty); `booking.provider_id` is compared with the provider's
  ACCOUNT id while patients only know `providers.id` (a provider cannot confirm a booking made against it); `price` always 0;
  `PUT /bookings/:id` ignores startTime/endTime/timezone; `createBooking` does not validate the provider or the slot;
  `remoteProfileContext` maps a malformed `X-Active-Profile-Id` to 503.
- Elysia validates bodies before auth, so an anonymous request with a malformed body gets 400 field details, not 401.
- Payment: the subscription route schema (planId/interval) disagrees with the controller schema (providerId/priceId/planName/amount).
- Auth: forgot-password stores the reset token but nothing sends it (a real user cannot complete a reset);
  `DELETE /auth/sessions/<unknown uuid>` returns 200.

## Missing routes needed for real setup

None blocking. Same gaps as parts A and B: no route lists the permission catalogue, deletes a role or an account, or shortens a token;
no route returns a provider's account id to patients.

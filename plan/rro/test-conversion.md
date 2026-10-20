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

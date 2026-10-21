# 39. Load test through the gateway (V-W14-3)

Reference for operators, for the developers who own the slow routes, and for anyone sizing the pilot. Written for card
V-W14-3 "Load test at volume + docs" (Kira / Milan); gaps G256 to G266 in `plan/rro/week-10-gaps.md`. Companion to
[35 Performance](./35-performance.md) (one caller at a time, the query plans) and [33 Rate limits](./33-rate-limits.md).
Nothing here is deployed. **The numbers are from one laptop, not from the dev EC2** (section 9).

## 1. The result in one paragraph

On a 16-core laptop, with local Postgres and Redis and 20,000 profiles of background volume, the whole stack behind the
gateway carries **about 60 requests a second** of realistic mixed traffic. Up to **50 virtual users** every success
criterion holds (worst read p95 352 ms, worst write p95 234 ms, no errors, no 5xx) and a **10 minute soak at 50 users** was
flat: no errors, no 5xx, no 429, memory level, connections steady. At **100 users the read criterion fails** (worst read p95
1.9 to 3.3 s over two passes) and at 200 it fails further (5.0 s): beyond about 60 requests a second the requests queue.
Nothing breaks while they queue: **zero errors, zero 5xx and zero 429 at every level, 100 and 200 users included.** The limit
is the CPU of the single-threaded service processes (user-provider about 1.4 cores, ai-content 0.8) and of Postgres
(about 1.1 cores, made of roughly 900 small statements a second), not memory, connections or Redis. The cost sits in a few
routes that make many small database statements (dashboard 34 + 9, case detail 46 + 9). The fixes are in section 7 and in
the gaps; none was applied (this card owns no source).

## 2. Success criteria

Written before the run (card text) and judged against it in section 6.

| # | Criterion | Applies to |
|---|---|---|
| C1 | p95 below **500 ms** through the gateway at 100 VUs | every read endpoint class |
| C2 | p95 below **800 ms** through the gateway at 100 VUs | every write endpoint class |
| C3 | error rate below **0.5%**: every non-2xx counts, except the expected 4xx listed in section 4 | whole run |
| C4 | **no 5xx** | whole run |
| C5 | soak: memory (RSS) does not grow without bound, database connections do not climb | 50 VUs, 10 minutes |

## 3. How to run it

```bash
# the whole thing: 25 / 50 / 100 / 200 / 100 VUs of 60 s each, then a 10 minute soak at 50 VUs (about 35 minutes)
bun run scripts/load-test.ts --volume 1 --levels 25,50,100,200,100 --soak-seconds 600 --soak-vus 50
# a smoke run (a few minutes, mostly setup)
bun run scripts/load-test.ts --volume 0.05 --levels 10 --duration 15 --soak-seconds 0 --providers 4 --patients 20
# keep the stack and the accounts for another run, or for the probe of section 10
bun run scripts/load-test.ts --keep ...             then      bun run scripts/load-test.ts --reuse --levels 100
```

No `source .env` is needed: the script reads the repo `.env` for the secrets itself. Options are listed at the top of
`scripts/load-test.ts` (`--levels`, `--duration`, `--ramp`, `--think-ms`, `--soak-vus`, `--soak-seconds`, `--volume`,
`--providers`, `--patients`, `--out`, `--keep`, `--reuse`). Results go to `--out` as JSON and to the terminal as the tables
used below. It needs docker (images `pgvector/pgvector:pg16`, `redis:7-alpine`, `axllent/mailpit`) and free ports 3401-3406,
5547, 6392, 1027 and 8027, and refuses to start when one is busy (Bun lets two listeners share a port, which would silently
split traffic).

**What it starts, and what it never touches.** Its own Postgres 16 (`longeny-load-pg`, :5547, `pg_stat_statements`), Redis
(`longeny-load-redis`, :6392) and Mailpit (`longeny-load-mail`), the five scratch databases `lt_auth`, `lt_core`,
`lt_booking`, `lt_ai` and `lt_pay`, built from the real migrations, and every service plus the gateway from the working tree
on :3401 (gateway), :3402 (auth), :3403 (user-provider), :3404 (booking), :3405 (ai-content) and :3406 (payment). The dev
databases, the dev Redis and the dev Mailpit are not used; the script checks that each database URL names the scratch
port before it starts anything. On exit it stops the services it started and removes the three containers with their
volumes (not with `--keep`).

**Limits relaxed, as `scripts/run-e2e.sh` does, and why.** The production budgets of [33](./33-rate-limits.md) would throttle
a test that makes thousands of requests from a few hundred accounts, so the services run with `LIMITS_MULTIPLIER=1000`,
`LOGIN_RATE_LIMIT_MAX=100000` and loopback as the one trusted proxy (`TRUSTED_PROXY_CIDRS`), and every virtual user sends its
own `X-Forwarded-For`. Two things stay at their production value on purpose: the budgets doc 33 marks "earlier" (they ignore
the multiplier: 120 a minute for reads, 60 for heavy reads, per account) and the **gateway's own 100 a minute per address**.
So a 429 in the output is a real finding, not an artefact of the setup. Also changed: `CHECKIN_REMINDER_POLL_MS=0` switches
off the daily reminder job (it would mail the 14,000 synthetic recipients), `LOG_LEVEL=info`, and `NODE_ENV=development`
(the local super admin that verifies providers exists only there).

## 4. The workload

**Accounts, all created through the gateway** with the calls a client makes (no SQL, no minted token): 30 providers
(register, `POST /providers/register`, admin verification, `provider` role, login), 240 patients (register, login), 80 of them
with a second, dependent profile (320 profiles), 3 admins. Each profile gets its lead (provider `i mod 30`) proposed by an
admin and confirmed by the account holder, a care plan drafted and approved by the lead (with the clinician-written urgent
care line approval now requires), and each patient a progress goal. Setup takes about 85 s once the volume is seeded.

**Background volume**, `--volume 1`: the SQL of `scripts/perf-seed/` (docs/35 section 1) goes in first: 20,000 profiles, 200
providers, 490,000 check-ins, 500,000 access-log rows, the busiest provider with 3,334 active seats; seeding takes about a
minute. The API-created accounts live among it. Three extra virtual users, the **"vol" probes**, use the three seeded logins (a
provider with a large caseload, an admin, a patient) on top of N, so the heavy routes of docs/35 run under concurrent load.
They are 5% of the requests and are reported apart; the pass/fail verdict uses the other classes only.

**Virtual users.** N users, each with its own account and token, 85% patients and 15% providers (8 of 50, 15 of 100). A
level starts its users spread over a 10 s ramp (not measured), then measures 60 s. A user makes one request, then pauses
0.8 s on average (0.4 to 1.2 uniform): a person clicking about once a second, about 0.9 requests a second per user. Tokens are
refreshed through `POST /auth/refresh` before each level and after 12 minutes of age.

| Who | Share | Request | Kind |
|---|---|---|---|
| patient | 25 | `GET /profiles/{id}/dashboard` (self or dependent) | read |
| patient | 15 | `GET /profiles/{id}/health-map` | read |
| patient | 8 | `GET /profiles/{id}/reports` (ai-content) | read |
| patient | 7 | `GET /dashboard` (profile switcher) | read |
| patient | 18 | `GET /profiles`, `/profiles/{id}/care-plan/tasks`, `/check-ins` (6 each) | read |
| patient | 8 | `GET /profiles/{id}/care-plans`, `GET /progress/goals` with `X-Active-Profile-Id` (4 each) | read |
| patient | 6 | `PUT /progress/goals/{id}/progress` | write, the "task update" (G264) |
| patient | 3 | `POST /profiles/{id}/check-ins` | write |
| provider | 25 | `GET /profiles/{id}/case` | read |
| provider | 20 | `GET /care-team/my-patients?limit=50` | read |
| provider | 10 | `GET /profiles/{id}/health-map` | read |
| provider | 8 | `GET /profiles/{id}/clinician-notes` | read |
| provider | 15 | care plans, tasks, check-ins lists (5 each) | read |
| provider | 12 | `POST /profiles/{id}/clinician-notes` | write |

Writes are about 10% of the requests. **Expected 4xx**: only `409 CHECK_IN_EXISTS` (one check-in per profile per day, 14 days
allowed back). Every profile gets its 14 slots; check-ins are created until a profile's days are used, then answer 409; both
counts are printed. Everything else that is not 2xx counts as an error, 429 included.

## 5. Results

Hardware: one laptop, 16 logical CPUs, 15 GB, Docker Postgres 16 and Redis 7 on the same machine, loopback network, other
work running on the machine during the runs (load average 5 to 7). Code: the working tree of 2026-10-21 as it stood (other
cards were being edited at the time). Percentiles are of successful answers; errors are counted separately.

### 5.1 Every level

| Run | VUs | Requests | req/s | Errors | 5xx | 429 | Worst read p95 ms | Worst write p95 ms | Criteria |
|---|---|---|---|---|---|---|---|---|---|
| 25 VUs | 25 | 1988 | 33.1 | 0 (0%) | 0 | 0 | 220 | 188 | met |
| 50 VUs | 50 | 3581 | 59.7 | 0 (0%) | 0 | 0 | 352 | 234 | met |
| 100 VUs | 100 | 3563 | 59.4 | 0 (0%) | 0 | 0 | 3284 | 1776 | **not met** |
| 200 VUs | 200 | 4355 | 72.6 | 0 (0%) | 0 | 0 | 5011 | 2766 | **not met** |
| 100 VUs, second pass | 100 | 4459 | 74.3 | 0 (0%) | 0 | 0 | 1861 | 1060 | **not met** |
| Soak, 50 VUs, 10 min | 50 | 35584 | 59.3 | 0 (0%) | 0 | 0 | 446 | 225 | met |

A level is 60 measured seconds after a 10 s ramp; the second 100 VU row is a repeat at the end of the run. The two 100 VU rows
differ by a factor of 1.8 (3.3 s against 1.9 s): treat any single number here as plus or minus 50%. The ranking of the slow
routes is the same in every pass. Check-ins created at the five levels: 53, 104, 91, 126, 116 (5 answered 409 in the last);
the soak created 416 and answered 489 with 409 once the days were used.

### 5.2 p95 per endpoint class (ms), real accounts

| Endpoint class | 50 VUs: p50 / p95 / p99 ms | p95 @25 | p95 @50 | p95 @100 | p95 @200 | p95 @100 (2nd) |
|---|---|---|---|---|---|---|
| read: case detail | 120 / 352 / 659 | 220 | 352 | 3284 | 5011 | 1861 |
| read: dashboard (profile) | 96.1 / 281 / 370 | 181 | 281 | 2229 | 3276 | 1243 |
| read: health map | 70.3 / 260 / 354 | 127 | 260 | 2123 | 3289 | 1210 |
| write: clinician note | 51.9 / 234 / 285 | 188 | 234 | 1335 | 2099 | 759 |
| read: clinician notes list | 44.5 / 208 / 242 | 63.7 | 208 | 1668 | 2369 | 902 |
| write: goal progress (task update) | 46.7 / 187 / 241 | 89.0 | 187 | 1137 | 1665 | 647 |
| write: check-in | 64.1 / 185 / 301 | 134 | 185 | 1776 | 2766 | 1060 |
| read: check-ins list | 38.3 / 177 / 272 | 67.9 | 177 | 1384 | 2148 | 802 |
| read: care plans | 40.9 / 155 / 257 | 136 | 155 | 1398 | 2178 | 843 |
| read: dashboard (account list) | 46.4 / 155 / 202 | 95.5 | 155 | 1126 | 1687 | 652 |
| read: care plan tasks | 32.8 / 153 / 186 | 99.5 | 153 | 1161 | 1791 | 636 |
| read: profiles list | 36.0 / 132 / 246 | 66.3 | 132 | 1117 | 1701 | 644 |
| read: provider queue (my-patients) | 65.3 / 129 / 198 | 99.7 | 129 | 930 | 1331 | 563 |
| read: progress goals | 29.2 / 116 / 187 | 71.6 | 116 | 873 | 1314 | 515 |
| read: reports list (ai-content) | 35.9 / 112 / 178 | 88.0 | 112 | 1082 | 1687 | 659 |

### 5.3 p95 per class on the seeded volume (the "vol" probes, ms)

| Endpoint class | 50 VUs: p50 / p95 / p99 ms | p95 @25 | p95 @50 | p95 @100 | p95 @200 | p95 @100 (2nd) |
|---|---|---|---|---|---|---|
| vol read: provider adherence report | 282 / 358 / 358 | 308 | 358 | 1329 | 1498 | 831 |
| vol read: health map | 82.4 / 284 / 347 | 136 | 284 | 1727 | 3034 | 1262 |
| vol read: provider queue (1.5k-patient caseload) | 214 / 266 / 268 | 270 | 266 | 1241 | 1467 | 748 |
| vol read: dashboard (profile) | 103 / 265 / 466 | 207 | 265 | 2295 | 3248 | 1428 |
| vol read: case detail | 119 / 242 / 242 | 158 | 242 | 3331 | 4279 | 1790 |
| vol read: provider transitions report | 151 / 212 / 212 | 230 | 212 | 956 | 1867 | 637 |
| vol read: admin console audit | 126 / 182 / 187 | 163 | 182 | 833 | 946 | 576 |
| vol read: admin outcomes report (90 d) | 101 / 165 / 165 | 172 | 165 | 673 | 1022 | 541 |
| vol read: admin console summary | 47.5 / 161 / 161 | 85.7 | 161 | 690 | 1041 | 301 |
| vol read: admin console providers | 34.6 / 58.1 / 58.1 | 103 | 58.1 | 457 | 879 | 337 |

The probes are single users, so each class has 3 to 40 samples per level: read the trend, not the digit. The admin outcomes
report (90 days) stayed under 500 ms up to 100 VUs here; the 366-day range that docs/35 section 3.3 marks "not met" was not
part of this mix.

### 5.4 Where the CPU goes (average % of one core over the level)

| Run | gateway | user-provider | ai-content | booking | auth | payment | Postgres | Redis | load generator |
|---|---|---|---|---|---|---|---|---|---|
| 25 VUs | 32% | 87% | 50% | 18% | 1% | 0% | 67% | 5% | 23% |
| 50 VUs | 40% | 114% | 66% | 25% | 0% | 0% | 103% | 6% | 27% |
| 100 VUs | 51% | 140% | 82% | 31% | 0% | 0% | 117% | 8% | 36% |
| 200 VUs | 50% | 142% | 85% | 33% | 0% | 0% | 117% | 8% | 33% |
| 100 VUs, second pass | 49% | 136% | 80% | 32% | 0% | 0% | 122% | 8% | 30% |
| Soak, 50 VUs | 44% | 122% | 68% | 27% | 0% | 0% | 109% | 7% | 27% |

At 50 VUs user-provider already uses 1.1 cores and Postgres 1.0; from 100 VUs both sit at their ceiling (1.4 and 1.2) and the
throughput stops rising (59 to 74 requests a second at 100 and 200 VUs), which is what saturation looks like when nothing
fails. The load generator uses 0.2 to 0.4 of a core and its timer lag stayed at 1.5 to 2.3 ms p99, so it is not the bottleneck.

**Cores for about 60 requests a second** (the 50 VU soak): gateway 0.4, user-provider 1.2, ai-content 0.7, booking 0.3,
auth 0.0, Postgres 1.1, Redis 0.1, **3.8 cores in all**. This is arithmetic from the table, not a measurement: a box with
2 vCPU running every service, Postgres and Redis would carry about half of that rate at the same cost per request, before
burst credits and the network latency to RDS and ElastiCache change it. Use it to decide how many instances to test, not as a
forecast.

### 5.5 Soak: 50 VUs, 10 minutes (after the five levels, on the same processes)

35584 requests in 600 s (59.3 req/s), **0 errors, 0 5xx, 0 429**, worst read p95 446 ms (case detail, the slowest class), worst write p95 225 ms. Load generator timer lag p99 1.5 ms.

| Process | RSS at start MB | RSS at end MB | RSS peak MB | CPU avg % |
|---|---|---|---|---|
| gateway | 140.9 | 142.2 | 155.6 | 44.1 |
| auth | 165.1 | 158.1 | 165.1 | 0.1 |
| user | 245.7 | 263.7 | 345.9 | 122.7 |
| ai | 226.6 | 223.3 | 259.5 | 68.9 |
| booking | 225.1 | 223.4 | 233.1 | 27.4 |
| payment | 149.1 | 149.3 | 149.3 | 0 |

* **Memory (C5):** after the warm-up the processes stay on a plateau. user-provider read 254, 254, 246, 262, 269 and 246 MB
  at the ends of the five levels and the soak start, and 264 MB after ten more minutes; its 346 MB peak is a garbage-collection
  high-water mark that went back down. Over about 35 minutes of load no process grew steadily. Ten minutes cannot rule out a
  slow leak that needs hours: that is what the production monitoring of docs/35 section 5 is for.
* **Connections:** per database at most lt_core 11, lt_ai 10, lt_auth 10, lt_booking 5; the pools are the library default of 10 (G260). At most 15
  statements were running at once across all databases, so the pools queued requests but never ran dry: no timeouts.
* **Redis:** 651.4 commands a second on average, 52 connections, 7% of one core. The hottest keys
  (MONITOR, 4 s at 100 VUs) are the two revocation lookups every authenticated hop makes (126 GET/s each, half of all
  commands), then the `ai-content.read`, `dashboard` and `health-map` budgets of the accounts. Rate-limit keys are one per
  account and spread over 270 accounts; no single key is hot (G259).
* **Rate limits:** no 429 at any level or in the soak. The gateway's per-address budget (100 a minute) was not reached
  because each user has its own address in this test; with two accounts behind one address it is (G262).
* **Service logs:** no line at level error or fatal in any service during any run.

### 5.6 The ceiling of single routes (`scripts/load-probe.ts`, 8 concurrent callers, no pauses, limits raised)

Run on the kept stack to find which layer a route pays for. Statements are counted per request with `pg_stat_statements`.

| Route (through the gateway) | req/s | p50 ms | SQL statements per request (core + ai + booking) | DB time per request | CPU while it ran |
|---|---|---|---|---|---|
| `GET /health` straight at user-provider | 16,150 | 0.3 | 0 | 0 | user-provider 118% |
| `GET /profiles` | 226 | 34 | 5 + 0 + 0 | 0.4 ms | user 153%, gateway 62% |
| `GET /profiles/{id}/care-plan/tasks` | 245 | 32 | 5 + 0 + 0 | 0.3 ms | user 140%, gateway 68% |
| `GET /profiles/{id}/health-map` | 79 | 98 | 18 + 4 + 0 | 1.3 ms | user 142%, ai 110% |
| `GET /profiles/{id}/dashboard` | 41 | 192 | 34 + 9 + 2 | 2.5 ms | user 144%, ai 116%, booking 43% |
| `GET /profiles/{id}/case` (provider) | 34 | 229 | 46 + 9 + 0 | 3.0 ms | user 150%, ai 93% |
| `GET /care-team/my-patients?limit=50` (provider, 16 seats) | 126 | 63 | 4 + 1 + 0 | **31 ms** | user 108%, ai 68% |

What it says. (1) The framework is not the limit: a bare route does 16,000 requests a second. (2) The gateway costs almost
nothing: the dashboard straight at user-provider does 42 requests a second against 41 through the gateway. (3) Postgres is not
the cost of the dashboard (2.5 ms of database time in a 192 ms request): the cost is the JavaScript around 45 statements and
three HTTP hops, in three processes. (4) The provider queue is the one route whose database time dominates (G261).

## 6. Criteria against what happened

| # | Criterion | Result | Verdict |
|---|---|---|---|
| C1 | read p95 < 500 ms at 100 VUs | worst read class **3,284 ms** (case detail); 1,861 ms in the second pass; every read class above 500 ms in both passes. At 50 VUs: 352 ms, at 25 VUs: 221 ms | **not met at 100 VUs**; met up to 50 |
| C2 | write p95 < 800 ms at 100 VUs | worst write **1,776 ms** (check-in); 1,061 ms in the second pass. At 50 VUs: 234 ms | **not met at 100 VUs**; met up to 50 |
| C3 | error rate < 0.5% | 0 errors in 3,581 to 4,459 requests per level and 35,584 in the soak | met |
| C4 | no 5xx | none, at any level | met |
| C5 | soak: no memory growth, connections steady | RSS on a plateau, connections at the pool size, 0 errors | met for 10 minutes |

Reading C1 and C2 honestly: they fail because the stack is out of CPU at about 60 requests a second, not because anything is
wrong with one route. Halve the load (50 users) and every route is inside the limit with room to spare. The users in this test
click about once a second; 100 of them offer about 100 requests a second, roughly 60% more than this machine serves.

## 7. Bottlenecks and what to do

Ranked by what limits the stack. Every item has a gap row; none was applied, because this card owns no `apps/` or `packages/`
file. Each patch names the file and line.

1. **Capacity (G256).** One process per service. user-provider (1.4 cores) and Postgres (1.2) saturate first, then ai-content
   (0.85). Run two or more instances of user-provider and ai-content behind the load balancer (they hold no state), then
   re-run this test on the dev EC2.
2. **Statements per request (G257).** Dashboard 34 + 9 + 2, case detail 46 + 9, health map 18 + 4, with repeats (the profile
   row 3 times, the consent query 3, `rro_state` 3, `users` 2, the active tasks 2, four audit rows). Patch:
   `dashboard.service.ts:123-179` and `case-detail.service.ts`, one request-scoped memo.
3. **ai-content reads and parses the domain config on every call (G258).** 46% of its statement time.
   `rro-domain-config.service.ts:27-48`: cache for 10 s.
4. **Provider queue plan for small caseloads (G261).** 31 ms of database time for a 16-seat provider at 20,000 profiles; the
   plan reads whole tables. Candidate patch, not verified, in the gap.
5. **Redis revocation lookups (G259), pool size (G260).** Low: Redis is at 7% of a core and the pools are not the limiter, but
   both are cheap to improve (`auth.ts:73-74`, `db/index.ts:8`).
6. **Rate-limit behaviour that a load test cannot see but a pilot will (G262, G263).** The gateway budget is per address, so a
   clinic desk with two users shares 100 a minute (verified: request 101 from one address is 429); the dashboard spends the
   account's `ai-content.read` budget twice per load.

**Looked for and not found.** 5xx: none. Connection pool exhaustion: none (pools full, statements few). Rate-limit false
positives on the account budgets: none from 270 accounts at about one request a second each; the one admin account that polled
three console routes at once reached its 60 a minute twice in 10 minutes (G263). A hot Redis key: none. A memory leak within
35 minutes: none. A load-generator artefact: none (timer lag under 3 ms).

## 8. The gateway OpenAPI lists the Week 10 to 14 routes

Checked 2026-10-21 on the running scratch stack: `GET /docs/json` of the gateway (181 paths, 219 operations), of
user-provider (177 paths) and of ai-content (95 paths). Every route of the audit below is in the gateway document with its
`/api/v1` prefix: `GET /dashboard`, `GET /profiles/{id}/dashboard`, `/health-map`, `PUT /health-map/goals/{domain}`, `/case`,
`GET /care-team/my-patients`, `POST /care-plans/{planId}/approve`, `POST /check-ins`, `POST /clinician-notes`,
`POST /red-flags`, `GET /consent-verification`, `POST /consent/verify`, `GET /admin/console/summary`,
`GET /admin/reports/outcomes`, `GET /providers/me/reports/adherence`, `POST /outcome-review/narrative`,
`POST /care-plan/draft`, `POST /rro/domain-classification`, `GET /reports`, `GET /benchmarks`, and the GDPR routes
(`/users/me/data-export`, `/users/me/gdpr-erase`, `/users/{id}/gdpr-erase`). Comparing every public operation of
user-provider and ai-content with the gateway document found none missing outside the groups the gateway deliberately leaves
out (`/progress`, `/marketplace`, `/notifications`, the provider self-service groups, `/ai/*`, `/documents/*`): those are
routed but not listed (`swagger.ts:60-80`, G266). The list is a snapshot of the tree on that day, which includes the
GDPR routes another card was finishing.

## 9. What this test does not measure

* **The dev EC2 (t3.medium).** Nothing here ran there. Different CPU, 2 vCPU shared by every service, Postgres and Redis,
  burstable credits, and a network between the processes. Section 5.4 gives the cores each part used; the real question is
  answered by running this same script against the dev stack, which needs the dev databases to be seedable and is a decision
  for Milan (the script refuses to touch a database that is not its own scratch one).
* **Network latency.** Loopback. Every extra millisecond to RDS or ElastiCache is paid per statement and per Redis command, and
  a dashboard makes 45 statements and about 10 Redis commands.
* **Real clients.** No TLS, no browser, no CDN, no WebSocket, a client with unlimited sockets.
* **Routes outside the mix**: the AI calls that cost money or seconds (intake classification, care plan draft, outcome
  narrative, report extraction: the OCR provider is `fake`), file uploads and downloads to S3, booking creation, payments,
  login and registration under load (setup only), the consent emails, the nightly consent scan, GDPR export and erase, the
  check-in reminder job (switched off), event-bus fan-out under write load.
* **Event-loop lag inside the services.** Not instrumented; saturation is read from CPU above one core and from the flat
  throughput. Request logging at `info` (each request writes two lines) was left on and its share of the CPU was not separated.
* **Long-run memory.** Ten minutes at 50 users after 25 minutes of levels. A leak that needs hours would not show.
* **Run-to-run noise.** Two passes at 100 users differ by 1.8x; the machine was shared. A second run could move any p95 by half.
* **Concurrency of writes to the same profile.** Each patient writes to its own profile; two clinicians and a patient writing
  to one profile at once, and the append-only triggers under contention, were not exercised.
* **The 366-day outcomes report** and other known-slow ranges of docs/35.

## 10. Reproducing the diagnosis

`scripts/load-probe.ts` is the tool behind section 5.6: after a `--keep` run it logs in one account, hits one path with N
concurrent callers for a few seconds, through the gateway or straight at a service (`--direct user`), and prints requests a
second, p50/p95/p99 and the CPU of each service while it ran.

```bash
bun run scripts/load-probe.ts --path '/profiles/{self}/dashboard' --who patient --accounts 16 --conc 8 --seconds 8
bun run scripts/load-probe.ts --path '/profiles/{self}/dashboard' --who patient --direct user      # skip the gateway
```

The per-account budgets of doc 33 answer 429 above 2 requests a second from one account: spread the callers over `--accounts`
or restart the service under test with `LIMITS_<KEY>_MAX` raised (the numbers in 5.6 were taken that way). Statements per
request: reset `pg_stat_statements` in each scratch database, run the probe, read `calls` (container `longeny-load-pg`, user
`longeny`, databases `lt_core` and `lt_ai`; filter on `dbid`, the view is cluster-wide).

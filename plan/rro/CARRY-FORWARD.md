# Carry-Forward Register

**The one file to read before planning any week.** Everything decided, found or designed
but not yet built, in the order it has to happen. Updated 2026-09-22.

If this disagrees with a week file, this is newer. If it disagrees with
`prep/RRO_MVP_Gantt_Chart.xlsx`, the XLS wins on scope and this wins on "what did we learn
since".

---

## A. Decided, and what is genuinely still open

**A1 and A2 were decided 2026-09-06.** They had been waiting on Vijay; the architecture
calls were made rather than left blocking Week 8. Both design docs now carry the answers
and the reasoning.

| # | What | Status | Written up |
|---|---|---|---|
| A1 | **Care team model.** One team per patient, one lead (partial unique index). Role lives on the membership. Profile-scoped, never account-scoped. A lead or admin may add; **membership grants no access until per-member consent exists**. Deactivating a profile ends every membership in the same transaction. | **DECIDED** — D-1…D-5 all answered | [care-team-model.md](./care-team-model.md) |
| A2 | **Verified consent by email.** Threshold 18 / DPDP, held in config with the jurisdiction written onto each row. `pending` is usable and labelled, but blocks AI analysis and every provider surface. Two reminders, expire at 14d, one manual re-send. | **DECIDED** — all four answered | [verified-consent-design.md](./verified-consent-design.md) |
| A2b | **Verified consent part 2 (V-W14-1).** Auto-request at dependent creation, attestation for people who cannot respond, seat re-point to `verified_consent`. Built, tested, docs/32 section 8. No backfill (G201, G203). | **BUILT** | week-10-gaps G201-G205 |
| A2c | **GDPR export and erasure, all tables Weeks 6-13 (V-W14-1).** Registries per service, complete export, executed erasure with certificate, append-only door. Open: scheduler timer and app-role grant (G211, G212, Milan), clinician notes and outcome reviews are RETAINED BY LAW at erasure (patient link replaced by a random token; period `CLINICAL_RECORD_RETENTION_YEARS`, default 10, G232 Vijay to set), financial retention `PAYMENT_RETENTION_YEARS` default 7 (G235, G238). | **BUILT**, ops items open | docs/37, G206-G238 |
| A3 | **Bedrock WORKS — corrected 2026-09-22.** The blocker was never account-wide. From the dev box's **instance role**, `global.anthropic.claude-sonnet-4-5-20250929-v1:0` and `global.anthropic.claude-haiku-4-5-20251001-v1:0` invoke successfully in **both** us-east-1 and ap-south-1 — verified by invoking them. What fails is (a) the IAM **user** `VISHAL`'s own credentials and (b) every **`apac.`** profile, which still returns `INVALID_PAYMENT_INSTRUMENT` because its Marketplace subscription cannot complete. The agent's `AWS_BEDROCK_API_KEY` is also invalid and unused — the container carries an empty key and works on the role. **Consequence: the 28h logged as idle (M-W7-1, P-W7-2, P-W7-3, P-W7-4) is buildable now.** The one open question is residency, not billing: a `global.` profile may serve the request outside India, so DPDP for real PHI still argues for `apac.`, which needs the client's billing fixed. | **UNBLOCKED for build; `apac.` still blocked on client billing** | verified 2026-09-22 |
| A4 | **M-W6-2 calendar invite** — **RESOLVED 2026-09-10.** booking-service stays internal, so the card was descoped and archived. The invite service, ICS attachment, calendar channel and delivery logging all still work internally and need no rebuild if booking-service is ever brought into client scope. | **CLOSED** | Trello, archived |
| A5 | **Report text extraction: text layer first, AWS Textract only where needed.** Decided 2026-09-18 by Vishal. PDF text layer is read page by page for free; only pages with too little text are split out and sent to Textract `AnalyzeDocument` (TABLES), synchronously, in **ap-south-1** (data stays in India; HIPAA-eligible). JPEG / PNG / TIFF always go to Textract. DICOM is stored, not read (`not_applicable`). WebP dropped (Textract can't read it); HEIC converted to JPEG by the app. Unreadable photo → `failed`, "could not read — please retake". Runs as a worker inside ai-content (poll loop, `FOR UPDATE SKIP LOCKED`, no public endpoint). OCR text is never final values; a later AI step may only propose. Cost ~$15 / 1,000 OCR pages (AnalyzeDocument TABLES), ~$1.50 / 1,000 for DetectDocumentText, pay per page — verify on AWS pricing before quoting. User approved enabling Textract. The IAM grant **was applied** and is proven: the hierarchical live run on 2026-09-18 read real scans through Textract at 96.8–99.5% confidence. | **DECIDED and live** | `prep/planning/10-week8-reports-and-ocr.md` §5, §7, §8 |

### The consequence of A1+A2 that changes Week 8's shape

They are one piece of machinery, not two features. The care team's per-member consent (A1
D-4) is built on A2's `consent_request` table — same token, same expiry, same confirm and
decline endpoints, different copy. So the build order is fixed:

> **consent machinery → `care_team_member` + access resolver → Week 8 §8.1 and §8.2**

Built the other way round, the workspace queries an assignment that does not exist yet and
the team table grows its own bespoke consent. **Sequencing, not hours, is what would cost a
rebuild here.**

### Still needs a human — neither blocks the build

1. **Legal confirmation of 18 / DPDP** for this pilot's jurisdiction. The number is a
   config value and every row records the jurisdiction it was taken under, so changing it
   later is cheap. Needed before real patients, not before code.
2. **The consent email's wording.** It reaches an elderly person who was not expecting it,
   about their medical data. Ships behind a draft template; the draft does not go to a real
   person unread.
3. **The clinical shape of a team** — whether a coach without a clinical qualification may
   hold standing access to a diagnosis, what a lead is accountable for. `role` is an enum;
   adding a value is a migration. Blocks the pilot, not the schema.

---

## B. Shipped — Week 7, for the record

| # | What | State | Next step |
|---|---|---|---|
| B1 | **Seven API defects** — soft-deleted profiles readable/editable/consentable/**contactable**; 500 on malformed uuid; optional `""` rejected; four broken Swagger examples; `consent_type` unenforced; and the three internal HMAC routes that never had the status check (D7) | **Shipped to `BraveLabs/` 2026-09-10.** V-W7-7 is Done. | Done |
| B2 | **Week 7 backend** — 12 endpoints, 7 tables | **Shipped to `BraveLabs/` 2026-09-10** (`f244c55..0627e12`, six commits). Client typecheck 13/13, lint 0 errors, all four services boot. `docs/18-intake-and-rro-ai.md` written for frontend engineers. | Done |

---

## C. Deferred with a reason — do not rediscover these

| # | What | Why it was deferred | Where it goes |
|---|---|---|---|
| C1 | **R6** — ai-content's 112 TypeBox `t.*` usages across 14 route files converge on `@longeny/validators` | Mechanical, touches every legacy ai-content surface, week was over cap | Week 8, V-W7-3 remainder |
| C2 | **D2 query conversion** — progress / habits / goals still filter on `user_id`, not `profile_id`. Columns and middleware exist; the queries do not use them | Displaced from Week 7, then displaced again by the Week 8 scope change | **Still unscheduled.** Written up in [week-08-workspace.md](./week-08-workspace.md) §8.8. Not on the board. |
| C3 | **SMS has no transport.** Every SMS notification records `failed` with that reason — deliberate and visible, but a dependent reachable only by phone is not reachable | No carrier chosen | Needs a product decision, not an engineering one |
| C5 | **Readings, benchmarks, trends and scores — parked 2026-09-18.** Git tag `parked/week8-readings-benchmarks-scores` in longeny-internal (commit `bc3996c` sets it aside). Contains: V-W8-1…6 (tables `biomarker_readings`, `reference_ranges`, `rro_scores`; benchmark engine and 24 unit tests; trend engine; versioned pillar scorer and advisory overall score with the no-`rro_transition` test; placeholder range seed), the 8 APIs (readings POST/GET, reading corrections, benchmarks, trends, scores POST/GET, reference ranges), P-W8-1's extraction contract `extract-v1` + prompt + eval set, and P-W8-2's score-validation sheet. Tables dropped by ai-content migration `0006_drop_readings_benchmarks_scores`. | Values were typed by hand, ranges and weights were placeholders — no clinical value yet. The report pipeline (right profile, RRO stage at upload, no leaks, text available) had to be solid first. **The 8 APIs were briefly live on the dev server and in `BraveLabs/`**; the route removal and `0006` must reach both as part of Week 8's migration. | **Revives when both exist:** (1) the AI report-reading design — model proposes values from `report_pages` text, a human confirms; `extract-v1` is the starting contract, and it needs anonymised real reports from ≥3 labs; (2) real reference ranges and scoring weights from Vijay (VG-W8-1 / VG-W8-2 table: marker, unit, sex, age band, normal/optimal bounds, pillar, source). Also still needed then: the demographics HMAC route (sex + age band). The no-auto-transition rule stands unchanged. Restore with `git checkout parked/week8-readings-benchmarks-scores -- <paths>`, then a new migration — never revert `0006`. |
| C4 | **481 `noExplicitAny` warnings**, mostly `({ body, store }: any)` in controllers | Not failing the build; the standard forbids *new* ones | Opportunistic |

---

## D. Facts that keep getting re-derived — stop re-deriving them

1. **The track ends around Week 14–15, not Week 12 and no longer Week 13.** ~183h of
   backend remain after Week 8 at 35h/week. The Week 13 figure assumed a second backend
   developer from Week 8; **that is not happening**, so it is gone. Consent (27h) and the
   care team (23h) are 50h that were never in the XLS and are both prerequisites for the
   clinician workspace. Current arithmetic and the two remaining levers — cut scope, or
   accept the date — are in
   [capacity-weeks-07-12.md §0](./capacity-weeks-07-12.md). **Do not quote Week 12 or
   Week 13.**
2. **6h/day and 35h/week only reconcile on a six-day week.** 5 × 6 = 30h. Every schedule
   here assumes Mon–Fri 6h plus Sat 5h.
3. **The dev server has no git and no rollback.** `~/longeny` is a file copy. Its schema
   was built by `db:push`, so migrations generated against an empty database would have
   failed mid-run — that is why the databases were rebuilt on 2026-09-03. Folded into
   **M-W7-3**.
4. **booking-service and payment-service have never been deployed** to the dev box, which
   is why gateway `/health` has read `degraded` for months. A real outage would look
   identical. Also M-W7-3.
5. **Two consent systems, different questions.** Caregiver consent (4 types, on a profile,
   *may I manage this person's care?*) is not account consent (7 types, on a login,
   enforced by a pg enum, *what did this account holder agree to?*).
6. **AWS is project-scoped**: `source internal-notes/aws/env.sh`. The machine's global
   `~/.aws` default is a **different account** and is not ours.
7. **The internal HMAC routes do not pass through `assertOwnership`.** There is no account
   to check them against, so each one re-stated the profile lookup by hand — and three of
   the four checked only that the row *existed*, never that it was active. A deactivated
   profile therefore stayed reachable through `notifyProfile` (a real email went to a
   removed person), `recordTransition` and `getRroStateForService`. They now share one
   `assertActiveProfileForService` helper. **Any new internal route must call it**; the
   ownership guard will not cover you there.
8. **A mock would have hidden it.** The delivery check asks mailpit, not the API response.
   A fake transport reports "not delivered" whether or not the message left the building —
   which is why `prep/testing/README.md` requires real Postgres, Redis and SMTP.
9. **Bedrock in ap-south-1 needs the `apac.` inference-profile prefix.** The bare model id
   raises `ValidationException: on-demand throughput isn't supported`. `apac.` rather than
   `global.` is a data-residency choice, not a style one: an inference profile decides
   where the request is served, and this is patient health data under DPDP. Newer models on
   this account are `global.`-only and not access-enabled.
10. **An explicit AWS credential beats an IAM role, including a placeholder one.**
   `AWS_ACCESS_KEY_ID` defaults to the literal `'test'` for LocalStack, and the Bedrock
   provider passed it unconditionally — so the instance role we attached was silently
   ignored and Bedrock answered `UnrecognizedClientException`. Only pass credentials when
   they are real; otherwise let the SDK's default chain find the role.
11. **Roles and permissions are seeded, not migrated — and the E2E suites cannot catch a
   gap.** The suites mint their own tokens with the permission list hard-coded, so they
   never read the role map from the database. `intake:write` existed in the seed and not in
   the deployed database, and the live API answered 403 to a correctly built request while
   646 local checks stayed green. The seed now runs on every deploy.
12. **A presigned S3 upload link from SDK ≥ 3.729 cannot work unless checksums are
   turned down.** The client bakes `x-amz-checksum-crc32` of the *empty* body into the
   link, so S3 rejects every real file sent to it. Every report upload link ai-content
   ever issued was dead; no test noticed because none sent bytes. Fixed in ai-content with
   `requestChecksumCalculation: 'WHEN_REQUIRED'` (M-W8-2). **user-provider's provider
   onboarding presigns the same way and is not yet fixed** — out of Week 8's scope,
   one line, needs a card.
13. **The dev box had no reports bucket at all.** Its `.env` sets no `S3_*` and no
   `AWS_REGION`, so ai-content signed links for `longeny-documents` (LocalStack's name —
   doesn't exist on our account, and bucket names are global) in `us-east-1` with the
   placeholder key `test`. ai-content now refuses to boot in production on the LocalStack
   bucket name, and uses the instance role instead of the placeholder key.
15. **With placeholder keys the SDK's default chain reaches `~/.aws`, and on a developer
   machine that is a different account** (730732747913, not ours). A local run with
   `RRO_AI_PROVIDER=bedrock` or `REPORT_OCR_PROVIDER=textract` and no project
   credentials would have billed that account and sent report text to it. Since
   2026-10-07 ai-content calls STS at boot whenever a paid provider is on and refuses to
   start unless the caller account equals `AWS_ACCOUNT_ID` (default 836533914754).
   Two more things keep local tests safe by accident, and should not be relied on: the
   `.env` exports `AWS_ACCESS_KEY_ID=test`, which shadows `~/.aws` and fails signing; and
   `AWS_ENDPOINT_URL=http://localhost:4566` sends every AWS call to LocalStack. The
   defaults `RRO_AI_PROVIDER=rules` and `REPORT_OCR_PROVIDER=fake` mean the suites never
   sign anything. Real AWS from a laptop: `source internal-notes/aws/env.sh` and unset
   `AWS_ENDPOINT_URL`.
14. **S3 enforces upload size and type only if both are signed headers.** The SDK signs
   `content-length` by default but not `content-type`. Both are now signed; LocalStack
   with `S3_SKIP_SIGNATURE_VALIDATION=0` proves S3 refuses a mismatch (its default skips
   signature checks and would pass that test for the wrong reason).

16. **ai-content profile routes use `:profileId`, not `:id`.** Elysia refuses to boot with `/profiles/:id/...` beside the existing `/profiles/:profileId/...` routes in the same service. user-provider uses `:id`. Audit still records the profile id from the param (V-W11-6).

---

## E. The order that matters

Sequencing, not hours, is what will cost a rebuild:

1. **Build A2's consent machinery before A1's team table, and both before Week 8 §8.1/§8.2.**
   The workspace depends on an access resolver that depends on membership that depends on
   consent. Any other order writes something twice.
2. **Migrate B1 to the client repo** before the client sees more of the surface.
3. **Put the Week 8 capacity trade in front of the client**, not into a developer's week.
   110h against 35h is a resourcing decision, and it is now a decision about *sequence*
   rather than *whether* — the workspace cards cannot be built without A2.

---

## G. Where things stand — 2026-09-14

### Week 7 — closed

| | |
|---|---|
| Built, tested, shipped | 12 endpoints, 7 tables. 12/12 suites, 646 checks + 7 unit assertions, 0 failures, on real Postgres, Redis and SMTP. |
| Client repo | `f244c55..158284a`, pushed. typecheck 13/13, lint 0 errors. `docs/18-intake-and-rro-ai.md` written for frontend engineers. |
| Deployed | Live on `13.126.33.146:4001` and verified there — intake, classification, summary, report timeline, RRO state, cross-account 404s. |
| Deploys | Now `git push production main`, with migrations, role seeding, health gate and `deploy-rollback`. Scripts in `infrastructure/deploy/`. |

**Three defects survived 646 green local checks and only appeared on the deployed box.**
They are D11 and the two below it; the lesson is that local green is not evidence about a
server.

**Not done and honest about it:** the migration was not file-by-file. Whole service
directories were rsynced, so 8 files outside Week 7 scope went across (admin ×3,
progress ×3, seed-providers ×2). Two one-off internal repair scripts went with them and
were removed again. **Open question for the user: leave the 8, or strip them back.**

### Week 8 — refocused on reports only (2026-09-18)

**Superseded in part.** Vishal refocused Week 8 on reports: upload to the right profile,
RRO stage at upload, strict access and audit, text extraction with Textract only where
needed (A5). Readings, benchmarks, trends and scores are parked (C5). Spec:
`prep/planning/10-week8-reports-and-ocr.md`. The text below is the scope as set on
2026-09-14, kept for the record.

Scope reassigned by the client-side lead on 2026-09-14, replacing the clinician workspace.
Plan: [week-08-reports-benchmarks-scoring.md](./week-08-reports-benchmarks-scoring.md).
Board: 20 cards, 97h active, 28h blocked on the client.

The chain being built: `report (file) → readings → benchmark → score → advice`.

Two things to hold on to:

- **VG-W8-1 blocks 19h.** Reference ranges are a hard dependency, not paperwork — three
  backend cards have nothing to compare a value against without them.
- **A score never moves a patient between care stages on its own.** Easy to hold while the
  input was intake prose; much harder now the input is a lab panel and the output feels
  objective. V-W8-6 asserts it with a test; VG-W8-2 asks for it in writing.

### Deferred again, and the order still binds

consent (27h) → care team (23h) → queue + workspace (45h). Nothing in Week 8 advances that
chain; it simply does not break it. Built out of order, the workspace gets written twice.

### Week 9 — closed 2026-10-06

Benchmark week shipped: reference import (158 markers; 93 usable, 64 `needs_review`,
1 unmapped), parser + Sonnet fallback, benchmark engine, readings/benchmarks API, usage
metering, role-only Bedrock access, alert check. Deployed on dev, 248/0/1 on the server.
Parser verified on 5 real Drlogy layouts, 15/15. Open: residency (`global.` vs `apac.`),
64 `needs_review` rows, critical thresholds, real anonymised reports from the client's
labs, SNS topic has no subscriber. P-W9-2/3/4 carried into Week 10.

### Week 10 — planned 2026-10-07: care team + care plans

Spec `prep/planning/12-week10-care-team-and-care-plans.md`; plan
[week-10-care-team-care-plans.md](./week-10-care-team-care-plans.md). The XLS Week 10
(dashboard, reporting, admin) moves to Week 13+. The chain above starts here with a
**consent bridge**: a member lands `pending_consent` and the account holder confirms through
the existing self-attested `consent:grant` path; `consent_id` re-points to verified consent
when that ships (D-4 kept, no bespoke consent). The XLS has not been edited to match.

### 2026-10-20 — client RRO Classification Framework adopted as plan of record

`prep/client-documents/rro-framework/LONGENY_RRO_Classification_Framework.docx`; spec
`prep/planning/13-rro-domain-level-framework.md`; register row G33. Domain-level RRO (8
domains, 0–4 scores, gating rule, acute, red-flag override, exit criteria, health map,
physician-confirm) is in scope Weeks 10–14; parameters and scoring come **from the document
itself**, no threshold request. Week files 11–14 rewritten. Shared task sheet:
`~/Downloads/Meet-Recordings/longeny-tasks-weeks-5-14.xlsx`.

**D22 — rate limits and account-holder notifications built (V-W13-7, V-W13-8; 2026-10-20, local only; gaps G153 to G164).** Every route now has a request budget from ONE registry (`packages/middleware/src/rate-limit-policy.ts`, env `LIMITS_*`, table in `docs/33-rate-limits.md`); the address-spoofing hole (G42) is untouched and is V-W14-2, now a one-function change (`clientAddress`). Run the default e2e runner as before: it relaxes only the budgets this card added (`LIMITS_MULTIPLIER`), and `rate-limits.e2e.ts` proves the production numbers on its own instances. The account holder of a dependent is emailed when a plan is approved or a red flag is raised, behind the `notifications` consent and never while verified consent blocks (`docs/34-parent-notifications.md`, migration `0018`). Open: the dependent's own check-in reminder still ignores the consent (G160), the wording is PROPOSED (G164), the SMTP failure path is untestable (G163).

**D20 — reassessment trigger, outcome review and team change built in V-W12-3 (see G70 to G76).** Three open points need an owner: (1) **Milan: a daily cron must call `POST /internal/reassessment-scan` (HMAC), or observation-period reassessments are never queued in any environment (G73)**; report and check-in triggers work without it. (2) Vijay: the shapes marked PROPOSED (change request shape, the four review decisions, the observation-period reference rule). (3) The report trigger is best effort with no outbox (G74). `asOf` on the scan is the test clock, HMAC route only. Docs: `docs/25`. Suite: `apps/user-provider-service/test/change-team-outcome-review.e2e.ts` (+ unit file), migration `0012`, permissions `outcome_review:read|write`, `reassessment:read|resolve` (seeded, D11).

**D19 — an open red flag makes Reverse reachable from Optimise (reviewer decision on G60, 2026-10-20; built in V-W12-6). AMENDED (G69, V-W12-3 follow-up): widened to ANY step back to Reverse, i.e. from `restore` as well as `optimise`; restore to reverse was already a taxonomy edge, so the widening is that the lead's confirm of it is no longer refused 409 `CLINICAL_REVIEW_REQUIRED` while a flag is open (framework section 8: the override takes priority, Reverse is the review path). `isRedFlagStepBackFrom` in `packages/types/src/rro.ts`. Forward moves and every other transition stay gated. Original text follows.** Framework section 11: any stage may step back; an acute flag is the one case where Reverse must be reachable from Optimise directly. Rule: while a red flag or acute domain is OPEN, `optimise` to `reverse` is a permitted transition for the lead's confirm (`isValidRroTransition(from, to, { openRedFlag })` in `packages/types/src/rro.ts`), audited with the flag id(s) as the transition reason (`Open red flag <ids>: <note>`, `metadata.red_flag_ids`) and a `red_flag_step_back` row in `care_team_audit`; the classifier suggestion route and `syncReviewState` place the Reverse suggestion in that case. That one move bypasses the `CLINICAL_REVIEW_REQUIRED` gate (it is the answer to the flag); every other stage change stays gated. Without an open flag the taxonomy is exactly as before (`optimise` to `reverse` is 422 `INVALID_TRANSITION`). Tests: `transition-criteria.test.ts` (table with and without a flag), `transition-review.e2e.ts` section 8, `red-flags.e2e.ts` 8d. Docs: `docs/23`. G60 closed (note row in `week-10-gaps.md`).

**D21 — user decisions 2026-10-20 20:55 IST.** Paid runs approved ("go for paid runs"): second P-W11-3 eval (ceiling $3.14), final --real incl. private-doc-1 scan (ceiling $3.00), P-W12-2 real backlog if the first two stay ≤ $3.60 together. Product calls delegated ("do best in other decisions"): no cap on dependents (G91 open for product), parent email on dependent plan approved / red flag raised behind the `notifications` consent (V-W13-7), guardian proof deferred (G95). Dev deploy (M-W12-1) and SMS carrier (M-W12-2) still need the user's access/account.

**D18 — paid runs on 2026-10-20 and how they were approved.** The user approved by voice call relayed into the implementing session ("Yes, go on and run all of this and please keep in check that we are using the Longeny AWS account"); the reviewer's two popup questions timed out. Real spend $3.28 (real2 $0.62, eval $2.15, real3 $0.15, real4 $0.35), all on account 836533914754. Metering showed a further $1.32 of textract rows with 0–2 ms durations: the FAKE OCR provider priced as Textract (recorder defect, G55) — not spend. Rule from here: a [VOICE CALL] answer in either session counts as the user; every paid run still prints estimate, ceiling and metered cost, and the reviewer reconciles against ai_usage by hour (UTC).

**D17 — repo sync, checked 2026-10-20.** Source under `apps/` and `packages/` is identical between the client repo and this repo's HEAD (0 differing files; this repo additionally holds booking-service, payment-service, tests, eval, scripts, and the uncommitted Week 10 work). The client repo held 12 frontend docs, `infrastructure/terraform/` and `tests/` that never existed here; mirrored into `docs/delivered/`, `infrastructure/terraform/`, `tests/` (uncommitted). Internal `docs/` remains the newer set.

**D16 — the classifier moves the stage itself.** `rro-ai.service.ts` records a transition with
`source: ai_classifier` whenever confidence ≥ 0.70 (both repos). Framework §13 forbids it.
Until V-W11-7 ships, never tell the client "AI never moves a stage"; say "only above a 0.70
floor, audited, gate planned".

---

## F. Where everything lives

| | |
|---|---|
| Week plans, capacity, open designs | `longeny-internal/plan/rro/` — internal only, never migrates to the client repo |
| Standards gate applied per card | [00-engineering-standards.md](./00-engineering-standards.md) |
| Scope source of truth | `prep/RRO_MVP_Gantt_Chart.xlsx`, `prep/RRO_MVP_Work_Plan.xlsx` (Week 8 row 13b is flagged PENDING) |
| Board | Trello `LONGENY MVP — 60-Day Sprint`, lists Week 6 / Week 7 / In Progress / In Review / Done / Blocked. **The board only ever holds the current week.** Future-week work lives in these plan files and in the XLS until that week is planned — do not create a list or cards ahead of it |
| Secrets, AWS, PEM | `internal-notes/`, `pemKey/` — outside both repos, committed to neither |

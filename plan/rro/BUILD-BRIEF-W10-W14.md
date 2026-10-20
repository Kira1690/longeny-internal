# Build brief — Weeks 10–14 (for the implementing agent)

Written 2026-10-20. The implementing agent builds; the reviewing session reviews. Read this
file first, then the files it points to, then start. Do not re-plan.

## Ground rules (non-negotiable)
1. Everything is built in **`longeny-internal/` only**. Never touch `BraveLabs/`, never deploy,
   never SSH to the dev box, never create Trello cards.
2. **Testing improvement principle** (`prep/testing/README.md`, first section) is binding from
   Week 11: zero mock, zero stub, zero seeding; real login tokens; DB evidence and
   cross-check for every write; side-effect rows verified; full negative matrix per route.
   New card **V-W11-9** (after V-W11-7, before Week 12): convert the Week 7–10 suites' setup
   to real API calls (register → login → create profile) and remove locally signed tokens.
   Real Postgres / Redis / SMTP / LocalStack S3 in tests, no mocks. Containers: `w7pg`,
   `w7redis`, `w7mail`, `w8s3`. Suites run through `./scripts/run-e2e.sh`; add every new suite
   to it.
3. **Real pipeline acceptance** (`prep/testing/README.md`): cards touching intake / reports /
   OCR / extraction / benchmarks / classification / scoring are accepted only when
   `real-pipeline.e2e.ts` passes on original documents through Textract + Sonnet with gold
   assertions; each week closes with one full real run (cost reported). The user has approved
   this spend for acceptance runs; report every run's cost, and still ask before anything
   outside these runs (bulk re-runs, new paid services).
   AWS: never the machine's `~/.aws`. Local `.env` keeps placeholder keys and
   `RRO_AI_PROVIDER=rules`, `REPORT_OCR_PROVIDER=fake`, so no suite ever signs a real request.
   A model run needs `source internal-notes/aws/env.sh` and is done only when a card says so.
4. Commits: plain single-line messages, **no Claude trailer, no co-author line**. Author =
   the role: Kira (backend: user-provider, gateway config, packages), Pushparaj (ai-content,
   prompts, evals), Milan (gateway, infra, ops notes). Commit per card, after its suite is green.
5. Gates per card before it is called done: `bun run typecheck` clean, `bun run lint` 0 errors,
   its suite green on fresh services, docs entry under `docs/` for any new endpoint, a row in
   `plan/rro/week-10-gaps.md` for every placeholder or open question (append, never rewrite).
6. Elysia: route params under `/profiles` must be `:id`; audit profile id via
   `requestCtx().auditProfileId`; `.state()` is shared, never put request data in it.
7. Secrets only in `internal-notes/` or `pemKey/`. Never read `~/.claude/.credentials.json`.

## Where the plan lives
- Card list, owners, order: `~/Downloads/Meet-Recordings/longeny-tasks-weeks-5-14.xlsx`,
  tab "Plan W10-W14" (also mirrored card-for-card in the week files below).
- Week files: `week-10-care-team-care-plans.md` (§10.7 is the only Week 10 work left),
  `week-11-domain-rro.md`, `week-12-review-and-transitions.md`,
  `week-13-health-map-dashboard.md`, `week-14-pilot-readiness.md`.
- Specs: `prep/planning/12-week10-care-team-and-care-plans.md`,
  `prep/planning/13-rro-domain-level-framework.md` (data model §2, engine §3, defaults §5).
- Client source of truth for RRO: `prep/client-documents/rro-framework/LONGENY_RRO_Classification_Framework.docx`.
- Tests: `prep/testing/week-10-care-team-tests.md`, `prep/testing/week-11-rro-domain-tests.md`.
- Facts and traps: `CARRY-FORWARD.md` (D1–D17), `week-10-gaps.md` (G1–G34).

## Order of work
0. **Resume Week 10 first.** Working tree holds ~60 uncommitted Week 10 files, built but the
   full runner was never run. Run `./scripts/run-e2e.sh` on fresh services, fix, then commit
   by role. Also commit the plan/doc changes of 2026-10-20 (plan/rro, docs/07, docs/delivered,
   infrastructure/terraform, tests) as Kira.
1. V-W10-7 domain model + marker→domain map (schema, migration, enum incl. `insufficient_data`).
   VG-W10-2 / VG-W10-3: write `rro_domain_config` v1 straight from the document §5–§8 and the
   critical-domain list; put open questions as gaps.
2. Week 11 in this order: V-W11-8 functional inputs → V-W11-6 engine → P-W11-4 fixtures →
   P-W11-3 AI assessment → V-W11-7 physician gate (after this, no `source: ai_classifier`
   transition may ever be written) → V-W11-1/2/3 tasks, check-ins, adherence → P-W11-5 OCR
   table fix → P-W11-1/2.
3. Week 12: V-W12-5 red-flag override → V-W12-6 transition criteria both ways → V-W12-3 →
   V-W12-1/2 queue + case detail → P-W12-2 section-7 e2e → P-W12-1 → M-W12-1/2 → V-W12-4.
4. Week 13: V-W13-5 health map → V-W13-1 dashboard → V-W13-2 outcomes → V-W13-3 admin →
   V-W13-7 rate limits → V-W13-4 consent part 1 → P-W13-1 → M-W13-1.
5. Week 14: V-W14-1 consent part 2 + GDPR → V-W14-2 security pass → V-W14-3 load + docs →
   V-W14-5 scoring review → P-W14-1 → M-W14-1 runbook (prepare only; no production deploy
   without the user) → V-W14-4 migration list prepared, **not executed**.

## Parallelism
Backend (Kira) and AI (Pushparaj) cards can run in parallel sub-agents on separate ports;
they share `packages/types` and `packages/validators`, so one of them owns those files per
card and the other waits. Never two agents on the same migration folder at once.

## Reporting back
After every card: one line in the week file's status section (card, suites, commit hash),
and a Whisper notification. Stop and ask (ask_question) only for: a migration that would
drop data, a decision the specs mark **[PROPOSED]** that changes an API shape, or anything
touching AWS billing.

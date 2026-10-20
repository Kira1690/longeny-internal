# Week 11 — Domain-level RRO engine, physician gate, tasks and check-ins

Proposed 27–31 Oct 2026. Spec `prep/planning/13-rro-domain-level-framework.md`; tests
`prep/testing/week-11-rro-domain-tests.md`. Replaces [week-11-integration-qa.md](./week-11-integration-qa.md)
(integration + eval content moves to Weeks 12 and 14).

## Backend — Vishal 35h
- **V-W11-6 Deterministic domain scoring engine — 10h.** Inputs A–D (incl. functional inputs
  and the medication layer) → score 0–4 per domain → overall by gating rule (§7); a red
  flag → overall Reverse + `review_required`. Config version on every classification. Tests §2.
- **V-W11-8 Functional assessment inputs — 4h.** Grip, mobility, balance, walking, VO2, daily
  living as intake fields; wearables import endpoint only if the client confirms (F4).
- **V-W11-7 Physician-confirm gate — 6h.** Classifier writes `suggested_state` only;
  `POST /profiles/:id/rro-state/confirm` lead-only; `source: ai_classifier` never written
  again (§13). Tests §4.
- **V-W11-1 Care plan tasks + clinician notes — 6h.** `item_key` join from Week 10.
- **V-W11-2 Check-ins API + missed check-in reminder — 6h.**
- **V-W11-3 Adherence + outcomes table — 4h.**
- V-W11-5 cross-tenant suite — 1h/week ongoing, covers every profile-scoped route through Week 13.
  (Rate limits moved to Week 13 as V-W13-7.)

## AI — Pushparaj 26h
- **P-W11-3 AI domain assessment — 10h.** Same output shape as the engine; §2–§4 wording
  in the prompt; compared against the engine on the fixture set. Tests §7.
- **P-W11-4 Per-domain eval fixtures — 6h.** The document's worked examples (§1, §9, §11); regression fails the build.
- **P-W11-5 OCR table-parsing fix (G19) — 4h.** Values from OCR table rows, not line text.
- P-W11-1 eval harness + guardrails — 4h. P-W11-2 plan draft generation — 2h start.

## DevOps — Milan 6h: M-W11-1 CI for the new suites, staging refresh, deploy Week 11 cards.
## Vijay 4h: VG-W11-1 plan item categories + adherence definition.

## Exit
Eight domain statuses on every classified profile; overall by gating; no AI-sourced
transition rows after the gate date; a week of check-ins yields an adherence number.

## Added 2026-10-20 — V-W11-9 test suites onto the testing improvement principle — 6h
`prep/testing/README.md` first section is binding from Week 11. Convert the Week 7–10 suites:
tokens from real auth-service login, accounts/providers/profiles via the API, DB evidence and
cross-check per write, full negative matrix per route. Runs after V-W11-7, before Week 12.

## Added 2026-10-20 — P-W11-6 real-pipeline acceptance suite — 8h (Pushparaj)
User instruction: a card touching intake / reports / OCR / extraction / benchmarks /
classification / scoring is accepted only when `test/real-pipeline.e2e.ts` passes on the
original documents through Textract + Sonnet with gold assertions (`run-e2e.sh --real`,
cost reported). Order: V-W11-7 → P-W11-3 → P-W11-6 → V-W11-1/2/3 → … Week closes with one
full real run; numbers recorded here.

## Added 2026-10-20 — P-W11-7 parser fixes from private-doc-1 — 6h (Pushparaj)
A real non-vendor report (owner's own, gitignored `fixtures/private/`, "private-doc-1") showed,
pre-fix: 32/33 values, 14/33 printed names preserved (method text glued, group header lost),
21/33 mapped (alias gaps, composite word order), 30/33 ranges (Indian digit grouping), A/G ratio
not extracted (unitless). Fix the five; aliases additive only. Acceptance numbers in the card.

## Added 2026-10-20 — P-W11-3b prompt v2 and retry-once for the domain assessor (reviewer-approved)
First paid eval: 96.3% domain-status agreement but 10 of 92 fixtures lost to `overall.state: null`
with scored domains. Prompt `domain-assess-2` states the overall/null rule and negation examples;
one retry on exactly that contract violation (validator sentence quoted back, nothing else), both
calls metered, `attempts` returned; falls back to the rules engine if the second answer also fails.
Details in [real-pipeline.md](./real-pipeline.md). Second paid eval measures the retry. Gap G56 (acute
metabolic threshold) logged in week-10-gaps.md. No migration; `attempts` is not stored on the row.

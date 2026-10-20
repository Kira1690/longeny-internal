# Week 10 — Care Team + Care Plans

Planned 2026-10-07. Spec of record: `prep/planning/12-week10-care-team-and-care-plans.md`.
Test plan: `prep/testing/week-10-care-team-tests.md`.
Replaces [week-10-dashboards-reporting.md](./week-10-dashboards-reporting.md) as the Week 10
plan; that content moves to Week 13+ (see §5).

## Why this and not the dashboard

The 2026-10-04 meeting made the provider journey the next step: care plan, tasks,
check-ins, provider dashboard. Every one of those reads from a care team, and there is
no care team table ([care-team-model.md](./care-team-model.md) §1). §E of
[CARRY-FORWARD.md](./CARRY-FORWARD.md) sets the order: consent → team → workspace. The
consent machinery (27h) does not fit; §10.0 below is the bridge that keeps the order
honest without building it yet.

## 10.0 Consent bridge — decision to hold

New member → `pending_consent`. The account holder confirms through `consent:grant`
(the caregiver-consent path that already exists and is already self-attested). Row →
`active`, `consent_id` → the caregiver_consent row. Verified consent later re-points the
same column. No bespoke consent on the team table (D-4 kept).

## 10.1 Schema, migration, audit, deactivation hook — 6h — V-W10-1
- `care_team_member`, `care_team_audit`, enums `care_team_role`, `care_team_status`,
  `care_team_removed_reason`. Partial unique: one `is_lead` per profile among active.
  Unique (profile_id, provider_user_id) where status <> removed.
- `ProfileService.deactivate` ends memberships and archives the plan in the same
  transaction (D-5).
- Test: 1.1–1.5, 2.9.

## 10.2 Team CRUD — 8h — V-W10-2
- Routes under `/profiles/:pid/care-team` and `GET /care-team/my-patients`
  (user-provider; gateway already proxies `/profiles/*`).
- `care_team:manage` held by admin and by the lead on that profile (service-layer
  `is_lead` check; role alone never grants). Owner removes anyone, no permission.
- Lead transfer atomic. Removing the lead with other active members is refused.
- Every mutation writes `care_team_audit`; every read writes the PHI audit.
- Test: 2.1–2.8, 2.10, 5.1–5.2.

## 10.3 Access resolver — 4h — V-W10-3
- `resolveProviderAccess(providerUserId, profileId)` in user-provider: profile active →
  membership → booking (existing `/internal/bookings/access`) → none.
- Internal route `GET /internal/profiles/:pid/provider-access`. Must call
  `assertActiveProfileForService` (CARRY-FORWARD D7).
- ai-content `ProfileAccessService.providerHasAccess` asks user-provider instead of
  booking. Nothing else in ai-content changes.
- Test: 3.1–3.6.

## 10.4 Negative suite — 5h — V-W10-4
- Cross-account, cross-profile within an account, per-role negatives, deactivated
  profile, booking-service down. Real Postgres/Redis, serial and parallel.

## 10.5 Care plans: tables, create, read, version — 7h — V-W10-5
- `care_plans`, `care_plan_versions`. `PUT` always creates version n+1 draft.
- `items[]` jsonb with `item_key` (Week 11 adherence joins on it).
- Owner sees approved versions only; drafts never leave the provider side.
- Test: 4.1, 4.4, 4.7, 4.8.

## 10.6 Approve, archive, visibility, docs — 5h — V-W10-6
- Approve: lead only, `care_plan:approve` + `is_lead`, audit row, previous approved →
  superseded. Archive: lead or admin.
- Internal `GET /internal/profiles/:pid/care-plan/active`.
- Swagger via `documented()`; `docs/22-care-team-and-care-plans.md` for the front end.
- Test: 4.2, 4.3, 4.5, 4.6, 4.9.

## 10.7 Domain model + scoring configuration — added 2026-10-20 — V-W10-7 (6h), VG-W10-2, VG-W10-3
Backend for this week was already 35h and is built; 10.7 is the only backend work left in
Week 10, so the week lands at 41h on paper and 6h in practice.
Client's RRO Classification Framework (`prep/client-documents/rro-framework/`) is the plan of
record from this date; spec `prep/planning/13-rro-domain-level-framework.md`.
- `rro_domain` enum (8 domains), `rro_domain_state` (score 0–4, status, baseline, goal),
  `rro_domain_transition`; `rro_state` gains `review_required` and `suggested_state`.
- `marker_domain` map over the 158-marker dictionary.
- VG-W10-3: medication-burden / comorbidity rule and the critical-domain list (default: every
  domain with a clinical Reverse indicator in §5) before the engine starts.
- Status enum includes `insufficient_data`.
- Scoring configuration written straight from the document (§5 indicators, §6 inputs, §7
  scores and gating rule, §8 red flags) as versioned jsonb; Vijay reviews, no threshold
  request to the client.
- Test: week-11-rro-domain-tests §1.

## AI track — Pushparaj ~30h
- P-W10-1 `report_sections` + `GET /reports/:id/sections` — 6h (1h with Vishal).
- P-W10-2 gold set + harness — 10h (carried from W9).
- P-W10-3 fallback prompt tuning — 6h (carried).
- P-W10-4 benchmark narrative written into `report_sections` — 8h.

## DevOps — Milan ~15h
- M-W10-1 gateway Swagger merge; provider-role gate on `/care-team/my-patients` — 3h.
- M-W10-2 deploy + verify per card — 6h.
- M-W10-3 SNS subscriber + paging test — 2h.
- M-W10-4 Textract re-test on real scans — 2h.
- M-W10-5 pricing verified against ap-south-1 — 2h.

## Vijay — 4h
- VG-W10-1: clinical shape of a team (care-team-model §7) and the approval model.

## 5. Moved out
User dashboard API (12h), outcomes + reporting (22h + 6h AI), admin console (6h): Week 13+.
Verified consent (27h): Week 13+. Week 11 = tasks, notes, check-ins, adherence, outcomes
table, rate limits. Week 12 = provider queue, case detail.

## Status — 2026-10-07, end of day (resume here)

> 2026-10-20: §10.7 added; not built. Build order unchanged: e2e → commit → then 10.7.

**Built in the working tree, NOT committed.** `git status` shows ~58 changed/new files.
Nothing migrated to BraveLabs, nothing deployed; that is deliberate for this week.

| Card | State | Evidence (each run by its builder on fresh ports, real Postgres) |
|---|---|---|
| V-W10-1 schema/migration/permissions/deactivation | built | migration 0005 applied; `care-team-schema.e2e` 18/18; 17 permission rows seeded |
| V-W10-2/3/4 team CRUD, resolver, ai-content switch, negative suite | built | `care-team.e2e` 102/102; 3.5 cross-service verified; `verify-permissions.ts` OK |
| V-W10-5/6 care plans | built | `care-plan.e2e` 87/87 |
| P-W10-1/4 report_sections + narrative | built | migration 0010; `report-sections.test` 25, `report-sections.e2e` 48; all ai-content e2e re-run green |
| P-W10-2/3 gold set + prompt tuning | built | 341 unit; parser-only floors asserted; model run 100% on 20 reports ($0.47) |
| M-W10-1 gateway gate `/care-team/my-patients` | built | gateway e2e §5b written, **not run** |
| M-W10-4 Textract real scans | done | `infrastructure/ops/textract-real-scan-check.md`, gap G19 |
| M-W10-5 pricing | done | `infrastructure/ops/pricing-verification.md`, version 2026-10-07 |
| AWS account guard (unplanned) | built | ai-content refuses boot on wrong account; CARRY-FORWARD D15 |
| M-W10-2 deploy, M-W10-3 SNS subscriber, VG-W10-1 | not applicable / waiting | G11, G2, G4 |

Repo gates at end of day: `bun run typecheck` 15/15 clean; `bun run lint` 0 errors, 594
warnings; ai-content `bun test test/*.test.ts` 341 pass.

**Not yet done (tomorrow, in this order):**
1. Full `./scripts/run-e2e.sh` on fresh services (the runner now includes the W9/W10
   suites). It was started and stopped at the user's request; the old :3002–:3004
   services were killed, so the runner will boot fresh code. Needs w7pg, w7redis,
   w7mail, w8s3 running (all were).
2. Fix whatever that run shows; then commit in longeny-internal, by role:
   Kira for user-provider/gateway-config/aws guard, Pushparaj for ai-content sections,
   gold set, prompt; Milan for gateway, pricing, ops notes. Plain messages, no trailer.
3. Seams: G22 is closed by the resolver switch (sections reads use `assertCanRead` →
   `providerHasAccess` → user-provider resolver); G31 (care-plan membership shim) is open.
4. Update `prep/planning/12-...md` §6 decisions with what was actually built (G25, G27).

5. **2026-10-20 — client RRO framework document** makes domain-level RRO mandatory; see G33.
   Week 10 gains V-W10-7 (domain model + marker→domain mapping), VG-W10-2 (scoring
   configuration from the document) and VG-W10-3 (medication layer, critical domains). The W10–W14 plan of record is the sheet named in G33.

All open items: [week-10-gaps.md](./week-10-gaps.md), G1–G33.

## Week 10 exit criteria
Spec §9. In one line: a lead builds a team the owner confirms, the team sees exactly one
profile, the lead approves a versioned plan the patient can read, and ai-content serves a
report on membership alone.

## Status — 2026-10-20 (implementing agent)

- Step 0: full `./scripts/run-e2e.sh` green after two test fixes (care-team 4.9 audit race; gateway 5b provider token). Commits fe1b378, 2e97bfa, f9cf0f0, eb74c08. Gateway e2e §5b now run: 50/0. care-plan.e2e 87/0.
- V-W10-7 / VG-W10-2 / VG-W10-3: built. user-provider migration 0006 (`rro_domain_state`, `rro_domain_transition`, `rro_state` review/suggestion columns), `rro-domain.service.ts`; ai-content migration 0011 (`marker_domain`, `rro_domain_config`), config v1 seed. Suites: rro-domain-schema 25/0, marker-domain 27/0, rro-domain-config 19, ai-content unit 360. Gaps G35–G39.

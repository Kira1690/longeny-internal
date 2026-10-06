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

## Week 10 exit criteria
Spec §9. In one line: a lead builds a team the owner confirms, the team sees exactly one
profile, the lead approves a versioned plan the patient can read, and ai-content serves a
report on membership alone.

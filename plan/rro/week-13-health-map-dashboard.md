# Week 13 — Health map, functional inputs, dashboard, outcomes, admin, consent part 1

Proposed 10–14 Nov 2026. Takes the content of [week-10-dashboards-reporting.md](./week-10-dashboards-reporting.md)
(XLS rows 17–19) plus the framework's §6 C, §14.

## Backend — Vishal 35h
- **V-W13-5 RRO Health Map — 8h.** Baseline / current / 90-day / goal per domain, per profile,
  with why / working-on / next from the plan and latest assessment (§14); baseline set on the
  first physician-confirmed classification, goal lead-editable. Tests §6.
- **V-W13-7 Rate limits — 2h** (moved from Week 11). **Built 2026-10-20, local only:** one registry (`packages/middleware/src/rate-limit-policy.ts`), every route audited and limited, `docs/33-rate-limits.md`, suite `apps/user-provider-service/test/rate-limits.e2e.ts` (+ unit file); gaps G153 to G158. G42 (address spoofing) stays V-W14-2.
- **V-W13-8 Parent/guardian notification — 3h** (reviewer decision D21, added 2026-10-20). **Built 2026-10-20, local only:** email to the account holder of a dependent when the plan is approved or a red flag is raised, behind the `notifications` consent; `docs/34-parent-notifications.md`, migration `0018`, suite `parent-notifications.e2e.ts`; gaps G159 to G164.
- **V-W13-1 User dashboard API — 8h.** One call per profile incl. the health map.
- **V-W13-2 Outcomes + reporting — 8h.** Transitions over time, adherence across a provider's profiles.
- **V-W13-3 Admin console — 3h.** V-W13-4 verified consent part 1 — 6h.

## AI — Pushparaj 6h: P-W13-1 outcome-review narrative.
## DevOps — Milan 6h: M-W13-1 index/query performance on seeded data, monitoring. **Built 2026-10-21, local only (not committed, not deployed):** gateway routes for the AI-content, dashboard, public consent and `/users` paths with a route audit of every service (`docs/36-gateway-routes.md`, G99, G121, G144); three systemd timers behind one signed client `infrastructure/ops/internal-job.sh` (reassessment 02:00, outcomes compute 02:30, consent scan 03:00 IST; runbook section 11; suite `infrastructure/ops/test/internal-jobs.e2e.ts`); `adherence.computed_at` on the admin report (G127); performance on 20,000 seeded profiles with migration 0019 (`scripts/perf-seed.ts`, `docs/35-performance.md`, G122); six new alert checks. Framework diagram, "Shared infrastructure": scheduled jobs, monitoring and performance evidence now exist locally. Open: the `enum_range` patch (G165), a decision on the weekly outcome grid (G169).
## Vijay 2h: VG-W13-1 consent wording. (Medication layer moved to Week 10 as VG-W10-3.)

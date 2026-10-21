# Week 14 — Scoring review, consent finish, security, load, production, handover

Proposed 17–21 Nov 2026. Last week of the track (capacity note §0: one backend developer).
Content of the old [week-12-pilot-readiness.md](./week-12-pilot-readiness.md) §12.2–12.7, plus:

- **V-W14-5 Scoring review — 6h.** Configuration checked line by line against the framework
  document; domain evals re-run; continuous loop (measure → improve → retest → adjust →
  maintain, §11) verified end to end on dev.
- **V-W14-1 Verified consent part 2 + GDPR export/erase covering every table added Weeks 6–13 — 8h.** Must cover the Week 10–11 tables: `care_team_member`, `care_team_audit`, `care_plans`, `care_plan_versions`, `care_plan_task`, `clinician_note`, `care_plan_check_in`, `check_in_reminder_log`, `profile_outcome`, `rro_domain_state`, `rro_domain_transition`, `rro_classifications` (domain rows), `report_sections`. Design point: notes and check-ins are append-only by trigger, so erasure likely runs as a privileged, audited function that drops the trigger inside its transaction (decide in V-W14-1).
- **V-W14-2 Security + RBAC pass — 8h.** Must close G42 (spoofable rate-limit key, `rate-limit.ts:80-82`). Must include **G42** (security, before any production deploy): `packages/middleware/src/rate-limit.ts:80-82` trusts `X-Forwarded-For` unconditionally; trust it only behind the gateway/ALB (trusted-proxy setting), otherwise use the socket address. auth-rbac §8 must keep passing against the production login limit. V-W14-3 load test, family flows (V-W12-4) finished, docs — 6h. V-W14-4 final migration — 7h.
- **V-W14-3 status (2026-10-21):** load test and docs pack built, nothing deployed. `scripts/load-test.ts` and `scripts/load-probe.ts`, `docs/39-load-test.md`, the start-here section and full index in `docs/README.md`. Result on a laptop: the criteria hold up to 50 VUs (about 60 req/s, 10 minute soak flat) and fail at 100 VUs (read p95 1.9 to 3.3 s, zero errors); the dev EC2 is NOT measured. Gaps G256 to G266 (patches proposed, none applied). Family flows (V-W12-4) are not part of this status.
- **P-W14-1 Final prompt tuning — 12h.** **M-W14-1 Production, monitoring, runbook — 12h.**
- **VG-W14-1 Pilot-readiness sign-off, demo, handover — 8h.**

## Exit (adds to the old Week 12 list)
- Every profile: eight domain statuses + overall by gating; health map populated.
- Zero AI-sourced transition rows since the Week 11 gate; every red flag cleared by a named clinician.

# Week 12 — Red-flag override, exit criteria, provider queue and case detail

Proposed 3–7 Nov 2026. Spec `prep/planning/13-rro-domain-level-framework.md` §3.4–3.5 and
[week-08-workspace.md](./week-08-workspace.md) §8.1–8.2 (queue, case detail, now on the care team).
Replaces [week-12-pilot-readiness.md](./week-12-pilot-readiness.md); pilot readiness moves to Week 14.

## Backend — Vishal 35h
- **V-W12-5 Red-flag override + acute — 8h.** Detected or clinician-raised red flag, or any
  domain at 4 → overall Reverse + `review_required`; plan approval and transitions refuse
  409 `CLINICAL_REVIEW_REQUIRED` until a clinician clears it, audited (§7, §8). Reads and
  notes stay open. Acute: flag + notify the lead (F3 default).
- **V-W12-6 Transition criteria both ways — 8h.** Forward checks rendered as "meets suggested
  criteria"; deterioration rendered as a step-back suggestion (§11); physician approves (§9–§11).
- **V-W12-1 Provider patient queue — 8h.** `my-patients` by stage, flag, review_required.
- **V-W12-2 Case detail — 6h.** Profile, intake, readings, sections, plan, check-ins, domain map.
- **V-W12-3 Change-team + outcome-review endpoints; reassessment trigger — 3h.** Queued at
  the observation period and on every new report or check-in (§12 step 9).
- **V-W12-4 Family flows (self, parent, three profiles) — 2h start, finish Week 14.**

## AI — Pushparaj 12h: P-W12-2 section-7 end-to-end test (sections → draft → plan version →
lead approval, draft never visible to the owner); P-W12-1 evals in CI, prompt versions.
## DevOps — Milan 10h: M-W12-1 full-stack dev deploy, flows re-run; M-W12-2 SMS carrier for
dependent-profile notifications (provider chosen, one delivered message verified).
## Vijay 4h: VG-W12-1 clinician flow review of queue + case detail.

**Status (2026-10-20):** M-W12-1 and M-W12-2 prepared as documents only, both Waiting (user): [deploy runbook](./week-12-m-w12-1-dev-deploy-runbook.md) and [SMS carrier options](./week-12-m-w12-2-sms-options.md). Nothing deployed, no AWS/SSH/account/API call made.

**V-W12-1 / V-W12-2 built (2026-10-20), local only:** provider queue (`GET /care-team/my-patients`, extended additively) and case detail (`GET /profiles/{id}/case`); reference [docs/26](../../docs/26-provider-queue-and-case-detail.md); gap rows G79 to G88 in [week-10-gaps.md](./week-10-gaps.md).

| Row | What | Owner | Status |
|---|---|---|---|
| VG-W12-1 | Vijay: clinician flow review of queue + case detail (the definitions of acute, overdue, last activity, plan status and the queue order; the sections of the case; the PROPOSED rows G79 to G88) | Vijay | OPEN |

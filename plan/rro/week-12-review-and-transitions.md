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

**V-W12-4 started (2026-10-20), local only:** `apps/user-provider-service/test/family-flows.e2e.ts` (registered in `scripts/run-e2e.sh` as "family flows"), real logins and real routes, no seeding. Covered: (a) self flow (sign up, one self profile, lead proposed then confirmed by the adult, plan/tasks/check-in/adherence/benchmarks/case); (b) parent flow with self plus two children (three profiles), 9 round-robin profile switches, a lead + plan + check-in + note + report per profile, a red flag on one, an outcome review on another, a reassessment trigger on the third, a team change, then an isolation sweep of 18 routes for the owner, each lead and a different parent (answers identical to an unknown profile, never 200), provider queue and case detail; (c) dependent notifications as the product behaves (check-in reminder email to the dependent's own mailbox; lead alerts stay with the care team); (d) deactivating a profile; (e) consent per profile and the pending seat. Also closes G77 (owner `rro-state` no longer names the open flag; see G90). **Remaining for Week 14 (V-W12-4 finish, with V-W14-1/V-W14-4), only as the docs/gaps show:** a profile-count rule if one is wanted (G91: today there is none, the "three profiles" of Week 11 is not enforced); parent/dependent notification when a plan is approved or a flag/acute finding is raised (G92: today nothing reaches the dependent or the parent); `notifications` caregiver consent before a message to a dependent (G93, a4-parent-delivery-design.md says required, the code does not check it); SMS to dependents (needs the M-W12-2 carrier; the SMS target records `failed`); verified consent (A2) replacing the self-attested `consent:grant` for a dependent, and consent on behalf (guardian branch off `date_of_birth`, `guardian` consent type, threshold 18/DPDP per verified-consent-design.md); dependents ageing out (a child turning 18 needs their own consent and, if they want it, their own account; no such flow exists, G94); guardian proof (G95: nothing proves the account holder is the guardian); the end-to-end family flows against the dev EC2 deploy (M-W12-1) and the full self flow through onboarding, intake, classify and booking (the Week 11 plan item 11.1), which this suite does not drive.

**V-W12-4 finished (Week 14, 2026-10-21), local only.** How each item left open above was resolved, checked against the files:
- **Profile-count rule (G91):** none built, by decision. D21 (CARRY-FORWARD, 2026-10-20) says no cap on dependents; G91 stays open only as a product question for Vijay. `family-flows.e2e.ts` still creates self plus four dependents on one account.
- **Notification when a plan is approved or a flag/acute finding is raised (G92):** closed by V-W13-8 (gap G159, `docs/34-parent-notifications.md`): the account holder of a dependent gets one email for plan approval and for a raised red flag, behind the `notifications` caregiver consent.
- **`notifications` consent before a message (G93):** closed for the account-holder email (G160, docs/34). The dependent's own missed-check-in reminder still does not check it (docs/34 says so: "G93, remaining part").
- **SMS to dependents:** not resolved. There is no SMS transport (docs/34: email only); needs the M-W12-2 carrier.
- **Verified consent replacing the self-attested grant, consent on behalf (A2):** built in two parts, `docs/32-verified-consent.md` (emailed single-use link, jurisdiction threshold `CONSENT_JURISDICTION` 18 / 16, guardian attestation G142, care team seat resting on `verified_consent`, `CONSENT_AUTO_REQUEST` default on). `consent-part-2.e2e.ts` 115/0 today. Guardian PROOF documents (G95) stay deferred (D21; docs/32 section 8.3).
- **Dependent ageing out (G94):** not built; no flow exists in the code or docs/32. Still open for Vijay.
- **Account export and erasure of the family (the GDPR half of V-W14-1):** built, `docs/37-gdpr-export-erase.md`; `gdpr-export-erase.e2e.ts` 175/0 today, with a parent holding self plus two dependents.
- **Family-flows suite:** `family-flows.e2e.ts` run today against the opt-in consent instance (`CONSENT_AUTO_REQUEST=false`, as in `scripts/run-e2e.sh`): 173 passed, 0 failed.
- **Still not done, and not part of this closure:** the dev EC2 deploy run of the family flows (M-W12-1 needs the user's access) and the full self flow through onboarding, intake, classify and booking (Week 11 item 11.1).

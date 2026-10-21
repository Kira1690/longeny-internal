# Week 14 — Handover (plan side)

For the engineer or manager who takes over the RRO build. Engineer-side companion (repo layout, how to run the stack and the e2e runner, how we test, conventions):
[docs/40-handover.md](../../docs/40-handover.md). This file covers the planning folder, the registers and the open items by owner.
Written 2026-10-21. Internal only; never migrates to the client repo.

## 1. Read in this order

1. Root `CLAUDE.md` (`../../../CLAUDE.md`): the two-repo rule, the Trello workflow, the testing gate, team and attribution.
2. [CARRY-FORWARD.md](./CARRY-FORWARD.md): the single register of what was decided, found or designed and is not yet built. It is newer than the week files.
3. [week-14-pilot-readiness.md](./week-14-pilot-readiness.md) and [BUILD-BRIEF-W10-W14.md](./BUILD-BRIEF-W10-W14.md): the current week and the brief for Weeks 10 to 14.
4. This file, section 8 (open items by owner), then the gap register itself.
5. The three Week 14 operations documents: [migration list](./week-14-v-w14-4-migration-list.md), [production runbook](./week-14-m-w14-1-production-runbook.md), [dev deploy runbook](./week-12-m-w12-1-dev-deploy-runbook.md).

## 2. Index of `plan/rro/`

| Kind | Files |
|---|---|
| Start here | [CARRY-FORWARD.md](./CARRY-FORWARD.md), [README.md](./README.md) (status of Weeks 6 and 7, endpoint table), [00-engineering-standards.md](./00-engineering-standards.md) (per-card gates: RBAC, security, SSOT, code quality) |
| Registers | [week-10-gaps.md](./week-10-gaps.md) (the gap register, G1 and up; despite the name it covers Weeks 10 to 14), CARRY-FORWARD section D and the D16 to D22 paragraphs (decisions, section 5 below) |
| Week files | Week 6: [foundations](./week-06-foundations.md), [audit findings](./week-06-audit-findings.md), [completion](./week-06-completion.md). Week 7: [ai-core](./week-07-ai-core.md), [schedule](./week-07-schedule.md), [completion](./week-07-completion.md). Week 8: [reports/benchmarks/scoring](./week-08-reports-benchmarks-scoring.md), [workspace (deferred)](./week-08-workspace.md). Week 9: [benchmark week](./week-09-benchmark-week.md), [care plans and check-ins](./week-09-care-plans-checkins.md). Week 10: [care team and plans](./week-10-care-team-care-plans.md), [dashboards (moved)](./week-10-dashboards-reporting.md). Week 11: [domain RRO](./week-11-domain-rro.md), [integration/QA](./week-11-integration-qa.md). Week 12: [pilot readiness](./week-12-pilot-readiness.md), [review and transitions](./week-12-review-and-transitions.md). Week 13: [health map and dashboard](./week-13-health-map-dashboard.md). Week 14: [pilot readiness](./week-14-pilot-readiness.md) |
| Designs | [care-team-model.md](./care-team-model.md), [verified-consent-design.md](./verified-consent-design.md), [a4-parent-delivery-design.md](./a4-parent-delivery-design.md), [care-plan-draft.md](./care-plan-draft.md), [domain-engine-v1.md](./domain-engine-v1.md), [domain-assessment-v1.md](./domain-assessment-v1.md), [rro-domain-config-v1.md](./rro-domain-config-v1.md), [domain-eval-fixtures.md](./domain-eval-fixtures.md), [ai-guardrails.md](./ai-guardrails.md), [ocr-table-parsing.md](./ocr-table-parsing.md), [parser-layouts.md](./parser-layouts.md), [real-pipeline.md](./real-pipeline.md), [test-conversion.md](./test-conversion.md) |
| Capacity | [capacity-weeks-07-12.md](./capacity-weeks-07-12.md) (the track ends around Week 14 to 15; no second backend developer) |
| Cards of Week 12 to 14 | M-W12-1 [dev deploy runbook](./week-12-m-w12-1-dev-deploy-runbook.md); M-W12-2 [SMS options](./week-12-m-w12-2-sms-options.md); P-W14-1 [prompt tuning](./week-14-p-w14-1-prompt-tuning.md); V-W14-5 [scoring review](./week-14-v-w14-5-scoring-review.md); V-W14-4 [migration list](./week-14-v-w14-4-migration-list.md); M-W14-1 [production runbook](./week-14-m-w14-1-production-runbook.md) |
| Outside this folder | `../../../prep/` (Gantt XLS, `planning/` specs including `13-rro-domain-level-framework.md`, `implementation/`, `testing/README.md` = the testing principle), **`../../../prep/planning/14-scoring-signoff.md`** (the clinical sign-off sheet for Vijay), `../../../prep/PROGRESS.md` |

## 3. CARRY-FORWARD: how it is organised

Sections: **A** decided and still open (A1 care team, A2 verified consent, A2b/A2c built parts, A3 Bedrock access, A5 report extraction); **B** shipped; **C** deferred with a reason; **D** facts that keep getting re-derived (numbered 1 to 16); **E** the order that matters; **G** where things stand by week, including the D16 to D22 decision paragraphs; **F** where everything lives. If it disagrees with a week file, it is newer; if it disagrees with the Gantt XLS, the XLS wins on scope.

## 4. The gap register: how to use it

`week-10-gaps.md` is a table `| # | Area | Gap / question | What was built meanwhile | Who answers | Status |`.

* **Append, never rewrite.** A later note on an old row is a new row with the same G number and the note in the Area column (for example "G70 (note, 2026-10-20)"). Several G numbers therefore appear twice; the latest row wins.
* **Before adding a row**, read the last G number at the end of the file (G238 at the time of writing) and take the next one. Another session may be appending at the same time; re-read just before the append.
* **Use one command to append at the end of the file** and never edit earlier lines.
* Every row names **what was built meanwhile**, so a placeholder can be revisited without re-deriving it, and **who answers**: Vijay (manager and clinical owner), Milan (DevOps), Kira (the backend developer, also written Vishal in older rows), Pushparaj (AI developer), the user, or the client.
* Status vocabulary: OPEN, PROPOSED (built on a proposal, awaiting a decision), DECIDED, IN PROGRESS, BUILT NOT INSTALLED, DONE/CLOSED. A row can be closed with a qualifier ("CLOSED, first-admin procedure open"); those qualifiers are still open items.
* Gap numbers are cited from code comments and docs (for example `G136` in a migration header), so renumbering is never done.

## 5. Decision register pointers (D1 to D22)

| Range | Where | What |
|---|---|---|
| D1 to D16 (numbered facts) | CARRY-FORWARD section D, items 1 to 16 | capacity arithmetic, six-day week, dev server has no git, booking/payment never deployed, two consent systems, AWS project-scoped, HMAC routes and `assertOwnership`, mocks hide bugs, `apac.` inference profile, explicit AWS credential beats a role, permissions seeded not migrated (item 11, the "D11" cited in migrations and scripts), presigned checksum, missing reports bucket, S3 signed headers, `~/.aws` default chain, `:profileId` vs `:id` |
| D16 to D22 (paragraphs) | CARRY-FORWARD section G, "2026-10-20" block | D16 the classifier moved the stage itself (fixed by the physician-confirm gate), D17 repo sync check, D18 paid runs and how they were approved, D19 an open red flag makes Reverse reachable from Optimise, D20 reassessment trigger / outcome review / team change, D21 user decisions of 2026-10-20, D22 rate limits and account-holder notifications. **The number 16 is used twice** (section D item 16 and the D16 paragraph): cite the topic with the number |
| Design decisions A1 and A2 | CARRY-FORWARD section A; [care-team-model.md](./care-team-model.md) (D-1 to D-5), [verified-consent-design.md](./verified-consent-design.md) | |
| Per-gap decisions | rows with status DECIDED in the gap register (reviewer decisions, for example G60, G70, G169, G210) | |

## 6. Scoring review and the clinical sign-off

[week-14-v-w14-5-scoring-review.md](./week-14-v-w14-5-scoring-review.md) compares the engine configuration with the client's RRO Classification Framework clause by clause (41 clauses: 20 match, 4 match with an open part, 17 below). The questions that need a clinical answer are collected for Vijay in `../../../prep/planning/14-scoring-signoff.md`. Gap rows G219 to G229 track them. Nothing in the scoring configuration is signed off until Vijay answers.

## 7. Operations documents

Dev box: [week-12-m-w12-1-dev-deploy-runbook.md](./week-12-m-w12-1-dev-deploy-runbook.md). Production readiness (no deploy): [week-14-m-w14-1-production-runbook.md](./week-14-m-w14-1-production-runbook.md). Migrations (prepared, not executed): [week-14-v-w14-4-migration-list.md](./week-14-v-w14-4-migration-list.md). GDPR: [docs/37](../../docs/37-gdpr-export-erase.md). Security: [docs/38](../../docs/38-security-review.md). Performance and monitoring defaults: [docs/35](../../docs/35-performance.md).

## 8. Open items by owner

Generated from `week-10-gaps.md` on 2026-10-21: every row whose status contains OPEN, PROPOSED, IN PROGRESS, PARTIAL, BLOCKED, LISTED or NOT INSTALLED (rows closed with a qualifier are included because the qualifier is still open). 

### Vijay (102)

| ID | Area and one line | Also answers | Status / when |
|---|---|---|---|
| G4 | Care plans: Who approves: lead only (D2 in spec). Should a second doctor on the team also approve? |  | OPEN |
| G25 | Care plans: Draft visibility: built so every active member sees drafts; spec §1.4 says nutrition/coach/ancillary read approved only. |  | OPEN |
| G27 | Care plans: Create → 409 CARE_PLAN_EXISTS while a draft/active plan exists; archive needs care_plan:approve; |  | OPEN |
| G35 | RRO config: VG-W10-2/3 rro_domain_config v1 is written from the document; items the document does not give are PROPOSED: all eight domains critical (F1), 90-day ... |  | OPEN |
| G36 | RRO config: Medication / comorbidity layer (VG-W10-3): document gives no number. Proposed: ≥5 regular medications or ≥2 chronic comorbidities raises a domain at ... | Vijay / client clinician | OPEN |
| G43 | Domain engine: V-W11-6 rules-1 numbers are ours (full list: [domain-engine-v1.md](./domain-engine-v1.md), PROPOSED_RULES): tier scores (high/low 3, sub_optimal 1, ... | Vijay / client clinician | OPEN |
| G45 | Domain engine: P-W11-4 fixtures (92 cases) pin the document's worked examples; 10 are knownGap (engine vs document, allowlisted in domain-eval.test.ts): ... | Vijay (document ambiguity) / Pushparaj (vocabulary) | OPEN |
| G46 | Physician gate: V-W11-7: DB CHECK rro_transition_no_ai_source is NOT VALID so old ai_classifier rows (62 locally; check production before any deploy) survive; | Vijay (confirm body shape was ours, not in the spec) | OPEN |
| G47 | Pipeline gold: P-W11-6 domain gold for the five original Drlogy documents is two-tier: PINNED items from the framework text (metabolic 3 for the glucose / HbA1c ... | Vijay / client clinician (sign-off); user (spend) | OPEN |
| G48 | Care tracking: V-W11-1/2/3 shapes are ours (spec silent): tasks generated at plan approval; append-only notes and check-ins; |  | OPEN |
| G52 | Care plan draft: P-W11-2 decisions (spec silent): permission reuses care_plan:write (no new seed row); admin 403; provider with no seat 404; | Vijay / Pushparaj | OPEN |
| G55 | Rejected replies: P-W11-9: real run rejected 2 model outputs with unknown cause (draft drlogy-hba1c pdf+scan: diagnosis, cure or medicine-instruction wording; | reviewer / Vijay | OPEN |
| G56 | Clinical threshold: Vijay: drlogy-fpg-abnormal FBS 315 mg/dL — rules engine scores metabolic 3 (reverse), Sonnet scores 4 (acute, "acute metabolic crisis"); |  | OPEN |
| G59 | Red flags (V-W12-5): Shapes and rules the spec leaves open, all PROPOSED, none changes an existing API shape: (1) flag keys = the nine §8 terms + other (clinician) + ... | Vijay / client clinician | OPEN |
| G60 | Red flags: A profile in optimise cannot be offered Reverse (the taxonomy steps back one state at a time: optimise to restore to reverse). |  | OPEN |
| G64 | Transition review §9: Reverse to Restore (framework §9): "exit criteria, not elapsed time". The brief asked for an observation period / minimum elapsed time here; |  | OPEN |
| G65 | Transition review §10: Restore to Optimise (framework §10). PROPOSED numbers in TRANSITION_CRITERIA_V1.restoreToOptimise: minimum 2 consecutive qualifying classifications ... | Vijay; Pushparaj (wire adherence/behaviour into the engine) | OPEN |
| G66 | Transition review §11: Step-back rules, PROPOSED: only the latest classification and the open flags decide (older ones never do); |  | OPEN |
| G70 | Care team change (§12 step 6): The spec leaves the shape of a "change request" open. PROPOSED (conservative): POST /profiles/:id/care-team/change with a required reason and 1-10 ... | Vijay (confirm the shape; should the owner be able to request a change?) | OPEN (built, shape PROPOSED) |
| G71 | Outcome review (§12 step 9): The decision vocabulary is not defined by any spec (profile_outcome holds measurements, not decisions). | Vijay (vocabulary; should a decision be able to trigger the follow-up automatically?) | OPEN (built, vocabulary PROPOSED) |
| G72 | Reassessment trigger (§12 step 9, F8): PROPOSED reference for the observation period (the spec says "at the observation period" without saying from when): the later of the last ... |  | OPEN (built, rule PROPOSED) |
| G74 | Reassessment trigger: The report trigger is best effort with no retry or outbox: if user-provider is down when a report is read, that new_report event is lost (the report ... | Vijay (is a lost trigger acceptable for MVP?) | OPEN |
| G74 | Reassessment trigger (note, 2026-10-20): Cheaper option chosen (no outbox; the reviewer accepted it, an outbox is more than 2h with a retry worker and its own idempotency story). | Vijay (is a lost-but-visible trigger acceptable for MVP?) | OPEN (visibility done) |
| G77 | Red flags / owner view (P-W12-2): docs/23 says the account holder is "told only how much, not what" (open_red_flag_count), yet GET /profiles/{id}/rro-state also returns review_reason ... | Vijay (should the owner see the flag key, or only "clinical review in progress"?) | OPEN |
| G78 | Section 7 e2e coverage (P-W12-2): section7-flow.e2e.ts (fake mode) drives the whole chain on the HbA1c document. | Vijay (accept) | OPEN |
| G79 | Provider queue (V-W12-1, week-08 8.1): The spec names GET /workspace/queue; an existing GET /care-team/my-patients already lists a provider's active seats. |  | OPEN |
| G80 | Provider queue access: PROPOSED: the service requires the provider role (the gateway already did). A plain account holder, who holds care_team:read, used to get 200 [] and ... |  | OPEN |
| G81 | Provider queue definitions: The spec gives the columns, not their definitions. PROPOSED: acute = an open acute flag OR a confirmed domain with status acute; |  | OPEN |
| G83 | Case detail (V-W12-2, week-08 8.2): The spec names GET /workspace/patients/:profileId. PROPOSED: GET /profiles/{id}/case, beside the other profile-scoped clinician routes. |  | OPEN |
| G84 | Case detail / ai-content reads: GET /intake/{profileId} in ai-content is assertOwns: a provider gets 404, so the week-08 exit 'a provider can read intake' was never true. | Vijay / Pushparaj | OPEN |
| G85 | Case detail / PHI audit: phi_access_log had no place to record which sections a read returned. Migration 0013 adds detail jsonb; |  | OPEN |
| G86 | Case detail / consent: Consent is still the account holder's attestation (CARRY-FORWARD D-items, verified consent deferred). |  | OPEN |
| G87 | Case detail / minimal PHI: PROPOSED: age_years (from the encrypted date of birth) instead of the date; no email, phone, avatar or profile notes in the clinician view. |  | OPEN |
| G88 | Coverage not reached (V-W12-1/2): (a) one report's sections failing while the others succeed (reports.items[].sections_status) is built but only the whole-ai-content-down case is ... | Vijay (accept) | OPEN |
| G91 | Family flows (V-W12-4) / profile limit: No limit on profiles per account exists in code or docs: POST /profiles has no count check, the Week 11 plan's "three profiles active at once" is a ... |  | OPEN |
| G92 | Family flows / dependent notifications: The product never tells the dependent or the account holder about a care plan approval, a red flag or an acute finding. | Vijay (what must the parent hear, and about what: A4 design) | OPEN |
| G93 | Family flows / notifications consent: a4-parent-delivery-design.md says no message goes to a dependent unless a notifications caregiver consent exists; |  | OPEN |
| G94 | Family flows / ageing out: A dependent who turns 18 (threshold in verified-consent-design.md) keeps being managed by the account holder: nothing changes at the threshold, no ... |  | OPEN |
| G95 | Family flows / guardian proof: Nothing proves the account holder is the dependent's guardian or has their agreement; |  | OPEN |
| G96 | Family flows / coverage not reached: (a) The full self flow of the Week 11 plan (onboarding, intake, classify, booking) is driven elsewhere, not in family-flows.e2e.ts; |  | OPEN |
| G97 | Outcome-review narrative (P-W13-1) / access: PROPOSED: access is whatever user-provider's GET /profiles/{id}/outcome-review allows, because ai-content reads that route with the clinician's own ... | Vijay (should admins and non-lead seats be able to ask? it spends a model call) | OPEN |
| G100 | Outcome-review narrative / data: A narrative is only as good as the review: (a) a profile with no scored domain gets 422, not a thin narrative; | Vijay (clinical wording of the template, e.g. the 70% adherence prompt) | OPEN |
| G101 | Outcome-review narrative / coverage not ...: (a) a model-written narrative from a real model; (b) the narrative route behind the gateway; | Vijay (accept) | OPEN |
| G103 | Health map / 90-day cell (V-W13-5): "90 days" is not defined by the framework table beyond the column name. |  | PROPOSED |
| G104 | Health map / plan lines have no domain tag: Care plan items carry item_key, label, category, no domain, so "working on" per domain has nothing to read. |  | OPEN |
| G105 | Health map / goal (V-W13-5): Spec says "target status/score"; the framework's Goal column is a status only. |  | PROPOSED |
| G106 | Health map / owner sees an unconfirmed AI ...: Spec: current = the latest classification, with a confirmed flag. The owner therefore sees a status the physician has not confirmed. |  | OPEN |
| G107 | Health map / owner wording: The owner's why is generated from the KIND of evidence that decided the score (inputs A to D, medication layer), never from evidence text, rule ids ... |  | OPEN |
| G108 | Health map / lead-only PUT status codes: resolveActiveLead (shared with confirm, red-flag clear, reassessment close) answers 403 to anyone who ever held a seat (pending, removed), 404 to ... |  | LISTED |
| G110 | Health map / pending tasks, next check-in, ...: "next" is not defined in the framework. |  | PROPOSED |
| G111 | Outcome-review narrative / write access ...: Writing a narrative (POST) now needs an ACTIVE care team seat on the profile AND (the lead seat OR care_plan:write in the token); | Vijay (confirm the permission, not a role list, is the intended key, given the seed makes it universal for providers) | OPEN |
| G113 | Dashboard / unread notifications count: The card asks for an unread count; notification_log has no read marker (no read_at, no mark-read route). |  | PROPOSED |
| G117 | Dashboard / tasks "due today, overdue, ...: Plan lines have a frequency, not a due date. |  | PROPOSED |
| G118 | Dashboard / readings highlights: "Latest 5 flagged by tier" is not defined. |  | PROPOSED |
| G119 | Dashboard / review pending: "Review pending indicator (owner: boolean only)" has no source column. |  | PROPOSED |
| G124 | Outcomes reporting / direction of a move ...: The spec lists "forward / step-back / override_of_review / red_flag_step_back" as one list, but an override can also be a step back and a red flag ... |  | PROPOSED |
| G125 | Outcomes reporting / "reason class" and ...: rro_transition has no reason-class or actor-role column; reason is the clinician's free text. |  | PROPOSED |
| G126 | Outcomes reporting / median days in stage: "Median days in stage before leaving" is not defined. |  | PROPOSED |
| G128 | Outcomes reporting / provider scope: "Same membership rule as the provider queue" leaves history before the seat and an unpaged adherence list open. |  | PROPOSED |
| G129 | Admin outcomes report / re-identification: Small-cell suppression (1..4 shown as '<5') is cell-level only. | Vijay, compliance | OPEN |
| G130 | Admin outcomes report / audit sink: admin_actions has no reporting action type and its target_id is NOT NULL (it records actions on an entity). |  | PROPOSED |
| G132 | Outcomes reporting / dates: A clinic in India reads UTC day boundaries 5.5 hours off its own. |  | OPEN |
| G136 | Self profile unique / what the migration ...: (1) ai-content, booking and payment keep profile ids with no join to profiles; | Vijay / Milan | OPEN |
| G137 | Admin console / scope (V-W13-3): The week 10 plan (10.3) says "list accounts with their profile counts, view a profile's RRO history, force a state correction with an audit row"; |  | OPEN |
| G138 | Admin console / suppression test coverage: A shared database cannot be made to hold exactly 1..4 of something on demand (same as G131), and the provider counts grow with every suite run. |  | OPEN |
| G140 | Verified consent / jurisdiction and age ...: 18 / India DPDP is the default; the EU-GDPR row (16) is a proposal only: GDPR Art. |  | PROPOSED |
| G141 | Verified consent / who becomes blocked: A request is the account holder's explicit choice (POST /profiles/{id}/consent-verification). |  | OPEN |
| G142 | Verified consent / dead ends: After declined or revoked a new request is refused (409), after expired a new one is allowed without limit. |  | OPEN |
| G143 | Verified consent / link rotation: A token is only stored as a hash, so a reminder or re-send cannot repeat the earlier link: each one issues a new token and the previous email's link ... |  | PROPOSED |
| G147 | Verified consent / AI scope: "AI analysis" is gated at: domain classification, /internal/ai/classify and /summary, the care plan draft (and its internal reads in user-provider), ... |  | OPEN |
| G149 | Verified consent / address at rest: consent_verification.recipient_email is stored in clear (needed to re-send), like profiles.email and users.email. |  | OPEN |
| G150 | Verified consent / wording (VG-W13-1): Every word of the email and the landing page is a draft marked (PROPOSED) in ONE file, apps/user-provider-service/src/config/consent-wording.ts. |  | OPEN |
| G151 | Verified consent / who is gated: The gate sits in resolveProfileActor (and the care plan, care team, queue and reporting equivalents), so every non-owner reader is refused, an admin ... |  | PROPOSED |
| G158 | Rate limits / numbers are proposals: 30 writes, 10 AI calls, 5 sensitive actions, 20 conversation turns, 60 progress writes, 120 reads and 60 heavy reads a minute are conservative ... |  | PROPOSED |
| G160 | Parent notification / G93 partly closed: The notifications caregiver consent was never checked before a message. |  | OPEN (reminder path) |
| G161 | Parent notification / verified consent ...: Decision taken conservatively (the card said to decide): while verified consent for the profile is pending, declined, expired or revoked, NO ... |  | PROPOSED |
| G162 | Parent notification / no consent leaves no ...: notification_status has no skipped_no_consent value (an enum change would need a migration for an audit nicety), and a row would put an unsent ... |  | PROPOSED |
| G164 | Parent notification / wording and channels: (1) Every word is PROPOSED (parent-notification-wording.ts); a red flag and an acute finding read the same on purpose (naming acute is clinical ... |  | PROPOSED |
| G169 | Outcomes / weekly period grid (M-W13-1): Stored rows are never recomputed and keyed (profile, start, end). A daily rolling window would store overlapping rows daily, so the job uses the last ... |  | OPEN |
| G205 | Self profile account_email: Not built: an adult self profile is never asked. Revisit only if a second login per profile is ever added. |  | Open |
| G210 | Clinical notes erased with the patient: Statutory medical-record retention may apply to a clinician's notes. Built as erase (data subject's right); registry is a one-line change to retain. |  | Open |
| G216 | Payment retention: Orders, payments, invoices, refunds, subscriptions retained 7 years with the person cut loose and free text cleared. Period is a config proposal. |  | Open |
| G218 | Audit tables keep ids: caregiver_consent_audit, consent_verification_audit, care_team_audit keep opaque ids of the erased account as evidence of lawful processing. |  | Open |
| G180 | Security / secrets scan and default ...: The seeder could create admin and super admin with the published password anywhere. Now only NODE_ENV development or test; | Vijay (how the first production admin is created) | CLOSED, first-admin procedure open |
| G184 | Security / destructive self-service without ...: DELETE /users/me (200) and DELETE /users/me/gdpr-erase (201) act on a bare access token: a stolen token erases the account. | Vijay (product decision) | OPEN |
| G219 | V-W14-5 / framework §11 backward movement: Optimise to Reverse is not an allowed move unless a red flag or acute domain is open (D19; |  | OPEN |
| G220 | V-W14-5 / framework §5, §7, §8, closing line: The client has not supplied the per-domain thresholds the document says come next. | Vijay / client | OPEN |
| G221 | V-W14-5 / framework §2, §3, §5 vocabulary: Ten document examples have no matching rule (the known-gap fixtures in domain-eval-fixtures.md: thyroid, PCOS, inflammation, early cognitive ... | Vijay (the two conflicts), Kira (vocabulary card) | OPEN |
| G222 | V-W14-5 / framework §4, §7 Optimise: The classification suggests Optimise when nothing scores above 1 even with no functional data (unevidenced domains leave gating); |  | OPEN |
| G223 | V-W14-5 / framework §7, §8 system action: Location-based routing and human intervention (call, message, email) are recorded in config but not built: the MVP flags and notifies the lead by ... | Vijay (product) | OPEN |
| G224 | V-W14-5 / framework §7 score 4: No rule produces a score of 4 (only a caller-supplied behaviour signal or a model answer can); | Vijay / client | OPEN |
| G225 | V-W14-5 / framework §6 D, §10 behavioural ...: Behaviour (input D) has no data source, and behavioural sustainability is implemented as a run of at least 2 consecutive qualifying classifications ... |  | OPEN |
| G226 | V-W14-5 / framework §11 and §12 step 9 loop: No automatic retest. The 90-day scan and the report and check-in triggers only queue a reassessment for the care team; | Vijay (should the scan or a clinician action request a classification? a model call per profile) | OPEN |
| G227 | V-W14-5 / framework §5 marker map: 117 of 205 marker-to-domain rows (86 primary) are needs_review and feed no score; | Vijay (clinician) | OPEN |
| G229 | V-W14-5 / framework §7 clinician red flag: The stored domain classification does not carry clinician-raised red flags (the route hands user-provider only detected ones). | Vijay (accept or pass them in) | OPEN (low) |
| G230 | P-W14-1 / emergency language: Prompt wording now says the care plan draft and the report narrative write no emergency or urgent-care instructions (care-plan-draft-3, ... |  | OPEN |
| G232 | Clinical record retention period: G210 DECIDED by the reviewer (V-W14-1 follow-up): clinician notes are NOT erased with the patient; they are retained by law. |  | Open |
| G233 | Which tables are clinical records: Decision per table written in docs/37 section 5.1: RETAINED clinician_note, care_outcome_review; | Vijay / clinical owner | Open |
| G235 | Payment retention period: G216 follow-up: PAYMENT_RETENTION_YEARS (payment service environment, integer 1 to 30, default 7, anything else stops the service at start) replaces ... |  | Open |
| G237 | Privacy-notice sentences: G218 follow-up: audit tables (care_team_audit, caregiver_consent_audit, consent_verification_audit, phi_access_log, auth audit_logs) keep ... |  | Open |
| G248 | Production / restore versus erasure (M-W14-1): Restoring a backup resurrects erased accounts. Backups are outside the application (docs/37 section 8). | Vijay / Milan | OPEN |
| G254 | Polypharmacy blocks Optimise: The medication/comorbidity layer raises any domain at score 1 to 2 (score-domains.ts layer). |  | OPEN |

### Milan (34)

| ID | Area and one line | Also answers | Status / when |
|---|---|---|---|
| G12 | Pricing: ap-south-1 figures unverified. |  | IN PROGRESS |
| G20 | Pricing: Sonnet 4.5 on non-global. (apac.) has no ap-south-1 SKU; us-east-1 non-global is ~10% higher ($3.30/$16.50). Code prices apac. at $3/$15. |  | OPEN |
| G21 | Gateway: Gateway e2e section 5b (care-team/my-patients gate, spec merge) written but not run; needs full local stack after V-W10/P-W10 routes land. |  | IN PROGRESS |
| G30 | Config: BOOKING_SERVICE_URL now required in user-provider for production/staging; deploy env must set it before the Week 10 code ever ships. |  | OPEN |
| G42 | Rate limit: packages/middleware/src/rate-limit.ts:80-82 keys the limiter on the first X-Forwarded-For value, then X-Real-IP, with no trusted-proxy check: a ... |  | OPEN |
| G49 | CI: M-W11-1: CI now has an e2e job (.github/workflows/ci.yml) that starts the four containers the runner names (pgvector Postgres 5434, Redis 6380, ... |  | OPEN |
| G73 | Reassessment trigger: There is no scheduler in the repo, so POST /internal/reassessment-scan is never called by anything but tests: observation-period reassessments are ... | Milan (cron / EventBridge) | OPEN |
| G73 | Reassessment trigger (note, 2026-10-20): M-W12-3 built: infrastructure/ops/reassessment-scan.sh + longeny-reassessment-scan.service/.timer (daily 02:00 Asia/Kolkata, Persistent, never sends ... | Milan (install, create /etc/longeny-reassessment-scan.env) | BUILT, NOT INSTALLED |
| G99 | Outcome-review narrative / gateway: The gateway has no route for /api/v1/profiles/:id/outcome-review/narrative(s): /api/v1/profiles/ goes to user-provider, which answers 404. | Milan / Vishal (gateway) | OPEN |
| G121 | Dashboard / gateway route: GET /api/v1/profiles/:id/dashboard rides the existing /api/v1/profiles/ proxy; | Milan / Vishal | OPEN |
| G122 | Dashboard / p95 under 300 ms: The week-10 spec asks for p95 under 300 ms on seeded data; nothing in this repo is load tested (M-W13-1). |  | OPEN |
| G127 | Outcomes reporting / two adherence sources: The provider report and the admin report cannot both read live adherence cheaply. | Milan (scheduler), Vijay | OPEN |
| G133 | Outcomes reporting / indexes and plans ...: The admin report reads by date across every profile. | Milan (M-W13-1) | OPEN |
| G134 | Outcomes reporting / permissions and gateway: New permissions are seeded, not migrated (D11). | Milan, Vijay | PROPOSED |
| G145 | Verified consent / scheduler (M-W13-1): POST /internal/consent-scan (HMAC) sends the day-3 and day-10 reminders and expires requests at 14 days. Nothing in the repository calls it. |  | OPEN |
| G148 | Verified consent / delivery failures: No outbox. A failed first send leaves the request pending with email_delivered: false and the single re-send still available; |  | OPEN |
| G157 | Rate limits / exempt AI routes: /internal/ai/classify and /internal/ai/summary (ai-content) make a model call per request and are HMAC-only, so they have no account limiter by ... |  | OPEN |
| G163 | Parent notification / idempotency and failure: Once per event is decided by the database: migration 0018 adds the partial unique index notification_log_idempotency_idx on ... |  | OPEN (failure path untestable) |
| G157 | Rate limits / exempt AI routes (note, ...: Closed for /internal/ai/classify and /internal/ai/summary (reviewer decision): 60 requests a minute each, per calling SERVICE, keyed on ... | Milan / Vijay (remaining: embeddings route; are 60/min right?) | OPEN (embeddings only) |
| G166 | Perf / JIT on the provider queue (M-W13-1): One statement priced at ~1.6 billion by the planner (bad estimate on aggregated sub-selects) triggers JIT: 188 functions, 1.4 s of 1.5 s. | Milan / Vishal | FIXED (setting); estimate OPEN |
| G168 | Perf / G122 verdict: p95 on 20k profiles, 60k seats, 490k check-ins, 157k transitions, 500k access-log rows (docs/35 section 2): 12 of 13 endpoints under 300 ms after ... |  | PARTIAL |
| G172 | Gateway / audit and its blind spot: scripts/gateway-route-audit.ts probes all 397 service routes: 297 routed, 100 not exposed by design (internal, health, pre-W10 AI surface, document ... | Milan / Vijay | DONE; exposure OPEN |
| G173 | Monitoring defaults: alert-check.sh gains job timers (36 h), reassessments growing, outcomes data age (192 h), consent overdue, red flag open 7 days, 5xx rate. |  | BUILT, NOT INSTALLED |
| G175 | Perf / what this run does not prove: One caller, no concurrency; scratch Postgres 16 with 128 MB shared buffers, not RDS; ai-content readings not seeded (documents FK); |  | OPEN |
| G211 | Event subscribers and queued export: The old GDPR event subscribers were no-ops and are neutralised; executeDataExport is never invoked; no scheduler exists in the repository. |  | Open |
| G212 | App role EXECUTE grant: gdpr_privileged_apply is revoked from PUBLIC; production must GRANT EXECUTE to the application role in core and ai-content. |  | Open |
| G183 | Security / repository hygiene (V-W14-2): infrastructure/terraform/plan.tfplan is tracked (binary with the account id and resource configuration, no credential). |  | OPEN |
| G188 | Security / production residuals (V-W14-2): TLS at the ALB (HTTP only today, then HSTS_MAX_AGE_SECONDS), WAF, secrets manager instead of files on the box, rotate the development credentials ... |  | OPEN |
| G240 | Production / migration role privileges ...: The GDPR migrations (core 0020, ai-content 0019) run GRANT longeny_gdpr_eraser TO current_user inside a block that swallows every error, then ALTER ... |  | OPEN |
| G242 | Production / Terraform draft does not match ...: infrastructure/terraform: default region us-east-1 (data must stay in India); no database resource (a security group only); HTTP listener only; |  | OPEN |
| G243 | Production / monitoring is EC2-specific ...: alert-check.sh reads databases through docker exec <container> psql -U longeny, the journal through journalctl -u longeny-, and systemctl; |  | OPEN |
| G245 | Production / GDPR erasure timer text (G211 ...: The fourth daily job does not exist as a file. A proposal is written in the production runbook section 6.1: longeny-gdpr-erasure-scan.service/.timer ... |  | OPEN |
| G247 | Production / migrations that touch data, ...: ai-content 0006 drops three tables, 0007 queues every existing patient document for the paid reader (start ai-content with ... | Milan / Vijay | OPEN |
| G249 | Production / user decisions needed before ...: Infrastructure choice (EC2 + Docker or Fargate), database platform and names, one port scheme, secrets manager, SNS subscribers (G11), ... | Milan / the user / Vijay | OPEN |

### Kira (Vishal) (38)

| ID | Area and one line | Also answers | Status / when |
|---|---|---|---|
| G14 | Lab flag: Lab-printed "High/Normal" flag not stored. |  | OPEN |
| G17 | Deactivation: D-5 says "same rule as notification targets", but deactivateProfile never ended targets; sends are refused by assertActiveProfileForService instead. |  | OPEN |
| G18 | Audit: No care_plan_audit table; care_team_audit.action is varchar(30). Care-plan approve/archive recorded in care_team_audit with care_plan_ actions. |  | OPEN |
| G19 | Textract: Real scans: Textract works (5/5 pages, confidence ~95), parser reads 15/15 values but maps only 1/15 to a marker: Textract emits each cell as a line ... | Vishal / Pushparaj | OPEN |
| G22 | Report sections: assertCanRead for sections still uses the booking basis only; must switch to the Week 10 membership-or-booking resolver once ai-content's ... |  | OPEN |
| G26 | Care plans: care_team_audit.membership_id NOT NULL: admin archive stores the plan id there; actor falls back to plan id if the admin has no users row. |  | OPEN |
| G28 | Care team: Admin accounts with no users row get 404 on care-team routes (added_by/audit need users.id). |  | OPEN |
| G29 | Care team: One caregiver_consent row per member; a later recordConsent(care_coordination) upserts by type and may touch one arbitrarily (pre-existing ... | Vishal / Vijay | OPEN |
| G31 | Seam: care-plan.service.ts keeps its own membership shim (findActiveMembership); should call CareTeamService.resolveProviderAccess. |  | OPEN |
| G33 | RRO framework: Client document LONGENY_RRO_Classification_Framework (2).docx (received 2026-10-20) requires domain-level RRO: 8 domains, score 0–4 per domain, ... | Vishal / Pushparaj / Vijay | IN PROGRESS |
| G38 | Domain state: rro_domain_transition is append-only by convention only (like rro_transition), no trigger. |  | OPEN |
| G42 | Auth: Login rate limit 5 per 15 min per IP shared with forgot/reset; test runner raises it via LOGIN_RATE_LIMIT_MAX (default 5 unchanged). | Vishal (V-W14-2) | OPEN — security |
| G44 | Domain engine: The route passes no demographics (no sex / age band source), so sex-specific reference rows come back needs_demographics and are listed as excluded ... |  | OPEN |
| G61 | Red flags: Not wired / not decided: (a) profile_red_flags has no foreign key to profiles (like every neighbouring care table) because the append-only trigger ... |  | OPEN |
| G62 | Red flags: Test coverage honestly not reached: the raise-vs-approve race (both lock rro_state; reasoned, not driven by a concurrent test); |  | OPEN |
| G67 | Transition review: Confirm now records the review. rro_transition gains review_snapshot jsonb and override_of_review boolean (migration 0011; |  | OPEN |
| G68 | Transition review: Not built or not reached: (a) the reassessment trigger (V-W12-3, §12 step 9: queue a review at the observation period and on every new ... |  | OPEN |
| G76 | Coverage not reached: (a) two concurrent scans or two concurrent triggers racing (the partial unique indexes decide; reasoned, not driven); |  | OPEN |
| G114 | Duplicate self profile (found while testing ...: ProfileService.ensureSelfProfile is a non-atomic get-or-create and profiles has no unique index on (account_user_id) WHERE is_self. | Vishal / Milan | OPEN |
| G131 | Outcomes reporting / test cannot force a ...: A shared database cannot be made to hold exactly 1..4 of something on demand. |  | PROPOSED |
| G144 | Verified consent / gateway and frontend link: /api/v1/consent/ (the public link routes) is not routed by the gateway (not part of this card). | Vishal / Milan | OPEN |
| G146 | Verified consent / part 2 list: Not built in part 1, by design: re-pointing care_team_member.consent_id at verified consent and a consent per team member (A1 D-4, "care_team_member" ... | Vishal / Vijay | OPEN |
| G154 | Rate limits / address spoofing (G42): NOT fixed here, by instruction: clientAddress still trusts the first X-Forwarded-For, then X-Real-IP, so every address-keyed budget (login, ... |  | OPEN (V-W14-2) |
| G165 | Perf / admin outcomes report direction SQL ...: DIRECTION_SQL in outcomes-reporting.service.ts calls enum_range twice per rro_transition row (550k buffer hits for a 1,000-page table). |  | OPEN |
| G170 | Outcomes compute cost: Sequential per profile: 14,000 patients take 119 s to create, 69 s on a rerun (recomputes before the conflict). |  | OPEN |
| G206 | Review rating averages: Erasing a reviewer or provider deletes reviews; the stored average on the provider is not recomputed. |  | Open |
| G207 | gateway_webhook_events: Payment table cannot be keyed to an account (payload only). Registry unkeyed with reason; counted in the export with a note; not erased. |  | Open |
| G181 | Security / F-02 admin suspension does not ...: apps/user-provider-service/src/services/admin.service.ts updateUserStatus (~:365-394) only writes users.status; |  | OPEN, patch ready |
| G182 | Security / user-provider 500s on empty ...: apps/user-provider-service/src/controllers/progress.controller.ts createReview (~:165) and createReminder (~:275): no body validation, an empty body ... |  | OPEN, patch described |
| G185 | Security / duplicate address parsing in ...: Own copies of the X-Forwarded-For parsing bypass the fixed function: user-provider outcomes-reporting.controller.ts:35, dashboard.controller.ts:24, ... |  | OPEN, patch verified |
| G187 | Security / unused middleware consent guard ...: packages/middleware/src/consent.ts requireConsent fetches /internal/consents/:userId without HMAC and opens a Redis client per request. |  | OPEN |
| G194 | Audit / 401 rows lost their profile after ...: Found by care-plan "401 refusals are recorded" and red-flags "401 is recorded": a refusal thrown by requireAuth from onTransform skips later ... |  | CLOSED for user-provider; ai-content OPEN (low) |
| G236 | Financial rows are not swept after their ...: Orders older than the period are deleted at the account's erasure, but retained financial rows of an erased account (person already cut loose) that ... |  | Open |
| G239 | Production / user-provider S3 clients ...: user.service.ts (data export upload) and gdpr.service.ts (deleteExportFiles) build the S3 client with endpoint: config.AWS_ENDPOINT_URL (default ... |  | OPEN |
| G241 | Production / append-only triggers installed ...: In the core database phi_access_log, caregiver_consent_audit and consent_verification_audit become append-only only when ... | Kira (move into a migration) / Milan (apply) | OPEN |
| G244 | Production / config values that are not ...: CORS_ORIGIN, SMTP_HOST, CONSENT_LINK_BASE_URL, APP_LINK_BASE_URL, GOOGLE_CALLBACK_URL, AWS_ENDPOINT_URL default to localhost values and boot is not ... |  | OPEN |
| G246 | Production / corrections to the dev deploy ...: week-12-m-w12-1-dev-deploy-runbook.md section 12 says migration 0019 adds six indexes (the file creates five) and names booking reminders and payment ... |  | OPEN |
| G252 | G230 built, user-provider patch pending: The AI draft carries a clinician-owned "when to seek urgent care" placeholder (key general_urgent_care_clinician_line, category safety, ... | Kira (user-provider owner) | OPEN |

### Pushparaj (14)

| ID | Area and one line | Also answers | Status / when |
|---|---|---|---|
| G23 | Report sections: Regenerate always overwrites; a later clinician confirm/correct of a reading does not invalidate the narrative. |  | OPEN |
| G32 | Extraction: Gold set: OCR-noise pages keep 15 values with no marker code and never trip the fallback (parser counts them as understood). |  | OPEN |
| G39 | Seed: seed-rro-domain only upserts: a mapping removed from the JSON stays in the table; |  | OPEN |
| G50 | OCR tables: P-W11-5 (G19 fix): the parser reads OcrPage.tables by column (roles from header + cell content), takes the name from the name column only, flags ... |  | OPEN until the real run |
| G51 | AI guardrails: P-W11-1: guardrails (no diagnosis / prescribing / stage-change claim / unreported condition; out-of-scope + injection input screen; | Pushparaj / Vijay | OPEN |
| G53 | Parser layouts: (see the register row) |  | OPEN until real run |
| G54 | Test setup bends: extraction-store.test.ts (V-W11-9 part D) INSERTs the documents row (FK parent) and report_pages rows, and runs the one UPDATE the clinician route ... |  | OPEN |
| G82 | Provider queue / ai-content: last_classification_at lives only in ai-content. One batched HMAC call per page (POST /internal/classifications/latest-dates, <= 200 ids), not one ... | Pushparaj (ai-content owner: two additive internal routes) | OPEN |
| G98 | Outcome-review narrative / model path: Only the RULES writer and a model that cannot be reached were run. A model that ANSWERS (prompt outcome-narrative-1, validator hit rate, fallback ... | Pushparaj / reviewer (schedule the paid run) | OPEN |
| G109 | Health map / extra PHI in a service read: The latest classification's evidence only comes from ai-content case-read, which also returns the whole latest intake; the health map discards it. | Pushparaj / Vishal | LISTED |
| G115 | ai-content benchmarks / confirmed vs ...: GET /profiles/:id/benchmarks takes the first row per marker ordered by measured_at then created_at; |  | OPEN |
| G186 | Security / ai-content routes that need the ...: ProviderProfileService proxies to the agent on :8000. With the agent down the routes now answer 503 UPSTREAM_UNAVAILABLE (was 500): POST ... |  | OPEN |
| G228 | P-W14-1 / prompt registry: The hash registry covers the ai-content prompts only. Aria (bravelabs-agent/ai_engine/agents/aria.py) and the Python classifier have no version ... |  | OPEN |
| G253 | G228 partial: Aria: Code guard built in ai-content (cue detection before the model, fixed generic reply, session flagged, flow stopped, aria-emergency-1 hashed). | Pushparaj, Vijay | OPEN |

### User (7)

| ID | Area and one line | Also answers | Status / when |
|---|---|---|---|
| G11 | Alerts: SNS topic longeny-dev-alerts has no subscriber. |  | OPEN |
| G13 | XLS: Work-plan rows 17–19 still say Week 10. |  | OPEN |
| G16 | Capacity: Client wants the full scope by Week 12; register arithmetic says Weeks 14–15 at 35h/week. |  | OPEN |
| G34 | Scope: Diagram items with no Week 10–14 slot at 35h/week: appointments (booking rebuild on the care team), in-app messaging, payments, pharmacy. | user / client | OPEN |
| G41 | Auth: No first-admin path in a deployed environment: the seeder creates admin@ / superadmin@longeny.com only under NODE_ENV dev/test (or when ... | user / Vijay | OPEN |
| G41 | Auth / first admin: There is no first-admin path in the product itself. register only grants role user; | user / Vijay | OPEN |
| G231 | P-W14-1 / paid plan: The eval v2 dry-run estimate is $3.255 (92 fixtures, larger domain-assess-2 prompt, output assumed at 1,500 tokens each); |  | OPEN, BLOCKED |

### Client (12)

| ID | Area and one line | Also answers | Status / when |
|---|---|---|---|
| G1 | Consent: Verified patient consent by email (27h) not built. D-4 needs patient-confirmed consent per team member. | client + Vijay | OPEN |
| G2 | Care team: Clinical shape of a team: is "ancillary" one role or several; may a coach without a clinical qualification hold standing access to a diagnosis; | client (clinical owner) | OPEN |
| G3 | Care team: Who may add members: lead or admin only (D-2). Can the account holder invite a provider themselves? |  | OPEN |
| G5 | Care plans: items[] schema (item_key, label, category, frequency, target_count, instructions). Categories not agreed with the client. |  | OPEN |
| G6 | Dashboard analytics: Definitions of "critical", "improved", "high metabolic condition". |  | OPEN |
| G7 | Analytics: Source system for missed calls and conversations. |  | OPEN |
| G8 | Residency: global. inference profile may serve outside India; apac. fails on client billing. |  | OPEN |
| G9 | Reference sheet: 64 of 158 markers needs_review (incl. 22 toxins); range-gap rule for boundary values. | client clinician | OPEN |
| G10 | Real reports: Only Drlogy layouts tested; no anonymised reports from the client's labs; Textract on real scans. |  | OPEN |
| G15 | Reporting wizard: Section types fixed (summary, flag, suggestion, marker_card, red_flag, next_step). Doctor-built templates: reorder only, or add fields? |  | OPEN |
| G37 | Marker map: marker_domain maps all 162 dictionary markers (not 158) to ≥1 domain, 205 rows; 117 rows needs_review (86 primary). | client clinician | OPEN |
| G40 | Functional inputs: V-W11-8: wearable-derived function data (steps, gait, VO2 estimates, HRV) not built — waits on client confirmation of F4. | client (F4) / Vijay (ranges) | OPEN |

Notes on the table. (1) "Area and one line" is the first sentences of the register's Area and Gap columns, cut at about 150 characters; the full text, what was built meanwhile and the history are in the row of `week-10-gaps.md` with the same ID (an ID can have several rows; the table shows the open ones). (2) The register has **no date column**: "Status / when" is the register's own status text, which carries the gate where there is one ("OPEN until the real run", "HSTS waits for TLS", "BUILT, NOT INSTALLED"); otherwise the item is unscheduled and belongs to the owner's next planning round. (3) Rows with several owners are listed under the first named; the "Also answers" column keeps the register's text. (4) Kira and Vishal are the same person (the backend developer). (5) Rows G239 to G249 were added by the Week 14 operations cards (migration list and production runbook).

## 9. The shortest list for the next planning round

These are the items that block a real pilot rather than polish, taken from the documents above (not from a count of the table):

* **Vijay**: clinical sign-off sheet (`../../../prep/planning/14-scoring-signoff.md`), consent wording (VG-W13-1, G150), the 18 / DPDP threshold with counsel, the retention periods (G232 clinical, G235 payment), which tables are clinical records (G233), the first production administrator (G180), model residency (G8, the client answers), the product decision on destructive account actions (G184), the emergency-language wording of the prompts (G230), the care-team and verified-consent open points of CARRY-FORWARD section A.
* **Milan**: choose and build the production environment (the Terraform draft does not match the services, G242), TLS / WAF / secrets (G188), install the four timers and the alerting with a subscribed topic (G11, G73, G127, G145, G173, G211, G245), buckets and policies, backups with a restore rehearsal, rehearse the migration list (G240, G247).
* **Kira**: user-provider S3 client defects (G239), unenforced production config (G244), the three triggers that exist only in a manual SQL file (G241), the open security findings F-02, F-12 and F-15 (G181, G182, G185; patches are written), financial rows past their retention (G236).
* **Pushparaj**: prompt registry coverage for the Python agent (G228).
* **The user**: the paid tuning plan is blocked on spend (G231), spend approvals for paid runs, billing and SSH approvals for any production action, SMS carrier (M-W12-2).


## Internal working rules moved from docs/40 (V-W14 review, 2026-10-21)

These rows were in the client-facing handover and are internal. Keep them here.

| Rule | Detail | Source |
|---|---|---|
| **Two repositories** | `longeny-internal/` (this one) is private, always ahead of Trello, and **is never deployed**. `BraveLabs/` is the client's repository: it receives work one Trello card at a time, after the card is verified Done here. `BraveLabs/` is never ahead of Trello | root `CLAUDE.md` "The Two-Repo Rule" |
| **Sibling folders** | `../BraveLabs/` (client repo), `../bravelabs-agent/` (Python AI agent), `../prep/` (planning: the XLS, `planning/`, `implementation/`, `testing/`), `../internal-notes/` (internal-only notes, AWS helpers; never committed to the client repo), `../trello/` (board scripts), `../pemKey/` (SSH keys, gitignored) | root `CLAUDE.md` "Folder Layout" |
| **Client repo content** | no mention of Claude, AI assistance or Anthropic anywhere (commits, comments, docs, file names); no internal progress, test logs or `internal-notes/` content; commit messages are one plain line describing the shipped card | root `CLAUDE.md` "Client Repo Content Rules" |
| **Commits** | no AI co-author trailer in either repo; the author identity matches the role that did the work (Backend work as the backend developer, infrastructure as DevOps). Git author "Kira" is the backend developer; do not re-author | root `CLAUDE.md` "Team & Attribution" |
| **Scope** | work is driven by the Gantt XLS, then the Trello board; the board holds only the current week; do not pull future-week cards forward; sprint caps 6 h/day, 35 h/week per person, cards of at most 10 h | root `CLAUDE.md` "Weekly Trello Workflow" |
| **Gate before anything moves to the client repo** | `bun run typecheck` zero errors, `bun run lint` passing, the phase test plan for the touched area, the service boots and answers its health endpoint, infra cards verified on the dev box, then copy, re-run both in the client repo, push | root `CLAUDE.md` "Testing Gate Before Migrating" |
| **Python agent** | uses the conda environment the root `CLAUDE.md` names (`brave`) | root `CLAUDE.md` "Python Environment" |
| **No AI attribution** in the client repo; plain one-line commits describing the card | | root `CLAUDE.md` |

Where things stand relative to the client repo today (migration folders) is in [the migration list](../plan/rro/week-14-v-w14-4-migration-list.md) section 2.3.

## 8. The plan folder and the gap register (pointers)

All in [plan/rro/](../plan/rro/README.md); how to use them is in [week-14-handover.md](../plan/rro/week-14-handover.md): read **CARRY-FORWARD.md** first, append to **week-10-gaps.md** (never rewrite a row), find designs by name, find the scoring review and the clinical sign-off sheet. The decision register (D-numbers) is in CARRY-FORWARD.

---


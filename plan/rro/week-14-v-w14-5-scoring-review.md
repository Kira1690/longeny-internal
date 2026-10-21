# V-W14-5 Scoring review (2026-10-21, internal only)

Card V-W14-5, 6h (Kira + Pushparaj). Internal; never migrates to the client repo. Scope: the configuration and rules that
score and gate RRO, checked line by line against the client document
`prep/client-documents/rro-framework/LONGENY_RRO_Classification_Framework.docx` (text extracted with `unzip -p` + python3
stdlib; section numbers below are the document's own). **Nothing was changed in the config, the rules or the gating.**
Every difference is a G row in `week-10-gaps.md` (open for Vijay); the section "G rows" lists them.

Paths are under `longeny-internal/`. `CFG` = `apps/ai-content-service/src/db/reference-data/rro-domain-config.v1.ts`,
`ENG` = `apps/ai-content-service/src/services/rro/domain-engine/score-domains.ts`,
`RULES` = `.../domain-engine/rules/rro-evidence-rules.v1.ts`,
`TC` = `apps/user-provider-service/src/services/transition-criteria.ts`.

Status key: **M** matches the document, **D** differs (reason given), **N** not implemented, **Q** open question for Vijay.
PROPOSED means the document is silent and the value is ours (already listed in `proposed_items`, CFG:345).

## 1. Line-by-line table

| # | Framework section / clause | Configured value (file:line) | Status |
|---|---|---|---|
| 1 | §1 Two levels: one overall status plus a status per domain | `scoreDomains` returns eight domain results and one `overall` (ENG:~363-395); persisted in `rro_classifications.domain_scores` | M |
| 2 | §1 Overall by most important unresolved issue, not an average | gating is data, no averaging (CFG:189-200; ENG:231-258, 363-395); "never average" also quoted to the model | M |
| 3 | §1 example: excellent fitness + uncontrolled diabetes stays Reverse | fixtures `gating-*` in the 92-case domain eval (10/10 gating pass) | M |
| 4 | §2 Reverse = active dysfunction, 11 criteria, ~15 typical examples | indicators + `KEYWORD_RULES` (RULES:228+). Examples with no keyword: thyroid, PCOS with metabolic dysfunction, inflammatory dysfunction, early cognitive symptoms, hyphenated "sleep-apnoea" | D (G221) |
| 5 | §3 Restore = risk controlled, function not rebuilt, 17 criteria | restore indicators CFG per domain; keyword/functional rules. No keyword for reduced digestive resilience, inconsistent habits, low confidence after illness; micronutrient deficiency scores 3 (§5 "Deficiencies"), §3 lists it as Restore (the document conflicts with itself); Katz < 6 scores 3, §3 lists loss of functional independence under Restore, §5 lists "significant functional decline" under Reverse | D (G221) |
| 6 | §4 Optimise: 9 conditions incl. "functional capacity is adequate", "no unresolved red flags" | engine suggests Optimise when nothing scores above 1, even with NO functional data (unevidenced domains are excluded from gating, ENG:344). The transition review is stricter (`requireFunctionEvidence: true`, packages/types/src/rro-transition-review.ts:39-47) | D (G222) |
| 7 | §5 eight domains: Metabolic, Cardiovascular, Liver, Gut, Muscle/Function, Brain/Mental, Sleep/Recovery, Nutrition/Lifestyle | CFG:21, 32, 43, 54, 65, 76, 87, 98 (keys `metabolic`..`nutrition_lifestyle`); `RRO_DOMAINS` in packages/types/src/rro.ts:113 | M |
| 8 | §5 Reverse / Restore / Optimise / "Accute" indicator text per domain (8 x 4 cells) | strings copied from the document, CFG:21-107; pinned by `test/rro-domain-config.test.ts` "indicator text matches framework section 5". Only Metabolic has an acute cell ("Outside lifestyle state"); the others are empty, as in the document. Spelling "Accute" is "Acute" in labels | M |
| 9 | §5 Medication burden and comorbidity = cross-cutting layer, not a pillar | `medication_layer` with `creates_domain: false` (CFG:330-343; validator refuses true). Numbers (5+ medications or 2+ conditions raise score 1 to 2, flag `layer_raised`) are ours: ENG:304-322 | M (layer) / Q (numbers, PROPOSED) |
| 10 | §6 inputs A (6 items), B (7), C (7), D (7) | CFG:110-162, item lists identical to the document | M |
| 11 | §6 which input feeds which domain | `domains[*].inputs` (CFG:30, 41, 52, 63, 74, 85, 96, 107). Document silent | Q (PROPOSED, `domain_inputs`) |
| 12 | §6 D Resilience/Behaviour is an input to RRO status | no source produces input D evidence; only a caller-supplied behaviour signal scores it (ENG behaviour loop; domain-engine-v1.md "Known limits") | N (G225) |
| 13 | §7 scores 0-4: Optimised / Mild opportunity / Restore-level deficit / Reverse-level dysfunction / Accute case, with interpretations | CFG:163-188, all five rows identical (4 labelled "Acute case") | M |
| 14 | §7 status of a score: 0-1 optimise, 2 restore, 3 reverse, 4 acute | `statusOf` (ENG:~60-70); validator `checkDomainClassification` | M |
| 15 | §7 Overall Reverse: any critical domain scores 3, or a clinician-defined red flag | `overall_reverse_if` any_critical_domain_score_gte 3 + red_flag (CFG:191); red flag always means Reverse even if config omits the rule (ENG safety invariant ~line 376). Clinician-raised flags are a user-provider record: the domain route hands over only detected flags (`rro-domain.controller.ts:41-52`), user-provider forces the suggestion to Reverse while a flag is open | M (rule) / D (G229: stored classification does not carry clinician flags) |
| 16 | §7 "critical domain" is never listed | all eight critical (CFG:29-107, `F1_critical_domains`, CFG:346) | Q (PROPOSED, F1) |
| 17 | §7 Overall Restore: no uncontrolled Reverse condition, one or more domains score 2 | `overall_restore_if` any_domain_score_eq 2 (CFG:192-195) | M |
| 18 | §7 non-critical domain at 3 | `any_noncritical_domain_score_eq 3` gives Restore (CFG:194). Inert while all eight are critical | Q (PROPOSED) |
| 19 | §7 Overall Optimise: no domain 3, no significant domain 2, major risks stable, minimum functional criteria achieved | `overall_optimise_otherwise: true` (CFG:196). "Minimum functional criteria" not evaluated on the suggestion (row 6) | D (G222) |
| 20 | §7 "gating model, not an average-score model" | row 2 | M |
| 21 | §7 Score 4 / "Accute case handling will depend on the choice of provider and location" | `acute_score_forces_overall: reverse`, `acute_score_forces_review: true` (CFG:197-198, PROPOSED `acute_forces_overall_reverse`). No rule produces a 4 (only a behaviour signal); no provider or location routing | D / N (G224, G223) |
| 22 | §7 domain with no evidence | `insufficient_data`, score null, excluded from gating (ENG:344; CFG:199). The document is silent; "absence is not evidence of health" is our rule | Q (PROPOSED) |
| 23 | §8 nine red flags: very abnormal glucose, severe hypertension, acute neurological symptoms, unexplained weight loss, GI bleeding, major deterioration, severe depression or suicidality, suspected serious disease, significant medication complication | `red_flags` (CFG:201-321), nine codes with the document's labels | M |
| 24 | §8 how a red flag is detected | free-text keyword match only (CFG keywords, e.g. `suicid`, `gi bleeding`; negation and family-history handled in `text-match.ts`). The document's glucose and blood-pressure flags are numeric in nature; no lab value or blood-pressure reading raises a flag. Keywords are ours (`red_flag_keywords`) | D / Q (G220) |
| 25 | §8 "Red Flag -> Clinical Review Required" | `red_flag_handling.action = clinical_review_required` (CFG:322); `reviewRequired: true` in the engine; user-provider gate answers 409 `CLINICAL_REVIEW_REQUIRED` on plan approval and stage change while a flag is open (`red-flag-gate.ts`) | M |
| 26 | §8 system action: 1. location based, 2. human intervention (call, message, email) | `human_intervention_channels: [call, message, email]`, `routing: location_based` are recorded in CFG:322-329 but MVP behaviour is flag + notify the lead by email and calendar; SMS has no transport (CARRY-FORWARD C3); no location routing, no calls | N (G223, F3/F5) |
| 27 | §9 Reverse to Restore on exit criteria, not elapsed time | `reverseToRestore` (TC:149-263): no open red flag, no Reverse-level domain, input A and B below 3, every driving domain improved against the lead-confirmed score, `minStableClassifications: 1`. No observation period applied (types file:23-26). "Materially improved" is expressed as a lower score, not a size of change | M (principle) / Q (PROPOSED numbers, tc-1) |
| 28 | §9 physician approves the move | `POST /profiles/{id}/rro-state/confirm` is the only mover; tc-1 only says "meets suggested criteria" | M |
| 29 | §10 Restore to Optimise: clinical stability, functional recovery, symptom stability, behavioural sustainability over a defined observation period | `restoreToOptimise` (TC:267-370): `clinical_stability` (A), `functional_recovery` (C, required), `symptom_stability` (B), every domain <= 1, >= 2 domains scored, `minStableClassifications: 2` consecutive classifications, `observation_period_elapsed` = days since the oldest qualifying classification >= 90 | M (four areas) / D (G225: behavioural sustainability is a run of qualifying classifications over 90 days, not measured behaviour or adherence) |
| 30 | §10 observation period length | `observation_period_days: 90` (CFG:344, F2 PROPOSED, matches §14 "90 Days") | Q (PROPOSED) |
| 31 | §11 Optimise is a loop: Measure, Improve, Retest, Adjust, Maintain | see section 3. Measure, Improve and Adjust exist; Retest is not automatic | D (G226) |
| 32 | §11 backward movement: Optimise to Reverse if HbA1c deteriorates or disease develops | `ALLOWED_TRANSITIONS` optimise -> restore only (packages/types/src/rro.ts:70-76); Optimise to Reverse permitted only while a red flag or acute domain is open (D19, rro.ts:87-99); `stepBackOf` says "from Optimise the next stage down is Restore unless a red flag is open" (TC:421-430) | D (G219) |
| 33 | §11 Optimise to Restore if muscle, mobility or sleep decline | `stepBackOf` restore_level_domain -> Restore (TC:408-417) | M |
| 34 | §12 ten workflow steps | mapping in section 3 | M (steps 1-10 each have a component; step 3 and 9 see G226) |
| 35 | §13 AI recommends, lead physician confirms, platform updates; AI never autonomously moves a stage | `source: ai_classifier` refused 422 `AI_SOURCE_NOT_ALLOWED` (`profile.service.ts:705`), DB CHECK `rro_transition_no_ai_source` (schema.ts:1196), classifier writes only `rro_state.suggested_*` (`/internal/rro-state/suggestion`). Legacy prompt wording that implied a >= 0.70 auto-move is corrected in P-W14-1 (`rro-2026-10-21.1`) | M |
| 36 | §13 message "Patient currently meets suggested criteria for transition from Reverse to Restore" | outcome `meets_suggested_criteria` (TC:140) and the review narrative states it as a suggestion | M |
| 37 | §14 Health Map: baseline, current (90 days), goal, per domain | `health-map.ts` (90-day cell = newest classification at or before now - 90 days, header lines 7-9), baseline in `rro_domain_state.baseline_status`, goals in `profile_domain_goal`. The document's example shows five systems, ours is the eight of §5; "Metabolism" is "Metabolic" | M |
| 38 | §15 core rule | restated in the model prompt (`framework-text.ts`) | M |
| 39 | Closing line: "define exact parameters, thresholds and scoring rules for each domain" | the client has not supplied them. No numeric lab threshold in the config (test "carries no numeric lab thresholds"). Biomarker evidence uses the reference tier only: PRIMARY domain high 3, low 3, sub_optimal 1, optimal 0, above_optimal 0; SECONDARY capped at 2 (RULES:215-218). A tier never yields 2 on a primary domain; any high or low tier is Reverse whatever its size or direction. Function cut-offs (grip 27/16 kg, gait 0.8/0.5 m/s, 6MWT 350/250 m, chair stand 8/4, TUG 12/20 s, SMI 7.0/5.5, VO2 30/25) are EWGSOP2-style defaults of ours (RULES:585-599) | Q (G220) |
| 40 | §5 markers to domains (not in the document) | `marker-domain.seed.json`: 162 markers, 205 rows; primary rows per domain: nutrition_lifestyle 74, metabolic 40, cardiovascular 23, liver 17, gut 3, sleep_recovery 3, muscle_function 2, brain_mental 0. 117 rows (86 primary) are `needs_review` and feed no score | Q (G227) |
| 41 | Config versioning | one active row (partial unique index), v1 immutable once classifications record it; `config_version` and `rules_version` stored per classification | M |

Counts (41 rows): **matches only 20**; matches with a part that differs or is open 4 (rows 9, 15, 27, 29); **differs 6**
(4, 5, 6, 19, 31, 32); differs and not implemented 1 (21); differs and open 1 (24); **not implemented 2** (12, 26);
**open question for Vijay 7** (11, 16, 18, 22, 30, 39, 40). Totals by any mention: M 24, D 10, N 3, Q 10. The Q rows are
the PROPOSED items the client has still not answered (F1 critical domains, F2 90 days, medication layer numbers, domain
inputs, keywords, acute handling), the missing thresholds and the marker review.

## 2. Free domain re-run (rules mode, no AWS, 2026-10-21)

Environment: `RRO_AI_PROVIDER=rules`, `REPORT_OCR_PROVIDER=fake`, no `env.sh`, no `--real`, no `--spend`.

| Suite | Result |
|---|---|
| `bun run eval` (the runner's "ai eval (rules, free)" step, `scripts/run-e2e.sh`) | **19/19 checks pass** (classifier strict 36/40, lenient 40/40, top pillar 19/22; summary flags 11/12, invented 0; guardrails 38/38 violating refused, 0 benign refused, 21/21 out of scope, 6/6 injection; domain 92 cases pass 82 + 10 known gap, 0 fail; gold floors 6 pass) |
| `bun run eval:domains` | 92 cases: 82 pass, 10 known gap, **0 fail** (gating 10, profile 4, indicators 21+10 gap, red_flags 17, transitions 16, acute 2, insufficient 4, needs_review 3, medication_layer 5) |
| `test/domain-eval.test.ts` | 116 pass, 0 fail |
| `test/domain-engine.test.ts` | 95 pass |
| `test/rro-domain-config.test.ts` | 19 pass |
| `test/domain-assessment.test.ts` | 65 pass |
| `test/domain-assessment-retry.test.ts` | 33 pass |
| `test/eval-scoring.test.ts` | 8 pass |
| `test/prompt-versions.test.ts` (hash guard) | 13 pass (after the P-W14-1 refresh) |
| `test/guardrails.test.ts` / `safety-claim-patterns.test.ts` | 113 / 18 pass |
| `apps/user-provider-service/test/transition-criteria.test.ts` | 39 pass |
| `apps/user-provider-service/test/health-map.test.ts` | 32 pass |

The 10 known gaps are the ones listed in `domain-eval-fixtures.md` and unchanged; they are G221 below. The paid model
evals (`eval:domains:model`, `eval --model`) were not run (see `week-14-p-w14-1-prompt-tuning.md`).

## 3. The continuous loop (framework §11, §12), traced on a local stack

Local stack used: ai-content on :3414 and user-provider on :3412 (rules provider, fake OCR, the shared Postgres
:5434 / Redis :6380), started and stopped by this session only. Auth/gateway were not started, so the token-based
e2e suites were not re-run; the HMAC-driven job suite was.

| Loop step | Piece | Where | Evidence 2026-10-21 | Wired? |
|---|---|---|---|---|
| Measure: intake, reports, readings | intake, report reader, biomarkers | ai-content `report-reader/`, `biomarkers/` | existing e2e suites (run-e2e.sh) | yes |
| Measure: AI assessment (§12 step 3) | `POST /profiles/:profileId/rro/domain-classification` -> `classifyAndRecord` (rules or model, rules fallback) | `rro-domain.controller.ts`, `domain-engine/classify.ts` | domain-engine.test 95 pass; e2e needs auth (not run) | yes, **on request only** |
| Gate (§13, §12 steps 4-5, 10) | suggestion `POST /internal/rro-state/suggestion`, lead confirm `POST /profiles/{id}/rro-state/confirm`, red-flag gate | user-provider `rro-confirm.service.ts`, `red-flag-gate.ts`, DB CHECK | transition-criteria.test 39 pass | yes |
| Outcomes compute (weekly) | `POST /internal/outcomes/compute`, last complete Mon-Sun UTC week, idempotent; systemd timer daily 02:30 IST | `infrastructure/ops/internal-job.sh`, `longeny-outcomes-compute.{service,timer}` | `infrastructure/ops/test/internal-jobs.e2e.ts` against :3412/:3414: **38 passed, 0 failed** (period maths for six dates, run 1 creates, run 2 creates 0 and changes nothing, wrong secret 401, unit files verified with `systemd-analyze`) | yes in code; **timers are built but not installed on any box (G73, Milan; install steps in `week-12-m-w12-1-dev-deploy-runbook.md` section 11)** |
| Reassessment scan (§12 step 9) | `POST /internal/reassessment-scan` queues `observation_period` reassessments once 90 days have passed since the later of the last clinician stage change, last outcome review, or the baseline; timer 02:00 IST | `reassessment.service.ts:191-277` | same suite: counts add up, idempotent, DB trigger rows grew by exactly `queued` | yes in code, same timer caveat |
| Transition review (§9-§11) | `evaluateTransitionReview` (pure) read on demand and by `syncReviewState`; outcomes `meets_suggested_criteria`, `step_back_suggested` | `transition-criteria.ts`, `transition-review.service.ts` | 39 unit pass | yes |
| Evals in CI | job `ai-evals`: `bun run eval` (19 checks), `domain-eval.test.ts`, `bun test test/*.test.ts` for ai-content; no paid script runs in CI (`paid-run-guard.ts`) | `.github/workflows/ci.yml:50-95` | `test/paid-run-guard.test.ts` 6 pass | yes. user-provider unit tests run in the e2e job, not `ai-evals` |
| Prompt hash registry | `PROMPT_REGISTRY` + `test/fixtures/prompt-hashes.json`, guard in `prompt-versions.test.ts` | `prompt-versions.ts` | 13 pass; guard failed on the three prompts changed in P-W14-1 until `UPDATE_PROMPT_HASHES=1` (proves it bites) | yes. Does **not** cover Aria (Python agent) or the Python classifier (G228) |
| Improve / Adjust | care plan draft -> lead approval -> tasks; check-ins; outcome review decisions (`continue`, `adjust_plan`, `step_back_review`, `discharge_to_optimise_monitoring`) | user-provider care plan, care review | existing suites | yes |
| Retest | a new classification | nothing calls `classifyAndRecord` except the HTTP route; the scan and the report trigger only queue a reassessment for the care team | grep: single caller `rro-domain.controller.ts:31` | **no automatic retest** (G226) |
| Maintain | step-back suggestion + red flag step back | `stepBackOf`, D19 | transition-criteria.test | yes, but Optimise to Reverse restricted (G219) |

Short trace of a full turn of the loop as built: a report completes -> ai-content queues `new_report` reassessment
(best effort, no outbox, G74) -> a clinician (or the 90-day scan) sees a pending reassessment -> **a human must call
the classification route** -> the classification stores `suggested_state` and, when flags/acute domains exist, opens
red flags -> the lead sees "meets suggested criteria" / "step-back suggested" in the transition review -> the lead
confirms or rejects; nothing moves otherwise. Weekly outcomes (adherence) are computed independently by the compute
timer and feed the review narrative and reporting.

What is missing, as G rows: automatic retest (G226); the timers have never run on a real box (ops, existing G73
family); Aria and the Python classifier are outside the hash registry (G228).

## 4. G rows (appended to `week-10-gaps.md` as G219 to G231, owner Vijay unless noted)

| Ref | Section | Finding | Recommendation |
|---|---|---|---|
| G219 | §11 | Optimise to Reverse is blocked unless a red flag or acute domain is open (D19). The document's own example is "Optimise to Reverse if HbA1c deteriorates or disease develops" | Decide: allow Optimise to Reverse when the lead confirms with a clinical reason, or keep one step at a time and accept Optimise to Restore to Reverse as the path |
| G220 | §5, §7, §8, closing line | The client has not supplied thresholds. Biomarker evidence is reference tier only (high or low = 3, sub_optimal = 1, never 2 on a primary domain), so a barely-high marker is Reverse. Red flags are text-only; "very abnormal glucose" and "severe hypertension" have no value trigger | Client to supply per-domain thresholds, or Vijay to approve engineering's tier mapping and give critical values for glucose and blood pressure |
| G221 | §2, §3, §5 | 10 document examples have no matching rule (list in `domain-eval-fixtures.md`); two are the document contradicting itself (micronutrient deficiency, functional independence) | Vijay rules on the two conflicts; the eight vocabulary gaps are a follow-up card (hyphen in "sleep-apnoea" is a one-line normalisation) |
| G222 | §4, §7 | The classification suggests Optimise with no functional data; tc-1 requires it | Decide whether the suggestion should say "insufficient for Optimise" when input C is absent |
| G223 | §7, §8 | Location-based routing and human intervention (call, message, email) not built; SMS has no transport | Product decision (F3/F5, C3) |
| G224 | §7 | Score 4 is unreachable by any rule; the acute column is empty for 7 of 8 domains | Client to define acute criteria per domain |
| G225 | §6 D, §10 | Behaviour (input D) has no source; behavioural sustainability is a run of qualifying classifications over 90 days | Decide whether adherence from check-ins should feed input D and tc-1 |
| G226 | §11, §12 step 9 | No automatic retest: the scan and report trigger queue work, only the HTTP route classifies | Decide whether the scan or a clinician action should request a classification (a model call per profile: cost) |
| G227 | §5 | 117 of 205 marker mappings (86 primary) await clinical review and feed no score; brain_mental has no primary marker | Clinician review of `needs_review` rows |
| G228 | P-W14-1 | The hash registry excludes Aria (`bravelabs-agent/ai_engine/agents/aria.py`) and the Python classifier | Add a version constant and hash for Aria in the agent repo (Pushparaj) |
| G229 | §7 | The stored domain classification does not carry clinician-raised red flags; user-provider forces the suggestion to Reverse instead | Accept (behaviour is right) or pass them in |
| G230 | §8 | Emergency language policy for patient-facing AI text: prompts now say write no emergency or urgent-care instructions | Vijay confirms, or supplies one clinician-owned sentence to use |
| G231 | paid plan | Eval v2 dry-run estimate is $3.255 (92 fixtures, domain-assess-2 prompt is larger than at the first run); the approved ceiling is $3.14 and the first run actually cost $2.15 | User to confirm the ceiling applies to actual metered spend |

## 5. Reviewer decisions applied (2026-10-21, Pushparaj; internal only)

Status of rows 4, 5, 6, 19 and G221, G222, G230 after the reviewer's decisions. Code under `apps/ai-content-service/`.

**Rows 6 and 19 (G222): DONE, `rules-2`.** The overall suggestion is **Optimise only with scored measured function (input C)**, the
same evidence the transition review requires (`requireFunctionEvidence`, `packages/types/src/rro-transition-review.ts:39-47`; it reads
input C in `user-provider-service/src/services/transition-criteria.ts:337`). Exact rule (`score-domains.ts`, flag
`optimiseRequiresFunctionEvidence` in `rules/rro-evidence-rules.v2.ts`): after Reverse and Restore gating find nothing, if no domain
carries a scored basis item with `input === 'C'` then `overall.state` is **null** (the existing `insufficient_data` handling: stored as a
refusal, `suggested_state` null, `refused_reason insufficient_data`, the current stage stands) and the reasons say "Insufficient data
for Optimise: no measured function (input C) ...". Reverse (including red flags and acute) and Restore are unchanged and need no
function. A behaviour signal (input D) is not function. `rules-1` is untouched (the old rows stay explainable); `rules_version`
is now `rules-2` everywhere (route default, `classifyDomains`, rules provider, registry `domain-rules`, route examples).
The shared validator (`packages/validators/src/rro-domain-classification.ts`) accepts a null overall for this case only (no red flag,
every domain optimise or insufficient, no scored input C); the model-reply parser still rejects a null overall when function WAS
supplied (same violation text, same one retry).
Fixtures: 14 earlier fixtures that expect Optimise are given adequate function by `withAdequateFunction` in
`test/fixtures/domain-eval/index.ts` (one, `layer-does-not-lower-or-touch-optimal`, now expects null: polypharmacy raises a function
score of 1 to 2, see G254). The 92 document fixtures stay 92 (the paid eval and its estimate are unchanged in size); the new
`RULES2_FIXTURES` (11: no function not Optimise, adequate function Optimise, below cut-off Restore, behaviour is not function,
Restore and Reverse need no function, 5 hyphen cases) run in `bun run eval:domains` (103 cases, 94 pass, 9 known gaps, 0 fail) and in
`test/domain-rules2.test.ts`. The model prompt `domain-assess-2` is unchanged on purpose (the paid eval v2 measures it); it still tells
the model Optimise otherwise, so a model and the engine will disagree on these profiles until the prompt is revised after the paid run
(G250).

**Row 4 / G221 hyphen: DONE for "sleep-apnoea".** `rules-2` text rule `hyphenAsSpace`: a hyphen between letters matches a space and the
reverse, for matching only (negation and family cues still read the original text: "no sleep-apnoea" and "father has sleep-apnoea"
do not match). The fixture `ind-sleep-apnoea-risk` is no longer a known gap. The other eight vocabulary gaps and the two conflicts
are **not** added (Vijay's rows).

**G230: built on the ai-content side, user-provider patch needed.** See G252 and `week-14-p-w14-1-prompt-tuning.md` section 6.

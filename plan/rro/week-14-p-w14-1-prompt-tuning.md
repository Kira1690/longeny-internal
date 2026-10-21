# P-W14-1 Final prompt tuning: free part and the paid plan (2026-10-21, internal only)

Card P-W14-1, 12h (Pushparaj). Internal; never migrates to the client repo. This file records the FREE part (review,
wording fixes, tests, hash refresh), done with no paid call, and the READY-TO-RUN paid plan, which is **BLOCKED pending the
user's explicit answer**. Nothing in section 4 has been run.

Paths are under `longeny-internal/apps/ai-content-service/` unless stated.

## 1. What was reviewed

Every model prompt in `src/services/prompt-versions.ts` (the registry), plus Aria (read only, it lives in another repo).
For each: guardrail coverage (diagnosis claims, prescriptive dosing, emergency language), the decided product rules, and
wording defects. The decided rules checked: consent pending blocks AI analysis (enforced in code by
`assertAiAnalysisAllowed`, not in prompt text); physician confirm gate (the AI only suggests); no AI-sourced transitions;
patient text is data.

| Prompt (registry key, version after this card) | Diagnosis | Dosing / medicines | Emergency language | Stage / "AI never moves" | Data, not instructions | Verdict |
|---|---|---|---|---|---|---|
| `domain-assess` `domain-assess-2` (unchanged) | yes | yes | red flag -> `reviewRequired`, no patient text | yes ("nothing you return moves a person between stages") | yes | no change: the paid eval v2 measures exactly this text |
| `rro-classifier-summary` `rro-2026-10-21.1` (was `rro-2026-08-27.1`) | yes | yes | summary was silent: clinician-facing but could address the patient | **defect**: "advisory and will not move the patient" implied a result above 0.70 would; no "never say the stage changed" | in the user prompt (fenced intake) | changed |
| `care-plan-draft` `care-plan-draft-3` (was `-2`) | validator + prompt | validator + prompt | **no rule** about emergency or urgent-care text; no rule about stage or approval claims | rule 1 line says it never approves; no stage rule | yes | changed |
| `outcome-narrative` `outcome-narrative-1` (unchanged) | yes | yes | clinician-facing, reports open flags by key | yes (rule 5: never state or imply a decision; review is a suggestion) | yes | no change |
| `sections` (report narrative, "section 7 summaries") `sections-2026-10-21.1` (was `-2026-10-07.1`) | yes | yes | **no rule**; critical values could invite alarming wording | **no rule** | yes | changed, plus two defects |
| `extract` `extract-2026-10-07.1` (unchanged) | extraction only, writes no advice | n/a | n/a | n/a | yes | no change |
| Aria (`bravelabs-agent/ai_engine/agents/aria.py`, **not edited**) | "Never diagnose. Never prescribe." | "Never prescribe" only, no dose / stop-medicine wording | emergency cues set `urgency=asap`; Aria says nothing to the person about getting urgent help | n/a (intake only) | partly (identity fields: never infer) | findings only, see section 5 |

Consent pending: the AI-analysis gate sits in the controllers (`rro-ai`, `rro-domain`, report sections, care plan draft,
outcome narrative); report reading and biomarker extraction are not gated (existing G147, still open for Vijay).

## 2. Changes (each bumps its prompt version; hash snapshot refreshed once with `UPDATE_PROMPT_HASHES=1`)

1. **`rro-classifier-summary` -> `rro-2026-10-21.1`** (`src/services/rro/prompts.ts`)
   - Added to the shared guardrail list: "Your answer is only a suggestion for the lead physician, who confirms or changes it. Never say or imply that the patient's care state has changed or will change."
   - Fixed the confidence sentence. Before: "Below 0.7 the result is advisory and will not move the patient". After: "Whatever the value, the result is a suggestion that the lead physician confirms or changes, and it never moves the patient. Below 0.7 it is also shown as advisory, so report your true confidence rather than inflating it." (Since the physician-confirm gate no result moves anyone; the old text described the retired >= 0.70 auto-move, CARRY-FORWARD D16.)
   - Summary prompt: "You write for the clinician, not for the patient. Do not address the patient and do not give emergency or treatment instructions; state the severity and the reason, and the clinician acts."
   - Route example `prompt_version` in `src/routes/rro-ai.routes.ts` updated.
2. **`care-plan-draft` -> `care-plan-draft-3`** (`src/services/care-plan-draft/prompt.ts`)
   - Rules 5 and 6 rewritten as positive instructions (this is proposal 1 recorded in `real-pipeline.md` "Proposals for the reviewer", never applied until now): write only habits and checks; do not use the words diagnose, diagnosis, cure or guarantee; do not write "you have"; monitoring items do not mention medicines. No guardrail was loosened; the validator is untouched.
   - Rule 8 now quotes the one safety sentence exactly: every training item ends its instructions with "Stop and tell your care team if you feel unwell." (the sentence the rules templates already use; a test proves the validator accepts it).
   - New rule 9: do not say or imply the care stage has changed or will change, that the plan is approved, or that anything is urgent; do not write emergency or urgent-care instructions (the clinician handles anything urgent; the only safety line is rule 8's).
   - Former rule 9 (data, not instructions) is now rule 10.
3. **`sections` -> `sections-2026-10-21.1`** (`src/services/report-sections/prompt.ts`)
   - Two rules added: never say or imply the care stage has changed or will change; for a value needing prompt attention say a clinician should look at it promptly, with no emergency or urgent-care instructions and no alarming language.
   - Defect fixes (proposal 2 in `real-pipeline.md`, never applied until now): "If nothing qualifies, write none" could be read as a `red_flag` section with body "none" -> now "leave out every red_flag and flag section entirely: never write one that says none". Severity enum was mentioned "in passing" -> now "exactly one of info, attention, critical or null. Use null for an ordinary in-range value; never write normal, none, low or high as a severity. flag and red_flag must have one of the three words, never null." Added: a marker_card only for a markerCode in the input; otherwise use a summary or suggestion section; markerCode null only on sections not about one marker.

Unchanged on purpose: `domain-assess-2` (paid eval v2 must measure it as it ran), `outcome-narrative-1` (already complete for a clinician-facing text), `extract`.

## 3. Tests and eval fixtures added or updated

- **New** `test/prompt-guardrail-coverage.test.ts` (31 tests): every rendered system prompt (domain assess with config v1, classifier, summary, care plan draft, outcome narrative, sections) carries the diagnosis, prescribing/dosing, "AI never moves a stage" and "data, not instructions" clauses; the two patient-facing writers carry the no-emergency-instructions clause; the summary carries the clinician-only clause; the sections prompt states the severity enum and drops "write none"; the draft prompt's quoted safety sentence and example keys pass `validateDraftItems` (so the prompt cannot ask for text its own validator rejects). A wording edit that drops one of these now fails.
- Updated `test/care-plan-draft.test.ts` (prompt wording asserts and version `care-plan-draft-3`) and `test/care-plan-draft-fallback.e2e.ts` (version string; needs the stack, not run here).
- `test/fixtures/prompt-hashes.json` refreshed: `sections-2026-10-21.1`, `care-plan-draft-3`, `rro-2026-10-21.1`; `domain-assess-2`, `extract-2026-10-07.1`, `outcome-narrative-1` hashes unchanged.
- The output guardrail fixtures (`test/fixtures/guardrails/*`, 120 cases) are unchanged: the prompt changes add no new output rule, and the existing stage-change, diagnosis and dosing refusals cover what the prompts now ask for.

Free gates (2026-10-21, rules mode, no AWS):

| Gate | Result |
|---|---|
| `bun run typecheck` (turbo) | 15/15 successful |
| biome on the touched files | clean (only two pre-existing warnings in `care-plan-draft-fallback.e2e.ts:60`, not from this card) |
| `prompt-versions.test.ts` (hash guard) | 13 pass; it failed on exactly the three changed prompts before the refresh |
| `prompt-guardrail-coverage.test.ts` | 31 pass |
| `care-plan-draft.test.ts` | 74 pass |
| `guardrails.test.ts`, `safety-claim-patterns.test.ts` | 113, 18 pass |
| `report-sections.test.ts`, `outcome-narrative.test.ts`, `extraction-prompt.test.ts` | 28, 28, 8 pass |
| `domain-assessment.test.ts`, `domain-assessment-retry.test.ts`, `domain-eval.test.ts`, `domain-engine.test.ts` | 65, 33, 116, 95 pass |
| `bun run eval` | 19/19 checks |

The ~41 ai-content tests that need the Python agent or live services were not run.

## 4. READY-TO-RUN paid plan: BLOCKED pending the user's explicit answer

**Status: BLOCKED. Nothing here has been run, no AWS credential file was sourced, `--real`, `--spend` and `--yes-spend`
were never passed.** The earlier approval (CARRY-FORWARD D21, 2026-10-20) covers the second P-W11-3 eval (ceiling $3.14),
the final `--real` run including the private-doc-1 scan (ceiling $3.00) and the P-W12-2 backlog if the first two stay at or
under $3.60 together. A popup is waiting for the user's answer; run only after it. A `[VOICE CALL]` answer counts as the
user (D18). Project AWS account must be 836533914754 (the STS guard enforces it); `~/.aws` is a different account.

Run from `longeny-internal/`. Preflight (free, do first): `bun run typecheck`; `cd apps/ai-content-service && bun run eval`;
`bun test test/prompt-versions.test.ts test/prompt-guardrail-coverage.test.ts`; docker containers `w7pg w7redis w7mail
w8s3` up; nothing listening on :3001 :3002 :3004 (the runner refuses otherwise).

### Step 1. Model eval v2 (domain assessment, prompt `domain-assess-2`, 92 fixtures)

```
# dry run first (free, already done today): prints the estimate and the exact confirm value
cd apps/ai-content-service && RRO_AI_PROVIDER=rules bun run eval:domains:model

# the paid run (only after the answer)
set -a; source ../../.env; set +a
source ../../../internal-notes/aws/env.sh && unset AWS_ENDPOINT_URL
RRO_AI_PROVIDER=bedrock bun run eval:domains:model --spend --confirm-estimate=3.255
```

- Expected about $2.2 (the first run of 92 cost $2.15 actual); today's dry-run **estimate is $3.255** ($0.0354 per fixture,
  394,953 input tokens at about 4,293 per fixture, 138,000 output tokens assumed at 1,500 per fixture). The estimate
  is above the $3.14 ceiling the user approved, because the output side is assumed at 1,500 tokens each. The confirm value
  must be typed exactly, so the run cannot be started with a lower number. **Ask the user whether the $3.14 ceiling is on
  actual metered spend (then it holds: expected $2.2) or on the printed estimate (then it needs a higher figure).**
- Worst case if every reply hit the 4,096-token cap: about $6.70 for 92 fixtures (domain-assessment-v1.md). Hard stop by
  hand: watch the metered cost line the runner prints; kill your own pid if the running total passes $3.14.
- Measures: overall agreement (target 90%), domain-status agreement per domain, fixtures with no usable answer (was 10 at
  `domain-assess-1`), retries (`attempts` column), gating-inconsistent fixtures, excluded-marker and ungrounded citations.
  Results to `eval/results/domain-model-<time>.json` (gitignored).

### Step 2. Classifier and summary eval against the model (NEW, covers the changed `rro-2026-10-21.1`; not in the D21 approval)

```
cd apps/ai-content-service
set -a; source ../../.env; set +a; source ../../../internal-notes/aws/env.sh && unset AWS_ENDPOINT_URL
RRO_AI_PROVIDER=bedrock LOG_LEVEL=fatal bun run eval --model --spend --confirm-estimate=0.423
```

Estimate $0.423 (38 classifier + 15 summary calls). Needs its own yes because it was not in D21. Measures that the new
wording keeps the strict/lenient state agreement and the summary red-flag recall at or above the rules baseline
(36/40 strict, 11/12 flags) and that no output is refused by the guardrails.

### Step 3. Final real run (Textract + Sonnet 4.5), including the private-doc-1 scan variant

```
# dry run (free: prints the red banner and the suite's own estimate, loads no credentials)
./scripts/run-e2e.sh --real

# the paid run
REJECTED_REPLY_DIR=$PWD/apps/ai-content-service/test/fixtures/private/rejected-replies \
PIPELINE_COST_CEILING_USD=3.00 \
./scripts/run-e2e.sh --real --yes-spend
```

- Expected about $1.38 (today's `--estimate`: Textract 7 pages $0.105, assessments $0.308, sections $0.410, care plans
  $0.342, extraction $0.210). Maximum under the 2x token assumption $2.99; the suite aborts above
  `PIPELINE_COST_CEILING_USD` (3.00) from its own `ai_usage` rows. Private-doc-1 (gitignored, only counts and marker names
  printed) is picked up at run time when present (7 scan pages in the estimate); `PIPELINE_ONLY=private-doc-1` runs it alone.
- `REJECTED_REPLY_DIR` keeps rejected model replies (may hold health text: the folder is gitignored, never commit it).
- This run is the first to exercise `care-plan-draft-3` and `sections-2026-10-21.1`. Measure: draft rejection rate and the
  reason (look for "diagnosis, cure or medicine-instruction wording", "item_key must start with a domain", "medication name
  or dose"), the rate of sections replies rejected for severity ("normal", "none", null on a flag) or a marker_card with a
  null markerCode (the three suspects in `real-pipeline.md`), and that every training item ends with the exact safety
  sentence. Before the run, record the previous rejection rate so the comparison is honest.
- Reconcile the cost against `ai_usage` by hour (UTC) afterwards (D18).

### Step 4. Backlog (only if steps 1 and 3 together stay at or under $3.60, per D21)

- **P-W12-2 `--real` backlog** (`real-pipeline.md` "P-W12-2 ... backlog"): items 1, 2, 5 ride on the existing stages of
  step 3 at no extra call; items 3 and 4 add about one draft call each (about $0.034 each). Not wired into the suite yet:
  needs the section-7 suite run against `RRO_AI_PROVIDER=bedrock` after step 3.
- **P-W13-1 outcome-narrative real** (row 11 of the paid-run table): one Sonnet call of about 1k input and under 1k output
  tokens (about $0.02). Needs a small paid script or a stage after stage 2 (confirm as lead, then
  `POST /profiles/{id}/outcome-review/narrative`); neither exists yet. Assert provenance, one `ai_usage` row purpose
  `outcome_narrative`, `change` equal to the review's `trend_vs_baseline`, no decision sentence, rejection rate in
  `REJECTED_REPLY_DIR`.

Totals: step 1 about $2.2 (estimate $3.255) + step 3 about $1.4 = about $3.6, the D21 limit; step 2 adds $0.42 and is
outside it unless the user says so. If the user asks for the cheapest honest set: step 3 alone ($1.4) tests all three
changed prompts except `rro-2026-10-21.1`, and step 2 alone ($0.42) tests that one.

## 5. For Vijay / the user

1. **Answer the popup** before any paid step; confirm whether $3.14 is on actual spend (estimate printed $3.255) and whether step 2 ($0.42) is approved.
2. **Emergency language** (G230): the draft and the report narrative now never write emergency or urgent-care instructions, and the classifier summary stays clinician-only. If the product wants patient-facing text to say "seek urgent care" for a critical value, give one clinician-owned sentence; do not let the model improvise it.
3. **Aria** (`bravelabs-agent`, not edited; Pushparaj): (a) not in the prompt registry or hash guard, so its prompt can change silently (G228); (b) says "Never prescribe" but not "never give a dose or tell the patient to stop a medicine"; (c) emergency cues (chest pain, suicidal thoughts, severe bleeding) set `urgency=asap` but Aria is never told what to say to the person, and the finalize schema has a separate `urgency_level` enum with `emergency` that the cue rule does not mention. The working tree for that repo already has uncommitted changes from someone else.
4. **Report extraction and consent** (existing G147): report reading and the model extraction fallback are still not gated by pending consent.
5. **Stale doc text** that cites the old versions as current: `plan/rro/care-plan-draft.md` (`care-plan-draft-2`, lines 44 and 105) and the registry paragraph in `plan/rro/real-pipeline.md` (versions listed on 2026-10-21 before this card). They were not edited (not files this card owns); the registry file and the hash snapshot are the truth.

## 6. Reviewer decisions applied (2026-10-21, Pushparaj; internal only)

Paid calls: none. `RRO_AI_PROVIDER` stayed `rules`, `REPORT_OCR_PROVIDER` fake, `internal-notes/aws/env.sh` never sourced.

**G230, the clinician-owned urgent-care line (DONE in ai-content; user-provider patch below).** The draft now carries a second
placeholder next to the prescription one (`validator.ts`): key `general_urgent_care_clinician_line`, label "When to seek urgent care
— to be written by the lead clinician", category `safety`, `clinician_to_complete: true`, no instructions. It is exactly the prescription
mechanism: the existing approval gate (`care-plan.service.ts:472-477`, `CARE_PLAN_CLINICIAN_ITEMS_PENDING`) holds the plan while any
`clinician_to_complete` item remains, so the AI text can never reach the patient. The model cannot supply it: a model item with that
key or category `safety` or `clinician_to_complete` rejects the whole reply (rules drafter used instead, as for a prescription line),
and any urgent or emergency wording (urgent care, emergency, ambulance, A&E, call 999 or 911, go to the hospital ...) in the title, summary
or any item rejects it too. Prompt `care-plan-draft-4` (rule 10 tells the model it never writes the line and its text is discarded).
Tests: `test/care-plan-urgent-line.test.ts` (pure: placeholder shape, exactly one of each, byte-for-byte, 8 model-reply variants refused,
the allowed safety sentence passes) plus the e2e suites (`care-plan-draft`, `care-plan-draft-fallback`, `section7-flow`, the lead now
writes the urgent line in the edit).
**user-provider patch (not applied; file owned by the notes-retention agent):**
1. `apps/user-provider-service/src/services/care-plan.service.ts` after line 477 (inside the approve transaction, after the
   `CARE_PLAN_CLINICIAN_ITEMS_PENDING` block): refuse approval unless the version holds the line, written. Pseudocode:
   `const u = pending.success ? pending.data.find(i => i.item_key === 'general_urgent_care_clinician_line') : undefined;`
   `if (!u || u.clinician_to_complete === true || !(u.instructions ?? '').trim()) throw new ConflictError('The plan must carry the "when to seek urgent care" line written by the lead clinician', 'CARE_PLAN_URGENT_CARE_LINE_REQUIRED');`
   Without it the lead can still delete the placeholder and approve a plan with no such line (today's prescription behaviour). The patch also
   applies to hand-made plans (every patient-facing plan needs the line), so user-provider plan fixtures and e2e (`care-plan.e2e`,
   `care-plan-tasks.e2e`, `check-ins`, `adherence` ...) need the line added.
2. `apps/user-provider-service/src/services/care-plan-task.service.ts:37-60` (`createTasksForVersion`): skip `item_key ===
   'general_urgent_care_clinician_line'` so the safety line is shown to the patient but is not a task to tick.
3. Register the code `CARE_PLAN_URGENT_CARE_LINE_REQUIRED` in the plan route's error docs (`routes/care-plan.routes.ts`).

**G228, Aria (PARTIAL: the code guard is built; Aria's own prompt is in another repo and was not edited).** Aria's prompt is
`bravelabs-agent/ai_engine/agents/aria.py` (line 308 holds the cue rule), outside `longeny-internal`, and the working tree there
already has uncommitted changes by someone else (`aria.py`, `api/routes/onboarding.py`, `onboarding/service.py` ...), so I stopped there.
Built in this repo instead, because the cue must not depend on the model anyway:
- `src/services/onboarding-emergency.ts`: deterministic cue detection (chest pain, self-harm, severe breathlessness, stroke signs, severe
  bleeding, collapse, severe allergic reaction; English and a few Hindi forms) using the domain engine's matcher (negation: "no chest pain",
  "denies suicidal thoughts", "I don't have chest pain"; relatives: "my father had chest pain"). Registry key `aria-emergency`
  (`aria-emergency-1`, kind `agent`, hashed in `test/fixtures/prompt-hashes.json`; the guard test failed until the one
  `UPDATE_PROMPT_HASHES=1` run, which changed only `care-plan-draft` and the new key).
- `onboarding.controller.ts` `step`: after the ownership check, a cue (or an already flagged session) is answered by a fixed generic message
  (contact local emergency services, no number, no diagnosis, no question) as an SSE stream (`emergency` {cue, urgency asap, stop},
  `token`s, `message_done`, never `final_payload`); the agent is not called; the session is flagged (migration
  `0020_onboarding_emergency_flag`: `emergency_flagged_at`, `emergency_cue`, a code only, no patient words). Every later step on that session
  gets the same message, so no further question can be asked. The follow-up chat (`post-onboarding.controller.ts`) has the same check.
- Tests: `test/onboarding-emergency.test.ts` (42, pure) and `test/onboarding-emergency.e2e.ts` (20, real HTTP route, Postgres, auth; the agent is a
  FAKE AGENT the suite starts on `AI_AGENT_URL`, because Aria is a paid Python model that does not run in the local stack).
**Patch for Aria's prompt (other repo, Pushparaj to apply):** in `aria.py` replace the cue rule at line 308 with the text of
`ARIA_EMERGENCY_INSTRUCTION` (`onboarding-emergency.ts`), add a version constant for the agent's prompt and a hash test there, and
make the finalize `urgency_level` enum value `emergency` follow the same cue. The frontend must handle the new `emergency` SSE event and the
Hindi wording needs a native review (G253).

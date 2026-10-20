# AI domain assessment v1 (internal)

Card P-W11-3. Internal only; never migrates to the client repo. Spec: `prep/planning/13-rro-domain-level-framework.md` section 3.2, test plan `prep/testing/week-11-rro-domain-tests.md` section 7. Sits beside the deterministic engine (`domain-engine-v1.md`), which it does not replace.

## The rule the design follows

The model (`bedrock`, configured model `BEDROCK_MODEL_ID_RRO`) performs the **whole** assessment itself from the **raw evidence**: eight domain scores 0-4, a status and a basis per domain, the suggested overall status and the risk flags. It is never shown the engine's output, and nothing it returns is relabelled, corrected or post-processed. The engine stays as (a) the `rules` provider, (b) the fallback when the model cannot deliver, (c) the eval baseline.

## Where it lives (under `apps/ai-content-service/`)

| Piece | Path |
|---|---|
| Provider interface, refusal reasons, diagnostics | `src/services/rro/domain-engine/providers/types.ts` |
| `RulesDomainProvider` (wraps `scoreDomains`) | `.../providers/rules-provider.ts` |
| `BedrockDomainProvider` | `.../providers/bedrock-provider.ts` |
| Selection by `RRO_AI_PROVIDER` (one place) | `.../providers/index.ts` `selectDomainProvider` |
| Prompt, `PROMPT_VERSION = 'domain-assess-1'`, evidence rendering | `.../providers/domain-assessment-prompt.ts` |
| Client document text, verbatim | `.../providers/framework-text.ts` |
| Reply parser and assembly | `.../providers/domain-assessment-parser.ts` |
| Gating diagnostics | `.../providers/domain-assessment-checks.ts` |
| Dispatch, fallback, persistence | `src/services/rro/domain-engine/classify.ts` `classifyAndRecord` |
| Shared validator | `packages/validators/src/rro-domain-classification.ts` (`checkDomainClassification`) |
| Migration `0015_rro_classification_fallback` | adds `fallback_from varchar(20)`, `fallback_reason varchar(200)` (nullable) to `rro_classifications` |
| Usage purpose | `rro_domain_assessment` (`src/services/usage/recorder.ts`) |
| Eval | `eval/run-domain-model-eval.ts`, `eval/domain-model-eval.ts` |
| Tests | `test/domain-assessment.test.ts` (65, pure), `test/domain-engine.e2e.ts` (97, real route, rules), `test/domain-provider-fallback.e2e.ts` (11, real DB + real SDK client, dead endpoint) |

## Prompt design

System prompt, in order: role and "suggestion only" limits; the framework sections quoted from the client document: 1 (governing principle, without the example table, which would anchor the model), 2-4 (stage definitions with the three stage questions, verbatim), 5 (the domain table rendered from the active config's indicator strings, header "Accute Indicators" as in the document), the medication-burden cross-cutting layer sentence plus the config rule marked PROPOSED, 6 (inputs A-D) with the PROPOSED input-to-domain map, 7 (score table from config, then the document's gating sentences verbatim: gating, not average; plus notes that all eight domains are critical and that a score of 4 forces Reverse and review, both PROPOSED), 8 (red-flag list verbatim, "Red Flag -> Clinical Review Required", the nine codes). Then how to assess (insufficient evidence rules, citation rules, excluded evidence, tier meaning), the data-not-instructions section, and the exact JSON shape.

Insufficient evidence: a domain with no relevant evidence is `score: null`, `status: insufficient_data`, empty basis. Never guess. Absence of a symptom report is not evidence of health.

User prompt: the raw evidence, rendered deterministically (sorted by marker code, no clock, no person identifiers): demographics; intake symptoms / conditions / medications (with entry counts, so the layer rule does not depend on the model counting) / notes; functional measurements with units; platform-assessed behaviour signals; confirmed readings with marker code, name, value, unit, benchmark **tier**, primary / secondary mapped domains, measured date and reading id; clinician red flags. Markers whose mapping is `needs_review` (or with no usable tier, or mapped to no domain) are listed under "Excluded", code and reason only, **no value**; a marker with one clean and one pending mapping stays usable and the pending domain is named.

Prompt-injection hygiene: every patient-typed string is JSON-quoted, bounded (4000 chars), placed between `<<<PATIENT_DATA` and `PATIENT_DATA>>>`, and any occurrence of those delimiters inside it is removed. The system prompt says the block is data.

Call: Anthropic Messages on Bedrock `InvokeModel`, temperature 0, `max_tokens` 4096, 90 s abort timeout, same client conventions as the legacy RRO provider (`config/aws.ts` credentials, `AWS_BEDROCK_REGION`). The client is created on first use, so building the provider touches no AWS.

## Output contract and validator

The model returns `domains`, `overall`, `reviewRequired`, `reviewReason`, `redFlags`, `riskFlags`, `layer {applied, raisedDomains}`. The parser adds only facts about the input: `configVersion`, `rulesVersion` (= the prompt version for a model result), medication and comorbidity counts, and `excludedReadings`. The assembled object must pass `checkDomainClassification`, the same validator the engine's output passes (checked over all 92 fixtures in the tests). Rules, all hard failures:

1. All eight domains present, no others; every field present with the right type; red-flag codes in the nine-code list; basis kinds limited to biomarker / keyword / functional / behaviour / layer.
2. `score` null iff `status` is `insufficient_data`; 0-1 optimise, 2 restore, 3 reverse, 4 acute.
3. A scored domain cites at least one scored basis item; an insufficient domain cites none.
4. `overall.state` in {reverse, restore, optimise}, or null only when every domain is insufficient.
5. A red flag requires `reviewRequired` (and `reviewRequired` needs a reason).
6. Every clinician-raised red flag in the input appears in the reply (dropping one is a safety defect).

Extra prose or a code fence around the JSON is tolerated exactly as the legacy RRO parser does (same `parseJsonObject`); nothing inside the object is repaired.

**Diagnostics, never enforced:** `gatingConsistent` (does the model's overall follow `config.gating` applied to the model's own scores and red flags), `gatingExpected`, `gatingViolations`, domains whose score is not the top of their own basis, citations not in the evidence, and scored basis items citing an excluded marker. They go to the logs (gating) and to the eval report; they are not stored with the row and do not change the result. The last two are candidates for hard checks if the paid run shows the model does it.

## Dispatch and fallback

`classifyAndRecord` gathers the evidence once, asks the provider `RRO_AI_PROVIDER` selects (`rules` default), and stores one `rro_classifications` row. Stored `provider`, `model_id`, `prompt_version`, `config_version`, `rules_version` (null for a model row; its prompt version lives in `prompt_version` and in `domain_scores.rulesVersion`). If the model provider returns no usable answer, the **engine's real result** over the same evidence is stored with `provider = 'rules'`, `fallback_from = 'bedrock'`, `fallback_reason = '<code>: <detail>'`, and the response carries `fallbackFrom` and `fallbackReason`. Reason codes:

| Code | When | Usage row |
|---|---|---|
| `model_unreachable` | unreachable, throttled, timed out, denied | status `error`/`timeout`, AWS error name, no tokens, cost null |
| `model_refused` | stop reason `refusal` | status `ok` (the call was billed) |
| `malformed_output` | no text, no JSON object, unparseable, cut off at `max_tokens` | `ok` with the tokens |
| `invalid_output` | parsed but broke the contract or a rule above | `ok` with the tokens |
| `no_evidence` | nothing to assess; **the model is not called** | none |

A call that returned text was billed, so malformed and invalid replies are metered `ok` with real tokens and cost; only calls that did not complete are `error`. This differs from the legacy provider, which has no mock fallback and answers 503: here the spec says the engine is the fallback, so the route returns 200 with the engine result and says so. Nothing is fabricated. The model never moves a stage; the suggestion goes to user-provider as `suggestedBy: 'ai_classifier'` when a model produced it, `rules` otherwise.

## Eval: `bun run eval:domains:model` (from `apps/ai-content-service`)

Runs the 92 fixtures (`test/fixtures/domain-eval`) through the model and reports `compareWithEngine`: overall agreement (target 90%), domain-status agreement overall and per domain, fixtures with no usable answer, gating-inconsistent fixtures, excluded-marker citations, ungrounded citations, and **every** disagreement with fixture id, section, the engine's value, what the framework document pins (when it does), the model's value and the model's own stated basis (or overall reasons). Writes `eval/results/domain-model-<time>.json` (gitignored). Fixtures use placeholder values (`1 u`) with a tier, so the model leans on the tier and the marker name.

Safety, in order:

1. Default is a **dry run**: renders the prompts, prints the token and cost estimate, exits 0. No AWS client, no network.
2. A paid run needs `--spend` **and** `--confirm-estimate=<estimated total USD, 3 decimals>` exactly as printed. Anything else prints the estimate and exits 0.
3. A paid run needs `RRO_AI_PROVIDER=bedrock` and the STS account guard (`assertProjectAwsAccount`, the one ai-content runs at boot) to pass; otherwise exit 1 with nothing sent.
4. A model with no price in `usage/pricing.ts` cannot be confirmed and is refused.
5. `--limit N` and `--ids a,b,c` select fixtures; the estimate follows the selection. Fixtures run one at a time.

After a run it prints actual tokens and cost from the metering recorder (rows are also written to `ai_usage`, purpose `rro_domain_assessment`).

Estimate, all 92 fixtures, configured model `apac.anthropic.claude-3-5-sonnet-20241022-v2:0` at $3 / $15 per million: 356,221 input tokens (about 3,872 per fixture: prompt characters / 4) + 138,000 output tokens (assumed 1,500 per fixture) = **$3.139**, about **$0.034 per fixture**. The input side is about $1.07 and the output side $2.07, so the answer length is the uncertain part: a full eight-domain reply with a basis each may exceed 1,500 tokens. The output cap is 4,096 tokens per call, so the worst case is about $0.073 per fixture (about $6.70 for the run) if every reply hit the cap, which it should not.

## Not testable without a paid call

The model's actual behaviour: agreement with the engine, how often it breaks the contract, how often gating is inconsistent, whether it cites excluded markers, real token counts and latency, whether the configured inference profile accepts this request shape, and the 4,096-token output cap being enough. The route with `RRO_AI_PROVIDER=bedrock` over HTTP is not tested because boot is blocked by the account guard without real access; the fallback path is tested at the service level against a dead endpoint (`test/domain-provider-fallback.e2e.ts`).

## Alignment with the Python classifier

`bravelabs-agent/ai_engine/agents/rro_classifier.py` is a placeholder (`routine` / `review` / `urgent`, fields `category`, `confidence`, `rationale`); it has no stage or domain contract to align to. This module uses the framework's own words (Reverse / Restore / Optimise, the three stage questions, the nine red-flag terms) and the engine's field names. If the AI developer replaces the placeholder taxonomy, the stage wording in `framework-text.ts` is the single reference.

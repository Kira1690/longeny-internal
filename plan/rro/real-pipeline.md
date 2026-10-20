# Real-pipeline acceptance suite (P-W11-6)

Rule: `prep/testing/README.md` "Real pipeline acceptance". A card that touches intake, reports,
OCR, extraction, benchmarks, classification or scoring is accepted only when this suite passes on
the original documents through Textract and Sonnet. Internal only; never migrates to the client repo.

## What it is

`apps/ai-content-service/test/real-pipeline.e2e.ts`, run by `./scripts/run-e2e.sh --real --yes-spend`.
Never part of the default runner.

Per original document (the five Drlogy PDFs in `test/fixtures/real-layouts/`) and per variant:

| Variant | Bytes | Reader |
|---|---|---|
| `pdf` | the original PDF | text layer, local |
| `scan` | JPEG from `pdftoppm -jpeg -r 150 -f 1 -l 1 -singlefile` on the same PDF, made at test time | Textract (`AnalyzeDocument`, TABLES), then parser, then the extraction model for pages the parser cannot read |

Steps, all through real routes with real `/auth/login` tokens (accounts, profile, provider,
care team created by API; zero mock, stub or seed; direct SQL only for `seedRroDomain()` reference
data, read-only verification and cleanup):

1. upload (declare, PUT to the LocalStack presigned URL, complete), wait for the reader
2. extract; assert EVERY reading (marker code, value, unit) equals the gold: a missing, extra,
   duplicate or wrongly mapped reading fails
3. a classification BEFORE confirmation: proposed readings are no evidence (refusal, nothing excluded)
4. the provider (lead on the care team) confirms the readings through `/readings/:id/confirm`
5. benchmarks (`/profiles/:id/benchmarks`, without demographics and with the sex/age printed on the
   report) against the hand-derived tier gold
6. domain classification: provider / modelId / promptVersion / fallback, stored `rro_classifications`
   row field by field, pinned domain scores and overall state, provisional comparison
7. side effects: `documents`, `report_pages`, `ai_usage` (textract pages, extraction and assessment
   model rows with tokens and cost), `phi_access_log`, `rro_classifications`, and user-provider
   `rro_state` / `rro_domain_state` / `rro_transition` unchanged (only the suggestion moves; no
   `ai_classifier` transition)
8. report sections stage (stage 1, below): the lead generates the narrative on the confirmed readings,
   cross-checked against `report_sections`, the PHI audit, guardrails and (real) the model's metering
9. care plan draft stage (stage 2): the lead drafts a care plan from the classification and the sections,
   cross-checked against user-provider (`care_plan_versions`, `care_team_audit`, no tasks, owner blind,
   approval blocked) and the drafts log; 422 where nothing scored
10. negatives: no token 401, other account 404 on report / readings / benchmarks / classification /
   extract / confirm, owner cannot confirm, empty file / HTML / executable refused at declaration,
   corrupt PDF accepted for upload and then failed by the reader (no pages, no readings, extract 409)

Output: per-document tables (readings, tiers, domain pins), skipped checks (named, counted), a
cost summary from the `ai_usage` rows of THIS run, wall time. Exit non-zero on any gold mismatch.

## Modes

`PIPELINE_MODE=real|fake` (required).

| | real | fake |
|---|---|---|
| providers | `RRO_AI_PROVIDER=bedrock`, `REPORT_OCR_PROVIDER=textract` | rules, fake OCR |
| start-up guard | env checked, `AWS_ENDPOINT_URL` unset, `AWS_PROFILE=longeny`, STS `get-caller-identity` must be account 836533914754 (the only STS call, only here) | no AWS env allowed (`AWS_PROFILE` must be unset) |
| scan variant | runs | skipped loudly (fake OCR cannot read a JPEG) |
| Sonnet fields, model metering, Sonnet vs provisional | checked | skipped loudly |
| everything else | yes | yes |

Fake mode proves the plumbing for free:

```
set -a; source .env; set +a
PIPELINE_MODE=fake AUTH_URL=http://localhost:3011 USER_PROVIDER_URL=http://localhost:3012 \
TEST_BASE_URL=http://localhost:3014 bun run apps/ai-content-service/test/real-pipeline.e2e.ts
```

Other switches: `--estimate` (print the estimate, exit), `PIPELINE_ONLY=drlogy-fbs,...`,
`PIPELINE_COST_CEILING_USD` (default 3.00), `PIPELINE_RECORD_PROVISIONAL=1` (fake mode only).

## The runner path

`./scripts/run-e2e.sh --real` is a dry run: prints the red banner and this estimate, exits 0, loads no
AWS credentials, starts nothing. `--real --yes-spend` additionally: refuses unless
`internal-notes/aws/env.sh` exists; starts fresh auth (login limit raised), user-provider and
ai-content on 3001 / 3002 / 3004 (refuses if 3004 is taken: it must be the paid-provider instance);
loads `env.sh` only in the subshells of ai-content and the suite; unsets `AWS_ENDPOINT_URL` and the
LocalStack placeholder keys there; exports `RRO_AI_PROVIDER=bedrock`, `REPORT_OCR_PROVIDER=textract`,
`BEDROCK_MODEL_ID_RRO` and `BEDROCK_MODEL_ID_EXTRACTION` (both
`global.anthropic.claude-sonnet-4-5-20250929-v1:0`), `TEXTRACT_REGION=ap-south-1`,
`AWS_ACCOUNT_ID=836533914754`, `S3_ENDPOINT_URL=http://localhost:4566`; Bedrock uses the repo default
`AWS_BEDROCK_REGION` (ap-south-1, the `global.` profile works there). Runs only this suite, prints the
summary and cost, stops what it started.

Report storage stays on LocalStack: `S3_ENDPOINT_URL` (new, optional, additive) is preferred by the
report S3 client over the shared `AWS_ENDPOINT_URL`, with path-style addressing and the LocalStack
placeholder keys (LocalStack validates signatures against them; the real profile must not sign
there). Unset, nothing changes. No S3 bucket is created or used on AWS; the suite refuses an S3
endpoint that is not localhost and refuses an upload link that is not localhost.

## Cost estimate

Prices from `src/services/usage/pricing.ts` (verified in `infrastructure/ops/pricing-verification.md`:
Textract AnalyzeDocument TABLES $0.015/page, Sonnet 4.5 global profile $3 in / $15 out per million).

```
textract    = 5 scans (+ private-doc-1 pages) x $0.015              = $0.1050 (with private-doc-1, 7 pages)
assessment  = 8 (+1) calls x (3900 in x $3/M + 1500 out x $15/M)     = 9 x $0.0342 = $0.3078
sections    = 12 calls (one per document variant: 2 x 6 docs) x $0.0342  = $0.4104
care plan   = 10 calls (variants with a scored domain; lipid-normal is 422, no call) x $0.0342 = $0.3420
extraction  = up to 7 scan pages x (4000 in x $3/M + 1200 out x $15/M) = 7 x $0.0300 = $0.2100
EXPECTED    = $1.3752
MAXIMUM     = textract + 2 x (12 assessments + 12 sections + 12 drafts + 7 extraction pages) = $2.9874
```

Formula for `scripts/run-e2e.sh` (the dry run prints the suite's own `--estimate`, so the script needs no
edit; it is listed for anyone re-deriving it):

```
per_call   = 3900 x $3/M + 1500 x $15/M = $0.0342        (assessment, sections and draft alike)
sections   = (docs + private) x 2 variants x per_call      (always run once readings are confirmed)
draft      = (docs + private - 1) x 2 x per_call           (lipid-normal: 422 INSUFFICIENT_DATA, no call)
draft_max  = (docs + private) x 2 x per_call
```

The ceiling check (`PIPELINE_COST_CEILING_USD`, default 3.00) sums every `ai_usage` row of the run, with no
purpose filter, before each paid stage (upload, extraction, readings, domain assessment, report sections,
care plan draft) and at the end. The suite also proves the two new purposes are inside that sum (per
purpose: direct SQL total of this run's rows equals the ceiling sum). The 2x maximum sits just under the
ceiling; if a real run is repeated with the 2x token assumption, raise the ceiling on purpose.

Why 8 assessments, not 10: `drlogy-lipid-normal` has no usable benchmark tier (every value is inside the
printed range and the sheet rows are `needs_review` / need a sex), so the model provider declines
(`no_evidence`) without a call and the engine answers. The estimate keeps 10 in the maximum.
The assessment token figures are the previous card's dry-run figure ($0.034 per fixture-sized call);
extraction tokens are a guess for one Textract page (the first real run replaces it). A hard ceiling,
`PIPELINE_COST_CEILING_USD` (default 3.00), is checked from the run's own `ai_usage` rows before every
paid stage and at the end; exceeding it aborts and fails the suite.

## Gold

Two files per document, both hand-written:

- `test/fixtures/gold/<doc>.expected.json` (existing): every printed value, marker code, unit, lab range.
- `test/fixtures/pipeline/<doc>.pipeline.json`:
  - `tiers[]`: per reading, the printed value, lab range, lab verdict, expected tier or `tier: null` with
    the reason, who decides (`lab_printed`), the derivation, and the client sheet rows with their tier
    boundaries and review status. Rule used (`prep/planning/11` section 5): the lab-printed range
    decides low/high; inside it the client sheet decides; a sheet row with overlapping tiers is
    `needs_review` (no tier); a sex-specific row with no sex is `needs_demographics`. HDL carries a
    second expectation for the sex/age printed on the report (female row is `needs_review`).
  - `modelCall`: whether the document has usable evidence for the model at all.
  - `domains.pinned[]` (tier A, fails): domain, allowed scores and statuses as sets, source quote.
    `domains.overall`: allowed states, quote. `domains.any[]` and `openItems` list what the document
    leaves open.
  - `provisional` (tier B, never fails): the deterministic engine's result on the document's real
    confirmed readings, recorded once in fake mode, with `provisional: true`, rules version and config
    version.

| Document | Readings | Tiers | Pinned domains |
|---|---|---|---|
| drlogy-fbs | glucose 245 | high (lab) | metabolic 3 reverse; 7 others insufficient_data; overall reverse |
| drlogy-fpg-abnormal | glucose 315 | high (lab) | metabolic 3 or 4; 7 others insufficient_data; overall reverse |
| drlogy-hba1c | HbA1c 8.9 | high (lab) | metabolic 3 reverse; 7 others insufficient_data; overall reverse |
| drlogy-lipid-normal | 6 lipids, all inside range | all null (5 needs_review, HDL needs_demographics) | cardiovascular null/0/1; 6 others insufficient_data; overall null or optimise |
| drlogy-lipid | 6 lipids | total cholesterol 250 and LDL 190 high (lab); rest as above | cardiovascular 3 reverse; 6 others insufficient_data; overall reverse |

Re-record provisional gold (only when the engine's rules or config version moves, and review the diff):
`PIPELINE_MODE=fake PIPELINE_RECORD_PROVISIONAL=1 ... bun run .../real-pipeline.e2e.ts`.

## Decisions taken while building

- One owner account per document and one profile per document variant: the benchmarks route returns the
  latest value per marker, and declare / extract / complete are rate limited per account.
- A variant whose confirmed readings differ from gold does not run the domain assessment (it would spend
  money on wrong evidence): that is one counted failure ("domain assessment NOT run"), not a skip.
- Gold is never weakened for the scan variant: Textract / parser trouble (G19) shows up as missing or
  unmapped readings and fails until the model fallback or the parser fixes it.
- `drlogy-fpg-abnormal` allows score 4 for metabolic because framework section 8 lists "very abnormal
  glucose" as a red flag without a threshold; the other glucose / HbA1c documents pin exactly 3.
- Fake mode asserts the pdf variant parses with rules and sends nothing to the model; the extraction
  model has no fake (the route always builds the Bedrock one), so any fallback page in fake mode would
  fail loudly instead of being invented.
- `TEXTRACT_REGION=ap-south-1` is what the Textract client reads (not `AWS_REGION`, which stays the S3
  region for LocalStack).
- The corrupt-file case is "accepted at declaration, failed by the reader", because the declaration
  cannot see the bytes; the empty / HTML / executable cases are refused at declaration.

## G47 provisional domain gold

No clinically signed-off gold exists for domain scores and overall status. Tier A pins are limited to what
the framework document directly supports (an HbA1c / fasting glucose in the diabetes range is
Reverse-level; marked dyslipidaemia is Reverse; no evidence is `insufficient_data`; a normal panel is not
worse than 1). Everything else the document leaves open is `any`, and tier B compares Sonnet with the
deterministic engine's own result on the same real readings. That reference is itself ours (PROPOSED
rules, config v1), not a clinician's ruling, so a disagreement in tier B is a question for Vijay and the
clinical lead, not a failure; agreement is not proof of correctness either. A signed-off gold set (per
document: score and status per domain, overall state, red-flag decision) is needed before the domain
numbers of this suite can be quoted as accuracy. Open items already visible: whether 315 mg/dL fasting
glucose is a section 8 "very abnormal glucose" red flag, and whether LDL 190 with otherwise normal
markers sets `review_required`.

## Recording the real OCR pages (`PIPELINE_RECORD_OCR_DIR`, P-W11-5)

Real mode only. When set, after each scan document's reader finishes the suite writes the stored
`report_pages` rows for that document (page number, method, `text`, `tables`, mean confidence, exactly
what the parser sees) to `<dir>/<doc>.ocr-pages.json`. Nothing else in the suite changes. Setting it
in fake mode stops the run (fake OCR is not Textract output).

```
PIPELINE_RECORD_OCR_DIR=/tmp/textract-record ./scripts/run-e2e.sh --real --yes-spend
```

Use: copy the five files into `apps/ai-content-service/test/fixtures/ocr-tables/real/` and add a test
that runs `parsePages` on each recorded page against `test/fixtures/gold`. Those, not the
SYNTHETIC-FROM-REAL-GEOMETRY block lists, are the offline evidence for G19. The files carry the
fictitious-patient vendor template text only.

## Paid-run-only checks (from the Part D stub sweep, 2026-10-20)

These assertions used to run against a hand-written client object that returned a canned model or
Textract answer. A canned answer proves nothing about the real service, so the tests were deleted
(not rewritten). Each can only be verified when a real model or Textract answers, so each belongs in
`real-pipeline.e2e.ts --real`. "Covered?" says whether a stage already asserts it.

| # | Old test (file) | What it asserted | Real-pipeline stage that must cover it | Covered? |
|---|---|---|---|---|
| 1 | `a good reply: assessed, billed, metered...` (domain-assessment.test.ts) | one `rro_domain_assessment` model row: `status ok`, `input_tokens`/`output_tokens` > 0 as reported by the response, `cost_usd` = tokens x price, `prompt_version`, `profile_id`; `tokens` on the result | per-document pipeline, step "metering: exactly one rro_domain_assessment model row" | Yes (real-pipeline.e2e.ts, `usedModel` branch) |
| 2 | same test | the request actually sent: temperature 0, system prompt, user prompt = evidence prompt | pure now: `buildDomainRequestBody` test in domain-assessment.test.ts | n/a (kept as a pure test) |
| 3 | `refusal, truncation, empty and garbage replies... (the call was billed)` (domain-assessment.test.ts) | an unusable model reply is still metered as `status ok` with its tokens | any real run where the model answers unusably (rare); the parse branches are pure tests now | Partly: the metering-on-unusable-reply rule has no real-run witness; the code path is the same `meter(tokens)` call as #1 |
| 4 | `a valid reply is returned and metered under care_plan_draft` (care-plan-draft.test.ts) | model draft returned, one `care_plan_draft` row, `status ok`, `input_tokens` from the response; provenance of a model-written draft (generation `model`, model id, prompt version, tokens on the stored draft) | a care-plan stage after classification: draft with `RRO_AI_PROVIDER=bedrock`, assert the draft row provenance and the usage row | Covered by stage 2 (care plan draft) of real-pipeline.e2e.ts: real mode asserts generation provider bedrock, model id, prompt version, drafts log model_id / prompt_version, no fallback, one `care_plan_draft` usage row (tokens > 0, cost > 0) |
| 5 | `every call is metered under report_sections with the prompt version` (report-sections.test.ts) | model answer metered under `report_sections` with tokens > 0, `document_id`, `profile_id`, `prompt_version`; the written sections satisfy the contract | a report-sections stage per confirmed document with the model writer | Covered by stage 1 (report sections): real mode asserts the model wrote every row (model id, `sections-<date>` prompt version) and one `report_sections` usage row (tokens > 0, cost > 0 = tokens x price, document and profile linked, prompt version equal), plus the guardrail text rules on every section |
| 6 | `one row per call with the tokens the response reported` (usage-metering.test.ts, extraction hook) | one `report_extraction` row per model call, tokens and `cost_usd` from the response, `prompt_version` set | extraction fallback stage (documents the parser cannot read) | Covered by stage 3 (extraction metering): real mode asserts, per fallback page count P, ceil(P/4) `report_extraction` rows, status ok, tokens > 0, cost > 0 = tokens x price, model and prompt version, document and profile linked |
| 7 | `a metering failure does not break the extraction` (usage-metering.test.ts) | with the usage write failing, a real extraction still returns its output and usage | not worth a paid call: the swallow rule is `a failing write is swallowed` (pure recorder test, still in place). Dropped | n/a |
| 8 | `Textract hook: pages sent are counted by outcome` (usage-metering.test.ts), the ok half | one `textract` row, `status ok`, `pages` = pages Textract read, `cost_usd` = pages x $0.015 | scan variant, step "pagesBilled" in the metering block (lines ~1390-1410) | Yes (scan variant asserts billed pages and cost) |
| 9 | `a model reading that traces to the page text is stored with model, version and tokens` (biomarker-extraction.test.ts, V-W11-9 part D) | the model ANSWERING for the pages the parser hands over: the stored `model` reading has `model_id`, `prompt_version` (`extract-...`), `extraction_method model`, `status proposed`; one `report_extraction` `ai_usage` row `status ok`, `input_tokens` > 0, `output_tokens` > 0, `cost_usd` > 0, the same `prompt_version`, `document_id`, `profile_id` | extraction fallback stage: a document whose page the parser hands over (the old-order Drlogy pages, or a scan variant): assert the model rows' provenance columns and the usage row | Covered by stage 3 (extraction metering): model readings carry extraction_method model, model_id, prompt_version equal to the usage rows' (only when a real run sends a page to the model; otherwise a counted skip) |
| 10 | `only the page the parser could not read goes to the model` (biomarker-extraction.test.ts, part D) | with a real model, a mixed report sends only the fallback pages (usage `input_tokens` is for those pages, parser rows keep `extraction_method parser` with null model columns, model rows the model's) | same extraction fallback stage, on a report with both kinds of page | Covered by stage 3 (extraction metering): parser rows carry no model id, the printed `parser N, model M, pagesFallback P` equals the database readings by method, model readings come from at most P distinct pages |
| 11 | (new, P-W13-1: no old test; a model that ANSWERS the outcome-review narrative) | `outcome-narrative-1` answers with valid JSON: the stored row is provider `bedrock`, `model_id` = `BEDROCK_MODEL_ID_RRO`, `prompt_version` `outcome-narrative-1`, no `fallback_*`; one `ai_usage` row purpose `outcome_narrative`, provider `bedrock`, `status ok`, tokens > 0 as reported, `cost_usd` = tokens x price, `profile_id` and `actor_auth_id` set; the narrative passes the validator (no medicine, dose, diagnosis or decision wording; every `change` equals the review's); a rejected reply is captured when `REJECTED_REPLY_DIR` is set | a new narrative stage after classification and the lead's confirmation, or a standalone paid script (see "P-W13-1" below) | NOT covered: no stage in `real-pipeline.e2e.ts` yet. The free suites cover the request body, every reply branch over recorded text, the fallback and the dead-port metering row |

Still unit-tested without any stub: pricing, `classifyFailure` (including the timeout names, which
replaces the old stubbed `a timeout is recorded as one`), the recorder's swallow rule, the failed-call
rows (real SDK clients at a dead local port: extraction, report sections, domain assessment, Textract),
and every parser/validator/reply branch (pure functions over reply text).

Gaps closed (2026-10-20): the care plan draft stage (#4), the report sections stage (#5) and the extraction
metering tightening (#6, #9, #10) are now in `real-pipeline.e2e.ts`. They run in both modes; every assertion that
needs a real model is a counted, loud skip in fake mode (`~ SKIPPED (fake mode)` lines, listed again in the
final "Skipped checks" block). Still unproven until a paid run: #3 (metering of an unusable model reply, no
witness) and the model's actual wording against the guardrails. Rows #1, #2, #7, #8 are unchanged.

### The three stages

1. **Report sections** (per variant, after the domain classification, as the lead provider; the owner reads
   it back). Both modes: 401 / 404 refusals store nothing, the owner reads `[]` before generating; stored rows
   equal the response field by field; `sort_order` 0..n-1; types in `REPORT_SECTION_TYPES` in reading order;
   one leading `summary`; severities in the allowed set; no section for a marker without a live reading;
   owner, stranger and no-token reads; PHI audit rows (provider generate 200, owner list 200, stranger 404);
   `checkText` (no diagnosis, prescribing, stage change) on every title and body. Fake: rules writer
   (`deterministic`, `sections-rules-*`), no `red_flag`, a marker card per live marker, no `ai_usage` row.
   Real only: model id and prompt version on every row, exactly one `report_sections` usage row with tokens > 0
   and cost > 0 linked to the document and profile.
2. **Care plan draft** (per variant, after sections). Both modes: 401 / owner 403 / stranger refused and
   storing nothing; 201 and `care_plan_versions` row equal to the response, status draft, items field by field,
   `generation` jsonb equal, sourceIds = [classification id, ...section ids] and sections only of confirmed or
   report-wide content; `care_plan_drafts_log` and `care_team_audit` rows; PHI audit; no `care_plan_task` rows;
   owner sees no draft (list empty, plan 404); lead sees it; one prescription placeholder byte for byte; approval
   409 `CARE_PLAN_CLINICIAN_ITEMS_PENDING`; validator, medication/dose, claim and guardrail checks on every item,
   title and summary. Where no domain scored (`drlogy-lipid-normal`) the expected answer is 422
   `INSUFFICIENT_DATA` with nothing stored or spent. Fake: rules provider, model null, `care-plan-rules-1`, no
   usage row. Real only: provider bedrock, model id, `care-plan-draft-*` in the response, `generation` and the
   drafts log; no fallback (a fallback FAILS and names `fallbackReason`); exactly one `care_plan_draft` usage row
   with tokens > 0 and cost > 0.
3. **Extraction metering** (per variant, right after extract). Both modes: `pagesFallback` recorded as a count
   and parsed + fallback = stored pages (never asserted to be 0 on a scan); the printed `parser N, model M` equals
   the database readings by `extraction_method`; parser readings carry no model id; with no fallback page there
   is no model reading and no usage row. Real only (when `pagesFallback` P > 0): ceil(P/4) `report_extraction`
   rows, model rows, status ok, tokens > 0, cost > 0 = tokens x price, expected model, prompt version, linked to
   document and profile; model readings carry the model id and the same prompt version, from at most P pages.

## private-doc-1 (the owner's own report)

The sixth document of `test/real-pipeline.e2e.ts`. It is a real lab report the owner supplied for testing, in a
layout that is not the Drlogy template (different PDF producer, method names printed in parentheses after the test
name, Indian digit grouping in ranges, one-sided ranges, composite names). It exists to exercise the parser and
mapping weaknesses behind G19 and G32 on a report nobody tuned the code for.

**Privacy rules.** The committed suite contains no name, identifier, value or file name from the report; it calls the
document `private-doc-1` everywhere (code, comments, logs, test names). Only counts and marker names are printed;
values appear solely inside an assertion-failure message. No derivative (extracted text, OCR pages, parser output,
results) is written outside `apps/ai-content-service/test/fixtures/private/`, which is gitignored.

**How it is discovered.** At start-up the suite globs `test/fixtures/private/`: the first `*.pdf` in sorted order is
private-doc-1; its gold is the sibling `<stem>.gold.md` (readings are parsed from the markdown tables at run time:
printed name, value, unit, printed range; plus the pinned liver and overall expectations stated there); the page scans
are `<stem>-N.jpg`. The committed suite holds only the parser for that table format and expectations that are generic.

**What is asserted.** Per reading: value and unit exact with the printed name kept (method text never in the name,
composite names not split), printed range kept as numeric bounds, mapped to a dictionary marker or unmapped with the
printed name kept, and no invented reading. Tiers are asserted only where the gold states them. Domains: liver
pinned score 3 / reverse with a basis citing at least two of ALT, AST, GGT; overall reverse; every other domain
insufficient_data from this document alone. Red flag / `reviewRequired` is recorded, never failed. These checks fail
honestly and are counted apart: the run prints an isolated `private-doc-1` block and the line
`private-doc-1: N/M exact, K mapped`. The totals and the exit status include them. It has its own rows in the
readings, tiers and domains tables.

**Scan variant.** One upload cannot carry several JPEGs, so the page JPEGs are assembled at test time (pdf-lib) into one
image-only PDF and uploaded as a normal PDF: each page then goes through the reader's per-page Textract path. In fake
mode the scan variant is skipped loudly (the fake OCR cannot read a page); in real mode it runs and the cost estimate
includes the extra pages.

**Skip behaviour.** If the folder, the PDF or its gold is absent (CI, other machines) the document is skipped with a
counted, loud `private-doc-1 absent`, never a failure. `PIPELINE_ONLY=private-doc-1` runs it alone.

## Rejected model replies (`REJECTED_REPLY_DIR`, P-W11-9)

The first real run showed two model-quality failures but the raw replies were not kept, so the cause was a guess. A
diagnostic now keeps them, **only when the environment variable `REJECTED_REPLY_DIR` is set** (off by default, never
logged: a reply can hold health information).

- Writes one JSON object per line to `<dir>/rejected-replies.jsonl`: `{at, purpose, reason, reply}`.
- Records: care-plan draft replies that are malformed, cut off (`max_tokens`) or fail the validator
  (`purpose: care_plan_draft`); report-sections replies with no JSON or that fail the `sections-v1` contract
  (`purpose: report_sections`, the writer checks the contract only to record; the service still decides and still
  answers 502). Behaviour is unchanged; a write failure is swallowed. Domain-assessment refusals are NOT covered
  (a different provider and path; add if the first two do not explain the run).
- Code: `src/services/rejected-replies.ts`; tests `test/rejected-replies.test.ts`.
- Where: the real run must set it to `apps/ai-content-service/test/fixtures/private/rejected-replies` (gitignored via
  `apps/*/test/fixtures/private/`). Never point it inside a committed path. Delete the folder after reading.
  The run script does not set it yet: `REJECTED_REPLY_DIR=$PWD/apps/ai-content-service/test/fixtures/private/rejected-replies ./scripts/run-e2e.sh --real --yes-spend`.

### Static analysis of the two rejections (no replies available; P-W11-9)

**Draft: "item N: diagnosis, cure or medicine-instruction wording".** That message comes from
`validateDraftItems` in `care-plan-draft/validator.ts` (NOT `rro/guardrails.ts`, which neither path calls). It tests
`item_key` (underscores as spaces) + `label` + `instructions` against `CLAIM_PATTERNS` (after the medication/dose check
passed, so no drug name from `DRUG_NAMES` and no dose pattern was present):

1. `\byou\s+(have|are diagnosed|are suffering|suffer)\b`
2. `\bdiagnos(is|ed|e|es|ing)\b`
3. `\b(cure|cures|cured|curing|guarantee[sd]?)\b`
4. `\b(stop|skip|reduce|increase|change)\s+(taking\s+)?(your\s+)?(medic\w*|tablets?|pills?|insulin)\b`
5. `\binstead\s+of\s+(your\s+)?(medic\w*|tablets?|pills?|insulin)\b`
6. `\bconfirmed\s+(diagnosis|case)\b`

There is no negation or safe-context handling: a *warning* is rejected exactly like a *claim*. Whole reply is rejected
(nothing repaired); `title`/`summary` use the same patterns (message would then be "title or summary breaks the wording
rules", so the failing text was in an item). The prompt (rules 5 and 6) tells the model to say "never start, stop, skip
or change any medicine" and "never diagnose", which primes it to write the very words the validator forbids.

Three likely culprits for HbA1c items (checked against the live regexes: all three are rejected):

1. **"if you have ..." safety/monitoring wording** (pattern 1): "Tell your care team if you have dizziness or chest
   pain", "if you have symptoms of low blood sugar". Prompt rule 8 asks every training item for a safety line, and
   models phrase it conditionally. The template line "Stop and tell your care team if you feel unwell." passes; "you
   have" does not. Item 7 / 6 (late in the list) fits a training or monitoring item carrying a safety line.
2. **"Do not stop/change your medication/medicines" caution** (pattern 4): a monitoring item for HbA1c in someone on
   treatment is naturally "Keep taking your usual medicines; do not change your medication without asking your
   clinician" ("change your medication" matches; "your medicines" matches). `medic\w*` also matches "medical"
   ("reduce medical ..."), and the pattern is about verbs, not intent.
3. **"diagnos-" in a disclaimer** (pattern 2): "This is not a diagnosis", "self-diagnose", "your doctor will diagnose".
   Prompt rule 6 puts "diagnose" in the model's context. (Also "guarantee": "no guarantee of results".)

Words you listed that do NOT trip the claim check: "diabetes", "prediabetes", "treat", "treatment", "dose" alone is a
*medication-content* rule (message "medication name or dose", a different message from the one seen), as are
"tablet", "insulin", "metformin", "prescribe". Only the six patterns above produce the seen message. If the model had
named insulin or metformin the message would have been "medication name or dose", so those are ruled out for items 7/6.

**Sections: "Narrative did not match the contract".** `report-sections.service.ts` runs
`reportSectionsOutputSchema.safeParse(raw)`; JSON that is not found would have given a different 502 text. It fails when:
`contract` is not exactly `"sections-v1"`; `sections` is empty or over 60; `type` not in `REPORT_SECTION_TYPES`;
`severity` not `info|attention|critical|null` (e.g. "normal", "low", "high", "none", "warning"); `title` over 160 or
`body` over 2000 chars or empty; a `flag`/`red_flag` with null/missing severity; a `marker_card` with null
`markerCode`; `markerCode` not matching `^[a-z][a-z0-9_]*$` (e.g. "LDL", "ldl-c", a printed name); more than one
`summary`. (A marker code not in the report is a separate 502 text: "named a marker not in the report".)
Likely for lipid-normal: (1) `severity: "normal"` / `"none"` / `"low"` on marker cards of an all-optimal report, because
the prompt says "or null" only in passing and every example is `attention`; (2) a `red_flag` or `flag` written for
"nothing to flag" with no severity (the prompt says "If nothing qualifies, write none", which a model can read as
a section with `type: red_flag` and body "none"); (3) a `marker_card` with `markerCode: null` for an unmapped
lipid ratio (the input has `markerCode: null` rows, and the instruction says "one per recognised marker"). Needs the
reply to confirm; the new diagnostic records the first 5 zod issues in `reason`.

### Proposals for the reviewer (NOT implemented; guardrails unchanged)

Decision needed from the reviewer; each is independent.

1. **Prompt wording, draft (new version `care-plan-draft-2`).** Replace rules 5/6 with positive instructions that avoid
   the trigger words: "Write only habits and checks. Do not use the words diagnose, diagnosis, cure, guarantee or
   any medicine name. Do not write 'you have'. For safety, use this exact sentence and no other variant: 'Stop and tell
   your care team if you feel unwell.' For monitoring items do not mention medicines at all; the clinician covers
   them." Rule 8 then gives the exact line instead of "a short safety line such as". Add one valid example item.
2. **Prompt wording, sections (`sections-2026-10-20.1`).** State the enums explicitly next to the shape: severity is
   exactly one of info|attention|critical|null ("use null for an ordinary in-range value, never 'normal' or 'none'");
   "if nothing needs attention, omit red_flag and flag sections entirely: never write one saying 'none'"; "marker_card
   only for a markerCode that appears in the input, otherwise use a summary or suggestion section".
3. **Retry once, with the rejection fed back.** On a rejected draft or sections reply, call the model once more with
   the original prompt plus a short user turn naming the rule broken (the validator `detail`, never the reply text:
   "Your item 7 broke the wording rule 'diagnosis, cure or medicine instruction'; rewrite it without those words"),
   then validate again; second failure keeps today's behaviour (draft: rules fallback; sections: 502). Cost: at most 2x
   per document on failure only; both attempts metered (`recordModelUsage`) and both rejections recorded by the
   diagnostic; the attempt count goes in `fallback_reason`. Nothing is repaired in code. Needs a decision on the extra
   spend and on adding the attempt count to the log row.
4. **Do not loosen the validator** until the real replies are read. If culprit 1 or 2 is confirmed, the honest options are
   (a) prompt only, (b) allow a *negated safety context* ("do not", "ask your clinician before") for pattern 4 only,
   reviewer-owned as in `guardrails.ts`' `SAFE_CONTEXT_RE`. Pattern 1 ("you have") should stay strict for the claim
   case and be handled by the exact-sentence prompt.

## Domain assessment: prompt v2 and the one retry (P-W11-3b, 2026-10-20)

**Why.** The first paid eval (92 fixtures, Sonnet 4.5, `domain-assess-1`) answered 88 calls at
96.3% domain-status agreement, but 10 fixtures got no usable answer: the model returned
`overall.state: null` while it had scored domains, and the shared validator rejected it
(`overall state may be null only when every domain is insufficient_data`). Affected:
ind-gap-inconsistent-habits, redflag-major_deterioration,
redflag-significant_medication_complication, redflag-neg-no-gi-bleeding,
redflag-neg-denies-suicidal, redflag-neg-family-stroke, redflag-neg-stroke-ruled-out,
redflag-neg-notes-weight-stable, needs-review-does-not-lift-overall,
layer-does-not-lower-or-touch-optimal. A further fixture, ind-gap-thyroid, was answered
"overall reverse" with nothing scored (a diagnostic, not a rejection).

**Prompt `domain-assess-2`** (the validator is unchanged; no rule loosened, guardrail text untouched):
- Rule 6 now states the gating order (critical domain at 3, any 4 with review, or a red flag => reverse; else any 2 => restore; else optimise) and the null rule: null ONLY when every domain is insufficient_data and there is no red flag; any scored domain forces reverse/restore/optimise; and the converse (no overall state when nothing is scored).
- New rule 8, negation and history: "denies suicidal thoughts", "no GI bleeding", "family history of stroke", "stroke ruled out", "weight stable" are not red flags; the domain is scored from the remaining evidence or left insufficient_data, and overall follows the scored domains.
- Every earlier rule kept. The version is bumped in the provider (request, ai_usage row, `promptVersion`), the parser (`rulesVersion` of a model result), tests, the route example and `docs/10-intake-reports-and-rro-ai.md`.

**Retry design** (`providers/domain-assessment-retry.ts`, pure):
- `decideRetry(outcome)`: retry only when the first attempt was refused as `invalid_output` AND its detail holds the validator's overall-null sentence. Not retried: model_refused, max_tokens cut-off, empty or malformed JSON, any other validator rule (red flag without review, dropped clinician red flag, unknown enum), unreachable/timeouts, no_evidence, and a valid answer. "Overall reverse with nothing scored" is accepted today (diagnostic only) and stays so.
- `buildRetryMessage(violation)`: the second call is the same request, with the follow-up as a second text block of the same user turn. It quotes the validator's sentence and restates the null rule. It never contains the first reply or any evidence beyond the first prompt; no assistant turn is sent back.
- `BedrockDomainProvider.assess`: attempt 1; if `decideRetry` says so, attempt 2; the second answer is used only if it validates; otherwise the refusal (today's behaviour) goes to the caller and the route falls back to the rules engine. Bounded to one retry, no loop (`MAX_ATTEMPTS = 2`).
- Metering: each call is its own `ai_usage` row (the existing recorder). The result carries `attempts` (1 or 2) on both the answer and the refusal; `tokens` on an answer is the sum of both calls.
- Persistence: `rro_classifications` has no column for it and `domain_scores` is a strict `DomainClassification`, so `attempts` is NOT stored on the row today (no migration was added). Two `ai_usage` rows for one request are the stored trace. If the reviewer wants it on the row, it needs a column; `classifyAndRecord` already receives the returned `attempts`.
- Eval: the report has an `attempts` column per fixture and a `retried` count; progress lines print `attempts=`. Static count over the stored first-run result: all 10 affected fixtures match the retry rule (`retryEligible`); the 3 `no_evidence` refusals do not (model not called).

**Paid-run-only (add to the paid-run list above):** the end-to-end retry with a real model.
Needs a real answer with overall null to occur: the second eval run (`--spend`, 92 fixtures,
`domain-assess-2`) measures it: how many fixtures retried, how many second answers validated,
the ai_usage rows per retried fixture (two, same `prompt_version`, the second with the larger
input), and whether prompt v2 alone removed the failures (then `retried` is 0). Free tests
cover the decision, the follow-up message and the request body on hand-written replies
(`test/domain-assessment-retry.test.ts`) and the dead-port client (`attempts: 1`, one error row).

## Prompt versions and the free CI evals (P-W12-1, 2026-10-21)

**Registry.** `apps/ai-content-service/src/services/prompt-versions.ts` lists every prompt version in use. Each constant stays next to its prompt text; the registry imports them: `domain-assess-2`, `extract-2026-10-07.1`, `sections-2026-10-07.1`, `care-plan-draft-2`, `rro-2026-08-27.1` (classifier + summary), plus the rules labels `sections-rules-1`, `care-plan-rules-1`, `rules-1` (no prompt, not hashed).

**Rule: a prompt text never changes without a version bump.** `test/prompt-versions.test.ts` renders each model prompt (system prompts, each user-prompt builder over a fixed input, the domain retry follow-up), hashes it and compares with the committed `test/fixtures/prompt-hashes.json` (version + sha256). It also asserts the providers and writers report exactly the registered versions.

**Update procedure** when you change a prompt on purpose:
1. Edit the prompt text and bump its version constant in the owning file (the registry follows).
2. `set -a; source .env; set +a; UPDATE_PROMPT_HASHES=1 bun test apps/ai-content-service/test/prompt-versions.test.ts`
3. Commit the new `prompt-hashes.json` with the prompt change. A text change with the old version fails the test with "Bump the version constant".
Not covered: the dictionary-dependent part of the extraction system prompt (the marker code list) and the domain system prompt's config-derived lines beyond config v1; a config change shows up through the domain hash only for v1.

**CI.** `.github/workflows/ci.yml` job `ai-evals` (after lint/typecheck, no AWS, placeholder env from `scripts/ci-env.sh`, one Postgres container migrated for ai-content): `bun run eval` (19 checks), `test/domain-eval.test.ts`, and `bun test test/*.test.ts` for ai-content.

**Paid scripts refuse in CI.** `src/config/paid-run-guard.ts` (`paidRunRefusal`): when `CI` or `GITHUB_ACTIONS` is true the run is refused unless `ALLOW_PAID_RUN_IN_CI=1`. Applied to `eval --model --spend`, `eval:domains:model --spend`, `gold:eval --with-model`, `run-classifier-eval.ts bedrock`, `test/real-pipeline.e2e.ts` in `PIPELINE_MODE=real`, and `scripts/run-e2e.sh --real`. Dry runs (estimates) are not guarded. Tested in `test/paid-run-guard.test.ts`.

## P-W12-2 Section 7 end to end: the `--real` backlog (PENDING, 2026-10-20)

**Status: pending.** `apps/ai-content-service/test/section7-flow.e2e.ts` is built and green in FAKE mode (rules
providers, fake OCR, no AWS). The paid counterpart has **not been run**; nothing below is proven until a
`--real --yes-spend` run says so.

**Overlap, by design.** `real-pipeline.e2e.ts` already runs report sections (stage 1), the care plan draft
(stage 2) and the domain classification with a real model, per Drlogy document, and asserts model provenance and
metering there (see "The three stages"). Do NOT duplicate those paid calls in the section 7 suite. The section 7
suite owns what the pipeline does not do: the owner/lead visibility split, the approval, the task
materialisation, the stage walk, and the red flag gate (raise, block, step back, clear, approve), in one chain
on one profile.

What a paid run would additionally assert for P-W12-2 (none of it can be asserted with the rules providers):

1. **Model draft provenance carried through approval.** With `RRO_AI_PROVIDER=bedrock` the draft's `generation`
   jsonb is provider `bedrock`, `model` = `BEDROCK_MODEL_ID_RRO`, `promptVersion` `care-plan-draft-*`, no
   `fallbackFrom`; the lead's edit of the placeholder and the approval keep that `generation` byte for byte, and
   the owner still never receives it. (Fake mode proves the same carry-through for the rules provenance.)
2. **Metering for the stages of the chain** (`ai_usage`, linked to the profile and the document): one
   `report_sections` row and one `care_plan_draft` row per generation, tokens > 0, cost > 0 = tokens x price; the
   v2 draft adds a second `care_plan_draft` row; the placeholder edit, the approval, the stage confirms and the
   red flag calls add none. Fake mode asserts the converse: no row of those purposes, nothing billed.
3. **The red flag gate with a model draft:** approving a model-written v2 under an open flag is 409
   `CLINICAL_REVIEW_REQUIRED` exactly as for a rules draft, and the model-written draft is still refused
   `CARE_PLAN_CLINICIAN_ITEMS_PENDING` until the placeholder is replaced (the model never writes a prescription).
4. **A real classifier flag:** `drlogy-fpg-abnormal` (315 mg/dL, domain pin allows acute 4) with the model could
   raise a `classifier` flag (source `classifier`, `classification_id` set) with no clinician call; the same
   block/step-back/clear sequence must then hold. Rules never raise it for the HbA1c document used here.
5. **Wording gate on model text** (claims, diagnosis, dose) on every v2 item after the lead's edit, as in stage 2.

Cost: no new paid call is needed if these ride on the existing `real-pipeline.e2e.ts` stages (items 1, 2, 5);
items 3 and 4 add one extra Sonnet draft call each (about the price of one draft in the estimate table). Not
scheduled; add to the next paid acceptance run.

## P-W13-1 Outcome-review narrative: the `--real` backlog (PENDING, 2026-10-20)

**Status: pending.** `apps/ai-content-service/test/outcome-narrative.e2e.ts` is green with the RULES writer and the
model that cannot be reached (real SDK client, dead local port, in-process). A model that answers has **not** been run;
nothing below is proven until a `--real --yes-spend` run says so. Row 11 of the paid-run table above is the same item.

**Why no stage was added to `real-pipeline.e2e.ts`.** It is not trivial: the narrative needs a profile with a lead on
its care team, a lead-confirmed baseline per domain, a plan and check-ins (the outcome review reads all of them from
user-provider), none of which that suite builds. The cheapest honest shape is a small paid script (or a stage that
follows stage 2 for one document: confirm the classification as lead, then `POST /profiles/{id}/outcome-review/narrative`).
Not scheduled; add to the next paid acceptance run.

What a paid run (`RRO_AI_PROVIDER=bedrock`, prompt `outcome-narrative-1`, about one Sonnet call of roughly 1k input and
under 1k output tokens; far below the draft) must assert:

1. **Provenance:** the response and the `outcome_narratives_log` row say provider `bedrock`, model id = `BEDROCK_MODEL_ID_RRO`,
   prompt `outcome-narrative-1`, no `fallbackFrom`.
2. **Metering:** exactly one `ai_usage` row, purpose `outcome_narrative`, provider `bedrock`, kind `model`, `status ok`,
   tokens > 0 from the response, `cost_usd` = tokens x price, `profile_id` and `actor_auth_id` set.
3. **The contract holds for real text:** `outcome-narrative-v1`, a note only for reviewed domains, every note's `change`
   equals the review's `trend_vs_baseline` (the model must not report an improvement the figures do not show), caps respected.
4. **Wording gate on model text:** no medicine or dose, no diagnosis, no sentence that states a decision (stage, plan,
   team, discharge). Rejections show in `REJECTED_REPLY_DIR` (set it to `test/fixtures/private/rejected-replies`); count
   how often the model is rejected and falls back: that rate is the real measure of prompt `outcome-narrative-1`.
5. **No private text:** the intake text and the clinician's decision notes are not in the narrative (they are never sent).
6. **Metering of an unusable reply:** a rejected reply is still billed (`status ok`, tokens), exactly like #3 above.


## Draft item keys carry the domain prefix (G104 / G112, prompt `care-plan-draft-2`)

The health map assigns a care-plan line to a domain when its `item_key` starts with `<domain>_`. Prompt version
`care-plan-draft-1` -> `care-plan-draft-2` makes the model write keys that way: `<domain>_<short_slug>`, domain one of
the eight keys, or `general_<slug>` for a line that serves no domain. The validator (shared by the rules drafter and the
model) refuses any other key shape with a reason; the hash snapshot was refreshed with `UPDATE_PROMPT_HASHES=1`.
The wording proposals above (rules 5/6, safety sentence) are still NOT applied; `care-plan-draft-2` only adds the key rule.

**Paid-run-only (add to the paid-run list above):** a model draft with prompt `care-plan-draft-2` produces prefixed keys.
Measure at the next paid run: the share of model drafts accepted vs rejected for key shape (look for "item_key must
start with a domain" in `REJECTED_REPLY_DIR`), and that every accepted key's prefix matches the domain the line serves.
Not provable with the rules providers.

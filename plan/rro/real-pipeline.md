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
8. negatives: no token 401, other account 404 on report / readings / benchmarks / classification /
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
textract    = 5 scans x $0.015                                   = $0.0750
assessment  = 8 calls x (3900 in x $3/M + 1500 out x $15/M)      = 8 x $0.0342 = $0.2736
extraction  = up to 5 scan pages x (4000 in x $3/M + 1200 out x $15/M) = 5 x $0.0300 = $0.1500
EXPECTED    = $0.4986
MAXIMUM     = textract + 2 x (10 assessments + 5 extraction pages)  = $1.0590
```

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

# Week 9 — Benchmark Week

Supersedes `week-09-care-plans-checkins.md` (the XLS-literal week: unbuildable, no care-team
table, 50h vs a 35h cap). Decided 2026-09-22 after Bedrock was proven to work; reshaped
2026-10-01 after the client sent the biomarker reference sheet and sample report template.

## What this week is, and is not

Week 8 shipped **the report as a document**: upload, right account and profile, RRO stage at
upload, text layer / Textract OCR, audit. Nothing in it understands a number.

Week 9 makes the report **mean something**: lab values pulled out of the report, normalised,
and benchmarked against the client's reference tiers. Every value traces to a page and a
snippet; nothing is a fact until a clinician confirms it.

Not this week: the three-role workbench, AI summary screen, care plans, check-ins, coach
(09-26 meeting: narrow to metabolic / pre-diabetes first). Those need benchmarks to exist.

## Client inputs received (2026-09-26 / 10-01)

| Input | Use |
|---|---|
| `biomarkerreferences.csv` — 170 rows, 21 panels, 5-tier ranges | Benchmark reference table; curated fallback |
| `Sample_Reeport.xlsx` — 23 panel groups, 158 marker names, no values | Extraction output shape + dictionary aliases |
| Meeting 2026-09-26 | Pilot scope = metabolic / pre-diabetes; "create the database, then benchmark against it" |

### Known defects in the reference sheet (handled at import, flagged for clinical confirmation)

- Range dashes corrupted in the export (`1�5`) — re-parsed, row rejected if it cannot be parsed.
- Overlapping / gapped tiers: total cholesterol (Sub-Optimal 150–170 vs Optimal 160–200),
  homocysteine (two tiers both 5–8), Apo A1 female (120–130 then >150), HDL ratio, others.
  The importer **reports** each; it never silently fixes one. A row with an unresolved overlap
  loads as `needs_review` and benchmarks as "no tier" until a clinician resolves it.
- Only 22/170 rows carry a laboratory reference; 12 sex-specific, 4 age-specific, 2 time-context.
  Everything else is one range for everyone.
- Visceral fat, lean mass (two of the meeting's three targets) are not lab markers and not in
  the sheet. Out of scope; raised with the client.
- Sample report panel names differ from the sheet's (e.g. "Steroid Women Panel" vs
  "Steroid Hormone"); the dictionary reconciles them, unmatched names return `unmapped`.

## Order (dependency, not calendar)

```
V-W9-1 schema ─► V-W9-2 dictionary + sheet import ─► V-W9-3 engine ─► V-W9-5 API ─► V-W9-6 suite
        └──────────────► V-W9-4 extraction job ◄── P-W9-1 contract ◄── P-W9-2 gold set ─► P-W9-3 prompt
M-W9-1 Bedrock  ─────────────────────────────────────────────────────┘      P-W9-4 narrative (after V-W9-3)
M-W9-2 observability (parallel)                                              M-W9-3 deploy (last)
```

| Day | Vishal | Pushparaj | Milan |
|---|---|---|---|
| 1 | V-W9-1 schema; start V-W9-2 | P-W9-1 contract; start P-W9-2 gold set | M-W9-1 Bedrock enablement |
| 2 | V-W9-2 dictionary + sheet import | P-W9-2 gold set + harness | M-W9-2 metering |
| 3 | V-W9-3 engine (+ Vijay 1h) | P-W9-2 finish (+ Vijay 1h); P-W9-3 start | M-W9-2 finish |
| 4 | V-W9-4 extraction job + HMAC | P-W9-3 prompt iterate (+ Vijay 2h) | idle buffer / server prep |
| 5 | V-W9-5 API; V-W9-6 suite (+ Vijay 1h) | P-W9-3 finish; P-W9-4 narrative | — |
| 6 | fixes, full gate | P-W9-4 finish | M-W9-3 deploy + verify |

Loads: Vishal 35h, Pushparaj 35h, Milan 13h, Vijay 5h embedded in review cards.

## Rules that hold the whole week

- **Sonnet only**, Bedrock `global.anthropic.claude-sonnet-4-5-20250929-v1:0`, via the EC2
  instance role (no explicit keys). `apac.` profiles still fail on client billing; residency
  of real PHI is an open client decision. Test data only until resolved.
- Lab-printed range on the report wins over the curated sheet; the result records which decided.
- Output is a **tier** (Low / Sub-Optimal / Optimal / Above Optimal / High) + distance to Optimal.
  A critical flag is separate and needs Vijay-signed thresholds.
- A benchmark **never** moves a patient between RRO stages (tested).
- Extracted reading is `proposed` until a clinician confirms; no reading without profile_id + source document.
- 404 never 403; PHI audit row on every read including refusals; `/internal` routes HMAC-signed.
- Wrong unit conversion = clinical error, covered by round-trip property tests.
- Restore from tag `parked/week8-readings-benchmarks-scores` (24 engine tests, extraction scoring), re-pointed; do not rebuild.

## Exit criteria

1. A real report (PDF text + a scanned one) produces proposed readings with page + snippet.
2. Each reading carries tier, distance to Optimal, deciding source.
3. Gold-set scores recorded: value accuracy, unit accuracy, tier agreement, false-transition rate.
4. Cross-tenant suite green; no-auto-transition test green; typecheck + lint clean.
5. Metering shows tokens and cost per call from the model account verified as 836533914754.
6. Same suite passes on dev server after BraveLabs push.

## Gates (per CLAUDE.md)

longeny-internal: typecheck, lint, tests, boot + health → copy **card scope only** to
BraveLabs (no plan/, eval/, tests-internal, no AI/Anthropic wording) → typecheck + lint there →
push → deploy → run live verification on server. Reference sheet data seeds via migration/seed
script; the raw CSV and sample xlsx stay internal.

## Open (needs client)

Pilot marker list confirm (Diabetes panel + related), critical thresholds, accuracy bar,
resolution of the overlapping tiers, `apac.` billing / residency, whether the coach is in v1.

## Update 2026-10-01 — extraction is parser-first, Sonnet is the fallback

Decided by Vishal: a deterministic parser reads the report; only when it cannot does Sonnet
extract (failed pages only). Both paths share one contract and the same checks (snippet in page
text, value in snippet). Each reading records `extraction_method`. Full spec, API draft, open
decisions D1–D10 and card re-sizing: `prep/planning/11-week9-benchmark-and-extraction.md`;
tests: `prep/testing/week-09-benchmark-tests.md`. API and card re-sizing await sign-off.

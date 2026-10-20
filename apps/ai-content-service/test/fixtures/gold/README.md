# Gold set

What is actually printed on each report, written down by hand, so the parser and
the model fallback can be scored against it. All pages come from five public
sample reports (fictitious patient); there is no patient data here.

Run it: `bun run gold:eval` (parser only), `bun run gold:eval -- --with-model`
(parser, plus the model on pages the parser hands over), add `--force-model` to
send every page to the model. Writes `last-run.json` (parser only) or
`last-run.model.json` (model ran). `bun test test/gold-eval.test.ts` holds the
parser-only floors.

## Files

- `<name>.expected.json` — one per report. `values[]` lists every printed
  result: `markerCode`, `printedName`, `rawValue`, `value`, `unit`, `labRange`
  (`text`, `low`, `high`, or null when none is printed) and `expectedTier`.
- `<name>.expected.json` with `kind: "real"` reads the PDF in `../real-layouts`.
  `kind: "slice"` reads `slices/<name>.pages.json` (page text) and says which
  report it came from in `derivedFrom`.
- `build-slices.ts` regenerates every slice and its expected file from the five
  real ones (`bun run test/fixtures/gold/build-slices.ts`); the output is
  deterministic.

## Expected tier

`expectedTier` is the lab's own verdict from the printed range: `low` (value
below the range), `high` (above), `inside`, or `null` when the report prints no
range. It is worked out from the printed numbers, not from the parser. The
client's finer tiers need the reference sheet from the database and are not part
of this set. Scoring runs the benchmark engine with no sheet and maps "inside a
usable printed range, no sheet row" to `inside`.

## The five real reports (15 values)

| Report | Values | Notes |
|---|---|---|
| drlogy-fbs | 1 | fasting glucose 245, flag word between result and range |
| drlogy-fpg-abnormal | 1 | fasting glucose 315, interpretation grid under the table |
| drlogy-hba1c | 1 | HbA1c 8.90 %, name and result in one cell, goal/grid lines below |
| drlogy-lipid-normal | 6 | lipid panel, all inside range |
| drlogy-lipid | 6 | lipid panel; Triglycerides and HDL results drawn on another line from the name |

## Parser-hard slices (each built from all five reports, 15 slices)

Every slice changes the text of the real page in one way and keeps what a correct
reader must still return. Expected files for slices are produced by the same
script, so they cannot drift from the page text.

1. **`--no-range`** — the printed range column is removed: the `Reference Value`
   header cell and each row's range text (`70.00 - 100.00`, `< 5.70`, `> 40.00`,
   ...) are deleted, nothing else moves. The interpretation grids further down the
   page stay (they are not ranges for a row). Expected: same values and units,
   `labRange: null`, `expectedTier: null`. A reader that returns a range, or a
   tier, here has made it up.
2. **`--merged-value-unit`** — the `Unit` header cell is removed and each row's
   unit is moved onto its result as one token (`245.00mg/dL`, `8.90%`). For
   results drawn on a separate line, the unit joins that line's value. Expected:
   same values, units and tiers; the reader must split the token.
3. **`--ocr-noise`** — OCR letter/digit confusions in non-numeric text only.
   Every token made of letters (and `,` `-`) of 4+ characters has `O` replaced by
   `0` and `l` by `1` (`Cholesterol` becomes `Cho1estero1`, `GLUCOSE` becomes
   `GLUC0SE`, `Hemoglobin` becomes `Hemog1obin`). Tokens with a digit or `/`
   (values, ranges, units like `mg/dL`) are untouched, so every number is exactly
   as printed. Expected: same values, units and tiers; `printedName` follows the
   garbled spelling; `markerCode` is still the real marker.

## Metrics (per report, per group, overall)

- **value accuracy** — expected values returned with the right marker code and
  number. **miss rate** is its complement.
- **unit accuracy** — of the values found, the share with the printed unit.
- **tier agreement** — of the values found, the share whose tier equals
  `expectedTier`.
- **false-value rate** — returned rows that carry a marker code but are not
  printed on the report. A kept value with no marker code is counted as
  `unmapped` instead (a miss, proposed for review, not a wrong value).
- **fallback rate** — pages sent to the model.
- tokens and cost, when the model ran, priced by `src/services/usage/pricing.ts`.

"False transition" in the Week 9 exit criteria cannot occur here by
construction: the benchmark engine returns a tier and a distance, and has no way
to name an RRO stage. `test/no-auto-transition.test.ts` is the guard; the figure
that tracks the same risk in this set is tier agreement.

## Findings from the first runs

- Parser only: all five real layouts are read perfectly. Of the slices, the
  no-range pages mostly read (one lipid page loses two values whose result sits on
  its own line once the range is gone), the merged value+unit pages are all handed
  to the model, and the OCR-noise pages are read as values with no marker code:
  the parser does not hand them to the model, because it found values and
  understood most lines. The trigger was not changed (out of scope for this
  card); it is the main finding of the gold set.
- With the model (`--force-model`), the tuned prompt reads every slice correctly.

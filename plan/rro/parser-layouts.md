# Text-layer parser: non-Drlogy layouts (P-W11-7)

Internal only. Covers the deterministic parser (`apps/ai-content-service/src/services/biomarkers/parser.ts`)
on a lab layout that is not the five Drlogy templates. The real document is the owner's own report,
referred to everywhere as "private-doc-1" (gitignored, never copied into a committed file). Regression
evidence that IS committed is synthetic: `test/fixtures/synthetic-layouts/glued-methods.page.txt` and the
"non-Drlogy text layer" blocks in `test/biomarker-parser.test.ts` (invented names and values, real layout quirks).

## Layout quirks and the rule for each

| # | Quirk | Rule |
|---|---|---|
| 1 | Method text in brackets glued to the test name (`X (Calculated)`, `X(Biuret)`, `X (Name)(Method)`) | `splitMethodGroups`: a name the dictionary knows exactly as printed (a marker name or a curated spelling) is kept whole, brackets included (`Urea (calculated)`). Otherwise the brackets right after the name are read left to right: a group that is a spelling the dictionary knows (`ALT`, `HCT`, `Hb`, `Glycosylated Haemoglobin`) or a qualifier word (`Total`, `Direct`, `Fasting`, `Serum`, ...) belongs to the name and is kept, written with one space (`PCV(HCT)` becomes `PCV (HCT)`); the first group that is neither is method text and is dropped with everything after it. Trailing non-bracket text, an unbalanced bracket, a leading bracket, or prose are left alone. Trailing method words with no bracket still go through `stripMethod` as before. The method is not stored (the reading has no method column); the whole printed line stays in the snippet. |
| 2 | Group heading with no value, children are bare modifiers (`Bilirubin` above `Total`, `Direct`, `Indirect`) | The heading (a valueless 1-3 word line, letters only, not noise / method / qualitative) is carried into a child whose name, after method split, is exactly a bare modifier (`total direct indirect free bound conjugated unconjugated delta`): `Bilirubin Total`. Only that situation. The group lasts through consecutive modifier rows and ends at any other numeric row or any other valueless line; a method line under a row (`(Jaffe)`) neither starts nor ends it. The snippet stays the row's own line. |
| 3 | Spellings missing from the dictionary | Additive curated synonyms in `CURATED_SYNONYMS` (dictionary.ts), each commented with the printed form it serves: `Absolute Count <Cell>` (5 cells), `Total WBC`, `Alk.Phosphatase`, `Globulins`. The seed JSON is untouched. |
| 4 | Thousands and Indian grouping in values and ranges (`4,000 - 10,000`, `1,50,000 - 4,00,000`, `4,00,000`) | `NUM` (values) accepts plain, `1,234,567` and `1,50,000` grouping. `RANGE_NUM` (ranges) is a number that does not follow a digit/comma/point and is not followed by a digit or `,digit`, so a grouped number is one number and `1,5` (decimal comma) is not guessed (range is kept as text with no bounds). `<1 - 2`, `< 40 - 200`, `6-8`, `0.0 - 1.2` unchanged. |
| 5 | Unitless ratio row (`A/G Ratio : 1.58  0.9 - 2.9`) | `parseRow` accepts a number with no unit only when the row name resolves to a numeric marker whose canonical unit is empty or `ratio` (`isUnitlessMarker`) and what follows the number is nothing or a printed range. Unit is `''`. A bare number on any other line is not a reading. Downstream: `checkReading` accepts an empty unit only when `markerCode` is such a marker; the shared zod schema no longer demands `min(1)` on `unit` (the check still refuses an empty unit for every other marker); `dictionary.normalise(code, v, '')` returns the canonical unit for such a marker. |
| 6 | Real Textract page (P-W11-8): a name wrapped over two lines whose result, status word, range and unit sit between its halves (`GLUCOSE, FASTING,` / `245.00` / `Very High` / `70.00- 100.00` / `mg/dL` / `PLASMA`) | Cause was not the column plan (it read the row right: status word is a flag cell, name cells joined) but the provenance gate: no snippet candidate (row text, name+value+unit, ...) is a run of the page, because Textract prints each cell as its own line and the name's second half comes after the unit. So `routePages` sent the page to the model. `pageLinesAround` adds a last snippet candidate: the smallest run of consecutive page lines around the result's line that holds every word of the name and the unit (joined, so it is a stretch of the page by construction). Tried only after every earlier candidate failed; earlier results unchanged. |
| 7 | Real Textract pages: interpretation-grid rows `At risk (Prediabetes)  5.7  6.4`, `Above Optimal < 200  100- 129`, counted as unplaced numeric lines, dropping the understood share under 70% (hba1c 50%, lipid-normal 67%) so the page was unreadable | `isGridRow`: a label with two or more bare numbers, no unit token and no marker named is a band of a guide: understood, no result (a reading needs a unit unless its marker is unitless, and then the marker is named). Applied in the unplanned table path and the text-line path. |

## Files touched

- `src/services/biomarkers/parser.ts`, `dictionary.ts`
- outside the listed ownership but required by rule 5 (an empty unit was refused in two places): `src/services/biomarkers/shared-checks.ts` (one condition), `packages/validators/src/readings-extraction.ts` (`unit` no longer `min(1)`)
- tests: `test/biomarker-parser.test.ts` (added only), `test/fixtures/synthetic-layouts/glued-methods.page.txt`

## Left alone on purpose

- The Textract table path (`readTableByPlan`, `readValueCell`) does not read a unitless row: a table with no unit anywhere is still "not planned". It does benefit from the bracket split through `stripMethod`.
- `mapped` never invents: a printed name the dictionary lacks stays unmapped with the printed name kept.

## P-W11-8 (real Textract fixtures)

- `test/fixtures/ocr-tables/real-textract/*.ocr-pages.json`: the five Drlogy vendor-template pages as stored by the first real Textract run (fictitious patients). `test/real-textract.test.ts` runs them through `routePages`: all five readable, 0 pages to the model, readings equal gold.
- Lab ranges Textract misread on drlogy-lipid-normal (`200.00` without its comparator, `130.00 borat`) stay unreadable (no bounds), as in the synthetic fixtures.

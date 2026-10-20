# Textract on real report layouts (M-W10-4)

Run 2026-10-07 from a developer machine with the project AWS credentials
(`internal-notes/aws/env.sh`, IAM user VISHAL, account 836533914754), region
`ap-south-1`. No dev-server, IAM or AWS resource change. Cost: 5 pages x $0.015
(synchronous AnalyzeDocument, TABLES) = $0.075.

## What was run

1. The five PDFs in `apps/ai-content-service/test/fixtures/real-layouts/` (each
   one page) were rasterised, first page only, to JPEG at 150 dpi:
   `pdftoppm -jpeg -r 150 -f 1 -l 1 -singlefile <pdf> <name>` (220-340 KB each,
   well under Textract's 10 MB limit).
2. Each JPEG went through the production path: `readReport(bytes, 'image/jpeg',
   createOcrProvider('textract'), 30)` in
   `src/services/report-reader/read-report.ts`, which calls `TextractOcr.readPage`
   (`AnalyzeDocument`, `FeatureTypes: ['TABLES']`).
3. The resulting page (`method: 'ocr'`, text, tables, mean confidence) was fed to
   `parsePages` with the real dictionary, and compared with the ground truth in
   `test/biomarker-real-layouts.test.ts` (15 values in all).

The JPEGs and the OCR text are patient-shaped sample data from a public vendor
template (fictitious patient); they were kept in a temp folder and not added to
the repo.

## Results

| File | Pages | Mean line confidence | Tables found | Lines | Readings | Values correct | Marker code mapped | Page `readable` |
|---|---|---|---|---|---|---|---|---|
| drlogy-fbs | 1 | 94.31 | 1 | 65 | 1 | 1/1 | 0/1 | yes (share 1.0) |
| drlogy-fpg-abnormal | 1 | 94.85 | 2 | 83 | 1 | 1/1 | 0/1 | **no** (33% understood) |
| drlogy-hba1c | 1 | 96.13 | 2 | 75 | 1 | 1/1 | 0/1 | **no** (25%) |
| drlogy-lipid-normal | 1 | 95.36 | 2 | 119 | 6 | 6/6 | 0/6 | **no** (60%) |
| drlogy-lipid | 1 | 94.19 | 2 | 107 | 6 | 6/6 | 1/6 | **no** (60%) |
| Total | 5 | 94.97 mean | | | 15 | **15/15** | **1/15** | 1 of 5 |

`readable: no` means the parser's own gate ("understood 70% of lines") sends the
page to the model fallback instead of accepting the rule-based result.

## Does the parser read 15/15 from the Textract output? Only on the numbers

- **Numbers and units: 15/15.** Every printed result was extracted with the
  right value and the right unit, and none was invented (no extra readings).
- **Names and marker codes: 1/15.** Textract returns each table cell as its own
  line, in an order where the "method" line under a test (`Hexokinase`,
  `Spectrophotometry`, `Calculated`, `HPLC, NGSP certified`) is joined to the
  test name. The printed name becomes e.g. `GLUCOSE, FASTING, PLASMA Hexokinase`,
  which does not match the dictionary, so 14 of 15 readings have no marker code
  and are flagged `uncertain` (confidence about 0.40). Only
  `Non-HDL Cholesterol` (no method suffix in that case) mapped to
  `non_hdl_cholesterol`.
- **Reference ranges: 13/15 right.** Two came back wrong: Cholesterol Total in
  `drlogy-lipid-normal` lost its `<` (`200.00`) and Non-HDL in the same file
  read `130.00 borat` (noise from the page). `70.00- 100.00` in drlogy-fbs has
  a space difference only.
- The stored text has a clean mean confidence (94-96) while still being the
  wrong shape for the parser, so confidence alone does not predict a good parse.

The text-layer path (the PDFs read directly) gives 15/15 exactly, per the
existing test. A scan of the same layout does not, so a real scanned report will
mostly go to the model fallback today.

## Outcome and follow-up

Textract itself works end to end with the project credentials (no permission or
credential block): 5/5 pages answered, tables detected, confidence 94-96.
The gap is the parser's handling of Textract's cell-per-line output, which is
parser/reader work, not infrastructure. Two ways to close it, both for the AI
track to decide: parse from `tables` rows (the table cells are already
extracted into `OcrPage.tables`, and rows keep name / result / range / unit in
order) or join method lines to their own row before name matching. A
regression test would use the five OCR outputs above.

Not done: the same check at 300 dpi, on phone photos (skew, shadow) or on
multi-page scans. Those are the next-most-likely failure cases and cost the
same $0.015 per page.

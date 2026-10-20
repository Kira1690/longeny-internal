# OCR table parsing (P-W11-5, gap G19)

Internal. Status: built and unit-tested offline on SYNTHETIC input. Not yet proven on real Textract output.

## The gap

`infrastructure/ops/textract-real-scan-check.md` (Week 10): on 5 Textract-read scans the parser got
15/15 numbers and units but mapped only 1/15 marker codes, sent 4 of 5 pages to the model fallback
(the 70% "understood" gate), and two printed ranges came back wrong. Cause: Textract returns each table
cell as its own line, and the method printed under a test name (`Hexokinase`, `Spectrophotometry`,
`Calculated`, `HPLC, NGSP certified`) ended up in the printed name
(`GLUCOSE, FASTING, PLASMA Hexokinase`), which is not in the dictionary. Every stray result line also
counted against the page.

## What changed

Files: `apps/ai-content-service/src/services/biomarkers/parser.ts`,
`src/services/report-reader/ocr.ts` (exports `ocrPageFromBlocks`, the pure Blocks -> page conversion;
`pageFromBlocks` kept as an alias; behaviour unchanged).

1. **Column plan (`planTable`).** A table is read by column when its columns can be identified, from the
   header text and from what is in the cells. Each header guess is checked against the column's
   contents (a header that is shorter than the data, because the flag column has no heading, no longer
   shifts the unit and range). With no header row the columns come from the cells alone. A table that
   is not a results table (interpretation grid, no unit anywhere, junk) gets no plan and is read by the
   previous row-by-row code, so behaviour there is unchanged except that rows made only of bounds
   (`Optimal < 40 < 100`) are understood, as they already were in the line path.
2. **Name from the name column only (`stripMethod`).** A name the dictionary knows is kept as printed
   (`Urea (calculated)`). Otherwise the name is cut at the first method word; stray text between name and
   method (a watermark that fell into the cell) is dropped when a leading run of the name resolves.
   Method rows (a row holding only `Hexokinase`) and headings are never readings; a name wrapped over
   two rows is joined only when the whole is a known name; a result drawn in the row below its name is
   joined (lower confidence, as in the line path).
3. **Value / unit / range from their own cells.** Flag words next to the result are skipped; the unit
   comes from the unit cell or the result cell.
4. **Garbled range -> unreadable, never guessed (`rangeFromCell`).** A range cell with anything in it
   besides a range (`130.00 borat`, a lost `<` leaving `200.00`, a number the range does not account for)
   returns `{ low: null, high: null, text: <as printed> }`. That is the existing "printed range
   present but unreadable" shape: the engine gives no lab verdict from it, the text is still shown.
5. **Readable gate.** Numeric lines whose every word is a cell of a table read by column are that
   table's cells and are not read again, so a page is judged on its table rows plus genuinely stray
   lines outside the table. A real stray line (`Creatinine 0.9`) still counts.
6. **Provenance.** `source_snippet` is the row text (all cells, in order). If that is not on the page text
   (line order is column-major, say), the parser tries shorter snippets (`name value unit`,
   `name value`) and uses the first that `snippetInPage` accepts, so a re-ordered OCR page does not make
   the shared check drop the reading.
7. A ragged row the plan does not fit is read by shape (the previous headerless logic) before it is
   counted as unassigned.

Text-layer pages have `tables: []` and take the same code path as before.

## Offline test input: SYNTHETIC-FROM-REAL-GEOMETRY

No real Textract output exists in the repo (the Week 10 check kept it in a temp folder). The fixtures in
`apps/ai-content-service/test/fixtures/ocr-tables/*.blocks.json` are **not Textract output**:

- Word positions are real: `pdftotext -bbox` on the five PDFs in `test/fixtures/real-layouts`.
- Block shapes are what `ocr.ts` consumes: PAGE / LINE / WORD / TABLE / CELL, `RowIndex` /
  `ColumnIndex` / `ColumnSpan`, CHILD relationships, `Confidence`, `Geometry`.
- Everything Textract decides is an assumption, listed in each file's `quirks`: method in the name
  cell or in a row of its own; flag word merged into the result cell or in a column with no heading; a
  header that spans the flag column, is packed to the left of five data columns, or is not in the table
  at all; a Sample Type / TAT row; the interpretation grid read as a second TABLE; cells emitted as
  separate lines; and (lipid-normal only) the two misreads from the note: Cholesterol Total range read
  as `200.00`, Non-HDL range as `130.00 borat`.
- Two variants per report (A and B) rotate the quirks. Rebuild: `build-blocks.ts` (needs pdftotext),
  then `bunx biome format --write` on the folder.

They prove the parser handles those shapes. They do not prove it handles what Textract really returns.

## Results on the synthetic scans (5 reports, 15 values)

| | Before (previous parser) A / B | After A / B |
|---|---|---|
| Markers mapped with the right value and unit | 1/15 / 8/15 | 15/15 / 15/15 |
| Pages `readable` (no model fallback) | 1/5 / 1/5 | 5/5 / 5/5 |
| Readings produced | 9 / 14 (includes pages with 0 readings) | 15 / 15, none extra |
| Ranges flagged unreadable | n/a | 2 (the two garbled), all other 13 match gold bounds |

Variant A reproduces the Week 10 figures almost exactly (1/15, 1 of 5 readable).

## What the real acceptance must show

The real-pipeline run (`./scripts/run-e2e.sh --real --yes-spend`, see `real-pipeline.md`) is the only
evidence that closes G19. For each of the five scan variants:

- `reading <code> = <value> <unit>` x15 and `no extra or wrong reading`, `reading count equals gold`
  (already in the suite),
- the extraction line `parser N, model 0, pagesFallback 0`: the scans no longer need the model
  (the suite prints `fallbackPages` per scan; it does not currently assert 0 for scans, because that
  assertion would fail on a real run that is still correct via the model; add it once the first real run
  shows the parser alone is enough),
- the printed `labRange` of each reading equals gold, except any range Textract really misread, which
  must be `low/high null` with the printed text kept.

Record the real pages with `PIPELINE_RECORD_OCR_DIR=<dir>` (see `real-pipeline.md`), then turn them into
`test/ocr-tables.test.ts` fixtures (`parsePages` on the recorded `{text, tables, confidence}`), replacing
the synthetic ones as evidence.

## Decisions

- Column roles come from header AND content, because the failure in the field is a header that does not
  match the data. Header-only (the old behaviour) was the bug.
- The old row-by-row table code stays as the fallback when no plan exists, rather than deleting it: it
  is the behaviour of record for tables the new code does not recognise.
- No change to `tablesOf`: cell text still joins words with a space, so the stored `tables` shape and the
  model prompt rendering are unchanged. Visual line breaks inside a cell are not recovered; the method is
  split by word instead.
- A cell with a number the range does not account for is unreadable rather than "first range wins".

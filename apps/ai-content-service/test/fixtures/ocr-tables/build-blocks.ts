/**
 * SYNTHETIC-FROM-REAL-GEOMETRY. NOT TEXTRACT OUTPUT.
 *
 * Builds Textract AnalyzeDocument-shaped Block lists (PAGE / LINE / WORD / TABLE / CELL, with
 * RowIndex / ColumnIndex, CHILD relationships, Confidence, Geometry) for the five PDFs in
 * ../real-layouts. Word positions come from `pdftotext -bbox` on the real PDFs; everything
 * Textract decides (which words form a cell, which cells form a table, how a header is cut, what
 * a garbled range looks like) is a documented ASSUMPTION written down below as a "quirk", taken
 * from infrastructure/ops/textract-real-scan-check.md. These files exercise the parser on the
 * shapes that note describes. They do not satisfy the real-pipeline acceptance (P-W11-6), which
 * needs real Textract output (see plan/rro/ocr-table-parsing.md and plan/rro/real-pipeline.md).
 *
 * Regenerate (needs poppler's pdftotext, no network):
 *   bun run apps/ai-content-service/test/fixtures/ocr-tables/build-blocks.ts
 * Output is deterministic. Then format it for the repo linter:
 *   bunx biome format --write apps/ai-content-service/test/fixtures/ocr-tables
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const HERE = import.meta.dir;
const PDFS = join(HERE, '..', 'real-layouts');

interface Word {
  t: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function wordsOf(pdf: string): { words: Word[]; width: number; height: number } {
  const r = spawnSync('pdftotext', ['-bbox', join(PDFS, `${pdf}.pdf`), '-']);
  if (r.status !== 0) throw new Error(`pdftotext failed: ${r.stderr}`);
  const xml = r.stdout.toString('utf8');
  const page = /<page width="([\d.]+)" height="([\d.]+)"/.exec(xml);
  const words = [
    ...xml.matchAll(
      /<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">(.*?)<\/word>/g,
    ),
  ].map((m) => ({
    t: (m[5] as string).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'),
    x0: Number(m[1]),
    y0: Number(m[2]),
    x1: Number(m[3]),
    y1: Number(m[4]),
  }));
  return { words, width: Number(page?.[1]), height: Number(page?.[2]) };
}

// ── What each report's table looks like, and which quirks it gets ───────────────────────────

type Header = 'full' | 'blank-flag' | 'none' | 'shifted';

interface Layout {
  /** First name-column word of every table row, in order. 'Sample' is the Sample Type / TAT row. */
  rows: string[];
  /** y (pdf points) where the table ends: words below belong to the page, not the table. */
  end: number;
  /** x where the flag text starts (between result and range). */
  flagX: number;
  /** Header quirk for variant A and B. */
  header: [Header, Header];
  /** 'merge': the flag word is read into the result cell (four columns). 'col': a column of its own. */
  flag: 'merge' | 'col';
  /** Method under the test name: 'cell' = same cell as the name, 'row' = a row of its own. [A, B] */
  method: ['cell' | 'row', 'cell' | 'row'];
  /** Range cells Textract misread, by row first word: the words it returned instead. */
  garble: Record<string, string[]>;
  /** The interpretation grid under the table, read as a second TABLE. */
  grid: { y0: number; y1: number; bounds: number[] } | null;
}

const LAYOUTS: Record<string, Layout> = {
  'drlogy-fbs': {
    rows: ['GLUCOSE,'],
    end: 305,
    flagX: 250,
    header: ['full', 'blank-flag'],
    flag: 'merge',
    method: ['cell', 'row'],
    garble: {},
    grid: null,
  },
  'drlogy-fpg-abnormal': {
    rows: ['Sample', 'GLUCOSE,'],
    end: 312,
    flagX: 330,
    header: ['blank-flag', 'none'],
    flag: 'col',
    method: ['cell', 'row'],
    garble: {},
    grid: { y0: 345, y1: 440, bounds: [0, 95] },
  },
  'drlogy-hba1c': {
    rows: ['Sample', 'GLYCOSYLATED'],
    end: 309,
    flagX: 260,
    header: ['none', 'shifted'],
    flag: 'col',
    method: ['row', 'cell'],
    garble: {},
    grid: { y0: 370, y1: 455, bounds: [0, 205] },
  },
  'drlogy-lipid-normal': {
    rows: ['Sample', 'Cholesterol', 'Triglycerides', 'HDL', 'LDL', 'VLDL', 'Non-HDL'],
    end: 463,
    flagX: 240,
    header: ['blank-flag', 'full'],
    flag: 'col',
    method: ['cell', 'row'],
    // The two misreads in the note: Cholesterol Total lost its '<'; Non-HDL read '130.00 borat'.
    garble: { Cholesterol: ['200.00'], 'Non-HDL': ['130.00', 'borat'] },
    grid: { y0: 480, y1: 640, bounds: [0, 90, 150, 215, 268] },
  },
  'drlogy-lipid': {
    rows: ['Cholesterol', 'Triglycerides', 'HDL', 'LDL', 'VLDL', 'Non-HDL'],
    end: 463,
    flagX: 235,
    header: ['shifted', 'blank-flag'],
    flag: 'col',
    method: ['row', 'cell'],
    garble: {},
    grid: { y0: 470, y1: 640, bounds: [0, 140, 243, 350, 440] },
  },
};

// ── Block builders ──────────────────────────────────────────────────────────────────────────

type Block = Record<string, unknown>;

function builder(width: number, height: number) {
  const blocks: Block[] = [];
  let n = 0;
  const id = (p: string) => `${p}-${String(++n).padStart(5, '0')}`;
  const r5 = (v: number) => Math.round(v * 1e5) / 1e5;
  const geometry = (x0: number, y0: number, x1: number, y1: number) => ({
    BoundingBox: {
      Left: r5(x0 / width),
      Top: r5(y0 / height),
      Width: r5((x1 - x0) / width),
      Height: r5((y1 - y0) / height),
    },
  });
  /** Deterministic recognition confidence, 91..99.9; words flagged noisy are lower. */
  const conf = (seed: number, noisy = false) =>
    noisy ? 58.2 + (seed % 7) : Math.round((91 + ((seed * 37) % 89) / 10) * 100) / 100;
  return { blocks, id, geometry, conf };
}

type B = ReturnType<typeof builder>;

interface Placed extends Word {
  wid: string;
  c: number;
}

function placeWords(b: B, words: Word[], noisy: (w: Word) => boolean = () => false): Placed[] {
  return words.map((w, i) => {
    const wid = b.id('word');
    const c = b.conf(i + w.t.length, noisy(w));
    b.blocks.push({
      BlockType: 'WORD',
      Id: wid,
      Text: w.t,
      TextType: 'PRINTED',
      Confidence: c,
      Geometry: b.geometry(w.x0, w.y0, w.x1, w.y1),
    });
    return { ...w, wid, c };
  });
}

const yc = (w: Word) => (w.y0 + w.y1) / 2;
const hOf = (w: Word) => w.y1 - w.y0;

/** Words → visual lines: same baseline, split where the horizontal gap is wide (columns). */
function toLines(words: Placed[]): Placed[][] {
  const sorted = [...words].sort((a, c) => yc(a) - yc(c) || a.x0 - c.x0);
  const rows: Placed[][] = [];
  for (const w of sorted) {
    const row = rows.find((r) => Math.abs(yc(r[0] as Placed) - yc(w)) < 0.55 * hOf(w));
    if (row) row.push(w);
    else rows.push([w]);
  }
  const lines: Placed[][] = [];
  for (const row of rows) {
    row.sort((a, c) => a.x0 - c.x0);
    let cur: Placed[] = [];
    for (const w of row) {
      const prev = cur[cur.length - 1];
      if (prev && w.x0 - prev.x1 > 1.8 * hOf(w)) {
        lines.push(cur);
        cur = [];
      }
      cur.push(w);
    }
    if (cur.length) lines.push(cur);
  }
  return lines;
}

function lineBlock(b: B, words: Placed[]): string {
  const lid = b.id('line');
  const x0 = Math.min(...words.map((w) => w.x0));
  const y0 = Math.min(...words.map((w) => w.y0));
  const x1 = Math.max(...words.map((w) => w.x1));
  const y1 = Math.max(...words.map((w) => w.y1));
  b.blocks.push({
    BlockType: 'LINE',
    Id: lid,
    Text: words.map((w) => w.t).join(' '),
    Confidence: Math.round((words.reduce((a, w) => a + w.c, 0) / words.length) * 100) / 100,
    Geometry: b.geometry(x0, y0, x1, y1),
    Relationships: [{ Type: 'CHILD', Ids: words.map((w) => w.wid) }],
  });
  return lid;
}

interface CellSpec {
  row: number;
  col: number;
  colSpan?: number;
  words: Placed[];
}

function tableBlock(b: B, cells: CellSpec[]): { lines: Placed[][]; ids: string[] } {
  const cellIds: string[] = [];
  const allLines: Placed[][] = [];
  let tx0 = 1e9;
  let ty0 = 1e9;
  let tx1 = 0;
  let ty1 = 0;
  const ordered = [...cells].sort((a, c) => a.row - c.row || a.col - c.col);
  for (const cell of ordered) {
    const cid = b.id('cell');
    cellIds.push(cid);
    const ws = [...cell.words].sort((a, c) => yc(a) - yc(c) || a.x0 - c.x0);
    const lines = toLines(ws);
    allLines.push(...lines);
    for (const w of ws) {
      tx0 = Math.min(tx0, w.x0);
      ty0 = Math.min(ty0, w.y0);
      tx1 = Math.max(tx1, w.x1);
      ty1 = Math.max(ty1, w.y1);
    }
    b.blocks.push({
      BlockType: 'CELL',
      Id: cid,
      RowIndex: cell.row,
      ColumnIndex: cell.col,
      RowSpan: 1,
      ColumnSpan: cell.colSpan ?? 1,
      Confidence: 99.0,
      EntityTypes: [],
      Geometry: b.geometry(
        Math.min(...(ws.length ? ws.map((w) => w.x0) : [0])),
        Math.min(...(ws.length ? ws.map((w) => w.y0) : [0])),
        Math.max(...(ws.length ? ws.map((w) => w.x1) : [0])),
        Math.max(...(ws.length ? ws.map((w) => w.y1) : [0])),
      ),
      ...(ws.length ? { Relationships: [{ Type: 'CHILD', Ids: ws.map((w) => w.wid) }] } : {}),
    });
  }
  const tid = b.id('table');
  b.blocks.push({
    BlockType: 'TABLE',
    Id: tid,
    Confidence: 99.0,
    EntityTypes: ['STRUCTURED_TABLE'],
    Geometry: b.geometry(tx0, ty0, tx1, ty1),
    Relationships: [{ Type: 'CHILD', Ids: cellIds }],
  });
  return { lines: allLines, ids: [tid] };
}

// ── One page ────────────────────────────────────────────────────────────────────────────────

export interface Built {
  blocks: Block[];
  quirks: string[];
}

export function buildPage(pdf: string, variant: 'A' | 'B'): Built {
  const layout = LAYOUTS[pdf] as Layout;
  const v = variant === 'A' ? 0 : 1;
  const { words: raw, width, height } = wordsOf(pdf);
  const b = builder(width, height);
  const quirks: string[] = [];

  const head = (t: string) => raw.find((w) => w.t === t) as Word;
  const hInv = head('Investigation');
  const hRes = head('Result');
  const hRef = head('Reference');
  const hUnit = head('Unit');
  const nameEnd = hRes.x0 - 8;
  const flagX = layout.flagX;
  const rangeX = hRef.x0 - 8;
  const unitX = hUnit.x0 - 8;
  const merge = layout.flag === 'merge';
  const cols = merge ? 4 : 5; // 1 name, 2 result, [3 flag], range, unit
  const rangeCol = merge ? 3 : 4;
  const unitCol = merge ? 4 : 5;

  // The grid stops where the notes start.
  const noteY = raw.find((w) => w.t === 'Note' && layout.grid && w.y0 > layout.grid.y0)?.y0;
  const gridEnd = layout.grid ? Math.min(layout.grid.y1, noteY ?? layout.grid.y1) - 1 : 0;

  const isWatermark = (w: Word) =>
    ['Smart', 'Pathology', 'Laboratory', 'Drlogy.com'].includes(w.t) && w.y0 > hInv.y0 + 150;

  // Table rows: bands from each row's first name word.
  const nameWords = raw
    .filter((w) => w.x0 < nameEnd && w.y0 > hInv.y1 && w.y0 < layout.end && !isWatermark(w))
    .sort((a, c) => a.y0 - c.y0);
  let after = hInv.y1;
  const tops: number[] = [];
  for (const first of layout.rows) {
    const hit = nameWords.find((w) => w.t === first && w.y0 > after - 1);
    if (!hit) throw new Error(`${pdf}: no table row starting with "${first}"`);
    tops.push(hit.y0 - 6);
    after = hit.y0 + 2;
  }
  const inTable = (w: Word) => w.y0 >= (tops[0] as number) && w.y0 < layout.end && !isWatermark(w);

  const headerKind = layout.header[v] as Header;
  const methodKind = layout.method[v];
  const tableWords = placeWords(
    b,
    raw.filter(
      (w) => inTable(w) || (w.y0 >= hInv.y0 - 1 && w.y1 <= hInv.y1 + 1 && headerKind !== 'none'),
    ),
    (w) => Object.values(layout.garble).some((g) => g.includes('borat')) && w.t === 'borat',
  );

  // The garbled range cells: replace the words Textract misread.
  const garbled: Placed[] = [];
  const cells: CellSpec[] = [];
  let rowNo = 0;

  // Header row.
  const headerWords = tableWords.filter((w) => w.y0 >= hInv.y0 - 1 && w.y1 <= hInv.y1 + 1);
  const bodyWords = tableWords.filter((w) => !headerWords.includes(w));
  if (headerKind !== 'none') {
    rowNo++;
    const hw = (lo: number, hi: number) => headerWords.filter((w) => w.x0 >= lo && w.x0 < hi);
    const nameH = hw(0, nameEnd);
    const resH = hw(nameEnd, rangeX);
    const refH = hw(rangeX, unitX);
    const unitH = hw(unitX, 1e9);
    if (headerKind === 'full') {
      quirks.push('header: four cells, flag column folded under Result');
      cells.push({ row: rowNo, col: 1, words: nameH }, { row: rowNo, col: 2, words: resH });
      if (!merge) cells.push({ row: rowNo, col: 3, words: [] });
      cells.push(
        { row: rowNo, col: rangeCol, words: refH },
        { row: rowNo, col: unitCol, words: unitH },
      );
    } else if (headerKind === 'blank-flag') {
      quirks.push('header: Result cell spans the flag column (spanned slot left empty)');
      cells.push(
        { row: rowNo, col: 1, words: nameH },
        { row: rowNo, col: 2, colSpan: merge ? 1 : 2, words: resH },
      );
      cells.push(
        { row: rowNo, col: rangeCol, words: refH },
        { row: rowNo, col: unitCol, words: unitH },
      );
    } else {
      // 'shifted': the header is cut into four cells placed from the left, so it does not line up with the five data columns.
      quirks.push(
        'header: four cells packed left; data rows have five columns (header shorter than data)',
      );
      cells.push(
        { row: rowNo, col: 1, words: nameH },
        { row: rowNo, col: 2, words: resH },
        { row: rowNo, col: 3, words: refH },
        { row: rowNo, col: 4, words: unitH },
      );
    }
  } else {
    quirks.push('header: not part of the table (read only as page lines)');
  }

  // Body rows.
  const bandOf = (i: number): [number, number] => [
    tops[i] as number,
    i + 1 < tops.length ? (tops[i + 1] as number) : layout.end,
  ];
  const rowCells = (words: Placed[], testRow: boolean) => {
    const pick = (lo: number, hi: number) => words.filter((w) => w.x0 >= lo && w.x0 < hi);
    const name = pick(0, nameEnd);
    const result = merge ? pick(nameEnd, rangeX) : pick(nameEnd, flagX);
    const flag = merge ? [] : pick(flagX, rangeX);
    const range = pick(rangeX, unitX);
    const unit = pick(unitX, 1e9);
    return { name, result, flag, range, unit, testRow };
  };

  const firstOfRow = (i: number) => layout.rows[i] as string;
  for (let i = 0; i < layout.rows.length; i++) {
    const [lo, hi] = bandOf(i);
    let words = bodyWords.filter((w) => w.y0 >= lo && w.y0 < hi);
    const first = firstOfRow(i);

    // Garbled range (only the words change; the cell stays where it was).
    const g = layout.garble[first];
    if (g) {
      const rangeWords = words.filter((w) => w.x0 >= rangeX && w.x0 < unitX);
      const keep = words.filter((w) => !rangeWords.includes(w));
      const base = rangeWords[rangeWords.length - 1] as Placed;
      const replaced = g.map((t, k) => {
        const wid = b.id('word');
        const noisy = t === 'borat';
        const w: Placed = {
          t,
          x0: base.x0 + k * 30 - 8,
          x1: base.x0 + k * 30 + 20,
          y0: base.y0,
          y1: base.y1,
          wid,
          c: b.conf(k + 3, noisy || k === 0),
        };
        b.blocks.push({
          BlockType: 'WORD',
          Id: wid,
          Text: t,
          TextType: 'PRINTED',
          Confidence: w.c,
          Geometry: b.geometry(w.x0, w.y0, w.x1, w.y1),
        });
        return w;
      });
      garbled.push(...replaced);
      words = [...keep, ...replaced];
      quirks.push(`${first}: range cell read as "${g.join(' ')}" (printed range lost or polluted)`);
    }

    const isSample = first === 'Sample';
    const parts = rowCells(words, !isSample);

    // Method line: a row of its own, or left in the name cell.
    let methodWords: Placed[] = [];
    if (!isSample && methodKind === 'row') {
      const nameLines = toLines(parts.name);
      const last = nameLines[nameLines.length - 1] as Placed[];
      const lastText = last.map((w) => w.t).join(' ');
      if (/^(?:Spectrophotometry|Calculated|Hexokinase|HPLC)/.test(lastText)) {
        methodWords = last;
        parts.name = parts.name.filter((w) => !last.includes(w));
      }
    }

    rowNo++;
    const r = rowNo;
    cells.push({ row: r, col: 1, words: parts.name }, { row: r, col: 2, words: parts.result });
    if (!merge) cells.push({ row: r, col: 3, words: parts.flag });
    cells.push(
      { row: r, col: rangeCol, words: parts.range },
      { row: r, col: unitCol, words: parts.unit },
    );
    if (methodWords.length) {
      rowNo++;
      cells.push({ row: rowNo, col: 1, words: methodWords });
      for (let c = 2; c <= cols; c++) cells.push({ row: rowNo, col: c, words: [] });
    }
  }
  quirks.push(
    `method under the test name: ${methodKind === 'cell' ? 'in the name cell' : 'a row of its own'}`,
  );
  quirks.push(`flag word: ${merge ? 'read into the result cell' : 'its own column'}`);

  const table = tableBlock(b, cells);

  // Second table: the interpretation grid under the results table.
  const gridGroup: { y: number; lines: Placed[][] } | null = (() => {
    if (!layout.grid) return null;
    const g = layout.grid;
    const gw = placeWords(
      b,
      raw.filter((w) => w.y0 >= g.y0 && w.y0 < gridEnd && !isWatermark(w)),
    );
    const ys = [...new Set(gw.map((w) => Math.round(yc(w) / 6)))].sort((a, c) => a - c);
    // Rows: consecutive text lines within ~7pt of each other are one visual row of the grid.
    const bands: number[][] = [];
    for (const y of ys) {
      const last = bands[bands.length - 1];
      if (last && y - (last[last.length - 1] as number) <= 1) last.push(y);
      else bands.push([y]);
    }
    const gcells: CellSpec[] = [];
    bands.forEach((band, ri) => {
      const rowWords = gw.filter((w) => band.includes(Math.round(yc(w) / 6)));
      g.bounds.forEach((lo, ci) => {
        const hi = g.bounds[ci + 1] ?? 1e9;
        gcells.push({
          row: ri + 1,
          col: ci + 1,
          words: rowWords.filter((w) => w.x0 >= lo && w.x0 < hi),
        });
      });
    });
    const t = tableBlock(b, gcells);
    quirks.push(
      `second TABLE: interpretation grid (${bands.length} rows x ${g.bounds.length} columns)`,
    );
    return { y: g.y0, lines: t.lines };
  })();

  // Everything else on the page is plain lines.
  const inHeaderRow = (w: Word) =>
    headerKind !== 'none' && w.y0 >= hInv.y0 - 1 && w.y1 <= hInv.y1 + 1;
  const inGrid = (w: Word) =>
    layout.grid !== null && w.y0 >= layout.grid.y0 && w.y0 < gridEnd && !isWatermark(w);
  const restWords = placeWords(
    b,
    raw.filter((w) => !inTable(w) && !inHeaderRow(w) && !inGrid(w)),
  );
  const pageLines = toLines(restWords);

  // Reading order: page lines top to bottom; a table's cell lines arrive together where the table starts.
  type Item = { y: number; x: number; lines: Placed[][] };
  const items: Item[] = pageLines.map((l) => ({
    y: yc(l[0] as Placed),
    x: (l[0] as Placed).x0,
    lines: [l],
  }));
  items.push({ y: hInv.y0 - 0.5, x: 0, lines: table.lines });
  if (gridGroup) items.push({ y: gridGroup.y - 0.5, x: 0, lines: gridGroup.lines });
  items.sort((a, c) => a.y - c.y || a.x - c.x);
  const lineIds: string[] = [];
  for (const it of items) for (const l of it.lines) lineIds.push(lineBlock(b, l));

  // LINE blocks for the header words that are not in the table (header 'none') are in pageLines already.
  const pid = b.id('page');
  b.blocks.unshift({
    BlockType: 'PAGE',
    Id: pid,
    Geometry: b.geometry(0, 0, width, height),
    Relationships: [{ Type: 'CHILD', Ids: lineIds }],
  });
  // Words replaced by a garbled read are not part of the page.
  const referenced = new Set<string>();
  for (const blk of b.blocks)
    for (const rel of (blk.Relationships as { Ids: string[] }[] | undefined) ?? [])
      for (const rid of rel.Ids) referenced.add(rid);
  return {
    blocks: b.blocks.filter((blk) => blk.BlockType !== 'WORD' || referenced.has(blk.Id as string)),
    quirks,
  };
}

if (import.meta.main) {
  for (const pdf of Object.keys(LAYOUTS)) {
    for (const variant of ['A', 'B'] as const) {
      const built = buildPage(pdf, variant);
      const out = {
        _label:
          'SYNTHETIC-FROM-REAL-GEOMETRY. Not Textract output. Word positions from pdftotext -bbox of test/fixtures/real-layouts; table/cell/line structure and the quirks below are assumptions taken from infrastructure/ops/textract-real-scan-check.md. Built by build-blocks.ts. Does not satisfy the real-pipeline acceptance.',
        source: `${pdf}.pdf`,
        variant,
        quirks: built.quirks,
        blocks: built.blocks,
      };
      writeFileSync(join(HERE, `${pdf}.${variant}.blocks.json`), JSON.stringify(out));
      console.log(`${pdf}.${variant}: ${built.blocks.length} blocks`);
    }
  }
}

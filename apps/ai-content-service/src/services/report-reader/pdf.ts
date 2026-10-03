import { PDFDocument } from 'pdf-lib';
import { getDocumentProxy } from 'unpdf';

/**
 * A page with fewer non-whitespace characters than this is treated as scanned.
 * A scan often carries a stray line of text — a scanner stamp, a page number —
 * so "no text at all" would send almost nothing to OCR that needs it.
 */
export const SCANNED_PAGE_THRESHOLD = 40;

/** The PDF could not be opened: encrypted, damaged, or not a PDF at all. */
export class UnreadablePdfError extends Error {
  constructor(cause: unknown) {
    super('PDF could not be opened', { cause });
    this.name = 'UnreadablePdfError';
  }
}

export interface PdfTextLayer {
  pageCount: number;
  /** One entry per page, in order. Empty or near-empty for a scanned page. */
  pages: string[];
}

/** A text item as pdf.js reports it: the string and where its baseline starts. */
export interface PositionedText {
  str: string;
  x: number;
  y: number;
  /** Advance width in the same units as x. */
  width: number;
  /** Font height; a gap is measured against it. */
  height: number;
}

/** Items whose baselines differ by less than this fraction of the font height share a line. */
const SAME_LINE_FRACTION = 0.5;
/** Text taller than this many body heights is a watermark or a banner, not a result. */
const WATERMARK_HEIGHTS = 2.5;
/** A gap wider than this many font heights is a column break, written as two spaces or more. */
const COLUMN_GAP_HEIGHTS = 1.5;

/**
 * Lines in reading order, rebuilt from where each piece of text sits on the page.
 *
 * pdf.js hands items over in the order the PDF's content stream draws them, and
 * a lab report is not drawn top to bottom: letterhead and footer fragments come
 * first, and a table is drawn cell by cell, so a value can land many lines away
 * from the name it belongs to. Reading by position puts a row's name, result,
 * flag, range and unit back on one line, in column order, with a column break
 * kept as a wide gap so the parser can still tell the cells apart.
 */
export function linesFromPositions(items: readonly PositionedText[]): string {
  const present = items.filter((i) => i.str.trim().length > 0);
  // A watermark ("Sample", the lab's name across the table) is set far larger than
  // the body and is drawn over the rows, landing in the middle of a result. Text
  // more than 2.5x the page's typical size is never a result.
  const heights = present.map((i) => i.height).sort((a, b) => a - b);
  const body = heights[Math.floor(heights.length / 2)] ?? 0;
  const real = body > 0 ? present.filter((i) => i.height <= body * WATERMARK_HEIGHTS) : present;
  // Top of the page first (larger y is higher), then left to right.
  const sorted = [...real].sort((a, b) => b.y - a.y || a.x - b.x);

  const lines: PositionedText[][] = [];
  for (const item of sorted) {
    const line = lines[lines.length - 1];
    const ref = line?.[0];
    if (
      line &&
      ref &&
      Math.abs(ref.y - item.y) <= Math.max(item.height, ref.height, 1) * SAME_LINE_FRACTION
    ) {
      line.push(item);
    } else {
      lines.push([item]);
    }
  }

  return lines
    .map((line) => {
      line.sort((a, b) => a.x - b.x);
      let out = '';
      let end: number | null = null;
      for (const item of line) {
        if (end !== null) {
          const gap = item.x - end;
          const h = Math.max(item.height, 1);
          if (gap > h * COLUMN_GAP_HEIGHTS) out += '  ';
          else if (gap > h * 0.15 && !out.endsWith(' ') && !item.str.startsWith(' ')) out += ' ';
        }
        out += item.str;
        end = item.x + item.width;
      }
      return out.replace(/[ \t]+$/g, '');
    })
    .join('\n');
}

/** The text each page carries itself. Local and free: nothing leaves the process. */
export async function readTextLayer(bytes: Uint8Array): Promise<PdfTextLayer> {
  try {
    // pdf.js takes ownership of the buffer it is given; hand it a copy so the
    // caller can still split pages out of the original.
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const pages: string[] = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const items: PositionedText[] = [];
      for (const it of content.items) {
        if (!('str' in it)) continue;
        const t = it.transform as number[];
        // Diagonal text is a watermark ("Sample", a lab's name behind the table).
        // Left in, it lands in the middle of a result row.
        if (
          Math.abs(t[1] ?? 0) > 0.01 * Math.abs(t[0] ?? 1) ||
          Math.abs(t[2] ?? 0) > 0.01 * Math.abs(t[3] ?? 1)
        )
          continue;
        items.push({
          str: it.str,
          x: t[4] ?? 0,
          y: t[5] ?? 0,
          width: it.width,
          height: it.height || Math.abs(t[3] ?? 0),
        });
      }
      pages.push(linesFromPositions(items).trim());
    }
    return { pageCount: pdf.numPages, pages };
  } catch (error) {
    throw new UnreadablePdfError(error);
  }
}

export function isScanned(pageText: string): boolean {
  return pageText.replace(/\s/g, '').length < SCANNED_PAGE_THRESHOLD;
}

/**
 * One page as a single-page PDF, so only that page is sent for OCR and only
 * that page is paid for. `index` is zero-based.
 */
export async function extractPage(bytes: Uint8Array, index: number): Promise<Uint8Array> {
  try {
    const source = await PDFDocument.load(bytes);
    const single = await PDFDocument.create();
    const [page] = await single.copyPages(source, [index]);
    single.addPage(page);
    return await single.save();
  } catch (error) {
    throw new UnreadablePdfError(error);
  }
}

import { type ExtractedReading, extractedReadingSchema } from '@longeny/validators';
import { getDictionary, isUnitlessMarker } from './dictionary.js';

/**
 * Checks every extracted reading passes, whichever path produced it.
 *
 * The parser can be wrong about a layout and the model can invent a value; both
 * are caught the same way: a reading must be traceable to the report text.
 * A reading that fails is dropped and declared `unreadable` — never saved.
 */

export type CheckResult = { ok: true } | { ok: false; reason: string };

/** Whitespace-insensitive, so a snippet that crosses a line break still matches. */
export const normaliseText = (s: string) => s.replace(/[\s ]+/g, ' ').trim();

/** How many consecutive page lines a reassembled snippet may span. */
export const SNIPPET_LINE_WINDOW = 4;

/**
 * Is the snippet on the page? Whitespace-insensitive and contiguous first. A
 * model that reads a table row drawn across lines (name, then the result a line
 * below) reassembles it into one string; that is accepted only when every word
 * of the snippet occurs, in order, inside a window of a few adjacent lines. A
 * snippet with a word the page does not have, or whose words are spread over
 * distant lines, is refused — a snippet cannot name text that is not there.
 */
export function snippetInPage(pageText: string, snippet: string): boolean {
  const flatSnippet = normaliseText(snippet);
  if (flatSnippet.length === 0) return false;
  if (normaliseText(pageText).includes(flatSnippet)) return true;

  const words = flatSnippet.split(' ');
  const lines = pageText
    .split(/\r?\n/)
    .map(normaliseText)
    .filter((l) => l.length > 0);
  for (let start = 0; start < lines.length; start++) {
    const windowWords = lines
      .slice(start, start + SNIPPET_LINE_WINDOW)
      .join(' ')
      .split(' ');
    let w = 0;
    for (const word of windowWords) {
      if (word === words[w]) w++;
      if (w === words.length) return true;
    }
  }
  return false;
}

/** The number inside a printed value: `<0.5` → `0.5`, `1,200` → `1200`. */
const numberOf = (raw: string) =>
  raw
    .replace(/^[<>=≤≥\s]+/, '')
    .replace(/,/g, '')
    .trim();

export function checkReading(reading: ExtractedReading, pageText: string): CheckResult {
  const parsed = extractedReadingSchema.safeParse(reading);
  if (!parsed.success) {
    return { ok: false, reason: `invalid shape: ${parsed.error.issues[0]?.message ?? 'unknown'}` };
  }
  // No unit is a reading only for a marker the dictionary knows to be unitless (a ratio).
  const unitless =
    reading.markerCode !== null && isUnitlessMarker(getDictionary().get(reading.markerCode));
  if (reading.unit.trim().length === 0 && !unitless) return { ok: false, reason: 'no unit' };

  const snippet = normaliseText(reading.snippet);
  if (!snippetInPage(pageText, reading.snippet)) {
    return { ok: false, reason: 'snippet is not in the page text' };
  }

  const printed = numberOf(reading.rawValue);
  if (!/^\d+(?:\.\d+)?$/.test(printed) || Number(printed) !== reading.value) {
    return { ok: false, reason: 'value does not match the printed value' };
  }
  // The printed number must stand alone in the snippet, not be part of a longer one.
  const inSnippet = new RegExp(`(?<![\\d.,])${printed.replace('.', '\\.')}(?![\\d]|\\.\\d)`).test(
    snippet.replace(/(\d),(\d{3})/g, '$1$2'),
  );
  if (!inSnippet) return { ok: false, reason: 'printed value is not in the snippet' };

  return { ok: true };
}

import { type ExtractedReading, extractedReadingSchema } from '@longeny/validators';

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
  if (reading.unit.trim().length === 0) return { ok: false, reason: 'no unit' };

  const snippet = normaliseText(reading.snippet);
  if (!normaliseText(pageText).includes(snippet)) {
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

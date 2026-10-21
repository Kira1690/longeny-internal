/**
 * Free-text matching for the domain engine: lowercase, word-start substring match with
 * negation and family-history handling. Pure. The cue lists are data in the rules file.
 */
import type { TextRules } from './rules/rro-evidence-rules.v1.js';

export function normaliseText(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim();
}

const CLAUSE_END = /[,;.:()/\n&+]|\b(?:but|except|however|although|and|or|plus)\b/;

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const cueRegexCache = new WeakMap<readonly string[], RegExp>();
function cueRegex(cues: readonly string[]): RegExp {
  let re = cueRegexCache.get(cues);
  if (!re) {
    // Longest first so "no history of" wins over "no"; irrelevant for correctness, helpful when debugging.
    const body = [...cues]
      .sort((a, b) => b.length - a.length)
      .map(escapeRegex)
      .join('|');
    re = new RegExp(`(?:^|[^a-z0-9])(?:${body})(?:[^a-z0-9]|$)`);
    cueRegexCache.set(cues, re);
  }
  return re;
}

function startsWithWord(str: string, cue: string): boolean {
  return str.startsWith(cue) && !/[a-z0-9]/.test(str[cue.length] ?? ' ');
}

/** The last `n` words of the clause that ends at `idx`. */
function wordsBefore(lower: string, idx: number, n: number): string {
  const parts = lower.slice(0, idx).split(CLAUSE_END);
  const clause = parts[parts.length - 1] ?? '';
  return clause.trim().split(' ').filter(Boolean).slice(-n).join(' ');
}

function negatedAfter(lower: string, end: number, rules: TextRules): boolean {
  // Drop the rest of the word the stem matched ("suicid" + "al"), then allow up to two more
  // words of the same phrase ("suicidal ideation: none", "stroke symptoms denied").
  let rest = lower.slice(end).replace(/^[a-z0-9]*/, '');
  for (let skipped = 0; skipped <= 2; skipped++) {
    const direct = rest.trimStart();
    if (rules.trailingNegationCues.some((c) => startsWithWord(direct, c))) return true;
    const separated = /^\s*[:=\-–]\s*(.*)$/.exec(rest);
    const after = separated?.[1] ?? '';
    if (separated && rules.separatedNegationCues.some((c) => startsWithWord(after, c))) return true;
    const next = /^\s+([a-z0-9]+)/.exec(rest);
    if (!next || /^(?:but|and|or|except|however|although|plus)$/.test(next[1] ?? '')) break;
    rest = rest.slice(next[0].length);
  }
  return false;
}

/**
 * The first term (in list order) that occurs in `text` at a word start and is not negated
 * and not about a relative. Returns null when nothing counts.
 */
export function findTerm(text: string, terms: readonly string[], rules: TextRules): string | null {
  const lower = normaliseText(text);
  if (lower === '') return null;
  // rules-2: match on a copy where a letter-hyphen-letter becomes a space (same length, so the
  // indices still point into `lower`, which the negation and family checks keep reading).
  const hy = rules.hyphenAsSpace ? lower.replace(/(?<=[a-z])-(?=[a-z])/g, ' ') : lower;
  const negation = cueRegex(rules.negationCues);
  const family = cueRegex(rules.familyCues);
  for (const rawTerm of terms) {
    const term = rules.hyphenAsSpace ? rawTerm.replace(/(?<=[a-z])-(?=[a-z])/g, ' ') : rawTerm;
    let from = 0;
    while (from <= lower.length) {
      const idx = hy.indexOf(term, from);
      if (idx === -1) break;
      from = idx + 1;
      if (idx > 0 && /[a-z0-9]/.test(lower[idx - 1] ?? ' ')) continue; // inside a word
      if (negation.test(wordsBefore(lower, idx, rules.window))) continue;
      if (family.test(wordsBefore(lower, idx, rules.familyWindow))) continue;
      if (negatedAfter(lower, idx + term.length, rules)) continue;
      return term;
    }
  }
  return null;
}

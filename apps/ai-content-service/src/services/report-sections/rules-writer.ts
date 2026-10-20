import type { BenchmarkTier } from '@longeny/types';
import { REPORT_SECTIONS_CONTRACT, type ReportSectionsOutput } from '@longeny/validators';
import type { ReportSectionsWriter, SectionMarker, SectionsInput } from './types.js';

/**
 * Deterministic narrative.
 *
 * Not a mock: it is what runs when no model is configured, and the reference a
 * model's output is read against. It restates tiers the benchmark engine already
 * decided and adds nothing clinical of its own — in particular it never writes a
 * `red_flag`, because deciding that a value is dangerous is a clinician's call,
 * not a rule's.
 */
export const RULES_SECTIONS_PROMPT_VERSION = 'sections-rules-1';
export const RULES_SECTIONS_MODEL = 'deterministic';

const TIER_WORDS: Record<BenchmarkTier, string> = {
  low: 'low',
  sub_optimal: 'sub-optimal',
  optimal: 'optimal',
  above_optimal: 'above optimal',
  high: 'high',
};

const label = (m: SectionMarker) => m.name ?? 'An unrecognised test';
const valueText = (m: SectionMarker) =>
  `${m.comparator === '=' ? '' : `${m.comparator} `}${m.value} ${m.unit}`.trim();
const bandText = (m: SectionMarker) => {
  const b = m.optimalBand;
  if (!b) return '';
  if (b.min !== null && b.max !== null)
    return ` The optimal band is ${b.min} to ${b.max} ${b.unit}.`;
  if (b.min !== null) return ` The optimal band starts at ${b.min} ${b.unit}.`;
  if (b.max !== null) return ` The optimal band is up to ${b.max} ${b.unit}.`;
  return '';
};
const outside = (m: SectionMarker) => m.tier !== null && m.tier !== 'optimal';
const needsAttention = (m: SectionMarker) => m.tier === 'low' || m.tier === 'high';
const provisionalNote = (m: SectionMarker) =>
  m.provisional ? ' This value has not been confirmed by a clinician yet.' : '';

export function writeDeterministicSections(input: SectionsInput): ReportSectionsOutput {
  const mapped = input.markers.filter((m) => m.markerCode !== null);
  const unmapped = input.markers.filter((m) => m.markerCode === null);
  const optimal = mapped.filter((m) => m.tier === 'optimal');
  const away = mapped.filter(outside);
  const unplaced = mapped.filter((m) => m.tier === null);
  const provisional = input.markers.filter((m) => m.provisional);

  const sections: ReportSectionsOutput['sections'] = [];

  sections.push({
    type: 'summary',
    markerCode: null,
    title: 'Overall picture',
    body: [
      `${input.markers.length} values were read from this report. `,
      `${optimal.length} sit in the optimal band, ${away.length} sit outside it`,
      unplaced.length > 0 ? ` and ${unplaced.length} could not be placed against a tier` : '',
      '. This is a description of where the numbers sit, not a diagnosis.',
    ].join(''),
    severity: null,
  });

  for (const m of away.filter(needsAttention)) {
    sections.push({
      type: 'flag',
      markerCode: m.markerCode,
      title: `${label(m)} is ${TIER_WORDS[m.tier as BenchmarkTier]}`,
      body: `${label(m)} is ${valueText(m)}, which is ${TIER_WORDS[m.tier as BenchmarkTier]}.${bandText(m)}${provisionalNote(m)}`,
      severity: 'attention',
    });
  }

  for (const m of mapped) {
    sections.push({
      type: 'marker_card',
      markerCode: m.markerCode,
      title: label(m),
      body: m.tier
        ? `${valueText(m)}: ${TIER_WORDS[m.tier]}.${bandText(m)}${provisionalNote(m)}`
        : `${valueText(m)}: could not be placed against a tier${m.noTierReason ? ` (${m.noTierReason.replace(/_/g, ' ')})` : ''}.${provisionalNote(m)}`,
      severity: m.tier === null ? null : needsAttention(m) ? 'attention' : 'info',
    });
  }

  for (const m of away) {
    sections.push({
      type: 'suggestion',
      markerCode: m.markerCode,
      title: `Talk about ${label(m)}`,
      body: `${label(m)} is ${TIER_WORDS[m.tier as BenchmarkTier]}. Ask your clinician what, if anything, to change.`,
      severity: 'info',
    });
  }

  if (provisional.length > 0) {
    sections.push({
      type: 'next_step',
      markerCode: null,
      title: 'Have the values confirmed',
      body: `${provisional.length} value${provisional.length === 1 ? ' was' : 's were'} read by machine and ${provisional.length === 1 ? 'has' : 'have'} not been confirmed by a clinician.`,
      severity: 'info',
    });
  }
  if (unmapped.length > 0) {
    sections.push({
      type: 'next_step',
      markerCode: null,
      title: 'Review unrecognised tests',
      body: `${unmapped.length} test${unmapped.length === 1 ? ' was' : 's were'} not recognised and ${unmapped.length === 1 ? 'is' : 'are'} not part of this narrative.`,
      severity: 'info',
    });
  }
  if (away.length > 0) {
    sections.push({
      type: 'next_step',
      markerCode: null,
      title: 'Book a review',
      body: 'Go through the values outside the optimal band with your clinician.',
      severity: 'info',
    });
  }

  return { contract: REPORT_SECTIONS_CONTRACT, sections };
}

export class RulesSectionsWriter implements ReportSectionsWriter {
  readonly name = 'rules' as const;
  readonly modelId = RULES_SECTIONS_MODEL;
  readonly promptVersion = RULES_SECTIONS_PROMPT_VERSION;

  async write(input: SectionsInput): Promise<unknown> {
    return writeDeterministicSections(input);
  }
}

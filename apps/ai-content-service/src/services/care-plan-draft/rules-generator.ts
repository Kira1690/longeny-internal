import type { RroDomain } from '@longeny/types';
import { DRAFT_TEMPLATES, MAINTENANCE_TEMPLATES } from './templates.js';
import type { DraftGenerated, DraftGenerator, DraftInput, DraftItem } from './types.js';
import { GENERAL_KEY_PREFIX } from './validator.js';

export const RULES_PROMPT_VERSION = 'care-plan-rules-1';

/** A starting point is short: a clinician edits it, a patient has to be able to follow it. */
export const MAX_RULES_ITEMS = 14;

const DOMAIN_LABEL: Record<RroDomain, string> = {
  metabolic: 'metabolic health',
  cardiovascular: 'heart and circulation',
  liver: 'liver health',
  gut: 'gut health',
  muscle_function: 'muscle and function',
  brain_mental: 'mind and mood',
  sleep_recovery: 'sleep and recovery',
  nutrition_lifestyle: 'nutrition and lifestyle',
};

const STAGE_LABEL = {
  intake: 'Intake',
  reverse: 'Reverse',
  restore: 'Restore',
  optimise: 'Optimise',
};

/**
 * The deterministic drafter. Pure: the same input gives the same draft, no model, no spend.
 *
 * Which lines it adds follows the domain statuses the classification gave: every line for a
 * domain in `reverse` or `acute`, the rebuilding lines for one in `restore`, nothing for one
 * already at `optimise`. Domains are taken highest score first, so when the list is capped
 * the most pressing areas survive. A repeat-the-flagged-blood-tests line is added when a
 * report section flagged a result for attention. It never adds a prescription line (the
 * service adds the clinician placeholder) and never repeats patient text.
 */
export class RulesDraftGenerator implements DraftGenerator {
  readonly name = 'rules' as const;
  readonly modelId = null;
  readonly promptVersion = RULES_PROMPT_VERSION;

  async generate(input: DraftInput): Promise<DraftGenerated> {
    return buildRulesDraft(input);
  }
}

/**
 * The domain the repeat-tests line serves: the primary domain of the flagged markers. When
 * several domains are flagged, the one ranked highest in the classification wins; with no
 * mapped marker the line is `general_`.
 */
function flaggedDomain(input: DraftInput, ranking: RroDomain[]): RroDomain | 'general' {
  const flaggedDomains = input.sections
    .filter(
      (s) =>
        s.type === 'flag' && s.markerCode !== null && s.severity !== 'info' && s.severity !== null,
    )
    .flatMap((s) => (s.markerDomain ? [s.markerDomain] : []));
  if (flaggedDomains.length === 0) return GENERAL_KEY_PREFIX;
  return ranking.find((d) => flaggedDomains.includes(d)) ?? (flaggedDomains[0] as RroDomain);
}

export function buildRulesDraft(input: DraftInput): DraftGenerated {
  const ranked = [...input.domains].sort(
    (a, b) => (b.score ?? -1) - (a.score ?? -1) || a.domain.localeCompare(b.domain),
  );
  const items: DraftItem[] = [];
  const add = (item: DraftItem) => {
    if (items.length < MAX_RULES_ITEMS && !items.some((i) => i.item_key === item.item_key)) {
      items.push({ ...item });
    }
  };

  const needing = ranked.filter((d) => d.status !== 'optimise');
  for (const { domain, status } of needing) {
    for (const t of DRAFT_TEMPLATES) {
      if (t.domain !== domain) continue;
      if (status === 'restore' && !t.restore) continue;
      add(t.item);
    }
  }
  if (needing.length === 0) {
    for (const t of MAINTENANCE_TEMPLATES) add(t.item);
  }

  const flagged = input.sections.some(
    (s) =>
      s.type === 'flag' && s.markerCode !== null && s.severity !== 'info' && s.severity !== null,
  );
  if (flagged && items.length < MAX_RULES_ITEMS) {
    add({
      item_key: `${flaggedDomain(
        input,
        ranked.map((d) => d.domain),
      )}_repeat_flagged_tests`,
      label: 'Repeat the blood tests your care team flagged',
      category: 'monitoring',
      frequency: 'custom',
      target_count: 1,
      instructions:
        'Your care team will tell you when. Book the test and tick this off once it is done.',
    });
  }

  const focus = needing.map((d) => `${DOMAIN_LABEL[d.domain]} (${d.status})`);
  const stage = input.rroStage ? STAGE_LABEL[input.rroStage] : null;
  const summary = [
    'Draft for the lead clinician to review, edit and approve. It was prepared from the confirmed reports, the latest domain classification and the intake, and nothing in it has been approved.',
    stage ? `Confirmed care stage: ${stage}.` : 'No care stage has been confirmed yet.',
    focus.length > 0
      ? `Areas of focus: ${focus.join(', ')}.`
      : 'No area currently needs correcting or rebuilding, so the lines below keep what is working.',
    'Prescriptions are left to the lead clinician.',
  ].join(' ');

  return {
    refused: false,
    title: stage ? `Care plan draft — ${stage} stage` : 'Care plan draft',
    summary,
    items,
    tokens: null,
  };
}

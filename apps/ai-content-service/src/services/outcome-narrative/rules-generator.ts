import { RRO_RED_FLAG_CODES } from '@longeny/types';
import type { UsageContext } from '../usage/recorder.js';
import {
  NARRATIVE_CONTRACT,
  type Narrative,
  type NarrativeChange,
  type NarrativeDomain,
  type NarrativeGenerated,
  type NarrativeGenerator,
  type NarrativeInput,
  type NarrativeRefusal,
} from './types.js';

/** Label of the deterministic narrative; it has no prompt. Registered in prompt-versions.ts. */
export const RULES_NARRATIVE_PROMPT_VERSION = 'outcome-narrative-rules-1';

const words = (s: string) => s.replaceAll('_', ' ');
const LABEL = (domain: string) => words(domain);
const KNOWN_FLAGS = new Set<string>(RRO_RED_FLAG_CODES);
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

const CHANGE_WORDS: Record<NarrativeChange, string> = {
  improved: 'is better than at baseline',
  unchanged: 'is unchanged from baseline',
  worse: 'is worse than at baseline',
  unknown: 'cannot be compared with a baseline yet',
};

function domainText(d: NarrativeDomain): string {
  const name = LABEL(d.domain);
  if (d.change === 'unknown') {
    if (d.currentStatus === null || d.currentStatus === 'insufficient_data') {
      return `${name}: no evidence recorded yet.`;
    }
    return `${name}: ${d.currentStatus} now; there is no baseline yet to compare it with.`;
  }
  return `${name}: ${d.baselineStatus} at baseline, ${d.currentStatus} now. It ${CHANGE_WORDS[d.change]}.`;
}

function adherenceText(a: NarrativeInput['adherence'], streak: number): string {
  if (a.overallPct === null) {
    return `No plan tasks were expected in the last ${a.days} days, so adherence is not measured. There ${plural(a.checkInCount, 'was 1 check-in', `were ${a.checkInCount} check-ins`)} in that time.`;
  }
  const tail =
    streak > 0 ? ` The current check-in streak is ${streak} ${plural(streak, 'day', 'days')}.` : '';
  return `Adherence over the last ${a.days} days was ${a.overallPct}% across ${a.checkInCount} ${plural(a.checkInCount, 'check-in', 'check-ins')}.${tail}`;
}

function transitionText(t: NarrativeInput['transitionReview']): string | null {
  if (!t.available) {
    return 'The transition review could not be read at the moment, so it is not summarised here.';
  }
  switch (t.outcome) {
    case 'meets_suggested_criteria':
      return `The transition review finds the suggested criteria for moving to ${t.forwardTarget ?? 'the next stage'} are met. Only the lead physician can confirm a stage change.`;
    case 'criteria_not_met':
      return `The transition review finds the criteria for moving to ${t.forwardTarget ?? 'the next stage'} are not met yet${t.blockedByCount > 0 ? `, with ${t.blockedByCount} ${plural(t.blockedByCount, 'blocker', 'blockers')}` : ''}.`;
    case 'step_back_suggested':
      return `The transition review suggests looking at a step back${t.stepBackTarget ? ` towards ${t.stepBackTarget}` : ''}. Only the lead physician can confirm a stage change.`;
    case 'insufficient_data':
      return 'The transition review has too little classification data to say anything yet.';
    default:
      return 'The transition review sees no stage change to consider at this stage.';
  }
}

function flagText(keys: string[]): string | null {
  if (keys.length === 0) return null;
  const names = keys.map((k) => (KNOWN_FLAGS.has(k) ? words(k) : 'another red flag'));
  return `${keys.length} open red ${plural(keys.length, 'flag', 'flags')}: ${[...new Set(names)].join(', ')}.`;
}

/**
 * The deterministic narrative: a template over the structured review. Not a mock; it is what
 * runs when no model is configured and what answers when the model cannot deliver. It states
 * figures and what the review already computed, adds no clinical judgement, and its discussion
 * points are prompts for the care team, never advice. Held to the same validator as the model.
 */
export function buildRulesNarrative(input: NarrativeInput): Narrative {
  const improved = input.domains.filter((d) => d.change === 'improved');
  const worse = input.domains.filter((d) => d.change === 'worse');
  const unchanged = input.domains.filter((d) => d.change === 'unchanged');

  const compared = input.domains.filter((d) => d.change !== 'unknown');
  const noBaseline = input.domains.filter(
    (d) =>
      d.change === 'unknown' && d.currentStatus !== null && d.currentStatus !== 'insufficient_data',
  );
  const parts: string[] = [];
  if (compared.length === 0) {
    parts.push('No domain has a baseline and a current status to compare yet.');
  } else {
    const counts = [
      improved.length > 0 && `${improved.length} improved`,
      worse.length > 0 && `${worse.length} worse`,
      unchanged.length > 0 && `${unchanged.length} unchanged`,
    ].filter(Boolean);
    parts.push(
      `Against baseline, ${counts.join(', ')} of ${compared.length} compared ${plural(compared.length, 'domain', 'domains')}.`,
    );
  }
  if (noBaseline.length > 0) {
    parts.push(
      `${noBaseline.length} ${plural(noBaseline.length, 'domain has', 'domains have')} no baseline yet.`,
    );
  }
  parts.push(adherenceText(input.adherence, input.checkInStreakDays));
  const flags = flagText(input.openFlagKeys);
  if (flags) parts.push(flags);
  const transition = transitionText(input.transitionReview);
  if (transition) parts.push(transition);

  const points: string[] = [];
  if (input.openFlagKeys.length > 0) {
    points.push('Review the open red flags first and whether each is still current.');
  }
  for (const d of worse.slice(0, 3)) {
    points.push(`Discuss what may be behind the change in ${LABEL(d.domain)} since baseline.`);
  }
  if (input.adherence.overallPct !== null && input.adherence.overallPct < 70) {
    points.push('Adherence is below 70%: ask what is making the plan hard to follow.');
  }
  if (input.adherence.overallPct === null && input.adherence.checkInCount === 0) {
    points.push('There are no check-ins in the window: consider how to hear from the patient.');
  }
  if (
    input.transitionReview.available &&
    input.transitionReview.outcome === 'meets_suggested_criteria'
  ) {
    points.push('Consider whether to confirm the suggested stage change at this review.');
  }
  if (
    input.transitionReview.available &&
    input.transitionReview.outcome === 'step_back_suggested'
  ) {
    points.push('Consider whether the suggested step back should be reviewed at this point.');
  }
  if (input.pendingReassessmentReasons.length > 0) {
    points.push(
      `${input.pendingReassessmentReasons.length} ${plural(input.pendingReassessmentReasons.length, 'reassessment is', 'reassessments are')} pending: close ${plural(input.pendingReassessmentReasons.length, 'it', 'them')} with this review if it is covered.`,
    );
  }
  if (improved.length > 0 && worse.length === 0) {
    points.push('Note what is working in the improved domains so the plan keeps it.');
  }
  if (points.length === 0) {
    points.push('Nothing stands out in the figures; confirm the plan still fits the patient.');
  }

  return {
    contract: NARRATIVE_CONTRACT,
    summary: parts.join(' '),
    domain_notes: input.domains.map((d) => ({
      domain: d.domain,
      change: d.change,
      text: domainText(d),
    })),
    discussion_points: points.slice(0, 6),
  };
}

export class RulesNarrativeGenerator implements NarrativeGenerator {
  readonly name = 'rules' as const;
  readonly modelId = null;
  readonly promptVersion = RULES_NARRATIVE_PROMPT_VERSION;

  async generate(
    input: NarrativeInput,
    _usage: UsageContext = {},
  ): Promise<NarrativeGenerated | NarrativeRefusal> {
    return { refused: false, narrative: buildRulesNarrative(input), tokens: null };
  }
}

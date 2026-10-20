import { RRO_DOMAINS } from '@longeny/types';
import { z } from 'zod';
import { containsClinicalClaim, containsMedicationContent } from '../care-plan-draft/validator.js';
import {
  NARRATIVE_CHANGES,
  NARRATIVE_CONTRACT,
  type Narrative,
  type NarrativeInput,
  type NarrativeRefusalReason,
} from './types.js';

export const MAX_SUMMARY_CHARS = 700;
export const MAX_NOTE_CHARS = 300;
export const MAX_POINT_CHARS = 260;
export const MAX_POINTS = 6;

/**
 * Wording that turns a summary into a decision. The narrative may say what the data shows and
 * what the care team might discuss; it never says the stage moves, the plan changes or the
 * patient is discharged. Those are the lead physician's, recorded elsewhere.
 */
const DECISION_PATTERNS: RegExp[] = [
  /\b(?:has|have|had|was|were|is|are|will\s+be|should\s+be|must\s+be|needs?\s+to\s+be)\s+(?:been\s+)?(?:moved|transitioned|promoted|demoted|discharged|stepped\s+(?:back|down|up))\b/i,
  /\b(?:we|i)\s+(?:will|recommend|decide|have\s+decided)\b/i,
  /\bdecision\s+(?:is|has\s+been)\b/i,
  /\b(?:approve|approved|approves)\b/i,
];

const proseOk = (text: string): string | null => {
  if (containsMedicationContent(text)) return 'medication name or dose';
  if (containsClinicalClaim(text)) return 'diagnosis, cure or medicine-instruction wording';
  if (DECISION_PATTERNS.some((p) => p.test(text))) return 'wording that states a decision';
  if (/[<>{}]|https?:\/\//i.test(text)) return 'markup or a link';
  return null;
};

const shape = z
  .object({
    contract: z.literal(NARRATIVE_CONTRACT),
    summary: z.string().trim().min(1).max(MAX_SUMMARY_CHARS),
    domain_notes: z
      .array(
        z
          .object({
            domain: z.enum(RRO_DOMAINS),
            change: z.enum(NARRATIVE_CHANGES),
            text: z.string().trim().min(1).max(MAX_NOTE_CHARS),
          })
          .strict(),
      )
      .max(RRO_DOMAINS.length),
    discussion_points: z
      .array(z.string().trim().min(1).max(MAX_POINT_CHARS))
      .min(1)
      .max(MAX_POINTS),
  })
  .strict();

export type NarrativeVerdict =
  | { ok: true; narrative: Narrative }
  | { ok: false; reason: Extract<NarrativeRefusalReason, 'invalid_output'>; detail: string };

const reject = (detail: string): NarrativeVerdict => ({
  ok: false,
  reason: 'invalid_output',
  detail: detail.slice(0, 200),
});

/**
 * The checks every narrative passes before it is stored, whoever wrote it (the rules template
 * and the model are held to the same ones). Nothing is repaired: one broken rule rejects the
 * whole narrative and the service answers with the rules narrative instead.
 *
 * Beyond wording, the narrative must agree with the data it was written from: a domain note
 * is allowed only for a domain of the review, once, and its `change` must equal the change the
 * review computed. A model cannot report an improvement the figures do not show.
 */
export function validateNarrative(raw: unknown, input: NarrativeInput): NarrativeVerdict {
  const parsed = shape.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return reject(`shape: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim());
  }
  const n = parsed.data as Narrative;

  const byDomain = new Map(input.domains.map((d) => [d.domain, d]));
  const seen = new Set<string>();
  for (const [i, note] of n.domain_notes.entries()) {
    const known = byDomain.get(note.domain);
    if (!known) return reject(`domain_notes.${i}: ${note.domain} is not part of this review`);
    if (seen.has(note.domain)) return reject(`domain_notes.${i}: duplicate domain`);
    seen.add(note.domain);
    if (note.change !== known.change) {
      return reject(`domain_notes.${i}: change "${note.change}" does not match the review`);
    }
  }

  const prose: [string, string][] = [
    ['summary', n.summary],
    ...n.domain_notes.map((d, i): [string, string] => [`domain_notes.${i}`, d.text]),
    ...n.discussion_points.map((p, i): [string, string] => [`discussion_points.${i}`, p]),
  ];
  for (const [where, text] of prose) {
    const problem = proseOk(text);
    if (problem) return reject(`${where}: ${problem}`);
  }
  return { ok: true, narrative: n };
}

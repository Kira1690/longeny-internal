import { z } from 'zod';
import { parseJsonObject } from '../rro/bedrock-provider.js';
import type { DraftItem, DraftRefusalReason } from './types.js';
import {
  containsClinicalClaim,
  containsMedicationContent,
  containsUrgentCareWording,
  validateDraftItems,
} from './validator.js';

const replySchema = z.object({
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(2000),
  items: z.array(z.unknown()),
});

export type DraftParseOutcome =
  | { ok: true; title: string; summary: string; items: DraftItem[] }
  | {
      ok: false;
      reason: Extract<DraftRefusalReason, 'malformed_output' | 'invalid_output'>;
      detail: string;
    };

/**
 * Turn a model reply into a draft, or say why it cannot be one. Accept or reject only:
 * nothing is repaired, so a prescription line, a dose or a diagnosis phrase from the model
 * rejects the whole reply and the caller uses the deterministic drafter instead.
 */
export function parseDraftReply(replyText: string): DraftParseOutcome {
  let raw: unknown;
  try {
    raw = parseJsonObject(replyText);
  } catch {
    return { ok: false, reason: 'malformed_output', detail: 'the reply held no valid JSON object' };
  }
  const shape = replySchema.safeParse(raw);
  if (!shape.success) {
    const issue = shape.error.issues[0];
    return {
      ok: false,
      reason: 'invalid_output',
      detail: `reply shape: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`
        .trim()
        .slice(0, 200),
    };
  }
  const { title, summary } = shape.data;
  const prose = `${title} ${summary}`;
  if (
    containsMedicationContent(prose) ||
    containsClinicalClaim(prose) ||
    containsUrgentCareWording(prose)
  ) {
    return {
      ok: false,
      reason: 'invalid_output',
      detail: 'title or summary breaks the wording rules',
    };
  }
  const verdict = validateDraftItems(shape.data.items);
  if (!verdict.ok) return { ok: false, reason: 'invalid_output', detail: verdict.detail };
  return { ok: true, title, summary, items: verdict.items };
}

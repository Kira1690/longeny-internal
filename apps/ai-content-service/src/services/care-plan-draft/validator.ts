import { RRO_DOMAINS } from '@longeny/types';
import { z } from 'zod';
import { DIAGNOSIS_CLAIM_PATTERNS } from '../diagnosis-claim-patterns.js';
import { DRAFT_CATEGORIES, DRAFT_FREQUENCIES, type DraftItem } from './types.js';

/**
 * The checks every AI draft passes before it is stored, whoever wrote it (the rules
 * templates and the model are held to the same ones).
 *
 * The clinical line it enforces: the AI never creates a prescription. The only item allowed
 * in category `prescription` is the exact placeholder below, which carries no medication
 * content and is flagged for the lead clinician. Medication names and doses are refused in
 * every item, not only that category: a supplement dose in a nutrition line is a
 * prescription by another name.
 */

export const PRESCRIPTION_PLACEHOLDER: DraftItem = {
  item_key: 'prescription_clinician_placeholder',
  label: 'Prescription — to be written by the lead clinician',
  category: 'prescription',
  frequency: 'custom',
  target_count: 1,
  clinician_to_complete: true,
};

/** A number followed by a dose unit, or a dosing word. */
const DOSE_PATTERNS: RegExp[] = [
  /\b\d+(?:[.,]\d+)?\s?(?:mg|mcg|µg|μg|ug|iu|units?|meq|mmol)\b/i,
  /\b\d+(?:[.,]\d+)?\s?(?:tablets?|tabs?|capsules?|caps|pills?|puffs?|drops?|injections?|sachets?)\b/i,
  /\b(?:tablets?|capsules?|pills?|injections?|inhalers?|dosage|doses?|dosing|prescribed|prescribe)\b/i,
  /\b(?:once|twice|thrice)\s+(?:a|per)\s+(?:day|week)\s+(?:with|before|after)\s+(?:meals?|food)\b/i,
];

/** Common drugs and supplements. A list cannot be complete; the dose patterns are the main net. */
const DRUG_NAMES = [
  'metformin',
  'insulin',
  'glipizide',
  'glimepiride',
  'gliclazide',
  'sitagliptin',
  'vildagliptin',
  'empagliflozin',
  'dapagliflozin',
  'canagliflozin',
  'semaglutide',
  'liraglutide',
  'tirzepatide',
  'pioglitazone',
  'atorvastatin',
  'rosuvastatin',
  'simvastatin',
  'pravastatin',
  'ezetimibe',
  'fenofibrate',
  'amlodipine',
  'losartan',
  'telmisartan',
  'valsartan',
  'ramipril',
  'enalapril',
  'lisinopril',
  'metoprolol',
  'atenolol',
  'bisoprolol',
  'propranolol',
  'hydrochlorothiazide',
  'chlorthalidone',
  'furosemide',
  'spironolactone',
  'warfarin',
  'aspirin',
  'clopidogrel',
  'apixaban',
  'rivaroxaban',
  'levothyroxine',
  'thyroxine',
  'carbimazole',
  'prednisone',
  'prednisolone',
  'dexamethasone',
  'omeprazole',
  'pantoprazole',
  'esomeprazole',
  'ibuprofen',
  'diclofenac',
  'naproxen',
  'paracetamol',
  'acetaminophen',
  'sertraline',
  'escitalopram',
  'fluoxetine',
  'amitriptyline',
  'zolpidem',
  'alprazolam',
  'clonazepam',
  'melatonin',
  'allopurinol',
  'tramadol',
  'gabapentin',
  'amoxicillin',
  'azithromycin',
  'ursodeoxycholic',
  'berberine',
  'orlistat',
];
const DRUG_RE = new RegExp(`\\b(?:${DRUG_NAMES.join('|')})\\b`, 'i');

/** Words that make a plan line a diagnosis, a cure or an instruction about someone's medicines. */
const CLAIM_PATTERNS: RegExp[] = [
  // Shared with SafetyService (P-W12-3): you are/were diagnosed, suffer, you have <condition>, results show.
  ...DIAGNOSIS_CLAIM_PATTERNS,
  /\bdiagnos(?:is|ed|e|es|ing)\b/i,
  /\b(?:cure|cures|cured|curing|guarantee[sd]?)\b/i,
  /\b(?:stop|skip|reduce|increase|change)\s+(?:taking\s+)?(?:your\s+)?(?:medic\w*|tablets?|pills?|insulin)\b/i,
  /\binstead\s+of\s+(?:your\s+)?(?:medic\w*|tablets?|pills?|insulin)\b/i,
  /\bconfirmed\s+(?:diagnosis|case)\b/i,
];

/** True when the text names a drug or gives a dose. */
export function containsMedicationContent(text: string): boolean {
  return DRUG_RE.test(text) || DOSE_PATTERNS.some((p) => p.test(text));
}

/** True when the text diagnoses, promises a cure or tells the reader what to do with medicines. */
export function containsClinicalClaim(text: string): boolean {
  return CLAIM_PATTERNS.some((p) => p.test(text));
}

/** Prefix for a line that serves none of the eight domains (a safety line). */
export const GENERAL_KEY_PREFIX = 'general';

const SNAKE_CASE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

/**
 * The shape an item_key must have: `<domain>_<slug>` for one of the eight domains (the health
 * map assigns a line to a domain by that prefix), `general_<slug>`, or exactly the reserved
 * prescription placeholder key. Anything else is refused with the reason, never repaired.
 */
export function itemKeyProblem(key: string): string | null {
  if (!SNAKE_CASE.test(key)) return 'item_key must be lowercase snake_case';
  if (key === PRESCRIPTION_PLACEHOLDER.item_key) return null;
  for (const prefix of [...RRO_DOMAINS, GENERAL_KEY_PREFIX]) {
    if (key.startsWith(`${prefix}_`)) return null;
  }
  return `item_key must start with a domain (${RRO_DOMAINS.join(', ')}) or general_ followed by a slug`;
}

export const draftItemSchema = z
  .object({
    item_key: z
      .string()
      .min(1)
      .max(120)
      .superRefine((key, ctx) => {
        const problem = itemKeyProblem(key);
        if (problem) ctx.addIssue({ code: 'custom', message: problem });
      }),
    label: z.string().trim().min(1).max(200),
    category: z.enum(DRAFT_CATEGORIES),
    frequency: z.enum(DRAFT_FREQUENCIES),
    target_count: z.number().int().min(1).max(100),
    instructions: z.string().trim().min(1).max(600).optional(),
    clinician_to_complete: z.literal(true).optional(),
  })
  .strict();

export const MAX_DRAFT_ITEMS = 24;

export type ItemsVerdict =
  | { ok: true; items: DraftItem[] }
  | { ok: false; reason: 'invalid_output'; detail: string };

const reject = (detail: string): ItemsVerdict => ({
  ok: false,
  reason: 'invalid_output',
  detail: detail.slice(0, 200),
});

const isPlaceholder = (item: DraftItem): boolean =>
  item.item_key === PRESCRIPTION_PLACEHOLDER.item_key &&
  item.label === PRESCRIPTION_PLACEHOLDER.label &&
  item.category === 'prescription' &&
  item.frequency === PRESCRIPTION_PLACEHOLDER.frequency &&
  item.target_count === PRESCRIPTION_PLACEHOLDER.target_count &&
  item.clinician_to_complete === true &&
  item.instructions === undefined;

/**
 * Validate a list of draft items. Nothing is repaired: an item that breaks a rule rejects
 * the whole list, and the caller falls back or refuses.
 *
 * `allowPlaceholder` is true only for the final list the service assembles (items plus the
 * placeholder); the generators' own output must not contain a prescription line at all.
 */
export function validateDraftItems(
  raw: unknown,
  options: { allowPlaceholder?: boolean } = {},
): ItemsVerdict {
  const parsed = z.array(draftItemSchema).min(1).max(MAX_DRAFT_ITEMS).safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return reject(`item shape: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim());
  }
  const items = parsed.data as DraftItem[];

  const seen = new Set<string>();
  let placeholders = 0;
  for (const [index, item] of items.entries()) {
    if (seen.has(item.item_key)) return reject(`item ${index}: duplicate item_key`);
    seen.add(item.item_key);

    if (item.category === 'prescription' || item.clinician_to_complete) {
      // The placeholder, byte for byte, or nothing: no AI-written prescription content.
      if (!options.allowPlaceholder || !isPlaceholder(item)) {
        return reject(`item ${index}: the AI may not write a prescription line`);
      }
      placeholders += 1;
      continue;
    }

    if (item.item_key === PRESCRIPTION_PLACEHOLDER.item_key) {
      return reject(`item ${index}: the placeholder key is reserved`);
    }

    const text = `${item.item_key.replaceAll('_', ' ')} ${item.label} ${item.instructions ?? ''}`;
    if (containsMedicationContent(text)) {
      return reject(`item ${index}: medication name or dose`);
    }
    if (containsClinicalClaim(text)) {
      return reject(`item ${index}: diagnosis, cure or medicine-instruction wording`);
    }
  }
  if (placeholders > 1) return reject('more than one prescription placeholder');
  if (options.allowPlaceholder && placeholders !== 1) {
    return reject('the prescription placeholder is missing');
  }
  return { ok: true, items };
}

/** The final list: the generator's items plus the one placeholder the lead clinician completes. */
export function withPrescriptionPlaceholder(items: DraftItem[]): DraftItem[] {
  return [...items, { ...PRESCRIPTION_PLACEHOLDER }];
}

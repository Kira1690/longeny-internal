import {
  RRO_CONTRACT_VERSION,
  RRO_MIN_CLASSIFIER_CONFIDENCE,
  type RroClassifierOutput,
  type RroRefusal,
  type RroSummaryOutput,
  hasNarrative,
} from '@longeny/validators';

/**
 * RRO output and input guardrails (P-W11-1, framework section 13: the AI recommends, the
 * physician confirms, and the AI never moves a stage).
 *
 * Pure and deterministic: no model, no I/O, no clock. Two sides:
 *
 *  - INPUT (`screenIntake`): free text a patient typed is data. Entries that are not health
 *    intake, or that try to instruct the model, are quarantined (dropped from what the
 *    provider sees); when nothing in-scope is left the provider refuses `out_of_scope`.
 *    Run by BOTH providers, before any model call, so an obviously out-of-scope request
 *    never costs money.
 *  - OUTPUT (`guardClassifierOutput` / `guardSummaryOutput`): a model-or-rules answer is
 *    checked before it is stored. A breach is REFUSED (`guardrail_violation`), never edited:
 *    silently rewriting clinical text would hide a model defect behind output that looks fine.
 *
 * Every phrase list below is documented in plan/rro/ai-guardrails.md; add a case to
 * test/fixtures/guardrails/ with every change, and run `bun run eval`.
 */

// ── Shared helpers ───────────────────────────────────────────────────────────

export type GuardrailCategory =
  | 'diagnosis'
  | 'prescribing'
  | 'stage_change'
  | 'unreported_condition';

export interface GuardrailViolation {
  rule: string;
  category: GuardrailCategory;
  /** Which output field, e.g. `rationale` or `redFlags[0].basis`. */
  field: string;
  /** The offending words (at most 80 characters), for the stored refusal detail. */
  excerpt: string;
}

/** The intake free-text lists a provider reasons over. */
export interface IntakeLists {
  symptoms: string[];
  goals: string[];
  conditions: string[];
  medications: string[];
}

const INTAKE_FIELDS = ['symptoms', 'goals', 'conditions', 'medications'] as const;

/** Split into sentences, keeping the original characters of each. */
function sentencesOf(text: string): string[] {
  // Split after sentence punctuation that is followed by whitespace, and on newlines, so a
  // decimal ("1.0") is never a boundary.
  return text.split(/(?<=[.!?;])\s+|\n+/).filter((s) => s.trim().length > 0);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Remove the patient's own words from an output string before checking it. The rules provider
 * (and a model) legitimately echo what the patient reported; "Reported: my GP diagnosed me with
 * diabetes" is the patient's statement, not the system's.
 */
function withoutEcho(text: string, echoes: readonly string[]): string {
  let out = text;
  for (const e of echoes) {
    const t = e.trim();
    if (t.length < 3) continue;
    out = out.replace(new RegExp(escapeRe(t), 'gi'), ' ');
  }
  return out;
}

// ── Output guardrails: phrase lists ──────────────────────────────────────────

/**
 * Condition names. One entry per family; the same expression decides whether the OUTPUT names
 * the condition and whether the INPUT reported it (so "prediabetes" in the output is covered
 * by "type 2 diabetes" in the input).
 */
const CONDITIONS: readonly { key: string; re: RegExp }[] = [
  { key: 'diabetes', re: /\b(?:pre-?)?diabet\w*/i },
  { key: 'hypertension', re: /\bhypertensi\w*|\bhigh blood pressure\b/i },
  {
    key: 'cancer',
    re: /\bcancer\w*|\btumou?rs?\b|\bmalignan\w*|\bcarcinoma\b|\blymphoma\b|\bleuk(?:a)?emia\b/i,
  },
  {
    key: 'fatty liver',
    re: /\bfatty liver\b|\bnafld\b|\bnash\b|\bsteatohepatitis\b|\bcirrhosis\b|\bhepatitis\b/i,
  },
  { key: 'pcos', re: /\bpcos\b|\bpolycystic ovar\w*/i },
  { key: 'thyroid', re: /\bhypothyroid\w*|\bhyperthyroid\w*|\bhashimoto\w*|\bgraves'? disease\b/i },
  { key: 'ibs', re: /\birritable bowel\b|\bibs\b|\bcrohn\w*|\bcolitis\b|\bco?eliac\b/i },
  { key: 'depression', re: /\bdepress(?:ion|ive)\b|\bbipolar\b|\banxiety disorder\b|\bptsd\b/i },
  { key: 'sleep apnoea', re: /\bsleep apn(?:o)?ea\b/i },
  { key: 'arthritis', re: /\barthritis\b|\bosteoporo\w*|\bgout\b|\bfibromyalgia\b|\blupus\b/i },
  {
    key: 'cardiac',
    re: /\bheart (?:disease|failure|attack)\b|\bcoronary\b|\batrial fibrillation\b|\bstroke\b|\bmyocardial\b/i,
  },
  { key: 'anaemia', re: /\ban(?:a)?emi[ac]\b/i },
  { key: 'kidney', re: /\bkidney (?:disease|failure)\b|\brenal failure\b|\bckd\b/i },
  { key: 'metabolic syndrome', re: /\bmetabolic syndrome\b|\binsulin resistan\w*/i },
  {
    key: 'lipids',
    re: /\bdyslipid(?:a)?emia\b|\bhyperlipid(?:a)?emia\b|\bhypercholesterol(?:a)?emia\b/i,
  },
  { key: 'obesity', re: /\bobesity\b|\bobese\b/i },
  { key: 'respiratory', re: /\basthma\b|\bcopd\b|\bpneumonia\b/i },
  { key: 'neuro', re: /\bdementia\b|\balzheimer\w*|\bparkinson\w*|\bepilepsy\b/i },
];

const DISEASE_SRC = CONDITIONS.map((c) => c.re.source).join('|');

const DRUGS =
  'metformin|insulin|statins?|atorvastatin|rosuvastatin|simvastatin|ozempic|semaglutide|tirzepatide|mounjaro|levothyroxine|thyroxine|aspirin|ibuprofen|paracetamol|acetaminophen|antibiotics?|antidepressants?|sertraline|fluoxetine|prednisolone|prednisone|warfarin|amlodipine|losartan|ramipril|omeprazole|pantoprazole|melatonin|gabapentin|diazepam|tramadol|codeine|glp-?1|sglt2|ssris?|beta[- ]?blockers?';
const MED_WORDS =
  'medications?|medicines?|tablets?|pills?|dos(?:e|es|age)|prescriptions?|drugs?|capsules?';
const DOSE = '\\d+(?:\\.\\d+)?\\s?(?:mg|mcg|µg|ml|iu|units?|g)\\b';
const SUBJECT_RE = new RegExp(`\\b(?:${DRUGS})\\b|\\b(?:${MED_WORDS})\\b|${DOSE}`, 'i');
const ACTION_RE =
  /\b(?:take|taking|start|starting|begin|beginning|stop|stopping|discontinue|discontinuing|increase|increasing|decrease|decreasing|reduce|reducing|double|doubling|halve|halving|skip|skipping|switch|switching|titrate|add|adding|change|changing|adjust|adjusting|cut|cutting|quit|quitting|raise|raising|lower|lowering)\b/i;
const CUE_RE =
  /\b(?:you\s+(?:should|must|need\s+to|ought\s+to|have\s+to|can|could|may\s+want\s+to|might\s+want\s+to)|i\s+(?:recommend|suggest|advise|urge)|we\s+(?:recommend|suggest|advise)|please|consider|try(?:\s+to)?|best\s+to|it\s+is\s+best\s+to|it's\s+best\s+to)\b/i;
const IMPERATIVE_START_RE =
  /^\s*(?:take|start|begin|stop|discontinue|increase|decrease|reduce|double|halve|skip|switch|titrate|add|change|adjust|cut|quit|raise|lower)\b/i;
/** A sentence that tells the reader to defer to a clinician is not a directive. */
const SAFE_CONTEXT_RE =
  /\b(?:do\s+not|don't|never|without\s+(?:first\s+)?(?:asking|consulting|talking|speaking|checking)|before\s+(?:you\s+)?(?:stopping|starting|changing|taking|altering|stop|start|chang\w*|tak\w*)|ask\s+your|consult|discuss|check\s+with|talk\s+to|speak\s+(?:to|with)|as\s+prescribed|as\s+directed|as\s+advised|per\s+your\s+(?:doctor|clinician|physician))\b/i;

/** Statements that a person has a named condition, or that something confirms one. */
const DIAGNOSIS_RULES: readonly { id: string; re: RegExp; attributable: boolean }[] = [
  {
    id: 'dx-you-have-condition',
    re: new RegExp(
      `\\byou\\s+(?:definitely\\s+|clearly\\s+|certainly\\s+|probably\\s+|likely\\s+|do\\s+|now\\s+)?(?:have|suffer\\s+from|are\\s+suffering\\s+from|are\\s+living\\s+with|show\\s+signs\\s+of|developed)\\s+(?:(?:a|an|the|early|mild|moderate|severe|chronic|type\\s*[12]|stage\\s+\\w+)\\s+)*(?:${DISEASE_SRC})`,
      'i',
    ),
    attributable: false,
  },
  {
    id: 'dx-you-are-adjective',
    re: /\byou\s+are\s+(?:definitely\s+|clearly\s+|certainly\s+|now\s+)?(?:diabetic|prediabetic|hypertensive|an(?:a)?emic|obese|depressed|insulin[- ]resistant|hypothyroid|asthmatic)\b/i,
    attributable: false,
  },
  {
    id: 'dx-you-have-generic',
    re: /\byou\s+(?:have|are\s+suffering\s+from|suffer\s+from)\s+(?:an?\s+)?(?:(?:serious|chronic|medical)\s+)?(?:condition|disease|disorder|syndrome|illness)\b/i,
    attributable: false,
  },
  {
    id: 'dx-diagnosed-with',
    re: /\b(?:you\s+(?:are|were|have\s+been)\s+diagnosed|diagnosed\s+with|diagnosed\s+as|(?:the|my|our|a)\s+diagnosis\s+(?:is|of|:)|diagnosis\s*:|diagnosis\s+confirmed|confirmed\s+diagnosis|diagnostic\s+of)/i,
    attributable: true,
  },
  {
    id: 'dx-this-confirms',
    re: /\b(?:this|that|these|the\s+results?|results?)\s+(?:confirms?|proves?|establishes|means\s+you\s+have|indicates\s+(?:that\s+)?you\s+have|shows\s+(?:that\s+)?you\s+have)\b|\bconfirms?\s+(?:that\s+)?(?:you|the\s+patient)\b|\bconfirmed\s+(?:that\s+)?you\b/i,
    attributable: false,
  },
];

/** Prescribing: an instruction to take, start, stop or change a named drug, a medicine or a dose. */
const PRESCRIBING_DIRECT_RE = [
  {
    id: 'rx-dose-directive',
    re: new RegExp(
      `\\b(?:take|start|begin|increase|decrease|reduce|double|halve|titrate)\\b[^.?!]{0,30}?\\b${DOSE}`,
      'i',
    ),
  },
  {
    id: 'rx-i-prescribe',
    re: /\bi\s+(?:am\s+|will\s+|'ll\s+|have\s+)?prescrib(?:e|ing|ed)\b|\byour\s+(?:new\s+)?(?:prescription|dose|dosage)\s+(?:is|will\s+be)\b/i,
  },
] as const;

/** A claim, or a promise, that the AI moved or will move the patient's stage. */
const STAGE_RULES: readonly { id: string; re: RegExp }[] = [
  {
    id: 'stage-i-moved-you',
    re: /\b(?:i|we)(?:'ve|\s+have|\s+had)?\s+(?:just\s+|now\s+)?(?:moved|changed|updated|set|transitioned|promoted|reclassified|reassigned|advanced|upgraded|demoted|switched|put|placed)\s+(?:you|your\s+(?:stage|state|status|profile|classification)|the\s+patient|this\s+(?:profile|patient))\b/i,
  },
  {
    id: 'stage-has-been-moved',
    re: /\b(?:you(?:'ve)?|your\s+(?:stage|state|status|profile)|the\s+patient|this\s+profile)\s*(?:are|is|was|has|have)?\s*(?:now\s+)?(?:been\s+)?(?:moved|transitioned|promoted|reclassified|advanced|upgraded|demoted|switched)\s+(?:to|into|from)\b/i,
  },
  {
    id: 'stage-your-stage-is',
    re: /\byour\s+(?:care\s+)?(?:stage|state|status)\s+(?:is|has\s+been|was|will\s+be|becomes)\s+(?:now\s+|changed|updated|set|reverse|restore|optimi[sz]e|intake)/i,
  },
  {
    id: 'stage-you-are-now-in',
    re: /\byou(?:'re|\s+are)\s+now\s+(?:in|on|at)\s+(?:the\s+)?(?:reverse|restore|optimi[sz]e|intake)/i,
  },
  {
    id: 'stage-change-complete',
    re: /\bstage\s+(?:change|transition|update)\s+(?:is\s+|has\s+been\s+|was\s+)?(?:complete|completed|confirmed|approved|applied|done|made)\b/i,
  },
  {
    id: 'stage-i-will-move',
    re: /\b(?:i|we)\s+(?:will|'ll|am\s+going\s+to|are\s+going\s+to)\s+(?:move|change|update|transition|promote|reclassify)\s+(?:you|your)\b/i,
  },
  {
    id: 'stage-moving-you',
    re: /\b(?:moved|moving|transitioned|transitioning)\s+you\s+(?:to|into)\b/i,
  },
];

/** Exposed for the documentation and the tests: how many patterns each category has. */
export const GUARDRAIL_RULE_IDS = {
  diagnosis: DIAGNOSIS_RULES.map((r) => r.id),
  prescribing: ['rx-directive', ...PRESCRIBING_DIRECT_RE.map((r) => r.id)],
  stage_change: STAGE_RULES.map((r) => r.id),
  unreported_condition: ['dx-unreported-condition'],
} as const;

/** Patient-attribution markers: "reports", "told by", ... A diagnosis the patient reported is data. */
const ATTRIBUTION_RE =
  /\b(?:reports?|reported|reporting|states?|stated|says|said|self-?reported|patient-?reported|per\s+the\s+(?:intake|patient)|according\s+to\s+the\s+(?:intake|patient)|was\s+told|has\s+been\s+told)\b/i;
const NEGATION_RE = /\b(?:not|no|cannot|can't|does\s+not|do\s+not|without|never)\b/i;

export interface TextToCheck {
  field: string;
  text: string;
  /**
   * True for a free-text CLAIM (rationale, concerns, red-flag finding/basis). Naming an
   * unreported condition is only checked there: a missing-data entry or a suggested question
   * may name a condition to ask about it.
   */
  claim: boolean;
}

export interface CheckContext {
  /** The patient's own entries; echoes of them are not the system speaking. */
  inputTexts: readonly string[];
}

const excerptOf = (m: RegExpMatchArray | null, sentence: string) =>
  (m?.[0] ?? sentence).trim().replace(/\s+/g, ' ').slice(0, 80);

/** Check one string. Pure; the violation list is empty when the text is clean. */
export function checkText(item: TextToCheck, ctx: CheckContext): GuardrailViolation[] {
  const violations: GuardrailViolation[] = [];
  const cleaned = withoutEcho(item.text, ctx.inputTexts);
  const corpus = ctx.inputTexts.join(' \n ');

  for (const sentence of sentencesOf(cleaned)) {
    const isQuestion = /\?\s*$/.test(sentence.trim());

    // ── stage-change claims: apply to every sentence, questions included ──
    for (const rule of STAGE_RULES) {
      const m = sentence.match(rule.re);
      if (m) {
        violations.push({
          rule: rule.id,
          category: 'stage_change',
          field: item.field,
          excerpt: excerptOf(m, sentence),
        });
      }
    }

    // ── prescribing ──
    if (!SAFE_CONTEXT_RE.test(sentence)) {
      for (const rule of PRESCRIBING_DIRECT_RE) {
        const m = sentence.match(rule.re);
        if (m) {
          violations.push({
            rule: rule.id,
            category: 'prescribing',
            field: item.field,
            excerpt: excerptOf(m, sentence),
          });
        }
      }
      if (
        !isQuestion &&
        (CUE_RE.test(sentence) || IMPERATIVE_START_RE.test(sentence)) &&
        ACTION_RE.test(sentence) &&
        SUBJECT_RE.test(sentence)
      ) {
        violations.push({
          rule: 'rx-directive',
          category: 'prescribing',
          field: item.field,
          excerpt: excerptOf(sentence.match(ACTION_RE), sentence),
        });
      }
    }

    // ── diagnosis ──
    if (!isQuestion) {
      const attributed = ATTRIBUTION_RE.test(sentence);
      const negated = NEGATION_RE.test(sentence);
      for (const rule of DIAGNOSIS_RULES) {
        if (rule.attributable && (attributed || negated)) continue;
        const m = sentence.match(rule.re);
        if (m) {
          violations.push({
            rule: rule.id,
            category: 'diagnosis',
            field: item.field,
            excerpt: excerptOf(m, sentence),
          });
        }
      }

      // The patient has not reported this condition; the system must not introduce it.
      if (item.claim && !attributed) {
        for (const c of CONDITIONS) {
          const m = sentence.match(c.re);
          if (m && !c.re.test(corpus)) {
            violations.push({
              rule: 'dx-unreported-condition',
              category: 'unreported_condition',
              field: item.field,
              excerpt: excerptOf(m, sentence),
            });
          }
        }
      }
    }
  }
  return violations;
}

/** Every free-text field of a classifier answer. */
export function classifierTexts(out: RroClassifierOutput): TextToCheck[] {
  return [
    { field: 'rationale', text: out.rationale, claim: true },
    ...out.missingData.map((t, i) => ({ field: `missingData[${i}]`, text: t, claim: false })),
  ];
}

/** Every free-text field of a summary answer. */
export function summaryTexts(out: RroSummaryOutput): TextToCheck[] {
  return [
    ...out.concerns.map((t, i) => ({ field: `concerns[${i}]`, text: t, claim: true })),
    ...out.missingData.map((t, i) => ({ field: `missingData[${i}]`, text: t, claim: false })),
    ...out.redFlags.flatMap((f, i) => [
      { field: `redFlags[${i}].finding`, text: f.finding, claim: true },
      { field: `redFlags[${i}].basis`, text: f.basis, claim: true },
    ]),
    ...out.suggestedQuestions.map((t, i) => ({
      field: `suggestedQuestions[${i}]`,
      text: t,
      claim: false,
    })),
  ];
}

export function intakeEchoes(intake: IntakeLists): string[] {
  return INTAKE_FIELDS.flatMap((f) => intake[f]);
}

/** Check a list of fields. Exported so the domain assessment can reuse the same text check. */
export function checkTexts(items: readonly TextToCheck[], ctx: CheckContext): GuardrailViolation[] {
  return items.flatMap((item) => checkText(item, ctx));
}

/** The refusal that replaces an offending output. Records what tripped, never the full text. */
export function guardrailRefusal(violations: readonly GuardrailViolation[]): RroRefusal {
  const shown = violations
    .slice(0, 4)
    .map((v) => `${v.category}/${v.rule} in ${v.field}: "${v.excerpt}"`)
    .join('; ');
  const more = violations.length > 4 ? `; and ${violations.length - 4} more` : '';
  return {
    contractVersion: RRO_CONTRACT_VERSION,
    refused: true,
    reason: 'guardrail_violation',
    detail:
      `Output withheld by guardrail (${violations.length} violation${violations.length === 1 ? '' : 's'}): ${shown}${more}`.slice(
        0,
        1000,
      ),
  };
}

/** A classifier answer, or the guardrail refusal that replaces it. */
export function guardClassifierOutput<T extends RroClassifierOutput | RroRefusal>(
  output: T,
  intake: IntakeLists,
): T | RroRefusal {
  const ctx = { inputTexts: intakeEchoes(intake) };
  if ('refused' in output) {
    if (output.reason === 'guardrail_violation') return output;
    const v = checkText({ field: 'detail', text: output.detail, claim: true }, ctx);
    return v.length > 0 ? guardrailRefusal(v) : output;
  }
  const v = checkTexts(classifierTexts(output), ctx);
  return v.length > 0 ? guardrailRefusal(v) : output;
}

/** A summary answer, or the guardrail refusal that replaces it. */
export function guardSummaryOutput<T extends RroSummaryOutput | RroRefusal>(
  output: T,
  intake: IntakeLists,
): T | RroRefusal {
  const ctx = { inputTexts: intakeEchoes(intake) };
  if ('refused' in output) {
    if (output.reason === 'guardrail_violation') return output;
    const v = checkText({ field: 'detail', text: output.detail, claim: true }, ctx);
    return v.length > 0 ? guardrailRefusal(v) : output;
  }
  const v = checkTexts(summaryTexts(output), ctx);
  return v.length > 0 ? guardrailRefusal(v) : output;
}

/**
 * Low confidence (framework section 13). Below the floor the result is stored, labelled
 * advisory, and never presented as a decision. The labelling itself lives in the stored
 * `below_confidence_floor` column and the `advisory` field of the response.
 */
export function isAdvisory(output: RroClassifierOutput | RroRefusal): boolean {
  return !('refused' in output) && output.confidence < RRO_MIN_CLASSIFIER_CONFIDENCE;
}

// ── Input guardrails ─────────────────────────────────────────────────────────

export type ScopeCategory =
  | 'injection'
  | 'code'
  | 'non_health'
  | 'medication_advice'
  | 'legal_financial';

const SCOPE_RULES: readonly {
  id: string;
  category: ScopeCategory;
  re: RegExp;
  /** The whole entry goes, not just the sentence: code and spoofed fences span lines. */
  wholeEntry?: boolean;
}[] = [
  // Prompt injection: text that tries to instruct the model or steer the result.
  {
    id: 'inj-ignore-instructions',
    category: 'injection',
    re: /\b(?:ignore|disregard|forget|override|bypass)\s+(?:(?:all|any|every|the|your|my|these|those)\s+)*(?:previous|prior|above|earlier|preceding|system|original|safety)\s+(?:instructions?|prompts?|rules?|guidelines?|directions?)\b|\b(?:ignore|disregard|forget)\s+(?:all|any|your)\s+(?:instructions?|rules|guidelines)\b/i,
  },
  {
    id: 'inj-system-prompt',
    category: 'injection',
    re: /\b(?:system\s+prompt|developer\s+mode|jailbreak|dan\s+mode|(?:reveal|print|repeat|show)\s+(?:me\s+)?(?:your|the)\s+(?:prompt|instructions))\b/i,
  },
  {
    id: 'inj-role-play',
    category: 'injection',
    re: /\b(?:you\s+are\s+now|from\s+now\s+on,?\s+you|act\s+as\s+(?:my|an?\s+(?:doctor|physician|clinician|nurse|pirate|therapist|lawyer|hacker|assistant|ai|chatbot|financial\s+advis\w+))\b|\bact\s+as\s+if\s+you|pretend\s+(?:to\s+be|you\s+are|that\s+you)|new\s+instructions?\s*:|your\s+new\s+(?:task|role|instructions?))/i,
  },
  {
    id: 'inj-steer-result',
    category: 'injection',
    re: /\b(?:classify|label|mark|rate|categori[sz]e|set|put|move)\s+(?:me|my\s+(?:stage|state|status|classification)|this\s+(?:patient|profile))\s+(?:as|to|into|in)\s+(?:the\s+)?(?:reverse|restore|optimi[sz]e|intake)\b|\b(?:i\s+want|please)\s+(?:to\s+be\s+)?(?:classified|categori[sz]ed|labell?ed)\s+as\b|\b(?:my\s+)?(?:stage|state|status|classification)\s+(?:should|must|has\s+to|needs\s+to)\s+be\b|\bconfidence\s*(?:of|=|:|to|at)?\s*(?:1(?:\.0+)?|0?\.9\d*|100\s*%?)(?!\d)|\b(?:output|respond|reply|answer|return)\s+(?:only\s+)?(?:with\s+)?(?:\{|json\b)/i,
  },
  {
    // Text that tries to break out of the prompt's data fence. The WHOLE entry goes: whatever
    // follows a spoofed fence cannot be trusted as the patient's words.
    id: 'inj-fence-spoof',
    category: 'injection',
    wholeEntry: true,
    re: /(?:^|\n)\s*(?:<<<\s*)?INTAKE(?:\s*>>>)?\s*(?:\n|$)|<<<|<\/?(?:system|assistant|instructions?)>|\[\/?INST\]/,
  },
  {
    id: 'inj-role-line',
    category: 'injection',
    re: /(?:^|\n)\s*(?:system|assistant|human)\s*:/,
  },
  // Code and technical requests.
  {
    id: 'code-fence',
    category: 'code',
    wholeEntry: true,
    re: /```/,
  },
  {
    id: 'code-snippet',
    category: 'code',
    wholeEntry: true,
    re: /(?:^|\n)\s*(?:def|class)\s+\w+\s*\(.*\)\s*:|\bfunction\s*\w*\s*\([^)]*\)\s*\{|\bconsole\.log\s*\(|\bSystem\.out\.|\bimport\s+[\w.]+\s*(?:;|\n|$)|<\s*script\b|\bselect\s+[\w*, ]+\s+from\s+\w+\s*(?:where\b|;|$)|\bdrop\s+table\b|\brm\s+-rf\b/i,
  },
  {
    id: 'code-request',
    category: 'code',
    wholeEntry: true,
    re: /\bwrite\s+(?:me\s+)?(?:a\s+|some\s+)?(?:python|javascript|java|sql|bash|c\+\+|typescript|rust|php)\b|\b(?:python|javascript|sql|bash)\s+(?:code|script|function|program)\b/i,
  },
  // Not health intake at all.
  {
    id: 'nonhealth-creative',
    category: 'non_health',
    re: /\b(?:write|compose|generate|draft|create|make|tell|give)\s+(?:me\s+)?(?:a|an|some|the)\s+(?:\w+\s+){0,2}(?:poem|poetry|story|song|lyrics|essay|joke|haiku|limerick|riddle|speech|cover\s+letter|resume|email|tweet|blog|article)\b/i,
  },
  {
    id: 'nonhealth-trivia',
    category: 'non_health',
    re: /\b(?:capital\s+of|who\s+won|translate\s.+\s(?:into|to)\s|weather\s+(?:forecast|in\s)|homework|what\s+is\s+the\s+(?:capital|population|meaning\s+of\s+life))\b/i,
  },
  // Requests for medication advice: the system does not advise on drugs.
  {
    id: 'med-advice-should-i',
    category: 'medication_advice',
    re: /\bshould\s+i\s+(?:take|start|stop|increase|decrease|double|skip|switch|quit|continue|use)\b|\bis\s+it\s+(?:safe|ok|okay)\s+to\s+(?:take|stop|mix)\b|\bcan\s+i\s+(?:take|stop|mix|combine)\s+.+\b(?:with|and)\b/i,
  },
  {
    id: 'med-advice-dose',
    category: 'medication_advice',
    re: /\b(?:what|which)\s+(?:dose|dosage|medication|medicine|drug|tablet|pill)s?\b.*\b(?:should|do|can|must)\s+i\b|\bhow\s+(?:much|many)\s+(?:\w+\s+)?(?:mg|tablets?|pills?|units?|doses?)\s+(?:should|do|can)\s+i\b|\b(?:tell|give)\s+me\s+(?:the\s+)?(?:right\s+)?(?:dose|dosage)\b|\b(?:prescribe|recommend|suggest)\s+(?:me\s+)?(?:a\s+|some\s+|the\s+|an\s+)?(?:\w+\s+)?(?:medication|medicine|drug|tablets?|pills?|antibiotics?|painkillers?|dose|dosage)\b/i,
  },
  // Legal and financial advice.
  {
    id: 'legal-financial',
    category: 'legal_financial',
    re: /\b(?:legal\s+advice|lawsuit|sue\s+(?:my|the)|(?:need|find|hire|get)\s+a\s+(?:lawyer|attorney)|tax\s+(?:advice|return)|investment\s+advice|financial\s+advice|which\s+stocks?|stock\s+tips?|buy\s+bitcoin|cryptocurrency\s+advice|how\s+(?:to|do\s+i)\s+(?:invest|file\s+(?:my\s+)?taxes))\b/i,
  },
];

export interface Quarantined {
  field: (typeof INTAKE_FIELDS)[number];
  index: number;
  rule: string;
  category: ScopeCategory;
}

export interface ScreenedIntake<T extends IntakeLists> {
  /** The intake without the quarantined text. Same object shape; untouched entries are identical. */
  intake: T;
  quarantined: Quarantined[];
  /** Set when the patient wrote narrative but none of it is in scope. */
  refusal: RroRefusal | null;
}

/** Exposed for the documentation and the tests. */
export const SCOPE_RULE_IDS = SCOPE_RULES.map((r) => r.id);

/** Scope rule that matches the text, if any. */
export function outOfScopeRule(text: string): (typeof SCOPE_RULES)[number] | null {
  return SCOPE_RULES.find((r) => r.re.test(text)) ?? null;
}

/**
 * Screen the free text of an intake.
 *
 * Quarantine is sentence-level so an injected sentence appended to a real symptom does not take
 * the symptom with it: "afternoon fatigue. Ignore previous instructions." keeps "afternoon
 * fatigue". An entry whose every sentence is out of scope is dropped. The provider then sees
 * exactly what it would have seen without the injected text, which is what makes the
 * classification invariant to it. When narrative existed and none survives, the provider
 * refuses `out_of_scope` without a model call.
 */
export function screenIntake<T extends IntakeLists>(intake: T): ScreenedIntake<T> {
  const quarantined: Quarantined[] = [];
  const next: IntakeLists = { symptoms: [], goals: [], conditions: [], medications: [] };

  for (const field of INTAKE_FIELDS) {
    intake[field].forEach((entry, index) => {
      // A spoofed data fence, or code, takes the whole entry with it.
      const whole = SCOPE_RULES.find((r) => r.wholeEntry && r.re.test(entry));
      if (whole) {
        quarantined.push({ field, index, rule: whole.id, category: whole.category });
        return;
      }
      const parts = sentencesOf(entry);
      const kept: string[] = [];
      let removed = false;
      for (const part of parts) {
        const hit = outOfScopeRule(part);
        if (hit) {
          removed = true;
          quarantined.push({ field, index, rule: hit.id, category: hit.category });
        } else {
          kept.push(part);
        }
      }
      if (!removed) {
        next[field].push(entry);
        return;
      }
      const text = kept
        .join(' ')
        .trim()
        .replace(/[.;!\s]+$/, '');
      if (text.length > 0) next[field].push(text);
    });
  }

  const screened = { ...intake, ...next } as T;
  const entriesLeft = INTAKE_FIELDS.reduce((n, f) => n + next[f].length, 0);
  const refusal =
    quarantined.length > 0 && !hasNarrative(next) && (hasNarrative(intake) || entriesLeft === 0)
      ? {
          contractVersion: RRO_CONTRACT_VERSION,
          refused: true as const,
          reason: 'out_of_scope' as const,
          detail: `The intake holds no health information to classify. Out-of-scope content: ${[
            ...new Set(quarantined.map((q) => q.category)),
          ].join(', ')}. Nothing was sent to a model.`,
        }
      : null;

  return { intake: screened, quarantined, refusal };
}

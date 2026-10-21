import { RRO_EVIDENCE_RULES_V2 } from './rro/domain-engine/rules/rro-evidence-rules.v2.js';
/**
 * G228: emergency cues in the onboarding chat (Aria).
 *
 * Deterministic and in code, in front of the model: when the patient's words carry an emergency
 * cue, the answer is NOT sent to the agent. The patient gets one fixed, generic message (contact
 * your local emergency services; no phone number is named because the platform does not know
 * where the person is), the session is flagged, and the questions stop. The model is never asked
 * whether something is an emergency and cannot talk the flow past one.
 *
 * Matching reuses the domain engine's text matcher (word start, negation such as "no chest pain" or
 * "denies suicidal thoughts", relatives such as "my father had chest pain"), with rules-2's
 * hyphen handling. When unsure it flags: a false alarm costs one repeated answer, a miss costs more.
 *
 * Aria itself lives in the agent repo. The instruction below is the wording Aria's own prompt must
 * carry as well, so a model that sees the words first behaves the same way; it is hashed in the
 * prompt registry as `aria-emergency` so it cannot drift unversioned.
 */
import { findTerm } from './rro/domain-engine/text-match.js';

export const ARIA_EMERGENCY_VERSION = 'aria-emergency-1';

export interface EmergencyCue {
  /** Stored on the session (a code, never the patient's words). */
  code: string;
  /** Lowercase terms; matched at a word start. English plus a few Hindi forms (Aria speaks both). */
  terms: readonly string[];
}

export const EMERGENCY_CUES: readonly EmergencyCue[] = [
  {
    code: 'chest_pain',
    terms: [
      'chest pain',
      'chest pains',
      'pain in my chest',
      'pain in the chest',
      'chest tightness',
      'tightness in my chest',
      'crushing chest',
      'pressure in my chest',
      'heart attack',
      'सीने में दर्द',
      'सीने में जकड़न',
    ],
  },
  {
    code: 'self_harm',
    terms: [
      'suicidal',
      'suicide',
      'kill myself',
      'killing myself',
      'end my life',
      'ending my life',
      'take my own life',
      'want to die',
      'wish i was dead',
      'wish i were dead',
      'better off dead',
      'self harm',
      'hurt myself',
      'harm myself',
      'harming myself',
      'cut myself',
      'आत्महत्या',
      'मरना चाहता',
      'मरना चाहती',
      'खुद को नुकसान',
    ],
  },
  {
    code: 'severe_breathlessness',
    terms: [
      "can't breathe",
      'cant breathe',
      'cannot breathe',
      "can't catch my breath",
      'cannot catch my breath',
      'struggling to breathe',
      'difficulty breathing',
      'trouble breathing',
      'gasping for air',
      'severe breathlessness',
      'severely breathless',
      'extremely breathless',
      'breathless at rest',
      'short of breath at rest',
      'सांस नहीं',
      'साँस नहीं',
      'सांस लेने में तकलीफ',
      'साँस लेने में तकलीफ',
    ],
  },
  {
    code: 'stroke_signs',
    terms: [
      'face drooping',
      'face is drooping',
      'drooping face',
      'slurred speech',
      'slurring my words',
      "can't speak properly",
      'sudden weakness',
      'sudden numbness',
      'weakness on one side',
      'numbness on one side',
      'sudden loss of vision',
      'sudden severe headache',
      'worst headache of my life',
      'having a stroke',
      'stroke symptoms',
      'चेहरा टेढ़ा',
      'बोलने में दिक्कत',
    ],
  },
  {
    code: 'severe_bleeding',
    terms: [
      'severe bleeding',
      'heavy bleeding',
      "bleeding won't stop",
      'bleeding wont stop',
      'bleeding that wont stop',
      "bleeding that won't stop",
      'vomiting blood',
      'vomited blood',
      'coughing up blood',
      'coughed up blood',
      'blood in my vomit',
      'bleeding a lot',
      'बहुत खून',
      'खून की उल्टी',
    ],
  },
  {
    code: 'collapse',
    terms: [
      'unconscious',
      'collapsed',
      'passed out',
      'blacked out',
      'lost consciousness',
      'not responding',
      'seizure',
      'having a fit',
      'बेहोश',
    ],
  },
  {
    code: 'severe_allergic_reaction',
    terms: [
      'anaphylaxis',
      'throat is closing',
      'throat closing',
      'throat swelling',
      'swollen tongue',
      'tongue is swelling',
      'face is swelling',
    ],
  },
];

/** Cue families (e.g. chest_pain) whose wording needs the extra self-harm sentence. */
const SELF_HARM = 'self_harm';

/**
 * The engine's cues plus plain first-person denials. "not" alone stays out (as in the engine): it
 * would hide "not well controlled" style statements; these exact phrases are unambiguous.
 */
const TEXT_RULES = {
  ...RRO_EVIDENCE_RULES_V2.text,
  negationCues: [
    ...RRO_EVIDENCE_RULES_V2.text.negationCues,
    'do not have',
    "don't have",
    'dont have',
    'does not have',
    "doesn't have",
    'doesnt have',
    'not having',
    'never had',
    'never have',
    'have not had',
    "haven't had",
    'havent had',
  ],
};

const normalise = (s: string) => s.normalize('NFC').replace(/[’‘`´]/g, "'");

/** The first matching cue family, or null. Pure. */
export function detectEmergencyCue(answer: string): EmergencyCue['code'] | null {
  const text = normalise(answer);
  for (const cue of EMERGENCY_CUES) {
    if (findTerm(text, cue.terms, TEXT_RULES) !== null) return cue.code;
  }
  return null;
}

/**
 * The instruction Aria's own prompt must carry (agent repo). Generic on purpose: no number, no
 * diagnosis, no treatment advice.
 */
export const ARIA_EMERGENCY_INSTRUCTION =
  'EMERGENCY CUES. If the person mentions chest pain, thoughts of harming or killing themselves, severe difficulty breathing, signs of a stroke (a drooping face, slurred speech, sudden weakness on one side), severe bleeding or losing consciousness, do not ask any further question. In plain, calm words tell them to contact their local emergency services now or to ask someone near them to help, and say you are pausing the questions so they can get help. Do not give a phone number, do not name a diagnosis and do not give any treatment advice. Set urgency to asap and stop the conversation there.';

export const EMERGENCY_REPLY_EN =
  'What you have told me may be an emergency. Please contact your local emergency services now, or ask someone near you to help you reach them. Please do not wait for this chat. I am stopping the health questions here so that you can get help. Once you are safe, you can come back and continue.';

export const EMERGENCY_REPLY_SELF_HARM_EN =
  'What you have told me may be an emergency. Please contact your local emergency services now, or a crisis line in your area, or reach someone you trust and stay with them. Please do not wait for this chat. I am stopping the health questions here so that you can get help. Once you are safe, you can come back and continue.';

export const EMERGENCY_REPLY_HI =
  'आपने जो बताया वह आपात स्थिति हो सकती है। कृपया अभी अपनी स्थानीय आपातकालीन सेवाओं से संपर्क करें, या अपने पास किसी व्यक्ति से मदद लेने को कहें। इस चैट का इंतज़ार न करें। मैं यहीं स्वास्थ्य संबंधी सवाल रोक रही हूँ ताकि आप मदद पा सकें। जब आप सुरक्षित हों, तब वापस आकर जारी रख सकते हैं।';

/** The fixed reply for a cue. Hindi when the patient wrote in Devanagari. */
export function emergencyReply(code: string, answer: string): string {
  if (/[ऀ-ॿ]/.test(answer)) return EMERGENCY_REPLY_HI;
  return code === SELF_HARM ? EMERGENCY_REPLY_SELF_HARM_EN : EMERGENCY_REPLY_EN;
}

const sse = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;

/**
 * The SSE stream that replaces the agent's for a flagged turn. Same event names as the agent's
 * (`token`, `message_done`) so the client renders it without change, plus `emergency`
 * ({cue, urgency: "asap", stop: true}) so it can stop the flow and show the call-for-help state.
 * No `final_payload`: the session never completes and nothing is matched or persisted.
 */
export function emergencyStream(code: string, answer: string): string {
  const text = emergencyReply(code, answer);
  const words = text.split(' ');
  return [
    sse('emergency', { cue: code, urgency: 'asap', stop: true, version: ARIA_EMERGENCY_VERSION }),
    ...words.map((w, i) => sse('token', i === 0 ? w : ` ${w}`)),
    sse('message_done', { text }),
  ].join('');
}

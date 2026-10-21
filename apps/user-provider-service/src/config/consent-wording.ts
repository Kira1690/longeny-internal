/**
 * Every word a person reads in the verified-consent flow lives in THIS file, so that one
 * person can edit it without touching logic (VG-W13-1, owner: Vijay).
 *
 * ALL TEXT BELOW IS PROPOSED. The design (verified-consent-design.md section 4, decision 4) says
 * this email reaches an elderly person who was not expecting it, about their medical data, from
 * a company they have never heard of: it is the highest-risk copy in the product. The draft does
 * NOT go to a real person until whoever owns the clinical relationship has read it.
 *
 * Rules the wording must keep (the code and the tests rely on them):
 *  - never name a diagnosis, a report, a stage or any health data;
 *  - the first name of the account holder is the only personal detail;
 *  - the link is the only call to action; {LINK} is replaced with the real link.
 */

/** Plain-language names for the consent scope shown on the landing page and in the email. */
export const SCOPE_LABELS: Readonly<Record<string, string>> = {
  care_coordination: 'Coordinate your care with the clinicians you approve (PROPOSED)',
  health_data: 'Keep and organise your health records on this platform (PROPOSED)',
  ai_analysis: 'Have an AI tool help summarise your records for your clinicians (PROPOSED)',
  notifications: 'Send you reminders and updates by email (PROPOSED)',
};

const SIGN_OFF = 'The Longeny team (PROPOSED sign-off)';

export const SUBJECT_EMAIL = {
  request: {
    subject: '{REQUESTER} would like your agreement (PROPOSED)',
    body: [
      'Hello,',
      '',
      '{REQUESTER} has asked to look after your care on Longeny, and we need your own agreement first. (PROPOSED)',
      '',
      'If you agree, we will:',
      '{SCOPE}',
      '',
      'Please read and answer here: {LINK}',
      'This link works once and expires on {EXPIRES}. If you do not recognise this request, you can decline on the same page, or ignore this message and nothing will be shared.',
      '',
      SIGN_OFF,
    ].join('\n'),
  },
  reminder: {
    subject: 'Reminder: {REQUESTER} is waiting for your answer (PROPOSED)',
    body: [
      'Hello,',
      '',
      'This is a reminder. {REQUESTER} asked for your agreement to look after your care on Longeny and we have not heard back. (PROPOSED)',
      '',
      'Please answer here: {LINK}',
      'This link replaces the earlier one, works once and expires on {EXPIRES}.',
      '',
      SIGN_OFF,
    ].join('\n'),
  },
  resend: {
    subject: '{REQUESTER} sent you a new link (PROPOSED)',
    body: [
      'Hello,',
      '',
      '{REQUESTER} asked us to send your agreement link again. (PROPOSED)',
      '',
      'Please answer here: {LINK}',
      'This link replaces the earlier one, works once and expires on {EXPIRES}.',
      '',
      SIGN_OFF,
    ].join('\n'),
  },
} as const;

/** For a minor: the person who answers is the guardian. */
export const GUARDIAN_EMAIL = {
  request: {
    subject: "Your agreement is needed to look after a child's care (PROPOSED)",
    body: [
      'Hello,',
      '',
      '{REQUESTER} is setting up care for a child on Longeny. Because the child is under the age of {THRESHOLD}, the agreement of a parent or legal guardian is needed. (PROPOSED)',
      '',
      'If you agree as the parent or guardian, we will:',
      '{SCOPE}',
      '',
      'Please read and answer here: {LINK}',
      'This link works once and expires on {EXPIRES}. If this is not you, or you do not agree, decline on the same page.',
      '',
      SIGN_OFF,
    ].join('\n'),
  },
  reminder: SUBJECT_EMAIL.reminder,
  resend: SUBJECT_EMAIL.resend,
} as const;

/** Sent after the person agrees; carries the link that withdraws consent later, no account needed. */
export const VERIFIED_ACK_EMAIL = {
  subject: 'Thank you: your agreement is recorded (PROPOSED)',
  body: [
    'Hello,',
    '',
    'Your agreement is recorded. (PROPOSED)',
    '',
    'You can withdraw it at any time, without an account, using this link: {LINK}',
    '',
    SIGN_OFF,
  ].join('\n'),
} as const;

/** The unauthenticated landing page (JSON the frontend renders). No health data, ever. */
export const LANDING = {
  verify: {
    heading: '{REQUESTER} would like to look after your care (PROPOSED)',
    intro: 'Do you agree? You can say no. (PROPOSED)',
    confirm_label: 'I agree (PROPOSED)',
    decline_label: 'No, I do not agree (PROPOSED)',
  },
  verify_guardian: {
    heading: '{REQUESTER} is asking for your agreement as a parent or guardian (PROPOSED)',
    intro: "Do you agree on the child's behalf? (PROPOSED)",
    confirm_label: 'I agree as parent or guardian (PROPOSED)',
    decline_label: 'No, I do not agree (PROPOSED)',
  },
  revoke: {
    heading: 'You agreed earlier. Do you want to withdraw? (PROPOSED)',
    intro:
      'Withdrawing stops AI tools and clinicians from reading the records until you agree again. (PROPOSED)',
    confirm_label: 'Withdraw my agreement (PROPOSED)',
    decline_label: null,
  },
} as const;

export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{([A-Z]+)\}/g, (whole, key: string) => values[key] ?? whole);
}

// ── Guardian attestation (V-W14-1) ────────────────────────────────────────────────────────────
// What the account holder reads and accepts when they say a person can never answer. PROPOSED, like
// everything above: the clinical owner reads it before real patients (VG-W13-1). The category labels
// and the declaration are returned by GET /profiles/{id}/consent-verification so the app shows them
// verbatim; the version is stored on every attested row.

export const ATTESTATION_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  minor_no_email: 'A child, and there is no parent or guardian address to ask (PROPOSED)',
  incapacity: 'The person cannot understand or answer because of illness or disability (PROPOSED)',
  deceased_guardian: "The child's parent or guardian has died, and I care for them (PROPOSED)",
  other_cannot_respond: 'Another reason this person can never answer (explain below) (PROPOSED)',
};

export const ATTESTATION_DECLARATION = {
  version: 'v1',
  text: [
    'I declare that this person cannot give or refuse their own agreement by email, for the reason I have given. (PROPOSED)',
    'I am their parent, legal guardian or the person legally responsible for their care, and I am acting in their interest. (PROPOSED)',
    'I understand this is my own statement, that the care team will see it, and that I can be asked to prove it. (PROPOSED)',
  ].join(' '),
} as const;

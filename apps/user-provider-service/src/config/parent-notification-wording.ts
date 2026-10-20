/**
 * Every word of the account-holder ("parent") notification lives in THIS file, so one person can
 * edit it without touching logic (V-W13-8, owner of the wording: Vijay).
 *
 * ALL TEXT BELOW IS PROPOSED. It reaches the account holder about someone in their care, and the
 * wording of a red-flag message is the highest-risk copy in this feature. It does NOT go to a real
 * person until the clinical owner has read it (same rule as G150 for the consent email).
 *
 * Rules the wording must keep (the service and the tests rely on them):
 *  - the ONLY personal detail is the profile's FIRST name;
 *  - the ONLY content is which kind of event happened; never a flag key, a note, a plan item, a
 *    domain, a stage, a score or a clinician's name. A red flag and an acute finding read the same;
 *  - the call to action is one generic line and the app address, nothing deep-linked;
 *  - {NAME} is replaced with the first name and {LINK} with the app address.
 */

export type ParentEventType = 'care_plan_approved' | 'red_flag_raised';

const SIGN_OFF = 'The Longeny team (PROPOSED sign-off)';

export const PARENT_NOTIFICATION_WORDING = {
  care_plan_approved: {
    subject: 'A care plan was approved for {NAME} (PROPOSED)',
    body: [
      'Hello,',
      '',
      'A care plan was approved for {NAME}. (PROPOSED)',
      '',
      'Open Longeny to see it: {LINK}',
      '',
      SIGN_OFF,
    ].join('\n'),
  },
  red_flag_raised: {
    subject: 'A red flag was raised for {NAME} (PROPOSED)',
    body: [
      'Hello,',
      '',
      'A red flag was raised for {NAME}. The care team has been told and is reviewing. (PROPOSED)',
      '',
      'Open Longeny to see more: {LINK}',
      '',
      SIGN_OFF,
    ].join('\n'),
  },
} as const satisfies Record<ParentEventType, { subject: string; body: string }>;

/** Substitute the two placeholders. Nothing else is ever interpolated into these messages. */
export function renderParentNotification(
  type: ParentEventType,
  firstName: string,
  link: string,
): { subject: string; body: string } {
  const w = PARENT_NOTIFICATION_WORDING[type];
  const fill = (s: string) => s.replaceAll('{NAME}', firstName).replaceAll('{LINK}', link);
  return { subject: fill(w.subject), body: fill(w.body) };
}

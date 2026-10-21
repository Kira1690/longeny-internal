import crypto from 'node:crypto';
import { AppError, ConflictError, UnprocessableEntityError } from '@longeny/errors';
import { createLogger, decrypt } from '@longeny/utils';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import {
  ATTESTATION_DECLARATION_VERSION,
  type AttestationCategory,
  MAX_MANUAL_RESENDS,
  MINOR_ONLY_CATEGORIES,
  VERIFIED_CONSENT_SCOPE,
} from '../config/consent-policy.js';
import {
  ATTESTATION_CATEGORY_LABELS,
  ATTESTATION_DECLARATION,
  GUARDIAN_EMAIL,
  LANDING,
  SCOPE_LABELS,
  SUBJECT_EMAIL,
  VERIFIED_ACK_EMAIL,
  fill,
} from '../config/consent-wording.js';
import { config } from '../config/index.js';
import { db } from '../db/index.js';
import {
  consent_verification,
  consent_verification_audit,
  notification_log,
  profiles,
  users,
} from '../db/schema.js';
import {
  classifyRespondent,
  expiryFor,
  isExpired,
  maskEmail,
  reminderDue,
  thresholdFor,
} from './consent-schedule.js';
import { type ConsentState, consentStateFor } from './consent-state.js';
import { generateToken, hashToken, parseToken, tokenMatchesHash } from './consent-token.js';
import type { MailerService } from './mailer.service.js';
import type { ProfileService } from './profile.service.js';

const logger = createLogger('consent-verification');

type Row = typeof consent_verification.$inferSelect;
type EmailKind = 'request' | 'reminder' | 'resend';
type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** One answer for every link that cannot be used: forged, edited, used, withdrawn, expired, unknown. */
export class ConsentLinkInvalidError extends AppError {
  constructor() {
    super('This link is not valid, or it has already been used', 404, 'CONSENT_LINK_INVALID');
  }
}

export interface ConsentScanResult {
  as_of: string;
  evaluated: number;
  reminded: number;
  expired: number;
  failed: number;
  skipped_inactive: number;
  not_due: number;
}

/**
 * ConsentVerificationService — a person's own word, by email (V-W13-4, CARRY-FORWARD A2).
 *
 * Part 1: request, deliver, remind, expire, answer, withdraw, and the state the rest of the
 * platform gates on (`consent-state.ts`). Part 2 (V-W14-1): guardian attestation here; the seat
 * re-pointing lives in `care-team.service.ts` (`consent_basis`).
 *
 * Every write that changes a request is a guarded UPDATE (`WHERE status = 'pending' AND ...`), so
 * two clicks, a click racing the scan, or two scans cannot both win. The email is sent AFTER the
 * claim and the claim is reverted if the send fails, so a failed delivery never leaves the person
 * with a dead link and no email.
 */
export class ConsentVerificationService {
  constructor(
    private readonly profileService: ProfileService,
    private readonly mailer: MailerService,
    private readonly encryptionKey: string,
  ) {}

  // ── Owner: request, read, re-send ──

  async request(
    authId: string,
    profileId: string,
    input: { email?: string },
    now: Date = new Date(),
  ) {
    const { account, profile } = await this.profileService.assertOwnership(authId, profileId);
    if (profile.is_self) {
      throw new UnprocessableEntityError(
        'The account holder’s own profile does not need a verification request',
        'CONSENT_NOT_APPLICABLE',
      );
    }

    const jurisdiction = config.CONSENT_JURISDICTION;
    const thresholdAge = thresholdFor(jurisdiction);
    let dob: string | null = null;
    if (profile.date_of_birth_encrypted) {
      try {
        dob = decrypt(profile.date_of_birth_encrypted, this.encryptionKey);
      } catch {
        dob = null;
      }
    }
    const { band, respondent } = classifyRespondent({
      dateOfBirth: dob,
      relation: profile.relation,
      thresholdAge,
      asOf: now,
    });

    // A minor's guardian is, by default, the account holder: the address that already signs in.
    // An adult answers for themselves, at an address that is NOT the account holder's own.
    const recipient =
      respondent === 'guardian'
        ? (input.email ?? account.email)
        : (input.email ?? profile.email ?? null);
    if (!recipient) {
      throw new UnprocessableEntityError(
        'This person has no email address on the profile; pass `email` or add one first',
        'RECIPIENT_EMAIL_REQUIRED',
      );
    }
    if (respondent === 'subject' && recipient.toLowerCase() === account.email.toLowerCase()) {
      throw new UnprocessableEntityError(
        'The person must answer from their own email address, not the account holder’s',
        'RECIPIENT_IS_REQUESTER',
      );
    }

    const id = crypto.randomUUID();
    const token = generateToken('v', id, this.encryptionKey);
    let row: Row;
    try {
      row = await db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`consent-request:${profileId}`}, 0))`,
        );
        const [latest] = await tx
          .select()
          .from(consent_verification)
          .where(eq(consent_verification.profile_id, profileId))
          .orderBy(desc(consent_verification.created_at), desc(consent_verification.id))
          .limit(1);
        if (latest?.status === 'pending') {
          throw new ConflictError(
            'A request is already waiting for an answer',
            'CONSENT_REQUEST_PENDING',
          );
        }
        if (latest?.status === 'verified') {
          throw new ConflictError('Consent is already verified', 'CONSENT_ALREADY_VERIFIED');
        }
        if (latest?.status === 'declined') {
          throw new ConflictError('The person declined; the ask is over', 'CONSENT_DECLINED');
        }
        if (latest?.status === 'revoked') {
          throw new ConflictError('The person withdrew their consent', 'CONSENT_REVOKED');
        }
        const [created] = await tx
          .insert(consent_verification)
          .values({
            id,
            profile_id: profileId,
            requester_user_id: account.id,
            respondent,
            recipient_email: recipient,
            jurisdiction,
            threshold_age: thresholdAge,
            age_band: band,
            scope: [...VERIFIED_CONSENT_SCOPE],
            status: 'pending',
            token_hash: hashToken(token),
            expires_at: expiryFor(now, config.CONSENT_EXPIRY_DAYS),
            created_at: now,
            updated_at: now,
          })
          .returning();
        await this.audit(tx, created, 'requested', 'requester', account.id, {
          respondent,
          jurisdiction,
          threshold_age: thresholdAge,
          age_band: band,
        });
        return created;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          'A request is already waiting for an answer',
          'CONSENT_REQUEST_PENDING',
        );
      }
      throw error;
    }

    const delivered = await this.sendLink(row, 'request', token, account.first_name, now);
    return { ...this.view(row), email_delivered: delivered };
  }

  async getForOwner(authId: string, profileId: string) {
    await this.profileService.assertOwnership(authId, profileId);
    const rows = await db
      .select()
      .from(consent_verification)
      .where(eq(consent_verification.profile_id, profileId))
      .orderBy(desc(consent_verification.created_at), desc(consent_verification.id));
    const state = await consentStateFor(profileId);
    return {
      consent_status: state.status,
      blocks_ai_and_providers: state.blocks,
      attestation_options: {
        categories: Object.entries(ATTESTATION_CATEGORY_LABELS).map(([value, label]) => ({
          value,
          label,
        })),
        declaration: ATTESTATION_DECLARATION,
      },
      current: rows[0] ? this.view(rows[0]) : null,
      history: rows.map((r) => this.view(r)),
    };
  }

  /**
   * Guardian attestation (V-W14-1, G142): the account holder declares that this person can never
   * answer an email. Account holder only, never for their own profile. The result is a `verified`
   * row whose method is `guardian_attestation`, with the category, the reason and the declaration
   * version, visible to the care team beside the status.
   *
   *  - a waiting request is converted in place (its link dies: token_hash becomes NULL);
   *  - none, or an expired one, gets a new row;
   *  - declined / revoked / already verified are refused: an attestation cannot override a refusal.
   */
  async attest(
    authId: string,
    profileId: string,
    input: { category: AttestationCategory; reason: string; declaration: true },
    now: Date = new Date(),
  ) {
    const { account, profile } = await this.profileService.assertOwnership(authId, profileId);
    if (profile.is_self) {
      throw new UnprocessableEntityError(
        'The account holder’s own profile does not need a verification request',
        'CONSENT_NOT_APPLICABLE',
      );
    }
    const thresholdAge = thresholdFor(config.CONSENT_JURISDICTION);
    let dob: string | null = null;
    if (profile.date_of_birth_encrypted) {
      try {
        dob = decrypt(profile.date_of_birth_encrypted, this.encryptionKey);
      } catch {
        dob = null;
      }
    }
    const { band, respondent } = classifyRespondent({
      dateOfBirth: dob,
      relation: profile.relation,
      thresholdAge,
      asOf: now,
    });
    if (MINOR_ONLY_CATEGORIES.has(input.category) && band === 'adult') {
      throw new UnprocessableEntityError(
        'This category applies to a minor; the person on this profile is an adult',
        'ATTESTATION_CATEGORY_NOT_APPLICABLE',
      );
    }
    const reason = input.reason.trim();

    const row = await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`consent-request:${profileId}`}, 0))`,
      );
      const [latest] = await tx
        .select()
        .from(consent_verification)
        .where(eq(consent_verification.profile_id, profileId))
        .orderBy(desc(consent_verification.created_at), desc(consent_verification.id))
        .limit(1);
      if (latest?.status === 'verified') {
        throw new ConflictError('Consent is already verified', 'CONSENT_ALREADY_VERIFIED');
      }
      if (latest?.status === 'declined') {
        throw new ConflictError('The person declined; the ask is over', 'CONSENT_DECLINED');
      }
      if (latest?.status === 'revoked') {
        throw new ConflictError('The person withdrew their consent', 'CONSENT_REVOKED');
      }
      const fields = {
        status: 'verified' as const,
        verified_at: now,
        token_hash: null,
        revoke_token_hash: null,
        verification_method: 'guardian_attestation' as const,
        attestation_category: input.category,
        attestation_reason: reason,
        attestation_declaration_version: ATTESTATION_DECLARATION_VERSION,
        updated_at: now,
      };
      let saved: Row;
      let converted = false;
      if (latest?.status === 'pending') {
        const [u] = await tx
          .update(consent_verification)
          .set(fields)
          .where(
            and(eq(consent_verification.id, latest.id), eq(consent_verification.status, 'pending')),
          )
          .returning();
        if (!u)
          throw new ConflictError('The request changed; read it again', 'CONSENT_NOT_PENDING');
        saved = u;
        converted = true;
      } else {
        const [c] = await tx
          .insert(consent_verification)
          .values({
            profile_id: profileId,
            requester_user_id: account.id,
            respondent,
            recipient_email: null,
            jurisdiction: config.CONSENT_JURISDICTION,
            threshold_age: thresholdAge,
            age_band: band,
            scope: [...VERIFIED_CONSENT_SCOPE],
            expires_at: now,
            created_at: now,
            ...fields,
          })
          .returning();
        if (!c) throw new Error('could not record the attestation');
        saved = c;
      }
      await this.audit(tx, saved, 'attested', 'requester', account.id, {
        category: input.category,
        declaration_version: ATTESTATION_DECLARATION_VERSION,
        converted_pending_request: converted,
        age_band: band,
      });
      return saved;
    });
    return this.view(row);
  }

  /** Exactly one manual re-send per request. The new link replaces the old one. */
  async resend(authId: string, profileId: string, now: Date = new Date()) {
    const { account } = await this.profileService.assertOwnership(authId, profileId);
    const [latest] = await db
      .select()
      .from(consent_verification)
      .where(eq(consent_verification.profile_id, profileId))
      .orderBy(desc(consent_verification.created_at), desc(consent_verification.id))
      .limit(1);
    if (!latest || latest.status !== 'pending') {
      throw new ConflictError('There is no request waiting for an answer', 'CONSENT_NOT_PENDING');
    }
    if (latest.resend_count >= MAX_MANUAL_RESENDS) {
      throw new ConflictError(
        'The link was already re-sent once; the next step is the reminders or a new request after expiry',
        'CONSENT_RESEND_LIMIT',
      );
    }

    const token = generateToken('v', latest.id, this.encryptionKey);
    const [claimed] = await db
      .update(consent_verification)
      .set({
        token_hash: hashToken(token),
        resend_count: latest.resend_count + 1,
        resent_at: now,
        last_sent_at: now,
        updated_at: now,
      })
      .where(
        and(
          eq(consent_verification.id, latest.id),
          eq(consent_verification.status, 'pending'),
          eq(consent_verification.resend_count, latest.resend_count),
          eq(consent_verification.token_hash, latest.token_hash as string),
        ),
      )
      .returning();
    if (!claimed) {
      throw new ConflictError('The request changed; read it again', 'CONSENT_NOT_PENDING');
    }

    const delivered = await this.sendLink(claimed, 'resend', token, account.first_name, now);
    if (!delivered) {
      // Nothing reached the person: give the re-send back and keep their old link alive.
      await db
        .update(consent_verification)
        .set({
          token_hash: latest.token_hash,
          resend_count: latest.resend_count,
          resent_at: latest.resent_at,
          last_sent_at: latest.last_sent_at,
          updated_at: now,
        })
        .where(
          and(
            eq(consent_verification.id, latest.id),
            eq(consent_verification.token_hash, claimed.token_hash as string),
          ),
        );
      const [reverted] = await db
        .select()
        .from(consent_verification)
        .where(eq(consent_verification.id, latest.id));
      return { ...this.view(reverted ?? latest), email_delivered: false };
    }
    await db.transaction(async (tx) => {
      await this.audit(tx, claimed, 'resent', 'requester', account.id, {});
    });
    return { ...this.view(claimed), email_delivered: true };
  }

  // ── Public: the link ──

  /** What the landing page shows. No health data, no profile name, nothing that identifies the patient. */
  async publicInfo(token: unknown, now: Date = new Date()) {
    const { row, purpose } = await this.resolveLink(token, now);
    const [requester] = await db
      .select({ first_name: users.first_name })
      .from(users)
      .where(eq(users.id, row.requester_user_id))
      .limit(1);
    const requesterName = requester?.first_name ?? 'Someone';
    const text =
      purpose === 'r'
        ? LANDING.revoke
        : row.respondent === 'guardian'
          ? LANDING.verify_guardian
          : LANDING.verify;
    return {
      purpose: purpose === 'r' ? ('withdraw' as const) : ('answer' as const),
      respondent: row.respondent,
      requester_first_name: requesterName,
      scope: (row.scope as string[]).map((type) => ({ type, label: SCOPE_LABELS[type] ?? type })),
      expires_at: purpose === 'v' ? row.expires_at : null,
      heading: fill(text.heading, { REQUESTER: requesterName }),
      intro: text.intro,
      confirm_label: text.confirm_label,
      decline_label: text.decline_label,
    };
  }

  /**
   * The person answers through the link. `agree` needs a pending request's `v` token; `decline`
   * takes a `v` token (refuse the request) or an `r` token (withdraw an agreement already given).
   * Every failure is the same ConsentLinkInvalidError.
   */
  async respond(token: unknown, answer: 'agree' | 'decline', now: Date = new Date()) {
    const { row, purpose } = await this.resolveLink(token, now);
    const presented = hashToken(token as string);

    if (purpose === 'r') {
      if (answer !== 'decline') throw new ConsentLinkInvalidError();
      const [revoked] = await db.transaction(async (tx) => {
        const updated = await tx
          .update(consent_verification)
          .set({ status: 'revoked', revoked_at: now, updated_at: now })
          .where(
            and(
              eq(consent_verification.id, row.id),
              eq(consent_verification.status, 'verified'),
              eq(consent_verification.revoke_token_hash, presented),
            ),
          )
          .returning();
        if (updated[0]) await this.audit(tx, updated[0], 'revoked', 'respondent', null, {});
        return updated;
      });
      if (!revoked) throw new ConsentLinkInvalidError();
      return { status: 'revoked' as const };
    }

    if (answer === 'decline') {
      const [declined] = await db.transaction(async (tx) => {
        const updated = await tx
          .update(consent_verification)
          .set({ status: 'declined', declined_at: now, updated_at: now })
          .where(this.pendingGuard(row.id, presented, now))
          .returning();
        if (updated[0]) await this.audit(tx, updated[0], 'declined', 'respondent', null, {});
        return updated;
      });
      if (!declined) throw new ConsentLinkInvalidError();
      return { status: 'declined' as const };
    }

    const revokeToken = generateToken('r', row.id, this.encryptionKey);
    const [verified] = await db.transaction(async (tx) => {
      const updated = await tx
        .update(consent_verification)
        .set({
          status: 'verified',
          verified_at: now,
          revoke_token_hash: hashToken(revokeToken),
          updated_at: now,
        })
        .where(this.pendingGuard(row.id, presented, now))
        .returning();
      if (updated[0]) {
        await this.audit(tx, updated[0], 'verified', 'respondent', null, {
          respondent: updated[0].respondent,
          jurisdiction: updated[0].jurisdiction,
          threshold_age: updated[0].threshold_age,
        });
      }
      return updated;
    });
    if (!verified) throw new ConsentLinkInvalidError();

    // Best effort: the agreement is already recorded. The email carries the withdraw link.
    await this.sendAck(verified, revokeToken, now);
    return { status: 'verified' as const };
  }

  // ── Scan: reminders and expiry ──

  /**
   * HMAC-triggered (a daily timer, M-W13-1). Expires every pending request past its 14 days, and
   * sends the reminder that is due to the rest. Idempotent: a reminder is claimed with a guarded
   * UPDATE before it is sent, so a repeated scan finds nothing due.
   */
  async scan(asOf: Date): Promise<ConsentScanResult> {
    const result: ConsentScanResult = {
      as_of: asOf.toISOString(),
      evaluated: 0,
      reminded: 0,
      expired: 0,
      failed: 0,
      skipped_inactive: 0,
      not_due: 0,
    };
    const pending = await db
      .select({ v: consent_verification, profile_status: profiles.status })
      .from(consent_verification)
      .innerJoin(profiles, eq(profiles.id, consent_verification.profile_id))
      .where(eq(consent_verification.status, 'pending'));

    for (const { v, profile_status } of pending) {
      result.evaluated++;
      if (profile_status !== 'active') {
        result.skipped_inactive++;
        continue;
      }

      if (isExpired(v.expires_at, asOf)) {
        const expired = await db.transaction(async (tx) => {
          const [updated] = await tx
            .update(consent_verification)
            .set({ status: 'expired', expired_at: asOf, updated_at: asOf })
            .where(
              and(eq(consent_verification.id, v.id), eq(consent_verification.status, 'pending')),
            )
            .returning();
          if (updated) {
            await this.audit(tx, updated, 'expired', 'system', null, {
              as_of: asOf.toISOString(),
              reminders_sent: updated.reminders_sent,
            });
          }
          return updated;
        });
        if (expired) result.expired++;
        continue;
      }

      const next = reminderDue({
        requestedAt: v.created_at,
        expiresAt: v.expires_at,
        remindersSent: v.reminders_sent,
        reminderDays: config.CONSENT_REMINDER_DAYS,
        asOf,
      });
      if (next === null) {
        result.not_due++;
        continue;
      }

      const token = generateToken('v', v.id, this.encryptionKey);
      const [claimed] = await db
        .update(consent_verification)
        .set({
          reminders_sent: next,
          token_hash: hashToken(token),
          last_sent_at: asOf,
          updated_at: asOf,
        })
        .where(
          and(
            eq(consent_verification.id, v.id),
            eq(consent_verification.status, 'pending'),
            eq(consent_verification.reminders_sent, v.reminders_sent),
            eq(consent_verification.token_hash, v.token_hash as string),
          ),
        )
        .returning();
      if (!claimed) {
        result.not_due++;
        continue;
      }
      const [requester] = await db
        .select({ first_name: users.first_name })
        .from(users)
        .where(eq(users.id, v.requester_user_id))
        .limit(1);
      const delivered = await this.sendLink(
        claimed,
        'reminder',
        token,
        requester?.first_name ?? 'Someone',
        asOf,
      );
      if (!delivered) {
        await db
          .update(consent_verification)
          .set({
            reminders_sent: v.reminders_sent,
            token_hash: v.token_hash,
            last_sent_at: v.last_sent_at,
          })
          .where(
            and(
              eq(consent_verification.id, v.id),
              eq(consent_verification.token_hash, claimed.token_hash as string),
            ),
          );
        result.failed++;
        continue;
      }
      await db.transaction(async (tx) => {
        await this.audit(tx, claimed, 'reminded', 'system', null, {
          reminder: next,
          as_of: asOf.toISOString(),
        });
      });
      result.reminded++;
    }
    return result;
  }

  // ── Internal gate (ai-content, booking) ──

  async gateFor(profileId: string): Promise<ConsentState> {
    await this.profileService.assertActiveProfileForService(profileId);
    return consentStateFor(profileId);
  }

  // ── Helpers ──

  private pendingGuard(id: string, presentedHash: string, now: Date) {
    return and(
      eq(consent_verification.id, id),
      eq(consent_verification.status, 'pending'),
      eq(consent_verification.token_hash, presentedHash),
      gt(consent_verification.expires_at, now),
    );
  }

  /**
   * Token to row, or ConsentLinkInvalidError. Signature first (no database read for a forged
   * token), then the stored hash in constant time, then the status the purpose needs.
   */
  private async resolveLink(token: unknown, now: Date) {
    const parsed = parseToken(token, this.encryptionKey);
    if (!parsed) throw new ConsentLinkInvalidError();
    const [row] = await db
      .select()
      .from(consent_verification)
      .where(eq(consent_verification.id, parsed.verificationId))
      .limit(1);
    if (!row) throw new ConsentLinkInvalidError();
    const t = token as string;
    if (parsed.purpose === 'v') {
      if (!tokenMatchesHash(t, row.token_hash)) throw new ConsentLinkInvalidError();
      if (row.status !== 'pending' || isExpired(row.expires_at, now)) {
        throw new ConsentLinkInvalidError();
      }
    } else {
      if (!tokenMatchesHash(t, row.revoke_token_hash)) throw new ConsentLinkInvalidError();
      if (row.status !== 'verified') throw new ConsentLinkInvalidError();
    }
    return { row, purpose: parsed.purpose };
  }

  private linkFor(token: string) {
    return `${config.CONSENT_LINK_BASE_URL}?token=${encodeURIComponent(token)}`;
  }

  private async sendLink(
    row: Row,
    kind: EmailKind,
    token: string,
    requesterFirstName: string,
    at: Date,
  ): Promise<boolean> {
    const set = row.respondent === 'guardian' ? GUARDIAN_EMAIL : SUBJECT_EMAIL;
    const tpl = set[kind];
    const values = {
      REQUESTER: requesterFirstName,
      THRESHOLD: String(row.threshold_age),
      EXPIRES: row.expires_at.toISOString().slice(0, 10),
      SCOPE: (row.scope as string[]).map((t) => `  - ${SCOPE_LABELS[t] ?? t}`).join('\n'),
    };
    const subject = fill(tpl.subject, values);
    const text = fill(tpl.body, { ...values, LINK: this.linkFor(token) });
    const loggedBody = fill(tpl.body, {
      ...values,
      LINK: '[personal link not stored in this log]',
    });
    return this.deliver(row, kind, subject, text, loggedBody, at);
  }

  private async sendAck(row: Row, revokeToken: string, at: Date) {
    const subject = VERIFIED_ACK_EMAIL.subject;
    const text = fill(VERIFIED_ACK_EMAIL.body, { LINK: this.linkFor(revokeToken) });
    const logged = fill(VERIFIED_ACK_EMAIL.body, {
      LINK: '[personal link not stored in this log]',
    });
    return this.deliver(row, 'ack', subject, text, logged, at);
  }

  /** Send, then record the attempt in notification_log with the link redacted (the log never holds a token). */
  private async deliver(
    row: Row,
    kind: string,
    subject: string,
    text: string,
    loggedBody: string,
    at: Date,
  ): Promise<boolean> {
    // An attestation has nobody to write to; nothing is ever sent for one.
    if (!row.recipient_email) return false;
    const outcome = await this.mailer.send({ to: row.recipient_email, subject, text });
    try {
      await db.insert(notification_log).values({
        profile_id: row.profile_id,
        channel: 'email',
        subject,
        body: loggedBody,
        status: outcome.delivered ? 'sent' : 'failed',
        sent_at: outcome.delivered ? at : null,
        error: outcome.error ?? null,
        metadata: { kind: `consent_${kind}`, verification_id: row.id, audience: 'respondent' },
      });
    } catch (error) {
      logger.error({ error, verificationId: row.id }, 'Could not log the consent email');
    }
    if (!outcome.delivered) {
      logger.warn(
        { verificationId: row.id, to: maskEmail(row.recipient_email ?? '') },
        'Consent email not delivered',
      );
    }
    return outcome.delivered;
  }

  private async audit(
    tx: DbTx,
    row: Row,
    action: string,
    actorKind: 'requester' | 'respondent' | 'system',
    actorUserId: string | null,
    metadata: Record<string, unknown>,
  ) {
    await tx.insert(consent_verification_audit).values({
      verification_id: row.id,
      profile_id: row.profile_id,
      action,
      actor_kind: actorKind,
      actor_user_id: actorUserId,
      metadata,
    });
  }

  /** The owner's view of a request: never the token hash, never the full address. */
  view(row: Row) {
    return {
      id: row.id,
      profile_id: row.profile_id,
      status: row.status,
      respondent: row.respondent,
      recipient_email_masked: row.recipient_email ? maskEmail(row.recipient_email) : null,
      verification_method: row.verification_method,
      attestation:
        row.verification_method === 'guardian_attestation'
          ? {
              category: row.attestation_category,
              reason: row.attestation_reason,
              declaration_version: row.attestation_declaration_version,
            }
          : null,
      jurisdiction: row.jurisdiction,
      threshold_age: row.threshold_age,
      age_band: row.age_band,
      scope: row.scope,
      expires_at: row.expires_at,
      reminders_sent: row.reminders_sent,
      resend_available: row.status === 'pending' && row.resend_count < MAX_MANUAL_RESENDS,
      resent_at: row.resent_at,
      last_sent_at: row.last_sent_at,
      verified_at: row.verified_at,
      declined_at: row.declined_at,
      revoked_at: row.revoked_at,
      expired_at: row.expired_at,
      created_at: row.created_at,
    };
  }
}

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}

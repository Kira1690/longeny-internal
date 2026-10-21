import { ForbiddenError } from '@longeny/errors';
import {
  CASE_LIMITS,
  CASE_SECTIONS,
  type CaseSection,
  type CaseSectionStatus,
  RRO_DOMAINS,
  type RroDomain,
  type RroDomainStatus,
} from '@longeny/types';
import { createLogger, createServiceClient, decrypt } from '@longeny/utils';
import type { CaseDetailQuery } from '@longeny/validators';
import { and, asc, desc, eq, ne, sql } from 'drizzle-orm';
import { config } from '../config/index.js';
import { db } from '../db/index.js';
import {
  care_outcome_review,
  care_plan_check_in,
  care_plan_task,
  care_plan_versions,
  care_plans,
  caregiver_consent,
  clinician_note,
  consent_verification,
  phi_access_log,
  profile_red_flags,
  reassessment_trigger,
  rro_domain_state,
  rro_state,
  rro_transition,
} from '../db/schema.js';
import { dayNumber, toDateString } from './adherence.js';
import { loadAdherence } from './adherence.service.js';
import { toTaskView } from './care-plan-task.service.js';
import type { CareTeamActor, CareTeamService } from './care-team.service.js';
import { utcDate } from './check-in.service.js';
import { toNoteView } from './clinician-note.service.js';
import { consentStateFor } from './consent-state.js';
import { toReviewView, trend } from './outcome-review.service.js';
import { type Caller, resolveProfileActor } from './profile-actor.js';
import { isCheckInOverdue } from './provider-queue.js';
import { toReassessmentView } from './reassessment.service.js';
import { toRedFlagView } from './red-flag.service.js';
import type { TransitionReviewService } from './transition-review.service.js';

const logger = createLogger('case-detail');

/** ai-content answers within this or the section is `unavailable`. */
const AI_CONTENT_TIMEOUT_MS = 5_000;
/** The adherence window shown on the case: the four weeks up to today. */
const ADHERENCE_WINDOW_DAYS = 28;

export interface CaseReadClient {
  get<T>(path: string): Promise<T>;
}

/** What the audit row needs from the HTTP request. */
export interface CaseRequestInfo {
  path: string;
  ip: string | null;
  userAgent: string | null;
  correlationId: string | null;
  /** The caller's own bearer token, forwarded to ai-content for the reads it gates itself. */
  authorization: string | null;
}

export interface CaseCaller extends Caller {
  permissions: readonly string[];
}

type SectionOutcome<T> = { ok: true; value: T } | { ok: false; reason: string };

function reasonOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]{3,60}$/.test(code)) return code;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return `UPSTREAM_${status}`;
  if (error instanceof Error && /timed out|aborted|timeout/i.test(error.message)) return 'TIMEOUT';
  return 'UNAVAILABLE';
}

/** Run one section's read; a failure is that section's alone. */
async function attempt<T>(name: CaseSection, read: () => Promise<T>): Promise<SectionOutcome<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    logger.warn({ error, section: name }, 'Case detail section unavailable');
    return { ok: false, reason: reasonOf(error) };
  }
}

export function ageYears(dobEncrypted: string | null, key: string, now: Date): number | null {
  if (!dobEncrypted) return null;
  try {
    const dob = new Date(decrypt(dobEncrypted, key));
    if (Number.isNaN(dob.getTime())) return null;
    let age = now.getUTCFullYear() - dob.getUTCFullYear();
    const beforeBirthday =
      now.getUTCMonth() < dob.getUTCMonth() ||
      (now.getUTCMonth() === dob.getUTCMonth() && now.getUTCDate() < dob.getUTCDate());
    if (beforeBirthday) age--;
    return age >= 0 && age <= 120 ? age : null;
  } catch {
    return null;
  }
}

/**
 * CaseDetailService — the clinician's one-screen read of a patient (V-W12-2, week-08 section
 * 8.2, framework section 12 step 5).
 *
 * WHO. An ACTIVE member of the profile's care team. The account holder is refused 403 (their own
 * routes serve them, and several sections here are the team's record: drafts, notes, flags,
 * reassessments); an admin without a seat too (no seat, no clinical view). Anyone else, an
 * unknown, deactivated or foreign profile alike, is 404. A pending or removed seat has no standing.
 *
 * HOW. Every section is read on its own: one failing never fails the response. The reply carries
 * `sections_status` (`ok`, possibly empty, or `unavailable`) and `unavailable_reasons`. Local
 * sections come from this service's tables; intake and the classification from ai-content over
 * HMAC, readings/reports/sections from ai-content with the caller's own token, so ai-content
 * applies its consent, access and PHI audit rules to the clinician exactly as on its own routes.
 *
 * AUDIT. The route's middleware writes the generic PHI row (denials included); on success this
 * service adds one more naming the sections returned (`phi_access_log.detail`).
 */
export class CaseDetailService {
  constructor(
    private readonly careTeam: CareTeamService,
    private readonly transitionReview: TransitionReviewService,
    private readonly aiContent: CaseReadClient = createServiceClient(
      'user-provider-service',
      config.AI_CONTENT_SERVICE_URL,
      config.HMAC_SECRET,
    ),
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async get(
    caller: CaseCaller,
    profileId: string,
    query: CaseDetailQuery,
    request: CaseRequestInfo,
    now: Date = new Date(),
  ) {
    const startedAt = Date.now();
    const actor = await resolveProfileActor(caller, profileId);
    const seat = actor.membership;
    if (!seat || actor.isOwner) {
      throw new ForbiddenError('The case detail is for the active care team of this patient');
    }
    const profile = actor.profile;
    const today = utcDate(now);

    // ── Remote reads, started first so they overlap with the database reads ──
    const age = ageYears(profile.date_of_birth_encrypted, config.ENCRYPTION_KEY, now);
    const caseRead = attempt('intake', () => this.readCase(profileId));
    const classifications = attempt('transition_review', () =>
      this.transitionReview.fetchClassifications(profileId),
    );
    const readings = attempt(
      'readings',
      async () =>
        (
          await this.userRoute<Record<string, unknown>>(
            `/profiles/${profileId}/benchmarks${benchmarkSubject(profile.gender, age)}`,
            request,
          )
        ).data,
    );
    const reports = attempt('reports', () =>
      this.readReports(profileId, query.reports_limit, request),
    );

    // ── Local reads ──
    const consent = attempt('consent', async () => {
      const state = await consentStateFor(profileId);
      const rows = await db
        .select()
        .from(caregiver_consent)
        .where(eq(caregiver_consent.profile_id, profileId))
        .orderBy(desc(caregiver_consent.updated_at));
      const seatConsent = rows.find((r) => r.id === seat.consent_id) ?? null;
      // V-W14-1: a seat confirmed while the patient's consent was verified points at the
      // verification itself, not at a caregiver_consent row.
      let verifiedSeat: {
        consent_type: string;
        status: string;
        granted_at: Date | null;
        revoked_at: Date | null;
        basis: string;
      } | null = null;
      if (seat.consent_basis === 'verified_consent' && seat.consent_id) {
        const [v] = await db
          .select()
          .from(consent_verification)
          .where(eq(consent_verification.id, seat.consent_id))
          .limit(1);
        if (v) {
          verifiedSeat = {
            consent_type: 'care_coordination',
            status: v.status === 'verified' ? 'granted' : 'revoked',
            granted_at: v.verified_at,
            revoked_at: v.revoked_at,
            basis: 'verified_consent',
          };
        }
      }
      return {
        // V-W13-4: `verified` is true only when the person answered through the emailed link; every
        // other status (including self-attested) is the account holder's own word.
        verified: state.status === 'verified',
        consent_status: state.status,
        // How the consent was established: verified_email (the person answered) or
        // guardian_attestation (the account holder's declaration, with its category and reason).
        verification_method: state.verification_method,
        attestation: state.attestation,
        care_team_consent: verifiedSeat
          ? verifiedSeat
          : seatConsent
            ? {
                consent_type: seatConsent.consent_type,
                status: seatConsent.status,
                granted_at: seatConsent.granted_at,
                revoked_at: seatConsent.revoked_at,
              }
            : null,
        consents: rows.map((r) => ({
          consent_type: r.consent_type,
          status: r.status,
          granted_at: r.granted_at,
          revoked_at: r.revoked_at,
        })),
      };
    });

    const rro = attempt('rro', async () => {
      const [state] = await db
        .select()
        .from(rro_state)
        .where(eq(rro_state.profile_id, profileId))
        .limit(1);
      const transitions = await db
        .select()
        .from(rro_transition)
        .where(eq(rro_transition.profile_id, profileId))
        .orderBy(desc(rro_transition.created_at), desc(rro_transition.id))
        .limit(CASE_LIMITS.transitions);
      return {
        current_state: state?.current_state ?? null,
        goal: state?.goal ?? null,
        entered_at: state?.entered_at ?? null,
        review_required: state?.review_required ?? false,
        review_reason: state?.review_reason ?? null,
        suggested_state: state?.suggested_state ?? null,
        suggested_by: state?.suggested_by ?? null,
        suggested_at: state?.suggested_at ?? null,
        suggested_rationale: state?.suggested_rationale ?? null,
        history: transitions.map((t) => ({
          id: t.id,
          from_state: t.from_state,
          to_state: t.to_state,
          reason: t.reason,
          source: t.source,
          override_of_review: t.override_of_review,
          created_at: t.created_at,
        })),
      };
    });

    const plan = attempt('plan', () => this.readPlan(profileId));

    const tasks = attempt('tasks', async () => {
      const rows = await db
        .select()
        .from(care_plan_task)
        .where(and(eq(care_plan_task.profile_id, profileId), eq(care_plan_task.status, 'active')))
        .orderBy(asc(care_plan_task.item_key))
        .limit(CASE_LIMITS.tasks);
      return rows.map(toTaskView);
    });

    const notes = attempt('notes', async () => {
      const [{ total }] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(clinician_note)
        .where(eq(clinician_note.profile_id, profileId));
      const rows = await db
        .select()
        .from(clinician_note)
        .where(eq(clinician_note.profile_id, profileId))
        .orderBy(desc(clinician_note.created_at), desc(clinician_note.id))
        .limit(query.notes_limit);
      return { total, items: rows.map(toNoteView) };
    });

    const checkIns = attempt('check_ins', async () => {
      const [{ total }] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(care_plan_check_in)
        .where(eq(care_plan_check_in.profile_id, profileId));
      const rows = await db
        .select()
        .from(care_plan_check_in)
        .where(eq(care_plan_check_in.profile_id, profileId))
        .orderBy(desc(care_plan_check_in.check_in_date))
        .limit(query.check_ins_limit);
      const [last] = await db
        .select({ d: sql<string | null>`max(${care_plan_check_in.check_in_date})::text` })
        .from(care_plan_check_in)
        .where(eq(care_plan_check_in.profile_id, profileId));
      const [since] = await db
        .select({ s: sql<Date | null>`min(${care_plan_task.active_from})` })
        .from(care_plan_task)
        .where(and(eq(care_plan_task.profile_id, profileId), eq(care_plan_task.status, 'active')));
      return {
        total,
        last_check_in_date: last?.d ?? null,
        overdue: isCheckInOverdue({
          lastCheckInDate: last?.d ?? null,
          tasksSince: since?.s ? new Date(since.s) : null,
          today,
          afterDays: config.CHECKIN_REMINDER_AFTER_DAYS,
        }),
        items: rows.map((c) => ({
          id: c.id,
          check_in_date: c.check_in_date,
          entries: c.entries,
          wellbeing_score: c.wellbeing_score,
          note: c.note,
          source: c.source,
          checked_in_by_user_id: c.checked_in_by_user_id,
          created_at: c.created_at,
        })),
      };
    });

    const adherence = attempt('adherence', async () => {
      const from = toDateString(dayNumber(today) - (ADHERENCE_WINDOW_DAYS - 1));
      return loadAdherence(profileId, from, today);
    });

    const confirmedDomains = attempt('domain_map', () =>
      db
        .select()
        .from(rro_domain_state)
        .where(eq(rro_domain_state.profile_id, profileId))
        .orderBy(asc(rro_domain_state.domain)),
    );

    const redFlags = attempt('red_flags', async () => {
      const open = await db
        .select()
        .from(profile_red_flags)
        .where(
          and(eq(profile_red_flags.profile_id, profileId), eq(profile_red_flags.status, 'open')),
        )
        .orderBy(asc(profile_red_flags.raised_at), asc(profile_red_flags.id))
        .limit(CASE_LIMITS.red_flags);
      const [{ cleared }] = await db
        .select({ cleared: sql<number>`count(*)::int` })
        .from(profile_red_flags)
        .where(
          and(eq(profile_red_flags.profile_id, profileId), eq(profile_red_flags.status, 'cleared')),
        );
      return { open_count: open.length, cleared_count: cleared, open: open.map(toRedFlagView) };
    });

    const reassessments = attempt('reassessments', async () => {
      const rows = await db
        .select()
        .from(reassessment_trigger)
        .where(
          and(
            eq(reassessment_trigger.profile_id, profileId),
            eq(reassessment_trigger.status, 'pending'),
          ),
        )
        .orderBy(asc(reassessment_trigger.created_at), asc(reassessment_trigger.id))
        .limit(CASE_LIMITS.reassessments);
      return { pending_count: rows.length, pending: rows.map(toReassessmentView) };
    });

    const outcomeReviews = attempt('outcome_reviews', async () => {
      const [{ total }] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(care_outcome_review)
        .where(eq(care_outcome_review.profile_id, profileId));
      const rows = await db
        .select()
        .from(care_outcome_review)
        .where(eq(care_outcome_review.profile_id, profileId))
        .orderBy(desc(care_outcome_review.created_at), desc(care_outcome_review.id))
        .limit(query.outcome_reviews_limit);
      return { total, items: rows.map(toReviewView) };
    });

    const team = attempt('care_team', () =>
      this.careTeam.list(
        {
          authId: caller.authId,
          roles: caller.roles,
          permissions: caller.permissions,
        } as CareTeamActor,
        profileId,
      ),
    );

    const [
      consentR,
      rroR,
      caseReadR,
      classificationsR,
      readingsR,
      reportsR,
      planR,
      tasksR,
      notesR,
      checkInsR,
      adherenceR,
      confirmedR,
      redFlagsR,
      reassessmentsR,
      reviewsR,
      teamR,
    ] = await Promise.all([
      consent,
      rro,
      caseRead,
      classifications,
      readings,
      reports,
      plan,
      tasks,
      notes,
      checkIns,
      adherence,
      confirmedDomains,
      redFlags,
      reassessments,
      outcomeReviews,
      team,
    ]);

    // ── Sections that combine two reads ──
    const intake: SectionOutcome<unknown> = caseReadR.ok
      ? { ok: true, value: caseReadR.value.intake }
      : caseReadR;

    // The domain map: the confirmed rows are local and always shown when readable; the latest
    // classification is ai-content's. The section is `unavailable` when either half is.
    const domainMap: SectionOutcome<unknown> = !confirmedR.ok
      ? confirmedR
      : {
          ok: true,
          value: buildDomainMap(
            confirmedR.value,
            caseReadR.ok ? caseReadR.value.latest_classification : null,
            caseReadR.ok ? null : caseReadR.reason,
          ),
        };
    const domainMapStatus: CaseSectionStatus = confirmedR.ok && caseReadR.ok ? 'ok' : 'unavailable';

    const transition: SectionOutcome<unknown> = !classificationsR.ok
      ? classificationsR
      : await attempt('transition_review', async () => {
          const { evaluated_at, review } = await this.transitionReview.compute(
            profileId,
            now,
            classificationsR.value,
          );
          return { evaluated_at, ...review };
        });

    const outcomes: Record<CaseSection, SectionOutcome<unknown>> = {
      consent: consentR,
      rro: rroR,
      intake,
      readings: readingsR.ok ? { ok: true, value: shapeReadings(readingsR.value) } : readingsR,
      reports: reportsR,
      plan: planR,
      tasks: tasksR,
      notes: notesR,
      check_ins: checkInsR,
      adherence: adherenceR,
      domain_map: domainMap,
      transition_review: transition,
      red_flags: redFlagsR,
      reassessments: reassessmentsR,
      outcome_reviews: reviewsR,
      care_team: teamR,
    };

    const sections_status = {} as Record<CaseSection, CaseSectionStatus>;
    const unavailable_reasons: Partial<Record<CaseSection, string>> = {};
    const sections: Partial<Record<CaseSection, unknown>> = {};
    for (const name of CASE_SECTIONS) {
      const outcome = outcomes[name];
      if (name === 'domain_map') {
        sections_status[name] = domainMapStatus;
        sections[name] = outcome.ok ? outcome.value : null;
        if (domainMapStatus === 'unavailable') {
          unavailable_reasons[name] = !confirmedR.ok
            ? confirmedR.reason
            : !caseReadR.ok
              ? caseReadR.reason
              : 'UNAVAILABLE';
        }
        continue;
      }
      sections_status[name] = outcome.ok ? 'ok' : 'unavailable';
      sections[name] = outcome.ok ? outcome.value : null;
      if (!outcome.ok) unavailable_reasons[name] = outcome.reason;
    }

    const returned = CASE_SECTIONS.filter((s) => sections_status[s] === 'ok');
    await this.audit(caller, profileId, request, startedAt, returned, sections_status);

    return {
      profile: {
        id: profile.id,
        first_name: profile.first_name,
        last_name: profile.last_name,
        relation: profile.relation,
        is_self: profile.is_self,
        gender: profile.gender,
        age_years: age,
        status: profile.status,
        created_at: profile.created_at,
      },
      caller: { membership_id: seat.id, role: seat.role, is_lead: seat.is_lead },
      ...sections,
      sections_status,
      unavailable_reasons,
    };
  }

  // ── Section readers ──

  private async readCase(profileId: string) {
    const res = await withTimeout(
      this.aiContent.get<{ data: CaseReadData }>(`/internal/profiles/${profileId}/case-read`),
    );
    return res.data;
  }

  /** A route of ai-content that applies its own access rules, called as the clinician. */
  private async userRoute<T>(
    path: string,
    request: CaseRequestInfo,
  ): Promise<{ data: T; meta: Record<string, unknown> }> {
    if (!request.authorization) throw Object.assign(new Error('no token'), { status: 401 });
    const response = await this.fetcher(`${config.AI_CONTENT_SERVICE_URL}${path}`, {
      headers: {
        Authorization: request.authorization,
        ...(request.correlationId ? { 'X-Correlation-ID': request.correlationId } : {}),
      },
      signal: AbortSignal.timeout(AI_CONTENT_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw Object.assign(new Error(`ai-content ${response.status}`), { status: response.status });
    }
    const body = (await response.json()) as { data: T; meta?: Record<string, unknown> };
    return { data: body.data, meta: body.meta ?? {} };
  }

  private async readReports(profileId: string, limit: number, request: CaseRequestInfo) {
    const list = await this.userRoute<
      Array<Record<string, unknown> & { id: string; processing_status: string }>
    >(`/profiles/${profileId}/reports?limit=${limit}`, request);
    const reports = await Promise.all(
      list.data.map(async (report) => {
        if (report.processing_status !== 'read') {
          return { ...report, sections_status: 'ok' as const, sections: [] as unknown[] };
        }
        try {
          const sections = await this.userRoute<unknown[]>(
            `/reports/${report.id}/sections`,
            request,
          );
          return { ...report, sections_status: 'ok' as const, sections: sections.data };
        } catch (error) {
          logger.warn({ error, reportId: report.id }, 'Report sections unavailable');
          return { ...report, sections_status: 'unavailable' as const, sections: [] as unknown[] };
        }
      }),
    );
    const total = typeof list.meta.total === 'number' ? list.meta.total : reports.length;
    return { total, items: reports };
  }

  private async readPlan(profileId: string) {
    const [plan] = await db
      .select()
      .from(care_plans)
      .where(and(eq(care_plans.profile_id, profileId), ne(care_plans.status, 'archived')))
      .orderBy(sql`(${care_plans.status} = 'active') DESC`, desc(care_plans.created_at))
      .limit(1);
    if (!plan)
      return {
        status: 'none' as const,
        plan_id: null,
        current_version: null,
        in_effect: null,
        draft: null,
      };

    const versions = await db
      .select()
      .from(care_plan_versions)
      .where(eq(care_plan_versions.care_plan_id, plan.id))
      .orderBy(desc(care_plan_versions.version));
    const inEffect =
      plan.status === 'active'
        ? versions.find((v) => v.version === plan.current_version && v.status === 'approved')
        : undefined;
    const latest = versions[0];
    const draft = latest?.status === 'draft' ? latest : undefined;

    return {
      status: plan.status === 'active' ? ('approved' as const) : ('draft' as const),
      plan_id: plan.id,
      current_version: plan.current_version,
      in_effect: inEffect ? versionView(inEffect) : null,
      // Drafts are the team's working copy; the owner's own routes never return them.
      draft: draft ? versionView(draft) : null,
    };
  }

  private async audit(
    caller: CaseCaller,
    profileId: string,
    request: CaseRequestInfo,
    startedAt: number,
    returned: CaseSection[],
    status: Record<CaseSection, CaseSectionStatus>,
  ) {
    try {
      await db.insert(phi_access_log).values({
        actor_id: caller.authId,
        actor_role: caller.roles.includes('provider') ? 'provider' : (caller.roles[0] ?? null),
        profile_id: profileId,
        action: 'case.read.sections',
        resource_type: 'case',
        resource_id: profileId,
        purpose: 'care_delivery',
        method: 'GET',
        path: request.path,
        status_code: 200,
        success: true,
        duration_ms: Date.now() - startedAt,
        ip: request.ip,
        user_agent: request.userAgent,
        correlation_id: request.correlationId,
        detail: { sections_returned: returned, sections_status: status },
      });
    } catch (error) {
      // Same stance as the audit middleware: a lost row is logged loudly, the read is not lost.
      logger.error({ error, profileId }, 'Case detail PHI audit write failed');
    }
  }
}

// ── Pure helpers ──

interface CaseReadData {
  intake: unknown;
  latest_classification: {
    id: string;
    created_at: string;
    config_version: string | null;
    suggested_state: string | null;
    overall: unknown;
    domains: Record<string, { score: number | null; status: string; basis: unknown[] }>;
  } | null;
}

function withTimeout<T>(promise: Promise<T>, ms = AI_CONTENT_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** `sex` only for the two values ai-content knows; `age` only when the date of birth is known. */
export function benchmarkSubject(gender: string | null, age: number | null): string {
  const params: string[] = [];
  if (gender === 'male' || gender === 'female') params.push(`sex=${gender}`);
  if (age !== null) params.push(`age=${age}`);
  return params.length ? `?${params.join('&')}` : '';
}

function versionView(v: typeof care_plan_versions.$inferSelect) {
  const items = (Array.isArray(v.items) ? v.items : []) as Array<Record<string, unknown>>;
  return {
    id: v.id,
    version: v.version,
    status: v.status,
    title: v.title,
    summary: v.summary,
    notes_for_patient: v.notes_for_patient,
    items,
    items_count: items.length,
    pending_clinician_items: items.filter((i) => i.clinician_to_complete === true).length,
    generation: v.generation ?? null,
    created_by: v.created_by,
    approved_by: v.approved_by,
    approved_at: v.approved_at,
    created_at: v.created_at,
  };
}

/** Readings as ai-content answered them, with the counts a clinician scans first. */
function shapeReadings(raw: Record<string, unknown>) {
  const body = raw;
  const panels = (body.panels ?? []) as Array<{ markers: Array<{ provisional?: boolean }> }>;
  const unmapped = (body.unmapped ?? []) as Array<{ provisional?: boolean }>;
  const markers = panels.flatMap((p) => p.markers);
  return {
    ...body,
    summary: {
      markers: markers.length,
      proposed: markers.filter((m) => m.provisional === true).length,
      unmapped: unmapped.length,
    },
  };
}

/**
 * One row per framework domain that has either a confirmed state or a classification: the
 * confirmed state (what the lead set), the baseline and goal, and the latest classification
 * with its evidence. `trend_vs_baseline` follows the outcome review's definition.
 */
export function buildDomainMap(
  confirmed: Array<typeof rro_domain_state.$inferSelect>,
  latest: CaseReadData['latest_classification'],
  classificationUnavailable: string | null,
) {
  const byDomain = new Map(confirmed.map((r) => [r.domain as RroDomain, r]));
  const domains = RRO_DOMAINS.filter((d) => byDomain.has(d) || latest?.domains[d]).map((d) => {
    const row = byDomain.get(d);
    const cls = latest?.domains[d] ?? null;
    const current = (cls?.status ?? row?.status ?? null) as RroDomainStatus | null;
    return {
      domain: d,
      baseline_status: row?.baseline_status ?? null,
      confirmed: row
        ? {
            score: row.score,
            status: row.status,
            set_by: row.set_by,
            set_at: row.set_at,
            basis: row.basis ?? null,
          }
        : null,
      latest_classification: cls
        ? { score: cls.score, status: cls.status, basis: cls.basis }
        : null,
      status_90d: row?.status_90d ?? null,
      goal_status: row?.goal_status ?? null,
      trend_vs_baseline: trend(row?.baseline_status ?? null, current),
    };
  });
  return {
    classification: latest
      ? {
          available: true as const,
          id: latest.id,
          created_at: latest.created_at,
          config_version: latest.config_version,
          suggested_state: latest.suggested_state,
          overall: latest.overall,
        }
      : { available: false as const, reason: classificationUnavailable ?? 'no_classification' },
    domains,
  };
}

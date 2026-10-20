import type { RateLimitConfig } from './rate-limit.js';

/**
 * The ONE place a request budget is decided (V-W13-7).
 *
 * Every limiter in user-provider, auth and ai-content is built from an entry here:
 *
 *     rateLimit(limit('care-plans.write'))
 *
 * so the table in docs/33-rate-limits.md, the code and the tests read the same numbers. A limit
 * is a fixed window per key (Redis INCR + EXPIRE, see rate-limit.ts): the (max+1)th request in
 * the window is refused with 429 RATE_LIMITED and a Retry-After header.
 *
 * Environment overrides (documented in docs/33):
 *
 *   LIMITS_<NAME>_MAX         per entry, <NAME> = the entry name upper-cased, every non
 *                             alphanumeric character becoming "_" ("care-plans.write" ->
 *                             LIMITS_CARE_PLANS_WRITE_MAX). Always applies.
 *   LIMITS_<NAME>_WINDOW_MS   the same for the window.
 *   LIMITS_WINDOW_MS          every window at once. TEST INSTANCES ONLY: it lets the rate-limit
 *                             suite watch a window reset in seconds.
 *   LIMITS_MULTIPLIER         multiplies the max of every entry marked `relaxable` (default 1).
 *                             The default e2e runner sets it high so suites that make hundreds of
 *                             requests from one account are not throttled by limits they are not
 *                             testing; the dedicated rate-limit suite runs against an instance
 *                             started WITHOUT it. Entries that existing suites assert at their
 *                             exact production number are not `relaxable` and ignore it.
 *
 * Production leaves all of these unset.
 */
export interface LimitPolicy {
  max: number;
  windowMs: number;
  by: 'ip' | 'account' | 'service';
  methods?: 'all' | 'writes';
  /** False for budgets an older suite asserts at the production number. */
  relaxable: boolean;
  /** Class of route, for the table. */
  kind: 'read' | 'heavy-read' | 'write' | 'sensitive-write' | 'ai' | 'public' | 'credential';
  why: string;
}

const MIN = 60_000;

const R = (
  max: number,
  kind: LimitPolicy['kind'],
  why: string,
  extra: Partial<LimitPolicy> = {},
): LimitPolicy => ({
  max,
  windowMs: MIN,
  by: 'account',
  methods: 'all',
  relaxable: true,
  kind,
  why,
  ...extra,
});

/** Budgets that existed before V-W13-7: same numbers, same key prefixes, not relaxable. */
const P = (
  max: number,
  kind: LimitPolicy['kind'],
  why: string,
  extra: Partial<LimitPolicy> = {},
): LimitPolicy => R(max, kind, why, { relaxable: false, ...extra });

const WRITE =
  'Writes change clinical or account state and may send mail: 30 a minute is far above a person, far below a script.';

export const LIMIT_POLICIES = {
  // ── user-provider: existing budgets, unchanged ────────────────────────────
  profiles: P(120, 'read', 'Profile routes; one account, any number of devices.'),
  'care-plans': P(120, 'read', 'Care plan routes.'),
  'care-team': P(120, 'read', 'Care team routes.'),
  'care-team-mine': P(120, 'read', 'Provider patient list.'),
  'red-flags': P(120, 'read', 'Red flag routes.'),
  'care-plan-tasks': P(120, 'read', 'Care plan task routes.'),
  'clinician-notes': P(120, 'read', 'Clinician note routes.'),
  'check-ins': P(120, 'read', 'Check-in routes.'),
  adherence: P(120, 'read', 'Adherence reads.'),
  outcomes: P(120, 'read', 'Stored per-period outcome reads.'),
  'outcome-review': P(120, 'read', 'Outcome review routes.'),
  reassessments: P(120, 'read', 'Reassessment routes.'),
  'rro-confirm': P(60, 'sensitive-write', 'Physician confirm: lead only.'),
  'transition-review': P(60, 'heavy-read', 'Transition criteria evaluation reads several tables.'),
  'case-detail': P(60, 'heavy-read', 'Case detail fans out to every section.'),
  'health-map': P(60, 'heavy-read', 'Health map computes baseline, current and 90-day per domain.'),
  dashboard: P(60, 'heavy-read', 'Dashboard assembles the health map and plan.'),
  reports: P(60, 'heavy-read', 'Provider outcomes and adherence reports.'),
  'admin-reports': P(60, 'heavy-read', 'Admin aggregates across every profile.'),
  'admin-console': P(60, 'heavy-read', 'Admin console counts.'),
  'consent-owner': P(120, 'read', 'Verified consent: account holder routes.'),
  'consent-resend': P(
    5,
    'sensitive-write',
    'One re-send is allowed; the rest are refused cheaply.',
    {
      windowMs: MIN,
    },
  ),
  'consent-public': P(20, 'public', 'Emailed link routes, no login: counted per address.', {
    by: 'ip',
  }),

  // ── user-provider: added in V-W13-7 ───────────────────────────────────────
  'profiles.write': R(30, 'write', WRITE, { methods: 'writes' }),
  'care-plans.write': R(30, 'write', WRITE, { methods: 'writes' }),
  'care-team.write': R(30, 'write', WRITE, { methods: 'writes' }),
  'red-flags.write': R(30, 'write', WRITE, { methods: 'writes' }),
  'care-review.write': R(30, 'write', WRITE, { methods: 'writes' }),
  'care-tracking.write': R(30, 'write', WRITE, { methods: 'writes' }),
  'rro-confirm.write': R(30, 'write', WRITE, { methods: 'writes' }),
  'health-map.write': R(30, 'write', WRITE, { methods: 'writes' }),
  'consent-request': R(
    10,
    'sensitive-write',
    'Each request sends an email to a person who did not ask for one.',
  ),
  users: R(120, 'read', 'Own account routes.'),
  'users.write': R(30, 'write', WRITE, { methods: 'writes' }),
  'users.sensitive': R(
    5,
    'sensitive-write',
    'Data export, portable export, erasure: expensive and irreversible.',
  ),
  'users.admin': R(60, 'read', 'Admin user lookups.'),
  'providers.public': R(120, 'public', 'Public provider listing, counted per address.', {
    by: 'ip',
  }),
  'providers.me': R(120, 'read', 'Provider own routes.'),
  'providers.write': R(30, 'write', WRITE, { methods: 'writes' }),
  'marketplace.public': R(120, 'public', 'Public marketplace search, counted per address.', {
    by: 'ip',
  }),
  'marketplace.me': R(120, 'read', 'Saved items and recommendations.'),
  'marketplace.write': R(30, 'write', WRITE, { methods: 'writes' }),
  admin: R(120, 'read', 'Admin moderation and analytics reads.'),
  'admin.write': R(30, 'write', WRITE, { methods: 'writes' }),
  progress: R(120, 'read', 'Progress tracking reads.'),
  'progress.write': R(60, 'write', 'Logging entries and habit check-ins can be rapid taps.', {
    methods: 'writes',
  }),
  'provider-onboarding': R(120, 'read', 'Provider onboarding form reads.'),
  'provider-onboarding.write': R(30, 'write', WRITE, { methods: 'writes' }),
  'provider-onboarding.admin': R(60, 'read', 'Admin onboarding review.'),

  // ── auth ──────────────────────────────────────────────────────────────────
  'auth.register': R(20, 'credential', 'Account creation per address.', { by: 'ip' }),
  'auth.refresh': R(60, 'credential', 'Token refresh per address.', { by: 'ip' }),
  'auth.logout': R(60, 'credential', 'Logout per address.', { by: 'ip' }),
  'auth.oauth': R(20, 'credential', 'Google sign-in per address.', { by: 'ip' }),
  'auth.verify-email': R(20, 'credential', 'Email verification token guessing, per address.', {
    by: 'ip',
  }),
  'auth.verify-token': R(60, 'credential', 'Token introspection per address.', { by: 'ip' }),
  'auth.change-password': R(5, 'sensitive-write', 'The current password is the guess target.'),
  'auth.account': R(120, 'read', 'Authenticated account routes (sessions, consents, logout-all).'),
  'auth.rbac': R(60, 'read', 'Role and permission reads (admin).'),
  'auth.rbac.write': R(
    10,
    'sensitive-write',
    'Role and permission changes decide who can do what: 10 a minute.',
    {
      methods: 'writes',
    },
  ),
  'auth.admin': R(60, 'read', 'Admin audit log.'),

  // ── ai-content ────────────────────────────────────────────────────────────
  'ai.generate': R(
    10,
    'ai',
    'Each call is a model call (cost and latency): 10 a minute per account.',
    {
      methods: 'writes',
    },
  ),
  'ai.converse': R(
    20,
    'ai',
    'A conversation turn is a model call, but people reply in bursts: 20 a minute.',
    {
      methods: 'writes',
    },
  ),
  'ai.admin': R(10, 'ai', 'Admin embedding generation and prompt edits.', { methods: 'writes' }),
  // Existing ai-content budgets (same numbers, same key prefixes), now in the registry.
  'care_plan.draft': P(6, 'ai', 'Care plan draft: a model call per request, refusals counted too.'),
  'outcome.narrative': P(6, 'ai', 'Outcome review narrative: a model call per request.'),
  'outcome.narrative.list': P(60, 'read', 'Stored narrative list.'),
  'rro.domain_classification': P(30, 'ai', 'Domain classification: a model call per request.'),
  'report_sections.generate': P(10, 'ai', 'Section generation: a model call per request.'),
  'readings.extract': P(10, 'ai', 'Biomarker extraction: parser plus model fallback.'),
  'reports.declare': P(10, 'write', 'Declaring a report creates an upload.'),
  'reports.complete': P(20, 'write', 'Completing an upload starts reading.'),
  'reports.retry': P(10, 'write', 'Retry re-runs OCR.'),
  'reports.download': P(30, 'read', 'Presigned download links.'),
  intake: P(60, 'write', 'Intake submission is the input to a paid model call.'),
  'ai-content.read': R(120, 'read', 'Document, session and notification reads.'),
  'ai-content.write': R(30, 'write', WRITE, { methods: 'writes' }),
  // HMAC-only routes: one model call per request, counted per calling SERVICE (G157).
  'internal-ai.classify': R(
    60,
    'ai',
    'Service call, a model call per request: 60 a minute per calling service.',
    { by: 'service' },
  ),
  'internal-ai.summary': R(
    60,
    'ai',
    'Service call, a model call per request: 60 a minute per calling service.',
    { by: 'service' },
  ),
  'rro-ai.read': R(60, 'read', 'Stored classification and summary reads.'),
} satisfies Record<string, LimitPolicy>;

export type LimitName = keyof typeof LIMIT_POLICIES;

const envKey = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]/g, '_');

function intEnv(name: string): number | undefined {
  const raw = Bun.env[name];
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return n;
}

/** The effective policy for an entry, environment overrides applied. */
export function resolveLimit(name: LimitName): LimitPolicy {
  const base = LIMIT_POLICIES[name] as LimitPolicy;
  const key = envKey(name);
  const multiplier = intEnv('LIMITS_MULTIPLIER') ?? 1;
  const max = intEnv(`LIMITS_${key}_MAX`) ?? (base.relaxable ? base.max * multiplier : base.max);
  const windowMs = intEnv(`LIMITS_${key}_WINDOW_MS`) ?? intEnv('LIMITS_WINDOW_MS') ?? base.windowMs;
  return { ...base, max, windowMs };
}

/** What `rateLimit(...)` takes, for an entry: `rateLimit(limit('care-plans.write'))`. */
export function limit(name: LimitName): RateLimitConfig {
  const p = resolveLimit(name);
  return { windowMs: p.windowMs, max: p.max, keyPrefix: name, by: p.by, methods: p.methods };
}

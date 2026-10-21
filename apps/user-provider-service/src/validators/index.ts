import {
  CAREGIVER_CONSENT_TYPES,
  NOTIFICATION_CHANNELS as NOTIFY_CHANNELS,
  PROFILE_RELATIONS,
  RRO_STATES,
  RRO_TRANSITION_SOURCES,
} from '@longeny/types';
import { uuidSchema } from '@longeny/validators';
import { z } from 'zod';
import { careTeamRoleEnum } from '../db/schema.js';

// Re-export shared validators
export {
  uuidSchema,
  paginationSchema,
  updateProfileSchema,
  healthProfileSchema,
  onboardingSchema,
  preferencesSchema,
  providerRegisterSchema,
  programSchema,
  productSchema,
  availabilityRuleSchema,
  reviewSchema,
  habitSchema,
  habitCheckinSchema,
  progressEntrySchema,
} from '@longeny/validators';

// ── Service-specific schemas ──

export const updateProviderProfileSchema = z.object({
  businessName: z.string().min(1).max(200).trim().optional(),
  displayName: z.string().max(200).trim().optional(),
  bio: z.string().max(5000).optional(),
  specialties: z.array(z.string()).optional(),
  credentials: z.array(z.string()).optional(),
  yearsExperience: z.number().int().nonnegative().optional(),
  hourlyRate: z.number().nonnegative().optional(),
  currency: z.string().length(3).optional(),
  location: z
    .object({
      city: z.string().max(100).optional(),
      state: z.string().max(50).optional(),
      lat: z.number().optional(),
      lng: z.number().optional(),
    })
    .optional(),
  serviceAreaRadiusMiles: z.number().int().positive().optional(),
  offersVirtual: z.boolean().optional(),
  offersInPerson: z.boolean().optional(),
  websiteUrl: z.string().url().optional().nullable(),
  socialLinks: z.record(z.string()).optional(),
  cancellationPolicy: z.string().max(2000).optional(),
  cancellationHours: z.number().int().nonnegative().optional(),
});

export const verificationDocumentSchema = z.object({
  documentType: z.string().min(1).max(50),
  documentUrl: z.string().url(),
  notes: z.string().max(1000).optional(),
});

export const availabilityOverrideSchema = z.object({
  date: z.string().date(),
  startTime: z
    .string()
    .regex(/^\d{2}:\d{2}$/, 'Must be HH:mm format')
    .optional(),
  endTime: z
    .string()
    .regex(/^\d{2}:\d{2}$/, 'Must be HH:mm format')
    .optional(),
  isBlocked: z.boolean().default(false),
  reason: z.string().max(200).optional(),
});

export const marketplaceSearchSchema = z.object({
  q: z.string().max(200).optional(),
  category: z.string().max(100).optional(),
  subcategory: z.string().max(100).optional(),
  entityType: z.enum(['provider', 'program', 'product']).optional(),
  minPrice: z.coerce.number().nonnegative().optional(),
  maxPrice: z.coerce.number().nonnegative().optional(),
  offersVirtual: z.coerce.boolean().optional(),
  offersInPerson: z.coerce.boolean().optional(),
  city: z.string().max(100).optional(),
  state: z.string().max(50).optional(),
  minRating: z.coerce.number().min(0).max(5).optional(),
  sortBy: z
    .enum(['relevance', 'rating', 'price_asc', 'price_desc', 'newest', 'popularity'])
    .default('relevance'),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const savedItemSchema = z.object({
  entityType: z.enum(['provider', 'program', 'product']),
  entityId: z.string().uuid(),
});

export const adminProviderStatusSchema = z.object({
  status: z.enum(['pending', 'verified', 'suspended', 'rejected', 'deactivated']),
  reason: z.string().max(1000).optional(),
});

export const adminUserStatusSchema = z.object({
  status: z.enum(['active', 'inactive', 'suspended', 'deactivated']),
  reason: z.string().max(1000).optional(),
});

export const adminProgramStatusSchema = z.object({
  status: z.enum(['draft', 'active', 'paused', 'archived']),
  reason: z.string().max(1000).optional(),
});

export const adminModerationSchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'escalated']),
  reviewNotes: z.string().max(2000).optional(),
  actionTaken: z.string().max(100).optional(),
});

export const adminVerifyProviderSchema = z.object({
  verificationIds: z.array(z.string().uuid()).optional(),
  notes: z.string().max(1000).optional(),
});

/**
 * PUT /admin/providers/:id/suspend — the handler reads `body.reason`, so a
 * bodyless request used to dereference `undefined` and answer 500. Every field
 * is optional, which makes `{}` the minimum valid body; `.default({})` keeps a
 * genuinely absent body a 200 rather than turning the fix into a new 400.
 */
export const adminSuspendProviderSchema = z
  .object({
    reason: z.string().max(1000).optional(),
  })
  .default({});

/**
 * PUT /admin/settings — `settings` is required rather than defaulted: an absent
 * list used to make the call a silent no-op that still wrote an audit row.
 */
export const adminSettingsUpdateSchema = z.object({
  settings: z
    .array(
      z.object({
        key: z.string().min(1).max(200),
        // Any JSON value, including null — the column is jsonb and callers
        // legitimately store booleans, numbers and objects.
        value: z.unknown(),
      }),
    )
    .min(1),
});

/**
 * POST /admin/reports/export — the report type is the switch the service
 * branches on, so it is constrained here and the service's own default branch
 * becomes unreachable defence rather than the only check.
 */
export const adminReportExportSchema = z.object({
  reportType: z.enum(['users', 'providers', 'programs']),
  format: z.string().max(20).default('json'),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
  filters: z.record(z.unknown()).optional(),
});

/**
 * PUT /admin/content-flags/:id — an invalid `status` used to reach Postgres and
 * fail there as a 500; the enum mirrors `flagStatusEnum` in the schema.
 */
export const adminContentFlagResolveSchema = z.object({
  status: z.enum(['open', 'reviewing', 'resolved', 'dismissed']),
  resolutionNotes: z.string().max(2000).optional(),
});

export const onboardingStepSchema = z.object({
  step: z.number().int().positive(),
  data: z.record(z.unknown()),
});

export const slotsQuerySchema = z.object({
  date: z.string().date(),
  timezone: z.string().max(50).default('America/New_York'),
});

// ── Multi-Profile / Family (RRO) schemas ──

// The taxonomy has one definition, in @longeny/types. These four lists were
// copied out of it here, which is how `source` below drifted: two of the five
// transition sources were missing and no build ever noticed.

/**
 * An optional field a form left untouched arrives as `""`, not as absent.
 *
 * Zod's `.email()` and `.url()` reject an empty string, so a client that sent
 * every field in its form — the normal thing to do — got a 400 naming a field
 * the user never filled in. `lastName` accepted `""` only because it carries no
 * format check, so the API disagreed with itself field by field.
 *
 * Treat empty as absent, before the format check runs.
 */
const blankAsAbsent = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

export const createProfileSchema = z.object({
  relation: z.enum(PROFILE_RELATIONS),
  firstName: z.string().min(1).max(100).trim(),
  lastName: z.string().max(100).trim().optional(),
  email: blankAsAbsent(z.string().email().max(255)),
  phone: blankAsAbsent(z.string().min(5).max(30)),
  dateOfBirth: blankAsAbsent(z.string().date()),
  gender: z.enum(['male', 'female', 'non_binary', 'prefer_not_to_say']).optional(),
  avatarUrl: blankAsAbsent(z.string().url()),
  notes: z.string().max(2000).optional(),
  goal: z.string().max(1000).optional(),
});

export const updateProfileScopedSchema = z.object({
  relation: z.enum(PROFILE_RELATIONS).optional(),
  firstName: z.string().min(1).max(100).trim().optional(),
  lastName: z.string().max(100).trim().optional(),
  email: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().email().max(255).optional().nullable(),
  ),
  phone: z.string().min(5).max(30).optional().nullable(),
  dateOfBirth: z.string().date().optional().nullable(),
  gender: z.enum(['male', 'female', 'non_binary', 'prefer_not_to_say']).optional(),
  avatarUrl: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().url().optional().nullable(),
  ),
  notes: z.string().max(2000).optional().nullable(),
});

export const caregiverConsentSchema = z.object({
  // Was free text: 'banana_pudding' returned 201 and was stored, so the audit
  // table faithfully recorded a consent type nothing could query. The list is
  // the taxonomy, imported rather than re-typed.
  consentType: z.enum(CAREGIVER_CONSENT_TYPES),
  status: z.enum(['granted', 'revoked']).default('granted'),
  documentUrl: blankAsAbsent(z.string().url()),
  notes: z.string().max(2000).optional(),
});

export const notificationTargetSchema = z.object({
  channel: z.enum(NOTIFY_CHANNELS),
  destination: z.string().min(1).max(500),
  calendarId: z.string().max(255).optional(),
});

export const notifyProfileSchema = z.object({
  profileId: z.string().uuid(),
  channel: z.enum(NOTIFY_CHANNELS).optional(),
  subject: z.string().max(255).optional(),
  body: z.string().max(5000),
  metadata: z.record(z.unknown()).optional(),
  /**
   * One attachment, for a calendar invite. Bounded at 100 KB: an ICS event is a
   * couple of kilobytes, and this endpoint is not a file transfer.
   */
  attachment: z
    .object({
      filename: z.string().max(120),
      contentType: z.string().max(100),
      content: z.string().max(100_000),
      method: z.string().max(20).optional(),
    })
    .optional(),
});

export const rroTransitionSchema = z.object({
  profileId: z.string().uuid(),
  toState: z.enum(RRO_STATES),
  reason: z.string().max(1000).optional(),
  // Sources come from the taxonomy, not a second list. The hand-written literal
  // this replaced was missing 'patient' and 'admin', so a transition either of
  // them caused could not be recorded with its real origin.
  source: z.enum(RRO_TRANSITION_SOURCES).default('system'),
  goal: z.string().max(1000).optional(),
  metadata: z.record(z.unknown()).optional(),
});

/**
 * POST /internal/profiles/resolve — the ownership question, asked by another service.
 *
 * Services that store profile-scoped data (intake, documents, AI output) live in
 * their own databases and cannot join to `profiles`. Rather than each one
 * re-implementing the rule, they ask this service, which answers through the
 * same `assertOwnership` guard the local profile-context middleware uses.
 *
 * `profileId` omitted means "the account owner's own self profile", matching a
 * request that carries no X-Active-Profile-Id header.
 */
export const resolveProfileSchema = z.object({
  authId: z.string().uuid(),
  profileId: z.string().uuid().optional(),
});

// ── Progress: habit & goal write schemas ──
//
// The shared `habitSchema` / `habitCheckinSchema` in @longeny/validators cover
// the create-habit body only: they are required-field schemas, and the check-in
// one carries `habitId`, which these routes take from the path. The update and
// goal bodies had no schema at all, so Elysia handed the controller `unknown`.
// Each schema below mirrors the ProgressService parameter type it feeds.

const GOAL_STATUSES = ['pending', 'in_progress', 'completed', 'abandoned'] as const;

// ── Progress: review and reminder write schemas (G182, V-W14-2) ──
//
// These five bodies had no schema, so an empty or malformed body reached the service as
// undefined / Invalid Date and answered 500. A schema turns that into a 400 with field errors.

const REVIEW_TARGET_TYPES = ['PROVIDER', 'PROGRAM', 'PRODUCT'] as const;
const REMINDER_TYPES = ['habit', 'goal', 'wellness', 'custom'] as const;
const isoInstant = z.string().datetime({ offset: true });

/**
 * POST /progress/reviews. The target is `targetType` + `targetId`; `providerId` is accepted as the
 * shorthand for a provider (the field the older shared schema declared). The controller resolves
 * the pair and answers 400 when neither is present.
 */
export const createReviewSchema = z.object({
  targetType: z.enum(REVIEW_TARGET_TYPES).optional(),
  targetId: uuidSchema.optional(),
  providerId: uuidSchema.optional(),
  rating: z.number().int().min(1).max(5),
  title: z.string().max(200).optional(),
  comment: z.string().max(2000).optional(),
  bookingId: uuidSchema.optional(),
});

/** PUT /progress/reviews/:id: partial. */
export const updateReviewSchema = z.object({
  rating: z.number().int().min(1).max(5).optional(),
  title: z.string().max(200).optional(),
  comment: z.string().max(2000).optional(),
});

/** POST /progress/reviews/:id/response */
export const reviewResponseSchema = z.object({
  responseText: z.string().trim().min(1).max(2000),
});

/** POST /progress/reminders */
export const createReminderSchema = z.object({
  title: z.string().trim().min(1).max(200),
  message: z.string().max(2000).optional(),
  reminderType: z.enum(REMINDER_TYPES),
  relatedId: uuidSchema.optional(),
  scheduledAt: isoInstant,
});

/** PUT /progress/reminders/:id: partial. */
export const updateReminderSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  message: z.string().max(2000).optional(),
  scheduledAt: isoInstant.optional(),
  isActive: z.boolean().optional(),
});

/** PUT /progress/habits/:id — partial update; `id` comes from the path. */
export const updateHabitSchema = z.object({
  name: z.string().min(1).max(200).trim().optional(),
  description: z.string().max(1000).optional(),
  frequency: z.enum(['DAILY', 'WEEKLY', 'CUSTOM']).optional(),
  targetCount: z.number().int().positive().optional(),
  reminderTime: z
    .string()
    .regex(/^\d{2}:\d{2}$/, 'Must be HH:mm format')
    .optional(),
  isActive: z.boolean().optional(),
  category: z.string().max(50).optional(),
  unit: z.string().max(20).optional(),
});

/**
 * POST /progress/habits/:id/checkin — every field is optional, so a bare
 * "I did it today" check-in sends no body at all. `.default({})` keeps that
 * request valid instead of failing it on a missing body.
 */
export const habitCheckinBodySchema = z
  .object({
    notes: z.string().max(500).optional(),
    value: z.number().optional(),
    date: z.string().date().optional(),
  })
  .default({});

/** POST /progress/goals */
export const createGoalSchema = z.object({
  title: z.string().min(1).max(200).trim(),
  description: z.string().max(2000).optional(),
  targetValue: z.number().optional(),
  unit: z.string().max(50).optional(),
  category: z.string().max(100).optional(),
  startDate: z.string().date(),
  targetDate: z.string().date().optional(),
});

/** PUT /progress/goals/:id — partial update. */
export const updateGoalSchema = z.object({
  title: z.string().min(1).max(200).trim().optional(),
  description: z.string().max(2000).optional(),
  targetValue: z.number().optional(),
  unit: z.string().max(50).optional(),
  category: z.string().max(100).optional(),
  targetDate: z.string().date().optional(),
  status: z.enum(GOAL_STATUSES).optional(),
});

/** PUT /progress/goals/:id/progress — records a new current value. */
export const goalProgressSchema = z.object({
  currentValue: z.number(),
});

// ── Care plans ──

export const CARE_PLAN_FREQUENCIES = ['daily', 'weekly', 'custom'] as const;

/** The clinician-owned "when to seek urgent care" line every approved plan carries. */
export const URGENT_CARE_LINE_KEY = 'general_urgent_care_clinician_line';
/** Shortest text (trimmed) that counts as a written urgent-care line. */
export const URGENT_CARE_LINE_MIN_LENGTH = 10;

/**
 * One trackable line of a care plan. `item_key` is the stable identity the
 * adherence record joins on, so it is a machine key (snake_case) and never the
 * label a clinician may reword in the next version.
 */
export const carePlanItemSchema = z.object({
  item_key: z
    .string()
    .min(1)
    .max(120)
    .regex(/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/, 'item_key must be snake_case'),
  label: z.string().min(1).max(200).trim(),
  category: z.string().min(1).max(60).trim().optional(),
  frequency: z.enum(CARE_PLAN_FREQUENCIES),
  target_count: z.number().int().min(1).max(1000),
  instructions: z.string().max(2000).optional(),
  /**
   * Set on a placeholder the AI drafter leaves for the lead clinician to write (the
   * prescription line). A version holding one cannot be approved until it is completed
   * or removed; it never becomes a task.
   */
  clinician_to_complete: z.boolean().optional(),
});

/** POST /profiles/:profileId/care-plans and PUT …/care-plans/:planId — the full content of a version. */
export const carePlanContentSchema = z
  .object({
    title: z.string().min(1).max(200).trim(),
    summary: z.string().max(5000).optional(),
    items: z.array(carePlanItemSchema).max(100).default([]),
    notes_for_patient: z.string().max(5000).optional(),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.items.forEach((item, index) => {
      if (seen.has(item.item_key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['items', index, 'item_key'],
          message: `item_key '${item.item_key}' is used more than once in this version`,
        });
      }
      seen.add(item.item_key);
    });
  });

export type CarePlanContent = z.infer<typeof carePlanContentSchema>;

/**
 * POST /internal/profiles/:profileId/care-plan/draft — an AI-drafted version, from ai-content.
 * `requestedByAuthId` is the JWT `sub` of the clinician who asked for the draft (the caller
 * holds no users.id); it is resolved to the care team member here and checked against the
 * membership row. Strict: nothing the caller says about approval or status is accepted.
 */
export const carePlanDraftSchema = z
  .object({
    title: z.string().min(1).max(200).trim(),
    summary: z.string().max(5000).optional(),
    items: z.array(carePlanItemSchema).min(1).max(100),
    generatedBy: z
      .object({
        provider: z.enum(['rules', 'bedrock']),
        model: z.string().min(1).max(200).nullable(),
        promptVersion: z.string().min(1).max(60),
        sourceIds: z.array(z.string().uuid()).max(200),
        fallbackFrom: z.enum(['bedrock']).optional(),
        fallbackReason: z.string().max(200).optional(),
      })
      .strict(),
    requestedByAuthId: z.string().uuid(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.items.forEach((item, index) => {
      if (seen.has(item.item_key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['items', index, 'item_key'],
          message: `item_key '${item.item_key}' is used more than once in this version`,
        });
      }
      seen.add(item.item_key);
    });
  });
export type CarePlanDraftInput = z.infer<typeof carePlanDraftSchema>;
export type CarePlanItem = z.infer<typeof carePlanItemSchema>;

// ── Care team ──
// The role list is the database enum, not a second copy: a role added by
// migration reaches the validator without a second edit.

const careTeamRole = z.enum(careTeamRoleEnum.enumValues);

/** POST /profiles/:id/care-team — `providerId` is the provider's marketplace id (`providers.id`). */
export const addCareTeamMemberSchema = z.object({
  providerId: z.string().uuid(),
  role: careTeamRole,
});

/**
 * PATCH /profiles/:id/care-team/:mid — either a role change or a lead transfer,
 * never both. `previous_lead_role` is where the outgoing lead lands.
 */
export const updateCareTeamMemberSchema = z
  .object({
    role: careTeamRole.optional(),
    transfer_lead: z.literal(true).optional(),
    previous_lead_role: careTeamRole.exclude(['lead']).optional(),
  })
  .superRefine((value, ctx) => {
    const hasRole = value.role !== undefined;
    const transfers = value.transfer_lead === true;
    if (hasRole === transfers) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Send exactly one of `role` or `transfer_lead: true`',
      });
    }
    if (value.previous_lead_role !== undefined && !transfers) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['previous_lead_role'],
        message: '`previous_lead_role` only applies with `transfer_lead: true`',
      });
    }
  });

/** Query of GET /internal/profiles/:profileId/provider-access. */
export const providerAccessQuerySchema = z.object({ providerId: z.string().uuid() });

// ── Week 11: tasks, notes, check-ins, adherence, outcomes ──

/** A real calendar date, YYYY-MM-DD. `2026-02-31` is refused. */
export const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date as YYYY-MM-DD')
  .refine((v) => {
    const ms = Date.parse(`${v}T00:00:00Z`);
    return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === v;
  }, 'must be a real calendar date');

const pageQuery = {
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};

/** GET /profiles/:id/care-plan/tasks */
export const carePlanTaskQuerySchema = z.object({
  status: z.enum(['active', 'all']).default('active'),
});

/** POST /profiles/:id/clinician-notes — append-only; the author and role come from the token. */
export const clinicianNoteSchema = z.object({ body: z.string().trim().min(1).max(5000) }).strict();

/** GET list routes that are only paged. */
export const pagedQuerySchema = z.object(pageQuery);

/**
 * POST /profiles/:id/check-ins. `source` is deliberately not accepted (strict): who the
 * caller is decides it, never what the caller says about themselves.
 */
export const checkInSchema = z
  .object({
    check_in_date: isoDateSchema.optional(),
    entries: z
      .array(
        z
          .object({
            item_key: carePlanItemSchema.shape.item_key,
            done_count: z.number().int().min(0).max(1000),
          })
          .strict(),
      )
      .max(100)
      .default([]),
    wellbeing_score: z.number().int().min(1).max(5).optional(),
    note: z.string().trim().max(2000).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.entries.forEach((entry, index) => {
      if (seen.has(entry.item_key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['entries', index, 'item_key'],
          message: `item_key '${entry.item_key}' appears more than once`,
        });
      }
      seen.add(entry.item_key);
    });
  });
export type CheckInInput = z.infer<typeof checkInSchema>;

/** GET /profiles/:id/check-ins */
export const checkInListQuerySchema = z.object({
  from: isoDateSchema.optional(),
  to: isoDateSchema.optional(),
  ...pageQuery,
});

/** GET /profiles/:id/adherence */
export const adherenceQuerySchema = z.object({
  from: isoDateSchema.optional(),
  to: isoDateSchema.optional(),
});

/** POST /internal/check-ins/run-reminders — `now` evaluates the job as of another instant. */
export const runRemindersSchema = z.object({ now: z.string().datetime().optional() }).strict();

/** POST /internal/outcomes/compute */
export const computeOutcomesSchema = z
  .object({
    periodStart: isoDateSchema,
    periodEnd: isoDateSchema,
    profileId: z.string().uuid().optional(),
  })
  .strict();

/** POST /profiles/:id/consent-verification — `email` overrides the address the link goes to. */
export const consentVerificationRequestSchema = z
  .object({ email: z.string().trim().toLowerCase().email().max(254).optional() })
  .strict();

/**
 * The token of a consent link: `?token=` on the query, or `{ "token": "..." }` in the body of a
 * POST. Shape is checked here; whether it is a real link is the service's answer (one generic 404).
 */
export const consentTokenSchema = z.object({ token: z.string().min(1).max(400) });

/** POST /internal/consent-scan — `asOf` is the test clock; it exists only on this HMAC route. */
export const consentScanSchema = z.object({ asOf: z.string().datetime().optional() }).strict();

// ── GDPR (V-W14-1) ──

/** Body of the signed internal erasure-scan call. `asOf` and `userId` exist for tests and operator replays. */
export const gdprErasureScanSchema = z
  .object({ asOf: z.string().datetime().optional(), userId: z.string().uuid().optional() })
  .strict();

/** Body of the signed internal retention purge. `asOf` is the test clock. */
export const gdprRetentionPurgeSchema = z
  .object({ asOf: z.string().datetime().optional() })
  .strict();

/** Body of the signed internal immediate erase. */
export const gdprInternalEraseSchema = z
  .object({ executed_by: z.enum(['subject', 'admin', 'system']).default('system') })
  .strict();

/** Admin erasure of another account: schedule it (default) or run it now. */
export const adminGdprEraseSchema = z
  .object({
    immediate: z.boolean().default(false),
    reason: z.string().trim().min(10).max(500),
  })
  .strict();

/** Guardian attestation (V-W14-1): a closed category, a real reason, an explicit declaration. */
export const consentAttestSchema = z
  .object({
    category: z.enum(['minor_no_email', 'incapacity', 'deceased_guardian', 'other_cannot_respond']),
    reason: z.string().trim().min(20).max(1000),
    declaration: z.literal(true),
  })
  .strict();

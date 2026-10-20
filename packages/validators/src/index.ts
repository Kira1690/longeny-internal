// Common schemas
export {
  uuidSchema,
  emailSchema,
  passwordSchema,
  phoneSchema,
  paginationSchema,
} from './common.js';

// Auth schemas
export {
  registerSchema,
  loginSchema,
  refreshTokenSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  changePasswordSchema,
  consentSchema,
  googleAuthSchema,
} from './auth.js';

// User & Provider schemas
export {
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
} from './user.js';

// Booking schemas
export {
  calendarInviteSchema,
  createBookingSchema,
  cancelBookingSchema,
  rescheduleSchema,
  updateBookingSchema,
  notificationPreferencesSchema,
  registerPushTokenSchema,
} from './booking.js';

// Payment schemas
export {
  createCheckoutSchema,
  createSubscriptionSchema,
  requestRefundSchema,
  createOrderSchema,
  payOrderSchema,
  createPaymentIntentSchema,
  createSetupIntentSchema,
  updateSubscriptionSchema,
  cancelSubscriptionSchema,
} from './payment.js';

// RRO intake — one shape, shared by the endpoint and the classifier contract
export {
  intakeSchema,
  submitIntakeSchema,
  functionalSchema,
  isEmptyIntake,
  hasNarrative,
  hasFunctionalMeasurement,
} from './intake.js';
export type { FunctionalInput } from './intake.js';
export type { Intake, SubmitIntake } from './intake.js';

// RRO AI contracts (plan item A6) — the boundary between backend and model
export {
  RRO_CONTRACT_VERSION,
  RRO_GUARDRAILS,
  RRO_MIN_CLASSIFIER_CONFIDENCE,
  mayTransitionState,
  rroClassifierInputSchema,
  rroClassifierOutputSchema,
  rroClassifierResponseSchema,
  rroRefusalSchema,
  rroSummaryInputSchema,
  rroSummaryOutputSchema,
  rroSummaryResponseSchema,
} from './rro-ai.js';
export type {
  RroClassifierInput,
  RroClassifierOutput,
  RroRefusal,
  RroSummaryInput,
  RroSummaryOutput,
} from './rro-ai.js';

// Document upload — the declaration signed into the presigned upload link
export {
  DOCUMENT_TYPES,
  MAX_UPLOAD_BYTES,
  READABLE_MIME_TYPES,
  UPLOAD_MIME_TYPES,
  uploadDocumentSchema,
} from './documents.js';
export type { UploadDocument, UploadMimeType } from './documents.js';

// Patient reports — declare, correct, filter the timeline
export {
  declareReportSchema,
  reportDateSchema,
  reportTimelineQuerySchema,
  updateReportSchema,
} from './reports.js';
export type { DeclareReport, ReportTimelineQuery, UpdateReport } from './reports.js';

// Biomarker extraction
export * from './readings-extraction.js';
export * from './biomarkers.js';
export * from './report-sections.js';

// RRO domain configuration (client framework section 5-8)
export {
  parseRroDomainConfig,
  rroConfigStatusSchema,
  rroDomainConfigSchema,
} from './rro-domain-config.js';

// Domain classification: the one validator for the engine's and the model's output
export {
  checkDomainClassification,
  domainClassificationSchema,
  domainEvidenceSchema,
  domainResultSchema,
  statusForScore,
} from './rro-domain-classification.js';
export type {
  DomainClassificationCheck,
  DomainClassificationParsed,
} from './rro-domain-classification.js';

// Physician-confirm gate (framework section 13)
export { rroConfirmDomainSchema, rroConfirmSchema, rroSuggestionSchema } from './rro-gate.js';
export type { RroConfirmInput, RroSuggestionInput } from './rro-gate.js';

// Profile red flags (framework section 8)
export { redFlagClearSchema, redFlagListQuerySchema, redFlagRaiseSchema } from './red-flags.js';
export type { RedFlagClearInput, RedFlagListQuery, RedFlagRaiseInput } from './red-flags.js';

// Care team change, outcome review, reassessment trigger (V-W12-3)
export {
  careTeamChangeSchema,
  outcomeReviewCreateSchema,
  outcomeReviewQuerySchema,
  reassessmentListQuerySchema,
  reassessmentDoneSchema,
  reassessmentTriggerSchema,
  reassessmentScanSchema,
} from './care-review.js';
export type { CareTeamChangeInput, OutcomeReviewCreateInput } from './care-review.js';

// Clinician workspace (V-W12-1 / V-W12-2)
export { caseDetailQuerySchema, providerQueueQuerySchema } from './provider-workspace.js';
export type { CaseDetailQuery, ProviderQueueQuery } from './provider-workspace.js';

// RRO Health Map (V-W13-5)
export { healthMapDomainSchema, healthMapGoalSchema } from './health-map.js';
export type { HealthMapGoalInput } from './health-map.js';

// Outcomes and reporting (V-W13-2)
export {
  adherenceReportQuerySchema,
  adminOutcomesQuerySchema,
  transitionsReportQuerySchema,
} from './outcomes-reporting.js';
export type {
  AdherenceReportQuery,
  AdminOutcomesQuery,
  TransitionsReportQuery,
} from './outcomes-reporting.js';

// Admin console (V-W13-3)
export {
  consoleAuditQuerySchema,
  consoleProvidersQuerySchema,
  consoleSummaryQuerySchema,
} from './admin-console.js';
export type {
  ConsoleAuditQuery,
  ConsoleProvidersQuery,
  ConsoleSummaryQuery,
} from './admin-console.js';

import { z } from 'zod';

/**
 * Placeholder values that keep local development and tests zero-config. They are
 * committed, so anyone can sign an internal call with them — a deployment that
 * boots on one is signing with a public secret. `requireDeployedSecrets` below
 * turns each of these into a boot failure outside development and test.
 */
const DEV_SECRET_DEFAULTS = [
  ['HMAC_SECRET', 'dev-hmac-secret'],
  ['ENCRYPTION_KEY', 'dev-encryption-key'],
] as const;

/** LocalStack bucket for patient documents. Never valid outside development. */
const LOCAL_DOCUMENTS_BUCKET = 'longeny-documents';

// ── Base config schema (shared across all services) ──
const baseConfigShape = z.object({
  NODE_ENV: z.enum(['development', 'staging', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: z.coerce.number().default(6379),
  REDIS_PASSWORD: z.string().default(''),
  HMAC_SECRET: z.string().min(1).default(DEV_SECRET_DEFAULTS[0][1]),
  ENCRYPTION_KEY: z.string().min(1).default(DEV_SECRET_DEFAULTS[1][1]),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
});

export type BaseConfig = z.infer<typeof baseConfigShape>;

/**
 * Applied to every exported service schema. Zod 3 turns a refined object into a
 * `ZodEffects`, which has no `.extend()`, so the refinement is applied last —
 * after each service has extended the shared shape — rather than on the base.
 */
function requireDeployedSecrets<Output extends BaseConfig, Def extends z.ZodTypeDef, Input>(
  schema: z.ZodType<Output, Def, Input>,
) {
  return schema.superRefine((cfg, ctx) => {
    if (cfg.NODE_ENV !== 'production' && cfg.NODE_ENV !== 'staging') return;

    for (const [key, devDefault] of DEV_SECRET_DEFAULTS) {
      if (cfg[key] === devDefault) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `must be set to a real secret when NODE_ENV=${cfg.NODE_ENV}; the development default is public`,
        });
      }
    }
  });
}

/**
 * A service address that has a harmless localhost default in development but
 * must be named explicitly once deployed. Falling back to localhost in
 * production does not fail loudly: it sends internal calls to nothing, and the
 * code that treats an unreachable peer as "no" answers every request with a
 * refusal that looks like a policy decision.
 */
function requireInDeployed<Output extends BaseConfig, Def extends z.ZodTypeDef, Input>(
  schema: z.ZodType<Output, Def, Input>,
  keys: readonly (keyof Output & string)[],
) {
  return schema.superRefine((cfg, ctx) => {
    if (cfg.NODE_ENV !== 'production' && cfg.NODE_ENV !== 'staging') return;
    for (const key of keys) {
      if (!cfg[key]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `must be set when NODE_ENV=${cfg.NODE_ENV}`,
        });
      }
    }
  });
}

export const baseConfigSchema = requireDeployedSecrets(baseConfigShape);

/** Every service the gateway fronts, by the name its health report uses. */
export const GATEWAY_DOWNSTREAMS = [
  'auth',
  'user-provider',
  'booking',
  'ai-content',
  'payment',
] as const;
export type GatewayDownstream = (typeof GATEWAY_DOWNSTREAMS)[number];

// ── Per-service config schemas ──
export const gatewayConfigSchema = requireDeployedSecrets(
  baseConfigShape.extend({
    GATEWAY_PORT: z.coerce.number().default(3000),
    GATEWAY_PUBLIC_URL: z.string().url().optional(),
    AUTH_SERVICE_URL: z.string().url().default('http://localhost:3001'),
    USER_PROVIDER_SERVICE_URL: z.string().url().default('http://localhost:3002'),
    BOOKING_SERVICE_URL: z.string().url().default('http://localhost:3003'),
    AI_CONTENT_SERVICE_URL: z.string().url().default('http://localhost:3004'),
    PAYMENT_SERVICE_URL: z.string().url().default('http://localhost:3005'),
    /**
     * Downstreams that are deliberately not deployed in this environment, comma
     * separated (e.g. `booking,payment`). The gateway reports them as
     * `not_deployed` instead of counting them as an outage. The one place that
     * decides what "expected here" means — the deploy hook reads the gateway's
     * answer rather than keeping its own list.
     */
    GATEWAY_ABSENT_SERVICES: z
      .string()
      .default('')
      .transform((raw) =>
        raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.enum(GATEWAY_DOWNSTREAMS))),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().default(60000),
    RATE_LIMIT_MAX_REQUESTS: z.coerce.number().default(100),
  }),
);

export type GatewayConfig = z.infer<typeof gatewayConfigSchema>;

export const authConfigSchema = requireDeployedSecrets(
  baseConfigShape.extend({
    AUTH_SERVICE_PORT: z.coerce.number().default(3001),
    // Attempts per 15 minutes per IP, shared by login / forgot-password /
    // reset-password. Production keeps 5. The e2e runner raises it because a
    // suite that registers and logs in dozens of real accounts from one address
    // would otherwise be throttled by the very limiter it is not testing.
    LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(5),
    AUTH_DATABASE_URL: z.string().min(1),
    JWT_ACCESS_SECRET: z.string().min(1),
    JWT_REFRESH_SECRET: z.string().min(1),
    JWT_ACCESS_EXPIRY: z.string().default('15m'),
    JWT_REFRESH_EXPIRY: z.string().default('7d'),
    BCRYPT_SALT_ROUNDS: z.coerce.number().default(12),
    GOOGLE_CLIENT_ID: z.string().default(''),
    GOOGLE_CLIENT_SECRET: z.string().default(''),
    GOOGLE_CALLBACK_URL: z.string().default('http://localhost:3000/api/v1/auth/google/callback'),
    AUTH_SWAGGER_SERVERS: z.string().optional(),
    // Seed-only. Unset means the seeder falls back to its published development
    // password, which it will only do when NODE_ENV is development or test.
    SEED_ADMIN_PASSWORD: z.string().min(12).optional(),
    SEED_SUPER_ADMIN_PASSWORD: z.string().min(12).optional(),
  }),
);

export type AuthConfig = z.infer<typeof authConfigSchema>;

export const userProviderConfigSchema = requireInDeployed(
  requireDeployedSecrets(
    baseConfigShape.extend({
      USER_PROVIDER_SERVICE_PORT: z.coerce.number().default(3002),
      CORE_DATABASE_URL: z.string().min(1),
      AUTH_SERVICE_URL: z.string().url().default('http://localhost:3001'),
      // Optional here, required when deployed (see requireInDeployed). The access
      // resolver asks booking whether a provider has an engagement with a patient.
      BOOKING_SERVICE_URL: z.string().url().optional(),
      AI_CONTENT_SERVICE_URL: z.string().url().default('http://localhost:3004'),
      PAYMENT_SERVICE_URL: z.string().url().default('http://localhost:3005'),
      S3_UPLOADS_BUCKET: z.string().default('longeny-uploads'),
      S3_EXPORTS_BUCKET: z.string().default('longeny-exports'),
      // Delivery for dependent-profile notifications. This service owns the
      // targets and the log, so it owns the send.
      SMTP_HOST: z.string().default('localhost'),
      SMTP_PORT: z.coerce.number().default(1025),
      SMTP_FROM: z.string().default('noreply@longeny.com'),
      SMTP_USER: z.string().default(''),
      SMTP_PASSWORD: z.string().default(''),
      KMS_KEY_ID: z.string().default(''),
      AWS_REGION: z.string().default('us-east-1'),
      AWS_ACCESS_KEY_ID: z.string().default('test'),
      AWS_SECRET_ACCESS_KEY: z.string().default('test'),
      AWS_ENDPOINT_URL: z.string().default('http://localhost:4566'),
    }),
  ),
  ['BOOKING_SERVICE_URL'],
);

export type UserProviderConfig = z.infer<typeof userProviderConfigSchema>;

export const bookingConfigSchema = requireDeployedSecrets(
  baseConfigShape.extend({
    BOOKING_SERVICE_PORT: z.coerce.number().default(3003),
    BOOKING_DATABASE_URL: z.string().min(1),
    // A booking names a subject of care, and profiles live in user-provider.
    USER_PROVIDER_SERVICE_URL: z.string().url().default('http://localhost:3002'),
    GOOGLE_CALENDAR_CLIENT_ID: z.string().default(''),
    GOOGLE_CALENDAR_CLIENT_SECRET: z.string().default(''),
    SMTP_HOST: z.string().default('localhost'),
    SMTP_PORT: z.coerce.number().default(1025),
    SMTP_FROM: z.string().default('noreply@longeny.com'),
    TWILIO_ACCOUNT_SID: z.string().default(''),
    TWILIO_AUTH_TOKEN: z.string().default(''),
    TWILIO_PHONE_NUMBER: z.string().default(''),
  }),
);

export type BookingConfig = z.infer<typeof bookingConfigSchema>;

export const aiContentConfigSchema = requireDeployedSecrets(
  baseConfigShape.extend({
    AI_CONTENT_SERVICE_PORT: z.coerce.number().default(3004),
    AI_CONTENT_DATABASE_URL: z.string().min(1),
    AI_AGENT_URL: z.string().url().default('http://localhost:8000'),
    // This service asks user-provider who owns a profile and booking whether a
    // provider has an active engagement with one. Both were read straight from
    // Bun.env at the call site before; a typo there failed at request time.
    USER_PROVIDER_SERVICE_URL: z.string().url().default('http://localhost:3002'),
    BOOKING_SERVICE_URL: z.string().url().default('http://localhost:3003'),
    /**
     * Which classifier/summary implementation runs. `bedrock` is the model;
     * `rules` is the deterministic baseline, whose output is advisory only and
     * can never transition a profile's RRO state.
     */
    RRO_AI_PROVIDER: z.enum(['bedrock', 'rules']).default('rules'),
    /**
     * RRO classifier, summaries and domain assessment. Sonnet 4.5 through the
     * `global.` inference profile, the same as the deployed server and as
     * BEDROCK_MODEL_ID_EXTRACTION (docs/12-model-access-and-residency.md). The old
     * default was the `apac.` Claude 3.5 profile, which cannot complete its
     * marketplace subscription on this account (INVALID_PAYMENT_INSTRUMENT), so a
     * local run silently used a model nothing else uses.
     *
     * Residency is still open (gap G8): a `global.` profile may serve the request
     * outside India, and this payload is patient health data under DPDP. Moving
     * back to `apac.` needs the client's billing fixed first.
     */
    BEDROCK_MODEL_ID_RRO: z.string().default('global.anthropic.claude-sonnet-4-5-20250929-v1:0'),
    /** Model for reading values out of lab reports when the parser cannot. `global.` profile: works on this account via the instance role. */
    BEDROCK_MODEL_ID_EXTRACTION: z
      .string()
      .default('global.anthropic.claude-sonnet-4-5-20250929-v1:0'),
    AWS_BEDROCK_REGION: z.string().default('ap-south-1'),
    /**
     * The only AWS account a Bedrock or Textract call may be billed to. With no
     * explicit keys the SDK walks its default chain, and on a developer machine
     * that chain ends at ~/.aws — which may belong to someone else's account.
     * The service checks the caller identity at boot whenever a paid provider
     * is enabled and refuses to start on a mismatch.
     */
    AWS_ACCOUNT_ID: z
      .string()
      .regex(/^\d{12}$/)
      .default('836533914754'),
    BEDROCK_MODEL_ID_PRIMARY: z.string().default('meta.llama3-1-70b-instruct-v1:0'),
    BEDROCK_MODEL_ID_LIGHT: z.string().default('meta.llama3-1-8b-instruct-v1:0'),
    BEDROCK_EMBEDDING_MODEL_ID: z.string().default('amazon.titan-embed-text-v2:0'),
    AWS_REGION: z.string().default('us-east-1'),
    AWS_ACCESS_KEY_ID: z.string().default('test'),
    AWS_SECRET_ACCESS_KEY: z.string().default('test'),
    AWS_ENDPOINT_URL: z.string().default('http://localhost:4566'),
    /**
     * S3 only. When set, the report-storage client uses this endpoint (with path-style
     * addressing and the LocalStack placeholder keys) instead of the shared AWS_ENDPOINT_URL,
     * so a run can keep report files on LocalStack while Textract and Bedrock — which the SDK
     * points at AWS_ENDPOINT_URL when it is exported — go to real AWS. Unset: no change.
     */
    S3_ENDPOINT_URL: z.string().url().optional(),
    S3_UPLOADS_BUCKET: z.string().default('longeny-uploads'),
    S3_DOCUMENTS_BUCKET: z.string().default(LOCAL_DOCUMENTS_BUCKET),
    /**
     * Who reads scanned pages and photos. `textract` is AWS Textract; `fake`
     * returns fixed text so tests need no AWS; `disabled` marks such pages
     * unreadable. A PDF's own text layer is read locally in every mode — only
     * pages without one reach this.
     */
    REPORT_OCR_PROVIDER: z.enum(['textract', 'fake', 'disabled']).default('fake'),
    /** Textract stays in the bucket's region so report data does not leave India. */
    TEXTRACT_REGION: z.string().default('ap-south-1'),
    /** Pages beyond this are not sent for OCR: every page costs money. */
    REPORT_OCR_MAX_PAGES: z.coerce.number().int().positive().default(30),
    /** The background reader. Off only for a process that must not pick up work. */
    REPORT_READER_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    REPORT_READER_POLL_MS: z.coerce.number().int().min(250).default(5000),
  }),
).superRefine((cfg, ctx) => {
  // Patient lab reports go to this bucket. The default is a LocalStack name
  // that does not exist on our AWS account — and bucket names are global, so it
  // is a name anyone could own. A deployment that falls back to it hands every
  // patient an upload link to a bucket that is not ours. Refuse to boot instead.
  if (cfg.NODE_ENV !== 'production' && cfg.NODE_ENV !== 'staging') return;
  if (cfg.S3_DOCUMENTS_BUCKET === LOCAL_DOCUMENTS_BUCKET) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['S3_DOCUMENTS_BUCKET'],
      message: `must be set to this account's reports bucket when NODE_ENV=${cfg.NODE_ENV}; the default is a local development name`,
    });
  }
  // The fake reader returns fixed text. Deployed, that would put invented words
  // on a real patient's report.
  if (cfg.REPORT_OCR_PROVIDER === 'fake') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['REPORT_OCR_PROVIDER'],
      message: `must be 'textract' or 'disabled' when NODE_ENV=${cfg.NODE_ENV}; 'fake' is for tests`,
    });
  }
});

export type AiContentConfig = z.infer<typeof aiContentConfigSchema>;

export const paymentConfigSchema = requireDeployedSecrets(
  baseConfigShape.extend({
    PAYMENT_SERVICE_PORT: z.coerce.number().default(3005),
    PAYMENT_DATABASE_URL: z.string().min(1),
    // An order records which subject of care it was for; profiles live in user-provider.
    USER_PROVIDER_SERVICE_URL: z.string().url().default('http://localhost:3002'),
    PAYMENT_GATEWAY: z.enum(['stripe', 'razorpay']).default('stripe'),
    STRIPE_SECRET_KEY: z.string().default(''),
    STRIPE_WEBHOOK_SECRET: z.string().default(''),
    RAZORPAY_KEY_ID: z.string().default(''),
    RAZORPAY_KEY_SECRET: z.string().default(''),
    RAZORPAY_WEBHOOK_SECRET: z.string().default(''),
  }),
);

export type PaymentConfig = z.infer<typeof paymentConfigSchema>;

// ── Config loader ──
export function loadConfig<S extends z.ZodType>(schema: S): z.infer<S> {
  // z.infer (output type) rather than a bare generic: fields with defaults are
  // optional on the way in and always present on the way out, and a bare T
  // resolved to the input type, leaking `| undefined` into every service config.
  const result = schema.safeParse(Bun.env);

  if (!result.success) {
    const formatted = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');

    throw new Error(`Environment configuration validation failed:\n${formatted}`);
  }

  return result.data;
}

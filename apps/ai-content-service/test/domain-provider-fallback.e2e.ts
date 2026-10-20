/**
 * Domain classification when the configured model cannot answer (P-W11-3).
 *
 * Real PostgreSQL, the real Bedrock SDK client (no stub), the real `classifyAndRecord`. The
 * SDK is pointed at a dead local port with placeholder keys and the AWS config files are
 * switched off, so nothing real is reachable and no credential source is consulted.
 *
 * This is NOT run through the HTTP route: ai-content's boot refuses `RRO_AI_PROVIDER=bedrock`
 * unless the STS account guard passes, and the guard is deliberately not bypassed here. The
 * route is covered with the rules provider in domain-engine.e2e.ts; this script covers what
 * differs when the model fails: the fallback, the stored row and the metering row.
 *
 *   set -a; source .env; set +a; bun run apps/ai-content-service/test/domain-provider-fallback.e2e.ts
 */
import crypto from 'node:crypto';

// Before anything reads config or builds a client.
process.env.AWS_ENDPOINT_URL = 'http://127.0.0.1:9';
process.env.AWS_ACCESS_KEY_ID = 'AKIAEXAMPLEDEADLOCAL';
process.env.AWS_SECRET_ACCESS_KEY = 'dead-local-secret-not-real';
process.env.AWS_SHARED_CREDENTIALS_FILE = '/nonexistent/credentials';
process.env.AWS_CONFIG_FILE = '/nonexistent/config';
process.env.AWS_EC2_METADATA_DISABLED = 'true';
process.env.RRO_AI_PROVIDER = 'bedrock';

const { and, eq } = await import('drizzle-orm');
const { config } = await import('../src/config/index.js');
const { db } = await import('../src/db/index.js');
const { ai_usage, intake_submissions, rro_classifications } = await import('../src/db/schema.js');
const { seedRroDomain } = await import('../src/db/seed-rro-domain.js');
const { classifyAndRecord, classifyDomains } = await import(
  '../src/services/rro/domain-engine/classify.js'
);
const { BedrockDomainProvider, PROMPT_VERSION } = await import(
  '../src/services/rro/domain-engine/providers/index.js'
);

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(
      `  ✗ ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)?.slice(0, 700)}`}`,
    );
  }
}

if (config.RRO_AI_PROVIDER !== 'bedrock') throw new Error('expected RRO_AI_PROVIDER=bedrock');
await seedRroDomain();

const withEvidence = crypto.randomUUID();
const withoutEvidence = crypto.randomUUID();
const profiles = [withEvidence, withoutEvidence];

try {
  await db.insert(intake_submissions).values({
    profile_id: withEvidence,
    submitted_by_auth_id: crypto.randomUUID(),
    version: 1,
    symptoms: ['bloating', 'poor sleep'],
    conditions: ['type 2 diabetes'],
    medications: ['metformin 500 mg'],
    goals: [],
    pillar_priorities: [],
    functional: { gripStrengthKg: 14, method: 'clinician_measured' },
  });

  console.log('\n[ model unreachable -> engine result, labelled ]');
  const provider = new BedrockDomainProvider();
  check(
    'provider is the model',
    provider.name === 'bedrock' && provider.modelId === config.BEDROCK_MODEL_ID_RRO,
  );

  const t0 = Date.now();
  const stored = await classifyAndRecord(withEvidence, {
    provider,
    usage: { profileId: withEvidence },
  });
  console.log(`  (call took ${Date.now() - t0} ms)`);
  check('stored as provider rules', stored.provider === 'rules', stored.provider);
  check(
    'fallbackFrom bedrock with a model_unreachable reason',
    stored.fallbackFrom === 'bedrock' &&
      (stored.fallbackReason ?? '').startsWith('model_unreachable:'),
    { from: stored.fallbackFrom, why: stored.fallbackReason },
  );
  check(
    'modelId null, promptVersion = the engine rules version',
    stored.modelId === null && stored.promptVersion === stored.classification.rulesVersion,
  );

  const engine = await classifyDomains(withEvidence);
  const { intake: _intake, ...engineScores } = engine;
  check(
    'the classification IS the engine result over the same evidence (nothing fabricated)',
    Bun.deepEquals(stored.classification, engineScores),
  );
  check(
    'and it has real scores',
    stored.classification.domains.metabolic.score === 3 && stored.suggested_state === 'reverse',
  );

  const [row] = await db
    .select()
    .from(rro_classifications)
    .where(eq(rro_classifications.id, stored.id));
  check(
    'row: provider rules, model_id null, fallback columns set, versions set, not transitioned',
    row?.provider === 'rules' &&
      row.model_id === null &&
      row.fallback_from === 'bedrock' &&
      (row.fallback_reason ?? '').startsWith('model_unreachable:') &&
      row.config_version === 'v1' &&
      row.rules_version === stored.classification.rulesVersion &&
      row.transitioned === false &&
      row.suggested_state === 'reverse',
    row,
  );

  const usage = await db
    .select()
    .from(ai_usage)
    .where(
      and(eq(ai_usage.profile_id, withEvidence), eq(ai_usage.purpose, 'rro_domain_assessment')),
    );
  check(
    'exactly one usage row, kind model, status error, with an error code',
    usage.length === 1 &&
      usage[0]?.kind === 'model' &&
      usage[0].status === 'error' &&
      Boolean(usage[0].error_code),
    usage,
  );
  check(
    'usage row names the model and prompt version, no tokens, no cost invented',
    usage[0]?.model_id === config.BEDROCK_MODEL_ID_RRO &&
      usage[0]?.prompt_version === PROMPT_VERSION &&
      usage[0]?.input_tokens === 0 &&
      usage[0]?.output_tokens === 0 &&
      usage[0]?.cost_usd === null,
    usage[0],
  );

  console.log('\n[ nothing to assess -> the model is not called ]');
  const empty = await classifyAndRecord(withoutEvidence, {
    provider: new BedrockDomainProvider(),
    usage: { profileId: withoutEvidence },
  });
  check(
    'engine refusal stored as rules, fallback reason no_evidence',
    empty.provider === 'rules' &&
      empty.fallbackFrom === 'bedrock' &&
      (empty.fallbackReason ?? '').startsWith('no_evidence') &&
      empty.refused_reason === 'insufficient_data',
    empty,
  );
  const emptyUsage = await db
    .select()
    .from(ai_usage)
    .where(eq(ai_usage.profile_id, withoutEvidence));
  check('and no usage row (no spend)', emptyUsage.length === 0, emptyUsage);
} finally {
  for (const p of profiles) {
    await db.delete(rro_classifications).where(eq(rro_classifications.profile_id, p));
    await db.delete(intake_submissions).where(eq(intake_submissions.profile_id, p));
    await db.delete(ai_usage).where(eq(ai_usage.profile_id, p));
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

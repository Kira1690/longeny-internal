import { execFileSync } from 'node:child_process';
/**
 * Does ai-content reach the model the way it is supposed to?
 *
 *   - It must sign with the EC2 instance role, never with a key left on disk.
 *     The AWS SDK looks at ~/.aws/credentials BEFORE the instance role, and an
 *     explicit credential silently wins, so a stray key means the role is never
 *     used and nothing says so.
 *   - Every configured model id must invoke for real.
 *
 * Run on the box, as the service user, with the service's environment:
 *
 *   cd ~/longeny && set -a && . ./.env && set +a
 *   bun run infrastructure/scripts/verify-model-access.ts
 *
 * Exits 1 on any failed check. Costs a few cents of tokens.
 */
import { readFileSync } from 'node:fs';
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { defaultProvider } from '@aws-sdk/credential-provider-node';

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failed++;
  console.log(
    `${ok ? '  ✓' : '  ✗'} ${name}${ok || detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`,
  );
};

// 1. The running service's own environment, not this script's.
let pid = '';
try {
  pid = execFileSync('systemctl', ['show', '-p', 'MainPID', '--value', 'longeny-ai-content'], {
    encoding: 'utf8',
  }).trim();
} catch {}
if (pid && pid !== '0') {
  const env = new Map(
    readFileSync(`/proc/${pid}/environ`, 'utf8')
      .split('\0')
      .filter(Boolean)
      .map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)] as const),
  );
  console.log(`ai-content-service (pid ${pid})`);
  check(
    'no static access key in the service environment',
    !env.get('AWS_ACCESS_KEY_ID') || env.get('AWS_ACCESS_KEY_ID') === 'test',
    env.get('AWS_ACCESS_KEY_ID'),
  );
  check(
    'the shared credentials file is disabled for the service',
    env.get('AWS_SHARED_CREDENTIALS_FILE') === '/dev/null',
    env.get('AWS_SHARED_CREDENTIALS_FILE'),
  );
  // Make this script resolve credentials exactly as the service does.
  process.env.AWS_SHARED_CREDENTIALS_FILE = env.get('AWS_SHARED_CREDENTIALS_FILE') ?? '';
  process.env.AWS_CONFIG_FILE = env.get('AWS_CONFIG_FILE') ?? '';
} else {
  console.log('longeny-ai-content is not running here; checking this shell instead');
}

// 2. Which identity would sign?
const creds = await defaultProvider()();
const kind = creds.accessKeyId.startsWith('ASIA')
  ? 'temporary role credentials'
  : creds.accessKeyId.startsWith('AKIA')
    ? 'a long-lived IAM user key'
    : 'unknown';
console.log(`credentials resolve to: ${kind}`);
check(
  'signing with the instance role (temporary credentials), not a stored key',
  creds.accessKeyId.startsWith('ASIA'),
  kind,
);

// 3. Every configured model id, invoked for real.
const region = process.env.AWS_BEDROCK_REGION ?? 'ap-south-1';
const models = {
  extraction:
    process.env.BEDROCK_MODEL_ID_EXTRACTION ?? 'global.anthropic.claude-sonnet-4-5-20250929-v1:0',
  classifier: process.env.BEDROCK_MODEL_ID_RRO ?? '',
};
const client = new BedrockRuntimeClient({ region });
for (const [role, modelId] of Object.entries(models)) {
  check(`${role}: a model id is configured`, modelId.length > 0, modelId);
  if (!modelId) continue;
  check(
    `${role}: uses the global profile, not an apac one that needs Marketplace billing`,
    modelId.startsWith('global.'),
    modelId,
  );
  try {
    const res = await client.send(
      new InvokeModelCommand({
        modelId,
        contentType: 'application/json',
        accept: 'application/json',
        body: new TextEncoder().encode(
          JSON.stringify({
            anthropic_version: 'bedrock-2023-05-31',
            max_tokens: 16,
            temperature: 0,
            messages: [
              { role: 'user', content: [{ type: 'text', text: 'Reply with the single word ok.' }] },
            ],
          }),
        ),
      }),
    );
    const out = JSON.parse(new TextDecoder().decode(res.body));
    check(
      `${role}: ${modelId} invokes (replied ${JSON.stringify(out.content?.[0]?.text)})`,
      Boolean(out.content?.[0]?.text),
    );
  } catch (error) {
    check(`${role}: ${modelId} invokes`, false, (error as Error).message.slice(0, 200));
  }
}

console.log(failed === 0 ? '\nOK' : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);

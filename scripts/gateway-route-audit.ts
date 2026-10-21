/**
 * Gateway reachability audit (M-W13-1, G99/G121/G144; the result is docs/36-gateway-routes.md).
 *
 * For every route a service publishes in its OpenAPI document, asks the REAL gateway whether the
 * path is routed: one request with no token and no body. The gateway's catch-all answers an
 * unrouted path with `404 NOT_FOUND "Route <METHOD> /api/v1/<path> not found"`; a routed path is
 * answered by the gateway's auth layer (401/403) or by the service itself. Nothing is written
 * (no token, so nothing past the edge runs except the deliberately public routes, which are
 * probed with an invalid body and refuse it).
 *
 *   set -a; source .env; set +a
 *   GATEWAY_URL=http://localhost:3320 AUTH_URL=http://localhost:3321 USER_PROVIDER_URL=http://localhost:3322 \
 *   BOOKING_URL=http://localhost:3323 AI_CONTENT_URL=http://localhost:3324 PAYMENT_URL=http://localhost:3325 \
 *   bun run scripts/gateway-route-audit.ts [--markdown]
 *
 * Exit 1 when a route that is meant for the frontend is unrouted (an entry of NOT_EXPOSED is the
 * only way to be unrouted on purpose, and each carries its reason).
 */

const GATEWAY = process.env.GATEWAY_URL ?? 'http://localhost:3000';
const SERVICES: Array<[string, string]> = [
  ['auth', process.env.AUTH_URL ?? 'http://localhost:3001'],
  ['user-provider', process.env.USER_PROVIDER_URL ?? 'http://localhost:3002'],
  ['booking', process.env.BOOKING_URL ?? 'http://localhost:3003'],
  ['ai-content', process.env.AI_CONTENT_URL ?? 'http://localhost:3004'],
  ['payment', process.env.PAYMENT_URL ?? 'http://localhost:3005'],
];
const MARKDOWN = process.argv.includes('--markdown');

/**
 * Routes that are unrouted ON PURPOSE. The key is a regular expression over `METHOD path`.
 * Anything not matched here and not routed is a finding.
 */
const NOT_EXPOSED: Array<[RegExp, string]> = [
  [/ \/internal\//, 'internal: HMAC only, never reachable from outside'],
  [/ \/health$/, 'service health: the gateway serves its own /health'],
  [
    / \/ai\/(?:documents|embeddings|kb|matching|notifications|post-onboarding|prompts|provider|recommendations|scheduling|usage|patient)/,
    'AI surface outside the MVP scope: the gateway exposes only /ai/onboarding, /ai/sessions and /ai/patient-agent',
  ],
  [
    / \/documents(?:\/|$)/,
    'document vault outside the MVP scope (also left out of the merged spec)',
  ],
  [
    / \/admin\/(?:embeddings|prompts)/,
    'admin tooling outside the MVP scope (also left out of the merged spec)',
  ],
];

const ID = '00000000-0000-4000-8000-000000000001';
const fill = (p: string) => p.replace(/\{[^}]+\}/g, ID);

type Row = {
  service: string;
  method: string;
  path: string;
  verdict: 'routed' | 'unrouted' | 'excluded';
  note: string;
};

let sent = 0;
const octet = Math.floor(Math.random() * 150) + 20;
async function probe(method: string, path: string): Promise<{ status: number; message: string }> {
  // A fresh address every 40 calls keeps the gateway limiter (100 per minute per address) out of the way.
  const ip = `10.${octet}.${Math.floor(sent / 40) % 250}.7`;
  sent++;
  const res = await fetch(`${GATEWAY}/api/v1${fill(path)}`, {
    method,
    headers: { 'X-Forwarded-For': ip },
    body: method === 'GET' || method === 'DELETE' ? undefined : '{}',
    redirect: 'manual',
  });
  const text = await res.text();
  let message = '';
  try {
    message = JSON.parse(text)?.error?.message ?? '';
  } catch {
    message = text.slice(0, 80);
  }
  return { status: res.status, message };
}

const rows: Row[] = [];
for (const [service, url] of SERVICES) {
  const spec = (await (await fetch(`${url}/docs/json`)).json()) as {
    paths?: Record<string, Record<string, unknown>>;
  };
  for (const [path, ops] of Object.entries(spec.paths ?? {})) {
    for (const m of Object.keys(ops)) {
      const method = m.toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) continue;
      const excluded = NOT_EXPOSED.find(([re]) => re.test(`${method} ${path}`));
      const { status, message } = await probe(method, path);
      const unrouted = status === 404 && message.startsWith(`Route ${method} /api/v1`);
      rows.push({
        service,
        method,
        path,
        verdict: excluded && unrouted ? 'excluded' : unrouted ? 'unrouted' : 'routed',
        note: excluded ? excluded[1] : unrouted ? '' : `status ${status} without a token`,
      });
    }
  }
}

const unrouted = rows.filter((r) => r.verdict === 'unrouted');
const excludedRows = rows.filter((r) => r.verdict === 'excluded');
const stillRoutedButListed = rows.filter(
  (r) => r.verdict === 'routed' && NOT_EXPOSED.some(([re]) => re.test(`${r.method} ${r.path}`)),
);

if (MARKDOWN) {
  console.log('| Service | Method | Path | Gateway | Reason |\n|---|---|---|---|---|');
  for (const r of rows.filter((x) => x.verdict !== 'routed')) {
    console.log(
      `| ${r.service} | ${r.method} | \`${r.path}\` | ${r.verdict === 'excluded' ? 'not exposed (by design)' : '**UNROUTED**'} | ${r.note} |`,
    );
  }
} else {
  for (const r of rows)
    console.log(
      `${r.verdict.padEnd(9)} ${r.service.padEnd(14)} ${r.method.padEnd(6)} ${r.path} ${r.note}`,
    );
}
console.error(
  `\n${rows.length} routes: ${rows.filter((r) => r.verdict === 'routed').length} routed, ${excludedRows.length} not exposed by design, ${unrouted.length} UNROUTED`,
);
if (stillRoutedButListed.length) {
  console.error(
    `NOTE: ${stillRoutedButListed.length} route(s) on the not-exposed list ARE routed (internal routes must never be):`,
  );
  for (const r of stillRoutedButListed) console.error(`  ${r.method} ${r.path} -> ${r.note}`);
}
process.exit(unrouted.length > 0 ? 1 : 0);

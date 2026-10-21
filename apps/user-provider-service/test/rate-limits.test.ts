/**
 * V-W13-7, the parts that need no running service: the registry's arithmetic and environment
 * overrides, the key function (the one place V-W14-2 changes for G42), and that docs/33 states the
 * same numbers as the code.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  LIMIT_POLICIES,
  type LimitName,
  clientAddress,
  limit,
  rateLimitKey,
  requestCtx,
  resolveLimit,
  setPeerAddress,
} from '@longeny/middleware';

const KEYS = Object.keys(LIMIT_POLICIES) as LimitName[];
const saved: Record<string, string | undefined> = {};
const setEnv = (k: string, v: string | undefined) => {
  if (!(k in saved)) saved[k] = process.env[k];
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
};
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete saved[k];
  }
});
// The suite runner relaxes limits for the other suites; these tests state the production arithmetic.
for (const k of Object.keys(process.env)) if (k.startsWith('LIMITS_')) delete process.env[k];

describe('registry', () => {
  test('every entry is a positive integer budget with a reason', () => {
    for (const k of KEYS) {
      const p = LIMIT_POLICIES[k] as { max: number; windowMs: number; why: string };
      expect(Number.isInteger(p.max) && p.max >= 1).toBe(true);
      expect(p.windowMs).toBeGreaterThanOrEqual(1000);
      expect(p.why.length).toBeGreaterThan(10);
    }
  });

  test('the budgets named in the card: 30 a minute for writes, 10 for AI, 5 for sensitive routes', () => {
    expect(resolveLimit('care-team.write').max).toBe(30);
    expect(resolveLimit('red-flags.write').max).toBe(30);
    expect(resolveLimit('health-map.write').max).toBe(30);
    expect(resolveLimit('care-tracking.write').max).toBe(30);
    expect(resolveLimit('ai.generate').max).toBe(10);
    expect(resolveLimit('users.sensitive').max).toBe(5);
    expect(resolveLimit('consent-request').max).toBe(10);
    expect(resolveLimit('consent-resend').max).toBe(5);
    expect(resolveLimit('auth.change-password').max).toBe(5);
  });

  test('every write class counts writes only; every public class is keyed on the address', () => {
    for (const k of KEYS.filter((x) => x.endsWith('.write'))) {
      expect(resolveLimit(k).methods).toBe('writes');
    }
    for (const k of KEYS.filter((x) => LIMIT_POLICIES[x].kind === 'public')) {
      expect(resolveLimit(k).by).toBe('ip');
    }
  });

  test('budgets older suites assert are pinned: not relaxable', () => {
    for (const k of [
      'profiles',
      'care-plans',
      'care-team',
      'red-flags',
      'rro-confirm',
      'health-map',
      'dashboard',
      'case-detail',
      'reports',
      'admin-console',
      'care_plan.draft',
      'outcome.narrative',
      'report_sections.generate',
    ] as LimitName[]) {
      expect(LIMIT_POLICIES[k].relaxable).toBe(false);
    }
  });
});

describe('environment overrides', () => {
  test('no variable: the production number', () => {
    expect(resolveLimit('care-plans.write')).toMatchObject({ max: 30, windowMs: 60_000 });
  });

  test('LIMITS_MULTIPLIER raises relaxable entries and leaves pinned ones alone', () => {
    setEnv('LIMITS_MULTIPLIER', '1000');
    expect(resolveLimit('care-plans.write').max).toBe(30_000);
    expect(resolveLimit('ai.generate').max).toBe(10_000);
    expect(resolveLimit('care-plans').max).toBe(120);
    expect(resolveLimit('care_plan.draft').max).toBe(6);
  });

  test('LIMITS_<KEY>_MAX and _WINDOW_MS override one entry, pinned or not', () => {
    setEnv('LIMITS_CARE_PLANS_WRITE_MAX', '3');
    setEnv('LIMITS_CARE_PLANS_MAX', '7');
    setEnv('LIMITS_CARE_PLANS_WRITE_WINDOW_MS', '2500');
    expect(resolveLimit('care-plans.write')).toMatchObject({ max: 3, windowMs: 2500 });
    expect(resolveLimit('care-plans').max).toBe(7);
    expect(resolveLimit('care-team.write').max).toBe(30);
  });

  test('the key is the entry name, upper-cased, non-alphanumerics as underscore', () => {
    setEnv('LIMITS_CARE_PLAN_DRAFT_MAX', '2');
    expect(resolveLimit('care_plan.draft').max).toBe(2);
  });

  test('LIMITS_WINDOW_MS shortens every window; a per-entry window beats it', () => {
    setEnv('LIMITS_WINDOW_MS', '4000');
    expect(resolveLimit('profiles').windowMs).toBe(4000);
    setEnv('LIMITS_PROFILES_WINDOW_MS', '9000');
    expect(resolveLimit('profiles').windowMs).toBe(9000);
    expect(resolveLimit('care-plans').windowMs).toBe(4000);
  });

  test('a value that is not a positive integer is refused at startup, not ignored', () => {
    for (const bad of ['0', '-1', '1.5', 'abc']) {
      setEnv('LIMITS_MULTIPLIER', bad);
      expect(() => resolveLimit('profiles.write')).toThrow(/LIMITS_MULTIPLIER/);
    }
  });

  test('limit() hands rateLimit the resolved numbers and the entry name as key prefix', () => {
    setEnv('LIMITS_MULTIPLIER', '2');
    expect(limit('profiles.write')).toEqual({
      windowMs: 60_000,
      max: 60,
      keyPrefix: 'profiles.write',
      by: 'account',
      methods: 'writes',
    });
  });
});

describe('the key function (G42 closed in V-W14-2: the socket address, not the caller\u2019s claim)', () => {
  // `peer` is the TCP address the request arrived from (the middleware records it from Bun's
  // server.requestIP). Trusted proxies are configured by TRUSTED_PROXY_CIDRS; the default is none.
  const req = (headers: Record<string, string> = {}, peer = '203.0.113.9') => {
    const r = new Request('http://x/', { headers });
    setPeerAddress(r, peer);
    return r;
  };

  test('address: the socket address; X-Forwarded-For and X-Real-IP are ignored from an untrusted peer', () => {
    expect(clientAddress(req({ 'X-Forwarded-For': '198.51.100.7, 10.0.0.1' }))).toBe('203.0.113.9');
    expect(clientAddress(req({ 'X-Real-IP': '198.51.100.4' }))).toBe('203.0.113.9');
    expect(clientAddress(req())).toBe('203.0.113.9');
    expect(clientAddress(new Request('http://x/'))).toBe('unknown');
  });

  test('address: X-Forwarded-For is believed only from a peer inside TRUSTED_PROXY_CIDRS', () => {
    const saved = process.env.TRUSTED_PROXY_CIDRS;
    try {
      process.env.TRUSTED_PROXY_CIDRS = '10.0.0.0/8';
      const viaProxy = req({ 'X-Forwarded-For': '198.51.100.7, 10.0.0.1' }, '10.0.0.5');
      expect(clientAddress(viaProxy)).toBe('198.51.100.7');
      // the same header from a peer outside the list is a claim, not a fact
      expect(clientAddress(req({ 'X-Forwarded-For': '198.51.100.7' }, '192.0.2.50'))).toBe(
        '192.0.2.50',
      );
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, 'TRUSTED_PROXY_CIDRS');
      else process.env.TRUSTED_PROXY_CIDRS = saved;
    }
  });

  test('ip budget: keyed on the socket address', () => {
    expect(rateLimitKey(req({ 'X-Forwarded-For': '198.51.100.7' }), 'login', 'ip')).toBe(
      'ratelimit:login:ip:203.0.113.9',
    );
  });

  test('account budget: keyed on the account, whatever the address', () => {
    const a = req({}, '203.0.113.9');
    const b = req({}, '198.51.100.7');
    requestCtx(a).userId = 'acc-1';
    requestCtx(b).userId = 'acc-1';
    expect(rateLimitKey(a, 'red-flags', 'account')).toBe('ratelimit:red-flags:account:acc-1');
    expect(rateLimitKey(b, 'red-flags', 'account')).toBe(rateLimitKey(a, 'red-flags', 'account'));
  });

  test('account budget with no identity falls back to the socket address', () => {
    expect(rateLimitKey(req({ 'X-Forwarded-For': '198.51.100.7' }), 'red-flags', 'account')).toBe(
      'ratelimit:red-flags:ip:203.0.113.9',
    );
  });

  test('service budget: keyed on the verified service name; none means the shared unknown bucket (G157)', () => {
    const a = req();
    requestCtx(a).serviceName = 'user-provider-service';
    expect(rateLimitKey(a, 'internal-ai.classify', 'service')).toBe(
      'ratelimit:internal-ai.classify:service:user-provider-service',
    );
    expect(rateLimitKey(req(), 'internal-ai.classify', 'service')).toBe(
      'ratelimit:internal-ai.classify:service:unknown-service',
    );
    // a claimed header is not an identity: only the verified context counts
    expect(
      rateLimitKey(req({ 'X-Service-Name': 'forged' }), 'internal-ai.classify', 'service'),
    ).toBe('ratelimit:internal-ai.classify:service:unknown-service');
  });

  test('two accounts never share a counter; the prefix separates budgets', () => {
    const a = req();
    const b = req();
    requestCtx(a).userId = 'acc-1';
    requestCtx(b).userId = 'acc-2';
    expect(rateLimitKey(a, 'x', 'account')).not.toBe(rateLimitKey(b, 'x', 'account'));
    expect(rateLimitKey(a, 'x', 'account')).not.toBe(rateLimitKey(a, 'y', 'account'));
  });
});

describe('docs/33 states the registry', () => {
  const doc = readFileSync(resolve(import.meta.dir, '../../../docs/33-rate-limits.md'), 'utf8');
  const rows = new Map<string, string[]>();
  for (const line of doc.split('\n')) {
    const m =
      /^\| `([^`]+)` \| (\d+) \| (\d+) s \| (ip|account|service) \| ([^|]+) \| ([^|]+) \| ([^|]+) \|/.exec(
        line,
      );
    if (m)
      rows.set(
        m[1],
        m.slice(2).map((x) => x.trim()),
      );
  }

  test('every registry entry has a row with the same numbers', () => {
    for (const k of KEYS) {
      const row = rows.get(k);
      expect(row, `docs/33 has no row for ${k}`).toBeDefined();
      const p = LIMIT_POLICIES[k] as {
        max: number;
        windowMs: number;
        by: string;
        methods?: string;
        kind: string;
        relaxable: boolean;
      };
      const [max, windowS, by, counts, kind, added] = row as string[];
      expect(Number(max)).toBe(p.max);
      expect(Number(windowS) * 1000).toBe(p.windowMs);
      expect(by).toBe(p.by);
      expect(counts).toBe(p.methods === 'writes' ? 'writes only' : 'every request');
      expect(kind).toBe(p.kind);
      expect(added).toBe(p.relaxable ? 'V-W13-7' : 'earlier');
    }
  });

  test('and no row describes an entry the code does not have', () => {
    for (const k of rows.keys())
      expect(k in LIMIT_POLICIES, `docs/33 row ${k} is not in the registry`).toBe(true);
  });
});

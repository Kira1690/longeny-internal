/**
 * G42 / V-W14-2: who a request came from. Hand-written cases; no network, no Redis.
 * The real exploit (a forged X-Forwarded-For per request against a live service) is
 * testing/security-ratelimit.e2e.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  clientAddress,
  inCidrs,
  parseCidr,
  parseCidrList,
  parseIp,
  rateLimitKey,
  requestCtx,
  setPeerAddress,
  trustedProxies,
} from '../src/index.js';
import { formatIp, parseForwardedElement } from '../src/trusted-proxy.js';

const saved = process.env.TRUSTED_PROXY_CIDRS;
const trust = (v: string | undefined) => {
  if (v === undefined) Reflect.deleteProperty(process.env, 'TRUSTED_PROXY_CIDRS');
  else process.env.TRUSTED_PROXY_CIDRS = v;
};
afterEach(() => trust(saved));

/** A request whose TCP peer is `peer` and which carries `headers`. */
function req(peer: string | undefined, headers: Record<string, string> = {}): Request {
  const r = new Request('http://svc/x', { headers });
  setPeerAddress(r, peer);
  return r;
}
const fmt = (s: string) => {
  const ip = parseIp(s);
  return ip ? formatIp(ip) : null;
};

describe('address parsing', () => {
  test('IPv4 and IPv6 round trip to a canonical form', () => {
    expect(fmt('203.0.113.9')).toBe('203.0.113.9');
    expect(fmt('::1')).toBe('::1');
    expect(fmt('2001:DB8:0:0:0:0:0:1')).toBe('2001:db8::1');
    expect(fmt('2001:0db8:0000:0000:0001:0000:0000:0001')).toBe('2001:db8::1:0:0:1');
    expect(fmt('::')).toBe('::');
  });
  test('IPv4-mapped IPv6 is the IPv4 address (what Bun reports for a v4 client)', () => {
    expect(fmt('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(fmt('::FFFF:10.1.2.3')).toBe('10.1.2.3');
    expect(fmt('::ffff:0a01:0203')).toBe('10.1.2.3');
  });
  test('malformed input is rejected, never guessed', () => {
    for (const bad of [
      '',
      'abc',
      '1.2.3',
      '1.2.3.4.5',
      '256.1.1.1',
      '01.2.3.4',
      '1.2.3.4/8',
      '::g',
      '1::2::3',
      '12345::1',
      '1:2:3:4:5:6:7:8:9',
      '0x7f.0.0.1',
      '1.2.3.-4',
    ]) {
      expect(parseIp(bad)).toBeNull();
    }
  });
  test('forwarded elements may carry a port, brackets or quotes', () => {
    const f = (s: string) => {
      const ip = parseForwardedElement(s);
      return ip ? formatIp(ip) : null;
    };
    expect(f('203.0.113.9:4711')).toBe('203.0.113.9');
    expect(f('[2001:db8::7]:443')).toBe('2001:db8::7');
    expect(f('[2001:db8::7]')).toBe('2001:db8::7');
    expect(f(' "198.51.100.2" ')).toBe('198.51.100.2');
    expect(f('unknown')).toBeNull();
    expect(f('_hidden')).toBeNull();
  });
});

describe('CIDR', () => {
  const inList = (cidrs: string, ip: string) => {
    const p = parseIp(ip);
    if (!p) throw new Error(`bad test address ${ip}`);
    return inCidrs(p, parseCidrList(cidrs));
  };
  test('IPv4 ranges', () => {
    expect(inList('10.0.0.0/8', '10.255.255.255')).toBe(true);
    expect(inList('10.0.0.0/8', '11.0.0.0')).toBe(false);
    expect(inList('192.168.1.0/24', '192.168.1.200')).toBe(true);
    expect(inList('192.168.1.0/24', '192.168.2.1')).toBe(false);
    expect(inList('172.16.0.0/12', '172.31.0.1')).toBe(true);
    expect(inList('172.16.0.0/12', '172.32.0.1')).toBe(false);
    expect(inList('0.0.0.0/0', '8.8.8.8')).toBe(true);
  });
  test('a bare address is a single host', () => {
    expect(inList('127.0.0.1', '127.0.0.1')).toBe(true);
    expect(inList('127.0.0.1', '127.0.0.2')).toBe(false);
    expect(inList('::1', '::1')).toBe(true);
    expect(inList('::1', '::2')).toBe(false);
  });
  test('IPv6 ranges', () => {
    expect(inList('2001:db8::/32', '2001:db8:ffff::1')).toBe(true);
    expect(inList('2001:db8::/32', '2001:db9::1')).toBe(false);
    expect(inList('fc00::/7', 'fd12:3456::1')).toBe(true);
  });
  test('a v4 CIDR matches the same host written as IPv4-mapped IPv6, and not other families', () => {
    expect(inList('127.0.0.1/32', '::ffff:127.0.0.1')).toBe(true);
    expect(inList('10.0.0.0/8', '::ffff:10.9.9.9')).toBe(true);
    expect(inList('10.0.0.0/8', '::ffff:11.0.0.1')).toBe(false);
    // an IPv6 address whose low 32 bits look like 10.x.x.x is not in 10.0.0.0/8
    expect(inList('10.0.0.0/8', '2001:db8::a00:1')).toBe(false);
    // ::1 is not the v4 loopback
    expect(inList('127.0.0.1/32', '::1')).toBe(false);
  });
  test('/0 on v4 does not swallow IPv6; ::/0 does', () => {
    expect(inList('0.0.0.0/0', '2001:db8::1')).toBe(false);
    expect(inList('::/0', '2001:db8::1')).toBe(true);
  });
  test('typos fail loudly instead of trusting the wrong range', () => {
    for (const bad of [
      '10.0.0.0/33',
      '10.0.0.0/',
      '10.0.0/8',
      'banana',
      '::1/129',
      '1.2.3.4/8/9',
      '1.2.3.4/-1',
    ]) {
      expect(() => parseCidr(bad)).toThrow();
    }
  });
  test('the list ignores blanks and spaces', () => {
    expect(parseCidrList(' 127.0.0.1/32 , , ::1/128 ')).toHaveLength(2);
    expect(parseCidrList('')).toHaveLength(0);
    expect(parseCidrList(undefined)).toHaveLength(0);
  });
  test('trustedProxies() reads the environment and rejects a bad value at use', () => {
    trust('10.0.0.0/8');
    expect(trustedProxies()).toHaveLength(1);
    trust('nonsense');
    expect(() => trustedProxies()).toThrow();
    trust(undefined);
    expect(trustedProxies()).toHaveLength(0);
  });
});

describe('clientAddress: nothing trusted (the default)', () => {
  test('the socket address wins; a forged X-Forwarded-For is ignored', () => {
    trust(undefined);
    expect(clientAddress(req('198.51.100.7', { 'X-Forwarded-For': '1.2.3.4' }))).toBe(
      '198.51.100.7',
    );
    expect(clientAddress(req('198.51.100.7', { 'X-Real-IP': '1.2.3.4' }))).toBe('198.51.100.7');
    expect(
      clientAddress(
        req('198.51.100.7', { 'X-Forwarded-For': '1.2.3.4, 5.6.7.8', 'X-Real-IP': '9.9.9.9' }),
      ),
    ).toBe('198.51.100.7');
  });
  test('an empty variable is the same as unset', () => {
    trust('');
    expect(clientAddress(req('198.51.100.7', { 'X-Forwarded-For': '1.2.3.4' }))).toBe(
      '198.51.100.7',
    );
  });
  test('a fresh forged value per request keys the SAME bucket (the G42 exploit)', () => {
    trust(undefined);
    const keys = new Set<string>();
    for (let i = 0; i < 50; i++) {
      keys.add(
        rateLimitKey(req('203.0.113.50', { 'X-Forwarded-For': `10.9.${i}.1` }), 'login', 'ip'),
      );
    }
    expect([...keys]).toEqual(['ratelimit:login:ip:203.0.113.50']);
  });
  test('IPv4-mapped peers are keyed as IPv4', () => {
    expect(clientAddress(req('::ffff:203.0.113.50'))).toBe('203.0.113.50');
  });
  test('peer unknown (a bare Request) fails closed to one shared bucket, headers still ignored', () => {
    trust('127.0.0.1/32');
    expect(clientAddress(req(undefined, { 'X-Forwarded-For': '1.2.3.4' }))).toBe('unknown');
    expect(clientAddress(req('not-an-ip', { 'X-Forwarded-For': '1.2.3.4' }))).toBe('unknown');
  });
});

describe('clientAddress: behind trusted proxies', () => {
  test('peer is a trusted proxy: the forwarded client is used', () => {
    trust('127.0.0.1/32,::1/128');
    expect(clientAddress(req('::ffff:127.0.0.1', { 'X-Forwarded-For': '203.0.113.9' }))).toBe(
      '203.0.113.9',
    );
    expect(clientAddress(req('::1', { 'X-Forwarded-For': '203.0.113.9' }))).toBe('203.0.113.9');
  });
  test('peer is NOT a trusted proxy: header ignored even if trust is configured', () => {
    trust('127.0.0.1/32');
    expect(clientAddress(req('203.0.113.77', { 'X-Forwarded-For': '1.2.3.4' }))).toBe(
      '203.0.113.77',
    );
  });
  test('a chain through trusted proxies resolves to the first untrusted hop from the right', () => {
    trust('10.0.0.0/8');
    // client 203.0.113.9 -> lb 10.0.1.1 -> gateway 10.0.2.2 (peer)
    expect(clientAddress(req('10.0.2.2', { 'X-Forwarded-For': '203.0.113.9, 10.0.1.1' }))).toBe(
      '203.0.113.9',
    );
  });
  test('a spoofed leftmost entry is never reached', () => {
    trust('10.0.0.0/8');
    // attacker 203.0.113.9 sent "X-Forwarded-For: 1.1.1.1"; the lb appended the address it saw
    expect(clientAddress(req('10.0.1.1', { 'X-Forwarded-For': '1.1.1.1, 203.0.113.9' }))).toBe(
      '203.0.113.9',
    );
    // and through a second proxy
    expect(
      clientAddress(
        req('10.0.2.2', { 'X-Forwarded-For': '6.6.6.6, 1.1.1.1, 203.0.113.9, 10.0.1.1' }),
      ),
    ).toBe('203.0.113.9');
  });
  test('all hops trusted: the leftmost is the client', () => {
    trust('10.0.0.0/8');
    expect(clientAddress(req('10.0.2.2', { 'X-Forwarded-For': '10.0.0.5, 10.0.1.1' }))).toBe(
      '10.0.0.5',
    );
  });
  test('no header from a trusted peer: the peer itself', () => {
    trust('10.0.0.0/8');
    expect(clientAddress(req('10.0.2.2'))).toBe('10.0.2.2');
  });
  test('a malformed entry stops the walk at the proxy that forwarded it', () => {
    trust('10.0.0.0/8');
    expect(clientAddress(req('10.0.2.2', { 'X-Forwarded-For': '1.1.1.1, garbage' }))).toBe(
      '10.0.2.2',
    );
    expect(
      clientAddress(req('10.0.2.2', { 'X-Forwarded-For': '1.1.1.1, garbage, 10.0.1.1' })),
    ).toBe('10.0.1.1');
    expect(clientAddress(req('10.0.2.2', { 'X-Forwarded-For': '1.1.1.1, 999.1.1.1' }))).toBe(
      '10.0.2.2',
    );
    expect(clientAddress(req('10.0.2.2', { 'X-Forwarded-For': ',,' }))).toBe('10.0.2.2');
  });
  test('empty header behaves as absent', () => {
    trust('10.0.0.0/8');
    expect(clientAddress(req('10.0.2.2', { 'X-Forwarded-For': '' }))).toBe('10.0.2.2');
    expect(clientAddress(req('10.0.2.2', { 'X-Forwarded-For': '   ' }))).toBe('10.0.2.2');
  });
  test('IPv6 clients and IPv4-mapped entries', () => {
    trust('10.0.0.0/8,fd00::/8');
    expect(clientAddress(req('10.0.2.2', { 'X-Forwarded-For': '2001:DB8:0:0:0:0:0:9' }))).toBe(
      '2001:db8::9',
    );
    expect(clientAddress(req('::ffff:10.0.2.2', { 'X-Forwarded-For': '::ffff:203.0.113.9' }))).toBe(
      '203.0.113.9',
    );
    expect(clientAddress(req('fd00::2', { 'X-Forwarded-For': '2001:db8::9, fd00::1' }))).toBe(
      '2001:db8::9',
    );
  });
  test('a port on the forwarded entry is dropped so one client is one bucket', () => {
    trust('10.0.0.0/8');
    expect(clientAddress(req('10.0.2.2', { 'X-Forwarded-For': '203.0.113.9:51000' }))).toBe(
      '203.0.113.9',
    );
  });
  test('X-Real-IP is used only from a trusted peer, and only when there is no X-Forwarded-For', () => {
    trust('10.0.0.0/8');
    expect(clientAddress(req('10.0.2.2', { 'X-Real-IP': '203.0.113.9' }))).toBe('203.0.113.9');
    expect(clientAddress(req('10.0.2.2', { 'X-Real-IP': 'x' }))).toBe('10.0.2.2');
    expect(
      clientAddress(
        req('10.0.2.2', { 'X-Forwarded-For': '203.0.113.8', 'X-Real-IP': '203.0.113.9' }),
      ),
    ).toBe('203.0.113.8');
    expect(clientAddress(req('198.51.100.1', { 'X-Real-IP': '203.0.113.9' }))).toBe('198.51.100.1');
  });
  test('the key rule stays: ip budgets use the decided address, account budgets the account', () => {
    trust('127.0.0.1/32');
    const a = req('::ffff:127.0.0.1', { 'X-Forwarded-For': '203.0.113.9' });
    expect(rateLimitKey(a, 'login', 'ip')).toBe('ratelimit:login:ip:203.0.113.9');
    requestCtx(a).userId = 'acc-1';
    expect(rateLimitKey(a, 'x', 'account')).toBe('ratelimit:x:account:acc-1');
  });
});

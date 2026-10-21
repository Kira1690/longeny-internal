/**
 * Who a request really came from (V-W14-2 / G42).
 *
 * `X-Forwarded-For` and `X-Real-IP` are claims written by the caller. They are believed only when
 * the machine that opened the TCP connection (the "peer") is a proxy we run: the gateway, the load
 * balancer. Anything else sending them is lying or testing us, and its socket address is the answer.
 *
 * The rule (the standard right-to-left walk):
 *
 *   chain = X-Forwarded-For entries, left to right, then the peer
 *   walk from the right; the first hop that is NOT in TRUSTED_PROXY_CIDRS is the client.
 *   If every hop is a trusted proxy, the leftmost one is the client.
 *
 * so a forged leftmost entry is never reached: the walk stops at the first address a trusted proxy
 * did not vouch for. A malformed entry stops the walk at the hop to its right (the proxy that
 * forwarded it), which is a real address.
 *
 * `TRUSTED_PROXY_CIDRS` is a comma separated list of CIDRs or bare addresses. EMPTY (the default)
 * trusts nothing: every request is keyed on its socket address and both headers are ignored. A local
 * run or the e2e runner sets `127.0.0.1/32,::1/128` so the gateway-in-front topology works. In AWS it
 * is the VPC range the load balancer and the gateway live in (docs/38).
 *
 * Everything is held as a 128-bit integer, IPv4 as IPv4-mapped IPv6, so `::ffff:10.0.0.5` (what Bun
 * reports for an IPv4 client on a dual-stack socket) and `10.0.0.5` are the same address and one
 * CIDR list covers both families.
 */

const V4_MAPPED_PREFIX = 0xffffn << 32n;

export interface ParsedIp {
  /** 128-bit value; IPv4 is stored as ::ffff:a.b.c.d */
  value: bigint;
  isV4: boolean;
}

function parseV4(text: string): bigint | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let out = 0n;
  for (const part of parts) {
    // Canonical decimal octets only: no hex, no octal, no leading zeros (ambiguous across parsers).
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out = (out << 8n) | BigInt(n);
  }
  return out;
}

function parseV6(textIn: string): bigint | null {
  let text = textIn;
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  if (!text.includes(':')) return null;

  // Embedded IPv4 tail (::ffff:1.2.3.4) becomes two hextets.
  let tail: bigint[] = [];
  const lastColon = text.lastIndexOf(':');
  const maybeV4 = text.slice(lastColon + 1);
  if (maybeV4.includes('.')) {
    const v4 = parseV4(maybeV4);
    if (v4 === null) return null;
    tail = [v4 >> 16n, v4 & 0xffffn];
    text = text.slice(0, lastColon + 1) + (tail.length ? '0:0' : '');
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const toGroups = (s: string): number[] | null => {
    if (s === '') return [];
    const groups: number[] = [];
    for (const g of s.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      groups.push(Number.parseInt(g, 16));
    }
    return groups;
  };
  const head = toGroups(halves[0] ?? '');
  const rest = halves.length === 2 ? toGroups(halves[1] ?? '') : [];
  if (!head || !rest) return null;

  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - head.length - rest.length;
    if (missing < 1) return null;
    groups = [...head, ...new Array<number>(missing).fill(0), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;

  if (tail.length) {
    // replace the placeholder "0:0" that stood for the embedded IPv4
    groups[6] = Number(tail[0]);
    groups[7] = Number(tail[1]);
  }
  return groups.reduce((acc, g) => (acc << 16n) | BigInt(g), 0n);
}

/** Parse a bare IPv4/IPv6 address. Ports, brackets and zone ids are the caller's business. */
export function parseIp(text: string): ParsedIp | null {
  const t = text.trim();
  if (!t) return null;
  const v4 = parseV4(t);
  if (v4 !== null) return { value: V4_MAPPED_PREFIX | v4, isV4: true };
  const v6 = parseV6(t);
  if (v6 === null) return null;
  const mapped = v6 >> 32n === 0xffffn;
  return { value: v6, isV4: mapped };
}

/** An X-Forwarded-For element may carry a port (`1.2.3.4:5678`, `[::1]:80`) and quotes. */
export function parseForwardedElement(raw: string): ParsedIp | null {
  let t = raw.trim().replace(/^"|"$/g, '');
  if (!t) return null;
  const bracket = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(t);
  if (bracket) t = bracket[1] as string;
  else if (/^[^:]+:\d{1,5}$/.test(t)) t = t.slice(0, t.lastIndexOf(':'));
  return parseIp(t);
}

/** Canonical text: IPv4 (including mapped) dotted, IPv6 lower-case with the longest zero run as `::`. */
export function formatIp(ip: ParsedIp): string {
  if (ip.isV4) {
    const v = ip.value & 0xffffffffn;
    return [24n, 16n, 8n, 0n].map((s) => ((v >> s) & 0xffn).toString()).join('.');
  }
  const groups: number[] = [];
  for (let i = 7; i >= 0; i--) groups.push(Number((ip.value >> BigInt(i * 16)) & 0xffffn));
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  if (bestLen < 2) return groups.map((g) => g.toString(16)).join(':');
  const left = groups.slice(0, bestStart).map((g) => g.toString(16));
  const right = groups.slice(bestStart + bestLen).map((g) => g.toString(16));
  return `${left.join(':')}::${right.join(':')}`;
}

export interface Cidr {
  network: bigint;
  /** prefix length over 128 bits */
  mask: bigint;
}

/** `a.b.c.d/n`, `x::/n` or a bare address. Throws on anything else: a typo must not trust more. */
export function parseCidr(text: string): Cidr {
  const [addr, len, extra] = text.trim().split('/');
  if (extra !== undefined || !addr) throw new Error(`invalid CIDR "${text}"`);
  const ip = parseIp(addr);
  if (!ip) throw new Error(`invalid CIDR "${text}"`);
  const max = ip.isV4 && !addr.includes(':') ? 32 : 128;
  let bits = max;
  if (len !== undefined) {
    if (!/^\d{1,3}$/.test(len)) throw new Error(`invalid CIDR "${text}"`);
    bits = Number(len);
    if (bits > max) throw new Error(`invalid CIDR "${text}"`);
  }
  // IPv4 prefixes sit under the ::ffff:0:0/96 mapping.
  const total = max === 32 ? bits + 96 : bits;
  const mask = total === 0 ? 0n : ((1n << BigInt(total)) - 1n) << BigInt(128 - total);
  return { network: ip.value & mask, mask };
}

export function parseCidrList(raw: string | undefined): Cidr[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(parseCidr);
}

export function inCidrs(ip: ParsedIp, cidrs: readonly Cidr[]): boolean {
  return cidrs.some((c) => (ip.value & c.mask) === c.network);
}

// ── configuration ────────────────────────────────────────────────────────────

let cachedRaw: string | undefined;
let cachedList: Cidr[] = [];

/**
 * The configured list. Read from the environment on use (cached per value) so a test can change it;
 * throws on a malformed entry. `requestContext()` calls it when the app is built, so a typo stops the
 * service from booting instead of silently trusting nothing, or worse, the wrong range.
 */
export function trustedProxies(): Cidr[] {
  const raw = Bun.env.TRUSTED_PROXY_CIDRS ?? '';
  if (raw !== cachedRaw) {
    cachedList = parseCidrList(raw);
    cachedRaw = raw;
  }
  return cachedList;
}

// ── the peer of a request ────────────────────────────────────────────────────

const peers = new WeakMap<Request, string>();

/** Record the socket address of a request. Called by `requestContext()`'s onRequest hook. */
export function setPeerAddress(request: Request, address: string | undefined | null): void {
  if (address) peers.set(request, address);
}

/**
 * Remember where the connection came from. `server.requestIP(request)` is Bun's accessor; it can be
 * null (unix socket, or the request was not made by this server), and a server object from a
 * different runtime may not have it, so everything here degrades to "unknown peer".
 */
export function recordPeer(
  request: Request,
  server: { requestIP?: (r: Request) => { address: string } | null } | null | undefined,
): void {
  try {
    setPeerAddress(request, server?.requestIP?.(request)?.address);
  } catch {
    // unknown peer
  }
}

export function peerAddress(request: Request): string | undefined {
  return peers.get(request);
}

/**
 * The client address for `request`. See the header comment for the rule. Returns the literal
 * `unknown` only when the socket address itself is not known (a bare `Request`), which fails closed:
 * every such request shares one bucket.
 */
export function resolveClientAddress(request: Request): string {
  const peerText = peers.get(request);
  const peer = peerText ? parseIp(peerText) : null;
  if (!peer) return 'unknown';

  const trusted = trustedProxies();
  if (trusted.length === 0 || !inCidrs(peer, trusted)) return formatIp(peer);

  const header = request.headers.get('X-Forwarded-For');
  const entries = header ? header.split(',') : [];

  let hop: ParsedIp = peer;
  // Walk right to left. `hop` is always the address of a proxy we trust when the loop continues.
  for (let i = entries.length - 1; i >= 0; i--) {
    const candidate = parseForwardedElement(entries[i] as string);
    if (!candidate) return formatIp(hop);
    hop = candidate;
    if (!inCidrs(candidate, trusted)) return formatIp(candidate);
  }

  if (entries.length === 0) {
    const real = request.headers.get('X-Real-IP');
    const parsed = real ? parseForwardedElement(real) : null;
    if (parsed) return formatIp(parsed);
  }
  return formatIp(hop);
}

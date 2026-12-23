// SSRF guard for the web tools: http/https only, private and local addresses blocked, and
// redirects followed MANUALLY so EVERY hop is re-validated.
//
// NAME-SERVER RE-BINDING: the up-front check reads one DNS answer, and a hostile name server can give the
// connection another. So when the app makes the request itself (no injected fetchImpl) it uses undici with an
// Agent whose connect-time lookup applies the same rule: one lookup decides both.
import { isIP } from 'net';
import { lookup as dnsLookup } from 'dns/promises';
import type { Agent } from 'undici';
import { isHomeIpv4 } from '../../../shared/page-device-address';
import { embeddedIpv4, parseIpBytes } from './ip-bytes';

export class NetGuardError extends Error {}

type LookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;
const defaultLookup: LookupFn = (hostname) => dnsLookup(hostname, { all: true });

const PRIVATE_V4: ReadonlyArray<readonly [RegExp, string]> = [
  [/^0\./, '0.0.0.0/8'], [/^10\./, '10/8'], [/^127\./, 'loopback'],
  [/^169\.254\./, 'link-local'], [/^192\.168\./, '192.168/16'],
  [/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, 'CGNAT 100.64/10'],
];

export function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    if (PRIVATE_V4.some(([re]) => re.test(ip))) return true;
    const [first, second] = ip.split('.').map(Number);
    // 224+ (multicast, reserved, broadcast) and 198.18/15 are never public websites either.
    if (first >= 224) return true;
    if (first === 198 && (second === 18 || second === 19)) return true;
    return first === 172 && second >= 16 && second <= 31;
  }
  // Compare parsed BYTES, not text: every spelling of an address must be the same address,
  // including the v4-compatible form (::127.0.0.1).
  const bytes = parseIpBytes(ip);
  if (!bytes) return false;
  const v4 = embeddedIpv4(bytes);
  if (v4) return isPrivateIp(Array.from(v4).join('.'));  // mapped / compatible / NAT64 forms of a v4
  if (bytes[0] === 0xff) return true;                    // ff00::/8 multicast
  if ((bytes[0] & 0xfe) === 0xfc) return true;           // fc00::/7 ULA
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  return false;
}

/** Addresses a camera's WebRTC answer may NEVER make the app dial: this computer, link-local
 *  (incl. cloud metadata), unspecified, AWS IPv6 metadata. Home-network ranges are allowed:
 *  that is where cameras live. */
export function isNeverDialIp(ip: string): boolean {
  // Test the parsed bytes: text comparison misses other spellings of the same address.
  const b = parseIpBytes(ip);
  if (!b) return false;
  if (b.length === 4) return neverDialV4(b);
  const v4 = embeddedIpv4(b);
  if (v4) return neverDialV4(v4);                       // also covers :: and ::1 (as 0.0.0.0 / 0.0.0.1)
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (b[0] === 0xff) return true;                          // ff00::/8 multicast
  return b[0] === 0xfd && b[1] === 0x00 && b[2] === 0x0e && b[3] === 0xc2; // fd00:ec2::/32 AWS metadata
}

/** Never a camera: 0/8, loopback, link-local, 224+, and Alibaba's metadata address. */
function neverDialV4(b: Uint8Array): boolean {
  const [a, x, y, z] = b;
  return a === 0 || a === 127 || a >= 224 || (a === 169 && x === 254) || (a === 100 && x === 100 && y === 100 && z === 200);
}

/** Scheme + address validation for ONE URL. Throws NetGuardError with a specific message. */
export async function assertPublicHttpUrl(raw: string, lookup: LookupFn = defaultLookup, signal?: AbortSignal): Promise<URL> {
  signal?.throwIfAborted();
  let url: URL;
  try { url = new URL(raw); } catch { throw new NetGuardError(`"${raw}" is not a valid URL.`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new NetGuardError(`Only http and https URLs can be fetched (got ${url.protocol.replace(':', '')}).`);
  }
  // strip v6 brackets, then a FQDN trailing dot ('localhost.' / 'foo.local.')
  // so it can't slip past the localhost/.local name checks below.
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new NetGuardError(`${host} is a private/internal address — fetching it is blocked.`);
    return url;
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new NetGuardError(`${host} is a local address — fetching it is blocked.`);
  }
  // DNS lookups cannot be cancelled: stop waiting on abort and swallow any late result.
  const resolveHost = () => Promise.resolve().then(() => {
    signal?.throwIfAborted();
    try {
      return Promise.resolve(lookup(host)).catch(() => {
        throw new NetGuardError(`Could not resolve ${host} — check the URL or the network connection.`);
      });
    } catch {
      throw new NetGuardError(`Could not resolve ${host} — check the URL or the network connection.`);
    }
  });
  let addrs: Array<{ address: string }>;
  if (signal) {
    let onAbort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      signal.throwIfAborted();
      addrs = await Promise.race([resolveHost(), aborted]);
    } finally { signal.removeEventListener('abort', onAbort); }
  } else addrs = await resolveHost();
  signal?.throwIfAborted();
  if (addrs.length === 0) throw new NetGuardError(`Could not resolve ${host}.`);
  const bad = addrs.find((a) => isPrivateIp(a.address));
  if (bad) throw new NetGuardError(`${host} resolves to the private/internal address ${bad.address} — fetching it is blocked.`);
  return url;
}

/** Mirror of assertPublicHttpUrl for a page's device connection: a home IPv4 literal, or a
 *  name whose EVERY answer is one, so it can never be turned into a way out. IPv6 answers are
 *  ignored rather than trusted. A real request is re-checked at connect time (pinnedLookup). */
export async function assertHomeHttpUrl(raw: string, lookup: LookupFn = defaultLookup, signal?: AbortSignal): Promise<URL> {
  signal?.throwIfAborted();
  let url: URL;
  try { url = new URL(raw); } catch { throw new NetGuardError(`"${raw}" is not a valid URL.`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new NetGuardError(`Only http and https URLs can be fetched (got ${url.protocol.replace(':', '')}).`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host)) {
    if (!isHomeIpv4(host)) throw new NetGuardError(`${host} is not an address inside your home or Tailscale network.`);
    return url;
  }
  let addrs: Array<{ address: string; family: number }>;
  try { addrs = await lookup(host); }
  catch { throw new NetGuardError(`Could not find ${host} on your network. Check the device is on and the address is right.`); }
  signal?.throwIfAborted();
  const v4 = addrs.filter((a) => a.family === 4 || /^\d+\.\d+\.\d+\.\d+$/.test(a.address));
  if (v4.length === 0) throw new NetGuardError(`Could not find ${host} on your network. Check the device is on and the address is right.`);
  const outside = v4.find((a) => !isHomeIpv4(a.address));
  if (outside) throw new NetGuardError(`${host} points at ${outside.address}, which is outside your home network — reaching it is blocked.`);
  return url;
}

/** What undici asks a connect-time lookup with (Node's net `lookup` shape). */
type ConnectLookupCallback = (err: Error | null, address: string | Array<{ address: string; family: number }>, family?: number) => void;

/**
 * A connect-time lookup that only ever hands out addresses the guard allows
 * (`public`: none private; `home`: IPv4 inside the home or Tailscale, every
 * other answer dropped — happy-eyeballs must never dial an unchecked AAAA).
 * Exported for tests: it is the whole of the re-binding fix.
 */
export function pinnedLookup(reach: 'public' | 'home', lookup: LookupFn = defaultLookup) {
  return (hostname: string, options: { all?: boolean } | number | undefined, callback: ConnectLookupCallback): void => {
    const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const answer = (addrs: Array<{ address: string; family: number }>) => {
      const all = typeof options === 'object' && options !== null && options.all === true;
      if (all) callback(null, addrs);
      else callback(null, addrs[0].address, addrs[0].family);
    };
    const refuse = (message: string) => callback(new NetGuardError(message), []);
    const literal = isIP(host);
    const decide = (addrs: Array<{ address: string; family: number }>) => {
      if (reach === 'public') {
        if (addrs.length === 0) return refuse(`Could not resolve ${host}.`);
        const bad = addrs.find((a) => isPrivateIp(a.address));
        if (bad) return refuse(`${host} resolves to the private/internal address ${bad.address} — fetching it is blocked.`);
        return answer(addrs);
      }
      const v4 = addrs.filter((a) => a.family === 4 || /^\d+\.\d+\.\d+\.\d+$/.test(a.address));
      if (v4.length === 0) return refuse(`Could not find ${host} on your network.`);
      const outside = v4.find((a) => !isHomeIpv4(a.address));
      if (outside) return refuse(`${host} points at ${outside.address}, which is outside your home network — reaching it is blocked.`);
      return answer(v4.map((a) => ({ address: a.address, family: 4 })));
    };
    if (literal) { decide([{ address: host, family: literal }]); return; }
    Promise.resolve().then(() => lookup(host)).then(decide, () => refuse(`Could not resolve ${host} — check the URL or the network connection.`));
  };
}

// Loaded on the first request: undici is over 100 files that every launch read before any chat fetched anything.
const undici = () => require('undici') as typeof import('undici');

/** One shared Agent per reach (and per injected lookup, for tests), so sockets
 *  are pooled and nothing per request needs closing. */
const agents = new Map<string, Agent>();
const lookupIds = new WeakMap<LookupFn, number>();
let lookupSeq = 0;
function agentFor(reach: 'public' | 'home', lookup: LookupFn): Agent {
  let id = lookupIds.get(lookup);
  if (id === undefined) { id = ++lookupSeq; lookupIds.set(lookup, id); }
  const key = `${reach}:${id}`;
  let agent = agents.get(key);
  if (!agent) {
    agent = new (undici().Agent)({ connect: { lookup: pinnedLookup(reach, lookup) as never } });
    agents.set(key, agent);
  }
  return agent;
}

const MAX_REDIRECTS = 5;

/** A refusal carries the caller's sentence: only the caller knows what was being asked. */
export type HostDecision = { ok: true } | { ok: false; message: string };

export interface GuardedFetchOpts {
  signal: AbortSignal;
  timeoutMs?: number;              // per-request; default 30s
  lookup?: LookupFn;               // test injection
  fetchImpl?: typeof fetch;        // test injection
  headers?: Record<string, string>;
  /** Default GET. Anything else is the caller's business to authorise first. */
  method?: string;
  /** Sent with the first hop only; see the redirect rule in guardedFetch. */
  body?: string;
  /**
   * Consulted BEFORE every hop's request. Refusing throws a NetGuardError with the message.
   * A hop being public does not make it allowed: without this a redirect can carry a
   * caller's API key to any host.
   */
  /** `url` is the whole hop address, for a caller whose rule includes the
   *  port (a page's device connection: one service on one box). */
  /** `method` is the one this hop will be sent with (a 303 turns a POST into a GET). */
  allowHost?: (hostname: string, hop: number, url: URL, method: string) => HostDecision;
  /**
   * Headers sent ONLY while the hop's host still equals hop 0's. A redirect to
   * a different host keeps the request and loses these — the credential does
   * not walk with it.
   */
  credentialHeaders?: Record<string, string>;
  /**
   * Query parameters carrying a credential (a key some services take in the
   * URL). Stripped from the address on any off-host hop, for the same reason,
   * and because the stripped address is what `finalUrl` reports.
   */
  credentialQueryParams?: readonly string[];
  /**
   * `public` (default): every hop must be on the public internet. `home`: every hop must be
   * inside the home or Tailscale network. Never both: that would bridge the internet into
   * the home.
   */
  reach?: 'public' | 'home';
}

/** Fetch with MANUAL redirect following: every hop re-runs assertPublicHttpUrl.
 *  Caller abort / deadline (AbortError / TimeoutError) also ends DNS waiting;
 *  neither is a NetGuardError or proof that OS resolution was canceled. */
export async function guardedFetch(rawUrl: string, opts: GuardedFetchOpts): Promise<{ res: Response; finalUrl: string }> {
  const lookup = opts.lookup ?? defaultLookup;
  // An injected fetchImpl (tests) is used as given. Otherwise undici's own fetch
  // with the pinned Agent for this reach (see the top of this file).
  const dispatcher = opts.fetchImpl ? undefined : agentFor(opts.reach === 'home' ? 'home' : 'public', lookup);
  const fetchImpl: typeof fetch = opts.fetchImpl
    ?? (((input: string, init: RequestInit) => undici().fetch(input, { ...(init as object), dispatcher } as never)) as unknown as typeof fetch);
  // ONE deadline for all hops together, not per hop.
  const deadline = AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? 30_000)]);
  let current = rawUrl;
  // WHY the whole origin, not just the host (design review 1, finding 5): a
  // redirect from https to http on the same host, or to another port, is a
  // different place to send a credential to.
  let origin: string | null = null;
  let method = (opts.method ?? 'GET').toUpperCase();
  let body = opts.body;
  for (let hop = 0; ; hop++) {
    const url = opts.reach === 'home'
      ? await assertHomeHttpUrl(current, lookup, deadline)
      : await assertPublicHttpUrl(current, lookup, deadline);
    if (origin === null) origin = url.origin;
    const decision = opts.allowHost?.(url.hostname, hop, url, method);
    if (decision && !decision.ok) throw new NetGuardError(decision.message);
    // Off-origin (host, port or https to http): the request goes on, the credential (header or URL) does not.
    const onOrigin = url.origin === origin;
    if (!onOrigin) for (const p of opts.credentialQueryParams ?? []) url.searchParams.delete(p);
    const target = url.toString();
    deadline.throwIfAborted(); // no dispatch after DNS or allowHost used the remaining budget
    const res = await fetchImpl(target, {
      redirect: 'manual',
      method,
      ...(body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body } : {}),
      headers: {
        'User-Agent': 'YouCoded', accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
        ...opts.headers,
        ...(onOrigin ? opts.credentialHeaders : undefined),
      },
      signal: deadline,
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) throw new NetGuardError(`${url.hostname} answered ${res.status} with no Location header.`);
      if (hop >= MAX_REDIRECTS) throw new NetGuardError(`Gave up after ${MAX_REDIRECTS} redirects (last: ${target}).`);
      // Browser redirect rule: 303, and 301/302 on a write, become GET. Replaying a POST body to
      // a target nobody named would be a second write.
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== 'GET' && method !== 'HEAD')) {
        method = 'GET';
        body = undefined;
      }
      current = new URL(location, url).toString(); // relative Location supported
      await res.body?.cancel().catch(() => { /* already closed */ }); // release the socket before the next hop
      continue;
    }
    return { res, finalUrl: target };
  }
}

/** The page's declared character set: the header, else a meta tag near the top, else UTF-8. Older Japanese,
 *  Chinese, Russian and Western European pages read as replacement symbols when assumed to be UTF-8. */
function decoderFor(contentType: string | null, bytes: Buffer): TextDecoder {
  let label = /charset\s*=\s*["']?([\w:.-]+)/i.exec(contentType ?? '')?.[1];
  if (!label) {
    label = /<meta[^>]+?charset\s*=\s*["']?([\w:.-]+)/i.exec(bytes.toString('latin1', 0, 4096))?.[1];
    // A tag that could be read byte by byte is not UTF-16; the HTML standard reads such a page as UTF-8.
    if (/^utf-?16/i.test(label ?? '')) label = 'utf-8';
  }
  if (label) {
    try { return new TextDecoder(label); } catch { /* benign: a name no decoder knows, so read it as UTF-8 */ }
  }
  return new TextDecoder();
}

/** Stream the body up to maxBytes and flag truncation. A byte cut, so the last character may
 *  decode as U+FFFD. */
export async function readBodyCapped(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: await res.text(), truncated: false };
  const { bytes, truncated } = await readBytesCapped(res, maxBytes);
  return { text: decoderFor(res.headers.get('content-type'), bytes).decode(bytes), truncated };
}

/** The same capped read, as bytes — for a camera snapshot, where decoding to
 *  text would corrupt the picture. */
export async function readBytesCapped(res: Response, maxBytes: number): Promise<{ bytes: Buffer; truncated: boolean }> {
  if (!res.body) return { bytes: Buffer.from(await res.arrayBuffer()), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0; let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      chunks.push(value.slice(0, value.byteLength - (total - maxBytes)));
      truncated = true;
      await reader.cancel().catch(() => { /* stream already closed */ });
      break;
    }
    chunks.push(value);
  }
  return { bytes: Buffer.concat(chunks), truncated };
}

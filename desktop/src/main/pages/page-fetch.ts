// The one door out of a page: `pages:fetch`, checked in main. The page's CSP removes `connect-src`, so
// a compromised frame cannot widen the grant and the key never enters the renderer.
//
// A page reaches exactly what its approval lists because:
//   1. the host matches a connection exactly, never by suffix;
//   2. a look-up connection sends only GET and HEAD;
//   3. the caller's headers are replaced by an allowlist, so no cookie or credential can be set;
//   4. every redirect hop is re-checked, and the credential dropped when the host changes;
//   5. the credential is redacted from body, headers and errors: services echo keys back, and a page
//      could save its own key into its synced data.json.
import {
  guardedFetch, readBodyCapped, readBytesCapped, NetGuardError,
  type GuardedFetchOpts, type HostDecision,
} from '../harness/tools/net-guard';
import { covers, fingerprint, methodAllowed } from './page-connections';
import type { PageConnection, PageFetchRequest, PageFetchResult } from '../../shared/pages-types';

/** The per-minute cap refuses, so a runaway page cannot spend a paid key unwatched; the in-flight cap
 *  queues, because a dashboard legitimately asks for a dozen things at once. */
const MAX_BODY_BYTES = 1_000_000;
/** Camera snapshots run larger than text; bounded because they cross IPC as base64. */
const MAX_PICTURE_BYTES = 3_000_000;
/** Recorded camera clips. */
const MAX_VIDEO_BYTES = 4_000_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** Pages with a clip download in flight: one each, or a page holds many 4 MB clips in memory. */
const videoFetching = new Set<string>();
export const MAX_CONCURRENT_PER_PAGE = 4;
export const MAX_PER_PAGE_PER_MINUTE = 120;
/** How many requests may wait for a slot before the rest are refused. */
export const MAX_WAITING_PER_PAGE = 50;

/** What the page sees instead of a credential. Short and obviously not a key,
 *  so a page author reading their own error text knows what happened. */
export const REDACTED = '[key hidden]';

/** No `Set-Cookie`: a page could save the session into its data file. */
const RESPONSE_HEADER_ALLOWLIST = ['content-type', 'content-length', 'date', 'etag', 'last-modified', 'cache-control', 'retry-after'];

/** Lower-cased because they REPLACE the guard's defaults: two spellings of `accept` would arrive joined. */
const REQUEST_HEADER_ALLOWLIST = ['accept', 'accept-language', 'content-type'];

/** How a credential is attached, resolved by the caller from the approval. */
export type PageCredential =
  | { in: 'header'; param: string; value: string; secret?: string }
  | { in: 'query'; param: string; value: string; secret?: string }
  /** A service recipe's sign-in of several values (page-kinds.ts partsCredential):
   *  every header and query value attached, every raw value redacted. */
  | { in: 'multi'; headers: Record<string, string>; query: Record<string, string>; secrets: string[] };

export interface PageFetchContext {
  /** Every connection the page's manifest lists, already parsed. */
  connections: PageConnection[];
  /** Connection id → the fingerprint recorded when it was approved. */
  approved: Record<string, string>;
  /** The credential for one connection, or null when it carries none
   *  (`public`) or its key has gone missing. Resolved lazily so an unapproved
   *  or blocked request never decrypts anything. */
  credential: (c: PageConnection) => Promise<PageCredential | null>;
  signal: AbortSignal;
  /** Told whether the service took the sign-in that was attached (401 = it did not). */
  keyAnswered?: (c: PageConnection, refused: boolean) => void;
  /** Which page is asking; only the one-clip-at-a-time rule needs it. */
  pageId?: string;
  /** Test injection; both are handed straight to guardedFetch. */
  fetchImpl?: GuardedFetchOpts['fetchImpl'];
  lookup?: GuardedFetchOpts['lookup'];
}

/** Per-page rate and concurrency. In memory: a cap must not survive a restart or add a hot write. */
export class PageRateGate {
  private readonly state = new Map<string, { recent: number[]; inFlight: number; waiting: Array<() => void> }>();

  /** True when the request may go (possibly after queuing). Counted against the minute when ASKED, so a
   *  queue never exceeds the cap. Every true answer owes one release(). */
  async acquire(pageId: string, now = Date.now()): Promise<boolean> {
    const s = this.state.get(pageId) ?? { recent: [], inFlight: 0, waiting: [] };
    this.state.set(pageId, s);
    s.recent = s.recent.filter((t) => now - t < 60_000);
    if (s.recent.length >= MAX_PER_PAGE_PER_MINUTE || s.waiting.length >= MAX_WAITING_PER_PAGE) return false;
    s.recent.push(now);
    if (s.inFlight < MAX_CONCURRENT_PER_PAGE) { s.inFlight += 1; return true; }
    // release() hands its slot straight to a waiter, so a newcomer cannot jump the queue.
    await new Promise<void>((resolve) => s.waiting.push(resolve));
    return true;
  }

  release(pageId: string): void {
    const s = this.state.get(pageId);
    if (!s) return;
    const next = s.waiting.shift();
    if (next) next();
    else s.inFlight = Math.max(0, s.inFlight - 1);
  }
}

/** Remove every credential string from anything on its way out of main. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    // Short strings are not credentials worth hunting for, and blanking a
    // two-character value would mangle ordinary text.
    if (!secret || secret.length < 4) continue;
    // WHY the extra forms (design review 1, finding 9): a JSON service echoes a
    // value with its quotes and backslashes escaped, and an echoed Authorization
    // header carries a sign-in as base64 — each would otherwise reach the page.
    const b64 = Buffer.from(secret, 'utf8').toString('base64');
    const forms = [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1), b64, b64.replace(/=+$/, ''), Buffer.from(secret, 'utf8').toString('base64url')];
    // Longest first, so a form that contains another is blanked whole.
    for (const form of [...new Set(forms)].filter((f) => f.length >= 4).sort((a, b) => b.length - a.length)) {
      out = out.split(form).join(REDACTED);
    }
  }
  return out;
}

/** Every string a credential must never hand back to a page, for every door
 *  (fetch, the one-shot socket, the live socket, video) to redact alike. */
export function credentialSecrets(credential: PageCredential | null): string[] {
  if (!credential) return [];
  if (credential.in === 'multi') return [...credential.secrets];
  // The bare key too, when the value wraps it ("Bearer <key>"): a service that
  // echoes the key without the word must not hand it back to the page.
  return credential.secret && credential.secret !== credential.value ? [credential.value, credential.secret] : [credential.value];
}

/** Kinds that attach a credential the app holds. Such a request never travels
 *  as plain http: a key or password would cross the network readable by anyone
 *  on the way (design review 1, finding 5). A home device is the exception: it
 *  is reached only inside the home, and most speak nothing else. */
const NEEDS_HTTPS = new Set<PageConnection['kind']>(['key', 'github', 'youcoded']);

/**
 /** The caller has resolved the page and approvals; freshness is the caller's too, so this holds no
  *  clocks or state. */
export async function performPageFetch(request: PageFetchRequest, ctx: PageFetchContext): Promise<PageFetchResult> {
  // Step 4's first half, done first: the URL must be absolute and http(s).
  // `//evil.example` is refused here, never resolved against anything.
  let url: URL;
  try { url = new URL(String(request.url ?? '')); }
  catch { return { ok: false, reason: 'bad-url', message: 'That page asked for a web address the app could not read. It must be a full https:// address.' }; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, reason: 'bad-url', message: `That page asked for a ${url.protocol.replace(':', '')} address. Pages may only reach https:// and http:// addresses.` };
  }

  // Exact match, never a suffix. A device matches on host AND port.
  const connection = ctx.connections.find((c) => covers(c, url));
  if (!connection) {
    return { ok: false, reason: 'not-approved', message: `This page is not allowed to reach ${url.hostname}.` };
  }
  if (url.protocol === 'http:' && NEEDS_HTTPS.has(connection.kind)) {
    return { ok: false, reason: 'bad-url', message: `This page asked for ${url.hostname} without https://. The app only sends your sign-in to it over an encrypted connection.` };
  }
  const recorded = ctx.approved[connection.id];
  if (!recorded || recorded !== fingerprint(connection)) {
    return { ok: false, reason: 'not-approved', message: `This page has not been allowed to reach ${url.hostname} yet.` };
  }

  // One clip download per page, checked before anything is sent.
  let videoSlot: string | null = null;
  if (request.as === 'video') {
    if (connection.kind !== 'device') {
      return { ok: false, reason: 'method-not-allowed', message: 'This page may only play video clips from a home device it has been allowed to reach.' };
    }
    videoSlot = ctx.pageId ?? '';
    if (videoFetching.has(videoSlot)) {
      return { ok: false, reason: 'too-many-requests', message: 'This page is already loading a clip. It can ask for the next one when that one finishes.' };
    }
    videoFetching.add(videoSlot);
  }
  try {
    return await performApprovedFetch(request, ctx, url, connection);
  } finally {
    if (videoSlot !== null) videoFetching.delete(videoSlot);
  }
}

async function performApprovedFetch(request: PageFetchRequest, ctx: PageFetchContext, url: URL, connection: PageConnection): Promise<PageFetchResult> {
  // Step 3.
  const method = (typeof request.method === 'string' && request.method.trim() ? request.method.trim() : 'GET').toUpperCase();
  if (!methodAllowed(connection, method, url.pathname)) {
    const places = connection.kind === 'youcoded' && connection.writePaths?.length ? connection.writePaths.join(', ') : '';
    return { ok: false, reason: 'method-not-allowed', message: places
      ? `This page may only make changes at ${places} on ${url.hostname}.`
      : `This page may only look things up at ${url.hostname}; it cannot send changes there.` };
  }

  // A fresh object with only allowed headers, so the page cannot set Authorization.
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    const lower = String(name).toLowerCase();
    if (!REQUEST_HEADER_ALLOWLIST.includes(lower) || typeof value !== 'string') continue;
    headers[lower] = value;
  }

  const credential = await ctx.credential(connection);
  const credentialHeaders: Record<string, string> = {};
  const credentialQueryParams: string[] = [];
  const secrets: string[] = [];
  secrets.push(...credentialSecrets(credential));
  if (credential?.in === 'multi') {
    Object.assign(credentialHeaders, credential.headers);
    for (const [param, value] of Object.entries(credential.query)) { url.searchParams.set(param, value); credentialQueryParams.push(param); }
  } else if (credential) {
    if (credential.in === 'header') credentialHeaders[credential.param] = credential.value;
    else { url.searchParams.set(credential.param, credential.value); credentialQueryParams.push(credential.param); }
  }

  // Step 5. Every hop is re-checked against the SAME connection, so a 302 to a
  // host the approval does not name is refused outright rather than followed.
  let refusedHost: string | null = null;
  // WHY the method and path too (design review 1, finding 6): an allowed POST
  // answered with a 307 to another path on the same host would otherwise be
  // replayed there with the same body and sign-in — past a recipe's `allow` or a
  // YouCoded write path. Every hop is judged as if the page had asked for it.
  const allowHost = (hostname: string, _hop: number, hopUrl: URL, hopMethod: string): HostDecision => {
    if (!covers(connection, connection.kind === 'device' ? hopUrl : hostname)) {
      refusedHost = hostname;
      return { ok: false, message: `That page was sent on to ${hostname}, which it is not allowed to reach.` };
    }
    if (hopUrl.protocol === 'http:' && NEEDS_HTTPS.has(connection.kind)) {
      refusedHost = hostname;
      return { ok: false, message: `${hostname} sent the request on without https://, so the app stopped it.` };
    }
    if (!methodAllowed(connection, hopMethod, hopUrl.pathname)) {
      refusedHost = hostname;
      return { ok: false, message: `${hostname} sent the request on to ${hopUrl.pathname}, which this page is not allowed to use.` };
    }
    return { ok: true };
  };

  try {
    const { res } = await guardedFetch(url.toString(), {
      signal: ctx.signal,
      timeoutMs: REQUEST_TIMEOUT_MS,
      method,
      body: typeof request.body === 'string' ? request.body : undefined,
      headers,
      credentialHeaders,
      credentialQueryParams,
      allowHost,
      // A device is the one reach inside the home, and only inside it; all else is public only.
      reach: connection.kind === 'device' ? 'home' : 'public',
      fetchImpl: ctx.fetchImpl,
      lookup: ctx.lookup,
    });

    if (credential && (res.status === 401 || res.status < 300)) ctx.keyAnswered?.(connection, res.status === 401);

    // Step 6.
    const out: Record<string, string> = {};
    for (const name of RESPONSE_HEADER_ALLOWLIST) {
      const value = res.headers.get(name);
      if (value !== null) out[name] = redact(value, secrets);
    }
    if (request.as === 'picture') {
      // Only an image type becomes a picture. Anything else is refused rather
      // than encoded: base64 would carry it past the text redaction below, so
      // "picture" must never be a way to read a page's own key back.
      const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      if (res.status >= 200 && res.status < 300 && !/^image\/(jpeg|png|gif|webp)$/.test(type)) {
        await res.body?.cancel().catch(() => { /* already closed */ });
        return { ok: false, reason: 'network', message: `${url.hostname} did not answer with a picture.` };
      }
      const { bytes, truncated } = await readBytesCapped(res, MAX_PICTURE_BYTES);
      if (truncated) return { ok: false, reason: 'network', message: `That picture from ${url.hostname} is too large to show.` };
      // The type header is the device's own word: unchecked, a reflecting endpoint could carry the key out as
      // base64 past the text redaction.
      if (res.status >= 200 && res.status < 300 && !looksLikePicture(type, bytes)) {
        return { ok: false, reason: 'network', message: `${url.hostname} did not answer with a picture.` };
      }
      const body = res.status >= 200 && res.status < 300 ? `data:${type};base64,${bytes.toString('base64')}` : redact(bytes.toString('utf8'), secrets);
      return { ok: true, status: res.status, headers: out, body };
    }
    if (request.as === 'video') {
      // Clips: a device only, and really an mp4, for the same reason as pictures.
      const ok2xx = res.status >= 200 && res.status < 300;
      if (ok2xx) {
        const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        if (type !== 'video/mp4') {
          await res.body?.cancel().catch(() => { /* already closed */ });
          return { ok: false, reason: 'network', message: `${url.hostname} did not answer with a video clip.` };
        }
        // WHY the header first: refuse a huge clip before reading a byte of it.
        const declared = Number(res.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > MAX_VIDEO_BYTES) {
          await res.body?.cancel().catch(() => { /* already closed */ });
          return { ok: false, reason: 'network', message: `That clip from ${url.hostname} is too large to play.` };
        }
      }
      const { bytes, truncated } = await readBytesCapped(res, MAX_VIDEO_BYTES);
      if (truncated) return { ok: false, reason: 'network', message: `That clip from ${url.hostname} is too large to play.` };
      if (!ok2xx) return { ok: true, status: res.status, headers: out, body: redact(bytes.toString('utf8'), secrets) };
      // An mp4 begins with a box: 4 bytes of size, then its name, 'ftyp' first.
      if (bytes.length < 12 || bytes.toString('latin1', 4, 8) !== 'ftyp') {
        return { ok: false, reason: 'network', message: `${url.hostname} did not answer with a video clip.` };
      }
      return { ok: true, status: res.status, headers: out, body: `data:video/mp4;base64,${bytes.toString('base64')}` };
    }
    const { text } = await readBodyCapped(res, MAX_BODY_BYTES);
    return { ok: true, status: res.status, headers: out, body: redact(text, secrets) };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const message = redact(raw, secrets);
    if (refusedHost !== null) return { ok: false, reason: 'not-approved', message };
    if (error instanceof NetGuardError) return { ok: false, reason: 'network', message };
    // An abort is the 30s cap or a closing window, not a mystery: say which.
    if ((error as { name?: string })?.name === 'AbortError' || (error as { name?: string })?.name === 'TimeoutError') {
      return { ok: false, reason: 'network', message: `${url.hostname} did not answer within 30 seconds.` };
    }
    // Not the raw error: "fetch failed" tells a person nothing, and no cause is claimed.
    return { ok: false, reason: 'network', message: `The app could not reach ${url.hostname}. Try again.` };
  }
}

/** Do the first bytes match the image type the header claimed? (jpeg ff d8 ff, png 89 'PNG', gif 'GIF8', webp 'RIFF'....'WEBP'.) */
function looksLikePicture(type: string, b: Buffer): boolean {
  switch (type) {
    case 'image/jpeg': return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    case 'image/png': return b.length >= 8 && b.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n';
    case 'image/gif': return b.length >= 4 && b.toString('latin1', 0, 4) === 'GIF8';
    case 'image/webp': return b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP';
    default: return false;
  }
}

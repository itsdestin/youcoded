// A page's one-shot socket exchange with its home device, for settings only a socket offers (Home
// Assistant renames and room moves). Send, collect, close; counted against the page's rate cap.
//   - only a `device` connection allowed to make changes, at the exact host and port, home or
//     Tailscale addresses only, no redirects;
//   - the key enters only through the approved `socketHello`, substituted here, so a page can never put
//     it in its own message and read it back;
//   - every received message is redacted.
import WebSocket from 'ws';
import { assertHomeHttpUrl } from '../harness/tools/net-guard';
import { covers, fingerprint, SOCKET_KEY_TOKEN } from './page-connections';
import { credentialSecrets, redact, type PageCredential, type PageFetchContext } from './page-fetch';
import type { PageConnection, PageFetchRequest, PageFetchResult } from '../../shared/pages-types';

/** Caps. Sized for a settings page: a rename is three messages out, three
 *  back; a room list is one large answer. */
export const MAX_SOCKET_SENDS = 20;
export const MAX_SOCKET_MESSAGE_BYTES = 64_000;
export const MAX_SOCKET_REPLIES = 50;
const MAX_SOCKET_TOTAL_BYTES = 1_000_000;
const DEFAULT_SOCKET_TIMEOUT_MS = 10_000;
const MAX_SOCKET_TIMEOUT_MS = 15_000;

/** The minimum a socket must offer, so a test can hand in its own. */
interface SocketLike {
  on(event: 'open', cb: () => void): unknown;
  on(event: 'message', cb: (data: WebSocket.RawData, isBinary: boolean) => void): unknown;
  on(event: 'close', cb: () => void): unknown;
  on(event: 'error', cb: (e: Error) => void): unknown;
  on(event: 'unexpected-response', cb: (req: unknown, res: { statusCode?: number }) => void): unknown;
  send(data: string): void;
  terminate(): void;
}

export interface PageSocketContext extends PageFetchContext {
  /** Test injection: open the socket. Default: the `ws` client. */
  connect?: (url: string, headers: Record<string, string>) => SocketLike;
}

function defaultConnect(url: string, headers: Record<string, string>): SocketLike {
  return new WebSocket(url, {
    headers: { 'User-Agent': 'YouCoded', ...headers },
    // A redirect would be a second address nobody approved.
    followRedirects: false,
    maxPayload: MAX_SOCKET_TOTAL_BYTES,
    handshakeTimeout: MAX_SOCKET_TIMEOUT_MS,
  });
}

const refuse = (reason: 'not-approved' | 'method-not-allowed' | 'bad-url' | 'network', message: string): PageFetchResult =>
  ({ ok: false, reason, message });

/** Check the request's own shape. Returns the cleaned plan or a refusal. */
function cleanPlan(socket: PageFetchRequest['socket']): { send: string[]; until: number; timeoutMs: number } | string {
  if (!socket || !Array.isArray(socket.send)) return 'That page asked for a socket exchange the app could not read.';
  const send = socket.send;
  if (send.length > MAX_SOCKET_SENDS) return `A page may send at most ${MAX_SOCKET_SENDS} messages at once.`;
  if (send.some((m) => typeof m !== 'string' || Buffer.byteLength(m) > MAX_SOCKET_MESSAGE_BYTES)) {
    return 'That page tried to send a message the app could not send.';
  }
  const until = Math.floor(Number(socket.until));
  if (!Number.isFinite(until) || until < 1 || until > MAX_SOCKET_REPLIES) {
    return `A page may wait for between 1 and ${MAX_SOCKET_REPLIES} answers.`;
  }
  const asked = Number(socket.timeoutMs);
  const timeoutMs = Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_SOCKET_TIMEOUT_MS) : DEFAULT_SOCKET_TIMEOUT_MS;
  return { send, until, timeoutMs };
}

/** Refused on every device socket; a manifest can only add (`socketDeny`). Stops a page minting a login
 *  key or changing who may log in. `config/auth`, not `config/`: renames and room moves must pass. */
const SOCKET_DENY_FLOOR = ['auth/', 'config/auth', 'person/'] as const;

/** Check one page-written message and return the text that may be SENT: a JSON object whose `type` has
 *  no denied prefix. Send `text`, never the original: with two `"type"` keys JSON.parse keeps the last
 *  while a device may act on the first, so only the re-serialised object matches what was checked. */
export type OutgoingCheck = { ok: true; text: string } | { ok: false; reason: string };
export function checkOutgoingSocketMessage(text: string, extraDeny: readonly string[] = [], shape: { format?: 'json' | 'text'; typeField?: string } = {}): OutgoingCheck {
  const unreadable: OutgoingCheck = { ok: false, reason: 'That page tried to send a message the app could not read, so nothing was sent.' };
  const refuse = (t: string): OutgoingCheck => ({ ok: false, reason: `That page tried to send "${t}", which the app never allows on a home device, so nothing was sent.` });
  const denied = (t: string) => [...SOCKET_DENY_FLOOR, ...extraDeny].some((p) => t.startsWith(p.toLowerCase()));
  // pages-finish step 1b: a device that speaks plain text is checked by the start of
  // the text itself, the same deny list; the page's exact text is what is sent.
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  // WHY a JSON object is judged as one even on a "plain-text" line: the manifest is the page's own claim, and a
  // device that reads JSON would act on it all the same.
  if (shape.format === 'text' && (parsed === null || typeof parsed !== 'object')) {
    const t = text.trim().toLowerCase();
    return denied(t) ? refuse(t.slice(0, 40)) : { ok: true, text };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return unreadable;
  const fields = parsed as Record<string, unknown>;
  // The field that names a message: Home Assistant's `type` unless the manifest says.
  const type = fields[shape.typeField ?? 'type'];
  if (shape.format !== 'text' && typeof type !== 'string') return unreadable;
  // `type` is always checked too: naming another field must not hide what a Home Assistant reads.
  for (const value of [type, fields.type]) {
    const t = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (t && denied(t)) return refuse(t);
  }
  return { ok: true, text: JSON.stringify(parsed) };
}

/** Everything a device socket must pass, shared by the one-shot, live socket and video so they cannot
 *  drift. The home address is re-resolved on every call. */
/** A one-value credential: what a device's socket can carry. */
type SingleCredential = Exclude<PageCredential, { in: 'multi' }>;

export type DeviceSocketAccess =
  | { ok: false; refusal: PageFetchResult }
  | { ok: true; connection: DeviceConnection; httpUrl: URL; credential: SingleCredential | null; secrets: string[]; hello: string | undefined };
type DeviceConnection = Extract<PageConnection, { kind: 'device' }>;

export async function checkDeviceSocketAccess(
  url: unknown,
  ctx: Pick<PageFetchContext, 'connections' | 'approved' | 'credential' | 'lookup' | 'signal'>,
  /** When the caller named a connection (a video start does), THAT one is used, not just the first at the address. */
  connectionId?: string,
): Promise<DeviceSocketAccess> {
  const no = (refusal: PageFetchResult): DeviceSocketAccess => ({ ok: false, refusal });
  // ws(s) is judged in its http(s) form, so the rule is the fetch door's.
  let httpUrl: URL;
  try { httpUrl = new URL(String(url ?? '')); }
  catch { return no(refuse('bad-url', 'That page asked for an address the app could not read.')); }
  const scheme = httpUrl.protocol;
  if (scheme === 'ws:' || scheme === 'wss:') httpUrl = new URL(httpUrl.toString().replace(/^ws/, 'http'));
  else if (scheme !== 'http:' && scheme !== 'https:') return no(refuse('bad-url', 'This page needs a ws:// or http:// address to talk to that device.'));

  // Two device lines can share an address with different hello, key and deny list, so honour the id.
  const connection = ctx.connections.find((c) => (connectionId === undefined || c.id === connectionId) && covers(c, httpUrl));
  if (!connection || connection.kind !== 'device') {
    return no(refuse('not-approved', `This page may not open a socket to ${httpUrl.hostname}. Only an allowed home device can be reached that way.`));
  }
  if (!ctx.approved[connection.id] || ctx.approved[connection.id] !== fingerprint(connection)) {
    return no(refuse('not-approved', `This page has not been allowed to reach ${httpUrl.hostname} yet.`));
  }
  // A socket can change anything the device offers, so a look-up-only
  // approval never opens one.
  if (connection.access !== 'full') {
    return no(refuse('method-not-allowed', `This page may only look things up at ${httpUrl.hostname}; it cannot send changes there.`));
  }

  // A device holds one key, never a recipe's several parts (only `key` lines have
  // parts), so a multi-part answer cannot occur here; treat it as no key at all.
  const answered = await ctx.credential(connection);
  const credential = answered && answered.in !== 'multi' ? answered : null;
  const secrets = credentialSecrets(credential);
  const hello = connection.socketHello;
  if (hello?.includes(SOCKET_KEY_TOKEN) && !credential) {
    return no(refuse('not-approved', `There is no saved key for ${connection.service}. ${REPLACE_KEY_HOW}`));
  }

  try {
    await assertHomeHttpUrl(httpUrl.toString(), ctx.lookup, ctx.signal);
  } catch (error) {
    return no(refuse('network', redact(error instanceof Error ? error.message : String(error), secrets)));
  }
  return { ok: true, connection, httpUrl, credential, secrets, hello };
}

/** Where a person replaces a key: the page only shows these words, so they have to say where. */
const REPLACE_KEY_HOW = 'Open this page’s settings (the gear next to its name), remove this connection, then add the key again.';
// The open page shows that button itself (PageKeyNotice), on the computer only.
export const KEY_REFUSED = 'The device refused the saved key. On your computer, press “Paste a new key” at the top of this page.';

/** Where and how to open the wire for an approved device: the ws address, the
 *  upgrade headers, and the greeting with the key substituted. Shared by the
 *  one-shot exchange and the live socket so the two cannot drift. */
export function socketTarget(checked: Extract<DeviceSocketAccess, { ok: true }>): { wsUrl: URL; headers: Record<string, string>; helloText: string | undefined } {
  const { httpUrl, credential, hello } = checked;
  // For a device that signs in by header or address rather than a greeting.
  const wsUrl = new URL(httpUrl.toString().replace(/^http/, 'ws'));
  const headers: Record<string, string> = {};
  if (credential && !hello) {
    if (credential.in === 'header') headers[credential.param] = credential.value;
    else wsUrl.searchParams.set(credential.param, credential.value);
  }
  // The key goes in as JSON string content, so a key with a quote in it can
  // never break the greeting's JSON.
  const helloText = hello && credential
    ? hello.split(SOCKET_KEY_TOKEN).join(JSON.stringify(credential.secret ?? credential.value).slice(1, -1))
    : hello;
  return { wsUrl, headers, helloText };
}

export async function performPageSocket(request: PageFetchRequest, ctx: PageSocketContext): Promise<PageFetchResult> {
  const plan = cleanPlan(request.socket);
  if (typeof plan === 'string') return refuse('bad-url', plan);

  const checked = await checkDeviceSocketAccess(request.url, ctx);
  if (!checked.ok) return checked.refusal;
  const { connection, httpUrl, secrets } = checked;

  // Any denied message refuses the whole exchange before anything is sent.
  const toSend: string[] = [];
  for (const m of plan.send) {
    const vetted = checkOutgoingSocketMessage(m, connection.socketDeny, { format: connection.socketFormat, typeField: connection.socketTypeField });
    if (!vetted.ok) return refuse('method-not-allowed', vetted.reason);
    toSend.push(vetted.text);
  }

  const { wsUrl, headers, helloText } = socketTarget(checked);

  const connect = ctx.connect ?? defaultConnect;
  return new Promise<PageFetchResult>((resolve) => {
    const frames: string[] = [];
    let total = 0;
    let done = false;
    let ws: SocketLike;
    const finish = (result: PageFetchResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
      try { ws?.terminate(); } catch { /* already gone */ }
      resolve(result);
    };
    const answer = () => finish({ ok: true, status: 101, headers: {}, body: JSON.stringify(frames.map((f) => redact(f, secrets))) });
    const timer = setTimeout(() => finish(refuse('network', `${httpUrl.hostname} did not answer within ${Math.round(plan.timeoutMs / 1000)} seconds.`)), plan.timeoutMs);
    const onAbort = () => finish(refuse('network', 'The request was stopped.'));
    ctx.signal.addEventListener('abort', onAbort);

    try { ws = connect(wsUrl.toString(), headers); }
    catch (error) {
      finish(refuse('network', `The app could not reach ${httpUrl.hostname}. Try again.`));
      return;
    }
    ws.on('unexpected-response', (_req, res) => {
      // 3xx is never followed.
      finish(refuse('network', `${httpUrl.hostname} answered ${res?.statusCode ?? 'without a socket'} instead of opening a socket.`));
    });
    ws.on('error', () => {
      finish(refuse('network', `The app could not reach ${httpUrl.hostname}. Try again.`));
    });
    ws.on('open', () => {
      try {
        if (helloText) ws.send(helloText);
        for (const m of toSend) ws.send(m);
      } catch (e) {
        finish(refuse('network', redact(e instanceof Error ? e.message : String(e), secrets)));
      }
    });
    ws.on('message', (data, isBinary) => {
      // Text only: bytes would carry the key past the text redaction.
      if (isBinary) return;
      const text = data.toString();
      total += Buffer.byteLength(text);
      if (total > MAX_SOCKET_TOTAL_BYTES) {
        finish(refuse('network', `${httpUrl.hostname} answered with more than the app will pass to a page.`));
        return;
      }
      frames.push(text);
      if (frames.length >= plan.until) answer();
    });
    // Closed early (a refused key closes the socket): the page still gets what
    // arrived, so it can show WHY rather than a timeout.
    ws.on('close', answer);
  });
}

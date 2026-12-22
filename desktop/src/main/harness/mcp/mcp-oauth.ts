// Browser sign-in for a web connection (MCP authorization: OAuth with PKCE). The protocol is the MCP SDK's
// auth(); this file holds the tokens (SecretsStore, like provider keys) and the one-round loopback listener.
// Security: never put a token in an Error message or a log.
import { randomBytes } from 'node:crypto';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { callbackPage, type CallbackTone } from '../../providers/callback-page';
import { listenLoopback } from '../../providers/loopback-listener';
import type { McpSignInStatus } from '../../../shared/mcp-types';
import type { SecretsLike } from './mcp-registry';

/** What one saved sign-in holds. `serverUrl` binds it: tokens are never sent to any other address, whatever
 *  a hand-edit or a synced file says. */
interface SavedSignIn {
  serverUrl: string;
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
}

const metadataFor = (redirect: string): OAuthClientMetadata => ({
  client_name: 'YouCoded',
  redirect_uris: [redirect],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
});

// Never used to sign in; the SDK only treats a provider as interactive (and so able to refresh) when set.
const NO_BROWSER_REDIRECT = 'http://127.0.0.1/mcp-callback';

/** For a connection signed in on this device: sends and refreshes its tokens, and never opens a browser. A
 *  refused refresh ends as "needs sign-in". */
export function storedAuthProvider(secrets: SecretsLike, ref: string, serverUrl: string): OAuthClientProvider {
  const load = async (): Promise<SavedSignIn | null> => {
    const raw = await secrets.get(ref);
    if (!raw) return null;
    try {
      const saved = JSON.parse(raw) as SavedSignIn;
      return saved.serverUrl === serverUrl ? saved : null;
    } catch { return null; }
  };
  const write = async (change: (s: SavedSignIn) => SavedSignIn): Promise<void> => {
    const saved = await load();
    if (saved) await secrets.set(JSON.stringify(change(saved)), ref);
  };
  let sent: string | undefined; // the renewal token this connection last read
  return {
    redirectUrl: NO_BROWSER_REDIRECT,
    clientMetadata: metadataFor(NO_BROWSER_REDIRECT),
    clientInformation: async () => {
      const client = (await load())?.client;
      // Signed in for another address, or elsewhere. Named so the connection reads "needs sign-in".
      if (!client) throw Object.assign(new Error('Sign in again from Settings.'), { name: 'UnauthorizedError' });
      return client;
    },
    tokens: async () => {
      const tokens = (await load())?.tokens;
      sent = tokens?.refresh_token;
      return tokens;
    },
    saveTokens: (tokens) => write((s) => ({ ...s, tokens })),
    redirectToAuthorization: () => {},
    saveCodeVerifier: () => {},
    codeVerifier: () => { throw new Error('Sign in again from Settings.'); },
    invalidateCredentials: async (scope) => {
      // A renewal token works once: if a chat and this screen renew together, the loser must not erase the winner's.
      if (scope === 'all' || scope === 'tokens') {
        await write((s) => (s.tokens?.refresh_token === sent ? { ...s, tokens: undefined } : s));
      }
    },
  };
}

const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

/** Every sign-in request has a time limit: the SDK sets none. */
const timedFetch = (base: typeof fetch): typeof fetch =>
  (input, init) => base(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

const isLoopback = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]';

/** The address comes from the service, so only a web page may be opened: never a file or another app's link. */
export function assertWebSignInPage(url: URL): void {
  if (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname))) return;
  throw new Error("The service's sign-in page isn't a secure web address, so it was not opened.");
}

/** Where a service says its sign-in details live: some name it only in the header of a refused request. */
async function signInHints(serverUrl: string, fetchFn: typeof fetch): Promise<{ resourceMetadataUrl?: URL; scope?: string }> {
  const { extractWWWAuthenticateParams } = await import('@modelcontextprotocol/sdk/client/auth.js');
  const probe = await fetchFn(serverUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  await probe.body?.cancel();
  const found = extractWWWAuthenticateParams(probe);
  return { resourceMetadataUrl: found.resourceMetadataUrl, scope: found.scope };
}

/** Whether a service that answered "not authorized" offers browser sign-in at all. */
export async function offersSignIn(serverUrl: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const { discoverOAuthServerInfo } = await import('@modelcontextprotocol/sdk/client/auth.js');
    const fetchFn = timedFetch(fetchImpl);
    const { resourceMetadataUrl } = await signInHints(serverUrl, fetchFn);
    const info = await discoverOAuthServerInfo(serverUrl, { resourceMetadataUrl, fetchFn });
    return !!info.authorizationServerMetadata?.authorization_endpoint;
  } catch {
    return false; // benign: no answer means no sign-in to offer; the screen asks for a key instead
  }
}

export interface McpSignInDeps {
  openExternal: (url: string) => Promise<void>;
  /** Keeps a finished sign-in; `signIn` is the text for SecretsStore. */
  save: (id: string, serverUrl: string, signIn: string) => Promise<void>;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

interface Round {
  id: string;
  handled: boolean;
  page: string;
  close: () => void;
  timer: ReturnType<typeof setTimeout>;
}

function reply(res: { writeHead(s: number, h: Record<string, string>): unknown; end(b?: string): unknown },
  status: number, text: string, tone: CallbackTone = 'failed', title = "Sign-in didn't finish"): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
  res.end(callbackPage(tone, title, text));
}

/** One browser sign-in at a time, on this computer. */
export class McpSignIn {
  private round: Round | null = null;
  private status_: McpSignInStatus = { state: 'idle' };
  /** Which start() is current; an older one that is still looking things up gives up. */
  private attempt = 0;

  constructor(private deps: McpSignInDeps) {}

  status(): McpSignInStatus {
    return { ...this.status_ };
  }

  /** Opens the browser and returns; status() reports how it ends. Throws a sentence when it cannot start. */
  async start(id: string, serverUrl: string): Promise<boolean> {
    // Asked again (the browser tab was closed): show the same page rather than doing nothing.
    if (this.round?.id === id) { await this.deps.openExternal(this.round.page); return true; }
    if (this.status_.state === 'waiting' && this.status_.id === id) return true;
    this.cancel();
    const attempt = ++this.attempt;
    // Waiting from the first moment: the screen asks every second, and an 'idle' answer while the service is
    // still being looked up would make it stop asking and never see the sign-in finish.
    this.status_ = { state: 'waiting', id };
    try {
      await this.begin(id, serverUrl, attempt);
    } catch (e) {
      if (attempt !== this.attempt) return true; // benign: cancelled or replaced, its failure is no news
      if (this.status_.state === 'waiting') this.status_ = { state: 'idle' };
      throw e;
    }
    return true;
  }

  cancel(): boolean {
    if (this.status_.state !== 'waiting') return false;
    this.attempt++;
    if (this.round) this.finish(this.round, { state: 'idle' });
    else this.status_ = { state: 'idle' };
    return true;
  }

  dispose(): void {
    this.cancel();
  }

  private async begin(id: string, serverUrl: string, attempt: number): Promise<void> {
    const { auth } = await import('@modelcontextprotocol/sdk/client/auth.js');
    const fetchFn = timedFetch(this.deps.fetch ?? fetch);
    const path = `/mcp-callback/${randomBytes(16).toString('hex')}`;
    const state = randomBytes(16).toString('hex');
    let onRequest: (url: URL, res: Parameters<typeof reply>[0]) => void = (_u, res) => reply(res, 404, 'Not a sign-in address.');
    const listener = await listenLoopback(0, (req, res) => {
      let url: URL;
      try { url = new URL(req.url ?? '/', 'http://127.0.0.1'); } catch { reply(res, 400, 'Not a sign-in address.'); return; }
      onRequest(url, res);
    });
    const close = () => { listener.close(); setTimeout(() => listener.closeAllConnections(), 1000).unref?.(); };
    const address = listener.address();
    const redirect = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}${path}`;

    let client: OAuthClientInformationMixed | undefined;
    let tokens: OAuthTokens | undefined;
    let verifier = '';
    let page: URL | undefined;
    // Registers anew each time: the callback port changes, so an old registration's address would not match.
    const provider: OAuthClientProvider = {
      redirectUrl: redirect,
      clientMetadata: metadataFor(redirect),
      state: () => state,
      clientInformation: () => client,
      saveClientInformation: (info) => { client = info; },
      tokens: () => tokens,
      saveTokens: (t) => { tokens = t; },
      saveCodeVerifier: (v) => { verifier = v; },
      codeVerifier: () => verifier,
      redirectToAuthorization: (url) => { page = url; },
    };

    let extras: { resourceMetadataUrl?: URL; scope?: string } = {};
    try {
      extras = await signInHints(serverUrl, fetchFn);
      await auth(provider, { serverUrl, ...extras, fetchFn });
      if (!page) throw new Error('The service did not give a sign-in page.');
      assertWebSignInPage(page);
    } catch (e) {
      close();
      throw new Error(startFailure(serverUrl, e));
    }
    if (attempt !== this.attempt) { close(); return; }

    const round: Round = { id, handled: false, page: page!.toString(), close, timer: undefined as unknown as ReturnType<typeof setTimeout> };
    this.round = round;
    this.status_ = { state: 'waiting', id };
    round.timer = setTimeout(() => this.finish(round, { state: 'failed', id, message: 'Sign-in timed out. Try again when you are ready.' }),
      this.deps.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
    round.timer.unref?.();

    onRequest = (url, res) => {
      // `state` proves the request belongs to this round; anything else is ignored, not treated as an end.
      if (url.pathname !== path || url.searchParams.get('state') !== state) { reply(res, 404, 'Not a sign-in address.'); return; }
      if (round.handled || this.round !== round) { reply(res, 409, 'This sign-in was already used. You can close this tab.'); return; }
      round.handled = true;
      const code = url.searchParams.get('code');
      const failed = (message: string) => {
        reply(res, 200, "The sign-in didn't finish. Go back to YouCoded to see why and try again. You can close this tab.");
        this.finish(round, { state: 'failed', id, message });
      };
      if (!code) { failed('The service did not approve the sign-in. Try again.'); return; }
      void (async () => {
        try {
          await auth(provider, { serverUrl, ...extras, authorizationCode: code, fetchFn });
          if (!tokens) throw new Error('No sign-in was returned.');
          // Cancel or timeout may have ended the round while the code was being traded.
          if (this.round !== round) return;
          await this.deps.save(id, serverUrl, JSON.stringify({ serverUrl, client, tokens } satisfies SavedSignIn));
          reply(res, 200, 'You can close this tab and go back to YouCoded.', 'done', "You're signed in");
          this.finish(round, { state: 'idle' });
        } catch (e) {
          failed(`Couldn't finish the sign-in: ${short(e)}`);
        }
      })();
    };

    try {
      await this.deps.openExternal(round.page);
    } catch {
      const message = "YouCoded couldn't open your browser for the sign-in. Try again.";
      this.finish(round, { state: 'failed', id, message });
      throw new Error(message);
    }
  }

  private finish(round: Round, status: McpSignInStatus): void {
    if (this.round !== round) return;
    this.round = null;
    this.status_ = status;
    clearTimeout(round.timer);
    round.close();
  }
}

const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

function startFailure(serverUrl: string, e: unknown): string {
  if (/dynamic client registration/i.test(short(e))) {
    return "This service doesn't let apps sign in by themselves. If it offers a key, choose Edit and add it.";
  }
  let host = serverUrl;
  try { host = new URL(serverUrl).host; } catch { /* benign: show the address as typed */ }
  return `Couldn't start the sign-in with ${host}: ${short(e)}`;
}

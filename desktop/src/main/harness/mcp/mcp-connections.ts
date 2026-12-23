// What Settings → Assistant settings → Connections does, over the registry chats already read. Secrets go in
// and are never answered back: a view says only whether one is set.
import path from 'path';
// @ts-ignore (no types published, as in harness/tools/bash.ts)
import * as which from 'which';
import type { McpCheck, McpConnectionView, McpList, McpSaveInput, McpSignInStatus } from '../../../shared/mcp-types';
import { createConnection, type McpConnectionDeps } from './mcp-client';
import { redactSecrets, SECRET_NAME, type McpConnectionLike } from './mcp-manager';
import { McpSignIn, offersSignIn, storedAuthProvider } from './mcp-oauth';
import { sanitizeServerId, type McpRegistry, type SecretsLike } from './mcp-registry';
import type { McpServerEntry, ResolvedMcpServer } from './types';

/** Stands for a hidden part of an address or argument; saved back unchanged, the real text is kept. */
export const MASK = '••••';
/** Longer than a chat's 15s: a program fetched by npx can spend this downloading itself the first time. */
const CHECK_TIMEOUT_MS = 45_000;

const looksLikeToken = (s: string, min: number) => s.length >= min && /\d/.test(s) && /[a-z]/i.test(s) && /^[\w.~%+=-]+$/.test(s);

/** An address with any key written into it hidden: sign-in name, query values, long random path parts. */
export function maskUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { return /[@?]/.test(raw) ? MASK : raw; }
  const path = u.pathname.split('/').map((p) => (looksLikeToken(p, 20) ? MASK : p)).join('/');
  const hidden = !!(u.username || u.password || u.search || path !== u.pathname);
  if (!hidden) return raw;
  const query = [...u.searchParams.keys()].map((k) => `${k}=${MASK}`).join('&');
  return `${u.protocol}//${u.username || u.password ? `${MASK}@` : ''}${u.host}${path}${query ? `?${query}` : ''}`;
}

export function maskArgs(args: readonly string[]): string[] {
  return args.map((arg, i) => {
    const eq = arg.match(/^(-{0,2}[\w-]+)=(.+)$/);
    if (eq && SECRET_NAME.test(eq[1])) return `${eq[1]}=${MASK}`;
    const prev = args[i - 1] ?? '';
    if (/^-{1,2}[\w-]+$/.test(prev) && SECRET_NAME.test(prev) && !arg.startsWith('-')) return MASK;
    if (/^[a-z][\w+.-]*:\/\//i.test(arg)) return maskUrl(arg);
    // "Authorization: Bearer abc" passed as one header argument.
    const header = arg.match(/^([\w-]+:\s*)(.+)$/);
    if (header && SECRET_NAME.test(header[1])) return `${header[1]}${MASK}`;
    return looksLikeToken(arg, 32) ? MASK : arg;
  });
}

/** Private networks and this computer, where plain http is normal (a home server). */
function isLocalHost(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || !host.includes('.') || /\.(local|ts\.net|lan|home)$/.test(host)
    || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)\d/.test(host);
}

function webAddress(raw: string): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('Enter a full web address, starting with https://'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Enter a full web address, starting with https://');
  return u;
}

const text = (v: unknown) => (typeof v === 'string' ? v : '');
const argsOf = (t: McpServerEntry['transport']) =>
  t.type === 'stdio' && Array.isArray(t.args) ? t.args.filter((a): a is string => typeof a === 'string') : [];

interface CheckedConnection extends McpConnectionLike {
  readonly lastCode: string | number | null;
}

export interface McpConnectionsDeps {
  registry: McpRegistry;
  secrets: SecretsLike;
  openExternal: (url: string) => Promise<void>;
  connect?: (server: ResolvedMcpServer, deps: McpConnectionDeps) => CheckedConnection;
  fetch?: typeof fetch;
}

/** Nothing to run under this name, searching the connection's own program path when it sets one. */
export function notOnPath(command: string, env?: Record<string, string>): boolean {
  if (!path.isAbsolute(command) && /[\\/]/.test(command)) return false; // relative to a folder we don't know
  const own = Object.entries(env ?? {}).find(([name]) => name.toUpperCase() === 'PATH')?.[1];
  return !(which as any).sync(command, { nothrow: true, path: own });
}

/** Puts each hidden argument's real text back. Two can look alike (`--token x --api-key y` both show as
 *  dots), so the one before it decides, then order; when neither can, the person types it again. */
function unmaskArgs(typed: readonly string[], before: readonly string[]): string[] {
  const masked = maskArgs(before);
  return typed.map((a, j) => {
    if (!a.includes(MASK)) return a;
    let from = masked.flatMap((m, i) => (m === a ? [i] : []));
    let asked = typed.flatMap((t, i) => (t === a ? [i] : []));
    const after = from.filter((i) => masked[i - 1] === typed[j - 1]);
    if (after.length) {
      from = after;
      asked = asked.filter((i) => typed[i - 1] === typed[j - 1]);
    }
    const oneAnswer = new Set(from.map((i) => before[i])).size === 1;
    if (oneAnswer) return before[from[0]];
    if (from.length && from.length === asked.length) return before[from[asked.indexOf(j)]];
    throw new Error("Type that argument again in full: the hidden parts can't be filled back in.");
  });
}

export class McpConnections {
  private readonly signer: McpSignIn;
  private readonly checking = new Map<string, Promise<McpCheck>>();

  constructor(private deps: McpConnectionsDeps) {
    this.signer = new McpSignIn({
      openExternal: deps.openExternal,
      fetch: deps.fetch,
      save: (id, serverUrl, signIn) => this.keepSignIn(id, serverUrl, signIn),
    });
  }

  /** The one way a connection is made, for chats and for this screen, so a sign-in applies to both. */
  connectionFor(server: ResolvedMcpServer, deps: McpConnectionDeps = {}): CheckedConnection {
    const authProvider = server.transport.type === 'http' && server.signIn && this.deps.secrets.has(server.signIn.secretRef)
      ? storedAuthProvider(this.deps.secrets, server.signIn.secretRef, server.transport.url) : undefined;
    return (this.deps.connect ?? createConnection)(server, { ...deps, ...(authProvider ? { authProvider } : {}) });
  }

  private find(id: string): McpServerEntry {
    const entry = this.deps.registry.list().find((s) => s.id === id);
    if (!entry) throw new Error('That connection no longer exists.');
    return entry;
  }

  isProgram(id: unknown): boolean {
    return this.deps.registry.list().some((s) => s.id === id && s.transport.type === 'stdio');
  }

  private view(entry: McpServerEntry): McpConnectionView {
    const has = (ref: string) => this.deps.secrets.has(ref);
    const t = entry.transport;
    const headers = Object.values(entry.headerRefs ?? {});
    const env = Object.entries(entry.envRefs ?? {}).map(([name, ref]) => ({ name, set: has(ref) }));
    const refs = t.type === 'http' ? headers : [];
    return {
      id: entry.id,
      label: text(entry.label) || entry.id,
      enabled: !!entry.enabled,
      kind: t.type === 'http' ? 'web' : 'program',
      ...(t.type === 'http' ? { address: maskUrl(t.url) } : { program: t.command, args: maskArgs(argsOf(t)), env }),
      key: refs.length === 0 ? 'none' : refs.every(has) ? 'set' : 'missing',
      signedIn: !!entry.signIn && has(entry.signIn.secretRef),
    };
  }

  list(onThisComputer: boolean): McpList {
    return {
      connections: this.deps.registry.list().map((e) => this.view(e)),
      unreadable: this.deps.registry.unreadable(),
      onThisComputer,
    };
  }

  async save(input: McpSaveInput): Promise<{ id: string }> {
    const existing = input.id ? this.find(input.id) : undefined;
    const secrets: Record<string, string> = {};
    let transport: McpServerEntry['transport'];
    let envRefs: Record<string, string> = {};
    let headerRefs: Record<string, string> = {};
    let signIn: McpServerEntry['signIn'];
    let fallbackName = '';

    if (input.kind === 'web') {
      const old = existing?.transport.type === 'http' ? existing.transport.url : undefined;
      let address = text(input.address).trim();
      if (old && address === maskUrl(old)) address = old;
      else if (address.includes(MASK)) throw new Error("Type the whole address again: the hidden parts can't be filled back in.");
      const url = webAddress(address);
      transport = { type: 'http', url: address };
      fallbackName = url.hostname;
      const key = text(input.key).trim();
      // A saved key belongs to the site it was typed for: a new site never receives it.
      // A hand-written address may not parse at all: it names no site, and must still be correctable.
      const sameSite = !!old && URL.canParse(old) && new URL(old).origin === url.origin;
      if (sameSite && !input.removeKey) headerRefs = { ...existing!.headerRefs };
      if (key) {
        const names = Object.keys(headerRefs);
        const name = names.length === 1 ? names[0] : 'Authorization';
        secrets[name] = name.toLowerCase() === 'authorization' && !/^(bearer|basic|token|apikey)\s/i.test(key) ? `Bearer ${key}` : key;
      } else if (old === address) {
        signIn = existing!.signIn;
      }
      if (url.protocol === 'http:' && !isLocalHost(url.hostname) && (key || Object.keys(headerRefs).length)) {
        throw new Error('Use an https:// address. Over plain http your key could be read on the way.');
      }
    } else if (input.kind === 'program') {
      const command = text(input.program).trim();
      if (!command) throw new Error('Enter the program to run.');
      const before = existing ? argsOf(existing.transport) : [];
      const args = unmaskArgs((Array.isArray(input.args) ? input.args : []).filter((a): a is string => typeof a === 'string' && a !== ''), before);
      const cwd = existing?.transport.type === 'stdio' ? existing.transport.cwd : undefined;
      transport = { type: 'stdio', command, ...(args.length ? { args } : {}), ...(cwd ? { cwd } : {}) };
      fallbackName = [...args].reverse().find((a) => !a.startsWith('-'))?.split(/[\\/]/).pop() || command;
      for (const { name, value } of input.env ?? []) {
        const n = text(name).trim();
        if (!n) continue;
        if (!/^[A-Za-z_]\w*$/.test(n)) throw new Error(`"${n}" isn't a usable name. Use letters, numbers and _ only.`);
        const saved = existing?.envRefs?.[n];
        if (saved) envRefs[n] = saved;
        if (text(value)) secrets[n] = value;
        else if (!saved) throw new Error(`Enter a value for ${n}.`);
      }
    } else {
      throw new Error('Choose a web address or a program.');
    }

    // A check still running is about the old settings.
    if (existing) this.checking.delete(existing.id);
    const label = text(input.label).trim() || fallbackName;
    const id = existing?.id ?? this.freeId(label);
    await this.deps.registry.upsert({
      id, label, transport, envRefs, headerRefs, signIn,
      enabled: existing ? !!existing.enabled : true,
      origin: existing?.origin ?? { kind: 'user' },
    }, secrets);
    return { id };
  }

  private freeId(label: string): string {
    const taken = new Set(this.deps.registry.list().map((s) => s.id));
    const base = sanitizeServerId(label).slice(0, 40).replace(/-+$/, '') || 'connection';
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    return id;
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    await this.deps.registry.upsert({ ...this.find(id), enabled: !!enabled });
  }

  async remove(id: string): Promise<void> {
    if (this.signer.status().id === id) this.signer.cancel();
    await this.deps.registry.remove(id);
  }

  async signIn(id: string): Promise<boolean> {
    const entry = this.find(id);
    if (entry.transport.type !== 'http') throw new Error('Only a web connection can be signed in to.');
    return this.signer.start(id, entry.transport.url);
  }

  cancelSignIn(): boolean {
    return this.signer.cancel();
  }

  signInStatus(): McpSignInStatus {
    return this.signer.status();
  }

  async signOut(id: string): Promise<void> {
    this.checking.delete(id);
    await this.deps.registry.upsert({ ...this.find(id), signIn: undefined });
  }

  private async keepSignIn(id: string, serverUrl: string, value: string): Promise<void> {
    this.checking.delete(id);
    const entry = this.find(id);
    // Edited while the browser was open: these tokens belong to the old address.
    if (entry.transport.type !== 'http' || entry.transport.url !== serverUrl) throw new Error('The address changed during sign-in. Try again.');
    const secretRef = await this.deps.secrets.set(value, entry.signIn?.secretRef);
    // A sign-in replaces a typed key: the key's header would override the sign-in on every request.
    const headerRefs = Object.fromEntries(Object.entries(entry.headerRefs ?? {}).filter(([n]) => n.toLowerCase() !== 'authorization'));
    await this.deps.registry.upsert({ ...entry, headerRefs, signIn: { secretRef, at: new Date().toISOString() } });
  }

  /** Connects once, lists the tools, and disconnects. Two askers for one connection share the attempt. */
  check(id: string): Promise<McpCheck> {
    let running = this.checking.get(id);
    if (!running) {
      const mine: Promise<McpCheck> = this.runCheck(id).finally(() => {
        if (this.checking.get(id) === mine) this.checking.delete(id);
      });
      running = mine;
      this.checking.set(id, mine);
    }
    return running;
  }

  private async runCheck(id: string): Promise<McpCheck> {
    const failed = (message: string, details?: string): McpCheck => ({ state: 'failed', tools: [], message, ...(details ? { details } : {}) });
    const server = await this.deps.registry.resolve(id);
    if (!server) throw new Error('That connection no longer exists.');
    if (server.credentialError) return failed(server.credentialError);
    if (server.missingSecrets.length) {
      return failed("Its saved key isn't on this computer. Choose Edit and enter it again.");
    }
    const conn = this.connectionFor(server, { connectTimeoutMs: CHECK_TIMEOUT_MS });
    try {
      await conn.connect();
      if (conn.state === 'ready') {
        return { state: 'connected', tools: conn.listTools().map((t) => ({ name: t.name, description: t.description })) };
      }
      const details = redactSecrets(conn.lastError, server)?.slice(0, 600);
      const t = server.transport;
      const code = conn.lastCode;
      if (t.type === 'stdio') {
        // Windows starts programs through its command shell, so a missing one does not come back as ENOENT.
        const notThere = code === 'ENOENT' || (process.platform === 'win32' && notOnPath(t.command, server.env));
        if (notThere) return failed(`Couldn't find the program "${t.command}" on this computer.`, details);
        if (code === 'timeout') return failed("The program didn't answer in time.");
        return failed("The program started but didn't connect.", details);
      }
      const host = webAddress(t.url).host;
      if (conn.state === 'needs-setup') {
        if (server.signIn) return { state: 'needs-sign-in', tools: [], message: 'Your sign-in no longer works.' };
        if (Object.keys(server.headers ?? {}).length) return failed(`${host} didn't accept the saved key.`);
        if (await offersSignIn(t.url, this.deps.fetch)) return { state: 'needs-sign-in', tools: [] };
        return failed(`${host} asks for a key. Choose Edit and add one.`);
      }
      if (code === 'timeout') return failed(`${host} didn't answer in time.`);
      if (code === 404) return failed(`${host} has nothing at that address (404). Check the address.`, details);
      if (typeof code === 'number') return failed(`${host} answered with an error (${code}).`, details);
      return failed(`Couldn't connect to ${host}.`, details);
    } finally {
      await conn.close();
    }
  }

  dispose(): void {
    this.signer.dispose();
  }
}

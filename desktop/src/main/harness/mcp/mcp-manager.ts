// Pools MCP connections: one live connection per effective server configuration,
// shared and refcounted across sessions (two chats using one server share one
// subprocess).
import type { ResolvedMcpServer } from './types';
import type { McpToolDef } from './mcp-client';
import { log } from '../../logger';

// Structural subsets of the real registry and connection, so tests can inject fakes.
export interface McpRegistryLike {
  resolveAllEnabled(): Promise<ResolvedMcpServer[]>;
}

// The McpConnection surface pooled here. connect() never throws: failures land in
// state/lastError, so one broken server cannot reject acquire().
export interface McpConnectionLike {
  readonly state: 'idle' | 'ready' | 'error' | 'needs-setup';
  readonly lastError: string | null;
  connect(): Promise<void>;
  listTools(): McpToolDef[];
  callTool(name: string, args: unknown, signal: AbortSignal): Promise<{ text: string; isError: boolean }>;
  close(): Promise<void>;
  /** Set when the server died on its own; revive() starts it again (mcp-client.ts). */
  readonly dropped?: boolean;
  revive?(): Promise<void>;
}

export type McpConnectionFactory = (server: ResolvedMcpServer) => McpConnectionLike;

export type ReadyServer = {
  id: string;
  label: string;
  tools: McpToolDef[];
  call(tool: string, args: unknown, signal: AbortSignal): Promise<{ text: string; isError: boolean }>;
};

/**
* What acquire() returns. release() lives on this object, not on the manager keyed
* by session id: a resumed session reuses its id, so old and new holds would be
* indistinguishable. A fresh lease id per acquire() also means release() cannot
* run before acquire() has registered its holders.
*/
export interface McpLease {
  /** Only servers that connected; a broken one is pooled and logged but omitted. */
  readonly servers: ReadyServer[];
  /** Failed/setup connections, with resolved credentials redacted. */
  readonly unavailableServers?: Array<{ id: string; label: string; error: string }>;
  /** Idempotent, so two teardown routes are safe. */
  release(): Promise<void>;
}

// One pooled connection plus its holders; the last release closes it.
interface PooledEntry {
  server: ResolvedMcpServer;
  /** Private in-memory comparison only: includes resolved credentials, NEVER log it. */
  configKey: string;
  closing?: Promise<void>;
  conn: McpConnectionLike;
  /** LEASE ids, not session ids. */
  holders: Set<string>;
  // In-flight connect(); a concurrent acquire() awaits it instead of connecting twice.
  connecting?: Promise<void>;
}

// Only connection-effective values go in the key, so label edits and key order do
// not reconnect. Credentials are compared in memory, never hashed, persisted or logged.
function effectiveConfig(server: ResolvedMcpServer): string {
  const sorted = (record?: Record<string, string>) => Object.entries(record ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const t = server.transport;
  return JSON.stringify({ transport: t.type === 'stdio'
    ? ['stdio', t.command, t.args ?? [], t.cwd ?? null]
    : ['http', t.url],
    env: sorted(server.env), headers: sorted(server.headers), signedInAt: server.signIn?.at ?? null,
    missing: [...server.missingSecrets].sort(), credentialError: server.credentialError ?? null });
}

/** Credentials also get pasted into launch arguments or the server URL, and errors
*  echo them. Collected here so logs blank them. From the command, only values
*  tied to a secret-sounding name, so file paths stay readable. */
export const SECRET_NAME = /(key|token|secret|pass(word)?|auth|bearer|credential|session|cookie|sig(nature)?)/i;
function transportSecrets(transport: ResolvedMcpServer['transport'] | undefined): string[] {
  if (!transport) return [];
  const out: string[] = [];
  if (transport.type === 'http') {
    try {
      const url = new URL(transport.url);
      if (url.password) out.push(url.password, decodeURIComponent(url.password));
      if (url.username) out.push(url.username, decodeURIComponent(url.username));
      // Every query value: hosted servers put access keys under unpredictable names.
      for (const value of url.searchParams.values()) out.push(value, encodeURIComponent(value));
    } catch { /* an unparseable URL fails to connect before it can echo anything */ }
    return out;
  }
  const args = transport.args ?? [];
  args.forEach((arg, i) => {
    const eq = arg.match(/^-{1,2}([^=]+)=(.+)$/);
    if (eq) { if (SECRET_NAME.test(eq[1])) out.push(eq[2]); return; }
    if (/^-{1,2}\S/.test(arg) && SECRET_NAME.test(arg) && i + 1 < args.length && !args[i + 1].startsWith('-')) out.push(args[i + 1]);
  });
  return out;
}

/** The error text with every env/header value and transportSecrets replaced by
*  [redacted]. Values under 4 characters are left (blanking "1" mangles messages). */
export function redactSecrets(text: string | null, server: Pick<ResolvedMcpServer, 'env' | 'headers'> & { transport?: ResolvedMcpServer['transport'] }): string | null {
  if (!text) return text;
  const values = [...Object.values(server.env ?? {}), ...Object.values(server.headers ?? {}), ...transportSecrets(server.transport)]
    .filter(v => typeof v === 'string' && v.length >= 4)
    // "Bearer abc…" headers: an error may quote only the token part.
    .flatMap(v => [v, ...v.split(/\s+/).filter(part => part.length >= 8 && part !== v)])
    // Longest first, so a secret that contains a shorter one is removed whole.
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const v of values) out = out.split(v).join('[redacted]');
  return out;
}

export class McpManager {
  private readonly registry: McpRegistryLike;
  private readonly connectionFactory: McpConnectionFactory;
  // serverId -> current pooled entry. An errored current entry stays reportable.
  private pool = new Map<string, PooledEntry>();
  /** Retired entries stay alive until THEIR holders release, even if the ID is reused. */
  private entries = new Set<PooledEntry>();
  /** Exact entries held by a lease, including retired generations. */
  private leaseEntries = new Map<string, PooledEntry[]>();
  // Only needs to be unique.
  private leaseSeq = 0;
  // Registry resolution can outlive teardown before any entry exists: invalidate
  // that acquire without disabling later ones.
  private generation = 0;

  constructor(deps: { registry: McpRegistryLike; connectionFactory: McpConnectionFactory }) {
    this.registry = deps.registry;
    this.connectionFactory = deps.connectionFactory;
  }

  /**
  * Lease every enabled server, connecting those with no holder yet. Failed or
  * needs-setup servers stay pooled (status() reports them, no reconnect each time)
  * but are left out of `servers`. `sessionId` only labels the lease id and log.
  *
  * Two passes on purpose: pass 1 touches every server before yielding, so a hung
  * one does not stop the others from starting.
  */
  async acquire(sessionId: string, opts?: { retryFailed?: boolean }): Promise<McpLease> {
    const leaseId = `${sessionId}#${++this.leaseSeq}`;
    const generation = this.generation;
    // Retry targets the generation seen now, not a newer failure another retry makes.
    const retryEntries = opts?.retryFailed ? new Map([...this.pool].filter(([, entry]) =>
      !entry.connecting && (entry.conn.state === 'error' || entry.conn.state === 'needs-setup'))) : undefined;
    const checkGeneration = () => {
      if (generation !== this.generation) throw new Error('MCP acquisition invalidated by destroyAll');
    };
    try {
      const servers = await this.registry.resolveAllEnabled();
      checkGeneration();
      // Pass 1: synchronous registration, so every connect() starts concurrently.
      const entries = servers.map((server) => this.ensureConnected(server, leaseId, retryEntries?.get(server.id)));

      // Pass 2 — wait for each connect() and collect the ones that made it.
      const ready: ReadyServer[] = [];
      const unavailable: NonNullable<McpLease['unavailableServers']> = [];
      for (const entry of entries) {
        if (entry.connecting) await entry.connecting;
        checkGeneration();
        if (entry.conn.state === 'ready') {
          ready.push({
            id: entry.server.id,
            label: servers.find(s => s.id === entry.server.id)?.label ?? entry.server.label,
            tools: entry.conn.listTools(),
            call: (tool, args, signal) => entry.conn.callTool(tool, args, signal),
          });
        } else {
          // Log the server's real reason (a typo'd command is otherwise invisible), but
          // redacted: the error can echo a credential.
          const error = redactSecrets(entry.conn.lastError, entry.server) || 'MCP server is not ready.';
          unavailable.push({ id: entry.server.id,
            label: servers.find(s => s.id === entry.server.id)?.label ?? entry.server.label, error });
          log('WARN', 'McpManager', 'MCP server excluded from this session — not ready', {
            sessionId, serverId: entry.server.id, state: entry.conn.state, error,
          });
        }
      }

      let released = false;
      return {
        servers: ready,
        unavailableServers: unavailable,
        release: async () => {
          // A double release must not close a server another session still uses.
          if (released) return;
          released = true;
          await this.releaseLease(leaseId);
        },
      };
    } catch (err) {
      // No lease reaches the caller, so clean up our own holders and rethrow unchanged.
      await this.releaseLease(leaseId);
      throw err;
    }
  }

  // Get or create the entry and add the holder. No `await` here: that keeps pass 1
  // concurrent and makes racing acquire()s share one connect().
  // Ordinary acquire never retries unchanged failures; explicit retry replaces only
  // the captured generation's failure, and concurrent retries join the replacement.
  private ensureConnected(server: ResolvedMcpServer, leaseId: string, retryEntry?: PooledEntry): PooledEntry {
    const key = effectiveConfig(server);
    let entry = this.pool.get(server.id);
    if (entry && (entry.configKey !== key || (entry === retryEntry && !entry.connecting
      && (entry.conn.state === 'error' || entry.conn.state === 'needs-setup')))) {
      // Never move holders to a replacement: releasing OLD must not close NEW, and
      // A→B→A must not resurrect the retired A.
      this.pool.delete(server.id);
      entry = undefined;
    }
    if (!entry) {
      // A server with `missingSecrets` (synced without its ciphertext) must never reach
      // connect(): it would start without a required key and fail opaquely. Stand in a
      // 'needs-setup' connection; mcp-reconciler.ts skips these for Claude Code too.
      // Snapshot first: a mutable registry object must not change a held connection.
      const snapshot: ResolvedMcpServer = { ...server, transport: server.transport.type === 'stdio'
        ? { ...server.transport, args: server.transport.args?.slice() } : { ...server.transport },
        env: server.env ? { ...server.env } : undefined,
        headers: server.headers ? { ...server.headers } : undefined,
        missingSecrets: [...server.missingSecrets] };
      const credentialFailure = server.credentialError || (server.missingSecrets.length > 0
        ? `${server.label} needs setup — missing secret(s): ${server.missingSecrets.join(', ')}.` : null);
      const conn: McpConnectionLike = credentialFailure
        ? {
            state: server.credentialError ? 'error' : 'needs-setup',
            lastError: credentialFailure,
            // Setup placeholders never connect; explicit retry resolves credentials again.
            connect: async () => {},
            listTools: () => [],
            callTool: async () => ({
              text: credentialFailure,
              isError: true,
            }),
            close: async () => {},
          }
        : this.connectionFactory(snapshot);
      entry = { server: snapshot, configKey: key, conn, holders: new Set() };
      this.pool.set(server.id, entry);
      this.entries.add(entry);
      if (!credentialFailure) {
        entry.connecting = conn.connect().finally(() => {
          entry!.connecting = undefined;
        });
      }
    }
    if (entry.conn.dropped && !entry.connecting) {
      const revived = entry;
      entry.connecting = entry.conn.revive!().finally(() => { revived.connecting = undefined; });
    }
    entry.holders.add(leaseId);
    const held = this.leaseEntries.get(leaseId) ?? [];
    held.push(entry);
    this.leaseEntries.set(leaseId, held);
    return entry;
  }

  /** Drop one lease's holds; a server with no holders is closed and removed. */
  private async releaseLease(leaseId: string): Promise<void> {
    const held = this.leaseEntries.get(leaseId) ?? [];
    this.leaseEntries.delete(leaseId);
    for (const entry of held) {
      if (!entry.holders.delete(leaseId) || entry.holders.size > 0) continue;
      // Remove only if this generation is still current, before awaiting close, so an
      // acquire during teardown connects anew.
      if (this.pool.get(entry.server.id) === entry) this.pool.delete(entry.server.id);
      try {
        // Stays in `entries` until close settles so destroyAll waits for it.
        await this.closeEntry(entry);
      } catch (err) {
        log('ERROR', 'McpManager', 'closing a released MCP connection failed', {
          serverId: entry.server.id, errorType: err instanceof Error ? err.name : 'unknown',
        });
      } finally {
        this.entries.delete(entry);
      }
    }
  }

  private closeEntry(entry: PooledEntry): Promise<void> {
    // release and destroyAll may overlap: close once, after any pending connect.
    if (!entry.closing) entry.closing = (async () => {
      if (entry.connecting) { try { await entry.connecting; } catch { /* close failed connect too */ } }
      await entry.conn.close();
    })();
    return entry.closing;
  }

  /** App-quit teardown: close current AND retired/closing generations. */
  async destroyAll(): Promise<void> {
    ++this.generation; // fence acquires still awaiting registry or connection
    const entries = [...this.entries];
    this.pool.clear(); // no acquisition may reuse a closing connection
    this.leaseEntries.clear();
    // A second destroyAll must also await pending closes.
    await Promise.all(entries.map(async entry => {
      try { await this.closeEntry(entry); }
      finally { this.entries.delete(entry); }
    }));
  }

  /** One current entry per server ID, including failed ones; retired generations
  *  never add status rows. */
  status(): Array<{ id: string; state: string; error: string | null }> {
    return [...this.pool.values()].map((entry) => ({
      id: entry.server.id,
      state: entry.conn.state,
      error: entry.conn.lastError,
    }));
  }
}

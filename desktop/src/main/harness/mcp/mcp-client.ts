// One MCP server's connection: connect, list tools, call one, close. Pooling and
// retry policy live in mcp-manager.ts.
// The MCP SDK costs ~60 ms of launch, so it loads on first connect (loadMcpSdk).
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { ResolvedMcpServer } from './types';

export type McpToolDef = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
};

type ToolCallResult = { text: string; isError: boolean };

// The two fields of the SDK's RequestOptions used here.
interface McpCallToolOptions {
  signal?: AbortSignal;
  timeout?: number;
}

// The subset of the SDK Client used here, so tests can inject a fake.
// `resultSchema` (always undefined) holds position 2 of Client#callTool; dropping
// it would put `options` there and silently lose signal and timeout.
export interface McpClientLike {
  connect(transport: Transport): Promise<void>;
  listTools(): Promise<{ tools: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }> }>;
  callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    resultSchema: undefined,
    options?: McpCallToolOptions
  ): Promise<{ content: unknown[]; isError?: boolean }>;
  close(): Promise<void>;
  /** The SDK's Client calls this when the connection ends, whoever ended it. */
  onclose?: () => void;
}

export type ClientFactory = () => McpClientLike;

const DEFAULT_CALL_TIMEOUT_MS = 120_000;
// connect() and listTools() get no request options, so the SDK would wait 60s
// each. connect() races both against this shorter bound, so a hung server fails
// fast instead of freezing New session.
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
// Backstop timer margin: kept strictly above the SDK's own timeout so it never
// preempts the SDK's cleaner rejection.
const BACKSTOP_GRACE_MS = 1_000;
// Tail of stderr kept, counted in UTF-16 code units (not bytes).
const STDERR_BUFFER_LIMIT_CHARS = 4096;

type McpSdk = {
  Client: typeof import('@modelcontextprotocol/sdk/client/index.js').Client;
  StdioClientTransport: typeof import('@modelcontextprotocol/sdk/client/stdio.js').StdioClientTransport;
  StreamableHTTPClientTransport: typeof import('@modelcontextprotocol/sdk/client/streamableHttp.js').StreamableHTTPClientTransport;
  UnauthorizedError: typeof import('@modelcontextprotocol/sdk/client/auth.js').UnauthorizedError;
  ErrorCode: typeof import('@modelcontextprotocol/sdk/types.js').ErrorCode;
  McpError: typeof import('@modelcontextprotocol/sdk/types.js').McpError;
};
let sdk: McpSdk | null = null;
let sdkLoading: Promise<McpSdk> | null = null;
/** Loads the SDK once; connect() awaits it, so sync helpers can rely on `sdk`. */
function loadMcpSdk(): Promise<McpSdk> {
  if (sdk) return Promise.resolve(sdk);
  sdkLoading ??= Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
    import('@modelcontextprotocol/sdk/client/auth.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]).then(([c, s, h, a, t]) => (sdk = {
    Client: c.Client, StdioClientTransport: s.StdioClientTransport,
    StreamableHTTPClientTransport: h.StreamableHTTPClientTransport,
    UnauthorizedError: a.UnauthorizedError, ErrorCode: t.ErrorCode, McpError: t.McpError,
  }));
  return sdkLoading;
}

function defaultClientFactory(): McpClientLike {
  return new sdk!.Client({ name: 'youcoded', version: '1.0.0' }) as unknown as McpClientLike;
}

// The real UnauthorizedError does not set `.name`, so check instanceof; name and
// constructor name cover synthetic errors.
function isUnauthorizedError(err: unknown): boolean {
  if (sdk && err instanceof sdk.UnauthorizedError) return true;
  const e = err as { name?: unknown; constructor?: { name?: unknown } } | null;
  if (e?.name === 'UnauthorizedError' || e?.constructor?.name === 'UnauthorizedError') return true;
  // With no sign-in provider the SDK reports a refused request as a plain HTTP 401, not UnauthorizedError.
  return errorCode(err) === 401;
}

/** The HTTP status or system error code behind a failed connect ('ENOENT', 401, 'ECONNREFUSED'). */
function errorCode(err: unknown): string | number | null {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.cause?.code ?? e?.code;
  return typeof code === 'string' || typeof code === 'number' ? code : null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Non-text parts are described rather than dropped, so the model knows something
// came back that it cannot see.
function flatten(content: unknown[]): string {
  return content
    .map((part) => {
      const p = part as { type?: string; text?: unknown; mimeType?: unknown; resource?: { uri?: unknown } } | null;
      if (p?.type === 'text') return String(p.text);
      if (p?.type === 'image' || p?.type === 'audio') {
        return `[${p.mimeType} attachment omitted — this session cannot display it]`;
      }
      if (p?.type === 'resource') return `[resource ${p.resource?.uri ?? 'unknown'}]`;
      return `[unsupported content part: ${p?.type ?? 'unknown'}]`;
    })
    .join('\n');
}

export class McpConnection {
  // Private backing fields so only this class writes state/lastError.
  private _state: 'idle' | 'ready' | 'error' | 'needs-setup' = 'idle';
  private _lastError: string | null = null;

  get state(): 'idle' | 'ready' | 'error' | 'needs-setup' {
    return this._state;
  }

  get lastError(): string | null {
    return this._lastError;
  }

  /** Why the last connect failed, for wording: see errorCode(); 'timeout' when it never answered. */
  get lastCode(): string | number | null {
    return this._lastCode;
  }
  private _lastCode: string | number | null = null;
  private readonly authProvider?: OAuthClientProvider;

  private readonly clientFactory: ClientFactory;
  private readonly callTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private client: McpClientLike | null = null;
  private tools: McpToolDef[] = [];
  /** The server went away on its own and has not been started again yet. */
  private _dropped = false;
  private reviving: Promise<void> | null = null;

  get dropped(): boolean {
    return this._dropped;
  }

  /** One restart after a crash, shared by everyone waiting; a failed one stays failed like any connect. */
  revive(): Promise<void> {
    if (this._dropped) {
      this._dropped = false;
      this.reviving = this.connect().finally(() => { this.reviving = null; });
    }
    return this.reviving ?? Promise.resolve();
  }
  // Bounded ring of the piped stdio child's stderr — see buildTransport().
  private stderrBuffer = '';

  constructor(
    private readonly server: ResolvedMcpServer,
    deps?: McpConnectionDeps
  ) {
    this.authProvider = deps?.authProvider;
    this.clientFactory = deps?.clientFactory ?? defaultClientFactory;
    this.callTimeoutMs = deps?.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.connectTimeoutMs = deps?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  // Never throws: every failure lands in `state` + `lastError`.
  async connect(): Promise<void> {
    // A failed SDK load is recorded like any failure and retried next connect. A
    // close() during the load wait must win, or the server starts with nobody to stop it.
    const closesBefore = this.closes;
    try {
      await loadMcpSdk();
    } catch (err) {
      sdkLoading = null;
      this._state = 'error';
      this._lastError = `Could not load the part of YouCoded that runs connections: ${errorMessage(err)}`;
      return;
    }
    if (this.closes !== closesBefore) return;
    const client = this.clientFactory();
    this.client = client;
    // Race against connectTimeoutMs; `timedOut` resolves with a private marker.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const TIMED_OUT = Symbol('connect-timeout');
    const timedOut = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), this.connectTimeoutMs);
    });
    try {
      const transport = this.buildTransport();
      const result = await Promise.race([
        (async () => {
          await client.connect(transport);
          const { tools } = await client.listTools();
          return tools;
        })(),
        timedOut,
      ]);
      if (result === TIMED_OUT) {
        this._state = 'error';
        this._lastCode = 'timeout';
        this._lastError = `${this.server.label} did not respond within ${Math.round(this.connectTimeoutMs / 1000)} seconds while connecting.`;
        // The connect was raced, not cancelled: close the abandoned client best-effort.
        void client.close().catch(() => {});
        return;
      }
      this.tools = result.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
      this._state = 'ready';
      this._lastError = null;
      this._lastCode = null;
      client.onclose = () => {
        if (this.client !== client) return; // close() drops the client first, so this was not us
        this.client = null;
        this._dropped = true;
        this._state = 'error';
        this._lastError = `${this.server.label} stopped.`;
      };
    } catch (err) {
      this._lastCode = errorCode(err);
      if (isUnauthorizedError(err)) {
        // Expected: the person has not signed in (Settings → Connections), or the key was refused.
        this._state = 'needs-setup';
        this._lastError = errorMessage(err);
        return;
      }
      this._state = 'error';
      this._lastError = this.describeConnectFailure(err);
    } finally {
      clearTimeout(timer);
    }
  }

  listTools(): McpToolDef[] {
    return this.tools;
  }

  async callTool(name: string, args: unknown, signal: AbortSignal): Promise<ToolCallResult> {
    // Before sending, so a call is never run twice. Stop must not wait out a slow restart.
    let stopWaiting: (() => void) | undefined;
    await Promise.race([
      this.revive(),
      new Promise<void>((resolve) => {
        stopWaiting = resolve;
        signal.addEventListener('abort', stopWaiting, { once: true });
        if (signal.aborted) resolve();
      }),
    ]);
    signal.removeEventListener('abort', stopWaiting!);
    if (signal.aborted) return { text: `Call to "${name}" on ${this.server.label} was cancelled.`, isError: true };
    if (!this.client || this.state !== 'ready') {
      return { text: `${this.server.label} is not connected.`, isError: true };
    }
    const client = this.client;
    const label = this.server.label;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    };

    // Without `timeout` the SDK applies its own 60s; `signal` lets it send
    // notifications/cancelled and drop its handlers on abort.
    const callPromise = client
      .callTool(
        { name, arguments: args as Record<string, unknown> | undefined },
        undefined,
        { signal, timeout: this.callTimeoutMs }
      )
      .then((result): ToolCallResult => ({ text: flatten(result.content ?? []), isError: !!result.isError }))
      .catch((err): ToolCallResult => {
        // Rewrite the SDK's bare timeout to name the server and bound, detected by error
        // code. The SDK uses the same code for aborts, so check `signal.aborted`, or a
        // user's interrupt reads as a server hang.
        if (sdk && err instanceof sdk.McpError && err.code === sdk.ErrorCode.RequestTimeout && !signal.aborted) {
          return { text: `${label} did not respond within ${Math.round(this.callTimeoutMs / 1000)} seconds.`, isError: true };
        }
        return { text: errorMessage(err), isError: true };
      });

    // Backstop in case the SDK never rejects. Assumes `resetTimeoutOnProgress` and
    // `maxTotalTimeout` are never passed: either would make this fire spuriously.
    const timeoutPromise = new Promise<ToolCallResult>((resolve) => {
      timer = setTimeout(() => {
        resolve({ text: `${label} did not respond within ${Math.round(this.callTimeoutMs / 1000)} seconds.`, isError: true });
      }, this.callTimeoutMs + BACKSTOP_GRACE_MS);
    });

    // Abort resolves to an error result rather than throwing, like defineTool.
    const abortPromise = new Promise<ToolCallResult>((resolve) => {
      const resolveCancelled = () => resolve({ text: `Call to "${name}" on ${label} was cancelled.`, isError: true });
      if (signal.aborted) {
        resolveCancelled();
        return;
      }
      onAbort = resolveCancelled;
      signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      return await Promise.race([callPromise, timeoutPromise, abortPromise]);
    } finally {
      cleanup();
    }
  }

  /** Counts close() calls, so a connect() waiting on the SDK knows it was cancelled. */
  private closes = 0;

  async close(): Promise<void> {
    this.closes++;
    this._dropped = false;
    const client = this.client;
    this.client = null;
    this._state = 'idle';
    if (!client) return;
    try {
      await client.close();
    } catch {
      // Best-effort: nothing actionable for a connection being discarded.
    }
  }

  private buildTransport(): Transport {
    if (this.server.transport.type === 'stdio') {
      const transport = new sdk!.StdioClientTransport({
        command: this.server.transport.command,
        args: this.server.transport.args,
        env: this.server.env,
        cwd: this.server.transport.cwd,
        // stderr:'pipe' is LOAD-BEARING: the default 'inherit' sends a failing server's
        // only explanation to the app's own stderr, where no error message can quote it.
        stderr: 'pipe',
      });
      const stderrStream = transport.stderr;
      stderrStream?.on('data', (chunk: Buffer) => {
        this.stderrBuffer = (this.stderrBuffer + chunk.toString('utf8')).slice(-STDERR_BUFFER_LIMIT_CHARS);
      });
      return transport;
    }
    // Header secrets ride requestInit. authProvider is set only for a connection signed in on this device;
    // without one a sign-in service answers 401, which connect() maps to 'needs-setup'.
    return new sdk!.StreamableHTTPClientTransport(new URL(this.server.transport.url), {
      requestInit: { headers: this.server.headers },
      ...(this.authProvider ? { authProvider: this.authProvider } : {}),
    });
  }

  // For stdio, the child's stderr is the real cause: append it.
  private describeConnectFailure(err: unknown): string {
    const base = errorMessage(err);
    const stderr = this.stderrBuffer.trim();
    if (this.server.transport.type === 'stdio' && stderr.length > 0) {
      return `${base}\n${stderr}`;
    }
    return base;
  }
}

export interface McpConnectionDeps {
  clientFactory?: ClientFactory;
  callTimeoutMs?: number;
  connectTimeoutMs?: number;
  authProvider?: OAuthClientProvider;
}

export function createConnection(
  server: ResolvedMcpServer,
  deps?: McpConnectionDeps
): McpConnection {
  return new McpConnection(server, deps);
}

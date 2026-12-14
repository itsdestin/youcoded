// AgyHost: one Antigravity chat = one `agy acp` process, driven through AgyAcpClient and translated by AcpTranslator.
// Standalone by design (slice 2a-i): it knows nothing of IPC, the renderer or persistence; callers hand it callbacks.
// WHY a host class above the client: the client is a protocol pipe; the chat needs lifecycle (start/resume/restart),
// a send contract the renderer's "uncertain -> restore text, never resend" rule can use, and permission bookkeeping.
import { randomUUID } from 'node:crypto';
import { AgyAcpClient, type AgyAgentRequest, type AgyClientOptions, type AgyExit, type AgyNotification } from './acp-client';
import { AcpTranslator, permissionResult } from './acp-translator';
import { AcpRpcError, AgyProcessError, isRecord, type AcpPermissionOption, type AcpPermissionRequest, type AcpSessionNotification, type AcpSessionSetup } from './acp-types';
import type { TranscriptEvent } from '../../shared/types';

type Client = AgyAcpClient;
export type AgyHostState = 'starting' | 'idle' | 'running' | 'dead';

type SideUpdate = ReturnType<AcpTranslator['update']>['side'][number];
/** A permission side update, as the card needs it (the translator's own ask shape). */
export type AgyPermissionAsk = Extract<SideUpdate, { kind: 'permission' }>['ask'];
/** Every non-permission side update (title, usage, commands, mode, plan, abnormal-stop, unknown). */
export type AgySideUpdate = Exclude<SideUpdate, { kind: 'permission' }>;

export interface AgyHostOptions {
  /** The YouCoded session id every emitted TranscriptEvent carries. */
  sessionId: string;
  cwd: string;
  modelId?: string;
  /** Path to `agy`; resolved by the caller. Default: the client's own default (`agy` through the app's PATH lookup). */
  agyPath?: string;
  resolveCommand?: (command: string) => string;
  /** Extra client options (arguments, env, timeouts) — used by tests to run the fake. */
  clientOptions?: Partial<AgyClientOptions>;
  /** Injectable so tests can count or fail spawns. Default: `new AgyAcpClient(options)`. */
  clientFactory?: (options: AgyClientOptions) => Client;
  onTranscriptEvent: (event: TranscriptEvent) => void;
  onSideUpdate?: (update: AgySideUpdate) => void;
  onPermissionRequest?: (ask: AgyPermissionAsk) => void;
  onStateChange?: (state: AgyHostState) => void;
}

/**
 * What `send` tells the renderer's send path (it keeps its "uncertain -> restore the text, never resend" rule):
 *  - delivered: agy accepted the prompt (a streamed update or the prompt's own answer arrived). `steered` = it went in
 *    while a turn was running, so agy folds it in at the next step instead of starting a new turn.
 *  - uncertain: the prompt was written but the process died or the pipe broke before any proof. It may or may not
 *    have been seen; the caller must not resend it on its own.
 *  - not-sent: nothing was written, or agy answered with an error. Safe to offer the text back / retry.
 */
export type AgySendResult =
  | { status: 'delivered'; steered: boolean }
  | { status: 'uncertain'; reason: string }
  | { status: 'not-sent'; reason: string };

interface PendingSend { text: string; steer: boolean; settle: (result: AgySendResult) => void; done: boolean }

export class AgyHost {
  private inFlight = 0;
  private readonly asks = new Map<string, { options: AcpPermissionOption[]; resolve: (result: unknown) => void }>();
  private readonly awaiting = new Set<PendingSend>();
  private state: AgyHostState = 'starting';
  private client: Client | null = null;
  private translator: AcpTranslator;
  private acpSessionId: string | null = null;
  private destroyed = false;

  constructor(private readonly options: AgyHostOptions) {
    this.translator = this.newTranslator();
  }

  get currentState(): AgyHostState { return this.state; }
  /** agy's own id for the conversation, for the caller to persist and later pass to `resume`. */
  get agySessionId(): string | null { return this.acpSessionId; }

  private newTranslator(): AcpTranslator {
    return new AcpTranslator({ sessionId: this.options.sessionId, ...(this.options.modelId ? { model: this.options.modelId } : {}) });
  }

  private setState(next: AgyHostState): void {
    if (this.state === next) return;
    this.state = next;
    this.options.onStateChange?.(next);
  }

  /** Spawn agy, initialize, create a session and set the model. Throws what agy or the spawn said (never guesses a cause). */
  async start(): Promise<AcpSessionSetup> {
    this.setState('starting');
    const client = await this.connect();
    try {
      const setup = await client.newSession(this.options.cwd, this.options.modelId);
      this.acpSessionId = setup.sessionId;
      this.setState('idle');
      return setup;
    } catch (error) {
      await this.discard(client);
      throw error;
    }
  }

  /** Spawn a client, wire it, run `initialize`. The client is `this.client` only once the handshake worked. */
  private async connect(): Promise<Client> {
    if (this.destroyed) throw new AgyProcessError('This Antigravity chat was closed.', 'not-running');
    const clientOptions: AgyClientOptions = {
      cwd: this.options.cwd, binaryPath: this.options.agyPath, resolveCommand: this.options.resolveCommand, ...this.options.clientOptions,
    };
    const client = this.options.clientFactory ? this.options.clientFactory(clientOptions) : new AgyAcpClient(clientOptions);
    // WHY identity checks in every handler: after a crash the host holds a NEW client; a late event from the old one must not touch it.
    client.on('notification', (n: AgyNotification) => { if (client === this.client) this.onNotification(n); });
    client.on('exit', (info: AgyExit) => this.onExit(client, info));
    client.setRequestHandler((request) => this.onAgentRequest(client, request));
    this.client = client;
    try {
      await client.initialize();
    } catch (error) {
      await this.discard(client);
      throw error;
    }
    return client;
  }

  /** Close a client we are giving up on (idempotent; never throws). */
  private async discard(client: Client): Promise<void> {
    if (this.client === client) this.client = null;
    client.setRequestHandler(null);
    await client.close().catch(() => { /* benign: it is going away either way */ });
  }

  /**
   * Send a user message. Idle: a new turn. Running: a mid-turn steer (a second `session/prompt`; ACP folds it in at the
   * next step, and only the LAST outstanding prompt ends the turn - see AcpTranslator.endPrompt). Resolves once delivery
   * is known, NOT when the turn ends; the turn's events stream through the callbacks.
   */
  send(text: string): Promise<AgySendResult> {
    const client = this.client;
    if (this.destroyed || !client || !client.running || !this.acpSessionId || this.state === 'dead' || this.state === 'starting') {
      return Promise.resolve({ status: 'not-sent', reason: 'Antigravity is not running for this chat.' });
    }
    const sessionId = this.acpSessionId;
    const steer = this.inFlight > 0;
    return new Promise<AgySendResult>((resolve) => {
      const pending: PendingSend = { text, steer, done: false, settle: () => undefined };
      pending.settle = (result) => { if (pending.done) return; pending.done = true; this.awaiting.delete(pending); resolve(result); };
      this.awaiting.add(pending);
      this.inFlight += 1;
      this.translator.beginPrompt();
      this.setState('running');
      client.prompt(sessionId, [{ type: 'text', text }]).then(
        (result) => {
          // WHY the answer proves delivery: for a steer it is the only proof (the running turn keeps streaming regardless).
          this.markDelivered(pending);
          this.turnEnded(client, () => this.translator.endPrompt(result));
        },
        (error: unknown) => {
          if (client !== this.client) { pending.settle({ status: 'uncertain', reason: 'Antigravity stopped before it confirmed the message.' }); return; }
          if (error instanceof AgyProcessError) pending.settle({ status: 'uncertain', reason: 'Antigravity stopped before it confirmed the message.' });
          else pending.settle({ status: 'not-sent', reason: error instanceof Error ? error.message : String(error) });
          this.turnEnded(client, () => this.translator.promptFailed(error));
        },
      );
    });
  }

  /** Delivered: emit the user's own line first (so it sorts before any reply), then settle the send. */
  private markDelivered(pending: PendingSend): void {
    if (pending.done) return;
    this.options.onTranscriptEvent(this.userMessage(pending.text));
    pending.settle({ status: 'delivered', steered: pending.steer });
  }

  private userMessage(text: string): TranscriptEvent {
    return { type: 'user-message', sessionId: this.options.sessionId, uuid: randomUUID(), timestamp: Date.now(), data: { text } } as TranscriptEvent;
  }

  private turnEnded(client: Client, translate: () => ReturnType<AcpTranslator['update']>): void {
    if (client !== this.client) return; // a dead process's late answer: processExited already reported it
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.emit(translate());
    if (this.inFlight === 0 && this.state === 'running') this.setState('idle');
  }

  /** Ask agy to stop the turn. The pending prompt then answers `cancelled`, which the translator turns into a user-interrupt. */
  stop(): boolean {
    const client = this.client;
    if (!client || !this.acpSessionId || this.state !== 'running') return false;
    return client.cancel(this.acpSessionId);
  }

  private onNotification(n: AgyNotification): void {
    if (n.method !== 'session/update' || !isRecord(n.params)) return;
    // A streamed update proves a FIRST prompt (not a steer) was accepted.
    for (const pending of [...this.awaiting]) if (!pending.steer) this.markDelivered(pending);
    this.emit(this.translator.update(n.params as unknown as AcpSessionNotification));
  }

  private emit(translation: ReturnType<AcpTranslator['update']>): void {
    for (const event of translation.events) this.options.onTranscriptEvent(event);
    for (const side of translation.side) {
      if (side.kind === 'permission') this.options.onPermissionRequest?.(side.ask);
      else this.options.onSideUpdate?.(side);
    }
  }

  // Filled in by the next steps.
  private onExit(client: Client, info: AgyExit): void { void client; void info; }
  /**
   * agy's own requests. A permission ask becomes a card (onPermissionRequest) and waits for `respondPermission`; the
   * client sends our return value back as the JSON-RPC result. Anything else is refused (-32601): the client declared no fs/terminal.
   */
  private onAgentRequest(client: Client, request: AgyAgentRequest): Promise<unknown> {
    if (request.method !== 'session/request_permission' || !isRecord(request.params) || !isRecord(request.params.toolCall)) {
      return Promise.reject(new AcpRpcError(-32601, `Method not found: ${request.method}`));
    }
    if (client !== this.client || this.destroyed) return Promise.resolve(permissionResult([], 'cancel'));
    const params = request.params as unknown as AcpPermissionRequest;
    const translation = this.translator.permissionRequest(request.id, params);
    return new Promise<unknown>((resolve) => {
      const ask = translation.side.find((u) => u.kind === 'permission');
      if (!ask || ask.kind !== 'permission') { resolve(permissionResult([], 'cancel')); return; }
      // WHY register before emitting: a callback may answer synchronously.
      this.asks.set(ask.ask.requestId, { options: params.options ?? [], resolve });
      this.emit(translation);
    });
  }

  /**
   * Answer a permission card. `optionId` must be one of the options agy offered; anything else (including an unknown id)
   * is answered `cancelled`, the one reply that is always valid and allows nothing. Returns false for an unknown/answered ask.
   */
  respondPermission(requestId: string, optionId: string | 'cancelled'): boolean {
    const ask = this.asks.get(requestId);
    if (!ask) return false;
    this.asks.delete(requestId);
    const offered = ask.options.some((o) => o.optionId === optionId);
    ask.resolve(offered ? { outcome: { outcome: 'selected', optionId } } : permissionResult(ask.options, 'cancel'));
    return true;
  }

  /** Answer every open ask `cancelled` (destroy, crash): agy must never be left waiting on a card nobody can press. */
  private cancelAsks(): void {
    for (const [id, ask] of [...this.asks]) { this.asks.delete(id); ask.resolve(permissionResult(ask.options, 'cancel')); }
  }
}

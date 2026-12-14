// AgyHost: one Antigravity chat = one `agy acp` process, driven through AgyAcpClient and translated by AcpTranslator.
// Standalone by design (slice 2a-i): it knows nothing of IPC, the renderer or persistence; callers hand it callbacks.
// WHY a host class above the client: the client is a protocol pipe; the chat needs lifecycle (start/resume/restart),
// a send contract the renderer's "uncertain -> restore text, never resend" rule can use, and permission bookkeeping.
import { AgyAcpClient, type AgyAgentRequest, type AgyClientOptions, type AgyExit, type AgyNotification } from './acp-client';
import { AcpTranslator, permissionResult } from './acp-translator';
import { AcpRpcError, AgyProcessError, isRecord, type AcpPermissionRequest, type AcpSessionNotification, type AcpSessionSetup } from './acp-types';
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

export class AgyHost {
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

  private onNotification(n: AgyNotification): void {
    if (n.method !== 'session/update' || !isRecord(n.params)) return;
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
  private async onAgentRequest(client: Client, request: AgyAgentRequest): Promise<unknown> {
    void client; void request; void AcpRpcError; void permissionResult; void ({} as AcpPermissionRequest);
    return null;
  }
}

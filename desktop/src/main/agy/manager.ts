// AgyManager: the main process's one owner of every live Antigravity (`agy`) chat. It holds a Map<sessionId, AgyHost>,
// resolves the `agy` program once, and turns each host's callbacks into the publishes the rest of the app already
// understands (transcript events, hook events for permission cards, side updates). Nothing here touches IPC, Electron
// or the PTY worker: the publishers are injected, so the whole thing is unit-testable against the fake agy.
// WHY a manager above AgyHost (slice 2a-ii): the host is one chat; the app needs "create / send / stop / destroy by
// session id" and "destroy everything at quit", exactly what NativeSessionHost is for the native provider.
import fs from 'node:fs';
import path from 'node:path';
import { resolveCommand as resolveOnPath } from '../prerequisite-installer';
import { AgyHost, type AgyHostOptions, type AgyHostState, type AgySendResult, type AgySideUpdate } from './host';
import { AcpRpcError, AgyProcessError } from './acp-types';
import { AgyPermissions, type AgyPermissionDeps } from './permissions';
import type { HookEvent, TranscriptEvent } from '../../shared/types';

/**
 * Why a chat could not start. `auth-required` ONLY when agy's own ACP answer said so (JSON-RPC -32000); a spawn or
 * handshake failure is `start-failed` with agy's own words, never a guessed cause. `not-installed` = no `agy` on this
 * computer's PATH (found before anything is spawned).
 */
export type AgyCreateErrorCode = 'not-installed' | 'auth-required' | 'start-failed';
export class AgyCreateError extends Error {
  constructor(readonly code: AgyCreateErrorCode, message: string, readonly detail = '') {
    super(message);
    this.name = 'AgyCreateError';
  }
}

/** Where the manager's output goes. Every one is injected (the app wires them to the existing channels). */
export interface AgyPublishers {
  transcript(sessionId: string, event: TranscriptEvent): void;
  /** A hook-shaped event: PermissionRequest / PermissionResolved / PermissionExpired (the shape native publishes). */
  hook(event: HookEvent): void;
  side(sessionId: string, update: AgySideUpdate): void;
  state?(sessionId: string, state: AgyHostState): void;
}

export interface AgyManagerDeps {
  /** Optional at construction: createRuntime builds the manager before the door that owns the real publishers exists; `bindPublishers` fills them in. */
  publish?: AgyPublishers;
  /** Default: the app's PATH lookup (`prerequisite-installer.resolveCommand`). Returns the bare name when not found. */
  resolveCommand?: (command: string) => string;
  /** Saved "Always allow" rules (the app wires its PermissionStore). Absent = no remembered rules: every ask is a card. */
  rules?: Pick<AgyPermissionDeps, 'rulesFor' | 'remember'>;
  /** Overrides AGY_REMEMBERED_ALLOW_ENABLED (tests). */
  rememberedAllowEnabled?: () => boolean;
  log?: AgyPermissionDeps['log'];
  /** Extra host options per chat — tests use it to run the fake agy. Never set in the app. */
  hostOptions?: (sessionId: string) => Partial<AgyHostOptions>;
}

export interface AgyCreateOptions { cwd: string; modelId?: string }

export class AgyManager {
  private readonly hosts = new Map<string, AgyHost>();
  private readonly cwds = new Map<string, string>();
  private readonly permissions: AgyPermissions;
  private agyPath: Promise<string> | null = null;
  // WHY a swappable sink: output before the door binds is dropped, never thrown (a chat cannot exist before create() is called by that door).
  private publish: AgyPublishers;

  constructor(private readonly deps: AgyManagerDeps) {
    this.publish = deps.publish ?? { transcript: () => undefined, hook: () => undefined, side: () => undefined };
    this.permissions = new AgyPermissions({
      answer: (sessionId, requestId, answer) => this.hosts.get(sessionId)?.respondPermission(requestId, answer === 'cancelled' ? 'cancelled' : answer.optionId) ?? false,
      hook: (event) => this.publish.hook(event),
      cwdOf: (sessionId) => this.cwds.get(sessionId),
      rulesFor: deps.rules?.rulesFor ?? (async () => []),
      remember: deps.rules?.remember ?? (async () => undefined),
      ...(deps.rememberedAllowEnabled ? { enabled: deps.rememberedAllowEnabled } : {}),
      ...(deps.log ? { log: deps.log } : {}),
    });
  }

  /** The door (ipc-handlers) hands over the real publishers once it has them. */
  bindPublishers(publish: AgyPublishers): void { this.publish = publish; }

  /** True while this session id is an Antigravity chat the manager owns (an in-memory check, safe per event). */
  has(sessionId: string): boolean { return this.hosts.has(sessionId); }

  /**
   * Find `agy` ONCE (a failed lookup is not cached, so installing it later works without a restart).
   * WHY an absolute path handed to every host: the client then never repeats the PATH search per chat.
   */
  private resolveAgy(): Promise<string> {
    this.agyPath ??= (async () => {
      const found = (this.deps.resolveCommand ?? resolveOnPath)('agy');
      // resolveCommand answers the bare name when nothing was found.
      if (!path.isAbsolute(found)) throw new AgyCreateError('not-installed', 'Antigravity (agy) is not installed on this computer.');
      try { await fs.promises.access(found, fs.constants.X_OK); }
      catch { throw new AgyCreateError('not-installed', 'Antigravity (agy) was found but cannot be run.', found); }
      return found;
    })().catch((error) => { this.agyPath = null; throw error; });
    return this.agyPath;
  }

  /** Start a chat. Throws AgyCreateError; on any failure nothing is left registered or running. */
  async create(sessionId: string, opts: AgyCreateOptions): Promise<{ agySessionId: string | null }> {
    if (this.hosts.has(sessionId)) throw new AgyCreateError('start-failed', 'This Antigravity chat is already open.');
    const agyPath = await this.resolveAgy();
    const host = new AgyHost({
      sessionId, cwd: opts.cwd, agyPath, ...(opts.modelId ? { modelId: opts.modelId } : {}),
      onTranscriptEvent: (event) => this.publish.transcript(sessionId, event),
      onSideUpdate: (update) => this.publish.side(sessionId, update),
      onStateChange: (state) => {
        // WHY: a dead process already answered its open asks `cancelled`; the cards must clear too.
        if (state === 'dead') this.permissions.cancelSession(sessionId);
        this.publish.state?.(sessionId, state);
      },
      onPermissionRequest: (ask) => { void this.permissions.onAsk(sessionId, ask); },
      ...this.deps.hostOptions?.(sessionId),
    });
    // WHY registered before start(): destroy()/destroyAll() during the (slow) handshake must find and close it.
    this.hosts.set(sessionId, host);
    this.cwds.set(sessionId, opts.cwd);
    try {
      await host.start();
    } catch (error) {
      this.hosts.delete(sessionId);
      this.cwds.delete(sessionId);
      await host.destroy();
      throw this.createError(error);
    }
    if (this.hosts.get(sessionId) !== host) throw new AgyCreateError('start-failed', 'This Antigravity chat was closed while it was starting.');
    return { agySessionId: host.agySessionId };
  }

  /** Name the failure from what agy or the spawn actually said. Only a -32000 answer is "signed out". */
  private createError(error: unknown): AgyCreateError {
    if (error instanceof AgyCreateError) return error;
    if (error instanceof AcpRpcError && error.code === -32000) {
      return new AgyCreateError('auth-required', 'Antigravity says you need to sign in.', error.message);
    }
    const detail = error instanceof AgyProcessError ? error.stderrTail : '';
    return new AgyCreateError('start-failed', error instanceof Error ? error.message : String(error), detail);
  }

  /** agy's own id for this chat (the stable conversation id 2a-iii will persist), or null when unknown. */
  agySessionId(sessionId: string): string | null { return this.hosts.get(sessionId)?.agySessionId ?? null; }

  /** Send one user message. Never throws; an unknown chat answers `not-sent`. */
  async send(sessionId: string, text: string): Promise<AgySendResult> {
    const host = this.hosts.get(sessionId);
    if (!host) return { status: 'not-sent', reason: 'This Antigravity chat is not running.' };
    return host.send(text);
  }

  /** permission:respond for an Antigravity card. False when the id is not an open Antigravity ask (the caller tries the next router). */
  respondPermission(requestId: string, decision: Record<string, unknown>): boolean { return this.permissions.respond(requestId, decision); }

  /** Cards still waiting for this chat (a screen that opens later). */
  pendingPermissionEvents(sessionId: string): HookEvent[] { return this.permissions.pendingEventsFor(sessionId); }

  /** Ask agy to stop the running turn (ACP cancel). False when nothing was running. */
  stop(sessionId: string): boolean { return this.hosts.get(sessionId)?.stop() ?? false; }

  /** Close one chat and its process. Idempotent. */
  async destroy(sessionId: string): Promise<void> {
    const host = this.hosts.get(sessionId);
    if (!host) return;
    this.hosts.delete(sessionId);
    this.cwds.delete(sessionId);
    // WHY host first: its destroy answers agy's open asks `cancelled` (and writes those answers) before closing the pipe;
    // the cards are then expired for the renderer (the dead-state hook already did it; this is the idempotent backstop).
    await host.destroy();
    this.permissions.cancelSession(sessionId);
  }

  /** App quit: close every chat. One failure never skips the rest. */
  async destroyAll(): Promise<void> {
    const ids = [...this.hosts.keys()];
    await Promise.all(ids.map((id) => this.destroy(id).catch(() => { /* benign: the host's own destroy swallows its close errors */ })));
  }
}

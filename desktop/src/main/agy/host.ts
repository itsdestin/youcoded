// One Antigravity chat = one `agy acp` process: lifecycle, send contract and permission bookkeeping over AgyAcpClient and
// AcpTranslator. Knows nothing of IPC, the renderer or persistence; callers hand it callbacks.
import { randomUUID } from 'node:crypto';
import { AgyAcpClient, type AgyAgentRequest, type AgyClientOptions, type AgyExit, type AgyNotification } from './acp-client';
import { AcpTranslator } from './acp-translator';
import { mcpCallOf, withShownServerName, type AgyChatTools, type McpCall } from './mcp-calls';
import { configState, parseConfigOptions, type ConfigView } from './config-options';
import { AcpRpcError, AgyProcessError, agentWords, isRecord, isServerRefusal, isSignedOut, type AcpContentBlock, type AcpPermissionOption, type AcpPermissionRequest, type AcpSessionNotification, type AcpSessionSetup, type AcpToolCallFields } from './acp-types';
import { parseQuestionForm, skippedQuestions, QUESTION_CLOSED, QUESTION_UNSUPPORTED, type AgyQuestionAnswer, type AgyQuestionAsk } from './questions';
import { later } from './helpers';
import { ownFilesOf } from './own-files';
import { AgySubagents, type AgyAskOwner } from './subagents';
import type { AgyReport, AgyReportLine } from './report-channel';
import type { AgySideUpdate } from '../../shared/agy-side-update';
import type { TranscriptEvent } from '../../shared/types';
import { AGY_NO_ANSWER, AGY_SAID_NO } from '../../shared/agy-subagent-words';

type Client = AgyAcpClient;
/** The one answer to a permission ask that is always valid and allows nothing. */
const ASK_CANCELLED = { outcome: { outcome: 'cancelled' } };
/** agy reports no compaction progress and sets no limit of its own. */
export const COMPACT_LIMIT_MS = 10 * 60_000;
/** After asking agy to cancel, how long before its process is replaced. */
export const CANCEL_WAIT_MS = 10_000;
/** No cause given: agy said nothing. */
const COMPACT_UNFINISHED = 'Summarizing did not finish.';
export type AgyHostState = 'starting' | 'idle' | 'running' | 'dead';

/** `mcpCall` has the server's REAL name (what is judged); `specialist` is set for a sub-agent's ask. */
export type AgyPermissionAsk = Extract<ReturnType<AcpTranslator['update']>['side'][number], { kind: 'permission' }>['ask'] & { mcpCall?: McpCall; specialist?: AgyAskOwner };
export type AgyChatUpdate = AgySideUpdate | { kind: 'title'; title: string };

export interface AgyHostOptions {
  sessionId: string;
  cwd: string;
  /** Absent = agy's default. */
  modelId?: string;
  /** Applied after the family; absent = agy keeps its own. */
  effort?: string;
  /** False = nothing said since start or Clear, so nothing to compact. Absent = assume something. */
  hadMessages?: boolean;
  /** Given to agy on every start, resume and load. */
  tools?: AgyChatTools;
  /** Applied on every start and resume: agy always reopens in Default. */
  modeId?: string;
  /** Not called while a chat is opening. */
  onModeChange?: (modeId: string) => void;
  /** Asked each time a process starts. */
  agyPath?: string | (() => Promise<string>);
  resolveCommand?: (command: string) => string;
  clientOptions?: Partial<AgyClientOptions>;
  clientFactory?: (options: AgyClientOptions) => Client;
  onTranscriptEvent: (event: TranscriptEvent) => void;
  onSideUpdate?: (update: AgyChatUpdate) => void;
  onPermissionRequest?: (ask: AgyPermissionAsk) => void;
  /** agy gave up on this ask (already answered): its card must close. */
  onAskExpired?: (requestId: string) => void;
  onQuestion?: (ask: AgyQuestionAsk) => void;
  onStateChange?: (state: AgyHostState) => void;
  /** agy's answer to every start/resume (it names the models). A throwing callback is ignored. */
  onSetup?: (setup: AcpSessionSetup, via: 'new' | 'resume') => void;
  /** agy refused an already-shown line: the caller removes it by uuid. */
  onUndelivered?: (info: { uuid: string; text: string }) => void;
  /** A turn errored (not a crash or sign-out); the manager checks for a plan limit. */
  onTurnFailed?: () => void;
  /** agy answered -32000 (authentication required). */
  onSignedOut?: () => void;
  later?: (fn: () => void, ms: number) => () => void;
  /** A successful compaction ends with its `compact-summary` event instead. */
  onCompaction?: (phase: AgyCompactionPhase) => void;
  /** Builds the seed for a NEW conversation when agy lost this one after a crash. Absent: the send answers not-sent + needsReseed,
   *  so context is never lost silently. */
  reseed?: () => Promise<{ text: string; included: number; omitted: number } | null>;
  onContextRestored?: (info: { included: number; omitted: number }) => void;
  /** Something agy sent that this build does not understand. Type and tool name only, never content. */
  onDrift?: (what: string, data: { type: string; tool?: string }) => void;
  /** One private line for the reporter plugin per process. Null = no reports. */
  openReports?: (onReport: (report: AgyReport) => void) => Promise<AgyReportLine | null>;
}

/**
 * For the renderer's "uncertain -> restore the text, never resend" rule:
 *  - delivered: agy accepted it; `steered` = folded into the running turn.
 *  - uncertain: written, but the process died before any proof.
 *  - not-sent: nothing written, or agy answered with an error.
 */
export type AgySendResult =
  | { status: 'delivered'; steered: boolean }
  | { status: 'uncertain'; reason: string }
  | { status: 'not-sent'; reason: string; needsReseed?: true; compacting?: true; /** agy turned this message down. */ refused?: true; /** It did so because nobody is signed in. */ signedOut?: true; /** A card in this chat waits for the person, and agy takes no message until it is answered. */ cardWaiting?: true };

export type AgyCompactionPhase = { phase: 'start'; id: string; startedAt: number } | { phase: 'end'; id: string; outcome: 'cancelled' | 'failed' };
/** Same reason words as the built-in assistant, so the screen says the same. */
export type AgyControlResult = { ok: true } | { ok: false; reason: 'not-live' | 'turn-in-flight' | 'nothing-to-compact' | 'interrupted' | 'error'; detail?: string };

interface PendingSend { text: string; uuid: string; steer: boolean; settle: (result: AgySendResult) => void; done: boolean }

/** `needsReseed` = agy lost the conversation; start() a new one and resend the history. */
export type AgyResumeResult = { ok: true; via: 'resume' | 'load' } | { ok: false; needsReseed: true; reason: string };

/** A request still waiting for the person; each kind has its own "nobody answered" reply (cancelAsks). */
type OpenAsk = { resolve: (result: unknown) => void } & ({ kind: 'permission'; options: AcpPermissionOption[]; toolUseId: string } | { kind: 'question'; toolUseId: string });

/** agy's message id of a main-reply text/thinking event, else null. */
function arrivingStepOf(event: TranscriptEvent): string | null {
  if (event.type !== 'assistant-text' && event.type !== 'assistant-thinking') return null;
  const data = event.data as { partId?: unknown; parentAgentToolUseId?: unknown };
  if (typeof data.partId !== 'string' || !data.partId || data.parentAgentToolUseId) return null;
  return data.partId.replace(/^thought:/, '');
}

/** agy applies these only from the next message when chosen mid-reply (setMode). */
const MODES_FROM_NEXT_MESSAGE = new Set(['auto']);

export class AgyHost {
  private inFlight = 0;
  private acts = 0;
  /** `sent` = /compact reached agy (before that Stop ends it via `halt`); `spoke` = agy put something on screen. */
  private compacting: { id: string; spoke: boolean; sent: boolean; stopped: boolean; halt: (why: 'stopped' | 'limit') => void } | null = null;
  private clearing: Promise<AgyControlResult> | null = null;
  /** Set while cancelling; anything sent meanwhile comes after. */
  private stopping: Promise<void> | null = null;
  private turnOver: (() => void) | null = null;
  /** A /compact in an empty conversation is answered as a question, so it is never sent. */
  private hasContent = false;
  private replaying = false;
  private hadAsks = false;
  // agy lost the conversation: until start() succeeds every restart must carry the saved copy, or an empty one replaces it.
  private needsSeed = false;
  // A process keeps the sign-in it started with: after a sign-in change the next message needs a new one.
  private stale = false;
  private reviving: Promise<{ ok: true } | { ok: false; reason: string; needsReseed?: true; refused?: AcpRpcError; folderMissing?: true }> | null = null;
  private destroying: Promise<void> | null = null;
  private readonly asks = new Map<string, OpenAsk>();
  /** Steps the person said No to here, until their result arrives (inPlainWords). */
  private readonly saidNo = new Set<string>();
  private readonly awaiting = new Set<PendingSend>();
  private readonly driftSeen = new Set<string>();
  private state: AgyHostState = 'starting';
  private client: Client | null = null;
  private translator: AcpTranslator;
  private acpSessionId: string | null = null;
  private destroyed = false;
  /** agy's latest model/thought_level options (from setup, every set answer and every config_option_update). */
  private config: ConfigView | null = null;
  /** One per chat, not per process: a resumed agy can still name an old sub-agent. */
  private subagents: AgySubagents;
  private reports: AgyReportLine | null = null;
  /** Mid-turn messages waiting for the arriving reply to end: agy's record puts them after it, so live matches the saved chat. */
  private heldSteers: Array<TranscriptEvent & { uuid: string }> = [];
  /** The step of the reply text or thinking now arriving (its message id); null once anything else was passed on. */
  private arrivingStep: string | null = null;
  /** A mode chosen mid-reply that applies from the next message. */
  private modeLater: string | null = null;
  /** agy's own version, as its last `initialize` answer gave it. */
  private version: string | undefined;

  constructor(private readonly options: AgyHostOptions) {
    this.translator = this.newTranslator();
    this.subagents = this.newSubagents();
  }

  get currentState(): AgyHostState { return this.state; }
  /** The version agy reported when this chat's process started; undefined when it named none. */
  get agentVersion(): string | undefined { return this.version; }
  /** agy's conversation id, persisted for `resume`. */
  get agySessionId(): string | null { return this.acpSessionId; }
  /** Plan limits are grouped by this name. */
  get modelName(): string | undefined { return this.config ? configState(this.config).family.name : undefined; }
  /** A resume saves a family chosen for later only once agy has taken it. */
  get familyId(): string | undefined { return this.config?.model; }
  get levelId(): string | undefined { return this.config?.level; }
  /** Count of messages, Compacts and Clears, so a late answer can tell the person moved on. */
  get actCount(): number { return this.acts; }
  /** The process holds an outdated sign-in: what it says proves nothing about the current one. */
  get outdated(): boolean { return this.stale; }

  /** Antigravity's data folder is in the home its process gets: the app's own, unless the options name another. */
  private ownFile(): (file: string) => boolean { return ownFilesOf(this.options.cwd, this.options.clientOptions?.env?.HOME); }

  private newTranslator(): AcpTranslator {
    return new AcpTranslator({ sessionId: this.options.sessionId, ownFile: this.ownFile(), ...(this.options.modelId ? { model: this.options.modelId } : {}) });
  }

  private newSubagents(): AgySubagents {
    return new AgySubagents(this.options.sessionId, (event) => this.options.onTranscriptEvent(event), (call) => withShownServerName(call, this.options.tools), this.ownFile());
  }

  private setState(next: AgyHostState): void {
    if (this.state === next) return;
    this.state = next;
    if (next !== 'running') this.turnOver?.();
    if (next !== 'running' && this.modeLater !== null) { this.modeLater = null; this.options.onSideUpdate?.({ kind: 'mode-later', mode: null }); }
    this.options.onStateChange?.(next);
  }

  /** Throws agy's or the spawn's words. */
  async start(seedContext?: string): Promise<AcpSessionSetup> {
    this.setState('starting');
    const client = await this.connect().catch((error) => { this.setState('dead'); throw error; });
    try {
      const setup = await client.newSession(this.options.cwd, [this.options.tools?.instructions, seedContext].filter(Boolean).join('\n\n') || undefined, this.options.tools?.servers);
      try {
        this.noteConfig(setup.configOptions);
        await this.applyChoice(client, setup.sessionId);
        await this.restoreMode(client, setup.sessionId);
      } catch (error) {
        // The caller never gets `setup`, so close here or agy keeps an orphan.
        await client.closeSession(setup.sessionId).catch(() => { /* benign: the choice's own error below is what the caller needs */ });
        throw error;
      }
      this.acpSessionId = setup.sessionId;
      this.needsSeed = false;
      this.hasContent = !!seedContext;
      this.reportSetup(setup, 'new');
      this.setState('idle');
      return setup;
    } catch (error) {
      await this.discard(client);
      this.setState('dead');
      throw error;
    }
  }

  private reportSetup(setup: AcpSessionSetup | null | undefined, via: 'new' | 'resume'): void {
    try { if (setup) this.options.onSetup?.(setup, via); } catch { /* benign: observing agy's answer must never break the chat */ }
  }

  /** Spawn, wire and `initialize`; closes the client if the handshake fails. */
  private async connect(): Promise<Client> {
    if (this.destroyed) throw new AgyProcessError('This Antigravity chat was closed.', 'not-running');
    if (this.client) await this.discard(this.client); // a second start/resume replaces, never leaks, the first process
    await this.options.tools?.ensure?.().catch(() => { /* benign: agy then starts without these tools, which it reports itself */ });
    // destroy() can run during the waits above; spawning now would leak.
    if (this.destroyed) throw new AgyProcessError('This Antigravity chat was closed.', 'not-running');
    // An `agy` run from a command in this chat inherits the line: check the conversation. A failure here must not stop the chat.
    const reports = await this.options.openReports?.((r) => { if (this.reports === reports && r.root === this.acpSessionId) this.subagents.report(r); }).catch(() => null /* benign: the chat runs without the extra reports */) ?? null;
    if (this.destroyed) { reports?.close(); throw new AgyProcessError('This Antigravity chat was closed.', 'not-running'); }
    this.reports = reports;
    const { agyPath } = this.options;
    const clientOptions: AgyClientOptions = {
      cwd: this.options.cwd, binaryPath: typeof agyPath === 'function' ? await agyPath() : agyPath, resolveCommand: this.options.resolveCommand, ...this.options.clientOptions,
      ...(reports ? { env: { ...this.options.clientOptions?.env, ...reports.env } } : {}),
    };
    const client = this.options.clientFactory ? this.options.clientFactory(clientOptions) : new AgyAcpClient(clientOptions);
    // Identity checks: a late event from an old client must not touch the new one.
    client.on('notification', (n: AgyNotification) => { if (client === this.client) this.onNotification(n); });
    client.on('exit', (info: AgyExit) => this.onExit(client, info));
    client.on('protocol-error', (error: Error) => this.drift('unreadable message', error.message)); // the client's own fixed words, no content
    client.setRequestHandler((request) => this.onAgentRequest(client, request));
    // Per process (see processExited).
    this.translator = this.newTranslator();
    this.inFlight = 0;
    this.client = client;
    this.stale = false; // a new process reads the sign-in as it is now
    try {
      // "What the assistant was given" names the version.
      const init = await client.initialize();
      if (typeof init?.agentInfo?.version === 'string' && init.agentInfo.version) this.version = init.agentInfo.version;
    } catch (error) {
      await this.discard(client);
      throw error;
    }
    return client;
  }

  /** `session/resume`, else `session/load` (replay swallowed), else `needsReseed`. A process that cannot start or dies throws. */
  async resume(acpSessionId: string): Promise<AgyResumeResult> {
    this.setState('starting');
    const client = await this.connect().catch((error) => { this.setState('dead'); throw error; });
    let via: 'resume' | 'load' = 'resume';
    let attached: AcpSessionSetup | undefined;
    try {
      try {
        attached = await client.resume(acpSessionId, this.options.cwd, this.options.tools?.servers);
      } catch (first) {
        if (first instanceof AgyProcessError || isServerRefusal(first)) throw first;
        via = 'load';
        this.replaying = true;
        try { attached = await client.load(acpSessionId, this.options.cwd, this.options.tools?.servers); } finally { this.replaying = false; }
      }
    } catch (error) {
      // A refusal is rethrown: the conversation may well exist, and a new one would hide the cause.
      if (error instanceof AgyProcessError || isServerRefusal(error)) { await this.discard(client); this.setState('dead'); throw error; }
      await this.discard(client);
      this.acpSessionId = null;
      this.needsSeed = true;
      this.setState('dead');
      return { ok: false, needsReseed: true, reason: agentWords(error) };
    }
    this.acpSessionId = acpSessionId;
    this.hasContent ||= this.options.hadMessages !== false;
    this.noteConfig(attached?.configOptions);
    this.reportSetup(attached, 'resume');
    // A resumed session keeps agy's last choice; the person's wins, and a failure is reported.
    await this.applyChoice(client, acpSessionId).catch((error) => {
      this.emit(this.translator.modelRefused(agentWords(error)));
      // Adopt what agy reports, so a restart does not resend the refused family and turns record the real one.
      if (this.config?.model) this.adoptModel(this.config.model);
      else { this.options.modelId = undefined; this.translator.setModel(undefined); }
    });
    try { await this.restoreMode(client, acpSessionId); } catch (error) { await this.discard(client); this.setState('dead'); throw error; }
    this.setState('idle');
    return { ok: true, via };
  }

  /** The one way back after an app restart or a dead process: resume, else a new conversation carrying the saved copy. Throws. */
  async reopen(acpSessionId: string | null = this.acpSessionId): Promise<'resume' | 'load' | 'reseed'> {
    if (acpSessionId) {
      const resumed = await this.resume(acpSessionId);
      if (resumed.ok) return resumed.via;
    }
    const seed = await this.options.reseed?.() ?? null;
    await this.start(seed?.text);
    if (seed) this.options.onContextRestored?.({ included: seed.included, omitted: seed.omitted });
    return 'reseed';
  }

  private revive(): Promise<{ ok: true } | { ok: false; reason: string; needsReseed?: true; refused?: AcpRpcError; folderMissing?: true }> {
    this.reviving ??= (async () => {
      try {
        if (!this.acpSessionId && !this.needsSeed) await this.start();
        else if (this.options.reseed) await this.reopen();
        else {
          // A new conversation without history would silently forget the chat; the caller decides.
          const resumed = this.acpSessionId ? await this.resume(this.acpSessionId) : { ok: false as const, reason: 'Antigravity no longer has this conversation.' };
          if (!resumed.ok) return { ok: false as const, reason: resumed.reason, needsReseed: true as const };
        }
        return { ok: true as const };
      } catch (error) {
        return { ok: false as const, reason: agentWords(error), ...(isServerRefusal(error) ? { refused: error } : {}), ...(error instanceof AgyProcessError && error.kind === 'folder-missing' ? { folderMissing: true as const } : {}) };
      } finally { this.reviving = null; }
    })();
    return this.reviving;
  }

  // Model family and thinking level: two separate ACP config options. Every set answers the full option list, so this.config is
  // always agy's latest word.

  /** Tells the screen only when what it shows changed. */
  private noteConfig(configOptions: unknown): void {
    const view = parseConfigOptions(configOptions);
    if (!view) return;
    this.config = view;
    this.followMode();
    this.publishConfig(view);
  }

  private publishConfig(view: ConfigView): void {
    const state = configState(view);
    const key = JSON.stringify(state);
    if (key === this.lastConfigKey) return;
    this.lastConfigKey = key;
    this.options.onSideUpdate?.({ kind: 'config', ...state });
  }
  private lastConfigKey = '';

  /** Family first, then level; nothing chosen sends nothing. Throws. */
  private async applyChoice(client: Client, sessionId: string): Promise<void> {
    const { modelId, effort } = this.options;
    if (modelId) await this.sendModel(client, sessionId, modelId);
    // A saved level may not exist on this family.
    if (effort && this.config?.levels.some((l) => l.value === effort)) {
      this.noteConfig((await client.setConfigOption(sessionId, 'thought_level', effort)).configOptions);
    }
  }

  /** agy opens every conversation in Default, so the chosen mode is reapplied. Throws only if the process is gone (a late change is
   *  picked up by followMode). A refused mode is given up, so a later reopen never jumps to one that asks less. */
  private async restoreMode(client: Client, sessionId: string): Promise<void> {
    const mode = this.options.modeId;
    if (!mode || !this.config?.mode || mode === this.config.mode) return;
    if (this.config.modes.some((m) => m.value === mode)) {
      try { this.noteConfig((await client.setConfigOption(sessionId, 'mode', mode)).configOptions); }
      catch (error) {
        // Signed out keeps the mode for after sign-in.
        if (isSignedOut(error) || (error instanceof AgyProcessError && error.kind !== 'timed-out')) throw error;
      }
    }
    const real = this.config.mode;
    if (real === mode) return;
    this.drift('mode not restored', mode);
    this.options.modeId = real;
    this.options.onModeChange?.(real);
  }

  /** `adopted` runs in the same microtask as agy's answer (see setModel). */
  private async sendModel(client: Client, sessionId: string, modelId: string, adopted?: () => void): Promise<void> {
    const answer = await client.setConfigOption(sessionId, 'model', modelId);
    adopted?.();
    this.noteConfig(answer.configOptions);
  }

  /** Switch the family; works mid-turn. The choice is reused by revive/resume; with no process it is applied at the next start.
   *  Never throws. */
  async setModel(modelId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    // Adopted inside the request's continuation, with no extra await: agy may end the turn in the same chunk and turn-complete
    // must carry the new model.
    return this.change((client, sessionId) => this.sendModel(client, sessionId, modelId, () => this.adoptModel(modelId)), () => this.adoptModel(modelId), { adoptedBySend: true });
  }

  async setEffort(level: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    return this.change(async (client, sessionId) => { this.noteConfig((await client.setConfigOption(sessionId, 'thought_level', level)).configOptions); }, () => { this.options.effort = level; });
  }

  /** Set agy's mode, mid-turn too; nothing changes on screen until agy says so. Refused with no process, unlike a model: the mode
   *  decides what runs without asking. */
  async setMode(modeId: string): Promise<{ ok: true } | { ok: false; reason: string; notRunning?: true }> {
    if (!this.client) return { ok: false, reason: 'Antigravity is not running for this chat.', notRunning: true };
    if (!this.config?.modes.some((m) => m.value === modeId)) return { ok: false, reason: 'Antigravity does not offer this mode.' };
    const result = await this.change(async (client, sessionId) => { this.noteConfig((await client.setConfigOption(sessionId, 'mode', modeId)).configOptions); }, () => undefined, { withOldSignIn: true });
    // Only the next message's new process can help.
    if (!result.ok && this.stale && this.state === 'idle') return { ...result, notRunning: true };
    // agy can answer without error yet name another mode.
    if (result.ok && this.config?.mode !== modeId) return { ok: false, reason: `Antigravity answered, but the mode is ${this.config?.mode ?? 'unknown'}.` };
    // agy 1.6.0 applies Auto only from the next message, so the chip says so. Accept edits and others are not measured to wait.
    if (result.ok && this.state === 'running' && MODES_FROM_NEXT_MESSAGE.has(modeId)) { this.modeLater = modeId; this.options.onSideUpdate?.({ kind: 'mode-later', mode: modeId }); }
    // A later mode in the same reply drops the note.
    else if (result.ok && this.modeLater !== null) { this.modeLater = null; this.options.onSideUpdate?.({ kind: 'mode-later', mode: null }); }
    return result;
  }

  /** Not while opening: agy first reports Default, which would overwrite the saved choice. */
  private followMode(): void {
    const mode = this.config?.mode;
    if (!mode || this.state === 'starting' || mode === (this.options.modeId ?? 'default') || !this.config?.modes.some((m) => m.value === mode)) return;
    this.options.modeId = mode;
    this.options.onModeChange?.(mode);
  }

  /** The chosen level as agy now has it; undefined if never chosen. */
  get chosenEffort(): string | undefined { return this.options.effort ? this.config?.level ?? this.options.effort : undefined; }

  /** `withOldSignIn`: modes do not depend on the account, so the running process is asked. */
  private async change(send: (client: Client, sessionId: string) => Promise<void>, adopt: () => void, { adoptedBySend = false, withOldSignIn = false } = {}): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (this.destroyed) return { ok: false, reason: 'This Antigravity chat was closed.' };
    const client = this.client;
    const sessionId = this.acpSessionId;
    // Only the next process knows this account's models.
    if ((this.state === 'dead' && !client) || (this.stale && !withOldSignIn && this.state === 'idle' && this.inFlight === 0)) { adopt(); return { ok: true }; }
    if (!client || !sessionId || this.state === 'starting') return { ok: false, reason: 'Antigravity is still starting this chat. Try again in a moment.' };
    try {
      await send(client, sessionId);
    } catch (error) {
      return { ok: false, reason: agentWords(error) };
    }
    // The process may have been replaced while waiting.
    if (!adoptedBySend) adopt();
    // A family switch can reset the level.
    if (this.options.effort && this.config?.level) this.options.effort = this.config.level;
    return { ok: true };
  }

  private adoptModel(modelId: string): void {
    this.options.modelId = modelId;
    this.translator.setModel(modelId);
  }

  /** Idempotent; answers open asks `cancelled` and leaves no child. */
  destroy(): Promise<void> {
    this.destroying ??= (async () => {
      // First: a message agy was given stays in the record.
      this.releaseHeld();
      this.destroyed = true;
      // Else a saved chat reopens with commands still "running".
      this.endOfProcess();
      for (const pending of [...this.awaiting]) pending.settle({ status: 'uncertain', reason: 'This chat was closed before Antigravity confirmed the message.' });
      const client = this.client;
      this.client = null;
      if (client) {
        // Asks are answered on a later microtask; closing first would drop the 'cancelled' and leave agy waiting.
        if (this.hadAsks) { await new Promise<void>((resolve) => setImmediate(resolve)); this.hadAsks = false; }
        client.setRequestHandler(null);
        await client.close().catch(() => { /* benign: close() already ended stdin; a failure here leaves nothing more to clean up */ }); }
      this.setState('dead');
      await this.stopping; // a process that was being replaced must be gone too
    })();
    return this.destroying;
  }

  /** Finish what only this process could. Order matters: closed cards say why before their sub-agent is ended. */
  private endOfProcess(): void {
    this.closeReports();
    this.cancelAsks();
    this.emit({ events: this.translator.stopBackground(), side: [] });
    this.subagents.settle('stopped');
  }

  private closeReports(): void {
    this.reports?.close();
    this.reports = null;
  }

  /** Idempotent; never throws. */
  private async discard(client: Client): Promise<void> {
    if (this.client === client) {
      // Nothing else would finish this process's cards, commands and sub-agents.
      this.endOfProcess();
      this.client = null;
    }
    client.setRequestHandler(null);
    await client.close().catch(() => { /* benign: it is going away either way */ });
  }

  /** Idle: a new turn. Running: a mid-turn steer; only the last outstanding prompt ends the turn. Resolves once delivery is known. */
  private nextNote?: string;
  noteForNextMessage(note: string): void { this.nextNote = note; }

  async send(text: string, attachments: AcpContentBlock[] = [], files: string[] = [], sendId?: string): Promise<AgySendResult> {
    // Refused like the built-in assistant; agy would steer it into the summary.
    if (this.compacting) return { status: 'not-sent', reason: 'Antigravity is compacting this conversation.', compacting: true };
    // The person just stopped that turn, so this starts the next.
    if (this.stopping) await this.stopping;
    if (this.clearing) {
      const cleared = await this.clearing;
      // Written for a fresh conversation; must not land in the old one.
      if (!cleared.ok) return { status: 'not-sent', reason: 'The conversation could not be cleared, so the message was not sent.' };
    }
    this.dropOldSignIn();
    // A crashed process is replaced on the next message.
    if (!this.destroyed && (this.state === 'dead' || this.reviving)) {
      const revived = await this.revive();
      if (!revived.ok) {
        // No turn exists to report it.
        if (revived.refused) this.emit(this.translator.refusal(revived.refused));
        // The chat stays open and works once the folder is back.
        if (revived.folderMissing) { this.emit(this.translator.folderMissing(revived.reason)); return { status: 'not-sent', reason: revived.reason, refused: true }; }
        return { status: 'not-sent', reason: revived.reason, ...(revived.needsReseed ? { needsReseed: true } : {}), ...(revived.refused ? this.refusedAs(revived.refused) : {}) };
      }
    }
    return this.sendNow(text, attachments, files, sendId);
  }

  private sendNow(text: string, attachments: AcpContentBlock[], files: string[], sendId?: string): Promise<AgySendResult> {
    const client = this.client;
    if (this.destroyed || !client || !client.running || !this.acpSessionId || this.state === 'dead' || this.state === 'starting') {
      return Promise.resolve({ status: 'not-sent', reason: 'Antigravity is not running for this chat.' });
    }
    const sessionId = this.acpSessionId;
    const steer = this.inFlight > 0;
    return new Promise<AgySendResult>((resolve) => {
      const line = this.userMessage(text, files, sendId);
      const pending: PendingSend = { text, uuid: line.uuid, steer, done: false, settle: () => undefined };
      pending.settle = (result) => { if (pending.done) return; pending.done = true; this.awaiting.delete(pending); resolve(result); };
      this.awaiting.add(pending);
      this.inFlight += 1;
      this.acts += 1;
      this.hasContent = true;
      this.translator.beginPrompt();
      this.setState('running');
      // The line is placed when written, since agy answers a steer only at the end; one arriving mid-reply waits for that reply.
      if (steer && this.arrivingStep !== null) this.heldSteers.push(line);
      else this.pass(line);
      // the app's own words beside this one message: agy keeps them, the screen shows only `text`
      const beside: AcpContentBlock[] = this.nextNote ? [{ type: 'text', text: this.nextNote }] : [];
      this.nextNote = undefined;
      client.prompt(sessionId, [...beside, { type: 'text', text }, ...attachments]).then(
        (result) => {
          // For a steer the answer is the only proof of delivery.
          this.markDelivered(pending);
          this.turnEnded(client, () => this.translator.endPrompt(result));
          if (client === this.client && result.stopReason !== 'end_turn' && result.stopReason !== 'cancelled') this.options.onTurnFailed?.();
        },
        (error: unknown) => {
          if (client !== this.client) { pending.settle({ status: 'uncertain', reason: 'Antigravity stopped before it confirmed the message.' }); return; }
          // 'not-running': refused before any byte was written, unlike an exit mid-write.
          if (error instanceof AgyProcessError && error.kind === 'not-running') {
            this.dropHeld(pending.uuid);
            if (!pending.done) this.options.onUndelivered?.({ uuid: pending.uuid, text });
            pending.settle({ status: 'not-sent', reason: 'Antigravity is not running for this chat.' });
            this.turnEnded(client, () => this.translator.promptFailed(error));
            return;
          }
          if (error instanceof AgyProcessError) { pending.settle({ status: 'uncertain', reason: 'Antigravity stopped before it confirmed the message.' }); this.turnEnded(client, () => this.translator.promptFailed(error)); return; }
          const refusal = this.refusedAs(error);
          // agy refused it, so it was never part of the conversation.
          this.dropHeld(pending.uuid);
          if (!pending.done) this.options.onUndelivered?.({ uuid: pending.uuid, text });
          pending.settle({ status: 'not-sent', reason: agentWords(error), ...refusal });
          if (steer) {
            // Not promptFailed: the running turn finishes normally.
            this.inFlight = Math.max(0, this.inFlight - 1);
            this.translator.steerRejected();
            return;
          }
          this.turnEnded(client, () => this.translator.promptFailed(error));
          if (!isSignedOut(error)) this.options.onTurnFailed?.(); // after the error itself, so a clearer message replaces it on screen
        },
      );
    });
  }

  /** See `stale`. */
  reconnectForNextMessage(): void { this.stale = true; }

  private dropOldSignIn(): void {
    // A running turn finishes on its own process.
    if (this.stale && this.state === 'idle' && this.inFlight === 0) this.setState('dead');
  }

  /** The one place an open chat learns "signed out". */
  private refusedAs(error: unknown): { refused: true; signedOut?: true } {
    if (!isSignedOut(error)) return { refused: true };
    // A stale process's refusal says nothing about the current sign-in.
    if (!this.stale) { this.stale = true; this.options.onSignedOut?.(); }
    return { refused: true, signedOut: true };
  }

  /** Sends agy its own `/compact`; no user message is written. Never throws. Only COMPACT_LIMIT_MS fails a living agy. */
  async compact(focus?: string): Promise<AgyControlResult> {
    // "Still working" would be false during a Clear.
    if (this.clearing) await this.clearing;
    if (this.stopping && !this.compacting) await this.stopping;
    if (this.destroyed) return { ok: false, reason: 'not-live' };
    if (this.inFlight > 0 || this.compacting || this.clearing || this.reviving) return { ok: false, reason: 'turn-in-flight' };
    if (this.state === 'starting') return { ok: false, reason: 'error', detail: 'This conversation has not finished starting.' };
    if (!this.hasContent) return { ok: false, reason: 'nothing-to-compact' };
    this.dropOldSignIn();
    // Claimed before any await, so a message sent now is refused.
    let halt!: (why: 'stopped' | 'limit') => void;
    const halted = new Promise<'stopped' | 'limit'>((resolve) => { halt = resolve; });
    const operation = { id: randomUUID(), spoke: false, sent: false, stopped: false, halt };
    this.compacting = operation;
    this.acts += 1;
    this.options.onCompaction?.({ phase: 'start', id: operation.id, startedAt: Date.now() });
    const ended = (outcome: 'cancelled' | 'failed', reason: 'not-live' | 'interrupted' | 'error', detail?: string): AgyControlResult => {
      this.options.onCompaction?.({ phase: 'end', id: operation.id, outcome });
      return { ok: false, reason, ...(detail ? { detail } : {}) };
    };
    const cancelLimit = (this.options.later ?? later)(() => halt('limit'), COMPACT_LIMIT_MS);
    try {
      if (this.state === 'dead') {
        const revived = await Promise.race([this.revive(), halted]);
        if (revived === 'stopped') return ended('cancelled', 'interrupted');
        if (revived === 'limit') return ended('failed', 'error', COMPACT_UNFINISHED);
        if (!revived.ok) { if (revived.refused) this.offerSignIn(revived.refused); return ended('failed', 'error', revived.reason); }
      }
      const client = this.client;
      const sessionId = this.acpSessionId;
      if (this.destroyed || !client?.running || !sessionId) return ended('failed', 'not-live');
      this.inFlight += 1;
      this.translator.beginPrompt();
      // Reopening may have shown something of its own.
      operation.spoke = false;
      operation.sent = true;
      this.subagents.turnBegan();
      this.setState('running');
      const text = focus?.trim() ? `/compact ${focus.trim()}` : '/compact';
      const answer = client.prompt(sessionId, [{ type: 'text', text }]).then((result) => ({ result }), (error: unknown) => ({ error }));
      const first = await Promise.race([answer, halted]);
      const overLimit = typeof first === 'string';
      if (overLimit) void this.cancelTurn();
      // If the process is replaced instead, that ends the request too.
      const reply = typeof first === 'string' ? await answer : first;
      if ('error' in reply) {
        const { error } = reply;
        const ours = client === this.client;
        this.turnEnded(client, () => this.translator.compactionFailed(error, operation.spoke));
        if (overLimit) return ended('failed', 'error', COMPACT_UNFINISHED);
        if (!ours && operation.stopped) return ended('cancelled', 'interrupted');
        if (isSignedOut(error)) { if (ours) this.offerSignIn(error, operation.spoke); }
        else if (ours && !(error instanceof AgyProcessError)) this.options.onTurnFailed?.(); // a used-up plan is named here as after a message
        return ended('failed', 'error', agentWords(error));
      }
      const { result } = reply;
      if (client !== this.client) return ended('failed', 'error', 'Antigravity stopped before the conversation was compacted.');
      this.turnEnded(client, () => this.translator.endCompaction(result, operation.id, operation.spoke));
      if (result.stopReason === 'end_turn') return { ok: true };
      if (overLimit) return ended('failed', 'error', COMPACT_UNFINISHED);
      if (result.stopReason === 'cancelled') return ended('cancelled', 'interrupted');
      this.options.onTurnFailed?.();
      return ended('failed', 'error', `Antigravity ended early (${String(result.stopReason)}).`);
    } finally { cancelLimit(); this.compacting = null; }
  }

  /** Signed out gets its own card: "Couldn't compact" would not say what to do. */
  private offerSignIn(error: unknown, alreadyShown = false): void {
    if (this.refusedAs(error).signedOut && !alreadyShown) this.emit(this.translator.refusal(error));
  }

  /** agy has no clear, so: a new agy conversation in the same chat, marked by `context-clear`. Never throws; a failed Clear keeps the
   *  old conversation. */
  clear(): Promise<AgyControlResult> {
    if (this.destroyed) return Promise.resolve({ ok: false, reason: 'not-live' });
    // Pressed twice is one Clear.
    if (this.clearing) return this.clearing;
    if (this.stopping && !this.compacting) return this.stopping.then(() => this.clear());
    if (this.inFlight > 0 || this.compacting || this.reviving) return Promise.resolve({ ok: false, reason: 'turn-in-flight' });
    if (this.state === 'starting') return Promise.resolve({ ok: false, reason: 'error', detail: 'This conversation has not finished starting.' });
    this.acts += 1;
    this.clearing = (async (): Promise<AgyControlResult> => {
      try {
        await this.start();
        this.options.hadMessages = false;
        // Only now, so a refused Clear never shows an empty chat agy remembers.
        this.emit(this.translator.cleared());
        // The new conversation knows none of the old sub-agents.
        this.subagents = this.newSubagents();
        return { ok: true };
      } catch (error) {
        this.offerSignIn(error);
        return { ok: false, reason: 'error', detail: agentWords(error) };
      } finally { this.clearing = null; }
    })();
    return this.clearing;
  }

  /** A held message is placed just before the first event that is not more of the arriving reply. */
  private pass(event: TranscriptEvent): void {
    const step = arrivingStepOf(event);
    if (this.heldSteers.length > 0 && (step === null || step !== this.arrivingStep)) this.releaseHeld(event.timestamp);
    this.arrivingStep = step;
    this.subagents.fromAcp(event);
  }

  /** Place the waiting messages, in the order they were sent. `before` = the time of the event they are placed ahead of (none when closing). */
  private releaseHeld(before?: number): void {
    const held = this.heldSteers.splice(0);
    // Stamped no later than the next event, so a reader ordering by time keeps it ahead of the answer; never before its send time.
    const at = Math.min(Date.now(), before ?? Number.POSITIVE_INFINITY);
    for (const line of held) this.subagents.fromAcp({ ...line, timestamp: Math.max(line.timestamp, at) });
  }

  private dropHeld(uuid: string): void { this.heldSteers = this.heldSteers.filter((line) => line.uuid !== uuid); }

  private markDelivered(pending: PendingSend): void {
    pending.settle({ status: 'delivered', steered: pending.steer });
  }

  // WHY the paths are kept on the line: a saved chat then names its files, so they open again later and on the person's other devices
  private userMessage(text: string, files: string[] = [], sendId?: string): TranscriptEvent & { uuid: string } {
    return { type: 'user-message', sessionId: this.options.sessionId, uuid: randomUUID(), timestamp: Date.now(), data: { text, ...(sendId ? { sendId } : {}), ...(files.length ? { attachments: files } : {}) } } as TranscriptEvent & { uuid: string };
  }

  private turnEnded(client: Client, translate: () => ReturnType<AcpTranslator['update']>): void {
    if (client !== this.client) return; // a dead process's late answer: processExited already reported it
    this.inFlight = Math.max(0, this.inFlight - 1);
    // An ask open after the last prompt can change nothing. Before the turn's end is translated, or a question card gets two results.
    if (this.inFlight === 0) this.cancelAsks();
    this.emit(translate());
    if (this.inFlight === 0 && this.state === 'running') this.setState('idle');
  }

  /** Stop. The turn ends as a user-interrupt when agy says so, or after CANCEL_WAIT_MS. */
  stop(): boolean {
    // A Compact still reopening agy has nothing to cancel there.
    if (this.compacting && !this.compacting.sent) { this.compacting.halt('stopped'); return true; }
    if (!this.client || !this.acpSessionId || this.state !== 'running') return false;
    if (this.compacting) this.compacting.stopped = true;
    void this.cancelTurn();
    return true;
  }

  /** agy is asked to cancel; after CANCEL_WAIT_MS the turn is ended here and the process replaced (agy still holds the prompt, so a
   *  next message would wait behind it). Never rejects. */
  private cancelTurn(): Promise<void> {
    // ACP expects pending asks answered `cancelled`, else the card stays open.
    this.cancelAsks();
    this.stopping ??= (async () => {
      const client = this.client!;
      let forget!: () => void;
      const over = new Promise<true>((resolve) => { this.turnOver = () => resolve(true); });
      const late = new Promise<false>((resolve) => { forget = (this.options.later ?? later)(() => resolve(false), CANCEL_WAIT_MS); });
      client.cancel(this.acpSessionId!);
      const ended = await Promise.race([over, late]);
      forget();
      this.turnOver = null;
      if (ended || client !== this.client) return;
      const { compacting } = this;
      this.unconfirmed();
      // Joined messages end with the turn: one ending.
      while (this.inFlight > 1) { this.inFlight -= 1; this.translator.steerRejected(); }
      this.turnEnded(client, () => compacting ? this.translator.endCompaction({ stopReason: 'cancelled' }, compacting.id, compacting.spoke) : this.translator.endPrompt({ stopReason: 'cancelled' }));
      const closed = this.discard(client);
      this.setState('dead');
      await closed; // the chat is released only when the old process is gone: two must never hold one conversation
    })().finally(() => { this.stopping = null; });
    return this.stopping;
  }

  /** Messages agy never confirmed when its process goes. */
  private unconfirmed(): void {
    for (const pending of [...this.awaiting]) pending.settle({ status: 'uncertain', reason: 'Antigravity stopped before it confirmed the message.' });
  }

  private onNotification(n: AgyNotification): void {
    // session/load replays the conversation, which the chat already shows.
    if (this.replaying) return;
    if (n.method !== 'session/update') { this.drift('unknown notification', n.method); return; }
    if (!isRecord(n.params)) { this.drift('unusable update', n.method); return; }
    this.firstPromptAccepted();
    const u = isRecord(n.params.update) ? n.params.update : null;
    if (u?.sessionUpdate === 'config_option_update') this.noteConfig(u.configOptions);
    if (u?.sessionUpdate === 'current_mode_update' && typeof u.currentModeId === 'string' && this.config) {
      this.config = { ...this.config, mode: u.currentModeId };
      this.followMode();
      this.publishConfig(this.config);
    }
    if (!u) { this.drift('unusable update', n.method); return; }
    let translation: ReturnType<AcpTranslator['update']>;
    // A throw here would land in the pipe's reader: a bad message costs only itself.
    try {
      const params = n.params as unknown as AcpSessionNotification;
      translation = this.translator.update('toolCallId' in u ? { ...params, update: withShownServerName(params.update as AcpToolCallFields, this.options.tools) as AcpSessionNotification['update'] } : params);
    } catch { this.drift('unusable update', u.sessionUpdate, u.name); return; }
    for (const side of translation.side) {
      if (side.kind === 'unknown') this.drift('unknown update', side.updateKind, u.name);
      else if (side.kind === 'unshown') this.drift('unshown content', side.blockType, side.updateKind);
    }
    this.emit(translation);
  }

  /** Once per kind and process: an unknown update can stream hundreds of times. */
  private drift(what: string, type: unknown, tool?: unknown): void {
    const data = { type: String(type).slice(0, 80), ...(typeof tool === 'string' && tool ? { tool: tool.slice(0, 80) } : {}) };
    const key = JSON.stringify([what, data]);
    if (this.driftSeen.has(key) || this.driftSeen.size >= 100) return;
    this.driftSeen.add(key);
    try { this.options.onDrift?.(what, data); } catch { /* benign: a failing log must never break the chat */ }
  }

  private emit(given: ReturnType<AcpTranslator['update']>): void {
    const translation = { ...given, events: given.events.map((event) => this.inPlainWords(event)) };
    // A lone result is an earlier command finishing, not the compaction speaking.
    if (this.compacting && translation.events.some((e) => e.type !== 'tool-result' && e.type !== 'background-task')) this.compacting.spoke = true;
    for (const event of translation.events) this.pass(event);
    for (const event of translation.events) if (event.type === 'tool-result' && event.data.isError && event.data.toolResult === AGY_NO_ANSWER) this.gaveUpOn(event.data.toolUseId);
    for (const side of translation.side) {
      if (side.kind === 'permission') {
        const specialist = this.subagents.ownerOf(side.ask.toolUseId);
        this.options.onPermissionRequest?.(specialist ? { ...side.ask, specialist } : side.ask);
      }
      else if (side.kind !== 'unknown' && side.kind !== 'unshown') this.options.onSideUpdate?.(side); // those two were noted in the log (onNotification)
    }
  }

  /** Exactly one session-error per death (processExited), then 'dead'; unproven sends settle `uncertain`. A death while starting is
   *  reported by start()/resume() rejecting. */
  private onExit(client: Client, info: AgyExit): void {
    if (client !== this.client) return; // an old process, or one we closed ourselves
    this.client = null;
    this.closeReports();
    this.cancelAsks();
    if (this.destroyed) return;
    const wasStarting = this.state === 'starting';
    this.inFlight = 0;
    this.unconfirmed();
    if (info.signal) this.drift('process ended by a signal', info.signal); // the chat's own line leaves the name out
    if (!wasStarting) this.emit(this.translator.processExited(info));
    this.setState('dead');
  }
  /** agy's own requests: asks and questions become cards; anything else is -32601 (no fs/terminal declared). */
  private onAgentRequest(client: Client, request: AgyAgentRequest): Promise<unknown> {
    if (request.method === 'elicitation/create') return this.askQuestion(client, request);
    if (request.method !== 'session/request_permission' || !isRecord(request.params) || !isRecord(request.params.toolCall)) {
      const tool = isRecord(request.params) && isRecord(request.params.toolCall) ? request.params.toolCall.name : undefined;
      this.drift('unanswerable request', request.method, tool);
      return Promise.reject(new AcpRpcError(-32601, `Method not found: ${request.method}`));
    }
    if (client !== this.client || this.destroyed || this.stopping) return Promise.resolve(ASK_CANCELLED); // while stopping, nothing new is asked about that turn
    this.firstPromptAccepted();
    const params = request.params as unknown as AcpPermissionRequest;
    let translation: ReturnType<AcpTranslator['permissionRequest']>;
    let mcpCall: McpCall | undefined;
    try {
      translation = this.translator.permissionRequest(request.id, { ...params, toolCall: withShownServerName(params.toolCall, this.options.tools) });
      mcpCall = mcpCallOf(params.toolCall, this.options.tools);
    } catch {
      // An ask that cannot be drawn cannot be judged.
      this.drift('unusable permission request', request.method, params.toolCall.name);
      return Promise.resolve(ASK_CANCELLED);
    }
    return new Promise<unknown>((resolve) => {
      const ask = translation.side.find((u) => u.kind === 'permission');
      if (!ask || ask.kind !== 'permission') { resolve(ASK_CANCELLED); return; }
      // Only agy's real server name proves whose tool it is; the card's is for reading.
      if (mcpCall) (ask.ask as AgyPermissionAsk).mcpCall = mcpCall;
      // Register before emitting: a callback may answer synchronously.
      this.asks.set(ask.ask.requestId, { kind: 'permission', options: params.options ?? [], toolUseId: ask.ask.toolUseId, resolve });
      this.emit(translation);
    });
  }

  // An update or an ask proves a first prompt (not a steer) arrived; agy can ask before streaming anything.
  private firstPromptAccepted(): void { for (const pending of [...this.awaiting]) if (!pending.steer) this.markDelivered(pending); }

  /** A form we cannot draw is declined, and said so. */
  private askQuestion(client: Client, request: AgyAgentRequest): Promise<unknown> {
    if (client !== this.client || this.destroyed || this.stopping) return Promise.resolve(QUESTION_CLOSED.reply);
    this.firstPromptAccepted();
    const fields = parseQuestionForm(request.params);
    const callId = isRecord(request.params) && typeof request.params.toolCallId === 'string' && request.params.toolCallId !== '' ? request.params.toolCallId : undefined;
    if (!fields) {
      this.emit(this.translator.questionSkipped(callId, skippedQuestions(request.params), QUESTION_UNSUPPORTED.shown));
      this.options.onSideUpdate?.({ kind: 'question-skipped' });
      return Promise.resolve(QUESTION_UNSUPPORTED.reply);
    }
    const { events, ask: asked } = this.translator.questionRequest(request.id, callId, fields);
    const specialist = this.subagents.ownerOf(asked.toolUseId);
    const ask = specialist ? { ...asked, specialist } : asked;
    return new Promise<unknown>((resolve) => {
      // Register before emitting: a callback may answer synchronously.
      this.asks.set(ask.requestId, { kind: 'question', toolUseId: ask.toolUseId, resolve });
      this.emit({ events, side: [] });
      if (this.options.onQuestion) this.options.onQuestion(ask);
      else this.respondQuestion(ask.requestId, QUESTION_CLOSED); // nobody can draw it
    });
  }

  /** False for an id that is not an open question. */
  respondQuestion(requestId: string, answer: AgyQuestionAnswer): boolean {
    const ask = this.asks.get(requestId);
    if (ask?.kind !== 'question') return false;
    this.asks.delete(requestId);
    this.emit(this.translator.questionSettled(ask.toolUseId, answer.shown, answer.reply.action !== 'accept'));
    ask.resolve(answer.reply);
    return true;
  }

  /** `optionId` must be one agy offered; anything else is answered `cancelled`, which allows nothing. False = unknown ask. */
  respondPermission(requestId: string, optionId: string | 'cancelled'): boolean {
    const ask = this.asks.get(requestId);
    if (ask?.kind !== 'permission') return false;
    this.asks.delete(requestId);
    const offered = ask.options.some((o) => o.optionId === optionId);
    if (optionId === 'deny' || ask.options.some((o) => o.optionId === optionId && o.kind.startsWith('reject'))) {
      this.subagents.refused(ask.toolUseId);
      this.saidNo.add(ask.toolUseId);
    }
    ask.resolve(offered ? { outcome: { outcome: 'selected', optionId } } : ASK_CANCELLED);
    return true;
  }

  /** A refused step fails with agy's note to its model; reword it only after a No pressed here, never after a rule or closed card. */
  private inPlainWords(event: TranscriptEvent): TranscriptEvent {
    if (event.type !== 'tool-result' || !event.data.isError || !this.saidNo.has(event.data.toolUseId)) return event;
    this.saidNo.delete(event.data.toolUseId);
    return /user denied permission/i.test(String(event.data.toolResult ?? '')) ? { ...event, data: { ...event.data, toolResult: AGY_SAID_NO } } : event;
  }

  /** agy 1.6.0 gives up on an unanswered approval after 60 s and moves on, so answer it `cancelled` and close the card now. */
  private gaveUpOn(toolUseId: string): void {
    for (const [id, ask] of [...this.asks]) {
      if (ask.kind !== 'permission' || ask.toolUseId !== toolUseId) continue;
      this.respondPermission(id, 'cancelled');
      try { this.options.onAskExpired?.(id); } catch { /* benign: a failing callback must not break the chat; the turn's end closes the card too */ }
    }
  }

  /** agy must never wait on a card nobody can press. */
  private cancelAsks(): void {
    // ||=: stop() then destroy() calls this twice, and the second sees an empty map.
    this.hadAsks ||= this.asks.size > 0;
    for (const [id, ask] of [...this.asks]) {
      if (ask.kind === 'question') this.respondQuestion(id, QUESTION_CLOSED);
      else this.respondPermission(id, 'cancelled');
    }
  }
}

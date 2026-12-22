// AgyHost: one Antigravity chat = one `agy acp` process, driven through AgyAcpClient and translated by AcpTranslator.
// Standalone by design: it knows nothing of IPC, the renderer or persistence; callers hand it callbacks.
// WHY a host class above the client: the client is a protocol pipe; the chat needs lifecycle (start/resume/restart),
// a send contract the renderer's "uncertain -> restore text, never resend" rule can use, and permission bookkeeping.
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
/** How long one Compact may take before YouCoded gives up on it (agy reports no progress and sets no limit of its own). */
export const COMPACT_LIMIT_MS = 10 * 60_000;
/** After asking agy to cancel (Stop, or a Compact past its limit): how long it gets to end the turn before its process is replaced. */
export const CANCEL_WAIT_MS = 10_000;
/** The only thing we know at the limit. WHY no cause: agy said nothing. */
const COMPACT_UNFINISHED = 'Compacting did not finish.';
export type AgyHostState = 'starting' | 'idle' | 'running' | 'dead';

/**
 * A permission side update, as the card needs it (the translator's own ask shape). `mcpCall` = the tool-server call behind the ask,
 * with the server's REAL name (what is judged; the card shows the plain name). `specialist` = set when a sub-agent asks (subagents.ts).
 */
export type AgyPermissionAsk = Extract<ReturnType<AcpTranslator['update']>['side'][number], { kind: 'permission' }>['ask'] & { mcpCall?: McpCall; specialist?: AgyAskOwner };
/** Everything a chat tells the app beside its transcript and its cards: what the screens are sent, and the title (named through the app's own path). */
export type AgyChatUpdate = AgySideUpdate | { kind: 'title'; title: string };

export interface AgyHostOptions {
  /** The YouCoded session id every emitted TranscriptEvent carries. */
  sessionId: string;
  cwd: string;
  /** The family the person chose for this chat. Absent = agy's own default; nothing is set. */
  modelId?: string;
  /** The thinking level the person chose, applied after the family. Absent = agy keeps its own level. */
  effort?: string;
  /** False = our saved copy says nothing was said since the chat began or was last cleared (so a resume has nothing to compact). Absent = unknown, taken as "something". */
  hadMessages?: boolean;
  /** YouCoded's own tool servers for this chat, given to agy on every start, resume and load (also after a crash). */
  tools?: AgyChatTools;
  /** The mode this chat was last in, as agy confirmed it. Applied on every start and resume: a resumed agy conversation always comes back in Default. */
  modeId?: string;
  /** agy confirmed another mode for this chat (the person chose it, or agy changed it itself). Not called while a chat is opening. */
  onModeChange?: (modeId: string) => void;
  /** The `agy` program, or how to find it (asked each time a process starts). Default: the client's own (`agy` through the app's PATH lookup). */
  agyPath?: string | (() => Promise<string>);
  resolveCommand?: (command: string) => string;
  /** Extra client options (arguments, env, timeouts) — used by tests to run the fake. */
  clientOptions?: Partial<AgyClientOptions>;
  /** Injectable so tests can count or fail spawns. Default: `new AgyAcpClient(options)`. */
  clientFactory?: (options: AgyClientOptions) => Client;
  onTranscriptEvent: (event: TranscriptEvent) => void;
  onSideUpdate?: (update: AgyChatUpdate) => void;
  onPermissionRequest?: (ask: AgyPermissionAsk) => void;
  /** agy gave up waiting for an answer to this ask (it failed the step itself): its card must close now. The host has already answered it. */
  onAskExpired?: (requestId: string) => void;
  /** agy asked a multiple-choice question; answer it with `respondQuestion`. */
  onQuestion?: (ask: AgyQuestionAsk) => void;
  onStateChange?: (state: AgyHostState) => void;
  /** Every successful start / resume hands over agy's own answer (it names the models agy offers). Never thrown into: a failing callback is ignored. */
  onSetup?: (setup: AcpSessionSetup, via: 'new' | 'resume') => void;
  /** The user's line was shown/saved when sent, but agy then refused the message: the caller removes that line (its uuid) again. */
  onUndelivered?: (info: { uuid: string; text: string }) => void;
  /** agy answered a turn with an error, or ended it abnormally (not a crash, not signed out). The manager then checks whether a plan limit explains it. */
  onTurnFailed?: () => void;
  /** agy answered -32000 (authentication required) to a message, a Compact, a Clear or while reopening the chat for one. */
  onSignedOut?: () => void;
  /** Run `fn` after `ms`; answers a cancel. Tests pass their own clock. */
  later?: (fn: () => void, ms: number) => () => void;
  /** A compaction began, or ended without a summary line (stopped, failed). A successful one ends with its `compact-summary` event. */
  onCompaction?: (phase: AgyCompactionPhase) => void;
  /**
   * After a crash, when agy no longer has the conversation, the next send starts a NEW agy conversation. This hands the host the
   * seed built from the caller's saved copy (the same one a resume-after-restart uses). Absent: the send answers not-sent + needsReseed.
   * WHY needed: without it the new conversation would begin empty, and the saved chat's context would be lost without a word.
   */
  reseed?: () => Promise<{ text: string; included: number; omitted: number } | null>;
  onContextRestored?: (info: { included: number; omitted: number }) => void;
  /** Something agy sent that this build does not understand (it updates weekly). Type and tool name ONLY, never content. */
  onDrift?: (what: string, data: { type: string; tool?: string }) => void;
  /** Open this chat's private line for the reporter plugin, one per process (report-channel.ts). Absent or null: the chat runs without reports. */
  openReports?: (onReport: (report: AgyReport) => void) => Promise<AgyReportLine | null>;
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
  | { status: 'not-sent'; reason: string; needsReseed?: true; compacting?: true; /** agy turned this message down. */ refused?: true; /** It did so because nobody is signed in. */ signedOut?: true; /** A card in this chat waits for the person, and agy takes no message until it is answered. */ cardWaiting?: true };

export type AgyCompactionPhase = { phase: 'start'; id: string; startedAt: number } | { phase: 'end'; id: string; outcome: 'cancelled' | 'failed' };
/** Compact and Clear answer in the built-in assistant's own reason words, so the screen says the same thing for both. */
export type AgyControlResult = { ok: true } | { ok: false; reason: 'not-live' | 'turn-in-flight' | 'nothing-to-compact' | 'interrupted' | 'error'; detail?: string };

interface PendingSend { text: string; uuid: string; steer: boolean; settle: (result: AgySendResult) => void; done: boolean }

/** `ok` = the conversation is attached again. `needsReseed` = agy no longer has it; start() a new one and re-send the history yourself. */
export type AgyResumeResult = { ok: true; via: 'resume' | 'load' } | { ok: false; needsReseed: true; reason: string };

/** One of agy's own requests, still waiting for the person. Each kind has its own "nobody answered" reply (see cancelAsks). */
type OpenAsk = { resolve: (result: unknown) => void } & ({ kind: 'permission'; options: AcpPermissionOption[]; toolUseId: string } | { kind: 'question'; toolUseId: string });

/**
 * The reply step a streamed text or thinking event belongs to (agy's message id; a thought and the text after it share one), or null for any
 * other event. A sub-agent's own lines are not the main reply.
 */
function arrivingStepOf(event: TranscriptEvent): string | null {
  if (event.type !== 'assistant-text' && event.type !== 'assistant-thinking') return null;
  const data = event.data as { partId?: unknown; parentAgentToolUseId?: unknown };
  if (typeof data.partId !== 'string' || !data.partId || data.parentAgentToolUseId) return null;
  return data.partId.replace(/^thought:/, '');
}

/** Modes agy applies only from the next message when chosen during a reply (measured: Auto on agy 1.6.0, v160-auto-midturn). See setMode. */
const MODES_FROM_NEXT_MESSAGE = new Set(['auto']);

export class AgyHost {
  private inFlight = 0;
  private acts = 0;
  /**
   * The Compact under way. `spoke` = agy also put something on screen during it; `sent` = its /compact was written to agy (until then a Stop
   * ends it here, through `halt`, because agy has no turn to cancel); `stopped` = the person pressed Stop.
   */
  private compacting: { id: string; spoke: boolean; sent: boolean; stopped: boolean; halt: (why: 'stopped' | 'limit') => void } | null = null;
  private clearing: Promise<AgyControlResult> | null = null;
  /** The running turn is being cancelled (cancelTurn). What the person sends or asks for meanwhile comes after it. */
  private stopping: Promise<void> | null = null;
  private turnOver: (() => void) | null = null;
  /** Whether this agy conversation holds anything yet. A /compact in an empty one is answered by the model as a question (measured), so it is never sent. */
  private hasContent = false;
  private replaying = false;
  private hadAsks = false;
  // WHY: set when agy no longer has the conversation (resume said so). Until a start() succeeds, every restart must carry the saved
  // copy: a bare start() would be an EMPTY conversation that persistEvent then writes into the header, losing the saved context.
  private needsSeed = false;
  // WHY: an agy process keeps the sign-in it started with. After a sign-in, a sign-out or a -32000 answer, the next message must go through a
  // NEW process (the same resume a crashed one gets) or the chat would keep failing, or keep using an account the person signed out of.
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
  /** Every event of the chat passes through here (subagents.ts). WHY one for the chat, not per process: agy resumed after a crash can still name an old sub-agent. */
  private subagents: AgySubagents;
  private reports: AgyReportLine | null = null;
  /**
   * Messages sent into the running turn while a reply was still arriving, waiting for that reply to end. WHY (Destin, after-walkthrough
   * Q-midreply 2026-12-18, "after"): agy's own record puts such a message after the reply that was streaming (phase0 s10), so placing it there
   * live too keeps the chat the same on screen, on disk and after reopening. The screens show it in the waiting strip meanwhile.
   */
  private heldSteers: Array<TranscriptEvent & { uuid: string }> = [];
  /** The step of the reply text or thinking now arriving (its message id); null once anything else was passed on. */
  private arrivingStep: string | null = null;
  /** A mode chosen while this reply ran that agy applies only from the next message (Auto); the chip says so until the reply ends. */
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
  /** agy's own id for the conversation, for the caller to persist and later pass to `resume`. */
  get agySessionId(): string | null { return this.acpSessionId; }
  /** agy's own name for the current model family ("Gemini 4 Neon"); undefined until agy has said. The plan's limits are grouped by this name. */
  get modelName(): string | undefined { return this.config ? configState(this.config).family.name : undefined; }
  /** agy's own id for the family the chat is on now; undefined until agy has said. WHY: a resume saves a family chosen for later only once agy has taken it. */
  get familyId(): string | undefined { return this.config?.model; }
  /** agy's own id for the level the chat is on now; undefined until agy has said. */
  get levelId(): string | undefined { return this.config?.level; }
  /** How many messages, Compacts and Clears this chat has had: lets a late answer notice that the person has already moved on. */
  get actCount(): number { return this.acts; }
  /** True while this chat's agy still holds a sign-in the computer no longer has: what it says then proves nothing about the sign-in now. */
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

  /** Spawn agy, initialize, create a session and set the model. Throws what agy or the spawn said (never guesses a cause). */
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
        // WHY close, then rethrow: the caller never receives `setup`, so it could not close the session itself and agy would keep an orphan.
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

  /** Spawn a client, wire it and run `initialize`. A failed handshake closes the client again before throwing. */
  private async connect(): Promise<Client> {
    if (this.destroyed) throw new AgyProcessError('This Antigravity chat was closed.', 'not-running');
    if (this.client) await this.discard(this.client); // a second start/resume replaces, never leaks, the first process
    await this.options.tools?.ensure?.().catch(() => { /* benign: agy then starts without these tools, which it reports itself */ });
    // WHY checked again: destroy() can run while the old process is being discarded or the tools are checked; spawning a new one then would leak it.
    if (this.destroyed) throw new AgyProcessError('This Antigravity chat was closed.', 'not-running');
    // WHY the conversation check: somebody's own `agy`, started from a command in this chat, inherits the line but is not this chat.
    // Without a line the chat works, with less detail, so a failure here must not stop it from starting (the channel logs why).
    const reports = await this.options.openReports?.((r) => { if (this.reports === reports && r.root === this.acpSessionId) this.subagents.report(r); }).catch(() => null /* benign: the chat runs without the extra reports */) ?? null;
    if (this.destroyed) { reports?.close(); throw new AgyProcessError('This Antigravity chat was closed.', 'not-running'); }
    this.reports = reports;
    const { agyPath } = this.options;
    const clientOptions: AgyClientOptions = {
      cwd: this.options.cwd, binaryPath: typeof agyPath === 'function' ? await agyPath() : agyPath, resolveCommand: this.options.resolveCommand, ...this.options.clientOptions,
      ...(reports ? { env: { ...this.options.clientOptions?.env, ...reports.env } } : {}),
    };
    const client = this.options.clientFactory ? this.options.clientFactory(clientOptions) : new AgyAcpClient(clientOptions);
    // WHY identity checks in every handler: after a crash the host holds a NEW client; a late event from the old one must not touch it.
    client.on('notification', (n: AgyNotification) => { if (client === this.client) this.onNotification(n); });
    client.on('exit', (info: AgyExit) => this.onExit(client, info));
    client.on('protocol-error', (error: Error) => this.drift('unreadable message', error.message)); // the client's own fixed words, no content
    client.setRequestHandler((request) => this.onAgentRequest(client, request));
    // WHY a fresh translator per process: its exit report and open-tool bookkeeping are per process (see AcpTranslator.processExited).
    this.translator = this.newTranslator();
    this.inFlight = 0;
    this.client = client;
    this.stale = false; // a new process reads the sign-in as it is now
    try {
      // WHY kept: "What the assistant was given" names the Antigravity version that ran the chat (agentInfo, recorded from 1.5.30 on).
      const init = await client.initialize();
      if (typeof init?.agentInfo?.version === 'string' && init.agentInfo.version) this.version = init.agentInfo.version;
    } catch (error) {
      await this.discard(client);
      throw error;
    }
    return client;
  }

  /**
   * Re-attach to a saved agy conversation: `session/resume` (no replay), else `session/load` (its replay is swallowed - the
   * chat already has the history), else `{ needsReseed: true }`. A process that cannot start or dies throws instead.
   */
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
      // WHY a -32000 is rethrown, not "needs reseed": agy refused the account (signed out, not eligible ...), so the conversation may well
      // still exist; starting a new one would fail the same way and hide the one cause agy actually gave.
      if (error instanceof AgyProcessError || isServerRefusal(error)) { await this.discard(client); this.setState('dead'); throw error; }
      // WHY discard: a process with no session is no use to anyone; start() makes a fresh one.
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
    // WHY the family, then the level, again: a resumed session keeps agy's last choice; what the person chose for this chat wins.
    // WHY reported, not swallowed: the person chose it; silently answering from another model is a wrong answer they cannot see.
    await this.applyChoice(client, acpSessionId).catch((error) => {
      this.emit(this.translator.modelRefused(agentWords(error)));
      // WHY adopt agy's own family (re-review RR2-2): the chat goes on with what agy reports, so a restart in this run must not
      // send the refused family again (and repeat the notice), and each turn must be recorded with the family agy really used.
      // With no report there is nothing better known: the choice is dropped and agy's default is what runs.
      if (this.config?.model) this.adoptModel(this.config.model);
      else { this.options.modelId = undefined; this.translator.setModel(undefined); }
    });
    try { await this.restoreMode(client, acpSessionId); } catch (error) { await this.discard(client); this.setState('dead'); throw error; }
    this.setState('idle');
    return { ok: true, via };
  }

  /**
   * Open the conversation again: attach to `acpSessionId` if agy still has it, else start a new one carrying the saved copy (options.reseed)
   * and say so (onContextRestored). The one way back for both an app restart (manager.resume) and a process that ended (revive). Throws.
   */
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
          // WHY without a saved copy the caller decides: a new conversation without the history would silently forget the chat.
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

  // ── Model family and thinking level ────────────────────────────────────────
  // Measured against the real agy (2026-12-14): `model` (a FAMILY) and `thought_level` are two separate ACP config options. Setting the
  // family never touches the level (agy keeps or resets it itself); every set answers the FULL updated option list, and a
  // `config_option_update` push carries the same, so the host's view (this.config) is always agy's own latest word.

  /** Keep agy's latest options and tell the screen (only when what the screen shows actually changed). */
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

  /** Apply what the person chose for this chat, family first, then level. Nothing chosen = nothing sent (agy's own defaults stay). Throws agy's error. */
  private async applyChoice(client: Client, sessionId: string): Promise<void> {
    const { modelId, effort } = this.options;
    if (modelId) await this.sendModel(client, sessionId, modelId);
    // WHY only a level the family offers: a saved level may not exist on the family agy now reports (carbon has no 'xhigh').
    if (effort && this.config?.levels.some((l) => l.value === effort)) {
      this.noteConfig((await client.setConfigOption(sessionId, 'thought_level', effort)).configOptions);
    }
  }

  /**
   * Put the chat back in the mode the person chose. Called each time an agy conversation is opened behind this chat (new, resumed, reseeded,
   * or after a Clear), because agy opens every one in Default (recorded). Throws only when the process is gone: a slow answer must not close the
   * chat. It opens in the mode agy last reported, and if the change lands late, followMode shows and saves it.
   * WHY the saved mode is given up when agy will not take it: the chip then says what is really on, and a later reopen must not jump from
   * that to a mode that asks less.
   */
  private async restoreMode(client: Client, sessionId: string): Promise<void> {
    const mode = this.options.modeId;
    if (!mode || !this.config?.mode || mode === this.config.mode) return;
    if (this.config.modes.some((m) => m.value === mode)) {
      try { this.noteConfig((await client.setConfigOption(sessionId, 'mode', mode)).configOptions); }
      catch (error) {
        // WHY signed out too: nothing can be sent until the person signs in, and giving the mode up for that would open the chat in another one afterwards.
        if (isSignedOut(error) || (error instanceof AgyProcessError && error.kind !== 'timed-out')) throw error;
      }
    }
    const real = this.config.mode;
    if (real === mode) return;
    this.drift('mode not restored', mode);
    this.options.modeId = real;
    this.options.onModeChange?.(real);
  }

  /** `adopted` runs in the SAME microtask turn as agy's answer: see setModel for why it must not wait. */
  private async sendModel(client: Client, sessionId: string, modelId: string, adopted?: () => void): Promise<void> {
    const answer = await client.setConfigOption(sessionId, 'model', modelId);
    adopted?.();
    this.noteConfig(answer.configOptions);
  }

  /**
   * Switch the FAMILY of the open conversation (ACP `session/set_config_option` model). Succeeds mid-turn and the turn ends normally, so this
   * never waits for idle. The level is never sent: agy keeps or resets it, and the new options reach the screen. On success the choice becomes
   * the host's own model, so a revive or resume after a crash reuses it. Never throws: failure is agy's own words.
   * WHY nothing here touches an open permission ask: the ask is agy's own pending request, answered by id, independent of the model.
   * A chat whose process has died has nothing to ask; the choice is kept and the next start (the next send) applies it.
   */
  async setModel(modelId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    // WHY the choice is adopted inside the request's own continuation (not after change() returns): agy answers the switch and may end the running
    // turn in the same chunk; the turn-complete line must already carry the new model, so no extra await may sit between agy's answer and adoption.
    return this.change((client, sessionId) => this.sendModel(client, sessionId, modelId, () => this.adoptModel(modelId)), () => this.adoptModel(modelId), { adoptedBySend: true });
  }

  /** Set the thinking level of the open conversation (ACP `session/set_config_option` thought_level). Same rules as setModel. */
  async setEffort(level: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    return this.change(async (client, sessionId) => { this.noteConfig((await client.setConfigOption(sessionId, 'thought_level', level)).configOptions); }, () => { this.options.effort = level; });
  }

  /**
   * Put the open conversation in one of agy's own modes (ACP `session/set_config_option` mode); allowed while a turn runs, and agy
   * confirms it at once. Accept edits counted from the next step on agy 1.5.32 (mode-midturn; never measured mid-reply on 1.6.0). Auto on
   * 1.6.0 did NOT: every later command of that turn still asked, and only the next message asked nothing (v160-auto-midturn). Nothing changes on screen until
   * agy's answer says so.
   * WHY refused with no process, unlike a model: the mode decides what runs without asking, so it is never shown on a promise.
   */
  async setMode(modeId: string): Promise<{ ok: true } | { ok: false; reason: string; notRunning?: true }> {
    if (!this.client) return { ok: false, reason: 'Antigravity is not running for this chat.', notRunning: true };
    if (!this.config?.modes.some((m) => m.value === modeId)) return { ok: false, reason: 'Antigravity does not offer this mode.' };
    const result = await this.change(async (client, sessionId) => { this.noteConfig((await client.setConfigOption(sessionId, 'mode', modeId)).configOptions); }, () => undefined, { withOldSignIn: true });
    // WHY "not running" when only the old sign-in's process refused: the next message starts a new one, and trying again before that cannot help.
    if (!result.ok && this.stale && this.state === 'idle') return { ...result, notRunning: true };
    // WHY: agy can answer without an error and still name another mode. That is not what the person asked for, so it is not called a success.
    if (result.ok && this.config?.mode !== modeId) return { ok: false, reason: `Antigravity answered, but the mode is ${this.config?.mode ?? 'unknown'}.` };
    // WHY told during a reply only, and only for a mode measured to wait: agy 1.6.0 applies Auto from the next message (v160-auto-midturn), so
    // for the rest of this reply it may still ask; the chip says so instead of looking as if it were already in force. Accept edits counted from
    // the next step on agy 1.5.32 (mode-midturn; not measured mid-reply on 1.6.0), so the note would be untrue for it; Plan and Default were never measured mid-reply, so nothing is promised
    // (grader G4). setState ends the note with the reply.
    if (result.ok && this.state === 'running' && MODES_FROM_NEXT_MESSAGE.has(modeId)) { this.modeLater = modeId; this.options.onSideUpdate?.({ kind: 'mode-later', mode: modeId }); }
    // WHY cleared: Auto then another mode in the same reply; the earlier note no longer names the mode the chat is in.
    else if (result.ok && this.modeLater !== null) { this.modeLater = null; this.options.onSideUpdate?.({ kind: 'mode-later', mode: null }); }
    return result;
  }

  /** Follow the mode agy says the chat is in. WHY not while opening: agy first reports Default, which would overwrite the saved choice. */
  private followMode(): void {
    const mode = this.config?.mode;
    if (!mode || this.state === 'starting' || mode === (this.options.modeId ?? 'default') || !this.config?.modes.some((m) => m.value === mode)) return;
    this.options.modeId = mode;
    this.options.onModeChange?.(mode);
  }

  /** The level the person chose for this chat, as agy now has it (a family switch may have reset it); undefined when they never chose one. */
  get chosenEffort(): string | undefined { return this.options.effort ? this.config?.level ?? this.options.effort : undefined; }

  /** `withOldSignIn`: ask the running process even when the sign-in has changed since it started (the modes, unlike the models, do not depend on the account). */
  private async change(send: (client: Client, sessionId: string) => Promise<void>, adopt: () => void, { adoptedBySend = false, withOldSignIn = false } = {}): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (this.destroyed) return { ok: false, reason: 'This Antigravity chat was closed.' };
    const client = this.client;
    const sessionId = this.acpSessionId;
    // WHY also with an old sign-in: the next message starts a new process, and only that one knows which models this account has.
    if ((this.state === 'dead' && !client) || (this.stale && !withOldSignIn && this.state === 'idle' && this.inFlight === 0)) { adopt(); return { ok: true }; }
    if (!client || !sessionId || this.state === 'starting') return { ok: false, reason: 'Antigravity is still starting this chat. Try again in a moment.' };
    try {
      await send(client, sessionId);
    } catch (error) {
      return { ok: false, reason: agentWords(error) };
    }
    // WHY checked after the answer: the process may have been replaced while we waited; the new one starts on the host's choice instead.
    if (!adoptedBySend) adopt();
    // WHY after adopt: a family switch can reset the level; the chosen level follows what agy now reports.
    if (this.options.effort && this.config?.level) this.options.effort = this.config.level;
    return { ok: true };
  }

  private adoptModel(modelId: string): void {
    this.options.modelId = modelId;
    this.translator.setModel(modelId);
  }

  /** Idempotent. Answers open asks `cancelled`, closes the client (stdin end, kill after its grace) and leaves no child. */
  destroy(): Promise<void> {
    this.destroying ??= (async () => {
      // WHY first: a message agy was already given must stay in the chat's record even though the reply it waited for never ended.
      this.releaseHeld();
      this.destroyed = true;
      // WHY: agy's commands and sub-agents end with it, so a saved chat must not reopen with one still "running".
      this.endOfProcess();
      for (const pending of [...this.awaiting]) pending.settle({ status: 'uncertain', reason: 'This chat was closed before Antigravity confirmed the message.' });
      const client = this.client;
      this.client = null;
      if (client) {
        // WHY one macrotask hop: the client writes each ask's answer on a later microtask; closing first would drop the
        // 'cancelled' and leave agy waiting on a card nobody can press (not a sleep: it ends as soon as the answers are written).
        if (this.hadAsks) { await new Promise<void>((resolve) => setImmediate(resolve)); this.hadAsks = false; }
        client.setRequestHandler(null);
        await client.close().catch(() => { /* benign: close() already ended stdin; a failure here leaves nothing more to clean up */ }); }
      this.setState('dead');
      await this.stopping; // a process that was being replaced must be gone too
    })();
    return this.destroying;
  }

  /**
   * Finish everything on screen that only the current process could still finish.
   * WHY this order: no report may come in between, and a card that says why it closed must do so before the sub-agent holding it is ended.
   */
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

  /** Close a client we are giving up on (idempotent; never throws). */
  private async discard(client: Client): Promise<void> {
    if (this.client === client) {
      // WHY first (a Clear, or a Compact agy never answered): its open cards, the commands it left running and its sub-agents end with it.
      // Nothing else would ever finish them, because the process that follows gets a new translator and this one is no longer listened to.
      this.endOfProcess();
      this.client = null;
    }
    client.setRequestHandler(null);
    await client.close().catch(() => { /* benign: it is going away either way */ });
  }

  /**
   * Send a user message. Idle: a new turn. Running: a mid-turn steer (a second `session/prompt`; ACP folds it in at the
   * next step, and only the LAST outstanding prompt ends the turn - see AcpTranslator.endPrompt). Resolves once delivery
   * is known, NOT when the turn ends; the turn's events stream through the callbacks.
   */
  async send(text: string, attachments: AcpContentBlock[] = []): Promise<AgySendResult> {
    // WHY refused, not folded in: the built-in assistant refuses a message while it compacts and the draft stays in the box; agy would steer it into the summary.
    if (this.compacting) return { status: 'not-sent', reason: 'Antigravity is compacting this conversation.', compacting: true };
    // WHY not joined to the turn, as a message mid-turn is: the person has just stopped that one, so this starts the next.
    if (this.stopping) await this.stopping;
    if (this.clearing) {
      const cleared = await this.clearing;
      // WHY not sent: the person wrote it for a fresh conversation; after a failed Clear it would land in the old one.
      if (!cleared.ok) return { status: 'not-sent', reason: 'The conversation could not be cleared, so the message was not sent.' };
    }
    this.dropOldSignIn();
    // WHY transparent: a crashed process is replaced on the user's next message, resuming agy's own memory of the chat.
    if (!this.destroyed && (this.state === 'dead' || this.reviving)) {
      const revived = await this.revive();
      if (!revived.ok) {
        // WHY said in the chat: nothing was sent, so no turn exists to report it; without this the person only saw "not sent".
        if (revived.refused) this.emit(this.translator.refusal(revived.refused));
        // WHY `refused`: the chat is still open and works again once the folder is back; "no longer running" would send the person elsewhere.
        if (revived.folderMissing) { this.emit(this.translator.folderMissing(revived.reason)); return { status: 'not-sent', reason: revived.reason, refused: true }; }
        return { status: 'not-sent', reason: revived.reason, ...(revived.needsReseed ? { needsReseed: true } : {}), ...(revived.refused ? this.refusedAs(revived.refused) : {}) };
      }
    }
    return this.sendNow(text, attachments);
  }

  private sendNow(text: string, attachments: AcpContentBlock[]): Promise<AgySendResult> {
    const client = this.client;
    if (this.destroyed || !client || !client.running || !this.acpSessionId || this.state === 'dead' || this.state === 'starting') {
      return Promise.resolve({ status: 'not-sent', reason: 'Antigravity is not running for this chat.' });
    }
    const sessionId = this.acpSessionId;
    const steer = this.inFlight > 0;
    return new Promise<AgySendResult>((resolve) => {
      const line = this.userMessage(text);
      const pending: PendingSend = { text, uuid: line.uuid, steer, done: false, settle: () => undefined };
      pending.settle = (result) => { if (pending.done) return; pending.done = true; this.awaiting.delete(pending); resolve(result); };
      this.awaiting.add(pending);
      this.inFlight += 1;
      this.acts += 1;
      this.hasContent = true;
      this.translator.beginPrompt();
      this.setState('running');
      // WHY the user's line is placed when the request is written, not at agy's answer: a real agy answers a steer only at the very end of
      // all output. A steer that arrives while a reply streams waits for THAT reply to end (heldSteers), then goes in before the answer to it.
      // If agy then refuses the message the line is taken back (onUndelivered), or never placed if it was still waiting.
      if (steer && this.arrivingStep !== null) this.heldSteers.push(line);
      else this.pass(line);
      client.prompt(sessionId, [{ type: 'text', text }, ...attachments]).then(
        (result) => {
          // WHY the answer proves delivery: for a steer it is the only proof (the running turn keeps streaming regardless).
          this.markDelivered(pending);
          this.turnEnded(client, () => this.translator.endPrompt(result));
          if (client === this.client && result.stopReason !== 'end_turn' && result.stopReason !== 'cancelled') this.options.onTurnFailed?.();
        },
        (error: unknown) => {
          if (client !== this.client) { pending.settle({ status: 'uncertain', reason: 'Antigravity stopped before it confirmed the message.' }); return; }
          // WHY 'not-running' is not-sent: the client refuses before writing a byte, so agy never saw the line (unlike an exit mid-write,
          // where we cannot know). Take the line back and say so, instead of leaving a possibly-lost message as "uncertain".
          if (error instanceof AgyProcessError && error.kind === 'not-running') {
            this.dropHeld(pending.uuid);
            if (!pending.done) this.options.onUndelivered?.({ uuid: pending.uuid, text });
            pending.settle({ status: 'not-sent', reason: 'Antigravity is not running for this chat.' });
            this.turnEnded(client, () => this.translator.promptFailed(error));
            return;
          }
          if (error instanceof AgyProcessError) { pending.settle({ status: 'uncertain', reason: 'Antigravity stopped before it confirmed the message.' }); this.turnEnded(client, () => this.translator.promptFailed(error)); return; }
          const refusal = this.refusedAs(error);
          // WHY retract: agy refused it, so the line we showed was never part of the conversation. One still waiting is simply never placed.
          this.dropHeld(pending.uuid);
          if (!pending.done) this.options.onUndelivered?.({ uuid: pending.uuid, text });
          pending.settle({ status: 'not-sent', reason: agentWords(error), ...refusal });
          if (steer) {
            // WHY not promptFailed: the turn this steer tried to join is still running and will finish normally. promptFailed would close
            // the running tool as unfinished and add a session-error for a turn that did not fail (seen with the real agy).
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

  /** The computer's Antigravity sign-in changed: the next message or Compact between turns goes through a fresh process (see `stale`). */
  reconnectForNextMessage(): void { this.stale = true; }

  /** Between turns, let go of a process with an old sign-in; what follows then reopens the conversation as after a crash (connect() closes it). */
  private dropOldSignIn(): void {
    // WHY only between turns: a running turn, its open cards and its sub-agents are left to finish on the process they started in.
    if (this.stale && this.state === 'idle' && this.inFlight === 0) this.setState('dead');
  }

  /** agy turned a message, a Compact, a Clear or a restart down. The one place that learns "signed out" from an open chat. */
  private refusedAs(error: unknown): { refused: true; signedOut?: true } {
    if (!isSignedOut(error)) return { refused: true };
    // WHY not when already stale: this process still held the OLD sign-in, so its refusal says nothing about the computer's sign-in now.
    if (!this.stale) { this.stale = true; this.options.onSignedOut?.(); }
    return { refused: true, signedOut: true };
  }

  /**
   * Compact the conversation by sending agy its own `/compact` (it lists that command). Nothing is written as a user message; the screens
   * show the compacting card from `onCompaction`, and its end. Never throws. Stop works as in any turn (session/cancel). One limit,
   * COMPACT_LIMIT_MS: agy is asked to cancel and the chat is released. Before that a living agy is never called failed, however quiet it is.
   */
  async compact(focus?: string): Promise<AgyControlResult> {
    // WHY waited for: "your assistant is still working" would be false during a Clear, and its Stop would do nothing.
    if (this.clearing) await this.clearing;
    if (this.stopping && !this.compacting) await this.stopping;
    if (this.destroyed) return { ok: false, reason: 'not-live' };
    // WHY reviving too: a stopped agy is restarted only for a message (or a Compact) that is already on its way and comes first.
    if (this.inFlight > 0 || this.compacting || this.clearing || this.reviving) return { ok: false, reason: 'turn-in-flight' };
    if (this.state === 'starting') return { ok: false, reason: 'error', detail: 'This conversation has not finished starting.' };
    if (!this.hasContent) return { ok: false, reason: 'nothing-to-compact' };
    this.dropOldSignIn();
    // WHY claimed before anything is awaited: a message sent in the same moment must be refused, not slipped in ahead.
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
      // WHY reset: reopening agy may have shown something of its own (a refused model); only what the /compact itself shows counts.
      operation.spoke = false;
      operation.sent = true;
      this.subagents.turnBegan();
      this.setState('running');
      const text = focus?.trim() ? `/compact ${focus.trim()}` : '/compact';
      const answer = client.prompt(sessionId, [{ type: 'text', text }]).then((result) => ({ result }), (error: unknown) => ({ error }));
      const first = await Promise.race([answer, halted]);
      const overLimit = typeof first === 'string';
      if (overLimit) void this.cancelTurn();
      // WHY only `answer` is waited for: agy normally gives it at once, and when its process is replaced instead, that ends the request too.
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

  /** A Compact or Clear failed. WHY a card of its own when nobody is signed in: "Couldn't compact" alone would not say what to do about it. */
  private offerSignIn(error: unknown, alreadyShown = false): void {
    if (this.refusedAs(error).signedOut && !alreadyShown) this.emit(this.translator.refusal(error));
  }

  /**
   * Clear: agy has no such command, so the chat gets a NEW agy conversation (a fresh process, like opening a chat) with nothing carried over.
   * Our own chat, its id and its saved file stay; the `context-clear` line marks where the conversation starts now. Never throws.
   * A Clear that fails changes nothing: agy's old conversation id is kept and the next message reopens it.
   */
  clear(): Promise<AgyControlResult> {
    if (this.destroyed) return Promise.resolve({ ok: false, reason: 'not-live' });
    // WHY the same answer: pressed twice, or on two screens, it is one Clear; refusing the second would say the assistant is still working.
    if (this.clearing) return this.clearing;
    if (this.stopping && !this.compacting) return this.stopping.then(() => this.clear());
    if (this.inFlight > 0 || this.compacting || this.reviving) return Promise.resolve({ ok: false, reason: 'turn-in-flight' });
    if (this.state === 'starting') return Promise.resolve({ ok: false, reason: 'error', detail: 'This conversation has not finished starting.' });
    this.acts += 1;
    this.clearing = (async (): Promise<AgyControlResult> => {
      try {
        await this.start();
        this.options.hadMessages = false;
        // WHY only now: the screens clear when this line arrives, so a refused Clear never shows an empty chat that agy still remembers.
        this.emit(this.translator.cleared());
        // WHY a new one: the new conversation knows none of the sub-agents from before the line, so nothing may still land on their cards.
        this.subagents = this.newSubagents();
        return { ok: true };
      } catch (error) {
        this.offerSignIn(error);
        return { ok: false, reason: 'error', detail: agentWords(error) };
      } finally { this.clearing = null; }
    })();
    return this.clearing;
  }

  /**
   * Every chat event goes on through here. A message waiting for the arriving reply (heldSteers) is placed just before the first event that is
   * not more of that reply: the answer to it, a tool call, the turn's end, a crash.
   */
  private pass(event: TranscriptEvent): void {
    const step = arrivingStepOf(event);
    if (this.heldSteers.length > 0 && (step === null || step !== this.arrivingStep)) this.releaseHeld(event.timestamp);
    this.arrivingStep = step;
    this.subagents.fromAcp(event);
  }

  /** Place the waiting messages, in the order they were sent. `before` = the time of the event they are placed ahead of (none when closing). */
  private releaseHeld(before?: number): void {
    const held = this.heldSteers.splice(0);
    // WHY stamped with the next event's time, never later: a reader that orders by time (history pages, search) must keep the message ahead of
    // the answer it sits before, and that answer was stamped when it was translated, possibly a millisecond before now. Never earlier than
    // the line's own send time.
    const at = Math.min(Date.now(), before ?? Number.POSITIVE_INFINITY);
    for (const line of held) this.subagents.fromAcp({ ...line, timestamp: Math.max(line.timestamp, at) });
  }

  private dropHeld(uuid: string): void { this.heldSteers = this.heldSteers.filter((line) => line.uuid !== uuid); }

  /** Delivered: settle the send (the user's line was already placed, or is waiting for the reply that was arriving). */
  private markDelivered(pending: PendingSend): void {
    pending.settle({ status: 'delivered', steered: pending.steer });
  }

  private userMessage(text: string): TranscriptEvent & { uuid: string } {
    return { type: 'user-message', sessionId: this.options.sessionId, uuid: randomUUID(), timestamp: Date.now(), data: { text } } as TranscriptEvent & { uuid: string };
  }

  private turnEnded(client: Client, translate: () => ReturnType<AcpTranslator['update']>): void {
    if (client !== this.client) return; // a dead process's late answer: processExited already reported it
    this.inFlight = Math.max(0, this.inFlight - 1);
    // WHY asks are cancelled when no prompt is left: an ask still open once the turn has ended can no longer change anything, and the
    // manager expires its card on the idle state change that follows.
    // WHY before the turn's end is translated (as a crash and Stop do it): an unanswered question finishes its card in its own words, and
    // the translator then closes only what is still open. The other way round the same card got two results.
    if (this.inFlight === 0) this.cancelAsks();
    this.emit(translate());
    if (this.inFlight === 0 && this.state === 'running') this.setState('idle');
  }

  /** The person pressed Stop. The turn ends as a user-interrupt: when agy says so, or after CANCEL_WAIT_MS without it. Pressed again, it is the same Stop. */
  stop(): boolean {
    // WHY: a Compact that is still reopening agy has nothing to cancel there yet; without this the Stop was lost and /compact was sent anyway.
    if (this.compacting && !this.compacting.sent) { this.compacting.halt('stopped'); return true; }
    if (!this.client || !this.acpSessionId || this.state !== 'running') return false;
    if (this.compacting) this.compacting.stopped = true;
    void this.cancelTurn();
    return true;
  }

  /**
   * Cancel the running turn, for Stop and for a Compact past its limit: agy is asked, and normally ends the turn at once. If it has not after
   * CANCEL_WAIT_MS, the turn is ended here and the process replaced. WHY replaced: agy still holds the unanswered prompt, so a next message
   * would be folded into it and wait too. The next message resumes the same conversation in a new process. Never rejects.
   */
  private cancelTurn(): Promise<void> {
    // WHY the open asks are answered `cancelled` here: ACP expects a pending request_permission to be answered when the turn is
    // cancelled. Without it the turn ended but the card stayed open (confirmed against the real agy).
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
      // Every message joined into the turn ends with it: one Stop, one ending.
      while (this.inFlight > 1) { this.inFlight -= 1; this.translator.steerRejected(); }
      this.turnEnded(client, () => compacting ? this.translator.endCompaction({ stopReason: 'cancelled' }, compacting.id, compacting.spoke) : this.translator.endPrompt({ stopReason: 'cancelled' }));
      const closed = this.discard(client);
      this.setState('dead');
      await closed; // the chat is released only when the old process is gone: two must never hold one conversation
    })().finally(() => { this.stopping = null; });
    return this.stopping;
  }

  /** Messages agy never confirmed, when its process ends or is given up on: nobody can say whether it had them. */
  private unconfirmed(): void {
    for (const pending of [...this.awaiting]) pending.settle({ status: 'uncertain', reason: 'Antigravity stopped before it confirmed the message.' });
  }

  private onNotification(n: AgyNotification): void {
    // WHY dropped: session/load replays the whole conversation as chunks; the chat already shows it (history is ours).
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
    // WHY caught: one malformed message must cost itself, not the chat (a throw here would land in the pipe's reader).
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

  /** Once per kind and process: an unknown update can stream hundreds of times a turn. */
  private drift(what: string, type: unknown, tool?: unknown): void {
    const data = { type: String(type).slice(0, 80), ...(typeof tool === 'string' && tool ? { tool: tool.slice(0, 80) } : {}) };
    const key = JSON.stringify([what, data]);
    if (this.driftSeen.has(key) || this.driftSeen.size >= 100) return;
    this.driftSeen.add(key);
    try { this.options.onDrift?.(what, data); } catch { /* benign: a failing log must never break the chat */ }
  }

  private emit(given: ReturnType<AcpTranslator['update']>): void {
    const translation = { ...given, events: given.events.map((event) => this.inPlainWords(event)) };
    // WHY not a result by itself: anything the compaction does itself starts with a card or text; a lone result is an earlier command finishing.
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

  /**
   * The process ended. Exactly ONE session-error per death (AcpTranslator.processExited is the one reporter), then 'dead'.
   * Sends still waiting for proof settle `uncertain`; open permission asks are answered cancelled. A death while starting
   * is not reported here: start()/resume() reject with the cause themselves.
   */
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
  /**
   * agy's own requests. A permission ask becomes a card (onPermissionRequest) and waits for `respondPermission`; the
   * client sends our return value back as the JSON-RPC result. A question goes the same way (askQuestion). Anything else is refused (-32601): the client declared no fs/terminal.
   */
  private onAgentRequest(client: Client, request: AgyAgentRequest): Promise<unknown> {
    if (request.method === 'elicitation/create') return this.askQuestion(client, request);
    if (request.method !== 'session/request_permission' || !isRecord(request.params) || !isRecord(request.params.toolCall)) {
      const tool = isRecord(request.params) && isRecord(request.params.toolCall) ? request.params.toolCall.name : undefined;
      this.drift('unanswerable request', request.method, tool);
      return Promise.reject(new AcpRpcError(-32601, `Method not found: ${request.method}`));
    }
    if (client !== this.client || this.destroyed || this.stopping) return Promise.resolve(ASK_CANCELLED); // WHY while stopping: nothing new is asked about a turn the person ended
    this.firstPromptAccepted();
    const params = request.params as unknown as AcpPermissionRequest;
    let translation: ReturnType<AcpTranslator['permissionRequest']>;
    let mcpCall: McpCall | undefined;
    try {
      translation = this.translator.permissionRequest(request.id, { ...params, toolCall: withShownServerName(params.toolCall, this.options.tools) });
      mcpCall = mcpCallOf(params.toolCall, this.options.tools);
    } catch {
      // WHY cancelled: an ask that cannot be drawn cannot be judged, and cancelled is the valid answer that allows nothing.
      this.drift('unusable permission request', request.method, params.toolCall.name);
      return Promise.resolve(ASK_CANCELLED);
    }
    return new Promise<unknown>((resolve) => {
      const ask = translation.side.find((u) => u.kind === 'permission');
      if (!ask || ask.kind !== 'permission') { resolve(ASK_CANCELLED); return; }
      // WHY from agy's own message, not the translated card: the card's server name is for reading; only the real one proves whose tool it is.
      if (mcpCall) (ask.ask as AgyPermissionAsk).mcpCall = mcpCall;
      // WHY register before emitting: a callback may answer synchronously.
      this.asks.set(ask.ask.requestId, { kind: 'permission', options: params.options ?? [], toolUseId: ask.ask.toolUseId, resolve });
      this.emit(translation);
    });
  }

  // A streamed update or an ask proves a FIRST prompt (not a steer) was accepted. WHY an ask too: agy can ask before it streams a
  // single chunk, and send() would then not resolve until the card is answered, leaving the composer waiting.
  private firstPromptAccepted(): void { for (const pending of [...this.awaiting]) if (!pending.steer) this.markDelivered(pending); }

  /** agy's `elicitation/create`: a question card (onQuestion) that waits for `respondQuestion`. A form we cannot draw is declined, and said so. */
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
      // WHY register before emitting: a callback may answer synchronously.
      this.asks.set(ask.requestId, { kind: 'question', toolUseId: ask.toolUseId, resolve });
      this.emit({ events, side: [] });
      if (this.options.onQuestion) this.options.onQuestion(ask);
      else this.respondQuestion(ask.requestId, QUESTION_CLOSED); // nobody can draw it
    });
  }

  /** Answer a question card and finish it. False for an id that is not an open question. */
  respondQuestion(requestId: string, answer: AgyQuestionAnswer): boolean {
    const ask = this.asks.get(requestId);
    if (ask?.kind !== 'question') return false;
    this.asks.delete(requestId);
    this.emit(this.translator.questionSettled(ask.toolUseId, answer.shown, answer.reply.action !== 'accept'));
    ask.resolve(answer.reply);
    return true;
  }

  /**
   * Answer a permission card. `optionId` must be one of the options agy offered; anything else (including an unknown id)
   * is answered `cancelled`, the one reply that is always valid and allows nothing. Returns false for an unknown/answered ask.
   */
  respondPermission(requestId: string, optionId: string | 'cancelled'): boolean {
    const ask = this.asks.get(requestId);
    if (ask?.kind !== 'permission') return false;
    this.asks.delete(requestId);
    const offered = ask.options.some((o) => o.optionId === optionId);
    // Only the person ever picks this option: an ask that closes by itself is answered 'cancelled'.
    if (optionId === 'deny' || ask.options.some((o) => o.optionId === optionId && o.kind.startsWith('reject'))) {
      this.subagents.refused(ask.toolUseId);
      this.saidNo.add(ask.toolUseId);
    }
    ask.resolve(offered ? { outcome: { outcome: 'selected', optionId } } : ASK_CANCELLED);
    return true;
  }

  /**
   * A step the person said No to fails with agy's note to its model ("permission check failed … user denied permission … Do not attempt to
   * circumvent …"). WHY only after a No pressed here: the same words after anything else (a rule, a closed card) would put a No in the
   * person's mouth. They then read as a sub-agent's card already says it.
   */
  private inPlainWords(event: TranscriptEvent): TranscriptEvent {
    if (event.type !== 'tool-result' || !event.data.isError || !this.saidNo.has(event.data.toolUseId)) return event;
    this.saidNo.delete(event.data.toolUseId);
    return /user denied permission/i.test(String(event.data.toolResult ?? '')) ? { ...event, data: { ...event.data, toolResult: AGY_SAID_NO } } : event;
  }

  /**
   * agy failed a step because nobody answered its approval in time (agy 1.6.0: 60 s, recording v160-sub-timeout). WHY closed here and not at
   * the end of the turn: agy has moved on, so the card's Yes would do nothing for the seconds until then. It is answered `cancelled` (agy still
   * holds the request open until it is answered) and the card is closed for every screen.
   */
  private gaveUpOn(toolUseId: string): void {
    for (const [id, ask] of [...this.asks]) {
      if (ask.kind !== 'permission' || ask.toolUseId !== toolUseId) continue;
      this.respondPermission(id, 'cancelled');
      try { this.options.onAskExpired?.(id); } catch { /* benign: a failing callback must not break the chat; the turn's end closes the card too */ }
    }
  }

  /** Answer every open ask `cancelled` (destroy, crash): agy must never be left waiting on a card nobody can press. */
  private cancelAsks(): void {
    // WHY ||=: stop() then destroy() in one tick calls this twice; the second call sees an empty map and must not forget that
    // answers are still waiting to be written (destroy() clears the flag once it has waited for them).
    this.hadAsks ||= this.asks.size > 0;
    for (const [id, ask] of [...this.asks]) {
      if (ask.kind === 'question') this.respondQuestion(id, QUESTION_CLOSED);
      else this.respondPermission(id, 'cancelled');
    }
  }
}

// The one owner of every live Antigravity chat: resolves `agy` once and turns each host's callbacks into the app's existing
// publishes. No IPC, Electron or PTY worker: publishers are injected.
import { testCopyFolderRefusal } from '../test-copy';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findAgyProgram, inAppInstallHere, runAgyInstaller, type AgyInstallResult } from './install';
import { MODELS_RETRY_MS } from '../providers/chatgpt-auth';
import type { AgySkillsSync } from './skills-sync';
import type { AgyReporterPlugin } from './reporter-plugin';
import type { AgyReportChannel } from './report-channel';
import { AgyHost, type AgyCompactionPhase, type AgyControlResult, type AgyHostOptions, type AgyHostState, type AgyChatUpdate, type AgySendResult } from './host';
import { buildReseed } from './reseed';
import type { AgyErrorCode } from '../../shared/agy-errors';
import type { AgyNotice } from '../../shared/agy-notice';
import { AgyProcessError, agentWords, isSignedOut } from './acp-types';
import { AgyAcpClient, type AgyClientOptions } from './acp-client';
import { AgyLastState } from './last-state';
import { AgyAccount } from './account';
import { AgyPermissions, type AgyPermissionDeps } from './permissions';
import { AgyQuestions } from './questions';
import { atMost, failureKind } from './helpers';
import { AgyAppTools, type AttachAppTools } from './app-tools';
import type { AgyChatTools } from './mcp-calls';
import { AgyModelCache, type AgyModelCacheData } from './model-cache';
import type { AcpContentBlock, AcpSessionSetup } from './acp-types';
import type { AgyStore, AgyStoreEntry } from './store';
import { agyName } from './store';
import type { AgyOrphanGroups } from './orphan-groups';
import type { AgyUsageReader } from './usage';
import { agyGroupFor, agyLimitMessage, pruneAgyUsage, type AgyUsage } from '../../shared/agy-usage';
import type { HookEvent, SessionContext, TranscriptEvent } from '../../shared/types';
import { AgyContextKeeper, planOf, type AgyContextDeps } from './context-keeper';
import { listAgyPlugins } from './plugin-list';

/** `auth-required` only when agy itself answered -32000; other failures are `start-failed` with agy's words. */
const AGY_INSTALL_TEST_COPY_MESSAGE = "This is a test copy of YouCoded, so it can't install Antigravity on this computer.";

const runnable = (file: string): Promise<boolean> => fs.promises.access(file, fs.constants.X_OK).then(() => true, () => false);

export class AgyCreateError extends Error {
  constructor(readonly code: AgyErrorCode, message: string, readonly detail = '') {
    super(message);
    this.name = 'AgyCreateError';
  }
}

/** Own class: the caller tears a failed start down, which here would destroy the healthy chat under this id. */
class AgyAlreadyOpenError extends AgyCreateError {
  constructor() { super('start-failed', 'This Antigravity chat is already open.'); this.name = 'AgyAlreadyOpenError'; }
}

export function shouldTearDownAfterFailedStart(error: unknown): boolean { return !(error instanceof AgyAlreadyOpenError); }

export interface AgyPublishers {
  transcript(sessionId: string, event: TranscriptEvent): void;
  /** PermissionRequest / PermissionResolved / PermissionExpired, as native publishes. */
  hook(event: HookEvent): void;
  side(sessionId: string, update: AgyChatUpdate): void;
  state?(sessionId: string, state: AgyHostState): void;
  compaction?(sessionId: string, phase: AgyCompactionPhase): void;
  /** The plan's limits changed (usageForStatus has the new ones). App-wide, not per chat. */
  usage?(): void;
  context?(sessionId: string, context: SessionContext): void;
}

/** Accepting, checking, installing and removing the reporter plugin, for the app's notice and settings. */
export type AgyReporterControls = Pick<AgyReporterPlugin, 'accept' | 'notice' | 'status' | 'install' | 'remove'>;

export interface AgyManagerDeps {
  /** Optional: createRuntime builds the manager before the publishers exist (`bindPublishers`). */
  publish?: AgyPublishers;
  /** For tests; wins over `findProgram`. Returns the bare name when not found. */
  resolveCommand?: (command: string) => string;
  /** Resolves the bare name when not found. */
  findProgram?: () => Promise<string>;
  /** Google's installer; `stop` = app closing. */
  installer?: (stop: AbortSignal) => Promise<AgyInstallResult>;
  platform?: NodeJS.Platform;
  /** Saved "Always allow" rules; absent = every ask is a card. */
  rules?: Pick<AgyPermissionDeps, 'rulesFor' | 'remember'>;
  /** Keeps the tool servers' name ending between runs. */
  dataDir?: string;
  /** False only in the installed app (agyAccountLocked). */
  accountLocked?: boolean;
  /** Our copy of every chat; absent = nothing persisted. */
  store?: AgyStore;
  /** See orphan-groups.ts. */
  orphanGroups?: AgyOrphanGroups;
  modelCache?: AgyModelCache;
  lastStateFile?: string;
  skills?: Pick<AgySkillsSync, 'beforeChat' | 'noteSkillsChanged'> & Partial<Pick<AgySkillsSync, 'status'>>;
  usage?: AgyUsageReader;
  reporter?: { plugin: Pick<AgyReporterPlugin, 'beforeChat'> & AgyReporterControls; channel: Pick<AgyReportChannel, 'open'> };
  /** For "What the assistant was given"; absent = no record. */
  context?: Pick<AgyContextDeps, 'scan'> & Partial<Pick<AgyContextDeps, 'listPlugins' | 'home'>>;
  now?: () => number;
  log?: AgyPermissionDeps['log'];
  /** Tests only (the fake agy). */
  hostOptions?: (sessionId: string) => Partial<AgyHostOptions>;
}

/** Observed only, never inferred: `ready` = a start/resume/probe worked; `signed-out` = agy answered -32000. Latest wins. */
export type AgyStatusState = 'ready' | 'signed-out' | 'not-installed' | 'unknown';
export interface AgyStatus { state: AgyStatusState; at: number }

/** After a failed model or sign-in question, pickers do not retry for this long. */
const PROBE_RETRY_MS = MODELS_RETRY_MS;
/** Closing the probe's conversation is only a courtesy. */
const PROBE_CLOSE_WAIT_MS = 2000;

/** `detail` is agy's own refusal. */
type SetResult = { status: 'switched' } | { status: 'failed'; reason: 'not-live' | 'error'; detail?: string };

/** `modelId` is the family id; neither given = agy's defaults. */
/** `instructions`: extra ones for this chat alone (a page chat's note), sent with each new conversation. */
export interface AgyCreateOptions { cwd: string; modelId?: string; effort?: string; mode?: string; instructions?: string }

export class AgyManager {
  private readonly hosts = new Map<string, AgyHost>();
  private readonly cwds = new Map<string, string>();
  /** Every chat started or reopened this run, until closed. */
  private readonly known = new Set<string>();
  private readonly permissions: AgyPermissions;
  private readonly questions: AgyQuestions;
  private readonly appTools: AgyAppTools;
  private agyPath: Promise<string> | null = null;
  private installing: Promise<AgyInstallResult> | null = null;
  private readonly installStop = new AbortController();
  private observed: AgyStatus = { state: 'unknown', at: 0 };
  private readonly lastState: AgyLastState | null;
  private probing: Promise<AgyModelCacheData | null> | null = null;
  private probeFailedAt = 0;
  /** Chats being started: a status check must not spawn a second agy beside one, and a close before the host exists is noted here. */
  private readonly opening = new Map<string, { closed: boolean }>();
  // Output before the door binds is dropped.
  private publish: AgyPublishers;
  private readonly contexts: AgyContextKeeper | null;

  constructor(private readonly deps: AgyManagerDeps) {
    this.lastState = deps.lastStateFile ? new AgyLastState(deps.lastStateFile, deps.log) : null;
    this.publish = deps.publish ?? { transcript: () => undefined, hook: () => undefined, side: () => undefined };
    if (deps.usage) deps.usage.onChange = () => this.publish.usage?.();
    this.appTools = new AgyAppTools({ dataDir: deps.dataDir, log: deps.log });
    const ctx = deps.context;
    this.contexts = ctx ? new AgyContextKeeper({
      scan: ctx.scan, ...(ctx.home ? { home: ctx.home } : {}),
      // The same `agy` that runs the chats.
      listPlugins: ctx.listPlugins ?? (async (cwd: string) => { const agy = await this.findAgy(); return agy ? listAgyPlugins(agy, cwd, undefined, deps.log) : null; }),
    }, (sessionId, context) => this.publish.context?.(sessionId, context), deps.log) : null;
    this.permissions = new AgyPermissions({
      appTools: this.appTools,
      answer: (sessionId, requestId, answer) => this.hosts.get(sessionId)?.respondPermission(requestId, answer === 'cancelled' ? 'cancelled' : answer.optionId) ?? false,
      hook: (event) => this.publish.hook(event),
      cwdOf: (sessionId) => this.cwds.get(sessionId),
      rulesFor: deps.rules?.rulesFor ?? (async () => []),
      remember: deps.rules?.remember ?? (async () => undefined),
      ...(deps.log ? { log: deps.log } : {}),
    });
    this.questions = new AgyQuestions({
      answer: (sessionId, requestId, answer) => this.hosts.get(sessionId)?.respondQuestion(requestId, answer) ?? false,
      hook: (event) => this.publish.hook(event),
      ...(deps.log ? { log: deps.log } : {}),
    });
  }

  /** Expire every open card of a chat. */
  private closeCards(sessionId: string): void { this.permissions.cancelSession(sessionId); this.questions.cancelSession(sessionId); }

  /** The computer's sign-in, shared by Settings and every chat card. */
  readonly account = new AgyAccount({
    open: () => this.openHelperClient('__agy-account__'),
    observed: () => this.observed.state,
    signedInLastTime: () => this.signedInLastTime(),
    observe: (state) => {
      this.observe(state);
      if (state !== 'ready') return;
      this.probeFailedAt = 0; // WHY: the model list that could not be fetched while signed out may be asked for again at once
      // With no chat open, the Settings card asks on open (refreshUsage).
      if (this.hosts.size > 0 && !this.deps.usage?.current()) this.deps.usage?.refresh();
    },
    checkFailed: () => { this.probeFailedAt = (this.deps.now ?? Date.now)(); },
    busy: () => this.opening.size > 0 || this.probing !== null,
    accountChanged: () => this.accountChanged(),
    // Forgetting to say must never let a test copy change the real sign-in.
    locked: () => this.deps.accountLocked !== false,
    installHere: () => inAppInstallHere(this.deps.platform ?? process.platform),
    log: (message, data) => this.deps.log?.(message, data as Record<string, unknown>),
  });

  /** Drop everything belonging to the previous sign-in. */
  private accountChanged(): void {
    this.signIn += 1;
    for (const host of this.hosts.values()) host.reconnectForNextMessage();
    this.forgetUsage();
  }
  /** Which sign-in we are on, and which one the saved model list came from: another account may be offered other models. */
  private signIn = 0;
  private listSignIn = 0;

  bindPublishers(publish: AgyPublishers): void { this.publish = publish; }

  /** Unbound = chats start without YouCoded's tools. */
  bindAppTools(attach: AttachAppTools): void { this.appTools.bind(attach); }
  sweepToolFiles(): Promise<void> { return this.appTools.sweep(); }

  /** A backstop: never throws. */
  sweepOrphans(): Promise<number[]> { return this.deps.orphanGroups?.sweepStale().catch(() => [] /* benign: a backstop sweep that fails leaves exactly what a missing one would */) ?? Promise.resolve([]); }

  listSaved(): Promise<AgyStoreEntry[]> { return this.deps.store ? this.deps.store.list() : Promise.resolve([]); }

  /** Antigravity's name for the chat, else its opening words. */
  async savedName(sessionId: string): Promise<{ title?: string; opening?: string }> {
    const store = this.deps.store;
    const saved = store ? await store.locate(sessionId) : null;
    if (!store || !saved) return {};
    if (saved.title) return { title: saved.title };
    const opening = agyName([saved, ...await store.eventsIn(saved.path)]);
    return opening ? { opening } : {};
  }

  /** Our copy of the chat, for the history pager; the merging streamed part is flushed first. */
  async transcriptPathFor(sessionId: string): Promise<string | null> {
    const store = this.deps.store;
    if (!store) return null;
    const liveCwd = this.cwds.get(sessionId);
    if (liveCwd) { await store.flush(liveCwd, sessionId).catch(() => { /* benign: the page still shows what reached disk */ }); return store.pathFor(liveCwd, sessionId); }
    return (await store.locate(sessionId))?.path ?? null;
  }

  /** A chat that is not open is idle. */
  isRunning(sessionId: string): boolean { return this.hosts.get(sessionId)?.currentState === 'running'; }

  has(sessionId: string): boolean { return this.hosts.has(sessionId); }

  /** PATH is searched once; later uses only check the program is still runnable, so a removed or moved agy is noticed without a
   *  restart. Failures are not cached. */
  private resolveAgy(): Promise<string> {
    const known = this.agyPath;
    if (known) {
      return known.then(async (found) => {
        if (await runnable(found)) return found;
        if (this.agyPath === known) this.agyPath = null;
        return this.resolveAgy();
      });
    }
    this.agyPath = (async () => {
      // findAgyProgram also checks Google's folder, not yet on PATH after an install.
      const found = this.deps.resolveCommand ? this.deps.resolveCommand('agy') : await (this.deps.findProgram ?? findAgyProgram)();
      // The bare name means nothing was found.
      if (!path.isAbsolute(found)) throw new AgyCreateError('not-installed', 'Antigravity (agy) is not installed on this computer.');
      if (!await runnable(found)) throw new AgyCreateError('not-installed', 'Antigravity (agy) was found but cannot be run.', found);
      return found;
    })().catch((error) => {
      this.agyPath = null;
      // The lookup is the only observation of "not installed".
      if (error instanceof AgyCreateError && error.code === 'not-installed') this.observe('not-installed');
      throw error;
    });
    return this.agyPath;
  }

  /** Never throws; the skills sync shares this lookup. */
  findAgy(): Promise<string | null> { return this.resolveAgy().catch(() => null /* benign: not installed is an answer (null), already recorded as the observed status */); }

  /** Google's installer; two presses share one run. Refused in a test copy: it writes into the computer's own folders. */
  async install(opts: { noticeAccepted?: boolean } = {}): Promise<AgyInstallResult> {
    if (!inAppInstallHere(this.deps.platform ?? process.platform)) return { success: false, error: "YouCoded can't install Antigravity on this system. Install it from Google's page." };
    if (this.deps.accountLocked !== false) return { success: false, error: AGY_INSTALL_TEST_COPY_MESSAGE };
    // Installing accepts Google's terms, so the notice comes first.
    try { await this.requireNotice(opts.noticeAccepted === true); }
    catch (error) {
      if (error instanceof AgyCreateError && error.code === 'notice-required') return { success: false, notice: 'required', plugin: error.detail === 'plugin' };
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
    // Cleared only when the installer has really ended, so Try again never runs a second one.
    this.installing ??= this.runInstall().finally(() => { this.installing = null; });
    return this.installing;
  }

  private async runInstall(): Promise<AgyInstallResult> {
    if (await this.findAgy()) return { success: true };
    const result = await (this.deps.installer ?? ((stop) => runAgyInstaller({ stop })))(this.installStop.signal);
    if (!result.success) return result;
    const found = await this.findAgy();
    if (!found) return { success: false, error: "Antigravity's installer finished, but YouCoded still can't find or run the program." };
    // Installed, but sign-in is unknown until asked.
    this.observe('unknown');
    return { success: true };
  }

  /** Reads one small file; starts nothing. */
  skillsStatus(): Promise<import('../../shared/agy-skills-status').AgySkillsStatus | null> { return this.deps.skills?.status?.() ?? Promise.resolve(null); }

  /** A no-op until an Antigravity chat has started. */
  noteSkillsChanged(): void { this.deps.skills?.noteSkillsChanged(); }

  /** Nothing is installed until `accept()` was called once. */
  get reporterPlugin(): AgyReporterControls | null { return this.deps.reporter?.plugin ?? null; }

  async notice(): Promise<AgyNotice> { return await this.deps.reporter?.plugin.notice() ?? { needed: false, plugin: false }; }

  /** Throws until this computer's first-use notice is accepted; `acceptedNow` on any screen counts for the computer. */
  async requireNotice(acceptedNow = false): Promise<void> {
    if (acceptedNow) await this.deps.reporter?.plugin.accept();
    const { needed, plugin } = await this.notice();
    if (needed) throw new AgyCreateError('notice-required', 'The notice about Antigravity chats has not been accepted on this computer.', plugin ? 'plugin' : '');
  }

  /** beforeChat has its own time limit, so a slow import never holds the chat back. */
  private async syncSkills(): Promise<void> {
    // First: `agy plugin` commands run one at a time and a skills import would use up this one's time limit.
    await this.deps.reporter?.plugin.beforeChat(); // never rejects and has its own time limit, as below
    try { await this.deps.skills?.beforeChat(); }
    catch (e) { this.deps.log?.('antigravity skills sync before a chat failed', { error: failureKind(e) }); }
  }

  /** Throws AgyCreateError; a failure leaves nothing registered or running. */
  async create(sessionId: string, opts: AgyCreateOptions): Promise<{ agySessionId: string | null }> {
    return this.whileOpening(sessionId, (tools) => this.createChat(sessionId, opts, tools));
  }

  /** `tools` throws if the chat was closed since the start began. */
  private async whileOpening<T>(sessionId: string, start: (tools: (cwd: string) => Promise<AgyChatTools>) => Promise<T>): Promise<T> {
    if (this.hosts.has(sessionId) || this.opening.has(sessionId)) throw new AgyAlreadyOpenError();
    this.known.add(sessionId);
    const mark = { closed: false };
    this.opening.set(sessionId, mark);
    try {
      await this.requireNotice(); // nothing that starts or reopens a chat may skip this
      return await start(async (cwd) => {
        const tools = await this.appTools.toolsFor(sessionId, cwd);
        if (!mark.closed && tools !== 'closed') return tools;
        await this.appTools.forget(sessionId);
        throw new AgyCreateError('start-failed', 'This Antigravity chat was closed while it was starting.');
      });
    } finally { this.opening.delete(sessionId); }
  }

  private async createChat(sessionId: string, opts: AgyCreateOptions, tools: (cwd: string) => Promise<AgyChatTools>): Promise<{ agySessionId: string | null }> {
    await this.resolveAgy();
    await this.syncSkills();
    const host = this.makeHost(sessionId, opts, await tools(opts.cwd));
    // Registered before start() so destroy() can find it during the handshake.
    this.hosts.set(sessionId, host);
    this.cwds.set(sessionId, opts.cwd);
    try {
      await host.start();
    } catch (error) {
      this.hosts.delete(sessionId);
      this.cwds.delete(sessionId);
      this.contexts?.forget(sessionId);
      await this.appTools.forget(sessionId);
      await host.destroy();
      throw this.createError(error);
    }
    if (this.hosts.get(sessionId) !== host) throw new AgyCreateError('start-failed', 'This Antigravity chat was closed while it was starting.');
    await this.persistHeader(sessionId, opts, host.agySessionId);
    this.describeContext(sessionId, opts.cwd, host);
    return { agySessionId: host.agySessionId };
  }

  /** Re-open a saved chat: resume, else load, else a new conversation seeded from our copy. Signed out is `auth-required`, never
   *  taken as "gone". */
  async resume(sessionId: string, opts: { modelId?: string; effort?: string; instructions?: string; cwd?: string } = {}): Promise<{ agySessionId: string | null; via: 'resume' | 'load' | 'reseed'; cwd: string }> {
    return this.whileOpening(sessionId, (tools) => this.resumeChat(sessionId, opts, tools));
  }

  private async resumeChat(sessionId: string, opts: { modelId?: string; effort?: string; instructions?: string; cwd?: string }, tools: (cwd: string) => Promise<AgyChatTools>): Promise<{ agySessionId: string | null; via: 'resume' | 'load' | 'reseed'; cwd: string }> {
    const store = this.deps.store;
    // WHY the caller's folder first: a chat synced from another device sits in THIS device's folder for the project, while its
    // line 1 still names the other device's. Only a folder that really holds the chat's file is believed.
    const here = store && opts.cwd ? await store.readHeader(opts.cwd, sessionId) : null;
    const saved = here ?? (store ? await store.locate(sessionId) : null);
    const cwd = here ? opts.cwd! : saved?.cwd ?? '';
    if (!store || !saved) throw new AgyCreateError('no-saved-chat', 'YouCoded has no saved copy of this Antigravity chat.');
    const outside = testCopyFolderRefusal(cwd);
    if (outside) throw new Error(outside);
    await this.resolveAgy();
    await this.syncSkills();
    const modelId = opts.modelId ?? saved.model;
    // The level may be chosen without a family.
    const effort = opts.effort ?? saved.effort;
    const create: AgyCreateOptions = { cwd, ...(modelId ? { modelId } : {}), ...(effort ? { effort } : {}), ...(saved.mode ? { mode: saved.mode } : {}), ...(opts.instructions ? { instructions: opts.instructions } : {}) };
    const said = buildReseed(await store.readEvents(cwd, sessionId));
    // (asked of the file that is really reopened: locate() reads too little of it to know whether the conversation is current)
    const current = here ?? await store.readHeader(cwd, sessionId);
    // Comment tools are confined to the folder the chat really runs in.
    const host = this.makeHost(sessionId, create, await tools(cwd), said !== null);
    this.hosts.set(sessionId, host);
    this.cwds.set(sessionId, cwd);
    if (saved.title) this.namedBy.set(sessionId, '');
    try {
      const via = await host.reopen(current?.acpSessionId ?? null);
      if (this.hosts.get(sessionId) !== host) throw new AgyCreateError('start-failed', 'This Antigravity chat was closed while it was opening.');
      this.lastAcpId.set(sessionId, host.agySessionId);
      if (via === 'reseed' && host.agySessionId) await store.updateHeader(cwd, sessionId, { acpSessionId: host.agySessionId });
      // A family/level chosen on the unopened chat is saved only if agy took it, or a refused one is retried on every reopen.
      const tookModel = !!opts.modelId && host.familyId === opts.modelId;
      const tookEffort = !!opts.effort && host.levelId === opts.effort;
      if (tookModel || tookEffort) await this.saveChoice(sessionId, host, { ...(tookModel ? { model: opts.modelId } : {}), ...(tookEffort ? { effort: opts.effort } : {}) });
      this.describeContext(sessionId, cwd, host);
      return { agySessionId: host.agySessionId, via, cwd };
    } catch (error) {
      // namedBy was set before the attempt, so drop it. The context record stays: the chat is still on screen and its rows must
      // resolve through Antigravity's files; destroy() forgets it.
      if (this.hosts.get(sessionId) === host) { this.hosts.delete(sessionId); this.cwds.delete(sessionId); this.namedBy.delete(sessionId); await this.appTools.forget(sessionId); }
      await host.destroy();
      throw this.createError(error);
    }
  }

  /** A failed save is logged, never thrown. */
  private async saving(what: string, work: Promise<unknown> | undefined, sessionId?: string): Promise<void> {
    try { await work; } catch (e) { this.deps.log?.(`antigravity ${what} could not be saved`, { ...(sessionId ? { sessionId } : {}), error: failureKind(e) }); }
  }

  /** Every event is written to our store before it is published, so a restart shows what was shown. */
  private makeHost(sessionId: string, opts: AgyCreateOptions, tools: AgyChatTools, hadMessages = false): AgyHost {
    this.contexts?.reset(sessionId);
    const told = opts.instructions ? { ...tools, instructions: [tools.instructions, opts.instructions].filter(Boolean).join('\n\n') } : tools;
    const host: AgyHost = new AgyHost({
      // Looked up per process start, so a reinstalled agy is picked up.
      sessionId, cwd: opts.cwd, agyPath: () => this.resolveAgy(), tools: told, hadMessages, ...(opts.modelId ? { modelId: opts.modelId } : {}), ...(opts.effort ? { effort: opts.effort } : {}), ...(opts.mode ? { modeId: opts.mode } : {}),
      onModeChange: (mode) => { void this.saving('mode', this.deps.store?.updateHeader(opts.cwd, sessionId, { mode }), sessionId); },
      onTranscriptEvent: (event) => { this.persistEvent(sessionId, opts.cwd, event, host); this.publish.transcript(sessionId, event); },
      onSideUpdate: (update) => {
        // Updates are part of "What the assistant was given".
        this.contexts?.noteSide(sessionId, update as Parameters<AgyContextKeeper['noteSide']>[1]);
        if (update.kind === 'title') {
          if (!this.takesTitle(sessionId, host.agySessionId)) return;
          void this.saving('title', this.deps.store?.updateHeader(opts.cwd, sessionId, { title: update.title }), sessionId);
        }
        this.publish.side(sessionId, update);
      },
      onCompaction: (phase) => this.publish.compaction?.(sessionId, phase),
      // agy refused an already saved line: remove it.
      onUndelivered: (info) => {
        if (this.deps.store) void this.deps.store.retract(opts.cwd, sessionId, info.uuid).catch((e) => this.deps.log?.('antigravity refused message could not be removed from the saved copy', { sessionId, error: failureKind(e) }));
        this.publish.side(sessionId, { kind: 'message-undelivered', ...info });
      },
      onStateChange: (state) => {
        // Dead or idle: a card still open can no longer be used.
        if (state === 'dead' || state === 'idle') this.closeCards(sessionId);
        // Just opened or a turn ended: the limits may have moved. Never awaited.
        if (state === 'idle') this.deps.usage?.refresh();
        this.publish.state?.(sessionId, state);
      },
      onSignedOut: () => this.observe('signed-out'),
      onTurnFailed: () => { void this.explainUsedUpPlan(sessionId, opts.cwd, host); },
      onPermissionRequest: (ask) => { void this.permissions.onAsk(sessionId, ask); },
      onAskExpired: (requestId) => this.permissions.expire(requestId),
      onQuestion: (ask) => this.questions.onAsk(sessionId, ask),
      // Not from a process with an old sign-in.
      onSetup: (setup, via) => {
        if (host.outdated) return;
        this.contexts?.noteEngine(sessionId, { version: host.agentVersion, plan: planOf(setup) });
        this.onSetup(setup, via);
      },
      onDrift: (what, data) => this.deps.log?.(`antigravity: ${what}`, { sessionId, ...data }),
      ...(this.deps.reporter ? { openReports: (onReport) => this.deps.reporter!.channel.open(onReport) } : {}),
      // A crash restart can reseed, as resume does.
      ...(this.deps.store ? {
        reseed: async () => buildReseed(await this.deps.store!.readEvents(opts.cwd, sessionId)),
        onContextRestored: (info: { included: number; omitted: number }) => this.publish.side(sessionId, { kind: 'context-restored', ...info }),
      } : {}),
      ...(this.deps.orphanGroups ? { clientOptions: { groups: this.deps.orphanGroups } } : {}),
      ...this.deps.hostOptions?.(sessionId),
    });
    return host;
  }

  /** Not awaited: the record follows the open chat. */
  private describeContext(sessionId: string, cwd: string, host: AgyHost): void {
    void this.contexts?.describe(sessionId, cwd, this.appTools.shownServers(sessionId), () => this.hosts.get(sessionId) === host);
  }

  /** The file behind a panel row. null = no such row; undefined = not an Antigravity chat, which sends the caller to Claude's lookup,
   *  so a closed or failed one must never answer undefined. Every panel press asks here: no folder scan. Path from our scan only. */
  async contextFile(sessionId: string, kind: 'project' | 'user' | 'skill', id: string | undefined): Promise<string | null | undefined> {
    if (this.contexts?.knows(sessionId)) return this.contexts.file(sessionId, kind, id) ?? null;
    return this.hosts.has(sessionId) || this.known.has(sessionId) ? null : undefined;
  }

  /** Windows past their reset are left out. */
  usageForStatus(): AgyUsage | null { return pruneAgyUsage(this.deps.usage?.current() ?? null, (this.deps.now ?? Date.now)()); }

  /** Opening the usage or Settings card asks for newer numbers, only with a chat open or agy known signed in. Null = none came. The
   *  reader still asks at most once a minute. */
  async refreshUsage({ waitForMinute = true }: { waitForMinute?: boolean } = {}): Promise<AgyUsage | null> {
    if (!this.deps.usage) return null;
    if (this.hosts.size === 0 && this.observed.state !== 'ready') return this.usageForStatus();
    // A phone (`waitForMinute: false`) gets the last numbers at once; the newer reading reaches it through the status feed.
    if (!waitForMinute && !this.deps.usage.readingSoon()) { this.deps.usage.refresh(); return this.usageForStatus(); }
    return pruneAgyUsage(await this.deps.usage.soonestReading(), (this.deps.now ?? Date.now)());
  }

  /** The limits belong to an account that is gone. */
  forgetUsage(): void { this.deps.usage?.clear(); }

  /** A turn failed: blame the plan limit only if the numbers prove it. agy's answer on an empty plan was never recorded. */
  private async explainUsedUpPlan(sessionId: string, cwd: string, host: AgyHost): Promise<void> {
    const usage = this.deps.usage;
    if (!usage) return;
    const acts = host.actCount;
    // A fresh reading: old numbers could blame the limit after an upgrade or account change.
    const text = agyLimitMessage(agyGroupFor(await usage.nextReading(), host.modelName), (this.deps.now ?? Date.now)());
    // The reading can take a minute; no late error on a chat that moved on.
    if (!text || this.hosts.get(sessionId) !== host || host.actCount !== acts) return;
    const event = { type: 'session-error', sessionId, uuid: randomUUID(), timestamp: Date.now(), data: { text } } as TranscriptEvent;
    this.persistEvent(sessionId, cwd, event, host);
    this.publish.transcript(sessionId, event);
  }

  private readonly lastAcpId = new Map<string, string | null>();

  /** The agy conversation that first named each chat ('' = before this run): after a Clear agy names the new conversation, which
   *  must not rename the chat. */
  private readonly namedBy = new Map<string, string>();
  private takesTitle(sessionId: string, acpId: string | null): boolean {
    const by = this.namedBy.get(sessionId);
    if (by === undefined) { this.namedBy.set(sessionId, acpId ?? ''); return true; }
    return by === acpId;
  }

  private persistHeader(sessionId: string, opts: AgyCreateOptions, acpSessionId: string | null): Promise<void> {
    this.lastAcpId.set(sessionId, acpSessionId);
    const store = this.deps.store;
    return this.saving('chat header', store?.create({ v: 1, provider: 'antigravity', sessionId, acpSessionId, cwd: opts.cwd, ...(opts.modelId ? { model: opts.modelId } : {}), ...(opts.effort ? { effort: opts.effort } : {}), createdAt: Date.now() }), sessionId);
  }

  private persistEvent(sessionId: string, cwd: string, event: TranscriptEvent, host: AgyHost): void {
    const store = this.deps.store;
    if (!store) return;
    // Through the header change, not append: the store records the new id before the line, so a crash between the two forgets
    // rather than reopening cleared messages.
    if (event.type === 'context-clear') {
      const id = host.agySessionId;
      this.lastAcpId.set(sessionId, id);
      void this.saving('clear', store.updateHeader(cwd, sessionId, { acpSessionId: id }, event)
        .then(async (saved) => { if (!saved) await store.append(cwd, event); }), sessionId); // no readable header to change: keep at least the line
      return;
    }
    // A reseed after a crash changes the id; the header must follow.
    const acp = host.agySessionId;
    if (acp && this.lastAcpId.has(sessionId) && this.lastAcpId.get(sessionId) !== acp) {
      this.lastAcpId.set(sessionId, acp);
      void this.saving('session id', store.updateHeader(cwd, sessionId, { acpSessionId: acp }), sessionId);
    }
    void this.saving('transcript line', store.append(cwd, event), sessionId);
  }

  /** Only agy's own "Authentication required" is "signed out". */
  private createError(error: unknown): AgyCreateError {
    if (error instanceof AgyCreateError) return error;
    if (isSignedOut(error)) {
      this.observe('signed-out'); // agy's own answer; the ONLY thing that ever sets this state
      return new AgyCreateError('auth-required', 'Antigravity says you need to sign in.', agentWords(error));
    }
    const message = agentWords(error);
    // `spawn-failed` = the OS refused; `exited` = it ran and left.
    if (error instanceof AgyProcessError) {
      if (error.kind === 'spawn-failed') this.agyPath = null; // what was found may no longer be the program
      if (error.kind === 'folder-missing') return new AgyCreateError('folder-missing', message);
      return new AgyCreateError(error.kind === 'spawn-failed' ? 'spawn-failed' : error.kind === 'exited' ? 'crashed-on-start' : 'start-failed', message, error.stderrTail);
    }
    return new AgyCreateError('start-failed', message);
  }

  private observe(state: AgyStatusState): void {
    this.observed = { state, at: (this.deps.now ?? Date.now)() };
    if (state !== 'unknown') this.lastState?.note(state);
    if (state === 'signed-out' || state === 'not-installed') this.forgetUsage();
  }

  /** Never inferred or read from agy's credential files. */
  status(): AgyStatus { return this.observed; }

  /** Reads our own file and starts nothing. No second look after launch: the screens that show Antigravity ask. */
  async signedInLastTime(): Promise<boolean> { return await this.lastState?.signedIn() ?? false; }

  /** agy answered, so it is signed in; the answer also names its models. */
  private onSetup(setup: AcpSessionSetup, via: 'new' | 'resume'): void {
    this.observe('ready');
    this.listSignIn = this.signIn;
    // A resumed chat reports its own choice, not agy's default.
    void this.saving('model list', this.deps.modelCache?.record(setup, { keepCurrent: via === 'resume' }));
  }

  /** Never starts agy. */
  async savedModels(): Promise<{ data: AgyModelCacheData | null; probing: boolean }> {
    const data = await this.deps.modelCache?.read() ?? null;
    return { data, probing: !data && this.probing !== null };
  }

  /** For a screen that shows Antigravity. Only with no saved list, start agy once to ask, without waiting. A probe leaves an empty
   *  conversation in agy's history: never with a list, never twice at once, not again for PROBE_RETRY_MS after a failure. */
  async modelsNow(): Promise<{ data: AgyModelCacheData | null; probing: boolean }> {
    // A file lookup, awaited: the row must be greyed on this answer, not after someone picked it.
    const here = await this.findAgy();
    if (here && this.observed.state === 'not-installed') this.observe('unknown'); // installed since we looked
    const cache = this.deps.modelCache;
    if (!cache) return { data: null, probing: false };
    if (!here) return { data: await cache.read(), probing: false };
    const now = (this.deps.now ?? Date.now)();
    const saved = await cache.read();
    const failedRecently = !!this.probeFailedAt && now - this.probeFailedAt < PROBE_RETRY_MS;
    if (saved) {
      // signed-out / not-installed are re-asked here too, at most once per PROBE_RETRY_MS, never beside a starting chat.
      const s = this.observed;
      // Nothing asks at launch. Not awaited; a failed check leaves 'unknown', hence the retry wait.
      if (s.state === 'unknown' && !failedRecently) void this.account.status(true);
      const stale = (s.state === 'signed-out' || s.state === 'not-installed') && now - Math.max(s.at, this.probeFailedAt) >= PROBE_RETRY_MS;
      // A list from another sign-in is asked for again.
      const otherAccount = s.state === 'ready' && this.listSignIn !== this.signIn && !failedRecently;
      if (stale || otherAccount) this.startProbe(cache);
      return { data: saved, probing: false };
    }
    if (!failedRecently) this.startProbe(cache);
    return { data: null, probing: this.probing !== null };
  }

  /** One at a time, never beside a starting chat. */
  private startProbe(cache: AgyModelCache): void {
    if (!this.probing && this.opening.size === 0) this.probing = this.probe(cache).finally(() => { this.probing = null; });
  }

  /** A short-lived `agy acp` belonging to no chat. Only finding the program can fail. */
  private async openHelperClient(id: string): Promise<AgyAcpClient> {
    const agyPath = await this.resolveAgy();
    const extra = this.deps.hostOptions?.(id);
    const options: AgyClientOptions = {
      cwd: os.tmpdir(), binaryPath: agyPath, ...(this.deps.orphanGroups ? { groups: this.deps.orphanGroups } : {}), ...(extra?.clientOptions ?? {}),
    };
    return extra?.clientFactory ? extra.clientFactory(options) : new AgyAcpClient(options);
  }

  /** Never throws. */
  private async probe(cache: AgyModelCache): Promise<AgyModelCacheData | null> {
    let client: AgyAcpClient | null = null;
    const signIn = this.signIn;
    try {
      client = await this.openHelperClient('__agy-model-probe__');
      await client.initialize();
      const setup = await client.newSession(os.tmpdir());
      if (signIn !== this.signIn) return null; // signed in or out meanwhile: this answer is about the sign-in before
      this.observe('ready');
      this.listSignIn = signIn;
      const data = await cache.record(setup);
      // Zero models records nothing; without this every picker open would spawn agy again.
      if (!data) this.probeFailedAt = (this.deps.now ?? Date.now)();
      // Else agy keeps the empty conversation as live.
      const closing = client.closeSession(setup.sessionId).catch(() => { /* benign: the process is killed next either way */ });
      await atMost(closing, PROBE_CLOSE_WAIT_MS);
      return data;
    } catch (error) {
      if (signIn !== this.signIn) return null;
      const known = this.createError(error); // records a signed-out answer; every other failure only means "no list yet"
      // A lookup costs nothing, and an install should be noticed at once.
      if (known.code !== 'not-installed') this.probeFailedAt = (this.deps.now ?? Date.now)();
      this.deps.log?.('antigravity model probe failed', { error: failureKind(error) });
      return null;
    } finally {
      await client?.close().catch(() => { /* benign: it is going away either way */ });
    }
  }

  /** Never throws. `attachments` are never part of the line shown. */
  noteForNextMessage(sessionId: string, note: string): void { this.hosts.get(sessionId)?.noteForNextMessage(note); }

  async send(sessionId: string, text: string, attachments: AcpContentBlock[] = [], files: string[] = [], sendId?: string): Promise<AgySendResult> {
    const host = this.hosts.get(sessionId);
    if (!host) return { status: 'not-sent', reason: 'This Antigravity chat is not running.' };
    // agy refuses messages while a card waits, so refuse before a bubble flashes on every screen.
    if (host.currentState === 'running' && this.cardWaits(sessionId)) return { status: 'not-sent', reason: 'A card in this chat is waiting for an answer.', refused: true, cardWaiting: true };
    const result = await host.send(text, attachments, files, sendId);
    // The card opened while the message was on its way.
    return result.status === 'not-sent' && result.refused && !result.signedOut && this.cardWaits(sessionId) ? { ...result, cardWaiting: true } : result;
  }

  private cardWaits(sessionId: string): boolean { return this.permissions.cardShown(sessionId) || this.questions.pendingEventsFor(sessionId).length > 0; }

  /** Never throws. */
  compact(sessionId: string, focus?: string): Promise<AgyControlResult> {
    return this.hosts.get(sessionId)?.compact(focus) ?? Promise.resolve({ ok: false, reason: 'not-live' });
  }

  /** Never throws. */
  clear(sessionId: string): Promise<AgyControlResult> {
    return this.hosts.get(sessionId)?.clear() ?? Promise.resolve({ ok: false, reason: 'not-live' });
  }

  /** Live, mid-turn too; on success the saved header follows. `detail` is agy's words. */
  async setModel(sessionId: string, modelId: string): Promise<SetResult> {
    const host = this.hosts.get(sessionId);
    if (!host) return { status: 'failed', reason: 'not-live' };
    const result = await host.setModel(modelId);
    if (!result.ok) return { status: 'failed', reason: 'error', detail: result.reason };
    await this.saveChoice(sessionId, host, { model: modelId });
    return { status: 'switched' };
  }

  /** The level is saved only because the person chose it. */
  async setEffort(sessionId: string, level: string): Promise<SetResult> {
    const host = this.hosts.get(sessionId);
    if (!host) return { status: 'failed', reason: 'not-live' };
    const result = await host.setEffort(level);
    if (!result.ok) return { status: 'failed', reason: 'error', detail: result.reason };
    await this.saveChoice(sessionId, host, { effort: host.chosenEffort ?? level });
    return { status: 'switched' };
  }

  /** The saved copy follows via onModeChange once agy confirms. */
  async setMode(sessionId: string, mode: string): Promise<SetResult> {
    const host = this.hosts.get(sessionId);
    if (!host) return { status: 'failed', reason: 'not-live' };
    const result = await host.setMode(mode);
    if (result.ok) return { status: 'switched' };
    // "Try again" cannot help an ended process; the next message restarts it.
    return result.notRunning ? { status: 'failed', reason: 'not-live' } : { status: 'failed', reason: 'error', detail: result.reason };
  }

  private async saveChoice(sessionId: string, host: AgyHost, patch: { model?: string; effort?: string }): Promise<void> {
    const cwd = this.cwds.get(sessionId);
    if (!cwd || !this.deps.store) return;
    // agy may have reset the level on a family switch; save one the chat really has.
    const effort = patch.effort ?? host.chosenEffort;
    await this.saving('model choice', this.deps.store.updateHeader(cwd, sessionId, { ...patch, ...(effort ? { effort } : {}) }), sessionId);
  }

  /** False = not an open Antigravity ask (the caller tries the next router). */
  respondPermission(requestId: string, decision: Record<string, unknown>): boolean { return this.permissions.respond(requestId, decision) || this.questions.respond(requestId, decision); }

  /** False when nothing was running. */
  stop(sessionId: string): boolean {
    const stopped = this.hosts.get(sessionId)?.stop() ?? false;
    // The host already answered agy `cancelled`.
    if (stopped) this.closeCards(sessionId);
    return stopped;
  }

  /** Idempotent. */
  async destroy(sessionId: string): Promise<void> {
    const opening = this.opening.get(sessionId);
    if (opening) opening.closed = true;
    // Before the host check: a failed resume has no host but has a record.
    this.known.delete(sessionId);
    this.contexts?.forget(sessionId);
    const host = this.hosts.get(sessionId);
    if (!host) return;
    this.hosts.delete(sessionId);
    // Else a waiting read starts agy after the last chat closed.
    if (this.hosts.size === 0) this.deps.usage?.stopWaiting();
    // Secrets stop working now; removing the file is awaited below.
    const toolsGone = this.appTools.forget(sessionId);
    const cwd = this.cwds.get(sessionId);
    this.cwds.delete(sessionId);
    // Host first: it answers open asks `cancelled` before closing the pipe.
    await host.destroy();
    await toolsGone;
    this.closeCards(sessionId);
    // Its last streamed part is still merging in the store.
    this.lastAcpId.delete(sessionId);
    this.namedBy.delete(sessionId);
    if (cwd && this.deps.store) await this.deps.store.flush(cwd, sessionId).catch(() => { /* benign: logged by the write itself on the next read; nothing more to do at close */ });
  }

  /** App quit; one failure never skips the rest. */
  async destroyAll(): Promise<void> {
    for (const mark of this.opening.values()) mark.closed = true;
    const ids = [...this.hosts.keys()];
    this.deps.usage?.dispose();
    this.installStop.abort();
    await Promise.all([this.installing?.catch(() => undefined /* benign: the installer's own answer is no longer wanted */), this.account.cancelSignIn(), ...ids.map((id) => this.destroy(id).catch(() => { /* benign: the host's own destroy swallows its close errors */ }))]);
  }
}

// AgyManager: the main process's one owner of every live Antigravity (`agy`) chat. It holds a Map<sessionId, AgyHost>,
// resolves the `agy` program once, and turns each host's callbacks into the publishes the rest of the app already
// understands (transcript events, hook events for permission cards, side updates). Nothing here touches IPC, Electron
// or the PTY worker: the publishers are injected, so the whole thing is unit-testable against the fake agy.
// WHY a manager above AgyHost: the host is one chat; the app needs "create / send / stop / destroy by
// session id" and "destroy everything at quit", exactly what NativeSessionHost is for the native provider.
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
import { AUTO_NAME_MAX, shortenPathTokens, stripLeadingAttachmentPaths } from '../conversations/naming-core';
import { AgyModelCache, parseAgyModels, type AgyModelCacheData } from './model-cache';
import type { AcpContentBlock, AcpSessionSetup } from './acp-types';
import type { AgyStore, AgyStoreEntry } from './store';
import type { AgyOrphanGroups } from './orphan-groups';
import type { AgyUsageReader } from './usage';
import { agyGroupFor, agyLimitMessage, pruneAgyUsage, type AgyUsage } from '../../shared/agy-usage';
import type { HookEvent, SessionContext, TranscriptEvent } from '../../shared/types';
import { AgyContextKeeper, planOf, type AgyContextDeps } from './context-keeper';
import { listAgyPlugins } from './plugin-list';

/**
 * Why a chat could not start. `auth-required` ONLY when agy's own ACP answer said so (JSON-RPC -32000); a spawn or
 * handshake failure is `start-failed` with agy's own words, never a guessed cause. `not-installed` = no `agy` on this
 * computer's PATH (found before anything is spawned). `no-saved-chat` = resume found no saved copy of the chat in our lane.
 */
const AGY_INSTALL_TEST_COPY_MESSAGE = "This is a test copy of YouCoded, so it can't install Antigravity on this computer.";

/** The file is there and may be run. */
const runnable = (file: string): Promise<boolean> => fs.promises.access(file, fs.constants.X_OK).then(() => true, () => false);

export class AgyCreateError extends Error {
  constructor(readonly code: AgyErrorCode, message: string, readonly detail = '') {
    super(message);
    this.name = 'AgyCreateError';
  }
}

/**
 * A second create/resume for a chat that is already open. WHY its own class: the caller tears a failed start down, and tearing down
 * for THIS failure would destroy the healthy chat that is already running under the same id.
 */
class AgyAlreadyOpenError extends AgyCreateError {
  constructor() { super('start-failed', 'This Antigravity chat is already open.'); this.name = 'AgyAlreadyOpenError'; }
}

/** Should the caller destroy the chat's host and record after a failed create/resume? Never for already-open (the live chat is not ours to kill). */
export function shouldTearDownAfterFailedStart(error: unknown): boolean { return !(error instanceof AgyAlreadyOpenError); }

/** Where the manager's output goes. Every one is injected (the app wires them to the existing channels). */
export interface AgyPublishers {
  transcript(sessionId: string, event: TranscriptEvent): void;
  /** A hook-shaped event: PermissionRequest / PermissionResolved / PermissionExpired (the shape native publishes). */
  hook(event: HookEvent): void;
  side(sessionId: string, update: AgyChatUpdate): void;
  state?(sessionId: string, state: AgyHostState): void;
  /** A compaction began, or ended without a summary line. A successful one ends with its `compact-summary` transcript event. */
  compaction?(sessionId: string, phase: AgyCompactionPhase): void;
  /** The plan's limits changed (usageForStatus has the new ones). App-wide, not per chat. */
  usage?(): void;
  /** "What the assistant was given" for one chat, whenever what it would show changed (context-keeper.ts). */
  context?(sessionId: string, context: SessionContext): void;
}

/** Accepting, checking, installing and removing the reporter plugin, for the app's notice and settings. */
export type AgyReporterControls = Pick<AgyReporterPlugin, 'accept' | 'notice' | 'status' | 'install' | 'remove'>;

export interface AgyManagerDeps {
  /** Optional at construction: createRuntime builds the manager before the door that owns the real publishers exists; `bindPublishers` fills them in. */
  publish?: AgyPublishers;
  /** A PATH lookup to use instead of the app's own (tests). Returns the bare name when not found. Wins over `findProgram`. */
  resolveCommand?: (command: string) => string;
  /** Default: `install.ts` findAgyProgram, the app's PATH and then Google's install folder. Resolves the bare name when not found. */
  findProgram?: () => Promise<string>;
  /** Runs Google's installer (default `install.ts` runAgyInstaller). `stop` = the app is closing. Tests give a fake one. */
  installer?: (stop: AbortSignal) => Promise<AgyInstallResult>;
  /** Default: this computer's (tests). Decides where the in-app install is offered. */
  platform?: NodeJS.Platform;
  /** Saved "Always allow" rules (the app wires its PermissionStore). Absent = no remembered rules: every ask is a card. */
  rules?: Pick<AgyPermissionDeps, 'rulesFor' | 'remember'>;
  /** The app's own data folder (keeps the tool servers' name ending). Absent = a new ending each run (unit tests). */
  dataDir?: string;
  /** False only in the installed app (account.ts agyAccountLocked): anything else may not sign this computer in to or out of Antigravity. */
  accountLocked?: boolean;
  /** Our own copy of every chat (header + events). Absent = nothing is persisted (unit tests of unrelated behaviour). */
  store?: AgyStore;
  /** Crash backstop for agy's tool children (see orphan-groups.ts). Absent = none (unit tests of unrelated behaviour). */
  orphanGroups?: AgyOrphanGroups;
  /** Where the models agy offered are kept between runs. Absent = no cache (unit tests of unrelated behaviour). */
  modelCache?: AgyModelCache;
  /** Where the last observation is kept between runs (last-state.ts). Absent = nothing is remembered (unit tests of unrelated behaviour). */
  lastStateFile?: string;
  /** Keeps the user's Claude skills imported into Antigravity. Absent = chats start without a sync (unit tests). */
  skills?: Pick<AgySkillsSync, 'beforeChat' | 'noteSkillsChanged'> & Partial<Pick<AgySkillsSync, 'status'>>;
  /** Reads the plan's 5-hour and weekly limits, one for the whole app (usage.ts). Absent = never read (unit tests of unrelated behaviour). */
  usage?: AgyUsageReader;
  /** The plugin that reports on sub-agents and web searches, and the channel it reports on. Absent = chats run without it (unit tests). */
  reporter?: { plugin: Pick<AgyReporterPlugin, 'beforeChat'> & AgyReporterControls; channel: Pick<AgyReportChannel, 'open'> };
  /** "What the assistant was given": the disk scan (the app runs it in the discovery worker) and, optionally, how agy's plugin list is
   *  read (default: `agy plugin list --json`) and the home agy runs with. Absent = no record is made (unit tests of unrelated behaviour). */
  context?: Pick<AgyContextDeps, 'scan'> & Partial<Pick<AgyContextDeps, 'listPlugins' | 'home'>>;
  /** Clock for status stamps and the probe's retry gap (tests). */
  now?: () => number;
  log?: AgyPermissionDeps['log'];
  /** Extra host options per chat — tests use it to run the fake agy. Never set in the app. */
  hostOptions?: (sessionId: string) => Partial<AgyHostOptions>;
}

/**
 * What we have OBSERVED about Antigravity, never inferred and never read from a credential file:
 * `ready` = a start, resume or probe just succeeded; `signed-out` = agy itself answered JSON-RPC -32000 (authentication required);
 * `not-installed` = no runnable `agy` was found; `unknown` = nothing observed yet. The latest observation wins.
 */
export type AgyStatusState = 'ready' | 'signed-out' | 'not-installed' | 'unknown';
export interface AgyStatus { state: AgyStatusState; at: number }

/** After a question to agy failed (its models, or whether it is signed in), no picker open starts it again for this long. The same wait as
 *  ChatGPT's model list after a failure. */
const PROBE_RETRY_MS = MODELS_RETRY_MS;
/** Closing the probe's own conversation is a courtesy; never wait longer than this for agy to answer it. */
const PROBE_CLOSE_WAIT_MS = 2000;

/** The answer to a live model/effort switch: `detail` is agy's own message when it refused. */
type SetResult = { status: 'switched' } | { status: 'failed'; reason: 'not-live' | 'error'; detail?: string };

/** `modelId` = the family id the person chose; `effort` = the level they chose. Neither given = agy's own defaults, nothing is set. */
export interface AgyCreateOptions { cwd: string; modelId?: string; effort?: string; mode?: string }

export class AgyManager {
  private readonly hosts = new Map<string, AgyHost>();
  private readonly cwds = new Map<string, string>();
  /** Every chat this run started or reopened (until it is closed): the Antigravity chats a panel row can belong to. */
  private readonly known = new Set<string>();
  private readonly permissions: AgyPermissions;
  private readonly questions: AgyQuestions;
  private readonly appTools: AgyAppTools;
  private agyPath: Promise<string> | null = null;
  private installing: Promise<AgyInstallResult> | null = null;
  /** Aborted at quit: a running installer is ended whole (install.ts), never left behind. */
  private readonly installStop = new AbortController();
  private observed: AgyStatus = { state: 'unknown', at: 0 };
  private readonly lastState: AgyLastState | null;
  private probing: Promise<AgyModelCacheData | null> | null = null;
  private probeFailedAt = 0;
  /**
   * Chats being created/resumed right now. WHY kept: a status re-check must never spawn a second agy beside a chat that is starting, and a
   * chat closed before its host exists has nothing for destroy() to find, so the close is noted here and the start gives up.
   */
  private readonly opening = new Map<string, { closed: boolean }>();
  // WHY a swappable sink: output before the door binds is dropped, never thrown (a chat cannot exist before create() is called by that door).
  private publish: AgyPublishers;
  /** Each chat's "What the assistant was given" record. WHY in the manager: it sees every side update and every start of each chat. */
  private readonly contexts: AgyContextKeeper | null;

  constructor(private readonly deps: AgyManagerDeps) {
    this.lastState = deps.lastStateFile ? new AgyLastState(deps.lastStateFile, deps.log) : null;
    this.publish = deps.publish ?? { transcript: () => undefined, hook: () => undefined, side: () => undefined };
    if (deps.usage) deps.usage.onChange = () => this.publish.usage?.();
    this.appTools = new AgyAppTools({ dataDir: deps.dataDir, log: deps.log });
    const ctx = deps.context;
    this.contexts = ctx ? new AgyContextKeeper({
      scan: ctx.scan, ...(ctx.home ? { home: ctx.home } : {}),
      // WHY the chats' own `agy`: the list must come from the very program that runs them.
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

  /** Expire every card (permission or question) still open for a chat that ended, stopped or went idle. */
  private closeCards(sessionId: string): void { this.permissions.cancelSession(sessionId); this.questions.cancelSession(sessionId); }

  /** This computer's Antigravity sign-in (Settings and every chat's card share it). */
  readonly account = new AgyAccount({
    open: () => this.openHelperClient('__agy-account__'),
    observed: () => this.observed.state,
    signedInLastTime: () => this.signedInLastTime(),
    observe: (state) => {
      this.observe(state);
      if (state !== 'ready') return;
      this.probeFailedAt = 0; // WHY: the model list that could not be fetched while signed out may be asked for again at once
      // WHY only with a chat open and no numbers: accountChanged dropped the old account's. With no chat, the Settings card asks itself on open (refreshUsage).
      if (this.hosts.size > 0 && !this.deps.usage?.current()) this.deps.usage?.refresh();
    },
    checkFailed: () => { this.probeFailedAt = (this.deps.now ?? Date.now)(); },
    busy: () => this.opening.size > 0 || this.probing !== null,
    accountChanged: () => this.accountChanged(),
    // WHY locked unless told otherwise: forgetting to say so must never let a test copy change the real sign-in.
    locked: () => this.deps.accountLocked !== false,
    installHere: () => inAppInstallHere(this.deps.platform ?? process.platform),
    log: (message, data) => this.deps.log?.(message, data as Record<string, unknown>),
  });

  /** Signed in or out: whatever belonged to the sign-in that was there before is let go of, everywhere at once. */
  private accountChanged(): void {
    this.signIn += 1;
    for (const host of this.hosts.values()) host.reconnectForNextMessage();
    this.forgetUsage();
  }
  /** Which sign-in we are on, and which one the saved model list came from: another account may be offered other models. */
  private signIn = 0;
  private listSignIn = 0;

  /** The door (ipc-handlers) hands over the real publishers once it has them. */
  bindPublishers(publish: AgyPublishers): void { this.publish = publish; }

  /** The door also hands over how YouCoded's own tools are set up for a chat. Unbound = chats start without them. */
  bindAppTools(attach: AttachAppTools): void { this.appTools.bind(attach); }
  /** At launch: remove tool settings a crashed run left behind. */
  sweepToolFiles(): Promise<void> { return this.appTools.sweep(); }

  /** At launch: end tool children a crashed run left behind. Never throws (it is a backstop, not a gate). */
  sweepOrphans(): Promise<number[]> { return this.deps.orphanGroups?.sweepStale().catch(() => [] /* benign: a backstop sweep that fails leaves exactly what a missing one would */) ?? Promise.resolve([]); }

  /** Every saved chat in our lane (the Resume list's Antigravity rows). Empty when no store is wired. */
  listSaved(): Promise<AgyStoreEntry[]> { return this.deps.store ? this.deps.store.list() : Promise.resolve([]); }

  /** What our own saved copy can call a chat: the name Antigravity gave it, else its opening words (what a resumed built-in chat shows too). */
  async savedName(sessionId: string): Promise<{ title?: string; opening?: string }> {
    const store = this.deps.store;
    const saved = store ? await store.locate(sessionId) : null;
    if (!store || !saved) return {};
    if (saved.title) return { title: saved.title };
    const first = (await store.readEvents(saved.cwd, sessionId)).find((e) => e.type === 'user-message');
    const opening = shortenPathTokens(stripLeadingAttachmentPaths(String((first?.data as { text?: unknown } | undefined)?.text ?? ''))).trim().slice(0, AUTO_NAME_MAX);
    return opening ? { opening } : {};
  }

  /**
   * The lane file for one chat (the history pager reads it), or null when we hold no saved copy. The still-merging streamed part
   * is written first so a page asked mid-reply includes it. A live chat's folder is known in memory; a closed one is found by id.
   */
  async transcriptPathFor(sessionId: string): Promise<string | null> {
    const store = this.deps.store;
    if (!store) return null;
    const liveCwd = this.cwds.get(sessionId);
    if (liveCwd) { await store.flush(liveCwd, sessionId).catch(() => { /* benign: the page still shows what reached disk */ }); return store.pathFor(liveCwd, sessionId); }
    return (await store.locate(sessionId))?.path ?? null;
  }

  /** True while a turn is running in this chat. A chat that is not open counts as idle (nothing can still be running in it). */
  isRunning(sessionId: string): boolean { return this.hosts.get(sessionId)?.currentState === 'running'; }

  /** True while this session id is an Antigravity chat the manager owns (an in-memory check, safe per event). */
  has(sessionId: string): boolean { return this.hosts.has(sessionId); }

  /**
   * Find `agy`. The PATH search is done once; after that each use only checks that the program found is still there and runnable, and looks
   * again when it is not. WHY: Antigravity removed, moved or reinstalled while the app runs must read "not installed", or be found in its new
   * place, without a restart (a failed lookup is not remembered either).
   * WHY an absolute path handed to every host: the client then never repeats the PATH search per chat.
   */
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
      // WHY Google's install folder too (findAgyProgram): on Windows it is not on the app's PATH until a restart, and an install made
      // while the app is open (ours below, or the person's in a terminal) must be found at once.
      const found = this.deps.resolveCommand ? this.deps.resolveCommand('agy') : await (this.deps.findProgram ?? findAgyProgram)();
      // resolveCommand answers the bare name when nothing was found.
      if (!path.isAbsolute(found)) throw new AgyCreateError('not-installed', 'Antigravity (agy) is not installed on this computer.');
      if (!await runnable(found)) throw new AgyCreateError('not-installed', 'Antigravity (agy) was found but cannot be run.', found);
      return found;
    })().catch((error) => {
      this.agyPath = null;
      // WHY here: the lookup itself is the observation; nothing else can say "not installed".
      if (error instanceof AgyCreateError && error.code === 'not-installed') this.observe('not-installed');
      throw error;
    });
    return this.agyPath;
  }

  /** The resolved `agy` path, or null when it is not installed. Never throws; the skills sync uses the same lookup as chats. */
  findAgy(): Promise<string | null> { return this.resolveAgy().catch(() => null /* benign: not installed is an answer (null), already recorded as the observed status */); }

  /**
   * Install Antigravity with Google's own installer (install.ts), as Claude Code's card installs Claude Code. Two presses (Settings and
   * the welcome screen, or two windows) share one run. Nothing runs when it is already there.
   * WHY refused in a test copy: the program goes into the computer's own folders, exactly what a dev window must not change (account.ts).
   */
  async install(opts: { noticeAccepted?: boolean } = {}): Promise<AgyInstallResult> {
    // WHY refused where Google has no installer (install.ts inAppInstallHere); those screens link Google's page instead.
    if (!inAppInstallHere(this.deps.platform ?? process.platform)) return { success: false, error: "YouCoded can't install Antigravity on this system. Install it from Google's page." };
    if (this.deps.accountLocked !== false) return { success: false, error: AGY_INSTALL_TEST_COPY_MESSAGE };
    // WHY the notice first, as before a first chat: installing accepts Google's terms (their preamble), which the notice links. Accepted here
    // = remembered for the computer, so it is not asked again before the first chat.
    try { await this.requireNotice(opts.noticeAccepted === true); }
    catch (error) {
      if (error instanceof AgyCreateError && error.code === 'notice-required') return { success: false, notice: 'required', plugin: error.detail === 'plugin' };
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
    // WHY one run shared, and cleared only when the installer has really ended (install.ts ends its whole process group): Try again never
    // starts a second installer beside a running one.
    this.installing ??= this.runInstall().finally(() => { this.installing = null; });
    return this.installing;
  }

  private async runInstall(): Promise<AgyInstallResult> {
    if (await this.findAgy()) return { success: true };
    const result = await (this.deps.installer ?? ((stop) => runAgyInstaller({ stop })))(this.installStop.signal);
    if (!result.success) return result;
    const found = await this.findAgy();
    if (!found) return { success: false, error: "Antigravity's installer finished, but YouCoded still can't find or run the program." };
    // WHY unknown, not ready: it is installed, but whether anyone is signed in is only known once agy is asked (account.status refresh).
    this.observe('unknown');
    return { success: true };
  }

  /** The saved result of the last skills import (null before any Antigravity chat). Reads one small file; starts nothing. */
  skillsStatus(): Promise<import('../../shared/agy-skills-status').AgySkillsStatus | null> { return this.deps.skills?.status?.() ?? Promise.resolve(null); }

  /** Claude's enabled skills changed: bring Antigravity's copy up to date (a no-op until an Antigravity chat has ever started). */
  noteSkillsChanged(): void { this.deps.skills?.noteSkillsChanged(); }

  /** For the app's notice and settings. Nothing is installed until `accept()` has been called once. */
  get reporterPlugin(): AgyReporterControls | null { return this.deps.reporter?.plugin ?? null; }

  /** The first-use notice as every screen needs it (status:data carries it). Reads one small file. */
  async notice(): Promise<AgyNotice> { return await this.deps.reporter?.plugin.notice() ?? { needed: false, plugin: false }; }

  /**
   * Refuses to go on until this computer's first-use notice was accepted. `acceptedNow` = the person just did, on the screen that asks for
   * this chat (the computer's own, a phone's or a browser's): it counts for the computer from here on.
   */
  async requireNotice(acceptedNow = false): Promise<void> {
    if (acceptedNow) await this.deps.reporter?.plugin.accept();
    const { needed, plugin } = await this.notice();
    if (needed) throw new AgyCreateError('notice-required', 'The notice about Antigravity chats has not been accepted on this computer.', plugin ? 'plugin' : '');
  }

  /**
   * WHY awaited here, before the chat opens: a new chat should already have the user's skills. beforeChat has its own hard
   * time limit, so a slow import never holds the chat back (it keeps running and the next start retries).
   */
  private async syncSkills(): Promise<void> {
    // WHY first: `agy plugin` commands run one at a time, and a long skills import would use up this one's short time limit.
    await this.deps.reporter?.plugin.beforeChat(); // never rejects and has its own time limit, as below
    try { await this.deps.skills?.beforeChat(); }
    catch (e) { this.deps.log?.('antigravity skills sync before a chat failed', { error: failureKind(e) }); }
  }

  /** Start a chat. Throws AgyCreateError; on any failure nothing is left registered or running. */
  async create(sessionId: string, opts: AgyCreateOptions): Promise<{ agySessionId: string | null }> {
    return this.whileOpening(sessionId, (tools) => this.createChat(sessionId, opts, tools));
  }

  /** Runs one start. `tools` sets the chat's tools up, or throws when the chat was closed at any point since the start began. */
  private async whileOpening<T>(sessionId: string, start: (tools: (cwd: string) => Promise<AgyChatTools>) => Promise<T>): Promise<T> {
    if (this.hosts.has(sessionId) || this.opening.has(sessionId)) throw new AgyAlreadyOpenError();
    this.known.add(sessionId);
    const mark = { closed: false };
    this.opening.set(sessionId, mark);
    try {
      await this.requireNotice(); // WHY here too (the door asks first, ipc-handlers.ts): nothing that starts or reopens a chat may go around it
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
    // WHY registered before start(): destroy()/destroyAll() during the (slow) handshake must find and close it.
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

  /**
   * Re-open a saved chat under its own id (an app restart, the Resume list, destroy-then-resume). Order, from agy's own answers:
   * session/resume, else session/load, else (agy no longer has the conversation) a NEW agy session seeded from our saved copy.
   * Throws AgyCreateError; a signed-out answer is `auth-required`, never mistaken for "gone" (the conversation may still exist).
   */
  async resume(sessionId: string, opts: { modelId?: string; effort?: string } = {}): Promise<{ agySessionId: string | null; via: 'resume' | 'load' | 'reseed'; cwd: string }> {
    return this.whileOpening(sessionId, (tools) => this.resumeChat(sessionId, opts, tools));
  }

  private async resumeChat(sessionId: string, opts: { modelId?: string; effort?: string }, tools: (cwd: string) => Promise<AgyChatTools>): Promise<{ agySessionId: string | null; via: 'resume' | 'load' | 'reseed'; cwd: string }> {
    const store = this.deps.store;
    const saved = store ? await store.locate(sessionId) : null;
    if (!store || !saved) throw new AgyCreateError('no-saved-chat', 'YouCoded has no saved copy of this Antigravity chat.');
    await this.resolveAgy();
    await this.syncSkills();
    const modelId = opts.modelId ?? saved.model;
    // WHY the level is independent of the family: a person can choose only a level on agy's default family; resume re-applies just that.
    const effort = opts.effort ?? saved.effort;
    const create: AgyCreateOptions = { cwd: saved.cwd, ...(modelId ? { modelId } : {}), ...(effort ? { effort } : {}), ...(saved.mode ? { mode: saved.mode } : {}) };
    const said = buildReseed(await store.readEvents(saved.cwd, sessionId));
    // WHY the saved chat's own folder: the comment tools are confined to the folder the chat really runs in.
    const host = this.makeHost(sessionId, create, await tools(saved.cwd), said !== null);
    this.hosts.set(sessionId, host);
    this.cwds.set(sessionId, saved.cwd);
    if (saved.title) this.namedBy.set(sessionId, '');
    try {
      // WHY the host's own way back: the same one a chat whose process ended takes (its reseed reads the saved copy, makeHost).
      const via = await host.reopen(saved.acpSessionId ?? null);
      if (this.hosts.get(sessionId) !== host) throw new AgyCreateError('start-failed', 'This Antigravity chat was closed while it was opening.');
      this.lastAcpId.set(sessionId, host.agySessionId);
      if (via === 'reseed' && host.agySessionId) await store.updateHeader(saved.cwd, sessionId, { acpSessionId: host.agySessionId });
      // WHY saved here (review fix): a family or level chosen on the unopened chat's chip arrives as these options. Like a live
      // choice (setModel/setEffort) it must survive the next reopen, so the header follows. WHY only what agy took (re-review R2):
      // reopen reports a refused family as a notice and goes on, and a live switch saves only on success; saving a refused family
      // would retry it (and repeat the notice) on every later reopen. An ordinary resume passes neither and writes nothing.
      const tookModel = !!opts.modelId && host.familyId === opts.modelId;
      const tookEffort = !!opts.effort && host.levelId === opts.effort;
      if (tookModel || tookEffort) await this.saveChoice(sessionId, host, { ...(tookModel ? { model: opts.modelId } : {}), ...(tookEffort ? { effort: opts.effort } : {}) });
      this.describeContext(sessionId, saved.cwd, host);
      return { agySessionId: host.agySessionId, via, cwd: saved.cwd };
    } catch (error) {
      // WHY namedBy too: it was set before the attempt (a title agy sends while the chat opens must not rename it); a failed open keeps nothing.
      // WHY the context record is NOT forgotten here: a chat whose resume failed stays on screen with the record it showed before, and
      // its rows must still resolve through Antigravity's own files (never Claude's lookup). destroy() forgets it when the chat closes.
      if (this.hosts.get(sessionId) === host) { this.hosts.delete(sessionId); this.cwds.delete(sessionId); this.namedBy.delete(sessionId); await this.appTools.forget(sessionId); }
      await host.destroy();
      throw this.createError(error);
    }
  }

  /** One save, to its end. WHY a failure is logged and never thrown: the chat must keep working. */
  private async saving(what: string, work: Promise<unknown> | undefined, sessionId?: string): Promise<void> {
    try { await work; } catch (e) { this.deps.log?.(`antigravity ${what} could not be saved`, { ...(sessionId ? { sessionId } : {}), error: failureKind(e) }); }
  }

  /**
   * One AgyHost wired to the publishers AND to our own store. WHY the store sits here, between the host and the publish:
   * every event the screen sees (the user's own line, streamed text, tools, turn ends) is written first, so what a restart
   * reads back is what was shown. A write failure is logged, never thrown: the chat must keep working.
   */
  private makeHost(sessionId: string, opts: AgyCreateOptions, tools: AgyChatTools, hadMessages = false): AgyHost {
    this.contexts?.reset(sessionId);
    const host: AgyHost = new AgyHost({
      // WHY looked up at each start of agy, not once for the chat: an open chat whose agy was reinstalled elsewhere goes on with the new one.
      sessionId, cwd: opts.cwd, agyPath: () => this.resolveAgy(), tools, hadMessages, ...(opts.modelId ? { modelId: opts.modelId } : {}), ...(opts.effort ? { effort: opts.effort } : {}), ...(opts.mode ? { modeId: opts.mode } : {}),
      onModeChange: (mode) => { void this.saving('mode', this.deps.store?.updateHeader(opts.cwd, sessionId, { mode }), sessionId); },
      onTranscriptEvent: (event) => { this.persistEvent(sessionId, opts.cwd, event, host); this.publish.transcript(sessionId, event); },
      onSideUpdate: (update) => {
        // WHY every update passes the keeper: the model, effort, mode, window and offered commands are part of what the chat was given.
        this.contexts?.noteSide(sessionId, update as Parameters<AgyContextKeeper['noteSide']>[1]);
        if (update.kind === 'title') {
          if (!this.takesTitle(sessionId, host.agySessionId)) return;
          void this.saving('title', this.deps.store?.updateHeader(opts.cwd, sessionId, { title: update.title }), sessionId);
        }
        this.publish.side(sessionId, update);
      },
      onCompaction: (phase) => this.publish.compaction?.(sessionId, phase),
      // WHY: the user's line is shown and saved when the message is sent; if agy then refuses it, take it back out of our copy and tell the screen.
      onUndelivered: (info) => {
        if (this.deps.store) void this.deps.store.retract(opts.cwd, sessionId, info.uuid).catch((e) => this.deps.log?.('antigravity refused message could not be removed from the saved copy', { sessionId, error: failureKind(e) }));
        this.publish.side(sessionId, { kind: 'message-undelivered', ...info });
      },
      onStateChange: (state) => {
        // WHY: a dead process already answered its open asks `cancelled`; the cards must clear too.
        // WHY idle too: a turn that ended (or was stopped) with a card still open leaves a card nobody can use; expire it.
        if (state === 'dead' || state === 'idle') this.closeCards(sessionId);
        // WHY idle: a chat that has just opened and a turn that has just ended are the two moments the limits may have moved. Never awaited.
        if (state === 'idle') this.deps.usage?.refresh();
        this.publish.state?.(sessionId, state);
      },
      onSignedOut: () => this.observe('signed-out'),
      onTurnFailed: () => { void this.explainUsedUpPlan(sessionId, opts.cwd, host); },
      onPermissionRequest: (ask) => { void this.permissions.onAsk(sessionId, ask); },
      onAskExpired: (requestId) => this.permissions.expire(requestId),
      onQuestion: (ask) => this.questions.onAsk(sessionId, ask),
      // WHY not from an outdated process: the sign-in changed while it was starting, so its answer is about the one before.
      onSetup: (setup, via) => {
        if (host.outdated) return;
        // WHY inside the same check: an outdated process's plan name is about the sign-in before, like its model list.
        this.contexts?.noteEngine(sessionId, { version: host.agentVersion, plan: planOf(setup) });
        this.onSetup(setup, via);
      },
      onDrift: (what, data) => this.deps.log?.(`antigravity: ${what}`, { sessionId, ...data }),
      ...(this.deps.reporter ? { openReports: (onReport) => this.deps.reporter!.channel.open(onReport) } : {}),
      // WHY: a crash restart that finds agy has lost the conversation reseeds from our saved copy, like a resume after an app restart.
      ...(this.deps.store ? {
        reseed: async () => buildReseed(await this.deps.store!.readEvents(opts.cwd, sessionId)),
        onContextRestored: (info: { included: number; omitted: number }) => this.publish.side(sessionId, { kind: 'context-restored', ...info }),
      } : {}),
      ...(this.deps.orphanGroups ? { clientOptions: { groups: this.deps.orphanGroups } } : {}),
      ...this.deps.hostOptions?.(sessionId),
    });
    return host;
  }

  /** Scan what this chat started with and publish its record (not awaited: the chat is already open; the record follows). */
  private describeContext(sessionId: string, cwd: string, host: AgyHost): void {
    void this.contexts?.describe(sessionId, cwd, this.appTools.shownServers(sessionId), () => this.hosts.get(sessionId) === host);
  }

  /**
   * The file behind one row of an Antigravity chat's "What the assistant was given" panel. null = this chat's record names no such row;
   * undefined = not an Antigravity chat at all (the caller answers as for any other chat). The path always comes from our own scan,
   * never the caller. WHY an Antigravity chat never answers undefined (closed process, failed resume): undefined sends the caller to
   * Claude's lookup, which would show ~/.claude/CLAUDE.md under a GEMINI.md row. WHY only chats this run started or reopened, and no
   * look at the saved-chats folder: a record is published only by this run's keeper (records are kept in memory), so a chat with an
   * Antigravity panel on screen is always one of them; and every Claude Code or built-in panel's row press asks here first, so it must
   * not cost a folder scan.
   */
  async contextFile(sessionId: string, kind: 'project' | 'user' | 'skill', id: string | undefined): Promise<string | null | undefined> {
    if (this.contexts?.knows(sessionId)) return this.contexts.file(sessionId, kind, id) ?? null;
    return this.hosts.has(sessionId) || this.known.has(sessionId) ? null : undefined;
  }

  /** The plan's limits as last read (every model group), for the status feed; windows past their reset are left out. Null when there are none. */
  usageForStatus(): AgyUsage | null { return pruneAgyUsage(this.deps.usage?.current() ?? null, (this.deps.now ?? Date.now)()); }

  /**
   * The person opened the usage card or the Settings card: ask for newer numbers and answer with them when they arrive (null = none came;
   * the screen keeps what it holds). With a chat open, or with none while Antigravity is known to be signed in (Destin, 19 Dec: the
   * Antigravity card shows usage "like we do for claude/gpt", which read on open). WHY not otherwise: signed out or never checked, there is
   * no account to read for. Either way the one reader keeps its at-most-once-a-minute rule; `agy usage` starts no chat turn.
   */
  async refreshUsage({ waitForMinute = true }: { waitForMinute?: boolean } = {}): Promise<AgyUsage | null> {
    if (!this.deps.usage) return null;
    if (this.hosts.size === 0 && this.observed.state !== 'ready') return this.usageForStatus();
    // WHY `waitForMinute: false` (a phone, grader G3): inside the minute it is answered with the last numbers at once, as its status feed is;
    // the ask is still remembered, so the newer reading is taken when the minute is up and reaches it through that feed. A running read is
    // still awaited: it ends within seconds, not a minute.
    if (!waitForMinute && !this.deps.usage.readingSoon()) { this.deps.usage.refresh(); return this.usageForStatus(); }
    return pruneAgyUsage(await this.deps.usage.soonestReading(), (this.deps.now ?? Date.now)());
  }

  /** The signed-in account is gone or another one: its limits describe nobody here. Call it wherever the app learns that. */
  forgetUsage(): void { this.deps.usage?.clear(); }

  /**
   * A turn failed. If the plan's own numbers say the limit for this chat's model is used up, say so and when it resets.
   * WHY from the numbers and not the error's words: what agy answers on an empty plan has never been recorded, and a guessed cause is
   * worse than agy's own error, which stays when the numbers do not prove it.
   */
  private async explainUsedUpPlan(sessionId: string, cwd: string, host: AgyHost): Promise<void> {
    const usage = this.deps.usage;
    if (!usage) return;
    const acts = host.actCount;
    // WHY never the numbers we already have: they are from before the failure; after an upgrade or another account they would blame the limit falsely.
    const text = agyLimitMessage(agyGroupFor(await usage.nextReading(), host.modelName), (this.deps.now ?? Date.now)());
    // WHY the checks: the reading can take up to a minute to arrive; a chat that was closed, cleared, compacted or has had another message since
    // must not get a late error.
    if (!text || this.hosts.get(sessionId) !== host || host.actCount !== acts) return;
    const event = { type: 'session-error', sessionId, uuid: randomUUID(), timestamp: Date.now(), data: { text } } as TranscriptEvent;
    this.persistEvent(sessionId, cwd, event, host);
    this.publish.transcript(sessionId, event);
  }

  private readonly lastAcpId = new Map<string, string | null>();

  /**
   * Which agy conversation first named each chat ('' = one from before this run). WHY: after a Clear the chat has a new agy conversation, and agy
   * names every conversation after its first message; without this, Clear would rename the chat, even one the person had named themselves.
   */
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
    // WHY one write for a Clear: the new conversation's id and the line go into the file together. With two, a crash between them would reopen the
    // old messages, with no line, over an agy that remembers none of them.
    if (event.type === 'context-clear') {
      const id = host.agySessionId;
      this.lastAcpId.set(sessionId, id);
      void this.saving('clear', store.updateHeader(cwd, sessionId, { acpSessionId: id }, event)
        .then(async (saved) => { if (!saved) await store.append(cwd, event); }), sessionId); // no readable header to change: keep at least the line
      return;
    }
    // WHY the id check on every event: a crash restart that had to start a NEW agy conversation changes the id; the header must follow or resume would look for the old one.
    const acp = host.agySessionId;
    if (acp && this.lastAcpId.has(sessionId) && this.lastAcpId.get(sessionId) !== acp) {
      this.lastAcpId.set(sessionId, acp);
      void this.saving('session id', store.updateHeader(cwd, sessionId, { acpSessionId: acp }), sessionId);
    }
    void this.saving('transcript line', store.append(cwd, event), sessionId);
  }

  /** Name the failure from what agy or the spawn actually said. Only its recorded "Authentication required" answer is "signed out". */
  private createError(error: unknown): AgyCreateError {
    if (error instanceof AgyCreateError) return error;
    if (isSignedOut(error)) {
      this.observe('signed-out'); // agy's own answer; the ONLY thing that ever sets this state
      return new AgyCreateError('auth-required', 'Antigravity says you need to sign in.', agentWords(error));
    }
    const message = agentWords(error);
    // WHY by the process error's own kind: `spawn-failed` = the OS refused to start it; `exited` = it ran and left. Anything else agy ANSWERED, in its own words.
    if (error instanceof AgyProcessError) {
      if (error.kind === 'spawn-failed') this.agyPath = null; // WHY: what was found may no longer be the program; look again next time
      if (error.kind === 'folder-missing') return new AgyCreateError('folder-missing', message);
      return new AgyCreateError(error.kind === 'spawn-failed' ? 'spawn-failed' : error.kind === 'exited' ? 'crashed-on-start' : 'start-failed', message, error.stderrTail);
    }
    return new AgyCreateError('start-failed', message);
  }

  private observe(state: AgyStatusState): void {
    this.observed = { state, at: (this.deps.now ?? Date.now)() };
    if (state !== 'unknown') this.lastState?.note(state);
    // WHY: the limits belong to the account that just went away; leaving them up would describe nobody.
    if (state === 'signed-out' || state === 'not-installed') this.forgetUsage();
  }

  /** What we last observed about Antigravity (see AgyStatus). Never inferred, never read from agy's credential files. */
  status(): AgyStatus { return this.observed; }

  /**
   * The launch check: was this computer signed in when the app last heard? Reads our own small file and starts nothing.
   * WHY no second look after launch: most people who have Antigravity installed do not use it here. The screens that show it ask (modelsNow,
   * Settings, the welcome screen), and what they hear is what the next launch reads.
   */
  async signedInLastTime(): Promise<boolean> { return await this.lastState?.signedIn() ?? false; }

  /** A successful start/resume: agy answered, so it is signed in and runnable; its answer also names the models it offers. */
  private onSetup(setup: AcpSessionSetup, via: 'new' | 'resume'): void {
    this.observe('ready');
    this.listSignIn = this.signIn;
    // WHY keepCurrent on a resume: a resumed chat reports ITS last choice, which is not agy's default (the cache's `current`).
    void this.saving('model list', this.deps.modelCache?.record(setup, { keepCurrent: via === 'resume' }));
  }

  /** The saved list and nothing more: for every reader that is not showing Antigravity to anyone. Never starts agy. */
  async savedModels(): Promise<{ data: AgyModelCacheData | null; probing: boolean }> {
    const data = await this.deps.modelCache?.read() ?? null;
    return { data, probing: !data && this.probing !== null };
  }

  /**
   * The models agy offered, for a screen that SHOWS Antigravity, plus whether a first-ever probe is running. Reads the saved list; ONLY when none is
   * saved does it start agy once to ask, and it does NOT wait for that (the catalog answer must stay fast): the caller asks again.
   * WHY so careful: a probe session leaves an empty conversation in agy's own history, so it never runs while a list exists,
   * never twice at once, and after a failure not again for PROBE_RETRY_MS (a signed-out agy would otherwise be spawned on every open).
   */
  async modelsNow(): Promise<{ data: AgyModelCacheData | null; probing: boolean }> {
    const cache = this.deps.modelCache;
    if (!cache) return { data: null, probing: false };
    const now = (this.deps.now ?? Date.now)();
    const saved = await cache.read();
    const failedRecently = !!this.probeFailedAt && now - this.probeFailedAt < PROBE_RETRY_MS;
    if (saved) {
      // WHY a saved list no longer ends the story: signed-out / not-installed were only ever re-checked at app restart, so a person
      // who signed in (or installed agy) kept seeing the old status. A read while the status is one of those asks again, at most
      // once per PROBE_RETRY_MS (counted from the observation or the last probe), and never beside a chat that is starting.
      const s = this.observed;
      // WHY here: nothing asks at launch, so the first screen that shows Antigravity does. It is not waited for and leaves no conversation behind.
      // WHY the wait here too: a check that fails leaves the state unknown, so every later open would start agy again.
      if (s.state === 'unknown' && !failedRecently) void this.account.status(true);
      const stale = (s.state === 'signed-out' || s.state === 'not-installed') && now - Math.max(s.at, this.probeFailedAt) >= PROBE_RETRY_MS;
      // A list from before the sign-in changed is asked for again by the first read after it (or by the first chat to reconnect).
      const otherAccount = s.state === 'ready' && this.listSignIn !== this.signIn && !failedRecently;
      if (stale || otherAccount) this.startProbe(cache);
      return { data: saved, probing: false };
    }
    if (!failedRecently) this.startProbe(cache);
    return { data: null, probing: this.probing !== null };
  }

  /** One probe at a time, and never beside a chat that is starting (its own answer brings the list). */
  private startProbe(cache: AgyModelCache): void {
    if (!this.probing && this.opening.size === 0) this.probing = this.probe(cache).finally(() => { this.probing = null; });
  }

  /** A short-lived `agy acp` that belongs to no chat (the model list, the sign-in). Only finding the program can fail here. */
  private async openHelperClient(id: string): Promise<AgyAcpClient> {
    const agyPath = await this.resolveAgy();
    const extra = this.deps.hostOptions?.(id);
    const options: AgyClientOptions = {
      cwd: os.tmpdir(), binaryPath: agyPath, ...(this.deps.orphanGroups ? { groups: this.deps.orphanGroups } : {}), ...(extra?.clientOptions ?? {}),
    };
    return extra?.clientFactory ? extra.clientFactory(options) : new AgyAcpClient(options);
  }

  /** initialize + session/new, record the answer, then close that conversation and the process. Never throws. */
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
      // WHY: an agy that answers with zero models records nothing; without this every picker open would spawn agy again and leave
      // one more empty conversation in its history.
      if (!data) this.probeFailedAt = (this.deps.now ?? Date.now)();
      // WHY closed before the process: otherwise agy keeps the empty conversation as a live one; a slow answer is not waited for.
      const closing = client.closeSession(setup.sessionId).catch(() => { /* benign: the process is killed next either way */ });
      await atMost(closing, PROBE_CLOSE_WAIT_MS);
      return data;
    } catch (error) {
      if (signIn !== this.signIn) return null;
      const known = this.createError(error); // records a signed-out answer; every other failure only means "no list yet"
      // WHY not-installed is exempt: a lookup costs nothing, and installing agy should be noticed on the next open, not 5 minutes later.
      if (known.code !== 'not-installed') this.probeFailedAt = (this.deps.now ?? Date.now)();
      this.deps.log?.('antigravity model probe failed', { error: failureKind(error) });
      return null;
    } finally {
      await client?.close().catch(() => { /* benign: it is going away either way */ });
    }
  }

  /**
   * Send one user message. Never throws; an unknown chat answers `not-sent`.
   * `attachments`: pictures and file links that go with the words (agy/attachments.ts); never part of the line the chat shows.
   */
  async send(sessionId: string, text: string, attachments: AcpContentBlock[] = []): Promise<AgySendResult> {
    const host = this.hosts.get(sessionId);
    if (!host) return { status: 'not-sent', reason: 'This Antigravity chat is not running.' };
    // WHY before anything is written: agy 1.5.32 refuses every message while a card of the turn waits, a sub-agent's too (measured), so
    // sending it would only flash a bubble on every screen and take it back. Only with a turn running: agy was not seen refusing otherwise.
    if (host.currentState === 'running' && this.cardWaits(sessionId)) return { status: 'not-sent', reason: 'A card in this chat is waiting for an answer.', refused: true, cardWaiting: true };
    const result = await host.send(text, attachments);
    // The card opened while the message was on its way: same reason, learned a moment later.
    return result.status === 'not-sent' && result.refused && !result.signedOut && this.cardWaits(sessionId) ? { ...result, cardWaiting: true } : result;
  }

  private cardWaits(sessionId: string): boolean { return this.permissions.cardShown(sessionId) || this.questions.pendingEventsFor(sessionId).length > 0; }

  /** Compact this chat (agy's own /compact), optionally with what to keep. Never throws; the reasons are the built-in assistant's. */
  compact(sessionId: string, focus?: string): Promise<AgyControlResult> {
    return this.hosts.get(sessionId)?.compact(focus) ?? Promise.resolve({ ok: false, reason: 'not-live' });
  }

  /** Clear this chat: a new agy conversation behind the same chat. Never throws. */
  clear(sessionId: string): Promise<AgyControlResult> {
    return this.hosts.get(sessionId)?.clear() ?? Promise.resolve({ ok: false, reason: 'not-live' });
  }

  /**
   * Switch this chat's model FAMILY, live (allowed mid-turn: agy accepts it and the turn ends normally). The level is left to agy (it keeps
   * or resets it). On success the saved header follows (family, and the level agy now has if the person ever chose one), so a later resume
   * opens on the same choice. `detail` carries agy's own words.
   */
  async setModel(sessionId: string, modelId: string): Promise<SetResult> {
    const host = this.hosts.get(sessionId);
    if (!host) return { status: 'failed', reason: 'not-live' };
    const result = await host.setModel(modelId);
    if (!result.ok) return { status: 'failed', reason: 'error', detail: result.reason };
    await this.saveChoice(sessionId, host, { model: modelId });
    return { status: 'switched' };
  }

  /** Set this chat's thinking level, live. Same answer vocabulary as setModel; the level is saved only because the person chose it. */
  async setEffort(sessionId: string, level: string): Promise<SetResult> {
    const host = this.hosts.get(sessionId);
    if (!host) return { status: 'failed', reason: 'not-live' };
    const result = await host.setEffort(level);
    if (!result.ok) return { status: 'failed', reason: 'error', detail: result.reason };
    await this.saveChoice(sessionId, host, { effort: host.chosenEffort ?? level });
    return { status: 'switched' };
  }

  /** Put this chat in one of agy's own modes, live. The saved copy follows through onModeChange, once agy has confirmed it. */
  async setMode(sessionId: string, mode: string): Promise<SetResult> {
    const host = this.hosts.get(sessionId);
    if (!host) return { status: 'failed', reason: 'not-live' };
    const result = await host.setMode(mode);
    if (result.ok) return { status: 'switched' };
    // WHY told apart: "Try again" cannot help a chat whose process has ended; the next message starts it again.
    return result.notRunning ? { status: 'failed', reason: 'not-live' } : { status: 'failed', reason: 'error', detail: result.reason };
  }

  private async saveChoice(sessionId: string, host: AgyHost, patch: { model?: string; effort?: string }): Promise<void> {
    const cwd = this.cwds.get(sessionId);
    if (!cwd || !this.deps.store) return;
    // WHY the effort rewritten on a family switch: agy may have reset it (carbon has no 'xhigh'); the saved level must be one that chat really has.
    const effort = patch.effort ?? host.chosenEffort;
    await this.saving('model choice', this.deps.store.updateHeader(cwd, sessionId, { ...patch, ...(effort ? { effort } : {}) }), sessionId);
  }

  /** permission:respond for an Antigravity card, permission or question (one id never names both). False when the id is not an open Antigravity ask (the caller tries the next router). */
  respondPermission(requestId: string, decision: Record<string, unknown>): boolean { return this.permissions.respond(requestId, decision) || this.questions.respond(requestId, decision); }

  /** Ask agy to stop the running turn (ACP cancel). False when nothing was running. */
  stop(sessionId: string): boolean {
    const stopped = this.hosts.get(sessionId)?.stop() ?? false;
    // WHY at once, not at the turn's end: the host has answered agy `cancelled`; the card must not wait for the turn to wind down.
    if (stopped) this.closeCards(sessionId);
    return stopped;
  }

  /** Close one chat and its process. Idempotent. */
  async destroy(sessionId: string): Promise<void> {
    const opening = this.opening.get(sessionId);
    if (opening) opening.closed = true;
    // WHY before the open-host check: a chat whose resume failed has no host, and closing it must still let its record go.
    this.known.delete(sessionId);
    this.contexts?.forget(sessionId);
    const host = this.hosts.get(sessionId);
    if (!host) return;
    this.hosts.delete(sessionId);
    // WHY: a read waiting for its minute would otherwise start agy after the last chat has closed.
    if (this.hosts.size === 0) this.deps.usage?.stopWaiting();
    // WHY started now and awaited below: the secrets stop working at once; only removing the file takes time.
    const toolsGone = this.appTools.forget(sessionId);
    const cwd = this.cwds.get(sessionId);
    this.cwds.delete(sessionId);
    // WHY host first: its destroy answers agy's open asks `cancelled` (and writes those answers) before closing the pipe;
    // the cards are then expired for the renderer (the dead-state hook already did it; this is the idempotent backstop).
    await host.destroy();
    await toolsGone;
    this.closeCards(sessionId);
    // WHY after the host closed: its last streamed part is still merging in the store; write it before the chat is gone.
    this.lastAcpId.delete(sessionId);
    this.namedBy.delete(sessionId);
    if (cwd && this.deps.store) await this.deps.store.flush(cwd, sessionId).catch(() => { /* benign: logged by the write itself on the next read; nothing more to do at close */ });
  }

  /** App quit: close every chat. One failure never skips the rest. */
  async destroyAll(): Promise<void> {
    for (const mark of this.opening.values()) mark.closed = true;
    const ids = [...this.hosts.keys()];
    this.deps.usage?.dispose();
    this.installStop.abort();
    await Promise.all([this.installing?.catch(() => undefined /* benign: the installer's own answer is no longer wanted */), this.account.cancelSignIn(), ...ids.map((id) => this.destroy(id).catch(() => { /* benign: the host's own destroy swallows its close errors */ }))]);
  }
}

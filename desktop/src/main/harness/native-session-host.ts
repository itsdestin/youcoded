// The live native sessions and the glue that turns their transcript events into screen events and saved records.
// Events are forwarded at once and appended behind, on one chain per chat: the UI never waits for disk, and two writes
// to one chat never interleave.
import { testCopyFolderRefusal } from '../test-copy';
import type { Allowance } from '../../shared/work-limit';
import { HeldQueueStore, type HeldMessage } from './held-queue';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import * as path from 'path';
import * as os from 'os';
import { stampSubagent } from '../../shared/types';
import type { TranscriptEvent, StampableEvent, NativeSendResult, NativeSwitchResult, NativeSwitchFailure, NativeContextSizeResult, SpecialistsEvent, HookEvent, DelegatedModelsView, SpecialistRunView, ShellEvent, ShellRunView, SessionContext, SessionContextText } from '../../shared/types';
import { HostedShells } from './hosted-shells';
import { ChatModelSettings } from './chat-model-settings';
import { ChatHistory, markPersistFailed, type Continuation } from './chat-history';
import { ParentDeliveries, reportKey } from './specialists/parent-deliveries';
import { Delegations } from './specialists/delegations';
import { SPECIALIST_REPORT_SPILL_SUBDIR } from './specialists/report';
import { shellListLines } from './shell-registry';
import type { ModelBinding } from '../../shared/provider-types';
import { HarnessSession, type ModelFactory, type HarnessSessionOpts } from './harness-session';
import { withLiveCompactionOperation } from './compaction-record';
import { PAGE_TURNS } from '../transcript-page';
import { type ModelAttachment } from './busy-message-boundary';
import { SessionStore, type NativeSessionHeader, type NativeSessionListEntry } from './session-store';
import { PermissionBroker, type AskDecision, type AskRequest } from './permission-broker';
import { AdminPasswordService, type AdminPasswordServiceLike } from './admin-password-service';
import { RunningCalls } from './askpass/running-calls';
import type { AskpassServer } from './askpass/askpass-server';
import { presetFromAssistant, resolvePreset, type ResolvedPreset } from './preset-registry';
import { AssistantStore, isCustomAssistantId, readAssistantManifest } from './preset-store';
import { decidePermission, decideChainParts } from './permission-engine';
import { splitChain, plainCdTarget } from '../../shared/bash-chain';
import { readOnlyChecksFor } from './tools/readonly-guard';
import { getShell } from './tools/bash';
import { rulesForMode, sameRule, isCrossProjectRule, CROSS_PROJECT_SLUG, DESTRUCTIVE_DENY_LIST, type NativePermissionMode, type PermissionDecision, type PermissionRule, type WorkingPermissionMode } from '../../shared/permission-types';
import { assembleSystemPrompt, assembleSystemPromptParts, gitSnapshotAsync } from './prompt-assembly';
import { everyProjectInstructionsPath, instructionSummaries, nearestInstructionFile, prepareProjectInstructions, type ProjectInstructionFile } from './injection/project-instructions';
import { refusedTools, resolveProfile, effectiveContextForModel, IMAGE_LIMITS_DEFAULT, type CapabilityProfile, type ProfileProviderType, type ImageLimits } from './capability-profile';
import { deviceTools } from './tools';
import type { ToolServices, SpecialistReservation, SpecialistSpawnOpts, SpecialistManageOutcome, SpecialistResumeOutcome } from './tools/types';
import { timeSessionSetup } from '../session-setup-timing';
import { createSkillCatalog, SkillNotFound, type SkillCatalog } from './skills/skill-catalog';
import { canonicalize, resolveP } from './tools/guards';
import { isUnderRoot } from '../artifacts/read-binary-access';
import { withoutTools, type SpecialistDefinition } from './specialists/registry';
import { SpecialistCatalog } from './specialists/catalog';
import { buildChildDecide } from './specialists/child-permissions';
import { checkedDespiteAutoEdit } from './auto-check-scope';
import { childAskRouter } from './specialists/child-ask-router';
import { assignSpecialistName } from './specialists/names';
import { HOSTED_MAX_CONCURRENT_SPECIALISTS, SPECIALIST_SPAWN_BUDGET_PER_SESSION } from './specialists/limits';
import { DelegationLedger, type DelegationRecord } from './specialists/delegation-ledger';
import { LinkedAgents } from '../acp/linked-agents';
import { LinkedRuns } from '../acp/linked-run';
import { LinkedOrphans, LINKED_GROUPS_DIR } from '../acp/linked-orphans';
import { DelegatedModels, delegatedModelsView, automaticDelegatedModels, type DelegatedTier } from './specialists/delegated-models';
import type { NativeHome } from '../native-home';
import { PermissionModeStore, PlanReturnMemory, parseSavedMode, type SavedPermissionMode } from './permission-mode-store';
import type { ReasoningFacts } from '../../shared/reasoning-types';
import { isChatEffort } from '../../shared/reasoning-types';
import { type ContextMode } from '../../shared/context-preferences';
import { hasAdminApproval } from '../../shared/admin-approval';
import { fitInjection } from './injection/injection-budget';
import { frameSkillInvocation } from './skills/skill-invocation';
import { loadInvocation } from './skills/command-files';
import { buildTriggerIndex, type TriggerIndex } from './injection/path-triggers';
import { isFreePricing, type ModelPricing } from './pricing';
import { log } from '../logger';
// The one slug function, shared with PermissionStore so stored rules match live chats. Not ccProjectSlug: this keys
// app-private permissions.json.
import { nativeStoreSlug } from '../slug-encoding';
import type { McpLease } from './mcp/mcp-manager';
import type { ReadyServer } from './mcp/mcp-manager';
import { SessionToolsStartup } from './session-tools-startup';
import { SessionStartRegistry, type SessionStartTicket } from './session-start-registry';
import type { NativeStartupAction, NativeStartupState } from '../../shared/native-startup';

export interface CreateNativeSessionOpts {
  sessionId: string;
  cwd: string;
  binding: ModelBinding;
  presetId?: string;
}

/** The PermissionStore methods the host uses, declared structurally so tests need no NativeHome. */
export interface RememberedRuleStore {
  rulesFor(cwd: string): Promise<PermissionRule[]>;
  remember(cwd: string, rule: PermissionRule): Promise<void>;
  // Removal keys by slug, not cwd: the slug is what is on disk and cannot be turned back into a folder. False =
  // nothing matched, so the list on screen was stale.
  remove(slug: string, rule: PermissionRule): Promise<boolean>;
  removeProject(slug: string): Promise<boolean>;
}
const NOOP_REMEMBERED_STORE: RememberedRuleStore = {
  async rulesFor() { return []; },
  async remember() { /* no-op */ },
  async remove() { return false; },
  async removeProject() { return false; },
};

/** One unit of work for the turn drain. */
type SendUnit = { text: string; attachments: string[]; modelAttachments?: ModelAttachment[]; sendId?: string };


const SEND_QUEUE_LIMIT = 10;
/** Waits between later tries to learn a chat's thinking levels when the model list is not ready at open. About three
 *  minutes, then the next model switch tries again. */
export const EFFORT_FACTS_RETRY_MS = [2_000, 8_000, 30_000, 120_000] as const;

// The only helper events copied under the parent's id: what a helper card draws. Any other copy would act as the
// parent's own (end its turn, fail it, look typed by the user). Thinking with text is admitted by
// isSubagentDisplayEvent.
export const SUBAGENT_DISPLAY_TYPES = new Set<TranscriptEvent['type']>(['tool-use', 'tool-result', 'assistant-text']);

/** Used by the live listener and replay, so they agree. Thinking counts only with text; heartbeats, stall and preparing
 *  notices would show as the parent's status. */
function isSubagentDisplayEvent(e: TranscriptEvent): e is StampableEvent {
  return SUBAGENT_DISPLAY_TYPES.has(e.type)
    || (e.type === 'assistant-thinking' && typeof e.data.text === 'string' && e.data.text.length > 0);
}

/** The last PAGE_TURNS user turns before `beforeIndex` (null = the end). The cursor is an array index. */
function pageOf(all: TranscriptEvent[], beforeIndex: number | null): { events: TranscriptEvent[]; nextIndex: number | null; hasMore: boolean } {
  const end = beforeIndex == null ? all.length : Math.min(beforeIndex, all.length);
  if (end <= 0) return { events: [], nextIndex: null, hasMore: false };
  let boundaries = 0;
  let start = 0;
  for (let i = end - 1; i >= 0; i--) {
    if (all[i].type === 'user-message') {
      boundaries++;
      if (boundaries === PAGE_TURNS) { start = i; break; }
    }
  }
  const hasMore = start > 0;
  return { events: all.slice(start, end), nextIndex: hasMore ? start : null, hasMore };
}

/** Replay: splices each helper's display events, stamped as the live listener stamps them, right after the parent's
 *  Task tool-use (the reducer drops events that precede their card). No matching tool-use (app died first) means the
 *  helper is skipped. */
export function mergeChildEvents(
  parentId: string,
  parentEvents: TranscriptEvent[],
  children: Array<{ record: DelegationRecord; events: TranscriptEvent[] }>,
): TranscriptEvent[] {
  const merged = [...parentEvents];
  for (const { record, events } of children) {
    const idx = merged.findIndex((e) => e.type === 'tool-use' && e.data.toolUseId === record.parentToolCallId);
    if (idx === -1) continue; // no card to attach to
    // Spliced per read, never written back to the parent's file, so a second replay cannot duplicate.
    const stamped = events
      .filter(isSubagentDisplayEvent)
      .map((e) => ({ ...stampSubagent(e, record.parentToolCallId, record.childId), sessionId: parentId }));
    merged.splice(idx + 1, 0, ...stamped);
  }
  return merged;
}

// Holds the writer lock between reserving (synchronous) and binding the child's id. Never a valid session id.
const RESERVED_WRITER = '__reserved__';

export interface LiveEntry {
  session: HarnessSession;
  cwd: string;
  // A local model's slot count is unknown until it is loaded, so the profile starts at one helper; re-read after a
  // turn.
  refreshSlotsAfterTurn?: boolean;
  // This generation's own connections and lease. Helpers have none, and closing never waits for a handshake.
  toolStartup?: SessionToolsStartup;
  // Set by quiesce() until destroy or endQuiesce(); send() refuses meanwhile.
  quiescing?: boolean;
  /** A message's turn is claimed and has not begun (startTurns). */
  unstarted?: boolean;
  // Last pushed, so a model swap can re-push it with the new window.
  sessionContext?: SessionContext;
  projectInstructionFiles?: readonly ProjectInstructionFile[];
  // Every append extends this chain, so writes are serialized. A failed one is logged and never breaks it.
  appendChain: Promise<void>;
  // `committing.settled` resolves only once the appended marker is forwarded; teardown and swap wait for it.
  compactionGeneration: number;
  committing?: { uuid: string; started: boolean; settled: Promise<void>; done: () => void };
  // The chain recovers after a failed append, but this generation can no longer certify a complete transcript.
  handoffPersistenceFailed?: boolean;
  // The parent entry itself, not a session id that could be reused.
  handoffParentEntry?: LiveEntry;
  /** The system's words for the first write that could not be saved. The chat says so once. */
  notSaved?: string;
  handoffChildDrains?: Set<Promise<void>>;
  // Messages sent while a turn ran, oldest first; dropped with the entry. `modelAttachments` are the resized copies
  // the model reads: dropping them would resend the oversized original.
  queue: { id: string; text: string; attachments: string[]; modelAttachments?: ModelAttachment[]; ready?: boolean; /** when it was queued (ms), for the strip */ at?: number; /** not sent: the chat could take no message. Only "Send now" sends it. */ held?: boolean }[];
  /** The last reply failed, so waiting messages stay in the strip: sent now they would fail the same way. Lifted by
   *  a reply that finishes, or by the person (Try again, a new message, Send now). */
  queueHeld?: boolean;
  /** Settles when the messages kept from before are back in the queue. */
  restoring?: Promise<void>;
  // True from dispatch until the last queued turn ends.
  inFlight: boolean;
  // Manual compaction is not a turn but owns the abort controller, so send() must refuse rather than drop.
  compacting?: boolean;
  compactionOperation?: { id: string; startedAt: number };
  // The current drain; never rejects. quiesce and teardown await it.
  running?: Promise<void>;
  // The arrival counter keeps an empty claim from erasing a newer wake-up; injectedReports and noticeReceipts witness
  // real injections, so a failed write never asks the model twice.
  deliveryVersion?: number;
  injectedReports?: Set<string>;
  noticeReceipts?: number;
  // Set only on a helper, so destroy() can de-register it without reading disk.
  parentSessionId?: string;
  // Set by Stop: reports must not start a new turn on their own. Cleared by the next user-started turn, which gets
  // them spliced in as context.
  holdDeliveries?: boolean;
  /** The hold came from reopening, not Stop: reopening an old chat must not start a paid turn. Unlike Stop, a report
   *  arriving live lifts it. */
  holdFromReopen?: boolean;
}

// A pass that only delivers what is waiting, so runTurns can tell it from one a user started.
const IDLE_PASS = async (): Promise<void> => {};

/** The part after `plugin:` in a skill id. */
function skillLabel(id: string): string {
  return id.includes(':') ? id.slice(id.lastIndexOf(':') + 1) : id;
}

/** Messages a person is still waiting on; held ones do not keep the chat busy. */
const hasUnheld = (entry: { queue: ReadonlyArray<{ held?: boolean }> }): boolean => entry.queue.some((q) => !q.held);

export class NativeSessionHost extends EventEmitter {
  private live = new Map<string, LiveEntry>();
  /** A page's assistant (pages-finish step 3): the page's opening note, set by main before create/resume and read
   *  when the session's instructions are assembled. Dropped with the session. */
  private pageNotes = new Map<string, string>();
  setPageNote(sessionId: string, note: string | null): void {
    if (note) this.pageNotes.set(sessionId, note); else this.pageNotes.delete(sessionId);
  }
  // modelId to the sessions using it; when a set empties the engine frees the model at once.
  private modelRefs = new Map<string, Set<string>>();
  private onModelReleased?: (modelId: string) => void;

  // One broker for all native chats; its hook events are re-emitted on the channel Claude Code's use.
  private broker = new PermissionBroker();

  // Attached after construction (attachAdminPassword), so callers keep one stable host reference.
  private adminPasswordService: AdminPasswordServiceLike | null = null;

  // Every Bash call registers here; the askpass server's process-ancestry check reads this same instance.
  private readonly runningCalls = new RunningCalls();

  // childId to where a helper's own sudo prompt goes (its parent's card).
  private readonly specialistMetaByChildId = new Map<string, { parentId: string; agentType: string; title: string; parentToolCallId: string }>();

  // Read at each session's creation, so one built before the askpass attaches still gets it later.
  private adminPasswordEnvValue: Record<string, string> | null = null;

  // Read fresh on every tool call; a user's choice is also saved so resume restores it.
  private modeFor = new Map<string, NativePermissionMode>();
  private modeStore?: PermissionModeStore;
  private readonly planReturn = new PlanReturnMemory();
  // Each chat's context size and thinking level.
  private readonly settings: ChatModelSettings;
  // "Always allow" rules remembered this session. Memory is the truth here: the disk write is async, so it can fail or
  // lose a race with the next tool call.
  private rememberedFor = new Map<string, PermissionRule[]>();

  // Parent to live helpers, kept in memory because interrupt() is synchronous and teardown must not depend on reading
  // files.
  private childrenOf = new Map<string, Set<string>>();

  // First names already used by each parent's helpers.
  private takenNamesOf = new Map<string, Set<string>>();

  // Helper slots in use per parent, and the one write-capable helper allowed at a time (two could race edits).
  private specialistSlots = new Map<string, number>();
  private activeWriterChild = new Map<string, string>();
  // Lifetime hires per parent, never returned: a runaway-loop backstop.
  private specialistSpawnCounts = new Map<string, number>();

  // Undefined without a NativeHome (bare tests); every use then records nothing.
  private ledger?: DelegationLedger;
  // Also used directly for files beside the ledger, such as spilled reports.
  private nativeHome?: NativeHome;
  // Each owns its own state: helpers, what waits to be told to a chat, background commands.
  private readonly delegations: Delegations;
  private readonly deliveries: ParentDeliveries;
  private readonly shells: HostedShells;
  private readonly history: ChatHistory;
  private readonly continuation: Continuation;

  // The user's budget and frontier helper models.
  private delegatedModels?: DelegatedModels;

  /** Outside agents (main/acp). Undefined without a NativeHome: nothing can be switched on. */
  readonly linkedAgents?: LinkedAgents;
  private readonly linkedRuns: LinkedRuns;
  private readonly linkedOrphans?: LinkedOrphans;

  /** A local engine's ceiling comes from its real slot count. No live parent falls back to the conservative hosted
   *  number. */
  private maxSpecialistsFor(parentId: string): number {
    return this.live.get(parentId)?.session.profileSnapshot.maxConcurrentSpecialists
      ?? HOSTED_MAX_CONCURRENT_SPECIALISTS;
  }

  // Slot and writer lock are taken in one synchronous step, so no check-then-set race; the token is the only way to
  // release.
  reserveSpecialist(parentId: string, opts: { writer: boolean }):
    { ok: true; token: SpecialistReservation }
    | { ok: false; reason: 'at-capacity'; max: number }
    | { ok: false; reason: 'writer-busy' } {
    if (opts.writer && this.activeWriterChild.has(parentId)) return { ok: false, reason: 'writer-busy' };
    const current = this.specialistSlots.get(parentId) ?? 0;
    const max = this.maxSpecialistsFor(parentId);
    // The real ceiling goes into the message the model reads.
    if (current >= max) return { ok: false, reason: 'at-capacity', max };
    this.specialistSlots.set(parentId, current + 1);
    const token: SpecialistReservation = { parentId, writer: opts.writer };
    if (opts.writer) this.activeWriterChild.set(parentId, RESERVED_WRITER); // placeholder until a childId binds
    return { ok: true, token };
  }

  /** Puts the real child id in the writer lock. Also set on the token, so release can tell its own lock from a later
   *  one. */
  bindReservation(token: SpecialistReservation, childId: string): void {
    token.childId = childId;
    if (token.writer && this.activeWriterChild.get(token.parentId) === RESERVED_WRITER) {
      this.activeWriterChild.set(token.parentId, childId);
    }
  }

  /** Frees the slot, and the writer lock only if this token still holds it: a later Task call may have taken it. */
  releaseReservation(token: SpecialistReservation): void {
    const current = this.specialistSlots.get(token.parentId) ?? 0;
    if (current <= 1) this.specialistSlots.delete(token.parentId);
    else this.specialistSlots.set(token.parentId, current - 1);
    if (token.writer) {
      const holder = token.childId ?? RESERVED_WRITER;
      if (this.activeWriterChild.get(token.parentId) === holder) this.activeWriterChild.delete(token.parentId);
    }
  }

  /** False = this parent's hires are spent. Never returned. */
  trySpendSpecialistSpawnBudget(parentId: string): boolean {
    const used = this.specialistSpawnCounts.get(parentId) ?? 0;
    if (used >= SPECIALIST_SPAWN_BUDGET_PER_SESSION) return false;
    this.specialistSpawnCounts.set(parentId, used + 1);
    return true;
  }

  /** Settings' two helper-model rows. Without a NativeHome nothing is designated. */
  async getDelegatedModels(): Promise<DelegatedModelsView> {
    if (!this.delegatedModels) return { budget: null, frontier: null };
    const catalog = (await this.toolServices?.modelCatalog?.()) ?? null;
    return delegatedModelsView(this.delegatedModels, catalog);
  }

  /** A binding must name a row in the live catalog, or a helper could later start on a model that is not there. Null
   *  clears. */
  async setDelegatedModel(tier: DelegatedTier, binding: ModelBinding | null): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!this.delegatedModels) return { ok: false, error: 'Specialists aren’t available in this session.' };
    if (binding !== null) {
      const catalog = (await this.toolServices?.modelCatalog?.()) ?? null;
      const found = catalog?.find((m) => m.id === binding.modelId && m.providerId === binding.providerId);
      if (!found) {
        return { ok: false, error: `"${binding.modelId}" isn’t in the model list right now — pick it from the list.` };
      }
    }
    await this.delegatedModels.set(tier, binding);
    return { ok: true };
  }

  // Background commands live in HostedShells.
  killShell(sessionId: string, shellId: string): ReturnType<HostedShells['kill']> { return this.shells.kill(sessionId, shellId); }
  shellRunsFor(sessionId: string): ShellRunView[] { return this.shells.runsFor(sessionId); }
  shellRunsForAsync(sessionId: string): Promise<ShellRunView[]> { return this.shells.runsForAsync(sessionId); }
  persistedShellRunsFor(sessionId: string, cwd: string): Promise<ShellRunView[]> { return this.shells.persistedRunsFor(sessionId, cwd); }

  // The resolved preset per chat (after legacy ids are mapped): the preset chip reads it, and helpers inherit it.
  private presetFor = new Map<string, ResolvedPreset>();
  /** The person's own assistants; absent without a home folder (tests). */
  readonly assistants?: AssistantStore;

  /** Waiting message ids, oldest first; the session record reads the queue from its one owner. */
  queuedMessageIds(sessionId: string): string[] {
    return (this.live.get(sessionId)?.queue ?? []).map(q => q.id);
  }

  /** What the queued strip draws on every screen. `content` has attachment paths in front of the words, so
   *  `attachments` lets Edit give back words and chips. */
  queuedMessagesFor(sessionId: string): { queueId: string; content: string; timestamp: number; attachments?: string[]; paused?: boolean }[] {
    const item = (q: { id: string; text: string; attachments: string[]; at?: number; held?: boolean }) => ({ queueId: q.id, content: q.text, timestamp: q.at ?? 0, ...(q.attachments.length ? { attachments: [...q.attachments] } : {}), ...(q.held ? { paused: true } : {}) });
    return (this.live.get(sessionId)?.queue ?? []).map(item);
  }

  /** May this session take no message now (a chat moved away, or waiting for "Continue here")? Set by create-runtime.
   *  A waiting message then stays in the queue, not sent. */
  holdsDelivery: (sessionId: string) => boolean = () => false;
  /** Chats whose waiting messages are held back for a move: still queued, not sent. */
  readonly #paused = new Set<string>();
  pauseQueued(sessionId: string): string[] {
    const entry = this.live.get(sessionId); if (!entry) return [];
    this.#paused.add(sessionId);
    return entry.queue.filter((q) => !q.held).map((q) => q.id);
  }
  /** `ids`: those a closed-and-reopened chat brought back marked "not sent". */
  async resumeQueued(sessionId: string, ids: string[]): Promise<void> {
    this.#paused.delete(sessionId);
    const entry = this.live.get(sessionId); if (!entry) return;
    await entry.restoring;
    for (const q of entry.queue) if (ids.includes(q.id)) delete q.held;
    this.saveHeld(sessionId, entry);
    this.announceQueue(sessionId);
    this.kickReadyQueue(sessionId, entry);
  }

  /** The next queued message that may be sent, taken off the queue. An unready head blocks; its readiness restarts the pass. A held one is passed over. */
  private nextQueued(sessionId: string, entry: LiveEntry): LiveEntry['queue'][number] | undefined {
    if (entry.quiescing || entry.queueHeld || this.#paused.has(sessionId)) return undefined;
    if (this.holdsDelivery(sessionId)) { this.holdWaiting(sessionId, entry); return undefined; }
    const i = entry.queue.findIndex((q) => !q.held);
    if (i < 0 || entry.queue[i].ready === false) return undefined;
    const [item] = entry.queue.splice(i, 1);
    this.saveHeld(sessionId, entry);
    return item;
  }

  /** Where held messages are kept across a restart of the chat or the app. Null in tests without a native home. */
  private heldStore: HeldQueueStore | null = null;
  /** Kept messages of a chat that has no session here. */
  async unsentOf(sessionId: string): Promise<HeldMessage[]> { return this.live.has(sessionId) ? [] : (await this.heldStore?.load(sessionId)) ?? []; }
  async dropUnsent(sessionId: string, id: string): Promise<void> {
    const entry = this.live.get(sessionId);
    if (!entry) { await this.heldStore?.save(sessionId, (await this.unsentOf(sessionId)).filter((q) => q.id !== id)); return; }
    const i = entry.queue.findIndex((q) => q.id === id);
    if (i < 0) return;
    entry.queue.splice(i, 1);
    this.saveHeld(sessionId, entry);
    this.announceQueue(sessionId);
  }
  readonly #takenIn = new Set<string>();
  /** A send that names a message kept here from another computer: the copy waiting here gives way to it. True: it was already sent or deleted here, so nothing is to be sent. */
  claimTakenIn(sessionId: string, id: string): boolean {
    const entry = this.live.get(sessionId);
    const i = entry?.queue.findIndex((q) => q.id === id) ?? -1;
    if (!entry || i < 0) return this.#takenIn.has(`${sessionId}\0${id}`);
    entry.queue.splice(i, 1);
    this.saveHeld(sessionId, entry);
    this.announceQueue(sessionId);
    return false;
  }
  /** Messages typed on another computer for a chat that now runs here (mesh/waiting-words.ts): kept, never sent by themselves. */
  async takeInWaiting(sessionId: string, rows: HeldMessage[]): Promise<void> {
    for (const r of rows) this.#takenIn.add(`${sessionId}\0${r.id}`);
    const kept = (await this.heldStore?.load(sessionId)) ?? [];
    const fresh = rows.filter((r) => !kept.some((q) => q.id === r.id));
    if (!this.live.has(sessionId)) { await this.heldStore?.save(sessionId, [...kept, ...fresh]); return; }
    const entry = this.live.get(sessionId)!;
    const back = rows.filter((r) => !entry.queue.some((q) => q.id === r.id)).map((r) => ({ ...r, ready: true, held: true }));
    if (!back.length) return;
    entry.queue.push(...back);
    this.saveHeld(sessionId, entry);
    this.announceQueue(sessionId);
  }
  // WHY every waiting message and not only the held ones: an app that is killed loses whatever is only in memory
  private saveHeld(sessionId: string, entry: LiveEntry): void { if (!entry.parentSessionId) void this.heldStore?.save(sessionId, entry.queue); }
  private holdWaiting(sessionId: string, entry: LiveEntry): void {
    if (!entry.queue.some((q) => !q.held)) return;
    for (const q of entry.queue) q.held = true;
    this.saveHeld(sessionId, entry);
    this.announceQueue(sessionId);
  }
  /** Everything still waiting becomes "not sent": the chat is about to move. */
  holdQueued(sessionId: string): void { const entry = this.live.get(sessionId); if (entry) this.holdWaiting(sessionId, entry); }
  private restoreHeld(sessionId: string, entry: LiveEntry): void {
    this.#paused.delete(sessionId);
    entry.restoring = this.heldStore?.load(sessionId).then((rows) => {
      const back = rows.filter((r) => !entry.queue.some((q) => q.id === r.id)).map((r) => ({ ...r, ready: true, held: true }));
      if (this.live.get(sessionId) !== entry || !back.length) return;
      entry.queue.unshift(...back);
      this.announceQueue(sessionId);
    });
  }

  /** Many paths change the queue; only a real change is published. */
  private lastQueueAnnounced = new Map<string, string>();
  private announceQueue(sessionId: string): void {
    const items = this.queuedMessagesFor(sessionId);
    const key = items.map((q) => (q.paused ? `${q.queueId}*` : q.queueId)).join(',');
    if ((this.lastQueueAnnounced.get(sessionId) ?? '') === key) return;
    if (key) this.lastQueueAnnounced.set(sessionId, key); else this.lastQueueAnnounced.delete(sessionId);
    this.emit('queue-changed', { sessionId, queue: items });
  }

  getPermissionMode(sessionId: string): NativePermissionMode { return this.modeFor.get(sessionId) ?? 'ask'; }
  getHarnessId(sessionId: string): string | null { return this.presetFor.get(sessionId)?.manifest.id ?? null; }
  /** Only for a person's own assistant: the screens know the built-ins' names. */
  getHarnessName(sessionId: string): string | null {
    const preset = this.presetFor.get(sessionId);
    return preset?.custom ? preset.manifest.name : null;
  }

  private async newChatPreset(presetId: string | undefined): Promise<ResolvedPreset> {
    if (!this.assistants || !isCustomAssistantId(presetId)) return resolvePreset(presetId);
    const found = await this.assistants.read(presetId);
    if (found.status === 'ok') return presetFromAssistant(found.manifest);
    // Starting as Assistant instead would hand it tools the person had switched off.
    throw new Error(found.status === 'missing'
      ? 'That assistant was deleted. Pick another one and try again.'
      : `That assistant's file couldn't be used. ${found.error}`);
  }

  /** An assistant deleted here resumes as Assistant. Otherwise the chat keeps what it started with, so an edit, a
   *  damaged file or opening it on another computer (which has no such file) never hands it switched-off tools. */
  private async resumedPreset(header: NativeSessionHeader): Promise<ResolvedPreset> {
    const id = header.harnessId;
    if (!this.assistants || !isCustomAssistantId(id)) return resolvePreset(id);
    const found = await this.assistants.read(id);
    if (found.status === 'missing' && await this.assistants.wasDeleted(id)) return resolvePreset('assistant');
    // The header is disk data too (and may arrive by sync), so it goes through the same reader.
    const saved = header.assistant ? readAssistantManifest(id, header.assistant) : undefined;
    if (saved && 'manifest' in saved) return presetFromAssistant(saved.manifest);
    return found.status === 'ok' ? presetFromAssistant(found.manifest) : resolvePreset('assistant');
  }

  constructor(
    private store: SessionStore,
    private modelFactory: ModelFactory,
    // One call for both window and slot count, so concurrent session starts cannot read each other's.
    // `onThisComputer`: a custom endpoint here, assumed small when its window is unknown. `mode` is the chat's saved
    // size; `contextMode` the one used, absent where the user cannot choose.
    private contextAndSlotsFor: (binding: ModelBinding, mode?: ContextMode) => Promise<{ contextLength: number | null; totalSlots: number | null; onThisComputer?: boolean; maxOutputTokens?: number | null; contextMode?: ContextMode }>,
    // Null = unknown provider, which gets the cloud-safe profile.
    private providerTypeFor: (binding: ModelBinding) => Promise<ProfileProviderType | null>,
    // What the catalog says the model takes: pictures (OpenRouter, local engine) and tools. Null = no answer: the
    // profile defaults apply. Never throws.
    private catalogSupportFor: (binding: ModelBinding) => Promise<{ vision?: boolean; tools?: boolean } | null>,
    // Null = no published price. Never zero, which would show a metered turn as free.
    private pricingFor: (binding: ModelBinding) => Promise<ModelPricing | null> = async () => null,
    // Saved "Always allow" rules per project; the default keeps tests off disk.
    private permissionStore: RememberedRuleStore = NOOP_REMEMBERED_STORE,
    // Injected because electron's `app` is not importable in tests.
    private appVersion: string = '0.0.0-dev',
    private toolServices?: ToolServices,
    // Installed skills for /skill-name and the Skill tool.
    private skillCatalog?: SkillCatalog | ((cwd: string) => Promise<SkillCatalog>),
    // The MCP connection pool. No release(sessionId) on purpose: a lease is returned through its own object, so two
    // generations of a resumed chat cannot release each other's connections.
    private mcpManager?: { destroyAll(): Promise<void>; acquire(sessionId: string, opts?: { retryFailed?: boolean }): Promise<McpLease> },
    // Without one nothing is recorded or saved (tests).
    nativeHome?: NativeHome,
    // The per-folder helper roster. One instance for the host's life, so unchanged folders are not re-read; the
    // default sees only the built-ins and never a real home folder.
    private specialistCatalog: SpecialistCatalog = new SpecialistCatalog({ claudeUserDir: null }),
    // Create saves this in the header; resume reads only the header.
    private readStepGuard: () => number | null = () => null,
    continuation: Continuation = {},
    // Null = the catalog does not say; nothing about thinking is then sent.
    reasoningFactsLookup: (binding: ModelBinding) => Promise<ReasoningFacts | null> = async () => null,
    // The spending pause in USD, or null. Read by each root chat at the start of every reply, never saved per chat.
    private readSpendPause: () => number | null = () => null,
    // The Full auto automatic check's switch, read on every call.
    private readAutoCheck: () => boolean = () => false,
  ) {
    super();
    if (nativeHome) this.heldStore = new HeldQueueStore(path.join(nativeHome.root, 'held-queue'));
    this.broker.on('hook-event', (event) => this.emit('hook-event', event));
    // The one place a ledger write becomes a screen push: every ledger method goes through it, and `changed` holds
    // only the records it touched.
    this.ledger = nativeHome
      ? new DelegationLedger(nativeHome, (cwd, parentId, changed) => {
          for (const rec of changed) {
            this.emit('specialists-event', { kind: 'run', sessionId: parentId, run: this.delegations.runViewFor(parentId, rec) } satisfies SpecialistsEvent);
          }
        })
      : undefined;
    this.nativeHome = nativeHome;
    this.assistants = nativeHome ? new AssistantStore(nativeHome) : undefined;
    this.delegatedModels = nativeHome ? new DelegatedModels(nativeHome) : undefined;
    this.linkedAgents = nativeHome ? new LinkedAgents(nativeHome) : undefined;
    this.linkedOrphans = nativeHome ? new LinkedOrphans(path.join(nativeHome.root, LINKED_GROUPS_DIR)) : undefined;
    this.linkedRuns = new LinkedRuns({
      groups: this.linkedOrphans,
      ask: (req) => this.broker.ask(req),
      cancelAsks: (raisedBy) => this.broker.cancelSession(raisedBy),
      emit: (event) => this.emit('transcript-event', event),
      permissionMode: (sessionId) => this.modeFor.get(sessionId) ?? 'ask',
      resolve: (command) => this.linkedAgents?.resolve(command) ?? Promise.resolve(null),
    });
    this.modeStore = nativeHome ? new PermissionModeStore(nativeHome) : undefined;
    this.settings = new ChatModelSettings(nativeHome, (sessionId) => this.live.has(sessionId), reasoningFactsLookup, (sessionId) => {
      const entry = this.live.get(sessionId);
      if (entry) this.republishWindow(sessionId, entry);
    });
    this.continuation = continuation;
    this.history = new ChatHistory({ store: this.store, continuation, get: (sessionId) => this.live.get(sessionId), notSaved: (sessionId, entry, error) => this.noteNotSaved(sessionId, entry, error) });
    this.deliveries = new ParentDeliveries({
      get: (sessionId) => this.live.get(sessionId),
      has: (sessionId) => this.live.has(sessionId),
      entryReady: (entry) => this.entryReady(entry),
      isIdle: (sessionId) => this.isIdle(sessionId),
      startIdlePass: (sessionId, entry) => this.startTurns(sessionId, entry, IDLE_PASS),
      shell: (sessionId) => this.shells.get(sessionId),
      store: this.store,
      ledger: this.ledger,
      nativeHome,
      specialistCatalog: this.specialistCatalog,
    });
    this.delegations = new Delegations({
      get: (sessionId) => this.live.get(sessionId),
      has: (sessionId) => this.live.has(sessionId),
      send: (sessionId, text) => this.send(sessionId, text),
      isWaitingOnUser: (sessionId) => this.broker.isWaitingOnUser(sessionId),
      entryReady: (entry) => this.entryReady(entry),
      isChildOf: (parentId, childId) => this.childrenOf.get(parentId)?.has(childId) ?? false,
      createChild: (parentId, childOpts) => this.createChild(parentId, childOpts),
      reopenChild: (parent, args) => this.reopenChild(parent, args),
      bindReservation: (token, childId) => this.bindReservation(token, childId),
      releaseReservation: (token) => this.releaseReservation(token),
      destroy: (sessionId) => this.destroy(sessionId),
      interrupt: (sessionId) => this.interrupt(sessionId),
      emit: (event) => this.emit('specialists-event', event),
      ledger: this.ledger,
      store: this.store,
      nativeHome,
      specialistCatalog: this.specialistCatalog,
      deliveries: this.deliveries,
    });
    this.shells = new HostedShells({
      nativeHome,
      runningCalls: this.runningCalls,
      // Read at call time: the admin-password service is attached after construction.
      wipeUpfront: (toolCallId) => this.adminPasswordService?.wipeUpfront(toolCallId),
      isLive: (sessionId) => this.live.has(sessionId),
      changed: (event) => this.emit('shell-event', event satisfies ShellEvent),
      notice: (sessionId, text, meta, whyDropped) => this.deliveries.queueHostNotice(sessionId, text, meta, whyDropped),
    });
  }

  /** False = not a native ask, so the caller falls through to Claude Code's hooks. */
  respondPermission(requestId: string, decision: Record<string, unknown>): boolean {
    return this.broker.respond(requestId, decision);
  }

  /** A reloaded window re-sends open asks so its cards get their buttons back. */
  pendingAskEventsFor(sessionId: string): HookEvent[] {
    return this.broker.pendingEventsFor(sessionId);
  }

  setAdminPasswordService(service: AdminPasswordServiceLike | null): void {
    this.adminPasswordService = service;
  }

  /** Builds the password service on this host's own broker and RunningCalls. `sudoAskpassPath` is the wrapper, not the
   *  helper script the verifier checks: resolve both in one place. */
  attachAdminPassword(askpass: AskpassServer, sudoAskpassPath: string): AdminPasswordServiceLike {
    const service = new AdminPasswordService({
      broker: this.broker,
      askpass,
      runningCalls: this.runningCalls,
      resolveSpecialistChild: (sessionId) => this.resolveSpecialistChildFor(sessionId),
    });
    service.on('accepted', ({ sessionId, toolCallId }: { sessionId: string; toolCallId: string }) => {
      this.shells.get(sessionId)?.markAdmin(toolCallId);
    });
    this.setAdminPasswordService(service);
    // The caller attaches only once the askpass is available, so the socket path exists.
    this.adminPasswordEnvValue = askpass.socketPath
      ? {
          SUDO_ASKPASS: sudoAskpassPath,
          YOUCODED_ASKPASS_SOCKET: askpass.socketPath,
          YOUCODED_ASKPASS_RUNTIME: process.execPath,
        }
      : null;
    return service;
  }

  /** The askpass server must be built on this same instance: its ancestry check reads it. */
  runningCallsForAskpass(): RunningCalls {
    return this.runningCalls;
  }

  /** Test seam: the env the last attach computed. */
  get adminPasswordEnv(): Record<string, string> | null {
    return this.adminPasswordEnvValue;
  }

  private resolveSpecialistChildFor(sessionId: string): { parentId: string; childId: string; agentType: string; title: string; parentToolCallId: string } | null {
    const meta = this.specialistMetaByChildId.get(sessionId);
    if (!meta) return null;
    return { parentId: meta.parentId, childId: sessionId, agentType: meta.agentType, title: meta.title, parentToolCallId: meta.parentToolCallId };
  }

  /** Never log or keep `password`. False = no service, or an unknown or expired request. */
  submitAdminPassword(requestId: string, password: string): boolean {
    return this.adminPasswordService?.submit(requestId, password) ?? false;
  }

  setModelReleasedHandler(fn: (modelId: string) => void): void {
    this.onModelReleased = fn;
  }

  private retainModel(sessionId: string, modelId: string): void {
    let set = this.modelRefs.get(modelId);
    if (!set) { set = new Set(); this.modelRefs.set(modelId, set); }
    set.add(sessionId);
  }

  private releaseModel(sessionId: string, modelId: string): void {
    const set = this.modelRefs.get(modelId);
    if (!set) return;
    set.delete(sessionId);
    if (set.size === 0) {
      this.modelRefs.delete(modelId);
      try { this.onModelReleased?.(modelId); } catch { /* best-effort */ }
    }
  }

  sessionsForModel(modelId: string): string[] {
    return [...(this.modelRefs.get(modelId) ?? [])];
  }

  /** The provider id a live session is bound to right now (null if not live): a move starts the chat on this same provider on the other device, never on another one that serves the same model id. */
  providerForSession(sessionId: string): string | null {
    return this.live.get(sessionId)?.session.binding.providerId ?? null;
  }

  /** The model a live session is bound to right now (null if not live). */
  modelForSession(sessionId: string): string | null {
    return this.live.get(sessionId)?.session.binding.modelId ?? null;
  }

  /** Null unless local: loading a cloud id into the engine boots it for nothing. */
  async localModelForSession(sessionId: string): Promise<string | null> {
    const binding = this.live.get(sessionId)?.session.binding;
    const type = binding ? await this.providerTypeFor(binding).catch(() => null) : null;
    return type === 'local-engine' ? binding!.modelId : null;
  }

  /** Read the chat's opening into a loading local engine so the first reply starts sooner. Never throws. */
  async prewarmLocal(sessionId: string): Promise<void> {
    const entry = this.live.get(sessionId);
    if (!entry || entry.parentSessionId) return;
    if ((await this.localModelForSession(sessionId).catch(() => null)) == null) return;
    if (this.live.get(sessionId) === entry) entry.session.prewarm();
  }

  /** Throws on an unknown mode (a wiring bug). Pending asks are untouched; the next tool reads the new mode. */
  setPermissionMode(sessionId: string, mode: NativePermissionMode): NativePermissionMode {
    const VALID: NativePermissionMode[] = ['ask', 'auto-edit', 'plan', 'full-auto'];
    if (!VALID.includes(mode)) {
      throw new Error(`Unknown native permission mode: ${String(mode)} (expected one of ${VALID.join(', ')}).`);
    }
    this.planReturn.leaving(sessionId, this.modeFor.get(sessionId));
    this.applyMode(sessionId, mode);
    return mode;
  }

  private applyMode(sessionId: string, mode: NativePermissionMode): void {
    this.modeFor.set(sessionId, mode);
    this.emitMode(sessionId);
    // Best-effort: a failed save only means a resume starts from the preset default.
    this.modeStore?.set(sessionId, () => this.savedMode(sessionId, mode)).catch((err) => {
      log('WARN', 'NativeSessionHost', 'could not save the permission mode; a resume will start from the preset default', { sessionId, error: String(err) });
    });
  }

  private savedMode(sessionId: string, fallback: NativePermissionMode): SavedPermissionMode {
    const mode = this.modeFor.get(sessionId) ?? fallback;
    return mode === 'plan' ? `plan:${this.planReturn.returnTo(sessionId)}` : mode;
  }

  /** The person approved the plan: back to the mode they planned from. A mode they already switched
   *  to by hand is kept. Returns the mode now in force. */
  private approvePlan(sessionId: string): NativePermissionMode {
    if (this.getPermissionMode(sessionId) !== 'plan') return this.getPermissionMode(sessionId);
    const back = this.planReturn.returnTo(sessionId);
    this.planReturn.used(sessionId, back);
    this.applyMode(sessionId, back);
    return back;
  }

  /**
   * Before a chat that moved in from another device resumes here: set the mode it resumes in (saved like a chip choice), or, with null, forget any older mode this device held for it so the preset's own default applies.
   * WHY (carried-start.ts): the saved mode is per device, so one left over from when the chat last lived here could be looser than the mode the chat has now.
   */
  async setStartMode(sessionId: string, mode: NativePermissionMode | null): Promise<void> {
    // WHY the in-memory copy too: it is kept after a chat closes and outranks the saved file at the next resume (seedMode), so a chat reopened in the same run would ignore the mode set here.
    const working = mode === 'ask' || mode === 'auto-edit' || mode === 'full-auto' ? mode : null;
    if (mode !== null && !working) return;
    if (working) this.modeFor.set(sessionId, working); else this.modeFor.delete(sessionId);
    if (!this.modeStore) return;
    if (working) await this.modeStore.set(sessionId, () => working);
    else await this.modeStore.clear(sessionId);
  }

  /** A choice already made wins. Pushed because the chip's pull can run before the mode exists. */
  private seedMode(sessionId: string, fallback: WorkingPermissionMode, saved?: SavedPermissionMode | null): void {
    if (!this.modeFor.has(sessionId)) {
      const { mode, returnTo } = parseSavedMode(saved ?? fallback);
      this.modeFor.set(sessionId, mode);
      // A saved choice is one that was in use; the preset's default is only the floor to start from.
      if (saved) this.planReturn.used(sessionId, returnTo);
    }
    this.planReturn.seed(sessionId, fallback);
    this.emitMode(sessionId);
  }

  private emitMode(sessionId: string): void {
    const mode = this.modeFor.get(sessionId);
    if (mode) this.emit('permission-mode', { sessionId, mode });
  }

  /** Revokes on disk and in every live chat's memory (decisions union both, so disk alone would keep granting): callers
   *  use this, never the store's remove. The cross-project bucket reaches every chat; otherwise match by slug, since
   *  different folders can share one. sameRule ignores disk-only fields. */
  async revokeRule(slug: string, rule: PermissionRule): Promise<boolean> {
    const hit = await this.permissionStore.remove(slug, rule);
    for (const [sessionId, entry] of this.live) {
      // The cross-project bucket is no folder, so it must be cleared in every live chat.
      if (slug !== CROSS_PROJECT_SLUG && nativeStoreSlug(entry.cwd) !== slug) continue;
      const mem = this.rememberedFor.get(sessionId);
      if (!mem) continue;
      this.rememberedFor.set(sessionId, mem.filter((r) => !sameRule(r, rule)));
    }
    return hit;
  }

  /** Clears one project's rules on disk and in memory; the cross-project slug removes only cross-project rules. */
  async revokeProject(slug: string): Promise<boolean> {
    const hit = await this.permissionStore.removeProject(slug);
    for (const [sessionId, entry] of this.live) {
      // Only the cross-project grants: each chat's own project grants stay.
      if (slug === CROSS_PROJECT_SLUG) {
        const mem = this.rememberedFor.get(sessionId);
        if (mem) this.rememberedFor.set(sessionId, mem.filter((r) => !isCrossProjectRule(r)));
        continue;
      }
      // Delete rather than set empty.
      if (nativeStoreSlug(entry.cwd) === slug) this.rememberedFor.delete(sessionId);
    }
    return hit;
  }

  /** Re-reads mode and remembered rules on every call. A helper's `specialistScope` also sees rules saved for that
   *  helper type; the root chat never does. */
  private buildDecide(sessionId: string, cwd: string, presetRules: PermissionRule[], opts?: { specialistScope?: string }) {
    const scope = opts?.specialistScope;
    const inScope = (r: PermissionRule) => (
      scope === undefined ? r.specialist === undefined : (r.specialist === undefined || r.specialist === scope)
    );
    return async (tool: string, subject: string | undefined, where?: { shellCwd?: string; envChanged?: boolean; work?: Allowance; input?: unknown }) => {
      const chosen = this.modeFor.get(sessionId) ?? 'ask';
      // Planning reads under the mode it goes back to, so it can never be allowed more than that mode.
      const planning = chosen === 'plan';
      const mode = chosen === 'plan' ? this.planReturn.returnTo(sessionId) : chosen;
      // Disk plus this session's memory, so a new grant works before the save finishes.
      const rememberedRules = [...await this.permissionStore.rulesFor(cwd), ...(this.rememberedFor.get(sessionId) ?? [])].filter(inScope);
      const judge = async (mode: WorkingPermissionMode): Promise<PermissionDecision> => {
        // File-level checks for the built-in read-only list, judged from where the shell is now.
        const readOnlyChecks = tool === 'Bash' && subject !== undefined && mode !== 'full-auto'
          ? await readOnlyChecksFor(subject, where?.shellCwd ?? cwd, getShell().label === 'PowerShell', where?.envChanged === true, where?.work) : undefined;
        const layers = { planning, presetRules, modeRules: rulesForMode(mode), denyList: DESTRUCTIVE_DENY_LIST, rememberedRules };
        const powershell = getShell().label === 'PowerShell';
        let decision = decidePermission(tool, subject, layers, { powershell: getShell().label === 'PowerShell', readOnlyChecks, cwd }, where?.work);
        // A chain is allowed when every part is. Judged here because each part's file checks are async and depend on
        // earlier `cd`s.
        if (decision.action === 'ask' && tool === 'Bash' && subject !== undefined && !powershell) {
          const parts = splitChain(subject, where?.work);
          if (parts) {
            let dir: string | null = where?.shellCwd ?? cwd; // null once a `cd` we cannot follow has run
            const judged: Array<{ text: string; context: { powershell: boolean; readOnlyChecks?: { pathsOk: boolean; gitOk: boolean }; cwd: string }; free?: boolean }> = [];
            for (const text of parts) {
              const step = plainCdTarget(text);
              if (step !== null) {
                if (dir !== null) dir = path.join(dir, step);
                judged.push({ text, context: { powershell, cwd }, free: true });
                continue;
              }
              if (text.startsWith('cd ') || text === 'cd') dir = null; // a cd that leaves the project: later parts are not "look-only"
              const checks = mode !== 'full-auto' && dir !== null
                ? await readOnlyChecksFor(text, dir, false, where?.envChanged === true, where?.work) : undefined;
              judged.push({ text, context: { powershell, readOnlyChecks: checks, cwd } });
            }
            const chain = decideChainParts(judged, layers, where?.work);
            if (chain) decision = chain;
          }
        }
        return decision;
      };
      let decision = await judge(mode);
      // Full auto: whatever Auto edit would have asked about (and a few things it would not) is checked first,
      // unless a saved rule already covers it.
      if (mode === 'full-auto' && !planning && decision.action === 'allow' && this.readAutoCheck()) {
        const saved = decidePermission(tool, subject, { presetRules: [], modeRules: [], denyList: [], rememberedRules },
          { powershell: getShell().label === 'PowerShell', cwd }, where?.work).action === 'allow';
        if (!saved && ((await judge('auto-edit')).action !== 'allow' || checkedDespiteAutoEdit(tool, subject, where?.input, cwd))) {
          decision = { ...decision, needsCheck: true };
        }
      }
      // Only explicit admin rules set this, never the Full Auto baseline. Such a rule is a saved one: no check.
      return tool === 'Bash' && subject !== undefined && hasAdminApproval(rememberedRules, subject, mode)
        ? { ...decision, needsCheck: undefined, passwordlessAdminAllowed: true,
          ...(hasAdminApproval(rememberedRules, subject, 'ask') ? { passwordlessAdminExact: true } : {}) } : decision;
    };
  }

  /** The clamped context window and capability profile for a binding. */
  private async resolveContextAndProfile(binding: ModelBinding, mode?: ContextMode): Promise<{ contextLength: number | null; profile: CapabilityProfile; pricing: ModelPricing | null; free: boolean; slotsUnknown: boolean; contextMode?: ContextMode }> {
    const { contextLength: raw, totalSlots, onThisComputer, maxOutputTokens, contextMode } = await this.contextAndSlotsFor(binding, mode);
    const discoveredSlots = totalSlots ?? undefined;
    const type = (await this.providerTypeFor(binding)) ?? 'openrouter';     // unknown → cloud-safe default
    // The registry ceiling is for local models only: a hosted id can match a local family and be wrongly capped.
    const contextLength = type === 'local-engine' ? effectiveContextForModel(raw, binding.modelId) : raw;
    const support = await this.catalogSupportFor(binding);
    const profile = resolveProfile({
      providerType: type, modelId: binding.modelId, contextLength, supportsVision: support?.vision, maxOutputTokens,
      supportsTools: refusedTools(binding) ? false : support?.tools,
      // Undefined for every non-local binding.
      totalSlots: discoveredSlots,
      onThisComputer,
    });
    const pricing = await this.pricingFor(binding);
    // Free means this machine or an all-zero rate card. An unidentified provider counts as metered.
    const free = type === 'local-engine' || isFreePricing(pricing);
    // The local model was not loaded, so the engine could not say (see refreshSlotsAfterTurn).
    const slotsUnknown = type === 'local-engine' && totalSlots == null;
    return { contextLength, profile, pricing, free, slotsUnknown, contextMode };
  }

  /** After a turn has loaded the model, re-read its real slot count and window and re-apply if either differs. A
   *  still-unknown reading leaves the flag set. Never throws. */
  private async refreshLocalSlots(sessionId: string, entry: LiveEntry): Promise<void> {
    try {
      const binding = entry.session.binding;
      const r = await this.resolveContextAndProfile(binding, this.settings.contextMode(sessionId));
      if (this.live.get(sessionId) !== entry) return;   // destroyed while we asked
      // The model was switched while asking: this reading is for the old one.
      const now = entry.session.binding;
      if (now.providerId !== binding.providerId || now.modelId !== binding.modelId) return;
      if (r.slotsUnknown) return;
      entry.refreshSlotsAfterTurn = false;
      const capUnchanged = r.profile.maxConcurrentSpecialists === entry.session.profileSnapshot.maxConcurrentSpecialists;
      const windowUnchanged = r.contextLength === entry.session.contextWindowTokens;
      if (capUnchanged && windowUnchanged) return;
      entry.session.setBinding(binding, r.contextLength, r.profile, r.pricing, r.free);
      this.republishWindow(sessionId, entry);
    } catch (err) {
      log('WARN', 'NativeSessionHost', 'could not re-read the local engine\u2019s slot count after the turn — helper cap unchanged', { sessionId, error: String((err as any)?.message ?? err) });
    }
  }

  private async prepareSkillCatalog(cwd: string): Promise<SkillCatalog> {
    return timeSessionSetup('native-skills', async () => typeof this.skillCatalog === 'function' ? this.skillCatalog(cwd)
      : this.skillCatalog ?? createSkillCatalog(undefined, cwd));
  }

  private toolWiring(sessionId: string, cwd: string, preset: ResolvedPreset, profile: CapabilityProfile, gitSnapshot: string, triggers: TriggerIndex, projectInstructionFiles: readonly ProjectInstructionFile[], skillCatalog: SkillCatalog, contextNote?: string): Pick<HarnessSessionOpts, 'tools' | 'blockedTools' | 'noConnectedServices' | 'decide' | 'askUser' | 'plan' | 'systemPrompt' | 'promptParts' | 'toolServices' | 'skillCatalog' | 'triggers' | 'internalReadRoots' | 'specialistRoster' | 'shells' | 'runningCalls' | 'adminPasswordEnv' | 'adminPasswordService' | 'spendPause'> {
    return {
      // Root chats only: buildSpecialistSession does not use this.
      spendPause: () => this.readSpendPause(),
      ...(this.pageNotes.has(sessionId) ? { pageChat: true } : {}),
      shells: this.shells.registryFor(sessionId, cwd),
      runningCalls: this.runningCalls,
      // Spread so the key is absent, not undefined, when nothing is attached.
      ...(this.adminPasswordEnvValue ? { adminPasswordEnv: this.adminPasswordEnvValue } : {}),
      ...(this.adminPasswordService ? { adminPasswordService: this.adminPasswordService } : {}),
      tools: deviceTools().filter((t) => !preset.blockedTools.has(t.name)),
      blockedTools: preset.blockedTools,
      noConnectedServices: preset.noConnectedServices,
      // Read live from the catalog; the caller must have awaited ensureFresh(cwd) first.
      specialistRoster: withoutTools(this.specialistCatalog.roster(cwd), preset.blockedTools),
      triggers,
      // The one folder a root chat may read without an outside-folder prompt: this project's spilled helper reports,
      // not the transcripts beside them. Helpers never get it.
      ...(this.nativeHome ? { internalReadRoots: [path.join(this.nativeHome.root, 'sessions', nativeStoreSlug(cwd), SPECIALIST_REPORT_SPILL_SUBDIR)] } : {}),
      // One catalog, prepared for this folder, so another project's skills never leak in.
      skillCatalog,
      decide: this.buildDecide(sessionId, cwd, preset.presetRules),
      // The mode is read at ask time: the Full Auto footer keys on it.
      // A plan ask carries the mode Approve goes back to, which its card names.
      askUser: (req) => this.broker.ask({ ...req, permissionMode: req.toolName === 'ExitPlanMode' ? this.planReturn.returnTo(sessionId) : this.getPermissionMode(sessionId), chainsHonoured: getShell().label !== 'PowerShell',
        ...(req.toolName === 'Task' ? { automaticModels: automaticDelegatedModels(this.getBinding(sessionId)?.providerId),
          ...(preset.blockedTools.size ? { blockedTools: [...preset.blockedTools] } : {}) } : {}) }),
      plan: { active: () => this.getPermissionMode(sessionId) === 'plan', approve: () => this.approvePlan(sessionId) },
      // `specialists` is always present; the session itself decides whether the Task tool is attached.
      toolServices: {
        ...(this.toolServices ?? {}),
        specialists: {
          reserve: (parentId: string, reserveOpts: { writer: boolean }) => this.reserveSpecialist(parentId, reserveOpts),
          release: (token: SpecialistReservation) => this.releaseReservation(token),
          trySpendSpawnBudget: (parentId: string) => this.trySpendSpecialistSpawnBudget(parentId),
          spawn: (parentId: string, spawnOpts: Parameters<NativeSessionHost['spawnSpecialist']>[1]) =>
            this.spawnSpecialist(parentId, spawnOpts),
          spawnBackground: (parentId: string, spawnOpts: Parameters<NativeSessionHost['spawnSpecialistBackground']>[1]) =>
            this.spawnSpecialistBackground(parentId, spawnOpts),
          // What the Task tool's list shows.
          listStatus: (parentId: string) => {
            const e = this.live.get(parentId);
            if (!e) return null;
            const specialists = this.delegations.buildSpecialistStatus(parentId, e.cwd);
            // Same listing as BashOutput's, including commands from before a restart.
            const shells = shellListLines(this.shells.get(parentId));
            if (!specialists && shells.length === 0) return null;
            return [
              specialists ? `Specialists:\n${specialists}` : null,
              shells.length ? `Background commands:\n${shells.join('\n')}` : null,
            ].filter(Boolean).join('\n\n');
          },
          steerSpecialist: (parentId: string, childId: string, text: string) => this.steerSpecialist(parentId, childId, text),
          interruptSpecialist: (parentId: string, childId: string) => this.interruptSpecialist(parentId, childId),
          resumeSpecialist: (parentId: string, resumeOpts: Parameters<NativeSessionHost['resumeSpecialist']>[1]) =>
            this.resumeSpecialist(parentId, resumeOpts),
        },
        ...(this.linkedAgents ? { linkedAgents: this.linkedAgentService(this.linkedAgents) } : {}),
        // A null catalog means "cannot confirm this id", never a guess.
        ...(this.delegatedModels
          ? { models: { designated: this.delegatedModels, catalog: this.toolServices?.modelCatalog ?? (async () => null) } }
          : {}),
      },
      // The git line is precomputed: reading it here would block the app. The prompt is never reassembled, even on a
      // model switch, which keeps the cache prefix stable. Built once as parts, so the context panel shows exactly
      // what the model got.
      ...(() => {
        const promptParts = assembleSystemPromptParts({ presetBody: preset.body, cwd, appVersion: this.appVersion, promptVariant: profile.promptVariant, hasTools: profile.supportsTools, instructionBudgetTokens: profile.injectionBudgetTokens, supportsParallelToolCalls: profile.supportsParallelToolCalls, audience: 'user', canNotify: profile.runsHere === false, presetName: preset.manifest.name, gitSnapshot, projectInstructionFiles, media: !!this.toolServices?.media && profile.maxToolPresentation !== 'simplified' && !preset.blockedTools.has('make_picture'), pageNote: this.pageNotes.get(sessionId) });
        // WHY one more part at the END: the note is part of the instructions only, never of the chat.
        const parts = contextNote ? [...promptParts, { id: 'steering' as const, label: 'Where this chat runs', text: contextNote }] : promptParts;
        return { promptParts: parts, systemPrompt: parts.map((p) => p.text).join('\n\n') };
      })(),
    };
  }

  /** At launch: ends outside agents a crashed run of the app left behind. */
  sweepLinkedOrphans(): Promise<number[]> { return this.linkedOrphans?.sweepStale() ?? Promise.resolve([]); }

  /** Ends the turn before its agent: ending only the agent hands the turn a result, and it asks the model again
   *  while the chat is closing. */
  private async stopLinkedRuns(sessionId?: string): Promise<void> {
    for (const id of this.linkedRuns.sessions(sessionId)) this.live.get(id)?.session.interrupt();
    await this.linkedRuns.stop(sessionId);
  }

  private linkedAgentService(agents: LinkedAgents): NonNullable<ToolServices['linkedAgents']> {
    return {
      enabled: () => agents.enabledNow(),
      run: async ({ agentId, ...req }) => {
        const agent = agents.specFor(agentId);
        if (!agent) return { text: `“${agentId}” is not switched on. The user turns outside agents on in Settings → Assistant settings → Specialists.`, isError: true };
        return this.linkedRuns.run({ ...req, agent });
      },
    };
  }

  startupStateFor(sessionId: string): NativeStartupState | undefined {
    return this.starts.get(sessionId)?.state ?? this.live.get(sessionId)?.toolStartup?.state;
  }
  startupAction(sessionId: string, attemptId: string, action: NativeStartupAction): boolean {
    return this.live.get(sessionId)?.toolStartup?.act(attemptId, action) ?? false;
  }
  private entryReady(entry: LiveEntry): boolean { return !entry.toolStartup || entry.toolStartup.isReady; }
  inputAdmission(sessionId: string): object | undefined {
    const entry = this.live.get(sessionId);
    return entry && this.entryReady(entry) ? entry : undefined;
  }
  inputAdmissionCurrent(sessionId: string, token: object): boolean {
    return this.live.get(sessionId) === token && this.inputAdmission(sessionId) === token;
  }
  private activateTools(sessionId: string, entry: LiveEntry, tools: SessionToolsStartup, seeded: McpLease['servers'] | undefined, reseed?: (current: () => boolean) => Promise<void>): void {
    tools.activate({
      isCurrent: () => this.live.get(sessionId) === entry,
      install: async (lease, current) => {
        if (!current()) return;
        entry.session.setMcpServers(lease?.servers);
        if (reseed && seeded !== lease?.servers) await reseed(current);
        if (!current()) return;
        entry.compactionGeneration = this.history.restoredGeneration(entry.session) ?? entry.compactionGeneration;
      },
      ready: () => {
        try {
          // The size choice is on every copy of the record, so an unchanged one sends nothing.
          const context = { ...this.buildSessionContext(sessionId, entry), contextSize: this.settings.contextSizeInfo(sessionId, entry.session.profileSnapshot.providerType, entry.session.contextWindowTokens), effort: this.settings.effortInfo(sessionId, entry.session.binding) };
          if (JSON.stringify(context) !== JSON.stringify(entry.sessionContext)) {
            entry.sessionContext = context; this.emit('session-context', { sessionId, context });
          }
        } catch (error) { log('WARN', 'NativeSessionHost', 'could not describe finalized tools', { sessionId, errorType: error instanceof Error ? error.name : 'unknown' }); }
        this.kickReadyQueue(sessionId, entry);
        if (this.deliveries.hasWaiting(sessionId)) this.deliveries.kickIdle(sessionId);
      },
    });
  }

  /** Records an "Always allow" in memory and saves it in the background. Also used for a helper's routed ask, under the
   *  parent's id and folder; buildDecide's scope filter keeps it to that helper type. */
  private rememberRule(sessionId: string, cwd: string, rule: PermissionRule): void {
    // Memory first, so it holds even if the save fails or loses a race.
    const mem = this.rememberedFor.get(sessionId) ?? [];
    if (!mem.some((r) => sameRule(r, rule))) {
      mem.push(rule);
      this.rememberedFor.set(sessionId, mem);
    }
    void this.permissionStore.remember(cwd, rule).catch((err) => {
      log('ERROR', 'NativeSessionHost', 'remember-rule persist failed', { sessionId, error: String(err) });
    });
  }

  // Tickets, not a send queue: a refused send stays a draft, and closing an opening chat invalidates its pending work.
  private starts = new SessionStartRegistry<SessionToolsStartup>(tools => {
    if (tools.isAttached) tools.cancel(); else void tools.dispose();
  });
  private beginStartup(sessionId: string, noToolServers = false): SessionStartTicket<SessionToolsStartup> {
    const tools = new SessionToolsStartup({
      // WHY (talk-only engine): a chat without its project can use no tool, so none of the person's tool servers is started for it (no process, no connection); the lease is simply "none".
      acquire: noToolServers ? async () => undefined : retry => timeSessionSetup('native-mcp', async () => retry ? this.mcpManager?.acquire(sessionId, { retryFailed: true }) : this.mcpManager?.acquire(sessionId)),
      changed: state => this.emit('startup-state', { sessionId, state }),
      reportError: error => log('WARN', 'NativeSessionHost', 'session tool initialization failed', { sessionId, errorType: error instanceof Error ? error.name : 'unknown' }),
    });
    const ticket = this.starts.begin(sessionId, tools);
    this.emit('startup-state', { sessionId, state: tools.state });
    return ticket;
  }
  private finishStartup(ticket: SessionStartTicket<SessionToolsStartup>): void {
    if (!this.starts.isCurrent(ticket)) return;
    if (!this.live.has(ticket.sessionId)) void ticket.value.dispose();
    this.starts.finish(ticket);
  }
  private assertStartup(ticket: SessionStartTicket<SessionToolsStartup>): void { this.starts.assertCurrent(ticket); }

  /** Every session's events pass here, helpers included, with who pays for them (usage view). */
  private noteUsage(session: HarnessSession, event: TranscriptEvent): void {
    // Only events that carry a figure: this runs for every streamed piece of a reply.
    if (!(event.data as { usage?: unknown } | undefined)?.usage) return;
    this.emit('usage-spent', event, {
      modelId: session.binding.modelId,
      providerType: session.profileSnapshot?.providerType, runsHere: session.profileSnapshot?.runsHere,
    });
  }

  /** Forwards a new session's events to the screen at once and appends each behind. */
  private wire(sessionId: string, cwd: string, session: HarnessSession, toolStartup: SessionToolsStartup, projectInstructionFiles: readonly ProjectInstructionFile[] = []): LiveEntry {
    const entry: LiveEntry = { session, cwd, appendChain: Promise.resolve(), compactionGeneration: this.history.restoredGeneration(session) ?? 0, queue: [], inFlight: false, toolStartup, projectInstructionFiles };
    this.live.set(sessionId, entry);
    this.restoreHeld(sessionId, entry);
    // Waiting reports and notices are delivered at the driver's safe gaps, mid-turn.
    session.setDeliveryBoundary(async () => {
      if (this.live.get(sessionId) !== entry || entry.holdDeliveries || entry.quiescing) return;
      await this.deliveries.drainDeliveries(sessionId, entry, 'boundary');
    });
    this.retainModel(sessionId, session.binding.modelId); // ref-count this model
    // 'remember-rule' is a plain emitter event, not a transcript event.
    session.on('remember-rule', (rule: PermissionRule) => this.rememberRule(sessionId, cwd, rule));
    session.on('tools-refused', () => this.republishWindow(sessionId, entry));
    session.on('transcript-event', (event: TranscriptEvent) => {
      if (event.type === 'session-error') entry.queueHeld = true;
      else if (event.type === 'turn-complete') entry.queueHeld = false;
      // Counted at the injection itself, as proof it happened.
      if (event.type === 'user-message' && event.data.injected) entry.noticeReceipts = (entry.noticeReceipts ?? 0) + 1;
      // A message of the person's own shows which mode is really in use (what Approve goes back to).
      if (event.type === 'user-message' && !event.data.injected) this.planReturn.used(sessionId, this.getPermissionMode(sessionId));
      if (event.type === 'user-message' && event.data.injected === 'specialist-report') {
        const meta = event.data.injectedMeta;
        if (meta && 'childId' in meta) (entry.injectedReports ??= new Set()).add(reportKey(meta.childId, meta.parentToolCallId, meta.runNumber));
      }
      this.noteUsage(session, event);
      // Not gated on disk.
      this.emit('transcript-event', withLiveCompactionOperation(event, entry.compactionOperation));
      this.history.persist(sessionId, cwd, entry, event, 'append failed');
      // A spending pause holds helper reports as Stop does, or a finished helper would start a paid reply by itself.
      // Keep going or the next message delivers them.
      if (event.type === 'turn-complete' && event.data.stopReason === 'spend_limit') this.holdReports(sessionId, entry);
    });
    // Every chat carries the "what the assistant was given" line: after the listeners, before held messages run. Never
    // fatal.
    try {
      entry.sessionContext = { ...this.buildSessionContext(sessionId, entry), contextSize: this.settings.contextSizeInfo(sessionId, entry.session.profileSnapshot.providerType, entry.session.contextWindowTokens), effort: this.settings.effortInfo(sessionId, entry.session.binding) };
      this.emit('session-context', { sessionId, context: entry.sessionContext });
      // Loads without blocking the open.
      void this.refreshEffort(sessionId, entry);
    } catch (err) {
      log('ERROR', 'NativeSessionHost', 'could not describe the session context', { sessionId, error: String(err) });
    }

    return entry;
  }

  /** The "what the assistant was given" record, built once per root session. No file bodies (hundreds of KB);
   *  sessionContextText fetches each when opened. */
  private buildSessionContext(sessionId: string, entry: LiveEntry): SessionContext {
    const session = entry.session;
    // Here, not at one caller: the record is rebuilt when tools finish starting.
    const assistantName = this.getHarnessName(sessionId);
    const inv = session.contextInventory();
    const ruleFiles = inv.ruleFiles.map((r) => ({
      name: path.basename(r.path), path: r.path, scope: 'project' as const,
      when: r.globs.length === 1 ? r.globs[0] : `${r.globs[0]} +${r.globs.length - 1} more`,
    }));
    // Helpers from folders, and only when the chat has the tool that starts them. Built-ins are the engine's own.
    const helperFiles = !inv.toolNames.includes('Task') ? [] : this.specialistCatalog.snapshot(entry.cwd).entries
      .filter((e) => e.offered && e.source !== 'builtin' && e.path)
      .map((e) => ({
        name: e.definition.displayName, path: e.path!, description: e.definition.description,
        scope: e.definition.grantScope === 'project' ? 'project' as const : 'global' as const,
      }));
    return {
      ...(assistantName ? { assistantName } : {}),
      modelLabel: session.binding.modelId,
      contextWindowTokens: session.contextWindowTokens,
      summary: null,
      systemPrompt: inv.systemPrompt,
      // Project instructions have their own tab.
      systemPromptSections: inv.promptParts.filter((p) => p.id !== 'project'),
      ...instructionSummaries(entry.projectInstructionFiles ?? []),
      userInstructionsPath: everyProjectInstructionsPath(),
      ...(ruleFiles.length ? { ruleFiles } : {}),
      ...(helperFiles.length ? { helperFiles } : {}),
      skills: inv.skills.map((s) => ({ id: s.id, label: skillLabel(s.id), description: s.description, ...(s.scope ? { scope: s.scope } : {}) })),
      skillsOffered: inv.skillsOffered,
      tools: inv.toolNames,
      droppedMcpServers: inv.droppedMcpServers,
      ...(session.profileSnapshot.supportsTools ? {} : { noTools: true as const }),
      ...(entry.notSaved ? { notSaved: entry.notSaved } : {}),
    };
  }

  /** Rides the session context: it already reaches every screen, including one that opens later. */
  private noteNotSaved(sessionId: string, entry: LiveEntry, error: unknown): void {
    // A helper has no screen of its own: its failed write is reported in the chat that hired it.
    const parent = entry.parentSessionId ? this.live.get(entry.parentSessionId) : undefined;
    if (parent) this.noteNotSaved(entry.parentSessionId!, parent, error);
    if (entry.notSaved) return;
    entry.notSaved = error instanceof Error ? error.message : String(error);
    if (!entry.sessionContext) return;
    entry.sessionContext = { ...entry.sessionContext, notSaved: entry.notSaved };
    this.emit('session-context', { sessionId, context: entry.sessionContext });
  }

  /** After a model switch, re-pushes the record with the new name, window and notification sentence. Everything else
   *  describes what was given at start. */
  private republishWindow(sessionId: string, entry: LiveEntry): void {
    const prev = entry.sessionContext;
    if (!prev) return;
    const noTools = entry.session.profileSnapshot.supportsTools ? undefined : true as const;
    const next: SessionContext = { ...prev, noTools, systemPromptSections: entry.session.contextInventory().promptParts.filter((p) => p.id !== 'project'), modelLabel: entry.session.binding.modelId, contextWindowTokens: entry.session.contextWindowTokens, contextSize: this.settings.contextSizeInfo(sessionId, entry.session.profileSnapshot.providerType, entry.session.contextWindowTokens), effort: this.settings.effortInfo(sessionId, entry.session.binding) };
    if (next.noTools === prev.noTools && next.modelLabel === prev.modelLabel && next.contextWindowTokens === prev.contextWindowTokens
      && JSON.stringify(next.contextSize) === JSON.stringify(prev.contextSize)
      && JSON.stringify(next.effort) === JSON.stringify(prev.effort)
      && JSON.stringify(next.systemPromptSections) === JSON.stringify(prev.systemPromptSections)) return;
    entry.sessionContext = next;
    this.emit('session-context', { sessionId, context: next });
  }

  /** One file's text for the panel, cut by the same fitter and budget the model gets. */
  sessionContextText(sessionId: string, kind: 'project' | 'user' | 'skill', id?: string): SessionContextText | { error: string } {
    const entry = this.live.get(sessionId);
    if (!entry) return { error: 'not-live' };
    const budget = entry.session.profileSnapshot.injectionBudgetTokens;
    if (kind === 'project' || kind === 'user') {
      const files = (entry.projectInstructionFiles ?? []).filter((f) => (f.scope === 'user') === (kind === 'user'));
      // `id` only selects from the captured list; it is never read as a path.
      const found = id ? files.find(f => f.path === id) : nearestInstructionFile(files);
      if (!found) return { error: 'not-found' };
      if (found.unreadable) return { error: 'unreadable' };
      return { path: found.path, text: found.text, full: found.full, truncated: found.truncated };
    }
    if (!id) return { error: 'not-found' };
    try {
      const loaded = entry.session.loadSkillBody(id);
      const fitted = fitInjection(loaded.text, budget, loaded.file);
      return { path: loaded.file, text: fitted.text, full: loaded.text, truncated: fitted.truncated };
    } catch {
      // No guessed cause.
      return { error: 'unreadable' };
    }
  }

  async create(opts: CreateNativeSessionOpts): Promise<void> {
    const start = this.beginStartup(opts.sessionId);
    try { await this.createInner(opts, start); }
    finally { this.finishStartup(start); }
  }

  private async createInner(opts: CreateNativeSessionOpts, start: SessionStartTicket<SessionToolsStartup>): Promise<void> {
    // create() also ends in wire(), so an id still live would get a second appender.
    if (this.live.has(opts.sessionId)) {
      log('WARN', 'NativeSessionHost', 'create found a live session under the same id — destroying the orphan first', { sessionId: opts.sessionId });
      await this.destroy(opts.sessionId, { preserveStartup: true });
    }
    this.assertStartup(start);
    start.value.connect();
    const preset = await this.newChatPreset(opts.presetId);
    this.assertStartup(start);
    const stepGuard = this.readStepGuard();
    const harness = stepGuard === null
      ? preset.manifest
      : { ...preset.manifest, limits: { ...preset.manifest.limits, maxSteps: stepGuard } };
    const { contextLength, profile, pricing, free, slotsUnknown, contextMode } = await timeSessionSetup('native-profile', () => this.resolveContextAndProfile(opts.binding));
    this.assertStartup(start);
    // A new chat keeps the default size from now on.
    this.settings.rememberContextMode(opts.sessionId, contextMode, null);
    await this.store.create({
      v: 1,
      sessionId: opts.sessionId,
      harnessId: preset.manifest.id,
      binding: opts.binding,
      cwd: opts.cwd,
      createdAt: Date.now(),
      ...(stepGuard === null ? {} : { stepGuard }),
      ...(preset.custom ? { assistant: preset.manifest } : {}),
    });
    this.assertStartup(start);
    // A mode the user already set wins.
    this.seedMode(opts.sessionId, preset.defaultMode);
    // The roster must be loaded before toolWiring reads it, or the first turn ships an empty one.
    await timeSessionSetup('native-specialists', () => this.specialistCatalog.ensureFresh(opts.cwd));
    await this.linkedAgents?.load();
    this.assertStartup(start);
    const [gitSnapshot, triggers, projectInstructionFiles, skillCatalog] = await Promise.all([gitSnapshotAsync(opts.cwd), buildTriggerIndex(opts.cwd), timeSessionSetup('native-instructions', () => prepareProjectInstructions(opts.cwd, profile.injectionBudgetTokens)), this.prepareSkillCatalog(opts.cwd)]);
    this.assertStartup(start);
    // Tools may still be connecting; no turn is admitted before they attach.
    const mcpServers = start.value.lease?.servers;
    let session: HarnessSession;
    try {
      // A failed construction releases its own connections without waiting for them.
      session = new HarnessSession(
        { sessionId: opts.sessionId, cwd: opts.cwd, harness, binding: opts.binding, contextLength, profile, pricing, free,
          reasoning: this.settings.reasoningWiring(opts.sessionId),
          assertReady: () => { if (!start.value.isReady) throw new Error('This conversation is not ready to send yet.'); },
          commitCompaction: proposal => this.history.commitCompaction(opts.sessionId, session, proposal),
          takeReadyBusyMessage: () => this.takeReadyBusyMessage(opts.sessionId, session),
          ...(mcpServers ? { mcpServers } : {}),
          ...this.toolWiring(opts.sessionId, opts.cwd, preset, profile, gitSnapshot, triggers, projectInstructionFiles, skillCatalog) },
        this.modelFactory,
      );
    } catch (err) {
      await start.value.dispose();
      throw err;
    }
    this.assertStartup(start);
    this.presetFor.set(opts.sessionId, preset);
    const entry = this.wire(opts.sessionId, opts.cwd, session, start.value, projectInstructionFiles);
    this.activateTools(opts.sessionId, entry, start.value, mcpServers);
    if (start.value.hasOutcome) await start.value.pending;
    this.assertStartup(start);
    if (slotsUnknown) this.live.get(opts.sessionId)!.refreshSlotsAfterTurn = true;
  }

  /** A session for one automation run (pages-finish step 4; main/automations/native-engine.ts).
   *
   *  The same assistant loop as a chat, but deliberately NOT a chat: it is never put in `live`, never
   *  wire()'d and never written to the session store, so it emits no session-created event and reaches
   *  none of the things a chat reaches (the strip, the phone list, restore, welcome-back, the namer,
   *  search, sync). The caller keeps its conversation in its own file.
   *
   *  Everything a person set for the automation arrives as arguments: `decide` is that automation's own
   *  permission list (no chat mode, no saved "Always allow", no deny-list config — the Bash floors and
   *  the credential-path refusals inside HarnessSession still run beneath it), `askUser` goes to the
   *  automation runner, `toolNames` is what it may ever use. No skills, no MCP servers, no helpers. */
  async createAutomationSession(opts: {
    runId: string; workDir: string; binding: ModelBinding; systemPrompt: string; toolNames: string[];
    decide: (tool: string, subject: string | undefined) => Promise<PermissionDecision>;
    askUser: (req: AskRequest) => Promise<AskDecision>;
    onStepUsage: (u: { tokens: number; costUsd: number | null }) => Promise<void>;
    onToolRuns: (toolCallId: string) => Promise<void>;
    mcpServers?: ReadyServer[];
  }): Promise<{ session: HarnessSession; dispose: () => Promise<void> }> {
    const outside = testCopyFolderRefusal(opts.workDir);
    if (outside) throw new Error(outside);
    const { contextLength, profile, pricing, free } = await this.resolveContextAndProfile(opts.binding);
    const preset = resolvePreset(undefined);
    const allowed = new Set(opts.toolNames);
    const gitSnapshot = await gitSnapshotAsync(opts.workDir);
    const session = new HarnessSession(
      {
        sessionId: opts.runId, cwd: opts.workDir, binding: opts.binding, contextLength, profile, pricing, free,
        harness: preset.manifest,
        tools: deviceTools().filter((t) => allowed.has(t.name)),
        shells: this.shells.registryFor(opts.runId),
        runningCalls: this.runningCalls,
        // The automation's brief stands where a chat's preset would; the <env> block describes its work folder.
        systemPrompt: assembleSystemPrompt({
          presetBody: opts.systemPrompt, cwd: opts.workDir, appVersion: this.appVersion, gitSnapshot, projectInstructionFiles: [],
          promptVariant: profile.promptVariant, hasTools: profile.supportsTools,
          instructionBudgetTokens: profile.injectionBudgetTokens,
          supportsParallelToolCalls: profile.supportsParallelToolCalls, audience: 'parent',
        }),
        // An explicit EMPTY skill list: leaving it out would hand the run every installed skill.
        skillCatalog: { list: () => [], load: (id: string) => { throw new SkillNotFound(id, []); } },
        // Only what the caller hands over (the page tools, limited to this automation's pages): none of the
        // person's own MCP servers reach a run.
        ...(opts.mcpServers ? { mcpServers: opts.mcpServers } : {}),
        decide: opts.decide,
        decideJudgesOutsidePaths: true,
        askUser: opts.askUser,
        onStepUsage: opts.onStepUsage,
        onToolRuns: opts.onToolRuns,
        ...(this.toolServices ? { toolServices: this.toolServices } : {}),
        // Borrowed for two effects a run needs: it can never start helpers of its own, and it never
        // "parks" on a slow model (a parked run would wait forever with nobody watching).
        isSpecialistChild: true,
      },
      this.modelFactory,
    );
    this.retainModel(opts.runId, opts.binding.modelId);
    return {
      session,
      dispose: async () => {
        session.destroy();
        this.releaseModel(opts.runId, opts.binding.modelId);
        // The run is over: any command it left going is stopped, as when a chat is closed.
        this.shells.release(opts.runId);
      },
    };
  }

  // Helpers live in Delegations; these are what the Task tool and the app's channels call.
  steerSpecialist(parentId: string, childId: string, text: string, from: 'user' | 'assistant' = 'assistant'): SpecialistManageOutcome { return this.delegations.steerSpecialist(parentId, childId, text, from); }
  steerFromUser(parentId: string, childId: string, text: string): ReturnType<Delegations['steerFromUser']> { return this.delegations.steerFromUser(parentId, childId, text); }
  interruptSpecialist(parentId: string, childId: string): SpecialistManageOutcome { return this.delegations.interruptSpecialist(parentId, childId); }
  interruptFromUser(parentId: string, childId: string): ReturnType<Delegations['interruptFromUser']> { return this.delegations.interruptFromUser(parentId, childId); }
  resumeSpecialist(parentId: string, opts: Parameters<Delegations['resumeSpecialist']>[1]): Promise<SpecialistResumeOutcome> { return this.delegations.resumeSpecialist(parentId, opts); }
  /** The chat a person knows: a helper's own id resolves to the chat that hired it. */
  rootChatOf(sessionId: string): string { return this.specialistMetaByChildId.get(sessionId)?.parentId ?? sessionId; }
  spawnSpecialist(parentId: string, opts: SpecialistSpawnOpts): Promise<{ childId: string; report: string }> { return this.delegations.spawnSpecialist(parentId, opts); }
  spawnSpecialistBackground(parentId: string, opts: SpecialistSpawnOpts): ReturnType<Delegations['spawnSpecialistBackground']> { return this.delegations.spawnSpecialistBackground(parentId, opts); }
  specialistRunsFor(sessionId: string): SpecialistRunView[] { return this.delegations.specialistRunsFor(sessionId); }

  /** Creates an idle helper: an ordinary session with its own file, a cold start (nothing from the parent's chat) and
   *  no more tools than the parent. Throws rather than return a half-built one. */
  async createChild(parentId: string, opts: {
    specialist: SpecialistDefinition;
    prompt: string;
    workDir: string;
    parentToolCallId: string;
    // A model override already resolved by the Task tool; absent = the parent's.
    binding?: ModelBinding;
  }): Promise<{ childId: string; title: string }> {
    const parent = this.live.get(parentId);
    if (!parent) throw new Error(`Cannot start a specialist: parent session ${parentId} is not live.`);
    if (!this.entryReady(parent)) throw new Error('The parent conversation has not finished starting.');

    // The helper stays inside the parent's folder, compared with the same helper the tool guards use.
    const workDir = resolveP(opts.workDir, parent.cwd);
    if (!isUnderRoot(canonicalize(workDir, parent.cwd), canonicalize(parent.cwd, parent.cwd))) {
      throw new Error(`A specialist's work directory must be inside the parent session's directory (${parent.cwd}); got ${opts.workDir}.`);
    }

    const childId = randomUUID();
    // The parent's preset; its model unless overridden.
    const preset = this.presetFor.get(parentId) ?? resolvePreset(undefined);
    const binding = opts.binding ?? parent.session.binding;
    // A helper runs at its parent chat's size.
    const { contextLength, profile, pricing, free } = await this.resolveContextAndProfile(binding, this.settings.contextMode(parentId));

    // Drawn first: the ask router labels its card with this name.
    let takenNames = this.takenNamesOf.get(parentId);
    if (!takenNames) { takenNames = new Set(); this.takenNamesOf.set(parentId, takenNames); }
    const { name, title } = assignSpecialistName(opts.specialist.id, takenNames);
    takenNames.add(name);

    // Build before writing the header, so a throw leaves no file for a child that never existed.
    const [gitSnapshot, triggers, projectInstructionFiles] = await Promise.all([gitSnapshotAsync(workDir), buildTriggerIndex(workDir), prepareProjectInstructions(workDir, profile.injectionBudgetTokens)]);
    const session = this.buildSpecialistSession(
      parentId, childId, workDir, title, opts.specialist, binding, contextLength, profile, pricing, free, opts.parentToolCallId, preset, parent, gitSnapshot, triggers, projectInstructionFiles,
    );

    await this.store.create({
      v: 1,
      sessionId: childId,
      harnessId: preset.manifest.id,
      binding,
      cwd: workDir,
      createdAt: Date.now(),
      title,
      parentSessionId: parentId,
      sessionKind: 'specialist',
      agentType: opts.specialist.id,
    });

    // Not wire(): its events would surface the helper as a conversation of its own.
    this.wireChildLive(parentId, childId, workDir, session, binding, opts.parentToolCallId);
    return { childId, title };
  }

  /** A finished helper rebuilt as a live child: same id and transcript, today's definition. Delegations checks consent
   *  first. */
  private async reopenChild(parent: LiveEntry, args: {
    parentId: string; childId: string; workDir: string; title: string; specialist: SpecialistDefinition;
    binding: ModelBinding; parentToolCallId: string; reservation: SpecialistReservation;
  }): Promise<void> {
    const { parentId, childId, workDir, title, specialist, binding, parentToolCallId, reservation } = args;
    const preset = this.presetFor.get(parentId) ?? resolvePreset(undefined);
    // A helper runs at its parent chat's size.
    const { contextLength, profile, pricing, free } = await this.resolveContextAndProfile(binding, this.settings.contextMode(parentId));

    const [gitSnapshot, triggers, projectInstructionFiles] = await Promise.all([gitSnapshotAsync(workDir), buildTriggerIndex(workDir), prepareProjectInstructions(workDir, profile.injectionBudgetTokens)]);
    const session = this.buildSpecialistSession(
      parentId, childId, workDir, title, specialist, binding, contextLength, profile, pricing, free, parentToolCallId, preset, parent, gitSnapshot, triggers, projectInstructionFiles,
    );
    // Rebuilt from the helper's own transcript.
    await this.history.seed(childId, workDir, session);
    this.bindReservation(reservation, childId);
    this.wireChildLive(parentId, childId, workDir, session, binding, parentToolCallId);
  }

  /** The one place a helper session is built, new or resumed, so tools, permissions and ask routing cannot drift apart. */
  private buildSpecialistSession(
    parentId: string, childId: string, workDir: string, title: string, specialist: SpecialistDefinition,
    binding: ModelBinding, contextLength: number | null, profile: CapabilityProfile,
    // A helper may run a different, metered model, so it has its own price.
    pricing: ModelPricing | null, free: boolean,
    parentToolCallId: string, preset: ResolvedPreset, parent: LiveEntry,
    gitSnapshot: string, triggers: TriggerIndex, projectInstructionFiles: readonly ProjectInstructionFile[],
  ): HarnessSession {
    // The same list caps tools and permissions, so a helper with Bash can manage its own background commands only.
    // A helper gets nothing its parent's assistant had switched off.
    const effectiveAllowedTools = (specialist.allowedTools.includes('Bash')
      ? [...new Set([...specialist.allowedTools, 'BashOutput', 'KillShell'])]
      : [...specialist.allowedTools]).filter((name) => !preset.blockedTools.has(name));
    const allowed = new Set(effectiveAllowedTools);
    let session: HarnessSession;
    session = new HarnessSession(
      {
        sessionId: childId, cwd: workDir, binding, contextLength, profile, pricing, free,
        // A helper keeps the chat's thinking level.
        reasoning: this.settings.reasoningWiring(parentId),
        commitCompaction: proposal => this.history.commitCompaction(childId, session, proposal),
        // No step limit from the root chat: a helper is bounded by its tools, its parent and the hire budget.
        harness: preset.manifest,
        // Task is never in a definition, so helpers cannot hire.
        tools: deviceTools().filter((t) => allowed.has(t.name)),
        blockedTools: preset.blockedTools,
        noConnectedServices: preset.noConnectedServices,
        // A helper's commands die with it.
        shells: this.shells.registryFor(childId),
        // A helper's sudo prompt goes to the parent's card.
        runningCalls: this.runningCalls,
        ...(this.adminPasswordEnvValue ? { adminPasswordEnv: this.adminPasswordEnvValue } : {}),
        ...(this.adminPasswordService ? { adminPasswordService: this.adminPasswordService } : {}),
        // Cold start: the definition is the whole prompt and the brief is its only context.
        systemPrompt: assembleSystemPrompt({
          presetBody: specialist.systemPrompt, cwd: workDir, appVersion: this.appVersion, gitSnapshot, projectInstructionFiles,
          promptVariant: profile.promptVariant, hasTools: profile.supportsTools,
          instructionBudgetTokens: profile.injectionBudgetTokens,
          // audience 'parent': the reader is the parent model.
          supportsParallelToolCalls: profile.supportsParallelToolCalls, audience: 'parent',
        }),
        // Project rules for the helper's folder apply to it too.
        triggers,
        // An explicit empty catalog: leaving it out would give the helper every installed skill.
        skillCatalog: { list: () => [], load: (id: string) => { throw new SkillNotFound(id, []); } },
        // No mcpServers: helpers get no MCP tools and hold no lease. Permissions are the parent's (its id for mode,
        // its folder for saved rules), capped by the definition and scoped to this helper type.
        decide: buildChildDecide({
          parentDecide: this.buildDecide(parentId, parent.cwd, preset.presetRules, { specialistScope: specialist.id }),
          charter: specialist.charter,
          allowedTools: effectiveAllowedTools,
          // Means the hire was permitted, not that a card was shown: auto-edit allows Task with no ask.
          // child-permissions then auto-allows the helper's tools.
          envelopeGranted: true,
        }),
        // Asks go through the parent's broker under the parent's id (no window owns a child id). "Always allow" is
        // saved here because a helper is not wire()'d.
        askUser: childAskRouter({
          broker: this.broker, parentId, childId, agentType: specialist.id, title,
          // Lets the card nest the ask under the right helper.
          parentToolCallId,
          permissionMode: () => this.modeFor.get(parentId) ?? 'ask',
          remember: (rule) => this.rememberRule(parentId, parent.cwd, rule),
        }),
        ...(this.toolServices ? { toolServices: this.toolServices } : {}),
        // Second gate against a helper hiring helpers.
        isSpecialistChild: true,
        // Sites the parent already approved are not asked again.
        parentApprovedSites: () => this.live.get(parentId)?.session.approvedSites ?? new Set<string>(),
        parentPersonWords: () => this.live.get(parentId)?.session.personWords() ?? [],
        parentAnswering: () => this.live.get(parentId)?.session.answeringOffer() ?? false,
        chatWrites: this.live.get(parentId)?.session.chatWrites,
      },
      this.modelFactory,
    );
    // Same routing data the ask router got, so sudo and permission asks cannot diverge.
    this.specialistMetaByChildId.set(childId, { parentId, agentType: specialist.id, title, parentToolCallId });
    return session;
  }

  /** The live entry and listeners for a helper. Its events are saved to its own file; only display copies reach the
   *  screen, because wire() would surface it as its own conversation. */
  private wireChildLive(
    parentId: string, childId: string, workDir: string, session: HarnessSession, binding: ModelBinding, parentToolCallId: string,
  ): void {
    const entry: LiveEntry = {
      session, cwd: workDir, appendChain: Promise.resolve(), compactionGeneration: this.history.restoredGeneration(session) ?? 0, queue: [], inFlight: false,
      parentSessionId: parentId,
      handoffParentEntry: this.live.get(parentId),
    };
    this.live.set(childId, entry);
    // Its own in-memory copy of the parent's size, so a later model change does not save the default.
    const parentMode = this.settings.contextMode(parentId);
    if (parentMode) this.settings.holdContextMode(childId, parentMode);
    this.retainModel(childId, binding.modelId);
    let siblings = this.childrenOf.get(parentId);
    if (!siblings) { siblings = new Set(); this.childrenOf.set(parentId, siblings); }
    siblings.add(childId);
    session.on('transcript-event', (event: TranscriptEvent) => {
      this.noteUsage(session, event); // a helper's spend reaches no other listener
      // The helper's file gets every event, unstamped.
      if (!this.history.persist(childId, workDir, entry, event, 'child append failed')) return;
      // A stamped copy under the parent's id, for its helper card only. The original is untouched.
      if (!isSubagentDisplayEvent(event)) return;
      this.emit('transcript-event', { ...stampSubagent(event, parentToolCallId, childId), sessionId: parentId });
    });
  }

  noteForNextMessage(sessionId: string, note: string): void { this.live.get(sessionId)?.session.noteForNextMessage(note); }

  /** Rebuilds a chat from disk; false = no native file. `bindingOverride` must apply here, not by a later setBinding,
   *  or the eager model load reads the stored model. The header is never rewritten. */
  /** `talk`: set by the Mesh's start only. `talkOnly` = the chat's project is on another device: NO tools at all for this run (the assistant can only talk), and `cwd` is the key the chat's file is
   *  stored under, not a folder that exists here. `note` = text added to the assistant's instructions for this start (mesh/talk-only-words.ts); nothing is written into the chat. */
  async resume(sessionId: string, cwd: string, bindingOverride?: ModelBinding, talk?: { talkOnly: boolean; note?: string }): Promise<boolean> {
    const start = this.beginStartup(sessionId, talk?.talkOnly === true);
    try { return await this.resumeInner(sessionId, cwd, bindingOverride, start, talk); }
    finally { this.finishStartup(start); }
  }

  private async resumeInner(sessionId: string, cwd: string, bindingOverride: ModelBinding | undefined, start: SessionStartTicket<SessionToolsStartup>, talk?: { talkOnly: boolean; note?: string }): Promise<boolean> {
    // Destroy a live session under this id first: its listener would keep appending, two writers on one file.
    if (this.live.has(sessionId)) {
      log('WARN', 'NativeSessionHost', 'resume found a live session under the same id — destroying the orphan first', { sessionId });
      await this.destroy(sessionId, { preserveStartup: true });
    }
    this.assertStartup(start);
    const header = await this.store.readHeaderAsync(sessionId, cwd);
    this.assertStartup(start);
    if (!header) return false;
    // A helper must never resume as a root chat: it would get the preset's prompt and the Task tool.
    if (header.sessionKind === 'specialist') return false;
    start.value.connect();
    // Before the history is rebuilt or any screen reads it.
    await this.history.endCutOffReply(sessionId, cwd);
    this.assertStartup(start);
    // Unknown or legacy ids map to Assistant; the header is not rewritten.
    const preset = await this.resumedPreset(header);
    this.assertStartup(start);
    // Profile the model that will run, which may be the override.
    const binding = bindingOverride ?? header.binding;
    // A chat keeps its own saved size; one without takes today's default once. Saves are waited here, not in
    // destroy(): one stuck on another process's lock must not use up the app's quit time.
    await this.settings.savesSettled();
    this.assertStartup(start);
    const savedMode = this.settings.savedContextMode(sessionId);
    const resolved = await timeSessionSetup('native-profile', () => this.resolveContextAndProfile(binding, savedMode ?? undefined));
    const { contextLength, pricing, free, slotsUnknown, contextMode } = resolved;
    // WHY (talk-only engine): the profile of a talk-only run says "this model has no tools", which is how the session already runs a plain-chat model: no tool is attached, the prompt drops its tool guidance.
    const profile = talk?.talkOnly ? { ...resolved.profile, supportsTools: false } : resolved.profile;
    this.settings.rememberContextMode(sessionId, contextMode ?? savedMode ?? undefined, savedMode);
    this.assertStartup(start);
    // The saved mode wins over the preset's, so "Ask first" survives a resume.
    this.seedMode(sessionId, preset.defaultMode, this.modeStore?.get(sessionId));
    // As in create().
    await timeSessionSetup('native-specialists', () => this.specialistCatalog.ensureFresh(cwd));
    await this.linkedAgents?.load();
    this.assertStartup(start);
    // WHY a talk-only run reads nothing from the folder (it is not on this device): no git line, no project rules, no project instructions.
    const [gitSnapshot, triggers, projectInstructionFiles, skillCatalog] = talk?.talkOnly
      ? ['', { match: () => [] } as TriggerIndex, [] as ProjectInstructionFile[], await this.prepareSkillCatalog(os.tmpdir())]
      : await Promise.all([gitSnapshotAsync(cwd), buildTriggerIndex(cwd), timeSessionSetup('native-instructions', () => prepareProjectInstructions(cwd, profile.injectionBudgetTokens)), this.prepareSkillCatalog(cwd)]);
    this.assertStartup(start);
    // WHY no tool servers in a talk-only run: the session lists no tools anyway (above), and handing it none keeps it that way even when the person's tool servers finish connecting later.
    const mcpServers = talk?.talkOnly ? undefined : start.value.lease?.servers;
    const harness = header.stepGuard === undefined
      ? preset.manifest
      : { ...preset.manifest, limits: { ...preset.manifest.limits, maxSteps: header.stepGuard } };
    let session: HarnessSession;
    try {
      // A failed rebuild releases its connections.
      session = new HarnessSession(
        { sessionId, cwd, harness, binding, contextLength, profile, pricing, free,
          ...(talk?.talkOnly ? { talkOnly: true } : {}),
          reasoning: this.settings.reasoningWiring(sessionId),
          assertReady: () => { if (!start.value.isReady) throw new Error('This conversation is not ready to send yet.'); },
          commitCompaction: proposal => this.history.commitCompaction(sessionId, session, proposal),
          takeReadyBusyMessage: () => this.takeReadyBusyMessage(sessionId, session),
          ...(mcpServers ? { mcpServers } : {}),
          ...this.toolWiring(sessionId, cwd, preset, profile, gitSnapshot, triggers, projectInstructionFiles, skillCatalog, talk?.note) },
        this.modelFactory,
      );
      await this.history.seed(sessionId, cwd, session, () => this.starts.isCurrent(start));
    } catch (err) {
      await start.value.dispose();
      throw err;
    }
    this.assertStartup(start);
    this.presetFor.set(sessionId, preset);
    const entry = this.wire(sessionId, cwd, session, start.value, projectInstructionFiles);
    // Held before tools activate or reconcile, so reopening a chat never wakes the model.
    if (!entry.parentSessionId) { entry.holdDeliveries = true; entry.holdFromReopen = true; }
    this.activateTools(sessionId, entry, start.value, mcpServers, current => this.history.seed(sessionId, cwd, session, current));
    if (start.value.hasOutcome) await start.value.pending;
    this.assertStartup(start);
    if (slotsUnknown) this.live.get(sessionId)!.refreshSlotsAfterTurn = true;
    // After wire(): queueing a delivery needs the live entry. Never fails the resume.
    await this.deliveries.reconcile(sessionId, cwd);
    this.assertStartup(start);
    return true;
  }

  isNative(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  /** Live or persisted: a past native chat picked from Resume must not seed a Claude Code record. */
  isNativeSessionId(sessionId: string): boolean {
    return this.live.has(sessionId) || this.store.has(sessionId);
  }

  /** Synchronous and never throws; the result describes the call, not the turn. 'sent' = dispatched, 'queued' = behind
   *  the running turn, 'failed' = refused. Turn failures arrive as session-error events. */
  send(sessionId: string, text: string, attachments: string[] = [], modelAttachments?: ModelAttachment[], sendId?: string): NativeSendResult {
    // `modelAttachments` rides every path: dropping it would resend an over-limit original.
    const entry = this.live.get(sessionId);
    if (!entry) return { status: 'failed', reason: this.starts.has(sessionId) ? 'initializing' : 'not-live' };
    // Never acknowledge a draft as sent while starting.
    if (!this.entryReady(entry)) return { status: 'failed', reason: 'initializing' };
    // A takeover is winding this chat down; the screen keeps the draft.
    if (entry.quiescing) return { status: 'failed', reason: 'not-live' };
    // A summary has no queue drainer, so a message accepted now would be lost.
    if (entry.compacting) return { status: 'failed', reason: 'compacting' };
    // Behind the held messages, never ahead of them.
    if (entry.inFlight || (entry.queueHeld && entry.queue.length > 0)) {
      if (entry.queue.length >= SEND_QUEUE_LIMIT) return { status: 'failed', reason: 'queue-full' };
      const queueId = randomUUID();
      // The head stays unready until the IPC reply has had a macrotask to flush.
      const queued = { id: queueId, text, attachments, ...(modelAttachments ? { modelAttachments } : {}), ...(sendId ? { sendId } : {}), ready: false, at: Date.now() };
      entry.queue.push(queued);
      if (!entry.inFlight) entry.queueHeld = false;
      this.saveHeld(sessionId, entry);
      this.announceQueue(sessionId); // every screen shows it, not only the sender's
      setImmediate(() => {
        queued.ready = true;
        // The turn may have settled meanwhile.
        if (this.live.get(sessionId) === entry) this.kickReadyQueue(sessionId, entry);
      });
      return { status: 'queued', queueId };
    }
    this.startTurns(sessionId, entry, { text, attachments, modelAttachments, ...(sendId ? { sendId } : {}) });
    return { status: 'sent' };
  }

  /** Try again / Keep going on an ended turn: runs on the history as it stands. False unless idle; queued messages
   *  still drain after it. */
  continueTurn(sessionId: string): boolean {
    const entry = this.live.get(sessionId);
    if (!entry || !this.entryReady(entry) || entry.inFlight || entry.quiescing || entry.compacting) return false;
    this.startTurns(sessionId, entry, () => entry.session.continueTurn());
    return true;
  }

  /** A starting chat gets the conservative default. */
  imageLimitsFor(sessionId: string): ImageLimits {
    return this.live.get(sessionId)?.session.imageLimits ?? IMAGE_LIMITS_DEFAULT;
  }

  /** Atomic against the drain loop, which only takes the front. False = too late (not live, unknown or already sent). */
  removeQueued(sessionId: string, queueId: string): boolean {
    const entry = this.live.get(sessionId);
    if (!entry) return false;
    const idx = entry.queue.findIndex((q) => q.id === queueId);
    if (idx === -1) return false;
    entry.queue.splice(idx, 1);
    this.saveHeld(sessionId, entry);
    this.announceQueue(sessionId);
    return true;
  }

  /** "Send now": move to the front and stop, synchronously, so the drain after the stop finds it first. */
  sendQueuedNow(sessionId: string, queueId: string): boolean {
    const entry = this.live.get(sessionId);
    if (!entry) return false;
    const idx = entry.queue.findIndex((q) => q.id === queueId);
    if (idx === -1) return false;
    const [item] = entry.queue.splice(idx, 1);
    item.ready = true; // its IPC ack flushed long before a button could be pressed
    delete item.held;
    entry.queue.unshift(item);
    this.saveHeld(sessionId, entry);
    this.announceQueue(sessionId); // "send now" moves it to the front
    entry.queueHeld = false;
    this.#paused.delete(sessionId); // ("send now" during a waiting move: the person wants it sent here; the next ask pauses the rest again)
    if (entry.inFlight) this.interrupt(sessionId);
    else this.kickReadyQueue(sessionId, entry); // (an idle chat has no stop to drain after)
    return true;
  }

  /** No await between these checks and the shift. */
  private takeReadyBusyMessage(sessionId: string, session: HarnessSession):
    { id: string; sendId?: string; text: string; attachments: string[]; modelAttachments?: ModelAttachment[]; restore: () => void } | undefined {
    const entry = this.live.get(sessionId);
    if (!entry || !this.entryReady(entry) || entry.session !== session || entry.parentSessionId || !entry.inFlight ||
        entry.compacting) return;
    const item = this.nextQueued(sessionId, entry);
    if (!item) return;
    this.announceQueue(sessionId);
    return { ...item, restore: () => {
      if (this.live.get(sessionId) === entry && !entry.quiescing) { entry.queue.unshift(item); this.saveHeld(sessionId, entry); this.announceQueue(sessionId); }
      else log('ERROR', 'NativeSessionHost', 'claimed message could not be restored after delivery failure', { sessionId, queueId: item.id });
    } };
  }

  /** Never bypasses an unready head. */
  private kickReadyQueue(sessionId: string, entry: LiveEntry): void {
    const head = entry.queue.find((q) => !q.held);
    if (!this.entryReady(entry) || entry.inFlight || entry.quiescing || entry.compacting || entry.queueHeld || this.#paused.has(sessionId) || !head || head.ready === false) return;
    if (this.holdsDelivery(sessionId)) { this.holdWaiting(sessionId, entry); return; }
    this.startTurns(sessionId, entry, IDLE_PASS);
  }

  /** The only way a turn starts. `inFlight` is claimed at once, so a send in the same tick queues. Dispatch waits one
   *  macrotask so the IPC reply beats the turn's first event (else a duplicate bubble); a Stop in that gap is kept. */
  private startTurns(sessionId: string, entry: LiveEntry, first: SendUnit | (() => Promise<void>)): void {
    if (first !== IDLE_PASS) { entry.queueHeld = false; entry.unstarted = true; }
    entry.inFlight = true;
    entry.running = new Promise<void>((resolve) => {
      setImmediate(() => { void this.runTurns(sessionId, entry, first).then(resolve, resolve); });
    });
  }

  /** Runs turns serially: HarnessSession.send throws if re-entered. `first` is a message, or a function for turns that start otherwise (/skill-name). */
  private async runTurns(sessionId: string, entry: LiveEntry, first: SendUnit | (() => Promise<void>)): Promise<void> {
    try {
      if (!this.entryReady(entry)) return;
      // Root roster only; helpers keep the one they were hired with.
      if (!entry.parentSessionId) await this.specialistCatalog.ensureFresh(entry.cwd);
      let next: SendUnit | (() => Promise<void>) | undefined = first;
      // Delivery and queued messages alternate until both are quiet.
      for (;;) {
        while (next !== undefined) {
          if (this.live.get(sessionId) !== entry || !this.entryReady(entry)) return;
          // A user-started turn lifts the hold, so held reports are read as context.
          if (next !== IDLE_PASS && (entry.holdDeliveries || this.deliveries.hasWaiting(sessionId))) {
            // A report finished while messages queued goes in before the next one.
            const held = entry.holdDeliveries;
            entry.holdDeliveries = false;
            entry.holdFromReopen = false;
            await this.deliveries.drainDeliveries(sessionId, entry, held ? 'splice' : 'boundary');
            if (this.live.get(sessionId) !== entry || entry.quiescing) return;
            // A report the splice could not hand over is no longer "held": re-push its card.
            if (this.ledger) this.delegations.pushUndeliveredReports(sessionId, this.ledger.listFor(entry.cwd, sessionId));
          }
          try {
            entry.unstarted = false;
            if (typeof next === 'function') await next();
            else await entry.session.send(next.text, next.attachments, next.modelAttachments, next.sendId);
          } catch (err) {
            log('ERROR', 'NativeSessionHost', 'send failed', { sessionId, error: String(err) });
          }
          if (this.live.get(sessionId) !== entry) return;
          // Inside the loop, so sends accepted during the await are seen.
          if (entry.refreshSlotsAfterTurn && !entry.parentSessionId && typeof next !== 'function') {
            await this.refreshLocalSlots(sessionId, entry);
            if (this.live.get(sessionId) !== entry) return;
          }
          next = this.nextQueued(sessionId, entry);
          if (next !== undefined) this.announceQueue(sessionId); // it is being sent now, no longer waiting
        }
        // Stop parks reports, never submitted messages.
        const drainedVersion = entry.deliveryVersion;
        if (!entry.holdDeliveries && !entry.quiescing) await this.deliveries.drainDeliveries(sessionId, entry, 'turn');
        if (this.live.get(sessionId) !== entry || entry.quiescing) return;
        // Revisit only for new arrivals, so a failing report cannot spin.
        if (!entry.holdDeliveries && entry.deliveryVersion !== drainedVersion) continue;
        next = this.nextQueued(sessionId, entry);
        if (next === undefined) break;
        this.announceQueue(sessionId);
      }
    } finally {
      entry.inFlight = false;
    }
  }

  /** /compact. Returns a coded reason rather than doing nothing; refused mid-turn because it rewrites history under the
   *  running turn. */
  async compact(sessionId: string, focus?: string, targetContextLength?: number): Promise<{ ok: true } | { ok: false; reason: string; detail?: string }> {
    const entry = this.live.get(sessionId);
    if (!entry) return { ok: false, reason: 'not-live' };
    if (!this.entryReady(entry)) return { ok: false, reason: 'error', detail: 'This conversation has not finished starting.' };
    // A takeover is winding down: nothing may append after the flush.
    if (entry.quiescing) return { ok: false, reason: 'not-live' };
    // A refused request must not publish start/end, which would cancel the real one on other screens.
    if (entry.inFlight || entry.compacting || this.aboutToSend(entry)) return { ok: false, reason: 'turn-in-flight' };
    // Claimed before any await, so a simultaneous send is refused.
    entry.compacting = true;
    // So quiesce() can wait for a summary like a turn.
    let settled!: () => void;
    entry.running = new Promise<void>((resolve) => { settled = resolve; });
    // Every screen draws the spinner; only an end without a compact-summary line needs saying.
    const operation = { id: randomUUID(), startedAt: Date.now() };
    entry.compactionOperation = operation;
    try {
      // Inside the try: a throwing listener must not leave the chat summarizing.
      this.emit('compaction', { sessionId, phase: 'start', ...operation });
      const result = await entry.session.compactNow(focus, targetContextLength);
      if (result.ok) this.history.publish(sessionId, entry, 'compaction');
      // Only a summary that was tried and failed leaves the "may have failed" line; a Stop or a refusal just
      // takes the spinner away.
      else this.emit('compaction', { sessionId, id: operation.id, phase: 'end', outcome: result.reason === 'summary-failed' || result.reason === 'cannot-fit' ? 'failed' : 'cancelled' });
      return result;
    } catch (err) {
      this.emit('compaction', { sessionId, id: operation.id, phase: 'end', outcome: 'failed' });
      throw err;
    } finally {
      entry.compactionOperation = undefined;
      entry.compacting = false;
      settled();
      // A report queued during the summary has no turn to wake it.
      if (this.live.get(sessionId) === entry &&
          this.deliveries.hasWaiting(sessionId)) {
        this.deliveries.kickIdle(sessionId);
      }
    }
  }

  /** /clear: a context barrier, not a deletion. Refused mid-turn like compact(). */
  clear(sessionId: string): { ok: true } | { ok: false; reason: string; detail?: string } {
    const entry = this.live.get(sessionId);
    if (!entry) return { ok: false, reason: 'not-live' };
    if (!this.entryReady(entry)) return { ok: false, reason: 'error', detail: 'This conversation has not finished starting.' };
    // A takeover is winding down.
    if (entry.quiescing) return { ok: false, reason: 'not-live' };
    // A summary owns the history.
    if (entry.inFlight || entry.compacting || this.aboutToSend(entry)) return { ok: false, reason: 'turn-in-flight' };
    const result = entry.session.clearHistory();
    if (result.ok) this.history.publish(sessionId, entry, 'clear');
    return result;
  }

  /** /skill-name or one of the person's own command files: the one path that works on every model, since small ones get
   *  no Skill tool. Sent as an ordinary saved turn, cut to the profile's injection budget. */
  async invokeSkill(sessionId: string, skill: string, args?: string): Promise<{ ok: true } | { ok: false; reason: string; detail?: string; file?: string }> {
    const entry = this.live.get(sessionId);
    if (!entry) return { ok: false, reason: 'not-live' };
    if (!this.entryReady(entry)) return { ok: false, reason: 'error', detail: 'This conversation has not finished starting.' };
    // A takeover is winding down.
    if (entry.quiescing) return { ok: false, reason: 'not-live' };
    // Refuse rather than queue: the instructions would land after work started without them.
    const busy = () => (entry.inFlight || entry.compacting ? 'turn-in-flight'
      // Held after a failed reply: nothing is running, so there is no reply to wait for or stop.
      : hasUnheld(entry) ? (entry.queueHeld ? 'messages-waiting' : 'turn-in-flight') : null);
    const before = busy();
    if (before) return { ok: false, reason: before };

    // Finding the file yields; the chat may have closed or started a turn meanwhile.
    const changed = (): { ok: false; reason: string; detail?: string } | null => {
      if (this.live.get(sessionId) !== entry || entry.quiescing) return { ok: false, reason: 'not-live' };
      if (!this.entryReady(entry)) return { ok: false, reason: 'error', detail: 'This conversation has not finished starting.' };
      const reason = busy();
      return reason ? { ok: false, reason } : null;
    };
    let loaded;
    try {
      // Project skills too, as the Skill tool sees them.
      const catalog = await this.prepareSkillCatalog(entry.cwd);
      const early = changed();
      if (early) return early;
      loaded = await loadInvocation(catalog, skill, { cwd: entry.cwd, args });
    } catch (err: any) {
      // Claude Code's own shell lines: an older screen still says "not a command here".
      if (err?.name === 'CommandNeedsClaudeCode') return { ok: false, reason: 'not-a-skill', detail: 'claude-code-only' };
      if (err?.name === 'CommandUnreadable') return { ok: false, reason: 'unreadable', file: err.file, detail: err.code };
      // Usually a Claude Code command or a skill not installed, so a coded refusal.
      const reason = err?.name === 'SkillNotFound' ? 'not-a-skill'
        : err?.name === 'SkillUnreadable' ? 'unreadable'
        : err?.name === 'SkillAmbiguous' ? 'ambiguous'
        : 'error';
      return { ok: false, reason, detail: err?.message ?? String(err) };
    }
    const late = changed();
    if (late) return late;

    // `loaded.file` lets a cut skill name where the rest is.
    const fitted = fitInjection(loaded.body, entry.session.profileSnapshot.injectionBudgetTokens, loaded.file);
    // runSkill, not send: the model gets the body, the timeline shows what the user typed.
    const body = frameSkillInvocation(loaded.id, fitted.text);

    this.startTurns(sessionId, entry, () => entry.session.runSkill({
      skillId: loaded.id,
      displayName: loaded.displayName,
      body,
      // Apart from `body` so the card shows them; the model reads them after it.
      args,
      skillPath: loaded.file, cut: fitted.truncated, // a cut body must not count as loaded
    }));
    return { ok: true };
  }

  interrupt(sessionId: string): boolean {
    // Stop reaches foreground helpers (the parent is waiting on them), not background ones; unknown counts as
    // foreground. Interrupt only: this is synchronous and teardown destroys them.
    const parentCwd = this.live.get(sessionId)?.cwd;
    // One ledger read for all children.
    const records = this.ledger && parentCwd ? this.ledger.listFor(parentCwd, sessionId) : [];
    for (const childId of this.childrenOf.get(sessionId) ?? []) {
      const rec = records.find((r) => r.childId === childId);
      if (rec?.background) continue; // still working — the Stop button doesn't touch it
      this.interrupt(childId);
    }
    const entry = this.live.get(sessionId);
    // Temporary evidence for a first Stop that did nothing on a chat started from another device.
    log('INFO', 'NativeSessionHost', 'stop asked', { sessionId, known: !!entry, running: entry?.session.turnRunning ?? false });
    // Cancel asks first so a paused loop unwinds. A background helper's ask survives, like the helper.
    this.broker.cancelSession(sessionId, { ownOnly: true });
    if (entry) entry.compactionGeneration++; // cancels a candidate BEFORE append starts
    entry?.session.interrupt();
    if (entry?.unstarted) entry.session.stopNextTurn();
    // Stop means quiet until the user speaks. Root chats only.
    if (entry && !entry.parentSessionId) this.holdReports(sessionId, entry, records);
    return !!entry;
  }

  /** Parks finished helpers' reports until the user acts. */
  private holdReports(sessionId: string, entry: LiveEntry, records?: DelegationRecord[]): void {
    entry.holdDeliveries = true;
    entry.holdFromReopen = false; // this hold is never lifted by a live arrival
    // No ledger write happens, so push the held cards here.
    this.delegations.pushUndeliveredReports(sessionId, records ?? (this.ledger?.listFor(entry.cwd, sessionId) ?? []));
  }

  /** Retry on a stalled card: re-runs only the parked step; helpers and asks are untouched. */
  retryStalledStep(sessionId: string): boolean {
    return this.live.get(sessionId)?.session.retryStalledStep() ?? false;
  }

  /** For takeover and teardown only, never Stop: interrupt() lets the queue drain, which would append past the flush.
   *  After this resolves nothing more is appended. Order: empty the queue, wait one macrotask for a same-tick send to
   *  start, abort, await the turn, await the appends. */
  async quiesce(sessionId: string): Promise<void> {
    const entry = this.live.get(sessionId);
    if (!entry) return;
    // Refuses sends until destroyed: a send during any await below would run a turn after the handoff began.
    // endQuiesce() lifts it.
    entry.quiescing = true;
    // what was still waiting is kept, marked not sent, for when the chat is next opened here
    for (const q of entry.queue) q.held = true;
    this.saveHeld(sessionId, entry);
    entry.queue.length = 0;                        // (1) no post-flush turn can start
    this.announceQueue(sessionId);                 // (the strip empties on every screen)
    // Helpers would keep appending and keep the parent's Task call pending.
    await this.destroyChildrenOf(sessionId);
    await new Promise((r) => setImmediate(r));      // (2) let a same-tick send dispatch
    this.broker.cancelSession(sessionId);           // (3) unwind a paused permission ask
    entry.session.interrupt();                      //     abort the in-flight turn
    try { await entry.running; } catch { /* runTurns never rejects; belt-and-suspenders */ } // (4)
    await this.drain(sessionId);                    // (5) flush already-enqueued appends
  }

  /** Only for a takeover that did not finish. */
  endQuiesce(sessionId: string): void {
    const entry = this.live.get(sessionId);
    if (!entry) return;
    entry.quiescing = false;
    this.restoreHeld(sessionId, entry);
  }

  private async refreshEffort(sessionId: string, entry: LiveEntry): Promise<void> {
    try {
      const binding = entry.session.binding;
      let facts = await this.settings.loadReasoningFacts(binding);
      // The model list may still be loading at open, so retry until the chat closes or changes model.
      for (const wait of EFFORT_FACTS_RETRY_MS) {
        if (facts) break;
        await new Promise<void>((r) => { const t = setTimeout(r, wait); t.unref?.(); });
        const now = entry.session.binding;
        if (this.live.get(sessionId) !== entry || now.providerId !== binding.providerId || now.modelId !== binding.modelId) return;
        facts = await this.settings.loadReasoningFacts(binding);
      }
      if (this.live.get(sessionId) === entry) this.republishWindow(sessionId, entry);
    } catch (err) { log('WARN', 'NativeSessionHost', 'could not describe the chat\u2019s thinking choices', { sessionId, error: String(err) }); }
  }

  /** Applies at the next step and is saved. Unsupported levels are clamped by the request. */
  async setEffort(sessionId: string, effort: unknown): Promise<{ status: 'changed' } | { status: 'failed'; reason: 'not-live' | 'error'; detail?: string }> {
    const entry = this.live.get(sessionId);
    if (!entry) return { status: 'failed', reason: 'not-live' };
    if (!isChatEffort(effort)) return { status: 'failed', reason: 'error', detail: 'Unknown thinking level.' };
    this.settings.chooseEffort(sessionId, effort);
    this.republishWindow(sessionId, entry);
    return { status: 'changed' };
  }

  /** One chat's size, like switchModel: too small for the history answers 'needs-summary' and changes nothing. */
  async setContextSize(sessionId: string, mode: ContextMode, summarize = false): Promise<NativeContextSizeResult> {
    const entry = this.live.get(sessionId);
    if (!entry) return { status: 'failed', reason: 'not-live' };
    if (!this.entryReady(entry)) return { status: 'failed', reason: 'error', detail: 'This conversation has not finished starting.' };
    const type = entry.session.profileSnapshot.providerType;
    if (type !== 'chatgpt' && type !== 'openrouter') return { status: 'failed', reason: 'not-adjustable' };
    // Re-binding the same size would fence history for nothing.
    if (this.settings.contextMode(sessionId) === mode) return { status: 'changed' };
    const binding = entry.session.binding;
    const { contextLength } = await this.resolveContextAndProfile(binding, mode);
    if (this.live.get(sessionId) !== entry) return { status: 'failed', reason: 'not-live' };
    const fit = entry.session.fitForWindow(contextLength);
    if (fit === 'too-small') return { status: 'failed', reason: 'too-small' };
    let summarized = false;
    if (fit === 'needs-summary') {
      if (!summarize) return { status: 'needs-summary' };
      const compacted = await this.compact(sessionId, undefined, contextLength ?? undefined);
      if (!compacted.ok) return { status: 'failed', reason: compacted.reason as NativeSwitchFailure };
      summarized = true;
    }
    // setBinding reads the mode from this.settings, so set it first.
    const previous = this.settings.contextMode(sessionId) ?? null;
    this.settings.holdContextMode(sessionId, mode);
    const applied = await this.setBinding(sessionId, binding);
    if (!applied) {
      this.settings.holdContextMode(sessionId, previous);
      return { status: 'failed', reason: 'not-live' };
    }
    this.settings.rememberContextMode(sessionId, mode, previous);
    return summarized ? { status: 'changed', summarized: true } : { status: 'changed' };
  }

  /** The model picker's switch. If the chat does not fit, answers 'needs-summary'; with `summarize` it summarizes on
   *  the current model and switches only if that commits. A failure changes nothing. */
  async switchModel(sessionId: string, binding: ModelBinding, summarize = false): Promise<NativeSwitchResult> {
    const entry = this.live.get(sessionId);
    if (!entry) return { status: 'failed', reason: 'not-live' };
    if (!this.entryReady(entry)) return { status: 'failed', reason: 'error', detail: 'This conversation has not finished starting.' };
    // A model switch keeps the chat's size.
    const { contextLength } = await this.resolveContextAndProfile(binding, this.settings.contextMode(sessionId));
    if (this.live.get(sessionId) !== entry) return { status: 'failed', reason: 'not-live' };
    const fit = entry.session.fitForWindow(contextLength);
    if (fit === 'too-small') return { status: 'failed', reason: 'too-small' };
    if (fit === 'needs-summary') {
      if (!summarize) return { status: 'needs-summary' };
      const compacted = await this.compact(sessionId, undefined, contextLength ?? undefined);
      if (!compacted.ok) return { status: 'failed', reason: compacted.reason as NativeSwitchFailure };
      return (await this.setBinding(sessionId, binding)) ? { status: 'switched', summarized: true } : { status: 'failed', reason: 'not-live' };
    }
    return (await this.setBinding(sessionId, binding)) ? { status: 'switched' } : { status: 'failed', reason: 'not-live' };
  }

  async setBinding(sessionId: string, binding: ModelBinding): Promise<boolean> {
    const entry = this.live.get(sessionId);
    if (!entry || !this.entryReady(entry)) return false;
    // Cancel an unstarted commit; a started one is adopted before the model changes.
    if (!entry.committing?.started) entry.compactionGeneration++;
    else await entry.committing.settled;
    if (this.live.get(sessionId) !== entry) return false;
    const oldModelId = entry.session.binding.modelId;
    // Re-resolved because a swap can cross capability tiers. A chat with no chosen size takes the default the first
    // time it needs one.
    const { contextLength, profile, pricing, free, slotsUnknown, contextMode } = await this.resolveContextAndProfile(binding, this.settings.contextMode(sessionId));
    if (this.live.get(sessionId) !== entry || !this.entryReady(entry)) return false;
    if (contextMode && !this.settings.contextMode(sessionId)) this.settings.rememberContextMode(sessionId, contextMode, null);
    entry.session.setBinding(binding, contextLength, profile, pricing, free);
    entry.refreshSlotsAfterTurn = slotsUnknown;
    // The label changes on every screen.
    this.emit('model-changed', { sessionId, model: binding.modelId });
    // The thinking row must describe the new model.
    await this.settings.loadReasoningFacts(binding);
    this.republishWindow(sessionId, entry);
    // The old checkpoint no longer matches the prompt or account.
    this.history.publish(sessionId, entry, 'rebinding');
    if (oldModelId !== binding.modelId) {
      this.retainModel(sessionId, binding.modelId);
      this.releaseModel(sessionId, oldModelId);
    }
    return true;
  }

  /** The Resume Browser's name for a live chat. */
  async openingTitle(sessionId: string): Promise<string | undefined> {
    const entry = this.live.get(sessionId);
    return entry ? this.store.openingTitle(sessionId, entry.cwd) : undefined;
  }

  getBinding(sessionId: string): ModelBinding | null {
    return this.live.get(sessionId)?.session.binding ?? null;
  }

  /** One page of a live chat's history. Null = not live. Two cursor kinds: a chat with no helpers is read from the
   *  end of its file and its cursor is a byte position (`byBytes`); one with helpers is cut from all its events
   *  merged, so helper events stay with their card, and its cursor is an index. A cursor is always continued in its
   *  own kind: a helper started after a byte page cannot belong to anything older than it. */
  async getHistoryPageAsync(sessionId: string, before: number | null, byBytes = false): Promise<{ events: TranscriptEvent[]; nextIndex: number | null; hasMore: boolean; byBytes?: true } | null> {
    const plan = this.historyPlan(sessionId);
    if (!plan) return null;
    if (before === null ? plan.records.length === 0 : byBytes) {
      const { events, start } = await this.store.readPageAsync(sessionId, plan.cwd, before, PAGE_TURNS);
      return start === null ? { events, nextIndex: null, hasMore: false } : { events, nextIndex: start, hasMore: true, byBytes: true };
    }
    const all = await this.getHistoryAsync(sessionId);
    if (all === null) return null;
    return pageOf(all, before);
  }

  /** A yes/no that must not read history. */
  isLive(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  /** Only a running root turn has measured usage. */
  currentUsageProgressFor(sessionId: string): TranscriptEvent | null {
    const entry = this.live.get(sessionId);
    return entry?.inFlight ? entry.session.currentUsageProgress : null;
  }

  /** For a screen that opens after the record was announced. */
  sessionContextFor(sessionId: string): SessionContext | null {
    return this.live.get(sessionId)?.sessionContext ?? null;
  }

  /** History with helper events spliced in, read off the main thread; null = not live. */
  async getHistoryAsync(sessionId: string): Promise<TranscriptEvent[] | null> {
    const plan = this.historyPlan(sessionId);
    if (!plan) return null;
    const parentEvents = await this.store.readEventsAsync(sessionId, plan.cwd);
    if (plan.records.length === 0) return parentEvents;
    const children = await Promise.all(plan.records.map(async (record) => ({ record, events: await this.store.readEventsAsync(record.childId, record.workDir) })));
    return mergeChildEvents(sessionId, parentEvents, children);
  }

  /** The steps of helpers whose files arrived after the chat was opened; every helper when the list naming them arrived. */
  async helperEventsAsync(sessionId: string, childIds: ReadonlySet<string> | null): Promise<TranscriptEvent[]> {
    const records = this.historyPlan(sessionId)?.records.filter((r) => !childIds || childIds.has(r.childId)) ?? [];
    const children = await Promise.all(records.map(async (record) => ({ record, events: await this.store.readEventsAsync(record.childId, record.workDir) })));
    return children.flatMap(({ record, events }) => events.filter(isSubagentDisplayEvent).map((e) => ({ ...stampSubagent(e, record.parentToolCallId, record.childId), sessionId })));
  }

  /** Null = not live. A ledger that cannot be read degrades to the parent's events alone. */
  private historyPlan(sessionId: string): { cwd: string; records: DelegationRecord[] } | null {
    const entry = this.live.get(sessionId);
    if (!entry) return null;
    if (!this.ledger) return { cwd: entry.cwd, records: [] };
    try {
      return { cwd: entry.cwd, records: this.ledger.listFor(entry.cwd, sessionId) };
    } catch (err) {
      log('WARN', 'NativeSessionHost', 'getHistory: failed to read the delegation ledger — replaying the parent\'s own events without card replay', { sessionId, error: String((err as any)?.message ?? err) });
      return { cwd: entry.cwd, records: [] };
    }
  }

  /** True only when nothing is running or queued; false for unknown ids. Replay uses it to tell a stale tool card from
   *  a running one. */
  isIdle(sessionId: string): boolean {
    const entry = this.live.get(sessionId);
    if (!entry) return false;
    // A summary counts as busy.
    return !entry.inFlight && !entry.compacting && !this.aboutToSend(entry);
  }

  /** Messages that will go out by themselves; held ones will not. */
  private aboutToSend(entry: LiveEntry): boolean {
    return hasUnheld(entry) && !entry.queueHeld;
  }

  /** Waits for pending appends. */
  async drain(sessionId: string): Promise<void> {
    await this.live.get(sessionId)?.appendChain;
  }

  async listAsync(): Promise<(NativeSessionListEntry & { provider: 'native' })[]> {
    return (await this.store.listAsync()).map((r) => ({ ...r, provider: 'native' as const }));
  }

  /** Interrupts then destroys every live helper. No disk reads to find them. */
  private async destroyChildrenOf(sessionId: string): Promise<void> {
    const children = this.childrenOf.get(sessionId);
    if (!children) return;
    this.childrenOf.delete(sessionId);
    this.takenNamesOf.delete(sessionId);
    // Read while the parent's entry still exists.
    const parentCwd = this.live.get(sessionId)?.cwd;
    for (const childId of [...children]) {
      this.interrupt(childId);
      // Marks still-running helpers interrupted and cut off; one already finished or stopped on purpose keeps its
      // outcome. Not awaited, so a locked ledger cannot stall teardown.
      if (this.ledger && parentCwd) {
        this.ledger.updateIfRunning(parentCwd, sessionId, childId, { status: 'interrupted', endedAt: Date.now(), cutOff: true })
          .catch((e) => log('ERROR', 'NativeSessionHost', 'failed to record an interrupted delegation', { childId, parentId: sessionId, error: String(e) }));
      }
      const child = this.live.get(childId);
      await this.destroy(childId);
      // A helper's failed write blocks the parent's handoff too.
      if (child?.handoffPersistenceFailed && child.handoffParentEntry)
        child.handoffParentEntry.handoffPersistenceFailed = true;
    }
  }

  /** Taken before teardown: only this generation can attest its transcript was saved. */
  captureHandoffWriter(sessionId: string): { transcriptPath: string; projectCwd: string; persisted: () => boolean } | null {
    const entry = this.live.get(sessionId);
    if (!entry) return null;
    return {
      transcriptPath: this.store.transcriptPath(sessionId, entry.cwd),
      projectCwd: entry.cwd,
      persisted: () => this.live.get(sessionId) !== entry && !entry.handoffPersistenceFailed,
    };
  }

  /** No-op for unknown ids. Order: destroy the session (removes the listener that appends), await appends, flush the
   *  store, drop the entry. */
  private readonly destroying = new Map<string, Promise<void>>();
  destroy(sessionId: string, opts: { keepShells?: boolean; preserveStartup?: boolean } = {}): Promise<void> {
    if (!opts.preserveStartup) this.starts.cancel(sessionId);
    this.live.get(sessionId)?.toolStartup?.cancel();
    // Handoff stop and session exit can race: share one teardown.
    const pending = this.destroying.get(sessionId);
    if (pending) return pending;
    const parentEntry = this.live.get(sessionId)?.handoffParentEntry;
    const task = this.destroyEntry(sessionId, opts);
    this.destroying.set(sessionId, task);
    // The parent's teardown must await this child too.
    if (parentEntry) {
      const drains = parentEntry.handoffChildDrains ??= new Set();
      drains.add(task);
      void task.finally(() => drains.delete(task)).catch(() => {});
    }
    void task.finally(() => { if (this.destroying.get(sessionId) === task) this.destroying.delete(sessionId); }).catch(() => {});
    return task;
  }

  private async destroyEntry(sessionId: string, opts: { keepShells?: boolean } = {}): Promise<void> {
    // Captured before any await, so a racing resume's new entry is never touched.
    const entry = this.live.get(sessionId);
    // A started commit must be forwarded first, or the checkpoint is stranded.
    if (entry) {
      if (entry.committing?.started) await entry.committing.settled;
      else entry.compactionGeneration++;
    }
    this.lastQueueAnnounced.delete(sessionId);
    // Before the not-live return: a child never outlives its parent.
    await this.destroyChildrenOf(sessionId);
    if (entry?.handoffChildDrains?.size) await Promise.all([...entry.handoffChildDrains]);
    this.deliveries.forgetReports(sessionId);
    // An outside agent's process never outlives its chat.
    await this.stopLinkedRuns(sessionId);
    // Before the not-live return: an orphan kept by an earlier takeover has no live entry but must still be killed.
    if (!opts.keepShells) this.shells.release(sessionId);
    if (!entry) return;
    // WHY whatever the reason it closes: a waiting message lives only in this entry, so closing without keeping it loses it
    this.holdWaiting(sessionId, entry);
    if (entry.parentSessionId) this.childrenOf.get(entry.parentSessionId)?.delete(sessionId);
    this.specialistMetaByChildId.delete(sessionId);
    // Cancel pending asks before the stream goes.
    this.broker.cancelSession(sessionId);
    const modelId = entry.session.binding.modelId; // capture before teardown
    entry.session.destroy();             // abort stream + remove our listener → no new appends
    await entry.appendChain;             // drain already-enqueued appends
    // Only after the appends, so a late publish cannot refill it.
    await this.continuation.acceptedHistory?.releaseSession(sessionId);
    // A failed final flush must not skip the cleanup below; rethrown at the end.
    let disposeError: unknown;
    let disposeFailed = false;
    try { await this.store.dispose(sessionId); } // flush the buffered open part
    catch (error) {
      disposeFailed = true; disposeError = error;
      // Carried to the parent's generation before rethrow.
      markPersistFailed(entry);
    }
    this.live.delete(sessionId);
    this.settings.forget(sessionId);
    this.deliveries.forget(sessionId);
    // Dropped so a resume starts from disk. modeFor is kept: its save is in the background, and the choice must
    // survive close and resume.
    this.rememberedFor.delete(sessionId);
    this.presetFor.delete(sessionId);
    this.pageNotes.delete(sessionId); // WHY: a closed page chat's note was kept forever (per-chat-maps guard)
    // A slot may still be reserved by an interrupted Task call.
    this.specialistSlots.delete(sessionId);
    this.activeWriterChild.delete(sessionId);
    this.specialistSpawnCounts.delete(sessionId);
    this.releaseModel(sessionId, modelId); // last session gone → unload it
    // Last: releases this generation's MCP lease.
    try { await entry.toolStartup?.dispose(); }
    finally { if (disposeFailed) throw disposeError; } // WHY: caller still learns the flush failed
  }

  private destroyingAll: Promise<void> | undefined;
  destroyAll(): Promise<void> {
    if (this.destroyingAll) return this.destroyingAll;
    this.starts.close();
    const task = this.destroyAllInner().then(() => { this.starts.reopen(); }).finally(() => {
      if (this.destroyingAll === task) this.destroyingAll = undefined;
    });
    this.destroyingAll = task;
    return task;
  }
  private async destroyAllInner(): Promise<void> {
    // Also covers asks whose chat is no longer live.
    await this.stopLinkedRuns();
    this.broker.cancelAll();
    for (const id of [...this.live.keys()]) {
      // keepShells: the sweep below kills every registry. One chat's failed write must not stop the quit.
      try { await this.destroy(id, { keepShells: true }); }
      catch (err) { log('WARN', 'NativeSessionHost', 'destroy on quit failed', { sessionId: id, error: String(err) }); }
    }
    await this.shells.closeAll();
    this.deliveries.clearFallbacks();
    await this.store.flushAll();
    // Or MCP server subprocesses outlive the app. Every quit path reaches this; a kill or crash cannot.
    await this.mcpManager?.destroyAll();
  }
}

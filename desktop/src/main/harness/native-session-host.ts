// NativeSessionHost — the registry of live
// HarnessSessions plus the persistence glue that turns their transcript-event
// stream into (a) forwarded renderer/remote events and (b) coalesced on-disk
// records. It is the ONE place the two serialization contracts from earlier
// tasks are honored:
//   1. HarnessSession.send() is not re-entrant — the host only calls send()
//      once per user turn and never overlaps turns for a session.
//   2. SessionStore.append() must be serialized per session — the host runs
//      appends on a per-session promise chain (never fire-and-forget), so two
//      events for the same session can't interleave their file writes.
//
// KEY DESIGN CHOICE — persist-alongside, not persist-before-forward: when an
// event arrives we forward it to the renderer SYNCHRONOUSLY (UI latency must
// not wait on disk) AND enqueue the append on the per-session chain. A renderer
// crash losing an unpersisted event is acceptable; a stuttering UI is not.
import { trackWrite } from './tracked-write';
import type { Allowance } from '../../shared/work-limit';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import * as path from 'path';
import { stampSubagent } from '../../shared/types';
import type { TranscriptEvent, EventOf, StampableEvent, NativeSendResult, NativeSwitchResult, NativeSwitchFailure, NativeContextSizeResult, SpecialistsEvent, HookEvent, DelegatedModelsView, SpecialistRunView, ShellEvent, ShellRunView, SessionContext, SessionContextText } from '../../shared/types';
import { HostedShells } from './hosted-shells';
import { ParentDeliveries, reportKey } from './specialists/parent-deliveries';
import { Delegations } from './specialists/delegations';
import { SPECIALIST_REPORT_SPILL_SUBDIR } from './specialists/report';
import { shellListLines } from './shell-registry';
import type { ModelBinding } from '../../shared/provider-types';
import { HarnessSession, type ModelFactory, type HarnessSessionOpts, type AcceptedHistorySnapshot } from './harness-session';
import type { AcceptedHistoryStore } from './accepted-history-store';
import { rebuildHistoryWithOrigins, restorePortableHistory, hasUnpairedToolCalls, rebuildImagePaths } from './history-rebuild';
import { compactionSourceDigest, withLiveCompactionOperation } from './compaction-record';
import { PAGE_TURNS } from '../transcript-page';
import { preloadImages } from './image-support';
import type { ModelAttachment } from './busy-message-boundary';
import { SessionStore, validatedDeltaReferences, type NativeSessionListEntry } from './session-store';
import { PermissionBroker } from './permission-broker';
import { AdminPasswordService, type AdminPasswordServiceLike } from './admin-password-service';
import { RunningCalls } from './askpass/running-calls';
import type { AskpassServer } from './askpass/askpass-server';
import { resolvePreset, type ResolvedPreset } from './preset-registry';
import { decidePermission, decideChainParts } from './permission-engine';
import { splitChain, plainCdTarget } from '../../shared/bash-chain';
import { readOnlyChecksFor } from './tools/readonly-guard';
import { getShell } from './tools/bash';
import { rulesForMode, sameRule, isCrossProjectRule, CROSS_PROJECT_SLUG, DESTRUCTIVE_DENY_LIST, type NativePermissionMode, type PermissionRule } from '../../shared/permission-types';
import { assembleSystemPrompt, assembleSystemPromptParts, gitSnapshotAsync } from './prompt-assembly';
import { prepareProjectInstructions, type ProjectInstructionFile } from './injection/project-instructions';
import { resolveProfile, effectiveContextForModel, IMAGE_LIMITS_DEFAULT, type CapabilityProfile, type ProfileProviderType, type ImageLimits } from './capability-profile';
import { deviceTools } from './tools';
import type { ToolServices, SpecialistReservation, SpecialistSpawnOpts, SpecialistManageOutcome, SpecialistResumeOutcome } from './tools/types';
import { timeSessionSetup } from '../session-setup-timing';
import { createSkillCatalog, SkillNotFound, type SkillCatalog } from './skills/skill-catalog';
import { canonicalize, resolveP } from './tools/guards';
import { isUnderRoot } from '../artifacts/read-binary-access';
import type { SpecialistDefinition } from './specialists/registry';
import { SpecialistCatalog } from './specialists/catalog';
import { buildChildDecide } from './specialists/child-permissions';
import { childAskRouter } from './specialists/child-ask-router';
import { assignSpecialistName } from './specialists/names';
import { HOSTED_MAX_CONCURRENT_SPECIALISTS, SPECIALIST_SPAWN_BUDGET_PER_SESSION } from './specialists/limits';
import { DelegationLedger, type DelegationRecord } from './specialists/delegation-ledger';
import { DelegatedModels, delegatedModelsView, type DelegatedTier } from './specialists/delegated-models';
import type { NativeHome } from '../native-home';
import { PermissionModeStore } from './permission-mode-store';
import { ContextSizeStore } from './context-size-store';
import { EffortStore } from './reasoning/store';
import { planFor } from './reasoning/wire';
import { clampLevel } from './reasoning/effort';
import type { SessionReasoningWiring } from './reasoning/session-policy';
import type { ChatEffort, EffortChoices, ReasoningFacts } from '../../shared/reasoning-types';
import { isChatEffort } from '../../shared/reasoning-types';
import { CONTEXT_MODE_NOMINAL, type ContextMode } from '../../shared/context-preferences';
import { hasAdminApproval } from '../../shared/admin-approval';
import { fitInjection } from './injection/injection-budget';
import { frameSkillInvocation } from './skills/skill-invocation';
import { buildTriggerIndex, type TriggerIndex } from './injection/path-triggers';
import { isFreePricing, type ModelPricing } from './pricing';
import { log } from '../logger';
// Same import PermissionStore uses, for the same reason: the project slug MUST
// come from ONE function everywhere, or the host and the store would disagree
// about which live sessions a stored entry belongs to. nativeStoreSlug (NOT
// ccProjectSlug): this is app-private permissions.json keying, not a CC
// mirror — see slug-encoding.ts.
import { nativeStoreSlug } from '../slug-encoding';
import type { McpLease } from './mcp/mcp-manager';
import { SessionToolsStartup } from './session-tools-startup';
import { SessionStartRegistry, type SessionStartTicket } from './session-start-registry';
import type { NativeStartupAction, NativeStartupState } from '../../shared/native-startup';

export interface CreateNativeSessionOpts {
  sessionId: string;
  cwd: string;
  binding: ModelBinding;
  presetId?: string;
}

/** The two PermissionStore methods the host consumes. Declared structurally so
 *  tests can inject a real PermissionStore (which satisfies this shape) OR rely
 *  on the no-op default below without pulling in the NativeHome dependency. */
export interface RememberedRuleStore {
  rulesFor(cwd: string): Promise<PermissionRule[]>;
  remember(cwd: string, rule: PermissionRule): Promise<void>;
  // Removal keys by project SLUG, not cwd: the slug is what is actually on disk,
  // and nativeStoreSlug is lossy (see revokeRule), so an entry written before
  // the management UI existed has no recoverable cwd to pass. Both return
  // whether anything actually matched, so the caller can tell the user their
  // on-screen list was stale instead of claiming a success that never happened.
  remove(slug: string, rule: PermissionRule): Promise<boolean>;
  removeProject(slug: string): Promise<boolean>;
}
const NOOP_REMEMBERED_STORE: RememberedRuleStore = {
  async rulesFor() { return []; },
  async remember() { /* no-op */ },
  async remove() { return false; },
  async removeProject() { return false; },
};

// M1 send queue: bounded per program §2.1 — past this many FIFO'd sends, send()
// refuses honestly (status 'failed', reason 'queue-full') instead of accepting
// input the user has no way to know is piling up unseen.
/** One unit of work for the turn drain: the message text plus any composer
 *  attachments that must ride with it. */
type SendUnit = { text: string; attachments: string[]; modelAttachments?: ModelAttachment[] };

const SEND_QUEUE_LIMIT = 10;
/** Waits between later tries to learn a chat's thinking levels when the saved model list was not
 *  ready at open (refreshEffort). About three minutes in all, then the next model switch tries again. */
export const EFFORT_FACTS_RETRY_MS = [2_000, 8_000, 30_000, 120_000] as const;
/** Resume could not read the saved conversation. No cause named: a lock, EMFILE and a bad disk look alike. */
export const TRANSCRIPT_UNREADABLE_MESSAGE = "This conversation's saved data couldn't be read just now. Try again in a moment.";

// Specialists — the ONLY child transcript event types that are
// re-emitted as stamped DISPLAY copies under the parent's session id.
//
// WHY exactly these three and nothing else: they are precisely what the
// renderer's applySubagentEvent consumes (chat-reducer.ts) to fill the subagent
// card's segments. Every OTHER type is persisted to the child's own file and
// stops there, because a display copy is an event that LOOKS like the parent's
// own — a stamped `turn-complete` would reach the conversation-record IPC
// listener (noteModelUsed) and the conversation-title feeder under the PARENT's
// id, ending the parent's turn in the reducer and attributing the child's model
// usage to the parent. A stamped `session-error` would render the parent's
// session as failed when only the child failed. `user-message` would put the
// child's brief in the parent's timeline as if the user had typed it.
// Exported so restart-recovery card replay can filter against the
// exact same set the live path uses, and so tests can assert against it
// directly rather than duplicating the literal list.
//
// Plan 1c adds ONE more shape — assistant-thinking with text — because a
// helper's reasoning belongs in ITS card's Thinking row (R6), never in the
// parent's bubble. Heartbeats/stall/preparing payloads stay out: they would
// render as the parent's own status. That widening lives in
// isSubagentDisplayEvent below, NOT as a fourth Set entry — the frozen
// TranscriptEventType surface means assistant-thinking must stay one Set
// member that sometimes re-emits, rather than the Set growing a type whose
// membership is conditional on payload. Anything checking "does this type
// always re-emit" still reads SUBAGENT_DISPLAY_TYPES directly; anything
// deciding whether ONE event re-emits must call isSubagentDisplayEvent.
export const SUBAGENT_DISPLAY_TYPES = new Set<TranscriptEvent['type']>(['tool-use', 'tool-result', 'assistant-text']);

/**
 * The single predicate for "does this child event re-emit as a display copy
 * on the parent" — used at BOTH sites (the live wireChildLive listener below
 * and mergeChildEvents' replay filter) so the two can never drift apart.
 * True for the three always-on types in SUBAGENT_DISPLAY_TYPES, or for an
 * assistant-thinking event that carries non-empty data.text (a helper's
 * actual reasoning, per the WHY above). A payload-less heartbeat, a
 * stallWarning countdown, or a toolPreparing notice all fail this — none
 * carries data.text — and stay child-only.
 */
function isSubagentDisplayEvent(e: TranscriptEvent): e is StampableEvent {
  return SUBAGENT_DISPLAY_TYPES.has(e.type)
    || (e.type === 'assistant-thinking' && typeof e.data.text === 'string' && e.data.text.length > 0);
}

/**
 * Card replay — pure splice function, exported for direct testing.
 * For each ledger record, filters its child's own events to the display-safe
 * subset and stamps them EXACTLY the way the live child listener does below
 * (createChild's 'transcript-event' subscription: same sessionId override,
 * same parentAgentToolUseId/agentId shape) — a resumed parent's history must
 * be indistinguishable from one that was live the whole time. The stamped block
 * is spliced immediately after the parent event whose `data.toolUseId`
 * matches the record's `parentToolCallId`, because the renderer's
 * applySubagentEvent (chat-reducer.ts) bails out (returns state unchanged) on
 * any subagent event that arrives before the parent's own Task tool-use event
 * has created the card it attaches to — ordering here is not cosmetic, it's
 * load-bearing for the reducer.
 *
 * A record whose parentToolCallId has no matching tool-use event in
 * `parentEvents` is skipped defensively rather than guessed at: that shape
 * happens when the app dies in the narrow window after a child is minted but
 * before the parent's own Task tool-use event is appended to its transcript —
 * there is no parent card for it to attach to, ever, so splicing "somewhere"
 * or dropping other parent events to make room would both be worse than
 * simply not replaying that one child's segments.
 *
 * Pure and side-effect-free: computed fresh from each `getHistoryAsync()` call
 * rather than written back to the parent's own file, so calling it (or
 * resuming) more than once can never accumulate duplicate entries — there is
 * nothing on disk for a second call to duplicate.
 */
/** One page of an already-merged history: the last PAGE_TURNS user turns
 *  before `beforeIndex` (null = the end). The cursor is an ARRAY INDEX. */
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

export function mergeChildEvents(
  parentId: string,
  parentEvents: TranscriptEvent[],
  children: Array<{ record: DelegationRecord; events: TranscriptEvent[] }>,
): TranscriptEvent[] {
  const merged = [...parentEvents];
  for (const { record, events } of children) {
    const idx = merged.findIndex((e) => e.type === 'tool-use' && e.data.toolUseId === record.parentToolCallId);
    if (idx === -1) continue; // defensive skip — see the function's own WHY above
    const stamped = events
      .filter(isSubagentDisplayEvent)
      .map((e) => ({ ...stampSubagent(e, record.parentToolCallId, record.childId), sessionId: parentId }));
    merged.splice(idx + 1, 0, ...stamped);
  }
  return merged;
}

// Task 1 — the placeholder value activeWriterChild holds for a
// writer reservation between reserveSpecialist() (which must set the lock
// SYNCHRONOUSLY, before the real child exists) and bindReservation() (which
// swaps it for the real childId once createChild mints one, a few awaits
// later in spawnSpecialist). Never a valid session id, so it can't collide.
const RESERVED_WRITER = '__reserved__';

export interface LiveEntry {
  session: HarnessSession;
  cwd: string;
  // 2026-09-16 (docs/archive/design/2026-10-05-roadmap-triage/ledger/local-models.md): a LOCAL model's helper cap is
  // read from the engine's slot count, and asking about a model that is not
  // loaded yet would load it — so at create/resume/swap the reading is
  // usually "unknown" and the profile falls to the one-helper floor. The
  // first real send loads the model; this flag asks runTurns to re-read the
  // slots once after a turn and re-apply the profile if the cap changed.
  refreshSlotsAfterTurn?: boolean;
  // This exact generation owns its pending connections and lease. Children
  // deliberately have none; closing a tab never waits for an optional handshake.
  toolStartup?: SessionToolsStartup;
  // True from quiesce() until the session is destroyed (or endQuiesce() after a
  // takeover that did not go ahead). send() refuses meanwhile — see quiesce() (0).
  quiescing?: boolean;
  // The "What the assistant was given" record last pushed for this session, so a
  // model swap can re-push it with the new model's window (republishWindow).
  sessionContext?: SessionContext;
  projectInstructionFiles?: readonly ProjectInstructionFile[];
  // Per-session append serialization: each transcript event extends this chain
  // (append(prev).then(next)) so the SessionStore contract (serialized appends)
  // holds. Starts resolved; a failed append is logged but never breaks the
  // chain (a later append must still run).
  appendChain: Promise<void>;
  // The commit promise resolves only when its already-appended marker has been
  // adopted and forwarded. Teardown/swap must not detach that listener mid-commit.
  compactionGeneration: number;
  committing?: { uuid: string; started: boolean; settled: Promise<void>; done: () => void };
  // WHY: the chain deliberately recovers after an append failure, but that generation
  // can never certify a complete final transcript even if dispose later succeeds.
  handoffPersistenceFailed?: boolean;
  // A specialist retains the actual parent generation, not a reusable session id.
  handoffParentEntry?: LiveEntry;
  handoffChildDrains?: Set<Promise<void>>;
  // M1 send queue: FIFO of user messages that arrived while a turn was in
  // flight. Drained one at a time by runTurns; dropped with the entry on destroy.
  // Task 11 (cancel/edit queued messages): each entry carries a host-minted id
  // (send()'s randomUUID()) so removeQueued() can target one entry precisely —
  // the id is opaque to the drain loop, which only ever consumes the FRONT via
  // shift() (see runTurns), so a removed entry can never be shifted out and sent.
  // `attachments` are absolute composer file paths; image ones become image
  // parts on the user message. Carried through the QUEUE too, or a message sent
  // while a turn was in flight would silently lose its pictures. The same holds
  // for `modelAttachments` (the prepared copies the model reads, parallel to
  // `attachments`): dropping it here would resend the over-limit original.
  queue: { id: string; text: string; attachments: string[]; modelAttachments?: ModelAttachment[]; ready?: boolean; /** when it was queued (ms), for the strip */ at?: number }[];
  // True from dispatch until runTurns finishes the last queued turn. Host-owned
  // (HarnessSession's in-flight state is private); safe because Node is single-threaded.
  inFlight: boolean;
  // Manual compaction holds the session's abort controller without starting a
  // turn. Distinguish it so a send is explicitly refused, never acknowledged
  // and later dropped by the session's re-entrancy guard.
  compacting?: boolean;
  compactionOperation?: { id: string; startedAt: number };
  // Awaitable handle on the CURRENT drain (the dispatched turn + any queued
  // follow-ups it drains). Set by send() at dispatch; resolves when runTurns
  // exits (runTurns try/catches its send() so this never rejects). undefined
  // when no turn has ever been dispatched, or resolved after the last one ended.
  // quiesce()/teardown await this to know the in-flight turn has actually settled
  // — the host has no other awaitable handle on the fire-and-forget runTurns.
  running?: Promise<void>;
  // Card #148 (safe-boundary delivery). Arrival generation, not queue length: an awaited empty claim
  // must not erase a newer wake-up. injectedReports/noticeReceipts witness genuine injections so a
  // failed bookkeeping write never causes a second model request for the same report.
  deliveryVersion?: number;
  injectedReports?: Set<string>;
  deliveryDraining?: boolean;
  noticeReceipts?: number;
  // Specialists: set ONLY on a child minted by createChild. It is the
  // back-pointer that lets destroy() de-register this child from its parent's
  // childrenOf set without re-reading the header off disk (see childrenOf).
  parentSessionId?: string;
  // WHY (2026-09-09, Destin: "when I interrupt that should pause or end the
  // turn without a new message immediately starting the turn back up again"):
  // Stop used to be the exact moment a parked background report was delivered.
  // isIdle() is "no turn in flight", the Stop button ends the turn, and
  // drainDeliveries runs at the tail of every turn regardless of how it ended
  // — so pressing Stop CAUSED a fresh model turn on whatever had finished in
  // the background (transcript audit: 10 of 15 stops were followed within a
  // minute by an auto-started turn). This flag is set by interrupt() and
  // cleared by the next USER-started turn; while it is set, nothing is
  // delivered as a turn. The held reports are then spliced into history
  // silently, right before that next user message, so the model still sees
  // them — as context for what the user asked, not as a reason to speak.
  holdDeliveries?: boolean;
  /** Set when holdDeliveries was raised by REOPEN (reports recovered from the
   *  ledger), not by Stop. A reopened old chat must not start a paid model turn
   *  by itself; the reports wait and ride in with the user's next message (the
   *  same silent splice Stop uses). Unlike Stop, a report that arrives LIVE
   *  afterwards lifts this hold: a helper finishing in an open chat still
   *  notifies the assistant, as before. */
  holdFromReopen?: boolean;
}

/** The transcript events that END a turn — the moments a session's model
 *  history is settled and worth a durable checkpoint (cache Stage 4). All three
 *  also flush SessionStore's open streaming part, so the referenced text is on
 *  disk by the time the publication runs behind them on the append chain. */
const CONTINUATION_BOUNDARY = new Set<TranscriptEvent['type']>(['turn-complete', 'user-interrupt', 'session-error']);

/** Every persisted event uuid after the last context-clear barrier: exactly the
 *  events a rebuilt history is made of (rebuildHistory empties itself at that
 *  marker), so a fallback resume can still name its own accepted set. */
function persistedUuidsAfterLastClear(events: TranscriptEvent[]): string[] {
  let start = 0;
  events.forEach((event, index) => { if (event.type === 'context-clear') start = index + 1; });
  return events.slice(start).map((event) => event.uuid).filter((uuid): uuid is string => typeof uuid === 'string' && uuid.length > 0);
}

// The no-op opener kickIdleDeliveryPass dispatches purely to reach runTurns'
// delivery tail. A named constant so runTurns can tell "a user started this
// pass" (a typed message, a queued message, a skill) from "the host did".
const IDLE_PASS = async (): Promise<void> => {};

/** A failed transcript write: the handoff must not report this chat (or its parent) as fully saved. */
function markPersistFailed(entry: LiveEntry): void {
  entry.handoffPersistenceFailed = true;
  if (entry.handoffParentEntry) entry.handoffParentEntry.handoffPersistenceFailed = true;
}

/** The name a person recognises out of a skill id. Ids are `plugin:skill` or a
 *  bare name; the part after the colon is what the user typed to install it. */
function skillLabel(id: string): string {
  return id.includes(':') ? id.slice(id.lastIndexOf(':') + 1) : id;
}

export class NativeSessionHost extends EventEmitter {
  private live = new Map<string, LiveEntry>();
  private restoredCompactionGeneration = new WeakMap<HarnessSession, number>();
  // Reverse index: modelId → sessionIds currently bound to it. The ONLY
  // session→model usage tracking in the app. Drives "unload a model when no
  // session is using it" (#1) — when a model's set empties, onModelReleased
  // fires so the engine can free it immediately (ahead of the 5-min sleep).
  private modelRefs = new Map<string, Set<string>>();
  private onModelReleased?: (modelId: string) => void;

  // One broker for all native sessions. Its 'hook-event's are
  // re-emitted on this host so ipc-handlers forwards them on the SAME channel
  // as native transcript events (which is the SAME channel CC hook events ride).
  private broker = new PermissionBroker();

  // admin-password design §2.5/§11 task 5: null until app-start wiring
  // (main's ipc-handlers.ts setup) calls attachAdminPassword() below, which
  // builds the real AdminPasswordService around this SAME broker and calls
  // setAdminPasswordService(). A settable field (not a constructor param)
  // so ipc-handlers.ts/remote-server.ts can keep calling
  // `nativeHost.submitAdminPassword(...)` — a STABLE reference — the whole
  // time, rather than each holding their own snapshot of a value that gets
  // set later.
  private adminPasswordService: AdminPasswordServiceLike | null = null;

  // admin-password design §2.3/§3/§11 task 5: unconditional (not gated on
  // whether AskpassServer ever attaches) — a cheap, side-effect-free
  // bookkeeping map every Bash call registers into regardless, shared by
  // tools/bash.ts (foreground) and every session's own ShellRegistry
  // (shellsFor, background/hand-off), and by the SAME instance
  // attachAdminPassword() below hands to AskpassServer's own verification
  // chain (verify.ts's ancestor walk reads THIS map).
  private readonly runningCalls = new RunningCalls();

  // admin-password design §2.4/§11 task 5: childId -> the bookkeeping
  // resolveSpecialistChildFor() needs to route a specialist's OWN sudo (mid-
  // command or up-front) to its parent's card, labelled like
  // child-ask-router.ts labels a routed permission ask. Populated in
  // buildSpecialistSession (the ONE place a child's askUser/childAskRouter
  // is also built, so this can never drift from that routing), removed in
  // destroy() alongside childrenOf de-registration (a child's own entry;
  // never the parent's).
  private readonly specialistMetaByChildId = new Map<string, { parentId: string; agentType: string; title: string; parentToolCallId: string }>();

  // admin-password design §2.3/§11 task 5: set by attachAdminPassword() —
  // null until then (or forever, on a platform/self-test failure), read
  // LIVE by toolWiring()/buildSpecialistSession() at every session's
  // creation, so a session created before app-start wiring finishes still
  // gets the real vars once it IS attached.
  private adminPasswordEnvValue: Record<string, string> | null = null;

  // Per-session permission mode (spec §2.4 layer 2). decide() reads this fresh
  // on every tool, so setPermissionMode() takes effect on the NEXT gated call
  // without disturbing an in-flight ask. Seeded by create()/resume() through
  // seedMode(); a user's explicit choice is also saved to modeStore so a resume
  // restores it instead of silently falling back to the preset default.
  private modeFor = new Map<string, NativePermissionMode>();
  private modeStore?: PermissionModeStore;
  // Card #342: each ChatGPT/OpenRouter chat's own size (standard/medium/long = the
  // popup's 250k/500k/1M), in memory for live chats and saved per chat on disk.
  private contextModeFor = new Map<string, ContextMode>();
  private contextSizes?: ContextSizeStore;
  // Per-chat thinking level (src/main/harness/reasoning/): in memory for live chats, saved per chat on
  // disk the same way the size is. Absent = Auto (a new chat). Specialists read their PARENT's entry.
  private effortFor = new Map<string, ChatEffort>();
  private efforts?: EffortStore;
  // What the catalogs say about each model's thinking, loaded once per model and read synchronously
  // when a session record is built (the record is assembled synchronously in several places).
  private reasoningFacts = new Map<string, ReasoningFacts | null>();
  private contextSizeWrites = new Set<Promise<void>>(); // size saves still in flight; resume waits for them
  private effortWrites = new Set<Promise<void>>(); // thinking-level saves still in flight; resume waits for them too

  // Per-session in-memory copy of "Always allow" rules remembered THIS session.
  // WHY memory is the source of session-truth: the disk persist (PermissionStore)
  // is async fire-and-forget, so relying on it alone means (a) a failed persist
  // silently never sticks — the user re-asks forever — and (b) a fast model's
  // next tool can race the write and re-ask once. Updated SYNCHRONOUSLY in the
  // remember-rule handler (before the async persist kicks off) and unioned into
  // decide(), so an Always-allow always sticks for the rest of this session.
  // Disk remains the cross-session record; this is per-run and dropped on destroy.
  private rememberedFor = new Map<string, PermissionRule[]>();

  // Specialists: parent session id → its live specialist children.
  // Maintained by createChild() and by destroy() (which de-registers a child as
  // it tears it down). WHY a map rather than re-reading headers at teardown:
  // destroy()/interrupt()/quiesce() must find a session's children WITHOUT disk
  // I/O — interrupt() is synchronous and cannot read files at all, and a
  // teardown that depended on a readable header would silently leak a running
  // child if the read failed.
  private childrenOf = new Map<string, Set<string>>();

  // Task 8 — the naming easter egg's per-parent draw-without-replacement
  // state: parent session id → first names already handed out to ITS
  // children. Scoped per parent (not global) for the same reason childrenOf
  // is: an unrelated conversation's specialists must not shrink this one's
  // name pool. Cleared alongside childrenOf in destroyChildrenOf() — a fresh
  // delegation under a torn-down-and-reused parent id (there isn't one in
  // practice, but nothing should assume it) would otherwise start with a
  // phantom set of "already used" names.
  private takenNamesOf = new Map<string, Set<string>>();

  // Task 6 — the Task tool's per-parent state (spec §5 Global Constraints
  // scope decision: PER-PARENT, never host-global — one session's specialist
  // fan-out must not be capped, or blocked, by an UNRELATED session's
  // children). Both are keyed by PARENT session id, never by child id.
  //   specialistSlots: how many children this parent currently has running,
  //     against maxSpecialistsFor(parentId) (Task 13: profile-derived — see
  //     capability-profile.ts's maxConcurrentSpecialists; HOSTED_MAX_CONCURRENT_SPECIALISTS,
  //     specialists/limits.ts, remains the value for a hosted profile AND the
  //     defensive fallback below when no live profile is available).
  //   activeWriterChild: the single write-capable (charter: 'read-write')
  //     child currently running under this parent, if any — the single-writer
  //     invariant (two concurrent write-capable children could race edits to
  //     the same files). Absent = no writer active.
  private specialistSlots = new Map<string, number>();
  private activeWriterChild = new Map<string, string>();
  // Task 12, item 3: per-parent LIFETIME spawn count against
  // SPECIALIST_SPAWN_BUDGET_PER_SESSION — never decremented (unlike
  // specialistSlots above), because it is a runaway-loop backstop, not a
  // concurrency gate. In-memory only: a fresh conversation gets a fresh budget.
  private specialistSpawnCounts = new Map<string, number>();

  // Task 2 — the durable delegation-ledger sidecar
  // (delegation-ledger.ts). undefined whenever no NativeHome was injected
  // (most existing test constructions, which have no reason to touch disk for
  // this) — every call site below guards on `this.ledger` and no-ops in that
  // case, so recording is best-effort in tests but MANDATORY in production
  // (ipc-handlers.ts always injects the shared nativeHome).
  private ledger?: DelegationLedger;
  // Task 4 — the same NativeHome the ledger wraps, held directly too
  // for writeSessionArtifact (the oversized-report spill file), which is
  // outside DelegationLedger's own persistence contract (JSON sidecars only).
  // undefined under the identical condition `ledger` is.
  private nativeHome?: NativeHome;
  /** Every conversation's background commands. */
  private readonly delegations: Delegations;
  private readonly deliveries: ParentDeliveries;
  private readonly shells: HostedShells;

  // Task 14 — the on-disk budget/frontier tiers (delegated-models.ts). Same
  // "undefined whenever no NativeHome was injected" contract as `ledger`
  // above: existing test constructions get no delegated-tier resolution
  // (their sessions never see ToolServices.models), and ipc-handlers.ts
  // always injects the shared nativeHome in production.
  private delegatedModels?: DelegatedModels;

  /** Task 13 — the parent's own resolved CapabilityProfile now carries its
   *  concurrency ceiling (maxConcurrentSpecialists): the spec's flat hosted
   *  constant for a cloud/hosted session, an engine-measured (clamped 1-4)
   *  number for a known local model, 1 for an unrecognized one — see
   *  capability-profile.ts. Falls back to HOSTED_MAX_CONCURRENT_SPECIALISTS
   *  only when the parent isn't live to ask (reserveSpecialist is only ever
   *  called against a live parent in production, so this branch shouldn't be
   *  reachable there — but a missing snapshot must degrade to the
   *  conservative hosted number, never silently allow unbounded fan-out). */
  private maxSpecialistsFor(parentId: string): number {
    return this.live.get(parentId)?.session.profileSnapshot.maxConcurrentSpecialists
      ?? HOSTED_MAX_CONCURRENT_SPECIALISTS;
  }

  // WHY: 1a checked writer-busy in task.ts and set the lock after an await in
  // spawnSpecialist — a check-then-set race the 1a comment explicitly deferred to
  // this plan. Reserve slot AND writer in one synchronous step; the token is the
  // only way to release, so a throw between reserve and spawn can't leak either.
  reserveSpecialist(parentId: string, opts: { writer: boolean }):
    { ok: true; token: SpecialistReservation }
    | { ok: false; reason: 'at-capacity'; max: number }
    | { ok: false; reason: 'writer-busy' } {
    if (opts.writer && this.activeWriterChild.has(parentId)) return { ok: false, reason: 'writer-busy' };
    const current = this.specialistSlots.get(parentId) ?? 0;
    const max = this.maxSpecialistsFor(parentId);
    // Task 13: carry the RESOLVED ceiling on the refusal itself — tools/task.ts
    // renders `max` straight into the at-capacity message, so a local
    // session's real (possibly smaller) ceiling is what the model reads,
    // never a hardcoded hosted constant that doesn't match what was enforced.
    if (current >= max) return { ok: false, reason: 'at-capacity', max };
    this.specialistSlots.set(parentId, current + 1);
    const token: SpecialistReservation = { parentId, writer: opts.writer };
    if (opts.writer) this.activeWriterChild.set(parentId, RESERVED_WRITER); // placeholder until a childId binds
    return { ok: true, token };
  }

  /** Swap the RESERVED_WRITER placeholder for the real childId once
   *  createChild mints one (spawnSpecialist calls this right after createChild
   *  resolves, before the run starts) — a no-op for a reader reservation,
   *  which never touched activeWriterChild. Mutates `token.childId` too, so
   *  releaseReservation's owner check below can tell whether it's clearing
   *  THIS reservation's entry or a later one under the same parent. */
  bindReservation(token: SpecialistReservation, childId: string): void {
    token.childId = childId;
    if (token.writer && this.activeWriterChild.get(token.parentId) === RESERVED_WRITER) {
      this.activeWriterChild.set(token.parentId, childId);
    }
  }

  /** Release a reservation made by reserveSpecialist. Decrements the slot
   *  (deleting the map entry at zero, same as 1a's releaseSpecialistSlot, so a
   *  parent that never delegates again doesn't linger in the map) and, for a
   *  writer reservation, clears the writer lock — but ONLY if it still points
   *  at THIS token's identity (the bound childId, or the RESERVED_WRITER
   *  placeholder if release() runs before bindReservation ever did, e.g. a
   *  spawn that threw before createChild resolved). Fix 5's owner-check (1a
   *  review) carried forward: an unconditional delete would clear whichever
   *  child currently holds parentId's writer lock, including one a LATER
   *  parallel Task call under the same parent reserved after this one. */
  releaseReservation(token: SpecialistReservation): void {
    const current = this.specialistSlots.get(token.parentId) ?? 0;
    if (current <= 1) this.specialistSlots.delete(token.parentId);
    else this.specialistSlots.set(token.parentId, current - 1);
    if (token.writer) {
      const holder = token.childId ?? RESERVED_WRITER;
      if (this.activeWriterChild.get(token.parentId) === holder) this.activeWriterChild.delete(token.parentId);
    }
  }

  /** Spend one unit of this parent's lifetime specialist-spawn budget (Task
   *  12, item 3). false = budget exhausted; the caller (tools/task.ts) must
   *  not spawn. Never released — a runaway-loop backstop, not a resource
   *  limit that frees up as children finish (see specialistSlots for that). */
  trySpendSpecialistSpawnBudget(parentId: string): boolean {
    const used = this.specialistSpawnCounts.get(parentId) ?? 0;
    if (used >= SPECIALIST_SPAWN_BUDGET_PER_SESSION) return false;
    this.specialistSpawnCounts.set(parentId, used + 1);
    return true;
  }

  /** Task 8 — Settings' two model-tier rows. `delegatedModels` is
   *  only wired when this host was built with a real NativeHome (ipc-handlers'
   *  production wiring always does; a bare test construction gets neither
   *  tiers to designate nor a store to read them from) — that case reads as
   *  "nothing designated" rather than throwing. Labels come from
   *  toolServices.modelCatalog, the SAME closure the Task tool's own
   *  ModelSearch/resolveDelegatedBinding already read (Finding 1 fix pass) —
   *  one catalog source for every specialists surface. */
  async getDelegatedModels(): Promise<DelegatedModelsView> {
    if (!this.delegatedModels) return { budget: null, frontier: null };
    const catalog = (await this.toolServices?.modelCatalog?.()) ?? null;
    return delegatedModelsView(this.delegatedModels, catalog);
  }

  /** Task 8 — the tier picker's write path. A specific binding must resolve
   *  to a REAL row in the live catalog (matched on providerId + modelId, not
   *  modelId alone — a tier names one exact provider/model pair, not "any
   *  provider that happens to have this id") or the write is refused
   *  entirely; a stale/unconfirmed binding would let a helper silently spawn
   *  on a model that no longer exists, with nothing on screen explaining why.
   *  `binding: null` always clears the tier — no catalog lookup needed, since
   *  clearing can never be "wrong". */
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

  // Background commands live in HostedShells; these are what the app's channels call.
  killShell(sessionId: string, shellId: string): ReturnType<HostedShells['kill']> { return this.shells.kill(sessionId, shellId); }
  shellRunsFor(sessionId: string): ShellRunView[] { return this.shells.runsFor(sessionId); }
  shellRunsForAsync(sessionId: string): Promise<ShellRunView[]> { return this.shells.runsForAsync(sessionId); }
  persistedShellRunsFor(sessionId: string, cwd: string): Promise<ShellRunView[]> { return this.shells.persistedRunsFor(sessionId, cwd); }

  // Per-session resolved preset id (POST legacy-mapping, e.g. a stored 'chat'
  // header resolves to 'assistant' here). Drives the renderer's preset chip and
  // is the read-side answer to "what personality is this session running as".
  private presetIdFor = new Map<string, string>();   // resolved (post-legacy-mapping) preset id

  /** Ids (not text) of messages waiting behind the running turn, oldest first, including ones typed while the session
   *  was starting. WHY (R5-1): the session record reads the queue from its one owner instead of keeping a copy. */
  queuedMessageIds(sessionId: string): string[] {
    return (this.live.get(sessionId)?.queue ?? []).map(q => q.id);
  }

  /** The waiting messages themselves, oldest first: what the docked strip draws on EVERY screen (one-core R5-4a). `content` is the text
   *  as sent. WHY `attachments` (#62c): `content` has the paths in front of the words, so Edit gives back words + chips from this list; the same paths the Claude Code queue lists to every screen, never model copies, absent when none. */
  queuedMessagesFor(sessionId: string): { queueId: string; content: string; timestamp: number; attachments?: string[] }[] {
    const item = (q: { id: string; text: string; attachments: string[]; at?: number }) => ({ queueId: q.id, content: q.text, timestamp: q.at ?? 0, ...(q.attachments.length ? { attachments: [...q.attachments] } : {}) });
    return (this.live.get(sessionId)?.queue ?? []).map(item);
  }

  /** The last queue announced per session, as its ids. WHY (R5-4a): the queue changes in about ten places (a send, a cancel, a drain, a
   *  hand-over, a teardown); each calls announceQueue and only a CHANGE is published, so a drain that finds nothing new stays silent. */
  private lastQueueAnnounced = new Map<string, string>();
  private announceQueue(sessionId: string): void {
    const items = this.queuedMessagesFor(sessionId);
    const key = items.map((q) => q.queueId).join(',');
    if ((this.lastQueueAnnounced.get(sessionId) ?? '') === key) return;
    if (key) this.lastQueueAnnounced.set(sessionId, key); else this.lastQueueAnnounced.delete(sessionId);
    this.emit('queue-changed', { sessionId, queue: items });
  }

  /** This session's current permission mode (default 'ask' when not seeded). */
  getPermissionMode(sessionId: string): NativePermissionMode { return this.modeFor.get(sessionId) ?? 'ask'; }
  /** This session's resolved preset id (null if not live). */
  getHarnessId(sessionId: string): string | null { return this.presetIdFor.get(sessionId) ?? null; }

  constructor(
    private store: SessionStore,
    private modelFactory: ModelFactory,
    // Fix pass 2: ONE closure now answers both the context window
    // AND the engine's real parallel-slot count, from ONE call. Before this,
    // contextLengthFor and a separate slotCountFor closure shared one /props
    // reading through a variable scoped at the ipc-handlers.ts wiring site
    // (`lastLocalSlotReading`) — correct only if every caller awaited the two
    // closures back-to-back for the SAME binding with nothing else able to
    // run in between. Two local-engine sessions starting concurrently (or a
    // cloud binding's resolution landing between the two awaits, which resets
    // the shared variable to null) could silently read each other's slot
    // count, or read null instead of a real number — with no throw, just a
    // wrong cap. Collapsing to one return value removes the shared state
    // entirely: there is no ordering left to get wrong.
    // `onThisComputer` (optional): a custom endpoint whose address is on this computer — its unknown
    // window is then assumed small (capability-profile assumedContextWindow). Carried on this call,
    // not a setter, so no session can be resolved before the fact is known. `maxOutputTokens`
    // (optional, 2026-10-21): the catalog's published per-reply output maximum (providers/output-cap.ts).
    // Card #342: `mode` is the chat's own saved size; the answer's `contextMode` is the size
    // actually used (the default for new chats when none was passed), absent for providers
    // whose size the user does not choose here (local, Anthropic API, custom endpoints).
    private contextAndSlotsFor: (binding: ModelBinding, mode?: ContextMode) => Promise<{ contextLength: number | null; totalSlots: number | null; onThisComputer?: boolean; maxOutputTokens?: number | null; contextMode?: ContextMode }>,
    // Resolves a binding's provider TYPE (local-engine / openrouter / anthropic /
    // …) so the host can pick the right CapabilityProfile. A binding
    // whose provider is unknown returns null → resolveContextAndProfile falls back
    // to a cloud-safe default. Positioned right after contextAndSlotsFor because
    // the two are resolved together for every create/resume/swap.
    private providerTypeFor: (binding: ModelBinding) => Promise<ProfileProviderType | null>,
    // Per-model vision fact read from the provider catalog's declared input
    // modalities (Task 6c; local models added by design §E5). TWO catalogs can
    // answer it, both from a field called `architecture.input_modalities`:
    // OpenRouter's, and the local engine's own GET /models (a local model reads
    // `["text","image"]` exactly when llama-server paired a vision projector
    // beside it). Everyone else (direct-key providers, openai-compatible) has
    // no such signal, so the real (ipc-handlers) wiring returns null for them
    // WITHOUT ever touching the catalog, same as a cache miss or fetch failure
    // returning null after touching it. null degrades to resolveProfile's
    // existing registry/provider-default behavior
    // (DiscoveredModel.supportsVision left undefined) — it is never allowed to
    // throw. It is also never allowed to block a session start it does not
    // apply to. For a binding it DOES apply to it awaits a catalog read, and
    // that read is this closure's alone — contextAndSlotsFor asks the engine
    // for a local binding and the catalog only for a hosted one, so on a local
    // start this is the first and only catalog call. It is bounded: the
    // catalog skips its upstream fetches entirely when no provider in the list
    // can consume them, so an offline local user waits on nothing (see the WHY
    // at ipc-handlers.ts's construction site and at ModelCatalog.get()).
    // Positioned right after providerTypeFor for the same reason that one sits
    // after contextAndSlotsFor: all three are resolved together for every
    // create/resume/swap.
    private visionSupportFor: (binding: ModelBinding) => Promise<boolean | null>,
    // Fourth per-binding catalog fact, resolved at the same three
    // moments as its siblings above (create / resume / swap): what the bound
    // model costs. Returns null when the catalog has no published price for it
    // — never a zero, which would tell the user a metered turn was free.
    // Defaults to "no published price" so the ~70 existing five-argument test
    // constructions keep compiling, same rationale as permissionStore below;
    // the real wiring (ipc-handlers) injects the catalog lookup. A default of
    // null is not a guess — it is the honest "we don't know a rate", and the
    // cost chip stays absent rather than showing a made-up number.
    private pricingFor: (binding: ModelBinding) => Promise<ModelPricing | null> = async () => null,
    // Remembered "Always allow" rules, scoped per project. Defaults to
    // a no-op so the many existing 5-arg test constructions (store, modelFactory,
    // contextAndSlotsFor, providerTypeFor, visionSupportFor — these five have no
    // defaults) still compile; the real wiring (ipc-handlers) injects a
    // PermissionStore over ~/.youcoded/.
    private permissionStore: RememberedRuleStore = NOOP_REMEMBERED_STORE,
    // Injected because electron's `app` is not importable in tests (mirrors the
    // other injected functions/values above). Feeds the <env> block of the
    // once-per-session assembled system prompt.
    private appVersion: string = '0.0.0-dev',
    // Runtime services threaded into every session's ToolContext —
    // WebSearch reads toolServices.search. Optional + LAST (of the pre-Task-6c
    // params) so existing 5/6/7-arg test constructions (the 5 required params,
    // optionally followed by permissionStore and/or appVersion) still compile;
    // the real wiring (ipc-handlers) injects { search: searchService }.
    private toolServices?: ToolServices,
    // Installed-skill source for /skill-name and the Skill tool (M3 item 1).
    // The runtime supplies async off-thread discovery; embedders/tests may
    // provide a fixed catalog, including an explicitly empty one.
    private skillCatalog?: SkillCatalog | ((cwd: string) => Promise<SkillCatalog>),
    // The process-level MCP connection pool (Task 4, mcp-manager.ts). Optional +
    // LAST so existing constructions still compile. Its destroyAll() was
    // already wired at this host's own app-quit path (destroyAll() below)
    // before this task; Task 6 adds the per-session acquire()/release() calls
    // (create/resume/destroy below). Typed structurally (McpManager's real
    // shape, not the imported class) so tests can inject a fake pool without
    // this file depending on the concrete class for a few method calls.
    // There is deliberately no `release(sessionId)` in this shape: a lease is
    // given back through the object acquire() returns, which is what keeps two
    // generations of one RESUMED session (same id, different lease) from
    // releasing each other's connections. See McpLease in mcp-manager.ts.
    private mcpManager?: { destroyAll(): Promise<void>; acquire(sessionId: string, opts?: { retryFailed?: boolean }): Promise<McpLease> },
    // Task 2 — backs the DelegationLedger this constructor builds
    // below. Takes a NativeHome rather than a pre-built DelegationLedger so
    // this file doesn't need to know delegation-ledger.ts's own construction
    // details beyond "give it a home". Optional + LAST, same reasoning as
    // toolServices/skillCatalog/mcpManager above: undefined here is what
    // every pre-existing 5..10-arg test construction gets for free (no
    // recording, not a NativeHome pointed at a real home dir by accident);
    // the real wiring (ipc-handlers.ts) always passes the shared nativeHome.
    nativeHome?: NativeHome,
    // Task 4 — the per-cwd specialist catalog: three folders read
    // per project folder (personal, ~/.claude/agents, <cwd>/.claude/agents),
    // merged with the four built-ins into one roster. Optional + LAST, same
    // reasoning as every other trailing param above: the default here has no
    // `home` (so no personal source is ever read) and `claudeUserDir: null`
    // (so ~/.claude/agents is never read either) — a bare test construction
    // still only ever sees the four built-ins, exactly the pre-Task-4
    // behavior every existing test relies on. The real wiring (ipc-handlers)
    // passes a catalog built with the real home. Kept as ONE instance for
    // this host's whole life (not re-created per session) — its in-memory
    // per-source state is what makes ensureFresh()'s "unchanged folder costs
    // no re-read" fingerprint check work across turns and across sessions
    // sharing one project folder.
    private specialistCatalog: SpecialistCatalog = new SpecialistCatalog({ claudeUserDir: null }),
    // WHY inject once at the host boundary: create snapshots this preference,
    // while resume uses only its header, so call sites cannot make them diverge.
    private readStepGuard: () => number | null = () => null,
    // Durable accepted-history continuation (cache Stage 4). ONE optional
    // options object, LAST, so every existing construction is untouched: with
    // it absent the host behaves exactly as it did before — a resume is a plain
    // rebuild and nothing is ever published. ipc-handlers passes the profile-
    // private AcceptedHistoryStore (Electron userData, never NativeHome) and
    // the registry's single continuation-identity method, which THROWS when
    // ChatGPT is signed out; the host treats that throw as one more fallback.
    private continuation: {
      acceptedHistory?: AcceptedHistoryStore;
      continuationIdentityFor?: (binding: ModelBinding) => string;
    } = {},
    // What the model catalogs say about one model's thinking (levels, default, off-switch); null = not
    // said. Last and optional like every addition above, so existing constructions are untouched
    // and a host without it simply never sends anything about thinking.
    private reasoningFactsLookup: (binding: ModelBinding) => Promise<ReasoningFacts | null> = async () => null,
  ) {
    super();
    // Re-emit broker asks/expirations so ipc-handlers can forward them to the
    // renderer + remote clients (see the 'hook-event' listener there).
    this.broker.on('hook-event', (event) => this.emit('hook-event', event));
    // Plan 1c — the ONE place a ledger write becomes a renderer-visible push.
    // The listener lives HERE, at construction, and nowhere else: the global
    // house rule is "emit in the ledger, never the host per method" — every
    // one of the ledger's own write methods (recordStart, update, appendNote,
    // appendMissedSteers, ...) already funnels through its single mutate()
    // chokepoint, so wiring the listener once here means a future write
    // method gets the push for free, with no call site in THIS file to
    // remember to add one to. `changed` is only the records a write actually
    // touched, so one steer/status/model change becomes exactly one event —
    // never a re-diff of the whole file. toRunView() strips the delivery
    // bookkeeping (delivered, claimedBy, missedSteers, rawReport, ...) the
    // card never needs; see its own comment for the full omitted list.
    this.ledger = nativeHome
      ? new DelegationLedger(nativeHome, (cwd, parentId, changed) => {
          for (const rec of changed) {
            this.emit('specialists-event', { kind: 'run', sessionId: parentId, run: this.delegations.runViewFor(parentId, rec) } satisfies SpecialistsEvent);
          }
        })
      : undefined;
    this.nativeHome = nativeHome;
    this.delegatedModels = nativeHome ? new DelegatedModels(nativeHome) : undefined;
    this.modeStore = nativeHome ? new PermissionModeStore(nativeHome) : undefined;
    this.contextSizes = nativeHome ? new ContextSizeStore(nativeHome) : undefined;
    this.efforts = nativeHome ? new EffortStore(nativeHome) : undefined;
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

  /** Route a renderer/remote permission response to the broker. Returns false
   *  when the id isn't a pending native ask so ipc-handlers falls through to
   *  hookRelay (CC asks share the permission:respond channel). */
  respondPermission(requestId: string, decision: Record<string, unknown>): boolean {
    return this.broker.respond(requestId, decision);
  }

  /** Task 0 (ROADMAP #permissions): lets ipc-handlers re-send a session's open
   *  asks after TRANSCRIPT_REPLAY, so a reloaded window's card gets its
   *  buttons back instead of coming back inert. Pure delegate — see
   *  PermissionBroker.pendingEventsFor for why this is needed at all. */
  pendingAskEventsFor(sessionId: string): HookEvent[] {
    return this.broker.pendingEventsFor(sessionId);
  }

  /** admin-password design §11 task 5's assignment point — see
   *  `adminPasswordService`'s own comment for why this is a settable field
   *  rather than a constructor param. */
  setAdminPasswordService(service: AdminPasswordServiceLike | null): void {
    this.adminPasswordService = service;
  }

  /** admin-password design §11 task 5, item 1: the app-start wiring's ONE
   *  entry point. Builds the real AdminPasswordService around THIS host's
   *  own broker (private — nothing outside can construct one against it)
   *  and its own specialist-child bookkeeping, wires its "accepted" signal
   *  (design §7) into the right session's ShellRegistry, and calls
   *  setAdminPasswordService(). Callers (ipc-handlers.ts) own AskpassServer
   *  and RunningCalls' OWN start/stop lifecycle — this host only holds the
   *  resulting AdminPasswordService and the SAME RunningCalls instance
   *  (see `runningCallsForAskpass`) `askpass` was itself constructed
   *  against. `sudoAskpassPath` is the value the caller has ALREADY
   *  resolved for `SUDO_ASKPASS` (ipc-handlers.ts's `resolveAskpassPaths` —
   *  the wrapper `youcoded-askpass`, never `askpass.cjs`, which is a
   *  DIFFERENT file `askpass` itself already holds as its own
   *  `helperScriptRealpath` for the verifier's argv[1] check; T5-1: the two
   *  must never come from independent resolutions). */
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
    // design §2.3: the caller (ipc-handlers.ts) only calls this once
    // `askpass.available` is true, so `socketPath` is guaranteed non-null
    // here — see AskpassServer.start()'s own contract.
    this.adminPasswordEnvValue = askpass.socketPath
      ? {
          SUDO_ASKPASS: sudoAskpassPath,
          YOUCODED_ASKPASS_SOCKET: askpass.socketPath,
          YOUCODED_ASKPASS_RUNTIME: process.execPath,
        }
      : null;
    return service;
  }

  /** admin-password design §11 task 5, item 1: the ONE RunningCalls
   *  instance this host's Bash/ShellRegistry machinery registers every call
   *  root into — exposed so the app-start wiring can construct the (also
   *  singular) AskpassServer against the SAME instance verify.ts's ancestor
   *  walk must see. Used for nothing else outside that one wiring call. */
  runningCallsForAskpass(): RunningCalls {
    return this.runningCalls;
  }

  /** Test/diagnostic seam (task 5 review, T5-2) — the exact env
   *  `attachAdminPassword()` last computed (null before/without a
   *  successful attach). `toolWiring()`/`buildSpecialistSession()` read the
   *  SAME private field live at session creation; this getter lets a test
   *  assert on the real wiring's result without constructing a full
   *  session. */
  get adminPasswordEnv(): Record<string, string> | null {
    return this.adminPasswordEnvValue;
  }

  /** admin-password design §2.4/§11 task 5: childId -> {parentId, agentType,
   *  title, parentToolCallId} — see `specialistMetaByChildId`'s own comment.
   *  Returns null for a root session (never in the map) or an id this host
   *  has no such bookkeeping for. */
  private resolveSpecialistChildFor(sessionId: string): { parentId: string; childId: string; agentType: string; title: string; parentToolCallId: string } | null {
    const meta = this.specialistMetaByChildId.get(sessionId);
    if (!meta) return null;
    return { parentId: meta.parentId, childId: sessionId, agentType: meta.agentType, title: meta.title, parentToolCallId: meta.parentToolCallId };
  }

  /** native:submit-admin-password (design §2.5) on both the desktop IPC
   *  handler and the remote WS case (contract R6) — never logs, never stores
   *  `password` beyond this call; AdminPasswordService.submit() converts it
   *  to a Buffer and zeroes it before this returns. `false` while task 5
   *  hasn't wired a real service yet, and honestly for an unknown/expired
   *  requestId once it has. */
  submitAdminPassword(requestId: string, password: string): boolean {
    return this.adminPasswordService?.submit(requestId, password) ?? false;
  }

  /** Wire the "no session uses model X anymore" callback (→ engine unload). */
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

  /** Live sessions currently bound to a model (for the state coordinator). */
  sessionsForModel(modelId: string): string[] {
    return [...(this.modelRefs.get(modelId) ?? [])];
  }

  /** The model a live session is bound to right now (null if not live). */
  modelForSession(sessionId: string): string | null {
    return this.live.get(sessionId)?.session.binding.modelId ?? null;
  }

  /** modelForSession, but null unless the chat runs on the LOCAL engine. WHY: opening a cloud chat eager-loaded
   *  its id into the local engine — booting it, rescanning the models folder, logging a bogus load error. */
  async localModelForSession(sessionId: string): Promise<string | null> {
    const binding = this.live.get(sessionId)?.session.binding;
    const type = binding ? await this.providerTypeFor(binding).catch(() => null) : null;
    return type === 'local-engine' ? binding!.modelId : null;
  }

  /** As a local chat's model loads: read the chat's opening into the engine in
   *  the background, so the first reply starts in seconds rather than minutes
   *  (harness/local-prewarm.ts). The request waits in the engine until the model
   *  is in memory, then reads. Never throws. */
  async prewarmLocal(sessionId: string): Promise<void> {
    const entry = this.live.get(sessionId);
    if (!entry || entry.parentSessionId) return;
    if ((await this.localModelForSession(sessionId).catch(() => null)) == null) return;
    if (this.live.get(sessionId) === entry) entry.session.prewarm();
  }

  /** Set a session's permission mode (renderer chip → NATIVE_SET_PERMISSION_MODE).
   *  Validates LOUDLY: an unknown mode string is a renderer/wiring bug, so throw
   *  (rejecting the invoke() promise at the ipcMain.handle boundary) rather than
   *  silently storing garbage. Returns the applied mode as the authoritative
   *  value the chip renders. Pending asks are untouched — decide() re-reads the
   *  mode on the NEXT gated tool, so a flip never disturbs an in-flight ask. */
  setPermissionMode(sessionId: string, mode: NativePermissionMode): NativePermissionMode {
    const VALID: NativePermissionMode[] = ['ask', 'auto-edit', 'full-auto'];
    if (!VALID.includes(mode)) {
      throw new Error(`Unknown native permission mode: ${String(mode)} (expected one of ${VALID.join(', ')}).`);
    }
    this.modeFor.set(sessionId, mode);
    this.emitMode(sessionId);
    // Remember the choice so a resume restores it (see seedMode). Best-effort:
    // the mode is already live in memory, so a failed save only means a later
    // resume starts from the preset default — which the chip will show.
    this.modeStore?.set(sessionId, () => this.modeFor.get(sessionId) ?? mode).catch((err) => {
      log('WARN', 'NativeSessionHost', 'could not save the permission mode; a resume will start from the preset default', { sessionId, error: String(err) });
    });
    return mode;
  }

  /** Give a starting session its mode, then tell every window and the phone.
   *  An explicit setPermissionMode that landed first always wins.
   *  WHY the push: the renderer's chip used to only PULL the mode when
   *  session:created arrived, which is sent at this handler's first await —
   *  before create()/resume() got here — so it read the 'ask' fallback and
   *  kept it (a fresh Coder session showed ASK FIRST while running auto-edit).
   *  The push lands after the real value exists and always overwrites. */
  private seedMode(sessionId: string, fallback: NativePermissionMode): void {
    if (!this.modeFor.has(sessionId)) this.modeFor.set(sessionId, fallback);
    this.emitMode(sessionId);
  }

  private emitMode(sessionId: string): void {
    const mode = this.modeFor.get(sessionId);
    if (mode) this.emit('permission-mode', { sessionId, mode });
  }

  /** Revoke ONE remembered "Always allow": disk first, then every live session's
   *  in-memory copy. Returns whether the store actually matched anything on disk
   *  — the renderer uses that to say "we couldn't find it" rather than reporting
   *  success against a list that had gone stale.
   *
   *  ONE ENTRY POINT ON PURPOSE. buildDecide() unions the on-disk rules with
   *  `rememberedFor` on EVERY decision, so a disk-only delete leaves a running
   *  session granting exactly what the user just revoked — the failure this whole
   *  feature exists to prevent. That is also why the naming differs from the
   *  store's: PermissionStore.remove / removeProject are DISK ONLY, while
   *  revokeRule / revokeProject are disk PLUS live memory. IPC handlers must call
   *  these, never the store's — "fixing the inconsistency" reintroduces the bug.
   *
   *  ONE SLUG IS NOT A FOLDER: CROSS_PROJECT_SLUG ('all projects') is the bucket
   *  holding grants on the user's OWN file-defined specialists, which apply in
   *  every project (shared/permission-types.ts → isCrossProjectRule). Revoking
   *  from it must reach every live session, not the ones whose cwd matches — see
   *  the branch below.
   *
   *  Matching is otherwise by SLUG, never by path equality: nativeStoreSlug collapses ':',
   *  '\', '/' AND spaces all to '-', so two differently-spelled cwds ('/home/d/my
   *  project' and '/home/d/my-project') genuinely share one entry on disk — and
   *  must therefore both be cleared in memory too.
   *
   *  The in-memory filter compares the (tool, pattern, action, match, specialist)
   *  QUINT via sameRule, not whole objects: a rule read back off disk carries a
   *  `grantedAt` key the in-memory copy never had, so an equality check would
   *  silently stop matching. `match` joined the identity when Bash grants gained
   *  a scoped wide shape — without it, "this exact command" and "any command of
   *  this kind" collapse into one row and Settings revokes the wrong one.
   *  `specialist` joined it in Task 11 — without it, revoking a root grant would
   *  also drop a same-triple SPECIALIST-keyed grant (or vice versa) still held
   *  by a live session. */
  async revokeRule(slug: string, rule: PermissionRule): Promise<boolean> {
    const hit = await this.permissionStore.remove(slug, rule);
    for (const [sessionId, entry] of this.live) {
      // The cross-project bucket is not a folder, so no session's cwd slugs to
      // it (its key contains a space, which nativeStoreSlug always collapses) —
      // a cwd comparison would clear it from NOBODY. It was granted everywhere,
      // so it has to be revoked everywhere: every live session, whatever its cwd.
      if (slug !== CROSS_PROJECT_SLUG && nativeStoreSlug(entry.cwd) !== slug) continue;
      const mem = this.rememberedFor.get(sessionId);
      if (!mem) continue;
      this.rememberedFor.set(sessionId, mem.filter((r) => !sameRule(r, rule)));
    }
    return hit;
  }

  /** Revoke EVERY remembered rule for a project (the "clear all for this folder"
   *  control). Same disk-plus-live-memory contract and same slug matching as
   *  revokeRule — see its comment for why both halves are mandatory.
   *
   *  CROSS_PROJECT_SLUG is the exception, in BOTH directions: it matches every
   *  live session (no cwd slugs to it), but it may only remove that session's
   *  cross-project rules — its own project grants are a different card in
   *  Settings and were not what the user cleared. */
  async revokeProject(slug: string): Promise<boolean> {
    const hit = await this.permissionStore.removeProject(slug);
    for (const [sessionId, entry] of this.live) {
      // "Clear all" on the cross-project bucket clears the CROSS-PROJECT grants
      // out of every live session — and nothing else. Dropping each session's
      // whole memory here would silently take that session's own project grants
      // with it, which the user never asked to revoke and Settings still shows
      // under its own folder card.
      if (slug === CROSS_PROJECT_SLUG) {
        const mem = this.rememberedFor.get(sessionId);
        if (mem) this.rememberedFor.set(sessionId, mem.filter((r) => !isCrossProjectRule(r)));
        continue;
      }
      // delete, not set([]): an absent entry and an empty one read identically in
      // buildDecide (`?? []`), and deleting keeps the map from accumulating empties.
      if (nativeStoreSlug(entry.cwd) === slug) this.rememberedFor.delete(sessionId);
    }
    return hit;
  }

  /** The per-session permission decision closure passed into each HarnessSession.
   *  Re-reads the session's current mode + remembered rules on EVERY call, so a
   *  mid-session mode flip (setPermissionMode) — and any newly-remembered rule —
   *  takes effect on the NEXT gated tool.
   *
   *  `opts.specialistScope`: a child's parentDecide passes its own
   *  agentType here. A specialist-keyed remembered rule must never widen the
   *  ROOT session's own permissions, and must never apply to a DIFFERENT
   *  specialist type — that is the whole reason rule identity grew a
   *  `specialist` axis (PermissionRule.specialist, shared/permission-types.ts,
   *  one leg of the sameRule QUINT alongside tool/pattern/action/match).
   *  `scope === undefined` (every root-session call site) sees ONLY unscoped
   *  rules; a child's scope additionally sees rules tagged for that SAME
   *  agentType, never another's. */
  private buildDecide(sessionId: string, cwd: string, presetRules: PermissionRule[], opts?: { specialistScope?: string }) {
    const scope = opts?.specialistScope;
    const inScope = (r: PermissionRule) => (
      scope === undefined ? r.specialist === undefined : (r.specialist === undefined || r.specialist === scope)
    );
    return async (tool: string, subject: string | undefined, where?: { shellCwd?: string; envChanged?: boolean; work?: Allowance }) => {
      const mode = this.modeFor.get(sessionId) ?? 'ask';
      // WHY: disk plus synchronous session memory keep new grants effective before
      // persistence finishes; one scope filter also keeps specialist grants isolated.
      const rememberedRules = [...await this.permissionStore.rulesFor(cwd), ...(this.rememberedFor.get(sessionId) ?? [])].filter(inScope);
      // "Commands that never ask": the file-level checks the built-in read-only list needs (tools/readonly-guard.ts).
      // Judged from where the shell really is now (a persisted `cd` may have moved it), not the session root.
      const readOnlyChecks = tool === 'Bash' && subject !== undefined && mode !== 'full-auto'
        ? await readOnlyChecksFor(subject, where?.shellCwd ?? cwd, getShell().label === 'PowerShell', where?.envChanged === true, where?.work) : undefined;
      const layers = { presetRules, modeRules: rulesForMode(mode), denyList: DESTRUCTIVE_DENY_LIST, rememberedRules };
      const powershell = getShell().label === 'PowerShell';
      let decision = decidePermission(tool, subject, layers, { powershell: getShell().label === 'PowerShell', readOnlyChecks, cwd }, where?.work);
      // Q-1: a chain no single rule covers is still allowed when every part is (saved per-part grants, look-only list).
      // WHY here and not in decidePermission: each part's look-only file checks are async and depend on where the part
      // runs (a `cd` earlier in the chain moves the shell), so the host computes them part by part.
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
      // Only explicit admin rules supply this flag, never the Full Auto baseline.
      return tool === 'Bash' && subject !== undefined && hasAdminApproval(rememberedRules, subject, mode)
        ? { ...decision, passwordlessAdminAllowed: true,
          ...(hasAdminApproval(rememberedRules, subject, 'ask') ? { passwordlessAdminExact: true } : {}) } : decision;
    };
  }

  /** Resolve BOTH the clamped context window AND the capability profile for a
   *  binding, together (create/resume/swap all need the pair). The context is the
   *  engine's real loaded window clamped to a known model's trained
   *  ceiling (Task 5's registry clamp); the profile is resolved from the binding's
   *  provider type + model id + that clamped context. An unknown provider type
   *  falls back to 'openrouter' — the cloud-safe default (full posture). */
  private async resolveContextAndProfile(binding: ModelBinding, mode?: ContextMode): Promise<{ contextLength: number | null; profile: CapabilityProfile; pricing: ModelPricing | null; free: boolean; slotsUnknown: boolean; contextMode?: ContextMode }> {
    // Fix pass 2: ONE call gets both the context window and the
    // engine's real slot count — see the contextAndSlotsFor constructor
    // param's comment for why this replaces two separately-injected closures
    // that used to share one /props reading through a variable at the
    // ipc-handlers.ts wiring site. There is nothing left to order: this is
    // the single await that produces both values for this binding.
    const { contextLength: raw, totalSlots, onThisComputer, maxOutputTokens, contextMode } = await this.contextAndSlotsFor(binding, mode);
    const discoveredSlots = totalSlots ?? undefined;
    const type = (await this.providerTypeFor(binding)) ?? 'openrouter';     // unknown → cloud-safe default
    // The registry ceiling (effectiveContextForModel) is a LOCAL-model concern: it
    // caps a small GGUF loaded at a too-large -c to its real trained window. But
    // matchKnownModel keys ONLY on the model-id regex, so a HOSTED model whose id
    // happens to match a local family (e.g. OpenRouter `qwen/qwen3.5-9b` matching
    // the local Qwen entry) would be wrongly clamped, capping a cloud window that
    // may be far larger. So resolve the provider type FIRST and only clamp locals;
    // cloud/hosted bindings pass their real window through unchanged.
    const contextLength = type === 'local-engine' ? effectiveContextForModel(raw, binding.modelId) : raw;
    // null (no source could answer — the closure's convention, matching
    // contextAndSlotsFor/providerTypeFor above) becomes undefined on the
    // DiscoveredModel, which is visionFor()'s OWN "not discovered" sentinel —
    // it then falls through to the registry/provider-type default exactly as
    // it did before this closure existed.
    const discoveredVision = (await this.visionSupportFor(binding)) ?? undefined;
    const profile = resolveProfile({
      providerType: type, modelId: binding.modelId, contextLength, supportsVision: discoveredVision, maxOutputTokens,
      // Threads the engine's real slot reading into the known-model overlay's
      // concurrency clamp (capability-profile.ts's localSlotCap). undefined
      // for every non-local-engine binding — the ipc-handlers wiring never
      // queries the engine for those.
      totalSlots: discoveredSlots,
      onThisComputer,
    });
    // Task 11: the price this binding runs at, and whether it costs
    // anything at all. Resolved here so create/resume/swap all get it from the
    // one place that already resolves the binding's other catalog facts.
    const pricing = await this.pricingFor(binding);
    // Two ways to be free, and they must not be confused with "no published
    // price": the model runs on this machine (local-engine), or its published
    // rate card is all zeroes (an OpenRouter ':free' variant — see
    // pricing.ts's isFreePricing for why a zero rate is not a $0.00 bill).
    // `type` is post-fallback, so a provider we could not identify counts as
    // metered — we never claim free without knowing it.
    const free = type === 'local-engine' || isFreePricing(pricing);
    // `slotsUnknown`: a local model whose engine reading answered nothing —
    // the model was not loaded when asked (engine-manager's status-first
    // read never loads one). LiveEntry.refreshSlotsAfterTurn's WHY.
    const slotsUnknown = type === 'local-engine' && totalSlots == null;
    return { contextLength, profile, pricing, free, slotsUnknown, contextMode };
  }

  /** LiveEntry.refreshSlotsAfterTurn's action: re-read the engine now that a
   *  turn has run (and so loaded the model), and if EITHER the helper cap or the
   *  real context window it yields differs from what the session started with,
   *  re-apply through the same-binding refresh path setBinding already supports.
   *  Nothing else about the session moves; a still-unknown reading leaves
   *  the flag set for the next turn. Never throws — a failed status read
   *  must not end a turn's delivery pass.
   *
   *  Fix (2026-09-16): the guard asked about the helper cap ALONE and returned
   *  before applying `r.contextLength`. At session start the model is usually not
   *  resident, so the window came from the model-less `/props` branch — the
   *  configured `-c`, which the server may have clamped down for VRAM. This
   *  refresh is the one chance to replace that guess with the engine's real
   *  `n_ctx`, and it was skipped whenever the cap happened to match, leaving the
   *  context gauge's DENOMINATOR wrong for the whole session — always
   *  optimistically, so the window looked roomier than it was. */
  private async refreshLocalSlots(sessionId: string, entry: LiveEntry): Promise<void> {
    try {
      const binding = entry.session.binding;
      const r = await this.resolveContextAndProfile(binding, this.contextModeFor.get(sessionId));
      if (this.live.get(sessionId) !== entry) return;   // destroyed while we asked
      // A picker swap landed while we were asking (host setBinding has no
      // in-flight gate): the reading is for the OLD model and setBinding
      // already set the flag for the new one — applying it here would put
      // the session back on the model the user just left (review, 2026-09-16).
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

  /** Tool + permission + prompt wiring shared by create() and resume(). Both v1
   *  presets (Assistant, Coder) are personality profiles, not capability tiers
   *  (spec decisions 8/9): EVERY native session carries the full CORE_TOOLS
   *  suite — presets differ only in prompt body (preset.body) and permission
   *  posture (preset.presetRules + the seeded starting mode). The resolved
   *  `profile` is accepted here so Task 6 can add a prompt variant without another
   *  signature change; this task doesn't use it yet (the session itself carries it
   *  via opts.profile). */
  private async prepareSkillCatalog(cwd: string): Promise<SkillCatalog> {
    // WHY: the runtime supplies off-thread discovery. Keep an injected catalog
    // usable by embedders/tests without importing Electron or spawning workers.
    return timeSessionSetup('native-skills', async () => typeof this.skillCatalog === 'function' ? this.skillCatalog(cwd)
      : this.skillCatalog ?? createSkillCatalog(undefined, cwd));
  }

  private toolWiring(sessionId: string, cwd: string, preset: ResolvedPreset, profile: CapabilityProfile, gitSnapshot: string, triggers: TriggerIndex, projectInstructionFiles: readonly ProjectInstructionFile[], skillCatalog: SkillCatalog): Pick<HarnessSessionOpts, 'tools' | 'decide' | 'askUser' | 'systemPrompt' | 'promptParts' | 'toolServices' | 'skillCatalog' | 'triggers' | 'internalReadRoots' | 'specialistRoster' | 'shells' | 'runningCalls' | 'adminPasswordEnv' | 'adminPasswordService'> {
    return {
      // G-1: this session's background-command registry, host-owned.
      shells: this.shells.registryFor(sessionId, cwd),
      // admin-password design §2.3/§11 task 5: the ONE process-wide
      // RunningCalls instance — always present, cheap bookkeeping even when
      // AskpassServer never attaches (nothing will ever be verified against
      // an empty registry either way).
      runningCalls: this.runningCalls,
      // Spread so a session created before attachAdminPassword() ran gets
      // ctx.adminPasswordEnv genuinely ABSENT (not `undefined`-valued) —
      // same convention as `shells` above.
      ...(this.adminPasswordEnvValue ? { adminPasswordEnv: this.adminPasswordEnvValue } : {}),
      ...(this.adminPasswordService ? { adminPasswordService: this.adminPasswordService } : {}),
      tools: deviceTools(),
      // Task 4 — this project folder's roster, read live off the
      // catalog's in-memory state at every roster()/list()/resolve() call
      // (catalog.ts's own contract), never a snapshot frozen here. Callers
      // (create()/resume()) must have already awaited
      // this.specialistCatalog.ensureFresh(cwd) before reaching toolWiring —
      // roster()'s own contract says it must not be called before that has
      // resolved at least once for this cwd.
      specialistRoster: this.specialistCatalog.roster(cwd),
      // Project rules + nested project instructions, indexed ONCE per session
      // (M3 item 3), by the host: filesystem state scoped to the session's cwd.
      // Callers await buildTriggerIndex beside the git line (async since B8,
      // 2026-09-24 — the walk used to freeze every window) and pass it in.
      triggers,
      // Task 10: the ONE root a ROOT session is allowed to Read
      // without an external_directory ask — this PROJECT's
      // sessions/<slug>/specialist-reports/ subdirectory, the exact place
      // writeSessionArtifact spills an oversized specialist report to (Fix,
      // Important 5, final review: narrowed from the WHOLE sessions/<slug>/
      // directory, which also held every OTHER conversation's transcript
      // .jsonl and the delegation ledger sidecars — this project's own
      // harness storage that has nothing to do with a spilled report — see
      // SPECIALIST_REPORT_SPILL_SUBDIR's own comment). Not exclusive to this
      // one session (every session sharing this cwd writes into the same
      // slug's spill subdirectory, same as before) — it is scoped to "this
      // project's own specialist-report spill storage", not to secrets or
      // anything outside it. Only create()/resume() call toolWiring;
      // createChild (specialist children) builds its opts by hand and never
      // does, so a child never inherits this.
      ...(this.nativeHome ? { internalReadRoots: [path.join(this.nativeHome.root, 'sessions', nativeStoreSlug(cwd), SPECIALIST_REPORT_SPILL_SUBDIR)] } : {}),
      // Skill is NOT in CORE_TOOLS — it is attached per session by
      // buildAiTools when the profile can afford its catalog. Threading the
      // catalog (rather than letting the session scan on its own) means the host
      // and the session agree on one source, and a test can inject a fake.
      // Prepared for this cwd: another project's workflows must not leak in.
      skillCatalog,
      decide: this.buildDecide(sessionId, cwd, preset.presetRules),
      // Stamp the CURRENT mode on every ask (read at call time, not wiring
      // time — a mid-session mode flip must show on the next ask). The
      // renderer's full-auto safety-stop footer keys on it.
      askUser: (req) => this.broker.ask({ ...req, permissionMode: this.modeFor.get(sessionId) ?? 'ask', chainsHonoured: getShell().label !== 'PowerShell' }),
      // Thread injected runtime services (WebSearch's SearchService, Task 6's
      // specialists collaborators) into the HarnessSession opts. `specialists`
      // is ALWAYS present (unlike `search`, which depends on an optional
      // constructor arg) — syncTaskTool's own profile.canDelegate /
      // isSpecialistChild gate is what actually decides whether the Task tool
      // is ever attached to see it, so there is no "host built without
      // specialist support" case to leave unset the way `toolServices` itself
      // conditionally omits `search`.
      toolServices: {
        ...(this.toolServices ?? {}),
        specialists: {
          reserve: (parentId: string, reserveOpts: { writer: boolean }) => this.reserveSpecialist(parentId, reserveOpts),
          release: (token: SpecialistReservation) => this.releaseReservation(token),
          trySpendSpawnBudget: (parentId: string) => this.trySpendSpecialistSpawnBudget(parentId),
          spawn: (parentId: string, spawnOpts: Parameters<NativeSessionHost['spawnSpecialist']>[1]) =>
            this.spawnSpecialist(parentId, spawnOpts),
          // Task 4 — background execution.
          spawnBackground: (parentId: string, spawnOpts: Parameters<NativeSessionHost['spawnSpecialistBackground']>[1]) =>
            this.spawnSpecialistBackground(parentId, spawnOpts),
          // Task 6 — the task_id management surface: steer/interrupt/resume.
          // 2026-09-09 — replaces the per-turn status block: the model asks
          // once (Task list: true) instead of being reminded every turn.
          listStatus: (parentId: string) => {
            const e = this.live.get(parentId);
            if (!e) return null;
            const specialists = this.delegations.buildSpecialistStatus(parentId, e.cwd);
            // Background commands too (Destin, 2026-09-09): one list for
            // everything the model may be waiting on, same line shape as
            // BashOutput's own listing so the two never disagree.
            // WHY restored too (card #220): same list as BashOutput's — commands from before a restart included.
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
        // Task 14 fix pass: `designated` is real (backed by NativeHome) whenever
        // this host was constructed with one — the same condition `this.ledger`
        // already depends on. `catalog` now threads through the `modelCatalog`
        // closure ipc-handlers.ts wires into `toolServices` at construction
        // (same precedent as the context/slots and vision-support closures it
        // builds the same way, a few params up from here). When no closure was
        // supplied — a test host, or any construction that skips it — this
        // still falls back to a `null` catalog, the same SAFE "not loaded"
        // default as before: task.ts and ModelSearch both treat a null catalog
        // as "cannot confirm this id", never a guess. Tier resolution
        // (budget/frontier/parent) never touches the catalog at all, so it
        // worked fully even before this fix pass.
        ...(this.delegatedModels
          ? { models: { designated: this.delegatedModels, catalog: this.toolServices?.modelCatalog ?? (async () => null) } }
          : {}),
      },
      // The git line is PRECOMPUTED: `gitSnapshot` came from gitSnapshotAsync,
      // awaited by the caller off the main thread (2026-09-16 C3). Until then
      // assembleSystemPromptParts shelled out to git twice, synchronously (two
      // 3 s timeouts, ~6 s worst case) — accepted as "once per session create
      // or resume", but the specialist path spawns a helper mid-turn with the
      // same call, so every helper froze the whole app for it. Passing the
      // string keeps the prompt byte-stable and this function synchronous.
      // profile.promptVariant selects the capability-steering overlay (local-small only in v1).
      // hasTools mirrors buildAiTools()'s gate: a tool-less profile (supportsTools === false)
      // gets NO tools attached, so the prompt must also drop the tool-guidance line + overlay.
      // instructionBudgetTokens reuses the profile's injection budget rather than
      // adding a fifth tunable: the root AGENTS.md/CLAUDE.md is the same KIND of
      // content as the nested instruction files and rules that budget already
      // sizes, so a second ladder would only be a second thing to drift.
      // NOTE this is fixed for the session's life — the system prompt is never
      // reassembled, not even by setBinding's mid-session model swap (that is what
      // keeps the KV-cache prefix stable). Sizing therefore follows the model the
      // session STARTED on. Deliberate; revisit only if prompt reassembly ever is.
      // Assembled as PARTS and joined here, not assembled twice: the session-context
      // panel shows these parts, and a second call would re-shell git (two 3s
      // timeouts) and could land on a different date or branch than the prompt the
      // model actually got. presetName is label-only and reaches no model.
      ...(() => {
        const promptParts = assembleSystemPromptParts({ presetBody: preset.body, cwd, appVersion: this.appVersion, promptVariant: profile.promptVariant, hasTools: profile.supportsTools, instructionBudgetTokens: profile.injectionBudgetTokens, supportsParallelToolCalls: profile.supportsParallelToolCalls, audience: 'user', presetName: preset.manifest.name, gitSnapshot, projectInstructionFiles });
        return { promptParts, systemPrompt: promptParts.map((p) => p.text).join('\n\n') };
      })(),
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
        entry.compactionGeneration = this.restoredCompactionGeneration.get(entry.session) ?? entry.compactionGeneration;
      },
      ready: () => {
        try {
          // Card #342: the size choice rides on every copy of the record, so this re-publish
          // compares like with like and sends nothing new when only the tools settled.
          const context = { ...this.buildSessionContext(entry), contextSize: this.contextSizeInfo(sessionId, entry), effort: this.effortInfo(sessionId, entry) };
          if (JSON.stringify(context) !== JSON.stringify(entry.sessionContext)) {
            entry.sessionContext = context; this.emit('session-context', { sessionId, context });
          }
        } catch (error) { log('WARN', 'NativeSessionHost', 'could not describe finalized tools', { sessionId, errorType: error instanceof Error ? error.name : 'unknown' }); }
        this.kickReadyQueue(sessionId, entry);
        if (this.deliveries.hasWaiting(sessionId)) this.deliveries.kickIdle(sessionId);
      },
    });
  }

  /** Record ONE remembered "Always allow" under `sessionId`'s in-memory bucket
   *  (synchronously, deduping on the full sameRule identity) and fire-and-forget
   *  persist it to disk. Shared by two callers:
   *   - wire()'s 'remember-rule' listener, for a ROOT session's own grant
   *     (`rule.specialist` absent — HarnessSession has no concept of being a
   *     child, it just emits {tool, pattern?, action}).
   *   - createChild's childAskRouter wiring, for a routed CHILD ask's
   *     "Always allow" — `rule.specialist` is the child's agentType, and
   *     `sessionId`/`cwd` are deliberately the PARENT's: a specialist child is
   *     never wire()'d (see createChild's own "NOT wire()" comment), so
   *     nothing would ever persist a child's grant if the router didn't call
   *     this directly. buildDecide's scope filter is what then keeps that
   *     grant from leaking to the root session or a different specialist type
   *     — this method only WRITES the rule, it doesn't decide who can see it.
   *
   *  Dedup compares the sameRule QUINT (tool, pattern, action, match,
   *  specialist) — the same identity the store, the revoke matcher, and the
   *  UI's key use. A narrower compare would silently merge a specialist-keyed
   *  grant into an existing root grant (or vice versa), or collapse two grants
   *  that differ only in `match`, discarding one. */
  private rememberRule(sessionId: string, cwd: string, rule: PermissionRule): void {
    // (1) Record in-memory SYNCHRONOUSLY first — this is what makes the
    // Always-allow stick for the rest of the session regardless of whether the
    // disk write below succeeds or wins the race with the next tool call.
    const mem = this.rememberedFor.get(sessionId) ?? [];
    if (!mem.some((r) => sameRule(r, rule))) {
      mem.push(rule);
      this.rememberedFor.set(sessionId, mem);
    }
    // (2) Then persist the cross-session record. Fire-and-forget: a failed
    // persist must not break the turn, and (1) already covers this session.
    void this.permissionStore.remember(cwd, rule).catch((err) => {
      log('ERROR', 'NativeSessionHost', 'remember-rule persist failed', { sessionId, error: String(err) });
    });
  }

  // WHY tickets, not an early-send queue: a refused submission stays a draft;
  // closing an opening chat must invalidate work before any awaited stage can wire it.
  private starts = new SessionStartRegistry<SessionToolsStartup>(tools => {
    if (tools.isAttached) tools.cancel(); else void tools.dispose();
  });
  private beginStartup(sessionId: string): SessionStartTicket<SessionToolsStartup> {
    const tools = new SessionToolsStartup({
      acquire: retry => timeSessionSetup('native-mcp', async () => retry ? this.mcpManager?.acquire(sessionId, { retryFailed: true }) : this.mcpManager?.acquire(sessionId)),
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

  /** The private continuation store, but ONLY when an identity resolver came
   *  with it: without one nothing could ever be restored, so publishing would
   *  write checkpoints no resume can read. Absent → today's exact behaviour. */
  private continuationStore(): AcceptedHistoryStore | undefined {
    return this.continuation.continuationIdentityFor ? this.continuation.acceptedHistory : undefined;
  }

  /** One line, one fixed reason code, no content — continuation never explains
   *  itself with a raw error, and a failed checkpoint is not a user-visible
   *  failure (the conversation and its transcript are untouched). */
  private logContinuation(sessionId: string, reason: string, phase: 'publish' | 'restore' = 'publish'): void {
    // WHY: publish failures and restore fallbacks shared one line, so an ordinary
    // rebuild on reopen (no sidecar yet, another device, a changed model) read in the
    // log as a failed checkpoint WRITE. The phase says which half spoke.
    log('INFO', 'NativeSessionHost',
      phase === 'publish' ? 'accepted-history checkpoint not published' : 'accepted-history checkpoint not restored',
      { sessionId, reason, phase });
  }

  /** The portable checkpoint is the compact-summary line itself. Return the RAW
   * append result to the harness; only the chain's copy swallows rejections. */
  private commitCompaction(sessionId: string, session: HarnessSession,
    proposal: Parameters<NonNullable<HarnessSessionOpts['commitCompaction']>>[0]): Promise<EventOf<'compact-summary'>> {
    const entry = this.live.get(sessionId);
    if (!entry || entry.session !== session || entry.committing) return Promise.reject(new Error('stale-compaction'));
    const generation = entry.compactionGeneration;
    const identityFor = this.continuation.continuationIdentityFor;
    let identity: string | undefined;
    try { identity = identityFor?.(session.binding); } catch { return Promise.reject(new Error('identity-unavailable')); }
    let done!: () => void;
    const settled = new Promise<void>(resolve => { done = resolve; });
    const pending = { uuid: proposal.event.uuid, started: false, settled, done };
    entry.committing = pending;
    const operation = entry.appendChain.then(async () => {
      const flushed = await this.store.flushReferences(sessionId, proposal.eventUuids);
      if (!flushed.ok) throw new Error(flushed.reason);
      const byUuid = new Map(flushed.references.map(ref => [ref.eventUuid, ref]));
      const resumeFrom = byUuid.get(proposal.resumeFromEventUuid);
      const coveredThrough = byUuid.get(proposal.coveredThroughEventUuid);
      // WHY: bind the cut and summary to the exact on-disk source prefix. A
      // shifted valid-looking pointer must not silently retire extra turns.
      const sourceEvents = await this.store.readEventsAsync(sessionId, entry.cwd);
      // Validate the exact live generation at the LAST point before append.
      // After append starts it wins: a late Stop must not strand a durable record.
      let currentIdentity: string | undefined;
      try { currentIdentity = identityFor?.(session.binding); } catch { throw new Error('identity-unavailable'); }
      if (!resumeFrom || !coveredThrough || this.live.get(sessionId) !== entry
          || entry.session !== session || entry.compactionGeneration !== generation
          || session.acceptedHistory().revision !== proposal.sourceRevision || currentIdentity !== identity) {
        throw new Error('stale-compaction');
      }
      const record = { v: 1 as const, generation: generation + 1,
        sourceRevision: proposal.sourceRevision, resumeFrom, coveredThrough };
      // WHY no cast now (M5): `data` is typed as compact-summary's payload, so a
      // mistyped compactionRecord field is a compile error instead of a silent cast.
      const event: EventOf<'compact-summary'> = {
        ...proposal.event,
        data: { ...proposal.event.data, compactionRecord: {
          ...record, sourceDigest: compactionSourceDigest(sourceEvents, String(proposal.event.data.summary ?? ''), record),
        } },
      };
      // Advance only for a candidate that actually reaches the append point.
      // A later candidate under this live entry gets a distinct generation.
      entry.compactionGeneration = generation + 1;
      pending.started = true;
      await this.store.append(entry.cwd, event);
      return event;
    });
    // A failed append must reach the harness unchanged, but never poison future
    // events. On success, wire()/wireChildLive() completes the gate at emission.
    entry.appendChain = operation.then(() => {}, err => {
      if (entry.committing === pending) entry.committing = undefined;
      // WHY: same latch as every other failed append (handoff) — but only when
      // the write itself started. A stale candidate rejected before appending
      // left the transcript complete, so it must not block a handoff.
      if (pending.started) markPersistFailed(entry);
      done();
      log('ERROR', 'NativeSessionHost', 'compaction append failed', { sessionId, error: String(err) });
    });
    return operation;
  }

  private compactionMarkerForwarded(entry: LiveEntry, event: TranscriptEvent): boolean {
    const pending = entry.committing;
    if (!pending || pending.uuid !== event.uuid || event.type !== 'compact-summary') return false;
    entry.committing = undefined;
    pending.done();
    return true;
  }

  /**
   * Publish one immutable accepted-history proposal (cache Stage 4).
   *
   * Three steps, in this order, and the order is the whole design:
   *  1. SNAPSHOT SYNCHRONOUSLY at the mutation boundary — the proposal must
   *     describe the history as it is HERE, never as a later turn leaves it.
   *  2. FENCE SYNCHRONOUSLY — invalidate() bumps its in-memory revision before
   *     its own first await, so any publication still in flight (or parked
   *     inside flushReferences) loses immediately. Deferring this into the
   *     append chain would queue a /clear BEHIND the very publication it is
   *     meant to cancel, and the stale one would win.
   *  3. PUBLISH ON THE APPEND CHAIN — the referenced events must be on disk
   *     before they are cited, and publication must never overtake an append.
   *
   * Never rejects and never throws into a turn: every failure is one log line
   * with a fixed reason code, and the checkpoint simply stays ineligible.
   */
  private publishAcceptedHistory(sessionId: string, entry: LiveEntry, reason: string): void {
    const store = this.continuationStore();
    if (!store) return;
    const snapshot: AcceptedHistorySnapshot = entry.session.acceptedHistory();
    const fence = store.invalidate(sessionId, reason);
    const transcriptPath = this.store.transcriptPath(sessionId, entry.cwd);
    entry.appendChain = entry.appendChain.then(async () => {
      try {
        const revision = await fence;
        const references = await this.store.flushReferences(sessionId, snapshot.eventUuids);
        if (!references.ok) { this.logContinuation(sessionId, references.reason); return; }
        const published = await store.publish({
          sessionId, transcriptPath, binding: snapshot.binding, assemblyDigest: snapshot.assemblyDigest,
          revision, references: references.references, messages: snapshot.messages,
          ...(snapshot.transformation ? { transformation: snapshot.transformation } : {}),
        });
        if (!published.ok) this.logContinuation(sessionId, published.reason);
      } catch {
        // A store that REJECTS is one more failure mode, not an exception the
        // append chain (or the turn that scheduled this) may ever see.
        this.logContinuation(sessionId, 'publish-failed');
      }
    });
  }

  /**
   * Seed a resumed session's model history — the durable private checkpoint
   * when one is eligible for this exact transcript, identity and assembled
   * prompt, otherwise the ordinary rebuild.
   *
   * Called AFTER the session object exists (its assemblyDigest is what the
   * checkpoint was published against) and instead of the bare seedHistory the
   * two resume paths used to do. A signed-out ChatGPT makes
   * continuationIdentityFor throw, which is just another fallback. The ONE
   * throw is a transcript that exists but cannot be read (see below).
   */
  private async seedResumedHistory(sessionId: string, cwd: string, session: HarnessSession, current: () => boolean = () => true): Promise<void> {
    const check = () => { if (!current()) throw new Error('This conversation was closed before startup finished.'); };
    check();
    const store = this.continuationStore();
    // Off the main thread (2026-09-16 C2 review): this ran on every Resume
    // click and read the whole transcript synchronously. (restore() below
    // reads it once more to verify the checkpoint's digest — also async since
    // 2026-09-24, blocking-calls B8.)
    let persisted: TranscriptEvent[];
    try {
      persisted = await this.store.readEventsAsync(sessionId, cwd);
    } catch (err) {
      // WHY fail (2026-09-27): [] here resumed with NO model memory, silently, and the next turn
      // republished that as the checkpoint. Both resume paths release what they acquired on a throw.
      log('ERROR', 'NativeSessionHost', 'resume could not read the transcript', { sessionId, error: String(err) });
      throw new Error(TRANSCRIPT_UNREADABLE_MESSAGE);
    }
    check();
    // WHY: the portable record also needs pre-reopen event references even when
    // there is no private continuation sidecar to restore or publish.
    this.store.hydrateReferences(sessionId, persisted);
    // WHY the closure: the pixel gate is the SESSION's provider limits, and the
    // reader is the one place every resume path agrees on what is too big.
    // WHY preloaded (2026-12-21, card #378): the rebuild below is synchronous; reading every picture of the chat inside it
    // froze the engine. preloadImages reads them first without blocking, and answers exactly like readImageFromDisk.
    const readImage = await preloadImages(rebuildImagePaths(persisted), session.profileSnapshot.imageLimits, () => !current());
    check();
    // WHY (thinking rule 7): plain-text thinking is rebuilt from the saved chat; the session says
    // whether this route and setting allow it (signed thinking comes back only from the private sidecar).
    const thinking = session.thinkingRebuildMode();
    const portable = restorePortableHistory(persisted, readImage,
      reason => this.logContinuation(sessionId, `portable-${reason}`, 'restore'), thinking);
    if (portable) this.restoredCompactionGeneration.set(session, portable.generation);
    if (store) {
      let identity: string | undefined;
      try { identity = this.continuation.continuationIdentityFor!(session.binding); }
      catch { this.logContinuation(sessionId, 'identity-unavailable', 'restore'); }
      if (identity !== undefined) {
        const restored = await store.restore({
          sessionId, transcriptPath: this.store.transcriptPath(sessionId, cwd),
          binding: identity, assemblyDigest: session.assemblyDigest(),
          // WHY: the checkpoint re-reads ORIGINAL picture files; an over-limit one
          // must fail the restore (image-oversized) so the gated rebuild above wins.
          imageLimits: session.profileSnapshot.imageLimits,
        });
        check();
        // WHY (2026-10-20): a checkpoint published while a tool call was left
        // unanswered (a throw mid-call) restored that dangling call verbatim on
        // every resume, and the provider refused every request after it — the
        // rebuild below repairs pairing, this path never did. Fall back to it.
        if (restored.ok && hasUnpairedToolCalls(restored.messages)) {
          this.logContinuation(sessionId, 'unpaired-tool-call', 'restore');
        } else if (restored.ok) {
          // WHY: old summary sidecars may cite a retired identical message.
          // Their exact provider history may be used, but a portable cut needs
          // a matching, validated public record and event-backed suffix.
          const summaryMatches = restored.transformation?.kind !== 'summary' ||
            restored.transformation.summaryEventUuid === portable?.eventUuids[0];
          const active = new Set(portable?.eventUuids ?? []);
          if (portable) for (const event of persisted) if (active.has(event.uuid)) {
            for (const delta of validatedDeltaReferences(event) ?? []) active.add(delta.eventUuid);
          }
          const messageOrigins = restored.transformation?.kind === 'summary'
            ? restored.messageOrigins.map(origin => summaryMatches && origin?.every(uuid => active.has(uuid)) ? origin : null)
            : restored.messageOrigins;
          session.seedHistory(restored.messages, {
            eventUuids: restored.eventUuids, revision: restored.revision,
            transformation: restored.transformation, continuationBinding: identity,
            messageOrigins, restoreMode: 'exact',
          });
          return;
        }
        if (!restored.ok) this.logContinuation(sessionId, restored.reason, 'restore');
      }
    }
    // WHY: public checkpoints rebuild from a persisted cut, not an exact accepted
    // prefix; capture metadata must not disable emergency fitting after restore.
    if (portable) {
      session.seedHistory(portable.messages, {
        restoreMode: 'reconstructed', eventUuids: portable.eventUuids, messageOrigins: portable.origins,
        transformation: { kind: 'summary', summaryEventUuid: portable.eventUuids[0] },
      });
      return;
    }
    // Ordinary reconstruction: seed persisted UUIDs after the last
    // clear so cross-device, legacy and fallback histories become durable again
    // at their next publication.
    const rebuilt = rebuildHistoryWithOrigins(persisted, readImage, thinking);
    session.seedHistory(rebuilt.messages, { restoreMode: 'reconstructed',
      eventUuids: persistedUuidsAfterLastClear(persisted), messageOrigins: rebuilt.origins });
  }

  /** Queue one event onto the chat's append chain and publish at a turn boundary. SessionStore
   *  appends are not reentrant-safe, so each is awaited through this one chain. False = a
   *  compaction marker the commit already wrote. */
  private persistEvent(sessionId: string, cwd: string, entry: LiveEntry, event: TranscriptEvent, failure: string): boolean {
    // Already appended inside commitCompaction's guarded operation.
    if (this.compactionMarkerForwarded(entry, event)) return false;
    entry.appendChain = entry.appendChain
      .then(() => this.store.append(cwd, event))
      .catch((err) => {
        markPersistFailed(entry);
        log('ERROR', 'NativeSessionHost', failure, { sessionId, type: event.type, error: String(err) });
      });
    // These boundaries flush store parts. Queue after append so publication sees the durable tail;
    // exact capture itself rejects incomplete model history.
    if (CONTINUATION_BOUNDARY.has(event.type)) this.publishAcceptedHistory(sessionId, entry, 'turn-boundary');
    return true;
  }

  /** Subscribe a freshly-built HarnessSession: forward its events to the
   *  renderer immediately, and enqueue each on the session's append chain. */
  private wire(sessionId: string, cwd: string, session: HarnessSession, toolStartup: SessionToolsStartup, projectInstructionFiles: readonly ProjectInstructionFile[] = []): LiveEntry {
    const entry: LiveEntry = { session, cwd, appendChain: Promise.resolve(), compactionGeneration: this.restoredCompactionGeneration.get(session) ?? 0, queue: [], inFlight: false, toolStartup, projectInstructionFiles };
    this.live.set(sessionId, entry);
    // Card #148: the driver calls this at its own safe gaps (after a completed response / tool batch) so a
    // finished helper's or background command's report reaches the assistant mid-turn instead of after it.
    session.setDeliveryBoundary(async () => {
      if (this.live.get(sessionId) !== entry || entry.holdDeliveries || entry.quiescing) return;
      await this.deliveries.drainDeliveries(sessionId, entry, 'boundary');
    });
    this.retainModel(sessionId, session.binding.modelId); // ref-count this model
    // Persist "Always allow" decisions for THIS session's project. The session
    // emits 'remember-rule' {tool, pattern?, action} — a plain EventEmitter
    // event, NOT a transcript event (the frozen transcript surface is untouched)
    // — whenever the user picks Always-allow. The host owns the cwd → project
    // slug scoping via PermissionStore. Fire-and-forget: a failed persist must
    // not break the turn (the rule is a convenience, re-asked next time).
    session.on('remember-rule', (rule: PermissionRule) => this.rememberRule(sessionId, cwd, rule));
    session.on('transcript-event', (event: TranscriptEvent) => {
      // Card #148: witness genuine report injections (synchronous with the injection itself).
      if (event.type === 'user-message' && event.data.injected) entry.noticeReceipts = (entry.noticeReceipts ?? 0) + 1;
      if (event.type === 'user-message' && event.data.injected === 'specialist-report') {
        const meta = event.data.injectedMeta;
        if (meta && 'childId' in meta) (entry.injectedReports ??= new Set()).add(reportKey(meta.childId, meta.parentToolCallId, meta.runNumber));
      }
      // (1) Forward NOW — not gated on disk, with live-only correlation (never mutate the source).
      this.emit('transcript-event', withLiveCompactionOperation(event, entry.compactionOperation));
      this.persistEvent(sessionId, cwd, entry, event, 'append failed');
    });
    // What this session was given (contract R23: EVERY chat carries the line, so
    // this is emitted for a session that started with everything intact too).
    // AFTER the listeners above and BEFORE the held-message drain, so the line is
    // on screen before the first turn's output starts arriving.
    //
    // Never fatal: this describes the already-captured instructions and tool
    // set; a missing explanation must not stop a chat from opening.
    try {
      // Card #342: the chat's size choice rides on the same record, so every screen
      // (the phone too) draws the Context popup from it.
      entry.sessionContext = { ...this.buildSessionContext(entry), contextSize: this.contextSizeInfo(sessionId, entry), effort: this.effortInfo(sessionId, entry) };
      this.emit('session-context', { sessionId, context: entry.sessionContext });
      // The picker's thinking row needs the model's facts, which load without blocking the open.
      void this.refreshEffort(sessionId, entry);
    } catch (err) {
      log('ERROR', 'NativeSessionHost', 'could not describe the session context', { sessionId, error: String(err) });
    }

    return entry;
  }

  // The fitters END their output with the bracketed sentence explaining what they
  // did ("3 of 12 sections above are shown as heading + first line(s)…"). Reading
  // it back is deliberate: the alternative is a second description of the cut,
  // written here, that can disagree with the one the model was actually given.
  // Null when nothing was cut, so an untruncated file carries no note at all.

  /** What this session was given, for the line above the conversation and the
   *  "What the assistant was given" panel.
   *
   *  Built ONCE per session from its prompt's captured inventory, at wire() —
   *  root sessions only; children have no context-panel record.
   *
   *  NO FILE BODIES. The only text here is the system prompt, which is already
   *  assembled and in memory; every file the panel can show is fetched by
   *  sessionContextText() when its row is opened. See the backend design doc for
   *  the measurement behind that (47 skills = 619 KB).
   *
   *  WHY the summary is not "trimmed to fit": what was ACTUALLY left out at
   *  session start is the instruction file, dropped add-ons, and — the big one on
   *  a small model — the skill catalog itself, which the model is simply never
   *  told about. A skill being too long to fit is a thing that has not happened
   *  yet, so it is reported on the skill's own row and never in this summary. */
  private buildSessionContext(entry: LiveEntry): SessionContext {
    const session = entry.session;
    const inv = session.contextInventory();
    const files = entry.projectInstructionFiles ?? [];
    return {
      modelLabel: session.binding.modelId,
      contextWindowTokens: session.contextWindowTokens,
      summary: null,
      systemPrompt: inv.systemPrompt,
      // The project-instructions part is filtered out: it has its own tab, and
      // showing it under System too would say the same thing twice.
      systemPromptSections: inv.promptParts.filter((p) => p.id !== 'project'),
      projectInstructions: files.length
        ? { path: files[files.length - 1].path, truncated: files[files.length - 1].truncated, note: files[files.length - 1].note ?? null }
        : null,
      projectInstructionFiles: files.map(f => ({ path: f.path, truncated: f.truncated, note: f.note ?? null, ...(f.notUsed ? { notUsed: f.notUsed } : {}) })),
      skills: inv.skills.map((s) => ({ id: s.id, label: skillLabel(s.id), description: s.description, ...(s.scope ? { scope: s.scope } : {}) })),
      skillsOffered: inv.skillsOffered,
      tools: inv.toolNames,
      droppedMcpServers: inv.droppedMcpServers,
    };
  }

  /** Re-push the session-context record after a model swap, with the NEW
   *  model's name and window.
   *
   *  WHY (roadmap: the context chip kept the OLD model's window after a swap or
   *  resume): the record was pushed once at wire(), and the chip read its window
   *  off the last finished turn — so swapping a 1M model for a small local one
   *  left "97% remaining" on screen until a turn completed on the new model,
   *  and the panel's "Context window" row and small-window warning never
   *  updated at all. The renderer now reads the window from this record first.
   *
   *  Only the model and window are patched: everything else in the record
   *  describes what the session was given AT START (the instruction file's fit
   *  is fixed then — setBinding does not re-apply it), so rebuilding it here
   *  would describe a trim that never happened. */
  private republishWindow(sessionId: string, entry: LiveEntry): void {
    const prev = entry.sessionContext;
    if (!prev) return;
    const next: SessionContext = { ...prev, modelLabel: entry.session.binding.modelId, contextWindowTokens: entry.session.contextWindowTokens, contextSize: this.contextSizeInfo(sessionId, entry), effort: this.effortInfo(sessionId, entry) };
    if (next.modelLabel === prev.modelLabel && next.contextWindowTokens === prev.contextWindowTokens
      && JSON.stringify(next.contextSize) === JSON.stringify(prev.contextSize)
      && JSON.stringify(next.effort) === JSON.stringify(prev.effort)) return;
    entry.sessionContext = next;
    this.emit('session-context', { sessionId, context: next });
  }

  /** One file's text for the panel, fetched when the user opens its row.
   *
   *  Runs the SAME fitter the real path runs, with the SAME budget this session
   *  was sized with, so what the panel shows is what the model would receive —
   *  never a second implementation's idea of it. */
  sessionContextText(sessionId: string, kind: 'project' | 'skill', id?: string): SessionContextText | { error: string } {
    const entry = this.live.get(sessionId);
    if (!entry) return { error: 'not-live' };
    const budget = entry.session.profileSnapshot.injectionBudgetTokens;
    if (kind === 'project') {
      const files = entry.projectInstructionFiles ?? [];
      // WHY: id is only a selector into the captured inventory, never a path read.
      const found = id ? files.find(f => f.path === id) : files[files.length - 1];
      if (!found) return { error: 'not-found' };
      return { path: found.path, text: found.text, full: found.full, truncated: found.truncated };
    }
    if (!id) return { error: 'not-found' };
    try {
      const loaded = entry.session.loadSkillBody(id);
      const fitted = fitInjection(loaded.text, budget, loaded.file);
      return { path: loaded.file, text: fitted.text, full: loaded.text, truncated: fitted.truncated };
    } catch {
      // A skill that vanished or became unreadable since the session opened. The
      // panel says the text could not be read rather than inventing a cause.
      return { error: 'unreadable' };
    }
  }

  /** Fresh session: write the header, build + wire a live HarnessSession. */
  async create(opts: CreateNativeSessionOpts): Promise<void> {
    const start = this.beginStartup(opts.sessionId);
    try { await this.createInner(opts, start); }
    finally { this.finishStartup(start); }
  }

  private async createInner(opts: CreateNativeSessionOpts, start: SessionStartTicket<SessionToolsStartup>): Promise<void> {
    // Same single-writer guard as resume() — create() also ends in wire(), so an
    // id that is somehow still live would gain a second appending listener here
    // too. Cheap and idempotent; closes the class at BOTH wire() entry points
    // rather than only the one we know a caller reached.
    if (this.live.has(opts.sessionId)) {
      log('WARN', 'NativeSessionHost', 'create found a live session under the same id — destroying the orphan first', { sessionId: opts.sessionId });
      await this.destroy(opts.sessionId, { preserveStartup: true });
    }
    this.assertStartup(start);
    start.value.connect();
    const preset = resolvePreset(opts.presetId);
    const stepGuard = this.readStepGuard();
    const harness = stepGuard === null
      ? preset.manifest
      : { ...preset.manifest, limits: { ...preset.manifest.limits, maxSteps: stepGuard } };
    const { contextLength, profile, pricing, free, slotsUnknown, contextMode } = await timeSessionSetup('native-profile', () => this.resolveContextAndProfile(opts.binding));
    this.assertStartup(start);
    // Card #342: a new chat starts at the default for new chats and keeps it from now on.
    this.rememberContextMode(opts.sessionId, contextMode, null);
    await this.store.create({
      v: 1,
      sessionId: opts.sessionId,
      harnessId: preset.manifest.id,
      binding: opts.binding,
      cwd: opts.cwd,
      createdAt: Date.now(),
      ...(stepGuard === null ? {} : { stepGuard }),
    });
    this.assertStartup(start);
    // The preset seeds the STARTING mode; an explicit setPermissionMode always
    // wins — modeFor is never overwritten here (plan decision 3).
    this.seedMode(opts.sessionId, preset.defaultMode);
    // Task 4 — read this project folder's specialist catalog BEFORE
    // toolWiring() ever calls this.specialistCatalog.roster(cwd) below: that
    // call reads live in-memory state, and roster()'s own contract says it
    // must not be called before ensureFresh() has resolved at least once for
    // this cwd. Awaited here so no session ever ships the model an empty
    // roster on its very first turn.
    await timeSessionSetup('native-specialists', () => this.specialistCatalog.ensureFresh(opts.cwd));
    this.assertStartup(start);
    // The <env> git line, read off the main thread before anything is built
    // (2026-09-16 C3). Never throws (a non-repo answers a fixed string).
    const [gitSnapshot, triggers, projectInstructionFiles, skillCatalog] = await Promise.all([gitSnapshotAsync(opts.cwd), buildTriggerIndex(opts.cwd), timeSessionSetup('native-instructions', () => prepareProjectInstructions(opts.cwd, profile.injectionBudgetTokens)), this.prepareSkillCatalog(opts.cwd)]);
    this.assertStartup(start);
    // Tools may still connect while history/UI open; no turn is admitted before attachment.
    const mcpServers = start.value.lease?.servers;
    let session: HarnessSession;
    try {
      // WHY the controller owns both current and future leases: failed construction
      // must release its own connection generation without waiting for a handshake.
      session = new HarnessSession(
        { sessionId: opts.sessionId, cwd: opts.cwd, harness, binding: opts.binding, contextLength, profile, pricing, free,
          reasoning: this.reasoningWiring(opts.sessionId),
          assertReady: () => { if (!start.value.isReady) throw new Error('This conversation is not ready to send yet.'); },
          commitCompaction: proposal => this.commitCompaction(opts.sessionId, session, proposal),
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
    this.presetIdFor.set(opts.sessionId, preset.manifest.id);
    const entry = this.wire(opts.sessionId, opts.cwd, session, start.value, projectInstructionFiles);
    this.activateTools(opts.sessionId, entry, start.value, mcpServers);
    if (start.value.hasOutcome) await start.value.pending;
    this.assertStartup(start);
    if (slotsUnknown) this.live.get(opts.sessionId)!.refreshSlotsAfterTurn = true;
  }

  // Helpers live in Delegations; these are what the Task tool and the app's channels call.
  steerSpecialist(parentId: string, childId: string, text: string, from: 'user' | 'assistant' = 'assistant'): SpecialistManageOutcome { return this.delegations.steerSpecialist(parentId, childId, text, from); }
  steerFromUser(parentId: string, childId: string, text: string): ReturnType<Delegations['steerFromUser']> { return this.delegations.steerFromUser(parentId, childId, text); }
  interruptSpecialist(parentId: string, childId: string): SpecialistManageOutcome { return this.delegations.interruptSpecialist(parentId, childId); }
  interruptFromUser(parentId: string, childId: string): ReturnType<Delegations['interruptFromUser']> { return this.delegations.interruptFromUser(parentId, childId); }
  resumeSpecialist(parentId: string, opts: Parameters<Delegations['resumeSpecialist']>[1]): Promise<SpecialistResumeOutcome> { return this.delegations.resumeSpecialist(parentId, opts); }
  spawnSpecialist(parentId: string, opts: SpecialistSpawnOpts): Promise<{ childId: string; report: string }> { return this.delegations.spawnSpecialist(parentId, opts); }
  spawnSpecialistBackground(parentId: string, opts: SpecialistSpawnOpts): ReturnType<Delegations['spawnSpecialistBackground']> { return this.delegations.spawnSpecialistBackground(parentId, opts); }
  specialistRunsFor(sessionId: string): SpecialistRunView[] { return this.delegations.specialistRunsFor(sessionId); }

  /** Mint a SPECIALIST CHILD of a live session (plan 1a, spec §1/§5).
   *
   *  A specialist is an ordinary HarnessSession, not a new kind of object: same
   *  driver, same transcript events, its own JSONL. What makes it a child is
   *  (a) the header's parentage fields, (b) a COLD start — its system prompt is
   *  the specialist definition plus the <env> block for its work directory, and
   *  nothing at all from the parent conversation, and (c) a capability surface
   *  that can only ever be narrower than the parent's.
   *
   *  `prompt` and `parentToolCallId` are accepted here but deliberately not
   *  consumed yet: this call mints the child IDLE. Task 7's runSpecialist()
   *  delivers the prompt as the child's first user turn and stamps display
   *  copies of its events with parentToolCallId. They sit in the signature now
   *  so the Task tool, which is written against this contract, has one
   *  call site rather than two.
   *
   *  Returns the child's id; throws (never returns a half-built child) when the
   *  parent isn't live or the work directory escapes the parent's. */
  async createChild(parentId: string, opts: {
    specialist: SpecialistDefinition;
    prompt: string;
    workDir: string;
    parentToolCallId: string;
    // Task 14: the RESOLVED binding tools/task.ts already ran through
    // resolveDelegatedBinding, when a tier or specific model id was
    // requested. Absent (the pre-Task-14 default) means no override was
    // requested — falls back to the parent's own binding below, unchanged.
    binding?: ModelBinding;
  }): Promise<{ childId: string; title: string }> {
    const parent = this.live.get(parentId);
    // A child with no live parent has nobody to report to and nobody to tear it
    // down — refuse loudly rather than orphan a session.
    if (!parent) throw new Error(`Cannot start a specialist: parent session ${parentId} is not live.`);
    if (!this.entryReady(parent)) throw new Error('The parent conversation has not finished starting.');

    // Containment: the child may work in the parent's directory or a
    // subdirectory of it, never outside. Canonicalized through the SAME helper
    // the tool-layer guards use (forward slashes, `..` resolved, case-folded on
    // win32) so this check and checkPathGuard agree on what a path is; a raw
    // path.sep/startsWith comparison would disagree with the guards on Windows
    // and on any input containing `..`.
    const workDir = resolveP(opts.workDir, parent.cwd);
    if (!isUnderRoot(canonicalize(workDir, parent.cwd), canonicalize(parent.cwd, parent.cwd))) {
      throw new Error(`A specialist's work directory must be inside the parent session's directory (${parent.cwd}); got ${opts.workDir}.`);
    }

    const childId = randomUUID();
    // The child inherits the parent's preset (permission posture + manifest).
    // Its MODEL, since Task 14, is opts.binding when tools/task.ts resolved an
    // override (a designated tier, or a validated specific id) — falling back
    // to the parent's own binding exactly as every pre-Task-14 child did.
    const preset = resolvePreset(this.presetIdFor.get(parentId));
    const binding = opts.binding ?? parent.session.binding;
    // Card #342: a helper runs at its parent chat's size.
    const { contextLength, profile, pricing, free } = await this.resolveContextAndProfile(binding, this.contextModeFor.get(parentId));

    // Task 8 (1a naming easter egg): drawn HERE, before the session is built,
    // rather than after as plan 1a originally had it — plan 1b's Task 8
    // (child asks route to the parent) needs `title` already in hand to wire
    // childAskRouter below, since the routed ask's card labels the specialist
    // by this same title. Purely in-memory (takenNamesOf), so moving it earlier
    // costs nothing and changes no observable behavior of the draw itself.
    let takenNames = this.takenNamesOf.get(parentId);
    if (!takenNames) { takenNames = new Set(); this.takenNamesOf.set(parentId, takenNames); }
    const { name, title } = assignSpecialistName(opts.specialist.id, takenNames);
    takenNames.add(name);

    // Build the session BEFORE writing the header: everything inside
    // buildSpecialistSession is fallible synchronous work, and a throw after
    // the header write would leave a session file on disk for a child that
    // never existed. The git line (C3) and trigger walk (B8) are awaited first.
    const [gitSnapshot, triggers, projectInstructionFiles] = await Promise.all([gitSnapshotAsync(workDir), buildTriggerIndex(workDir), prepareProjectInstructions(workDir, profile.injectionBudgetTokens)]);
    const session = this.buildSpecialistSession(
      parentId, childId, workDir, title, opts.specialist, binding, contextLength, profile, pricing, free, opts.parentToolCallId, preset, parent, gitSnapshot, triggers, projectInstructionFiles,
    );

    // `title` was drawn earlier (before this session was built — see that
    // comment above) from the PARENT's taken-set (never global — see
    // takenNamesOf's own comment) and stamps into the header's existing
    // `title` field below. The transcript header/list machinery already reads
    // `title` for free (session-store.ts's list() title precedence), so this
    // needs no new plumbing beyond the header write below.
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

    // NOT wire(). wire() re-emits the session's own events on the host emitter,
    // where ipc-handlers mints a conversation record and feeds the title feeder —
    // a child would surface as a conversation the user never started. The child
    // gets the persistence half only; the display half (stamped COPIES of the
    // display-safe events per isSubagentDisplayEvent, emitted under the
    // PARENT's id) is Task 7.
    this.wireChildLive(parentId, childId, workDir, session, binding, opts.parentToolCallId);
    return { childId, title };
  }

  /** A finished helper rebuilt as a live child: same id and transcript, today's definition. Delegations checks consent first. */
  private async reopenChild(parent: LiveEntry, args: {
    parentId: string; childId: string; workDir: string; title: string; specialist: SpecialistDefinition;
    binding: ModelBinding; parentToolCallId: string; reservation: SpecialistReservation;
  }): Promise<void> {
    const { parentId, childId, workDir, title, specialist, binding, parentToolCallId, reservation } = args;
    const preset = resolvePreset(this.presetIdFor.get(parentId));
    // Card #342: a helper runs at its parent chat's size.
    const { contextLength, profile, pricing, free } = await this.resolveContextAndProfile(binding, this.contextModeFor.get(parentId));

    const [gitSnapshot, triggers, projectInstructionFiles] = await Promise.all([gitSnapshotAsync(workDir), buildTriggerIndex(workDir), prepareProjectInstructions(workDir, profile.injectionBudgetTokens)]);
    const session = this.buildSpecialistSession(
      parentId, childId, workDir, title, specialist, binding, contextLength, profile, pricing, free, parentToolCallId, preset, parent, gitSnapshot, triggers, projectInstructionFiles,
    );
    // Cold state rebuilt from the child's OWN transcript — seedHistory resets
    // readRegistry + todos too (the same reset-on-resume contract root
    // sessions get in resume() above); readImageFromDisk re-reads any
    // persisted attachment paths so images survive the resume.
    await this.seedResumedHistory(childId, workDir, session);
    this.bindReservation(reservation, childId);
    this.wireChildLive(parentId, childId, workDir, session, binding, parentToolCallId);
  }

  /** Shared cold-start HarnessSession construction for a specialist child —
   *  used by createChild (a BRAND NEW child, Task 5) and resumeSpecialist (an
   *  EXISTING child rebuilt from its own JSONL, Task 6). Everything specific
   *  to "new vs resumed" (title draw + header WRITE vs. header READ + history
   *  rebuild, ledger recordStart vs. ledger status flip) stays in the two
   *  callers; this is only the tool/permission/prompt wiring both share,
   *  pulled out so the two paths cannot silently drift apart on allowlists,
   *  permission posture, or ask routing — the exact bug class a hand-copied
   *  second construction site would eventually reintroduce. */
  private buildSpecialistSession(
    parentId: string, childId: string, workDir: string, title: string, specialist: SpecialistDefinition,
    binding: ModelBinding, contextLength: number | null, profile: CapabilityProfile,
    // A specialist can run on a DIFFERENT model from its parent, so it carries
    // its own price — that is the whole reason a free local parent can still
    // ring up real money through a metered specialist.
    pricing: ModelPricing | null, free: boolean,
    parentToolCallId: string, preset: ResolvedPreset, parent: LiveEntry,
    // The child's <env> git line and trigger index, awaited by the caller off the main thread (C3, B8).
    gitSnapshot: string, triggers: TriggerIndex, projectInstructionFiles: readonly ProjectInstructionFile[],
  ): HarnessSession {
    // WHY: the spawn-time Bash capability already advertises these helpers;
    // hand the SAME derived list to tool exposure and the permission cap so a
    // child can manage only its own background runs without editing the definition.
    const effectiveAllowedTools = specialist.allowedTools.includes('Bash')
      ? [...new Set([...specialist.allowedTools, 'BashOutput', 'KillShell'])]
      : [...specialist.allowedTools];
    const allowed = new Set(effectiveAllowedTools);
    let session: HarnessSession;
    session = new HarnessSession(
      {
        sessionId: childId, cwd: workDir, binding, contextLength, profile, pricing, free,
        // A specialist doing real work keeps the CHAT's thinking level (Destin, 2026-12-18).
        reasoning: this.reasoningWiring(parentId),
        commitCompaction: proposal => this.commitCompaction(childId, session, proposal),
// WHY: specialist work is bounded by its narrow tool set, parent-managed
        // lifecycle controls, and the delegation spawn backstop—not an arbitrary
        // per-child action count, so root limits never flow into a child.
        harness: preset.manifest,
        // TOOLS: the spawn-time effective list, filtered from CORE_TOOLS.
        // Task stays absent by definition (depth 1); Bash companions are usable
        // only when Bash is in that definition, never through an unrelated grant.
        tools: deviceTools().filter((t) => allowed.has(t.name)),
        // G-1: children get their OWN registry; their runs die with the child
        // under 'conversation-closed' when destroyChildrenOf tears them down.
        shells: this.shells.registryFor(childId),
        // admin-password design §2.3/§11 task 5: same three fields
        // toolWiring() gives a root session — a specialist's OWN sudo call
        // (mid-command or up-front) needs the identical registration/env/
        // service, routed to the PARENT's card via resolveSpecialistChildFor
        // (populated just below, once childId is known).
        runningCalls: this.runningCalls,
        ...(this.adminPasswordEnvValue ? { adminPasswordEnv: this.adminPasswordEnvValue } : {}),
        ...(this.adminPasswordService ? { adminPasswordService: this.adminPasswordService } : {}),
        // COLD START: the specialist body replaces the preset body, and
        // the <env> block describes the CHILD's work directory. Nothing from the
        // parent's conversation crosses over — the brief in the first user turn
        // is the entire context the child gets.
        systemPrompt: assembleSystemPrompt({
          presetBody: specialist.systemPrompt, cwd: workDir, appVersion: this.appVersion, gitSnapshot, projectInstructionFiles,
          promptVariant: profile.promptVariant, hasTools: profile.supportsTools,
          instructionBudgetTokens: profile.injectionBudgetTokens,
          // audience 'parent': the shared doctrine's writing-for-the-user block is
          // for the person; a specialist's reader is the parent model, and its
          // report rules live in specialists/builtins.ts.
          supportsParallelToolCalls: profile.supportsParallelToolCalls, audience: 'parent',
        }),
        // Project rules / nested instructions for the CHILD's directory. Project
        // state, not conversation state, so it does not violate the cold start —
        // and a Worker that edits files under rules the parent would have obeyed
        // must obey them too.
        triggers,
        // SKILL SUPPRESSION (cold-start contract): an explicit EMPTY catalog, not
        // an omission. syncSkillTool falls back to createSkillCatalog() — the full
        // installed catalog — whenever opts.skillCatalog is undefined, and it
        // re-syncs on every turn, so leaving this out would silently hand every
        // child the user's whole skill library.
        skillCatalog: { list: () => [], load: (id: string) => { throw new SkillNotFound(id, []); } },
        // MCP SUPPRESSION: root create()/resume() start a tools controller;
        // a specialist child (new OR resumed) deliberately never does, and
        // passes no mcpServers — so no MCP tools attach, and there is no lease
        // for destroy() to release.
        // PERMISSIONS: the parent's full configured stack, capped by the
        // definition. Built against the PARENT's id AND the PARENT's cwd, never
        // workDir — buildDecide keys the session's live permission mode by id and
        // remembered "Always allow" rules by cwd, and those grants follow the
        // project, not a subtree of it. `specialistScope` is this
        // child's OWN agentType — see buildDecide's own comment for why a
        // specialist-keyed rule must be scoped to this exact value.
        decide: buildChildDecide({
          parentDecide: this.buildDecide(parentId, parent.cwd, preset.presetRules, { specialistScope: specialist.id }),
          charter: specialist.charter,
          allowedTools: effectiveAllowedTools,
          // envelopeGranted: true means the hire was PERMITTED, not that the user was necessarily
          // asked. Two ways that happens: (1) a Task-tool ask card (new spawn) or the original
          // spawn's ask card (resume) was answered — real consent; or (2) the active permission
          // mode allows Task outright with no pattern (auto-edit — see rulesForMode() in
          // permission-types.ts), so harness-session.ts resolves the hire straight to 'allow' and
          // no card is ever rendered. Path (2) has no explicit consent event; downstream
          // child-permissions.ts reads this flag to auto-allow the child's own tool calls either
          // way. Rewritten because this comment used to claim "the ask was the consent" as if
          // that were always true — it isn't on path (2).
          envelopeGranted: true,
        }),
        // ASKS: routed through the PARENT's broker under the
        // PARENT's sessionId — never the child's own (no window owns a raw
        // child id, so an ask emitted under it would never resolve; see
        // child-ask-router.ts). The child waits for the person's answer with
        // no time limit, exactly like the parent's own asks.
        //
        // `remember` (Task 11, closes a review finding): a routed ask's own
        // "Always allow" makes HarnessSession emit 'remember-rule' on ITSELF,
        // exactly like a root session — but a specialist child is deliberately
        // never wire()'d (see wireChildLive's own "NOT wire()" comment), so
        // that event has no listener and the decision silently vanished.
        // The router persists it directly instead, through the SAME
        // rememberRule() helper wire()'s listener uses, against the PARENT's
        // id/cwd (never the child's own — buildDecide only ever reads
        // rememberedFor by the id it was BUILT with, which is parentId here).
        askUser: childAskRouter({
          broker: this.broker, parentId, childId, agentType: specialist.id, title,
          // Task 6: carried through so a routed ask's `specialist` payload
          // lets the renderer nest the row under the right specialist card.
          parentToolCallId,
          permissionMode: () => this.modeFor.get(parentId) ?? 'ask',
          remember: (rule) => this.rememberRule(parentId, parent.cwd, rule),
        }),
        ...(this.toolServices ? { toolServices: this.toolServices } : {}),
        // BELT-AND-SUSPENDERS: syncTaskTool's SECOND, independent
        // gate against depth-2 delegation. allowedTools filtering above
        // already keeps 'Task' out of a child's tool set structurally (no
        // SpecialistDefinition lists it) — this flag means a bug in that
        // filtering alone still cannot let a specialist spawn its own
        // specialists.
        isSpecialistChild: true,
        // Ask first, websites: the helper starts with the sites its parent chat has
        // already approved, so it is not asked about them again.
        parentApprovedSites: () => this.live.get(parentId)?.session.approvedSites ?? new Set<string>(),
      },
      this.modelFactory,
    );
    // admin-password design §2.4/§11 task 5: registered here — the ONE place
    // a child's own routing identity (parentId/agentType/title/
    // parentToolCallId) is already all in scope, exactly what childAskRouter
    // above was just built from — so resolveSpecialistChildFor can never
    // drift from the SAME routing a permission ask already gets. Removed in
    // destroy() alongside childrenOf de-registration.
    this.specialistMetaByChildId.set(childId, { parentId, agentType: specialist.id, title, parentToolCallId });
    return session;
  }

  /** Shared live-map wiring for a specialist child (new or resumed, Task 6) —
   *  the persistence + display half of standing a child up, split out of
   *  createChild so resumeSpecialist can reuse it exactly rather than
   *  hand-copying the append/stamp listener a second time.
   *
   *  NOT wire(). wire() re-emits the session's own events on the host emitter,
   *  where ipc-handlers mints a conversation record and feeds the title feeder
   *  — a child would surface as a conversation the user never started. This
   *  gives the child the persistence half only; the display half is the
   *  stamped COPY of the display-safe events (isSubagentDisplayEvent),
   *  emitted under the PARENT's id, below. */
  private wireChildLive(
    parentId: string, childId: string, workDir: string, session: HarnessSession, binding: ModelBinding, parentToolCallId: string,
  ): void {
    const entry: LiveEntry = {
      session, cwd: workDir, appendChain: Promise.resolve(), compactionGeneration: this.restoredCompactionGeneration.get(session) ?? 0, queue: [], inFlight: false,
      parentSessionId: parentId,
      handoffParentEntry: this.live.get(parentId),
    };
    this.live.set(childId, entry);
    // Card #342 (review F4): the helper keeps its parent's size under its OWN id, in memory
    // only, so a later model change or slot refresh on it does not fall back to the default
    // and save that under the helper's id.
    const parentMode = this.contextModeFor.get(parentId);
    if (parentMode) this.contextModeFor.set(childId, parentMode);
    this.retainModel(childId, binding.modelId);
    let siblings = this.childrenOf.get(parentId);
    if (!siblings) { siblings = new Set(); this.childrenOf.set(parentId, siblings); }
    siblings.add(childId);
    session.on('transcript-event', (event: TranscriptEvent) => {
      // The child's own file gets every event, unstamped, whether or not it is shown below.
      if (!this.persistEvent(childId, workDir, entry, event, 'child append failed')) return;
      // (2) DISPLAY — a stamped COPY, for what the renderer's
      // subagent card consumes and NOTHING else (see isSubagentDisplayEvent /
      // SUBAGENT_DISPLAY_TYPES for what a stamped turn-complete would break,
      // and plan 1c's addition of text-bearing assistant-thinking).
      // The copy rides under the PARENT's session id, because that is the
      // session a window actually owns; `parentAgentToolUseId` threads it into
      // the parent's Task tool card and `agentId` identifies which child spoke.
      // The original is never mutated — the persisted event above and this copy
      // are two different objects on purpose.
      if (!isSubagentDisplayEvent(event)) return;
      this.emit('transcript-event', { ...stampSubagent(event, parentToolCallId, childId), sessionId: parentId });
    });
  }

  /** Rebuild a live session from its stored header + events. Returns false when
   *  no native session file exists for this id (caller should fall through).
   *  `bindingOverride` (Task 6 — resume-time model selector) wins over the
   *  persisted header binding when present. The stored header is NEVER
   *  rewritten (single-writer invariant, native-home.ts) — like the existing
   *  mid-session setBinding(), this override is in-memory only for the live
   *  session. It MUST be applied here, before returning, rather than via a
   *  post-resume setBinding: ipc-handlers.ts reads modelForSession() for the
   *  eager loadModel() the instant resume() resolves, and a later setBinding
   *  would race that read and load the header's (possibly wrong/absent) model
   *  first. */
  async resume(sessionId: string, cwd: string, bindingOverride?: ModelBinding): Promise<boolean> {
    const start = this.beginStartup(sessionId);
    try { return await this.resumeInner(sessionId, cwd, bindingOverride, start); }
    finally { this.finishStartup(start); }
  }

  private async resumeInner(sessionId: string, cwd: string, bindingOverride: ModelBinding | undefined, start: SessionStartTicket<SessionToolsStartup>): Promise<boolean> {
    // SINGLE-WRITER GUARD (2026-07-18): tear down any session already live under
    // this id BEFORE wiring a new one. Without this, resuming an id that is still
    // live leaves the old HarnessSession's transcript-event listener attached —
    // it closes over the OLD `entry`, so wire()'s `this.live.set` overwriting the
    // map entry does NOT stop it appending (see destroy()'s comment below). The
    // result was two writers on one JSONL, unordered against each other, breaking
    // the single-writer invariant at native-home.ts:5-7 that justifies the absence
    // of a file lock. Callers could orphan a session from several paths (takeover,
    // session-exit), so the guard lives HERE, at the one place a second writer can
    // actually be created, rather than in each caller.
    if (this.live.has(sessionId)) {
      log('WARN', 'NativeSessionHost', 'resume found a live session under the same id — destroying the orphan first', { sessionId });
      await this.destroy(sessionId, { preserveStartup: true });
    }
    this.assertStartup(start);
    const header = await this.store.readHeaderAsync(sessionId, cwd);
    this.assertStartup(start);
    if (!header) return false;
    // Task 6 — a specialist child can never come back through the ROOT resume
    // path: it would get the resolved PRESET's prompt (never its own
    // specialist systemPrompt), no isSpecialistChild flag (so its Task-tool
    // depth-1 gate would be gone), and — because syncTaskTool only withholds
    // the Task tool FROM a flagged specialist child — could re-acquire the
    // Task tool it was deliberately built without. resumeSpecialist (the
    // task_id management surface, below) is the only door back in for a
    // specialist header.
    if (header.sessionKind === 'specialist') return false;
    start.value.connect();
    // Read-side legacy mapping: a stored 'chat' header (or any unknown id)
    // resolves to Assistant. The stored header is NEVER rewritten (spec
    // decision 8) — the mapping lives only here + in presetIdFor.
    const preset = resolvePreset(header.harnessId);
    // MERGE RECONCILIATION (Plan C × M2): the capability profile must be resolved
    // for the binding we are ACTUALLY going to run, which is the resume-time
    // override when the user picked a model in the picker — not the one frozen in
    // the header. Profiling header.binding here would size the context window and
    // tool posture for the wrong model on every overridden resume.
    const binding = bindingOverride ?? header.binding;
    // Card #342: a reopened chat runs at its OWN saved size, whatever the default is now.
    // A chat from before sizes were saved has none: it takes today's default once and
    // keeps it (walkthrough choice "Chats started before this update…").
    // WHY wait: the size is saved in the background, so a chat closed and reopened at once could read
    // the file before its save landed and silently move to the default. Waited for here, not in
    // destroy(): a save stuck behind another process's lock must never use up the app's quit time.
    if (this.contextSizeWrites.size) await Promise.all([...this.contextSizeWrites]);
    // The same for the thinking level (review, 2026-12-20): a level picked just before closing must not be lost to a
    // reopen that reads the file before its save landed.
    if (this.effortWrites.size) await Promise.all([...this.effortWrites]);
    this.assertStartup(start);
    const savedMode = this.contextSizes?.get(sessionId) ?? null;
    const { contextLength, profile, pricing, free, slotsUnknown, contextMode } = await timeSessionSetup('native-profile', () => this.resolveContextAndProfile(binding, savedMode ?? undefined));
    this.rememberContextMode(sessionId, contextMode ?? savedMode ?? undefined, savedMode);
    this.assertStartup(start);
    // Seed the STARTING mode: the user's saved choice for this conversation,
    // else the preset default (an explicit setPermissionMode always wins).
    // WHY the saved choice: without it, "Ask first" on a Coder conversation
    // silently became Auto-edit again after every resume.
    this.seedMode(sessionId, this.modeStore?.get(sessionId) ?? preset.defaultMode);
    // Task 4 — same reasoning as create()'s own call: awaited BEFORE
    // toolWiring() reads this.specialistCatalog.roster(cwd) below, so a
    // resumed session's first turn never ships an empty roster either.
    await timeSessionSetup('native-specialists', () => this.specialistCatalog.ensureFresh(cwd));
    this.assertStartup(start);
    // The generation's controller owns both current and late MCP leases.
    // The <env> git line + trigger index, off the main thread, before the session is built (C3, B8).
    const [gitSnapshot, triggers, projectInstructionFiles, skillCatalog] = await Promise.all([gitSnapshotAsync(cwd), buildTriggerIndex(cwd), timeSessionSetup('native-instructions', () => prepareProjectInstructions(cwd, profile.injectionBudgetTokens)), this.prepareSkillCatalog(cwd)]);
    this.assertStartup(start);
    const mcpServers = start.value.lease?.servers;
    const harness = header.stepGuard === undefined
      ? preset.manifest
      : { ...preset.manifest, limits: { ...preset.manifest.limits, maxSteps: header.stepGuard } };
    let session: HarnessSession;
    try {
      // WHY: failed reconstruction releases this generation's current/late lease.
      // The first model turn remains gated until final tool attachment and reseeding.
      session = new HarnessSession(
        // `binding` (not header.binding) — same override reason as above.
        { sessionId, cwd, harness, binding, contextLength, profile, pricing, free,
          reasoning: this.reasoningWiring(sessionId),
          assertReady: () => { if (!start.value.isReady) throw new Error('This conversation is not ready to send yet.'); },
          commitCompaction: proposal => this.commitCompaction(sessionId, session, proposal),
          takeReadyBusyMessage: () => this.takeReadyBusyMessage(sessionId, session),
          ...(mcpServers ? { mcpServers } : {}),
          ...this.toolWiring(sessionId, cwd, preset, profile, gitSnapshot, triggers, projectInstructionFiles, skillCatalog) },
        this.modelFactory,
      );
      // Full history rebuild: rebuildHistory reconstructs the assistant
      // tool-call + tool-result pairs too (the old eventsToMessages dropped every
      // tool event, so a resumed tool turn lost its tool context). seedHistory
      // already clears readRegistry + todos (the reset-on-resume ruling) — those
      // are runtime state, never persisted. readImageFromDisk re-reads any
      // persisted attachment paths so images survive resume (#290 follow-up fix 2).
      await this.seedResumedHistory(sessionId, cwd, session, () => this.starts.isCurrent(start));
    } catch (err) {
      await start.value.dispose();
      throw err;
    }
    this.assertStartup(start);
    this.presetIdFor.set(sessionId, preset.manifest.id);
    const entry = this.wire(sessionId, cwd, session, start.value, projectInstructionFiles);
    // WHY: raised BEFORE activateTools/reconcile so no start-up kick (tools-ready, or a delivery flag left
    // over from an earlier open in this app run) can wake the model on a reopened chat. Reports wait for the
    // user's next message; a live arrival or that message lifts it (see LiveEntry.holdFromReopen).
    if (!entry.parentSessionId) { entry.holdDeliveries = true; entry.holdFromReopen = true; }
    this.activateTools(sessionId, entry, start.value, mcpServers, current => this.seedResumedHistory(sessionId, cwd, session, current));
    if (start.value.hasOutcome) await start.value.pending;
    this.assertStartup(start);
    if (slotsUnknown) this.live.get(sessionId)!.refreshSlotsAfterTurn = true;
    // Task 9 — AFTER wire(), not before: reconcileDelegations's own
    // queueDelivery() call needs this.live.get(sessionId) to already resolve
    // (it reads/sets `entry.inFlight` to kick an immediate delivery pass when
    // the parent comes up idle), and wire() above is what puts the entry
    // there. A ledger/reconcile failure must never fail resume() itself —
    // reconcileDelegations already guards every fallible step internally, so
    // it is not wrapped in a try/catch here on top of that.
    await this.deliveries.reconcile(sessionId, cwd);
    this.assertStartup(start);
    return true;
  }

  isNative(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  /** Is this id a native session AT ALL — live now, or persisted from any
   *  earlier run? isNative() only answers for LIVE sessions, which is the wrong
   *  question for the phantom-record gate: a past native session picked from the
   *  Resume Browser is not live, but must still never seed a CC store record. */
  isNativeSessionId(sessionId: string): boolean {
    return this.live.has(sessionId) || this.store.has(sessionId);
  }

  /** Send a user turn. SYNCHRONOUS and NEVER throws — the result says what
   *  happened to the CALL, not the turn: 'sent' means the turn was dispatched
   *  (not that it completed — a later provider/tool failure surfaces as a
   *  session-error transcript event, which the renderer already renders),
   *  'queued' means it was FIFO'd behind the in-flight turn (M1 send queue —
   *  a send during a live turn used to be silently dropped), 'failed' means it
   *  was refused outright (reason says why: unknown session, or the queue is
   *  already at SEND_QUEUE_LIMIT). HarnessSession.send() hard-throws on
   *  re-entrancy (a second send while a turn is in flight) — the host never
   *  calls it re-entrantly (inFlight gates that), so the only remaining throw
   *  surface is a provider-factory rejection, which runTurns catches. */
  send(sessionId: string, text: string, attachments: string[] = [], modelAttachments?: ModelAttachment[]): NativeSendResult {
    // WHY modelAttachments rides every path below (held, queued, dispatched):
    // it is what the model reads — a prepared copy of an over-limit picture —
    // and any path that dropped it would resend the original the provider refuses.
    const entry = this.live.get(sessionId);
    if (!entry) return { status: 'failed', reason: this.starts.has(sessionId) ? 'initializing' : 'not-live' };
    // WHY refuse before the FIFO/history: startup must never acknowledge an in-memory draft as sent.
    if (!this.entryReady(entry)) return { status: 'failed', reason: 'initializing' };
    // A takeover is winding this session down (quiesce): a message now would run
    // a whole turn here after the handoff began. 'not-live' because the session
    // is being stopped on this device; the renderer keeps the draft.
    if (entry.quiescing) return { status: 'failed', reason: 'not-live' };
    // WHY: a manual summary uses the same session as a turn but has no queue
    // drainer; reporting 'sent' or 'queued' here would lose that message.
    if (entry.compacting) return { status: 'failed', reason: 'compacting' };
    if (entry.inFlight) {
      if (entry.queue.length >= SEND_QUEUE_LIMIT) return { status: 'failed', reason: 'queue-full' };
      // Task 11: mint a stable id per queued entry so the renderer can target
      // this exact message later with removeQueued() (Cancel/Edit before send).
      const queueId = randomUUID();
      // WHY: both the host drainer and a future in-turn claimant must leave this
      // head untouched until the IPC acknowledgement has had a macrotask to flush.
      const queued = { id: queueId, text, attachments, ...(modelAttachments ? { modelAttachments } : {}), ready: false, at: Date.now() };
      entry.queue.push(queued);
      this.announceQueue(sessionId); // every screen shows it, not only the one that sent it (R5-4a)
      setImmediate(() => {
        queued.ready = true;
        // The turn may have settled while this head was unready. Readiness is
        // itself a progress signal, not something the next send must discover.
        if (this.live.get(sessionId) === entry) this.kickReadyQueue(sessionId, entry);
      });
      return { status: 'queued', queueId };
    }
    // WHY the deferred start (startTurns): inFlight is set synchronously, so queueing is unchanged;
    // an interrupt inside the one-tick gap no-ops and the turn still starts, as if stopped before sending.
    this.startTurns(sessionId, entry, { text, attachments, modelAttachments });
    return { status: 'sent' };
  }

  /** Try again / Keep going on an ENDED turn (2026-10-21): the model runs again on
   *  the history as it stands, with no new message. Refused (false) unless the
   *  session is live, ready and idle — a press while a turn runs is a no-op, never
   *  a queued second run. Goes through runTurns like any send, so queued messages
   *  and notices still drain after it. */
  continueTurn(sessionId: string): boolean {
    const entry = this.live.get(sessionId);
    if (!entry || !this.entryReady(entry) || entry.inFlight || entry.quiescing || entry.compacting) return false;
    this.startTurns(sessionId, entry, () => entry.session.continueTurn());
    return true;
  }

  /** The live session's picture limits, for the send handler's preparation step.
   *  A session still starting gets the conservative default. */
  imageLimitsFor(sessionId: string): ImageLimits {
    return this.live.get(sessionId)?.session.imageLimits ?? IMAGE_LIMITS_DEFAULT;
  }

  /** Cancel/edit a queued-but-not-yet-sent message. Sync findIndex +
   *  splice — the check-and-remove is atomic against the single-threaded drain
   *  loop, which only ever consumes the FRONT of `queue` via shift() (see
   *  runTurns): once splice() has run here, that entry can never be shifted
   *  out and sent, no matter how send()/runTurns interleave around it. Never
   *  throws; returns false (not true+error) for every "can't do that" case —
   *  the session isn't live, the id was never queued, or the drain already
   *  shift()'d it out (a real race the caller must handle, not a bug) — so the
   *  renderer's Cancel/Edit affordance can render a single "too late" toast
   *  without needing to distinguish the reason. */
  removeQueued(sessionId: string, queueId: string): boolean {
    const entry = this.live.get(sessionId);
    if (!entry) return false;
    const idx = entry.queue.findIndex((q) => q.id === queueId);
    if (idx === -1) return false;
    entry.queue.splice(idx, 1);
    this.announceQueue(sessionId);
    return true;
  }

  /** "Send now" (Destin, 2026-09-28): Stop, then send THIS waiting message
   *  next, ahead of the others. WHY: ordinary mid-task messages wait for the
   *  current batch; this is for not waiting at all. Move + stop are sync, so
   *  the drain after the stop finds it first. Contract as removeQueued. */
  sendQueuedNow(sessionId: string, queueId: string): boolean {
    const entry = this.live.get(sessionId);
    if (!entry) return false;
    const idx = entry.queue.findIndex((q) => q.id === queueId);
    if (idx === -1) return false;
    const [item] = entry.queue.splice(idx, 1);
    item.ready = true; // its IPC ack flushed long before a button could be pressed
    entry.queue.unshift(item);
    this.announceQueue(sessionId); // "send now" moves it to the front
    this.interrupt(sessionId);
    return true;
  }

  /** WHY: only the live root driver may remove an acknowledged FIFO head.
   * No awaits between checking generation/readiness/quiesce and the shift. */
  private takeReadyBusyMessage(sessionId: string, session: HarnessSession):
    { id: string; text: string; attachments: string[]; modelAttachments?: ModelAttachment[]; restore: () => void } | undefined {
    const entry = this.live.get(sessionId);
    if (!entry || !this.entryReady(entry) || entry.session !== session || entry.parentSessionId || !entry.inFlight ||
        entry.quiescing || entry.compacting || entry.queue[0]?.ready === false) return;
    const item = entry.queue.shift();
    if (!item) return;
    this.announceQueue(sessionId);
    return { ...item, restore: () => {
      if (this.live.get(sessionId) === entry && !entry.quiescing) { entry.queue.unshift(item); this.announceQueue(sessionId); }
      else log('ERROR', 'NativeSessionHost', 'claimed message could not be restored after delivery failure', { sessionId, queueId: item.id });
    } };
  }

  /** Claim an idle slot for a head whose acknowledgement fence just opened.
   *  Never bypass an unready FIFO head; runTurns does the actual shift. */
  private kickReadyQueue(sessionId: string, entry: LiveEntry): void {
    if (!this.entryReady(entry) || entry.inFlight || entry.quiescing || entry.compacting || !entry.queue[0] || entry.queue[0].ready === false) return;
    this.startTurns(sessionId, entry, IDLE_PASS);
  }

  /** The only way a turn starts. `running` is what quiesce() and teardown await.
   *  Deferred one macrotask so the IPC reply reaches the renderer before the turn's first transcript event,
   *  or the confirm can beat the ack and duplicate the bubble. */
  private startTurns(sessionId: string, entry: LiveEntry, first: SendUnit | (() => Promise<void>)): void {
    entry.inFlight = true;
    entry.running = new Promise<void>((resolve) => {
      setImmediate(() => { void this.runTurns(sessionId, entry, first).then(resolve, resolve); });
    });
  }

  // Run turns serially. A settled send, the notice tail and a queued head's
  // readiness transition are drain triggers. An ask pauses the current turn;
  // no other send runs until it settles (the driver rejects re-entrancy).
  /** `first` is a plain string for an ordinary send, or a THUNK when the turn
   *  starts some other way — today only /skill-name, whose opener is
   *  `session.runSkill` (same turn machinery, different transcript event).
   *  Queued follow-ups are always plain sends, so queue semantics are unchanged. */
  private async runTurns(sessionId: string, entry: LiveEntry, first: SendUnit | (() => Promise<void>)): Promise<void> {
    // WHY: even a failed ledger claim or a replaced generation must release
    // this pass's slot; the finally covers every exit.
    try {
      if (!this.entryReady(entry)) return;
      // WHY: refresh the root's roster once per pass, not per queued turn.
      // Children use their fixed spawn roster; refreshing each child's cwd
      // would grow the catalog cache without a consumer.
      if (!entry.parentSessionId) await this.specialistCatalog.ensureFresh(entry.cwd);
      let next: SendUnit | (() => Promise<void>) | undefined = first;
      // WHY: notices may await the model after the last queued shift. Alternate
      // delivery and FIFO dispatch until BOTH lanes are quiet at the same boundary.
      for (;;) {
        while (next !== undefined) {
          if (this.live.get(sessionId) !== entry || !this.entryReady(entry)) return;
          // A user-started turn lifts the post-Stop hold so the model reads
          // parked reports as context, not as a new turn of their own.
          if (next !== IDLE_PASS && (entry.holdDeliveries || this.deliveries.hasWaiting(sessionId))) {
            // Card #148: a report that finished while earlier human messages were queued is supplied BEFORE
            // the next human dispatch (history-only), not after every queued message has run.
            const held = entry.holdDeliveries;
            entry.holdDeliveries = false;
            entry.holdFromReopen = false;
            await this.deliveries.drainDeliveries(sessionId, entry, held ? 'splice' : 'boundary');
            if (this.live.get(sessionId) !== entry || entry.quiescing) return;
            // Review F7: a report the splice could not hand over is no longer "held until you
            // continue" — re-push those cards (a delivered one was already pushed by its write).
            if (this.ledger) this.delegations.pushUndeliveredReports(sessionId, this.ledger.listFor(entry.cwd, sessionId));
          }
          try {
            if (typeof next === 'function') await next();
            else await entry.session.send(next.text, next.attachments, next.modelAttachments);
          } catch (err) {
            log('ERROR', 'NativeSessionHost', 'send failed', { sessionId, error: String(err) });
          }
          if (this.live.get(sessionId) !== entry) return;
          // A local model can answer its slot count only after a real turn.
          // Refresh inside the loop so sends accepted during the await are seen.
          if (entry.refreshSlotsAfterTurn && !entry.parentSessionId && typeof next !== 'function') {
            await this.refreshLocalSlots(sessionId, entry);
            if (this.live.get(sessionId) !== entry) return;
          }
          // The atomic shift owns the queue ID; an unready FIFO head blocks
          // dispatch, and its scheduled readiness transition restarts the pass.
          next = entry.quiescing || entry.queue[0]?.ready === false ? undefined : entry.queue.shift();
          if (next !== undefined) this.announceQueue(sessionId); // it is being sent now, no longer waiting (R5-4a)
        }
        // Stop pressed during this pass: leave reports parked, but never park
        // submitted user messages. A notice pass can receive sends while awaiting.
        const drainedVersion = entry.deliveryVersion;
        if (!entry.holdDeliveries && !entry.quiescing) await this.deliveries.drainDeliveries(sessionId, entry, 'turn');
        if (this.live.get(sessionId) !== entry || entry.quiescing) return;
        // WHY: a completion that arrived during the final await could not wake this still-in-flight owner.
        // Revisit only for NEW arrivals, never for an unchanged failed report (no busy-spin).
        if (!entry.holdDeliveries && entry.deliveryVersion !== drainedVersion) continue;
        next = entry.queue[0]?.ready === false ? undefined : entry.queue.shift();
        if (next === undefined) break;
        this.announceQueue(sessionId);
      }
    } finally {
      entry.inFlight = false;
    }
  }

  /** User-initiated /compact for a native session (M3 item 2). Returns a coded
   *  result rather than a bare boolean so the renderer can say WHY nothing
   *  happened — this path exists specifically to replace a silent no-op.
   *
   *  Refuses while a turn is in flight (including one still draining the M1
   *  queue): compaction rewrites `history`, and doing that underneath a running
   *  turn would corrupt the tool-call/result pairing the whole driver depends on.
   *  The session's own re-entrancy guard is the backstop, but refusing here means
   *  the user gets a real explanation instead of a thrown error. */
  async compact(sessionId: string, focus?: string, targetContextLength?: number): Promise<{ ok: true } | { ok: false; reason: string; detail?: string }> {
    const entry = this.live.get(sessionId);
    if (!entry) return { ok: false, reason: 'not-live' };
    if (!this.entryReady(entry)) return { ok: false, reason: 'error', detail: 'This conversation has not finished starting.' };
    // Being wound down for a takeover (quiesce): would append past the flush.
    // (Combined branch: checked before master's compaction guards, same as send.)
    if (entry.quiescing) return { ok: false, reason: 'not-live' };
    // WHY: a refused request owns no lifecycle. Publishing a fake start/end here cancels the real operation on other screens.
    if (entry.inFlight || entry.compacting || entry.queue.length > 0) return { ok: false, reason: 'turn-in-flight' };
    // WHY: claim the idle session synchronously, before compactNow awaits a
    // provider. A simultaneous send must receive a refusal, not a false 'sent'
    // acknowledgement for a turn the session's re-entrancy guard will drop.
    entry.compacting = true;
    // A summary appends to the transcript, so quiesce() must be able to wait for it like a turn.
    let settled!: () => void;
    entry.running = new Promise<void>((resolve) => { settled = resolve; });
    // One-core R5-4a: say a compaction began, so every screen draws the spinner (it used to be drawn only by the screen that typed /compact).
    // The success case ends with the harness's own compact-summary line, which every screen turns into the "Compacted" note; only a
    // compaction that ends WITHOUT one needs an explicit end.
    const operation = { id: randomUUID(), startedAt: Date.now() };
    entry.compactionOperation = operation;
    try {
      // Inside the try: a listener that throws must not leave the chat marked as summarizing.
      this.emit('compaction', { sessionId, phase: 'start', ...operation });
      const result = await entry.session.compactNow(focus, targetContextLength);
      // Failed candidates do not rewrite history or publish a checkpoint.
      if (result.ok) this.publishAcceptedHistory(sessionId, entry, 'compaction');
      else this.emit('compaction', { sessionId, id: operation.id, phase: 'end', outcome: result.reason === 'interrupted' ? 'cancelled' : 'failed' });
      return result;
    } catch (err) {
      this.emit('compaction', { sessionId, id: operation.id, phase: 'end', outcome: 'failed' });
      throw err;
    } finally {
      entry.compactionOperation = undefined;
      entry.compacting = false;
      settled();
      // WHY: a report queued while the summary held the idle slot has no
      // runTurns tail to wake it; give pending deliveries an idle pass now.
      if (this.live.get(sessionId) === entry &&
          this.deliveries.hasWaiting(sessionId)) {
        this.deliveries.kickIdle(sessionId);
      }
    }
  }

  /** User-initiated /clear for a native session (M3 item 2) — a context BARRIER,
   *  not a deletion. Same refusal discipline as compact(): a clear that landed
   *  mid-turn would drop the history the running turn is still appending to. */
  clear(sessionId: string): { ok: true } | { ok: false; reason: string; detail?: string } {
    const entry = this.live.get(sessionId);
    if (!entry) return { ok: false, reason: 'not-live' };
    if (!this.entryReady(entry)) return { ok: false, reason: 'error', detail: 'This conversation has not finished starting.' };
    // Being wound down for a takeover (quiesce): would append past the flush.
    // (Combined branch: checked before master's compaction guards, same as send.)
    if (entry.quiescing) return { ok: false, reason: 'not-live' };
    // WHY: /clear during an active summary cannot mutate history; never publish
    // a clear checkpoint for a refusal from the session's abort-controller guard.
    if (entry.inFlight || entry.compacting || entry.queue.length > 0) return { ok: false, reason: 'turn-in-flight' };
    const result = entry.session.clearHistory();
    if (result.ok) this.publishAcceptedHistory(sessionId, entry, 'clear');
    return result;
  }

  /** User-initiated /skill-name for a native session (M3 item 1).
   *
   *  The path that works on EVERY model: the Skill TOOL is withheld from small
   *  windows because its catalog would ride every turn, but one explicit
   *  invocation costs a single injection and is affordable anywhere.
   *
   *  Sends the skill's body as an ordinary turn, so it persists to the session
   *  JSONL through the normal `send` path — no new event type, and a resume
   *  replays it like any other message (Global Constraint 2).
   *
   *  Bounded by the profile's injection budget: a long SKILL.md on a small model
   *  would otherwise crowd out the conversation it is meant to act on. */
  async invokeSkill(sessionId: string, skill: string, args?: string): Promise<{ ok: true } | { ok: false; reason: string; detail?: string }> {
    const entry = this.live.get(sessionId);
    if (!entry) return { ok: false, reason: 'not-live' };
    if (!this.entryReady(entry)) return { ok: false, reason: 'error', detail: 'This conversation has not finished starting.' };
    // Being wound down for a takeover (quiesce): a turn now would run past the flush.
    if (entry.quiescing) return { ok: false, reason: 'not-live' };
    // Same refusal discipline as compact/clear: queueing this would land the
    // instructions after work that was started without them.
    // WHY: skill dispatch acknowledges before its deferred turn runs. A manual
    // summary owns the session in that interval; refuse instead of losing it.
    if (entry.inFlight || entry.compacting || entry.queue.length > 0) return { ok: false, reason: 'turn-in-flight' };

    let loaded;
    try {
      // Match the session's Skill tool: a slash invocation must see this
      // project's .claude/skills too, including on smaller models without Skill.
      const catalog = await this.prepareSkillCatalog(entry.cwd);
      // WHY: discovery yields; close can cancel readiness before its teardown drops the entry.
      if (this.live.get(sessionId) !== entry || entry.quiescing) return { ok: false, reason: 'not-live' };
      if (!this.entryReady(entry)) return { ok: false, reason: 'error', detail: 'This conversation has not finished starting.' };
      if (entry.inFlight || entry.compacting || entry.queue.length > 0) return { ok: false, reason: 'turn-in-flight' };
      loaded = catalog.load(skill);
    } catch (err: any) {
      // SkillNotFound is the ordinary case — the user typed a Claude Code command
      // or a skill they haven't installed — so it is a coded refusal, not an error.
      const reason = err?.name === 'SkillNotFound' ? 'not-a-skill'
        : err?.name === 'SkillUnreadable' ? 'unreadable'
        : err?.name === 'SkillAmbiguous' ? 'ambiguous'
        : 'error';
      return { ok: false, reason, detail: err?.message ?? String(err) };
    }

    // loaded.file so a cut skill names the file holding the rest — on a small model
    // this is the ONLY route into a skill (the Skill tool is not attached), so
    // without it a cut skill is lost rather than deferred.
    const fitted = fitInjection(loaded.body, entry.session.profileSnapshot.injectionBudgetTokens, loaded.file);
    // runSkill, NOT send: the model needs the instructions but the TIMELINE needs
    // to show what the user did. Sending the body through send() rendered a 26k
    // character SKILL.md as a chat bubble (Destin, 2026-07-28).
    // frameSkillInvocation owns the wording, which IS the mechanism here — see
    // its header. It also places the user's own args last.
    const body = frameSkillInvocation(loaded.id, fitted.text, args);

    this.startTurns(sessionId, entry, () => entry.session.runSkill({
      skillId: loaded.id,
      displayName: loaded.displayName,
      body,
      // NOT passed to runSkill: frameSkillInvocation already placed them last
      // inside `body`. Passing them here too would repeat the user's words.
      skillPath: loaded.file, cut: fitted.truncated, // a cut body must not count as loaded
    }));
    return { ok: true };
  }

  interrupt(sessionId: string): boolean {
    // Cascade to this session's FOREGROUND specialist children only (plan 1b,
    // external review 2026-08-12 — deliberate change from 1a's unconditional
    // cascade): a foreground child's turn is work the parent is BLOCKED on
    // (the Task tool awaits it), so Stop has to reach it or the parent keeps
    // waiting on a run the user just cancelled. A BACKGROUND child is not
    // blocking anything — the Task call already returned — so stopping the
    // parent's TURN must not fire a researcher that is still working;
    // background survives the Stop button (destroy()/quiesce() teardown below
    // still takes every child down, foreground or background). Foreground/
    // background is read synchronously off the ledger (interrupt() cannot do
    // disk I/O — see childrenOf's own comment above); no record for a child
    // (an untracked child, or a test host with no ledger injected) defaults
    // to cascading, matching every child's behavior before this change.
    //
    // Interrupt only — NOT destroy: this method is synchronous (destroy() is
    // async, and a floating destroy promise in the main process is exactly the
    // bug class `npm run lint` gates on), and Stop means "abort the work", not
    // "delete the session". The child is torn down with its parent (destroy /
    // quiesce below, both async) or by the Task tool's own finalizer.
    const parentCwd = this.live.get(sessionId)?.cwd;
    // Fix (review round 2, Finding 3): hoisted OUT of the loop below. This
    // used to call listFor() — a synchronous file read + JSON parse of the
    // WHOLE sidecar — once PER CHILD, so a parent with N children did N
    // redundant reads of the identical file on every Stop press. One read,
    // shared by every iteration below via a childId lookup.
    const records = this.ledger && parentCwd ? this.ledger.listFor(parentCwd, sessionId) : [];
    for (const childId of this.childrenOf.get(sessionId) ?? []) {
      const rec = records.find((r) => r.childId === childId);
      if (rec?.background) continue; // still working — the Stop button doesn't touch it
      this.interrupt(childId);
    }
    const entry = this.live.get(sessionId);
    // Cancel pending asks FIRST (resolve them 'canceled') so a loop paused on a
    // permission await unwinds cleanly before the stream is aborted underneath
    // it (spec pending-ask ruling). Also expires the renderer's approval cards.
    // ownOnly: a background helper's routed ask survives Stop, like the helper.
    this.broker.cancelSession(sessionId, { ownOnly: true });
    if (entry) entry.compactionGeneration++; // cancels a candidate BEFORE append starts
    entry?.session.interrupt();
    // Stop means quiet until the user speaks again (LiveEntry.holdDeliveries).
    // Root sessions only: a child's own deliveries go to its parent, not to it.
    if (entry && !entry.parentSessionId) {
      entry.holdDeliveries = true;
      entry.holdFromReopen = false; // a Stop hold is never lifted by a live arrival
      // B8: finished background helpers whose reports are now held back should
      // say so — nothing else would push their cards (no ledger write happens).
      this.delegations.pushUndeliveredReports(sessionId, records);
    }
    return !!entry;
  }

  /** Manual Retry from the stalled card. Unlike interrupt(), this does NOT
   *  cascade to specialist children and does NOT cancel pending asks: only the
   *  ONE parked step re-runs, and everything else about the turn is untouched.
   *  Returns false when nothing was parked (the stream resumed first). */
  retryStalledStep(sessionId: string): boolean {
    return this.live.get(sessionId)?.session.retryStalledStep() ?? false;
  }

  /** Takeover/teardown quiesce. STRONGER than interrupt() and ONLY for
   *  takeover/teardown — never the user-facing Stop button (that's interrupt()).
   *
   *  WHY stronger: interrupt() aborts only the CURRENT turn and lets the M1 FIFO
   *  queue keep draining (pinned by native-session-host.test.ts "interrupt aborts
   *  the current turn only"). For a takeover that is WRONG — a queued message
   *  would start a NEW turn AFTER the flush and append PAST it, corrupting the
   *  transcript the requester is about to pull. quiesce guarantees the opposite:
   *  after it resolves, NO further appends happen for this session until a new send.
   *
   *  Order is load-bearing:
   *   1. Clear the queue SYNCHRONOUSLY so no queued message can start a post-flush
   *      turn. The queue-remove surface (removeQueued) tracks no promises — a
   *      queued send returned 'queued' synchronously with nothing awaiting it — so
   *      dropping the array IS the whole cancel; there is nothing to resolve/refuse.
   *   2. Await one macrotask so a send() issued in the SAME tick as this quiesce
   *      has run its setImmediate dispatch (send() defers runTurns one macrotask —
   *      see send()). Interrupting before that dispatch would MISS the turn: the
   *      AbortController doesn't exist until runTurns actually starts it.
   *   3. cancelSession (resolve a paused permission ask 'canceled', expire its
   *      card) + session.interrupt() (abort the in-flight stream) — same pair as
   *      interrupt(), so a loop paused on an ask unwinds before the stream aborts.
   *   4. Await the in-flight turn chain settling (entry.running): runTurns exits
   *      after the interrupted turn emits user-interrupt and the (now-empty) queue
   *      drains. This is the step interrupt() does NOT do — it is what makes the
   *      "no appends after quiesce" invariant hold.
   *   5. Await the append chain (drain) so every already-enqueued append lands on
   *      disk before the caller flushes the transcript to the space. */
  async quiesce(sessionId: string): Promise<void> {
    const entry = this.live.get(sessionId);
    if (!entry) return;
    // (0) Refuse new sends from here until the session is DESTROYED. WHY: every
    // await below — and the takeover's flush to the space and lease release
    // after this returns — is a window in which a send() used to be accepted
    // and ran a whole turn on this device after the handoff began (M2 final
    // review; the flush-window half found by the 2026-09-23 review). A send
    // issued in the same tick BEFORE this call is unaffected: step (2) still
    // catches and aborts it. Only a takeover that does NOT go ahead lifts it,
    // through endQuiesce().
    entry.quiescing = true;
    entry.queue.length = 0;                        // (1) no post-flush turn can start
    this.announceQueue(sessionId);                 // (the strip empties on every screen)
    // Tear down specialist children before quiescing this session: a
    // running child keeps appending to ITS file and keeps the parent's Task call
    // pending, both of which contradict what quiesce promises the caller (no
    // further work for this session once it resolves). Safe to await here —
    // the queue is already cleared, so nothing can start a new parent turn.
    await this.destroyChildrenOf(sessionId);
    await new Promise((r) => setImmediate(r));      // (2) let a same-tick send dispatch
    this.broker.cancelSession(sessionId);           // (3) unwind a paused permission ask
    entry.session.interrupt();                      //     abort the in-flight turn
    try { await entry.running; } catch { /* runTurns never rejects; belt-and-suspenders */ } // (4)
    await this.drain(sessionId);                    // (5) flush already-enqueued appends
  }

  /** Lift quiesce()'s send refusal — ONLY for a takeover that did not finish
   *  (the session is staying on this device after all). A completed takeover
   *  destroys the session instead, so the refusal never needs lifting there. */
  endQuiesce(sessionId: string): void {
    const entry = this.live.get(sessionId);
    if (entry) entry.quiescing = false;
  }

  /** Mid-session model swap (next turn uses the new binding). */
  /**
   * U11 — the model picker's switch. A chat that fits the chosen model switches
   * exactly like setBinding. One that does not is NOT switched: the first call
   * answers 'needs-summary' so the renderer can ask; a second call with
   * `summarize` runs one summary on the CURRENT model, sized so the result fits
   * the new one, and switches only if that commits. Every failure leaves the
   * session on its current model with its history as it was.
   */
  /** Card #342: keep a chat's size in memory, and save it when it differs from what is
   *  already saved (`saved`: the value read from disk, or null for none). Best-effort,
   *  like the permission mode: the size is live in memory, so a failed save only
   *  means a later reopen starts from the default for new chats. */
  private rememberContextMode(sessionId: string, mode: ContextMode | undefined, saved: ContextMode | null): void {
    if (!mode) return;
    this.contextModeFor.set(sessionId, mode);
    if (mode === saved) return;
    if (!this.contextSizes) return;
    trackWrite(this.contextSizeWrites, this.contextSizes.set(sessionId, () => this.contextModeFor.get(sessionId) ?? mode)).catch((err) => {
      log('WARN', 'NativeSessionHost', 'could not save the chat\u2019s context size; a reopen will start from the default', { sessionId, error: String(err) });
    });
  }

  // ---- Thinking level per chat (src/main/harness/reasoning/) -------------------------------------

  /** This chat's saved thinking choice: in memory once read, else the saved one, else Auto (a new chat). */
  private effortOf(sessionId: string): ChatEffort {
    const known = this.effortFor.get(sessionId);
    if (known) return known;
    const saved = this.efforts?.get(sessionId) ?? 'auto';
    // WHY only for a live chat: a specialist still running after its parent closed reads the parent's level here,
    // and caching it would put back the entry close() removed (review, 2026-12-20).
    if (this.live.has(sessionId)) this.effortFor.set(sessionId, saved);
    return saved;
  }

  /** What a session hands its request builder: the model's facts and this chat's CURRENT choice, read
   *  at request time so a picker change applies to the very next step. `ownerId` is the chat whose
   *  choice applies (a specialist passes its parent's). */
  private reasoningWiring(ownerId: string): SessionReasoningWiring {
    return {
      factsFor: (binding) => this.loadReasoningFacts(binding),
      chatEffort: () => this.effortOf(ownerId),
    };
  }

  private async loadReasoningFacts(binding: ModelBinding): Promise<ReasoningFacts | null> {
    const key = `${binding.providerId}\u0000${binding.modelId}`;
    const cached = this.reasoningFacts.get(key);
    if (cached) return cached;
    let facts: ReasoningFacts | null = null;
    try { facts = await this.reasoningFactsLookup(binding); } catch { facts = null; }
    // Only a real answer is kept: "not said" may just mean the catalog had not loaded yet.
    if (facts) this.reasoningFacts.set(key, facts);
    return facts;
  }

  /** What the picker's Effort row needs for one chat. `chosen` is what is actually SENT: a saved level
   *  the current model cannot take is shown as the level it is clamped to (never to off), so the
   *  chip never claims a level the request does not use. The saved choice itself is kept, so moving
   *  back to a model that takes it restores it. */
  private effortInfo(sessionId: string, entry: LiveEntry): EffortChoices | null {
    const b = entry.session.binding;
    const facts = this.reasoningFacts.get(`${b.providerId}\u0000${b.modelId}`);
    const saved = this.effortOf(sessionId);
    // Nothing known about the model: nothing is sent, so nothing is claimed.
    if (!facts) return { chosen: 'auto', levels: [], canTurnOff: false };
    const plan = planFor(facts, saved);
    // "auto" (a new chat) is shown as the level it really uses: the provider's published default.
    // Only a model with no level list (a plain on/off switch) keeps "auto", which the picker labels "On".
    const chosen: ChatEffort = plan.kind === 'off' ? 'off' : plan.kind === 'level' ? plan.level
      : facts.defaultsOff && facts.canTurnOff ? 'off'
      : facts.defaultLevel && facts.levels.length > 0 ? clampLevel(facts.defaultLevel, facts.levels) : 'auto';
    return { chosen, levels: facts.levels, canTurnOff: facts.canTurnOff };
  }

  /** Load the facts, then re-send the record so the row appears on every screen. */
  private async refreshEffort(sessionId: string, entry: LiveEntry): Promise<void> {
    try {
      const binding = entry.session.binding;
      let facts = await this.loadReasoningFacts(binding);
      // WHY ask again: the lookup reads only the saved model list, and that list may still be
      // loading (first launch, or a list saved by an older version being fetched again). One try
      // at open left the Effort row hidden for the whole chat (seen in the dev copy, 2026-12-19).
      // Each retry is a memory read; it stops once the chat closes or changes model.
      for (const wait of EFFORT_FACTS_RETRY_MS) {
        if (facts) break;
        await new Promise<void>((r) => { const t = setTimeout(r, wait); t.unref?.(); });
        const now = entry.session.binding;
        if (this.live.get(sessionId) !== entry || now.providerId !== binding.providerId || now.modelId !== binding.modelId) return;
        facts = await this.loadReasoningFacts(binding);
      }
      if (this.live.get(sessionId) === entry) this.republishWindow(sessionId, entry);
    } catch (err) { log('WARN', 'NativeSessionHost', 'could not describe the chat\u2019s thinking choices', { sessionId, error: String(err) }); }
  }

  /** The picker's Effort row. Applies at once (the next step reads it) and is saved for this chat.
   *  The caller offers only levels the model supports; an unsupported one is still safe, since the
   *  request clamps it. Best-effort save, like the permission mode. */
  async setEffort(sessionId: string, effort: unknown): Promise<{ status: 'changed' } | { status: 'failed'; reason: 'not-live' | 'error'; detail?: string }> {
    const entry = this.live.get(sessionId);
    if (!entry) return { status: 'failed', reason: 'not-live' };
    if (!isChatEffort(effort)) return { status: 'failed', reason: 'error', detail: 'Unknown thinking level.' };
    this.effortFor.set(sessionId, effort);
    if (this.efforts) trackWrite(this.effortWrites, this.efforts.set(sessionId, () => this.effortFor.get(sessionId) ?? effort)).catch((err) => {
      log('WARN', 'NativeSessionHost', 'could not save the chat\u2019s thinking level; a reopen will start on the model\u2019s default', { sessionId, error: String(err) });
    });
    this.republishWindow(sessionId, entry);
    return { status: 'changed' };
  }

  /** What the Context popup needs about a chat's size. `chosen` only for a chat whose
   *  size the user picks (ChatGPT, OpenRouter); `capped` when the model holds less than
   *  the size picked by name (1M picked, the model holds 400k). `local` for a model on
   *  this computer (its size is set in Local models); `fixed` for every other provider. */
  private contextSizeInfo(sessionId: string, entry: LiveEntry): SessionContext['contextSize'] {
    const mode = this.contextModeFor.get(sessionId);
    const type = entry.session.profileSnapshot.providerType;
    if (type === 'local-engine') return { kind: 'local' };
    if (!mode || (type !== 'chatgpt' && type !== 'openrouter')) return { kind: 'fixed' };
    const window = entry.session.contextWindowTokens;
    return { kind: 'chosen', mode, capped: window != null && window < CONTEXT_MODE_NOMINAL[mode] };
  }

  /** Card #342: change ONE chat's size from the Context popup. Mirrors switchModel: a
   *  size the chat already fits in applies at once (the next message uses it); a size
   *  smaller than the chat holds answers 'needs-summary' and changes nothing until the
   *  user presses Summarize, which runs the same summary as Compact first. Every
   *  failure leaves the size as it was. A summary cannot start while a reply is running
   *  (compact answers 'turn-in-flight'); the popup says to wait. */
  async setContextSize(sessionId: string, mode: ContextMode, summarize = false): Promise<NativeContextSizeResult> {
    const entry = this.live.get(sessionId);
    if (!entry) return { status: 'failed', reason: 'not-live' };
    if (!this.entryReady(entry)) return { status: 'failed', reason: 'error', detail: 'This conversation has not finished starting.' };
    const type = entry.session.profileSnapshot.providerType;
    if (type !== 'chatgpt' && type !== 'openrouter') return { status: 'failed', reason: 'not-adjustable' };
    // Review F6: the size the chat already has is not re-applied (a re-bind fences history for nothing).
    if (this.contextModeFor.get(sessionId) === mode) return { status: 'changed' };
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
    // Same re-resolve path as a model switch, so the profile, the window and every
    // screen's record move together. setBinding reads the mode from contextModeFor.
    const previous = this.contextModeFor.get(sessionId) ?? null;
    this.contextModeFor.set(sessionId, mode);
    const applied = await this.setBinding(sessionId, binding);
    if (!applied) {
      if (previous) this.contextModeFor.set(sessionId, previous); else this.contextModeFor.delete(sessionId);
      return { status: 'failed', reason: 'not-live' };
    }
    this.rememberContextMode(sessionId, mode, previous);
    return summarized ? { status: 'changed', summarized: true } : { status: 'changed' };
  }

  async switchModel(sessionId: string, binding: ModelBinding, summarize = false): Promise<NativeSwitchResult> {
    const entry = this.live.get(sessionId);
    if (!entry) return { status: 'failed', reason: 'not-live' };
    if (!this.entryReady(entry)) return { status: 'failed', reason: 'error', detail: 'This conversation has not finished starting.' };
    // Card #342: switching model keeps the chat's chosen size.
    const { contextLength } = await this.resolveContextAndProfile(binding, this.contextModeFor.get(sessionId));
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
    // Cancel an unstarted commit; if append has begun, let its marker be
    // adopted before changing the model/identity it was built against.
    if (!entry.committing?.started) entry.compactionGeneration++;
    else await entry.committing.settled;
    if (this.live.get(sessionId) !== entry) return false;
    const oldModelId = entry.session.binding.modelId;
    // Re-resolve BOTH context + profile on a swap: a cloud → small-local swap
    // (or vice versa) crosses capability tiers, so the driver must pick up the
    // new doom-loop window / tool posture on the next turn.
    // Card #342: the chat keeps its chosen size across a model switch. A chat that
    // started on a model without a choosable size (local) gets the default the
    // first time it moves to ChatGPT or OpenRouter, and keeps it.
    const { contextLength, profile, pricing, free, slotsUnknown, contextMode } = await this.resolveContextAndProfile(binding, this.contextModeFor.get(sessionId));
    if (this.live.get(sessionId) !== entry || !this.entryReady(entry)) return false;
    if (contextMode && !this.contextModeFor.has(sessionId)) this.rememberContextMode(sessionId, contextMode, null);
    entry.session.setBinding(binding, contextLength, profile, pricing, free);
    entry.refreshSlotsAfterTurn = slotsUnknown;
    // One-core R5-4a: the model label changes on every screen the moment the host swaps (it used to change only on the screen that picked).
    this.emit('model-changed', { sessionId, model: binding.modelId });
    // The picker's thinking row must describe the NEW model, so its facts load before the record goes out.
    await this.loadReasoningFacts(binding);
    this.republishWindow(sessionId, entry);
    // Cache Stage 4: a model swap changes the assembled prefix (and, for a
    // ChatGPT account swap, the identity the ciphertext was accepted under),
    // so the old checkpoint must be fenced now rather than left eligible.
    this.publishAcceptedHistory(sessionId, entry, 'rebinding');
    if (oldModelId !== binding.modelId) {
      // Swap the ref-count: releasing the old model may unload it if this was
      // its last session (#1); retain the new one so it isn't unloaded.
      this.retainModel(sessionId, binding.modelId);
      this.releaseModel(sessionId, oldModelId);
    }
    return true;
  }

  /** The Resume Browser's name for a live session (header title, else its
   *  opening words) — see SessionStore.openingTitle. */
  async openingTitle(sessionId: string): Promise<string | undefined> {
    const entry = this.live.get(sessionId);
    return entry ? this.store.openingTitle(sessionId, entry.cwd) : undefined;
  }

  getBinding(sessionId: string): ModelBinding | null {
    return this.live.get(sessionId)?.session.binding ?? null;
  }

  /** Replay source for a native session. null for unknown/non-native ids so
   *  the caller (TRANSCRIPT_REPLAY) falls through to the CC transcript watcher.
   *
   *  Task 9 — card replay: any specialist this parent ever delegated to gets
   *  its display-safe events spliced back in via mergeChildEvents (see that
   *  function's own WHY), so a subagent card the user saw live still shows
   *  its work after an app restart. `this.ledger.listFor` reads the sidecar
   *  straight off disk and CAN throw on a real I/O error (same
   *  non-ENOENT-rethrows contract as every other ledger read in this file,
   *  e.g. drainDeliveries) — guarded the same way: log and fall back to the
   *  parent's own events alone, because a broken ledger read must degrade
   *  replay, never break it outright. */
  /** One page of a live native session's history: the last PAGE_TURNS user turns before `beforeIndex` (null = the end).
   *  It windows the MERGED events, so a helper's events stay with their parent card; the cursor is an array index the
   *  screen treats as opaque. null for a non-live id. */
  async getHistoryPageAsync(sessionId: string, beforeIndex: number | null): Promise<{ events: TranscriptEvent[]; nextIndex: number | null; hasMore: boolean } | null> {
    const all = await this.getHistoryAsync(sessionId);
    if (all === null) return null;
    return pageOf(all, beforeIndex);
  }

  /** Whether `sessionId` is a live native session — what a caller that only
   *  needs a yes/no must use. WHY (2026-09-16 C2): tear-off and re-dock asked
   *  `getHistory(id) !== null`, which read the whole history (parent AND every
   *  child) to compute a boolean and threw it away. */
  isLive(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  /** WHY: only a live root turn can supply ephemeral measured request usage.
   * Keep the event's timestamp and UUID intact for a late attach. */
  currentUsageProgressFor(sessionId: string): TranscriptEvent | null {
    const entry = this.live.get(sessionId);
    return entry?.inFlight ? entry.session.currentUsageProgress : null;
  }

  /** The record of what this session was given, for a screen that opens after it was announced (the push fires once at
   *  session start, so a window or phone that was not there needs it from here — R5-2, session-open.ts). */
  sessionContextFor(sessionId: string): SessionContext | null {
    return this.live.get(sessionId)?.sessionContext ?? null;
  }

  /** A live session's events with each helper's spliced in, read off the main thread; null for a non-live id. */
  async getHistoryAsync(sessionId: string): Promise<TranscriptEvent[] | null> {
    const plan = this.historyPlan(sessionId);
    if (!plan) return null;
    const parentEvents = await this.store.readEventsAsync(sessionId, plan.cwd);
    if (plan.records.length === 0) return parentEvents;
    const children = await Promise.all(plan.records.map(async (record) => ({ record, events: await this.store.readEventsAsync(record.childId, record.workDir) })));
    return mergeChildEvents(sessionId, parentEvents, children);
  }

  /** Which files make up this
   *  session's history: null for a non-live id; an empty `records` when there
   *  is no ledger or it could not be read (logged, replay degrades to the
   *  parent's own events — a broken ledger read must never break replay). */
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

  /** True only when we can AFFIRM this native session has no work in flight —
   *  no turn running and nothing queued behind one. Consumed by the transcript
   *  replay handler: a replayed transcript ends wherever the process died, so
   *  its last tool_use may have no result, and the renderer needs to know
   *  whether that card is stale history or a genuinely running tool (the same
   *  replay fires when a window re-docks a live, mid-turn session).
   *  Unknown/non-native ids answer false — never claim idle we can't prove. */
  isIdle(sessionId: string): boolean {
    const entry = this.live.get(sessionId);
    if (!entry) return false;
    // WHY: a manual summary has no inFlight turn, but owns the same session;
    // background delivery must wait until its rewrite is settled.
    return !entry.inFlight && !entry.compacting && entry.queue.length === 0;
  }

  /** Await this session's pending appends — a real "flush the queue" affordance
   *  and the test hook that makes disk state deterministic after send(). */
  async drain(sessionId: string): Promise<void> {
    await this.live.get(sessionId)?.appendChain;
  }

  /** Resume Browser rows: every persisted native session, tagged 'native', read off the main thread. */
  async listAsync(): Promise<(NativeSessionListEntry & { provider: 'native' })[]> {
    return (await this.store.listAsync()).map((r) => ({ ...r, provider: 'native' as const }));
  }

  /** Cascade-cancel: interrupt then destroy every live specialist child of this
   *  session. Called from destroy() and quiesce(). Reads the in-memory
   *  childrenOf map only — teardown never does disk I/O to find its children.
   *  Interrupt-then-destroy (rather than destroy alone) so a child paused
   *  mid-turn unwinds its loop before its stream is torn out from under it —
   *  the same order interrupt() and destroy() already use for one session. */
  private async destroyChildrenOf(sessionId: string): Promise<void> {
    const children = this.childrenOf.get(sessionId);
    if (!children) return;
    this.childrenOf.delete(sessionId);
    // Task 8: this parent's name-draw state dies with its children set — a
    // reused/new set of children under this parent id (there isn't one in
    // practice, but nothing here should assume it) starts the pool fresh.
    this.takenNamesOf.delete(sessionId);
    // Task 2: captured before the loop below — `sessionId`'s live
    // entry is still present here (this is called from destroy()/quiesce()
    // BEFORE either drops the parent's own live entry).
    const parentCwd = this.live.get(sessionId)?.cwd;
    for (const childId of [...children]) {
      this.interrupt(childId);
      // A FOREGROUND child still in this set really is, by construction,
      // still 'running' in the ledger — a completed/failed foreground child
      // already tore itself down (and de-registered from childrenOf) in
      // spawnSpecialist's own finally, synchronously with its ledger write.
      // A BACKGROUND child does NOT have that guarantee (Critical 3, final
      // review): runDelegation's own completion write lands, then the child
      // is de-registered from childrenOf a few microtasks later — so this
      // loop's snapshot (`[...children]`, taken once above) can still name a
      // childId whose ledger row is ALREADY 'completed' by the time this
      // fires. Fixed by updateUnlessCompleted (see its own comment): a real,
      // already-reported outcome is never clobbered to 'interrupted', which
      // claimUndelivered never looks at — while a merely-running child still
      // gets marked 'interrupted' exactly as before. FIRE-AND-FORGET (not
      // awaited): destroy()/quiesce() (this method's only callers) can
      // themselves be invoked without an await from a sync caller, and a
      // lock-contended ledger write must never make an unrelated caller's
      // teardown appear to hang. .catch(log) turns a failed write into a log
      // line instead of an unhandled rejection.
      if (this.ledger && parentCwd) {
        this.ledger.updateUnlessCompleted(parentCwd, sessionId, childId, { status: 'interrupted', endedAt: Date.now() })
          .catch((e) => log('ERROR', 'NativeSessionHost', 'failed to record an interrupted delegation', { childId, parentId: sessionId, error: String(e) }));
      }
      const child = this.live.get(childId);
      await this.destroy(childId);
      // WHY: a child append failure can be swallowed by its own chain; the
      // parent's handoff cannot certify a complete delegated run in that case.
      if (child?.handoffPersistenceFailed && child.handoffParentEntry)
        child.handoffParentEntry.handoffPersistenceFailed = true;
    }
  }

  /** Capture the generation and its actual store path before teardown removes it.
   * Ordinary destroy is not evidence; only this captured generation can attest. */
  captureHandoffWriter(sessionId: string): { transcriptPath: string; projectCwd: string; persisted: () => boolean } | null {
    const entry = this.live.get(sessionId);
    if (!entry) return null;
    return {
      transcriptPath: this.store.transcriptPath(sessionId, entry.cwd),
      projectCwd: entry.cwd,
      persisted: () => this.live.get(sessionId) !== entry && !entry.handoffPersistenceFailed,
    };
  }

  /** Graceful teardown of one session. No-op for unknown ids (so the
   *  SESSION_DESTROY handler can call it for every session id blindly).
   *
   *  Order matters — STOP THE SOURCE FIRST:
   *   1. session.destroy() aborts the in-flight stream AND removeAllListeners()
   *      — removing our transcript-event listener is what actually stops new
   *      appends being enqueued (the listener closes over `entry`, so deleting
   *      the map entry alone would NOT stop re-enqueue mid-stream).
   *   2. await the appendChain — drain appends already enqueued before step 1.
   *   3. store.dispose() — flush the buffered open streaming part.
   *   4. drop the map entry. */
  private readonly destroying = new Map<string, Promise<void>>();
  destroy(sessionId: string, opts: { keepShells?: boolean; preserveStartup?: boolean } = {}): Promise<void> {
    if (!opts.preserveStartup) this.starts.cancel(sessionId);
    this.live.get(sessionId)?.toolStartup?.cancel();
    // WHY: the explicit handoff stop and session-exit callback can race across
    // destroyChildrenOf's await. Share one drain/dispose, never dispose twice.
    const pending = this.destroying.get(sessionId);
    if (pending) return pending;
    const parentEntry = this.live.get(sessionId)?.handoffParentEntry;
    const task = this.destroyEntry(sessionId, opts);
    this.destroying.set(sessionId, task);
    // WHY: deregistration precedes the child append drain. Parent teardown
    // must still await that captured child generation before claiming proof.
    if (parentEntry) {
      const drains = parentEntry.handoffChildDrains ??= new Set();
      drains.add(task);
      void task.finally(() => drains.delete(task)).catch(() => {});
    }
    void task.finally(() => { if (this.destroying.get(sessionId) === task) this.destroying.delete(sessionId); }).catch(() => {});
    return task;
  }

  private async destroyEntry(sessionId: string, opts: { keepShells?: boolean } = {}): Promise<void> {
    // Capture the entry SYNCHRONOUSLY, before the child cascade below awaits —
    // the MCP release at the bottom of this method depends on tearing down the
    // generation this call captured (see the comment there), and that property
    // must survive the new await, not just the ones that were already here.
    const entry = this.live.get(sessionId);
    // Before append, teardown wins by invalidating this generation. Once an
    // append has started, keep the harness listener alive until it adopts and
    // forwards the durable marker; removing it earlier strands the checkpoint.
    if (entry) {
      if (entry.committing?.started) await entry.committing.settled;
      else entry.compactionGeneration++;
    }
    this.lastQueueAnnounced.delete(sessionId);
    // Specialist children go next, and unconditionally — before the not-live
    // early return, because a child must never outlive its parent even if the
    // parent's own entry is already gone (a double destroy, or a teardown
    // racing one).
    await this.destroyChildrenOf(sessionId);
    if (entry?.handoffChildDrains?.size) await Promise.all([...entry.handoffChildDrains]);
    this.deliveries.forgetReports(sessionId);
    if (!opts.keepShells) this.shells.release(sessionId);
    if (!entry) return;
    // De-register from the parent's child set (this session IS a child when
    // parentSessionId is set) so a destroyed child isn't chased again later.
    if (entry.parentSessionId) this.childrenOf.get(entry.parentSessionId)?.delete(sessionId);
    // admin-password design §2.4/§11 task 5: this session's OWN routing
    // entry (never the parent's) — a no-op for a root session, which was
    // never in this map.
    this.specialistMetaByChildId.delete(sessionId);
    // Resolve any pending asks for this session ('canceled') + expire their
    // cards BEFORE tearing down the stream — same rationale as interrupt(); a
    // loop paused on a permission await must unwind, and the promise must not
    // leak past teardown.
    this.broker.cancelSession(sessionId);
    const modelId = entry.session.binding.modelId; // capture before teardown
    entry.session.destroy();             // abort stream + remove our listener → no new appends
    await entry.appendChain;             // drain already-enqueued appends
    // WHY: publication runs on that same chain. Only now can its parsed history
    // be released without a late publisher refilling it; never remove the manifest.
    await this.continuation.acceptedHistory?.releaseSession(sessionId);
    // WHY: session.destroy() already ran above, so the chat is dead either way. A failed
    // final flush must not skip the cleanup below (live-map entry, model reference, MCP
    // lease), or a dead zombie entry and its leases leak. We remember the error, finish
    // the cleanup, then rethrow at the end.
    let disposeError: unknown;
    let disposeFailed = false;
    try { await this.store.dispose(sessionId); } // flush the buffered open part
    catch (error) {
      disposeFailed = true; disposeError = error;
      // WHY: a completed child is already absent from childrenOf here. Carry
      // its failed teardown into the captured parent generation before rethrow.
      markPersistFailed(entry);
    }
    this.live.delete(sessionId);
    // Card #342 (review F5): the size is on disk; a reopen reads it from there.
    this.contextModeFor.delete(sessionId);
    this.effortFor.delete(sessionId);
    this.deliveries.forget(sessionId);
    // Drop per-session runtime state so it can't leak and so a destroy→resume of
    // the SAME sessionId within one app run starts clean: the in-memory
    // remembered rules fall back to the disk record (never carried across a
    // teardown).
    // modeFor is deliberately KEPT (one short string per conversation): the
    // user's chosen mode must survive a close/resume, and the saved copy
    // (modeStore) is written in the background, so a resume right after a
    // change could otherwise read the old value. After an app restart,
    // resume() reads the saved copy instead.
    this.rememberedFor.delete(sessionId);
    this.presetIdFor.delete(sessionId);
    // Task 6 — drop this parent's specialist bookkeeping too, so a slot/writer
    // reservation can never outlive the session that made it (destroyChildrenOf
    // above already tore down any children BEFORE we get here, but a slot could
    // still be reserved from an in-flight Task call this destroy() interrupted).
    this.specialistSlots.delete(sessionId);
    this.activeWriterChild.delete(sessionId);
    // WHY (2026-09-16, per-session-maps investigation): the lifetime spawn
    // counter is a runaway-loop backstop for ONE conversation's run; the
    // conversation is gone, so the count is too (a resume in the same app run
    // starts fresh, exactly as an app restart always did).
    this.specialistSpawnCounts.delete(sessionId);
    // (The childApprovedAsks sweep that sat here went away with the map itself:
    // helper asks no longer time out, so there are no late approvals to park.)
    this.releaseModel(sessionId, modelId); // last session gone → unload it (#1)
    // Release THIS generation's MCP lease, LAST — orthogonal to the
    // transcript/live-map teardown above (releasing never touches either), so
    // ordering it after doesn't affect that invariant. `entry` was captured at
    // the top of this method, before any await, so a resume() for this same
    // sessionId racing us installs its own LiveEntry with its own lease and
    // this call cannot reach it. No-ops harmlessly when this session never
    // acquired anything (no manager wired, or acquisition failed).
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
  /** Drain before permitting a new lifecycle; old tickets remain invalid after reopening. */
  private async destroyAllInner(): Promise<void> {
    // Cancel every pending ask up front (covers asks whose session is no longer
    // live, which the per-session destroy loop below would miss).
    this.broker.cancelAll();
    for (const id of [...this.live.keys()]) {
      // keepShells: the app-quit sweep below kills EVERY registry with the
      // honest reason, including orphans from earlier takeovers that no live
      // session still points at.
      // WHY: destroy() rethrows when a chat's last transcript write fails (disk
      // full, locked file). One bad chat must not stop the quit sweep, or the
      // other chats, background commands and MCP server processes are never cleaned up.
      try { await this.destroy(id, { keepShells: true }); }
      catch (err) { log('WARN', 'NativeSessionHost', 'destroy on quit failed', { sessionId: id, error: String(err) }); }
    }
    await this.shells.closeAll();
    this.deliveries.clearFallbacks();
    await this.store.flushAll();
    // Tear down every pooled MCP server connection HERE too. Without this, an
    // MCP server's spawned subprocess (e.g. a stdio server) would outlive the
    // app instead of being closed alongside it.
    //
    // SCOPE OF THAT PROMISE, precisely: this runs via ipc-handlers.ts cleanup(),
    // which main.ts calls from its shutdownApp() teardown. As of 2026-08-05 that
    // teardown is reached from all three quit routes — window-all-closed,
    // before-quit (macOS Cmd+Q, dock quit, menu quit), and a SIGTERM/SIGINT from
    // an OS shutdown or logout — so this line can now be read as "covered at
    // every quit." Before that fix, window-all-closed was the app's only
    // quit-related listener and every other route leaked the subprocess.
    // What is still NOT covered, and cannot be: SIGKILL, a power loss, or a
    // main-process crash. Nothing in userland runs on those.
    await this.mcpManager?.destroyAll();
  }
}

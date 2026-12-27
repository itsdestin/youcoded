// The computer's own record of each session, which every screen is filled from (session-open.ts).
//
// Per session:
//   - an EPOCH: random, new when the record is created, never bumped by /clear or /compact;
//   - a numbered event RING, bounded by count and bytes: only covers a reconnect gap (RESUMES a screen);
//   - a TAIL: recent transcript events with a streaming part's deltas merged (FILLS a screen);
//   - OPEN ASKS, kept OUTSIDE the ring so trimming can never lose a waiting question;
//   - LIVE FACTS: working, attention, how many asks wait, mode, model, queue;
//   - the TERMINAL STREAM: output bytes with their own epoch and offset, so a phone's terminal resumes.
//
// Electron-free on purpose: create-runtime builds it (pinned by tests/create-runtime.test.ts).
import { START_QUESTION_TITLES } from '../shared/ink-select-parser';
import { randomBytes } from 'crypto';
import type { SessionSummary } from '../shared/session-summary-types';
import type { SessionLive } from '../shared/session-live-types';
import type { BrowserPrompt } from '../shared/browser-types';
import type { MediaAskFact, MediaJobFact } from '../shared/media-types';
import type { LimitResumeView } from '../shared/session-live-types';
import { mediaAskWaits } from '../shared/media-types';
import { isHumanUserMessage } from './media/human-message';
import type { InputBlock } from '../shared/cc-input-focus';
import { isNativeStartupState, type NativeStartupState } from '../shared/native-startup';
import { isSendId, type SendOutcome } from '../shared/send-outcome-types';
import type { RunningWork } from '../shared/running-work';
import type { ReplyFacts, Unseen } from './reply-attention';
import { hasNotifyLabel, isNotifyUserToolName, notifyFieldsOf, shortNotifyLabel, NEEDS_ANSWER_LABEL } from '../shared/notify-user';
import { LONG_RUN_NOTICE_MS } from './harness/shell-registry';

/** How long a taken send counts as "on its way into a turn" when no line of it has been recorded yet. */
const SEND_IN_FLIGHT_MS = 10_000;
let orderTick = 0;
export const RING_MAX_EVENTS = 2000;
export const RING_MAX_BYTES = 2 * 1024 * 1024;
/** The fill tail's bounds: merged entries are few, so the byte bound is what matters. */
const TAIL_MAX_ENTRIES = 4000;
const TAIL_MAX_BYTES = 2 * 1024 * 1024;
/** The `session:live` kinds the fill tail keeps: the dividers, which exist nowhere on disk. */
const TAIL_LIVE_KINDS = new Set(['model-switch', 'model-switch-retract', 'clear', 'stop-confirmed']);
/** The terminal stream, in UTF-16 units (JavaScript string length). */
const PTY_STREAM_UNITS = 4 * 1024 * 1024;
/** While the newest terminal chunk is this small, append INTO it instead of pushing another entry (one-keystroke chunks). */
const PTY_CHUNK_COALESCE_BELOW = 4096;
/** How far into a trimmed window to look for a clean start; binary output with none is sent as it is. */
const PTY_HEAD_SEARCH_UNITS = 8192;
/** Prompt cards held open per session: a card is a menu on a terminal screen, so more than a handful at once is a runaway. */
const OPEN_PROMPTS_MAX = 20;
/** A session cannot hold more open asks than this (a runaway producer must not grow it without bound). */
const OPEN_ASKS_MAX = 200;
/** Recently seen event uuids, so a replayed event does not start a turn twice (the renderer's seenUuids). */
const SEEN_UUIDS_MAX = 512;
/** Send ids remembered for the lost-send check. Past this the oldest are let go, and an id not found can no longer be called "not received". */
const SENDS_MAX = 500;
/** Workflows whose latest progress a session's record keeps for a late screen. */
const WORKFLOWS_KEPT = 8;
/** The `agy:side-update` kinds that stay true until the next one: a screen that opens later is handed the last of each (a command list, a context size,
 *  the model). The others are one moment's news (a note in the chat). `config` first: once it names a mode, the older `mode` message says nothing. */
const AGY_LASTING = ['config', 'mode', 'usage', 'commands', 'mode-later'] as const;
/** Ids of sessions that ended, so a late event cannot resurrect a dead session's record. */
const TOMBSTONES_MAX = 256;

/** The session-scoped pushes `publish` carries. tests/session-publish-coverage.test.ts pins that
 *  every one of these is sent through publish (or is listed in SPLIT_DELIVERY below with its reason). */
export const SESSION_SCOPED_PUSHES = [
  'transcript:event', 'hook:event', 'specialists:event',
  'native:shell-event', 'native:session-context', 'native:permission-mode', 'native:model-state',
  'agy:side-update', 'session:meta-changed',
  // Shared lines and live facts, and the mode read off a Claude Code session's terminal.
  'session:live', 'session:permission-mode',
] as const;

/** Session-scoped pushes whose DELIVERY is not a `publish` call, with the reason each is not. */
export const SPLIT_DELIVERY: Record<string, string> = {
  // Terminal bytes are not events: they are numbered by their own stream position (notePty), relayed to every phone by RemoteServer.
  'pty:output': 'bytes, not events: appended to the record\'s terminal stream and relayed by RemoteServer, each chunk with its epoch and offset',
};

/**
 * A cheap size for the ring's byte bound. WHY not JSON.stringify: too slow per event (tens of ms for a multi-MB tool result).
 * Counts string lengths (UTF-16 units, so held memory is 1-2x this), capped at SIZE_WALK_NODES nodes.
 */
const SIZE_WALK_NODES = 2000;
export function estimateSize(payload: unknown): number {
  let size = 0, nodes = 0;
  const stack: unknown[] = [payload];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === 'string') { size += v.length + 2; continue; }
    if (v === null || typeof v !== 'object') { size += 5; continue; }
    if (++nodes > SIZE_WALK_NODES) { size += Math.round(size / SIZE_WALK_NODES) * stack.length; break; }
    if (Array.isArray(v)) {
      // Push at most a budget's worth of elements (a 200k-element array must not cost 200k pushes); charge the rest flat.
      const take = Math.min(v.length, SIZE_WALK_NODES);
      size += 2 + v.length + (v.length - take) * 8;
      for (let i = 0; i < take; i++) stack.push(v[i]);
      continue;
    }
    let keys = 0;
    for (const k in v as object) { if (++keys > SIZE_WALK_NODES) { size += 16; break; } size += k.length + 4; stack.push((v as Record<string, unknown>)[k]); }
  }
  return size;
}

export interface RecordedEvent {
  seq: number;
  type: string;
  /** Main's clock when it was recorded (ms). */
  at: number;
  /** Size counted against the ring's byte bound (estimateSize: about the JSON length, in UTF-16 units). */
  bytes: number;
  payload: unknown;
}

export interface SessionFacts {
  /** A turn is in flight (what the renderer calls isThinking). */
  working: boolean;
  /** Recorded user turn addressed by a direct Stop; never inferred from assistant text. */
  turnUserUuid?: string;
  /** What the events themselves say: ok, stuck (stall warning), stalled, error. */
  attention: string;
  /** The last state a window relayed, or the computer's own "stuck" reading (only main writes that one). */
  reportedAttention: string | null;
  /** Asks waiting for an answer, including password asks (counted, never stored). */
  awaitingCount: number;
  hasHistory: boolean;
  /** Main's clock at the last event. Not part of the summary push: it changes constantly. */
  lastActivityAt: number;
  /** Native sessions: from the host. Others: from the last permission-mode push, else null. */
  permissionMode: string | null;
  /** The model of the last assistant message. */
  model: string | null;
  /** Native sessions: the bound model's residency. Whole payload kept: a late screen's Reload / loading bar needs size and progress too. */
  modelState: { state: string; modelId: string | null; sizeBytes: number | null; loadedBytes: number | null; loadExpectedMs?: number | null } | null;
  /** Native sessions: ids of messages waiting behind the running turn (text is never copied here). */
  queued: string[];
  /**
   * The uuid of the newest message the PERSON typed (media Full Auto gate). Separate from turnUserUuid because an injected
   * notice sets that one (it opens a turn) and must not count here. Live only: a record starts without one.
   */
  humanUserUuid?: string;
}

export type { SessionSummary } from '../shared/session-summary-types';

/** Facts only the host (not an event) can answer. Supplied by create-runtime for native sessions. */
export type LiveFactsSource = (sessionId: string) => Partial<Pick<SessionFacts, 'queued' | 'permissionMode'>> | null;

export type ResumeDecision =
  | { resume: 'events'; epoch: string; headSeq: number; events: RecordedEvent[] }
  | { resume: 'page'; epoch: string; headSeq: number };

/** An open prompt card, as the `session:live` event that raised it (so a screen that opens later is handed the same event). */
type OpenPrompt = Extract<SessionLive, { kind: 'prompt-show' }>;

interface OpenAsk {
  event: unknown;
  /** Claude Code closed its hook but its own menu may still wait. */
  expired: boolean;
  /** Asked from inside a helper agent (the hook payload carries `agent_id`), not by the conversation itself. */
  fromAgent: boolean;
}

/** One entry of the fill tail: a recent push, with a streaming part's deltas merged. */
interface TailEntry { type: string; payload: unknown; bytes: number; /** true once `payload` is this file's own clone (safe to grow). */ owned: boolean }

/** The terminal's output as a window onto a monotonic stream: `base` is how many units were trimmed off the head,
 *  so a chunk's stream position is `base + length` when appended. */
interface PtyStream { chunks: string[]; length: number; base: number }

/** Decides blue and the chime (main/reply-attention.ts); the record only tells it what is running and asks for the answer. */
export interface ReplyJudge {
  settle(sessionId: string, facts: ReplyFacts): void;
  unseenOf(sessionId: string): Unseen | null;
  notified(sessionId: string, label: string, silent?: boolean): void;
  answered(sessionId: string): void;
  isHolding(sessionId: string): boolean;
  forget(sessionId: string): void;
}

/** A Claude Code command or watcher stops keeping the light green after this long (the native reminder's number).
 *  Claude Code has no "still running" reminder, so a preview server would otherwise hold it for ever. */
const COMMAND_HOLD_MS = LONG_RUN_NOTICE_MS[0];
/** Longest wait, after a Claude Code reply ends, for its own list of running work (normally well under a second). */
const STOP_LIST_WAIT_MS = 6_000;
/** Claude Code answers a finished background task with a turn no message announces. It counts as working for this
 *  long after the notice, in case no answer comes... */
const WAKE_QUIET_MS = 60_000;
/** ...and, once it has begun answering, this long after each sign of life: long thinking is silent, but a turn whose end is never recorded
 *  must not stay green for ever. */
const WAKE_TURN_MS = 10 * 60_000;
/** A reply that ended longer ago than this was read back from an old file, not finished now: no light and no sound for it. */
const OLD_REPLY_MS = 5 * 60_000;
/** An unreadable screen in Claude Code's terminal counts after this long. WHY: a card for one the app CAN read appears 0.35-1 s after it. */
const UNREADABLE_AFTER_MS = 2_000;
/** The answer while a turn runs. One shared object: this is asked on every streamed word. */
const WORKING_FACTS: ReplyFacts = { working: true, held: false, settling: false, readable: false };

/** What decides whether a finished turn is really finished. */
interface ReplyWork {
  /** When this record began: the idle time of a conversation with no messages yet counts from here. */
  beganAt: number;
  lastMessageAt?: number;
  /** When the person's own last message started the reply. Commands older than it hold nothing. */
  startedAt: number;
  /** Native helpers running now, by child id. */
  helpers: Set<string>;
  /** Native background commands running now that the assistant has not been reminded about. */
  shells: Map<string, number>;
  /** Antigravity's running helpers and commands, by task id: it has no list, only a receipt and an end notice for each. Set only for an
   *  Antigravity conversation. WHY not Claude Code too: it writes no end notice for a command somebody stopped, so that one would hold for ever. */
  ownTasks?: Map<string, { command: boolean; startedAt: number }>;
  /** This Claude Code sends its list of running work when it stops. */
  sendsList: boolean;
  /** ...and that list has been read for the current turn. */
  stopRead: boolean;
  /** The turn ended and the list has not been read yet: wait until then at most. */
  listWaitUntil?: number;
  /** A finished background task was reported; the next activity belongs to a turn it started. */
  woken: boolean;
  wakeUntil?: number;
  /** A reply ended that has not been announced yet. A finished-task notice keeps the light green briefly; without this,
   *  that moment ending with no answer would count as a new reply and chime. */
  fresh: boolean;
  /** The reply that just ended failed, and that has not been passed on yet. */
  failed: boolean;
  /** The assistant's "Needs your answer", until the person speaks. Red only once everything stopped. */
  answer?: 'asked' | 'raised';
  /** It was just answered or called off; the saved copy goes too (announceIfChanged). */
  answerOver?: boolean;
  /** The assistant notified, and has done no other work since. */
  announced: boolean;
  /** ...and its blue form was shown while background work still ran. */
  answerNoted?: boolean;
  /** The last thing said was Claude Code's own error line. */
  errorReply?: boolean;
  /** The last "Notify user" call taken in. */
  notifiedBy?: string;
}

interface Rec {
  reply: ReplyWork;
  nativeStartup?: NativeStartupState;
  epoch: string;
  headSeq: number;
  ring: RecordedEvent[];
  ringBytes: number;
  tail: TailEntry[];
  tailBytes: number;
  pty: PtyStream;
  /** Events too large to hold at all (counted so a gap is explainable). */
  oversize: number;
  asks: Map<string, OpenAsk>;
  /** Password asks: only their ids are kept, never the command (hook buffer rule, remote-server.ts). */
  passwordAsks: Set<string>;
  /** Cards for a question Claude Code is asking in its terminal, still open. Outside the ring, like asks. */
  prompts: Map<string, OpenPrompt>;
  /** When each open card was raised (main's clock), so activity that is older than a card cannot dismiss it. */
  promptAt: Map<string, number>;
  /** The mode the host last read off a Claude Code session's terminal; null until it has seen one. */
  terminalMode: string | null;
  /** A compaction is in progress: the spinner a screen that opens now must draw. */
  compacting: { id: string; startedAt?: number } | null;
  /** Tool calls of the running turn that have started and not finished; the stuck check is off while one runs. */
  runningTools: Map<string, string>;
  /** Claude Code has run a hook for this session: its startup dialogs are behind it (the screens' "initialized" gate). */
  started: boolean;
  /** The computer's own "may be stuck" reading for this turn, as last published. */
  stuck: boolean;
  /** What holds the keyboard of this session's terminal (null = Claude Code's message box). Once `inputBlockSeen`, a late screen is
   *  told the value even when null, so a screen that missed the "free" event drops its stale "blocked". */
  inputBlock: InputBlock | null;
  inputBlockSeen: boolean;
  /** Since when a pop-up nobody could read holds the terminal; null = none. */
  unreadableSince: number | null;
  unreadableTimer?: unknown;
  /** Cards ever raised here (SessionSummary.alerts). */
  alerts: number;
  /** The Browser's open card for this conversation (a session-live `browser-ask`), or null. A phone that opens the conversation is handed it. */
  browserAsk: BrowserPrompt | null;
  /** The media money card this conversation is waiting on (a session-live `media-ask`), or null. Same replay-to-late-screens rule as browserAsk. */
  mediaAsk: MediaAskFact | null;
  /** The videos being made for this conversation (a session-live `media-jobs`), replayed to a late screen like mediaAsk. */
  mediaJobs: MediaJobFact[];
  /** "Continue when my limit resets": undefined until first said, so a later screen is told "nothing now" too. */
  limitResume?: LimitResumeView | null;
  /** The `permission_mode` of the newest hook event, or null. The media Full Auto gate reads it beside the scraped mode. */
  hookPermissionMode: string | null;
  /** The latest progress of each workflow this session ran (session-live `workflow`), newest last, at most WORKFLOWS_KEPT. */
  workflows?: Map<string, unknown>;
  /** What runs in the background now (session-live `running-work`): a chat opened later must not start out saying "finished". */
  runningWork?: unknown;
  queueSnapshot?: import('../shared/session-live-types').SessionLiveBody & {kind:'queue'};
  /** The "Started with …" record as last published. A fill clears the screen's copy and a Claude Code session has no host
   *  to ask, so it must be replayed from here or the banner vanishes on open. */
  sessionContext?: unknown;
  /** The last word of each lasting fact an Antigravity chat reports (its side updates), by kind: see AGY_LASTING. */
  agySide: Map<string, Record<string, unknown>>;
  /** A native model reached 'loaded' at some point: the Reload button needs it, and a late screen never saw that state. */
  modelEverLoaded: boolean;
  facts: Omit<SessionFacts, 'awaitingCount' | 'queued'>;
  /** Highest host timestamp a progress/terminal event has fenced (mirrors the reducer's usageProgressAt). */
  progressAt: number;
  seen: Set<string>;
  /** The summary fields as of the last announcement (see `onSummaryChange`): a cheap string compare says "did a dot just change?". */
  summaryKey: string;
  /** `screenNeedKey` as of the last announcement. */
  needKey: string;
  /** Ids of the sends the computer received for this session, oldest first. */
  sends: Set<string>;
  /** Direct control may be queued or its reply lost; absence of acceptance is not non-receipt. */
  uncertainSends: Set<string>;
  /** True once an old id was let go: an id that is NOT in `sends` may then be one of those. */
  sendsLetGo: boolean;
  /** When the computer last took (or began to take) a send for this session, and when a turn last ended: a send newer than the last turn end is on its way into a turn that no fact says is running yet. */
  lastSendAt: number;
  lastTurnEndAt: number;
  /** WHY two more fields (run 19, the 0.1 s lost message): `lastSendAt > lastTurnEndAt` reads "no send in flight" whenever the PREVIOUS turn's end line is folded after the new send (the transcript lags the terminal by a few hundred ms), and a send
   *  typed straight into the terminal never set `lastSendAt` at all. Input taken is compared with the last USER LINE recorded instead: input newer than the last user line is on its way into Claude and not recorded yet. */
  inputTakenAt: number;
  /** Order numbers, not clock readings: an input and a user line in the same millisecond must still order correctly. */
  inputTick: number;
  userTick: number;
  /** Sends whose entry check has passed and whose answer has not come yet (a queued send does its disk work after the check): a move looking now must see them. */
  sending: number;
  /** Claude Code queue: messages handed to Claude with no transcript line yet, and when that was last seen to change (for the same cap as any other input on its way in). */
  queueDelivered: number;
  queueDeliveredAt: number;
}

const asObject = (v: unknown): Record<string, any> => (v && typeof v === 'object' ? (v as Record<string, any>) : {});

export class SessionRecords {
  private records = new Map<string, Rec>();
  private gone = new Set<string>();
  private liveSource: LiveFactsSource | null = null;
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private summaryListener: ((sessionId: string) => void) | null = null;
  private needListener: ((sessionId: string) => void) | null = null;
  private judge: ReplyJudge | null = null;

  private readonly setTimer: (fn: () => void, ms: number) => unknown;

  constructor(opts: { maxEvents?: number; maxBytes?: number; now?: () => number; setTimer?: (fn: () => void, ms: number) => unknown } = {}) {
    this.setTimer = opts.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
    this.maxEvents = opts.maxEvents ?? RING_MAX_EVENTS;
    this.maxBytes = opts.maxBytes ?? RING_MAX_BYTES;
    this.now = opts.now ?? Date.now;
  }

  setLiveSource(source: LiveFactsSource | null): void { this.liveSource = source; }

  /**
   * Tell `listener` the moment a session's SUMMARY (what a dot and its sound are drawn from) changes.
   * Fires on a change, not per event.
   */
  /**
   * Tell `listener` each time a session reports its permission mode (a Claude Code chat's, read off its footer; an assistant chat's, from its host). WHY (2026-12-18): the Mesh keeps the latest one per chat, so a chat taken over while its
   * device is off can start in a mode no looser than the new device's own default (mesh/carried-mode.ts). One slot, like onSummaryChange.
   */
  onModeChange(listener: ((sessionId: string, mode: string) => void) | null): void { this.modeListener = listener; }
  private modeListener: ((sessionId: string, mode: string) => void) | null = null;

  onSummaryChange(listener: ((sessionId: string) => void) | null): void { this.summaryListener = listener; }

  // Additive listeners: onSummaryChange is a single slot ipc-handlers owns, and the phone's background notifier must not displace it.
  private extraSummaryListeners = new Set<(sessionId: string) => void>();
  addSummaryListener(listener: (sessionId: string) => void): () => void {
    this.extraSummaryListeners.add(listener);
    return () => { this.extraSummaryListeners.delete(listener); };
  }
  private fireSummary(sessionId: string): void {
    try { this.summaryListener?.(sessionId); } catch (err) { console.warn('[session-record] summary listener failed:', String(err)); }
    for (const l of this.extraSummaryListeners) {
      try { l(sessionId); } catch (err) { console.warn('[session-record] summary listener failed:', String(err)); }
    }
  }

  /** Who decides whether a finished reply is waiting to be seen. Without one (most tests) no conversation is ever ready or holding. */
  setReplyJudge(judge: ReplyJudge | null): void { this.judge = judge; }

  /** Something no event reports changed a light: a reply was seen, or a wait ran out. Works the summary out again and announces it if it differs. */
  reevaluate(sessionId: string): void {
    const rec = this.records.get(sessionId);
    if (rec) this.announceIfChanged(sessionId, rec);
  }

  /** An Antigravity conversation: its own receipts and end notices say what still runs (ReplyWork.ownTasks). */
  followOwnTasks(sessionId: string): void {
    const rec = this.records.get(sessionId);
    if (rec) rec.reply.ownTasks ??= new Map();
  }

  /** A Claude Code conversation: its replies wait for the list of running work, the very first one included. An older version that sends none
   *  says so at its first stop (noteStopRead). */
  expectStopList(sessionId: string): void {
    const rec = this.records.get(sessionId);
    if (rec) rec.reply.sendsList = true;
  }

  sessionIds(): string[] { return [...this.records.keys()]; }

  /** Claude Code's stop hook was read (running-work-tracker.ts): the turn that just ended needs to wait no longer. */
  noteStopRead(sessionId: string, hasList: boolean): void {
    const rec = this.records.get(sessionId);
    if (!rec) return;
    rec.reply.sendsList = hasList;
    rec.reply.stopRead = true;
    rec.reply.listWaitUntil = undefined;
    this.announceIfChanged(sessionId, rec);
  }

  /** The last message's time as read from the saved conversation (a resume). A newer one seen live wins. */
  noteLastMessageAt(sessionId: string, at: number): void {
    const rec = this.records.get(sessionId);
    if (!rec || !Number.isFinite(at) || at <= (rec.reply.lastMessageAt ?? 0)) return;
    rec.reply.lastMessageAt = at;
    this.fireSummary(sessionId); // always: the time is not in the change key, and the "Idle" age must update now
  }

  private messageAt(rec: Rec, timestamp: unknown): number {
    const now = this.now();
    const at = typeof timestamp === 'number' && Number.isFinite(timestamp) ? Math.min(now, timestamp) : now;
    if (at > (rec.reply.lastMessageAt ?? 0)) rec.reply.lastMessageAt = at;
    return at;
  }

  private replyFacts(rec: Rec): ReplyFacts {
    if (rec.facts.working) return WORKING_FACTS;
    const now = this.now();
    const w = rec.reply;
    let held = w.helpers.size > 0;
    let recheckAt: number | undefined;
    const until = (at: number): boolean => { if (at <= now) return false; recheckAt = Math.min(recheckAt ?? at, at); return true; };
    if (!held) for (const startedAt of w.shells.values()) if (startedAt >= w.startedAt) { held = true; break; }
    // The same five minutes for a command as Claude Code's: nothing would end a preview server's hold here either.
    for (const t of w.ownTasks?.values() ?? []) if (!t.command || (t.startedAt >= w.startedAt && until(t.startedAt + COMMAND_HOLD_MS))) held = true;
    const items = (rec.runningWork as RunningWork | undefined)?.items ?? [];
    for (const item of items) {
      if (item.kind === 'agent' || item.kind === 'workflow') held = true;
      else if (item.startedAt !== undefined && item.startedAt >= w.startedAt && until(item.startedAt + COMMAND_HOLD_MS)) held = true;
    }
    // A video still being made is the conversation's own unfinished work: green, then blue when it is there.
    if (rec.mediaJobs.some((j) => j.state === 'making')) held = true;
    const waiting = w.listWaitUntil !== undefined && until(w.listWaitUntil);
    const waking = w.wakeUntil !== undefined && (rec.runningTools.size > 0 || until(w.wakeUntil));
    const reported = rec.facts.reportedAttention;
    return {
      working: false, held, settling: waiting || waking, recheckAt,
      readable: rec.facts.hasHistory && w.fresh && this.askCount(rec) + this.cardCount(rec) === 0 && !w.answer
        && (!reported || reported === 'ok') && this.attentionOf(rec) === 'ok',
      failed: w.failed, announced: w.announced, asking: w.answer === 'asked',
    };
  }

  /** Approvals and passwords that wait. Not a helper's whose hook closed after the turn: the chat shows that card as over.
   *  It stays in `asks` because its menu may still own the message box (holdsMessageBox). */
  private askCount(rec: Rec): number {
    let n = rec.passwordAsks.size;
    for (const a of rec.asks.values()) if (!(a.fromAgent && a.expired && !rec.facts.working)) n++;
    return n;
  }

  /** Cards that halt the conversation besides approvals and passwords. */
  private cardCount(rec: Rec): number {
    return rec.prompts.size + (rec.browserAsk ? 1 : 0) + (mediaAskWaits(rec.mediaAsk) ? 1 : 0) + (rec.nativeStartup?.phase === 'failed' ? 1 : 0);
  }

  /** `cardCount` plus the assistant's "Needs your answer", which halts only once nothing of its own still runs. */
  private haltedCount(rec: Rec): number { return this.cardCount(rec) + (rec.reply.answer === 'raised' && !rec.facts.working ? 1 : 0); }

  private mayNeedYou(rec: Rec): boolean {
    return rec.unreadableSince !== null && this.now() - rec.unreadableSince >= UNREADABLE_AFTER_MS && this.askCount(rec) + rec.prompts.size === 0;
  }

  /** The assistant asked for an answer and has now stopped: red if nothing of its own still runs, its blue words if something does. */
  private settleAnswer(sessionId: string, rec: Rec): void {
    if (rec.reply.answer !== 'asked' || rec.facts.working) return;
    if (!this.judge?.isHolding(sessionId)) {
      rec.reply.answer = 'raised'; rec.alerts++;
      // Also saved as an unseen note: red is memory only, so a restart would lose the question. Silent: the alert is its sound.
      this.judge?.notified(sessionId, NEEDS_ANSWER_LABEL, true);
      return;
    }
    if (this.judge.unseenOf(sessionId)?.label !== NEEDS_ANSWER_LABEL && !rec.reply.answerNoted) { rec.reply.answerNoted = true; this.judge.notified(sessionId, NEEDS_ANSWER_LABEL); }
  }

  private endAnswer(w: ReplyWork): void { w.answer = undefined; w.answerNoted = false; w.answerOver = true; }

  /** The fields a summary push is built from, as one string: equal strings mean no dot can have changed. */
  private summaryKeyOf(sessionId: string, rec: Rec): string {
    const f = rec.facts;
    const reported = f.reportedAttention && f.reportedAttention !== 'ok' ? f.reportedAttention : null;
    // The queue length is not an event (read through the live source); it is in the key so it counts whenever a push is built.
    const live = this.safeLive(sessionId);
    const unseen = this.judge?.unseenOf(sessionId);
    return `${f.working ? 1 : 0}|${this.askCount(rec)}|${this.haltedCount(rec)}|${rec.alerts}|${this.mayNeedYou(rec) ? 1 : 0}|${reported ?? this.attentionOf(rec)}|${f.hasHistory ? 1 : 0}|${rec.started ? 1 : 0}|${live?.queued?.length ?? 0}|${this.judge?.isHolding(sessionId) && !f.working ? 1 : 0}|${unseen ? `${unseen.kind}:${unseen.label ?? ''}` : ''}`;
  }

  /** What the summary shows for attention: another writer's state wins; the computer's "stuck" shows when nothing else is wrong. */
  private attentionOf(rec: Rec): string { return rec.facts.attention !== 'ok' ? rec.facts.attention : rec.stuck ? 'stuck' : 'ok'; }

  private safeLive(sessionId: string): ReturnType<LiveFactsSource> {
    try { return this.liveSource?.(sessionId) ?? null; } catch { return null; }
  }

  /** After anything that may have moved a summary field: announce it if it did. */
  private announceIfChanged(sessionId: string, rec: Rec): void {
    // Judge first: it may mark this very reply unseen, and the light must go green → blue in ONE push.
    if (this.judge) {
      if (rec.reply.answerOver) { rec.reply.answerOver = false; this.judge.answered(sessionId); }
      const facts = this.replyFacts(rec);
      this.judge.settle(sessionId, facts);
      if (rec.reply.fresh && !facts.working && !this.judge.isHolding(sessionId)) rec.reply.fresh = false; // announced, or seen as it landed
      if (rec.reply.failed && !facts.working && !this.judge.isHolding(sessionId)) rec.reply.failed = false; // kept while a helper still runs: amber comes after
      this.settleAnswer(sessionId, rec);
    }
    // No event says "two seconds have passed": one look when they have.
    if (rec.unreadableSince !== null && rec.unreadableTimer === undefined && !this.mayNeedYou(rec)) {
      const wait = Math.max(0, rec.unreadableSince + UNREADABLE_AFTER_MS - this.now());
      if (wait > 0) rec.unreadableTimer = this.setTimer(() => { rec.unreadableTimer = undefined; if (this.records.get(sessionId) === rec) this.announceIfChanged(sessionId, rec); }, wait);
    }
    const key = this.summaryKeyOf(sessionId, rec);
    if (key !== rec.summaryKey) {
      rec.summaryKey = key;
      this.fireSummary(sessionId);
    }
    // Tell session-screens.ts when what it reads FOR changes (same cheap string compare).
    if (this.needListener) {
      const need = this.screenNeedKey(rec);
      if (need !== rec.needKey) {
        rec.needKey = need;
        try { this.needListener(sessionId); } catch (err) { console.warn('[session-record] screen-need listener failed:', String(err)); }
      }
    }
  }

  private screenNeedKey(rec: Rec): string {
    return `${rec.facts.working ? 1 : 0}|${rec.runningTools.size > 0 ? 1 : 0}|${this.liveAskCount(rec)}|${rec.started ? 1 : 0}|${rec.prompts.size}|${rec.asks.size > 0 ? 1 : 0}|${this.holdsMessageBox(rec) ? 1 : 0}`;
  }

  /** Claude Code's menu for an open ask may own the message box, so nothing automated may type. A helper's ask is let through
   *  only while the hook holds it and no turn runs: Claude Code (2.1.327) then draws no menu for a background helper.
   *  Kept or mid-turn helper asks still hold, so safety never rests on the screen reading alone. */
  private holdsMessageBox(rec: Rec): boolean {
    if (rec.passwordAsks.size > 0) return true;
    for (const a of rec.asks.values()) if (!a.fromAgent || a.expired || rec.facts.working) return true;
    return false;
  }

  /** Asks that are really waiting on the person: a kept ask (Claude Code closed its hook) is not, the card the screen draws is a separate matter. */
  private liveAskCount(rec: Rec): number {
    let n = rec.passwordAsks.size;
    for (const a of rec.asks.values()) if (!a.expired) n++;
    return n;
  }

  /**
   * What the computer reads a session's screen FOR. The stuck check runs only while `working && !toolRunning && !asking`.
   * `permissionCard` (live or kept) stops a generic pop-up card: that menu belongs to the permission card.
   * The queue reads `holdsMessageBox`, not `asking`: a background helper's question must not hold queued messages.
   */
  screenNeed(sessionId: string): { working: boolean; toolRunning: boolean; asking: boolean; started: boolean; cards: number; permissionCard: boolean; holdsMessageBox: boolean } | null {
    const rec = this.records.get(sessionId);
    if (!rec) return null;
    return { working: rec.facts.working, toolRunning: rec.runningTools.size > 0, asking: this.liveAskCount(rec) > 0, started: rec.started, cards: rec.prompts.size, permissionCard: rec.asks.size > 0, holdsMessageBox: this.holdsMessageBox(rec) };
  }

  /** Called whenever what `screenNeed` reports changes for a session (and once when the session is dropped). One listener: main/session-screens.ts. */
  onScreenNeedChange(listener: ((sessionId: string) => void) | null): void { this.needListener = listener; }

  /** Create this session's record if it has none (idempotent). A destroyed session's id stays closed. */
  open(sessionId: string): boolean {
    if (typeof sessionId !== 'string' || !sessionId || this.gone.has(sessionId)) return false;
    if (this.records.has(sessionId)) return true;
    const beganAt = this.now();
    this.records.set(sessionId, {
      reply: { beganAt, startedAt: beganAt, helpers: new Set(), shells: new Map(), sendsList: false, stopRead: false, woken: false, fresh: false, failed: false, announced: false },
      epoch: randomBytes(8).toString('hex'),
      headSeq: 0, ring: [], ringBytes: 0, tail: [], tailBytes: 0, pty: { chunks: [], length: 0, base: 0 }, oversize: 0,
      asks: new Map(), passwordAsks: new Set(), prompts: new Map(), promptAt: new Map(), terminalMode: null, compacting: null,
      runningTools: new Map(), agySide: new Map(), started: false, stuck: false, inputBlock: null, inputBlockSeen: false, unreadableSince: null, alerts: 0, browserAsk: null, mediaAsk: null, mediaJobs: [], hookPermissionMode: null, modelEverLoaded: false,
      facts: {
        working: false, attention: 'ok', reportedAttention: null, hasHistory: false,
        lastActivityAt: this.now(), permissionMode: null, model: null, modelState: null,
      },
      progressAt: 0, seen: new Set(), summaryKey: '', needKey: '', sends: new Set(), uncertainSends: new Set(), sendsLetGo: false, lastSendAt: 0, lastTurnEndAt: 0, inputTakenAt: 0, inputTick: 0, userTick: 0, sending: 0, queueDelivered: 0, queueDeliveredAt: 0,
    });
    // A session appearing is a summary change (the strip learns it exists as "idle, no history").
    this.announceIfChanged(sessionId, this.records.get(sessionId)!);
    return true;
  }

  /** A session was created (or resumed): a brand-new record with a new epoch. Reopens an id that had ended. */
  begin(sessionId: string): void {
    this.gone.delete(sessionId);
    this.open(sessionId);
  }

  has(sessionId: string): boolean { return this.records.has(sessionId); }

  /** The session ended: its record is gone, and a late event cannot bring it back. */
  drop(sessionId: string): void {
    const existed = this.records.delete(sessionId);
    this.judge?.forget(sessionId);
    if (existed) {
      this.fireSummary(sessionId);
      try { this.needListener?.(sessionId); } catch (err) { console.warn('[session-record] screen-need listener failed:', String(err)); }
    }
    this.gone.add(sessionId);
    if (this.gone.size > TOMBSTONES_MAX) {
      const oldest = this.gone.values().next().value;
      if (oldest !== undefined) this.gone.delete(oldest);
    }
  }

  /** Quit teardown. */
  clear(): void { this.records.clear(); this.gone.clear(); }

  /**
   * Record one session-scoped push: number it, put it in the ring and fold it into the live facts.
   * Returns its sequence number, or null when the session has ended (nothing is recorded).
   */
  note(sessionId: string, type: string, payload: unknown): number | null {
    if (!this.open(sessionId)) return null;
    const rec = this.records.get(sessionId)!;
    const seq = ++rec.headSeq;
    const at = this.now();
    rec.facts.lastActivityAt = at;
    const modeBefore = rec.facts.permissionMode;
    this.fold(rec, type, payload);
    if (rec.facts.permissionMode && rec.facts.permissionMode !== modeBefore) this.modeListener?.(sessionId, rec.facts.permissionMode);
    this.announceIfChanged(sessionId, rec);
    // A password ask is announced and re-announced by the broker; the ring never holds its command line.
    if (type === 'hook:event' && asObject(payload).type === 'PasswordRequest') return seq;
    const bytes = estimateSize(payload);
    if (bytes > this.maxBytes) { rec.oversize++; return seq; }
    this.noteTail(rec, type, payload, bytes);
    rec.ring.push({ seq, type, at, bytes, payload });
    rec.ringBytes += bytes;
    // Drop the oldest until both bounds hold.
    let drop = 0;
    while (drop < rec.ring.length && (rec.ring.length - drop > this.maxEvents || rec.ringBytes > this.maxBytes)) {
      rec.ringBytes -= rec.ring[drop].bytes;
      drop++;
    }
    if (drop > 0) rec.ring.splice(0, drop);
    return seq;
  }

  /**
   * Keep a transcript push in the fill tail, merging a streaming part's deltas into ONE entry (the ring cannot hold a long
   * answer, and the part still streaming is not on disk). The entry keeps the FIRST delta's uuid, the same one the disk
   * copy carries, so the reducer's uuid check skips the page's copy instead of drawing it twice.
   */
  private noteTail(rec: Rec, type: string, payload: unknown, bytes: number): void {
    // Dividers are not on disk, so they ride the tail in order. Their ids are deterministic, so a screen draws each once.
    const dividerLive = type === 'session:live' && TAIL_LIVE_KINDS.has(String(asObject(payload).kind));
    if (type !== 'transcript:event' && !dividerLive) return;
    const e = asObject(payload);
    const d = asObject(e.data);
    const last = rec.tail[rec.tail.length - 1];
    const mergeable = type === 'transcript:event' && typeof d.text === 'string' && d.partId && !d.parentAgentToolUseId
      && (e.type === 'assistant-text' || (e.type === 'assistant-thinking'));
    if (mergeable && last && last.type === type) {
      const l = asObject(last.payload);
      const ld = asObject(l.data);
      if (l.type === e.type && l.sessionId === e.sessionId && ld.partId === d.partId && typeof ld.text === 'string' && !ld.parentAgentToolUseId) {
        // Clone once (the object is the very one the windows and phones were handed), then grow the clone.
        if (!last.owned) { last.payload = { ...l, data: { ...ld } }; last.owned = true; }
        const grown = asObject(asObject(last.payload).data);
        grown.text = ld.text + d.text;
        last.bytes += d.text.length;
        rec.tailBytes += d.text.length;
        this.trimTail(rec);
        return;
      }
    }
    rec.tail.push({ type, payload, bytes, owned: false });
    rec.tailBytes += bytes;
    this.trimTail(rec);
  }

  /** Keep the tail inside its bounds by dropping from the FRONT up to the next user message, so it starts at a turn. */
  private trimTail(rec: Rec): void {
    while (rec.tail.length > 1 && (rec.tail.length > TAIL_MAX_ENTRIES || rec.tailBytes > TAIL_MAX_BYTES)) {
      let cut = 1;
      for (let i = 1; i < rec.tail.length; i++) {
        const t = rec.tail[i];
        if (t.type === 'transcript:event' && asObject(t.payload).type === 'user-message') { cut = i; break; }
      }
      for (let i = 0; i < cut; i++) rec.tailBytes -= rec.tail[i].bytes;
      rec.tail.splice(0, cut);
    }
  }

  /**
   * The transcript FILE changed under the session (/clear or /resume): the fill tail starts over, or a late screen would
   * replay pre-clear messages (the record sees no /clear event). The ring is untouched.
   */
  startNewTranscript(sessionId: string): void {
    const rec = this.records.get(sessionId);
    if (!rec) return;
    // The "cleared" divider and the file rotation arrive in either order: a divider at the very end of the tail is this clear's, so keep it.
    const lastEntry = rec.tail[rec.tail.length - 1];
    const keep = lastEntry && lastEntry.type === 'session:live' && asObject(lastEntry.payload).kind === 'clear' ? [lastEntry] : [];
    rec.tail = keep;
    rec.tailBytes = keep.reduce((n, t) => n + t.bytes, 0);
  }

  /** The recent transcript, merged, in order: what a screen that opens now applies first, as live events. */
  fillTail(sessionId: string): Array<{ type: string; payload: unknown }> {
    return (this.records.get(sessionId)?.tail ?? []).map((t) => ({ type: t.type, payload: t.payload }));
  }

  /**
   * Append terminal output and answer the stream's `epoch` and the chunk's `offset`, so a phone can say how far it has drawn.
   * A list of chunks, not one string: an append must not re-copy the whole buffer.
   */
  notePty(sessionId: string, data: string): { epoch: string; offset: number } | null {
    if (!this.open(sessionId)) return null;
    const rec = this.records.get(sessionId)!;
    const pty = rec.pty;
    const offset = pty.base + pty.length;
    // An empty chunk adds nothing to a replay but WOULD add an array entry; the live push still goes out unchanged.
    if (data.length > 0) {
      const last = pty.chunks.length - 1;
      if (last >= 0 && pty.chunks[last].length < PTY_CHUNK_COALESCE_BELOW) pty.chunks[last] += data;
      else pty.chunks.push(data);
      pty.length += data.length;
      // Trim WHOLE chunks off the head back under the cap; the cut lands on a chunk boundary, so the window can hold
      // slightly less than the cap, and a replay is less likely to start mid-escape-sequence.
      while (pty.length > PTY_STREAM_UNITS && pty.chunks.length > 1) {
        const dropped = pty.chunks.shift()!.length;
        pty.length -= dropped;
        pty.base += dropped;
      }
      // One chunk bigger than the whole cap cannot be dropped without losing everything: trim its tail instead.
      if (pty.length > PTY_STREAM_UNITS) {
        const only = pty.chunks[0];
        pty.base += only.length - PTY_STREAM_UNITS;
        pty.chunks[0] = only.slice(only.length - PTY_STREAM_UNITS);
        pty.length = pty.chunks[0].length;
      }
    }
    return { epoch: rec.epoch, offset };
  }

  /**
   * The terminal bytes a phone is missing. `have` is what it says it has drawn ({epoch, units}). A matching epoch and a
   * position still inside the window gets exactly the units past it; anything else (a new stream, a position trimmed away)
   * gets the whole window and `reset: true` when it had drawn something it cannot continue, so it clears its screen first.
   */
  ptyFrom(sessionId: string, have?: { epoch?: string; units?: number } | null): { epoch: string; offset: number; data: string; reset: boolean } | null {
    const rec = this.records.get(sessionId);
    if (!rec) return null;
    const { pty } = rec;
    const total = pty.base + pty.length;
    let from = pty.base;
    let reset = false;
    let continuing = false;
    if (have && have.epoch === rec.epoch && typeof have.units === 'number' && have.units >= pty.base && have.units <= total) {
      from = have.units;
      continuing = true;
    } else reset = !!have && typeof have.epoch === 'string';
    let skip = from - pty.base;
    const parts: string[] = [];
    for (const chunk of pty.chunks) {
      if (skip >= chunk.length) { skip -= chunk.length; continue; }
      parts.push(skip > 0 ? chunk.slice(skip) : chunk);
      skip = 0;
    }
    let data = parts.join('');
    // Once trimmed, the window can start inside a colour or title code, whose tail a screen drawing from here would
    // print as text. Start at the next line or code instead; `offset` moves with it, so positions stay true.
    if (!continuing && from > 0) {
      const at = data.slice(0, PTY_HEAD_SEARCH_UNITS).search(/[\n\x1b]/);
      if (at >= 0) {
        const cut = data[at] === '\n' ? at + 1 : at;
        data = data.slice(cut);
        from += cut;
      }
    }
    return { epoch: rec.epoch, offset: from, data, reset };
  }

  /** A message with this id was accepted (by the native host, or the terminal write): see sendOutcomes. */
  noteSend(sessionId: string, sendId: unknown): void {
    if (!isSendId(sendId)) return;
    const rec = this.records.get(sessionId);
    if (!rec) return;
    rec.uncertainSends.delete(sendId);
    rec.lastSendAt = Date.now(); rec.inputTakenAt = rec.lastSendAt; rec.inputTick = ++orderTick;
    rec.sends.add(sendId);
    if (rec.sends.size > SENDS_MAX) {
      const oldest = rec.sends.values().next().value;
      if (oldest !== undefined) rec.sends.delete(oldest);
      rec.sendsLetGo = true;
    }
  }

  /** Text was typed (with Enter) straight into this session's terminal and the write was accepted: it is on its way into Claude and no user line shows it yet. Never sends anything. */
  noteInputTaken(sessionId: string): void {
    const rec = this.records.get(sessionId); if (!rec) return;
    rec.inputTakenAt = Date.now(); rec.inputTick = ++orderTick;
  }

  /**
   * A send has passed its entry check and is being taken (a queued send still does its disk work and answers later). Returns the call that says it is over. WHY (run 19): a move that looked at "is anything on its way in" in
   * that gap saw nothing, handed the chat over and ended the session; the message was then accepted by a session that no longer existed.
   */
  beginSend(sessionId: string): () => void {
    const rec = this.records.get(sessionId); if (!rec) return () => undefined;
    rec.sending++;
    let over = false;
    return () => { if (over) return; over = true; rec.sending = Math.max(0, rec.sending - 1); };
  }

  /** A direct send may have entered Claude even when its acknowledgment never arrives. */
  noteSendPending(sessionId: string, sendId: unknown): boolean {
    if (!isSendId(sendId)) return false;
    const rec = this.records.get(sessionId);
    if (!rec || rec.sends.has(sendId) || rec.uncertainSends.has(sendId)) return false;
    rec.uncertainSends.add(sendId);
    rec.lastSendAt = Date.now(); rec.inputTakenAt = rec.lastSendAt; rec.inputTick = ++orderTick;
    if (rec.uncertainSends.size > SENDS_MAX) {
      const oldest = rec.uncertainSends.values().next().value;
      if (oldest !== undefined) rec.uncertainSends.delete(oldest);
      rec.sendsLetGo = true;
    }
    return true;
  }

  /** Only a proven pre-effect refusal may change uncertainty into non-receipt. */
  noteSendRefused(sessionId: string, sendId: unknown): void {
    if (isSendId(sendId)) this.records.get(sessionId)?.uncertainSends.delete(sendId);
  }

  /**
   * What the record can say about sends a phone has no echo for. `epoch` is the one the phone last filled this session at: the record is in memory,
   * so a different epoch means the computer restarted (or the session was recreated) and everything before is unknown, not "not received".
   */
  sendOutcomes(sessionId: string, ids: readonly unknown[], epoch?: unknown): { epoch: string | null; outcomes: Record<string, SendOutcome> } {
    const rec = this.records.get(sessionId);
    const outcomes: Record<string, SendOutcome> = {};
    const known = !!rec && typeof epoch === 'string' && epoch === rec.epoch;
    for (const id of ids) {
      if (!isSendId(id)) continue;
      outcomes[id] = !rec || !known ? 'unknown' : rec.sends.has(id) ? 'received' : rec.uncertainSends.has(id) || rec.sendsLetGo ? 'unknown' : 'not-received';
    }
    return { epoch: rec?.epoch ?? null, outcomes };
  }

  /** A window relayed this session's attention state (remote:attention-changed). */
  noteReportedAttention(sessionId: string, state: string): void {
    if (!this.open(sessionId)) return;
    const rec = this.records.get(sessionId)!;
    rec.facts.reportedAttention = state;
    this.announceIfChanged(sessionId, rec);
  }

  /** The conversation already has messages on disk. Without this `hasHistory` counts only live events, and a resumed chat shows gray. */
  noteHistory(sessionId: string): void {
    const rec = this.records.get(sessionId);
    if (!rec || rec.facts.hasHistory) return;
    rec.facts.hasHistory = true;
    this.announceIfChanged(sessionId, rec);
  }

  epochOf(sessionId: string): string | null { return this.records.get(sessionId)?.epoch ?? null; }
  headSeq(sessionId: string): number { return this.records.get(sessionId)?.headSeq ?? 0; }
  /** Sequence number of the oldest event still held, or null when the ring is empty. */
  oldestSeq(sessionId: string): number | null { return this.records.get(sessionId)?.ring[0]?.seq ?? null; }
  events(sessionId: string): readonly RecordedEvent[] { return this.records.get(sessionId)?.ring ?? []; }

  /**
   * Can a client that last saw `{epoch, seq}` be sent only what it missed? Otherwise (other epoch, a gap, a future seq):
   * a fresh page.
   */
  resume(sessionId: string, have: { epoch?: string; seq?: number } | null | undefined): ResumeDecision | null {
    const rec = this.records.get(sessionId);
    if (!rec) return null;
    const base = { epoch: rec.epoch, headSeq: rec.headSeq };
    if (!have || have.epoch !== rec.epoch || typeof have.seq !== 'number' || !Number.isFinite(have.seq)) return { resume: 'page', ...base };
    if (have.seq > rec.headSeq) return { resume: 'page', ...base };
    if (have.seq === rec.headSeq) return { resume: 'events', ...base, events: [] };
    const oldest = rec.ring[0]?.seq;
    // Everything after have.seq must still be held: have.seq + 1 >= oldest. (An oversize event leaves a gap.)
    if (oldest === undefined || have.seq + 1 < oldest) return { resume: 'page', ...base };
    const events = rec.ring.filter((e) => e.seq > have.seq!);
    // Check the count too: an oversize event is numbered but not kept, so a hole can sit in the MIDDLE.
    if (events[0]?.seq !== have.seq + 1 || events.length !== rec.headSeq - have.seq) return { resume: 'page', ...base };
    return { resume: 'events', ...base, events };
  }

  /** Every ask still waiting, as the full events (cards can be drawn from them). */
  openAsks(sessionId: string): unknown[] {
    const rec = this.records.get(sessionId);
    return rec ? [...rec.asks.values()].map((a) => a.event) : [];
  }

  /**
   * The asks as events a screen can replay: each ask's request, and for one Claude Code closed its hook on (its own menu
   * may still wait) the same 'hook-closed' expiry the screen heard live, so the card comes back "kept" rather than live.
   */
  asksForFill(sessionId: string): unknown[] {
    const rec = this.records.get(sessionId);
    if (!rec) return [];
    const out: unknown[] = [];
    for (const [id, ask] of rec.asks) {
      out.push(ask.event);
      if (ask.expired) out.push({ type: 'PermissionExpired', sessionId, payload: { _requestId: id, _reason: 'hook-closed' }, timestamp: this.now() });
    }
    return out;
  }

  /** A compaction is waiting for its summary line (the host watches that it does not wait forever). */
  isCompacting(sessionId: string, operationId?: string): boolean {
    const pending = this.records.get(sessionId)?.compacting;
    return !!pending && (operationId === undefined || pending.id === operationId);
  }

  /** The Browser card open for this conversation, or null (session-live.ts publishes only a change). */
  browserAskOf(sessionId: string): BrowserPrompt | null { return this.records.get(sessionId)?.browserAsk ?? null; }
  mediaAskOf(sessionId: string): MediaAskFact | null { return this.records.get(sessionId)?.mediaAsk ?? null; }
  mediaJobsOf(sessionId: string): MediaJobFact[] { return this.records.get(sessionId)?.mediaJobs ?? []; }
  /** The tool NAME of a started, unfinished call, else undefined. The name, not just "open": another tool's call id
   *  (a Bash call's) must not be usable to claim a media call. */
  toolNameOf(sessionId: string, toolUseId: string): string | undefined { return this.records.get(sessionId)?.runningTools.get(toolUseId); }
  hookPermissionModeOf(sessionId: string): string | null { return this.records.get(sessionId)?.hookPermissionMode ?? null; }

  /** The cards open now, with when each was raised: checked against the terminal and against later activity. */
  openPrompts(sessionId: string): Array<{ promptId: string; title: string; at: number }> {
    const rec = this.records.get(sessionId);
    return rec ? [...rec.prompts.values()].map((p) => ({ promptId: p.promptId, title: p.title, at: rec.promptAt.get(p.promptId) ?? 0 })) : [];
  }

  /** Destin, watching deck W-13: full parity. The open card's own words and buttons, so an answer from another device is checked against THIS device's card, never what that device claims. */
  promptOf(sessionId: string, promptId: string): { promptId: string; title: string; buttons: Array<{ label: string; input: string; submitInput?: string; pick?: { signature: string; index: number } }> } | null {
    const p = this.records.get(sessionId)?.prompts.get(promptId) as unknown as { promptId: string; title: string; buttons?: unknown } | undefined;
    return p && Array.isArray(p.buttons) ? (p as never) : null;
  }
  /** The open ask (permission, question or plan) with this request id, as its recorded event, or null when it is gone (answered or expired). */
  askEventOf(sessionId: string, requestId: string): unknown | null { return this.records.get(sessionId)?.asks.get(requestId)?.event ?? null; }

  /** The open cards as the events that raised them, for telling a screen again. */
  openPromptEvents(sessionId: string): SessionLive[] { return [...this.records.get(sessionId)?.prompts.values() ?? []]; }

  /** Is this card already open? (The host publishes a card once however many screens report it.) */
  hasPrompt(sessionId: string, promptId: string): boolean { return !!this.records.get(sessionId)?.prompts.has(promptId); }

  /**
   * The live facts a screen that opens NOW must be handed, as the events it would have received.
   * Kept here because the ring is trimmed: a spinner raised long ago would be gone from it while still true.
   */
  liveFill(sessionId: string): Array<{ type: string; payload: unknown }> {
    const rec = this.records.get(sessionId);
    if (!rec) return [];
    const out: Array<{ type: string; payload: unknown }> = [];
    if (rec.sessionContext) out.push({ type: 'native:session-context', payload: { sessionId, context: rec.sessionContext } });
    if (rec.facts.model) out.push({ type: 'session:live', payload: { sessionId, kind: 'model', model: rec.facts.model } });
    // Antigravity says these only when they change. Its mode never becomes `permissionMode`: see agy-model-types.ts.
    for (const kind of AGY_LASTING) { const update = rec.agySide.get(kind); if (update) out.push({ type: 'agy:side-update', payload: { sessionId, update } }); }
    if (rec.nativeStartup) out.push({ type: 'session:live', payload: { sessionId, kind: 'native-startup', state: rec.nativeStartup } });
    if (rec.terminalMode) out.push({ type: 'session:permission-mode', payload: { sessionId, mode: rec.terminalMode } });
    // The host pushes model state only on change, so replay it. A screen latches "was loaded" from a 'loaded' push, so send one
    // first for a model that has since slept: that shows Reload instead of a permanent "loading".
    if (rec.facts.modelState) {
      const ms = rec.facts.modelState;
      if (rec.modelEverLoaded && ms.state !== 'loaded') out.push({ type: 'native:model-state', payload: { sessionId, ...ms, state: 'loaded', loadedBytes: null } });
      out.push({ type: 'native:model-state', payload: { sessionId, ...ms } });
    }
    for (const p of rec.prompts.values()) out.push({ type: 'session:live', payload: p });
    if (rec.compacting) out.push({ type: 'session:live', payload: { sessionId, kind: 'compact-start', ...rec.compacting } });
    if (rec.stuck) out.push({ type: 'session:live', payload: { sessionId, kind: 'attention', state: 'stuck' } });
    if (rec.queueSnapshot) out.push({type:'session:live',payload:{sessionId,...rec.queueSnapshot}});
    if (rec.browserAsk) out.push({ type: 'session:live', payload: { sessionId, kind: 'browser-ask', prompt: rec.browserAsk } });
    if (rec.mediaAsk) out.push({ type: 'session:live', payload: { sessionId, kind: 'media-ask', ask: rec.mediaAsk } });
    if (rec.limitResume !== undefined) out.push({ type: 'session:live', payload: { sessionId, kind: 'limit-resume', limit: rec.limitResume } });
    if (rec.mediaJobs.length) out.push({ type: 'session:live', payload: { sessionId, kind: 'media-jobs', jobs: rec.mediaJobs } });
    for (const [toolUseId, progress] of rec.workflows ?? []) out.push({ type: 'session:live', payload: { sessionId, kind: 'workflow', toolUseId, progress } });
    if (rec.runningWork) out.push({ type: 'session:live', payload: { sessionId, kind: 'running-work', work: rec.runningWork } });
    if (rec.inputBlockSeen) out.push({ type: 'session:live', payload: { sessionId, kind: 'input-block', block: rec.inputBlock } });
    return out;
  }

  /**
   * Is a reply being written or about to be, and is anything waiting to be sent? WHY more than `working` (a move must never cut a reply): `working` is only set once the turn's first line is folded, so it reads false (a) between
   * a send being accepted and its line being recorded, which `lastSendAt` covers for a few seconds until a turn ends, and (b) while messages wait behind a card or pop-up, which `queued` says.
   */
  readonly #why = new Map<string, string>();
  /** Which of busy()'s reasons held at its last reading, for the log ('' = none). */
  busyWhy(sessionId: string): string { this.busy(sessionId); return this.#why.get(sessionId) ?? ''; }
  /** A message the queue shows as "Unconfirmed": it may have reached the chat, so it cannot go along with a move. */
  unsure(sessionId: string): boolean { return !!(this.records.get(sessionId)?.queueSnapshot as { queue?: Array<{ status?: string }> } | undefined)?.queue?.some((q) => q.status === 'uncertain'); }
  busy(sessionId: string, now = Date.now()): { reply: boolean; waiting: boolean } {
    const rec = this.records.get(sessionId);
    if (!rec) return { reply: false, waiting: false };
    const inFlight = rec.lastSendAt > rec.lastTurnEndAt && now - rec.lastSendAt < SEND_IN_FLIGHT_MS;
    // WHY an open permission question, password question or pop-up counts as a reply still running: the person has not answered it, and a move now would lose it (it lives only in this device's session). Usually `working` is
    // already true then (the turn has not ended), but a question kept open after its turn, or a pop-up between turns, must hold the move too: a waiting move, never a lost prompt.
    // WHY a question asked before the chat starts does not count: nothing is being written, and the computer the chat moves to asks its own.
    const asking = rec.asks.size > 0 || rec.passwordAsks.size > 0 || [...rec.prompts.values()].some((p) => !START_QUESTION_TITLES.has(p.title));
    // WHY not tied to turn ends: input newer than the last user line recorded is on its way into Claude, whatever the turns around it did
    const inputOnItsWay = rec.inputTick > rec.userTick && now - rec.inputTakenAt < SEND_IN_FLIGHT_MS;
    // WHY the queue's own counts too (run 19): a message queued behind a long reply was noted when it was queued, so the cap above had run out by the time Claude was handed it; and once handed over it is hidden from the queue list until its
    // line arrives. Handed over and not yet recorded counts from the moment it was handed over, within the same cap; one still waiting for its turn is "waiting", as a native chat's queued message is.
    const handedOver = rec.queueDelivered > 0 && now - rec.queueDeliveredAt < SEND_IN_FLIGHT_MS;
    const stillWaiting = (Number((rec.queueSnapshot as { pending?: { waiting?: number } } | undefined)?.pending?.waiting) || 0) > 0;
    // WHY "not sent" does not count: it is on its way nowhere. A built-in chat marks it `paused`; Claude Code's queue says `held` (its `paused` also means the whole queue is stopped).
    const notSent = new Set(((rec.queueSnapshot as { queue?: Array<{ queueId: string; status?: string; paused?: boolean; held?: boolean }> } | undefined)?.queue ?? []).filter((q) => q.held || (q.status === undefined && q.paused)).map((q) => q.queueId));
    // WHY no time limit (mesh move rebuild, step 3): a message the queue shows as "Unconfirmed" stays not proven until it is found or the person presses Check Delivery or Dismiss on that row. It used to stop counting after 10 s.
    const unconfirmed = !!(rec.queueSnapshot as { queue?: Array<{ status?: string }> } | undefined)?.queue?.some((q) => q.status === 'uncertain');
    const why = Object.entries({ turn: rec.facts.working, 'just-sent': inFlight, 'input-on-its-way': inputOnItsWay, 'handed-over': handedOver && !unconfirmed, sending: rec.sending > 0, question: asking }).filter(([, on]) => on).map(([name]) => name);
    this.#why.set(sessionId, why.join(','));
    return { reply: why.length > 0, waiting: unconfirmed || (this.facts(sessionId)?.queued.some((id) => !notSent.has(id)) ?? false) || stillWaiting };
  }

  facts(sessionId: string): SessionFacts | null {
    const rec = this.records.get(sessionId);
    if (!rec) return null;
    let host: ReturnType<LiveFactsSource> = null;
    try { host = this.liveSource?.(sessionId) ?? null; } catch { host = null; }
    return {
      ...rec.facts,
      permissionMode: host?.permissionMode ?? rec.facts.permissionMode,
      // Includes the media money card (cardCount). liveAskCount leaves it out: that steers terminal-menu reading, and this card draws none.
      awaitingCount: this.askCount(rec) + this.haltedCount(rec),
      queued: host?.queued ?? [],
    };
  }

  summary(sessionId: string): SessionSummary | null {
    const f = this.facts(sessionId);
    if (!f) return null;
    const reported = f.reportedAttention && f.reportedAttention !== 'ok' ? f.reportedAttention : null;
    const rec = this.records.get(sessionId)!;
    const unseen = this.judge?.unseenOf(sessionId);
    const halted = this.haltedCount(rec);
    // A card in the way is what the light is about; the assistant's words would describe something else.
    const note = f.awaitingCount === 0 ? (unseen?.kind === 'note' ? unseen.label : undefined)
      : f.awaitingCount === 1 && rec.reply.answer === 'raised' && !f.working ? NEEDS_ANSWER_LABEL : undefined;
    return {
      alerts: rec.alerts, ...(halted ? { haltedCount: halted } : {}), ...(this.mayNeedYou(rec) ? { mayNeedYou: true } : {}),
      ...(unseen?.kind === 'failure' ? { failed: true } : {}), ...(note ? { note } : {}),
      working: f.working, awaitingCount: f.awaitingCount, attention: reported ?? this.attentionOf(rec),
      hasHistory: f.hasHistory, queuedCount: f.queued.length, started: rec.started,
      ...(this.judge ? { holding: !f.working && this.judge.isHolding(sessionId), ready: !!unseen && unseen.kind !== 'failure' } : {}),
      lastMessageAt: rec.reply.lastMessageAt ?? rec.reply.beganAt,
    };
  }

  summaries(): Record<string, SessionSummary> {
    const out: Record<string, SessionSummary> = {};
    for (const id of this.records.keys()) {
      const s = this.summary(id);
      if (s) out[id] = s;
    }
    return out;
  }

  /** What the record holds right now (the memory measurement and the inspection tests read this). */
  stats(): { sessions: number; events: number; ringBytes: number; openAsks: number; tailEntries: number; tailBytes: number; ptyUnits: number } {
    let events = 0, ringBytes = 0, openAsks = 0, tailEntries = 0, tailBytes = 0, ptyUnits = 0;
    for (const r of this.records.values()) {
      events += r.ring.length; ringBytes += r.ringBytes; openAsks += r.asks.size;
      tailEntries += r.tail.length; tailBytes += r.tailBytes; ptyUnits += r.pty.length;
    }
    return { sessions: this.records.size, events, ringBytes, openAsks, tailEntries, tailBytes, ptyUnits };
  }

  // --- folding events into live facts ---------------------------------------------------------
  // The dots are drawn from this summary, so each rule must reach the same answer as the renderer's chat reducer.
  // Pinned by tests/session-attention.test.tsx, which feeds each event to both and compares after every step.

  private endTurn(rec: Rec, terminalTimestamp?: number): void {
    // chat-reducer endTurn(): turn over, attention back to ok, orphaned asks failed.
    rec.facts.working = false;
    rec.lastTurnEndAt = Date.now();
    rec.facts.attention = 'ok';
    rec.runningTools.clear();
    // "May be stuck" cannot outlive its turn, whoever said it (the computer's reading, or a window's relay of it).
    rec.stuck = false;
    if (rec.facts.reportedAttention === 'stuck') rec.facts.reportedAttention = null;
    // A helper's live ask survives: it runs on after the turn that hired it. A kept one is over with the turn.
    for (const [id, a] of rec.asks) if (!a.fromAgent || a.expired) rec.asks.delete(id);
    rec.passwordAsks.clear();
    if (typeof terminalTimestamp === 'number') rec.progressAt = Math.max(rec.progressAt, terminalTimestamp);
    rec.reply.wakeUntil = undefined;
    rec.reply.listWaitUntil = undefined;
    rec.reply.fresh = false; // only a normal end makes it true (turn-complete)
  }

  /** A turn began: what the last one was waiting for no longer matters. `at` only when the PERSON started it. */
  private startTurn(rec: Rec, at?: number): void {
    const w = rec.reply;
    w.stopRead = false; w.woken = false; w.wakeUntil = undefined; w.listWaitUntil = undefined; w.fresh = false; w.failed = false; w.errorReply = false; w.announced = false;
    if (at !== undefined) { w.startedAt = at; this.endAnswer(w); } // the person spoke: that is the answer
  }

  /** Activity with no turn running: only a finished background task that Claude Code is now answering explains it. */
  private noteActivity(rec: Rec): void {
    if (!rec.facts.working && rec.reply.woken) rec.reply.wakeUntil = this.now() + WAKE_TURN_MS;
  }

  private firstTime(rec: Rec, uuid: unknown): boolean {
    // chat-reducer seenUuids: a replayed event is applied once.
    if (typeof uuid !== 'string' || !uuid) return true;
    if (rec.seen.has(uuid)) return false;
    rec.seen.add(uuid);
    if (rec.seen.size > SEEN_UUIDS_MAX) {
      const oldest = rec.seen.values().next().value;
      if (oldest !== undefined) rec.seen.delete(oldest);
    }
    return true;
  }

  private fold(rec: Rec, type: string, payload: unknown): void {
    const f = rec.facts;
    if (type === 'agy:side-update') { this.foldAgySide(rec, asObject(asObject(payload).update)); return; }
    if (type === 'native:session-context') { rec.sessionContext = asObject(payload).context ?? null; return; }
    if (type === 'native:permission-mode') {
      const mode = asObject(payload).mode;
      if (typeof mode === 'string') f.permissionMode = mode;
      return;
    }
    if (type === 'native:model-state') {
      const p = asObject(payload);
      f.modelState = {
        state: String(p.state ?? ''), modelId: typeof p.modelId === 'string' ? p.modelId : null,
        sizeBytes: typeof p.sizeBytes === 'number' ? p.sizeBytes : null, loadedBytes: typeof p.loadedBytes === 'number' ? p.loadedBytes : null,
        ...(typeof p.loadExpectedMs === 'number' ? { loadExpectedMs: p.loadExpectedMs } : {}),
      };
      if (f.modelState.state === 'loaded') rec.modelEverLoaded = true;
      return;
    }
    if (type === 'hook:event') {
      rec.started = true;
      const hookMode = asObject(asObject(payload).payload).permission_mode;
      if (typeof hookMode === 'string' && hookMode) rec.hookPermissionMode = hookMode;
      this.foldHook(rec, asObject(payload));
      return;
    }
    // A Claude Code session's mode, read from its terminal: the same fact as native:permission-mode.
    if (type === 'session:permission-mode') {
      const mode = asObject(payload).mode;
      if (typeof mode === 'string') { f.permissionMode = mode; rec.terminalMode = mode; }
      return;
    }
    if (type === 'specialists:event') {
      const run = asObject(asObject(payload).run);
      if (typeof run.childId !== 'string') return;
      if (run.status === 'running') rec.reply.helpers.add(run.childId); else rec.reply.helpers.delete(run.childId);
      return;
    }
    if (type === 'native:shell-event') {
      const run = asObject(asObject(payload).run);
      if (typeof run.shellId !== 'string') return;
      // A command restored from an earlier launch belongs to no reply of this one, and one the assistant was reminded of holds nothing.
      if (run.status === 'running' && !run.restored && !run.stillRunningNoticed && typeof run.startedAt === 'number') rec.reply.shells.set(run.shellId, run.startedAt);
      else rec.reply.shells.delete(run.shellId);
      return;
    }
    if (type === 'session:live') { this.foldLive(rec, asObject(payload) as Record<string, any>); return; }
    if (type !== 'transcript:event') return;

    const ev = asObject(payload);
    const d = asObject(ev.data);
    const stamped = !!d.parentAgentToolUseId;
    switch (ev.type) {
      case 'user-message':
        // A picture sent with no words is text '' plus its files, and still starts a turn.
        if ((!d.text && !(Array.isArray(d.attachedFiles) && d.attachedFiles.length) && !(Array.isArray(d.attachments) && d.attachments.length)) || stamped || !this.firstTime(rec, ev.uuid)) return;
        rec.userTick = ++orderTick;   // the line the input was waiting for is recorded
        rec.queueDelivered = 0; rec.queueDeliveredAt = 0;   // a queued message's line has arrived (the next snapshot recounts any other)
        f.hasHistory = true;
        if (d.slashCommand) return; // a slash command starts no turn (reducer)
        // See SessionFacts.humanUserUuid. Nothing replays old events through here; a replay path would have to gate this.
        if (isHumanUserMessage(ev)) f.humanUserUuid = ev.uuid;
        // An `injected` notice is not the person's message: commands started for their question must keep holding the light.
        this.startTurn(rec, d.injected ? undefined : this.messageAt(rec, ev.timestamp));
        f.working = true;
        f.turnUserUuid = typeof ev.uuid === 'string' ? ev.uuid : undefined;
        f.attention = 'ok';
        return;
      case 'skill-invoked':
        if (!this.firstTime(rec, ev.uuid)) return;
        this.startTurn(rec, this.messageAt(rec, ev.timestamp));
        rec.userTick = ++orderTick;
        f.hasHistory = true; f.working = true; f.attention = 'ok';
        f.turnUserUuid = typeof ev.uuid === 'string' ? ev.uuid : undefined;
        return;
      case 'assistant-text':
        if (stamped) return;
        if (!this.firstTime(rec, ev.uuid)) return;
        this.messageAt(rec, ev.timestamp);
        this.noteActivity(rec);
        rec.reply.errorReply = typeof d.apiError === 'string';
        if (!f.working && rec.reply.woken) rec.reply.fresh = true; // it said something new, even if its end is never recorded
        f.hasHistory = true;
        f.attention = 'ok';
        if (typeof d.model === 'string' && d.model && d.model !== '<synthetic>') f.model = d.model;
        return;
      case 'assistant-thinking': {
        if (d.turnStarted) { this.startTurn(rec); f.working = true; f.attention = 'ok'; return; }
        if (!stamped) this.noteActivity(rec);
        if (d.text) { f.hasHistory = true; f.attention = 'ok'; return; }
        if (d.toolPreparing) f.attention = 'ok';
        // A textless event is a lifecycle heartbeat (the reducer's TRANSCRIPT_THINKING_HEARTBEAT).
        if (d.usageProgress) {
          // A progress reading older than what a heartbeat or turn end already fenced changes nothing.
          if (typeof ev.timestamp !== 'number' || ev.timestamp <= rec.progressAt) return;
        }
        if (typeof ev.timestamp === 'number' && ev.timestamp > rec.progressAt) rec.progressAt = ev.timestamp;
        if (d.stalled && f.attention !== 'stalled') {
          rec.alerts++; // parked on Retry or Stop: a card like any other
          if (rec.facts.reportedAttention === 'stuck') rec.facts.reportedAttention = null; // else a window's "may be stuck" keeps it amber and silent
        }
        f.attention = d.stalled ? 'stalled' : d.stallWarning ? 'stuck' : 'ok';
        return;
      }
      case 'tool-use':
      case 'tool-result':
        if (stamped) return;
        this.noteActivity(rec);
        f.hasHistory = true;
        f.attention = 'ok';
        // A started tool is "running" until its result lands, which switches the stuck check off.
        if (typeof d.toolUseId === 'string' && d.toolUseId) {
          if (ev.type === 'tool-use') this.noteNotify(rec, ev, d);
          if (ev.type === 'tool-use') { if (rec.runningTools.size < OPEN_ASKS_MAX) rec.runningTools.set(d.toolUseId, typeof d.toolName === 'string' ? d.toolName : ''); }
          else {
            // It asked again on a card and that was answered: no red "Needs your answer" afterwards.
            if (rec.runningTools.get(d.toolUseId) === 'AskUserQuestion' && !d.isError) this.endAnswer(rec.reply);
            rec.runningTools.delete(d.toolUseId);
            const task = d.backgroundTaskId ?? d.resumedTaskId;
            if (rec.reply.ownTasks && typeof task === 'string' && task && rec.reply.ownTasks.size < OPEN_ASKS_MAX) rec.reply.ownTasks.set(task, { command: d.toolName === 'Bash', startedAt: this.now() });
          }
        }
        return;
      case 'turn-complete':
        if (stamped) return;
        this.endTurn(rec, ev.timestamp);
        // Claude Code writes its own failures ("Login expired") as a reply: that is a failure, not something ready.
        rec.reply[rec.reply.errorReply ? 'failed' : 'fresh'] = !(typeof ev.timestamp === 'number' && this.now() - ev.timestamp > OLD_REPLY_MS);
        if (rec.reply.sendsList && !rec.reply.stopRead) rec.reply.listWaitUntil = this.now() + STOP_LIST_WAIT_MS;
        return;
      case 'background-task':
        if (rec.reply.ownTasks) {
          const ids = asObject(d.backgroundTask).taskIds;
          if (!stamped && Array.isArray(ids)) for (const id of ids) rec.reply.ownTasks.delete(id as string);
          return; // nothing on record shows Antigravity starting a turn by itself, so there is no answer to wait for
        }
        // Claude Code answers this with a turn of its own; a task somebody stopped gets no answer.
        if (stamped || asObject(d.backgroundTask).status === 'stopped') return;
        rec.reply.woken = true;
        if (!f.working) { rec.reply.stopRead = false; rec.reply.wakeUntil = this.now() + WAKE_QUIET_MS; }
        return;
      case 'user-interrupt':
        // A replayed old marker must not end the next user turn.
        if (stamped || !this.firstTime(rec, ev.uuid)) return;
        // Stop ends Antigravity's helpers with the turn; a command it left running stays (and has its five minutes).
        for (const [id, t] of rec.reply.ownTasks ?? []) if (!t.command) rec.reply.ownTasks!.delete(id);
        this.endAnswer(rec.reply); // the person stopped it: they are here, and nothing waits for them
        this.endTurn(rec, ev.timestamp);
        return;
      case 'context-clear':
        rec.reply.ownTasks?.clear();
        rec.asks.clear();
        this.endAnswer(rec.reply);
        this.endTurn(rec);
        return;
      case 'session-error':
        rec.reply.ownTasks?.clear(); // a failed process sends no end notices: a helper would hold the light green for ever
        rec.asks.clear();
        this.endAnswer(rec.reply); // it failed, which is what the light says now
        this.endTurn(rec, ev.timestamp);
        f.attention = 'error';
        rec.reply.failed = !(typeof ev.timestamp === 'number' && this.now() - ev.timestamp > OLD_REPLY_MS);
        return;
      case 'replay-complete':
        if (d.sessionIdle === true) this.endTurn(rec);
        return;
      // The compaction's own line ends the spinner (the "Compacted" note is drawn from it).
      case 'compact-summary':
        // Only the matching operation ends the spinner: an older or automatic summary cannot identify a newer manual one.
        if (rec.compacting && d.operationId === rec.compacting.id) rec.compacting = null;
        return;
      default:
        return;
    }
  }

  /** The assistant's "Notify user" call (shared/notify-user.ts). Its helpers have none (`stamped` calls never get here). */
  private noteNotify(rec: Rec, ev: Record<string, any>, d: Record<string, any>): void {
    if (!isNotifyUserToolName(String(d.toolName ?? ''))) { rec.reply.announced = false; return; }
    if (typeof ev.timestamp === 'number' && this.now() - ev.timestamp > OLD_REPLY_MS) return; // read back from an old file
    if (rec.reply.ownTasks && String(d.toolUseId).includes(':call_')) return; // an Antigravity helper's (mcp-calls.ts), before anybody said whose it is
    if (rec.reply.notifiedBy === d.toolUseId) return; // delivered twice: a seen one must not come back
    const input = asObject(d.toolInput);
    if (!hasNotifyLabel(input)) return; // the tool answers "nothing was shown"
    rec.reply.notifiedBy = d.toolUseId;
    const { label, needsAnswer } = notifyFieldsOf(input);
    rec.reply.announced = true;
    // A question waits for the turn to end: only then is it known whether everything stopped (settleAnswer).
    rec.reply.answer = needsAnswer ? 'asked' : undefined;
    rec.reply.answerNoted = false;
    if (!needsAnswer) this.judge?.notified(String(ev.sessionId ?? ''), shortNotifyLabel(label));
  }

  private foldAgySide(rec: Rec, update: Record<string, any>): void {
    if (update.kind === 'message-undelivered') {
      // agy turned the message down after publishing it: drop it from the tail so a late screen does not show it as sent.
      rec.tail = rec.tail.filter((t) => {
        const e = asObject(t.payload);
        const gone = t.type === 'transcript:event' && e.type === 'user-message' && e.uuid === update.uuid;
        if (gone) rec.tailBytes -= t.bytes;
        return !gone;
      });
      return;
    }
    if (!(AGY_LASTING as readonly string[]).includes(update.kind)) return;
    // `usage` is merged: agy may send only one of its two numbers (agy-side-store.ts keeps the other).
    const known = Object.fromEntries(Object.entries(update).filter(([, v]) => v !== undefined));
    rec.agySide.set(update.kind, update.kind === 'usage' ? { ...rec.agySide.get('usage'), ...known } : update);
  }

  /** Only what a screen that opens LATER still needs is kept; a divider is just a numbered event. */
  private foldLive(rec: Rec, live: Record<string, any>): void {
    switch (live.kind) {
      case 'queue':
        // Host queue state is a replacement snapshot, including empty/paused root identity.
        if (Array.isArray(live.queue) && live.queue.length <= 64) {
          rec.queueSnapshot = live as import('../shared/session-live-types').SessionLiveBody & {kind:'queue'};
          // WHY (run 19): see busy(); a change in the handed-over count restarts the cap, so it counts from delivery
          const delivered = Number(live.pending?.delivered) || 0;
          if (delivered !== rec.queueDelivered) rec.queueDeliveredAt = delivered > 0 ? Date.now() : 0;
          rec.queueDelivered = delivered;
        }
        return;
      case 'stop-confirmed':
        if (rec.facts.working && live.userUuid === rec.facts.turnUserUuid) { this.endAnswer(rec.reply); this.endTurn(rec, live.at); }
        return;
      case 'native-startup':
        if (isNativeStartupState(live.state)) {
          if (live.state.phase === 'failed' && rec.nativeStartup?.phase !== 'failed') rec.alerts++;
          rec.nativeStartup = live.state;
        }
        return;
      case 'model':
        if (typeof live.model === 'string' && live.model) rec.facts.model = live.model;
        return;
      case 'compact-start':
        // Duplicate delivery/fill must retain the operation's original clock.
        if (typeof live.id === 'string' && rec.compacting?.id !== live.id) rec.compacting = { id: live.id,
          ...(typeof live.startedAt === 'number' ? { startedAt: live.startedAt } : {}) };
        return;
      case 'compact-end':
        if (rec.compacting?.id === live.id) rec.compacting = null;
        return;
      case 'prompt-show':
        if (typeof live.promptId !== 'string' || !live.promptId) return;
        if (rec.prompts.size >= OPEN_PROMPTS_MAX && !rec.prompts.has(live.promptId)) return;
        if (!rec.prompts.has(live.promptId)) rec.alerts++;
        rec.prompts.set(live.promptId, live as OpenPrompt);
        if (!rec.promptAt.has(live.promptId)) rec.promptAt.set(live.promptId, this.now());
        return;
      case 'prompt-dismiss':
        if (typeof live.promptId === 'string') { rec.prompts.delete(live.promptId); rec.promptAt.delete(live.promptId); }
        return;
      case 'attention':
        // The computer's own reading wins over a window's last relayed value for this one state (a closed window can no longer clear it).
        rec.stuck = live.state === 'stuck';
        rec.facts.reportedAttention = live.state === 'stuck' ? 'stuck' : null;
        return;
      case 'input-block':
        rec.inputBlock = live.block && typeof live.block === 'object' ? (live.block as InputBlock) : null;
        rec.inputBlockSeen = true;
        // Only a pop-up: history search and the agents view are something the person opened.
        if (rec.inputBlock?.kind !== 'popup') rec.unreadableSince = null;
        else rec.unreadableSince ??= this.now();
        return;
      case 'media-ask':
        if (live.ask?.id !== rec.mediaAsk?.id && mediaAskWaits(live.ask)) rec.alerts++;
        rec.mediaAsk = live.ask && typeof live.ask === 'object' && typeof live.ask.id === 'string' ? (live.ask as MediaAskFact) : null;
        return;
      case 'limit-resume':
        rec.limitResume = live.limit && typeof live.limit === 'object' ? (live.limit as LimitResumeView) : null;
        return;
      case 'media-jobs':
        rec.mediaJobs = Array.isArray(live.jobs) ? (live.jobs as MediaJobFact[]) : [];
        return;
      case 'browser-ask':
        if (typeof live.prompt?.id === 'string' && live.prompt.id !== rec.browserAsk?.id) rec.alerts++;
        rec.browserAsk = live.prompt && typeof live.prompt === 'object' && typeof live.prompt.id === 'string' ? (live.prompt as BrowserPrompt) : null;
        return;
      case 'running-work':
        if (live.work && Array.isArray(live.work.items)) rec.runningWork = live.work;
        return;
      case 'workflow': {
        if (typeof live.toolUseId !== 'string' || !live.progress || typeof live.progress !== 'object') return;
        const w = rec.workflows ?? (rec.workflows = new Map());
        w.delete(live.toolUseId);
        w.set(live.toolUseId, live.progress);
        while (w.size > WORKFLOWS_KEPT) w.delete(w.keys().next().value as string);
        return;
      }
      default:
        return;
    }
  }

  private foldHook(rec: Rec, ev: Record<string, any>): void {
    const id = asObject(ev.payload)._requestId;
    if (typeof id !== 'string' || !id) return;
    switch (ev.type) {
      case 'PermissionRequest':
        if (rec.asks.size >= OPEN_ASKS_MAX && !rec.asks.has(id)) return;
        // Claude Code stamps `agent_id` only on hooks fired inside a helper agent (cc-dependencies.md): see holdsMessageBox.
        if (!rec.asks.has(id)) rec.alerts++;
        rec.asks.set(id, { event: ev, expired: false, fromAgent: (typeof asObject(ev.payload).agent_id === 'string' && asObject(ev.payload).agent_id !== '') || !!asObject(ev.payload).specialist });
        rec.facts.attention = 'ok'; // the reducer's PERMISSION_REQUEST writes ok
        return;
      case 'PasswordRequest':
        if (rec.passwordAsks.size >= OPEN_ASKS_MAX || rec.passwordAsks.has(id)) return;
        rec.passwordAsks.add(id);
        rec.alerts++;
        return;
      case 'PermissionResolved': rec.asks.delete(id); return;
      case 'PasswordResolved': rec.passwordAsks.delete(id); return;
      case 'PermissionExpired': {
        // A Claude Code ask whose hook closed is KEPT by the renderer (its own menu may still wait), so the dot
        // stays "needs you"; every other expiry resolves it (chat-reducer PERMISSION_EXPIRED).
        const reason = asObject(ev.payload)._reason;
        const ask = rec.asks.get(id);
        if (ask && reason === 'hook-closed') ask.expired = true;
        else rec.asks.delete(id);
        return;
      }
      default: return;
    }
  }
}

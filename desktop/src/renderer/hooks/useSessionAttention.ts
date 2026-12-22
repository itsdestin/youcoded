import { mediaAskWaits } from '../../shared/media-types';
import { useCallback, useRef } from 'react';
import { useSyncExternalStore } from 'react';
import { useChatStore } from '../state/chat-context';
import type { AttentionState, SessionChatState } from '../state/chat-types';
import type { SessionStatusColor } from '../components/StatusDot';
import { hasHelperAsk } from '../utils/specialist-cards';
import type { SessionSummary } from '../../shared/session-summary-types';

// Attention states that mean "act now" get the same red the permission prompt
// uses. Amber is reserved for the one state that genuinely means "I don't know"
// (Destin's rule, 2026-08-16). Extracted as a pure function so the mapping is
// unit-testable without mounting the hook.
// Card #232 (deck e2-R-5, e2-R-12): red has ONE meaning, "halted until you act". A stalled reply is: it is parked on Retry or Stop. A reply
// that FAILED is over, so it is amber until seen, and the computer says when that is (SessionSummary.failed), not this state.

export function attentionDotColor(state: AttentionState): 'red' | 'amber' | null {
  if (state === 'ok' || state === 'error') return null;
  return state === 'stalled' ? 'red' : 'amber';
}

/** What only the computer knows: halted on a card this window's chat does not count, unsure or failed unseen, the assistant's own
 *  notification (blue even while it works on), still busy, or finished and unseen. In the order that wins. */
type ComputerWord = 'red' | 'amber' | 'note' | 'green' | 'blue' | null;
function computerWord(summary: SessionSummary | undefined): ComputerWord {
  if (!summary) return null;
  if (summary.haltedCount) return 'red';
  if (summary.failed || summary.mayNeedYou) return 'amber';
  if (summary.note) return 'note';
  return summary.working || summary.holding ? 'green' : summary.ready ? 'blue' : null;
}

/** An older computer never says when a failure was seen, so there the failed state itself is amber, until the next message. */
const oldFailure = (summary: SessionSummary | undefined, state: AttentionState) => (state === 'error' && summary?.alerts === undefined ? 'amber' : null);

/** The one order of the lights: red, amber, the assistant's notification, green, blue, gray. */
function lightOf(asking: boolean, attention: 'red' | 'amber' | null, busy: boolean, word: ComputerWord): SessionStatusColor {
  if (asking || attention === 'red' || word === 'red') return 'red';
  if (attention === 'amber' || word === 'amber') return 'amber';
  if (word === 'note') return 'blue';
  return busy ? 'green' : word ?? 'gray';
}

/**
 * One session's dot, drawn from the computer's per-session summary instead of from that session's own events (one-core R5-3).
 *
 * WHY: a phone no longer receives the events of conversations it is not watching, so it cannot derive their dots from a chat it does
 * not hold. The summary carries exactly the inputs the derivation in `useSessionAttention` reads (an ask waiting, the attention state,
 * a turn in flight, any history), and this applies the SAME priority: red (needs a decision) -> amber (may be wrong) -> green
 * (working, or still running something in the background) -> blue (a finished reply nobody has seen) -> gray. Blue is the computer's
 * own answer (`ready`, main/reply-attention.ts), the same on every screen (card #232). tests/session-summary-dots.test.tsx drives every state through the real chat reducer and through this and
 * requires the same colour.
 */
export function statusFromSummary(summary: SessionSummary): SessionStatusColor {
  return lightOf(summary.awaitingCount > 0, attentionDotColor(summary.attention as AttentionState) ?? oldFailure(summary, summary.attention as AttentionState), false, computerWord(summary));
}

/**
 * An amber dot for every chat that has a failure its owner has not seen (waiting-notice T2; amber since card #232: red means halted).
 * Pure, and applied AFTER the other merges.
 * Hands back the same map when there is nothing to add, so an unchanged list costs nothing.
 */
export function withFailureDots(base: Map<string, SessionStatusColor>, unseenFailureIds: ReadonlySet<string>): Map<string, SessionStatusColor> {
  if (unseenFailureIds.size === 0) return base;
  let m: Map<string, SessionStatusColor> | undefined;
  for (const id of unseenFailureIds) {
    // Only chats this window lists: a failure for a chat that has since closed must not invent a dot.
    if (!base.has(id) || base.get(id) === 'red' || base.get(id) === 'amber') continue;
    m ??= new Map(base);
    m.set(id, 'amber');
  }
  return m ?? base;
}

/**
 * Every session's colour on a phone: the summary's where the computer has one, else what this screen derived itself.
 * Pure so the precedence is unit-testable without mounting App.
 */
export function mergeSummaryStatuses(args: {
  base: Map<string, SessionStatusColor>;
  sessionIds: readonly string[];
  summaries: Record<string, SessionSummary> | null;
}): Map<string, SessionStatusColor> {
  const { base, sessionIds, summaries } = args;
  if (!summaries) return base;
  const m = new Map(base);
  for (const id of sessionIds) {
    const summary = summaries[id];
    if (!summary) continue;
    m.set(id, statusFromSummary(summary));
  }
  return m;
}

/**
 * Fold the two cross-window feeds into the locally-derived status map, for the
 * sessions this window does NOT own. Pure so the precedence rules below are
 * unit-testable without mounting App (same reason attentionDotColor is pure).
 *
 * Precedence, and why each rung is where it is:
 *   1. A session this window OWNS keeps its local colour, always: it alone
 *      receives that conversation's events.
 *   2. attentionSummary — main's merge of every window's own derived colour,
 *      pushed ~100ms after any change. The only feed that can say "green".
 *      Overwrites, because `base` may already hold a staler red/amber for the
 *      same id (see 3).
 *   3. attentionMap — "needs attention" states on the 10s status push. Can only
 *      ever produce red or amber, but it reaches remote browsers (which run no
 *      aggregation) and covers the instant before the first summary arrives.
 */
export function mergePeerSessionStatuses(args: {
  base: Map<string, SessionStatusColor>;
  localSessionIds: Set<string>;
  windowDirectory: { windows?: Array<{ sessions?: Array<{ id: string }> | null }> | null } | null | undefined;
  summaryPerSession: Record<string, { status?: SessionStatusColor } | undefined> | undefined;
  attentionMap: Record<string, string> | undefined;
}): Map<string, SessionStatusColor> {
  const { base, localSessionIds, windowDirectory, summaryPerSession, attentionMap } = args;
  const m = new Map(base);
  for (const w of (windowDirectory?.windows ?? [])) {
    for (const s of (w?.sessions ?? [])) {
      if (!s?.id || localSessionIds.has(s.id)) continue;
      const reported = summaryPerSession?.[s.id]?.status;
      if (reported) { m.set(s.id, reported); continue; }
      if (m.has(s.id)) continue;
      const state = attentionMap?.[s.id];
      if (!state) continue;
      const color = attentionDotColor(state as AttentionState);
      if (color) m.set(s.id, color);
    }
  }
  return m;
}

export interface SessionAttentionInfo {
  status: SessionStatusColor;
  attentionState: AttentionState;
  awaitingApproval: boolean;
}

/** One session's last answer, and every input that answer was derived from. */
interface SessionMemo {
  toolCalls: SessionChatState['toolCalls'];
  activeTurnToolIds: SessionChatState['activeTurnToolIds'];
  attentionState: AttentionState;
  isThinking: boolean;
  /** The computer's word on it — the only way the arguments reach the colour. */
  quiet: ComputerWord;
  older?: 'amber' | null;
  /** The media money card (a price or a spending limit) is waiting. */
  mediaAsk: boolean;
  /** Derived by the peer-session branch, whose rules differ (no green/blue). */
  peer: boolean;
  info: SessionAttentionInfo;
}

/**
 * The memo still holds for this session's current state.
 *
 * WHY (2026-09-23): the snapshot runs on EVERY store notification — each word
 * streamed in any tab — and used to redo every session from scratch, including
 * a walk of each one's whole tool history (helper asks), only to find nothing
 * had changed. The reducer keeps `toolCalls` / `activeTurnToolIds` the same
 * objects when a notification does not touch them (react-renderer.md), so
 * identity on the fields the colour is built from is proof enough.
 */
function memoHolds(m: SessionMemo | undefined, c: SessionChatState, quiet: SessionMemo['quiet'], peer: boolean): m is SessionMemo {
  return !!m
    && m.peer === peer
    && m.toolCalls === c.toolCalls
    && m.activeTurnToolIds === c.activeTurnToolIds
    && m.attentionState === c.attentionState
    && m.isThinking === c.isThinking
    && m.mediaAsk === mediaAskWaits(c.mediaAsk)
    && m.quiet === quiet;
}

function memoOf(c: SessionChatState, quiet: SessionMemo['quiet'], peer: boolean, info: SessionAttentionInfo): SessionMemo {
  return {
    toolCalls: c.toolCalls, activeTurnToolIds: c.activeTurnToolIds, attentionState: c.attentionState,
    isThinking: c.isThinking, mediaAsk: mediaAskWaits(c.mediaAsk), quiet, peer, info,
  };
}

// Cached selector over the chat store. Re-renders the host ONLY when some
// session's (status, attentionState, awaitingApproval) triple changes —
// replaces AppInner's whole-map subscription (tranche 1). Derivation logic is
// verbatim from the old sessionStatuses memo (App.tsx) + attention-reporter
// triple; keep the two consumers (HeaderBar dots, attention.report) in sync
// with this ONE computation. Iterates sessions ∪ chatStateMap keys: the old
// dot memo used `sessions`, the old reporter used `chatStateMap` — the union
// serves both. Minor benign delta vs the old reporter (review finding #3):
// a session in the list but not yet in chat state now gets one extra
// gray/ok/false report during the startup/hydrate window (old reporter stayed
// silent until it had chat state). Self-correcting — gray/ok is the neutral
// default and the switcher already knows every session.
export function useSessionAttention(
  sessions: Array<{ id: string }>,
  /** The computer's per-session summaries (useSessionSummaries); null before the first one. */
  summaries: Record<string, SessionSummary> | null,
): Map<string, SessionAttentionInfo> {
  const store = useChatStore();
  const cacheRef = useRef<Map<string, SessionAttentionInfo>>(new Map());
  // Per-session answers, so a notification that changed nothing a colour is
  // built from costs a few identity checks instead of a recompute (memoHolds).
  const memoRef = useRef(new Map<string, SessionMemo>());
  // Render-phase arg mirror (R8 pattern) so getSnapshot — called by React on
  // subscription ticks AND on ordinary re-renders — always sees current args.
  const argsRef = useRef({ sessions, summaries });
  argsRef.current = { sessions, summaries };

  const getSnapshot = useCallback((): Map<string, SessionAttentionInfo> => {
    const { sessions, summaries } = argsRef.current;
    const state = store.getState();
    const next = new Map<string, SessionAttentionInfo>();
    const prevMemo = memoRef.current;
    const nextMemo = new Map<string, SessionMemo>();

    for (const s of sessions) {
      const chatState = state.get(s.id);
      const quiet = computerWord(summaries?.[s.id]);
      const older = oldFailure(summaries?.[s.id], chatState?.attentionState ?? 'ok');
      if (!chatState) {
        next.set(s.id, { status: lightOf(false, null, false, quiet), attentionState: 'ok', awaitingApproval: false });
        continue;
      }
      const memo = prevMemo.get(s.id);
      if (memoHolds(memo, chatState, quiet, false) && memo!.older === older) {
        next.set(s.id, memo.info);
        nextMemo.set(s.id, memo);
        continue;
      }
      // Only check tools in the active turn — stale tools from old turns are invisible
      let hasAwaiting = false;
      let hasRunning = false;
      for (const id of chatState.activeTurnToolIds) {
        const t = chatState.toolCalls.get(id);
        if (!t) continue;
        if (t.status === 'awaiting-approval') hasAwaiting = true;
        else if (t.status === 'running') hasRunning = true;
        if (hasAwaiting) break;
      }
      // A helper's request counts too, from any turn: a background helper
      // keeps asking after the turn that hired it ended, and those requests
      // used to leave the dot un-red (see helperAsksOf).
      // WHY the money card too (rule R-5: red for anything that stops the work): it is a fact of the conversation, not a tool waiting for
      // approval, so without this a chat stopped on a price stayed green and silent.
      if (!hasAwaiting) hasAwaiting = hasHelperAsk(chatState.toolCalls) || mediaAskWaits(chatState.mediaAsk);
      // WHY both (card #232): this window sees a turn start and end first; the computer alone knows that a helper still runs or
      // that nobody has read the answer. Its "working" also covers the moment between the two, so a finished reply goes from
      // green to blue with no grey in between.
      const status = lightOf(hasAwaiting, attentionDotColor(chatState.attentionState) ?? older, chatState.isThinking || hasRunning, quiet);
      const info = { status, attentionState: chatState.attentionState, awaitingApproval: hasAwaiting };
      next.set(s.id, info);
      nextMemo.set(s.id, { ...memoOf(chatState, quiet, false, info), older });
    }
    // Sessions present in chat state but not in the sessions list — this is
    // now also how a PEER WINDOW's session gets a color: App's statusData
    // handler dispatches ATTENTION_STATE_CHANGED for every session in the
    // cross-window attentionMap, including ones this window doesn't own, so
    // its attentionState lands here even though nothing else about it does
    // (no transcript events ever arrive for it in this renderer). The old
    // reporter hardcoded 'gray' regardless of that state — WHY (2026-09-07,
    // Destin: "status lights properly displayed across windows"): use the
    // same red/amber mapping the local branch above uses, so a peer session
    // that's stalled/errored/awaiting approval reads correctly here too.
    // Known gap: "green" (actively thinking) has no cross-window signal yet
    // (isThinking/toolCalls never populate for a session this window doesn't
    // own), so an actively-working peer session still reads gray, same as
    // idle — only the red/amber "needs attention" states are accurate.
    for (const [sid, chatState] of state) {
      if (next.has(sid)) continue;
      // The computer's word is not an input here (a peer's colour comes from its
      // owner, mergePeerSessionStatuses), so the memo is stored with a fixed null.
      const memo = prevMemo.get(sid);
      if (memoHolds(memo, chatState, null, true)) {
        next.set(sid, memo.info);
        nextMemo.set(sid, memo);
        continue;
      }
      let awaitingApproval = false;
      for (const id of chatState.activeTurnToolIds) {
        const t = chatState.toolCalls.get(id);
        if (t?.status === 'awaiting-approval') { awaitingApproval = true; break; }
      }
      if (!awaitingApproval) awaitingApproval = hasHelperAsk(chatState.toolCalls) || mediaAskWaits(chatState.mediaAsk);
      const status: SessionStatusColor = awaitingApproval ? 'red' : attentionDotColor(chatState.attentionState) ?? 'gray';
      const info = { status, attentionState: chatState.attentionState, awaitingApproval };
      next.set(sid, info);
      nextMemo.set(sid, memoOf(chatState, null, true, info));
    }
    memoRef.current = nextMemo;

    // Identity stabilization: return the previous Map when nothing changed.
    const prev = cacheRef.current;
    if (prev.size === next.size) {
      let changed = false;
      for (const [id, info] of next) {
        const p = prev.get(id);
        if (!p || p.status !== info.status || p.attentionState !== info.attentionState || p.awaitingApproval !== info.awaitingApproval) {
          changed = true; break;
        }
      }
      if (!changed) return prev;
    }
    cacheRef.current = next;
    return next;
  }, [store]);

  const subscribe = useCallback((cb: () => void) => store.subscribeAll(cb), [store]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

/** The previous map when it says the same thing: a push about one conversation must not redraw the header for all of them. */
export function useStableStatuses(next: Map<string, SessionStatusColor>): Map<string, SessionStatusColor> {
  const last = useRef(next);
  const prev = last.current;
  if (prev !== next && (prev.size !== next.size || [...next].some(([id, color]) => prev.get(id) !== color))) last.current = next;
  return last.current;
}

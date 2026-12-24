import { mediaAskWaits } from '../../shared/media-types';
import { useCallback, useRef } from 'react';
import { useSyncExternalStore } from 'react';
import { useChatStore } from '../state/chat-context';
import type { AttentionState, SessionChatState } from '../state/chat-types';
import type { SessionStatusColor } from '../components/StatusDot';
import { hasHelperAsk } from '../utils/specialist-cards';
import type { SessionSummary } from '../../shared/session-summary-types';

// Red means only "halted until you act" (a stalled reply parked on Retry/Stop counts). Amber
// is for unknown states, and for a failed reply until seen (SessionSummary.failed).

export function attentionDotColor(state: AttentionState): 'red' | 'amber' | null {
  if (state === 'ok' || state === 'error') return null;
  return state === 'stalled' ? 'red' : 'amber';
}

/** What only the computer knows, in the order that wins. */
type ComputerWord = 'red' | 'amber' | 'note' | 'green' | 'blue' | null;
function computerWord(summary: SessionSummary | undefined): ComputerWord {
  if (!summary) return null;
  if (summary.haltedCount) return 'red';
  if (summary.failed || summary.mayNeedYou) return 'amber';
  if (summary.note) return 'note';
  return summary.working || summary.holding ? 'green' : summary.ready ? 'blue' : null;
}

/** An older computer never says a failure was seen: the failed state itself stays amber. */
const oldFailure = (summary: SessionSummary | undefined, state: AttentionState) => (state === 'error' && summary?.alerts === undefined ? 'amber' : null);

/** Priority: red, amber, the assistant's notification, green, blue, gray. */
function lightOf(asking: boolean, attention: 'red' | 'amber' | null, busy: boolean, word: ComputerWord): SessionStatusColor {
  if (asking || attention === 'red' || word === 'red') return 'red';
  if (attention === 'amber' || word === 'amber') return 'amber';
  if (word === 'note') return 'blue';
  return busy ? 'green' : word ?? 'gray';
}

/**
* One session's dot from the computer's summary (a phone gets no events for chats it is not
* watching), with the same priority as `useSessionAttention`. Blue is the computer's own
* answer (main/reply-attention.ts). tests/session-summary-dots.test.tsx holds both to the
* same colour.
*/
export function statusFromSummary(summary: SessionSummary): SessionStatusColor {
  return lightOf(summary.awaitingCount > 0, attentionDotColor(summary.attention as AttentionState) ?? oldFailure(summary, summary.attention as AttentionState), false, computerWord(summary));
}

/** Amber for every listed chat with an unseen failure; applied after the other merges.
*  Returns the same map when nothing changes. */
export function withFailureDots(base: Map<string, SessionStatusColor>, unseenFailureIds: ReadonlySet<string>): Map<string, SessionStatusColor> {
  if (unseenFailureIds.size === 0) return base;
  let m: Map<string, SessionStatusColor> | undefined;
  for (const id of unseenFailureIds) {
    // A since-closed chat must not invent a dot.
    if (!base.has(id) || base.get(id) === 'red' || base.get(id) === 'amber') continue;
    m ??= new Map(base);
    m.set(id, 'amber');
  }
  return m ?? base;
}

/** A phone's colours: the summary's where there is one, else this screen's own. */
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
* Colours for sessions this window does not own. Precedence:
*   1. an owned session keeps its local colour (only it gets the events);
*   2. attentionSummary (main's merge of every window's colour; the only source of "green"),
*      overwriting any staler red/amber in `base`;
*   3. attentionMap (10s status push, red/amber only, but reaches remote browsers).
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

/** A session's last answer and every input it was derived from. */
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
  /** Derived by the peer branch (no green/blue). */
  peer: boolean;
  info: SessionAttentionInfo;
}

/**
* The snapshot runs on every store notification; skip sessions whose inputs are unchanged.
* The reducer keeps `toolCalls`/`activeTurnToolIds` identical when untouched.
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

// Cached selector: re-renders the host only when some session's (status, attentionState,
// awaitingApproval) changes. HeaderBar dots and attention.report share this one computation.
// Iterates sessions ∪ chat state keys.
export function useSessionAttention(
  sessions: Array<{ id: string }>,
  /** The computer's per-session summaries (useSessionSummaries); null before the first one. */
  summaries: Record<string, SessionSummary> | null,
): Map<string, SessionAttentionInfo> {
  const store = useChatStore();
  const cacheRef = useRef<Map<string, SessionAttentionInfo>>(new Map());
  // Per-session memo (memoHolds).
  const memoRef = useRef(new Map<string, SessionMemo>());
  // Args mirrored so getSnapshot always sees current ones.
  const argsRef = useRef({ sessions, summaries });
  argsRef.current = { sessions, summaries };

  const getSnapshot = useCallback((): Map<string, SessionAttentionInfo> => {
    const { sessions, summaries } = argsRef.current;
    const state = store.getState();
    const next = new Map<string, SessionAttentionInfo>();
    const prevMemo = memoRef.current;
    const nextMemo = new Map<string, SessionMemo>();

    for (const s of sessions) {
      const chatState = state.has(s.id) ? store.getSession(s.id) : undefined;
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
      // Only the active turn: stale tools from old turns do not count.
      let hasAwaiting = false;
      let hasRunning = false;
      for (const id of chatState.activeTurnToolIds) {
        const t = chatState.toolCalls.get(id);
        if (!t) continue;
        if (t.status === 'awaiting-approval') hasAwaiting = true;
        else if (t.status === 'running') hasRunning = true;
        if (hasAwaiting) break;
      }
      // Helper asks count from any turn (a background helper outlives the turn that hired it), and
      // so does the money card, which is not a tool awaiting approval.
      if (!hasAwaiting) hasAwaiting = hasHelperAsk(chatState.toolCalls) || mediaAskWaits(chatState.mediaAsk);
      // Both: this window sees a turn start and end first; only the computer knows a helper still
      // runs or nobody has read the answer.
      const status = lightOf(hasAwaiting, attentionDotColor(chatState.attentionState) ?? older, chatState.isThinking || hasRunning, quiet);
      const info = { status, attentionState: chatState.attentionState, awaitingApproval: hasAwaiting };
      next.set(s.id, info);
      nextMemo.set(s.id, { ...memoOf(chatState, quiet, false, info), older });
    }
    // Sessions in chat state but not listed: a peer window's sessions, which only get
    // ATTENTION_STATE_CHANGED. Only red/amber are knowable for them (no green/blue signal).
    for (const [sid, chatState] of state) {
      if (next.has(sid)) continue;
      // The computer's word is not an input for a peer, so it is memoized as null.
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

    // Return the previous Map when nothing changed.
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

/** Keep the previous map when equal, so one chat's push does not redraw the header. */
export function useStableStatuses(next: Map<string, SessionStatusColor>): Map<string, SessionStatusColor> {
  const last = useRef(next);
  const prev = last.current;
  if (prev !== next && (prev.size !== next.size || [...next].some(([id, color]) => prev.get(id) !== color))) last.current = next;
  return last.current;
}

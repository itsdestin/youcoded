import React, {
  createContext,
  useContext,
  useRef,
  useCallback,
  useSyncExternalStore,
  Dispatch,
} from 'react';
import { ChatAction, ChatState, SessionChatState, ToolCallState, createSessionChatState } from './chat-types';
import { chatReducer } from './chat-reducer';
import { toolIdsBeforeLastClear } from './task-state';

// Stable fallback returned by useChatState(id) when the session doesn't exist
// in the map yet. Must be a singleton — useSyncExternalStore requires snapshot
// identity stability to avoid infinite re-render loops.
const EMPTY_SESSION_STATE: SessionChatState = Object.freeze(createSessionChatState()) as SessionChatState;

// Perf rationale for this module:
//
// The old implementation put the full ChatState Map into React Context. Every
// reducer dispatch produced a new Map reference, which re-rendered every
// useContext subscriber — including all mounted ChatViews, their ToolBodies,
// and the App root. With N sessions streaming simultaneously that meant N ×
// timeline-length div reconciliations per event.
//
// The new implementation is a small custom store with per-session subscribers:
// - useChatState(id) re-renders only when THAT session's SessionChatState
//   reference changes. Unaffected sessions skip re-render entirely.
// - useChatStateMap() still re-renders on any change — for render-path callers
//   that genuinely need the whole map. After the 2026-07-17 AppInner perf
//   tranche the only such caller was RemoteSnapshotExporter; since 2026-09-10
//   it reads the store synchronously inside its export callback instead
//   (useChatStore().getState() — the snapshot must reflect the flushed
//   transcript batch, not a render-lagged ref), so no production code calls
//   this today. Prefer a cached selector over this for anything new.
// - useChatStore() exposes the raw store (getState + subscribe*) for two kinds
//   of consumer that must NOT re-render on every dispatch: (a) effect-only
//   readers — subscriptions/timers that read state without rendering it
//   (usePromptDetector, useSubmitConfirmation, useRemoteAttentionSync, and
//   AppInner's watchdog/mirror effects), and (b) cached selectors built on
//   useSyncExternalStore that re-render their host only when a DERIVED value
//   changes (useSessionAttention, useActiveSessionModel). Do NOT call
//   getState() during render for render-path data — it bypasses React's
//   subscription and can tear; use a selector.
// - useChatDispatch() is stable (same store object for the ChatProvider's
//   lifetime).
//
// The reducer is unchanged — still a pure function. SessionChatState reference
// stability is preserved: the reducer returns the same session object when an
// action doesn't affect that session, so unrelated sessions don't notify.

export interface ChatStore {
  getState: () => ChatState;
  getSession: (id: string) => SessionChatState;
  subscribeSession: (id: string, callback: () => void) => () => void;
  subscribeAll: (callback: () => void) => () => void;
  dispatch: Dispatch<ChatAction>;
  /** Apply several actions in order and notify subscribers ONCE, for the
   *  sessions the whole batch changed. See the WHY on the implementation. */
  dispatchMany: (actions: readonly ChatAction[]) => void;
}

// Exported for tests that need a store without a React tree around it.
export function createChatStore(): ChatStore {
  let state: ChatState = new Map();
  const sessionSubs = new Map<string, Set<() => void>>();
  const allSubs = new Set<() => void>();

  // Notify only subscribers for sessions whose state reference changed.
  // Added sessions count (new reference from undefined), removed sessions
  // notify their subscribers too so they can read the EMPTY_SESSION_STATE
  // fallback after deletion.
  const notify = (prev: ChatState, next: ChatState) => {
    for (const [id, session] of next) {
      if (prev.get(id) !== session) {
        const subs = sessionSubs.get(id);
        if (subs) for (const cb of subs) cb();
      }
    }
    for (const id of prev.keys()) {
      if (!next.has(id)) {
        const subs = sessionSubs.get(id);
        if (subs) for (const cb of subs) cb();
      }
    }
    for (const cb of allSubs) cb();
  };

  const dispatch: Dispatch<ChatAction> = (action) => {
    const prev = state;
    const next = chatReducer(prev, action);
    if (next === prev) return;
    state = next;
    notify(prev, next);
  };

  // WHY (2026-09-16 smoothness sweep, A4): the transcript batcher already made
  // ONE React render per animation frame, but it fed the store one action at a
  // time, and every dispatch ran every subscriber — twelve app-wide
  // subscribeAll readers (attention colours, usage totals, the submit-retry
  // tracker that walks every session's timeline, …) plus the per-session
  // ones. A frame carrying ten streamed words ran all of them ten times. The
  // reducer still sees the actions one at a time, in order; only the
  // notification waits for the end of the batch. No subscriber depends on an
  // intermediate state — each re-reads the whole store when told.
  const dispatchMany = (actions: readonly ChatAction[]) => {
    const prev = state;
    let next = prev;
    for (const action of actions) {
      // WHY per-action try/catch (review, 2026-09-16): the per-action dispatch
      // committed each action before the next ran, so a throwing action lost
      // only itself and the rest of its frame. Applying the frame in one pass
      // would lose the actions BEFORE the throw too — and, since the reducer's
      // seen-uuid set is appended in place, their uuids would already count as
      // applied, so a replay could not bring them back. Commit what succeeded.
      try {
        next = chatReducer(next, action);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[chat-store] action failed and was skipped', action.type, err);
      }
    }
    if (next === prev) return;
    state = next;
    notify(prev, next);
  };

  return {
    getState: () => state,
    getSession: (id: string) => state.get(id) ?? EMPTY_SESSION_STATE,
    subscribeSession: (id: string, cb: () => void) => {
      let set = sessionSubs.get(id);
      if (!set) {
        set = new Set();
        sessionSubs.set(id, set);
      }
      set.add(cb);
      return () => {
        const s = sessionSubs.get(id);
        if (!s) return;
        s.delete(cb);
        if (s.size === 0) sessionSubs.delete(id);
      };
    },
    subscribeAll: (cb: () => void) => {
      allSubs.add(cb);
      return () => { allSubs.delete(cb); };
    },
    dispatch,
    dispatchMany,
  };
}

const ChatStoreContext = createContext<ChatStore | null>(null);

export function ChatProvider({ children }: { children: React.ReactNode }) {
  // Init once; useRef persists across renders. StrictMode remounts reset the
  // ref, which is safe because the reducer is pure and no dispatches can have
  // happened across the remount window.
  const storeRef = useRef<ChatStore | null>(null);
  if (!storeRef.current) storeRef.current = createChatStore();
  return React.createElement(
    ChatStoreContext.Provider,
    { value: storeRef.current },
    children,
  );
}

function useStore(): ChatStore {
  const store = useContext(ChatStoreContext);
  if (!store) throw new Error('useChatState/useChatDispatch used outside ChatProvider');
  return store;
}

export interface UseChatStateOptions {
  /** True while the reader is off screen. The hook then keeps returning the
   *  last state it rendered with, catching up at most once a second; see the WHY below. */
  paused?: boolean;
}

/** How often a paused (hidden) reader may catch up with its live state. */
export const PAUSED_REFRESH_MS = 1000;

export function useChatState(sessionId: string, options?: UseChatStateOptions): SessionChatState {
  const store = useStore();
  const paused = options?.paused === true;
  // WHY `paused` (2026-09-23, many-tabs perf): App keeps a ChatView mounted for
  // every open session and only hides the others. A hidden chat still re-drew
  // its whole timeline once per streamed word (45 redraws for a 40-word reply)
  // for a screen nobody could see. While paused the hook hands back the
  // snapshot it last rendered with (refreshed at most once a second, below), so
  // a hidden reader stays nearly still. The reducer is untouched — the store keeps applying every event, and
  // every other reader (tab-strip attention, unread dots, the buddy) keeps its
  // own subscription. On the render that un-pauses, `getSnapshot` changes
  // identity, so React reads the LIVE state in that same render: the chat is
  // current on the very first frame it is shown (no stale frame, no catch-up).
  // Guard: tests/busy-app-render-budget.test.tsx ("never once per word") and
  // tests/chat-state-paused.test.tsx.
  const lastRef = useRef<{ id: string; state: SessionChatState } | null>(null);
  // WHY paused readers still catch up once a second (2026-09-23, measured):
  // never redrawing while hidden moved ALL of a background reply's drawing into
  // the click that shows the tab — the rig's switch into a streaming session went
  // from ~150 to ~360 ms at p95. Letting a hidden reader take the live state at
  // most once per PAUSED_REFRESH_MS keeps ~98% of the saving (1 redraw a second
  // instead of one per word) and leaves at most a second's worth to draw on show.
  const catchUpRef = useRef(false);
  const subscribe = useCallback(
    (cb: () => void) => {
      if (!paused) return store.subscribeSession(sessionId, cb);
      let timer: ReturnType<typeof setTimeout> | null = null;
      const unsubscribe = store.subscribeSession(sessionId, () => {
        if (timer) return;
        timer = setTimeout(() => { timer = null; catchUpRef.current = true; cb(); }, PAUSED_REFRESH_MS);
      });
      return () => { if (timer) clearTimeout(timer); unsubscribe(); };
    },
    [store, sessionId, paused],
  );
  const getSnapshot = useCallback(() => {
    const last = lastRef.current;
    // Nothing rendered yet for this session (mounted hidden, or the id
    // changed): the live state is the only honest answer.
    if (paused && last && last.id === sessionId && !catchUpRef.current) return last.state;
    return store.getSession(sessionId);
  }, [store, sessionId, paused]);
  const state = useSyncExternalStore(subscribe, getSnapshot);
  lastRef.current = { id: sessionId, state };
  catchUpRef.current = false;
  return state;
}

// WHY these two exist (2026-09-16 smoothness sweep, A1): AppInner read the
// streaming session's WHOLE state three times — for the tasks chip's map, for
// the trust overlay's flag and for one "is it thinking" boolean — so every
// streamed word re-rendered the entire shell (header, pills, status bar, input
// bar, the parked settings drawer, every session's chat and terminal), ~60×/s
// for the length of a reply. Each selector returns a primitive or a Map whose
// identity the reducer preserves across text deltas (toolCalls only changes on
// a tool event), so useSyncExternalStore skips the render unless the value
// itself moved. Same idiom as useStreamingGate / useSessionAttention.
/** One value of one chat, redrawing only when that value changes. `select` must be stable (declare it outside the
 *  component) and hand back a primitive or something the store owns: a fresh object each call would loop React.
 *  `fallback` answers for no chat, or one the store does not hold. Outside a chat tree it is always `fallback`. */
export function useSessionSelector<T>(sessionId: string | null, select: (s: SessionChatState) => T, fallback: T): T {
  const store = useContext(ChatStoreContext);
  const subscribe = useCallback(
    (cb: () => void) => (store && sessionId ? store.subscribeSession(sessionId, cb) : () => {}),
    [store, sessionId],
  );
  const getSnapshot = useCallback(() => {
    const s = sessionId ? store?.getState().get(sessionId) : undefined;
    return s ? select(s) : fallback;
  }, [store, sessionId, select, fallback]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

const toolCallsOf = (s: SessionChatState) => s.toolCalls;
const isThinkingOf = (s: SessionChatState) => s.isThinking;
const isEmptyOf = (s: SessionChatState) => s.timeline.length === 0;

export function useSessionToolCalls(sessionId: string): Map<string, ToolCallState> {
  return useSessionSelector(sessionId, toolCallsOf, EMPTY_SESSION_STATE.toolCalls);
}

// The tool calls from before the session's last /clear (task-state.ts toolIdsBeforeLastClear), for
// Open tasks. WHY cached on the timeline and tool-group refs, and the SAME Set handed back while its
// contents are unchanged: the store notifies on every streamed word, but the timeline only changes
// when an entry is added, so the walk runs per entry rather than per word, and the one App-level
// reader re-renders only when a clear actually moves the cut (performance.md rules 3–4).
const EMPTY_IDS: ReadonlySet<string> = new Set();
export function useSessionPreClearToolIds(sessionId: string): ReadonlySet<string> {
  const store = useStore();
  const cache = useRef<{ timeline: unknown; groups: unknown; value: ReadonlySet<string> } | null>(null);
  const subscribe = useCallback(
    (cb: () => void) => store.subscribeSession(sessionId, cb),
    [store, sessionId],
  );
  const getSnapshot = useCallback(() => {
    const s = store.getSession(sessionId);
    const c = cache.current;
    if (c && c.timeline === s.timeline && c.groups === s.toolGroups) return c.value;
    const next = toolIdsBeforeLastClear(s);
    const prev = c?.value ?? EMPTY_IDS;
    const same = next.size === prev.size && [...next].every((id) => prev.has(id));
    const value = same ? prev : next;
    cache.current = { timeline: s.timeline, groups: s.toolGroups, value };
    return value;
  }, [store, sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function useSessionIsThinking(sessionId: string): boolean {
  return useSessionSelector(sessionId, isThinkingOf, false);
}

/** Whether a session has nothing in its timeline yet. A boolean, so its reader re-renders only when that flips, never per word
 *  (the phone's connection strip, components/ConnectionStrip.tsx, reads it from the always-mounted input bar). */
export function useSessionIsEmpty(sessionId: string): boolean {
  return useSessionSelector(sessionId, isEmptyOf, true);
}

export function useChatDispatch(): Dispatch<ChatAction> {
  return useStore().dispatch;
}

// Public store accessor for effect-only consumers (subscriptions/timers that
// read state without needing re-renders). Render-path consumers should keep
// using useChatState/useChatStateMap or a cached selector hook — reading
// getState() during render bypasses React's subscription and can tear.
// (The ChatStore type is exported at its declaration above — a second
// `export type { ChatStore }` here would be a duplicate export, TS2484.)
export function useChatStore(): ChatStore {
  return useStore();
}

/** The store when there is one, else null: for a control that also renders outside a chat tree (the Stop button's own test), where only the phone's
 *  instant-stop path needs the store (one-core R6-2). */
export function useOptionalChatStore(): ChatStore | null {
  return useContext(ChatStoreContext);
}

export function useChatStateMap(): ChatState {
  const store = useStore();
  const subscribe = useCallback(
    (cb: () => void) => store.subscribeAll(cb),
    [store],
  );
  const getSnapshot = useCallback(() => store.getState(), [store]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

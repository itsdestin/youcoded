import React, {
  createContext,
  useContext,
  useRef,
  useCallback,
  useSyncExternalStore,
  Dispatch,
} from 'react';
import { isWatchQuiet, onWatchQuiet } from './watch-state';
import { ChatAction, ChatState, SessionChatState, ToolCallState, createSessionChatState } from './chat-types';
import { chatReducer } from './chat-reducer';
import { toolIdsBeforeLastClear, sameTaskCalls } from './task-state';

// Must be one object: useSyncExternalStore loops on a snapshot that changes identity.
const EMPTY_SESSION_STATE: SessionChatState = Object.freeze(createSessionChatState()) as SessionChatState;

// A store with per-session subscribers, so a streaming session re-renders only its own
// readers. The reducer returns the same session object for actions that don't touch it.
// - useChatState / cached selectors: render-path data.
// - useChatStateMap: re-renders on every change; prefer a selector.
// - useChatStore().getState(): effects and callbacks only. During render it bypasses the
//   subscription and can tear.

export interface ChatStore {
  getState: () => ChatState;
  getSession: (id: string) => SessionChatState;
  subscribeSession: (id: string, callback: () => void) => () => void;
  subscribeAll: (callback: () => void) => () => void;
  dispatch: Dispatch<ChatAction>;
  /** Apply actions in order, then notify once. */
  dispatchMany: (actions: readonly ChatAction[]) => void;
}

const quietViews = new WeakMap<SessionChatState, SessionChatState>();
/** A chat as shown while the device running it cannot be heard: no reply, compacting or stall is claimed to be going on. */
function quietView(s: SessionChatState): SessionChatState {
  let view = quietViews.get(s);
  if (!view) quietViews.set(s, (view = { ...s, isThinking: false, compactionPending: null, // (an ended turn's failure is a fact and stays)
    attentionState: s.attentionState === 'error' || s.attentionState === 'session-died' ? s.attentionState : 'ok', currentTurnId: null, activeTurnToolIds: new Set<string>() }));
  return view;
}

export function createChatStore(): ChatStore {
  let state: ChatState = new Map();
  const sessionSubs = new Map<string, Set<() => void>>();
  const allSubs = new Set<() => void>();

  // Removed sessions notify too, so their readers pick up EMPTY_SESSION_STATE.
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

  // One notification per transcript batch: per-action notifying ran every app-wide
  // subscriber once per streamed word.
  const dispatchMany = (actions: readonly ChatAction[]) => {
    const prev = state;
    let next = prev;
    for (const action of actions) {
      // A throwing action loses only itself. Losing earlier ones would be permanent: the
      // seen-uuid set is appended in place, so a replay could not bring them back.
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

  // (the chat's own state is untouched: what is true then shows again when its device answers)
  onWatchQuiet((id) => { for (const cb of sessionSubs.get(id) ?? []) cb(); for (const cb of allSubs) cb(); });

  return {
    getState: () => state,
    getSession: (id: string) => {
      const s = state.get(id) ?? EMPTY_SESSION_STATE;
      return isWatchQuiet(id) ? quietView(s) : s;
    },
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

export const ChatStoreContext = createContext<ChatStore | null>(null);

export function ChatProvider({ children }: { children: React.ReactNode }) {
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
  /** The reader is off screen: keep returning the last rendered state, at most 1s stale. */
  paused?: boolean;
}

export const PAUSED_REFRESH_MS = 1000;

export function useChatState(sessionId: string, options?: UseChatStateOptions): SessionChatState {
  const store = useStore();
  const paused = options?.paused === true;
  // Hidden chats stay mounted and would otherwise redraw per streamed word. On un-pause
  // getSnapshot changes identity, so the live state is read in that same render.
  // Guards: tests/busy-app-render-budget.test.tsx, tests/chat-state-paused.test.tsx.
  const lastRef = useRef<{ id: string; state: SessionChatState } | null>(null);
  // Never redrawing while hidden moved a whole reply's drawing into the tab switch; one
  // catch-up per PAUSED_REFRESH_MS keeps that cheap.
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
    // Nothing rendered yet for this session: use the live state.
    if (paused && last && last.id === sessionId && !catchUpRef.current) return last.state;
    return store.getSession(sessionId);
  }, [store, sessionId, paused]);
  const state = useSyncExternalStore(subscribe, getSnapshot);
  lastRef.current = { id: sessionId, state };
  catchUpRef.current = false;
  return state;
}

// Selectors return a primitive or a reducer-owned Map that text deltas leave alone, so the
// app shell does not re-render per streamed word.
/** One value of one chat. `select` must be stable and return a primitive or something the
 *  store owns: a fresh object each call loops React. `fallback` when there is no chat. */
export function useSessionSelector<T>(sessionId: string | null, select: (s: SessionChatState) => T, fallback: T): T {
  const store = useContext(ChatStoreContext);
  const subscribe = useCallback(
    (cb: () => void) => (store && sessionId ? store.subscribeSession(sessionId, cb) : () => {}),
    [store, sessionId],
  );
  const getSnapshot = useCallback(() => {
    const s = sessionId && store?.getState().has(sessionId) ? store.getSession(sessionId) : undefined;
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

/** A chat's tool calls, held at the older Map while its task calls are unchanged, for Open tasks: its one reader
 *  is the app shell, which must not redraw on every tool step. */
export function useSessionTaskCalls(sessionId: string): Map<string, ToolCallState> {
  const store = useStore();
  const cache = useRef<{ id: string; seen: Map<string, ToolCallState>; value: Map<string, ToolCallState> } | null>(null);
  const subscribe = useCallback(
    (cb: () => void) => store.subscribeSession(sessionId, cb),
    [store, sessionId],
  );
  const getSnapshot = useCallback(() => {
    const calls = store.getSession(sessionId).toolCalls;
    const c = cache.current;
    if (c && c.id === sessionId && c.seen === calls) return c.value;
    const value = c && c.id === sessionId && sameTaskCalls(c.value, calls) ? c.value : calls;
    cache.current = { id: sessionId, seen: calls, value };
    return value;
  }, [store, sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

// Tool calls from before the session's last /clear, for Open tasks. Cached on the timeline
// and tool-group refs, returning the same Set while unchanged, so the walk runs per new
// entry rather than per streamed word.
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

/** A boolean, so its reader never re-renders per word. */
export function useSessionIsEmpty(sessionId: string): boolean {
  return useSessionSelector(sessionId, isEmptyOf, true);
}

export function useChatDispatch(): Dispatch<ChatAction> {
  return useStore().dispatch;
}

// For effect-only consumers; render paths use a selector hook.
export function useChatStore(): ChatStore {
  return useStore();
}

/** Null outside a chat tree, for controls that also render there. */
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

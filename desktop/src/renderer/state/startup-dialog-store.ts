// Per session: is Claude Code showing a startup dialog YouCoded cannot turn into buttons?
// usePromptDetector sets it; the "Initializing session…" screen reads it.

import { useCallback, useRef, useSyncExternalStore } from 'react';
import { useChatStore } from './chat-context';
import { HISTORY_EXPAND_PROMPT_ID, type TimelineEntry } from './chat-types';

export interface UnreadableStartupDialog {
  /** The dialog's own first line, as Claude Code printed it ('' when none). */
  heading: string;
}

const current = new Map<string, UnreadableStartupDialog>();
const listeners = new Map<string, Set<() => void>>();

function notify(sessionId: string): void {
  for (const l of listeners.get(sessionId) ?? []) l();
}

export function setUnreadableStartupDialog(sessionId: string, dialog: UnreadableStartupDialog | null): void {
  const prev = current.get(sessionId);
  if (!dialog) {
    if (!prev) return;
    current.delete(sessionId);
  } else {
    if (prev && prev.heading === dialog.heading) return;
    current.set(sessionId, dialog);
  }
  notify(sessionId);
}

export function getUnreadableStartupDialog(sessionId: string): UnreadableStartupDialog | null {
  return current.get(sessionId) ?? null;
}

export function useUnreadableStartupDialog(sessionId: string | null): UnreadableStartupDialog | null {
  const subscribe = useCallback((cb: () => void) => {
    if (!sessionId) return () => {};
    let set = listeners.get(sessionId);
    if (!set) { set = new Set(); listeners.set(sessionId, set); }
    set.add(cb);
    return () => { set!.delete(cb); if (!set!.size) listeners.delete(sessionId); };
  }, [sessionId]);
  const get = useCallback(() => (sessionId ? current.get(sessionId) ?? null : null), [sessionId]);
  return useSyncExternalStore(subscribe, get);
}

/**
 * Are the message box (and touch key row) off? Chat view: until started, or a message lands in
 * a startup dialog. Always for a chat that moved away or ended. Touch terminal view: that box IS the terminal's keyboard, so it must work
 * before the session starts. Desktop terminal types into xterm and is never gated.
 */
export function composerDisabled(s: { moved: boolean; ended?: boolean; started: boolean; terminalTouch: boolean }): boolean {
  return s.moved || !!s.ended || (!s.started && !s.terminalTouch);
}

/** What the switched-off box says instead of its usual hint. */
export function composerDisabledReason(s: { moved: boolean; ended?: boolean; started: boolean; promptWaiting: boolean }): string {
  if (s.moved) return 'This chat moved to another device';
  if (s.ended) return 'This chat has ended';
  return !s.started && !s.promptWaiting ? 'Starting…' : 'Waiting for approval...';
}

/** Listed sessions that have STARTED: a window connecting during startup dialogs must keep
 *  that chat gated. */
export function startedIds(list: ReadonlyArray<{ id: string; awaitingStart?: boolean }>): string[] {
  return list.filter((s) => !s.awaitingStart).map((s) => s.id);
}

/**
 /** Claude Code sessions are announced with `awaitingStart` until their first hook. */
export function announcedAsStarted(info: { awaitingStart?: boolean }): boolean {
  return !info.awaitingStart;
}

/** Sessions the summary says started that this screen does not hold as started. */
export function startedFromSummaries(summaries: Record<string, { started?: boolean } | undefined> | null, known: ReadonlySet<string>): string[] {
  if (!summaries) return [];
  return Object.keys(summaries).filter((id) => summaries[id]?.started === true && !known.has(id));
}

/** Any unanswered prompt card (not the "See previous messages" row): App hides the
 *  initializing cover, which would sit over it. */
export function usePendingPromptActive(sessionId: string | null): boolean {
  // Cached selector: keyed on the timeline array's identity, so streamed words never re-render
  // the shell.
  const store = useChatStore();
  const cache = useRef<{ timeline: TimelineEntry[] | null; active: boolean }>({ timeline: null, active: false });
  const subscribe = useCallback((cb: () => void) => store.subscribeSession(sessionId ?? '', cb), [store, sessionId]);
  const getSnapshot = useCallback((): boolean => {
    if (!sessionId) return false;
    const session = store.getSession(sessionId);
    if (cache.current.timeline !== session.timeline) {
      cache.current = {
        timeline: session.timeline,
        active: session.timeline.some((e) =>
          e.kind === 'prompt' && !e.prompt.completed && e.prompt.promptId !== HISTORY_EXPAND_PROMPT_ID),
      };
    }
    return cache.current.active;
  }, [store, sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

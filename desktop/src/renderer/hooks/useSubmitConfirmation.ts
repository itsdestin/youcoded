import { isWatchedChat } from '../state/watch-state';
import type { SessionProvider } from '../../shared/types';
import { isClaudeCode } from '../../shared/session-capabilities';
import { useCallback, useEffect, useRef } from 'react';
import { useChatStore } from '../state/chat-context';
import { canRetrySubmit, screenInputBlock } from '../state/pty-input-gate';
import { isPastTabId, peekFirstMessage } from '../state/past-chat-reader';
import type { TimelineEntry } from '../state/chat-types';

// An optimistic bubble still pending after this, in an observably idle session, gets one
// `\r`. CC can take 7-8s to show a spinner and writes the user line to the transcript only
// once the turn streams. A spurious `\r` on an empty box is ignored by CC.
const RETRY_DELAY_MS = 8000;

// Recheck delay while Claude is busy.
const RECHECK_DELAY_MS = 1000;

// Enter recovers only words actually typed into the terminal. A direct or queued send never was, nor was a message
// kept on screen (`neverTyped`), and one noted "didn't send" may not have been: Enter could submit a draft or answer a menu.
function typedIntoTerminal(entry: Extract<TimelineEntry, { kind: 'user' }>): boolean {
  return entry.sendTransport !== 'direct' && entry.sendTransport !== 'queue' && !entry.neverTyped && !entry.sendNote;
}

interface TrackedSubmit {
  sessionId: string;
  timer: ReturnType<typeof setTimeout>;
}

interface UseSubmitConfirmationArgs {
  // Suppresses the `\r` while the user is in that session's terminal view.
  activeSessionId: string | null;
  activeViewMode: 'chat' | 'terminal';
  // Only Claude PTY sessions have the lost-byte failure; others are never tracked.
  providerForSession?: (sessionId: string) => SessionProvider | undefined;
}

/**
 * Recovers chat→PTY submits that did not reach Claude: on Windows ConPTY the gap between body and `\r` can
 * collapse while Claude renders, so the `\r` arrives as paste text and the message sits unsent. The bubble's
 * `pending` flag is the authority; if it stays set and Claude is idle with no prompt up (canRetrySubmit), send
 * one bare `\r`.
 */
export function useSubmitConfirmation(args: UseSubmitConfirmationArgs) {
  // The timer reads the latest state, not a scheduled-time snapshot.
  const store = useChatStore();
  // Same for the session/view inputs.
  const argsRef = useRef(args);
  argsRef.current = args;

  const trackedRef = useRef<Map<string, TrackedSubmit>>(new Map());
  // One Enter per message, ever. Held apart from the timers: a bubble that leaves tracking (a note on it) and comes
  // back must not be pressed again.
  const pressedRef = useRef<Set<string>>(new Set());

  const attemptRetry = useCallback((messageId: string) => {
    const tracked = trackedRef.current;
    const info = tracked.get(messageId);
    if (!info) return;

    const session = store.getState().get(info.sessionId);
    if (!session) {
      tracked.delete(messageId);
      return;
    }

    const stillPending = session.timeline.find(
      (e) => e.kind === 'user' && e.message.id === messageId && e.pending,
    );
    if (!stillPending || (stillPending.kind === 'user' && !typedIntoTerminal(stillPending))) {
      tracked.delete(messageId);
      return;
    }

    // Not typed yet: it waits for the chat to start (past-chat-reader.ts), and an Enter now would answer a startup question.
    if (stillPending.kind === 'user' && stillPending.sendId && peekFirstMessage(info.sessionId)?.sendId === stillPending.sendId) {
      info.timer = setTimeout(() => attemptRetry(messageId), RETRY_DELAY_MS);
      return;
    }

    // Never `\r` while the user is in this session's terminal view: it would submit their
    // half-typed line. Rechecks once they return to chat.
    if (
      info.sessionId === argsRef.current.activeSessionId &&
      argsRef.current.activeViewMode === 'terminal'
    ) {
      info.timer = setTimeout(() => attemptRetry(messageId), RECHECK_DELAY_MS);
      return;
    }

    // Busy gate. While a prompt or plan approval is up, CC's Ink menu is live in the PTY and a
    // bare `\r` would answer it. attentionState 'ok' alone is not enough (also normal mid-turn),
    // and isThinking stays true forever in the lost state. screenInputBlock covers pop-ups no
    // hook reported (computer-read terminal, pty-input-gate.ts).
    if (!canRetrySubmit(session) || screenInputBlock(info.sessionId)) {
      // Busy: recheck shortly.
      info.timer = setTimeout(() => attemptRetry(messageId), RECHECK_DELAY_MS);
      return;
    }

    // A single byte takes pty-worker's passthrough path, so it arrives as a keystroke, not paste.
    // A chat another device runs has no terminal here: a bare Enter would reach nothing, and the host confirms its own sends (the proxy's answer), so there is nothing to retry from this device.
    if (isWatchedChat(info.sessionId)) { tracked.delete(messageId); return; }
    window.claude.session.sendInput(info.sessionId, '\r');
    // One retry only; the bubble stays pending.
    pressedRef.current.add(messageId);
    tracked.delete(messageId);
  }, []);

  // Track new pending bubbles, drop confirmed ones.
  useEffect(() => {
    // Timeline identity cache: this runs on every store notification, and a pending change always
    // makes a new timeline array, so unchanged sessions are not rescanned.
    const lastTimeline = new Map<string, unknown>();
    const track = () => {
      const tracked = trackedRef.current;
      const seen = new Set<string>();
      const state = store.getState();
      for (const id of lastTimeline.keys()) if (!state.has(id)) lastTimeline.delete(id); // closed sessions
      for (const [sessionId, session] of state) {
        if (lastTimeline.get(sessionId) === session.timeline) {
          for (const [id, info] of tracked) if (info.sessionId === sessionId) seen.add(id);
          continue;
        }
        lastTimeline.set(sessionId, session.timeline);
        // Native sends are in-process; a shell session's bare `\r` would press Enter in the user's
        // shell. An unknown provider counts as Claude (a `\r` to a dead session is a no-op).
        // A past-chat tab ('past:<id>') has no terminal; past-chat-reader.ts sends its held message.
        if (isPastTabId(sessionId)) continue;
        const trackProvider = argsRef.current.providerForSession?.(sessionId);
        // Only a Claude PTY can be written a bare Enter.
        if (!isClaudeCode(trackProvider)) continue;
        for (const entry of session.timeline) {
          if (entry.kind !== 'user' || !entry.pending || !typedIntoTerminal(entry)) continue;
          const messageId = entry.message.id;
          if (pressedRef.current.has(messageId)) continue;
          seen.add(messageId);
          if (tracked.has(messageId)) continue;
          tracked.set(messageId, {
            sessionId,
            timer: setTimeout(() => attemptRetry(messageId), RETRY_DELAY_MS),
          });
        }
      }
      for (const [id, info] of tracked) {
        if (!seen.has(id)) {
          clearTimeout(info.timer);
          tracked.delete(id);
        }
      }
    };
    track();
    return store.subscribeAll(track);
  }, [store, attemptRetry]);

  // Unmount only.
  useEffect(
    () => () => {
      for (const info of trackedRef.current.values()) clearTimeout(info.timer);
      trackedRef.current.clear();
    },
    [],
  );
}

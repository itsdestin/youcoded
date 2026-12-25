// The two live listeners every chat screen runs, written ONCE: the transcript stream and the computer's `session:live` pushes.
//
// One module so the main window and the buddy translate, route and batch identically. A
// screen's own differences arrive as dependencies.
import type { TranscriptEvent } from '../../shared/types';
import { routeTranscriptEvent, type TranscriptRouteDeps } from './transcript-batch';
import { applySessionLive, type SessionLiveDeps } from './apply-session-live';

export interface TranscriptFeedDeps extends TranscriptRouteDeps {
  /** Only this session's events (the buddy watches one conversation). Omitted = every session (the main window). */
  only?: string | null;
  /** A live event proves main can read the transcript: re-ask a failed first page. */
  onLiveActivity(sessionId: string): void;
}

/** Listen to the transcript stream; returns the unsubscribe (a no-op where the host has no such channel). */
export function attachTranscriptFeed(deps: TranscriptFeedDeps): () => void {
  const handler = window.claude.on.transcriptEvent?.((event: TranscriptEvent) => {
    if (!event?.type || !event?.sessionId) return;
    if (deps.only && event.sessionId !== deps.only) return;
    deps.onLiveActivity(event.sessionId);
    routeTranscriptEvent(event, deps);
  });
  return () => { if (handler) window.claude.off('transcript:event', handler); };
}

/** Listen to the computer's shared lines and live facts (`session:live`); returns the unsubscribe. */
export function attachSessionLiveFeed(deps: SessionLiveDeps & { only?: string | null }): () => void {
  const off = window.claude.on.sessionLive?.((live) => {
    if (deps.only && live?.sessionId !== deps.only) return;
    applySessionLive(live, deps);
  });
  return () => { if (typeof off === 'function') off(); };
}

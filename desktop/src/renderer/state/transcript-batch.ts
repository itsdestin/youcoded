// The transcript batcher: actions are batched into animation frames (a 16 ms timer when
// hidden). A module so session-fill.ts can flush between `before` and the page.
import { queueNews } from './queue-news';
import type { ChatAction } from './chat-types';
import { eventToAction } from './transcript-event-actions';
import { getCapabilities } from '../platform';
import type { TranscriptEvent } from '../../shared/types';
import type { SessionLive } from '../../shared/session-live-types';
import { setMediaJobs } from './media-jobs-store';
import { takeBackStopped } from './take-back';
import { forgetUnconfirmedSend, messageArrived } from './unconfirmed-sends';

// One call per frame, so the store notifies once.
type DispatchBatch = (actions: ChatAction[]) => void;

export interface TranscriptRouteDeps {
  /** The frame batcher every transcript action goes through. */
  batcher: Pick<TranscriptBatcher, 'push'>;
  /** Did THIS window just run /compact? */
  compactionPending(sessionId: string): boolean;
  /** The statusline's context reading, or null. */
  fallbackContextTokens(sessionId: string): number | null;
}

/** One live transcript event into the frame batch. EVERY action goes through it, or a direct
 *  dispatch overtakes those waiting (a /clear drawn above the message sent before it).
 *  Exported so a test can pin the routing. */
export function routeTranscriptEvent(event: TranscriptEvent, deps: TranscriptRouteDeps): void {
  // Only a compaction pays for the lookups.
  const compacting = event.type === 'compact-summary';
  const actions = eventToAction(event, {
    live: true,
    compactionPending: compacting ? deps.compactionPending(event.sessionId) : undefined,
    // Current hosts certify results; a stale summary must not borrow the live spinner.
    allowLegacyCompaction: compacting ? !getCapabilities().sessionRecord : undefined,
    fallbackContextTokens: compacting ? deps.fallbackContextTokens(event.sessionId) : undefined,
  });
  for (const action of actions) deps.batcher.push(action);
}

/**
 * One shared line or fact from the computer's record (`session:live`) as reducer actions,
 * through the same batcher as transcript events so ordering holds. Screens don't infer these
 * themselves (shared/session-live-types.ts). The compaction spinner takes this screen's own
 * context reading for the "freed" figure.
 */
export function routeSessionLive(live: SessionLive, deps: { batcher: Pick<TranscriptBatcher, 'push'>; contextTokens(sessionId: string): number | null; now?: () => number }): void {
  const { sessionId } = live;
  const now = deps.now ?? Date.now;
  switch (live.kind) {
    case 'stop-confirmed':
      deps.batcher.push({ type: 'DIRECT_STOP_CONFIRMED', sessionId, uuid: `direct-stop-${live.id}`, userUuid: live.userUuid, timestamp: live.at });
      return;
    case 'queue':
      queueNews(sessionId);
      takeBackStopped(sessionId, live.queue);
      // a Claude Code line carries no send number: the running computer's queue says which sends are now lines, or rows on screen
      for (const b of live.bound ?? []) messageArrived(b.sendId);
      // (a row a Stop took back never reached the program: its words are meant to return to the box, under a new number)
      for (const row of live.queue) if (row.sendId) (row.takenBack ? forgetUnconfirmedSend : messageArrived)(row.sendId);
      deps.batcher.push({ type: 'QUEUE_SYNCED', sessionId, queue: live.queue, ...(live.bound ? { bound: live.bound } : {}), ...(live.sending ? { sending: live.sending, at: now() } : {}) });
      return;
    case 'model':
      deps.batcher.push({ type: 'MODEL_ANNOUNCED', sessionId, model: live.model });
      return;
    case 'model-switch':
      deps.batcher.push({ type: 'MODEL_SWITCH_MARKER', sessionId, markerId: live.id, timestamp: live.at ?? now(), label: live.label });
      return;
    case 'model-switch-retract':
      deps.batcher.push({ type: 'MODEL_SWITCH_RETRACT', sessionId, markerId: live.id });
      return;
    case 'clear':
      deps.batcher.push({ type: 'CLEAR_TIMELINE', sessionId, markerId: live.id, timestamp: live.at ?? now() });
      return;
    case 'compact-start':
      deps.batcher.push({ type: 'COMPACTION_PENDING', sessionId, cardId: live.id, ...(live.startedAt !== undefined ? { timestamp: live.startedAt } : {}), beforeContextTokens: deps.contextTokens(sessionId), hostOwned: true });
      return;
    case 'compact-end':
      // A Stop drops the spinner quietly; anything else leaves the failed note.
      deps.batcher.push(live.outcome === 'cancelled'
        ? { type: 'COMPACTION_CANCELLED', sessionId, operationId: live.id }
        : { type: 'COMPACTION_COMPLETE', sessionId, operationId: live.id, markerId: `compact-end-${live.id}`, afterContextTokens: null, aborted: true });
      return;
    case 'prompt-show':
      deps.batcher.push({
        type: 'SHOW_PROMPT', sessionId, promptId: live.promptId, title: live.title, description: live.description,
        buttons: live.buttons as never, defaultIndex: live.defaultIndex, instance: live.instance,
      });
      return;
    case 'prompt-dismiss':
      deps.batcher.push({ type: 'DISMISS_PROMPT', sessionId, promptId: live.promptId });
      return;
    case 'attention':
      // 'ok' clears only the computer's own "stuck".
      deps.batcher.push(live.state === 'ok'
        ? { type: 'ATTENTION_STATE_CHANGED', sessionId, state: 'ok', onlyFrom: 'stuck' }
        : { type: 'ATTENTION_STATE_CHANGED', sessionId, state: live.state });
      return;
    case 'browser-ask':
      deps.batcher.push({ type: 'BROWSER_ASK_CHANGED', sessionId, prompt: live.prompt });
      return;
    case 'media-ask':
      // The money card, or null once resolved.
      deps.batcher.push({ type: 'MEDIA_ASK_CHANGED', sessionId, ask: live.ask });
      return;
    case 'media-jobs':
      // Job cards read their own store, not chat state.
      setMediaJobs(sessionId, live.jobs);
      return;
    case 'workflow':
      deps.batcher.push({ type: 'WORKFLOW_PROGRESS', sessionId, toolUseId: live.toolUseId, progress: live.progress });
      return;
    case 'running-work':
      deps.batcher.push({ type: 'RUNNING_WORK_CHANGED', sessionId, work: live.work });
      return;
    case 'native-startup':
    case 'input-block':
    case 'limit-resume': // its own store too (limit-resume-store.ts), written by applySessionLive
      // Read by the send gates from screen-input-store.ts (written by applySessionLive).
      return;
  }
}

export interface TranscriptBatcher {
  /** Next frame (16 ms while hidden). */
  push(action: ChatAction): void;
  /** Apply everything queued, synchronously. */
  flush(): void;
  /** Anything still queued is dropped. */
  dispose(): void;
}

// Installed and disposed by App's effect.
let active: TranscriptBatcher | null = null;

/**
/**
 * Cap on streamed-text redraws per second; a tunable product trade-off. One redraw
 * per screen frame is costly on fast or GPU-less machines, and 30 steps a second still reads
 * as continuous. Screens at 45 Hz or below aren't throttled; `Infinity` = every frame.
 */
const STREAM_REDRAW_TARGET_HZ = 30;
// The frame period is estimated from recent consecutive frames (a 40 ms+ gap restarts). Too
// few or uneven gaps (variable refresh, skipped frames) mean "do not throttle".
const FRAME_SAMPLES = 8;
const MIN_SAMPLES = 5;
const QUIET_GAP_MS = 40;
// Keep watching frames after the last words: a callback armed only by a word would learn a
// multiple of the period.
const WATCH_AFTER_WORDS_MS = 100;
// WHY (Mesh test rig, chat view froze while Claude's answers kept arriving): a window that is not being painted (covered, on another
// desktop, a Wayland surface the compositor stopped asking for frames) can stop running animation frames while `visibilityState`
// still says "visible", so the frame that flushes the queue never came, nothing flushed, and every later push saw "a frame is already
// armed" and stood down: the screen stayed on its old lines, and a message just sent showed "Not sure this was sent" although it had
// been delivered. A plain timer does not depend on painting, so it is armed beside the frame as a safety net: when frames run it never
// fires (a frame flush clears it), when they do not it applies the queue at most this long after the first push.
const FRAME_STALL_FALLBACK_MS = 100;

export function installTranscriptBatcher(dispatch: DispatchBatch): TranscriptBatcher {
  const pending: ChatAction[] = [];
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  // The frame-stall safety net (FRAME_STALL_FALLBACK_MS): separate from timerId, which means "the window is hidden, flush on a timer".
  let stallTimerId: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  // Null until the first, so the first update after a quiet spell is never delayed.
  let lastFrameFlushAt: number | null = null;
  let stamps: number[] = [];
  let lastWordsFrameAt = -Infinity;

  function observeFrame(frameTime: number) {
    const prev = stamps[stamps.length - 1];
    if (prev !== undefined && (frameTime - prev <= 0 || frameTime - prev >= QUIET_GAP_MS)) stamps = [];
    stamps.push(frameTime);
    if (stamps.length > FRAME_SAMPLES + 1) stamps.shift();
  }

  /** Flush on every k-th frame so the step is at most one target interval (50 Hz → 1,
   *  120 → 4, 180 → 6). Null without a trustworthy estimate. */
  function throttle(): { k: number; period: number } | null {
    if (stamps.length < MIN_SAMPLES + 1) return null;
    const gaps = stamps.slice(1).map((t, i) => t - stamps[i]);
    const median = [...gaps].sort((a, b) => a - b)[gaps.length >> 1];
    // Every gap near the median: jitter yes, mixed rates or a skipped frame no.
    if (gaps.some((g) => Math.abs(g - median) > Math.max(0.35 * median, 3.2))) return null;
    // First-to-last cancels timestamp jitter, stable where the ratio is a whole number.
    const period = (stamps[stamps.length - 1] - stamps[0]) / gaps.length;
    const k = Math.max(1, Math.floor(1000 / (STREAM_REDRAW_TARGET_HZ * period) + 0.05));
    return k > 1 ? { k, period } : null;
  }

  function clearScheduled() {
    if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
    if (timerId !== null) { clearTimeout(timerId); timerId = null; }
    if (stallTimerId !== null) { clearTimeout(stallTimerId); stallTimerId = null; }
  }

  function flush() {
    clearScheduled();
    if (disposed) return;
    const batch = pending.splice(0);
    if (batch.length > 0) dispatch(batch);
  }

  function push(action: ChatAction) {
    // A push after dispose must not arm a frame.
    if (disposed) return;
    pending.push(action);
    // The safety net is armed on EVERY push that finds none armed, even when a frame is already waiting (that waiting frame is exactly
    // what may never come).
    if (stallTimerId === null && !document.hidden) {
      stallTimerId = setTimeout(() => { stallTimerId = null; if (!disposed && pending.length > 0) flush(); }, FRAME_STALL_FALLBACK_MS);
    }
    if (rafId !== null || timerId !== null) return;
    // Electron suspends rAF while hidden, which froze state while timers ran (the submit retry
    // then typed a stray \r into the PTY), so hidden windows batch on a timeout.
    if (document.visibilityState === 'hidden') {
      timerId = setTimeout(flush, 16);
    } else {
      rafId = requestAnimationFrame(onFrame);
    }
  }

  // The frame's own timestamp is the vsync time; a caller passing none is never throttled.
  function onFrame(frameTime?: number) {
    rafId = null;
    if (disposed) return;
    if (typeof frameTime === 'number') {
      observeFrame(frameTime);
      if (pending.length === 0) {
        // Nothing to draw: watch briefly, then stop.
        if (frameTime - lastWordsFrameAt < WATCH_AFTER_WORDS_MS) rafId = requestAnimationFrame(onFrame);
        return;
      }
      lastWordsFrameAt = frameTime;
      const t = throttle();
      // (k - 0.5) periods: the half absorbs jitter, so an early frame isn't skipped.
      if (t && lastFrameFlushAt !== null && frameTime >= lastFrameFlushAt
          && frameTime - lastFrameFlushAt < (t.k - 0.5) * t.period) {
        // Too soon: keep the queue. Only delayed, never reordered or dropped.
        rafId = requestAnimationFrame(onFrame);
        return;
      }
      lastFrameFlushAt = frameTime;
      flush();
      if (!disposed && rafId === null && timerId === null) rafId = requestAnimationFrame(onFrame);
      return;
    }
    flush();
  }

  // A pending rAF may never fire once hidden; hand the batch to a timeout.
  function onVisibilityChange() {
    if (document.visibilityState === 'hidden' && rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
      if (timerId === null) timerId = setTimeout(flush, 16);
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange);

  const batcher: TranscriptBatcher = {
    push,
    flush,
    dispose() {
      disposed = true;
      clearScheduled();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (active === batcher) active = null;
    },
  };
  active = batcher;
  return batcher;
}

/** No-op when no batcher is installed. */
export function flushTranscriptActions(): void {
  active?.flush();
}

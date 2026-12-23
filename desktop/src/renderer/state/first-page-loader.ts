import type { ChatAction } from './chat-types';
import type { TranscriptPageRequest, TranscriptPageResult } from '../../shared/types';
import type { OpenReply, Push } from '../../shared/session-open-types';
import { decideFirstPage, FIRST_PAGE_RETRY_MS } from './first-page-retry';
import { applyOpenReply } from './session-fill';

/**
 * Loads each session's first (newest) page of history exactly once, without ever leaving a
 * live conversation blank because that load failed:
 *  - a resume locator that arrives after the first ask is picked up by the running attempt;
 *  - a failed load is forgotten and the next live event asks again (bounded);
 *  - a reopened chat also asks again by itself before the chat says its messages could not be loaded;
 *  - a renderer rebuilt under running sessions passes `toEnd`, or the page stops where the
 *    live tailer started and messages vanish.
 * The first request is `session:open`, whose answer also carries what only the computer's
 * memory holds (session-fill.ts); a reconnect refills from where it got to. Page retries use
 * `transcript:page`.
 */

interface PageLocator { claudeSessionId: string; projectSlug: string }
/** What a caller knows about where this session's first page comes from: the
 *  resume locator, and/or `toEnd` — this renderer was rebuilt while the session
 *  kept running, so the page must read to EOF (TranscriptPageRequest.toEnd). */
export type PageHint = Partial<PageLocator> & { toEnd?: boolean; /** Reopened, so it has a history to show. */ resumed?: boolean };

/** Whole load runs (each up to decideFirstPage's attempt budget) per session,
 *  counting the first. Bounded so a session that never gets a transcript (a
 *  plain shell) cannot keep asking on every event. */
export const FIRST_PAGE_MAX_RUNS = 4;
/** Tries a reopened chat gets by itself after a failed load, before the chat says so. */
const AUTO_RETRIES = 2;

export interface FirstPageLoaderDeps {
  /** `session:open`. Rejects, or answers undefined, on a bridge with no host record to fill from (the Android app's own runtime). */
  open: (req: { sessionId: string; claudeSessionId?: string; projectSlug?: string; fresh?: boolean }) => Promise<OpenReply | undefined>;
  /** `transcript:page`, for the retry while the transcript is not found yet. */
  requestPage: (req: TranscriptPageRequest) => Promise<TranscriptPageResult | null | undefined>;
  dispatch: (action: ChatAction) => void;
  /** Apply the transcript events handed to the frame batcher (see session-fill.ts). */
  flush: () => void;
  /** Hand pushes to the listeners a live push reaches (`window.claude.session.play`). */
  play: (pushes: Push[]) => void;
  /** The computer says this conversation has ended (it ended while this screen was away): show it as ended and stop asking. */
  gone?: (sessionId: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

type FillOutcome = 'ok' | 'failed';

export interface FirstPageLoader {
  /** Fill `sessionId` from a fresh page unless it is loading or loaded already. A `hint` reaches an attempt already in flight. */
  load: (sessionId: string, hint?: PageHint) => Promise<FillOutcome>;
  /** Fill it AGAIN: a reconnect sends where this screen got to and gets back only what it missed (or a fresh page when it cannot
   *  be continued); `fresh` (Refresh) always takes a fresh page. Waits for a load already running instead of starting a second. */
  refill: (sessionId: string, opts: { fresh: boolean }) => Promise<FillOutcome>;
  /** Start watching a conversation on a phone: a first fill, or a refill of only what was missed.
   *  `session:open` is what makes the computer start sending it. */
  watch: (sessionId: string, hint?: PageHint) => Promise<FillOutcome>;
  /** Drops a fill in flight after the phone sent `session:unwatch`: its answer is applied to
   *  nothing, so the next `watch` must start a new open instead of joining it. */
  abandon: (sessionId: string) => void;
  /** The person's Try again: asks even after the automatic runs are used up. */
  retry: (sessionId: string) => Promise<FillOutcome>;
  /** A live transcript event arrived: re-ask if this session's load failed. */
  noteLiveActivity: (sessionId: string) => void;
  /** Forget every session not in `liveIds` (closed sessions; a native id can
   *  legitimately come back and must get its history again). */
  retainOnly: (liveIds: ReadonlySet<string>) => void;
}

export function createFirstPageLoader(deps: FirstPageLoaderDeps): FirstPageLoader {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  /** Loading now, or loaded — the value is the run's token, so a run whose
   *  session was closed (and maybe reopened under the same id) mid-await can
   *  tell it is no longer current and records nothing. */
  const busyOrDone = new Map<string, object>();
  /** Loads that did not succeed, awaiting a live event to try again. */
  const failed = new Set<string>();
  const runs = new Map<string, number>();
  const autoRetries = new Map<string, number>();
  const hints = new Map<string, PageHint>();
  /** The run in flight per session: a caller that orders work after the page
   *  must wait for it, not resolve at once. */
  const inflight = new Map<string, Promise<FillOutcome>>();

  /** A load lost to the connection (`outcomeUnknown`) does not use up a run. Only then: any other
   *  throw fails every time and would be retried on every live event without end. */
  const unCount = (sid: string, opts: { refill: boolean }, err: unknown): void => {
    const lost = (err as { outcomeUnknown?: unknown } | null)?.outcomeUnknown === true || (err as Error | null)?.message === 'Server switched';
    if (!opts.refill && lost) runs.set(sid, Math.max(0, (runs.get(sid) ?? 1) - 1));
  };

  const fail = (sid: string): FillOutcome => {
    // WHY only a reopened chat: a new chat or a terminal has no transcript yet, which is not a failure to show.
    const h = hints.get(sid);
    const reopened = !!(h?.claudeSessionId || h?.resumed);
    // Its own count, not `runs`: a dropped connection gives a run back and would retry for ever.
    const tried = autoRetries.get(sid) ?? 0;
    const again = reopened && tried < AUTO_RETRIES && (runs.get(sid) ?? 0) < FIRST_PAGE_MAX_RUNS;
    busyOrDone.delete(sid);
    failed.add(sid);
    if (again) {
      autoRetries.set(sid, tried + 1);
      void sleep(FIRST_PAGE_RETRY_MS * 3 * (tried + 1)).then(() => { if (failed.has(sid)) void load(sid); });
    }
    deps.dispatch({ type: 'HISTORY_PAGE_FAILED', sessionId: sid, ...(again ? { retrying: true } : reopened ? { lost: true } : {}) });
    return 'failed';
  };

  const start = (sid: string, opts: { fresh: boolean; refill: boolean }): Promise<FillOutcome> => {
    const token = {};
    busyOrDone.set(sid, token);
    failed.delete(sid);
    const running = run(sid, token, opts).finally(() => { if (inflight.get(sid) === running) inflight.delete(sid); });
    inflight.set(sid, running);
    return running;
  };

  const load = (sid: string, hint?: PageHint): Promise<FillOutcome> => {
    // Recorded BEFORE the guard: the attempt loop reads it each time round.
    if (hint) hints.set(sid, { ...hints.get(sid), ...hint });
    if (busyOrDone.has(sid)) return inflight.get(sid) ?? Promise.resolve('ok');
    if ((runs.get(sid) ?? 0) >= FIRST_PAGE_MAX_RUNS) return Promise.resolve('ok');
    runs.set(sid, (runs.get(sid) ?? 0) + 1);
    deps.dispatch({ type: 'HISTORY_PAGE_REQUESTED', sessionId: sid });
    // A first load never resumes: anything this screen holds for the id is not to be continued.
    return start(sid, { fresh: true, refill: false });
  };

  const refill = (sid: string, opts: { fresh: boolean }): Promise<FillOutcome> => {
    // A load already running IS a fill; asking again would apply the answer twice.
    const running = inflight.get(sid);
    if (running) return running;
    return start(sid, { fresh: opts.fresh, refill: true });
  };

  const run = async (sid: string, token: object, opts: { fresh: boolean; refill: boolean }): Promise<FillOutcome> => {
    const h = hints.get(sid);
    // A failed refill leaves the screen as it was; only a first load is forgotten and re-asked.
    const bad = (): FillOutcome => (opts.refill ? 'failed' : fail(sid));
    // Attempt 0 is the fill: one `session:open`.
    let reply: OpenReply | undefined;
    try {
      reply = await deps.open({
        sessionId: sid, claudeSessionId: h?.claudeSessionId, projectSlug: h?.projectSlug,
        ...(opts.fresh ? { fresh: true } : {}),
      });
    } catch (err) {
      // The computer could not be asked; a dropped connection says nothing about the session.
      unCount(sid, opts, err);
      return busyOrDone.get(sid) === token ? bad() : 'failed';
    }
    // Closed while we waited (retainOnly dropped it): record nothing.
    if (busyOrDone.get(sid) !== token) return 'failed';
    if (reply && !reply.ok && reply.gone) {
      // An ended conversation is an answer, not a failure.
      deps.gone?.(sid);
      inflight.delete(sid); busyOrDone.delete(sid); failed.delete(sid); runs.delete(sid); autoRetries.delete(sid);
      return 'ok';
    }
    if (!reply || !reply.ok) return bad();

    const filler = { dispatch: deps.dispatch, flush: deps.flush, play: deps.play };
    if (reply.resume === 'events') {
      // Guarded: a throw would reject the whole round, leaving lost-answer buttons waiting.
      try { applyOpenReply(filler, sid, reply, { acceptPage: false }); }
      catch (err) { console.error('[first-page] applying the catch-up failed', err); return bad(); }
      return 'ok';
    }
    const first = reply.page ?? { events: [], cursor: null, hasMore: false, unresolved: true };
    let decision = decideFirstPage(first, 0);
    // The page is applied now only when it is good; otherwise the rest of the answer is applied and the page is asked for again below.
    try { applyOpenReply(filler, sid, reply, { acceptPage: decision === 'accept' }); }
    catch (err) { console.error('[first-page] applying the fill failed', err); return bad(); }
    if (decision === 'accept') { hints.delete(sid); return 'ok'; }
    if (decision === 'give-up') return bad();

    for (let attempt = 1; ; attempt++) {
      await sleep(FIRST_PAGE_RETRY_MS);
      let page: TranscriptPageResult | null | undefined;
      try {
        const hh = hints.get(sid);
        page = await deps.requestPage({ sessionId: sid, beforeCursor: null, toEnd: true,
          claudeSessionId: hh?.claudeSessionId, projectSlug: hh?.projectSlug });
      } catch (err) {
        unCount(sid, opts, err);
        return busyOrDone.get(sid) === token ? bad() : 'failed';
      }
      if (busyOrDone.get(sid) !== token) return 'failed';
      if (!page) return bad();
      decision = decideFirstPage(page, attempt);
      if (decision === 'accept') {
        hints.delete(sid);
        try {
          deps.dispatch({ type: 'HISTORY_PAGE_LOADED', sessionId: sid, events: page.events, cursor: page.cursor,
            hasMore: page.hasMore, reconcileInterrupted: page.reconcileInterrupted === true,
            reconcileInterruptedToolIds: page.reconcileInterruptedToolIds, reconcileBackground: page.reconcileBackground === true });
        } catch (err) {
          // The page replay threw: re-askable, bounded by FIRST_PAGE_MAX_RUNS.
          console.error('[first-page] applying the first page failed', err);
          return bad();
        }
        return 'ok';
      }
      if (decision === 'give-up') return bad();
    }
  };

  const watch = (sid: string, hint?: PageHint): Promise<FillOutcome> => {
    // Never filled here (or its first fill failed and was forgotten): a first fill. Otherwise it is a conversation this page already holds.
    if (!busyOrDone.has(sid) && !inflight.has(sid)) return load(sid, hint);
    return refill(sid, { fresh: false });
  };

  const abandon = (sid: string): void => {
    // Only a fill still running is abandoned; a finished one is a conversation this page holds and resumes from its cursor.
    if (!inflight.has(sid)) return;
    inflight.delete(sid); busyOrDone.delete(sid); failed.delete(sid); runs.delete(sid); autoRetries.delete(sid);
  };

  return {
    load,
    refill,
    watch,
    abandon,
    // One attempt per press: the person is watching, so a failure is said at once.
    retry: (sid) => { if (!busyOrDone.has(sid)) { runs.delete(sid); autoRetries.set(sid, AUTO_RETRIES); } return load(sid); },
    // One Set lookup per live event — the hot path pays nothing else.
    noteLiveActivity: (sid) => { if (failed.has(sid)) void load(sid); },
    retainOnly: (liveIds) => {
      for (const id of failed) if (!liveIds.has(id)) failed.delete(id);
      for (const map of [busyOrDone, runs, hints, inflight, autoRetries]) for (const id of map.keys()) if (!liveIds.has(id)) map.delete(id);
    },
  };
}

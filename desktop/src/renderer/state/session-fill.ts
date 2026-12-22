// Applies a `session:open` answer to a screen (host half: main/session-open.ts), the same way
// for every kind of screen:
//   1. reset the session (only for a fresh page);
//   2. play `before`, the record's recent past, through the live-event handlers;
//   3. prepend the page, deduped by uuid and tool id, so `before` may overlap it;
//   4. play `after`: what only memory holds, or just the missed events.
// first-page-loader.ts decides whether the page is good enough; nothing here retries.
import type { ChatAction } from './chat-types';
import type { OpenReply, Push } from '../../shared/session-open-types';

export interface FillDeps {
  dispatch: (action: ChatAction) => void;
  /** `before` must land before the page, so flush the frame batcher. */
  flush: () => void;
  /** Through the listeners a live push reaches. */
  play: (pushes: Push[]) => void;
}

export type OpenOk = Extract<OpenReply, { ok: true }>;

// A past chat continued from a phone already shows history: a reset with no page yet would
// blank it while the loader asks again, so it waits for the page.
const holdUntilPage = new Set<string>();
export function holdHistoryUntilPage(sessionId: string): void { holdUntilPage.add(sessionId); }

export function applyOpenReply(deps: FillDeps, sessionId: string, reply: OpenOk, opts: { acceptPage: boolean }): void {
  const held = holdUntilPage.has(sessionId);
  if (reply.resume === 'page' && held && !(opts.acceptPage && reply.page)) {
    deps.dispatch({ type: 'HISTORY_PAGE_REQUESTED', sessionId });
  } else if (reply.resume === 'page') {
    holdUntilPage.delete(sessionId);
    deps.dispatch({ type: 'SESSION_FILL_RESET', sessionId });
    deps.play(reply.before);
    deps.flush();
    const page = reply.page;
    if (opts.acceptPage && page) {
      deps.dispatch({
        type: 'HISTORY_PAGE_LOADED', sessionId, events: page.events, cursor: page.cursor, hasMore: page.hasMore,
        reconcileInterrupted: page.reconcileInterrupted === true, reconcileInterruptedToolIds: page.reconcileInterruptedToolIds, reconcileBackground: page.reconcileBackground === true,
      });
    } else {
      // Page not ready: the loader asks again, and `loading` idles the scroll-up sentinel.
      deps.dispatch({ type: 'HISTORY_PAGE_REQUESTED', sessionId });
    }
  }
  // A page from disk can't say a turn is in flight; the record can.
  deps.dispatch({ type: 'SESSION_WORKING_SYNCED', sessionId, working: reply.facts.working });
  deps.play(reply.after);
}

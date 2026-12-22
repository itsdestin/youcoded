import type { TranscriptPageResult } from '../../shared/types';

/** What to do with the answer to a first-page history request; separate from App.tsx so it
 *  can be tested. */
export type FirstPageDecision =
  /** Record it: this is the real state of the conversation's history. */
  | 'accept'
  /** Ask again shortly. */
  | 'retry'
  /** Stop asking, and record NOTHING — see below. */
  | 'give-up';

/** Attempts for an ambiguous empty page (no history, or transcript not resolved yet). */
export const FIRST_PAGE_ATTEMPTS = 3;

/** Attempts for a page main reported UNRESOLVED (usually a just-resumed Claude Code session
 *  whose SessionStart hook has not landed). Bounded: a plain shell never has a transcript. */
export const FIRST_PAGE_UNRESOLVED_ATTEMPTS = 8;

/** Delay between attempts, for every caller of decideFirstPage. */
export const FIRST_PAGE_RETRY_MS = 400;

export function decideFirstPage(page: TranscriptPageResult, attempt: number): FirstPageDecision {
  if (page.unresolved) {
    // Never record a page main could not find: hasMore:false would mean "reached the start"
    // and remove the scroll-up sentinel for good.
    return attempt < FIRST_PAGE_UNRESOLVED_ATTEMPTS - 1 ? 'retry' : 'give-up';
  }
  const ambiguousEmpty = page.events.length === 0 && !page.hasMore;
  if (ambiguousEmpty && attempt < FIRST_PAGE_ATTEMPTS - 1) return 'retry';
  return 'accept';
}

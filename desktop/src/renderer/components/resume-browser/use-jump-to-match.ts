// Opens a previewed conversation near the message a search matched: finds it in the loaded pages (reading a few
// older ones if needed), scrolls there once and highlights the words.
import { useEffect, useLayoutEffect, useRef } from 'react';
import { resolveBodyRanges } from '../chat-message-find';
import type { SessionChatState } from '../../state/chat-types';

const HIGHLIGHT = 'search-match';
/** A page is 30 turns; past this the preview simply stays where it opened. */
const MAX_OLDER_PAGES = 8;
/** The match sits this far down the pane, clear of the floating title card. */
const PLACE = 0.3;
/** Long enough for folded messages around the new position to be drawn. */
const SETTLE_MS = 80;

const highlights = (): Map<string, unknown> | null =>
  (typeof CSS !== 'undefined' && typeof (window as any).Highlight === 'function' ? (CSS as any).highlights ?? null : null);

export function useJumpToMatch(o: {
  anchor?: string;
  /** Space-separated, so the pane's props stay primitive. */
  words?: string;
  /** This pane is on screen. */
  active: boolean;
  session: SessionChatState | undefined;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  hasMore: boolean;
  loadingOlder: boolean;
  loadOlder: () => unknown;
}) {
  const { anchor, words, active, session, scrollRef, hasMore, loadingOlder, loadOlder } = o;
  // One jump per match: a reader who has scrolled away is not pulled back.
  const jumped = useRef<string | null>(null);
  const older = useRef(0);
  const target = useRef<string | null>(null);

  // A layout effect so a new match starts its count BEFORE the search below runs, not after.
  useLayoutEffect(() => { older.current = 0; }, [anchor]);

  useLayoutEffect(() => {
    if (!anchor) { jumped.current = null; target.current = null; return; }
    if (!active || !session) return;
    let key: string | null = null;
    for (const entry of session.timeline) {
      if (entry.kind === 'user' && !entry.injected && entry.message.content.includes(anchor)) key = entry.message.id;
      if (entry.kind === 'assistant-turn' && session.assistantTurns.get(entry.turnId)?.segments.some((s) => s.type === 'text' && s.content.includes(anchor))) key = entry.turnId;
    }
    target.current = key;
    if (!key) {
      if (hasMore && !loadingOlder && older.current < MAX_OLDER_PAGES) { older.current++; void loadOlder(); }
      return;
    }
    if (jumped.current === anchor) return;
    jumped.current = anchor;
    place(scrollRef.current, key);
  }, [anchor, active, session, hasMore, loadingOlder, loadOlder, scrollRef]);

  useEffect(() => {
    const registry = highlights();
    if (!anchor || !words || !active || !registry) return;
    const timer = setTimeout(() => {
      const el = target.current ? entryEl(scrollRef.current, target.current) : null;
      if (!el) return;
      const ranges = words.split(' ').flatMap((w) => resolveBodyRanges(el, w, true));
      registry.set(HIGHLIGHT, new (window as any).Highlight(...ranges));
    }, SETTLE_MS);
    return () => { clearTimeout(timer); registry.delete(HIGHLIGHT); };
  }, [anchor, words, active, session, scrollRef]);
}

function entryEl(root: HTMLElement | null, key: string): HTMLElement | null {
  if (!root) return null;
  // Compared, not built into a selector: an id is data.
  return Array.from(root.querySelectorAll<HTMLElement>('[data-entry-key]')).find((el) => el.dataset.entryKey === key) ?? null;
}

// Only the pane scrolls: scrollIntoView would also move the panel around it.
function place(root: HTMLElement | null, key: string): void {
  const el = entryEl(root, key);
  if (!root || !el) return;
  root.scrollTop += el.getBoundingClientRect().top - root.getBoundingClientRect().top - root.clientHeight * PLACE;
}

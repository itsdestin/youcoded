// Matching and ranking for "search what was said". Pure: the index's turns go in, one hit per conversation comes out.
import type { IndexTurn } from './index-core';
import type { ChatsearchProvider } from '../../shared/chatsearch-refs';
import { contentQueryTerms, type ContentHit } from '../../shared/content-search-types';

export { contentQueryTerms };

/** A card is about 60 characters wide: the match must sit near the start or the ellipsis hides it. */
const SNIPPET_LEAD = 24;
const SNIPPET_MAX = 120;
const ANCHOR_MAX = 60;
const MAX_HITS = 500;

interface Best { rank: number; ts: string; text: string }
interface Conversation { provider: ChatsearchProvider; found: Set<string>; best: Best }

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

function snippetOf(text: string, phrase: string, terms: string[]): string {
  const line = oneLine(text);
  const lower = line.toLowerCase();
  let at = lower.indexOf(phrase);
  if (at < 0) at = Math.min(...terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0));
  if (!Number.isFinite(at)) at = 0;
  let start = Math.max(0, at - SNIPPET_LEAD);
  // Begin on a word, not mid-way through one.
  if (start > 0) {
    const space = line.indexOf(' ', start);
    if (space >= 0 && space < at) start = space + 1;
  }
  const end = Math.min(line.length, start + SNIPPET_MAX);
  return `${start > 0 ? '…' : ''}${line.slice(start, end).trim()}${end < line.length ? '…' : ''}`;
}

/** From the first matched word to the end of its line, unchanged, so `includes` finds it in the preview. */
function anchorOf(text: string, terms: string[]): string {
  const lower = text.toLowerCase();
  const found = terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0);
  const at = found.length ? Math.min(...found) : 0;
  const rest = text.slice(at, at + ANCHOR_MAX);
  const nl = rest.search(/[\r\n]/);
  return nl > 0 ? rest.slice(0, nl) : rest;
}

export function createContentMatcher(query: string) {
  const parsed = contentQueryTerms(query);
  if (!parsed) return null;
  const { phrase, terms } = parsed;
  const conversations = new Map<string, Conversation>();

  return {
    terms,
    add(provider: ChatsearchProvider, turn: IndexTurn): void {
      const lower = oneLine(turn.text).toLowerCase();
      const found = terms.filter((t) => lower.includes(t));
      if (!found.length) return;
      // Higher is better: the phrase, then how many of the words this one message holds.
      const rank = lower.includes(phrase) ? terms.length + 1 : found.length;
      const existing = conversations.get(turn.conversationId);
      if (!existing) {
        conversations.set(turn.conversationId, { provider, found: new Set(found), best: { rank, ts: turn.ts, text: turn.text } });
        return;
      }
      for (const t of found) existing.found.add(t);
      // Ties go to the newest message: it is the one closest to where the preview opens.
      if (rank > existing.best.rank || (rank === existing.best.rank && turn.ts >= existing.best.ts)) {
        existing.best = { rank, ts: turn.ts, text: turn.text };
      }
    },
    results(): ContentHit[] {
      return [...conversations]
        .filter(([, c]) => c.found.size === terms.length)
        .map(([id, c]) => {
          const tier: ContentHit['tier'] = c.best.rank > terms.length ? 0 : c.best.rank === terms.length ? 1 : 2;
          return { id, c, tier };
        })
        .sort((a, b) => a.tier - b.tier || b.c.best.ts.localeCompare(a.c.best.ts))
        .slice(0, MAX_HITS)
        .map(({ id, c, tier }) => ({
          id, provider: c.provider, tier,
          snippet: snippetOf(c.best.text, phrase, terms),
          anchor: anchorOf(c.best.text, terms),
        }));
    },
  };
}

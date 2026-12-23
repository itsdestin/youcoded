// Matching and ranking for "search what was said". Pure: the index's turns go in, one hit per conversation comes out.
import type { IndexTurn } from './index-core';
import type { ChatsearchProvider } from '../../shared/chatsearch-refs';
import { contentQueryTerms, type ContentHit, type PartialContentHit } from '../../shared/content-search-types';
import { findWord } from '../../shared/word-match';

export { contentQueryTerms };

/** A card is about 60 characters wide: the match must sit near the start or the ellipsis hides it. */
const SNIPPET_LEAD = 24;
const SNIPPET_MAX = 120;
const ANCHOR_MAX = 60;
const MAX_HITS = 500;

interface Best { rank: number; whole: boolean; ts: string; text: string }
/** Which words were found (and found whole), and the message to show for them. */
interface Tally { found: Set<string>; whole: Set<string>; best: Best }
/** `own`: the person's messages alone. `all`: with the assistant's replies too. */
interface Conversation { provider: ChatsearchProvider; own?: Tally; all?: Tally }

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

function snippetOf(text: string, phrase: string, terms: string[]): string {
  const line = oneLine(text);
  let at = findWord(line, phrase)?.at ?? -1;
  if (at < 0) at = Math.min(...terms.map((t) => findWord(line, t)?.at ?? Infinity));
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
  const found = terms.map((t) => findWord(text, t)?.at ?? -1).filter((i) => i >= 0);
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
    add(provider: ChatsearchProvider, turn: IndexTurn, reply = false): void {
      const line = oneLine(turn.text);
      const hits = terms.map((t) => ({ t, m: findWord(line, t) })).filter((h) => h.m);
      if (!hits.length) return;
      const found = hits.map((h) => h.t);
      const whole = hits.filter((h) => h.m!.whole).map((h) => h.t);
      // Higher is better: the phrase, then how many of the words this one message holds.
      const rank = findWord(line, phrase) ? terms.length + 1 : found.length;
      const best: Best = { rank, whole: whole.length === found.length, ts: turn.ts, text: turn.text };
      const count = (tally: Tally | undefined): Tally => {
        if (!tally) return { found: new Set(found), whole: new Set(whole), best };
        for (const t of found) tally.found.add(t);
        for (const t of whole) tally.whole.add(t);
        // Then whole words; ties go to the newest message: it is the one closest to where the preview opens.
        const b = tally.best;
        const better = best.rank - b.rank || Number(best.whole) - Number(b.whole);
        if (better > 0 || (better === 0 && turn.ts >= b.ts)) tally.best = best;
        return tally;
      };
      let conversation = conversations.get(turn.conversationId);
      if (!conversation) conversations.set(turn.conversationId, conversation = { provider });
      conversation.all = count(conversation.all);
      if (!reply) conversation.own = count(conversation.own);
    },
    partials(): PartialContentHit[] {
      return [...conversations]
        .filter(([, c]) => c.all!.found.size < terms.length)
        // Most words first, then newest, so the cap drops the least likely.
        .sort((a, b) => b[1].all!.found.size - a[1].all!.found.size || b[1].all!.best.ts.localeCompare(a[1].all!.best.ts))
        .slice(0, MAX_HITS)
        .map(([id, c]) => ({
          id, provider: c.provider, tier: 2 as const, found: [...c.all!.found],
          snippet: snippetOf(c.all!.best.text, phrase, terms), anchor: anchorOf(c.all!.best.text, terms),
        }));
    },
    results(): ContentHit[] {
      return [...conversations]
        .filter(([, c]) => c.all!.found.size === terms.length)
        .map(([id, c]) => {
          // A chat answers from the person's own words when they hold every searched word.
          const reply = c.own?.found.size !== terms.length;
          const tally = reply ? c.all! : c.own!;
          const tier: ContentHit['tier'] = tally.best.rank > terms.length ? 0 : tally.best.rank === terms.length ? 1 : 2;
          return { id, provider: c.provider, tally, tier, reply, partial: tally.whole.size < terms.length };
        })
        // The person's own words first, then whole words, then the tier.
        .sort((a, b) => Number(a.reply) - Number(b.reply) || Number(a.partial) - Number(b.partial)
          || a.tier - b.tier || b.tally.best.ts.localeCompare(a.tally.best.ts))
        .slice(0, MAX_HITS)
        .map(({ id, provider, tally, tier, reply, partial }) => ({
          id, provider, tier, ...(partial ? { partial } : {}), ...(reply ? { reply } : {}),
          snippet: snippetOf(tally.best.text, phrase, terms),
          anchor: anchorOf(tally.best.text, terms),
        }));
    },
  };
}

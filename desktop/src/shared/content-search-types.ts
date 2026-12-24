// What `chatsearch:search` answers: past conversations whose messages contain the searched words.
import type { ChatsearchProvider } from './chatsearch-refs';

export interface ContentHit {
  id: string;
  provider: ChatsearchProvider;
  /** 0 = the exact phrase in one message, 1 = every word in one message, 2 = words spread over messages. */
  tier: 0 | 1 | 2;
  /** Some word was only found as the start of a longer one: listed after the whole-word matches. */
  partial?: boolean;
  /** The words were only found with the assistant's replies counted: listed after what the person said. */
  reply?: boolean;
  /** One line of the message around the match. */
  snippet: string;
  /** A literal piece of that message, so the preview can find it again. */
  anchor: string;
}

/** A conversation whose messages hold only some of the words: the rest may be in its title, which only the list knows. */
export type PartialContentHit = ContentHit & { found: string[] };

export type ContentSearchResponse =
  /** `building`: older chats are still being read, so the answer may grow. */
  /** `stale`: newer messages are being read in; asking once more shortly may find more. */
  | { ok: true; hits: ContentHit[]; partials?: PartialContentHit[]; building: boolean; stale?: boolean }
  | { ok: false; error: string };

/** Longest query main will scan for. */
export const CONTENT_QUERY_MAX = 200;

/** Lower-case words to look for (matched from the start of a word: shared/word-match.ts). Null: too short to search inside chats. */
export function contentQueryTerms(query: string): { phrase: string; terms: string[] } | null {
  const phrase = query.slice(0, CONTENT_QUERY_MAX).toLowerCase().replace(/\s+/g, ' ').trim();
  if (phrase.length < 2) return null;
  const words = [...new Set(phrase.split(' '))];
  // A lone letter beside real words only adds noise.
  const long = words.filter((w) => w.length > 1);
  return { phrase, terms: long.length ? long : words };
}

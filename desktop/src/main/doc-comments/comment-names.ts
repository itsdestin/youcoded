// How a comment's author and a reply's id are spelled, for the Word, Excel and live-editor paths.
// Dependency-free: live-comments.ts loads at startup.
import type { CommentAuthor } from '../../shared/doc-comments-types';

/** The author name written into a file for a comment made here. */
export function displayNameFor(author: CommentAuthor): string {
  if (author === 'user') return 'You';
  if (author === 'assistant') return 'Assistant';
  if (author.startsWith('person:')) return author.slice('person:'.length) || 'Unknown';
  return 'Unknown';
}

/** A name read from a file is always a person, even "You". */
export function personAuthor(name: string): CommentAuthor {
  return `person:${name || 'Unknown'}`;
}

/** The `n` of a `<comment id>-r<n>` reply id; null when it is not one. */
export function replyOrdinalFromId(replyId: string): number | null {
  const m = /-r(\d+)$/.exec(replyId);
  return m ? Number.parseInt(m[1], 10) : null;
}

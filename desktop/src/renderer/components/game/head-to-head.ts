// The one place a head-to-head record is worded (lobby row and end card). Every number is from
// YOUR point of view, as the Worker sends it. No "4–2–1" chess notation.

import type { HeadToHead } from '../../state/marketplace-api-client';

/** "4W - 2L": with letters, a record cannot be read the wrong way round. */
export function recordLabel(r: HeadToHead): string {
  const base = `${r.wins}W - ${r.losses}L`;
  return r.draws === 0 ? base : `${base} - ${r.draws}D`;
}

/** For screen readers. */
export function recordAria(r: HeadToHead): string {
  const parts = [`${r.wins} win${r.wins === 1 ? '' : 's'}`, `${r.losses} loss${r.losses === 1 ? '' : 'es'}`];
  if (r.draws > 0) parts.push(`${r.draws} draw${r.draws === 1 ? '' : 's'}`);
  return parts.join(', ');
}

export function recordSentence(r: HeadToHead, opponent: string | null): string {
  const name = opponent?.trim();
  const draws = r.draws > 0 ? ` (${r.draws} draw${r.draws === 1 ? '' : 's'})` : '';
  if (r.wins > r.losses) return `You lead ${r.wins}–${r.losses}${draws}`;
  if (r.losses > r.wins) {
    // The nameless fallback takes "lead"; the name can be missing just after a reconnect.
    const lead = name ? `${name} leads` : 'They lead';
    return `${lead} ${r.losses}–${r.wins}${draws}`;
  }
  return `All square at ${r.wins}–${r.losses}${draws}`;
}

/** Narrow to one game first; a record is never a total across games. */
export function recordsByOpponent(records: HeadToHead[], game: string): Map<string, HeadToHead> {
  const out = new Map<string, HeadToHead>();
  for (const r of records) if (r.game === game) out.set(r.opponent_id, r);
  return out;
}

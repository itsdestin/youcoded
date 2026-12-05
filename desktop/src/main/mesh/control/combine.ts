// Combining chats that two devices already both hold (design 2.4 "Combine everything" / "Pairing never deletes anything", 5.1, 5.4 rules 5, 6 and 9).
//
// THE SITUATION: today's sync already put the SAME chats on several devices. When the Mesh is switched on, every device imports its own copy of a shared chat
// as its own lines under its own writer id and says "I hold this chat" (a `claim`). Without this each such chat would show as a duplicate or a "second
// version" on every device, because the copies differ in lines a device adds by itself (opening a chat on a second computer appends some).
//
// THE PRINCIPLE: wrongly showing "two versions" is acceptable; wrongly absorbing a copy never is (independent review 2026-12-05).
//
// THE RULE (pure; `decide.ts` applies it identically on every device):
//   * Copies are compared by the COMBINE chain (combine-chain.ts): every line counts, in order, by its full bytes, except a short deny-list of invisible
//     plumbing lines. A claim carries `combine {rule, lines, hash}`; a claim whose rule is not the current one is not compared at all.
//   * IDENTICAL = same lines and same hash. PREFIX = the shorter's hash is the longer's chain value at the shorter's count. Otherwise they DIFFER.
//   * Identical or prefix -> ONE chat: the longer stands and its device hosts it; the shorter is absorbed (decide's `status: 'loser'`): kept on disk, never
//     shown as a version, never deleted. Identical copies: the ran-here claim hosts, then the lower claim id. Differ -> "two versions" (2.7), listed once.
//   * A copy with ZERO counted lines is a prefix of nothing and combines with nothing, unless both sides are empty and byte-identical (R7).
//   * The verdict is a signed `relation` with `basis: 'combine'`, written ONCE per pair, and ONLY the host of the LONGER claim (of two equal-length ones the
//     later claim id) may write it; decide ignores one signed by anyone else (F2). The writer signs only what it checked against its own copy; if it cannot
//     check, it writes nothing and the chat stays `checking`.
//   * It holds only while the winner still contains what it absorbed (F4): if the longer claim's own device later claims a SHORTER copy, the verdict is void.
//   * What a device can still do: lie in its OWN claim about its OWN copy (claim a hash/count its copy does not have). That is a paired device forging its
//     own writing, which the Mesh does not defend against; it can make ITS copy absorb a shorter or equal copy of another device, or be absorbed, never
//     alter, delete or forge another device's lines (every device keeps all the lines it holds; absorbed copies stay on disk and keep replicating).
import type { ParsedEntry } from './fold';
import type { ClaimBody, CombineHead, RelationBody } from './entries';
import { COMBINE_RULE } from './combine-chain';

/** The combine head of a claim under the CURRENT rule, else null (an older, newer or unknown rule is never compared: it stays raw or `checking`). */
export function combineOf(e: ParsedEntry | undefined): { claim: ClaimBody; head: CombineHead } | null {
  return e?.body?.kind === 'claim' && e.body.combine && e.body.combine.rule === COMBINE_RULE ? { claim: e.body, head: e.body.combine } : null;
}

/** Order two claims for a relation: [shorter, longer]. Equal lengths: the earlier claim id is the "shorter". Every device orders a pair the same way. */
export function orderPair(A: ParsedEntry, B: ParsedEntry): [ParsedEntry, ParsedEntry] | null {
  const a = combineOf(A); const b = combineOf(B);
  if (!a || !b) return null;
  return a.head.lines < b.head.lines || (a.head.lines === b.head.lines && A.idHex < B.idHex) ? [A, B] : [B, A];
}

/**
 * Does `decide` honour this combine-basis relation? Pure function of the two claims and the relation's signer (hex device id):
 *  - both claims carry a current-rule `combine`;
 *  - the signer is the host of the LONGER claim (F2);
 *  - a `prefix: true` claim must be possible on the face of the two heads: equal counts need equal hashes, and an empty copy is a prefix of nothing but an empty one (R7).
 */
export function acceptsCombineRelation(r: RelationBody, A: ParsedEntry | undefined, B: ParsedEntry | undefined, signer: string): boolean {
  if (!A || !B) return false;
  const o = orderPair(A, B); if (!o) return false;
  const [short, long] = o; const s = combineOf(short) as NonNullable<ReturnType<typeof combineOf>>; const l = combineOf(long) as NonNullable<ReturnType<typeof combineOf>>;
  if (l.claim.host !== signer) return false;
  if (!r.prefix) return true;
  if (s.head.lines === 0) return l.head.lines === 0 && s.claim.head.hash === l.claim.head.hash && s.claim.head.lines === l.claim.head.lines;
  if (s.head.lines === l.head.lines) return s.head.hash === l.head.hash;
  return true;
}

export type RelationPlan =
  /** Not both claims carry a current-rule combine head: leave the pair to the raw-chain rule. */
  | { kind: 'raw' }
  /** The other pair member's device writes this one. */
  | { kind: 'not-mine' }
  /** This device should speak but cannot check yet: write nothing, the chat stays `checking`. */
  | { kind: 'cannot-verify'; why: 'no-own-copy' | 'own-copy-differs' | 'short-not-reachable' }
  | { kind: 'write'; relation: { a: string; b: string; prefix: boolean; basis: 'combine' } };

/**
 * What THIS device (`self`, hex) must write for two tips A and B, from the claims alone plus `chainAt(counts)` = this device's own copy's combine chain value
 * after each of those many counted lines (null entries: it holds fewer; null result: the copy cannot be read in full). Pure apart from calling that function.
 */
export async function planRelation(A: ParsedEntry, B: ParsedEntry, self: string, chainAt: (counts: number[]) => Promise<Array<string | null> | null>): Promise<RelationPlan> {
  const o = orderPair(A, B);
  if (!o) return { kind: 'raw' };
  const [short, long] = o; const s = combineOf(short) as NonNullable<ReturnType<typeof combineOf>>; const l = combineOf(long) as NonNullable<ReturnType<typeof combineOf>>;
  if (l.claim.host !== self) return { kind: 'not-mine' };
  const rel = (prefix: boolean): RelationPlan => ({ kind: 'write', relation: { a: short.idHex, b: long.idHex, prefix, basis: 'combine' } });
  // R7: an empty copy combines with nothing unless both are empty and the same bytes (the raw heads, which the claims carry, say so)
  if (s.head.lines === 0) return rel(l.head.lines === 0 && s.claim.head.hash === l.claim.head.hash && s.claim.head.lines === l.claim.head.lines);
  const got = await chainAt([l.head.lines, s.head.lines]);
  if (!got) return { kind: 'cannot-verify', why: 'no-own-copy' };
  // WHY check my own claim first: it says my copy had `long.lines` counted lines with this value. If my copy no longer says so (rolled back, rewritten),
  // anything I sign about it would be a guess.
  if (got[0] === null) return { kind: 'cannot-verify', why: 'no-own-copy' };
  if (got[0] !== l.head.hash) return { kind: 'cannot-verify', why: 'own-copy-differs' };
  if (got[1] === null) return { kind: 'cannot-verify', why: 'short-not-reachable' };
  // equal chain value at the shorter's count = the shorter is the first `lines` counted lines of mine (identical when the counts are equal too)
  return rel(got[1] === s.head.hash);
}

/** The pairs of tips that already have a relation, as `a|b` keys (sorted), for the duty's "write once" check. */
export function relatedPairs(entries: readonly ParsedEntry[]): Set<string> {
  const out = new Set<string>();
  for (const e of entries) if (e.body?.kind === 'relation') { const b = e.body as RelationBody; out.add([b.a, b.b].sort().join('|')); }
  return out;
}

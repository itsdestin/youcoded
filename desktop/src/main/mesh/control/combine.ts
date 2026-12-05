// Combining chats that two devices already both hold (design 2.4 "Combine everything" / "Pairing never deletes anything", 5.1, 5.4 rules 5, 6 and 9).
//
// THE SITUATION: today's sync already put the SAME chats on several devices. When the Mesh is switched on, every device imports its own copy of a shared chat
// as its own lines under its own writer id and says "I hold this chat" (a `claim`). Without this file each such chat would show as a duplicate or a "second
// version" on every device, because the two copies differ in bookkeeping lines (opening and closing a chat on a second computer appends some) even though
// the conversation is the same.
//
// THE RULE (all of it pure; `decide.ts` applies it identically on every device):
//   * Copies are compared by the CONVERSATION CHAIN: c[0] = seed, c[k] = SHA-256(c[k-1] || raw bytes of the k-th user/assistant line). Bookkeeping lines
//     are not in it (store/chain.ts, store/classify.ts). A claim carries its copy's conversation head `conv {lines, hash}`.
//   * Two copies are IDENTICAL when their conversation heads are equal, one is a PREFIX of the other when the shorter's `hash` is the longer's chain value at
//     the shorter's `lines`, and they DIFFER otherwise.
//   * Identical or prefix -> ONE chat: the longer stands and its device hosts it; the shorter is absorbed (decide's `status: 'loser'`): kept on disk, never
//     shown as a version, never deleted. Identical copies: the claim marked ran-here hosts, then the lower claim id (a function of entry content, the same
//     on every device). Differ -> "two versions" (2.7), listed once.
//   * The result is recorded as a signed `relation` with `basis: 'conversation'`, written ONCE per pair by the device that hosts the LONGER copy (of two
//     equal-length ones, the later claim id). It signs only what it checked against its own chain values: the shorter claim's value at the shorter's count
//     AND its own claim's value at its own count. If it cannot check (the copy is stale, rolled back, or evicted) it writes nothing and the chat stays
//     `checking` (never a guess). No bytes of the other copy are needed: only the chain value recorded in the other device's signed claim.
//   * Nothing is ever merged line by line.
import type { ParsedEntry } from './fold';
import type { ClaimBody, ConvHead, RelationBody } from './entries';

/** What a store head says about a copy, narrowed to what a claim needs. */
export interface HeadFacts { conversationLines: number; conversationHash: string; conversationChainStale: boolean }

/** The `conv` to put on a claim for a copy, or undefined when its conversation chain cannot be trusted (stale): such a claim is compared by the raw chain as before. */
export function convHeadOf(h: HeadFacts): ConvHead | undefined {
  return h.conversationChainStale ? undefined : { lines: h.conversationLines, hash: h.conversationHash };
}

export type RelationPlan =
  /** Not both claims carry a conversation head: leave the pair to the raw-chain rule. */
  | { kind: 'raw' }
  /** The other pair member's device writes this one. */
  | { kind: 'not-mine' }
  /** This device should speak but cannot check yet: write nothing, the chat stays `checking`. */
  | { kind: 'cannot-verify'; why: 'no-own-copy' | 'own-copy-differs' | 'short-not-reachable' }
  | { kind: 'write'; relation: { a: string; b: string; prefix: boolean; basis: 'conversation' } };

const convOf = (e: ParsedEntry): { claim: ClaimBody; conv: ConvHead } | null => (e.body?.kind === 'claim' && e.body.conv ? { claim: e.body, conv: e.body.conv } : null);

/**
 * What THIS device (`self`, hex) must write for two tips A and B, from the claims alone plus `convHashAt(n)` = this device's own copy's conversation chain
 * value after n conversation lines (null when it does not hold that many, or its chain is stale). Pure apart from calling that function.
 */
export async function planRelation(A: ParsedEntry, B: ParsedEntry, self: string, convHashAt: (n: number) => Promise<string | null>): Promise<RelationPlan> {
  const a = convOf(A); const b = convOf(B);
  if (!a || !b) return { kind: 'raw' };
  // WHY this order: the author of the LONGER copy speaks (rule 5); of two equal ones the later claim id. Every device orders the pair the same way.
  const [short, long] = a.conv.lines < b.conv.lines || (a.conv.lines === b.conv.lines && A.idHex < B.idHex) ? [{ e: A, ...a }, { e: B, ...b }] : [{ e: B, ...b }, { e: A, ...a }];
  if (long.claim.host !== self) return { kind: 'not-mine' };
  // WHY check my own claim first: the claim says my copy had `long.conv.lines` conversation lines with this value. If my copy no longer says so (rolled back,
  // rewritten, evicted), anything I sign about it would be a guess.
  const mineAtLong = await convHashAt(long.conv.lines);
  if (mineAtLong === null) return { kind: 'cannot-verify', why: 'no-own-copy' };
  if (mineAtLong !== long.conv.hash) return { kind: 'cannot-verify', why: 'own-copy-differs' };
  const mineAtShort = await convHashAt(short.conv.lines);
  if (mineAtShort === null) return { kind: 'cannot-verify', why: 'short-not-reachable' };
  // equal chain value at the shorter's count = the shorter is the first `lines` conversation lines of mine (identical when the counts are equal too)
  return { kind: 'write', relation: { a: short.e.idHex, b: long.e.idHex, prefix: mineAtShort === short.conv.hash, basis: 'conversation' } };
}

/** The pairs of tips that already have a relation, as `a|b` keys (sorted), for the duty's "write once" check. */
export function relatedPairs(entries: readonly ParsedEntry[]): Set<string> {
  const out = new Set<string>();
  for (const e of entries) if (e.body?.kind === 'relation') { const b = e.body as RelationBody; out.add([b.a, b.b].sort().join('|')); }
  return out;
}

// Host changes at the engine level (design 5.4, 2.1, 2.6, 2.7): the ACTIONS (take over, release, delete, restore) and the DUTIES a device owes when the control log
// says so (release a tail it owes, write a relation for two copies, claim a copy nobody claims, release on behalf of a removed owner).
// The RULES are control/decide.ts (pure); this file only reads its answer and writes entries. No screen is built here.
//
// WHY duties are idempotent: every duty first looks at the entries this device has already written and writes nothing it wrote before (design 5.4 rule 15), so
// running them again (after every control change, every start) can never loop or pile up entries.
//
// COMBINING (design 2.4/5.4, control/combine.ts): claims carry the copy's `combine` head; a pair of tips whose claims both carry one is related by planRelation (the
// author of the LONGER copy writes it, after checking its own copy); a second device that holds a copy of a chat someone else already claims says so with its own claim
// ONLY when its copy is identical to or a prefix of the host's, so decide can absorb it. A copy that is longer or different is never claimed here: it stays a separate version
// ("wrongly showing two versions is acceptable; wrongly absorbing a copy never is").
//
// NOT built here (listed in the Phase 5 report): roster `witness` writing, quit/sleep rules, reservations on a keeper, the keeper register.
import { lastReplyLine, stoppedTurnEnd } from './store/file-messages';
import type { Replicator } from './replicator';
import type { ChatStore } from './store';
import type { ControlLog, ParsedEntry, Decision, DecisionTools } from './control';
import type { ClaimBody, DeletedBody, ReleasedBody, RelationBody, RestoredBody, TakeoverBody } from './control/entries';
import type { DecideRoster } from './control/decide';
import { planRelation } from './control/combine';
import { keepThroughLastPrompt } from './real-prompt';
import { combineHeadFor, scanCombine, type LineSource } from './control/combine-chain';

const toHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const ZERO = '00'.repeat(32);

export interface HostChangeDeps {
  ctl: ControlLog;
  roster: { decideView(): DecideRoster };
  rep: Replicator;
  store: ChatStore;
  /** This device's id. */
  self: Buffer;
  log?: (event: string, fields?: Record<string, string | number | boolean>) => void;
  /** The service's clock (virtual in tests); the default is real time. */
  sleep?(ms: number): Promise<void>;
  now?(): number;
}
/** The old host's final transcript of a chat, as it names it at a hand-over: the version (wire id, hex), how many lines it holds and the chain value at that many. */
export interface FinalCopy { v: string; lines: number; hash: string }
/** How long a takeover waits for the old host's final copy to arrive before it gives up (inside the move's own wait of three tries of six seconds). */
const FINAL_WAIT_MS = 12_000;
type Dec = Decision & DecisionTools;
interface Copy { wire: Buffer; local: Buffer; writer: string }

export class HostChange {
  readonly #d: HostChangeDeps;
  readonly #self: string;
  /** One duty pass at a time (a pass writes entries, which asks for another pass; the second waits for the first). */
  #queue: Promise<unknown> = Promise.resolve();
  constructor(d: HostChangeDeps) { this.#d = d; this.#self = toHex(d.self); }

  decision(chat: string): Promise<Dec> { return this.#d.ctl.decision(chat, this.#d.roster.decideView()); }

  /** The store versions of a chat THIS device holds, with the device that wrote each. */
  private async copies(chat: string): Promise<Copy[]> {
    const out: Copy[] = [];
    for (const wire of this.#d.rep.versions()) {
      const desc = this.#d.rep.describe(wire);
      if (!desc || desc.chatId !== chat) continue;
      let local: Buffer | null = null;
      try { local = await this.#d.rep.localId(wire); } catch { local = null; /* benign: a version announced but not set up here yet holds nothing to read */ }
      if (local) out.push({ wire, local, writer: toHex(desc.writer) });
    }
    return out;
  }
  private async linesOf(c: Copy): Promise<{ lines: number; hash: string }> { const h = await this.#d.store.head(c.local); return { lines: h.lines, hash: h.hash }; }

  /** A copy's lines as the combine scan reads them. */
  private source(c: Copy): LineSource {
    return { lines: async () => (await this.#d.store.head(c.local)).lines, read: (a, b) => this.#d.store.read(c.local, 0, a, b) };
  }
  /** The `combine` head for the chat's copy THIS device wrote (null when it holds none, or cannot read it in full: the claim is then written without one). */
  async combineHead(chat: string): Promise<{ rule: number; lines: number; hash: string } | null> {
    const mine = (await this.copies(chat)).find((c) => c.writer === this.#self);
    return mine ? combineHeadFor(chat, this.source(mine)) : null;
  }

  // ---------------------------------------------------------------- actions
  /**
   * The takeover point `atLines`, moved forward over any finished reply it would otherwise cut off. WHY: nothing may be left out that the old holder sealed as its complete chat, or that it was itself handed as finished
   * when it took the chat over (with no seal, e.g. "Continue here" after it went offline). A missing confirmation then cannot start the chat without a whole finished turn. Outside those two ranges the rule in takeOver stands.
   */
  async #pointWithin(chat: string, local: Buffer, atLines: number, held: ParsedEntry['body'] | undefined, sealedAt: number | null): Promise<number> {
    const complete = sealedAt ?? (held?.kind === 'takeover' ? (held as TakeoverBody).atLines : null);
    if (complete === null) return atLines;
    const to = Math.min(complete, (await this.#d.store.head(local)).lines);
    const last = await lastReplyLine(this.#d.store, local, atLines, to, chat.startsWith('native:') ? 'native' : 'claude-code');
    // WHY refused when a sealed head cannot be read: no point is signed that might leave out what the seal covers; asking again once the lines are here works
    if (last === 'evicted') { if (sealedAt !== null) throw new Error('checking'); return atLines; }
    return last === null ? atLines : last + 1;
  }

  /** "Continue here" / the chip: make THIS device the host. The point is this device's last finished reply of the host's copy. Throws by name when it must not. */
  async takeOver(chat: string, o: { reason?: 'chip' | 'host-offline' | 'host-removed' | 'no-connection'; knowing?: boolean; final?: FinalCopy; finalWaitMs?: number } = {}): Promise<string> {
    const d = await this.decision(chat);
    const mv = d.versions[d.main];
    if (!mv || mv.deleted) throw new Error('no-such-chat');
    // rule 5: a device refuses to take over a chat that cannot settle yet
    if (mv.pending) throw new Error('checking');
    if (mv.host === this.#self) throw new Error('already-host');
    const entries = await this.#d.ctl.entries(chat);
    const hostEntries = entries.filter((e) => (e.body?.kind === 'claim' || e.body?.kind === 'takeover') && d.isReady(e.idHex));
    const named = new Set(hostEntries.flatMap((e) => (e.body?.kind === 'takeover' ? e.body.parent : [])));
    const ownHost = (e: ParsedEntry): boolean => (e.body?.kind === 'claim' ? e.body.host : e.body?.kind === 'takeover' ? e.body.to : '') === this.#self;
    // rule 4: the host entry taken over, and every host entry of this device that is still a tip
    const parent = [...new Set([...(mv.hostEntry ? [mv.hostEntry] : []), ...hostEntries.filter((e) => ownHost(e) && !named.has(e.idHex)).map((e) => e.idHex)])].sort();
    // the takeover point: the last finished reply of the host's copy in THIS device's store
    let atLines = 0; let atHash = ZERO;
    const hostHex = typeof mv.host === 'string' ? mv.host : null;
    // WHY the host's NEWEST (longest) copy, not "the first copy by that device" (run 10) and not "the copy its takeover made" (run 11: a host whose runtime file stopped being a pure extension holds a second, longer version; the
    // takeover's own copy is the shorter, older one, so a point taken from it resumed the chat without the newest turns). A tie goes to the copy the control log's host entry made.
    const all = await this.copies(chat);
    let copy: Copy | undefined; let best = -1;
    // WHY exact when the old host named its final transcript (run 11: "the longest copy" is a guess, and a copy still arriving looks shorter): the takeover waits for THAT version, with at least that many lines and the same
    // chain value at that count, and takes its point from it. Never from anything shorter. It never arriving is the move's normal failure ("still checking"), with nothing written.
    // WHY the seal when no copy is named (one writer per chat): a MOVE (reason 'chip') whose answer carried no final copy still has the holder's durable seal in the log; the takeover waits for exactly that head, the same
    // way. A Continue-here (any other reason) never waits for a seal: its holder may be gone, and it must never be a hard block (it proceeds from the best head it holds, below).
    let sealed: { lines: number; hash: string } | null = null;
    const now = this.#d.now ?? Date.now; const sleep = this.#d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    // WHY no wait for a seal that has not shown up (found by the full suite; this replaces a 3 s wait added in the review round): the holder writes a seal ONLY when it also names its final copy in the answer (the same code in
    // move-chat.ts), so a move that carries no named copy has no seal coming, either from an older build or from a holder with no file. Waiting could only add delay and still end in the older rule below. The seal
    // lookup stays for a move whose answer was lost or whose caller names no copy: if the seal is already here, its point is used.
    if (!o.final && o.reason === 'chip') { const s = await this.#d.ctl.currentSeal(chat, this.#d.roster.decideView()); if (s) sealed = { lines: s.lines, hash: s.hash }; }
    if (o.final || sealed) {
      const f = o.final ?? { v: '', ...sealed! };
      const until = now() + (o.finalWaitMs ?? FINAL_WAIT_MS);
      for (;;) {
        // a named copy is looked for by its version; a seal names no version, so any copy the host wrote that holds the sealed lines will do
        const c = (await this.copies(chat)).find((x) => (f.v ? toHex(x.wire) === f.v : x.writer === hostHex));
        if (c) { const h = await this.#d.store.head(c.local); if (h.lines >= f.lines && (await this.#d.store.hashAt(c.local, 0, f.lines)) === f.hash) { copy = c; break; } }
        if (now() >= until) { this.#d.log?.('takeover-final-missing', { lines: f.lines, sealed: !o.final }); throw new Error('checking: the old host\'s final copy of the chat has not arrived yet'); }
        await sleep(250);
      }
    }
    if (!copy) for (const c of all.filter((x) => x.writer === hostHex)) {
      const n = (await this.#d.store.head(c.local)).lines;
      const named = !!mv.hostEntry && this.#d.rep.describe(c.wire)?.token === `${hostHex}:${mv.hostEntry}`;
      if (n > best || (n === best && named)) { best = n; copy = c; }
    }
    copy ??= all[0];
    // WHY refused when no copy is held (review T2): a point this device cannot check against any lines is never signed; the person is told the chat is still being checked (the existing refusal) and can ask again once lines are here
    if (!copy) throw new Error('checking');
    {
      // WHY only the sealed head counts when the old host named one (one writer per chat): lines the old holder wrote after its seal (and that already reached this device) are ITS tail, a labelled side version; they never move the point
      const sealedAt = o.final?.lines ?? sealed?.lines ?? null;
      const ends = (await this.#d.store.replyEnds(copy.local)).confirmed.filter((n) => sealedAt === null || n < sealedAt);
      // WHY +1 (a moved chat arrived on the other device WITHOUT its last reply, so the assistant there did not know it and the watcher showed the last question unanswered): the store gives a reply end as the
      // 0-based position of its LAST LINE, but the takeover point is a COUNT of lines kept. Using the position as the count cut the finished reply's own final line off, every time.
      atLines = ends.length ? Math.max(...ends) + 1 : 0;
      // WHY (live run 12; tightened in review T1): with no finished reply the point used to be line 0, so the new host held nothing and the chat could be opened nowhere. It is now the end of the LAST REAL USER PROMPT: only the
      // person's own messages (and what came before them) cross. "The last whole line" would also carry a half-written reply or a tool call without its result, which the old device may still be writing. A single reply that looks
      // finished but is not confirmed yet is cut off too (the point is before it); it still reaches the new device as the OTHER copy of the chat, so nothing is lost. No prompt at all = nothing to continue: no host change.
      if (ends.length === 0) { atLines = await keepThroughLastPrompt(this.#d.store, copy.local, chat.startsWith('native:') ? 'native' : 'claude-code'); if (atLines === 0) throw new Error('nothing-to-continue'); }
      // WHY the lines themselves are read too, never only the confirmed ends (run 19c, a turn lost): see #pointWithin
      atLines = await this.#pointWithin(chat, copy.local, atLines, mv.hostEntry ? entries.find((e) => e.idHex === mv.hostEntry)?.body : null, sealedAt);
      // WHY a stopped turn at the end of the head is kept (Destin, Dec 17): a prompt the person sent and then stopped before Claude answered stays in the chat after a move, shown where and how the old device showed it. The last
      // confirmed reply end cannot see it (nothing follows an interrupt line to confirm it), so the point reaches through the interrupt line when the lines after the last reply end are exactly such a turn. The new device then
      // resumes Claude from a transcript that holds it, so Claude sees that prompt too (the accepted trade-off).
      {
        const headLines = sealedAt ?? (await this.#d.store.head(copy.local)).lines;
        const stopped = await stoppedTurnEnd(this.#d.store, copy.local, atLines, headLines, chat.startsWith('native:') ? 'native' : 'claude-code');
        if (stopped !== null) atLines = stopped + 1;
      }
      atHash = (await this.#d.store.hashAt(copy.local, 0, atLines)) ?? ZERO;
    }
    // WHY 'host-removed' whenever no parent is left: a removal without a cut-off voids the removed host's own entries, so there may be no host entry to name. entries.ts refuses a
    // parentless takeover that says anything else (a bare 'takeover: no parent'), and an empty parent can only honestly say the host was removed; so the tap works and says so.
    const e = await this.#d.ctl.takeover(chat, { parent, segment: 0, atLines, atHash, reason: parent.length === 0 ? 'host-removed' : (o.reason ?? (mv.host === null ? 'host-removed' : 'host-offline')), knowing: o.knowing === true });
    return toHex(e.id);
  }

  /** Say what this device owes for the chat NOW: the release of every tail it owes (the old host, once it learns it is no longer host). Returns the ids written. */
  async releaseChat(chat: string): Promise<string[]> { return this.releases(chat, false); }

  /** Delete one version of a chat everywhere. ALWAYS names the version by its `stableId` (a delete that names the chat id could land on a different version than the one looked at). */
  async deleteChat(chat: string, stableId: string): Promise<string> {
    const d = await this.decision(chat);
    if (!Object.values(d.versions).some((v) => v.stableId === stableId)) throw new Error('unknown-version');
    return toHex((await this.#d.ctl.deleted(chat, stableId)).id);
  }

  /** Bring a deleted version back: undoes every delete of it this device holds. Throws when nothing of that version is deleted. */
  async restoreChat(chat: string, stableId: string): Promise<string[]> {
    const d = await this.decision(chat);
    const v = Object.values(d.versions).find((x) => x.stableId === stableId);
    if (!v) throw new Error('unknown-version');
    if (!v.deleted) throw new Error('not-deleted');
    const entries = await this.#d.ctl.entries(chat);
    const restoredIds = new Set(entries.filter((e) => e.body?.kind === 'restored').map((e) => (e.body as RestoredBody).deleted));
    const mainStable = d.versions[d.main]?.stableId;
    const mine = entries.filter((e) => e.body?.kind === 'deleted' && !restoredIds.has(e.idHex) && (((e.body as DeletedBody).version ?? mainStable) === stableId));
    if (!mine.length) throw new Error('not-deleted');
    const out: string[] = [];
    for (const del of mine) out.push(toHex((await this.#d.ctl.restored(chat, del.idHex)).id));
    return out;
  }

  // ---------------------------------------------------------------- duties
  /** One pass of what this device owes for a chat (rules 5, 9, 10, 15). Safe to call as often as you like. */
  duties(chat: string): Promise<void> {
    const run = async (): Promise<void> => {
      await this.releases(chat, true);
      await this.relations(chat);
      await this.ruleNineClaim(chat);
      await this.claimOwnCopy(chat);
      await this.refreshOwnClaim(chat);
    };
    const p = this.#queue.then(run, run);
    this.#queue = p.catch((e) => { this.#d.log?.('host-duty-failed', { reason: e instanceof Error ? e.message.slice(0, 60) : 'error' }); });
    return p;
  }

  /** Rule 10 / 10b. `onBehalf` false: only this device's own tails. true (the duty pass): its own, and those of REMOVED owners whose version this device holds. Written once per (takeover, owner, role, tail length). */
  private async releases(chat: string, onBehalf: boolean): Promise<string[]> {
    const d = await this.decision(chat);
    const entries = await this.#d.ctl.entries(chat);
    const byId = new Map(entries.map((e) => [e.idHex, e]));
    const written = new Set(entries.filter((e) => e.body?.kind === 'released' && toHex(e.entry.device) === this.#self).map((e) => { const b = e.body as ReleasedBody; return `${b.takeover}|${b.owner}|${b.role}|${b.tailLines}`; }));
    const copies = await this.copies(chat);
    const out: string[] = [];
    for (const t of d.tails) {
      // WHY a chip takeover whose old host kept writing is looked at too (one writer per chat, phase C): a move owes nothing by design (fate 'none'), but a REAL message the old holder wrote after its seal must not
      // vanish from every list. Only the old holder itself speaks for it, and only when the lines after the takeover point hold a real message (see below); exit bookkeeping never does.
      // WHY 'version' too (review round 2): after the first late reply is kept, a second finished one must extend the same side version. The decision keeps the LONGEST release for a tail, so a newer, longer release replaces
      // the older one; it is written only when the tail has grown past what the existing release covers (below), so a quiet duty pass writes nothing.
      const lateChip = (t.fate === 'none' || t.fate === 'unfinished' || t.fate === 'version') && t.kind === 'takeover' && !t.loser && t.owner === this.#self && (t.fate !== 'version' || (byId.get(t.entry)?.body as TakeoverBody | undefined)?.reason === 'chip');
      if (t.owner === null || (t.fate !== 'waiting' && !lateChip)) continue;
      const mine = t.owner === this.#self;
      if (!mine && !(onBehalf && d.isRemoved(t.owner))) continue;
      const copy = copies.find((c) => c.writer === t.owner);
      if (!copy && !mine) continue;            // nothing to speak for: this device does not hold the removed owner's lines
      const E = byId.get(t.entry); if (!E) continue;
      let point = E.body?.kind === 'takeover' ? E.body.atLines : E.body?.kind === 'claim' ? (E.body as ClaimBody).head.lines : 0;
      // WHY a takeover signed at line 0 keeps its tail FROM 0 (review M1; this replaces the earlier recompute): the new host chose its own cut once, from what it held at that time, and the old host may have kept working since, so any
      // point recomputed here can land after the new host's cut and leave lines in NEITHER the child nor the tail. A tail from 0 is a superset: duplicates are harmless, a gap is not. Such entries only come from builds before the takeover rule was fixed.
      let tailLines = 0; let tailHash = ZERO; let lastReplyEnd: number | null = null;
      if (copy) {
        const h = await this.linesOf(copy);
        tailLines = Math.max(0, h.lines - point);
        if (tailLines > 0) {
          tailHash = h.hash;
          const ends = (await this.#d.store.replyEnds(copy.local)).confirmed.filter((n) => n >= point); // WHY >=: a reply end is a 0-based position, so one AT `point` is the first line of the tail, not part of what was kept
          lastReplyEnd = ends.length ? Math.max(...ends) : null;
          // WHY a late STOPPED turn counts as a finished reply (Destin, Dec 17): the old holder's person sent a prompt and stopped it; like a late finished reply it is kept, as the labelled side version, instead of shown nowhere
          if (lastReplyEnd === null) { const st = await stoppedTurnEnd(this.#d.store, copy.local, point, h.lines, chat.startsWith('native:') ? 'native' : 'claude-code'); if (st !== null) lastReplyEnd = st; }
        }
      }
      // WHY nothing is written for a late tail with no real message in it (the exit bookkeeping Claude Code writes when its session ends): that would make a second version, or a "discarded" notice, out of nothing
      // WHY only a tail with a FINISHED reply in it (found by the widened simulation): a release for a tail with no finished reply says "unfinished" and shows a notice, and the first such release (an unanswered prompt inside the
      // sealed head) stood in the way of the later one that carries a real late reply. Exit bookkeeping and an unanswered prompt alone leave things exactly as before this duty existed.
      if (lateChip && (!copy || tailLines === 0 || lastReplyEnd === null)) continue;
      if (lateChip && t.fate === 'version' && t.release) { const rb = byId.get(t.release)?.body as { tailLines?: number; lastReplyEndInTail?: number | null } | undefined; if (rb && (rb.tailLines ?? 0) >= tailLines) continue; }   // nothing new since the release that is there
      const key = `${t.entry}|${t.owner}|${t.loser ? 'self' : 'parent'}|${tailLines}`;
      if (written.has(key)) continue;
      written.add(key);
      const r = await this.#d.ctl.released(chat, { takeover: t.entry, role: t.loser ? 'self' : 'parent', owner: Buffer.from(t.owner, 'hex'), tailLines, tailHash, lastReplyEndInTail: lastReplyEnd });
      out.push(toHex(r.id));
    }
    return out;
  }

  /** Rule 5: for each pair of tips with no relation, the author of the LONGER copy says whether the shorter is a prefix of it. */
  private async relations(chat: string): Promise<void> {
    const d = await this.decision(chat);
    const mv = d.versions[d.main];
    if (!mv?.pending || !mv.candidates) return;
    const entries = await this.#d.ctl.entries(chat);
    const byId = new Map(entries.map((e) => [e.idHex, e]));
    const headOf = (e: ParsedEntry): { lines: number; hash: string } => (e.body?.kind === 'claim' ? e.body.head : { lines: (e.body as TakeoverBody).atLines, hash: (e.body as TakeoverBody).atHash });
    const hostOf = (e: ParsedEntry): string => (e.body?.kind === 'claim' ? e.body.host : (e.body as TakeoverBody).to);
    const have = new Set(entries.filter((e) => e.body?.kind === 'relation').map((e) => { const b = e.body as RelationBody; return [b.a, b.b].sort().join('|'); }));
    const copies = await this.copies(chat);
    const cands = [...mv.candidates].sort();
    for (let i = 0; i < cands.length; i++) for (let j = i + 1; j < cands.length; j++) {
      const A = byId.get(cands[i]); const B = byId.get(cands[j]);
      if (!A || !B || have.has([cands[i], cands[j]].sort().join('|'))) continue;
      // both claims carry a current-rule combine head: the combine rule decides (and says what this device may sign); otherwise the raw-chain rule below
      const mineCopy = copies.find((c) => c.writer === this.#self);
      const plan = await planRelation(A, B, this.#self, async (counts) => {
        if (!mineCopy) return null;
        const scan = await scanCombine(chat, this.source(mineCopy), counts);
        return scan ? counts.map((n) => scan.at.get(n) ?? null) : null;
      });
      if (plan.kind === 'not-mine' || plan.kind === 'cannot-verify') continue;
      if (plan.kind === 'write') { await this.#d.ctl.relation(chat, plan.relation); have.add([cands[i], cands[j]].sort().join('|')); continue; }
      const ha = headOf(A); const hb = headOf(B);
      const [short, long] = ha.lines <= hb.lines ? [A, B] : [B, A];
      if (hostOf(long) !== this.#self) continue;         // only the author of the longer copy speaks
      const mine = copies.find((c) => c.writer === this.#self);
      const sh = headOf(short);
      const at = mine ? await this.#d.store.hashAt(mine.local, 0, sh.lines) : null;
      await this.#d.ctl.relation(chat, { a: short.idHex, b: long.idHex, prefix: at !== null && at === sh.hash });
      have.add([cands[i], cands[j]].sort().join('|'));
    }
  }

  /** Rule 9: a chat with no valid host entry that this device holds lines for (and that is not pending) gets a claim for the copy it holds, once per distinct copy. */
  private async ruleNineClaim(chat: string): Promise<void> {
    const d = await this.decision(chat);
    const mv = d.versions[d.main];
    if (mv?.pending || Object.keys(d.status).length > 0) return;
    const mine = (await this.copies(chat)).find((c) => c.writer === this.#self);
    if (!mine) return;
    const h = await this.linesOf(mine);
    if (h.lines === 0) return;
    const entries = await this.#d.ctl.entries(chat);
    if (entries.some((e) => e.body?.kind === 'claim' && toHex(e.entry.device) === this.#self && (e.body as ClaimBody).head.hash === h.hash)) return;
    const combine = await combineHeadFor(chat, this.source(mine));
    await this.#d.ctl.claim(chat, { head: { segment: 0, lines: h.lines, hash: h.hash }, ...(combine ? { combine } : {}) });
  }

  /** What was last decided about claiming this device's copy of a chat (so a long chat is not scanned again until something it depends on changed). */
  readonly #claimMemo = new Map<string, string>();
  /** A device that holds its OWN copy of a chat somebody else already claims (the same chat put on several devices by today's sync): if its copy is IDENTICAL to the host's or a PREFIX
   *  of it (compared by the combine chain), it says so with its own claim, so decide can absorb it and the chat shows once. A longer or different copy is not claimed here (it stays a
   *  separate version until someone takes over); a copy this device cannot check yet waits for the next pass. Written once per distinct copy. */
  async claimOwnCopy(chat: string): Promise<'claimed' | 'skipped' | 'waiting'> {
    const r = await this.claimOwnCopyOnce(chat);
    if (r === 'waiting') this.#waiting.add(chat); else this.#waiting.delete(chat);
    return r;
  }
  /** Chats whose claim waits for the host's copy to reach this device. WHY remembered: nothing else says "the host's lines just arrived", so the service looks at these again on its own timer. */
  readonly #waiting = new Set<string>();
  waitingChats(): string[] { return [...this.#waiting]; }
  private async claimOwnCopyOnce(chat: string): Promise<'claimed' | 'skipped' | 'waiting'> {
    const d = await this.decision(chat);
    const mv = d.versions[d.main];
    if (!mv || mv.deleted || mv.pending) return 'skipped';
    const host = d.control.host;
    if (host === null || host === this.#self || !mv.hostEntry) return 'skipped';
    const copies = await this.copies(chat);
    const mine = copies.find((c) => c.writer === this.#self);
    if (!mine) return 'skipped';
    const h = await this.linesOf(mine);
    if (h.lines === 0) return 'skipped';
    const memoKey = `${h.lines}:${h.hash}:${mv.hostEntry}`;
    if (this.#claimMemo.get(chat) === memoKey) return 'skipped';
    const entries = await this.#d.ctl.entries(chat);
    if (entries.some((e) => e.body?.kind === 'claim' && toHex(e.entry.device) === this.#self && (e.body as ClaimBody).head.hash === h.hash)) { this.#claimMemo.set(chat, memoKey); return 'skipped'; }
    const hostClaim = entries.find((e) => e.idHex === mv.hostEntry);
    const hc = hostClaim?.body?.kind === 'claim' ? hostClaim.body.combine : undefined;
    const my = await combineHeadFor(chat, this.source(mine));
    if (!hc || !my || my.rule !== hc.rule) { this.#claimMemo.set(chat, memoKey); return 'skipped'; }
    if (my.lines > hc.lines) { this.#claimMemo.set(chat, memoKey); return 'skipped'; }          // longer: a continuation, not an import of the same copy
    // WHY the host's HELD copy is always read, equal length included (review N3, P2): the host's claimed hash is only what the host SAYS; this device claims "same chat" only
    // from lines it holds itself, so a host that signed another device's hash can never make this device claim a copy it does not contain.
    const theirs = copies.find((c) => c.writer === host);
    if (!theirs) return 'waiting';                                                                // the host's copy has not reached this device yet
    const scan = await scanCombine(chat, this.source(theirs), [my.lines]);
    if (!scan) return 'waiting';
    // WHY wait, not "different", when the host's copy here is still SHORTER than my copy: it is only partly replicated so far (it is not a different chat, it has not all arrived)
    if (scan.at.get(my.lines) === null) return 'waiting';
    if (scan.at.get(my.lines) !== my.hash) { this.#claimMemo.set(chat, memoKey); return 'skipped'; }   // not the same lines / not a prefix of the host's copy: different
    await this.#d.ctl.claim(chat, { head: { segment: 0, lines: h.lines, hash: h.hash }, combine: my });
    this.#claimMemo.set(chat, memoKey);
    return 'claimed';
  }

  /**
   * Keep this device's newest claim true. When the copy this device holds no longer matches its last claim (it is SHORTER after a restore from a backup, or was rewritten),
   * say what it holds now, so other devices' hints about it do not stay stale (review N2). A copy that only GREW still matches (its claim is a prefix of it): nothing is written.
   * Safe to call as often as you like: one claim per distinct copy. The chat list never depends on this (it checks content), it only makes the hints current.
   */
  async refreshOwnClaim(chat: string): Promise<'written' | 'skipped'> {
    const mine = (await this.copies(chat)).find((c) => c.writer === this.#self);
    if (!mine) return 'skipped';
    const entries = await this.#d.ctl.entries(chat);
    const own = entries.filter((e) => e.body?.kind === 'claim' && toHex(e.entry.device) === this.#self).map((e) => e.body as ClaimBody);
    if (own.length === 0) return 'skipped';                       // nothing claimed yet: rule 9 / claimOwnCopy decide whether to claim at all
    const h = await this.linesOf(mine);
    if (h.lines === 0 || own.some((c) => c.head.hash === h.hash)) return 'skipped';
    // the newest own claim still describes a prefix of the copy: it only grew
    const last = own.reduce((m, c) => (c.head.lines >= m.head.lines ? c : m));
    const at = await this.#d.store.hashAt(mine.local, 0, last.head.lines);
    if (at !== null && at === last.head.hash) return 'skipped';
    const combine = await combineHeadFor(chat, this.source(mine));
    await this.#d.ctl.claim(chat, { head: { segment: 0, lines: h.lines, hash: h.hash }, ...(combine ? { combine } : {}) });
    return 'written';
  }
}

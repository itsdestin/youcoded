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
import type { Replicator } from './replicator';
import type { ChatStore } from './store';
import type { ControlLog, ParsedEntry, Decision, DecisionTools } from './control';
import type { ClaimBody, DeletedBody, RelationBody, RestoredBody, TakeoverBody } from './control/entries';
import type { DecideRoster } from './control/decide';
import { planRelation } from './control/combine';
import { carriedOn, pointToKeep } from './real-prompt';
import { feedGeneration } from './chat-feed';
import { byLength, carriedForward, containedIn, copyFor, type StoredCopy } from './entry-copy';
import { combineHeadFor, scanCombine, type LineSource } from './control/combine-chain';
import { kindOfChatId } from '../../shared/mesh-chat-kind';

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
  /** Is this chat open and running on this device? A claim says so, and such a claim keeps the chat. */
  openHere?(chat: string): boolean;
}
/** The old host's final transcript of a chat, as it names it at a hand-over: the version (wire id, hex), how many lines it holds and the chain value at that many. */
export interface FinalCopy { v: string; lines: number; hash: string }
/** How long a takeover waits for the old host's final copy to arrive before it gives up (inside the move's own wait of three tries of six seconds). */
const FINAL_WAIT_MS = 12_000;
type Dec = Decision & DecisionTools;
interface Copy extends StoredCopy { wire: Buffer }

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
      if (!local) continue;
      const h = await this.#d.store.head(local);
      out.push({ wire, local, id: toHex(wire), writer: toHex(desc.writer), token: desc.token ?? null, generation: feedGeneration(chat, desc.nonce), lines: h.lines, hash: h.hash });
    }
    return out;
  }
  /** The copy a host entry names (entry-copy.ts). */
  async named(chat: string, entryId: string): Promise<Copy | undefined> {
    const byId = new Map((await this.#d.ctl.entries(chat)).map((e) => [e.idHex, e]));
    return (await copyFor(this.#d.store, chat, entryId, byId, await this.copies(chat))) as Copy | undefined;
  }
  /** This device's copy of the chat: the one the chat runs on when this device has it, else the longest it wrote (not merely the first listed). */
  private async ownCopy(chat: string): Promise<Copy | undefined> {
    const d = await this.decision(chat); const he = d.control.host === this.#self ? d.versions[d.main]?.hostEntry : null;
    const run = he ? await this.named(chat, he) : undefined;
    return run?.writer === this.#self ? run : (await this.copies(chat)).filter((c) => c.writer === this.#self).sort(byLength)[0];
  }

  private async linesOf(c: Copy): Promise<{ lines: number; hash: string }> { const h = await this.#d.store.head(c.local); return { lines: h.lines, hash: h.hash }; }

  /** A copy's lines as the combine scan reads them. */
  private source(c: Copy): LineSource {
    return { lines: async () => (await this.#d.store.head(c.local)).lines, read: (a, b) => this.#d.store.read(c.local, 0, a, b) };
  }
  /** The `combine` head for the chat's copy THIS device wrote (null when it holds none, or cannot read it in full: the claim is then written without one). */
  async combineHead(chat: string): Promise<{ rule: number; lines: number; hash: string } | null> {
    const mine = await this.ownCopy(chat);
    return mine ? combineHeadFor(chat, this.source(mine)) : null;
  }

  // ---------------------------------------------------------------- actions
  /** The longest copy of the holder's (null: of anyone's) that holds the first `lines` lines with this hash, or undefined. WHY the hash: an unrelated copy (an older branch of the same chat) may be longer, and says nothing about a seal. */
  async #holding(chat: string, hostHex: string | null, seal: { lines: number; hash: string }): Promise<{ copy: Copy; lines: number } | undefined> {
    let best: { copy: Copy; lines: number } | undefined;
    for (const c of (await this.copies(chat)).filter((x) => hostHex === null || x.writer === hostHex)) {
      const n = (await this.#d.store.head(c.local)).lines;
      if (n >= seal.lines && (!best || n > best.lines) && (await this.#d.store.hashAt(c.local, 0, seal.lines)) === seal.hash) best = { copy: c, lines: n };
    }
    return best;
  }
  /** Which of the holder's copies a takeover takes its point from, with what bounds that point. Waits for a named or sealed head; throws by name when there is nothing to take. */
  async #copyToTakeFrom(chat: string, mv: { host?: unknown; hostRemoved?: string; hostEntry?: string | null; pending?: boolean; candidates?: string[] }, entries: ParsedEntry[], o: { reason?: string; final?: FinalCopy; finalWaitMs?: number; neverStarted?: boolean }): Promise<{ copy: Copy; sealed: number | null; handed: number | null; dropFinal: boolean }> {
    // the takeover point: the last finished reply of the host's copy in THIS device's store
    // WHY a removed host's copy still counts as the host's (the removal rule): it IS the chat. Without this a "Continue here" after the removal took whichever copy was
    // listed first, which could be an older one without the last replies.
    const hostHex = typeof mv.host === 'string' ? mv.host : mv.hostRemoved ?? null;
    const hostBody = mv.hostEntry ? entries.find((e) => e.idHex === mv.hostEntry)?.body : null;
    const all = await this.copies(chat);
    let copy: Copy | undefined;
    // WHY exact when the old host named its final transcript (run 11: "the longest copy" is a guess, and a copy still arriving looks shorter): the takeover waits for THAT version, with at least that many lines and the same
    // chain value at that count, and takes its point from it. Never from anything shorter. It never arriving is the move's normal failure ("still checking"), with nothing written.
    // WHY the seal when no copy is named (one writer per chat): a MOVE (reason 'chip') whose answer carried no final copy still has the holder's durable seal in the log; the takeover waits for exactly that head, the same
    // way. A Continue-here (any other reason) never waits for a seal: its holder may be gone, and it must never be a hard block (it proceeds from the best head it holds, below).
    let sealed: { lines: number; hash: string } | null = null;
    let atLeast = 0;   // the lines of a seal that was set aside: still the least that is kept
    let dropFinal = false;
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
        let c: Copy | undefined;
        if (f.v) {
          c = (await this.copies(chat)).find((x) => toHex(x.wire) === f.v);
          if (c && !((await this.#d.store.head(c.local)).lines >= f.lines && (await this.#d.store.hashAt(c.local, 0, f.lines)) === f.hash)) c = undefined;
        } else c = hostHex ? (await this.#holding(chat, hostHex, f))?.copy : undefined;
        if (c) {
          copy = c;
          // WHY a seal is dropped once the holder's copy has gone past it (a move that failed after sealing, then more turns): the newer turns come too, by the ordinary rule. Only for a seal found in the log: a head the
          // holder names in this move is current by definition. If the newer lines never reached this device, nothing here can know of them: the copy it holds is all any rule could take, and the rest stays with the holder.
          if (!o.final && sealed && await carriedOn(this.#d.store, c.local, sealed.lines, kindOfChatId(chat))) { atLeast = sealed.lines; sealed = null; }
          break;
        }
        if (now() >= until) { this.#d.log?.('takeover-final-missing', { lines: f.lines, sealed: !o.final }); throw new Error('checking: the old host\'s final copy of the chat has not arrived yet'); }
        await sleep(250);
      }
    }
    // Otherwise the copy the host entry names (entry-copy.ts). Unsettled (only a "Continue here" gets this far): no line is "the" line, so this device's own if it has
    // one of them (it is what its person was working in), else the longest of them; the others stay listed as second versions.
    if (!copy) {
      const found: Copy[] = [];
      // WHY the entry taken over FROM when the target never started the chat: this device's program is still open on that line. The target may hold an
      // older, longer copy of its own, and naming that would put lines on screen that the running program has never seen.
      const last = mv.pending ? mv.candidates ?? [] : mv.hostEntry ? [mv.hostEntry] : [];
      for (const id of o.neverStarted && hostBody?.kind === 'takeover' ? (hostBody as TakeoverBody).parent : last) { const c = await this.named(chat, id); if (c) found.push(c); }
      // WHY a copy another one wholly holds is passed over: it is no line of its own (two devices that had the same old chat), and taking it would resume
      // the chat without everything said since.
      const lines: Copy[] = [];
      for (const c of found) { let held = false; for (const x of found) if (x.lines > c.lines && await containedIn(this.#d.store, chat, c, x)) { held = true; break; } if (!held) lines.push(c); }
      lines.sort((a, b) => Number(b.writer === this.#self) - Number(a.writer === this.#self) || byLength(a, b));
      copy = lines[0] ?? all.filter((c) => c.writer === hostHex).sort(byLength)[0] ?? [...all].sort(byLength)[0];
    }
    // WHY the longer copy the host made by taking the chat over, when it holds all of this one (its app was killed mid-write and now follows, and names,
    // a shorter older file): the last exchange on screen must come along. Never its own older file, which is another line. A removed device's lines
    // may be carried on by anyone.
    if (copy) {
      const longer = (await carriedForward(this.#d.store, chat, copy, mv.hostRemoved ? all : all.filter((c) => c.writer === hostHex && c.token !== null))) as Copy;
      // (and a head the old holder named for the shorter copy cuts nothing from the longer one)
      if (longer !== copy) { atLeast = Math.max(atLeast, o.final?.lines ?? sealed?.lines ?? 0); sealed = null; dropFinal = true; copy = longer; }
    }
    // WHY refused when no copy is held (review T2): a point this device cannot check against any lines is never signed; the person is told the chat is still being checked (the existing refusal) and can ask again once lines are here
    if (!copy) throw new Error('checking');
    return { dropFinal, copy, sealed: sealed?.lines ?? null, handed: Math.max(atLeast, hostBody?.kind === 'takeover' ? (hostBody as TakeoverBody).atLines : 0) || null };
  }

  /** "Continue here" / the chip: make THIS device the host. The point is this device's last finished reply of the host's copy. Throws by name when it must not. */
  async takeOver(chat: string, o: { reason?: 'chip' | 'host-offline' | 'host-removed' | 'no-connection'; knowing?: boolean; final?: FinalCopy; finalWaitMs?: number; neverStarted?: boolean } = {}): Promise<string> {
    const d = await this.decision(chat);
    const mv = d.versions[d.main];
    if (!mv || mv.deleted) throw new Error('no-such-chat');
    // rule 5: a chat that cannot settle yet is not MOVED. A person's "Continue here" may still take it: it names every line, and each line it does not carry on
    // from stays in its own copy and is listed as a second version. WHY (move rebuild step 5): waiting for a comparison that may never come left the chat open nowhere.
    if (mv.pending && o.reason === 'chip') throw new Error('checking');
    if (mv.host === this.#self) throw new Error('already-host');
    const entries = await this.#d.ctl.entries(chat);
    const hostEntries = entries.filter((e) => (e.body?.kind === 'claim' || e.body?.kind === 'takeover') && d.isReady(e.idHex));
    const named = new Set(hostEntries.flatMap((e) => (e.body?.kind === 'takeover' ? e.body.parent : [])));
    const ownHost = (e: ParsedEntry): boolean => (e.body?.kind === 'claim' ? e.body.host : e.body?.kind === 'takeover' ? e.body.to : '') === this.#self;
    // rule 4: the host entry taken over, and every host entry of this device that is still a tip
    // WHY not an own tip that lost to a "Continue here" (the order rule): naming it would fold its line into a mere tail; unnamed it stays a second version, and the
    // entry written here still beats it.
    const passed = (e: ParsedEntry): boolean => { const v = d.versions[d.entryVersion[e.idHex]]; return v?.passedOver === true; };
    const parent = [...new Set([...(mv.hostEntry ? [mv.hostEntry] : []), ...(mv.pending ? mv.candidates ?? [] : []), ...hostEntries.filter((e) => ownHost(e) && !named.has(e.idHex) && !passed(e)).map((e) => e.idHex)])].sort();
    const { copy, sealed, handed, dropFinal } = await this.#copyToTakeFrom(chat, mv, entries, o);
    // the takeover point, a count of lines
    let atLines = 0; let atHash = ZERO;
    {
      // How much is kept: real-prompt.ts pointToKeep. WHY only the sealed head counts when the old host named one (one writer per chat): lines the old holder wrote after its seal are ITS tail, a labelled side version.
      atLines = await pointToKeep(this.#d.store, copy.local, kindOfChatId(chat), { sealed: dropFinal ? null : (o.final?.lines ?? sealed), handed });
      // WHY refused (live run 12): a point of 0 gives the new host nothing and the chat could be opened nowhere
      if (atLines === 0) throw new Error('nothing-to-continue');
      atHash = (await this.#d.store.hashAt(copy.local, 0, atLines)) ?? ZERO;
    }
    // WHY 'host-removed' whenever no parent is left: a removal without a cut-off voids the removed host's own entries, so there may be no host entry to name. entries.ts refuses a
    // parentless takeover that says anything else (a bare 'takeover: no parent'), and an empty parent can only honestly say the host was removed; so the tap works and says so.
    const e = await this.#d.ctl.takeover(chat, { parent, segment: 0, atLines, atHash, reason: parent.length === 0 ? 'host-removed' : (o.reason ?? (mv.host === null ? 'host-removed' : 'host-offline')), knowing: o.knowing === true });
    return toHex(e.id);
  }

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
      await this.relations(chat);
      await this.ruleNineClaim(chat);
      await this.claimOwnCopy(chat);
    };
    const p = this.#queue.then(run, run);
    this.#queue = p.catch((e) => { this.#d.log?.('host-duty-failed', { reason: e instanceof Error ? e.message.slice(0, 60) : 'error' }); });
    return p;
  }

  /** Rule 5: for each pair of tips with no relation, the author of the LONGER copy says whether the shorter is a prefix of it. */
  private async relations(chat: string): Promise<void> {
    const d = await this.decision(chat);
    const mv = d.versions[d.main];
    // `compare`: lines the order rule has already put in order, still compared so that one that adds nothing is not listed twice
    const open = mv?.pending ? mv.candidates : mv?.compare;
    if (!open) return;
    const entries = await this.#d.ctl.entries(chat);
    const byId = new Map(entries.map((e) => [e.idHex, e]));
    const headOf = (e: ParsedEntry): { lines: number; hash: string } => (e.body?.kind === 'claim' ? e.body.head : { lines: (e.body as TakeoverBody).atLines, hash: (e.body as TakeoverBody).atHash });
    const hostOf = (e: ParsedEntry): string => (e.body?.kind === 'claim' ? e.body.host : (e.body as TakeoverBody).to);
    const have = new Set(entries.filter((e) => e.body?.kind === 'relation').map((e) => { const b = e.body as RelationBody; return [b.a, b.b].sort().join('|'); }));
    const copies = await this.copies(chat);
    const cands = [...open].sort();
    for (let i = 0; i < cands.length; i++) for (let j = i + 1; j < cands.length; j++) {
      const A = byId.get(cands[i]); const B = byId.get(cands[j]);
      if (!A || !B || have.has([cands[i], cands[j]].sort().join('|'))) continue;
      // both claims carry a current-rule combine head: the combine rule decides (and says what this device may sign); otherwise the raw-chain rule below
      const mineSide = [A, B].find((e) => hostOf(e) === this.#self);
      const namedMine = mineSide ? await this.named(chat, mineSide.idHex) : undefined;
      const mineCopy = namedMine?.writer === this.#self ? namedMine : copies.filter((c) => c.writer === this.#self).sort(byLength)[0];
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
      const mine = mineCopy;
      const sh = headOf(short);
      // WHY nothing is said without the longer lines in hand (in any copy: the chain value proves them): a signed "not the same" is for good, and
      // lists one chat's two copies as two.
      const lg = headOf(long);
      let proof: Copy | undefined;
      for (const c of mine ? [mine, ...copies] : copies) if ((await this.#d.store.hashAt(c.local, 0, lg.lines)) === lg.hash) { proof = c; break; }
      if (!proof) continue;
      const at = await this.#d.store.hashAt(proof.local, 0, sh.lines);
      await this.#d.ctl.relation(chat, { a: short.idHex, b: long.idHex, prefix: at !== null && at === sh.hash });
      have.add([cands[i], cands[j]].sort().join('|'));
    }
  }

  /** Rule 9: a chat with no valid host entry that this device holds lines for (and that is not pending) gets a claim for the copy it holds, once per distinct copy. */
  private async ruleNineClaim(chat: string): Promise<void> {
    const d = await this.decision(chat);
    const mv = d.versions[d.main];
    if (mv?.pending || Object.keys(d.status).length > 0) return;
    const mine = await this.ownCopy(chat);
    if (!mine) return;
    const h = await this.linesOf(mine);
    if (h.lines === 0) return;
    const entries = await this.#d.ctl.entries(chat);
    if (entries.some((e) => e.body?.kind === 'claim' && toHex(e.entry.device) === this.#self && (e.body as ClaimBody).head.hash === h.hash)) return;
    const combine = await combineHeadFor(chat, this.source(mine));
    await this.#d.ctl.claim(chat, { head: { segment: 0, lines: h.lines, hash: h.hash }, ranHere: this.#d.openHere?.(chat) === true, ...(combine ? { combine } : {}) });
  }

  /** What was last decided about claiming this device's copy of a chat (so a long chat is not scanned again until something it depends on changed). */
  readonly #claimMemo = new Map<string, string>();
  /** A device that holds its OWN copy of a chat somebody else already claims (the same chat put on several devices by today's sync): if its copy is IDENTICAL to the host's or a PREFIX
   *  of it (compared by the combine chain), or HOLDS all of a copy claimed while closed, it says so with its own claim, so decide can absorb the shorter. A different copy is not claimed here (it stays a
   *  separate version until someone takes over); a copy this device cannot check yet waits for the next pass. Written once per distinct copy. */
  async claimOwnCopy(chat: string): Promise<'claimed' | 'skipped' | 'waiting'> {
    const r = await this.claimOwnCopyOnce(chat);
    if (r === 'waiting') this.#waiting.add(chat); else this.#waiting.delete(chat);
    return r;
  }
  /** Chats whose claim waits for the host's copy to reach this device. WHY remembered: nothing else says "the host's lines just arrived", so the service looks at these again on its own timer. */
  readonly #waiting = new Set<string>();
  waitingChats(): string[] { return [...this.#waiting]; }
  /** Is this device's own copy of the chat still to be compared with its host's? */
  async comparing(chat: string): Promise<boolean> { return this.#waiting.has(chat) || !(await this.ownCopy(chat)); }
  private async claimOwnCopyOnce(chat: string): Promise<'claimed' | 'skipped' | 'waiting'> {
    const d = await this.decision(chat);
    const mv = d.versions[d.main];
    if (!mv || mv.deleted || mv.pending) return 'skipped';
    const host = d.control.host;
    if (host === null || host === this.#self || !mv.hostEntry) return 'skipped';
    const copies = await this.copies(chat);
    const mine = await this.ownCopy(chat);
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
    // WHY a longer copy is claimed too when the host's claim was made with the chat closed: the longer copy that holds it whole simply is the chat.
    // One claimed while open keeps the chat: that session would be left running a file that lacks lines.
    const longer = my.lines > hc.lines;
    if (longer && (hostClaim?.body as ClaimBody).ranHere !== null) { this.#claimMemo.set(chat, memoKey); return 'skipped'; }
    // WHY the host's HELD copy is always read, equal length included (review N3, P2): the host's claimed hash is only what the host SAYS; this device claims "same chat" only
    // from lines it holds itself, so a host that signed another device's hash can never make this device claim a copy it does not contain.
    // WHY only the HOST's copy: the entry's line can also be held by this device's own copy, and judging that would claim "same chat" from nothing
    const named = await this.named(chat, mv.hostEntry);
    const theirs = named?.writer === host ? named : copies.filter((c) => c.writer === host).sort(byLength)[0];
    if (!theirs) return 'waiting';                                                                // the host's copy has not reached this device yet
    const scan = await scanCombine(chat, this.source(theirs), [Math.min(my.lines, hc.lines)]);
    if (!scan) return 'waiting';
    const mineThere = longer ? (await scanCombine(chat, this.source(mine), [hc.lines]))?.at.get(hc.lines) : my.hash;
    // WHY wait, not "different", when the host's copy here is still SHORTER than my copy: it is only partly replicated so far (it is not a different chat, it has not all arrived)
    const at = scan.at.get(Math.min(my.lines, hc.lines));
    if (at === null) return 'waiting';
    if (at !== mineThere || (longer && at !== hc.hash)) { this.#claimMemo.set(chat, memoKey); return 'skipped'; }   // not the same lines / not a prefix of the host's copy: different
    await this.#d.ctl.claim(chat, { head: { segment: 0, lines: h.lines, hash: h.hash }, ranHere: this.#d.openHere?.(chat) === true && (hostClaim?.body as ClaimBody).ranHere === null, combine: my });
    this.#claimMemo.set(chat, memoKey);
    return 'claimed';
  }
}

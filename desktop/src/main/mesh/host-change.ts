// Host changes at the engine level (design 5.4, 2.1, 2.6, 2.7): the ACTIONS (take over, release, delete, restore) and the DUTIES a device owes when the control log
// says so (release a tail it owes, write a relation for two copies, claim a copy nobody claims, release on behalf of a removed owner).
// The RULES are control/decide.ts (pure); this file only reads its answer and writes entries. No screen is built here.
//
// WHY duties are idempotent: every duty first looks at the entries this device has already written and writes nothing it wrote before (design 5.4 rule 15), so
// running them again (after every control change, every start) can never loop or pile up entries.
//
// NOT built here (listed in the Phase 5 report): roster `witness` writing, quit/sleep rules, combining at pairing, reservations on a keeper, the keeper register.
import type { Replicator } from './replicator';
import type { ChatStore } from './store';
import type { ControlLog, ParsedEntry, Decision, DecisionTools } from './control';
import type { ClaimBody, DeletedBody, ReleasedBody, RelationBody, RestoredBody, TakeoverBody } from './control/entries';
import type { DecideRoster } from './control/decide';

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
}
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

  // ---------------------------------------------------------------- actions
  /** "Continue here" / the chip: make THIS device the host. The point is this device's last finished reply of the host's copy. Throws by name when it must not. */
  async takeOver(chat: string, o: { reason?: 'chip' | 'host-offline' | 'host-removed' | 'no-connection'; knowing?: boolean } = {}): Promise<string> {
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
    // the takeover point: the last finished reply of the host's copy in THIS device's store (nothing held: line 0)
    let atLines = 0; let atHash = ZERO;
    const hostHex = typeof mv.host === 'string' ? mv.host : null;
    const copy = (await this.copies(chat)).find((c) => c.writer === hostHex) ?? (await this.copies(chat))[0];
    if (copy) {
      const ends = (await this.#d.store.replyEnds(copy.local)).confirmed;
      atLines = ends.length ? Math.max(...ends) : 0;
      atHash = (await this.#d.store.hashAt(copy.local, 0, atLines)) ?? ZERO;
    }
    const e = await this.#d.ctl.takeover(chat, { parent, segment: 0, atLines, atHash, reason: o.reason ?? (mv.host === null ? 'host-removed' : 'host-offline'), knowing: o.knowing === true });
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
      if (t.owner === null || t.fate !== 'waiting') continue;
      const mine = t.owner === this.#self;
      if (!mine && !(onBehalf && d.isRemoved(t.owner))) continue;
      const copy = copies.find((c) => c.writer === t.owner);
      if (!copy && !mine) continue;            // nothing to speak for: this device does not hold the removed owner's lines
      const E = byId.get(t.entry); if (!E) continue;
      const point = E.body?.kind === 'takeover' ? E.body.atLines : E.body?.kind === 'claim' ? (E.body as ClaimBody).head.lines : 0;
      let tailLines = 0; let tailHash = ZERO; let lastReplyEnd: number | null = null;
      if (copy) {
        const h = await this.linesOf(copy);
        tailLines = Math.max(0, h.lines - point);
        if (tailLines > 0) {
          tailHash = h.hash;
          const ends = (await this.#d.store.replyEnds(copy.local)).confirmed.filter((n) => n > point);
          lastReplyEnd = ends.length ? Math.max(...ends) : null;
        }
      }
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
    await this.#d.ctl.claim(chat, { head: { segment: 0, lines: h.lines, hash: h.hash } });
  }
}

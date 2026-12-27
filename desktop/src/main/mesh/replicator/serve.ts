// Serving: answering a peer's `want` ("everything after N") from the store in bounded batches, and the writer's live push (plan section 3, "Serving a want").
//
// THE RULES THAT KEEP IT SAFE
//  * Check before sending: the peer's claimed prefix (its count and chain value) must equal MY chain value at that count, else `nak not-a-prefix` with mine.
//  * Never serve beyond a signature: every batch ends where a writer signature covers the chain value. The writer signs on demand; anyone else serves only up to a signed
//    point it holds (signed-heads.ts), whose signature is checked again here, and whose value must equal my own chain at that count.
//  * Bounded: a window of 4 frames per session, 4 sessions, a shared read budget, at most 6 holds a second for catch-up, frames of at most 1 MiB.
//  * No retry state: a lost frame is the receiver's to ask for again (it drives). A session that sees no ack for 30 s is dropped.
import { hex, unhex } from '../store/chain';
import { StoreError } from '../store';
import type { Head } from '../store';
import { ANSWERS_PER_SECOND, ANSWER_START_TOKENS, MAX_SESSIONS, MAX_SESSIONS_PER_PEER, SERVE_HOLDS_PER_WINDOW, SERVE_WINDOW_MS, WINDOW_FRAMES } from './budget';
import { UNKNOWN_SPAN } from './signed-heads';
import { chatGroup, repairFrom, type PeerInfo, type RepCtx, type ServeSession, noteFailure } from './ctx';
import { sendAck, sendNak } from './receive';
import { onCorruptRead } from './repair';
import { headMessage, KIND_INTRO, KIND_LINES, linesBody, MAX_LINES_PER_FRAME, introBodyOf, PART_BYTES, PAYLOAD_BUDGET_BYTES, type AckBody, type NakWhy, type SignedHead, type WantBody, ackMessage } from './wire';

const SESSION_STALL_MS = 30_000;
/** A batch acknowledged or sent this recently means what is under way is still coming. */
const ARRIVING_MS = 5_000;
const READ_STEP = 32;

interface Batch { lines: Buffer[]; end: number; head: SignedHead }

const keyOf = (peerHex: string, wire: Buffer): string => `${peerHex}/${wire.toString('hex')}`;

/** Build one batch starting at `from`, ending at a signed point and at or below `cap` (the writer's end is free; a non-writer's is its next held point). */
async function buildBatch(ctx: RepCtx, wire: Buffer, local: Buffer, writer: Buffer, from: number, cap: number, head: Head, cover: { lines: number; hash: Buffer; sig: Buffer } | null, maxBytes = PAYLOAD_BUDGET_BYTES): Promise<Batch | { nak: NakWhy }> {
  try { return await buildBatchOnce(ctx, wire, local, writer, from, cap, head, cover, maxBytes); } catch (e) {
    // a corrupt read is the damage signal: this copy cannot serve (say so), and it starts repairing itself (plan: "read throws corrupt: enter refilling and send nak unavailable")
    if (e instanceof StoreError && e.code === 'corrupt') { await onCorruptRead(ctx, wire, local); return { nak: 'unavailable' }; }
    throw e;
  }
}
async function buildBatchOnce(ctx: RepCtx, wire: Buffer, local: Buffer, writer: Buffer, from: number, cap: number, head: Head, cover: { lines: number; hash: Buffer; sig: Buffer } | null, maxBytes: number): Promise<Batch | { nak: NakWhy }> {
  const me = writer.equals(ctx.crypto.self);
  if (me) {
    const lines: Buffer[] = []; let bytes = 0; let end = from;
    outer: while (end < cap && lines.length < MAX_LINES_PER_FRAME) {
      const step = Math.min(READ_STEP, cap - end, MAX_LINES_PER_FRAME - lines.length);
      const got = await ctx.store.read(local, 0, end, end + step);
      if (got === 'evicted') return { nak: 'unavailable' };
      for (const l of got) {
        if (lines.length > 0 && bytes + l.length > maxBytes) break outer;
        lines.push(l); bytes += l.length; end++;
        if (l.length > PAYLOAD_BUDGET_BYTES) break outer; // an oversized line travels alone, in parts
      }
    }
    const h = await ctx.store.hashAt(local, 0, end);
    if (h === null) return { nak: 'unavailable' };
    const raw = unhex(h);
    return { lines, end, head: { lines: end, hash: raw, sig: ctx.crypto.sign(headMessage(wire, end, raw)) } };
  }
  // the first saved point above `from` that the writer signed and that lies on MY chain (a writer that signed two histories leaves points that do not)
  let pt: Awaited<ReturnType<typeof ctx.heads.nextAfter>> = null;
  for (const c of await ctx.heads.pointsAfter(wire, from)) {
    if (c.lines > head.lines) break;
    if (!ctx.crypto.verify(writer, headMessage(wire, c.lines, c.hash), c.sig)) { ctx.bump('saved-point-bad-signature'); continue; }
    if ((await ctx.store.hashAt(local, 0, c.lines)) !== hex(c.hash)) { ctx.bump('saved-point-not-on-my-chain'); continue; }
    pt = c; break;
  }
  // finding 3: no saved point of mine reaches past `from`, but the ASKER holds a writer-signed point above its head and I hold the very lines it covers (same chain value there): serve up to it. The
  // asker checks the lines against that signature; I vouch for nothing, and no one appends a line that no writer signature covers.
  if (!pt && cover && cover.lines > from && cover.lines <= head.lines && cover.lines <= cap && ctx.crypto.verify(writer, headMessage(wire, cover.lines, cover.hash), cover.sig) && (await ctx.store.hashAt(local, 0, cover.lines)) === hex(cover.hash)) {
    pt = { lines: cover.lines, hash: cover.hash, sig: cover.sig, spanBytes: UNKNOWN_SPAN }; ctx.bump('served-to-cover');
  }
  if (!pt) return { nak: 'unavailable' };
  if (pt.lines - from > MAX_LINES_PER_FRAME) return { nak: 'unavailable' };
  const got = await ctx.store.read(local, 0, from, pt.lines);
  if (got === 'evicted') return { nak: 'unavailable' };
  const bytes = got.reduce((n, l) => n + l.length, 0);
  if (got.length > 1 && bytes > PAYLOAD_BUDGET_BYTES) return { nak: 'unavailable' };
  return { lines: got, end: pt.lines, head: { lines: pt.lines, hash: pt.hash, sig: pt.sig } };
}

/** Hand one batch to the durable lane (a line over the budget goes alone, in parts). Resolves when the carrier stored every frame. */
async function sendBatch(ctx: RepCtx, wire: Buffer, chatId: string, to: Buffer | undefined, from: number, b: Batch, progress?: () => void): Promise<void> {
  const group = chatGroup(ctx.setId, chatId);
  if (b.lines.length === 1 && b.lines[0].length > PAYLOAD_BUDGET_BYTES) {
    const l = b.lines[0]; const of = Math.ceil(l.length / PART_BYTES);
    for (let i = 0; i < of; i++) {
      await ctx.link.sendDurable({ group, kind: KIND_LINES, line: true, ...(to ? { to, lane: 'history' as const } : {}), body: linesBody({ version: wire, from, lines: [l.subarray(i * PART_BYTES, (i + 1) * PART_BYTES)], head: b.head, part: { index: i, of, totalBytes: l.length } }) });
      progress?.();                                                                      // WHY: a part leaving is progress; a session still sending a big line must not be released by the stall timer (review 9, finding 3)
    }
    return;
  }
  await ctx.link.sendDurable({ group, kind: KIND_LINES, line: true, ...(to ? { to, lane: 'history' as const } : {}), body: linesBody({ version: wire, from, lines: b.lines, head: b.head }) });
}

/** May I answer this peer's ask now? WHY each asker has its OWN share (review 8): one global bucket for answers was emptied by a hostile device at the start of every tick, so an honest asker's one ask, a moment later, always found it empty and one chat never finished. The answers this device gives per second are ANSWERS_PER_SECOND, divided by the devices
 *  asking in the last window; each asker's tokens refill at its own share and are not spent by anyone else's asks. */
/** The most answers one asker may have saved up; a new asker starts with this many too (it never starts above its cap: review 9, finding 2). */
function answerCap(rate: number): number { return Math.max(ANSWER_START_TOKENS, 4 * rate); }

function answerWait(ctx: RepCtx, peer: PeerInfo): number {
  const now = ctx.clock.now();
  for (const [k, t] of ctx.askers) if (now - t >= SERVE_WINDOW_MS) ctx.askers.delete(k);
  const share = Math.max(1, ctx.askers.size); const rate = ANSWERS_PER_SECOND / share; const cap = answerCap(rate);
  peer.ansTokens = Math.min(cap, peer.ansTokens + (peer.ansAt === 0 ? 0 : ((now - peer.ansAt) / 1000) * rate)); peer.ansAt = now;
  if (peer.ansTokens >= 1) { peer.ansTokens -= 1; return 0; }
  return Math.ceil(((1 - peer.ansTokens) / rate) * 1000) + 1;                              // (when one answer will have come back: the ask waits that long instead of being refused)
}

/** A peer's `want`. */
export async function onWant(ctx: RepCtx, peer: PeerInfo, w: WantBody, fromQueue = false): Promise<void> {
  const wire = w.version;
  // WHY (review 5, finding 1): what this device sends because of a peer's ask is bounded per instant of the clock; the asker re-asks on its stall timer, an honest one far below this rate
  if (!w.intro) ctx.askers.set(peer.hex, ctx.clock.now());                               // (counts as asking now, answered or not: the answers and the serving budget are shared by these devices)
  // WHY a repeat of a want that is already waiting costs the asker nothing (review 8): an asker whose wants wait for a slot re-asks on its stall timer, and each re-ask spent one of its answers, so the asks that could
  // have been answered were refused and its waiting entries aged out of the queue (an honest device beside two that never acknowledge held 18 of 31 chats after ten minutes). A repeat only keeps its place alive.
  if (!fromQueue && !w.intro) { const qk = `${peer.hex}/${wire.toString('hex')}`; const at = ctx.serveQueue.findIndex((q) => `${q.peer.hex}/${q.w.version.toString('hex')}` === qk); if (at >= 0) { ctx.serveQueue[at] = { peer, w, at: ctx.clock.now() }; ctx.bump('serve-queue-refreshed'); serveNext(ctx); return; } }   // (a place may have become free and this want may be the one that may now take it)
  // WHY an answer waits instead of being refused or sent outside the budget (review 9, finding 2): answers were sent whether or not the relay's limit had room, so a dozen hostile askers at once pushed this device past it
  // and the relay closed its connection; and an ask refused for want of an answer token was simply forgotten (an announcement asked for once is never asked for again, so one chat stayed unknown for good). An ask that finds
  // no room in the connection's message budget, or no answer left in the asker's own share, is kept (one per asker, version and kind, the newest) and answered when it would fit: delayed, never dropped.
  if (!fromQueue && !ctx.link.directTo?.(peer.hex)) {
    const wait = ctx.budget.hasMessageRoom() ? answerWait(ctx, peer) : ctx.budget.retryInMs();
    if (wait > 0) {
      const dk = `${peer.hex}/${wire.toString('hex')}/${w.intro ? 'i' : 'w'}`; const had = ctx.delayedAnswers.has(dk);
      const mineWaiting = had ? 0 : [...ctx.delayedAnswers.values()].filter((e) => e.peer.hex === peer.hex).length;
      if (had || (ctx.delayedAnswers.size < ctx.serveLimits.total && mineWaiting < ctx.serveLimits.perPeer)) {
        ctx.delayedAnswers.set(dk, { peer, w }); ctx.bump('answer-delayed');
        if (!had) ctx.clock.setTimeout(function again(): void {
          const e = ctx.delayedAnswers.get(dk); if (!e) return;
          const wt = ctx.budget.hasMessageRoom() ? answerWait(ctx, e.peer) : ctx.budget.retryInMs();
          if (wt > 0) { ctx.clock.setTimeout(again, wt); return; }
          ctx.delayedAnswers.delete(dk); void answerNow(ctx, e.peer, e.w).catch((err: unknown) => noteFailure(ctx, { what: 'answer a chat copy request that was waiting for room', cause: err, where: 'mesh.replicator' }));
        }, wait);
      } else { ctx.bump('want-rate-limited'); ctx.bump('answer-delay-full'); }
      return;
    }
  }
  return answerNow(ctx, peer, w, fromQueue);
}

/** The answer itself, once the budget and the asker's share allow it. */
async function answerNow(ctx: RepCtx, peer: PeerInfo, w: WantBody, fromQueue = false): Promise<void> {
  const wire = w.version;
  if (w.intro) { const i = ctx.directory.intro(wire); if (i) ctx.sendLive(KIND_INTRO, introBodyOf(i), peer.id); return; }
  // F6: a version nobody announced to me gets one cheap nak and creates no queue, run or session
  if (!ctx.directory.describe(wire)) { sendNak(ctx, peer, wire, 0, 'unknown-version'); return; }
  await ctx.run(wire, async () => {
    const desc = ctx.directory.describe(wire);
    if (!desc) { sendNak(ctx, peer, wire, 0, 'unknown-version'); return; }
    const v = await ctx.localOf(wire);
    if (!v) { sendNak(ctx, peer, wire, 0, 'unavailable'); return; }
    let head: Head;
    try { head = await ctx.store.head(v.local); } catch (e) { sendNak(ctx, peer, wire, 0, e instanceof StoreError && e.code === 'damaged' ? 'unavailable' : 'unavailable'); return; }
    // while this copy is being repaired it cannot vouch for anything: say so, truthfully
    if (repairFrom(head) !== null) { sendNak(ctx, peer, wire, head.lines, 'unavailable'); return; }
    if (w.haveLines > head.lines) { sendNak(ctx, peer, wire, head.lines, 'gap'); return; }
    const mine = await ctx.store.hashAt(v.local, 0, w.haveLines);
    if (mine !== hex(w.haveHash)) { sendNak(ctx, peer, wire, w.haveLines, 'not-a-prefix', mine); return; }
    let through = Math.min(w.through ?? head.lines, head.lines);
    // (no clamp to my newest signed point here: review 1 showed it redundant. buildBatch serves only up to a signed point on my chain and answers `unavailable` otherwise, so the clamp could only repeat that.)
    if (w.haveLines >= through) {
      // level with me: say so with a signed ack of my head (F2); behind my signed points: say I cannot help
      if (w.haveLines >= head.lines) { await sendAck(ctx, peer, wire, v.local); return; }
      sendNak(ctx, peer, wire, w.haveLines, 'unavailable'); return;
    }
    const key = keyOf(peer.hex, wire);
    const old = ctx.sessions.get(key);
    // WHY a repeat of the ask is not served while the first is still being SENT (review 8): at the relay's rates a big line takes seconds to send, longer than the asker's stall timer, and the asker asked again; the new
    // session sent its parts of the same line into the same stream, the asker saw part 0, part 1, part 0, ... (hundreds of `part-out-of-order`), and neither finished.
    if (old?.pumping) { ctx.bump('serve-repeat-ask-while-sending'); return; }
    // An ask also says what has arrived. While later lines are still on their way it is not served again: the asker asks after each batch it takes in, and starting over then queued every batch twice on a slow link.
    if (old) {
      for (const f of old.inFlight) if (f.end <= w.haveLines) f.pace?.arrived();
      old.inFlight = old.inFlight.filter((f) => f.end > w.haveLines);
      if (old.inFlight.length > 0 && w.haveLines >= old.acked && w.haveLines <= old.next && ctx.clock.now() - old.lastProgress < ARRIVING_MS) { old.acked = w.haveLines; ctx.bump('serve-repeat-ask-arriving'); return; }
    }
    if (!old && !admit(ctx, peer, w, fromQueue)) return;
    // WHY a repeat ask does not renew the hold on the place (review 10, finding 1): every repeat replaced the session with a fresh one whose stall timer started again, so a device that asked continuously and
    // never acknowledged kept its place for ever (three releases in thirteen minutes in the reviewer's run) and an honest device never got one. The resend is still given (the sending state starts again from what the
    // asker holds), but it is the SAME session: its timer and its last real progress (an acknowledgement or a part leaving) are untouched, so the place is released 30 s after the last real progress, however often it is asked for again.
    if (old) { old.cover = w.cover; old.next = w.haveLines; old.acked = w.haveLines; old.through = through; for (const f of old.inFlight) f.pace?.done(); old.inFlight = []; }
    else {
      const s: ServeSession = { cover: w.cover, peer: peer.hex, wire, next: w.haveLines, acked: w.haveLines, through, inFlight: [], startedAt: ctx.clock.now(), first: w.first, lastProgress: ctx.clock.now(), timer: null, pumping: false };
      ctx.sessions.set(key, s);
      armSession(ctx, key);
    }
  });
  await pump(ctx, keyOf(peer.hex, wire));
}

// ------------------------------------------------------------------ who may be served now (review 6, finding 4)
// WHY (review 6): four slots for the whole device with a refusal and a 20 s retry served about 12 small versions a minute, and two devices that asked continuously and never acknowledged held every slot for ever. Now:
//   * a want that finds no slot WAITS in a bounded queue (per peer and in all) instead of being refused: the asker is never told `unavailable` for a device that is merely busy (so `stuck(no-peer-can-serve)` means what it says);
//   * a freed slot goes to the waiting peer with the fewest sessions (first come first served among equals);
//   * while another device waits, a device may hold only its share (slots divided by the devices that hold or wait, at least one); a device past its share while one under its share waits loses its oldest session, which it can ask for again.
const starting = new WeakMap<RepCtx, number>();
/** Wants taken from the queue whose session is not registered yet, per asking device: they count as that device's sessions at once (review 8: a device whose wants were started in one sweep took every freed place, because none of them was counted until it was registered). */
const startingBy = new WeakMap<RepCtx, Map<string, number>>();
const startingOf = (ctx: RepCtx, peerHex: string): number => startingBy.get(ctx)?.get(peerHex) ?? 0;
const bumpStarting = (ctx: RepCtx, peerHex: string, d: number): void => { let m = startingBy.get(ctx); if (!m) { m = new Map(); startingBy.set(ctx, m); } m.set(peerHex, Math.max(0, (m.get(peerHex) ?? 0) + d)); };
const sessionsOf = (ctx: RepCtx, peer: string): number => { let n = 0; for (const x of ctx.sessions.values()) if (x.peer === peer) n++; return n; };
function shareOf(ctx: RepCtx, peer: string): number {
  const others = new Set<string>(); for (const x of ctx.sessions.values()) if (x.peer !== peer) others.add(x.peer); for (const q of ctx.serveQueue) if (q.peer.hex !== peer) others.add(q.peer.hex);
  return Math.max(1, Math.floor(MAX_SESSIONS / (others.size + 1)));
}
/** May this peer's want start a session now? If not it waits (or, past the queue's bounds, is refused as before). `true`: go ahead. */
function admit(ctx: RepCtx, peer: PeerInfo, w: WantBody, fromQueue: boolean): boolean {
  // (a want started FROM the queue already holds one of the `starting` places: it must not count itself)
  const begun = Math.max(0, (starting.get(ctx) ?? 0) - (fromQueue ? 1 : 0));
  if (mayStartNow(ctx, peer.hex, begun, fromQueue ? 1 : 0, w.version, w.first)) return true;
  // (no slot, or this peer is past its share while another waits: the want waits its turn)
  const k = `${peer.hex}/${w.version.toString('hex')}`; const have = ctx.serveQueue.findIndex((q) => `${q.peer.hex}/${q.w.version.toString('hex')}` === k);
  if (have >= 0) { ctx.serveQueue[have] = { peer, w, at: ctx.clock.now() }; return false; }              // the same ask again: refreshed, not doubled
  if (ctx.serveQueue.length >= ctx.serveLimits.total || ctx.serveQueue.filter((q) => q.peer.hex === peer.hex).length >= ctx.serveLimits.perPeer) { ctx.bump('serve-queue-full'); ctx.bump(ctx.serveQueue.length >= ctx.serveLimits.total ? 'serve-queue-full-total' : 'serve-queue-full-peer'); sendNak(ctx, peer, w.version, w.haveLines, 'unavailable'); return false; }
  ctx.serveQueue.push({ peer, w, at: ctx.clock.now() }); ctx.bump('serve-queued');
  return false;
}
/** A session ended: its slot goes to the waiting want of the peer holding the fewest sessions. */
/** The place-time a device has recently held, halving every minute (so a device that held places long ago is not held against it for ever). */
const HELD_HALF_LIFE_MS = 60_000;
const heldNow = (p: { heldMs: number; heldAt: number }, now: number): number => p.heldMs * Math.pow(0.5, (now - p.heldAt) / HELD_HALF_LIFE_MS);
/** Stop a place's timer and stop counting what it had under way. */
export function endSession(s: ServeSession): void {
  s.timer?.cancel();
  for (const f of s.inFlight) f.pace?.done();
}
function releaseSession(ctx: RepCtx, key: string): void {
  const s = ctx.sessions.get(key); const p = s ? ctx.peers.get(s.peer) : undefined; const now = ctx.clock.now();
  if (s && p) { p.heldMs = heldNow(p, now) + Math.max(0, now - s.startedAt); p.heldAt = now; }   // (what the device held the place for is counted against it when it gives the place up)
  if (s) endSession(s);
  ctx.sessions.delete(key); serveNext(ctx);
}
/** How long a chat counts as being typed in. */
const FRESH_MS = 30_000;
/** A place held this long is a big copy; a chat being typed in then gets one more place beside it. */
const SLOW_MS = 3_000;
const opened = (ctx: RepCtx, peerHex: string, first: boolean | undefined): boolean => first === true && ![...ctx.sessions.values()].some((s) => s.peer === peerHex && s.first);
/** The one rule for starting a session now: a free place, fewer than MAX_SESSIONS_PER_PEER of this peer's own, and not past its share while another device waits. */
function mayStartNow(ctx: RepCtx, peerHex: string, begun: number, own = 0, wire?: Buffer, first = false): boolean {
  const mine = sessionsOf(ctx, peerHex) + startingOf(ctx, peerHex) - own; const othersWaiting = ctx.serveQueue.some((q) => q.peer.hex !== peerHex);
  // WHY one place more for a chat being typed in: otherwise a new line waits for a big old chat to finish
  const now = ctx.clock.now();
  // and one for a chat the person has just opened on the asking device (one such per device, so the mark cannot be used to take the places)
  const theirs = [...ctx.sessions.values()].filter((s) => s.peer === peerHex);
  const typed = wire && now - (ctx.runOf(wire).appendedAt ?? -Infinity) < FRESH_MS && theirs.some((s) => now - s.startedAt >= SLOW_MS);
  const extra = typed || opened(ctx, peerHex, first) ? 1 : 0;
  return ctx.sessions.size + begun < MAX_SESSIONS + extra && mine < MAX_SESSIONS_PER_PEER + extra && !(othersWaiting && mine >= shareOf(ctx, peerHex));
}
function serveNext(ctx: RepCtx): void {
  const now = ctx.clock.now();
  { const kept = ctx.serveQueue.filter((q) => now - q.at <= ctx.serveLimits.ttlMs); if (kept.length < ctx.serveQueue.length) ctx.bump('serve-queue-expired'); ctx.serveQueue = kept; }
  while (ctx.serveQueue.length > 0 && ctx.sessions.size + (starting.get(ctx) ?? 0) <= MAX_SESSIONS) {
    // WHY the device that has held places LEAST, not the first waiting entry (review 10, finding 1): a device that asks continuously keeps its queued entries old (a repeat refreshes in place and keeps the position), so "the
    // first that may start" always chose one of four such devices and an honest device that asked late waited behind all of them. Among the wants that may start now (by the SAME rule `admit` applies, so a want taken from
    // the queue can never be put straight back) the place goes to the device that has recently held places for the least time (a decaying sum, halving each minute); first come among equals. It counts TIME held, not turns:
    // a device that never acknowledges holds each place for the full 30 s, one that acknowledges holds it for a second, so by turns alone the honest device got one chat a minute (measured) and by time it is served at once.
    let best = -1; let bestHeld = Infinity; let bestNew = -1; let bestOpen = false; const nowP = ctx.clock.now();
    for (let i = 0; i < ctx.serveQueue.length; i++) { const q = ctx.serveQueue[i]; if (!mayStartNow(ctx, q.peer.hex, starting.get(ctx) ?? 0, 0, q.w.version, q.w.first)) continue; const hm = heldNow(q.peer, nowP); const at = ctx.recency(q.w.version); const op = opened(ctx, q.peer.hex, q.w.first); if (best < 0 || (op && !bestOpen) || (op === bestOpen && (hm < bestHeld || (hm === bestHeld && at > bestNew)))) { best = i; bestHeld = hm; bestNew = at; bestOpen = op; } }
    if (best < 0) return;
    const [e] = ctx.serveQueue.splice(best, 1);
    starting.set(ctx, (starting.get(ctx) ?? 0) + 1); bumpStarting(ctx, e.peer.hex, 1);
    void onWant(ctx, e.peer, e.w, true).catch((err: unknown) => noteFailure(ctx, { what: 'serve a chat copy that was waiting for a free place', cause: err, where: 'mesh.replicator' })).finally(() => { bumpStarting(ctx, e.peer.hex, -1); starting.set(ctx, Math.max(0, (starting.get(ctx) ?? 1) - 1)); serveNext(ctx); });
  }
}

function armSession(ctx: RepCtx, key: string): void {
  const s = ctx.sessions.get(key);
  if (!s) return;
  s.timer?.cancel();
  s.timer = ctx.clock.setTimeout(() => {
    const cur = ctx.sessions.get(key);
    if (cur !== s) return;
    if (ctx.clock.now() - s.lastProgress >= SESSION_STALL_MS) { releaseSession(ctx, key); ctx.bump('serve-stalled'); } else armSession(ctx, key);
  }, SESSION_STALL_MS);
}

/** How long (ms) this asking device must wait before one more batch of `bytes` may be sent to it; 0 = now. Its share is the window's allowance divided by the devices asking in the last window. */
function serveWait(ctx: RepCtx, peerHex: string, bytes: number): number {
  const peer = ctx.peers.get(peerHex); if (!peer || ctx.link.directTo?.(peerHex)) return 0;
  const now = ctx.clock.now();
  for (const [k, t] of ctx.askers) if (now - t >= SERVE_WINDOW_MS) ctx.askers.delete(k);
  while (peer.served.length && now - peer.served[0].t >= SERVE_WINDOW_MS) peer.served.shift();
  const share = Math.max(1, ctx.askers.size);
  const maxHolds = Math.max(1, Math.floor(SERVE_HOLDS_PER_WINDOW / share)); const maxBytes = ctx.serveLimits.bytesPerWindow / share;
  let wait = 0;
  if (peer.served.length >= maxHolds) wait = peer.served[peer.served.length - maxHolds].t + SERVE_WINDOW_MS - now;
  const used = peer.served.reduce((n, x) => n + x.bytes, 0);
  if (bytes > 0 && peer.served.length > 0 && used + bytes > maxBytes) wait = Math.max(wait, peer.served[0].t + SERVE_WINDOW_MS - now);
  return wait > 0 ? wait + 1 : 0;
}

async function pump(ctx: RepCtx, key: string): Promise<void> {
  const s = ctx.sessions.get(key);
  if (!s || s.pumping) return;
  s.pumping = true;
  try {
    while (ctx.sessions.get(key) === s && s.inFlight.length < WINDOW_FRAMES && s.next < s.through) {
      // WHY a budget per ASKING device (review 8, finding 2): one hostile device asking at full speed made this device send megabytes a second and starved the honest askers and the live lines. The batches and
      // bytes this device sends in a window are shared by the devices asking now; an asker past its share waits for its own oldest batch to leave the window (the others are not held up by it).
      { const w = serveWait(ctx, s.peer, 0); if (w > 0) { ctx.bump('serve-asker-paced'); ctx.clock.setTimeout(() => { void pump(ctx, key); }, w); return; } }
      const peer = ctx.peers.get(s.peer);
      // Chat lines wait like file pieces (bulk-pace.ts): a first copy is gigabytes, and a question queued behind it waited minutes.
      const pace = ctx.link.pace?.('out', s.peer);
      const maxBytes = pace?.batchBytes();
      // WHY not the chat open on the asking device: it would wait for a whole big copy to finish.
      if (pace && !pace.hasRoom(1) && !(s.first && s.inFlight.length === 0)) {
        if (s.inFlight.length === 0) s.lastProgress = ctx.clock.now();   // (waiting on other sessions, not on a silent peer)
        ctx.clock.setTimeout(() => { void pump(ctx, key); }, 100); return;
      }
      const batch = await ctx.run(s.wire, async () => {
        const v = await ctx.localOf(s.wire);
        if (!v || !peer) return null;
        const head = await ctx.store.head(v.local);
        return { v, r: await buildBatch(ctx, s.wire, v.local, v.desc.writer, s.next, s.through, head, s.cover ?? null, maxBytes) };
      }).catch((e: unknown) => { noteFailure(ctx, { what: 'read chat lines to send to another device', cause: e, where: 'mesh.replicator' }); return null; });
      if (!batch || !peer) { releaseSession(ctx, key); return; }
      if ('nak' in batch.r) { sendNak(ctx, peer, s.wire, s.next, batch.r.nak); releaseSession(ctx, key); return; }
      const bytes = batch.r.lines.reduce((n, l) => n + l.length, 0);
      if (!ctx.readBytes.take(bytes)) { ctx.runOf(s.wire).serveWait = true; ctx.bump('serve-read-budget-wait'); ctx.clock.setTimeout(() => { void pump(ctx, key); }, 500); return; }
      { const w = serveWait(ctx, s.peer, bytes); if (w > 0) { ctx.bump('serve-asker-paced-bytes'); ctx.readBytes.give(bytes); ctx.clock.setTimeout(() => { void pump(ctx, key); }, w); return; } }
      ctx.runOf(s.wire).serveWait = false;
      peer.served.push({ t: ctx.clock.now(), bytes });
      const from = s.next; s.next = batch.r.end; s.inFlight.push({ end: batch.r.end, bytes, pace: pace?.take(bytes, true) ?? undefined });
      try { await sendBatch(ctx, s.wire, batch.v.desc.chatId, peer.id, from, batch.r, () => { s.lastProgress = ctx.clock.now(); }); } catch (e) {
        releaseSession(ctx, key); noteFailure(ctx, { what: 'send chat lines to another device', cause: e, where: 'mesh.replicator' }); return;
      } finally { ctx.readBytes.give(bytes); }
      // (review 8: a slot is freed at the ACK again, as before review 7. Freeing it at the last batch SENT was kept only if a test pinned it and the per-asker budget made it harmless; no test could tell the two apart,
      // and at the rates the relay allows (a few chats a second) a slot is never the limit, so the simpler rule, which also holds a slot against an unacknowledging device, stands.)
    }
  } finally { s.pumping = false; }
}

/** A peer's signed ack. Recorded only when it verifies AND matches my chain; the value may fall as well as rise (a peer can roll back). */
export async function onAck(ctx: RepCtx, peer: PeerInfo, a: AckBody): Promise<void> {
  if (!ctx.directory.describe(a.version)) { ctx.bump('ack-unknown-version-ignored'); return; } // F6
  if (!ctx.crypto.verify(peer.id, ackMessage(peer.id, a.version, a.lines, a.hash), a.sig)) { ctx.bump('ack-bad-signature'); return; }
  const wireHex = a.version.toString('hex');
  const v = await ctx.run(a.version, async () => {
    const x = await ctx.localOf(a.version);
    if (!x) return null;
    let mine: string | null = null;
    mine = await ctx.store.hashAt(x.local, 0, a.lines);
    return { x, mine };
  }).catch((e: unknown) => { noteFailure(ctx, { what: 'check an acknowledgement from another device', cause: e, where: 'mesh.replicator' }); return null; });
  if (!v) return;
  // WHY the chain check: an ack by count alone would credit a peer holding DIFFERENT lines (invariant 4)
  if (v.mine !== a.hash.toString('hex')) { ctx.bump('ack-not-on-my-chain'); peer.acks.delete(wireHex); return; }
  const now = ctx.clock.now();
  peer.acks.set(wireHex, { lines: a.lines, hash: a.hash.toString('hex'), sig: a.sig, at: now }); // set, never max(): it may be lower than before
  // (review 2, findings 2 and 6: an ack no longer refreshes the sender's heads. A repairing device acks only what it can vouch for, and a refresh made BY the ack made the ack its own proof.)
  const key = keyOf(peer.hex, a.version);
  const s = ctx.sessions.get(key);
  if (s) {
    // the peer's count FELL below what it had acknowledged in this session: it rolled back. Drop the session; its next want starts again from what it now holds.
    if (a.lines < s.acked) { s.timer?.cancel(); releaseSession(ctx, key); ctx.bump('peer-ack-fell'); return; }
    s.acked = a.lines;
    for (const f of s.inFlight) if (f.end <= a.lines) f.pace?.arrived();
    s.inFlight = s.inFlight.filter((f) => f.end > a.lines);
    if (a.lines > s.next) s.next = a.lines;
    s.lastProgress = ctx.clock.now();
    if (s.next >= s.through && s.inFlight.length === 0) { s.timer?.cancel(); releaseSession(ctx, key); } else await pump(ctx, key);
  }
}

/** Consecutive failed pushes per chat run (for the retry backoff in pushNew). */
const pushFails = new WeakMap<object, number>();
const retryArmed = new WeakSet<object>();
/** The writer's live push: every line appended since the last push goes to every device on the durable lane, so an offline device finds it waiting. Coalesces calls made in the same turn. */
export async function pushNew(ctx: RepCtx, wire: Buffer): Promise<void> {
  const run = ctx.runOf(wire);
  if (run.pushing) return;
  run.pushing = true;
  try {
    for (;;) {
      const step = await ctx.run(wire, async () => {
        const v = await ctx.localOf(wire);
        if (!v) return null;
        const head = await ctx.store.head(v.local);
        const from = Math.min(run.pushedThrough ?? head.lines, head.lines); // after a refill the head may be below what was pushed before
        if (from >= head.lines || repairFrom(head) !== null) { run.pushedThrough = Math.max(from, run.pushedThrough ?? 0); return null; }
        const r = await buildBatch(ctx, wire, v.local, v.desc.writer, from, head.lines, head, null);
        return { v, from, r };
      });
      if (!step || 'nak' in step.r) return;
      if (!ctx.pushRate.take()) { ctx.clock.setTimeout(() => { void pushNew(ctx, wire).catch((e: unknown) => noteFailure(ctx, { what: 'push new chat lines', cause: e, where: 'mesh.replicator' })); }, Math.max(20, ctx.pushRate.retryInMs)); return; }
      run.pushedThrough = step.r.end;
      // WHY the announcement goes along: a device that has not heard of this chat yet would only ask about it, and then wait behind the announcements of older ones
      const intro = !run.introAlong && [...ctx.peers.values()].some((p) => !p.heads.has(wire.toString('hex'))) ? ctx.directory.intro(wire) : null;
      if (intro) { run.introAlong = true; ctx.sendLive(KIND_INTRO, introBodyOf(intro), undefined, `intro/${wire.toString('hex')}`); }
      try { await sendBatch(ctx, wire, step.v.desc.chatId, undefined, step.from, step.r); pushFails.delete(run); }
      catch (e) {
        // WHY the position goes back and a retry is scheduled (review of the third live run, S4): the link gives a refused frame up after a bounded number of tries (HoldRefused), but `pushedThrough` had already moved past these
        // lines, so they were not offered again until some later heads/want cycle. Backed off (2 s doubling to 60 s) so a relay that keeps refusing is not hammered; after 8 tries the want cycle is left to repair it.
        // WHY min (review S4): a refill that ran while this push waited may have LOWERED the position; putting back `step.from` unconditionally would raise it past lines that still need sending
        run.pushedThrough = Math.min(run.pushedThrough ?? step.from, step.from);
        const n = (pushFails.get(run) ?? 0) + 1; pushFails.set(run, n);
        // WHY one retry timer per run (review S4): a second failure while one is waiting used to arm another, so the chains multiplied
        if (n <= 8 && !retryArmed.has(run)) { retryArmed.add(run); ctx.clock.setTimeout(() => { retryArmed.delete(run); void pushNew(ctx, wire).catch((err: unknown) => noteFailure(ctx, { what: 'push new chat lines', cause: err, where: 'mesh.replicator' })); }, Math.min(60_000, 2000 * 2 ** (n - 1))); }
        throw e;
      }
    }
  } finally { run.pushing = false; }
}

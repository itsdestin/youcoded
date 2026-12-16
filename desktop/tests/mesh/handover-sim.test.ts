// One writer per chat, phase D: a deterministic simulation of the handover. Three real services (holder A, taker B, third device C) on the virtual clock; ten events happen in EVERY order that respects cause and effect
// (a sample of 60 in the normal run, all of them with MESH_SIM_FULL=1). After each order the world is let to settle and the six promises of the plan are checked on every device:
//   I1 every line anyone wrote is in the main lineage or in exactly one side version, on all devices       I2 no new root, lane or chat
//   I3 one list row, the same host and main head everywhere                                                   I4 the taker's resumed file = the sealed head + the taker's own lines
//   I5 after the seal only the taker appended to the main lineage                                              I6 nothing was deleted
// Run: nice -n 15 npx vitest run tests/mesh/handover-sim.test.ts   (from desktop/)   Full set: MESH_SIM_FULL=1 ...
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '2f4a6c81-9b3d-4e57-8a10-c5d7e9f1a3b5';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const done = (n: number): Buffer[] => [cc.user(`question ${n}`, { sessionId: SESSION }), cc.block(`h${n}`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()];
const holderFile = (d: Dev): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${SESSION}.jsonl`); };
/** The file the app resumes on a device: the newest transcript of this chat under its Claude folder (a placed copy may sit beside an older file under a fresh id). */
const resumedFile = (d: Dev): string | null => {
  const found: Array<{ f: string; t: number }> = [];
  const walk = (dir: string): void => { if (!fs.existsSync(dir)) return; for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) walk(f); else if (e.name.endsWith('.jsonl') && fs.readFileSync(f, 'utf8').includes('question 1')) found.push({ f, t: fs.statSync(f).mtimeMs }); } };
  walk(d.claudeDir); found.sort((x, y) => y.t - x.t); return found[0]?.f ?? null;
};
const rowOf = async (d: Dev) => (await d.svc.chats()).find((r) => r.chatId === CHAT);

type Ev = 'holderAppends' | 'holderLooks' | 'seal' | 'sealReplicates' | 'takeover' | 'takerPlaced' | 'takerAppends' | 'holderLate' | 'holderLooksAgain' | 'replicateToC';
const EVENTS: Ev[] = ['holderAppends', 'holderLooks', 'seal', 'sealReplicates', 'takeover', 'takerPlaced', 'takerAppends', 'holderLate', 'holderLooksAgain', 'replicateToC'];
/** What must have happened before an event can (cause and effect). */
const AFTER: Record<Ev, Ev[]> = {
  holderAppends: [], holderLooks: [], seal: ['holderAppends'], sealReplicates: ['seal'], takeover: ['sealReplicates'], takerPlaced: ['takeover'], takerAppends: ['takerPlaced'],
  holderLate: ['seal'], holderLooksAgain: ['holderLate'], replicateToC: ['holderLooks'],
};
function allOrders(): Ev[][] {
  const out: Ev[][] = [];
  const go = (seq: Ev[]): void => {
    if (seq.length === EVENTS.length) { out.push([...seq]); return; }
    for (const e of EVENTS) if (!seq.includes(e) && AFTER[e].every((p) => seq.includes(p))) { seq.push(e); go(seq); seq.pop(); }
  };
  go([]); return out;
}
/** A seeded sample, the same on every machine. */
function sample<T>(all: T[], n: number, seed: number): T[] {
  const a = [...all]; let s = seed;
  for (let i = a.length - 1; i > 0; i--) { s = (s * 1103515245 + 12345) & 0x7fffffff; const j = s % (i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a.slice(0, n);
}

async function runOrder(order: Ev[]): Promise<void> {
  W = serviceWorld(['A', 'B', 'C']);
  const A = await W.boot('A'); const B = await W.boot('B'); const C = await W.boot('C');
  await A.svc.createSet(); await W.pair('A', 'B'); await W.pair('A', 'C');
  await W.until(() => [A, B, C].every((d) => d.svc.status().rosterCount >= 4), 'everyone knows everyone', 90_000);
  const hist = [...done(1), ...done(2)];
  fs.writeFileSync(holderFile(A), Buffer.concat(hist)); await A.svc.chatFeedPoke();
  await W.until(async () => { for (const d of [B, C]) if ((await rowOf(d))?.lines !== hist.length) return false; return true; }, 'B and C hold the chat', 30_000);
  let fin: { v: string; lines: number; hash: string } | null = null;
  const run: Record<Ev, () => Promise<void>> = {
    holderAppends: async () => { fs.appendFileSync(holderFile(A), Buffer.concat(done(3))); },
    holderLooks: async () => { await A.svc.chatFeedPoke(); },
    seal: async () => { fin = (await A.svc.finalTranscriptOf(CHAT))!; await A.svc.sealHead(CHAT, fin); },
    sealReplicates: async () => { await W.until(async () => (await B.svc.sealOf(CHAT)) !== null, 'B hears the seal', 60_000, 100); },
    takeover: async () => {
      // the move: the taker asks with the sealed head named (as the move's answer does); the clock runs while it waits
      let err = ''; let settled = false;
      void B.svc.takeOver(CHAT, { reason: 'chip', knowing: true, final: fin! }).catch((e: Error) => { err = e.message; }).finally(() => { settled = true; });
      await W.until(() => settled, 'the takeover finishes', 120_000, 100); if (err) throw new Error(`takeover refused: ${err}`);
    },
    takerPlaced: async () => { await W.until(() => resumedFile(B) !== null && fs.readFileSync(resumedFile(B)!, 'utf8').includes('question 2'), 'B has the chat file placed', 60_000, 100); },
    takerAppends: async () => { fs.appendFileSync(resumedFile(B)!, Buffer.concat(done(4))); await B.svc.chatFeedPoke(); },
    holderLate: async () => { fs.appendFileSync(holderFile(A), Buffer.concat(done(5))); },
    holderLooksAgain: async () => { await A.svc.chatFeedPoke(); },
    replicateToC: async () => { await W.elapse(3_000, 500); },
  };
  for (const e of order) await run[e]();

  // ---- settle: every device shows B as host, and nothing more is on its way
  await W.elapse(20_000, 1_000);
  const devs = [A, B, C];
  await W.until(async () => { for (const d of devs) { const r = await rowOf(d); if (!r || r.hostDeviceName !== 'B' || r.logicalVersions.length !== 2) return false; } return true; }, 'every device shows B as host and the holder\'s late reply as a second version', 120_000, 250);
  await W.inSync(120_000);
  const mainLines = async (d: Dev): Promise<number> => { const r = (await rowOf(d))!; return r.versions.find((v) => v.version === r.mainVersion)!.lines; };
  await W.until(async () => new Set(await Promise.all(devs.map(mainLines))).size === 1, 'the main head is the same everywhere', 60_000, 250);

  const text = async (d: Dev, version: string, lines: number): Promise<string> => (await d.svc.chatLines(version, 0, lines)).map((b) => b.toString('utf8')).join('\n');
  const mark = (n: number): string => `"id":"h${n}"`;
  for (const d of devs) {
    const where = `${d.name} (order: ${order.join(' > ')})`;
    const r = (await rowOf(d))!;
    // I3 one row, same host and main head everywhere
    expect((await d.svc.chats()).filter((x) => x.chatId === CHAT), `${where}: one list row`).toHaveLength(1);
    expect(r.hostDeviceName, `${where}: host`).toBe('B');
    // I2 no new root or lane or chat: the chat has exactly the holder's copy and the taker's child, and no other chat appeared
    expect(r.versions, `${where}: copies of the chat (a third would be a new root or lane)`).toHaveLength(2);
    expect((await d.svc.chats()).filter((x) => x.chatId !== CHAT && x.chatId.includes(SESSION.slice(0, 8))), `${where}: no other chat`).toEqual([]);
    const copies = await Promise.all(r.versions.map(async (v) => ({ main: v.version === r.mainVersion, text: await text(d, v.version, v.lines) })));
    const mainText = copies.find((c) => c.main)!.text; const otherText = copies.find((c) => !c.main)!.text;
    // I1 and I5 the main lineage holds the sealed head (replies 1-3 when the holder's own turn came before the seal, else 1-2) and the taker's own turn; the holder's late reply is in the holder's copy only
    for (const n of [1, 2, 3]) expect(mainText, `${where}: main has reply ${n}`).toContain(mark(n));
    expect(mainText, `${where}: the holder's late reply never enters the main lineage (I5)`).not.toContain(mark(5));
    expect(otherText, `${where}: the late reply is kept, in exactly one other copy (I1)`).toContain(mark(5));
    expect(copies.filter((c) => c.text.includes(mark(5))), `${where}: late reply in exactly one copy`).toHaveLength(1);
    if (order.indexOf('takerAppends') >= 0) expect(mainText, `${where}: the taker's turn is in the main lineage`).toContain(mark(4));
    expect(otherText, `${where}: the taker's turn is not in the holder's copy`).not.toContain(mark(4));
    // I6 nothing deleted
    expect(r.deleted, `${where}: not deleted`).toBe(false);
  }
  // EVIDENCE for the interim pieces (not a promise): in a plain handover none of the feed's repair paths fires: no second file judged ("chat-in-two-places"), no file called rewritten, no catch-up by rebind or restart.
  // The stand-in for Claude Code here resumes in place; the paths stay as safety nets for the ways the real one differs (run 13), which this world does not reproduce.
  expect(W.logs.filter((l) => /chat-in-two-places|chat-rewritten|move-catch-up|chat-note-ahead-of-store/.test(l)), `order ${order.join(' > ')}: a repair path fired`).toEqual([]);
  // I4 the taker's resumed file = the sealed head + its own lines (nothing of the holder's late lines)
  const resumed = fs.readFileSync(resumedFile(B)!, 'utf8');
  for (const n of [1, 2, 3, 4]) expect(resumed, `order ${order.join(' > ')}: B's file holds reply ${n}`).toContain(mark(n));
  expect(resumed, `order ${order.join(' > ')}: B's file holds none of the holder's late lines`).not.toContain(mark(5));
}

describe('the handover, in every order that respects cause and effect', () => {
  const orders = allOrders();
  const picked = process.env.MESH_SIM_FULL === '1' ? orders : sample(orders, 60, 20261216);
  it(`the ten events have ${orders.length} possible orders; ${picked.length} are run`, () => { expect(orders.length).toBeGreaterThan(100); });
  picked.forEach((order, i) => {
    it(`order ${i + 1}/${picked.length}: ${order.join(' > ')}`, async () => { await runOrder(order); }, 400_000);
  });
});

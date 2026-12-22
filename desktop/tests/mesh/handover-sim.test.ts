// One writer per chat, phase D: a deterministic simulation of the handover. Three real services (holder A, taker B, third device C) on the virtual clock; ten events happen in EVERY order that respects cause and effect
// (a sample of 60 in the normal run, all of them with MESH_SIM_FULL=1). After each order the world is let to settle and the six promises of the plan are checked on every device:
//   I1 every line anyone wrote is in the main lineage or in exactly one side version, on all devices       I2 no new root, lane or chat
//   I3 one list row, the same host and main head everywhere                                                   I4 the taker's resumed file = the sealed head + the taker's own lines
//   I5 after the seal only the taker appended to the main lineage                                              I6 nothing was deleted
// Every order is also run under twelve CONFIGURATIONS: the taker names the sealed copy or not (then it waits for the replicated seal), the holder writes a late real reply, nothing, or only exit bookkeeping after its seal,
// and the sealed head ends cleanly or with a prompt nobody answered. Run: nice -n 15 npx vitest run tests/mesh/handover-sim.test.ts   (from desktop/)   Full set: MESH_SIM_FULL=1 ...
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc, nl } from '../../src/main/mesh/store/fixtures';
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
// what Claude Code writes when its session exits (none of it is a message)
const exitLines = (): Buffer[] => [cc.bookkeeping('last-prompt'), cc.bookkeeping('cost-state'), cc.title('Another title'), cc.turnDuration(), nl({ type: 'attachment', attachment: { type: 'todo_reminder', content: [] }, sessionId: SESSION })];
interface Cfg { named: boolean; late: 'real' | 'none' | 'bookkeeping'; head: 'plain' | 'unanswered' | 'stopped' }
const cfgName = (c: Cfg): string => `${c.named ? 'named' : 'seal-only'}/${c.late}-late/${c.head}-head`;
const CONFIGS: Cfg[] = [true, false].flatMap((named) => (['real', 'none', 'bookkeeping'] as const).flatMap((late) => (['plain', 'unanswered', 'stopped'] as const).map((head) => ({ named, late, head }))));
const BASE: Cfg = { named: true, late: 'real', head: 'plain' };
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

async function runOrder(order: Ev[], cfg: Cfg): Promise<void> {
  const tag = `${cfgName(cfg)} | ${order.join(' > ')}`;
  W = serviceWorld(['A', 'B', 'C']);
  const A = await W.boot('A'); const B = await W.boot('B'); const C = await W.boot('C');
  await A.svc.createSet(); await W.pair('A', 'B'); await W.pair('A', 'C');
  await W.until(() => [A, B, C].every((d) => d.svc.status().rosterCount >= 4), 'everyone knows everyone', 90_000);
  const hist = [...done(1), ...done(2)];
  fs.writeFileSync(holderFile(A), Buffer.concat(hist)); await A.svc.chatFeedPoke();
  await W.until(async () => { for (const d of [B, C]) if ((await rowOf(d))?.lines !== hist.length) return false; return true; }, 'B and C hold the chat', 30_000);
  let fin: { v: string; lines: number; hash: string } | null = null; let sealedFile: string[] = [];
  // a move that names no head goes by the seal in the log, and a seal the holder has written past (and the taker has received that) is not used: the holder's later turn then comes too
  let carried = false;
  const run: Record<Ev, () => Promise<void>> = {
    holderAppends: async () => { fs.appendFileSync(holderFile(A), Buffer.concat([...done(3), ...(cfg.head === 'unanswered' ? [cc.user('question U', { sessionId: SESSION })] : cfg.head === 'stopped' ? [cc.user('question S', { sessionId: SESSION }), cc.block('hS', null, 'text', { sessionId: SESSION }), cc.interrupt()] : [])])); },
    holderLooks: async () => { await A.svc.chatFeedPoke(); },
    seal: async () => { fin = (await A.svc.finalTranscriptOf(CHAT))!; sealedFile = fs.readFileSync(holderFile(A), 'utf8').split('\n').filter(Boolean); await A.svc.sealHead(CHAT, fin); },
    sealReplicates: async () => { await W.until(async () => (await B.svc.sealOf(CHAT)) !== null, 'B hears the seal', 60_000, 100); },
    takeover: async () => {
      // the move: the taker asks with the sealed head named (as the move's answer does); the clock runs while it waits
      let err = ''; let settled = false;
      carried = !cfg.named && cfg.late === 'real' && Math.max(0, ...((await rowOf(B))?.versions.map((v) => v.lines) ?? [])) > fin!.lines;
      void B.svc.takeOver(CHAT, { reason: 'chip', knowing: true, ...(cfg.named ? { final: fin! } : {}) }).catch((e: Error) => { err = e.message; }).finally(() => { settled = true; });
      await W.until(() => settled, 'the takeover finishes', 120_000, 100); if (err) throw new Error(`takeover refused: ${err}`);
    },
    takerPlaced: async () => { await W.until(() => resumedFile(B) !== null && fs.readFileSync(resumedFile(B)!, 'utf8').includes('question 2'), 'B has the chat file placed', 60_000, 100); },
    takerAppends: async () => { fs.appendFileSync(resumedFile(B)!, Buffer.concat(done(4))); await B.svc.chatFeedPoke(); },
    holderLate: async () => { if (cfg.late === 'real') fs.appendFileSync(holderFile(A), Buffer.concat(done(5))); else if (cfg.late === 'bookkeeping') fs.appendFileSync(holderFile(A), Buffer.concat(exitLines())); },
    holderLooksAgain: async () => { await A.svc.chatFeedPoke(); },
    replicateToC: async () => { await W.elapse(3_000, 500); },
  };
  for (const e of order) await run[e]();

  // ---- settle: every device shows B as host, and nothing more is on its way
  await W.elapse(20_000, 1_000);
  const devs = [A, B, C];
  await W.until(async () => { for (const d of devs) { const r = await rowOf(d); if (!r || r.hostDeviceName !== 'B' || r.logicalVersions.length !== (cfg.late === 'real' && !carried ? 2 : 1)) return false; } return true; }, 'every device shows B as host (and the holder\'s late reply as a second version, when there is one)', 120_000, 250);
  await W.inSync(120_000);
  const mainLines = async (d: Dev): Promise<number> => { const r = (await rowOf(d))!; return r.versions.find((v) => v.version === r.mainVersion)!.lines; };
  await W.until(async () => new Set(await Promise.all(devs.map(mainLines))).size === 1, 'the main head is the same everywhere', 60_000, 250);

  const text = async (d: Dev, version: string, lines: number): Promise<string> => (await d.svc.chatLines(version, 0, lines)).map((b) => b.toString('utf8')).join('\n');
  const mark = (n: number): string => `"id":"h${n}"`;
  const lateReal = cfg.late === 'real' && !carried;
  for (const d of devs) {
    const where = `${d.name} (${tag})`;
    const r = (await rowOf(d))!;
    // I3 one row, same host and main head everywhere
    expect((await d.svc.chats()).filter((x) => x.chatId === CHAT), `${where}: one list row`).toHaveLength(1);
    expect(r.hostDeviceName, `${where}: host`).toBe('B');
    expect(r.logicalVersions, `${where}: ${lateReal ? 'the chat and the holder\'s late reply' : 'ONE version: bookkeeping, nothing late, or an unanswered prompt never makes a second version'}`).toHaveLength(lateReal ? 2 : 1);
    // I2 no new root or lane or chat: the chat has exactly the holder's copy and the taker's child, and no other chat appeared
    expect(r.versions, `${where}: copies of the chat (a third would be a new root or lane)`).toHaveLength(2);
    expect((await d.svc.chats()).filter((x) => x.chatId !== CHAT && x.chatId.includes(SESSION.slice(0, 8))), `${where}: no other chat`).toEqual([]);
    const copies = await Promise.all(r.versions.map(async (v) => ({ main: v.version === r.mainVersion, text: await text(d, v.version, v.lines) })));
    const mainText = copies.find((c) => c.main)!.text; const otherText = copies.find((c) => !c.main)!.text;
    // I1 and I5 the main lineage holds the whole sealed head and the taker's own turn; whatever the holder wrote after its seal is in the holder's copy only, exactly once
    for (const n of [1, 2, 3, 4]) expect(mainText, `${where}: main has reply ${n}`).toContain(mark(n));
    if (carried) expect(mainText, `${where}: the turn written after the seal came too`).toContain(mark(5));
    else expect(mainText, `${where}: the holder's late reply never enters the main lineage (I5)`).not.toContain(mark(5));
    // Destin: a STOPPED message stays in the chat after a move, shown once. Stopped before anything came back, Claude Code writes no interrupt line and no reply, so the file holds just the question ("unanswered"):
    // that is in the sealed head too, and the sealed head is taken whole.
    const asked = cfg.head === 'stopped' ? 'question S' : cfg.head === 'unanswered' ? 'question U' : null;
    for (const q of ['question S', 'question U']) expect(mainText.split(q).length - 1, `${where}: ${q} in the main lineage exactly as often as it was asked`).toBe(q === asked ? 1 : 0);
    expect(copies.filter((c) => c.text.includes(mark(5))), `${where}: the late reply is kept in exactly ${lateReal ? 'one' : 'no'} copy`).toHaveLength(carried ? 2 : lateReal ? 1 : 0);
    // nothing the person typed is dropped from the store either
    if (cfg.head === 'unanswered' || cfg.head === 'stopped') expect(otherText, `${where}: the unanswered prompt is still held, in the holder's copy`).toContain(cfg.head === 'stopped' ? 'question S' : 'question U');
    expect(otherText, `${where}: the taker's turn is not in the holder's copy`).not.toContain(mark(4));
    // I6 nothing deleted
    expect(r.deleted, `${where}: not deleted`).toBe(false);
  }
  // EVIDENCE for the interim pieces (not a promise): in a plain handover none of the feed's repair paths fires: no second file judged ("chat-in-two-places"), no file called rewritten, no catch-up by rebind or restart.
  // The stand-in for Claude Code here resumes in place; the paths stay as safety nets for the ways the real one differs (run 13), which this world does not reproduce.
  expect(W.logs.filter((l) => /chat-in-two-places|chat-rewritten|move-catch-up|chat-note-ahead-of-store/.test(l)), `${tag}: a repair path fired`).toEqual([]);
  // I4 EXACT: the taker's resumed file is the whole sealed head, then the taker's own lines, and nothing else
  // (the fixture numbers every line's id from a counter, so ids are blanked: what is compared is every line's content and its place)
  const blank = (l: string): string => l.replace(/"uuid":"[^"]*"/g, '"uuid":"_"');
  const expected = [...sealedFile.slice(0, fin!.lines), ...(carried ? done(5).slice(0, 2).map((b) => b.toString('utf8').trim()) : []), ...done(4).map((b) => b.toString('utf8').trim())].map(blank);
  const resumed = fs.readFileSync(resumedFile(B)!, 'utf8').split('\n').filter(Boolean).map(blank);
  expect(resumed, `${tag}: B's file = the sealed head + B's own lines, exactly`).toEqual(expected);
}

describe('the handover, in every order that respects cause and effect', () => {
  const orders = allOrders();
  // base configuration: every order in the full run, a seeded 60 otherwise; the other eleven: 60 orders each in the full run, 3 otherwise
  const runs: Array<{ order: Ev[]; cfg: Cfg }> = [];
  const full = process.env.MESH_SIM_FULL === '1';
  for (const order of full ? orders : sample(orders, 60, 20261216)) runs.push({ order, cfg: BASE });
  CONFIGS.filter((c) => cfgName(c) !== cfgName(BASE)).forEach((cfg, i) => { for (const order of sample(orders, full ? 60 : 3, 31 + i)) runs.push({ order, cfg }); });
  it(`the ten events have ${orders.length} possible orders, run under ${CONFIGS.length} configurations; ${runs.length} runs`, () => { expect(orders.length).toBeGreaterThan(100); });
  runs.forEach(({ order, cfg }, i) => {
    it(`run ${i + 1}/${runs.length} [${cfgName(cfg)}]: ${order.join(' > ')}`, async () => { await runOrder(order, cfg); }, 400_000);
  });
});

// Two computers with only the same-wifi link (no way to the relay): everything a project and a chat need still happens, over real loopback sockets, and nothing is called off.
// Then the relay comes back in the middle of a copy, and the wifi link drops in the middle of one.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 600_000 });
import { cc } from './support/store/fixtures';
import { ccProjectSlug } from '../../src/main/slug-encoding';
import type { FetchEvent } from '../../src/main/mesh/files/fetcher';
import { MeshProject } from '../../src/main/mesh/files/project';
import { Link } from '../../src/main/mesh/link';
import { FetchClient } from '../../src/main/mesh/files/fetch';
import { KIND_FETCH_CHUNK, KIND_FETCH_GET, parseChunkBody, parseGetBody } from '../../src/main/mesh/files/fetch-wire';
import { KIND_CHUNK } from '../../src/main/mesh/files/wire';
import { serviceWorld } from './service-world';
import { LargeTransfers } from '../../src/main/mesh/files/large-fetch';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); await W?.stopAll(); });
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const SESSION = '9c1e7b52-2a4d-4b8e-a1f3-6d0c5e8b4a71'; const CHAT = `claude-code:${SESSION}`;
const WATCH = { debounceMs: 100, maxWaitMs: 400 };
const live = (cond: () => boolean | Promise<boolean>, what: string, ms = 90_000): Promise<void> => vi.waitFor(async () => { await W.until(cond, what, 3_000, 500); }, { timeout: ms, interval: 100 });
async function settle<T>(p: Promise<T>, what: string): Promise<T> { let done = false; let v!: T; void p.then((x) => { v = x; done = true; }); await live(() => done, what); return v; }
let folderA = ''; let homeA = '';

/** A holds a chat in a project of its own; B is paired and connected over the same wifi. `bAuto: false` makes B list large files until asked (as a phone does). */
async function setup(files: Record<string, Buffer | string>, o: { wifiOnly: boolean }) {
  homeA = tmp('wifiHomeA-'); folderA = path.join(homeA, `proj-${crypto.randomBytes(4).toString('hex')}`);
  for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(folderA, rel)), { recursive: true }); fs.writeFileSync(path.join(folderA, rel), body); }
  W = serviceWorld(['A', 'B'], { files: true, direct: true });
  const A = await W.boot('A', { homeFolder: homeA, projectWatch: WATCH });
  const B = await W.boot('B', { homeFolder: os.homedir(), projectWatch: WATCH, projectIsHere: async (p) => !p.startsWith(folderA) && p !== homeA && p !== os.homedir() && fs.existsSync(p) });
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  B.svc.directDial('127.0.0.1', A.svc.directPort() as number);
  await W.until(() => A.svc.status().directPeers.length === 1 && B.svc.status().directPeers.length === 1, 'connected directly', 5_000);
  if (o.wifiOnly) { A.carrier.setOnline(false); B.carrier.setOnline(false); }
  const chatDir = path.join(A.claudeDir, ccProjectSlug(folderA)); fs.mkdirSync(path.join(chatDir, SESSION, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(chatDir, SESSION, 'subagents', 'agent-a1.jsonl'), '{"a":1}\n');
  fs.writeFileSync(path.join(chatDir, `${SESSION}.jsonl`), Buffer.concat([cc.user('q', { sessionId: SESSION, cwd: folderA, timestamp: new Date().toISOString() }), cc.block('c1', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]));
  await A.svc.chatFeedPoke();
  await live(async () => !!(await B.svc.chats()).find((x) => x.chatId === CHAT), 'B lists the chat');
  await A.svc.shareFolder(folderA);
  return { A, B };
}
/** Start the copy on B and give back its folder and what it reported. */
async function copy(B: Dev): Promise<{ dest: string; events: FetchEvent[] }> {
  const events: FetchEvent[] = []; B.svc.onFetchEvent((e) => events.push(e));
  const facts = await settle(B.svc.fetchProjectFacts(CHAT), 'the answer to the confirmation');
  expect(facts).toMatchObject({ ok: true });
  if (!facts.ok) throw new Error('no facts');
  expect(await settle(B.svc.fetchProject(CHAT), 'the start')).toMatchObject({ ok: true });
  return { dest: facts.facts.destination, events };
}
const ended = (events: FetchEvent[]) => async (): Promise<boolean> => events.some((e) => e.type === 'done' || e.type === 'failed');
const same = (a: string, b: string): boolean => { try { return fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; } };
/** No file waiting on B may name a device as off. */
const namesNobody = async (B: Dev, dest: string): Promise<void> => { for (const r of (await B.svc.largeFiles(dest)) ?? []) expect((r as { from?: string }).from).toBeUndefined(); };

describe('only the same-wifi link', () => {
  it('a first copy, then edits both ways, then helpers\' work: all of it, and no device is off', async () => {
    const { A, B } = await setup({ 'a.txt': 'from A\n' }, { wifiOnly: true });
    expect(await B.svc.devicesOnline()).toEqual([A.svc.status().deviceId]);
    const { dest, events } = await copy(B);
    await live(ended(events), 'the copy ends');
    expect(events.find((e) => e.type === 'failed')).toBeUndefined();
    expect(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8')).toBe('from A\n');
    fs.writeFileSync(path.join(folderA, 'later.txt'), 'edit on A\n');
    await live(() => same(path.join(folderA, 'later.txt'), path.join(dest, 'later.txt')), 'a later edit on A reaches B');
    fs.writeFileSync(path.join(dest, 'back.txt'), 'edit on B\n');
    await live(() => same(path.join(dest, 'back.txt'), path.join(folderA, 'back.txt')), 'an edit on B reaches A');
    expect(await settle(B.svc.fetchSideFiles(CHAT, A.svc.status().deviceId), 'the helpers\' work')).toMatchObject({ ok: true });
    const helpers = fs.readdirSync(B.claudeDir).map((d) => path.join(B.claudeDir, d, SESSION, 'subagents', 'agent-a1.jsonl')).filter((p) => fs.existsSync(p));
    expect(helpers.map((p) => fs.readFileSync(p, 'utf8'))).toEqual(['{"a":1}\n']);
    expect(B.svc.waitingProjects()).toEqual([]);
  });

  it('a large file that waits to be asked for arrives when tapped, with the relay coming back half way through it', async () => {
    const big = crypto.randomBytes(11 * 1024 * 1024);
    const largeReal = MeshProject.prototype.largePiece; let back: (() => void) | null = null;
    const piece = vi.spyOn(MeshProject.prototype, 'largePiece').mockImplementation(function (this: MeshProject, ...a: Parameters<MeshProject['largePiece']>) {
      if (piece.mock.calls.length === 3) back?.();                     // the relay returns with the file part way over
      return largeReal.apply(this, a);
    });
    const { A, B } = await setup({ 'a.txt': 'from A\n', 'v.mp4': big }, { wifiOnly: true });
    // B lists large files until a person asks (what a phone does)
    const large = await import('../../src/main/mesh/files/large-fetch');
    const real = large.LargeTransfers.prototype.refresh;
    vi.spyOn(large.LargeTransfers.prototype, 'refresh').mockImplementation(async function (this: InstanceType<typeof large.LargeTransfers>, id: string) {
      (this as unknown as { o: { auto: boolean } }).o.auto = false; return real.call(this, id);
    });
    const { dest, events } = await copy(B);
    await live(ended(events), 'the copy ends');
    expect(events.find((e) => e.type === 'failed')).toBeUndefined();
    await live(async () => ((await B.svc.largeFiles(dest)) ?? []).some((r) => r.path === 'v.mp4'), 'the file is listed');
    await namesNobody(B, dest);
    // a file known to be missing keeps the project's chip from reading "Synced"; one that merely waits to be asked for does not
    expect(B.svc.waitingProjects()).toEqual([]);
    const missing = vi.spyOn(LargeTransfers.prototype, 'rows').mockReturnValue([{ path: 'v.mp4', size: 9, state: 'cant-now', done: 0, hasOld: false }]);
    // (nothing is said while the devices are still finding out who is on)
    await live(async () => B.svc.waitingProjects().some((w) => w.folder === path.resolve(dest)), 'the project is shown waiting');
    missing.mockRestore();
    expect(fs.existsSync(path.join(dest, 'v.mp4')), 'not fetched before it is asked for').toBe(false);
    expect(piece).not.toHaveBeenCalled();
    let returnedAt = -1;
    back = () => { returnedAt = fs.existsSync(path.join(dest, 'v.mp4')) ? 1 : 0; A.carrier.setOnline(true); B.carrier.setOnline(true); };
    expect(await B.svc.largeFile('get', dest, 'v.mp4')).toBe(true);
    await live(async () => { await namesNobody(B, dest); return same(path.join(folderA, 'v.mp4'), path.join(dest, 'v.mp4')); }, 'the tapped file arrives', 300_000);
    expect(returnedAt, 'the relay came back before the file was whole').toBe(0);
    const asked = piece.mock.calls.reduce((n, c) => n + (c[2] as number), 0);
    expect(asked).toBeGreaterThanOrEqual(big.length);
    expect(asked, 'the large file was sent once').toBeLessThan(big.length * 1.1);
  });

  it('the relay coming back in the middle of a copy: nothing fails, nothing is sent twice, nothing is called off', async () => {
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 6; i++) files[`f${i}.bin`] = crypto.randomBytes(1024 * 1024);
    const { A, B } = await setup(files, { wifiOnly: true });
    const gets: Array<{ id: string; at: number; size: number }> = []; let returned = false;
    const send = Link.prototype.sendLive;
    vi.spyOn(Link.prototype, 'sendLive').mockImplementation(function (this: Link, a: Parameters<Link['sendLive']>[0]) {
      if (a.kind === KIND_FETCH_GET) {
        const g = parseGetBody(a.body); gets.push({ id: g.id, at: g.index * g.size, size: g.size });
        if (gets.length === 3) { returned = true; A.carrier.setOnline(true); B.carrier.setOnline(true); }   // the relay returns with the copy part way over
      }
      return send.call(this, a);
    });
    const { dest, events } = await copy(B);
    await live(ended(events), 'the copy ends', 300_000);
    expect(events.filter((e) => e.type === 'failed')).toEqual([]);
    await live(async () => { await namesNobody(B, dest); return Object.keys(files).every((f) => same(path.join(folderA, f), path.join(dest, f))); }, 'every file is there', 300_000);
    expect(returned).toBe(true);
    expect(new Set(gets.map((g) => `${g.id}:${g.at}`)).size, 'no piece was asked for twice').toBe(gets.length);
    const done = events.filter((e) => e.type === 'progress').map((e) => (e as { bytesDone: number }).bytesDone);
    expect(done, 'the copy never started over').toEqual([...done].sort((a, b) => a - b));
    expect(B.svc.waitingProjects()).toEqual([]);
  });
});

// ---- the same-wifi link drops part way through -------------------------------------------------------------------------------------
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Real seconds with the world's clock moving, so both kinds of wait (the copy's real timers, the rest's virtual ones) run. */
async function pass(seconds: number): Promise<void> { const t0 = Date.now(); while (Date.now() - t0 < seconds * 1000) { await W.elapse(2_000, 500); await sleep(250); } }
/** Cut the wifi link the first time a frame of `kind` number `nth` is sent or received (`at`). Returns how to tell, and how to bring the wifi back. */
function wifi(A: Dev, B: Dev) {
  return {
    down: (): void => { A.svc.directCut(); B.svc.directCut(); },
    // WHY by hand: in the app the network search finds the other device again; this world has no search
    back: async (): Promise<void> => { B.svc.directDial('127.0.0.1', A.svc.directPort() as number); await W.until(() => A.svc.status().directPeers.length === 1 && B.svc.status().directPeers.length === 1, 'the wifi is back', 30_000); },
  };
}
/** WHY: this world has no relay client to ask who is on; the real one lists what the relay says as well as the wifi. */
function relayLists(...devs: Dev[]): void {
  for (const d of devs) { const real = d.svc.devicesOnline.bind(d.svc); d.svc.devicesOnline = async () => [...new Set([...(await real()), ...d.carrier.peersOn()])]; }
}

describe.each([['the relay there to take over', true], ['nothing until the wifi returns', false]])('the wifi link drops part way, with %s', (_name, relayThere) => {
  it('a first copy', async () => {
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 6; i++) files[`f${i}.bin`] = crypto.randomBytes(1024 * 1024);
    const { A, B } = await setup(files, { wifiOnly: !relayThere });
    if (relayThere) relayLists(A, B);
    const link = wifi(A, B);
    let chunks = 0; let bytes = 0; let cut = false; const seen = new WeakSet<object>();   // several clients are handed each frame
    const frame = FetchClient.prototype.onFrame;
    vi.spyOn(FetchClient.prototype, 'onFrame').mockImplementation(function (this: FetchClient, f: Parameters<FetchClient['onFrame']>[0]) {
      if (f.header.kind === KIND_FETCH_CHUNK && !seen.has(f.body as object)) { seen.add(f.body as object); const n = parseChunkBody(f.body).bytes.length; if (n > 1000) { bytes += n; if (++chunks === 3) { cut = true; link.down(); } } }
      return frame.call(this, f);
    });
    const { dest, events } = await copy(B);
    await live(() => cut, 'the wifi drops with the copy part way over');
    if (!relayThere) {
      await pass(20);
      expect(events.filter((e) => e.type === 'done' || e.type === 'failed'), 'it waits').toEqual([]);
      expect(B.svc.whoIsOn(), 'nothing can be said about who is off').not.toBe('known');
      await link.back();
    }
    await live(ended(events), 'the copy goes on by itself', 300_000);
    expect(events.filter((e) => e.type === 'failed')).toEqual([]);
    await live(() => Object.keys(files).every((f) => same(path.join(folderA, f), path.join(dest, f))), 'every file is there');
    const total = Math.max(...events.map((e) => (e as { bytesTotal?: number }).bytesTotal ?? 0));
    console.log('COPY', relayThere, bytes, total);
    expect(bytes, 'what had arrived was not fetched again').toBeLessThan(total * 1.15);
    expect(B.svc.waitingProjects()).toEqual([]);
  });

  it('an edit', async () => {
    const { A, B } = await setup({ 'a.txt': 'from A\n' }, { wifiOnly: !relayThere });
    if (relayThere) relayLists(A, B);
    const link = wifi(A, B);
    const { dest, events } = await copy(B);
    await live(ended(events), 'the copy ends');
    let sent = 0; let chunks = 0; let cut = false;
    const send = Link.prototype.sendLive;
    vi.spyOn(Link.prototype, 'sendLive').mockImplementation(function (this: Link, a: Parameters<Link['sendLive']>[0]) {
      const ok = send.call(this, a);
      if (ok && a.kind === KIND_CHUNK) { sent += (a.body as { bytes: Uint8Array }).bytes.length; if (++chunks === 2) { cut = true; link.down(); } }
      return ok;
    });
    const big = crypto.randomBytes(4 * 1024 * 1024);
    fs.writeFileSync(path.join(folderA, 'edit.bin'), big);
    await live(() => cut, 'the wifi drops with the edit part way over');
    if (!relayThere) {
      await pass(20);
      expect(fs.existsSync(path.join(dest, 'edit.bin'))).toBe(false);
      expect(B.svc.whoIsOn()).not.toBe('known');
      await link.back();
    }
    await live(() => same(path.join(folderA, 'edit.bin'), path.join(dest, 'edit.bin')), 'the edit arrives by itself', 300_000);
    console.log('EDIT', relayThere, sent, big.length, chunks);
    expect(sent, 'the edit was not sent twice').toBeLessThan(big.length * 1.5);
    expect(B.svc.waitingProjects()).toEqual([]);
  });

  it('helpers\' work', async () => {
    const { A, B } = await setup({ 'a.txt': 'from A\n' }, { wifiOnly: !relayThere });
    if (relayThere) relayLists(A, B);
    const link = wifi(A, B);
    const big = crypto.randomBytes(4 * 1024 * 1024).toString('base64');
    fs.writeFileSync(path.join(A.claudeDir, ccProjectSlug(folderA), SESSION, 'subagents', 'agent-b2.jsonl'), `{"b":"${big}"}\n`);
    let bytes = 0; let chunks = 0; let cut = false; const seen = new WeakSet<object>();
    const frame = FetchClient.prototype.onFrame;
    vi.spyOn(FetchClient.prototype, 'onFrame').mockImplementation(function (this: FetchClient, f: Parameters<FetchClient['onFrame']>[0]) {
      if (f.header.kind === KIND_FETCH_CHUNK && !seen.has(f.body as object)) { seen.add(f.body as object); bytes += parseChunkBody(f.body).bytes.length; if (++chunks === 3) { cut = true; link.down(); } }
      return frame.call(this, f);
    });
    let first: unknown = null; void B.svc.fetchSideFiles(CHAT, A.svc.status().deviceId).then((r) => { first = r; });
    await live(() => cut, 'the wifi drops with the helpers\' work part way over', 300_000);
    if (!relayThere) {
      await pass(20);
      expect(B.svc.whoIsOn()).not.toBe('known');
      await link.back();
    }
    const here = (): boolean => fs.readdirSync(B.claudeDir).some((d) => same(path.join(B.claudeDir, d, SESSION, 'subagents', 'agent-b2.jsonl'), path.join(A.claudeDir, ccProjectSlug(folderA), SESSION, 'subagents', 'agent-b2.jsonl')));
    await live(() => first !== null, 'the step ends', 300_000);
    console.log('SIDE', relayThere, JSON.stringify(first), bytes);
    if (!here()) { await pass(30); const again = await settle(B.svc.fetchSideFiles(CHAT, A.svc.status().deviceId), 'asked again'); console.log('SIDE-AGAIN', relayThere, JSON.stringify(again), bytes); }
    expect(here()).toBe(true);
    expect(bytes, 'what had arrived was not fetched again').toBeLessThan(fs.statSync(path.join(A.claudeDir, ccProjectSlug(folderA), SESSION, 'subagents', 'agent-b2.jsonl')).size * 1.15);
  });
});

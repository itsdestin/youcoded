// Two computers with only the same-wifi link (no way to the relay): everything a project and a chat need still happens, over real loopback sockets, and nothing is called off.
// Then the relay comes back in the middle of a copy.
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
import { KIND_FETCH_GET, parseGetBody } from '../../src/main/mesh/files/fetch-wire';
import { serviceWorld } from './service-world';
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

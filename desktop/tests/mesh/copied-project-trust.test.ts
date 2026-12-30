// A project copied here to move a Claude chat arrives trusted only when the person pressed to move it, this app made the folder, and the computer the chat is on says Claude Code trusts it there.
// Every other case leaves "Trust this folder?" to be asked. Real services and real git; what Claude Code has recorded is stood in for, so no real ~/.claude.json is read or written here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 240_000 });
import { cc } from './support/store/fixtures';
import { ccProjectSlug } from '../../src/main/slug-encoding';
import type { FetchEvent } from '../../src/main/mesh/files/fetcher';
import { serviceWorld } from './service-world';
import { tmp } from './helpers';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); await W?.stopAll(); });
const SESSION = '7c2a9e14-3b58-4a6f-8d02-1e9b4c6a5f37'; const CHAT = `claude-code:${SESSION}`;
const WATCH = { debounceMs: 100, maxWaitMs: 400 };
let folderA = ''; let homeA = '';
beforeEach(() => { homeA = tmp('homeA-'); folderA = path.join(homeA, `proj-${crypto.randomBytes(4).toString('hex')}`); fs.mkdirSync(folderA, { recursive: true }); fs.writeFileSync(path.join(folderA, 'a.txt'), 'from A\n'); });

/** A runs the chat in a shared project B does not have. `says`: what A answers about its trust (null = a build that says nothing). */
async function setup(says: boolean | null = true) {
  W = serviceWorld(['A', 'B'], { files: true });
  const asked: string[] = []; const recorded: Array<{ folder: string; after: string[] }> = []; const events: FetchEvent[] = [];
  const A = await W.boot('A', { homeFolder: homeA, projectWatch: WATCH, ...(says === null ? {} : { folderTrust: { says: async (f: string) => { asked.push(f); return says; }, record: async () => undefined } }) } as never);
  const B = await W.boot('B', { homeFolder: os.homedir(), projectWatch: WATCH, projectIsHere: async (p: string) => !p.startsWith(folderA) && p !== homeA && p !== os.homedir() && fs.existsSync(p),
    folderTrust: { says: async () => false, record: async (folder: string) => { recorded.push({ folder, after: events.map((e) => e.type) }); } } } as never);
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const file = path.join(A.claudeDir, ccProjectSlug(folderA), `${SESSION}.jsonl`); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([cc.user('q', { sessionId: SESSION, cwd: folderA }), cc.block('c1', 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]));
  await A.svc.chatFeedPoke();
  await W.until(async () => !!(await B.svc.chats()).find((x) => x.chatId === CHAT), 'B lists the chat', 20_000);
  const online = [B.svc.status().deviceId]; (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => online;
  const onA = [A.svc.status().deviceId]; (B.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => onA;
  B.svc.onFetchEvent((e) => events.push(e));
  await A.svc.shareFolder(folderA);
  return { A, B, asked, recorded, events };
}
/** Wait while the world's relay and clock run, in real time slices: a copy does real git and real file work. */
const live = (cond: () => boolean, what: string): Promise<void> => vi.waitFor(async () => { await W.until(cond, what, 3_000, 500); }, { timeout: 150_000, interval: 300 });
async function settle<T>(p: Promise<T>, what: string): Promise<T> { let done = false; let v!: T; void p.then((x) => { v = x; done = true; }); await W.until(() => done, what, 120_000); return v; }
const destination = async (x: Awaited<ReturnType<typeof setup>>): Promise<string> => { const f = await settle(x.B.svc.fetchProjectFacts(CHAT), 'the facts'); if (!f.ok) throw new Error(f.failure.reason); return f.facts.destination; };
/** Copy to B and wait for the end; answers the folder. */
async function copy(x: Awaited<ReturnType<typeof setup>>, answer: 'combine' | 'apart' | undefined, moving: boolean | undefined): Promise<string> {
  const started = await settle(x.B.svc.fetchProject(CHAT, answer, moving), 'the start'); expect(started).toMatchObject({ ok: true });
  await live(() => x.events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends');
  const end = x.events.find((e) => e.type === 'done' || e.type === 'failed')!; expect(end.type).toBe('done');
  return (end as Extract<FetchEvent, { type: 'done' }>).folder;
}

describe('a copied project and "Trust this folder?"', () => {
  it('pressed to move, made by this app, trusted where the chat is: the new folder alone is recorded, before the copy is said to be done', async () => {
    const x = await setup();
    const folder = await copy(x, undefined, true);
    expect(x.asked.map((f) => fs.realpathSync(f))).toContain(fs.realpathSync(folderA));
    expect(x.recorded.map((r) => r.folder)).toEqual([folder]);
    expect(x.recorded[0].after).not.toContain('done');
  });
  it('the computer the chat is on does not trust it: nothing is recorded', async () => {
    const x = await setup(false);
    await copy(x, undefined, true);
    expect(x.recorded).toEqual([]);
  });
  it('the computer the chat is on says nothing about it (an older app): nothing is recorded', async () => {
    const x = await setup(null);
    await copy(x, undefined, true);
    expect(x.recorded).toEqual([]);
  });
  it('a copy the person did not press to move the chat: nothing is recorded', async () => {
    const x = await setup();
    await copy(x, undefined, undefined);
    expect(x.recorded).toEqual([]);
  });
  it('an empty folder was already there: nothing is recorded', async () => {
    const x = await setup();
    fs.mkdirSync(await destination(x), { recursive: true });
    await copy(x, undefined, true);
    expect(x.recorded).toEqual([]);
  });
  it('the folder was already there with files and is combined: nothing is recorded', async () => {
    const x = await setup();
    const dest = await destination(x); fs.mkdirSync(dest, { recursive: true }); fs.writeFileSync(path.join(dest, 'mine.txt'), 'mine\n');
    await copy(x, 'combine', true);
    expect(x.recorded).toEqual([]);
  });
  it('a folder was already there and the person keeps both: only the new folder is recorded', async () => {
    const x = await setup();
    const dest = await destination(x); fs.mkdirSync(dest, { recursive: true }); fs.writeFileSync(path.join(dest, 'mine.txt'), 'mine\n');
    const folder = await copy(x, 'apart', true);
    expect(folder).not.toBe(dest);
    expect(x.recorded.map((r) => r.folder)).toEqual([folder]);
  });
  it('asked for by the computer the chat is leaving (its move popup\'s button): recorded here', async () => {
    const x = await setup();
    await settle(x.A.svc.fetchOn(x.B.svc.status().deviceId, CHAT, 'start'), 'the start on the other computer');
    await live(() => x.events.some((e) => e.type === 'done' || e.type === 'failed'), 'the copy ends');
    expect(x.recorded).toHaveLength(1);
  });
});

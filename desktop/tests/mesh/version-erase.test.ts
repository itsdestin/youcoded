// "Delete this version": the words of the deleted version are gone from every device's disk, the chat is untouched, and a kill part way finishes
// later. Real MeshServices, synthetic lines, temporary folders.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nl } from './support/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const ID = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
const CHAT = `claude-code:${ID}`;
const MARK = 'ZEBRAMARKER';
const AGENT = 'a1b2c3d4e5f60718';
const user = (u: string, text: string, more: object = {}): Buffer => nl({ type: 'user', uuid: u, sessionId: ID, cwd: '/synthetic/project', message: { role: 'user', content: text }, ...more });
const answer = (u: string, text: string): Buffer => nl({ type: 'assistant', uuid: u, sessionId: ID, message: { id: `m-${u}`, model: 'synthetic-model-1', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
const turn = (u: string, text: string): Buffer[] => [user(`u-${u}`, text), answer(`a-${u}`, `re ${text}`)];
const SHARED = turn('1', 'shared question');
const MAIN = [...SHARED, ...turn('2', 'main two'), ...turn('3', 'main three'), ...turn('4', 'main four')];
const OTHER = [...SHARED, user('u-x', `${MARK} secret, see /tmp/nowhere/${MARK}.png`, { toolUseResult: { agentId: AGENT } }), answer('a-x', `${MARK} reply`)];

const fileIn = (home: string, folder = '-synthetic-project'): string => { const d = path.join(home, '.claude', 'projects', folder); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${ID}.jsonl`); };
const helperIn = (home: string, folder = '-synthetic-project'): string => { const d = path.join(home, '.claude', 'projects', folder, ID, 'subagents'); fs.mkdirSync(d, { recursive: true }); return path.join(d, `agent-${AGENT}.jsonl`); };
/** Every file under a device's folder that holds the marker, or has it in its name. */
function marked(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const f = path.join(e.parentPath, e.name);
    if (e.name.includes(MARK) || fs.readFileSync(f).includes(MARK)) out.push(path.relative(dir, f));
  }
  return out;
}

async function world(names: string[], extra: Record<string, object> = {}) {
  W = serviceWorld(names);
  const roots = (n: string) => ({ chatRoots: [{ runtime: 'claude-code' as const, dir: path.join(W.dirs[n], 'home', '.claude', 'projects') }], ...extra[n] });
  for (const n of names) await W.boot(n, roots(n));
  await W.devs[names[0]].svc.createSet();
  for (const n of names.slice(1)) await W.pair(names[0], n);
  await W.until(() => names.every((n) => W.devs[n].svc.status().rosterCount >= names.length + 1), 'all know all', 60_000);
  return roots;
}
const row = async (n: string) => (await W.devs[n].svc.chats()).find((r) => r.chatId === CHAT);
/** A runs the chat; B holds another continuation of it. */
async function twoVersions(names: string[]) {
  const A = W.devs.A; const B = W.devs.B;
  fs.writeFileSync(fileIn(A.home), Buffer.concat(MAIN));
  await A.svc.chatFeedPoke();
  await W.until(async () => !!(await row('B')), 'B knows the chat', 60_000);
  fs.writeFileSync(fileIn(B.home), Buffer.concat(OTHER));
  fs.writeFileSync(helperIn(B.home), nl({ type: 'user', uuid: 'h1', message: { role: 'user', content: `${MARK} helper work` } }));
  await B.svc.chatFeedPoke();
  await W.until(async () => (await Promise.all(names.map(row))).every((r) => r?.versions.length === 2 && r.versions.every((v) => v.lines === (v.version === r.mainVersion ? 8 : 4))), 'every device holds both', 90_000);
  const r = (await row('A'))!;
  return r.versions.find((v) => v.version !== r.mainVersion)!.version;
}
const gone = (names: string[]) => async (): Promise<boolean> => names.every((n) => marked(W.dirs[n]).length === 0);
const settled = async (names: string[], what = 'the words are gone everywhere'): Promise<void> => {
  try { await W.until(gone(names), what, 120_000, 500); }
  catch (e) { throw new Error(`${String(e).slice(0, 300)}\n${names.map((n) => `${n}: ${marked(W.dirs[n]).join(' ')}`).join('\n')}`); }
};

describe('delete this version', () => {
  it('removes its words from every device, one of them away at the time, and leaves the chat as it was', async () => {
    const roots = await world(['A', 'B', 'C']);
    const version = await twoVersions(['A', 'B', 'C']);
    const before = fs.readFileSync(fileIn(W.devs.A.home));
    const main = async () => Buffer.concat(await W.devs.A.svc.chatLines((await row('A'))!.mainVersion!, 0, 8));
    const mainBefore = await main();
    expect(marked(W.dirs.C).length, 'C has the words before').toBeGreaterThan(0);
    await W.stop('C');
    expect(await W.devs.A.svc.deleteVersion(CHAT, (await row('A'))!.mainVersion!), 'the chat itself cannot be deleted here').toEqual({ ok: false, why: 'chat-not-found' });
    expect(await W.devs.A.svc.deleteVersion(CHAT, version)).toEqual({ ok: true });
    await settled(['A', 'B']);
    await W.boot('C', roots('C'));
    await settled(['A', 'B', 'C']);
    await W.elapse(120_000);
    await settled(['A', 'B', 'C']);
    for (const n of ['A', 'B', 'C']) expect((await row(n))!.versions.map((v) => v.version), n).toEqual([(await row('A'))!.mainVersion]);
    expect(fs.readFileSync(fileIn(W.devs.A.home)).equals(before)).toBe(true);
    expect((await main()).equals(mainBefore)).toBe(true);
    // the old file turning up again (a backup put back) is removed again, not shown
    fs.writeFileSync(fileIn(W.devs.B.home, '-restored'), Buffer.concat(OTHER));
    await W.devs.B.svc.chatFeedPoke();
    await settled(['A', 'B', 'C'], 'a restored copy goes again');
  }, 600_000);
});

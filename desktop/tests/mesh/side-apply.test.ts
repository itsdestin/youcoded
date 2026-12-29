// Placing what arrived into the real folders: never over a file unless the new one begins with all of it, never a link, never a path from the other device.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { listSide } from '../../src/main/mesh/side-files/list';
import { packBundle, unpackEach } from '../../src/main/mesh/side-files/bundle';
import { arrive, capture, mirrorList, place, type ChatPlace, type Recs, type Where } from '../../src/main/mesh/side-files/place';
import { Lineage, versionOfFile } from '../../src/main/mesh/side-files/lineage';
import { CC_CHAT, CC_ID, NATIVE_CHAT, PROJECT, claudeChat, home, nativeChat, put, type Home } from './side-kit';
import { tmp } from './helpers';

/** A device's own copy of one chat: the Mesh folder, and what its runtime folders last agreed on with it. */
interface Kept { c: ChatPlace; recs: Recs }
const kept = (chat: string, aside = tmp('side-aside-')): Kept => ({ c: { chat, mirror: tmp('side-mirror-'), aside, lineage: new Lineage(tmp('side-lineage-')), cleaned: new Set() }, recs: {} });
const runtimeOf = (chat: string): 'native' | 'claude-code' => (chat.startsWith('native:') ? 'native' : 'claude-code');

/** Everything of a chat on `from`, through both devices' own copies, into the folders of `to`. */
async function carry(from: Home, to: Home, chat: string, o: { where?: Partial<Where>; a?: Kept; b?: Kept } = {}) {
  const a = o.a ?? kept(chat); const b = o.b ?? kept(chat); const native = runtimeOf(chat) === 'native';
  await capture(a.c, (await listSide({ chat, roots: from.roots, file: null })).list, a.recs, true, null, async () => true);
  const list = await mirrorList(a.c.mirror, runtimeOf(chat));
  const file = path.join(tmp('side-bundle-'), 'b');
  await packBundle(list, [...list.keys()].map((key) => ({ key, have: 0, sha: '' })), file, new AbortController().signal, false, async (key, f) => a.c.lineage.observe(chat, key, await versionOfFile(key, f)));
  const where: Where = { runtime: runtimeOf(chat), id: native ? 'parent-1' : CC_ID, root: native ? to.sessions : to.projects, folder: PROJECT, ...o.where };
  const got = { placed: [] as string[], same: [] as string[], aside: [] as string[], failed: [] as string[], busy: [] as string[] };
  await unpackEach(file, async (e) => { got[await arrive(b.c, where.runtime, where.id, e, 'incoming').catch(() => 'failed' as const)].push(e.key); });
  const left = await place(b.c, where, [...(await mirrorList(b.c.mirror, where.runtime)).keys()], b.recs, false, { blocked: () => false });
  return { ...got, left };
}
const read = (f: string): string => fs.readFileSync(f, 'utf8');
const all = (dir: string): string[] => (fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]).filter((n) => fs.statSync(path.join(dir, n)).isFile()).sort() : []);

describe('placing side files', () => {
  it('puts a Claude Code chat\'s files where the app reads them, under this device\'s own id for the chat', async () => {
    const a = home(); const b = home(); claudeChat(a);
    const r = await carry(a, b, CC_CHAT, { where: { id: 'fresh-id' } });
    expect(r.failed).toEqual([]);
    expect(read(path.join(b.projects, PROJECT, 'fresh-id', 'subagents', 'workflows', 'wf_1', 'agent-b2.jsonl'))).toBe('{"b":2}\n');
    expect(read(path.join(b.claude, 'tasks', 'fresh-id', '1.json'))).toContain('pending');
    expect(read(path.join(b.claude, 'plans', 'quiet-fox.md'))).toBe('# plan');
    expect(all(b.dir).filter((n) => n.includes('.yc-'))).toEqual([]);
  });

  it('puts a YouCoded chat\'s helpers in the folders the app reads them from, and points the notes at this device\'s reports', async () => {
    const a = home(); const b = home(); nativeChat(a);
    const [ka, kb] = [kept(NATIVE_CHAT), kept(NATIVE_CHAT)];
    expect((await carry(a, b, NATIVE_CHAT, { a: ka, b: kb })).failed).toEqual([]);
    expect(read(path.join(b.sessions, '-synthetic-project-sub', 'child-2.jsonl'))).toContain('{"c":2}');
    expect(fs.existsSync(path.join(b.sessions, '-synthetic-project-sub', 'child-2.shells.json'))).toBe(true);
    const ledger = JSON.parse(read(path.join(b.sessions, PROJECT, 'parent-1.delegations.json'))) as { delegations: Array<{ reportPath: string }> };
    expect(ledger.delegations[0].reportPath).toBe(path.join(b.sessions, PROJECT, 'specialist-reports', 'child-1.report.md'));
    expect(read(ledger.delegations[0].reportPath)).toBe('report');
    // asked again, nothing changes and nothing is set aside
    const again = await carry(a, b, NATIVE_CHAT, { a: ka, b: kb });
    expect([again.placed, again.aside, again.left]).toEqual([[], [], 0]);
  });

  it('a file of ours is replaced only when the new one begins with all of it; otherwise ours stays and theirs is set aside', async () => {
    const a = home(); const b = home(); claudeChat(a); const aside = tmp('side-aside-');
    const ka = kept(CC_CHAT); const kb = kept(CC_CHAT, aside);
    await carry(a, b, CC_CHAT, { a: ka, b: kb });
    const at = (h: Home, f: string): string => path.join(h.projects, PROJECT, CC_ID, f);
    fs.appendFileSync(at(a, 'subagents/agent-a1.jsonl'), '{"a":2}\n');                 // grown there
    fs.writeFileSync(at(b, 'tool-results/toolu_01.txt'), 'our own, different result');   // changed here
    fs.writeFileSync(at(a, 'tool-results/toolu_01.txt'), 'their newer result');          // and there
    fs.writeFileSync(at(a, 'subagents/agent-a1.meta.json'), '{"agentType":"y"}');       // changed there only
    await carry(a, b, CC_CHAT, { a: ka, b: kb });
    expect(read(at(b, 'subagents/agent-a1.jsonl'))).toBe('{"a":1}\n{"a":2}\n');
    expect(read(at(b, 'subagents/agent-a1.meta.json'))).toBe('{"agentType":"y"}');       // ours was untouched: brought up to date
    expect(read(at(b, 'tool-results/toolu_01.txt'))).toBe('their newer result');         // both changed: the device that ran the chat wins
    // WHY not the first 'long result' here: where the Mesh's copy and the runtime's are one file under two names, writing over it in place replaced both
    expect(all(aside).map((n) => read(path.join(aside, n)))).toEqual(expect.arrayContaining(['our own, different result', '{"agentType":"x"}']));
    // a longer log of ours is never cut back, and a file the other device no longer has stays here
    fs.appendFileSync(at(b, 'subagents/agent-a1.jsonl'), '{"a":3}\n');
    fs.rmSync(at(a, 'tool-results/toolu_01.txt'));
    await carry(a, b, CC_CHAT, { a: ka, b: kb });
    expect(read(at(b, 'subagents/agent-a1.jsonl'))).toBe('{"a":1}\n{"a":2}\n{"a":3}\n');
    expect(fs.existsSync(at(b, 'tool-results/toolu_01.txt'))).toBe(true);
  });

  it('writes through no link, takes no path from the other device, and refuses a "helper" that is not one', async () => {
    const a = home(); const b = home(); claudeChat(a);
    const outside = tmp('side-outside-');
    fs.mkdirSync(path.join(b.projects, PROJECT, CC_ID), { recursive: true });
    fs.symlinkSync(outside, path.join(b.projects, PROJECT, CC_ID, 'subagents'));
    fs.mkdirSync(path.join(b.claude, 'plans'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'target'), path.join(b.claude, 'plans', 'quiet-fox.md'));
    const r = await carry(a, b, CC_CHAT);
    expect(r.left).toBeGreaterThan(0);
    expect(all(outside)).toEqual([]);
    // hand-made bundles: a way out of the folder, a chat file disguised as a helper, and the same as the rest of a file already here
    const file = path.join(tmp('side-bad-'), 'b'); const k = kept(NATIVE_CHAT);
    const bytes = '{"v":1,"sessionId":"x","cwd":"/synthetic/project"}\n';
    const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
    const entry = (key: string, from = 0, whole = bytes): string => `${JSON.stringify({ k: key, from, len: whole.length - from })}\n${whole.slice(from)}${JSON.stringify({ sha: sha(whole) })}\n`;
    put(k.c.mirror, 'helper/plain.jsonl', bytes);
    fs.writeFileSync(file, `YCSIDE1\n${entry('side/../../x')}${entry('own/../x.json')}${entry('helper/new.jsonl')}${entry('helper/parent-1.jsonl')}${entry('helper/plain.jsonl', bytes.length, `${bytes}{}\n`)}`);
    const outcomes: string[] = [];
    await unpackEach(file, async (e) => { outcomes.push(await arrive(k.c, 'native', 'parent-1', e, 'incoming')); });
    expect(outcomes).toEqual(['failed', 'failed', 'failed', 'failed', 'failed']);
    expect(all(k.c.mirror).map((f) => f.split(path.sep).join('/'))).toEqual(['helper/plain.jsonl']);
  });
});

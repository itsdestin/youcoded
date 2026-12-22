// Placing what arrived into the real folders: never over a file unless the new one begins with all of it, never a link, never a path from the other device.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { listSide } from '../../src/main/mesh/side-files/list';
import { packBundle } from '../../src/main/mesh/side-files/bundle';
import { applyBundle, type Placing, type Where } from '../../src/main/mesh/side-files/apply';
import { Lineage } from '../../src/main/mesh/side-files/lineage';
import { CC_CHAT, CC_ID, NATIVE_CHAT, PROJECT, claudeChat, home, nativeChat, put, type Home } from './side-kit';
import { tmp } from './helpers';

/** A device that has settled nothing before, and did not run the chat last. */
const placing = (chat: string, aside = tmp('side-aside-')): Placing => ({ chat, aside, lineage: new Lineage(tmp('side-lineage-')), theirsWins: false, oursWins: false, running: () => false });

/** Pack everything of a chat on `from` and place it on `to`. */
async function carry(from: Home, to: Home, chat: string, o: { where?: Partial<Where>; aside?: string } = {}) {
  const list = await listSide({ chat, roots: from.roots, file: null });
  const file = path.join(tmp('side-bundle-'), 'b');
  await packBundle(list, [...list.keys()].map((key) => ({ key, have: 0, sha: '' })), file, new AbortController().signal);
  const native = chat.startsWith('native:');
  const where: Where = { runtime: native ? 'native' : 'claude-code', id: native ? 'parent-1' : CC_ID, root: native ? to.sessions : to.projects, folder: PROJECT, ...o.where };
  return applyBundle(file, where, placing(chat, o.aside));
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
    expect((await carry(a, b, NATIVE_CHAT)).failed).toEqual([]);
    expect(read(path.join(b.sessions, '-synthetic-project-sub', 'child-2.jsonl'))).toContain('{"c":2}');
    expect(fs.existsSync(path.join(b.sessions, '-synthetic-project-sub', 'child-2.shells.json'))).toBe(true);
    const ledger = JSON.parse(read(path.join(b.sessions, PROJECT, 'parent-1.delegations.json'))) as { delegations: Array<{ reportPath: string }> };
    expect(ledger.delegations[0].reportPath).toBe(path.join(b.sessions, PROJECT, 'specialist-reports', 'child-1.report.md'));
    expect(read(ledger.delegations[0].reportPath)).toBe('report');
    // asked again, nothing changes and nothing is set aside
    const again = await carry(a, b, NATIVE_CHAT);
    expect([again.placed, again.aside]).toEqual([[], []]);
  });

  it('a file of ours is replaced only when the new one begins with all of it; otherwise ours stays and theirs is set aside', async () => {
    const a = home(); const b = home(); claudeChat(a); const aside = tmp('side-aside-');
    await carry(a, b, CC_CHAT);
    const at = (h: Home, f: string): string => path.join(h.projects, PROJECT, CC_ID, f);
    fs.appendFileSync(at(a, 'subagents/agent-a1.jsonl'), '{"a":2}\n');                 // grown there
    fs.writeFileSync(at(b, 'tool-results/toolu_01.txt'), 'our own, different result');   // longer here
    fs.writeFileSync(at(a, 'subagents/agent-a1.meta.json'), '{"agentType":"y"}');     // changed there
    const r = await carry(a, b, CC_CHAT, { aside });
    expect(read(at(b, 'subagents/agent-a1.jsonl'))).toBe('{"a":1}\n{"a":2}\n');
    expect(read(at(b, 'tool-results/toolu_01.txt'))).toBe('our own, different result');
    expect(read(at(b, 'subagents/agent-a1.meta.json'))).toBe('{"agentType":"x"}');
    expect(r.aside.sort()).toEqual(['side/subagents/agent-a1.meta.json', 'side/tool-results/toolu_01.txt']);
    expect(all(aside).map((n) => read(path.join(aside, n))).sort()).toEqual(['long result', '{"agentType":"y"}']);
    // one that is only the first part of ours is nothing to keep
    fs.appendFileSync(at(b, 'subagents/agent-a1.jsonl'), '{"a":3}\n');
    expect((await carry(a, b, CC_CHAT, { aside })).aside).not.toContain('side/subagents/agent-a1.jsonl');
    // and a file the other device no longer has stays here
    fs.rmSync(at(a, 'tool-results/toolu_01.txt'));
    await carry(a, b, CC_CHAT);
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
    expect(r.failed.filter((k) => k.startsWith('side/subagents/') || k.startsWith('plan/')).length).toBeGreaterThan(0);
    expect(all(outside)).toEqual([]);
    // hand-made bundles: a way out of the folder, and a chat file disguised as a helper
    const file = path.join(tmp('side-bad-'), 'b'); const n = home(); nativeChat(n);
    put(n.sessions, `${PROJECT}/victim.jsonl`, '{"v":1,"sessionId":"victim","cwd":"/synthetic/project"}\n');
    const bytes = '{"v":1,"sessionId":"x","cwd":"/synthetic/project"}\n'; const sha = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex');
    const entry = (k: string): string => `${JSON.stringify({ k, from: 0, len: bytes.length })}\n${bytes}${JSON.stringify({ sha })}\n`;
    fs.writeFileSync(file, `YCSIDE1\n${entry('side/../../x')}${entry('own/../x.json')}${entry('helper/victim.jsonl')}${entry('helper/new.jsonl')}`);
    const before = all(n.dir);
    const bad = await applyBundle(file, { runtime: 'native', id: 'parent-1', root: n.sessions, folder: PROJECT }, placing(NATIVE_CHAT));
    expect(bad.failed.length).toBe(4);
    expect(all(n.dir)).toEqual(before);
  });
});

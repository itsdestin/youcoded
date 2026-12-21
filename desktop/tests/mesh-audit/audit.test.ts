// The Mesh audit and its diff: built on REAL stores (the store's own API), temp folders only. Proves: equal devices give an empty diff; a missing line, an extra chat and a
// differing project file are each reported; the audit prints no content; and it opens nothing for writing (a recursive hash of the data folder, taken while the store is OPEN as in a
// running app, is identical before and after).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateIdentity, setIdFor } from '../../src/main/mesh/crypto/identity';
import { makeGenesisEntry } from '../../src/main/mesh/crypto/roster';
import { RosterStore } from '../../src/main/mesh/roster-store';
import { takeAudit } from '../../src/main/mesh/audit/audit';
import { runAuditCli } from '../../src/main/mesh/audit/cli';
import { diffAudits } from '../../src/main/mesh/audit/diff';
import { CarrierGit } from '../../src/main/mesh/files/git-run';
import { ChatStore } from '../../src/main/mesh/store/store';
import { cc } from '../../src/main/mesh/store/fixtures';
import { tmp } from '../mesh/helpers';

/** Hash of every file name, size and byte under a folder: any write, create, delete or rename changes it. */
function treeHash(dir: string): string {
  const h = createHash('sha256');
  const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) { const f = path.join(d, e.name); h.update(path.relative(dir, f)); if (e.isDirectory()) walk(f); else h.update(fs.readFileSync(f)); } };
  walk(dir);
  return h.digest('hex');
}
// WHY cached: the fixture stamps each line with a fresh id, and two devices must hold the SAME bytes for the same chat
const made = new Map<string, Buffer[]>();
const lines = (tag: string, n: number): Buffer[] => { if (!made.has(tag)) made.set(tag, Array.from({ length: 10 }, (_, i) => cc.user(`${tag} SECRET-WORDS ${i}`, { sessionId: 's' }))); return made.get(tag)!.slice(0, n); };
const V1 = Buffer.from('aa01', 'hex');

async function device(chats: Record<string, number>, keepOpen = false): Promise<{ mesh: string; store: ChatStore | null }> {
  const mesh = path.join(tmp('audit-dev-'), 'mesh');
  const store = await ChatStore.open(path.join(mesh, 'store'));
  let i = 0;
  for (const [chat, n] of Object.entries(chats)) {
    const v = Buffer.from([0xaa, ++i]);
    await store.registerVersion(v, { chatId: chat, runtime: 'claude-code' });
    expect(await store.append(v, 0, 0, lines(chat, n))).toBe('ok');
  }
  if (keepOpen) return { mesh, store };
  await store.close();
  return { mesh, store: null };
}
const audit = (mesh: string, extra: Partial<Parameters<typeof takeAudit>[0]> = {}) => takeAudit({ meshDir: mesh, ...extra });

describe('mesh audit', () => {
  // run 10: the two stores matched, but one device's transcript file for the chat was behind the store (new turns lived in a file the other copy never showed)
  it('a transcript file behind the chat\'s newest version is reported even when the two stores match, and a file that is whole (also one placed under a fresh id) is not', async () => {
    const a = await device({ 'claude-code:c1': 5 }); const b = await device({ 'claude-code:c1': 5 });
    const roots = tmp('audit-roots-'); const proj = path.join(roots, 'proj'); fs.mkdirSync(proj);
    const file = (name: string, n: number): string => { const f = path.join(proj, name); fs.writeFileSync(f, Buffer.concat(lines('claude-code:c1', n))); return f; };   // real message lines: the audit counts messages
    file('c1.jsonl', 3);                                                       // B's own file: 2 lines short of the store
    const x = await audit(a.mesh); const y = await audit(b.mesh, { chatRoots: [roots] });
    const r = diffAudits(x, y);
    expect(r.same).toBe(false);
    expect(r.differences.map((d) => `${d.kind} ${d.id} ${d.detail}`).join('\n')).toMatch(/disk-behind claude-code:c1 on B .* 3 messages .* 5 .*2 missing/);
    // placed under a fresh id and whole: nothing to report (the chat's own older file does not count against it)
    const fresh = file('fresh-id.jsonl', 5);
    fs.mkdirSync(path.join(b.mesh, 'placed'), { recursive: true }); fs.writeFileSync(path.join(b.mesh, 'placed', 'x.json'), JSON.stringify({ chat: 'claude-code:c1', dest: fresh }));
    const z = await audit(b.mesh, { chatRoots: [roots] });
    expect(z.chats[0].disk).toEqual({ files: 2, lines: 5, mainLines: 5, messages: 5, mainMessages: 5 });
    expect(diffAudits(x, z)).toEqual({ same: true, differences: [] });
  });
  // run 14: one trailing bookkeeping line (cost-state, last-prompt) made the audit say a file was a line short and the gap flipped after a restart; no message was ever missing
  it('a transcript file that lacks only a trailing bookkeeping line is not reported, while one that lacks a message still is', async () => {
    const a = await device({ 'claude-code:c1': 5 }); const b = await device({ 'claude-code:c1': 5 });
    const roots = tmp('audit-roots-'); const proj = path.join(roots, 'proj'); fs.mkdirSync(proj);
    const f = path.join(proj, 'c1.jsonl'); const five = Buffer.concat(lines('claude-code:c1', 5));
    fs.writeFileSync(f, Buffer.concat([five, Buffer.from('{"type":"cost-state","x":1}\n')]));   // the file has the 5 messages plus one bookkeeping line the store never saw
    const x = await audit(a.mesh); expect(diffAudits(x, await audit(b.mesh, { chatRoots: [roots] }))).toEqual({ same: true, differences: [] });
    fs.writeFileSync(f, Buffer.concat([Buffer.concat(lines('claude-code:c1', 4)), Buffer.from('{"type":"cost-state","x":1}\n{"type":"cost-state","x":2}\n')]));   // as many lines as the store, but one message short
    expect(diffAudits(x, await audit(b.mesh, { chatRoots: [roots] })).differences.map((d) => d.kind)).toEqual(['disk-behind']);
  });
  // run 19: a late prompt was reported twice on one device. The two stores can agree while one device's file holds a prompt twice, so the audit looks inside each file
  it('a prompt written twice in one device\'s transcript file is reported, while a last-prompt line, a re-typed message and a tool result are not', async () => {
    const a = await device({ 'claude-code:c1': 5 }); const b = await device({ 'claude-code:c1': 5 });
    const roots = tmp('audit-roots-'); const proj = path.join(roots, 'proj'); fs.mkdirSync(proj);
    const f = path.join(proj, 'c1.jsonl'); const five = Buffer.concat(lines('claude-code:c1', 5));
    const user = (uuid: string, parent: string | null, text: unknown): Buffer => Buffer.from(`${JSON.stringify({ type: 'user', uuid, parentUuid: parent, message: { role: 'user', content: text } })}\n`);
    const x = await audit(a.mesh);
    // not duplicates: Claude Code's own last-prompt line repeats the words; the same words typed again later follow a different earlier line; a tool result is not typed
    fs.writeFileSync(f, Buffer.concat([five, user('u1', 'p0', 'LATE-OK?'), Buffer.from('{"type":"last-prompt","lastPrompt":"LATE-OK?"}\n'), user('u2', 'p1', 'LATE-OK?'), user('r1', 'u2', [{ type: 'tool_result', content: 'x' }]), user('r2', 'u2', [{ type: 'tool_result', content: 'x' }])]));
    expect(diffAudits(x, await audit(b.mesh, { chatRoots: [roots] }))).toEqual({ same: true, differences: [] });
    // duplicates: the same words right after the same earlier line (written again under a new id), and the same line id written twice
    fs.writeFileSync(f, Buffer.concat([five, user('u1', 'p0', 'LATE-MSG'), user('u1b', 'p0', 'LATE-MSG'), user('u9', 'u1b', 'again'), user('u9', 'u1b', 'again')]));
    const r = diffAudits(x, await audit(b.mesh, { chatRoots: [roots] }));
    expect(r.differences.map((d) => d.kind)).toContain('repeated-prompt');
    expect(r.differences.map((d) => d.detail).join('\n')).toMatch(/on B .* 2 of the person's prompts more than once/);
  });
  // review of run 14: a message typed while Claude was working is saved as an attachment line; a file without it has lost something the person wrote
  it('a message typed while Claude was working counts: a file that has it is fine, a file that lacks it is reported', async () => {
    const queued = Buffer.from(JSON.stringify({ type: 'attachment', uuid: 'q1', sessionId: 's', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'typed while busy' } }) + '\n');
    made.set('claude-code:q', [...Array.from({ length: 5 }, (_, i) => cc.user(`q SECRET-WORDS ${i}`, { sessionId: 's' })), queued]);
    const a = await device({ 'claude-code:q': 6 }); const b = await device({ 'claude-code:q': 6 });
    const roots = tmp('audit-roots-'); const proj = path.join(roots, 'proj'); fs.mkdirSync(proj);
    const f = path.join(proj, 'q.jsonl'); const all = made.get('claude-code:q')!;
    fs.writeFileSync(f, Buffer.concat(all));
    const x = await audit(a.mesh); expect(diffAudits(x, await audit(b.mesh, { chatRoots: [roots] }))).toEqual({ same: true, differences: [] });
    fs.writeFileSync(f, Buffer.concat([...all.slice(0, 5), Buffer.from('{"type":"cost-state"}\n')]));   // the same number of lines, but the typed message is gone
    expect(diffAudits(x, await audit(b.mesh, { chatRoots: [roots] })).differences.map((d) => d.kind)).toEqual(['disk-behind']);
  });
  // two-computer run 18: a stopped prompt's cut-off reply is kept in the store as an older version with MORE messages and fewer lines than the chat's main line; the file (the main line, whole) was reported as behind it
  it('a file that holds the whole main line is not reported behind an older, shorter-in-lines version that carries a stopped prompt (it is kept, but it is not the chat)', async () => {
    const a = await device({}); const b = await device({}, true);
    const store = b.store!; const main = Buffer.from('bb01', 'hex'); const stopped = Buffer.from('bb02', 'hex');
    await store.registerVersion(main, { chatId: 'claude-code:c1', runtime: 'claude-code' });
    const book = (n: number): Buffer[] => Array.from({ length: n }, (_, i) => Buffer.from(`{"type":"cost-state","x":${i}}\n`));
    expect(await store.append(main, 0, 0, [...lines('claude-code:c1', 5), ...book(4)])).toBe('ok');            // the chat's main line: 5 messages, 9 lines
    await store.registerVersion(stopped, { chatId: 'claude-code:c1', runtime: 'claude-code' });
    expect(await store.append(stopped, 0, 0, lines('claude-code:c1', 6))).toBe('ok');                         // the cut-off turn's version: 6 messages, 6 lines
    await store.close();
    const roots = tmp('audit-roots-'); const proj = path.join(roots, 'proj'); fs.mkdirSync(proj);
    fs.writeFileSync(path.join(proj, 'c1.jsonl'), Buffer.concat([...lines('claude-code:c1', 5), ...book(4)]));   // the app's file: the main line, whole
    const y = await audit(b.mesh, { chatRoots: [roots] });
    expect(y.chats[0].disk).toMatchObject({ messages: 5, mainMessages: 5 });
    expect(diffAudits(await audit(a.mesh), y).differences.map((d) => d.kind)).not.toContain('disk-behind');
  });
  // review round 2: the audit used to call the version with the most lines "main"; the app notes the real one (main-versions.json) and the audit uses it for the file check AND the queued count
  it('with the app\'s note of the chat\'s real main version, a main line that is itself short is still detected, and the queued count comes from that same version', async () => {
    const a = await device({}); const b = await device({}, true);
    const store = b.store!; const longer = Buffer.from('bb01', 'hex'); const real = Buffer.from('bb02', 'hex');
    const book = (n: number): Buffer[] => Array.from({ length: n }, (_, i) => Buffer.from(`{"type":"cost-state","x":${i}}\n`));
    await store.registerVersion(longer, { chatId: 'claude-code:c1', runtime: 'claude-code' });
    expect(await store.append(longer, 0, 0, [...lines('claude-code:c1', 5), ...book(4)])).toBe('ok');       // most lines (9), 5 messages: NOT the chat's main
    await store.registerVersion(real, { chatId: 'claude-code:c1', runtime: 'claude-code' });
    expect(await store.append(real, 0, 0, lines('claude-code:c1', 6))).toBe('ok');                          // the chat's real main: 6 lines, 6 messages
    await store.close();
    fs.writeFileSync(path.join(b.mesh, 'main-versions.json'), JSON.stringify({ format: 1, chats: { 'claude-code:c1': real.toString('hex') } }));
    const roots = tmp('audit-roots-'); const proj = path.join(roots, 'proj'); fs.mkdirSync(proj);
    fs.writeFileSync(path.join(proj, 'c1.jsonl'), Buffer.concat(lines('claude-code:c1', 5)));                  // the app's file holds 5 of the main line's 6 messages
    const y = await audit(b.mesh, { chatRoots: [roots] });
    expect(y.chats[0].disk).toMatchObject({ messages: 5, mainMessages: 6, mainLines: 6 });
    expect(diffAudits(await audit(a.mesh), y).differences.map((d) => d.kind)).toContain('disk-behind');
  });
  it('two devices holding the same chats give an empty diff, and the audit holds no chat text', async () => {
    const a = await device({ 'claude-code:c1': 3, 'claude-code:c2': 2 }); const b = await device({ 'claude-code:c1': 3, 'claude-code:c2': 2 });
    const [x, y] = [await audit(a.mesh), await audit(b.mesh)];
    expect(x.chats.map((c) => c.versions[0].lines)).toEqual([3, 2]);
    expect(diffAudits(x, y)).toEqual({ same: true, differences: [] });
    expect(JSON.stringify(x)).not.toContain('SECRET-WORDS');
  });

  it('reports a missing line, an extra chat and a chat only on one side, in plain words', async () => {
    const a = await device({ 'claude-code:c1': 3, 'claude-code:only-a': 1 }); const b = await device({ 'claude-code:c1': 2, 'claude-code:only-b': 1 });
    const r = diffAudits(await audit(a.mesh), await audit(b.mesh));
    expect(r.same).toBe(false);
    const text = r.differences.map((d) => `${d.kind} ${d.id} ${d.detail}`).join('\n');
    expect(text).toContain('chat-differs claude-code:c1');
    expect(text).toContain('3 lines on A, 2 on B (1 missing on B)');
    expect(r.differences.some((d) => d.kind === 'chat-only-a' && d.id === 'claude-code:only-a')).toBe(true);
    expect(r.differences.some((d) => d.kind === 'chat-only-b' && d.id === 'claude-code:only-b')).toBe(true);
  });

  it('same number of lines but different bytes is a difference, never a match', async () => {
    const a = await device({ 'claude-code:c1': 2 });
    const mesh = path.join(tmp('audit-dev-'), 'mesh'); const s = await ChatStore.open(path.join(mesh, 'store'));
    await s.registerVersion(Buffer.from([0xaa, 1]), { chatId: 'claude-code:c1', runtime: 'claude-code' });
    await s.append(Buffer.from([0xaa, 1]), 0, 0, lines('other', 2)); await s.close();
    const r = diffAudits(await audit(a.mesh), await audit(mesh));
    expect(r.differences.some((d) => d.detail.includes('same 2 lines but different content'))).toBe(true);
  });

  it('opens nothing for writing, and works while the store is open (as in a running app)', async () => {
    const a = await device({ 'claude-code:c1': 3 }, true);
    try {
      const before = treeHash(a.mesh);
      const x = await audit(a.mesh);
      expect(x.chats[0].versions[0].lines).toBe(3);
      expect(treeHash(a.mesh)).toBe(before);
    } finally { await a.store!.close(); }
  });

  it('a folder that never holds still is marked unstable and the diff calls it a difference', async () => {
    const a = await device({ 'claude-code:c1': 3 }, true);
    try {
      const vdir = path.join(a.mesh, 'store', 'versions', V1.toString('hex'));
      void vdir;
      // attempts: 0 means no copy ever passes the before/after check: the same outcome as a folder the app changes on every look
      const x = await audit(a.mesh, { attempts: 0 });
      expect(x.chats.every((c) => c.unstable)).toBe(true);
      expect(diffAudits(x, x).differences.map((d) => d.kind)).toContain('unstable');
    } finally { await a.store!.close(); }
  });

  it('the relay room comes from the public roster and matches the set id', async () => {
    const a = await device({ 'claude-code:c1': 1 });
    const id = generateIdentity();
    const r = new RosterStore(a.mesh); await r.load(); await r.append(makeGenesisEntry(id, 'A', 'linux', 1));
    const x = await audit(a.mesh);
    expect(x.room).toBe(setIdFor(id.signKey).toString('hex'));
  });

  it('projects: ignored files, secrets and over-size files do not count; a differing file does; the history tip is compared', async () => {
    const mk = async (extra: Record<string, string>, secret: string, commit: boolean): Promise<string> => {
      const root = tmp('audit-proj-');
      fs.writeFileSync(path.join(root, 'a.txt'), 'alpha'); fs.mkdirSync(path.join(root, 'node_modules')); fs.writeFileSync(path.join(root, 'node_modules', 'x.js'), secret);
      fs.writeFileSync(path.join(root, 'secrets.yaml'), secret); fs.writeFileSync(path.join(root, 'big.bin'), 'x'.repeat(100));
      for (const [k, v] of Object.entries(extra)) fs.writeFileSync(path.join(root, k), v);
      if (commit) {
        const gd = path.join(root, '.youcoded', 'sync.git'); fs.mkdirSync(gd, { recursive: true });
        const g = new CarrierGit({ gitDir: gd, cwd: root });
        await g.run(['init', '--bare', '-q']);
        await g.run(['-c', 'user.name=t', '-c', 'user.email=t@t', 'symbolic-ref', 'HEAD', 'refs/heads/main']);
        const tree = (await g.run(['mktree'], { input: '' })).out.trim();
        const c = (await g.run(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', tree, '-m', 'x'], { env: { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })).out.trim();
        await g.run(['update-ref', 'refs/heads/main', c]);
      }
      return root;
    };
    const mesh = path.join(tmp('audit-dev-'), 'mesh');
    const one = await mk({}, 'one', true); const two = await mk({}, 'two', false); const three = await mk({ 'a.txt': 'changed' }, 'one', false);
    const run = (root: string) => takeAudit({ meshDir: mesh, projectFolders: { p: root }, maxFileBytes: 50 });
    const [x, y, z] = [await run(one), await run(two), await run(three)];
    expect(x.projects[0]).toMatchObject({ files: 1, left: { secrets: 1, overCap: 1 } });   // node_modules is ignored, secrets.yaml is a secret, big.bin is over the (test) cap
    expect(x.projects[0].tip).toMatch(/^[0-9a-f]{40,64}$/);
    expect(x.projects[0].tree).toBe(y.projects[0].tree);            // different secrets / ignored content, same synced tree
    expect(diffAudits(x, y).differences.map((d) => d.detail).join()).toContain('history tip differs');
    expect(diffAudits(y, z).differences.map((d) => d.detail).join()).toContain('files differ');
    expect(diffAudits(y, y).same).toBe(true);
  });

  it('the commands: audit prints JSON, diff exits 1 on a difference and 0 on none, never overwrites', async () => {
    const a = await device({ 'claude-code:c1': 3 }); const b = await device({ 'claude-code:c1': 2 });
    const dir = tmp('audit-out-'); const lines_: string[] = []; const io = { out: (s: string) => { lines_.push(s); } };
    expect(await runAuditCli(['mesh-audit', '--mesh-dir', a.mesh, '--device-id', 'dev-a', '--out', path.join(dir, 'a.json')], io)).toBe(0);
    expect(await runAuditCli(['mesh-audit', '--mesh-dir', b.mesh, '--out', path.join(dir, 'b.json')], io)).toBe(0);
    expect(await runAuditCli(['mesh-audit', '--mesh-dir', b.mesh, '--out', path.join(dir, 'b.json')], io)).toBe(2);
    expect(await runAuditCli(['mesh-audit', '--mesh-dir', 'relative'], io)).toBe(2);
    expect(await runAuditCli(['mesh-audit-diff', path.join(dir, 'a.json'), path.join(dir, 'b.json')], io)).toBe(1);
    expect(lines_.at(-1)).toContain('claude-code:c1');
    expect(await runAuditCli(['mesh-audit-diff', path.join(dir, 'a.json'), path.join(dir, 'b.json'), '--json'], io)).toBe(1);
    expect(JSON.parse(lines_.at(-1)!).same).toBe(false);
    expect(await runAuditCli(['mesh-audit-diff', path.join(dir, 'a.json'), path.join(dir, 'a.json')], io)).toBe(0);
  });
});

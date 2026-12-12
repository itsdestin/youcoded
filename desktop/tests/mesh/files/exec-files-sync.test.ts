// Continuous sync carries files that execute (assistant settings, editor tasks, hook files) like any other file: no hold, no approval (owner, 2026-12-11:
// "this should literally be the same as enabling the existing sync feature for a project"). A hold used to stop the whole update, and every later update from that device, silently.
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';
const pair = async (): Promise<FilesWorld> => { const w = new FilesWorld(['A', 'B']); await w.all(); return w; };
const settle = async (w: FilesWorld): Promise<void> => { expect(await w.quiesce({ cap: 400 })).not.toBeNull(); };

describe('a file that executes, in continuous sync', () => {
  it('a changed assistant settings file and a hook file arrive, and every later update keeps flowing', async () => {
    const w = await pair();
    w.write('A', 'a.txt', 'a\n'); await settle(w);
    w.write('A', '.claude/settings.json', '{"hooks":{}}\n'); w.write('A', '.husky/pre-commit', 'echo hi\n'); w.write('A', 'doc.txt', 'doc\n'); await settle(w);
    for (const [f, t] of [['.claude/settings.json', '{"hooks":{}}\n'], ['.husky/pre-commit', 'echo hi\n'], ['doc.txt', 'doc\n']]) expect(w.read('B', f), f).toBe(t);
    // later updates, one after another, from the same device
    for (let i = 0; i < 3; i++) { w.write('A', `later${i}.txt`, `l${i}\n`); await settle(w); expect(w.read('B', `later${i}.txt`)).toBe(`l${i}\n`); }
    w.write('A', '.claude/settings.json', '{"hooks":{"x":1}}\n'); await settle(w);
    expect(w.read('B', '.claude/settings.json')).toBe('{"hooks":{"x":1}}\n');
    w.write('B', 'fromB.txt', 'b\n'); await settle(w); expect(w.read('A', 'fromB.txt')).toBe('b\n');
    expect((await w.devs.get('B')!.project.status()).attention.map((a) => a.reason)).toEqual([]);
    expect(w.events('B').filter((e) => (e.type as string) === 'held')).toEqual([]);
  }, 300_000);
  it('an older state file with the removed hold\'s keys loads without them, and they are not written back', async () => {
    const w = await pair(); w.write('A', 'a.txt', 'a\n'); await settle(w);
    const f = path.join(w.devs.get('B')!.root, '.youcoded', 'mesh-files', 'state.json');
    const st = JSON.parse(fs.readFileSync(f, 'utf8')); st.held = { abc: { sender: 'x', paths: ['.claude/settings.json'] } }; st.approved = ['abc'];
    fs.writeFileSync(f, JSON.stringify(st));
    await w.device('B');                                                              // the app starts again on the old file
    w.write('A', 'b.txt', 'b\n'); await settle(w);
    expect(w.read('B', 'b.txt')).toBe('b\n');
    const after = JSON.parse(fs.readFileSync(f, 'utf8')); expect(after.held).toBeUndefined(); expect(after.approved).toBeUndefined();
  }, 300_000);
});

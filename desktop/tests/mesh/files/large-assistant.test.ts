// What an assistant is told about project files that are not here, and how it asks for one.
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
const ui = vi.hoisted(() => ({ current: null as null | { missingAt: (f: string) => Promise<unknown>; projectFile: (...a: unknown[]) => Promise<{ ok: boolean }> } }));
vi.mock('../../../src/main/mesh/active', async (orig) => ({ ...(await orig<typeof import('../../../src/main/mesh/active')>()), activeMeshUi: () => ui.current }));

import { ProjectFilesTool } from '../../../src/main/harness/tools/project-files';
import { deviceTools } from '../../../src/main/harness/tools';
import { GET_FILE, startNote, within } from '../../../src/main/mesh/files/missing-words';
import { FilesWorld } from './world';
import { tmp } from '../helpers';

const row = (p: string) => ({ path: p, size: 2_500_000_000, state: 'not-here' as const, done: 0, hasOld: false });

describe('words for an assistant', () => {
  it('the note says they were not deleted, how to ask, and lists at most ten', () => {
    const note = startNote(Array.from({ length: 12 }, (_, i) => row(`v/"${i}"\n.mp4`)));
    expect(note).toContain('12 file(s)'); expect(note).toContain('do not recreate'); expect(note).toContain(GET_FILE); expect(note).toContain('2.5 GB'); expect(note).toContain('and 2 more');
    expect(note).not.toMatch(/["\n]/);
  });
  it('paths inside and outside a project', () => {
    expect(within('/a/b', '/a/b/c/d')).toBe('c/d'); expect(within('/a/b', '/a/bc')).toBeNull(); expect(within('/a/b', '/a/b')).toBeNull();
  });
});

describe('the built-in assistant', () => {
  it('has the tool only while devices are synced', () => {
    ui.current = null; expect(deviceTools().map((t) => t.name)).not.toContain('ProjectFiles');
    ui.current = { missingAt: async () => null, projectFile: async () => ({ ok: true }) };
    expect(deviceTools().map((t) => t.name)).toContain('ProjectFiles');
  });
  it('lists, fetches and waits', async () => {
    let asked = 0; let arrives = true;
    const dir = tmp('fetch-tool-');
    ui.current = { missingAt: async () => ({ folder: dir, rel: null, rows: asked ? [] : [row('v.mp4')] }), projectFile: async () => { asked++; if (arrives) { fs.writeFileSync(path.join(dir, 'v.mp4'), ''); fs.truncateSync(path.join(dir, 'v.mp4'), row('v.mp4').size); } return { ok: true }; } };
    const ctx = { cwd: dir } as never;
    expect((await ProjectFilesTool.execute({}, ctx)).text).toContain('v.mp4 (2.5 GB, not downloaded)');
    expect((await ProjectFilesTool.execute({ get: 'nope' }, ctx)).isError).toBe(true);
    expect((await ProjectFilesTool.execute({ get: 'v.mp4' }, ctx)).text).toContain('now on this device');
    // its row also goes when no device has it any more: that is not an arrival
    asked = 0; arrives = false; fs.rmSync(path.join(dir, 'v.mp4'));
    expect((await ProjectFilesTool.execute({ get: 'v.mp4' }, ctx)).text).toContain('no other device can send it');
  }, 20_000);
  it('a read of a missing large file says it exists and can be fetched', async () => {
    const { ReadTool } = await import('../../../src/main/harness/tools/read');
    const dir = tmp('read-missing-');
    ui.current = { missingAt: async (f) => ({ folder: dir, rel: within(dir, f), rows: [row('v.csv')] }), projectFile: async () => ({ ok: true }) };
    const r = await ReadTool.execute({ file_path: path.join(dir, 'v.csv') }, { cwd: dir } as never);
    expect(r.isError).toBe(true); expect(r.text).toContain('not on this device yet'); expect(r.text).toContain('ProjectFiles');
  });
});

describe('an assistant with no tool', () => {
  it('writes the path into the ask file, and the file is fetched', async () => {
    const w = new FilesWorld(['A', 'B'], { autoLarge: false, extra: { largeFileBytes: 4000 } }); await w.all(); w.write('A', 'seed.txt', 's\n'); await w.quiesce();
    const v = randomBytes(1_000_000); fs.writeFileSync(path.join(w.devs.get('A')!.root, 'v.mp4'), v);
    for (let i = 0; i < 3; i++) await w.quiesce();
    const t = w.devs.get('B')!.transport.large; (t as unknown as { o: { asksMs: number } }).o.asksMs = 20;
    await t.refresh('p1');
    const root = w.devs.get('B')!.root; fs.writeFileSync(path.join(root, ...GET_FILE.split('/')), './v.mp4\nnot-a-file\n');
    const here = (): boolean => { try { return fs.readFileSync(path.join(root, 'v.mp4')).equals(v); } catch { return false; } };
    for (let i = 0; i < 600 && !here(); i++) { await w.step(); await w.deliver(); await new Promise((r) => setTimeout(r, 20)); }
    expect(here()).toBe(true);
    expect(fs.existsSync(path.join(root, ...GET_FILE.split('/')))).toBe(false);
  }, 600_000);
});

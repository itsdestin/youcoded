// A damaged hidden history is repaired by the round that trips over it (files.md bug 1: repair() existed but nothing called it). Real git, in-process devices.
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
const reported: string[] = [];
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: (r: { what: string; cause?: unknown }) => { reported.push(r.cause instanceof Error ? r.cause.message : r.what); } }));
import { FilesWorld } from './world';

const hist = (w: FilesWorld, n: string): string => path.join(w.devs.get(n)!.root, '.youcoded', 'sync.git');
const emptyObject = (w: FilesWorld, rev: string): void => {
  const sha = w.git('B', ['rev-parse', rev]); const p = path.join(hist(w, 'B'), 'objects', sha.slice(0, 2), sha.slice(2));
  fs.chmodSync(p, 0o600); fs.writeFileSync(p, '');   // what a power cut leaves: the name with no content
};
const DAMAGE: Record<string, (w: FilesWorld) => void> = {
  'an empty branch file': (w) => fs.writeFileSync(path.join(hist(w, 'B'), 'refs', 'heads', 'main'), ''),
  'an empty HEAD': (w) => fs.writeFileSync(path.join(hist(w, 'B'), 'HEAD'), ''),
  'every saved object gone': (w) => { fs.rmSync(path.join(hist(w, 'B'), 'objects'), { recursive: true, force: true }); fs.mkdirSync(path.join(hist(w, 'B'), 'objects')); },
  'a garbled index': (w) => fs.writeFileSync(path.join(hist(w, 'B'), 'index'), 'garbage'),
  'an empty commit': (w) => emptyObject(w, 'HEAD'),
  'an empty file list': (w) => emptyObject(w, 'HEAD^{tree}'),
};

async function seeded(): Promise<FilesWorld> {
  const w = new FilesWorld(['A', 'B']); await w.all();
  w.write('A', 'from-a.txt', 'a\n'); expect(await w.quiesce()).not.toBeNull();
  w.write('B', 'from-b.txt', 'b\n'); expect(await w.quiesce()).not.toBeNull();   // B's own save: its newest objects are loose files
  return w;
}
/** Every file a person had is still there with its text, and the two devices agree again. */
async function healed(w: FilesWorld): Promise<void> {
  expect(await w.quiesce({ cap: 200 })).not.toBeNull();
  for (const n of ['A', 'B']) {
    expect(w.read(n, 'from-a.txt')).toBe('a\n'); expect(w.read(n, 'from-b.txt')).toBe('b\n'); expect(w.read(n, 'unsaved.txt')).toBe('not yet saved\n'); expect(w.read(n, 'later.txt')).toBe('x\n');
  }
  expect(w.events('A').filter((e) => e.type === 'diverged')).toEqual([]); expect(w.events('B').filter((e) => e.type === 'diverged')).toEqual([]);
}

describe('a damaged history is repaired by the next round', () => {
  for (const [name, damage] of Object.entries(DAMAGE)) {
    it(`${name}: while running`, async () => {
      const w = await seeded(); damage(w);
      w.write('B', 'unsaved.txt', 'not yet saved\n');
      await w.devs.get('B')!.project.pump();
      w.write('A', 'later.txt', 'x\n'); await healed(w);
    }, 120_000);
    it(`${name}: found when the app starts`, async () => {
      const w = await seeded(); damage(w);
      w.write('B', 'unsaved.txt', 'not yet saved\n');
      await w.device('B');
      w.write('A', 'later.txt', 'x\n'); await healed(w);
    }, 120_000);
  }

  it('a failure that is not damage replaces nothing', async () => {
    const w = await seeded(); const B = w.devs.get('B')!;
    fs.writeFileSync(path.join(hist(w, 'B'), 'index.lock'), '');          // another program holds the history
    w.write('B', 'unsaved.txt', 'not yet saved\n');
    await B.project.pump().catch(() => undefined);
    fs.appendFileSync(path.join(hist(w, 'B'), 'config'), '[core]\n\thooksPath = /tmp/x\n');   // a history this app no longer trusts
    await expect(B.project.pump()).rejects.toThrow();
    expect(fs.readdirSync(path.dirname(hist(w, 'B'))).filter((f) => f.includes('.broken-'))).toEqual([]);
  }, 120_000);
});

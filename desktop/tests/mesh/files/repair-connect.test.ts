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
const NOTHING_LEFT = 'every saved object gone';
const DAMAGE: Record<string, (w: FilesWorld) => void> = {
  'an empty branch file': (w) => fs.writeFileSync(path.join(hist(w, 'B'), 'refs', 'heads', 'main'), ''),
  'an empty HEAD': (w) => fs.writeFileSync(path.join(hist(w, 'B'), 'HEAD'), ''),
  [NOTHING_LEFT]: (w) => { fs.rmSync(path.join(hist(w, 'B'), 'objects'), { recursive: true, force: true }); fs.mkdirSync(path.join(hist(w, 'B'), 'objects')); },
  'a garbled index': (w) => fs.writeFileSync(path.join(hist(w, 'B'), 'index'), 'garbage'),
  'an empty commit': (w) => emptyObject(w, 'HEAD'),
  'an empty file list': (w) => emptyObject(w, 'HEAD^{tree}'),
};

async function seeded(): Promise<FilesWorld> {
  const w = new FilesWorld(['A', 'B']); await w.all();
  w.write('A', 'from-a.txt', 'a\n'); w.write('A', 'gone.txt', 'to be deleted\n'); expect(await w.quiesce()).not.toBeNull();
  fs.rmSync(path.join(w.devs.get('A')!.root, 'gone.txt')); expect(await w.quiesce()).not.toBeNull();
  w.write('B', 'from-b.txt', 'b\n'); expect(await w.quiesce()).not.toBeNull();   // B's own save: its newest objects are loose files
  return w;
}
/** A change to a file that exists and a new one, both made after the damage and before anything saved them. */
const editB = (w: FilesWorld): void => { w.write('B', 'from-a.txt', 'a, changed on B\n'); w.write('B', 'unsaved.txt', 'not yet saved\n'); };
/** The folders hold exactly what the person had: the change and the new file arrived, the deleted file stayed deleted, nothing is kept twice. */
async function healed(w: FilesWorld, damage: string): Promise<void> {
  expect(await w.quiesce({ cap: 200 })).not.toBeNull();
  for (const n of ['A', 'B']) {
    if (damage !== NOTHING_LEFT) {
      expect(w.files(n)).toEqual(['from-a.txt', 'from-b.txt', 'later.txt', 'unsaved.txt']);
      expect(w.read(n, 'from-a.txt')).toBe('a, changed on B\n');
    } else {
      // no older place to go back to: the history is replaced and joined again, and a changed file is kept in both its versions
      expect(w.files(n)).not.toContain('gone.txt');
      expect(w.files(n).map((f) => w.read(n, f))).toEqual(expect.arrayContaining(['a, changed on B\n', 'a\n', 'not yet saved\n', 'x\n']));
    }
    expect(w.read(n, 'from-b.txt')).toBe('b\n');
  }
  expect(w.events('A').filter((e) => e.type === 'diverged')).toEqual([]); expect(w.events('B').filter((e) => e.type === 'diverged')).toEqual([]);
}

describe('a damaged history is repaired by the next round', () => {
  for (const [name, damage] of Object.entries(DAMAGE)) {
    it(`${name}: while running`, async () => {
      const w = await seeded(); damage(w);
      editB(w);
      await w.devs.get('B')!.project.pump();
      w.write('A', 'later.txt', 'x\n'); await healed(w, name);
    }, 120_000);
    it(`${name}: found when the app starts`, async () => {
      const w = await seeded(); damage(w);
      editB(w);
      await w.device('B');
      w.write('A', 'later.txt', 'x\n'); await healed(w, name);
    }, 120_000);
  }

  it('a lock left in the hidden store by a crash is cleared once it is old, and syncing goes on', async () => {
    const w = await seeded();
    const locks = ['index.lock', 'HEAD.lock', path.join('refs', 'heads', 'main.lock')].map((n) => path.join(hist(w, 'B'), n));
    const past = new Date(Date.now() - 3600_000);
    for (const l of locks) { fs.writeFileSync(l, ''); fs.utimesSync(l, past, past); }
    await w.device('B'); editB(w);
    w.write('A', 'later.txt', 'x\n'); await healed(w, 'locks');
    expect(locks.filter((l) => fs.existsSync(l))).toEqual([]);
  }, 120_000);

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

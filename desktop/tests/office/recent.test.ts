import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfficeFile } from '../../src/shared/office-types';

// WHY wrapped, not replaced: the real casWrite still writes, and the test can see that Recent's
// file went through it (the app's one guarded writer for shared JSON files).
vi.mock('../../src/main/artifacts/cas-write', async (orig) => {
  const real = await orig<typeof import('../../src/main/artifacts/cas-write')>();
  return { ...real, casWrite: vi.fn(real.casWrite) };
});

import { casWrite } from '../../src/main/artifacts/cas-write';
import * as recent from '../../src/main/office/recent';

let dir: string;
let userData: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'office-recent-test-'));
  userData = path.join(dir, 'userData');
  vi.mocked(casWrite).mockClear();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

/** A real file on disk (Recent drops entries whose file is gone), described as Office lists it. */
async function aFile(name: string, at = '2026-09-28T10:00:00.000Z'): Promise<OfficeFile> {
  const p = path.join(dir, name);
  await writeFile(p, 'x');
  return { path: p, name, kind: 'document', folder: path.basename(dir), at };
}

describe('Recent (files opened in Office)', () => {
  it('lists nothing before any file was opened', async () => {
    await expect(recent.list(userData)).resolves.toEqual([]);
  });

  it('lists the most recently opened file first', async () => {
    const a = await aFile('a.docx', '2026-09-28T10:00:00.000Z');
    const b = await aFile('b.docx', '2026-09-28T11:00:00.000Z');
    await recent.add(userData, a);
    await recent.add(userData, b);
    expect((await recent.list(userData)).map((f) => f.name)).toEqual(['b.docx', 'a.docx']);
  });

  it('keeps one entry per file: opening it again moves it to the top with the new time', async () => {
    const a = await aFile('a.docx');
    const b = await aFile('b.docx');
    await recent.add(userData, a);
    await recent.add(userData, b);
    await recent.add(userData, { ...a, at: '2026-09-28T12:00:00.000Z' });
    const list = await recent.list(userData);
    expect(list.map((f) => f.name)).toEqual(['a.docx', 'b.docx']);
    expect(list[0].at).toBe('2026-09-28T12:00:00.000Z');
  });

  it('keeps only the 12 most recent files', async () => {
    for (let i = 1; i <= 14; i++) await recent.add(userData, await aFile(`f${i}.docx`));
    const list = await recent.list(userData);
    expect(list).toHaveLength(12);
    expect(list[0].name).toBe('f14.docx');
    expect(list[11].name).toBe('f3.docx');
  });

  it('leaves out a file that has since been deleted', async () => {
    const a = await aFile('a.docx');
    const b = await aFile('b.docx');
    await recent.add(userData, a);
    await recent.add(userData, b);
    await unlink(a.path);
    expect((await recent.list(userData)).map((f) => f.name)).toEqual(['b.docx']);
  });

  it('drops a deleted file from its file at the next add, not only from the list', async () => {
    const a = await aFile('a.docx');
    await recent.add(userData, a);
    await unlink(a.path);
    await recent.add(userData, await aFile('b.docx'));
    const saved = JSON.parse(await readFile(path.join(userData, 'office-recent.json'), 'utf8'));
    expect(saved.files.map((f: OfficeFile) => f.name)).toEqual(['b.docx']);
  });

  // An unplugged drive looks like a deleted file, except that its folder is gone too.
  it('hides, but does not forget, a file whose folder cannot be reached', async () => {
    const drive = path.join(dir, 'usb');
    await mkdir(drive);
    const p = path.join(drive, 'trip.docx');
    await writeFile(p, 'x');
    await recent.add(userData, { path: p, name: 'trip.docx', kind: 'document', folder: 'usb', at: '2026-09-28T10:00:00.000Z' });
    await rename(drive, `${drive}-unplugged`);
    await recent.add(userData, await aFile('b.docx'));
    expect((await recent.list(userData)).map((f) => f.name)).toEqual(['b.docx']);
    await rename(`${drive}-unplugged`, drive);
    expect((await recent.list(userData)).map((f) => f.name)).toEqual(['b.docx', 'trip.docx']);
  });

  it('does not let files on an unplugged drive take the places of the ones it can show', async () => {
    const drive = path.join(dir, 'drive');
    await mkdir(drive);
    for (let i = 1; i <= 3; i++) {
      const p = path.join(drive, `away${i}.docx`);
      await writeFile(p, 'x');
      await recent.add(userData, { path: p, name: `away${i}.docx`, kind: 'document', folder: 'drive', at: '2026-09-28T10:00:00.000Z' });
    }
    await rename(drive, `${drive}-unplugged`);
    for (let i = 1; i <= 13; i++) await recent.add(userData, await aFile(`f${i}.docx`));
    const shown = (await recent.list(userData)).map((f) => f.name);
    expect(shown).toHaveLength(12);
    expect(shown[11]).toBe('f2.docx');
    // Plugged back in: its files are still remembered, and the list still shows twelve.
    await rename(`${drive}-unplugged`, drive);
    expect(await recent.list(userData)).toHaveLength(12);
    expect(await readFile(path.join(userData, 'office-recent.json'), 'utf8')).toContain('away1.docx');
  });

  it('lists a file whose drive does not answer in time, without waiting for it', async () => {
    const a = await aFile('a.docx');
    const slow = await aFile('slow.docx');
    await recent.add(userData, a);
    await recent.add(userData, slow);
    vi.useFakeTimers();
    try {
      // The Recent file itself is read from disk first (real I/O): wait until both stats are asked
      // — a plain promise, since vi.waitFor would move the fake clock itself.
      let asked = 0;
      let bothAsked!: () => void;
      const asking = new Promise<void>((r) => (bothAsked = r));
      const stat = (p: string) => {
        if (++asked === 2) bothAsked();
        return p === slow.path ? new Promise<never>(() => {}) : Promise.resolve({ isFile: () => true });
      };
      let answer: string[] | null = null;
      void recent.list(userData, { stat, statTimeoutMs: 300 }).then((l) => { answer = l.map((f) => f.name); });
      await asking;
      await vi.advanceTimersByTimeAsync(299);
      expect(answer).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(answer).toEqual(['slow.docx', 'a.docx']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes its file through the guarded compare-and-swap writer, with an updatedAt token', async () => {
    await recent.add(userData, await aFile('a.docx'));
    await recent.add(userData, await aFile('b.docx'));
    expect(casWrite).toHaveBeenCalledTimes(2);
    const target = path.join(userData, 'office-recent.json');
    // The first write creates the file (expects nothing there); the second expects the first's token.
    expect(vi.mocked(casWrite).mock.calls[0][0]).toBe(target);
    expect(vi.mocked(casWrite).mock.calls[0][1]).toBeNull();
    const first = JSON.parse(vi.mocked(casWrite).mock.calls[0][2]);
    expect(vi.mocked(casWrite).mock.calls[1][1]).toBe(first.updatedAt);
    const saved = JSON.parse(await readFile(target, 'utf8'));
    expect(typeof saved.updatedAt).toBe('string');
    expect(saved.files.map((f: OfficeFile) => f.name)).toEqual(['b.docx', 'a.docx']);
  });

  it('keeps every file when several are opened at once', async () => {
    const files = await Promise.all(['a', 'b', 'c', 'd'].map((n) => aFile(`${n}.docx`)));
    await Promise.all(files.map((f) => recent.add(userData, f)));
    expect((await recent.list(userData)).map((f) => f.name).sort()).toEqual(['a.docx', 'b.docx', 'c.docx', 'd.docx']);
  });

  it('starts over from an unreadable Recent file instead of failing', async () => {
    await rm(userData, { recursive: true, force: true });
    await import('node:fs/promises').then((fs) => fs.mkdir(userData, { recursive: true }));
    await writeFile(path.join(userData, 'office-recent.json'), '{not json');
    await expect(recent.list(userData)).resolves.toEqual([]);
    await recent.add(userData, await aFile('a.docx'));
    expect((await recent.list(userData)).map((f) => f.name)).toEqual(['a.docx']);
  });

  it('ignores entries in the file that are not well-formed', async () => {
    const good = await aFile('a.docx');
    await import('node:fs/promises').then((fs) => fs.mkdir(userData, { recursive: true }));
    await writeFile(path.join(userData, 'office-recent.json'), JSON.stringify({
      updatedAt: 't', files: [good, { path: 'relative.docx', name: 'x', kind: 'document', folder: 'x', at: 't' }, { path: good.path.replace('a.docx', 'b.docx'), kind: 'nope' }, 42],
    }));
    expect((await recent.list(userData)).map((f) => f.name)).toEqual(['a.docx']);
  });
});

describe('Recent: forget and rename in place', () => {
  it('forget drops only the matching entry (by any of the given paths)', async () => {
    const a = await aFile('a.docx'); const b = await aFile('b.docx');
    await recent.add(userData, a); await recent.add(userData, b);
    await recent.forget(userData, ['/not/stored.docx', a.path]);
    expect((await recent.list(userData)).map((f) => f.name)).toEqual(['b.docx']);
  });
  it('replaceEntry keeps the position and opened-time, and does not add a file that was not listed', async () => {
    const a = await aFile('a.docx', '2026-09-01T00:00:00.000Z'); const b = await aFile('b.docx');
    await recent.add(userData, a); await recent.add(userData, b);
    const renamed = { ...a, path: path.join(dir, 'z.docx'), name: 'z.docx' };
    await writeFile(renamed.path, 'x');
    await recent.replaceEntry(userData, [a.path], renamed);
    const list = await recent.list(userData);
    expect(list.map((f) => f.name)).toEqual(['b.docx', 'z.docx']);
    expect(list[1].at).toBe('2026-09-01T00:00:00.000Z');
    await recent.replaceEntry(userData, ['/nowhere.docx'], { ...a, path: path.join(dir, 'q.docx'), name: 'q.docx' });
    expect((await recent.list(userData)).map((f) => f.name)).toEqual(['b.docx', 'z.docx']);
  });
});

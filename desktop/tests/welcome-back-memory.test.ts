// What the app remembers between launches so the "Welcome back" screen can offer the chats that were open when it died.
// Everything runs through the real store against an in-memory fake disk, so the exact write sequence can be checked.
import { describe, it, expect, vi } from 'vitest';
import { promises as realFs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { takeSetAsideFile } from '../src/main/store-file';
import { createWelcomeBackStore, type WelcomeBackFs } from '../src/main/welcome-back-store';

const FILE = '/fake/userData/welcome-back.json';
// WHY per-process: the store writes `${file}.${pid}.tmp` (two writers must never share a temp name).
const TMP = `${FILE}.${process.pid}.tmp`;
const entry = (conversationId: string, provider = 'claude') => ({ conversationId, provider });
const file = (open: Record<string, unknown> = {}, offer: unknown[] = []) => JSON.stringify({ version: 1, open, offer });

/** A fake disk: logs every call, can hold writes back, and can fail the first temp write. */
function fakeDisk(initial?: string) {
  let content: string | null = initial ?? null;
  const calls: string[] = [];
  let gate: Promise<void> | null = null;
  let failFirstWrite = false;
  const fs: WelcomeBackFs = {
    async readFile(path) {
      calls.push(`read:${path}`);
      if (content === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return content;
    },
    async writeFile(path, data) {
      calls.push(`write:${path}`);
      if (gate) await gate;
      if (failFirstWrite) { failFirstWrite = false; throw new Error('disk full'); }
      if (path === TMP) content = data; // the temp file holds the pending content until the rename
    },
    async rename(from, to) {
      calls.push(`rename:${from}->${to}`);
      if (from !== TMP || to !== FILE) throw new Error('unexpected rename');
    },
  };
  return {
    fs, calls,
    writes: () => calls.filter((c) => c.startsWith('write:')).length,
    saved: () => (content ? JSON.parse(content) : null),
    raw: () => content ?? undefined,
    hold() { let release!: () => void; gate = new Promise((r) => { release = r; }); return release; },
    failNextWrite() { failFirstWrite = true; },
  };
}
async function openStore(initial?: string) {
  const disk = fakeDisk(initial);
  const store = createWelcomeBackStore(FILE, disk.fs);
  await store.ready;
  return { disk, store };
}
const sorted = (ids: string[]) => [...ids].sort();

describe('reading what the last run left', () => {
  it.each([
    ['no file yet', undefined],
    ['a corrupt file', '{not json'],
    ['valid JSON of the wrong shape', JSON.stringify({ version: 1, open: 'nope', offer: 42 })],
  ])('starts with nothing offered from %s, without throwing', async (_name, initial) => {
    expect((await openStore(initial)).store.offerIds()).toEqual([]);
  });

  it('drops a malformed row but keeps the rest, and an old file reads back with Skip permissions off', async () => {
    const { store } = await openStore(file({}, [entry('good-1'), entry('bad', 'not-a-provider'), { notEvenAnEntry: true }]));
    expect(store.offerEntries()).toEqual([{ id: 'good-1', skipPermissions: false }]);
  });
});

describe('a run that dies: what the next launch offers', () => {
  it('keeps an Antigravity chat on the list to offer, as it keeps Claude Code and built-in ones', async () => {
    const { store } = await openStore(file({ d1: entry('agy-1', 'antigravity') }, [entry('agy-2', 'antigravity')]));
    expect(store.offerIds()).toEqual(['agy-2']);
  });

  it('the newest entry for a conversation decides Skip permissions', async () => {
    const skip = { ...entry('conv-1'), skipPermissions: true };
    for (const seeded of [file({ d2: entry('conv-1') }, [skip]), file({ d1: skip, d2: entry('conv-1') })]) {
      const { store } = await openStore(seeded);
      await store.startup();
      expect(store.offerEntries()).toEqual([{ id: 'conv-1', skipPermissions: false }]);
    }
  });

  it('opened chats are offered next launch (keeping their Skip permissions and their latest id), and the strip starts empty', async () => {
    const { store, disk } = await openStore();
    store.track('d1', 'conv-1', 'claude', true);
    store.track('d2', 'conv-2', 'claude');
    store.remap('d1', 'conv-1b'); // /clear or /resume swapped the conversation behind the tab
    store.track('d3', 'conv-3', 'claude');
    store.untrack('d3'); // closed on purpose with the X: not offered
    await store.flush();
    expect(Object.keys(disk.saved().open).sort()).toEqual(['d1', 'd2']);

    // A fresh store reads the file the dead run left, as the next launch does.
    const next = createWelcomeBackStore(FILE, fakeDisk(disk.raw()).fs);
    await next.startup();
    expect(next.offerEntries().sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'conv-1b', skipPermissions: true }, { id: 'conv-2', skipPermissions: false },
    ]);
  });

  it('startup merges the strip into what is already offered without duplicates, saves before it resolves, and survives a second crash before the screen is answered', async () => {
    const seeded = file(
      { d1: entry('conv-1'), d2: entry('conv-2', 'native') },
      [entry('conv-2', 'native'), entry('conv-3')],
    );
    const { store, disk } = await openStore(seeded);
    await store.startup();
    expect(sorted(store.offerIds())).toEqual(['conv-1', 'conv-2', 'conv-3']);
    expect(disk.saved().open).toEqual({}); // no separate flush(): startup itself made it durable

    // startup() must not resolve while its save is still held back.
    const release = disk.hold();
    let resolved = false;
    const again = store.startup().then(() => { resolved = true; });
    // settle: let every promise that is not waiting on the disk run.
    await new Promise((r) => setTimeout(r, 10));
    expect(resolved).toBe(false);
    release();
    await again;

    // Second launch opens a chat, then dies too, before anyone answered the screen.
    store.track('d9', 'conv-9', 'claude');
    await store.startup();
    expect(sorted(store.offerIds())).toEqual(['conv-1', 'conv-2', 'conv-3', 'conv-9']);
    expect(disk.saved().open).toEqual({});
  });

  it('answering the screen forgets only the ids it showed, and forgetting what is not offered writes nothing', async () => {
    const { store, disk } = await openStore(file({}, [entry('conv-1'), entry('conv-2')]));
    for (const ids of [['nothing-here'], []]) { store.forget(ids); await store.flush(); }
    expect(disk.writes()).toBe(0);
    store.forget(['conv-1']);
    await store.flush();
    expect(store.offerIds()).toEqual(['conv-2']);
    expect(disk.saved().offer).toEqual([entry('conv-2')]);
  });

  it('changes that touch nothing never write: remap or untrack of an unknown chat, a remap to the same id', async () => {
    const { store, disk } = await openStore();
    store.track('d1', 'conv-1', 'claude');
    await store.flush();
    const before = disk.writes();
    store.remap('never-tracked', 'conv-9');
    store.untrack('never-tracked');
    store.remap('d1', 'conv-1');
    await store.flush();
    expect(disk.writes()).toBe(before);
    expect(disk.saved().open).toEqual({ d1: entry('conv-1') });
  });
});

describe('things that happen while the file is still loading', () => {
  it('are applied on top of the file, never lost or brought back by it, and cost one catch-up write after loading', async () => {
    const disk = fakeDisk(file(
      { d1: entry('stale'), d2: entry('stale-2', 'native') },
      [entry('conv-x')],
    ));
    const store = createWelcomeBackStore(FILE, disk.fs);
    // All synchronous, before the read has resolved:
    store.track('d1', 'fresh', 'claude'); // beats the stale file value
    store.track('d2', 'conv-2', 'claude');
    store.untrack('d2'); // cancels the track above AND the file's d2
    store.forget(['conv-x']); // only the file knew this one
    expect(disk.writes()).toBe(0);
    await store.ready;
    expect(disk.writes()).toBe(1); // a merged result, never a half-loaded snapshot
    expect(store.offerIds()).toEqual([]);
    await store.flush();
    expect(disk.saved().open).toEqual({ d1: entry('fresh') });
    expect(disk.saved().offer).toEqual([]);
  });
});

describe('saving safely', () => {
  it('goes through a temp file then a rename, one write per change (not merged)', async () => {
    const { store, disk } = await openStore();
    store.track('d1', 'conv-1', 'claude');
    await store.flush();
    expect(disk.calls).toEqual([`read:${FILE}`, `write:${TMP}`, `rename:${TMP}->${FILE}`]);
    store.track('d2', 'conv-2', 'claude');
    await store.flush();
    expect(disk.writes()).toBe(2);
  });

  it('overlapping changes converge on the latest state, and flush waits for the held write', async () => {
    const { store, disk } = await openStore();
    const release = disk.hold();
    store.track('d1', 'conv-1', 'claude');
    store.track('d2', 'conv-2', 'claude');
    let flushed = false;
    const done = store.flush().then(() => { flushed = true; });
    // settle: microtasks run up to the held write; flush must still be waiting.
    await Promise.resolve();
    expect(flushed).toBe(false);
    release();
    await done;
    expect(disk.saved().open).toEqual({ d1: entry('conv-1'), d2: entry('conv-2') });
  });

  it('a failed write is reported by flush but does not stop later saves', async () => {
    const { store, disk } = await openStore();
    disk.failNextWrite();
    store.track('d1', 'conv-1', 'claude');
    await expect(store.flush()).rejects.toThrow('disk full');
    store.track('d2', 'conv-2', 'claude');
    await store.flush();
    expect(disk.saved().open).toEqual({ d1: entry('conv-1'), d2: entry('conv-2') });
    expect(disk.writes()).toBe(2);
  });
});

describe('a list that cannot be read is never written over', () => {
  const saved = file({ d1: entry('c1') });
  const busy = () => Object.assign(new Error('EBUSY'), { code: 'EBUSY' });

  it('leaves a locked file alone for the whole run', async () => {
    const disk = fakeDisk(saved);
    disk.fs.readFile = async () => { throw busy(); };
    const store = createWelcomeBackStore(FILE, disk.fs);
    await store.startup();
    store.track('d2', 'c2', 'claude');
    await store.flush();
    expect(disk.writes()).toBe(0);
  });

  it('reads a file that was locked only briefly, and offers its chats', async () => {
    const disk = fakeDisk(saved);
    const read = disk.fs.readFile;
    let tries = 0;
    disk.fs.readFile = async (p, e) => { if (tries++ === 0) throw busy(); return read(p, e); };
    const store = createWelcomeBackStore(FILE, disk.fs);
    await store.startup();
    expect(store.offerIds()).toEqual(['c1']);
  });

  /** A real folder: setting a damaged file aside is a real rename. */
  async function onDisk(content: string, run: (file: string, dir: string) => Promise<void>) {
    const dir = await realFs.mkdtemp(path.join(os.tmpdir(), 'welcome-back-'));
    try {
      const real = path.join(dir, 'welcome-back.json');
      await realFs.writeFile(real, content);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await run(real, dir);
    } finally { await realFs.rm(dir, { recursive: true, force: true }); vi.restoreAllMocks(); }
  }
  const damagedCopy = async (dir: string) => {
    const name = (await realFs.readdir(dir)).find((n) => n.startsWith('welcome-back.json.damaged-'))!;
    return realFs.readFile(path.join(dir, name), 'utf8');
  };

  it('keeps a copy of a damaged file before starting fresh, and says so', async () => {
    await onDisk('{"version":1,"off', async (real, dir) => {
      while (takeSetAsideFile('window'));
      await createWelcomeBackStore(real, realFs).startup();
      expect(await damagedCopy(dir)).toBe('{"version":1,"off');
      expect(takeSetAsideFile('window')).toMatchObject({ file: real });
    });
  });

  it('sets aside a file holding some other kind of value, and saves again', async () => {
    await onDisk('[]', async (real, dir) => {
      const store = createWelcomeBackStore(real, realFs);
      await store.startup();
      store.track('d1', 'c1', 'claude');
      await store.flush();
      expect(JSON.parse(await realFs.readFile(real, 'utf8')).open.d1.conversationId).toBe('c1');
      expect(await damagedCopy(dir)).toBe('[]');
    });
  });
});

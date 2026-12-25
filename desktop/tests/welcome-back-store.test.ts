// Welcome back store on an in-memory fs, asserting the write sequence (every write is temp
// file + rename).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { promises as realFs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { takeSetAsideFile } from '../src/main/store-file';
import { createWelcomeBackStore, type WelcomeBackFs } from '../src/main/welcome-back-store';

const FILE = '/fake/userData/welcome-back.json';
// Per-process temp name (ast-grep atomic-tmp-name-per-process) — matches
// welcome-back-store.ts's actual `${filePath}.${process.pid}.tmp`.
const TMP = `${FILE}.${process.pid}.tmp`;

/** Records every write in order and lets a test gate when `writeFile`
 *  resolves, so races between two queued writes can be exercised on purpose. */
function createFakeFs(initial?: string) {
  let content: string | null = initial ?? null;
  let readError: unknown = initial === undefined ? Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) : null;
  const calls: string[] = [];
  let gate: Promise<void> | null = null;

  const fs: WelcomeBackFs = {
    async readFile(path: string) {
      calls.push(`read:${path}`);
      if (readError) throw readError;
      return content as string;
    },
    async writeFile(path: string, data: string) {
      calls.push(`write:${path}`);
      if (gate) await gate;
      if (path === TMP) content = data; // the temp file holds the pending content until rename
    },
    async rename(oldPath: string, newPath: string) {
      calls.push(`rename:${oldPath}->${newPath}`);
      if (oldPath !== TMP || newPath !== FILE) throw new Error('unexpected rename');
    },
  };

  return {
    fs,
    calls,
    contentNow: () => content,
    parsedNow: () => (content ? JSON.parse(content) : null),
    /** Delay every writeFile call until `release()` is invoked. */
    holdWrites(): () => void {
      let release!: () => void;
      gate = new Promise((resolve) => { release = resolve; });
      return release;
    },
  };
}

describe('createWelcomeBackStore', () => {
  it('starts empty when no file exists, without throwing', async () => {
    const { fs } = createFakeFs();
    const store = createWelcomeBackStore(FILE, fs);
    await store.ready;
    expect(store.offerIds()).toEqual([]);
  });

  it('starts empty when the file is corrupt JSON', async () => {
    const { fs } = createFakeFs('{not json');
    const store = createWelcomeBackStore(FILE, fs);
    await store.ready;
    expect(store.offerIds()).toEqual([]);
  });

  it('starts empty when the file is well-formed JSON with the wrong shape', async () => {
    const { fs } = createFakeFs(JSON.stringify({ version: 1, open: 'nope', offer: 42 }));
    const store = createWelcomeBackStore(FILE, fs);
    await store.ready;
    expect(store.offerIds()).toEqual([]);
  });

  it('drops a malformed entry without losing the rest of the file', async () => {
    const seeded = {
      version: 1,
      open: {},
      offer: [
        { conversationId: 'good-1', provider: 'claude' },
        { conversationId: 'bad', provider: 'not-a-provider' },
        { notEvenAnEntry: true },
      ],
    };
    const { fs } = createFakeFs(JSON.stringify(seeded));
    const store = createWelcomeBackStore(FILE, fs);
    await store.ready;
    expect(store.offerIds()).toEqual(['good-1']);
  });

  it('keeps an Antigravity chat on the list to offer, as it keeps Claude Code and built-in ones', async () => {
    const seeded = { version: 1, open: { 'desktop-1': { conversationId: 'agy-1', provider: 'antigravity' } }, offer: [{ conversationId: 'agy-2', provider: 'antigravity' }] };
    const { fs } = createFakeFs(JSON.stringify(seeded));
    const store = createWelcomeBackStore(FILE, fs);
    await store.ready;
    expect(store.offerIds()).toEqual(['agy-2']);
  });

  describe('track / remap / untrack', () => {
    let fake: ReturnType<typeof createFakeFs>;
    let store: ReturnType<typeof createWelcomeBackStore>;

    beforeEach(async () => {
      fake = createFakeFs();
      store = createWelcomeBackStore(FILE, fake.fs);
      await store.ready;
    });

    it('track adds a session to the strip and persists it', async () => {
      store.track('desktop-1', 'conv-1', 'claude');
      await store.flush();
      expect(fake.parsedNow().open).toEqual({ 'desktop-1': { conversationId: 'conv-1', provider: 'claude' } });
    });

    it('remap updates the conversationId of an already-tracked session', async () => {
      store.track('desktop-1', 'conv-1', 'claude');
      store.remap('desktop-1', 'conv-2');
      await store.flush();
      expect(fake.parsedNow().open).toEqual({ 'desktop-1': { conversationId: 'conv-2', provider: 'claude' } });
    });

    it('remap is a no-op for a session that was never tracked', async () => {
      store.remap('never-tracked', 'conv-9');
      await store.flush();
      // No write should even have been queued — remap on an untracked id does nothing.
      expect(fake.calls.filter((c) => c.startsWith('write:'))).toEqual([]);
      expect(store.offerIds()).toEqual([]);
    });

    it('untrack (explicit X) removes the session from the strip', async () => {
      store.track('desktop-1', 'conv-1', 'claude');
      store.untrack('desktop-1');
      await store.flush();
      expect(fake.parsedNow().open).toEqual({});
    });

    it('untrack is a no-op for a session that is not tracked', async () => {
      store.untrack('never-tracked');
      await store.flush();
      expect(fake.calls.filter((c) => c.startsWith('write:'))).toEqual([]);
    });

  });

  describe('mutations made before ready resolves', () => {
    // Mutations made while the load is in flight must survive it: assert only after `ready`.

    it('a pre-ready track is not lost when the load lands', async () => {
      const { fs, parsedNow } = createFakeFs();
      const store = createWelcomeBackStore(FILE, fs);
      store.track('desktop-1', 'conv-1', 'claude'); // before ready
      await store.ready;
      expect(store.offerIds()).toEqual([]); // sanity: open, not offer
      await store.flush();
      expect(parsedNow().open).toEqual({ 'desktop-1': { conversationId: 'conv-1', provider: 'claude' } });
    });

    it('a pre-ready track then untrack of the same id cancel out, even when the loaded file disagrees', async () => {
      const seeded = { version: 1, open: { 'desktop-1': { conversationId: 'stale', provider: 'claude' } }, offer: [] };
      const { fs, parsedNow } = createFakeFs(JSON.stringify(seeded));
      const store = createWelcomeBackStore(FILE, fs);
      store.track('desktop-1', 'conv-1', 'claude'); // before ready
      store.untrack('desktop-1'); // before ready — cancels the track above
      await store.ready;
      // The untrack must win over BOTH the pre-ready track AND whatever the
      // file said about desktop-1 — it must not be resurrected by the load.
      expect(store.offerIds()).toEqual([]);
      await store.flush();
      expect(parsedNow().open).toEqual({});
    });

    it('a pre-ready track wins over a stale value the loaded file has for the same desktopId', async () => {
      const seeded = { version: 1, open: { 'desktop-1': { conversationId: 'stale-conv', provider: 'native' } }, offer: [] };
      const { fs, parsedNow } = createFakeFs(JSON.stringify(seeded));
      const store = createWelcomeBackStore(FILE, fs);
      store.track('desktop-1', 'fresh-conv', 'claude'); // before ready — this is "current"
      await store.ready;
      await store.flush();
      expect(parsedNow().open).toEqual({ 'desktop-1': { conversationId: 'fresh-conv', provider: 'claude' } });
    });

    it('a pre-ready forget removes an id that only the loaded file knew about', async () => {
      const seeded = { version: 1, open: {}, offer: [{ conversationId: 'conv-x', provider: 'claude' }] };
      const { fs, parsedNow } = createFakeFs(JSON.stringify(seeded));
      const store = createWelcomeBackStore(FILE, fs);
      store.forget(['conv-x']); // before ready — nothing in memory to remove yet, only the disk copy has it
      await store.ready;
      expect(store.offerIds()).toEqual([]);
      await store.flush();
      expect(parsedNow().offer).toEqual([]);
    });

    it('no write happens until after ready resolves, even though a mutation was queued', async () => {
      const { fs, calls } = createFakeFs();
      const store = createWelcomeBackStore(FILE, fs);
      store.track('desktop-1', 'conv-1', 'claude'); // before ready
      expect(calls.filter((c) => c.startsWith('write:'))).toEqual([]);
      await store.ready;
      // The catch-up write happens as part of ready settling — never a
      // half-loaded snapshot on its own.
      expect(calls.filter((c) => c.startsWith('write:')).length).toBe(1);
    });
  });

  describe('startup()', () => {
    it('unions offer with the values of open, deduped by conversationId, and clears open', async () => {
      const seeded = {
        version: 1,
        open: {
          'desktop-1': { conversationId: 'conv-1', provider: 'claude' },
          'desktop-2': { conversationId: 'conv-2', provider: 'native' },
        },
        offer: [{ conversationId: 'conv-2', provider: 'native' }, { conversationId: 'conv-3', provider: 'claude' }],
      };
      const { fs, parsedNow } = createFakeFs(JSON.stringify(seeded));
      const store = createWelcomeBackStore(FILE, fs);
      await store.startup();
      // conv-2 appears in both open and offer — union must not duplicate it.
      expect(store.offerIds().sort()).toEqual(['conv-1', 'conv-2', 'conv-3']);
      expect(parsedNow().open).toEqual({});
    });

    // A leftover entry must not bring a chat back with approvals skipped after it was last used with them on.
    it('the newest entry for a conversation decides Skip permissions', async () => {
      const skip = { conversationId: 'conv-1', provider: 'claude', skipPermissions: true };
      const careful = { conversationId: 'conv-1', provider: 'claude' };
      for (const seeded of [
        { version: 1, offer: [skip], open: { 'desktop-2': careful } },
        { version: 1, offer: [], open: { 'desktop-1': skip, 'desktop-2': careful } },
      ]) {
        const store = createWelcomeBackStore(FILE, createFakeFs(JSON.stringify(seeded)).fs);
        await store.startup();
        expect(store.offerEntries()).toEqual([{ id: 'conv-1', skipPermissions: false }]);
      }
    });

    it('startup persists before resolving, with no separate flush() needed', async () => {
      const { fs, calls } = createFakeFs();
      const store = createWelcomeBackStore(FILE, fs);
      await store.startup();
      expect(calls.some((c) => c.startsWith('write:'))).toBe(true);
      expect(calls.some((c) => c.startsWith('rename:'))).toBe(true);
    });

    it('an unanswered offer survives a second startup before it is ever shown (crash-before-crash)', async () => {
      const { fs, parsedNow } = createFakeFs();
      const store = createWelcomeBackStore(FILE, fs);
      await store.ready;
      store.track('desktop-1', 'conv-1', 'claude');
      await store.startup(); // first launch dies before Destin answers the screen
      store.track('desktop-2', 'conv-2', 'claude'); // second launch opens a session, then dies too
      await store.startup();
      expect(store.offerIds().sort()).toEqual(['conv-1', 'conv-2']);
      expect(parsedNow().open).toEqual({});
    });
  });

  describe('Skip permissions', () => {
    it('a session tracked with Skip permissions on is offered back with it on, through a restart and a remap', async () => {
      const { fs, contentNow } = createFakeFs();
      const store = createWelcomeBackStore(FILE, fs);
      await store.ready;
      store.track('desktop-1', 'conv-1', 'claude', true);
      store.track('desktop-2', 'conv-2', 'claude');
      store.remap('desktop-1', 'conv-1b');
      await store.flush();
      // A fresh store reads the file the last run left, as the next launch does.
      const next = createWelcomeBackStore(FILE, createFakeFs(contentNow() ?? undefined).fs);
      await next.startup();
      expect(next.offerEntries().sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        { id: 'conv-1b', skipPermissions: true },
        { id: 'conv-2', skipPermissions: false },
      ]);
    });

    it('a file written before the setting was remembered reads back as Skip permissions off', async () => {
      const seeded = { version: 1, open: {}, offer: [{ conversationId: 'conv-old', provider: 'claude' }] };
      const { fs } = createFakeFs(JSON.stringify(seeded));
      const store = createWelcomeBackStore(FILE, fs);
      await store.ready;
      expect(store.offerEntries()).toEqual([{ id: 'conv-old', skipPermissions: false }]);
    });
  });

  describe('forget()', () => {
    it('removes only the given conversation ids from offer', async () => {
      const seeded = {
        version: 1, open: {},
        offer: [{ conversationId: 'conv-1', provider: 'claude' }, { conversationId: 'conv-2', provider: 'claude' }],
      };
      const { fs } = createFakeFs(JSON.stringify(seeded));
      const store = createWelcomeBackStore(FILE, fs);
      await store.ready;
      store.forget(['conv-1']);
      await store.flush();
      expect(store.offerIds()).toEqual(['conv-2']);
    });

    it('is a no-op (no write) when none of the given ids are offered', async () => {
      const { fs, calls } = createFakeFs();
      const store = createWelcomeBackStore(FILE, fs);
      await store.ready;
      store.forget(['nothing-here']);
      await store.flush();
      expect(calls.filter((c) => c.startsWith('write:'))).toEqual([]);
    });

    it('is a no-op for an empty id list', async () => {
      const { fs, calls } = createFakeFs();
      const store = createWelcomeBackStore(FILE, fs);
      await store.ready;
      store.forget([]);
      await store.flush();
      expect(calls.filter((c) => c.startsWith('write:'))).toEqual([]);
    });
  });

  describe('write serialization', () => {
    it('writes through a temp file then renames it into place, in that order', async () => {
      const { fs, calls } = createFakeFs();
      const store = createWelcomeBackStore(FILE, fs);
      await store.ready;
      store.track('desktop-1', 'conv-1', 'claude');
      await store.flush();
      expect(calls).toEqual([`read:${FILE}`, `write:${TMP}`, `rename:${TMP}->${FILE}`]);
    });

    it('serializes overlapping writes so the on-disk file always converges on the latest state', async () => {
      const fake = createFakeFs();
      const store = createWelcomeBackStore(FILE, fake.fs);
      await store.ready;
      const release = fake.holdWrites();
      // Two mutations fire before the FIRST write's writeFile has even resolved.
      store.track('desktop-1', 'conv-1', 'claude');
      store.track('desktop-2', 'conv-2', 'claude');
      const flushed = store.flush();
      release();
      await flushed;
      // The chain must not have clobbered the second mutation with a stale
      // snapshot of the first — both end up persisted.
      expect(fake.parsedNow().open).toEqual({
        'desktop-1': { conversationId: 'conv-1', provider: 'claude' },
        'desktop-2': { conversationId: 'conv-2', provider: 'claude' },
      });
    });

    it('not coalesced: each mutation queues its own write rather than merging into one', async () => {
      const { fs, calls } = createFakeFs();
      const store = createWelcomeBackStore(FILE, fs);
      await store.ready;
      store.track('desktop-1', 'conv-1', 'claude');
      await store.flush();
      store.track('desktop-2', 'conv-2', 'claude');
      await store.flush();
      const writeCount = calls.filter((c) => c.startsWith('write:')).length;
      expect(writeCount).toBe(2);
    });

    it('flush() resolves once every queued write has landed', async () => {
      const fake = createFakeFs();
      const store = createWelcomeBackStore(FILE, fake.fs);
      await store.ready;
      const release = fake.holdWrites();
      store.track('desktop-1', 'conv-1', 'claude');
      let flushedYet = false;
      const flushed = store.flush().then(() => { flushedYet = true; });
      await Promise.resolve(); // let microtasks up to the held write run
      expect(flushedYet).toBe(false);
      release();
      await flushed;
      expect(flushedYet).toBe(true);
    });

    it('a failed write does not wedge later writes (tail always continues)', async () => {
      const { fs, calls, parsedNow } = createFakeFs();
      let failNext = true;
      const flaky: WelcomeBackFs = {
        ...fs,
        async writeFile(path, data) {
          if (failNext && path === TMP) {
            failNext = false;
            calls.push(`write:${path}`); // the attempt happened; it just failed
            throw new Error('disk full');
          }
          return fs.writeFile(path, data, 'utf8');
        },
      };
      const store = createWelcomeBackStore(FILE, flaky);
      await store.ready;
      store.track('desktop-1', 'conv-1', 'claude');
      await store.flush().catch(() => { /* the first write's own failure is expected here */ });
      store.track('desktop-2', 'conv-2', 'claude');
      await store.flush();
      expect(parsedNow().open).toEqual({
        'desktop-1': { conversationId: 'conv-1', provider: 'claude' },
        'desktop-2': { conversationId: 'conv-2', provider: 'claude' },
      });
      expect(calls.filter((c) => c.startsWith('write:')).length).toBe(2);
    });
  });
});

// The list of chats to reopen must survive a launch that could not read it.
describe('a list that cannot be read is never written over', () => {
  const saved = JSON.stringify({ version: 1, open: { d1: { conversationId: 'c1', provider: 'claude' } }, offer: [] });
  const busy = () => Object.assign(new Error('EBUSY'), { code: 'EBUSY' });

  it('leaves a locked file alone for the whole run', async () => {
    const { fs, calls } = createFakeFs(saved);
    fs.readFile = async () => { throw busy(); };
    const store = createWelcomeBackStore(FILE, fs);
    await store.startup();
    store.track('d2', 'c2', 'claude');
    await store.flush();
    expect(calls.filter((c) => c.startsWith('write:'))).toEqual([]);
  });

  it('reads a file that was locked only briefly, and offers its chats', async () => {
    const { fs } = createFakeFs(saved);
    const read = fs.readFile;
    let tries = 0;
    fs.readFile = async (p, e) => { if (tries++ === 0) throw busy(); return read(p, e); };
    const store = createWelcomeBackStore(FILE, fs);
    await store.startup();
    expect(store.offerIds()).toEqual(['c1']);
  });

  it('keeps a copy of a damaged file before starting fresh, and says so', async () => {
    const dir = await realFs.mkdtemp(path.join(os.tmpdir(), 'welcome-back-'));
    try {
      const file = path.join(dir, 'welcome-back.json');
      await realFs.writeFile(file, '{"version":1,"off');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      // Earlier tests' damaged files are still queued for the notice on Windows, where their made-up folder can be created.
      while (takeSetAsideFile('window'));
      await createWelcomeBackStore(file, realFs).startup();
      const copy = (await realFs.readdir(dir)).find((n) => n.startsWith('welcome-back.json.damaged-'))!;
      expect(await realFs.readFile(path.join(dir, copy), 'utf8')).toBe('{"version":1,"off');
      expect(takeSetAsideFile('window')).toMatchObject({ file });
    } finally { await realFs.rm(dir, { recursive: true, force: true }); vi.restoreAllMocks(); }
  });

  // The app only ever writes an object, so anything else must not keep the reopen offer off for good.
  it('sets aside a file holding some other kind of value, and saves again', async () => {
    const dir = await realFs.mkdtemp(path.join(os.tmpdir(), 'welcome-back-'));
    try {
      const file = path.join(dir, 'welcome-back.json');
      await realFs.writeFile(file, '[]');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const store = createWelcomeBackStore(file, realFs);
      await store.startup();
      store.track('d1', 'c1', 'claude');
      await store.flush();
      expect(JSON.parse(await realFs.readFile(file, 'utf8')).open.d1.conversationId).toBe('c1');
      const copy = (await realFs.readdir(dir)).find((n) => n.startsWith('welcome-back.json.damaged-'))!;
      expect(await realFs.readFile(path.join(dir, copy), 'utf8')).toBe('[]');
    } finally { await realFs.rm(dir, { recursive: true, force: true }); vi.restoreAllMocks(); }
  });
});

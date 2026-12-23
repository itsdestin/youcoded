// Tests for NativeHome — the single module all ~/.youcoded/ I/O goes through.
// Real filesystem (temp dir per test), no fs mocking — the locking + atomic-write
// behavior is exactly what we need to exercise for real.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { NativeHome } from '../src/main/native-home';

describe('NativeHome', () => {
  let root: string;
  let home: NativeHome;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-native-home-'));
    home = new NativeHome(root);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('does not create the directory until first write (lazy)', () => {
    expect(fs.existsSync(path.join(root, '.youcoded'))).toBe(false);
    expect(home.readJson('providers.json')).toBeNull();          // read of nothing is null, still no dir
    expect(fs.existsSync(path.join(root, '.youcoded'))).toBe(false);
  });

  // A directory sitting where the file should be makes readFileSync throw
  // EISDIR — a real I/O error, NOT "file absent". readJson must rethrow it:
  // returning null would let an initialize-on-null caller clobber real data.
  it('readJson rethrows non-ENOENT I/O errors (directory in place of file)', () => {
    fs.mkdirSync(path.join(root, '.youcoded', 'providers.json'), { recursive: true });
    expect(() => home.readJson('providers.json')).toThrow();
  });

  it('writeJson round-trips and creates the dir', async () => {
    await home.writeJson('providers.json', { v: 1, providers: [] });
    expect(home.readJson('providers.json')).toEqual({ v: 1, providers: [] });
    expect(fs.existsSync(path.join(root, '.youcoded', 'providers.json'))).toBe(true);
  });

  it('mutateJson applies read-modify-write under the lock', async () => {
    await home.writeJson('providers.json', { v: 1, providers: [] });
    await home.mutateJson('providers.json', (cur: any) => ({ ...cur, providers: [{ id: 'x' }] }));
    expect((home.readJson('providers.json') as any).providers).toHaveLength(1);
  });

  // Only ENOENT reads as []; any other error must surface, or a resume loses its memory silently.
  describe('session reads: missing is empty, unreadable is an error', () => {
    const busy = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    const tooBig = () => Object.assign(new Error('Cannot create a string longer than 0x1fffffe8 characters'), { code: 'ERR_STRING_TOO_LONG' });

    it('a missing session file is still an empty transcript, sync and async', async () => {
      expect(home.readSessionLines('slug', 'nope')).toEqual([]);
      expect(await home.readSessionLinesAsync('slug', 'nope')).toEqual([]);
    });

    it('the sync read throws for a file that exists but cannot be read', () => {
      // A directory in the file's place: EISDIR, a real non-ENOENT error.
      fs.mkdirSync(home.sessionFilePath('slug', 'dir'), { recursive: true });
      expect(() => home.readSessionLines('slug', 'dir')).toThrow();
    });

    it('the async read rides out a brief lock, then reads the file', async () => {
      await home.appendSessionLine('slug', 's1', { a: 1 });
      const real = fs.promises.readFile;
      let calls = 0;
      const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation((async (...args: any[]) => {
        if (++calls <= 2) throw busy();
        return (real as any)(...args);
      }) as any);
      try { expect(await home.readSessionLinesAsync('slug', 's1')).toEqual([{ a: 1 }]); }
      finally { spy.mockRestore(); }
      expect(calls).toBe(3);
    });

    it('the async read throws once the lock outlasts its retries', async () => {
      await home.appendSessionLine('slug', 's1', { a: 1 });
      const spy = vi.spyOn(fs.promises, 'readFile').mockRejectedValue(busy());
      try { await expect(home.readSessionLinesAsync('slug', 's1')).rejects.toThrow(/EBUSY/); }
      finally { spy.mockRestore(); }
    });

    it('a permanent error (a file too big for one string) is thrown at once, not re-read', async () => {
      await home.appendSessionLine('slug', 's1', { a: 1 });
      const spy = vi.spyOn(fs.promises, 'readFile').mockRejectedValue(tooBig());
      try {
        await expect(home.readSessionLinesAsync('slug', 's1')).rejects.toThrow(/longer than/);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally { spy.mockRestore(); }
    });
  });

  // Resume needs only line 1; reading a 16 MB chat for it blocked the main thread for 60 ms.
  describe('readSessionFirstLineAsync', () => {
    it('reads the opening of the file, not the whole chat', async () => {
      await home.appendSessionLine('slug', 's1', { v: 1 });
      for (let i = 0; i < 40; i++) await home.appendSessionLine('slug', 's1', { text: 'x'.repeat(10_000) });
      const realOpen = fs.promises.open;
      let asked = 0;
      const open = vi.spyOn(fs.promises, 'open').mockImplementation((async (...args: any[]) => {
        const fh = await (realOpen as any)(...args);
        const read = fh.read.bind(fh);
        fh.read = (buf: Buffer, ...rest: any[]) => { asked += buf.length; return read(buf, ...rest); };
        return fh;
      }) as any);
      const whole = vi.spyOn(fs.promises, 'readFile');
      try {
        expect(await home.readSessionFirstLineAsync('slug', 's1')).toEqual({ v: 1 });
        expect(whole).not.toHaveBeenCalled();
        expect(asked).toBeLessThanOrEqual(64 * 1024);
      } finally { open.mockRestore(); whole.mockRestore(); }
    });

    it('finds a first line longer than the first window, and matches the whole read past damaged lines', async () => {
      const long = { v: 1, assistant: 'é'.repeat(200_000) };
      await home.appendSessionLine('slug', 'long', long);
      await home.appendSessionLine('slug', 'long', { type: 'user-message' });
      expect(await home.readSessionFirstLineAsync('slug', 'long')).toEqual(long);
      fs.writeFileSync(home.sessionFilePath('slug', 'torn'), '\n{"cut\n{"v":2}');
      expect(await home.readSessionFirstLineAsync('slug', 'torn')).toEqual({ v: 2 });
      fs.writeFileSync(home.sessionFilePath('slug', 'empty'), '');
      expect(await home.readSessionFirstLineAsync('slug', 'empty')).toBeUndefined();
      expect(await home.readSessionFirstLineAsync('slug', 'nope')).toBeUndefined();
    });

    it('rides out a brief lock, and throws once it outlasts the retries', async () => {
      await home.appendSessionLine('slug', 's1', { a: 1 });
      const busy = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      const spy = vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(busy);
      try { expect(await home.readSessionFirstLineAsync('slug', 's1')).toEqual({ a: 1 }); }
      finally { spy.mockRestore(); }
      const locked = vi.spyOn(fs.promises, 'open').mockRejectedValue(busy);
      try { await expect(home.readSessionFirstLineAsync('slug', 's1')).rejects.toThrow(/EBUSY/); }
      finally { locked.mockRestore(); }
    });
  });

  it('appendSessionLine + readSessionLines round-trip under sessions/<slug>/<id>.jsonl', async () => {
    await home.appendSessionLine('my-slug', 'abc', { v: 1, sessionId: 'abc' });
    await home.appendSessionLine('my-slug', 'abc', { type: 'user-message' });
    const lines = home.readSessionLines('my-slug', 'abc');
    expect(lines).toEqual([{ v: 1, sessionId: 'abc' }, { type: 'user-message' }]);
    expect(home.readSessionLines('my-slug', 'missing')).toEqual([]);
  });

  // A crash-torn last line has no newline: the next append adds one first, or both records are lost.
  it('appendSessionLine after a torn tail keeps the new record readable', async () => {
    await home.appendSessionLine('my-slug', 'abc', { seq: 1 });
    const p = path.join(root, '.youcoded', 'sessions', 'my-slug', 'abc.jsonl');
    fs.appendFileSync(p, '{"seq":2,"type":"torn', 'utf8'); // simulated crash mid-write, no \n
    await home.appendSessionLine('my-slug', 'abc', { seq: 3 });
    // Only the torn fragment is lost; records before and after survive.
    expect(home.readSessionLines('my-slug', 'abc')).toEqual([{ seq: 1 }, { seq: 3 }]);
  });

  // A pre-made <target>.lock directory with a fresh mtime cannot be stale-broken; maxRetries 1 keeps it ~3s.
  it('mutateJson throws when the lock cannot be acquired', async () => {
    await home.writeJson('providers.json', { v: 1 });
    const lock = path.join(root, '.youcoded', 'providers.json.lock');
    fs.mkdirSync(lock, { recursive: true }); // fresh lock dir — held by "another process"
    try {
      await expect(
        home.mutateJson('providers.json', (cur) => cur, { maxRetries: 1 })
      ).rejects.toThrow(/lock/i);
      // The contended write must NOT have touched the file.
      expect(home.readJson('providers.json')).toEqual({ v: 1 });
    } finally {
      fs.rmSync(lock, { recursive: true, force: true });
    }
  }, 10_000); // one lock-wait cycle is ~3s; vitest default 5s is too tight for slow CI

  it('readSessionHeadAsync returns full parsed lines when the file fits in the window', async () => {
    await home.appendSessionLine('my-slug', 'abc', { v: 1, sessionId: 'abc' });
    await home.appendSessionLine('my-slug', 'abc', { type: 'user-message' });
    expect(await home.readSessionHeadAsync('my-slug', 'abc')).toEqual([{ v: 1, sessionId: 'abc' }, { type: 'user-message' }]);
    expect(await home.readSessionHeadAsync('my-slug', 'missing')).toEqual([]);
  });

  // Bounded head: with a tiny byte cap, the read stops mid-file. The last line
  // in the window may be truncated, so it's DROPPED — only whole records the
  // window fully contains come back (here just line 1, the header).
  it('readSessionHeadAsync drops the truncated trailing record when the read is bounded', async () => {
    await home.appendSessionLine('my-slug', 'abc', { v: 1, sessionId: 'abc' });
    await home.appendSessionLine('my-slug', 'abc', { type: 'user-message', text: 'a much longer second line that spills past the cap' });
    // Cap just past the first line so line 2 is entered but truncated.
    const head = await home.readSessionHeadAsync('my-slug', 'abc', 40);
    expect(head).toEqual([{ v: 1, sessionId: 'abc' }]);
  });

  it('listSessionFiles enumerates slug dirs with mtimes', async () => {
    await home.appendSessionLine('slug-a', 's1', { v: 1 });
    const files = home.listSessionFiles();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ slug: 'slug-a', sessionId: 's1' });
    expect(typeof files[0].mtimeMs).toBe('number');
    expect(typeof files[0].sizeBytes).toBe('number');
  });

  // The guard NativeHome gained from lane-guards.ts. Native sessions are real
  // files today, so this pins the defensive behavior against a future regression
  // (and against the CC lane's 687-symlink incident repeating here).
  const canSymlinkNh = (() => {
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-nh-symlink-probe-'));
    try {
      fs.writeFileSync(path.join(probeDir, 'target'), 'x');
      fs.symlinkSync('target', path.join(probeDir, 'link'), 'file');
      return true;
    } catch { return false; }
    finally { try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch {} }
  })();

  it.skipIf(!canSymlinkNh)('listSessionFiles skips a symlinked session file', () => {
    const slugDir = path.join(root, '.youcoded', 'sessions', 'proj-a');
    fs.mkdirSync(slugDir, { recursive: true });
    fs.writeFileSync(path.join(slugDir, 'real.jsonl'), '{"v":1}\n');
    fs.symlinkSync('real.jsonl', path.join(slugDir, 'linked.jsonl'), 'file');

    const ids = home.listSessionFiles().map((f) => f.sessionId).sort();
    expect(ids).toEqual(['real']);
  });

  it('listSessionFiles still enumerates a session smaller than the junk threshold', () => {
    const slugDir = path.join(root, '.youcoded', 'sessions', 'proj-b');
    fs.mkdirSync(slugDir, { recursive: true });
    fs.writeFileSync(path.join(slugDir, 'tiny.jsonl'), '{"v":1}\n'); // ~8 bytes

    const ids = home.listSessionFiles().map((f) => f.sessionId);
    expect(ids).toContain('tiny');
  });

  // Delegation sidecars share the session folder and must not show up as sessions.
  it('listSessionFiles ignores .delegations.json sidecars', async () => {
    await home.appendSessionLine('proj-c', 'real-session', { v: 1 });
    const slugDir = path.join(root, '.youcoded', 'sessions', 'proj-c');
    fs.writeFileSync(path.join(slugDir, 'parent-1.delegations.json'), JSON.stringify({ v: 1, delegations: [] }));

    const ids = home.listSessionFiles().map((f) => f.sessionId);
    expect(ids).toEqual(['real-session']);
  });

  // ensureTextFile is the sanctioned creator of the specialists folder and starter file; it never overwrites edits.
  it('ensureTextFile creates parents + file, returns true; second call returns false and leaves edits alone', async () => {
    const rel = path.join('specialists', 'example.md');
    const target = path.join(root, '.youcoded', rel);
    expect(fs.existsSync(target)).toBe(false);

    const first = await home.ensureTextFile(rel, 'starter contents');
    expect(first).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('starter contents');

    // Simulate the user editing the file after it was created.
    fs.writeFileSync(target, 'the user edited this');

    const second = await home.ensureTextFile(rel, 'starter contents');
    expect(second).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('the user edited this');
  });
});

// The Resume list reads through the async listing, which must answer exactly what the sync one does,
// including the .jsonl filter.
describe('async twin of the listing', () => {
  let root: string;
  let home: NativeHome;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-native-home-async-'));
    home = new NativeHome(root);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('listSessionFilesAsync equals listSessionFiles and skips non-.jsonl siblings', async () => {
    await home.appendSessionLine('slug-a', 's1', { v: 1, sessionId: 's1' });
    await home.appendSessionLine('slug-b', 's2', { v: 1, sessionId: 's2' });
    fs.writeFileSync(path.join(root, '.youcoded', 'sessions', 'slug-a', 's1.delegations.json'), '{}');
    const sync = home.listSessionFiles();
    const async = await home.listSessionFilesAsync();
    expect(async).toEqual(sync);
    expect(async.map((f) => f.sessionId).sort()).toEqual(['s1', 's2']);
  });
});

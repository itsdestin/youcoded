// Watching a project folder for outside changes (a formatter, git checkout, another editor, the assistant's own
// tools): what counts as a change worth reporting, who is told, how long a watch is kept alive after the last viewer
// leaves, and how the watch avoids stalling the app on huge or nested folders. Real chokidar on a real temp folder for
// the scenarios; a faked chokidar for the slot/queue bookkeeping that real timing cannot pin down.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs, { type Stats } from 'fs';
import chokidar, { FSWatcher } from 'chokidar';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import os from 'os';
import path from 'path';
import {
  isWatchIgnoredPath, WATCH_SKIP_DIRS, initProjectWatchers, watchProject, stopProjectWatchers, unwatchProject,
  dropSubscriber, noteOwnWrite, watchDepthFor, __ownWritesHeld, __resetProjectWatchersForTest,
  __setWatchGraceMsForTest, __watchersStartedForTest, type ExternalChangeEvent,
} from '../src/main/artifacts/project-watcher';
import { readSource } from './helpers/guard-scope';

// WHY: lets queued microtasks/IO continuations run before a negative assertion.
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('which paths the watcher ignores', () => {
  const root = '/proj';
  it.each([
    ['/proj/node_modules/x/index.js', true], ['/proj/dist/main.js', true], ['/proj/.git/hooks/pre-commit', true],
    ['/proj/.youcoded/artifacts.json', true], ['/proj/src/.cache/thing.txt', true],
    ['/proj/notes.md.tmp', true], ['/proj/src/app.ts.tmp', true], // the app's own atomic-write siblings
    ['/proj/src/app.ts', false], ['/proj/.gitignore', false], ['/proj/.env', false], ['/proj', false], // dotFILES and the root stay
  ])('%s ignored = %s', (p, expected) => { expect(isWatchIgnoredPath(root, p)).toBe(expected); });

  it('agrees with the folder lister on skipped folders, and watches the home folder shallowly', () => {
    // WHY a text read: equality of two sets in two files (one unexported) is a cross-file check no ast-grep rule can
    // express; a mismatch makes the watcher emit for files the UI never lists.
    const src = readSource(path.join(__dirname, '../src/main/artifacts/project-file-discovery.ts'));
    const block = src.match(/const SKIP_DIRS = new Set\(\[([\s\S]*?)\]\)/);
    expect(block, 'SKIP_DIRS not found in project-file-discovery.ts').toBeTruthy();
    expect(new Set([...block![1].matchAll(/'([^']+)'/g)].map((m) => m[1]))).toEqual(WATCH_SKIP_DIRS);
    const home = path.join(os.tmpdir(), 'ycd-home');
    expect([watchDepthFor(home, home), watchDepthFor(home + path.sep, home)]).toEqual([2, 2]);
    expect([watchDepthFor(path.join(home, 'proj'), home), watchDepthFor(path.join(os.tmpdir(), 'elsewhere'), home)]).toEqual([6, 6]);
  });

  it('forgets the app\'s own-write markers once they are old and the list grows', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-09-16T12:00:00Z'));
      for (let i = 0; i < 600; i++) noteOwnWrite(`/nowhere/watched/file-${i}.txt`);
      expect(__ownWritesHeld()).toBe(600);
      vi.setSystemTime(new Date('2026-09-16T12:00:10Z')); // well past the marker's lifetime
      noteOwnWrite('/nowhere/watched/one-more.txt');
      expect(__ownWritesHeld()).toBe(1);
    } finally { vi.useRealTimers(); __resetProjectWatchersForTest(); }
  });
});

describe('the watcher\'s nested-repo checks stay off the main thread', () => {
  const root = path.join(os.tmpdir(), 'watch-metadata');
  const directory = { isDirectory: () => true } as Stats;
  const file = { isDirectory: () => false } as Stats;
  let ignored: (p: string, stats?: Stats) => boolean;
  let watcher: EventEmitter & { add: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
  let releases: (() => void)[];

  // Every fs.promises.access call hangs until its release() rejects it with ENOENT.
  const holdAccess = () => vi.spyOn(fs.promises, 'access').mockImplementation(() => new Promise<void>((_resolve, reject) => {
    releases.push(() => reject(new Error('ENOENT')));
  }));

  beforeEach(() => {
    releases = [];
    const add = vi.fn().mockResolvedValue(undefined);
    watcher = Object.assign(new EventEmitter(), {
      add, close: vi.fn().mockResolvedValue(undefined),
      _nodeFsHandler: { _addToNodeFs: (dir: string) => add(dir) },
      _incrReadyCount: vi.fn(), _emitReady: vi.fn(), _readdirp: vi.fn(),
    });
    vi.spyOn(chokidar, 'watch').mockImplementation((_paths, options) => {
      ignored = options!.ignored as typeof ignored;
      queueMicrotask(() => watcher.emit('ready'));
      return watcher as unknown as FSWatcher;
    });
  });
  afterEach(async () => {
    stopProjectWatchers();
    for (const release of releases) release();
    await tick();
    vi.restoreAllMocks();
    __resetProjectWatchersForTest();
  });

  it('defers directory metadata without sync calls, while the event loop and raw file events stay free', async () => {
    const sync = vi.spyOn(fs, 'accessSync').mockImplementation(() => { throw new Error('must not block main'); });
    const access = holdAccess();
    await watchProject(root, 1);
    const dir = path.join(root, 'ordinary');
    expect(ignored(dir, directory)).toBe(true);
    expect(sync).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(access).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 100; i++) {
      expect(ignored(path.join(root, `file-${i}.txt`))).toBe(false);
      expect(ignored(path.join(root, `file-${i}.txt`), file)).toBe(false);
      expect(ignored(dir, directory)).toBe(true);
    }
    await tick();
    expect(access).toHaveBeenCalledTimes(1);
    expect(watcher.add).not.toHaveBeenCalled();
    releases.shift()!();
    await vi.waitFor(() => expect(watcher.add).toHaveBeenCalledWith(dir));
    expect(ignored(dir, directory)).toBe(false);
    expect(ignored(dir)).toBe(false);
  });

  it('bounds concurrent probes, deduplicates queued directories, and discards the queue on stop', async () => {
    vi.spyOn(fs, 'accessSync').mockImplementation(() => { throw new Error('must not block main'); });
    const access = holdAccess();
    await watchProject(root, 1);
    for (let repeat = 0; repeat < 3; repeat++) {
      for (let i = 0; i < 100; i++) ignored(path.join(root, `dir-${i}`), directory);
    }
    await tick();
    expect(access).toHaveBeenCalledTimes(2);
    releases.shift()!();
    await vi.waitFor(() => expect(access).toHaveBeenCalledTimes(3));
    expect(watcher.add).toHaveBeenCalledTimes(1);
    stopProjectWatchers();
    for (const release of releases.splice(0)) release();
    await tick();
    expect(access).toHaveBeenCalledTimes(3);
    expect(watcher.add).toHaveBeenCalledTimes(1);
    expect(watcher.close).toHaveBeenCalledTimes(1);
  });

  it('shares two actual access slots across roots, parked watchers, and close/reopen', async () => {
    const filters: typeof ignored[] = [];
    vi.mocked(chokidar.watch).mockImplementation((_paths, options) => {
      filters.push(options!.ignored as typeof ignored);
      const fake = Object.assign(new EventEmitter(), {
        _nodeFsHandler: { _addToNodeFs: vi.fn().mockResolvedValue(undefined) },
        _incrReadyCount: vi.fn(), _emitReady: vi.fn(), _readdirp: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
      });
      queueMicrotask(() => fake.emit('ready'));
      return fake as unknown as FSWatcher;
    });
    const access = holdAccess();
    __setWatchGraceMsForTest(60_000);
    for (let i = 0; i < 3; i++) {
      const r = path.join(root, `root-${i}`);
      await watchProject(r, 1);
      filters[i](path.join(r, 'child'), directory);
      unwatchProject(r, 1);
    }
    expect(access).toHaveBeenCalledTimes(2);
    stopProjectWatchers();
    await watchProject(root, 2);
    filters[3](path.join(root, 'reopened'), directory);
    expect(access).toHaveBeenCalledTimes(2); // closed in-flight I/O still owns its slots
    releases.shift()!();
    await vi.waitFor(() => expect(access).toHaveBeenCalledTimes(3));
    expect(access.mock.calls[2][0]).toBe(path.join(root, 'reopened', '.git'));
    releases.shift()!();
    await tick();
    expect(access).toHaveBeenCalledTimes(3); // closed root-2's queued request was removed
  });

  it('retains fail-open live refresh after unknown metadata errors without repeated raw probes', async () => {
    const access = vi.spyOn(fs.promises, 'access').mockRejectedValue(Object.assign(new Error('provider unavailable'), { code: 'EIO' }));
    await watchProject(root, 1);
    const dir = path.join(root, 'cloud');
    expect(ignored(dir, directory)).toBe(true);
    await vi.waitFor(() => expect(watcher.add).toHaveBeenCalled());
    expect(ignored(dir)).toBe(false);
    expect(ignored(dir, directory)).toBe(false);
    expect(access).toHaveBeenCalledTimes(1);
  });

  it('waits for concurrent parent scans and synchronous cleanup before re-adding with a readiness reservation', async () => {
    const first = new PassThrough({ objectMode: true });
    const second = new PassThrough({ objectMode: true });
    const third = new PassThrough({ objectMode: true });
    // watchProject wraps this instance method before any real enumeration starts.
    const originalFactory = vi.mocked(chokidar.watch).getMockImplementation()!;
    vi.mocked(chokidar.watch).mockImplementation((paths, options) => {
      const fake = originalFactory(paths, options);
      vi.mocked(fake._readdirp).mockReturnValueOnce(first as unknown as ReturnType<FSWatcher['_readdirp']>).mockReturnValueOnce(second as unknown as ReturnType<FSWatcher['_readdirp']>).mockReturnValueOnce(third as unknown as ReturnType<FSWatcher['_readdirp']>);
      return fake;
    });
    const access = vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('ENOENT'));
    await watchProject(root, 1);
    const fake = watcher as unknown as FSWatcher;
    fake._readdirp(root);
    fake._readdirp(root);
    let cleaned = false;
    first.on('end', () => { fake._readdirp(root); }); // rescan starts during end cleanup
    second.on('end', () => { cleaned = true; });
    const dir = path.join(root, 'deferred');
    expect(ignored(dir, directory)).toBe(true);
    await vi.waitFor(() => expect(access).toHaveBeenCalledTimes(1));
    await tick();
    expect(watcher.add).not.toHaveBeenCalled();
    expect(ignored(dir, directory)).toBe(true); // pending through all parent scans
    first.resume(); first.end();
    second.resume(); second.end();
    await tick();
    expect(cleaned).toBe(true);
    expect(watcher.add).not.toHaveBeenCalled(); // third scan is still active
    let cleanupObserved = false;
    watcher.add.mockImplementation(() => { cleanupObserved = cleaned; return Promise.resolve(); });
    third.resume(); third.end();
    await vi.waitFor(() => expect(watcher.add).toHaveBeenCalledWith(dir));
    expect(cleanupObserved).toBe(true);
    expect(fake._incrReadyCount).toHaveBeenCalledTimes(1);
    expect(ignored(dir, directory)).toBe(false);
  });

  it.each(['close', 'error', 'stop'] as const)('releases a waiting parent scan on %s without stranding or resurrecting it', async (terminal) => {
    const stream = new PassThrough({ objectMode: true });
    const originalFactory = vi.mocked(chokidar.watch).getMockImplementation()!;
    vi.mocked(chokidar.watch).mockImplementation((paths, options) => {
      const fake = originalFactory(paths, options);
      vi.mocked(fake._readdirp).mockReturnValue(stream as unknown as ReturnType<FSWatcher['_readdirp']>);
      return fake;
    });
    vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('ENOENT'));
    await watchProject(root, 1);
    const fake = watcher as unknown as FSWatcher;
    fake._readdirp(root);
    const dir = path.join(root, 'waiting');
    ignored(dir, directory);
    await tick();
    expect(watcher.add).not.toHaveBeenCalled();
    if (terminal === 'stop') stopProjectWatchers();
    else if (terminal === 'error') stream.emit('error', new Error('provider stream failed'));
    else stream.emit('close');
    await tick();
    if (terminal === 'stop') {
      stream.emit('close');
      expect(watcher.add).not.toHaveBeenCalled();
    } else expect(watcher.add).toHaveBeenCalledWith(dir);
    expect(stream.listenerCount('close')).toBe(0);
    expect(stream.listenerCount('error')).toBe(0);
    expect(stream.listenerCount('end')).toBe(0);
  });

  it('caches repository exclusions and enforces original-root depth on re-added directories', async () => {
    vi.spyOn(fs, 'accessSync').mockImplementation(() => { throw new Error('must not block main'); });
    const access = vi.spyOn(fs.promises, 'access').mockResolvedValue(undefined);
    await watchProject(root, 1);
    const repo = path.join(root, 'repo');
    expect(ignored(repo, directory)).toBe(true);
    await vi.waitFor(() => expect(access).toHaveBeenCalledTimes(1));
    await tick();
    expect(ignored(repo)).toBe(true);
    expect(ignored(repo, directory)).toBe(true);
    expect(watcher.add).not.toHaveBeenCalled();
    const tooDeep = path.join(root, ...Array.from({ length: 7 }, (_, i) => `d${i}`));
    expect(ignored(tooDeep, directory)).toBe(true);
    expect(ignored(path.join(tooDeep, 'file.txt'), file)).toBe(true);
    expect(access).toHaveBeenCalledTimes(1);
  });
});

describe('a watched folder, end to end', () => {
  let root: string;
  let events: ExternalChangeEvent[];
  let probes: ExternalChangeEvent[];
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // Only before a negative assertion, after a positive signal proved delivery (stability is 500ms).
  const settle = () => wait(1200);
  // WHY signals, not sleeps: macOS only starts delivering after chokidar's 'ready', and awaitWriteFinish folds a quick
  // second write into the pending 'add'. Each case proves the watch is live (untilLive), then waits for its event.
  const PROBE = /(^|\/)watch-probe-\d+\.txt$/;
  const record = (evt: ExternalChangeEvent) => (PROBE.test(evt.artifactId ?? '') ? probes : events).push(evt);
  let probeSeq = 0;
  const PROBE_REWRITE_MS = 2500;
  const PROBE_DEADLINE_MS = 12_500;
  async function untilLive(dir: string): Promise<void> {
    const names = new Set<string>();
    const landed = () => probes.some((e) => names.has((e.artifactId ?? '').split('/').pop() ?? ''));
    const deadline = performance.now() + PROBE_DEADLINE_MS;
    for (let attempt = 0; performance.now() < deadline; attempt++) {
      // A fresh path per retry: rewriting one pending path would keep postponing chokidar's stability clock.
      const name = `watch-probe-${probeSeq++}.txt`;
      names.add(name);
      await fs.promises.writeFile(path.join(dir, name), `probe attempt ${attempt}`);
      const rewriteAt = performance.now() + PROBE_REWRITE_MS;
      while (performance.now() < rewriteAt) { if (landed()) return; await wait(25); }
    }
    throw new Error(`no event from a watch on ${dir} within ${PROBE_DEADLINE_MS}ms`);
  }
  const seen = (check: () => void) => vi.waitFor(check);
  const ids = () => events.map((e) => e.artifactId);
  const saw = (id: string, kind: string) => events.some((e) => e.artifactId === id && e.kind === kind);
  const write = (...parts: string[]) => fs.promises.writeFile(path.join(root, ...parts.slice(0, -1)), parts[parts.length - 1]);
  /** Hold the "is this a nested repo?" check for one directory until released. */
  function blockProbe(dir: string) {
    const access = fs.promises.access.bind(fs.promises);
    let release!: () => void;
    const blocked = new Promise<void>((_r, reject) => { release = () => reject(new Error('ENOENT')); });
    const spy = vi.spyOn(fs.promises, 'access').mockImplementation((p, mode) => p === path.join(dir, '.git') ? blocked : access(p, mode));
    return { spy, release: () => { release(); }, done: () => { release(); spy.mockRestore(); } };
  }

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-watch-'));
    events = []; probes = [];
    initProjectWatchers(record);
    __setWatchGraceMsForTest(100); // shipped grace is 60s; shortening it changes nothing asserted
  });
  afterEach(async () => {
    __resetProjectWatchersForTest();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('reports outside edits as external, names tracked files by their saved id, and tells only that folder\'s viewers', async () => {
    await fs.promises.mkdir(path.join(root, '.youcoded'), { recursive: true });
    await fs.promises.writeFile(path.join(root, '.youcoded/artifacts.json'),
      JSON.stringify({ artifacts: [{ id: 'art_123', kind: 'internal', path: 'tracked.md' }], manualIncludes: [] }));
    const delivered: number[][] = [];
    initProjectWatchers((evt, subscriberIds) => { record(evt); delivered.push(subscriberIds); });
    expect((await watchProject(root, 7)).ok).toBe(true);
    await watchProject(root, 9);
    const other = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-watch-other-'));
    try {
      await watchProject(other, 11);
      await untilLive(root);
      await write('a.ts', 'one');
      await seen(() => expect(saw('a.ts', 'add')).toBe(true)); // the add must be OUT before the second write or chokidar merges them
      await write('a.ts', 'two');
      await seen(() => expect(saw('a.ts', 'edit')).toBe(true));
      await write('tracked.md', 'external change');
      await seen(() => expect(ids()).toContain('art_123'));
      for (const e of events) expect(e.by).toBe('external');
      expect(ids()).not.toContain('tracked.md'); // the sidecar id replaces the path, or the open file never matches
      for (const d of delivered) expect([...d].sort()).toEqual([7, 9]);
    } finally { await fs.promises.rm(other, { recursive: true, force: true }); }
  });

  it('stays quiet about the app\'s own saves, and about startup files that were already there', async () => {
    const initial = path.join(root, 'initial', 'child');
    await fs.promises.mkdir(initial, { recursive: true });
    await fs.promises.writeFile(path.join(initial, 'existing.txt'), 'initial bytes');
    // WHY settle (settle: a precondition, not a wait for an event): macOS file events are delivered with a short
    // delay, so a file written a moment BEFORE the watch starts can still be reported as a change after it
    // (red on the macOS CI shard). Let that delay pass so "already there at startup" really is already there.
    await settle();
    await watchProject(root, 1);
    await untilLive(initial);
    const p = path.join(root, 'b.md');
    noteOwnWrite(p);
    await fs.promises.writeFile(p, 'saved by the app');
    await settle(); // live signal first; neither the existing file nor our own save may show up
    expect(events).toEqual([]);
  });

  it('watches folders created later, including files already inside them, and a root that is itself a git repo', async () => {
    await fs.promises.mkdir(path.join(root, '.git'), { recursive: true }); // silent and total if the nested-repo rule hit the root
    await watchProject(root, 1);
    await untilLive(root);
    const dir = path.join(root, 'new-folder');
    await fs.promises.mkdir(dir);
    await untilLive(dir);
    await fs.promises.writeFile(path.join(dir, 'new.txt'), 'one');
    await seen(() => expect(saw('new-folder/new.txt', 'add')).toBe(true));
    await fs.promises.writeFile(path.join(dir, 'new.txt'), 'two');
    await seen(() => expect(saw('new-folder/new.txt', 'edit')).toBe(true));
    // A folder that fills up while its nested-repo check is still pending: files are reported once, excluded ones never.
    const populated = path.join(root, 'populated');
    const gate = blockProbe(populated);
    try {
      await fs.promises.mkdir(populated);
      await seen(() => expect(gate.spy).toHaveBeenCalledWith(path.join(populated, '.git')));
      await fs.promises.mkdir(path.join(populated, 'child'));
      await fs.promises.writeFile(path.join(populated, 'one.txt'), 'only write');
      await fs.promises.writeFile(path.join(populated, 'child', 'two.txt'), 'only write');
      await fs.promises.mkdir(path.join(populated, 'repo', '.git'), { recursive: true });
      await fs.promises.writeFile(path.join(populated, 'repo', 'excluded.txt'), 'nested repo');
      await fs.promises.writeFile(path.join(populated, 'excluded.tmp'), 'atomic temp');
      gate.release();
      await seen(() => { expect(saw('populated/one.txt', 'add')).toBe(true); expect(saw('populated/child/two.txt', 'add')).toBe(true); });
      await settle(); // positive signals first, then the excluded paths
      expect(ids()).not.toContain('populated/repo/excluded.txt');
      expect(ids()).not.toContain('populated/excluded.tmp');
    } finally { gate.done(); }
  });

  it('skips nested repos (but not their siblings), and stops at the original depth even for folders added late', async () => {
    const nested = path.join(root, 'vendored');
    await fs.promises.mkdir(path.join(nested, 'src'), { recursive: true });
    await fs.promises.writeFile(path.join(nested, '.git'), 'gitdir: /elsewhere'); // worktree form
    const clone = path.join(root, 'clone');
    await fs.promises.mkdir(path.join(clone, '.git'), { recursive: true });
    const sibling = path.join(root, 'mine');
    const atLimit = path.join(root, 'a', 'b', 'c', 'd', 'e', 'f');
    const beyond = path.join(atLimit, 'g');
    await fs.promises.mkdir(sibling, { recursive: true });
    await fs.promises.mkdir(beyond, { recursive: true });
    await watchProject(root, 1);
    await untilLive(sibling);
    await untilLive(atLimit);
    await fs.promises.writeFile(path.join(nested, 'src/inside.ts'), 'nested repo');
    await fs.promises.writeFile(path.join(clone, 'inside.ts'), 'nested clone');
    await fs.promises.writeFile(path.join(beyond, 'hidden.txt'), 'beyond original depth');
    await fs.promises.writeFile(path.join(atLimit, 'visible.txt'), 'at original depth');
    await fs.promises.writeFile(path.join(sibling, 'outside.ts'), 'my own tree');
    await seen(() => { expect(ids()).toContain('mine/outside.ts'); expect(ids()).toContain('a/b/c/d/e/f/visible.txt'); });
    await settle(); // the excluded writes went first; give them their window to (wrongly) appear
    for (const bad of ['vendored/src/inside.ts', 'clone/inside.ts', 'a/b/c/d/e/f/g/hidden.txt']) expect(ids()).not.toContain(bad);
  });

  it('keeps the root live while one folder\'s check is stuck, then watches that folder too', async () => {
    const dir = path.join(root, 'cloud-folder');
    await fs.promises.mkdir(dir);
    const gate = blockProbe(dir);
    try {
      await watchProject(root, 1);
      await seen(() => expect(gate.spy).toHaveBeenCalledWith(path.join(dir, '.git')));
      await untilLive(root);
      await write('responsive.txt', 'still live');
      await seen(() => expect(ids()).toContain('responsive.txt'));
      gate.release();
      await untilLive(dir);
      await fs.promises.writeFile(path.join(dir, 'ordinary.txt'), 'one');
      await seen(() => expect(saw('cloud-folder/ordinary.txt', 'add')).toBe(true));
    } finally { gate.done(); }
  });

  it('counts viewers: survives one leaving, stops after the last plus a short grace, and drops a closed window', async () => {
    await watchProject(root, 1);
    await watchProject(root, 2);
    unwatchProject(root, 1);
    await untilLive(root);
    await write('c.txt', 'still watched');
    await seen(() => expect(events.length).toBeGreaterThan(0));
    events = [];
    unwatchProject(root, 2);
    await wait(400); // grace (100ms here) then the async close
    await write('d.txt', 'nobody watching');
    // A renderer that died while holding two hosts on the same folder releases both.
    await watchProject(root, 7);
    await watchProject(root, 7);
    dropSubscriber(7);
    await wait(400);
    await write('e.txt', 'renderer is gone');
    await settle();
    expect(events).toEqual([]);
  });

  it('reuses a watch when someone returns inside the grace, even mid-way through the first scan', async () => {
    __setWatchGraceMsForTest(10_000);
    const before = __watchersStartedForTest();
    await watchProject(root, 1);
    for (let i = 0; i < 3; i++) { unwatchProject(root, 1); await watchProject(root, 1); }
    expect(__watchersStartedForTest() - before).toBe(1);
    // Leaving DURING the first scan must not discard it and start a second one.
    const other = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-mid-'));
    try {
      const first = watchProject(other, 1); // deliberately not awaited
      unwatchProject(other, 1);
      const second = watchProject(other, 1);
      await Promise.all([first, second]);
      expect(__watchersStartedForTest() - before).toBe(2);
    } finally { stopProjectWatchers(); await fs.promises.rm(other, { recursive: true, force: true }); }
  });

  it('parks at most four unwatched folders, closing the oldest', async () => {
    __setWatchGraceMsForTest(10_000); // inotify handles are capped per user
    const roots: string[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-cap-'));
      roots.push(r);
      await watchProject(r, 1);
      unwatchProject(r, 1); // straight into the grace
    }
    await wait(200); // closes are async
    await untilLive(roots[5]); // proven first, so the silence below is not "nothing is watching"
    events = [];
    await fs.promises.writeFile(path.join(roots[0], 'a.txt'), 'evicted');
    await fs.promises.writeFile(path.join(roots[1], 'a.txt'), 'evicted');
    await settle();
    expect(events).toEqual([]);
    await fs.promises.writeFile(path.join(roots[5], 'b.txt'), 'still parked');
    await seen(() => expect(events.length).toBeGreaterThan(0));
    for (const r of roots) await fs.promises.rm(r, { recursive: true, force: true });
  });

  it.each(['startup', 'live', 'stopped'] as const)('orders deferred directory adds after their parent snapshot (%s)', async (phase) => {
    const scanRoot = phase === 'live' ? path.join(root, 'populated-parent') : root;
    const staging = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-snapshot-'));
    await fs.promises.mkdir(path.join(staging, 'early'));
    await fs.promises.mkdir(path.join(staging, 'late'));
    await fs.promises.writeFile(path.join(staging, 'late', 'startup.txt'), 'already existed');
    const early = path.join(scanRoot, 'early');
    const late = path.join(scanRoot, 'late');
    let releaseRoot!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRoot = resolve; });
    let probeSettled = false;
    let enumerationFinished = false;
    const access = fs.promises.access.bind(fs.promises);
    const probes = vi.spyOn(fs.promises, 'access').mockImplementation((p, mode) =>
      access(p, mode).finally(() => {
        if (path.resolve(String(p)) === path.resolve(early, '.git')) probeSettled = true;
      }));
    const readdirp = FSWatcher.prototype._readdirp;
    let heldRoot = false;
    // Faithful filtered snapshot: only delay END, never re-filter or invent data.
    // A fast metadata probe can finish while an OS directory stream remains open.
    const streams = vi.spyOn(FSWatcher.prototype, '_readdirp').mockImplementation(function (this: FSWatcher, dir, options) {
      const source = readdirp.call(this, dir, options);
      if (path.resolve(dir) !== path.resolve(scanRoot) || heldRoot || !source) return source;
      heldRoot = true;
      const held = new PassThrough({ objectMode: true });
      source.on('data', (entry) => held.write(entry));
      source.on('error', (error) => held.destroy(error));
      source.on('end', () => {
        enumerationFinished = true;
        void gate.then(() => held.end());
      });
      return held as unknown as ReturnType<typeof readdirp>;
    });
    const watch = chokidar.watch.bind(chokidar);
    let ready = false;
    let watcher!: FSWatcher;
    const removals: string[] = [];
    const factory = vi.spyOn(chokidar, 'watch').mockImplementation((paths, options) => {
      watcher = watch(paths, options);
      watcher.once('ready', () => { ready = true; });
      watcher.on('unlinkDir', (dir) => removals.push(path.resolve(dir)));
      return watcher;
    });
    let starting: Promise<unknown> | undefined;
    let startFinished = false;
    try {
      if (phase === 'live') {
        await watchProject(root, 1);
        await untilLive(root);
        await fs.promises.rename(staging, scanRoot);
      } else {
        await fs.promises.rename(path.join(staging, 'early'), early);
        await fs.promises.rename(path.join(staging, 'late'), late);
        starting = watchProject(root, 1).finally(() => { startFinished = true; });
      }
      await seen(() => { expect(enumerationFinished).toBe(true); expect(probeSettled).toBe(true); });
      await tick(); // drain probe continuations
      expect(Object.keys(watcher.getWatched()).map((dir) => path.resolve(dir))).not.toContain(path.resolve(early));
      expect(ready).toBe(phase === 'live');
      if (phase === 'stopped') {
        stopProjectWatchers();
        await seen(() => { expect(startFinished).toBe(true); expect(watcher.closed).toBe(true); });
        expect(await starting).toEqual({ ok: false });
        releaseRoot();
        await tick();
        expect(Object.keys(watcher.getWatched())).toEqual([]);
        return;
      }
      releaseRoot();
      if (starting) { await seen(() => expect(startFinished).toBe(true)); await starting; }
      await untilLive(late);
      await settle(); // late directory is live; settle for unwanted startup adds
      // WHY: ignoreInitial suppresses discovery ADDs, not native CHANGE events.
      // macOS can deliver an edit during setup; suppressing it in production
      // would hide a real concurrent edit. The ready assertion above and this
      // add-only assertion pin the startup-discovery regression precisely.
      if (phase === 'startup') expect(events.filter((event) => event.kind === 'add')).toEqual([]);
      else await seen(() => expect(events.some((event) => event.kind === 'add' && event.artifactId === 'populated-parent/late/startup.txt')).toBe(true));
      expect(removals).not.toContain(path.resolve(early));
      expect(removals).not.toContain(path.resolve(late));
    } finally {
      releaseRoot();
      stopProjectWatchers();
      factory.mockRestore();
      streams.mockRestore();
      probes.mockRestore();
      await fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 5 });
    }
  });

});

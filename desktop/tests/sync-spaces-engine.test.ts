import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { SpaceSyncEngine, isOutOfWatchScope } from '../src/main/sync-spaces/engine';
import { ManagedRoots } from '../src/main/sync-spaces/managed-roots';
import { GitTransport } from '../src/main/sync-spaces/git-transport';
import type { PullResult, PushResult, SpaceVersion, SyncSpace, SyncTransport, SpaceSyncEvent } from '../src/main/sync-spaces/types';
import { REPO_REPAIR_FAILED_ERROR_CODE } from '../src/main/sync-error-classifier';
import type { FSWatcher } from 'chokidar';

// Record real chokidar watchers: "nothing synced after N ms" cannot prove a path is
// unwatched, because awaitWriteFinish holds events 500 ms.
const created = vi.hoisted(() => [] as FSWatcher[]);
vi.mock('chokidar', async (importOriginal) => {
  const mod: any = await importOriginal();
  const watch = (...args: any[]) => { const w = mod.default.watch(...args); created.push(w); return w; };
  return { ...mod, default: { ...mod.default, watch }, watch };
});
/** Every path the most recently created watcher holds, relative to `root`. */
function watchedUnder(root: string): Set<string> {
  const out = new Set<string>();
  const w = created[created.length - 1];
  for (const [dir, names] of Object.entries(w.getWatched())) {
    for (const n of names) {
      const rel = path.relative(root, path.join(dir, n)).split(path.sep).join('/');
      if (rel && !rel.startsWith('..')) out.add(rel);
    }
  }
  return out;
}

/** Resolves once `watcher` reports a write under `root`: on macOS chokidar's 'ready' can fire
 *  before the OS watch is armed and drop early writes, so the probe is rewritten. */
async function untilWatcherLive(watcher: FSWatcher, root: string): Promise<void> {
  const probe = path.join(root, '.yc-watch-probe');
  let landed = false;
  const onEvent = (_e: string, p: string) => { if (p === probe) landed = true; };
  watcher.on('all', onEvent);
  try {
    const deadline = Date.now() + WAIT_MS;
    for (let attempt = 0; !landed && Date.now() < deadline; attempt++) {
      fs.writeFileSync(probe, String(attempt));
      const rewriteAt = Date.now() + 2_500;
      while (!landed && Date.now() < rewriteAt) await new Promise(r => setTimeout(r, 25));
    }
  } finally {
    watcher.off('all', onEvent);
  }
  if (!landed) throw new Error(`watcher never reported a write under ${root}`);
}

function fakeTransport(): SyncTransport & { pushes: string[]; pulls: string[] } {
  const t: any = {
    pushes: [] as string[], pulls: [] as string[],
    init: vi.fn(async () => {}),
    hasRemote: vi.fn(async () => true),
    setRemote: vi.fn(async () => {}),
    push: vi.fn(async (s: SyncSpace) => { t.pushes.push(s.id); return { pushed: true, oversize: [] }; }),
    pull: vi.fn(async (s: SyncSpace) => { t.pulls.push(s.id); return { updated: false, conflictCopies: [] }; }),
    history: vi.fn(async () => []),
  };
  return t;
}

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-eng-')); });
afterEach(() => {
  // Windows releases chokidar/git handles asynchronously after close() —
  // retry the temp-dir removal instead of flaking on EPERM/ENOTEMPTY.
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// Real filesystem events: wall-clock scales with load. One ceiling per file; an inline third
// argument on it() silently overrides vi.setConfig.
const WAIT_MS = 60_000;

// Also required: without it the default 5 s testTimeout caps every vi.waitFor above.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

describe('SpaceSyncEngine', () => {
  it('debounces file changes into one sync (pull then push)', async () => {
    const t = fakeTransport();
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { debounceMs: 150, pollMs: 0, onEvent: e => events.push(e) });
    const space: SyncSpace = { id: 'project:x', kind: 'project', root: tmp };
    await engine.addSpace(space);
    fs.writeFileSync(path.join(tmp, 'a.md'), '1');
    fs.writeFileSync(path.join(tmp, 'b.md'), '2');
    await vi.waitFor(() => expect(t.pushes.length).toBe(1), { timeout: WAIT_MS });
    expect(t.pulls.length).toBe(1);                 // pull-before-push ordering
    expect(events.some(e => e.type === 'synced')).toBe(true);
    await engine.stop();
  });


  // addSpace() syncs once by design, so only a write after that sync proves watching works.
  it('syncs a change made after the startup sync has landed', async () => {
    const t = fakeTransport();
    const engine = new SpaceSyncEngine(t, { debounceMs: 100, pollMs: 0, onEvent: () => {} });
    await engine.addSpace({ id: 'project:x', kind: 'project', root: tmp });
    await drainStartupSync(t);
    fs.writeFileSync(path.join(tmp, 'later.md'), 'written after the watch is armed');
    await vi.waitFor(() => expect(t.pushes.length).toBe(1), { timeout: WAIT_MS });
    await engine.stop();
  });

// Let addSpace()'s scheduled startup sync land first, or "this change caused NO sync" is
// really asserting the reconcile away.
async function drainStartupSync(t: { pushes: unknown[] }): Promise<void> {
  await vi.waitFor(() => expect(t.pushes.length).toBe(1), { timeout: WAIT_MS });
  t.pushes.length = 0;
}

  it('ignores changes under .youcoded/ and node_modules/', async () => {
    const t = fakeTransport();
    const engine = new SpaceSyncEngine(t, { debounceMs: 100, pollMs: 0, onEvent: () => {} });
    await engine.addSpace({ id: 'project:x', kind: 'project', root: tmp });
    // A macOS write made before the watch is armed is never reported, and these wait on a report.
    await untilWatcherLive(created[created.length - 1], tmp);
    fs.mkdirSync(path.join(tmp, '.youcoded'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.youcoded', 'sync.log'), 'x');
    fs.mkdirSync(path.join(tmp, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'node_modules', 'y.js'), 'x');
    fs.writeFileSync(path.join(tmp, 'control.md'), 'x');
    // Created last, so once it is watched the watcher has seen the rest.
    await vi.waitFor(() => expect(watchedUnder(tmp).has('control.md')).toBe(true), { timeout: WAIT_MS });
    const watched = watchedUnder(tmp);
    expect(watched.has('.youcoded')).toBe(false);
    expect(watched.has('node_modules')).toBe(false);
    await engine.stop();
  });

  it('ignores the ephemeral *.json.lock dirs cas-write creates', async () => {
    const t = fakeTransport();
    const engine = new SpaceSyncEngine(t, { debounceMs: 100, pollMs: 0, onEvent: () => {} });
    await engine.addSpace({ id: 'personal', kind: 'personal', root: tmp });
    await drainStartupSync(t);
    // cas-write.ts's mkdir lock (`<file>.json.lock`) is removed within ms; chokidar racing the
    // rmdir on Windows throws EPERM and showed "Couldn't sync".
    fs.mkdirSync(path.join(tmp, 'e4b946bb-f310-4499-b677-e6c890453ca5.json.lock'), { recursive: true });
    await new Promise(r => setTimeout(r, 500));
    expect(t.pushes.length).toBe(0);
    await engine.stop();
  });

  it('still syncs real lockfiles a user keeps in a project (Cargo.lock)', async () => {
    const t = fakeTransport();
    const engine = new SpaceSyncEngine(t, { debounceMs: 100, pollMs: 0, onEvent: () => {} });
    await engine.addSpace({ id: 'project:x', kind: 'project', root: tmp });
    // The lock-dir ignore is scoped to `.json.lock` precisely so real lockfiles
    // (Cargo.lock, Gemfile.lock, poetry.lock) keep triggering an instant sync.
    fs.writeFileSync(path.join(tmp, 'Cargo.lock'), 'x');
    await vi.waitFor(() => expect(t.pushes.length).toBe(1), { timeout: WAIT_MS });
    await engine.stop();
  });

  it('does not watch folders the transport says never sync', async () => {
    const t: any = fakeTransport();
    t.ignoredDirs = vi.fn(async () => ['data/cache']);
    fs.mkdirSync(path.join(tmp, 'data', 'cache'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'data', 'cache', 'chunk.bin'), 'x');
    fs.writeFileSync(path.join(tmp, 'data', 'notes.md'), 'x');
    const engine = new SpaceSyncEngine(t, { debounceMs: 100, pollMs: 0, onEvent: () => {} });
    await engine.addSpace({ id: 'project:x', kind: 'project', root: tmp });
    // After 'ready' the initial scan is complete — no waiting needed.
    const watched = watchedUnder(tmp);
    expect(watched.has('data/notes.md')).toBe(true);   // the sibling that syncs
    expect(watched.has('data/cache')).toBe(false);
    expect(watched.has('data/cache/chunk.bin')).toBe(false);
    await engine.stop();
  });

  it('does not watch a default-ignored folder created after startup (a new .venv)', async () => {
    const t = fakeTransport();
    const engine = new SpaceSyncEngine(t, { debounceMs: 100, pollMs: 0, onEvent: () => {} });
    await engine.addSpace({ id: 'project:x', kind: 'project', root: tmp });
    // A macOS write made before the watch is armed is never reported, and these wait on a report.
    await untilWatcherLive(created[created.length - 1], tmp);
    fs.mkdirSync(path.join(tmp, '.venv', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.venv', 'lib', 'site.py'), 'x');
    fs.mkdirSync(path.join(tmp, 'control'));
    await vi.waitFor(() => expect(watchedUnder(tmp).has('control')).toBe(true), { timeout: WAIT_MS });
    expect(watchedUnder(tmp).has('.venv')).toBe(false);
    await engine.stop();
  });

  // A rebuild re-reads the whole project (about a second of CPU on a large one), so it must not happen
  // just because a new ignored folder turned up.
  it('stops watching a folder that turns out to be ignored, without re-reading the project', async () => {
    const t: any = fakeTransport();
    let ignored: string[] = [];
    t.ignoredDirs = vi.fn(async () => ignored);
    const engine = new SpaceSyncEngine(t, { debounceMs: 100, pollMs: 0, onEvent: () => {} });
    await engine.addSpace({ id: 'project:x', kind: 'project', root: tmp });
    await drainStartupSync(t);
    const before = created.length;
    const watcher = created[before - 1];
    await untilWatcherLive(watcher, tmp);
    // A custom-named venv: no default rule knows it, only the project's .gitignore does. Learned only after
    // the watcher has taken it, as happens with a build that writes before the next sync.
    fs.mkdirSync(path.join(tmp, '.venv-rocm', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.venv-rocm', 'lib', 'torch.so'), 'x');
    await vi.waitFor(() => expect(watchedUnder(tmp).has('.venv-rocm/lib/torch.so')).toBe(true), { timeout: WAIT_MS });
    ignored = ['.venv-rocm'];
    fs.mkdirSync(path.join(tmp, 'trigger'));
    await vi.waitFor(() => expect(watchedUnder(tmp).has('.venv-rocm/lib/torch.so')).toBe(false), { timeout: WAIT_MS });
    expect(watchedUnder(tmp).has('.venv-rocm')).toBe(false);
    const held = [...(watcher as unknown as { _closers: Map<string, unknown> })._closers.keys()];
    expect(held.filter(p => p.includes('.venv-rocm'))).toEqual([]);   // no OS watch left inside it
    // Nothing in it is reported any more; a normal file still is.
    const seen: string[] = [];
    watcher.on('all', (_e: string, p: string) => seen.push(path.relative(tmp, p)));
    fs.writeFileSync(path.join(tmp, '.venv-rocm', 'lib', 'torch.so'), 'xx');
    fs.writeFileSync(path.join(tmp, '.venv-rocm', 'new.so'), 'x');
    fs.writeFileSync(path.join(tmp, 'trigger', 'a.md'), 'x');
    await vi.waitFor(() => expect(seen).toContain(path.join('trigger', 'a.md')), { timeout: WAIT_MS });
    expect(seen.filter(p => p.startsWith('.venv-rocm'))).toEqual([]);
    expect(created.length).toBe(before);
    expect(watcher.closed).toBe(false);

    // The folder is deleted (so git stops listing it): still no rebuild, and a new one of that name is watched.
    ignored = [];
    fs.rmSync(path.join(tmp, '.venv-rocm'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'trigger2'));
    // WHY the engine's own list, not the mock's call count: it applies the answer after a disk check, and a folder
    // recreated during that check counts as one that stopped being ignored (a rebuild, not what is tested here).
    await vi.waitFor(() => expect((engine as any).states.get('project:x').ignoredDirs.size).toBe(0), { timeout: WAIT_MS });
    fs.mkdirSync(path.join(tmp, '.venv-rocm'));
    fs.writeFileSync(path.join(tmp, '.venv-rocm', 'now-synced.md'), 'x');
    await vi.waitFor(() => expect(seen).toContain(path.join('.venv-rocm', 'now-synced.md')), { timeout: WAIT_MS });
    expect(created.length).toBe(before);
    await engine.stop();
  });

  it('re-reads the project when a folder that is still there stops being ignored', async () => {
    const t: any = fakeTransport();
    let ignored = ['data'];
    t.ignoredDirs = vi.fn(async () => ignored);
    fs.mkdirSync(path.join(tmp, 'data'));
    fs.writeFileSync(path.join(tmp, 'data', 'old.md'), 'x');
    const engine = new SpaceSyncEngine(t, { debounceMs: 100, pollMs: 0, onEvent: () => {} });
    await engine.addSpace({ id: 'project:x', kind: 'project', root: tmp });
    await drainStartupSync(t);
    const before = created.length;
    await untilWatcherLive(created[before - 1], tmp);
    ignored = [];
    fs.mkdirSync(path.join(tmp, 'trigger'));
    await vi.waitFor(() => expect(created.length).toBe(before + 1), { timeout: WAIT_MS });
    await vi.waitFor(() => expect(watchedUnder(tmp).has('data/old.md')).toBe(true), { timeout: WAIT_MS });
    expect(created[before - 1].closed).toBe(true);     // the old watcher's handles are released
    await engine.stop();
  });

  it('a space over the watch budget syncs on the poll only and says so once', async () => {
    const t = fakeTransport();
    const events: SpaceSyncEvent[] = [];
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(tmp, `f${i}.md`), 'x');
    const engine = new SpaceSyncEngine(t, { debounceMs: 100, pollMs: 0, watchBudget: 5, onEvent: e => events.push(e) });
    const space: SyncSpace = { id: 'project:x', kind: 'project', root: tmp };
    await engine.addSpace(space);
    const notices = events.filter(e => e.type === 'notice');
    expect(notices).toHaveLength(1);
    expect((notices[0] as any).message).toContain(`${path.basename(tmp)} is very large`);
    expect(created[created.length - 1].closed).toBe(true);  // no live watcher holds OS watches…
    await drainStartupSync(t);
    await engine.syncSpace(space);
    expect(t.pushes.length).toBe(1);               // …but the poll path still syncs the space
    await engine.stop();
  });

  it('a space that grows past the watch budget drops to the poll', async () => {
    const t = fakeTransport();
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { debounceMs: 100, pollMs: 0, watchBudget: 5, onEvent: e => events.push(e) });
    await engine.addSpace({ id: 'project:x', kind: 'project', root: tmp });
    expect(events.some(e => e.type === 'notice')).toBe(false);
    await untilWatcherLive(created[created.length - 1], tmp);
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(tmp, `f${i}.md`), 'x');
    await vi.waitFor(() => expect(events.filter(e => e.type === 'notice')).toHaveLength(1), { timeout: WAIT_MS });
    await vi.waitFor(() => expect(created[created.length - 1].closed).toBe(true), { timeout: WAIT_MS });
    await engine.stop();
  });

  it('a space pushed over the budget by a folder that turns out to be ignored goes back to live watching', async () => {
    const t: any = fakeTransport();
    let ignored: string[] = [];
    t.ignoredDirs = vi.fn(async () => ignored);
    const events: SpaceSyncEvent[] = [];
    // Debounce longer than awaitWriteFinish (500 ms), so events exceed the budget BEFORE the
    // sync; otherwise the refresh rebuilds a live watcher.
    const engine = new SpaceSyncEngine(t, { debounceMs: 2_000, pollMs: 0, watchBudget: 5, onEvent: e => events.push(e) });
    await engine.addSpace({ id: 'project:x', kind: 'project', root: tmp });
    const first = created[created.length - 1];
    await untilWatcherLive(first, tmp);
    // Only the project's .gitignore knows this folder, and its files arrive
    // faster than the post-sync refresh can learn that.
    ignored = ['.venv-rocm'];
    fs.mkdirSync(path.join(tmp, '.venv-rocm'));
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(tmp, '.venv-rocm', `m${i}.py`), 'x');
    await vi.waitFor(() => expect(events.some(e => e.type === 'notice')).toBe(true), { timeout: WAIT_MS }); // dropped to the poll…
    expect(first.closed).toBe(true);
    await vi.waitFor(() => {
      const latest = created[created.length - 1];
      expect(latest).not.toBe(first);
      expect(latest.closed).toBe(false);                                                 // …then re-armed
    }, { timeout: WAIT_MS });
    expect(watchedUnder(tmp).has('.venv-rocm')).toBe(false);
    await engine.stop();
  });

  // All spaces at once is ~17 git starts each in one instant, each holding the main thread.
  it('a poll starts the spaces one after another across the period, not all at once', async () => {
    const t = fakeTransport();
    const timers = vi.spyOn(globalThis, 'setInterval');
    const engine = new SpaceSyncEngine(t, { debounceMs: 600_000, pollMs: 120_000, onEvent: () => {} });
    const tick = timers.mock.calls.find(c => c[1] === 120_000)![0] as () => void;
    timers.mockRestore();
    const ids = ['project:a', 'project:b', 'project:c', 'project:d'];
    for (const id of ids) {
      const root = path.join(tmp, id.slice(-1)); fs.mkdirSync(root);
      await engine.addSpace({ id, kind: 'project', root });
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(t.pulls).toEqual(['project:a']);
      for (let n = 2; n <= ids.length; n++) {
        await vi.advanceTimersByTimeAsync(30_000);
        expect(t.pulls).toEqual(ids.slice(0, n));
      }
    } finally { vi.useRealTimers(); }
    await engine.stop();
  });

  it('poll timer pulls without local changes', async () => {
    const t = fakeTransport();
    const engine = new SpaceSyncEngine(t, { debounceMs: 5000, pollMs: 120, onEvent: () => {} });
    await engine.addSpace({ id: 'personal', kind: 'personal', root: tmp });
    await vi.waitFor(() => expect(t.pulls.length).toBeGreaterThanOrEqual(1), { timeout: WAIT_MS });
    await engine.stop();
  });

  it('single-flight: overlapping sync requests coalesce into exactly one rerun', async () => {
    const t = fakeTransport();
    // Make the FIRST pull hang until we release it, so we can pile up sync
    // requests while a sync is genuinely in flight.
    let releaseFirstPull: () => void = () => {};
    let firstPull = true;
    (t.pull as any).mockImplementation(async (s: SyncSpace) => {
      t.pulls.push(s.id);
      if (firstPull) {
        firstPull = false;
        await new Promise<void>(r => { releaseFirstPull = r; });
      }
      return { updated: false, conflictCopies: [] };
    });
    const engine = new SpaceSyncEngine(t, { debounceMs: 60_000, pollMs: 0, onEvent: () => {} });
    const space: SyncSpace = { id: 'project:x', kind: 'project', root: tmp };
    await engine.addSpace(space);
    const first = engine.syncSpace(space);                       // starts, blocks inside pull
    await vi.waitFor(() => expect(t.pulls.length).toBe(1), { timeout: WAIT_MS });
    void engine.syncSpace(space);                                // mid-sync: sets the rerun flag
    void engine.syncSpace(space);                                // mid-sync again: must NOT queue a second rerun
    releaseFirstPull();
    await first;
    // Exactly two syncs total: the original + one coalesced rerun.
    await vi.waitFor(() => expect(t.pushes.length).toBe(2), { timeout: WAIT_MS });
    await new Promise(r => setTimeout(r, 300));                  // settle: no third sync sneaks in
    expect(t.pushes.length).toBe(2);
    expect(t.pulls.length).toBe(2);
    await engine.stop();
  });

  // "Try again" shows "Syncing…" until this resolves, so it must cover the queued follow-up.
  it('a request made mid-sync resolves only after the follow-up sync it queued has finished', async () => {
    const t = fakeTransport();
    // Every pull waits for its own release, so each run can be held open.
    const releases: Array<() => void> = [];
    t.pull = vi.fn(async (s: SyncSpace) => {
      t.pulls.push(s.id);
      await new Promise<void>(r => { releases.push(r); });
      return { updated: false, conflictCopies: [] };
    });
    const engine = new SpaceSyncEngine(t, { debounceMs: 60_000, pollMs: 0, onEvent: () => {} });
    const space: SyncSpace = { id: 'project:x', kind: 'project', root: tmp };
    await engine.addSpace(space);
    const first = engine.syncSpace(space);
    await vi.waitFor(() => expect(releases.length).toBe(1), { timeout: WAIT_MS });
    let retryDone = false;
    const retry = engine.syncSpace(space).then(() => { retryDone = true; });
    releases[0]();
    await first;
    // The follow-up run is now in flight, held inside its pull.
    await vi.waitFor(() => expect(releases.length).toBe(2), { timeout: WAIT_MS });
    expect(retryDone).toBe(false);
    releases[1]();
    await retry;
    expect(t.pushes.length).toBe(2);
    await engine.stop();
  });

  it('reports each over-limit file once per launch, not on every sync', async () => {
    const t = fakeTransport();
    t.push = vi.fn(async (s: SyncSpace) => { t.pushes.push(s.id); return { pushed: true, oversize: ['chat.jsonl'] }; });
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { debounceMs: 60_000, pollMs: 0, onEvent: e => events.push(e) });
    const space: SyncSpace = { id: 'personal', kind: 'personal', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space);
    await engine.syncSpace(space);
    t.push = vi.fn(async () => ({ pushed: true, oversize: ['chat.jsonl', 'other.jsonl'] }));
    await engine.syncSpace(space);
    const reports = events.filter(e => e.type === 'oversize') as Array<Extract<SpaceSyncEvent, { type: 'oversize' }>>;
    expect(reports.map(r => r.files)).toEqual([['chat.jsonl'], ['other.jsonl']]);
    await engine.stop();
  });

  it('warns ONCE per launch when the hidden history exceeds the size threshold', async () => {
    const t = fakeTransport();
    (t as any).maybeGc = vi.fn(async () => {});
    (t as any).gitDirSizeBytes = vi.fn(async () => 600); // > injected 500-byte threshold
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { debounceMs: 50, pollMs: 0, sizeWarnBytes: 500, onEvent: e => events.push(e) });
    const space: SyncSpace = { id: 'project:big', kind: 'project', root: tmp };
    await engine.addSpace(space);
    // Two independent syncs — the warning must fire on the first only.
    await engine.syncSpace(space);
    await engine.syncSpace(space);
    // Emitted as 'notice' (NOT 'error') so it never turns the sync dot red.
    const warnings = events.filter(e => e.type === 'notice' && /is large/.test((e as any).message));
    expect(warnings.length).toBe(1);
    // And crucially NO error event was produced by the healthy large space.
    expect(events.some(e => e.type === 'error')).toBe(false);
    expect((t as any).maybeGc).toHaveBeenCalled();
    await engine.stop();
  });

  it('a maybeGc failure never breaks the sync (best-effort maintenance)', async () => {
    const t = fakeTransport();
    (t as any).maybeGc = vi.fn(async () => { throw new Error('gc boom'); });
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { debounceMs: 50, pollMs: 0, onEvent: e => events.push(e) });
    const space: SyncSpace = { id: 'project:x', kind: 'project', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space);
    // The sync still reports success; the gc throw is swallowed (no error event).
    expect(events.some(e => e.type === 'synced')).toBe(true);
    expect(events.some(e => e.type === 'error')).toBe(false);
    await engine.stop();
  });

  it('folds a push-retry recovery pull into the synced event (updated) and emits its conflicts', async () => {
    const t = fakeTransport();
    // The peer's changes arrive via the push's internal recovery pull; the engine must merge
    // those flags and emit its conflicts.
    (t.push as any).mockImplementation(async (s: SyncSpace) => {
      t.pushes.push(s.id);
      return { pushed: true, oversize: [], updated: true, conflictCopies: ['doc (from Other, 2026-07-15).md'] };
    });
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { debounceMs: 50, pollMs: 0, onEvent: e => events.push(e) });
    const space: SyncSpace = { id: 'personal', kind: 'personal', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space);
    const synced = events.find(e => e.type === 'synced') as Extract<SpaceSyncEvent, { type: 'synced' }>;
    expect(synced).toBeDefined();
    expect(synced.updated).toBe(true);
    // A transport that does not report contact is read as contact.
    expect(synced.contacted).toBe(true);
    const conflict = events.find(e => e.type === 'conflict') as Extract<SpaceSyncEvent, { type: 'conflict' }>;
    expect(conflict).toBeDefined();
    expect(conflict.copies).toEqual(['doc (from Other, 2026-07-15).md']);
    await engine.stop();
  });

  // An offline cycle still emits 'synced', with contacted:false so recency is not stamped.
  it("an offline cycle emits 'synced' with contacted:false; any contact makes it true", async () => {
    const t = fakeTransport();
    (t.pull as any).mockImplementation(async () => ({ updated: false, conflictCopies: [], contacted: false }));
    (t.push as any).mockImplementation(async () => ({ pushed: false, oversize: [], contacted: false }));
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { debounceMs: 50, pollMs: 0, onEvent: e => events.push(e) });
    const space: SyncSpace = { id: 'personal', kind: 'personal', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space);
    const offline = events.find(e => e.type === 'synced') as Extract<SpaceSyncEvent, { type: 'synced' }>;
    expect(offline).toBeDefined();
    expect(offline.contacted).toBe(false);
    // The push's recovery pull reached origin even though the pull did not.
    events.length = 0;
    (t.push as any).mockImplementation(async () => ({ pushed: false, oversize: [], contacted: true }));
    await engine.syncSpace(space);
    const back = events.find(e => e.type === 'synced') as Extract<SpaceSyncEvent, { type: 'synced' }>;
    expect(back.contacted).toBe(true);
    await engine.stop();
  });

  // A space with no remote must NEVER emit 'synced': pull/push no-op without one and the
  // phantom success hides the provisioning error.

  it('never emits synced for a remote-less space (no provisioner: errors instead)', async () => {
    const t = fakeTransport();
    (t.hasRemote as any).mockImplementation(async () => false);
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { debounceMs: 50, pollMs: 0, onEvent: e => events.push(e) });
    const space: SyncSpace = { id: 'personal', kind: 'personal', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space);
    expect(events.some(e => e.type === 'synced')).toBe(false);
    expect(events.some(e => e.type === 'error')).toBe(true);
    // And it never reached the (silently no-opping) pull/push.
    expect(t.pulls.length).toBe(0);
    expect(t.pushes.length).toBe(0);
    await engine.stop();
  });

  it('provisions a remote-less space via ensureProvisioned, then really syncs', async () => {
    const t = fakeTransport();
    let provisioned = false;
    (t.hasRemote as any).mockImplementation(async () => provisioned);
    const ensureProvisioned = vi.fn(async () => { provisioned = true; });
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { debounceMs: 50, pollMs: 0, onEvent: e => events.push(e), ensureProvisioned });
    const space: SyncSpace = { id: 'personal', kind: 'personal', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space);
    expect(ensureProvisioned).toHaveBeenCalledTimes(1);
    expect(t.pulls.length).toBe(1);
    expect(t.pushes.length).toBe(1);
    expect(events.some(e => e.type === 'synced')).toBe(true);
    expect(events.some(e => e.type === 'error')).toBe(false);
    // Already-provisioned spaces don't re-provision on the next cycle.
    await engine.syncSpace(space);
    expect(ensureProvisioned).toHaveBeenCalledTimes(1);
    await engine.stop();
  });

  it('SECURITY: a failed pre-sync check (public repo) stops the cycle before any pull or push, and surfaces its code', async () => {
    const t = fakeTransport();
    const err: any = new Error('Sync is paused because the GitHub repository "x" is public');
    err.syncErrorCode = 'repo-public';
    const verifyBeforeSync = vi.fn(async () => { throw err; });
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { debounceMs: 50, pollMs: 0, onEvent: e => events.push(e), verifyBeforeSync });
    const space: SyncSpace = { id: 'personal', kind: 'personal', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space);
    expect(t.pulls.length).toBe(0);
    expect(t.pushes.length).toBe(0);
    const e = events.find(x => x.type === 'error') as any;
    expect(e.errorCode).toBe('repo-public');
    expect(events.some(x => x.type === 'synced')).toBe(false);
    await engine.stop();
  });

  it('self-heals: provisioning failure surfaces VERBATIM each cycle until it succeeds', async () => {
    const t = fakeTransport();
    let provisioned = false;
    (t.hasRemote as any).mockImplementation(async () => provisioned);
    // First two cycles fail like a stock machine (gh absent); third succeeds
    // (user installed gh / connected GitHub) — no restart, no toggle-cycle.
    const ensureProvisioned = vi.fn()
      .mockRejectedValueOnce(new Error('GitHub CLI (gh) is not installed — sync needs it to create your private repos'))
      .mockRejectedValueOnce(new Error('GitHub CLI (gh) is not installed — sync needs it to create your private repos'))
      .mockImplementation(async () => { provisioned = true; });
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { debounceMs: 50, pollMs: 0, onEvent: e => events.push(e), ensureProvisioned });
    const space: SyncSpace = { id: 'personal', kind: 'personal', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space);
    await engine.syncSpace(space);
    // The plain-language cause reaches the event stream verbatim, EVERY cycle —
    // re-emission is what keeps it alive past latestUnresolvedError's
    // "a later synced supersedes" rule.
    const errs = events.filter(e => e.type === 'error') as Extract<SpaceSyncEvent, { type: 'error' }>[];
    expect(errs.length).toBe(2);
    expect(errs[0].message).toMatch(/GitHub CLI \(gh\) is not installed/);
    expect(events.some(e => e.type === 'synced')).toBe(false);
    // Cause fixed → the very next cycle provisions and completes a real sync.
    await engine.syncSpace(space);
    expect(events.some(e => e.type === 'synced')).toBe(true);
    await engine.stop();
  });

  it('emits error events instead of throwing, so sync never blocks', async () => {
    const t = fakeTransport();
    (t.push as any).mockImplementation(async () => { throw new Error('boom'); });
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { debounceMs: 100, pollMs: 0, onEvent: e => events.push(e) });
    await engine.addSpace({ id: 'project:x', kind: 'project', root: tmp });
    fs.writeFileSync(path.join(tmp, 'a.md'), '1');
    await vi.waitFor(() => expect(events.some(e => e.type === 'error')).toBe(true), { timeout: WAIT_MS });
    await engine.stop();
  });
});

// The thrown error's code lets the panel offer "Connect GitHub…" without matching prose.
describe('SpaceSyncEngine errorCode passthrough', () => {
  it("copies a thrown error's syncErrorCode onto the 'error' event; uncoded errors omit it", async () => {
    const t = fakeTransport();
    (t.pull as any).mockImplementation(async () => {
      throw Object.assign(new Error('GitHub sign-in expired — reconnect your GitHub account in the Sync settings'), { syncErrorCode: 'github-auth' });
    });
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { debounceMs: 50, pollMs: 0, onEvent: e => events.push(e) });
    const space: SyncSpace = { id: 'personal', kind: 'personal', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space);
    const coded = events.find(e => e.type === 'error') as Extract<SpaceSyncEvent, { type: 'error' }>;
    expect(coded.errorCode).toBe('github-auth');
    expect(coded.message).toContain('GitHub sign-in expired');

    // Uncoded throw → errorCode stays undefined (never invented).
    (t.pull as any).mockImplementation(async () => { throw new Error('boom'); });
    await engine.syncSpace(space);
    const plain = (events.filter(e => e.type === 'error') as Extract<SpaceSyncEvent, { type: 'error' }>[]).at(-1)!;
    expect(plain.errorCode).toBeUndefined();
    await engine.stop();
  });
});

describe('corruption self-heal', () => {
  function corruptOnce(t: ReturnType<typeof fakeTransport>) {
    // First push throws coded repo-corrupt; after repair() runs, pushes succeed.
    let repaired = false;
    (t as any).repair = vi.fn(async () => { repaired = true; });
    t.push = vi.fn(async (s: SyncSpace) => {
      if (!repaired) { const e: any = new Error('Sync data needs repair (git commit: bad object HEAD)'); e.syncErrorCode = 'repo-corrupt'; throw e; }
      t.pushes.push(s.id); return { pushed: true, oversize: [] };
    }) as any;
    return t;
  }

  it('repairs once, emits the notice, and the rerun sync succeeds', async () => {
    const t = corruptOnce(fakeTransport());
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { onEvent: (e) => events.push(e), pollMs: 0, debounceMs: 50 });
    const space: SyncSpace = { id: 'project:heal', kind: 'project', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space);
    await vi.waitFor(() => expect(t.pushes.length).toBe(1), { timeout: WAIT_MS });
    expect((t as any).repair).toHaveBeenCalledTimes(1);
    const notice = events.find(e => e.type === 'notice');
    expect(notice).toMatchObject({ spaceId: 'project:heal', message: 'Sync repaired itself after a crash. Your files were untouched.' });
    // The healed rerun emitted a real synced event; no error event ever fired.
    await vi.waitFor(() => expect(events.some(e => e.type === 'synced')).toBe(true), { timeout: WAIT_MS });
    expect(events.filter(e => e.type === 'error')).toEqual([]);
    await engine.stop();
  });

  it('a SECOND corruption in the same launch surfaces as an error — no heal loop', async () => {
    const t = fakeTransport();
    (t as any).repair = vi.fn(async () => {});
    t.push = vi.fn(async () => { const e: any = new Error('still corrupt'); e.syncErrorCode = 'repo-corrupt'; throw e; }) as any;
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { onEvent: (e) => events.push(e), pollMs: 0, debounceMs: 50 });
    const space: SyncSpace = { id: 'project:loop', kind: 'project', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space);   // corrupt → heals (attempt 1) → rerun → corrupt AGAIN
    await vi.waitFor(() => expect(events.some(e => e.type === 'error' && e.errorCode === 'repo-corrupt')).toBe(true), { timeout: WAIT_MS });
    expect((t as any).repair).toHaveBeenCalledTimes(1);  // never a second attempt
    await engine.stop();
  });

  it('a FAILED repair surfaces repo-repair-failed, never a phantom synced', async () => {
    const t = fakeTransport();
    (t as any).repair = vi.fn(async () => { throw new Error('no network for tier 2'); });
    t.push = vi.fn(async () => { const e: any = new Error('bad object HEAD'); e.syncErrorCode = 'repo-corrupt'; throw e; }) as any;
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { onEvent: (e) => events.push(e), pollMs: 0, debounceMs: 50 });
    const space: SyncSpace = { id: 'project:sad', kind: 'project', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space);
    await vi.waitFor(() => expect(events.some(e => e.type === 'error' && e.errorCode === REPO_REPAIR_FAILED_ERROR_CODE)).toBe(true), { timeout: WAIT_MS });
    expect(events.some(e => e.type === 'synced')).toBe(false);
    // A FAILED repair still uses up the launch's one attempt.
    events.length = 0;
    await engine.syncSpace(space);
    expect((t as any).repair).toHaveBeenCalledTimes(1);
    const secondError = events.find(e => e.type === 'error') as Extract<SpaceSyncEvent, { type: 'error' }>;
    expect(secondError).toBeDefined();
    expect(secondError.errorCode).toBe('repo-corrupt');
    await engine.stop();
  });

  it('repair succeeds but the healed re-run still fails: no phantom synced, plain error surfaces', async () => {
    // repair() succeeds but the rerun's push fails differently: forward it as a plain error,
    // never as synced.
    const t = fakeTransport();
    (t as any).repair = vi.fn(async () => {}); // Tier 1/2 succeeds
    t.push = vi.fn(async () => { throw new Error('no space left on device'); }) as any; // uncoded, unrelated to corruption
    // First push call throws the coded corruption error to trigger repair;
    // every call AFTER that (i.e. the healed rerun) throws the uncoded one.
    let first = true;
    (t.push as any).mockImplementation(async () => {
      if (first) { first = false; const e: any = new Error('bad object HEAD'); e.syncErrorCode = 'repo-corrupt'; throw e; }
      throw new Error('no space left on device');
    });
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { onEvent: (e) => events.push(e), pollMs: 0, debounceMs: 50 });
    const space: SyncSpace = { id: 'project:healedbutbroken', kind: 'project', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space);
    await vi.waitFor(() => expect(events.some(e => e.type === 'error' && e.errorCode === undefined)).toBe(true), { timeout: WAIT_MS });
    expect((t as any).repair).toHaveBeenCalledTimes(1);
    const notice = events.find(e => e.type === 'notice');
    expect(notice).toBeDefined(); // the repair itself did succeed and notify
    expect(events.some(e => e.type === 'synced')).toBe(false);
    const plainError = events.find(e => e.type === 'error') as Extract<SpaceSyncEvent, { type: 'error' }>;
    expect(plainError.message).toContain('no space left on device');
    await engine.stop();
  });

  it('a transport WITHOUT repair() falls through to the plain error event', async () => {
    const t = fakeTransport(); // no repair member — future non-git transport
    t.push = vi.fn(async () => { const e: any = new Error('bad object HEAD'); e.syncErrorCode = 'repo-corrupt'; throw e; }) as any;
    const events: SpaceSyncEvent[] = [];
    const engine = new SpaceSyncEngine(t, { onEvent: (e) => events.push(e), pollMs: 0, debounceMs: 50 });
    const space: SyncSpace = { id: 'project:norep', kind: 'project', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space);
    await vi.waitFor(() => expect(events.some(e => e.type === 'error' && e.errorCode === 'repo-corrupt')).toBe(true), { timeout: WAIT_MS });
    await engine.stop();
  });
});

describe('SpaceSyncEngine.removeSpace', () => {
  // Minimal no-op transport — addSpace calls init(); sync calls pull()+push().
  const transport: SyncTransport = {
    async init() {}, async hasRemote() { return false; }, async setRemote() {},
    async pull(): Promise<PullResult> { return { updated: false, conflictCopies: [] }; },
    async push(): Promise<PushResult> { return { pushed: false, oversize: [] }; },
    async history(): Promise<SpaceVersion[]> { return []; },
  };

  const mkSpace = (id: string): SyncSpace => {
    const root = path.join(tmp, id.replace(/:/g, '_'));
    fs.mkdirSync(root, { recursive: true });
    return { id, kind: id === 'personal' ? 'personal' : 'project', root };
  };

  it('removes one live space, leaving others live', async () => {
    const engine = new SpaceSyncEngine(transport, { pollMs: 0, debounceMs: 50, onEvent: () => {} });
    const a = mkSpace('project:a'); const b = mkSpace('project:b');
    await engine.addSpace(a); await engine.addSpace(b);
    expect(engine.liveSpaceIds().sort()).toEqual(['project:a', 'project:b']);
    await engine.removeSpace('project:a');
    expect(engine.liveSpaceIds()).toEqual(['project:b']);
    // Removing an unknown id is a no-op.
    await engine.removeSpace('project:missing');
    expect(engine.liveSpaceIds()).toEqual(['project:b']);
    await engine.stop();
  });

  it('#3: addSpace after stop() does not register a space or leak a watcher (stop latch)', async () => {
    const engine = new SpaceSyncEngine(transport, { pollMs: 0, debounceMs: 50, onEvent: () => {} });
    await engine.addSpace(mkSpace('project:a'));
    await engine.stop(); // sets the stop latch
    // Exercises the SAME guard the real disable-during-materialize race hits: an
    // addSpace that completes after teardown must bail after its ready await
    // instead of inserting a watcher nothing will ever close.
    await engine.addSpace(mkSpace('project:b'));
    expect(engine.liveSpaceIds()).toEqual([]); // not registered → no orphaned watcher
  });
});

describe('isOutOfWatchScope', () => {
  const root = path.join(os.tmpdir(), 'proj');
  const at = (rel: string) => path.join(root, ...rel.split('/'));
  const dir = { isDirectory: () => true } as fs.Stats;
  const file = { isDirectory: () => false } as fs.Stats;

  it('skips a transport-ignored folder and everything under it, not its siblings', () => {
    const ignored = new Set(['data/cache']);
    expect(isOutOfWatchScope(root, ignored, at('data/cache'), dir)).toBe(true);
    expect(isOutOfWatchScope(root, ignored, at('data/cache/a/b.bin'))).toBe(true);
    expect(isOutOfWatchScope(root, ignored, at('data/cache2/x'))).toBe(false);
    expect(isOutOfWatchScope(root, ignored, at('data/notes.md'), file)).toBe(false);
  });

  it('skips default-ignored folder names at any depth, but not a FILE of that name', () => {
    const none = new Set<string>();
    expect(isOutOfWatchScope(root, none, at('.venv'), dir)).toBe(true);
    expect(isOutOfWatchScope(root, none, at('app/build/out.js'))).toBe(true);
    expect(isOutOfWatchScope(root, none, at('scripts/build'), file)).toBe(false);
  });

  it('never skips the root itself', () => {
    expect(isOutOfWatchScope(root, new Set(['']), root, dir)).toBe(false);
  });
});

// Spec §15 two-instance matrix, transport+engine layers only (no Electron):
// two ManagedRoots + engines sharing one bare remote must converge.
describe('two devices sharing one bare remote (real git)', () => {
  it('laptop → desktop file propagation via engines', async () => {
    const bare = path.join(tmp, 'remote.git');
    fs.mkdirSync(bare);
    execFileSync('git', ['init', '--bare', '--initial-branch=main', bare]);

    const laptop = new ManagedRoots(path.join(tmp, 'laptop'));
    const desktop = new ManagedRoots(path.join(tmp, 'desktop'));
    laptop.ensure(); desktop.ensure();
    laptop.createProject('app'); desktop.createProject('app');
    const [lSpace] = laptop.spaces().filter(s => s.kind === 'project');
    const [dSpace] = desktop.spaces().filter(s => s.kind === 'project');

    const lT = new GitTransport({ deviceName: 'Laptop' });
    const dT = new GitTransport({ deviceName: 'Desktop' });
    const events: SpaceSyncEvent[] = [];
    const lEngine = new SpaceSyncEngine(lT, { debounceMs: 200, pollMs: 0, onEvent: e => events.push(e) });
    const dEngine = new SpaceSyncEngine(dT, { debounceMs: 200, pollMs: 300, onEvent: e => events.push(e) });

    await lEngine.addSpace(lSpace); await lT.setRemote(lSpace, bare);
    await dEngine.addSpace(dSpace); await dT.setRemote(dSpace, bare);

    fs.writeFileSync(path.join(lSpace.root, 'CLAUDE.md'), '# project instructions\n');
    // Wait for the contents, not the file: git's checkout creates it before writing it.
    const dFile = path.join(dSpace.root, 'CLAUDE.md');
    const held = () => (fs.existsSync(dFile) ? fs.readFileSync(dFile, 'utf8') : '<no file>');
    await waitFor(() => held() === '# project instructions\n', 20_000).catch(() => { throw new Error(`desktop copy never matched; it held ${JSON.stringify(held())}`); });
    expect(held()).toBe('# project instructions\n');

    await lEngine.stop(); await dEngine.stop();
  }, 30_000);

  async function waitFor(cond: () => boolean, timeoutMs: number): Promise<void> {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for condition');
      await new Promise(r => setTimeout(r, 250));
    }
  }
});

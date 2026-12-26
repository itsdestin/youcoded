// The sync engine (watch -> debounce -> pull-then-push per folder), driven with real file watchers against a fake
// transport so each cycle's calls and events can be read back. One closing scenario runs two devices through real git.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SpaceSyncEngine, isOutOfWatchScope } from '../src/main/sync-spaces/engine';
import { ManagedRoots } from '../src/main/sync-spaces/managed-roots';
import { GitTransport } from '../src/main/sync-spaces/git-transport';
import type { SyncSpace, SyncTransport, SpaceSyncEvent } from '../src/main/sync-spaces/types';
import { REPO_REPAIR_FAILED_ERROR_CODE } from '../src/main/sync-error-classifier';
import type { FSWatcher } from 'chokidar';
import { initBare } from './helpers/sync-git';

// Record every real chokidar watcher the engine creates, so a test can ask exactly which paths are watched. A "wrote
// there, nothing synced after N ms" check cannot prove a path is unwatched (awaitWriteFinish holds events 500 ms).
const created = vi.hoisted(() => [] as FSWatcher[]);
vi.mock('chokidar', async (importOriginal) => {
  const mod: any = await importOriginal();
  const watch = (...args: any[]) => { const w = mod.default.watch(...args); created.push(w); return w; };
  return { ...mod, default: { ...mod.default, watch }, watch };
});
/** Every path the most recently created watcher holds, relative to `root`. */
function watchedUnder(root: string): Set<string> {
  const out = new Set<string>();
  for (const [dir, names] of Object.entries(created[created.length - 1].getWatched())) {
    for (const n of names) {
      const rel = path.relative(root, path.join(dir, n)).split(path.sep).join('/');
      if (rel && !rel.startsWith('..')) out.add(rel);
    }
  }
  return out;
}

// One named knob: vi.waitFor has its own ceiling, and setConfig bounds the test itself (both are needed under load).
const WAIT_MS = 60_000;
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** Resolve once `watcher` actually reports a write under `root`. WHY: on macOS chokidar's 'ready' can fire before the
 *  OS-level watch is armed, so a flood written straight after addSpace() can be partly dropped; rewrite a probe until
 *  one lands. */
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
      while (!landed && Date.now() < rewriteAt) await new Promise((r) => setTimeout(r, 25));
    }
  } finally { watcher.off('all', onEvent); }
  if (!landed) throw new Error(`watcher never reported a write under ${root}`);
}

type Fake = SyncTransport & { pushes: string[]; pulls: string[]; calls: string[] } & Record<string, any>;
function fakeTransport(): Fake {
  const t: any = {
    pushes: [] as string[], pulls: [] as string[], calls: [] as string[],
    init: vi.fn(async () => {}),
    hasRemote: vi.fn(async () => true),
    setRemote: vi.fn(async () => {}),
    push: vi.fn(async (s: SyncSpace) => { t.calls.push('push'); t.pushes.push(s.id); return { pushed: true, oversize: [] }; }),
    pull: vi.fn(async (s: SyncSpace) => { t.calls.push('pull'); t.pulls.push(s.id); return { updated: false, conflictCopies: [] }; }),
    history: vi.fn(async () => []),
  };
  return t;
}

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-eng-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

const proj = (id = 'project:x'): SyncSpace => ({ id, kind: id === 'personal' ? 'personal' : 'project', root: tmp });
/** An engine with fast timers plus its event log; `stop()` is the caller's job. */
function rig(t: SyncTransport, opts: Record<string, unknown> = {}) {
  const events: SpaceSyncEvent[] = [];
  const engine = new SpaceSyncEngine(t, { debounceMs: 50, pollMs: 0, onEvent: (e) => events.push(e), ...opts });
  const of = <K extends SpaceSyncEvent['type']>(type: K) => events.filter((e) => e.type === type) as Extract<SpaceSyncEvent, { type: K }>[];
  return { engine, events, of };
}
/** addSpace() schedules ONE sync by design (closes the macOS arming window); "caused NO sync" tests drain it first. */
async function drainStartupSync(t: { pushes: unknown[] }) {
  await vi.waitFor(() => expect(t.pushes.length).toBe(1), { timeout: WAIT_MS });
  t.pushes.length = 0;
}
const err = (message: string, syncErrorCode?: string) => Object.assign(new Error(message), syncErrorCode ? { syncErrorCode } : {});

describe('watching a folder', () => {
  it('a burst of edits becomes one sync, pull before push, and a later edit syncs again', async () => {
    const t = fakeTransport(); const { engine } = rig(t, { debounceMs: 150 });
    await engine.addSpace(proj());
    await drainStartupSync(t); t.calls.length = 0;
    fs.writeFileSync(path.join(tmp, 'a.md'), '1'); fs.writeFileSync(path.join(tmp, 'b.md'), '2');
    await vi.waitFor(() => expect(t.pushes.length).toBe(1), { timeout: WAIT_MS });
    // settle: the two writes must not have produced a second sync
    await new Promise((r) => setTimeout(r, 400));
    expect(t.pushes).toHaveLength(1);
    expect(t.calls).toEqual(['pull', 'push']);
    // Cargo.lock proves real lockfiles (not just *.json.lock dirs) still trigger a sync.
    fs.writeFileSync(path.join(tmp, 'Cargo.lock'), 'x');
    await vi.waitFor(() => expect(t.pushes.length).toBe(2), { timeout: WAIT_MS });
    await engine.stop();
  });

  it('only folders that can sync are watched: internals, node_modules, lock dirs, transport-ignored and new .venv folders are not', async () => {
    const t = fakeTransport();
    t.ignoredDirs = vi.fn(async () => ['data/cache']);
    fs.mkdirSync(path.join(tmp, 'data', 'cache'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'data', 'cache', 'chunk.bin'), 'x');
    fs.writeFileSync(path.join(tmp, 'data', 'notes.md'), 'x');
    const { engine } = rig(t, { debounceMs: 100 });
    await engine.addSpace(proj());
    // After 'ready' the initial scan is complete — no waiting needed.
    let watched = watchedUnder(tmp);
    expect(watched.has('data/notes.md')).toBe(true);
    expect(watched.has('data/cache')).toBe(false);
    expect(watched.has('data/cache/chunk.bin')).toBe(false);
    await drainStartupSync(t);
    // Created after startup; `control` is created last, so once it is watched the watcher has seen the rest.
    fs.mkdirSync(path.join(tmp, '.youcoded'), { recursive: true }); fs.writeFileSync(path.join(tmp, '.youcoded', 'sync.log'), 'x');
    fs.mkdirSync(path.join(tmp, 'node_modules')); fs.writeFileSync(path.join(tmp, 'node_modules', 'y.js'), 'x');
    fs.mkdirSync(path.join(tmp, 'e4b946bb.json.lock'));
    fs.mkdirSync(path.join(tmp, '.venv', 'lib'), { recursive: true }); fs.writeFileSync(path.join(tmp, '.venv', 'lib', 'site.py'), 'x');
    fs.mkdirSync(path.join(tmp, 'control'));
    await vi.waitFor(() => expect(watchedUnder(tmp).has('control')).toBe(true), { timeout: WAIT_MS });
    watched = watchedUnder(tmp);
    for (const skipped of ['.youcoded', 'node_modules', 'e4b946bb.json.lock', '.venv']) expect(watched.has(skipped)).toBe(false);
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

  it('a folder over the watch budget syncs on the poll alone and says so once; a flood that turns out ignored goes back to live', async () => {
    const t = fakeTransport();
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(tmp, `f${i}.md`), 'x');
    const big = rig(t, { watchBudget: 5, debounceMs: 100 });
    await big.engine.addSpace(proj());
    expect(big.of('notice')).toHaveLength(1);
    expect(big.of('notice')[0].message).toContain(path.basename(tmp));
    expect(created[created.length - 1].closed).toBe(true);
    await drainStartupSync(t);
    await big.engine.syncSpace(proj());
    expect(t.pushes.length).toBe(1);                                   // the poll path still syncs it
    await big.engine.stop();

    // Grows past the budget after startup.
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-eng2-'));
    try {
      const t2: any = fakeTransport(); let ignored: string[] = [];
      t2.ignoredDirs = vi.fn(async () => ignored);
      const grow = rig(t2, { watchBudget: 5, debounceMs: 2_000 });   // debounce > awaitWriteFinish: events beat the refresh
      await grow.engine.addSpace({ id: 'project:g', kind: 'project', root: dir2 });
      const first = created[created.length - 1];
      expect(grow.of('notice')).toHaveLength(0);
      await untilWatcherLive(first, dir2);
      ignored = ['.venv-rocm'];
      fs.mkdirSync(path.join(dir2, '.venv-rocm'));
      for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(dir2, '.venv-rocm', `m${i}.py`), 'x');
      await vi.waitFor(() => expect(grow.of('notice')).toHaveLength(1), { timeout: WAIT_MS });
      expect(first.closed).toBe(true);
      await vi.waitFor(() => {
        const latest = created[created.length - 1];
        expect(latest).not.toBe(first);
        expect(latest.closed).toBe(false);
      }, { timeout: WAIT_MS });
      expect(watchedUnder(dir2).has('.venv-rocm')).toBe(false);
      await grow.engine.stop();
    } finally { fs.rmSync(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  });

  it('the poll pulls without any local change, and a dead watcher surfaces as an error event instead of crashing', async () => {
    const t = fakeTransport();
    const { engine, of } = rig(t, { debounceMs: 600_000, pollMs: 120 });   // debounce so long that only the poll can cause a pull
    await engine.addSpace({ id: 'personal', kind: 'personal', root: tmp });
    await vi.waitFor(() => expect(t.pulls.length).toBeGreaterThanOrEqual(1), { timeout: WAIT_MS });
    created[created.length - 1].emit('error', new Error('inotify gone'));
    expect(of('error')[0].message).toContain('inotify gone');
    await engine.stop();
  });

  it('removing one space leaves the others live; an add after stop() registers nothing', async () => {
    const t = fakeTransport(); const { engine } = rig(t);
    const mk = (id: string): SyncSpace => { const root = path.join(tmp, id.replace(/:/g, '_')); fs.mkdirSync(root, { recursive: true }); return { id, kind: 'project', root }; };
    await engine.addSpace(mk('project:a')); await engine.addSpace(mk('project:b'));
    expect(engine.liveSpaceIds().sort()).toEqual(['project:a', 'project:b']);
    await engine.removeSpace('project:a'); await engine.removeSpace('project:missing');
    expect(engine.liveSpaceIds()).toEqual(['project:b']);
    await engine.stop();
    await engine.addSpace(mk('project:c'));
    expect(engine.liveSpaceIds()).toEqual([]);
  });

  it('the watch scope skips transport-ignored folders and default-ignored folder names, never a same-named file or the root', () => {
    const root = path.join(os.tmpdir(), 'proj'); const at = (rel: string) => path.join(root, ...rel.split('/'));
    const dir = { isDirectory: () => true } as fs.Stats; const file = { isDirectory: () => false } as fs.Stats;
    const ignored = new Set(['data/cache']); const none = new Set<string>();
    expect(isOutOfWatchScope(root, ignored, at('data/cache'), dir)).toBe(true);
    expect(isOutOfWatchScope(root, ignored, at('data/cache/a/b.bin'))).toBe(true);
    expect(isOutOfWatchScope(root, ignored, at('data/cache2/x'))).toBe(false);
    expect(isOutOfWatchScope(root, ignored, at('data/notes.md'), file)).toBe(false);
    expect(isOutOfWatchScope(root, none, at('.venv'), dir)).toBe(true);
    expect(isOutOfWatchScope(root, none, at('app/build/out.js'))).toBe(true);
    expect(isOutOfWatchScope(root, none, at('scripts/build'), file)).toBe(false);
    expect(isOutOfWatchScope(root, new Set(['']), root, dir)).toBe(false);
  });
});

describe('one sync at a time per folder', () => {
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

  it('requests made mid-sync coalesce into exactly one rerun, and their caller waits for that rerun', async () => {
    const t = fakeTransport();
    const releases: Array<() => void> = [];
    t.pull = vi.fn(async (s: SyncSpace) => { t.pulls.push(s.id); await new Promise<void>((r) => { releases.push(r); }); return { updated: false, conflictCopies: [] }; }) as any;
    const { engine } = rig(t, { debounceMs: 60_000 });
    const space = proj(); await engine.addSpace(space);
    const first = engine.syncSpace(space);
    await vi.waitFor(() => expect(releases.length).toBe(1), { timeout: WAIT_MS });
    let retryDone = false;
    const retry = engine.syncSpace(space).then(() => { retryDone = true; });
    void engine.syncSpace(space);                       // a third request must NOT queue a second rerun
    releases[0](); await first;
    await vi.waitFor(() => expect(releases.length).toBe(2), { timeout: WAIT_MS });
    expect(retryDone).toBe(false);                      // the follow-up is still in flight
    releases[1](); await retry;
    expect(t.pushes.length).toBe(2);
    // settle: no third sync sneaks in
    await new Promise((r) => setTimeout(r, 300));
    expect(t.pulls).toHaveLength(2);
    await engine.stop();
  });
});

describe('what each cycle reports', () => {
  it('over-limit files are reported once per launch; a result from a peer-won push carries updates and conflicts', async () => {
    const t = fakeTransport(); const { engine, of } = rig(t, { debounceMs: 60_000 });
    const space: SyncSpace = { id: 'personal', kind: 'personal', root: tmp };
    await engine.addSpace(space);
    t.push = vi.fn(async () => ({ pushed: true, oversize: ['chat.jsonl'] })) as any;
    await engine.syncSpace(space); await engine.syncSpace(space);
    t.push = vi.fn(async () => ({ pushed: true, oversize: ['chat.jsonl', 'other.jsonl'] })) as any;
    await engine.syncSpace(space);
    expect(of('oversize').map((r) => r.files)).toEqual([['chat.jsonl'], ['other.jsonl']]);
    // The push's recovery pull applied peer changes: the cycle must say updated and emit the conflicts.
    t.push = vi.fn(async () => ({ pushed: true, oversize: [], updated: true, conflictCopies: ['doc (from Other).md'] })) as any;
    await engine.syncSpace(space);
    const synced = of('synced').at(-1)!;
    expect(synced.updated).toBe(true);
    expect(synced.contacted).toBe(true);                // a transport that never says is read as contact
    expect(of('conflict')[0].copies).toEqual(['doc (from Other).md']);
    await engine.stop();
  });

  it('an offline cycle still ends with synced but says it never reached the remote; any contact flips it', async () => {
    const t = fakeTransport();
    t.pull = vi.fn(async () => ({ updated: false, conflictCopies: [], contacted: false })) as any;
    t.push = vi.fn(async () => ({ pushed: false, oversize: [], contacted: false })) as any;
    const { engine, events, of } = rig(t);
    const space: SyncSpace = { id: 'personal', kind: 'personal', root: tmp };
    await engine.addSpace(space); await engine.syncSpace(space);
    expect(of('synced')[0].contacted).toBe(false);
    events.length = 0;
    t.push = vi.fn(async () => ({ pushed: false, oversize: [], contacted: true })) as any;
    await engine.syncSpace(space);
    expect(of('synced')[0].contacted).toBe(true);
    await engine.stop();
  });

  it('a large hidden history is warned about once (never as an error, and probed only until warned); a failing gc never breaks sync', async () => {
    const t = fakeTransport();
    t.maybeGc = vi.fn(async () => { throw new Error('gc boom'); });
    t.gitDirSizeBytes = vi.fn(async () => 600);
    const { engine, of, events } = rig(t, { sizeWarnBytes: 500 });
    const space: SyncSpace = { id: 'project:big', kind: 'project', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space); await engine.syncSpace(space);
    // The throwing gc ran before the size probe: its failure is swallowed, so no warning yet. Fixed gc -> warned once.
    t.maybeGc = vi.fn(async () => {});
    await engine.syncSpace(space); await engine.syncSpace(space);
    expect(of('notice').filter((n) => n.message.includes(space.id))).toHaveLength(1);
    expect(t.gitDirSizeBytes).toHaveBeenCalledTimes(1);
    expect(of('synced').length).toBeGreaterThanOrEqual(4);
    expect(t.maybeGc).toHaveBeenCalled();
    expect(events.some((e) => e.type === 'error')).toBe(false);
    await engine.stop();
  });
});

describe('a folder with no remote yet', () => {
  it('never reports synced without a remote: it errors, and never reaches pull or push', async () => {
    const t = fakeTransport(); t.hasRemote = vi.fn(async () => false);
    const { engine, events, of } = rig(t);
    const space: SyncSpace = { id: 'personal', kind: 'personal', root: tmp };
    await engine.addSpace(space); await engine.syncSpace(space);
    expect(of('error')).toHaveLength(1);
    expect(events.some((e) => e.type === 'synced')).toBe(false);
    expect(t.calls).toEqual([]);
    await engine.stop();
  });

  it('a provisioner is retried every cycle until it works (its real reason shown each time), then the folder really syncs once', async () => {
    const t = fakeTransport(); let provisioned = false;
    t.hasRemote = vi.fn(async () => provisioned);
    const ensureProvisioned = vi.fn()
      .mockRejectedValueOnce(err('gh missing')).mockRejectedValueOnce(err('gh missing'))
      .mockImplementation(async () => { provisioned = true; });
    const { engine, events, of } = rig(t, { ensureProvisioned });
    const space: SyncSpace = { id: 'personal', kind: 'personal', root: tmp };
    await engine.addSpace(space);
    await engine.syncSpace(space); await engine.syncSpace(space);
    expect(of('error').map((e) => e.message)).toEqual(['gh missing', 'gh missing']);
    expect(events.some((e) => e.type === 'synced')).toBe(false);
    await engine.syncSpace(space);
    expect(of('synced')).toHaveLength(1);
    expect(t.calls).toEqual(['pull', 'push']);
    await engine.syncSpace(space);
    expect(ensureProvisioned).toHaveBeenCalledTimes(3);   // already provisioned: not asked again
    await engine.stop();
  });

  it('a failed pre-sync check (public repository) stops the cycle before any pull or push and keeps its code', async () => {
    const t = fakeTransport();
    const verifyBeforeSync = vi.fn(async () => { throw err('public', 'repo-public'); });
    const { engine, events, of } = rig(t, { verifyBeforeSync });
    const space: SyncSpace = { id: 'personal', kind: 'personal', root: tmp };
    await engine.addSpace(space); await engine.syncSpace(space);
    expect(t.calls).toEqual([]);
    expect(of('error')[0].errorCode).toBe('repo-public');
    expect(events.some((e) => e.type === 'synced')).toBe(false);
    await engine.stop();
  });
});

describe('failures', () => {
  it('errors become events (never thrown); a typed code is passed along and an uncoded error stays uncoded', async () => {
    const t = fakeTransport(); const { engine, of } = rig(t);
    const space = proj(); await engine.addSpace(space);
    t.pull = vi.fn(async () => { throw err('sign-in expired', 'github-auth'); }) as any;
    await engine.syncSpace(space);
    expect(of('error')[0]).toMatchObject({ errorCode: 'github-auth' });
    t.pull = vi.fn(async () => { throw new Error('boom'); }) as any;
    await engine.syncSpace(space);
    expect(of('error').at(-1)!.errorCode).toBeUndefined();
    await engine.stop();
  });

  describe('a corrupted sync repo', () => {
    const corrupt = () => err('bad object HEAD', 'repo-corrupt');
    function setup(push: () => Promise<any>, repair?: () => Promise<void>) {
      const t = fakeTransport(); t.push = vi.fn(push) as any;
      if (repair) t.repair = vi.fn(repair);
      return { t, ...rig(t, { debounceMs: 600_000 }) };   // only the explicit syncSpace (and its heal rerun) may sync
    }

    it('repairs once, says so, and the rerun then succeeds', async () => {
      let repaired = false;
      const { t, engine, events, of } = setup(async () => {
        if (!repaired) throw corrupt();
        return { pushed: true, oversize: [] };
      }, async () => { repaired = true; });
      const space = proj('project:heal'); await engine.addSpace(space);
      await engine.syncSpace(space);
      await vi.waitFor(() => expect(of('synced').length).toBeGreaterThanOrEqual(1), { timeout: WAIT_MS });
      expect(t.repair).toHaveBeenCalledTimes(1);
      expect(of('notice').find((n) => n.spaceId === 'project:heal')).toBeDefined();
      expect(events.some((e) => e.type === 'error')).toBe(false);
      await engine.stop();
    });

    it('a second corruption in the same launch is an error, not another repair', async () => {
      const { t, engine, of } = setup(async () => { throw corrupt(); }, async () => {});
      const space = proj(); await engine.addSpace(space);
      await engine.syncSpace(space);
      await vi.waitFor(() => expect(of('error').some((e) => e.errorCode === 'repo-corrupt')).toBe(true), { timeout: WAIT_MS });
      expect(t.repair).toHaveBeenCalledTimes(1);
      await engine.stop();
    });

    it('a failed repair says so and still uses up the launch\'s one attempt', async () => {
      const { t, engine, events, of } = setup(async () => { throw corrupt(); }, async () => { throw new Error('no network'); });
      const space = proj(); await engine.addSpace(space);
      await engine.syncSpace(space);
      await vi.waitFor(() => expect(of('error').some((e) => e.errorCode === REPO_REPAIR_FAILED_ERROR_CODE)).toBe(true), { timeout: WAIT_MS });
      expect(events.some((e) => e.type === 'synced')).toBe(false);
      events.length = 0;
      await engine.syncSpace(space);
      expect(t.repair).toHaveBeenCalledTimes(1);
      expect(of('error')[0].errorCode).toBe('repo-corrupt');
      await engine.stop();
    });

    it('a repaired space whose rerun fails for another reason shows that reason, never a phantom synced', async () => {
      let first = true;
      const { t, engine, events, of } = setup(async () => {
        if (first) { first = false; throw corrupt(); }
        throw new Error('disk full');
      }, async () => {});
      const space = proj(); await engine.addSpace(space);
      await engine.syncSpace(space);
      await vi.waitFor(() => expect(of('error').some((e) => e.errorCode === undefined)).toBe(true), { timeout: WAIT_MS });
      expect(t.repair).toHaveBeenCalledTimes(1);
      expect(of('notice')).toHaveLength(1);
      expect(of('error')[0].message).toContain('disk full');
      expect(events.some((e) => e.type === 'synced')).toBe(false);
      await engine.stop();
    });

    it('a transport that cannot repair just reports the corruption', async () => {
      const { engine, of } = setup(async () => { throw corrupt(); });
      const space = proj(); await engine.addSpace(space);
      await engine.syncSpace(space);
      await vi.waitFor(() => expect(of('error').some((e) => e.errorCode === 'repo-corrupt')).toBe(true), { timeout: WAIT_MS });
      await engine.stop();
    });
  });
});

describe('two devices sharing one remote (real git)', () => {
  it('a file written on the laptop reaches the desktop through the engines', async () => {
    const bare = path.join(tmp, 'remote.git'); initBare(bare);
    const laptop = new ManagedRoots(path.join(tmp, 'laptop')); const desktop = new ManagedRoots(path.join(tmp, 'desktop'));
    laptop.ensure(); desktop.ensure(); laptop.createProject('app'); desktop.createProject('app');
    const lSpace = laptop.spaces().find((s) => s.kind === 'project')!; const dSpace = desktop.spaces().find((s) => s.kind === 'project')!;
    const lT = new GitTransport({ deviceName: 'Laptop' }); const dT = new GitTransport({ deviceName: 'Desktop' });
    const lEngine = new SpaceSyncEngine(lT, { debounceMs: 200, pollMs: 0, onEvent: () => {} });
    const dEngine = new SpaceSyncEngine(dT, { debounceMs: 200, pollMs: 300, onEvent: () => {} });
    await lEngine.addSpace(lSpace); await lT.setRemote(lSpace, bare);
    await dEngine.addSpace(dSpace); await dT.setRemote(dSpace, bare);
    fs.writeFileSync(path.join(lSpace.root, 'CLAUDE.md'), '# project instructions\n');
    await vi.waitFor(() => expect(fs.readFileSync(path.join(dSpace.root, 'CLAUDE.md'), 'utf8')).toBe('# project instructions\n'), { timeout: 30_000 });
    await lEngine.stop(); await dEngine.stop();
  });
});

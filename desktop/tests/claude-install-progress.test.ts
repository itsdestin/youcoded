// Install on Start: the progress the install reports, and the "New session" tab's life (redesign 2026-12-09).
// Behaviour only: what a person would see or what would start, never exact wording or single lines of code.
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findInstallDownload, watchClaudeInstall, createSharedInstall } from '../src/main/claude-install-watcher';
import { findChannel } from '../src/main/ipc/channel-table';
import { installClaude } from '../src/main/prerequisite-installer';
import { installDetail, installPercent } from '../src/renderer/state/claude-install-progress';
import { createInstallOnStart, isInstallTabId } from '../src/renderer/state/install-on-start';
import type { ClaudeInstallProgress } from '../src/shared/claude-install-types';

// WHY mocked: the install handler runs the real installer (a download). The watcher keeps its real behaviour except in the
// two tests that need to see it stopped.
vi.mock('../src/main/prerequisite-installer', async (orig) => ({
  ...(await orig<typeof import('../src/main/prerequisite-installer')>()), installClaude: vi.fn(), nodeRefusal: vi.fn(async () => null),
}));
vi.mock('../src/main/claude-install-watcher', async (orig) => {
  const actual = await orig<typeof import('../src/main/claude-install-watcher')>();
  return { ...actual, watchClaudeInstall: vi.fn(actual.watchClaudeInstall) };
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cc-dl-'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(() => { vi.useRealTimers(); });

describe('reading the download folder', () => {
  it('finds nothing in a missing or empty folder, and ignores files that are not the installer\'s', async () => {
    expect(await findInstallDownload(path.join(tmp(), 'nope'))).toBeNull();
    const d = tmp();
    fs.writeFileSync(path.join(d, 'notes.txt'), 'x');
    expect(await findInstallDownload(d)).toBeNull();
  });
  it('reads version, platform and kind from the installer\'s file names (plain, compressed, Windows)', async () => {
    for (const [name, platform, compressed] of [
      ['claude-2.1.340-linux-x64', 'linux-x64', false], ['claude-2.1.340-darwin-arm64.zst', 'darwin-arm64', true],
      ['claude-2.1.340-win32-x64.exe', 'win32-x64', false], ['claude-2.1.340-linux-arm64-musl', 'linux-arm64-musl', false],
    ] as const) {
      const d = tmp(); fs.writeFileSync(path.join(d, name), Buffer.alloc(10));
      expect(await findInstallDownload(d)).toEqual({ version: '2.1.340', platform, compressed, size: 10 });
    }
  });
});

describe('watching an install', () => {
  async function run(setup: (d: string) => void, fetchSize: () => Promise<number | null>, afterSetup?: (d: string) => void, retryMs?: number) {
    const d = tmp(); const frames: ClaudeInstallProgress[] = [];
    const stop = watchClaudeInstall({ dir: d, intervalMs: 5, emit: (p) => frames.push(p), fetchSize, retryMs });
    setup(d);
    await vi.waitFor(() => expect(frames.some((f) => f.receivedBytes != null)).toBe(true));
    afterSetup?.(d);
    // settle: give the next ticks time to see whatever afterSetup changed (a busy machine needs more than one tick).
    await sleep(80);
    stop();
    return frames;
  }
  it('starts with a running frame and nothing invented, then reports bytes and the manifest total as the file grows', async () => {
    const d = tmp(); const frames: ClaudeInstallProgress[] = [];
    const stop = watchClaudeInstall({ dir: d, intervalMs: 5, emit: (p) => frames.push(p), fetchSize: async () => 100 });
    const file = path.join(d, 'claude-2.1.340-linux-x64');
    fs.writeFileSync(file, Buffer.alloc(40));
    await vi.waitFor(() => expect(frames.some((f) => f.receivedBytes === 40)).toBe(true));
    fs.writeFileSync(file, Buffer.alloc(80));
    await vi.waitFor(() => expect(frames.some((f) => f.receivedBytes === 80)).toBe(true));
    stop();
    expect(frames[0]).toEqual({ running: true, receivedBytes: null, totalBytes: null });
    expect(frames.filter((f) => f.receivedBytes != null).every((f) => f.totalBytes === 100)).toBe(true);
    expect(frames[frames.length - 1].running).toBe(false); // stop() closes it so screens forget the numbers
  });
  it('with no readable total it reports received only; it never makes a total up', async () => {
    const frames = await run((d) => fs.writeFileSync(path.join(d, 'claude-2.1.340-linux-x64'), Buffer.alloc(40)), async () => null);
    const f = frames.find((x) => x.receivedBytes != null)!;
    expect(f.totalBytes).toBeNull();
    expect(installPercent(f)).toBeNull(); // so the bar sweeps instead of showing a made-up percent
  });
  it('a total that fails to load (throws) never breaks the watcher or the install', async () => {
    const frames = await run((d) => fs.writeFileSync(path.join(d, 'claude-2.1.340-linux-x64'), Buffer.alloc(40)), async () => { throw new Error('offline'); });
    expect(frames.some((f) => f.receivedBytes === 40 && f.totalBytes === null)).toBe(true);
  });
  it('a listener that throws does not stop the watcher either', async () => {
    const d = tmp();
    let emits = 0;
    const stop = watchClaudeInstall({ dir: d, intervalMs: 5, emit: () => { emits++; throw new Error('boom'); }, fetchSize: async () => 1 });
    // WHY: the first emit has thrown already; a download appearing afterwards must still be reported (emit called
    // again), which proves the watcher kept going — a signal, not a 20 ms guess.
    await vi.waitFor(() => expect(emits).toBeGreaterThan(0));
    const before = emits;
    fs.writeFileSync(path.join(d, 'claude-2.1.340-linux-x64'), Buffer.alloc(40));
    await vi.waitFor(() => expect(emits).toBeGreaterThan(before));
    expect(() => stop()).not.toThrow();
  });
  it('once the compressed download is complete the bar holds at full while it unpacks; it does not jump back', async () => {
    const frames = await run((d) => fs.writeFileSync(path.join(d, 'claude-2.1.340-linux-x64.zst'), Buffer.alloc(100)), async () => 100,
      (d) => { fs.writeFileSync(path.join(d, 'claude-2.1.340-linux-x64'), Buffer.alloc(30)); });
    const pcts = frames.filter((f) => f.receivedBytes != null).map((f) => installPercent(f));
    expect(Math.min(...(pcts as number[]))).toBe(100);
  });
  it('a file left by an earlier attempt is not reported as progress, but the same file rewritten by this attempt is', async () => {
    const d = tmp(); const frames: ClaudeInstallProgress[] = [];
    const old = path.join(d, 'claude-2.1.339-linux-x64');
    fs.writeFileSync(old, Buffer.alloc(77));
    const longAgo = new Date(Date.now() - 3_600_000); fs.utimesSync(old, longAgo, longAgo);
    const stop = watchClaudeInstall({ dir: d, intervalMs: 5, emit: (p) => frames.push(p), fetchSize: async () => 100 });
    await sleep(60); // settle: several ticks pass and the leftover must stay unreported
    expect(frames.some((f) => f.receivedBytes != null)).toBe(false);
    fs.writeFileSync(path.join(d, 'claude-2.1.340-linux-x64'), Buffer.alloc(30));
    await vi.waitFor(() => expect(frames.some((f) => f.receivedBytes === 30)).toBe(true));
    stop();
  });
  it('a manifest read that fails is asked again later and the total then appears; a good read is asked only once', async () => {
    let calls = 0;
    const frames = await run((d) => fs.writeFileSync(path.join(d, 'claude-2.1.340-linux-x64'), Buffer.alloc(40)),
      async () => (++calls === 1 ? null : 100), undefined, 20);
    await sleep(0);
    expect(frames.some((f) => f.receivedBytes === 40 && f.totalBytes === 100)).toBe(true);
    const after = calls; expect(after).toBe(2);
  });
  it('a manifest that never loads is retried only a few times, not forever', async () => {
    let calls = 0;
    await run((d) => fs.writeFileSync(path.join(d, 'claude-2.1.340-linux-x64'), Buffer.alloc(40)), async () => { calls++; return null; }, undefined, 1);
    expect(calls).toBeGreaterThan(1); expect(calls).toBeLessThanOrEqual(5);
  });
  it('stop is safe to call twice and stops reporting', async () => {
    const d = tmp(); const frames: ClaudeInstallProgress[] = [];
    const stop = watchClaudeInstall({ dir: d, intervalMs: 5, emit: (p) => frames.push(p), fetchSize: async () => 1 });
    stop(); stop(); const n = frames.length;
    fs.writeFileSync(path.join(d, 'claude-2.1.340-linux-x64'), 'x'); await sleep(30); // settle: a NEGATIVE check, nothing more is reported
    expect(frames.length).toBe(n);
  });
});

describe('several callers asking to install at once', () => {
  it('share one install and one answer; a later call, after it ended, starts a new one', async () => {
    let started = 0; let finish!: (v: string) => void;
    const install = createSharedInstall<void, string>(() => { started++; return new Promise<string>((r) => { finish = r; }); });
    const a = install(); const b = install();
    expect(started).toBe(1);
    finish('done');
    expect(await a).toBe('done'); expect(await b).toBe('done');
    const c = install(); expect(started).toBe(2);
    finish('again'); expect(await c).toBe('again');
  });
  it('a failed install also frees the slot for the next try', async () => {
    let started = 0;
    const install = createSharedInstall<void, string>(async () => { started++; throw new Error('x'); });
    await expect(install()).rejects.toThrow(); await expect(install()).rejects.toThrow();
    expect(started).toBe(2);
  });
});

describe('the bar', () => {
  it('shows megabytes and a percent when the total is known, and nothing when nothing was seen', () => {
    const full: ClaudeInstallProgress = { running: true, receivedBytes: 84_000_000, totalBytes: 212_000_000 };
    expect(installDetail(full)).toMatch(/\b84\b.*\b212\b/);
    expect(Math.round(installPercent(full)!)).toBe(40);
    // total unknown: the received size alone, no made-up total
    const noTotal = installDetail({ ...full, totalBytes: null })!;
    expect(noTotal).toMatch(/\b84\b/);
    expect(noTotal).not.toMatch(/212|NaN|null/);
    expect(installDetail({ running: true, receivedBytes: null, totalBytes: null })).toBeNull();
    expect(installPercent({ running: true, receivedBytes: null, totalBytes: null })).toBeNull();
  });
});

describe('the "New session" tab that waits for the install', () => {
  type A = { cwd: string };
  // `created` mimics the computer's session list: a session exists from the moment it is created until it is discarded.
  function setup(install: () => Promise<{ success: boolean; error?: string }>, createSession: (id: string) => Promise<void> = async () => {}) {
    const opened: string[] = []; const closed: string[] = []; const started: string[] = [];
    const alive = new Set<string>(); let n = 0;
    const installFn = vi.fn(install);
    const c = createInstallOnStart<A, string>({
      install: installFn,
      createSession: async () => { const id = `s${++n}`; alive.add(id); await createSession(id); return id; },
      admit: (tabId, id) => { started.push(tabId); void id; },
      discard: (id) => { alive.delete(id); },
      onOpen: (t) => opened.push(t.tabId), onClose: (id) => closed.push(id),
    });
    return { c, opened, closed, started, installFn, alive };
  }
  const deferred = () => { let res!: (v: any) => void; const p = new Promise<any>((r) => { res = r; }); return { p, res }; };

  it('pressing Start adds one tab at once, marked as an install tab', () => {
    const d = deferred(); const { c, opened } = setup(() => d.p);
    const r = c.begin({ cwd: '/x' });
    expect(r.started).toBe(true); expect(opened).toEqual([r.tabId]);
    expect(isInstallTabId(r.tabId)).toBe(true);
    expect(c.tab).toMatchObject({ name: 'New session', phase: 'installing' });
  });
  it('install ok: the real session starts in that same tab, then the tab is handed over', async () => {
    const d = deferred(); const { c, started } = setup(() => d.p);
    const { tabId } = c.begin({ cwd: '/x' });
    d.res({ success: true });
    await vi.waitFor(() => { expect(started).toEqual([tabId]); expect(c.tab).toBeNull(); });
  });
  it('install fails: the tab stays, with the installer\'s own sentence, and no session starts', async () => {
    const { c, started } = setup(async () => ({ success: false, error: 'No network' }));
    c.begin({ cwd: '/x' });
    await vi.waitFor(() => expect(c.tab).toMatchObject({ phase: 'failed', error: 'No network', failedStep: 'install' })); expect(started).toEqual([]);
  });
  it('a good install followed by a failed start is reported as a start failure, not an install failure', async () => {
    const { c } = setup(async () => ({ success: true }), async () => { throw new Error('no folder'); });
    c.begin({ cwd: '/x' });
    await vi.waitFor(() => expect(c.tab).toMatchObject({ phase: 'failed', failedStep: 'start', error: 'no folder' }));
  });
  it('Try again re-runs install then start in the same tab', async () => {
    let n = 0; const { c, started, opened } = setup(async () => (++n === 1 ? { success: false, error: 'x' } : { success: true }));
    const { tabId } = c.begin({ cwd: '/x' });
    await vi.waitFor(() => expect(c.tab).toMatchObject({ phase: 'failed' }));
    c.retry(tabId);
    await vi.waitFor(() => expect(started).toEqual([tabId])); expect(opened).toEqual([tabId]); expect(c.tab).toBeNull();
  });
  it('closing the tab during the install: it goes, and no session is started when the install ends', async () => {
    const d = deferred(); const { c, started, closed } = setup(() => d.p);
    const { tabId } = c.begin({ cwd: '/x' });
    expect(c.close(tabId)).toBe(true); expect(closed).toEqual([tabId]);
    d.res({ success: true }); await sleep(5); // settle: no session may start after the tab was closed
    expect(started).toEqual([]);
  });
  it('closing the tab while the session is being created leaves no session behind and admits nothing', async () => {
    const created = deferred(); const { c, started, alive } = setup(async () => ({ success: true }), () => created.p);
    const { tabId } = c.begin({ cwd: '/x' });
    await vi.waitFor(() => expect(alive.size).toBe(1)); // the computer has made the session; its answer is still on the way
    c.close(tabId);
    created.res(undefined);
    await vi.waitFor(() => expect(alive.size).toBe(0));
    expect(started).toEqual([]);
  });
  it('a session that finishes creating while its tab is open is kept and the tab is handed over', async () => {
    const { c, started, alive } = setup(async () => ({ success: true }));
    const { tabId } = c.begin({ cwd: '/x' });
    await vi.waitFor(() => expect(c.tab).toBeNull());
    expect(started).toEqual([tabId]); expect(alive.size).toBe(1);
  });
  it('a second press while installing starts no second install and no second tab, and says which tab to focus', () => {
    const d = deferred(); const { c, opened, installFn } = setup(() => d.p);
    const first = c.begin({ cwd: '/x' }); const second = c.begin({ cwd: '/x' });
    expect(second).toEqual({ started: false, tabId: first.tabId });
    expect(installFn).toHaveBeenCalledTimes(1); expect(opened.length).toBe(1);
  });
  it('after closing the tab the installer is still running, so a new press still starts no second install', async () => {
    const d = deferred(); const { c, installFn } = setup(() => d.p);
    const { tabId } = c.begin({ cwd: '/x' }); c.close(tabId);
    expect(c.installing).toBe(true);
    expect(c.begin({ cwd: '/x' }).started).toBe(false); expect(installFn).toHaveBeenCalledTimes(1);
    d.res({ success: true });
    await vi.waitFor(() => expect(c.installing).toBe(false));
  });
  it('a press while an earlier tab is failed replaces it rather than leaving two', async () => {
    const { c, closed } = setup(async () => ({ success: false, error: 'x' }));
    const a = c.begin({ cwd: '/x' });
    await vi.waitFor(() => expect(c.tab).toMatchObject({ phase: 'failed' }));
    const b = c.begin({ cwd: '/x' });
    expect(b.started).toBe(true); expect(b.tabId).not.toBe(a.tabId); expect(closed).toEqual([a.tabId]);
  });
});

describe('the install handler reports progress to everyone and always stops its watcher', () => {
  const installEntry = () => findChannel('claude-code:install')!;
  /** The install handler with its watcher replaced by one that records what it was asked to report and whether it was stopped. */
  function rig() {
    const stop = vi.fn();
    let emit: (p: ClaudeInstallProgress) => void = () => {};
    vi.mocked(watchClaudeInstall).mockImplementation(((opts: any) => { emit = opts.emit; return stop; }) as any);
    const ctx: any = { door: 'desktop', runtime: null, broadcast: vi.fn() };
    return { stop, ctx, emit: (p: ClaudeInstallProgress) => emit(p) };
  }
  // WHY: also hand watchClaudeInstall back its real behaviour so a later or reordered test never gets this recording fake.
  afterEach(async () => {
    vi.mocked(installClaude).mockReset();
    const real = await vi.importActual<typeof import('../src/main/claude-install-watcher')>('../src/main/claude-install-watcher');
    vi.mocked(watchClaudeInstall).mockImplementation(real.watchClaudeInstall);
  });

  it('a failing install still stops the watcher, and the failure reaches the caller', async () => {
    const { stop, ctx } = rig();
    vi.mocked(installClaude).mockRejectedValue(new Error('network down'));
    await expect(installEntry().handler({}, ctx)).rejects.toThrow('network down');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('a successful install stops the watcher too, and what it reports is broadcast on the progress channel', async () => {
    const { stop, ctx, emit } = rig();
    vi.mocked(installClaude).mockImplementation(async () => {
      emit({ phase: 'downloading', receivedBytes: 1, totalBytes: 2 } as any);
      return { success: true };
    });
    await expect(installEntry().handler({}, ctx)).resolves.toEqual({ success: true });
    expect(ctx.broadcast).toHaveBeenCalledWith('claude-code:install-progress', expect.objectContaining({ phase: 'downloading' }));
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

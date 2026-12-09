// Install on Start: the progress the install reports, and the "New session" tab's life (redesign 2026-12-09).
// Behaviour only: what a person would see or what would start, never exact wording or single lines of code.
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findInstallDownload, watchClaudeInstall } from '../src/main/claude-install-watcher';
import { installDetail, installPercent } from '../src/renderer/state/claude-install-progress';
import { createInstallOnStart, isInstallTabId } from '../src/renderer/state/install-on-start';
import type { ClaudeInstallProgress } from '../src/shared/claude-install-types';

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
  async function run(setup: (d: string) => void, fetchSize: () => Promise<number | null>, afterSetup?: (d: string) => void) {
    const d = tmp(); const frames: ClaudeInstallProgress[] = [];
    const stop = watchClaudeInstall({ dir: d, intervalMs: 5, emit: (p) => frames.push(p), fetchSize });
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
    const stop = watchClaudeInstall({ dir: d, intervalMs: 5, emit: () => { throw new Error('boom'); }, fetchSize: async () => 1 });
    await sleep(20); expect(() => stop()).not.toThrow();
  });
  it('once the compressed download is complete the bar holds at full while it unpacks; it does not jump back', async () => {
    const frames = await run((d) => fs.writeFileSync(path.join(d, 'claude-2.1.340-linux-x64.zst'), Buffer.alloc(100)), async () => 100,
      (d) => { fs.writeFileSync(path.join(d, 'claude-2.1.340-linux-x64'), Buffer.alloc(30)); });
    const pcts = frames.filter((f) => f.receivedBytes != null).map((f) => installPercent(f));
    expect(Math.min(...(pcts as number[]))).toBe(100);
  });
  it('stop is safe to call twice and stops reporting', async () => {
    const d = tmp(); const frames: ClaudeInstallProgress[] = [];
    const stop = watchClaudeInstall({ dir: d, intervalMs: 5, emit: (p) => frames.push(p), fetchSize: async () => 1 });
    stop(); stop(); const n = frames.length;
    fs.writeFileSync(path.join(d, 'claude-2.1.340-linux-x64'), 'x'); await sleep(30); // settle: a NEGATIVE check, nothing more is reported
    expect(frames.length).toBe(n);
  });
});

describe('the words and the bar', () => {
  it('shows "84 of 212 MB" with a percent, MB alone with no total, and nothing when nothing was seen', () => {
    const full: ClaudeInstallProgress = { running: true, receivedBytes: 84_000_000, totalBytes: 212_000_000 };
    expect(installDetail(full)).toBe('84 of 212 MB');
    expect(Math.round(installPercent(full)!)).toBe(40);
    expect(installDetail({ ...full, totalBytes: null })).toBe('84 MB');
    expect(installDetail({ running: true, receivedBytes: null, totalBytes: null })).toBeNull();
    expect(installPercent({ running: true, receivedBytes: null, totalBytes: null })).toBeNull();
  });
});

describe('the "New session" tab that waits for the install', () => {
  type A = { cwd: string };
  function setup(install: () => Promise<{ success: boolean; error?: string }>, startSession: (id: string) => Promise<void> = async () => {}) {
    const opened: string[] = []; const closed: string[] = []; const started: string[] = [];
    const installFn = vi.fn(install);
    const c = createInstallOnStart<A>({
      install: installFn, startSession: async (id) => { started.push(id); await startSession(id); },
      onOpen: (t) => opened.push(t.tabId), onClose: (id) => closed.push(id),
    });
    return { c, opened, closed, started, installFn };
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
    d.res({ success: true }); await sleep(5);
    expect(started).toEqual([tabId]); expect(c.tab).toBeNull();
  });
  it('install fails: the tab stays, with the installer\'s own sentence, and no session starts', async () => {
    const { c, started } = setup(async () => ({ success: false, error: 'No network' }));
    c.begin({ cwd: '/x' }); await sleep(5);
    expect(c.tab).toMatchObject({ phase: 'failed', error: 'No network', failedStep: 'install' }); expect(started).toEqual([]);
  });
  it('a good install followed by a failed start is reported as a start failure, not an install failure', async () => {
    const { c } = setup(async () => ({ success: true }), async () => { throw new Error('no folder'); });
    c.begin({ cwd: '/x' });
    await vi.waitFor(() => expect(c.tab).toMatchObject({ phase: 'failed', failedStep: 'start', error: 'no folder' }));
  });
  it('Try again re-runs install then start in the same tab', async () => {
    let n = 0; const { c, started, opened } = setup(async () => (++n === 1 ? { success: false, error: 'x' } : { success: true }));
    const { tabId } = c.begin({ cwd: '/x' }); await sleep(5);
    c.retry(tabId); await sleep(5);
    expect(started).toEqual([tabId]); expect(opened).toEqual([tabId]); expect(c.tab).toBeNull();
  });
  it('closing the tab during the install: it goes, and no session is started when the install ends', async () => {
    const d = deferred(); const { c, started, closed } = setup(() => d.p);
    const { tabId } = c.begin({ cwd: '/x' });
    expect(c.close(tabId)).toBe(true); expect(closed).toEqual([tabId]);
    d.res({ success: true }); await sleep(5);
    expect(started).toEqual([]);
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
    const a = c.begin({ cwd: '/x' }); await sleep(5);
    const b = c.begin({ cwd: '/x' });
    expect(b.started).toBe(true); expect(b.tabId).not.toBe(a.tabId); expect(closed).toEqual([a.tabId]);
  });
});

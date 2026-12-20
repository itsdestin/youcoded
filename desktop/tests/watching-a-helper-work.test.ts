// How a helper's activity reaches the chat: the watcher follows each helper's own log file inside
// the session folder and passes its steps up, tagged with the parent card they belong to. Real
// files in a temp folder, the real index and watcher; fake timers only where a test counts
// timers, and a stubbed platform where Windows behaves differently.
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import { EventEmitter } from 'events';
import os from 'os';
import path from 'path';
import { SubagentIndex } from '../src/main/subagent-index';
import { SubagentWatcher } from '../src/main/subagent-watcher';
import { looseData, type TranscriptEvent } from '../src/shared/types';

// Ceilings only bound a FAILURE; green runs return as soon as the condition holds (fs.watch is load-dependent).
const SETTLE_MS = 5_000; const WATCH_MS = 15_000;
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 }); // a 15s waitFor must outlive the default test timeout

const cleanups: Array<() => void> = [];
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); while (cleanups.length) cleanups.pop()!(); });

function rig(o: { mkdir?: boolean; replay?: boolean } = {}) {
  const { mkdir = true, replay = true } = o;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-watch-'));
  const dir = path.join(root, 'subagents');
  if (mkdir) fs.mkdirSync(dir, { recursive: true });
  const index = new SubagentIndex(); const got: TranscriptEvent[] = [];
  const watcher = new SubagentWatcher({ sessionId: 's', subagentsDir: dir, index, emit: (e) => got.push(e), ...(replay ? { replayExisting: true } : {}) });
  cleanups.push(() => { watcher.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const file = (id: string) => path.join(dir, `agent-${id}.jsonl`);
  /** Make helper `id` exist: its meta file, its parent card in the index, and one tool step per entry in `tools`. */
  const helper = (id: string, desc: string, tools: string[] = [], parent: string | null = `toolu_parent_${id}`) => {
    fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify({ description: desc, agentType: 'Explore' }));
    if (parent) index.recordParentAgentToolUse(parent, desc, 'Explore');
    for (const t of tools) step(id, t);
  };
  const step = (id: string, tool: string) => fs.appendFileSync(file(id), JSON.stringify(toolUse(`u-${id}-${tool}`, `toolu_${id}_${tool}`, tool)) + '\n');
  const tools = () => got.map((e) => looseData(e).toolName);
  return { root, dir, index, got, watcher, file, helper, step, tools };
}
const toolUse = (uuid: string, toolUseId: string, name: string) => ({
  type: 'assistant', uuid, isSidechain: true,
  message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name, input: { file_path: '/a' } }], stop_reason: null },
});
const settle = (ms = 100) => new Promise<void>((r) => setTimeout(r, ms));
const until = (fn: () => void, timeout = SETTLE_MS) => vi.waitFor(fn, { timeout });
const setPlatform = (p: string) => Object.defineProperty(process, 'platform', { value: p, configurable: true });
const realPlatform = process.platform;
afterEach(() => setPlatform(realPlatform));
const bigBacklog = (n = 3000) => Array.from({ length: n }, (_, i) => JSON.stringify(toolUse(`u${i}`, `toolu_${i}`, 'Read')).replace('/a', '/x'.repeat(500))).join('\n') + '\n';

describe('following a helper as it works', () => {
  it('replays a helper that already exists, tags every step with its parent card, and streams later steps', async () => {
    const r = rig();
    r.helper('abc', 'Find bug', ['Read']);
    r.watcher.start();
    await until(() => expect(r.got).toHaveLength(1));
    expect(looseData(r.got[0])).toMatchObject({ parentAgentToolUseId: 'toolu_parent_abc', agentId: 'abc', toolUseId: 'toolu_abc_Read' });

    r.step('abc', 'Grep');
    await until(() => expect(r.tools()).toContain('Grep'), WATCH_MS);
    expect(looseData(r.got.find((e) => looseData(e).toolName === 'Grep')!)).toMatchObject({ parentAgentToolUseId: 'toolu_parent_abc', agentId: 'abc' });

    // Re-reading lines already delivered (a poll, a forced reread) never doubles them.
    r.watcher.forceRereadFor('abc');
    // settle: a negative check (no duplicate arrives), so a fixed wait is right here
    await settle(50);
    expect(r.got).toHaveLength(2);
  });

  it('picks up a helper whose file appears after start, even when its folder did not exist yet', async () => {
    const r = rig({ mkdir: false });
    r.watcher.start();
    await until(() => expect((r.watcher as any).scanInFlight).toBeNull()); // the first scan found no folder and is over
    fs.mkdirSync(r.dir, { recursive: true });
    r.helper('kick', 'Kicked task', ['Read']);
    r.watcher.kickScan(); // the parent card was seen: look now, not at the next slow poll
    // Well under the 5s bootstrap poll: only the immediate scan from kickScan can satisfy this.
    await until(() => expect(r.got.some((e) => looseData(e).agentId === 'kick')).toBe(true), 3_000);
  });

  it('holds a helper\'s steps until its parent card is known, then releases them in order', async () => {
    const r = rig();
    r.helper('abc', 'Find bug', ['Read', 'Grep'], null);
    r.watcher.start();
    // settle: negative — nothing may be emitted while the parent card is unknown.
    await settle();
    expect(r.got).toHaveLength(0); // buffered: nobody to tag them for
    r.index.recordParentAgentToolUse('toolu_parent', 'Find bug', 'Explore');
    await until(() => { r.watcher.flushAllPending(); expect(r.got).toHaveLength(2); }); // retry: the read is async
    expect(r.tools()).toEqual(['Read', 'Grep']);
    expect(r.got.every((e) => looseData(e).parentAgentToolUseId === 'toolu_parent')).toBe(true);

    // flushing one helper by id releases just that helper
    r.helper('def', 'Other', ['Edit'], null);
    r.watcher.kickScan();
    // WHY a signal: wait until the scan has actually tracked the helper, not a guessed delay.
    await until(() => expect((r.watcher as any).perFile.has('def')).toBe(true));
    r.index.recordParentAgentToolUse('toolu_p2', 'Other', 'Explore');
    await until(() => { r.watcher.flushPendingFor('def'); expect(r.tools()).toContain('Edit'); });
    expect(looseData(r.got.at(-1)!).parentAgentToolUseId).toBe('toolu_p2');
  });

  it('does not lose output when the parent card arrives while the helper\'s first read is in flight', async () => {
    const r = rig();
    r.helper('race', 'Race task', ['Read'], null);
    const realOpen = fs.promises.open;
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const open = vi.spyOn(fs.promises, 'open').mockImplementation((async (...a: Parameters<typeof realOpen>) => { await gate; return realOpen(...a); }) as typeof realOpen);
    try {
      r.watcher.start();
      await until(() => expect(r.watcher.trackedCount()).toBe(1));
      await until(() => expect(open).toHaveBeenCalled()); // the read is in flight
      r.index.recordParentAgentToolUse('toolu_parent_r', 'Race task', 'Explore');
      r.watcher.flushAllPending(); // nothing is buffered yet, so this finds nothing
      release();
      await until(() => expect(r.tools()).toEqual(['Read']));
      expect(looseData(r.got[0]).parentAgentToolUseId).toBe('toolu_parent_r');
    } finally { release(); }
  });

  it('rebuilds a multi-byte character split across two reads', async () => {
    const r = rig();
    r.index.recordParentAgentToolUse('toolu_parent_utf8', 'Emoji task', 'claude');
    fs.writeFileSync(path.join(r.dir, 'agent-utf8.meta.json'), JSON.stringify({ description: 'Emoji task', agentType: 'claude' }));
    const full = Buffer.from(JSON.stringify({ type: 'assistant', uuid: 'u-e', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'result 😀 done' }], stop_reason: null } }) + '\n');
    const cut = full.indexOf(Buffer.from('😀')) + 2; // mid-emoji
    fs.writeFileSync(r.file('utf8'), full.subarray(0, cut));
    r.watcher.start();
    // settle: negative — a half-written emoji must not be emitted.
    await settle(150);
    expect(r.got).toHaveLength(0);
    fs.appendFileSync(r.file('utf8'), full.subarray(cut));
    await until(() => { r.watcher.forceRereadFor('utf8'); expect(r.got.length).toBeGreaterThan(0); });
    const text = r.got.find((e) => e.type === 'assistant-text')!.data.text as string;
    expect(text).toContain('😀');
    expect(text).not.toContain('�');
  });

  it('replays helper history from disk for a reopened chat: every file, directory order, no blocking calls, missing folder is empty', async () => {
    const r = rig();
    for (const id of ['a1', 'a2', 'a3']) r.helper(id, 'Same task', [id === 'a1' ? 'Read' : id === 'a2' ? 'Grep' : 'Edit'], null);
    r.helper('def', 'Other', ['Plan'], null);
    const order = fs.readdirSync(r.dir).filter((n) => n.endsWith('.jsonl')).map((n) => n.slice(6, -6));
    const history = new SubagentIndex();
    for (const p of ['P1', 'P2', 'P3']) history.recordParentAgentToolUse(p, 'Same task', 'Explore');
    history.recordParentAgentToolUse('P4', 'Other', 'Explore');

    const sync = [vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'readdirSync'), vi.spyOn(fs, 'existsSync')];
    const events = await r.watcher.getHistory(history);
    for (const s of sync) expect(s).not.toHaveBeenCalled(); // reads in parallel, never blocking the app
    sync.forEach((s) => s.mockRestore());
    // Same-description helpers bind to parents first-come in directory order, even though reads run in parallel.
    expect(events.map((e) => looseData(e).agentId)).toEqual(order);
    expect(events.map((e) => looseData(e).parentAgentToolUseId)).toEqual(order.map((id) => (id === 'def' ? 'P4' : `P${['a1', 'a2', 'a3'].indexOf(id) + 1}`)));

    const gone = new SubagentWatcher({ sessionId: 's', subagentsDir: path.join(r.root, 'nope'), index: r.index, emit: () => undefined });
    expect(await gone.getHistory(new SubagentIndex())).toEqual([]);
  });
});

describe('a session that is already running when watching begins', () => {
  it('does not replay old lines, still streams new ones, reads a brand-new helper from byte zero, and loses nothing of a huge backlog', async () => {
    const r = rig({ replay: false });
    r.helper('old', 'Find bug', ['Read']);
    r.watcher.start();
    await until(() => expect((r.watcher as any).perFile.has('old')).toBe(true)); // tracked, so its start point is fixed
    // settle: negative — old lines must not replay once tracked.
    await settle(200);
    expect(r.got).toHaveLength(0);
    r.step('old', 'Grep');
    await until(() => expect(r.tools()).toEqual(['Grep']), WATCH_MS);

    await settle(150); // settle: well past NEW_FILE_MARGIN_MS — a helper created in the very instant of start() would count as already there
    r.helper('fresh', 'Fresh task', ['Edit']);
    await until(() => expect(r.tools()).toContain('Edit'), WATCH_MS);

    r.helper('big', 'Big task');
    fs.writeFileSync(r.file('big'), '');
    await until(() => expect((r.watcher as any).perFile.has('big')).toBe(true));
    const before = r.got.length;
    fs.appendFileSync(r.file('big'), bigBacklog()); // ~3 MiB: several capped reads, lines split across the cap
    await until(() => expect(r.got).toHaveLength(before + 3000), WATCH_MS);
    expect(new Set(r.got.map((e) => looseData(e).toolUseId)).size).toBe(before + 3000);
  });

  it('does not replay an existing file when the clock runs a tick behind the disk', async () => {
    const r = rig({ replay: false });
    r.helper('old', 'Find bug', ['Read']);
    // WHY pinned to the file's own time: start() sees a clock 20 ms earlier, as a Windows clock tick can make it.
    const born = fs.statSync(r.file('old'));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Math.floor(born.birthtimeMs || born.mtimeMs) - 20);
    try { r.watcher.start(); } finally { clock.mockRestore(); }
    await until(() => expect((r.watcher as any).perFile.has('old')).toBe(true));
    await settle(200); // settle: negative — nothing may replay
    expect(r.got).toHaveLength(0);
  });

  it('sees a helper that appears while a scan is already running, without waiting for the next poll', async () => {
    const r = rig();
    // Directory events are silenced so only the scan trigger itself can queue the follow-up scan.
    vi.spyOn(fs, 'watch').mockImplementation(() => Object.assign(new EventEmitter(), { close: () => undefined }) as unknown as fs.FSWatcher);
    const realReaddir = fs.promises.readdir as (...a: unknown[]) => Promise<unknown>;
    let release!: () => void; let first = true;
    const gate = new Promise<void>((res) => { release = res; });
    const readdir = vi.spyOn(fs.promises, 'readdir').mockImplementation((async (...a: unknown[]) => {
      const names = await realReaddir(...a); // listed BEFORE the helper exists
      if (first) { first = false; await gate; }
      return names;
    }) as typeof fs.promises.readdir);
    try {
      r.watcher.start();
      await until(() => expect(readdir).toHaveBeenCalled()); // the first scan is in flight
      r.helper('mid', 'Mid scan', ['Read']);
      r.watcher.kickScan(); // asks for another scan while one runs
      release();
      await until(() => expect(r.tools()).toEqual(['Read']), 3_000); // well under the 5s poll
    } finally { release(); }
  });

  it('collapses a burst of scan triggers into one scan plus one rerun', async () => {
    const r = rig();
    r.watcher.start();
    await until(() => expect((r.watcher as any).scanInFlight).toBeNull());
    const readdir = vi.spyOn(fs.promises, 'readdir');
    for (let i = 0; i < 20; i++) r.watcher.kickScan(); // e.g. 20 appended lines, 20 directory events
    // WHY count right when the scan settles, not after polling: the real directory watch may deliver a late event of
    // its own afterwards, which is a new burst and not a failure to coalesce this one.
    await (r.watcher as any).scanInFlight;
    expect(readdir.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(readdir.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('stop() mid-scan tracks and attaches nothing, and stop() mid-backlog ends delivery', async () => {
    const r = rig();
    r.helper('late', 'Late', ['Read']);
    const watch = vi.spyOn(fs, 'watch');
    r.watcher.start(); r.watcher.stop(); // the session closes before the async scan lands
    // settle: negative checks (nothing tracked, nothing emitted), so a fixed wait is right here
    await settle();
    expect(r.watcher.trackedCount()).toBe(0);
    expect(r.got).toEqual([]);
    expect(watch.mock.calls.every((c) => c[0] === r.dir)).toBe(true); // only the directory watch, no per-helper watch
    watch.mockRestore();

    const b = rig();
    b.helper('big', 'Big');
    fs.writeFileSync(b.file('big'), bigBacklog());
    b.watcher.start();
    await until(() => expect(b.got.length).toBeGreaterThan(0));
    b.watcher.stop();
    const atStop = b.got.length;
    // settle: a negative check (nothing more arrives after stop)
    await settle(300);
    expect(b.got).toHaveLength(atStop);
  });
});

describe('letting go of finished helpers and idle timers', () => {
  it('a finished helper drops its own watch and poll, is not replayed on a rescan, and a late write still arrives', async () => {
    const r = rig();
    r.helper('done', 'Finished task', ['Read']);
    setPlatform('win32'); // the per-file poll beside a healthy watch is a Windows-only safety net
    r.watcher.start();
    await until(() => expect(r.got.length).toBeGreaterThanOrEqual(1));
    expect(r.watcher.hasActivePoll('done')).toBe(true);
    setPlatform(realPlatform);
    expect(r.watcher.hasActiveWatch('done')).toBe(true);

    await r.watcher.settleByParent('toolu_parent_done');
    expect(r.watcher.hasActivePoll('done')).toBe(false);
    expect(r.watcher.hasActiveWatch('done')).toBe(false); // many tabs: a finished helper holds no watch
    expect(r.watcher.trackedCount()).toBe(1); // kept (offset only) so a rescan never replays it from byte 0

    r.watcher.kickScan();
    // settle: a negative check (the settled helper is not emitted again)
    await settle();
    expect(r.got).toHaveLength(1);
    r.step('done', 'Grep'); // the session's directory watch still sees a late write
    await until(() => expect(r.tools()).toContain('Grep'), WATCH_MS);
    await expect(r.watcher.settleByParent('toolu_never_seen')).resolves.toBeUndefined();

    r.watcher.stop();
    expect(r.watcher.trackedCount()).toBe(0);
  });

  describe('with timers counted', () => {
    const lazy = (o: Parameters<typeof rig>[0] = { mkdir: false }) => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); return rig(o); };

    it('arms no timer for a session with no helpers (Linux, macOS), but one bootstrap poll on Windows', () => {
      setPlatform('linux');
      lazy().watcher.start();
      expect(vi.getTimerCount()).toBe(0);
      setPlatform('win32');
      lazy().watcher.start();
      expect(vi.getTimerCount()).toBe(1);
    });

    it('arms the bootstrap poll on kickScan, and stands every timer down once the folder is watched and the helper bound', async () => {
      setPlatform('linux');
      const r = lazy();
      r.watcher.start(); r.watcher.kickScan(); // the parent card was seen, the folder is not created yet
      expect(vi.getTimerCount()).toBe(1);
      fs.mkdirSync(r.dir, { recursive: true });
      r.helper('k', 'Kicked task', ['Read']);
      await vi.advanceTimersByTimeAsync(5000);
      await until(() => expect(r.got.some((e) => looseData(e).agentId === 'k')).toBe(true));
      expect(vi.getTimerCount()).toBe(0);
      expect(r.watcher.hasActivePoll('k')).toBe(false);
    });

    it('arms the buffer-prune timer on the first held step and stands it down once the buffer empties', async () => {
      setPlatform('linux');
      const r = lazy({});
      r.helper('orphan', 'Early task', ['Read'], null);
      r.watcher.start();
      await until(() => expect(vi.getTimerCount()).toBe(1));
      expect(r.got).toEqual([]);
      r.index.recordParentAgentToolUse('toolu_parent_o', 'Early task', 'Explore');
      r.watcher.flushPendingFor('orphan');
      expect(r.got.some((e) => looseData(e).agentId === 'orphan')).toBe(true);
      await vi.advanceTimersByTimeAsync(5000); // the next prune tick finds nothing buffered
      expect(vi.getTimerCount()).toBe(0);
    });

    // Without the poll's drain of settled helpers, output a background helper writes after its parent's
    // result was silently lost on these paths (a settled helper has no watch of its own).
    it.each<[string, string, () => void, number]>([
      ['the directory watch cannot attach: the directory poll drains it', 'linux', () => { vi.spyOn(fs, 'watch').mockImplementation(() => { throw new Error('EMFILE'); }); }, 0],
      ['Windows watches attach but never fire: the safety-net poll drains it', 'win32', () => {
        vi.spyOn(fs, 'watch').mockImplementation(() => Object.assign(new EventEmitter(), { close: () => undefined }) as unknown as fs.FSWatcher);
      }, 0],
    ])('a settled helper\'s late write still arrives when %s', async (_n, platform, breakWatch) => {
      setPlatform(platform);
      const r = lazy({});
      r.helper('lf', 'Late fallback', ['Read']);
      breakWatch();
      r.watcher.start();
      await until(() => expect(r.got).toHaveLength(1));
      await r.watcher.settleByParent('toolu_parent_lf');
      r.step('lf', 'Grep');
      await vi.advanceTimersByTimeAsync(5000); // one poll tick
      await until(() => expect(r.tools()).toContain('Grep'));
      expect(r.got).toHaveLength(2); // drained once, not replayed
    });

    it('falls back to a directory poll plus a per-file poll when the directory cannot be watched', async () => {
      setPlatform('linux');
      const r = lazy({});
      r.helper('nw', 'No watch', ['Read']);
      vi.spyOn(fs, 'watch').mockImplementation(() => { throw new Error('EMFILE'); });
      r.watcher.start();
      await until(() => expect(r.watcher.hasActivePoll('nw')).toBe(true));
      expect(vi.getTimerCount()).toBe(2);
    });
  });
});

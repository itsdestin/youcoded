// Chat-search index upkeep: WHEN the app rebuilds the index. The worker thread and the live
// conversation services are replaced, so this checks the scheduling the app does on its own
// (startup, debounced changes, a change arriving mid-build, stop, failure). What the worker
// writes is checked in chatsearch-index-worker.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';

// vi.hoisted: index-service's imports are hoisted above this file's code, so the mock
// factories below need this state to exist first.
const state = vi.hoisted(() => ({
  list: vi.fn(() => { throw new Error('record enumeration must run in the worker'); }),
  core: vi.fn(() => { throw new Error('IO core must run in the worker'); }),
  tagList: vi.fn(async () => []),
  jobs: [] as { workerData: unknown }[],
  workers: [] as { emit: (event: string, value?: unknown) => void; terminate: ReturnType<typeof vi.fn> }[],
  spawnFails: false,
  tagsAvailable: true,
}));

vi.mock('../src/main/chatsearch-index/refresh-core', () => ({
  refreshChatsearchIndex: state.core,
  resolveTranscriptPathTwoStep: state.core,
}));
vi.mock('node:worker_threads', () => ({
  Worker: class {
    handlers = new Map<string, ((value?: unknown) => void)[]>();
    terminate = vi.fn(() => new Promise<number>(() => {})); // never resolves: exit is the only real signal
    unref = vi.fn();
    constructor(_file: string, options: { workerData: unknown }) {
      if (state.spawnFails) throw new Error('spawn failed');
      state.jobs.push(options);
      state.workers.push(this);
    }
    on(event: string, fn: (value?: unknown) => void) {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
      return this;
    }
    emit(event: string, value?: unknown) { for (const fn of this.handlers.get(event) ?? []) fn(value); }
  },
}));
vi.mock('../src/main/conversations/service', () => ({
  // Only the root is safe on main; list throws if production calls it.
  getConversationStore: () => ({ root: () => os.homedir(), list: state.list }),
  onConversationMetaChanged: () => () => {},
}));
vi.mock('../src/main/conversations/tag-registry-service', () => ({
  getTagRegistry: () => (state.tagsAvailable ? { root: () => os.homedir(), list: state.tagList } : null),
}));

import { requestChatsearchRefresh, startChatsearchIndex, stopChatsearchIndex } from '../src/main/chatsearch-index/index-service';
import { createIndexWorkerRunner } from '../src/main/chatsearch-index/index-worker-runner';

const workerCalls = () => state.jobs.length;
const home = os.homedir();
// Pumps microtasks without moving the clock, so an async chain reaches its next await.
const settle = async () => { await vi.advanceTimersByTimeAsync(0); await vi.advanceTimersByTimeAsync(0); };
const DEBOUNCE = 3_000;
const trigger = async () => { requestChatsearchRefresh(); await vi.advanceTimersByTimeAsync(DEBOUNCE); };
// A worker finishing normally: its reply, then its exit (the exit is what frees the slot).
const finish = async (i: number) => {
  state.workers[i].emit('message', { ok: true, value: true });
  state.workers[i].emit('exit', 0);
  await settle(); await settle();
};
const startAndSettle = async () => { startChatsearchIndex(); await settle(); };

describe('chat-search index upkeep', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const s of [state.jobs, state.workers]) s.length = 0;
    for (const m of [state.list, state.core, state.tagList]) m.mockClear();
    state.spawnFails = false;
    state.tagsAvailable = true;
  });
  afterEach(() => {
    stopChatsearchIndex();
    for (const worker of state.workers) worker.emit('exit', 1);
    vi.useRealTimers();
    // Whatever happened, the main thread never listed records, ran the IO core or folded tags itself.
    expect(state.list).not.toHaveBeenCalled();
    expect(state.core).not.toHaveBeenCalled();
    expect(state.tagList).not.toHaveBeenCalled();
  });

  it('starts one build at launch, handing the worker only folder roots (null when there is no tag registry)', async () => {
    await startAndSettle();
    expect(state.jobs[0].workerData).toEqual({ homeRoot: home, storeRoot: home, tagsRoot: home });

    stopChatsearchIndex();
    state.workers[0].emit('exit', 1);
    state.tagsAvailable = false;
    await startAndSettle();
    expect(state.jobs[1].workerData).toEqual({ homeRoot: home, storeRoot: home, tagsRoot: null });
  });

  it('remembers a change that arrives mid-build and runs one more build after it, but not when nothing arrived', async () => {
    await startAndSettle();
    await trigger(); // a tag/note change while build 1 is still running
    // Not a second concurrent build (it would race the lock) and not dropped.
    expect(workerCalls()).toBe(1);
    await finish(0);
    expect(workerCalls()).toBe(2);

    await finish(1); // nothing asked for another build during build 2
    expect(workerCalls()).toBe(2);
  });

  it('merges a burst of changes into one rerun that waits for the old worker to actually exit', async () => {
    await startAndSettle();
    state.workers[0].emit('message', { ok: true, value: true });
    requestChatsearchRefresh();
    requestChatsearchRefresh();
    await vi.advanceTimersByTimeAsync(DEBOUNCE);
    expect(workerCalls()).toBe(1); // a success reply alone does not free the writer slot
    state.workers[0].emit('exit', 0);
    await settle();
    expect(workerCalls()).toBe(2);
  });

  it('stopping discards queued reruns and late replies, and a restart is not confused by a stale success', async () => {
    await startAndSettle();
    await trigger();
    stopChatsearchIndex();
    expect(state.workers[0].terminate).toHaveBeenCalledOnce();
    state.workers[0].emit('message', { ok: true, value: true });
    // settle: a stopped app queues nothing, even after the old worker later exits and time passes.
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(workerCalls()).toBe(1);

    startChatsearchIndex(); // restart while the old worker has not exited: no second writer yet
    await settle();
    expect(workerCalls()).toBe(1);
    state.workers[0].emit('exit', 1);
    await settle();
    expect(workerCalls()).toBe(2);
    state.workers[0].emit('message', { ok: true, value: true }); // stale reply must not finish the new worker
    await trigger();
    expect(workerCalls()).toBe(2);
  });

  it('a rerun queued before stopping does not fire when the old worker later exits', async () => {
    await startAndSettle();
    await trigger();
    stopChatsearchIndex();
    await finish(0);
    // settle: no queued trigger survives a stop, however long we wait.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(workerCalls()).toBe(1);

    // The leftover "run again" flag must not leak into the next session of the app: one fresh
    // build that nothing interrupted is exactly one build, not one plus a phantom rerun.
    await startAndSettle();
    expect(workerCalls()).toBe(2);
    await finish(1);
    expect(workerCalls()).toBe(2);
  });

  it('never starts a replacement writer after a timeout until the old worker has really exited', async () => {
    await startAndSettle();
    state.workers[0].terminate.mockResolvedValueOnce(1); // even a resolved terminate is not the exit signal
    requestChatsearchRefresh();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(state.workers[0].terminate).toHaveBeenCalledOnce();
    expect(workerCalls()).toBe(1);
    state.workers[0].emit('message', { ok: true, value: true });
    await settle();
    expect(workerCalls()).toBe(1);
    state.workers[0].emit('exit', 1);
    await settle();
    expect(workerCalls()).toBe(2);
  });

  it.each(['error', 'exit', 'reply'] as const)('tries again on the next change after a worker %s failure', async (kind) => {
    await startAndSettle();
    if (kind === 'error') state.workers[0].emit('error', new Error('disk error'));
    if (kind === 'reply') state.workers[0].emit('message', { ok: false, error: 'failed build' });
    state.workers[0].emit('exit', kind === 'reply' ? 0 : 1);
    await settle();
    await trigger();
    expect(workerCalls()).toBe(2);
  });

  it('retries after a worker that could not even be created, with no fallback on the main thread', async () => {
    state.spawnFails = true;
    await startAndSettle();
    expect(workerCalls()).toBe(0);
    state.spawnFails = false;
    await trigger();
    expect(workerCalls()).toBe(1);
  });

  it.each(['stop', 'timeout'] as const)('the runner stops waiting on %s even if the worker never finishes terminating', async (kind) => {
    const runner = createIndexWorkerRunner({ timeoutMs: 100 });
    const job = { homeRoot: home, storeRoot: home, tagsRoot: home };
    const result = runner.run(job).catch((error: Error) => error.message);
    if (kind === 'stop') runner.stop();
    else await vi.advanceTimersByTimeAsync(100);
    expect(await result).toMatch(kind === 'stop' ? /stopped/ : /timed out/);
    // The caller is released, but the slot stays taken until the thread really exits.
    expect(runner.busy()).toBe(true);
    await expect(runner.run(job)).rejects.toThrow();
    state.workers[0].emit('exit', 1);
    expect(runner.busy()).toBe(false);
  });
});

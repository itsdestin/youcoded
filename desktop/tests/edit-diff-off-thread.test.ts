// A big rewrite must not be compared on the main process: it froze the whole app for seconds.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { structuredPatch } from 'diff';
import { diffHunks, EditTool, LARGE_CHANGE, type DiffWorkerLike } from '../src/main/harness/tools/edit';

vi.mock('../src/main/logger', () => ({ log: vi.fn() }));

const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag} ${i}`).join('\n') + '\n';

function fakeWorker() {
  const events = new EventEmitter();
  return Object.assign(events, { terminate: vi.fn() }) as EventEmitter & DiffWorkerLike & { terminate: ReturnType<typeof vi.fn> };
}

describe('diffHunks', () => {
  afterEach(() => vi.useRealTimers());

  it('compares a small change in place, exactly as jsdiff does', async () => {
    const before = lines(5_000, 'line'), after = before.replace('line 2500\n', 'changed\n');
    const spawn = vi.fn();
    await expect(diffHunks(before, after, 'f', spawn)).resolves.toEqual(structuredPatch('f', 'f', before, after).hunks);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('hands a large rewrite to the worker and returns its answer', async () => {
    const worker = fakeWorker();
    const spawn = vi.fn(() => worker);
    const pending = diffHunks(lines(2_000, 'old'), lines(2_000, 'new'), 'f', spawn);
    expect(spawn).toHaveBeenCalledWith({ oldText: lines(2_000, 'old'), newText: lines(2_000, 'new'), filePath: 'f' });
    const hunks = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }];
    worker.emit('message', hunks);
    worker.emit('exit', 0);
    await expect(pending).resolves.toBe(hunks);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['fails', (w: EventEmitter) => w.emit('error', new Error('out of memory'))],
    ['stops without an answer', (w: EventEmitter) => w.emit('exit', 1)],
    ['takes too long', () => vi.advanceTimersByTime(15_000)],
  ])('says "large change" when the worker %s', async (_name, happen) => {
    vi.useFakeTimers();
    const worker = fakeWorker();
    const pending = diffHunks(lines(2_000, 'old'), lines(2_000, 'new'), 'f', () => worker);
    happen(worker);
    await expect(pending).resolves.toEqual([LARGE_CHANGE]);
    expect(worker.terminate).toHaveBeenCalled();
  });

  it('ends the worker at once when the turn is stopped', async () => {
    const worker = fakeWorker();
    const stop = new AbortController();
    const pending = diffHunks(lines(2_000, 'old'), lines(2_000, 'new'), 'f', () => worker, stop.signal);
    stop.abort();
    expect(worker.terminate).toHaveBeenCalled();
    await expect(pending).resolves.toEqual([LARGE_CHANGE]);
  });

  it('starts no worker for a turn already stopped', async () => {
    const spawn = vi.fn(fakeWorker);
    await expect(diffHunks(lines(2_000, 'old'), lines(2_000, 'new'), 'f', spawn, AbortSignal.abort())).resolves.toEqual([LARGE_CHANGE]);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('says "large change" when no worker can be started', async () => {
    await expect(diffHunks(lines(2_000, 'old'), lines(2_000, 'new'), 'f', () => { throw new Error('no threads'); })).resolves.toEqual([LARGE_CHANGE]);
  });
});

describe('Edit with nothing to change', () => {
  it('says so and leaves the file alone', async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'yc-edit-'));
    const file = path.join(dir, 'a.txt');
    await fs.promises.writeFile(file, 'one\n');
    const { fingerprintOf } = await import('../src/main/harness/tools/file-fingerprint');
    const { canonicalize } = await import('../src/main/harness/tools/guards');
    const readRegistry = new Map([[canonicalize(file, dir), fingerprintOf(Buffer.from('one\n'))]]);
    const before = (await fs.promises.stat(file)).mtimeMs;
    const out = await EditTool.execute({ file_path: file, old_string: 'one', new_string: 'one' }, { cwd: dir, readRegistry } as any);
    expect(out.text).toContain('nothing changed');
    expect(out.structuredPatch).toEqual([]);
    expect((await fs.promises.stat(file)).mtimeMs).toBe(before);
    await fs.promises.rm(dir, { recursive: true, force: true });
  });
});

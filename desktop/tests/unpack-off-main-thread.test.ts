// Card 267 (read-aloud tiers): the ~10 s bzip2 decode of the 103 MB voice archive must never run on the main thread
// (performance rule 1: one thread serves every window). Only the worker file may import the decoder; everything else asks the service.
import { describe, it, expect, vi } from 'vitest';
import { promises as fsp } from 'fs';
import * as path from 'path';
import { createUnpackService, type UnpackWorkerLike } from '../src/main/voice/unpack-service';

const voiceDir = path.join(__dirname, '..', 'src', 'main', 'voice');

describe('the archive decoder stays off the main thread', () => {
  it('no main-process voice file imports the decoder or the tar reader, except the worker', async () => {
    const offenders: string[] = [];
    for (const f of await fsp.readdir(voiceDir)) {
      if (!f.endsWith('.ts') || f === 'unpack-worker.ts' || f === 'tar-bz2.ts' || f === 'bunzip2.ts') continue;
      const src = await fsp.readFile(path.join(voiceDir, f), 'utf8');
      if (/from ['"]\.\/(tar-bz2|bunzip2)['"]/.test(src)) offenders.push(f);
    }
    expect(offenders).toEqual([]);
  });

  it('voice-assets asks the unpack service, which starts a worker', async () => {
    const src = await fsp.readFile(path.join(voiceDir, 'voice-assets.ts'), 'utf8');
    expect(src).toMatch(/unpack-service/);
  });
});

function fakeWorker() {
  const handlers: Record<string, (...a: any[]) => void> = {};
  let terminated = 0;
  const w: UnpackWorkerLike & { emit: (e: string, ...a: any[]) => void; terminated: () => number } = {
    on(e: string, cb: (...a: any[]) => void) { handlers[e] = cb; },
    terminate() { terminated++; },
    emit: (e: string, ...a: any[]) => handlers[e]?.(...a),
    terminated: () => terminated,
  } as any;
  return w;
}

describe('createUnpackService', () => {
  it('hands the job to a worker and resolves with its answer, then lets the worker go', async () => {
    const w = fakeWorker(); let job: any;
    const unpack = createUnpackService({ spawn: (j) => { job = j; return w; } });
    const p = unpack('/a.tar.bz2', '/dest');
    w.emit('message', { ok: true, files: 7 });
    await expect(p).resolves.toEqual({ files: 7 });
    expect(job).toEqual({ archive: '/a.tar.bz2', dest: '/dest' });
    expect(w.terminated()).toBe(1);
  });
  it('rejects with the worker\'s own words when it reports a failure', async () => {
    const w = fakeWorker();
    const p = createUnpackService({ spawn: () => w })('/a', '/d');
    w.emit('message', { ok: false, message: 'a.tar.bz2 does not unpack: bad block checksum' });
    await expect(p).rejects.toThrow(/does not unpack/);
    expect(w.terminated()).toBe(1);
  });
  it('gives up after its time limit with a plain line, and lets the worker go', async () => {
    vi.useFakeTimers();
    const w = fakeWorker();
    const p = createUnpackService({ spawn: () => w, timeoutMs: 1000 })('/a', '/d');
    const assertion = expect(p).rejects.toThrow(/took longer than expected/);
    await vi.advanceTimersByTimeAsync(1001);
    await assertion;
    expect(w.terminated()).toBe(1);
    vi.useRealTimers();
  });
  it('rejects when the worker dies without answering', async () => {
    const w = fakeWorker();
    const p = createUnpackService({ spawn: () => w })('/a', '/d');
    w.emit('exit', 1);
    await expect(p).rejects.toThrow(/stopped before it finished/);
  });
});

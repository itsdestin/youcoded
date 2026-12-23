// Runs unpack-worker.ts, one Worker per archive. The caller verifies the checksum
// first.
import * as path from 'path';
import { Worker } from 'worker_threads';
import type { UnpackJob, UnpackReply } from './unpack-worker';

export interface UnpackWorkerLike {
  on(event: 'message', cb: (reply: UnpackReply) => void): unknown;
  on(event: 'error' | 'exit', cb: (...a: any[]) => void): unknown;
  terminate(): Promise<unknown> | void;
}
export type UnpackFn = (archive: string, dest: string) => Promise<{ files: number }>;

/** tsc emits the worker beside this file in dev and packaged builds. */
function nodeSpawn(job: UnpackJob): UnpackWorkerLike {
  return new Worker(path.join(__dirname, 'unpack-worker.js'), { workerData: job });
}

/** Real unpack takes seconds; past this it is stuck. */
const UNPACK_TIMEOUT_MS = 5 * 60_000;

export function createUnpackService(opts: { spawn?: (job: UnpackJob) => UnpackWorkerLike; timeoutMs?: number } = {}): UnpackFn {
  const spawn = opts.spawn ?? nodeSpawn;
  const timeoutMs = opts.timeoutMs ?? UNPACK_TIMEOUT_MS;
  return (archive, dest) => new Promise((resolve, reject) => {
    let settled = false;
    let worker: UnpackWorkerLike;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); void worker?.terminate(); fn(); };
    try { worker = spawn({ archive, dest }); } catch (e) { reject(e); return; }
    timer = setTimeout(() => finish(() => reject(new Error('Unpacking the download took longer than expected and was stopped. It was not installed; try again.'))), timeoutMs);
    worker.on('message', (r) => finish(() => (r.ok ? resolve({ files: r.files }) : reject(new Error(r.message)))));
    // The worker's own message verbatim; a generic line only if it dies silently.
    worker.on('error', (e: unknown) => finish(() => reject(e instanceof Error ? e : new Error(String(e)))));
    worker.on('exit', () => finish(() => reject(new Error('The unpacking step stopped before it finished. The download was not installed.'))));
  });
}

export const unpackInWorker: UnpackFn = createUnpackService();

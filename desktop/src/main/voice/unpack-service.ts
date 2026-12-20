// Starts the unpack worker (unpack-worker.ts) for one archive and answers when it is done (card 267, read-aloud tiers).
// One Worker per job, terminated the moment it answers, errors or exits, so its memory goes back with the thread
// (the same shape as image-resize-service.ts). The checksum of the archive is verified by the caller BEFORE this runs.
import * as path from 'path';
import { Worker } from 'worker_threads';
import type { UnpackJob, UnpackReply } from './unpack-worker';
/** Same two words as tar-bz2.ts's (declared here too so this file never imports the tar reader: tests/unpack-off-main-thread.test.ts). */
export type TarCompression = 'bz2' | 'gz';

export interface UnpackWorkerLike {
  on(event: 'message', cb: (reply: UnpackReply) => void): unknown;
  on(event: 'error' | 'exit', cb: (...a: any[]) => void): unknown;
  terminate(): Promise<unknown> | void;
}
export type UnpackFn = (archive: string, dest: string, compression?: TarCompression) => Promise<{ files: number }>;

/** The compiled worker sits beside this file in dev and packaged alike (tsc emits both into dist/main/voice/). */
function nodeSpawn(job: UnpackJob): UnpackWorkerLike {
  return new Worker(path.join(__dirname, 'unpack-worker.js'), { workerData: job });
}

/** WHY 5 minutes: the real archive unpacks in about 15 s here; a slow disk may take several times that, but a worker still going after five minutes is stuck. */
const UNPACK_TIMEOUT_MS = 5 * 60_000;

export function createUnpackService(opts: { spawn?: (job: UnpackJob) => UnpackWorkerLike; timeoutMs?: number } = {}): UnpackFn {
  const spawn = opts.spawn ?? nodeSpawn;
  const timeoutMs = opts.timeoutMs ?? UNPACK_TIMEOUT_MS;
  return (archive, dest, compression) => new Promise((resolve, reject) => {
    let settled = false;
    let worker: UnpackWorkerLike;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); void worker?.terminate(); fn(); };
    try { worker = spawn({ archive, dest, ...(compression ? { compression } : {}) }); } catch (e) { reject(e); return; }
    timer = setTimeout(() => finish(() => reject(new Error('Unpacking the download took longer than expected and was stopped. It was not installed; try again.'))), timeoutMs);
    worker.on('message', (r) => finish(() => (r.ok ? resolve({ files: r.files }) : reject(new Error(r.message)))));
    // WHY no invented cause: the worker's own message (a damaged file, a full disk) is passed on verbatim; only a worker that dies silently gets the plain line.
    worker.on('error', (e: unknown) => finish(() => reject(e instanceof Error ? e : new Error(String(e)))));
    worker.on('exit', () => finish(() => reject(new Error('The unpacking step stopped before it finished. The download was not installed.'))));
  });
}

/** The one the app uses. */
export const unpackInWorker: UnpackFn = createUnpackService();

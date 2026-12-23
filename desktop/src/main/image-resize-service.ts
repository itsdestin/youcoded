// Owns the resize worker threads: one Worker per job, terminated the moment it
// answers (or errors, or exceeds its time limit) so the decoded bitmap's
// memory goes back with the thread. image-prepare.ts already serialises jobs.
import * as path from 'path';
import { Worker } from 'worker_threads';
import type { ResizeFn, ResizeResult } from './harness/image-prepare';
import type { ResizeJob, ResizeReply } from './image-resize-worker';

export interface WorkerLike {
  on(event: 'message', cb: (reply: ResizeReply) => void): void;
  on(event: 'error' | 'exit', cb: (...a: any[]) => void): void;
  terminate(): Promise<unknown> | void;
}

/** The compiled worker sits beside this file, in dev and packaged alike. */
function workerPath(): string { return path.join(__dirname, 'image-resize-worker.js'); }

function nodeSpawn(job: ResizeJob): WorkerLike {
  return new Worker(workerPath(), { workerData: job });
}

/** Per-job time limit. A very large PNG took about 3 s on a fast idle machine; 15 s leaves room
 *  for slow ones without letting a stuck job hold the send. */
const RESIZE_JOB_TIMEOUT_MS = 15_000;

export function createResizeService(opts: { spawn?: (job: ResizeJob) => WorkerLike; jobTimeoutMs?: number } = {}): { resize: ResizeFn } {
  const spawn = opts.spawn ?? nodeSpawn;
  const jobTimeoutMs = opts.jobTimeoutMs ?? RESIZE_JOB_TIMEOUT_MS;
  const resize: ResizeFn = (req) => new Promise((resolve) => {
    let settled = false;
    const job: ResizeJob = { bytes: new Uint8Array(req.bytes.buffer, req.bytes.byteOffset, req.bytes.byteLength), width: req.width, height: req.height, format: req.format };
    const worker = spawn(job);
    const finish = (result: ResizeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(result);
    };
    // Resolve a typed failure, never reject: each reason gets its own message, and only
    // the worker's `undecodable` may blame the picture's format.
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout', afterMs: jobTimeoutMs }), jobTimeoutMs);
    worker.on('message', (reply) => finish(reply?.ok ? { ok: true, bytes: Buffer.from(reply.bytes.buffer, reply.bytes.byteOffset, reply.bytes.byteLength) }
      : { ok: false, reason: reply?.reason === 'undecodable' ? 'undecodable' : 'failed' }));
    worker.on('error', () => finish({ ok: false, reason: 'failed' }));
    worker.on('exit', () => finish({ ok: false, reason: 'failed' }));
  });
  return { resize };
}

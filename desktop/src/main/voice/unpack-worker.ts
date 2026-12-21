// Runs the voice archive's decode + untar (card 267, read-aloud tiers) as a Node worker_threads Worker, started by unpack-service.ts.
// WHY a worker: bzip2 on a 64 MB voice archive (the basic voice) is several seconds of pure CPU. Done on the main thread (even yielding between blocks) it still
// steals frames and input from every window (performance rule 1), so the whole job lives here and the main thread only waits for the answer.
// Self-contained apart from tar-bz2.ts so the compiled file runs standalone (as image-resize-worker.ts does).
import { parentPort, workerData } from 'worker_threads';
import { unpackTarBz2 } from './tar-bz2';

export interface UnpackJob { archive: string; dest: string }
export type UnpackReply = { ok: true; files: number } | { ok: false; message: string };

// Only act when started as a worker with a job (importing this file elsewhere, as a test might, does nothing).
if (parentPort && workerData && typeof (workerData as UnpackJob).archive === 'string') {
  const port = parentPort;
  const job = workerData as UnpackJob;
  unpackTarBz2(job.archive, job.dest).then(
    (r) => port.postMessage({ ok: true, files: r.files } satisfies UnpackReply),
    (e: unknown) => port.postMessage({ ok: false, message: e instanceof Error ? e.message : String(e) } satisfies UnpackReply),
  );
}

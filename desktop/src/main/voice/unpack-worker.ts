// Decode + untar in a worker_threads Worker: seconds of CPU that would cost frames
// on the main thread. Depends only on tar-bz2.ts so it runs standalone.
import { parentPort, workerData } from 'worker_threads';
import { unpackTarBz2 } from './tar-bz2';

export interface UnpackJob { archive: string; dest: string }
export type UnpackReply = { ok: true; files: number } | { ok: false; message: string };

// Importing without a job does nothing.
if (parentPort && workerData && typeof (workerData as UnpackJob).archive === 'string') {
  const port = parentPort;
  const job = workerData as UnpackJob;
  unpackTarBz2(job.archive, job.dest).then(
    (r) => port.postMessage({ ok: true, files: r.files } satisfies UnpackReply),
    (e: unknown) => port.postMessage({ ok: false, message: e instanceof Error ? e.message : String(e) } satisfies UnpackReply),
  );
}

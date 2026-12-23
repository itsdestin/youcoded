// One Office file to text, in a worker thread that office-text.ts starts and throws away.
import { parentPort, workerData, isMainThread } from 'worker_threads';
import { extractOffice, type OfficeKind, type OfficeText } from './office-extract';

export interface OfficeJob { bytes: Uint8Array; kind: OfficeKind }
export type OfficeReply = ({ ok: true } & OfficeText) | { ok: false; message: string };

export async function runOfficeJob(job: OfficeJob): Promise<OfficeReply> {
  try {
    // A view, not a copy: the worker owns these bytes.
    const bytes = Buffer.from(job.bytes.buffer, job.bytes.byteOffset, job.bytes.byteLength);
    return { ok: true, ...(await extractOffice(bytes, job.kind)) };
  } catch (e: any) {
    return { ok: false, message: String(e?.message ?? e) };
  }
}

if (!isMainThread && parentPort && (workerData as OfficeJob | undefined)?.kind) {
  void runOfficeJob(workerData as OfficeJob).then((reply) => parentPort!.postMessage(reply));
}

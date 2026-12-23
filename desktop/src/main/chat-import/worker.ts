// The import, off the main thread (service.ts starts it). Sends progress and then one result; a 'cancel' message
// stops it between two chats.
import { parentPort, workerData } from 'worker_threads';
import { runImport } from './run-import';

export interface ImportJob { filePath: string; folder: string; dryRun: boolean }

if (parentPort) {
  const port = parentPort;
  let cancelled = false;
  port.on('message', (m) => { if (m === 'cancel') cancelled = true; });
  void runImport({
    ...(workerData as ImportJob),
    cancelled: () => cancelled,
    onProgress: (progress) => port.postMessage({ progress }),
  }).then((result) => {
    port.postMessage({ result });
    port.close();
  });
}

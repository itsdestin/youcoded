// One content search, off the main thread.
import { parentPort, workerData } from 'node:worker_threads';
import { searchTurnFiles } from './search-files';
import type { SearchJob, SearchReply } from './search-service';

const job = workerData as SearchJob;
void searchTurnFiles(job.dir, job.query).then(
  (value) => { parentPort?.postMessage({ ok: true, ...value } satisfies SearchReply); },
  (error: unknown) => { parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) } satisfies SearchReply); },
);

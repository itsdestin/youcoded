// One import at a time, run in a worker. The imported folder is added to the person's own folders, never to
// ~/YouCoded/Projects: that would sync it off this computer.
import fs from 'fs';
import path from 'path';
import { Worker } from 'worker_threads';
import { IMPORTED_CHATS_FOLDER, type ChatImportProgress, type ChatImportResult } from '../../shared/chat-import-types';
import { addFolder } from '../folders-service';
import { log } from '../logger';
import { ManagedRoots } from '../sync-spaces/managed-roots';
import { getManagedRoots } from '../sync-spaces/service';
import { RECORD_NAME } from './run-import';
import type { ImportJob } from './worker';

/** ~/YouCoded/Imported chats. After "Turn on sync" moved it into Projects, carry on there rather than importing
 *  everything a second time. */
export async function importFolder(
  roots: { youcodedRoot: string; projectsRoot: string } = getManagedRoots() ?? new ManagedRoots(),
): Promise<string> {
  const synced = path.join(roots.projectsRoot, IMPORTED_CHATS_FOLDER);
  try {
    await fs.promises.access(path.join(synced, RECORD_NAME));
    return synced;
  } catch {
    return path.join(roots.youcodedRoot, IMPORTED_CHATS_FOLDER); // benign: never moved
  }
}

/** The slice of a Worker this uses; a test hands in its own. */
export interface ImportWorker {
  on(event: 'message' | 'error' | 'exit', listener: (value: any) => void): unknown;
  postMessage(message: unknown): void;
}

interface Running { worker: ImportWorker; progress: ChatImportProgress | null; done: Promise<ChatImportResult> }
let running: Running | null = null;

const spawnWorker = (job: ImportJob): ImportWorker => new Worker(path.join(__dirname, 'worker.js'), { workerData: job });

export async function startImport(
  filePath: string,
  dryRun: boolean,
  options: { folder?: string; spawn?: (job: ImportJob) => ImportWorker; register?: (folder: string) => void } = {},
): Promise<ChatImportResult> {
  // Looked up first: nothing may wait between the loop below and `running = job`.
  const folder = options.folder ?? await importFolder();
  // A second request (the window was reloaded mid-import) stops the first and waits, so two never write at once.
  while (running) { running.worker.postMessage('cancel'); await running.done; }
  const worker = (options.spawn ?? spawnWorker)({ filePath, folder, dryRun });
  let finish!: (r: ChatImportResult) => void;
  const job: Running = { worker, progress: null, done: new Promise((resolve) => { finish = resolve; }) };
  running = job;
  const end = (result: ChatImportResult) => {
    if (running !== job) return;
    running = null;
    if (result.ok === false) log('WARN', 'ChatImport', 'import failed', { error: result.error, detail: result.detail });
    // Listed as soon as anything is in it, even if the person stopped part way or a later part failed.
    if (!dryRun && ((result.ok && !result.cancelled) || (result.imported ?? 0) > 0)) {
      try { (options.register ?? ((f) => { addFolder(f, IMPORTED_CHATS_FOLDER); }))(folder); }
      catch (e) { log('WARN', 'ChatImport', 'could not list the folder', { error: String(e) }); }
    }
    finish(result);
  };
  worker.on('message', (m: { progress?: ChatImportProgress; result?: ChatImportResult }) => {
    if (m.progress) job.progress = m.progress;
    if (m.result) end(m.result);
  });
  worker.on('error', (e) => end({ ok: false, error: 'failed', detail: String(e?.message ?? e) }));
  worker.on('exit', () => end({ ok: false, error: 'failed', detail: 'stopped without an answer' })); // no-op once answered
  return job.done;
}

export const importProgress = (): ChatImportProgress | null => running?.progress ?? null;
export function cancelImport(): void { running?.worker.postMessage('cancel'); }

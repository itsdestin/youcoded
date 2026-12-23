// The main-process side of reading Word, Excel and PowerPoint files: one worker per file, one at a time,
// with a time and memory limit. The parsing itself is office-extract.ts.
import * as fs from 'fs';
import * as path from 'path';
import { Worker } from 'worker_threads';
import type { OfficeKind } from './office-extract';
import type { OfficeJob, OfficeReply } from './office-text-worker';

const KINDS: Record<string, OfficeKind> = {
  '.docx': 'docx', '.docm': 'docx', '.dotx': 'docx',
  '.xlsx': 'xlsx', '.xlsm': 'xlsx', '.xltx': 'xlsx',
  '.pptx': 'pptx', '.pptm': 'pptx', '.ppsx': 'pptx', '.potx': 'pptx',
};

export function officeKindFor(filePath: string): OfficeKind | undefined {
  return KINDS[path.extname(filePath).toLowerCase()];
}

const OFFICE_TIMEOUT_MS = 60_000;
const WORKER_HEAP_MB = 768;

export interface OfficeWorkerLike {
  on(event: 'message', cb: (reply: OfficeReply) => void): void;
  on(event: 'error' | 'exit', cb: (e: any) => void): void;
  terminate(): Promise<unknown> | void;
}
type Spawn = (job: OfficeJob) => OfficeWorkerLike;

const nodeSpawn: Spawn = (job) =>
  new Worker(path.join(__dirname, 'office-text-worker.js'), { workerData: job, resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB } });

let spawn: Spawn = nodeSpawn;
let timeoutMs = OFFICE_TIMEOUT_MS;
/** Tests run the TypeScript source, where there is no compiled worker to start. No argument restores. */
export function setOfficeWorkerForTests(fake?: Spawn, limitMs = OFFICE_TIMEOUT_MS): void {
  spawn = fake ?? nodeSpawn;
  timeoutMs = limitMs;
  cached = undefined;
}

const INTERRUPTED: OfficeReply = { ok: false, message: 'was not read: the user interrupted.' };

function runWorker(job: OfficeJob, signal: AbortSignal): Promise<OfficeReply> {
  return new Promise((resolve) => {
    let settled = false;
    let worker: OfficeWorkerLike;
    try {
      worker = spawn(job);
    } catch (e: any) {
      resolve({ ok: false, message: `could not be read: the reader did not start (${e?.message ?? e}).` });
      return;
    }
    const finish = (reply: OfficeReply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      void worker.terminate();
      resolve(reply);
    };
    const fail = (message: string) => finish({ ok: false, message });
    const onAbort = () => finish(INTERRUPTED);
    const timer = setTimeout(() => fail(`took more than ${Math.round(timeoutMs / 1000)} seconds to read, so it was stopped. It is very large or complex.`), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    worker.on('message', finish);
    worker.on('error', (e) => fail(e?.code === 'ERR_WORKER_OUT_OF_MEMORY'
      ? 'needs more memory to read than the app allows, so it was stopped. It is very large or complex.'
      : `could not be read (${e?.message ?? e}).`));
    worker.on('exit', () => fail('could not be read: the reader stopped without an answer.'));
    if (signal.aborted) onAbort();
  });
}

// Never two parses at once: each can hold hundreds of megabytes.
let chain: Promise<unknown> = Promise.resolve();
// The last file parsed, so the next page of a long one is not parsed again.
let cached: { key: string; reply: OfficeReply } | undefined;

/** `key` identifies the file's bytes (its fingerprint). Never throws for a bad file. */
export function readOfficeText(absPath: string, kind: OfficeKind, key: string, signal: AbortSignal): Promise<OfficeReply> {
  const run = async (): Promise<OfficeReply> => {
    if (signal.aborted) return INTERRUPTED;
    if (cached?.key === `${kind}|${key}`) return cached.reply;
    const reply = await runWorker({ bytes: await fs.promises.readFile(absPath), kind }, signal);
    if (reply.ok) cached = { key: `${kind}|${key}`, reply };
    return reply;
  };
  const next = chain.then(run, run);
  // benign: the caller gets the rejection from `next`; this copy only keeps one failure from blocking the queue.
  chain = next.catch(() => undefined);
  // Stop must not wait out another chat's parse ahead of this one in the queue.
  return new Promise((resolve, reject) => {
    const stop = () => resolve(INTERRUPTED);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    void next.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** For Write and Edit: saving plain text over a real Office file would destroy it, and their usual "Read it
 *  first" would send the model round in a circle. Null when the file is not one. */
export async function officeOverwriteRefusal(absPath: string): Promise<string | null> {
  if (!officeKindFor(absPath)) return null;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(absPath, 'r');
    const head = Buffer.alloc(4);
    await handle.read(head, 0, 4, 0);
    const word = head.readUInt32BE(0);
    if (word !== 0x504b0304 && word !== 0xd0cf11e0) return null;
  } catch {
    return null; // missing or unreadable: the caller's own checks say so
  } finally {
    await handle?.close();
  }
  return 'is an Office file. This tool writes plain text, which would destroy it. Save your version under a new name '
    + '(for example .md or .csv), or change it with a script through Bash.';
}

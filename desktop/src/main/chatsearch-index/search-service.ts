// `chatsearch:search`: which past conversations contain these words. Both doors (computer and phone) call this.
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { chatsearchDir } from './index-store';
import { chatsearchIndexState, freshenChatsearchIndex } from './index-service';
import { contentQueryTerms, CONTENT_QUERY_MAX, type ContentHit, type ContentSearchResponse, type PartialContentHit } from '../../shared/content-search-types';

export interface SearchJob { dir: string; query: string }
export type SearchReply = { ok: true; hits: ContentHit[]; partials?: PartialContentHit[]; files: number } | { ok: false; error: string };

const TIMEOUT_MS = 30_000;

export function runSearchWorker(job: SearchJob, entry = path.join(__dirname, 'search-worker.js')): Promise<SearchReply> {
  return new Promise((resolve) => {
    let worker: Worker;
    try { worker = new Worker(entry, { workerData: job }); }
    catch (e) { resolve({ ok: false, error: e instanceof Error ? e.message : String(e) }); return; }
    const finish = (reply: SearchReply) => { clearTimeout(timer); resolve(reply); };
    const timer = setTimeout(() => {
      finish({ ok: false, error: 'Searching took too long.' });
      // benign: a worker that will not stop is already answered for.
      void worker.terminate().catch(() => {});
    }, TIMEOUT_MS);
    worker.once('message', (reply: SearchReply) => finish(reply));
    worker.once('error', (e) => finish({ ok: false, error: e.message }));
    // Ignored after a message or error: a promise settles once.
    worker.once('exit', (code) => finish({ ok: false, error: `The search stopped unexpectedly (code ${code}).` }));
  });
}

const deps = {
  run: (job: SearchJob) => runSearchWorker(job),
  state: chatsearchIndexState,
  freshen: freshenChatsearchIndex,
  dir: () => chatsearchDir(os.homedir()),
};

export async function searchConversations(query: unknown, d: typeof deps = deps): Promise<ContentSearchResponse> {
  if (typeof query !== 'string' || query.length > CONTENT_QUERY_MAX) return { ok: false, error: 'Expected a shorter search' };
  if (!contentQueryTerms(query)) return { ok: true, hits: [], building: false };
  const stale = d.freshen();
  const reply = await d.run({ dir: d.dir(), query });
  if (!reply.ok) return reply;
  const { building, error } = d.state();
  // No index and a failed read is a failure, not "no chat says that".
  if (reply.files === 0 && !building && error) return { ok: false, error };
  return { ok: true, hits: reply.hits, ...(reply.partials?.length ? { partials: reply.partials } : {}), building, ...(stale ? { stale } : {}) };
}

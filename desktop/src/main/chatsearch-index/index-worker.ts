import { parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import { createConversationStore } from '../conversations/conversation-store';
import { createTagRegistry } from '../conversations/tag-registry';
import { ccProjectSlug, nativeStoreSlug } from '../slug-encoding';
import { AGY_LANE_DIR } from '../agy/store';
import { fileExistsOnDisk, refreshChatsearchIndex, resolveTranscriptPathTwoStep } from './refresh-core';
import type { ConversationRecord } from '../conversations/store-core';
import { PROVIDER_CAPS } from '../../shared/session-capabilities';
import type { IndexJob, IndexReply } from './index-worker-runner';

// Records load here, not via workerData: list() parses on its caller's thread, and cloning them is history-sized work.
const LANE_FOLDER = {
  claude: path.join('.claude', 'projects'),
  native: path.join('.youcoded', 'sessions'),
  antigravity: path.join('.youcoded', AGY_LANE_DIR),
} as const;

async function refresh(job: IndexJob): Promise<boolean> {
  const store = createConversationStore(job.storeRoot);
  const lanes = await Promise.all((['claude', 'native', 'antigravity'] as const).map(async (provider) => {
    // Native slug differs from CC's (Windows drive casing); Antigravity has its own folder.
    const localPath = (rec: ConversationRecord) =>
      path.join(job.homeRoot, LANE_FOLDER[provider], (provider === 'claude' ? ccProjectSlug : nativeStoreSlug)(rec.originalPath), `${rec.id}.jsonl`);
    const records = await store.list(provider).catch(() => []);
    if (PROVIDER_CAPS[provider].syncsTranscript) {
      return { provider, lane: provider, records, resolveTranscriptPath: (rec: ConversationRecord) => resolveTranscriptPathTwoStep(rec, localPath(rec), job.storeRoot) };
    }
    // Never copied between computers, so a record with no file here belongs to another one.
    return { provider, lane: provider, records: records.filter((rec) => fileExistsOnDisk(localPath(rec))), resolveTranscriptPath: localPath };
  }));
  const tagLabels = new Map<string, string>();
  // Tag parsing is synchronous, so it stays off main too. Unavailable = unlabeled.
  try {
    if (job.tagsRoot !== null) {
      for (const tag of await createTagRegistry(job.tagsRoot).list()) tagLabels.set(tag.id, tag.label);
    }
  } catch { /* unlabeled is acceptable; an empty conversation index is not */ }
  return refreshChatsearchIndex({ ...job, lanes, tagLabels });
}

void refresh(workerData as IndexJob).then(
  (value) => { parentPort?.postMessage({ ok: true, value } satisfies IndexReply); },
  (error: unknown) => { parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) } satisfies IndexReply); },
);

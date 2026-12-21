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

// WHY load records here, not via workerData: list() awaits IO but still parses
// records and repairs conflicts on its caller's thread. Cloning the complete
// collection into workerData would also leave history-sized work on main.
const LANE_FOLDER = {
  claude: path.join('.claude', 'projects'),
  native: path.join('.youcoded', 'sessions'),
  antigravity: path.join('.youcoded', AGY_LANE_DIR),
} as const;

async function refresh(job: IndexJob): Promise<boolean> {
  const store = createConversationStore(job.storeRoot);
  const lanes = await Promise.all((['claude', 'native', 'antigravity'] as const).map(async (provider) => {
    // Preserve the frozen native slug; CC's Windows drive casing differs.
    // WHY a three-way table, not a ternary: each lane has its own folder; Antigravity's is the sibling `antigravity-sessions` (agy/store.ts).
    const localPath = (rec: ConversationRecord) =>
      path.join(job.homeRoot, LANE_FOLDER[provider], (provider === 'claude' ? ccProjectSlug : nativeStoreSlug)(rec.originalPath), `${rec.id}.jsonl`);
    const records = await store.list(provider).catch(() => []);
    if (PROVIDER_CAPS[provider].syncsTranscript) {
      return { provider, lane: provider, records, resolveTranscriptPath: (rec: ConversationRecord) => resolveTranscriptPathTwoStep(rec, localPath(rec), job.storeRoot) };
    }
    // WHY only the ones with a file here: this kind of chat is never copied between computers, so any other record is another computer's.
    return { provider, lane: provider, records: records.filter((rec) => fileExistsOnDisk(localPath(rec))), resolveTranscriptPath: localPath };
  }));
  const tagLabels = new Map<string, string>();
  // WHY reuse the registry IO shell: preserve conflict folding and tombstones,
  // but keep synchronous tag parsing off main too. Unavailable means unlabeled.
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

/**
 * chatsearch index lifecycle. Refreshes at app start, session quiesce and in-app metadata changes (without that
 * last one, a tag applied in the app is invisible to the CLI until relaunch).
 */

import os from 'node:os';
import { getConversationStore, onConversationMetaChanged } from '../conversations/service';
import { getTagRegistry } from '../conversations/tag-registry-service';
import { perfMark } from '../perf-marks';
import { createIndexWorkerRunner } from './index-worker-runner';

// Keeps the IO-core API without pulling the live service into workers.
export { refreshChatsearchIndex, resolveTranscriptPathTwoStep } from './refresh-core';

/** Coalesce bursts of metadata changes into one refresh. */
const META_DEBOUNCE_MS = 3_000;

let started = false;
let debounceTimer: NodeJS.Timeout | null = null;
let unsubscribeMeta: (() => void) | null = null;
let inFlight = false;
// A trigger arrived while a cycle was running.
let pendingRerun = false;

let generation = 0;
const runner = createIndexWorkerRunner({ onIdle: () => {
  // Only exit frees the writer slot: terminate may wait on filesystem IO.
  if (started && pendingRerun && !inFlight) {
    pendingRerun = false;
    void refreshFromLiveState();
  }
} });

/** Gather live inputs from the store + tag registry and run one cycle. */
async function refreshFromLiveState(): Promise<void> {
  if (!started) return;
  if (inFlight || runner.busy()) {
    // Remember, do not drop: a cycle can outlast the debounce, and the change would stay unindexed.
    pendingRerun = true;
    return;
  }
  const store = getConversationStore();
  if (!store) return; // store unavailable this launch — nothing to index

  inFlight = true;
  const cycle = generation;
  // Lets the startup perf marks show overlap with other background work.
  perfMark('bg:chatsearch-refresh:start');
  try {
    // Only roots go to the worker: registry.list() reads every tag file synchronously despite being async.
    let tagsRoot: string | null = null;
    try { tagsRoot = getTagRegistry()?.root() ?? null; }
    catch { /* unavailable registry degrades to unlabeled tags */ }

    // list() and parsing grow with history and would freeze main.
    if (!started || cycle !== generation) return;
    await runner.run({ homeRoot: os.homedir(), storeRoot: store.root(), tagsRoot });
  } catch {
    // The previous index stays; the CLI's age banner shows staleness.
  } finally {
    perfMark('bg:chatsearch-refresh:done');
    inFlight = false;
    if (started && pendingRerun && !runner.busy()) {
      pendingRerun = false;
      void refreshFromLiveState();
    }
  }
}

/** Safe to call from anywhere in main. Never throws. */
export function requestChatsearchRefresh(): void {
  if (!started) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => { void refreshFromLiveState(); }, META_DEBOUNCE_MS);
  debounceTimer.unref?.();
}

export function startChatsearchIndex(): void {
  stopChatsearchIndex();
  started = true;
  unsubscribeMeta = onConversationMetaChanged(() => { requestChatsearchRefresh(); });
  // Claude Code sessions happen with the app closed, so the index is usually behind at launch.
  void refreshFromLiveState();
}

export function stopChatsearchIndex(): void {
  started = false;
  generation++;
  pendingRerun = false;
  runner.stop();
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  unsubscribeMeta?.();
  unsubscribeMeta = null;
}

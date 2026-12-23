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
/** A search re-reads transcripts only when the last read is older than this. */
const FRESH_MS = 60_000;

let started = false;
let debounceTimer: NodeJS.Timeout | null = null;
let unsubscribeMeta: (() => void) | null = null;
let inFlight = false;
// A trigger arrived while a cycle was running.
let pendingRerun = false;
// For search: whether the first read since launch has finished, and how the last one went.
let firstCycleDone = false;
let lastDoneAt = 0;
let lastError: string | null = null;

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
  // Store unavailable this launch: nothing to index, and search must not wait for it.
  if (!store) { firstCycleDone = true; return; }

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
    lastError = null;
  } catch (e) {
    // The previous index stays; the CLI's age banner shows staleness. Search says this when there is no index at all.
    lastError = e instanceof Error ? e.message : String(e);
  } finally {
    perfMark('bg:chatsearch-refresh:done');
    inFlight = false;
    if (cycle === generation) { firstCycleDone = true; lastDoneAt = Date.now(); }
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

export function chatsearchIndexState(): { building: boolean; error: string | null } {
  return { building: started && !firstCycleDone, error: lastError };
}

/** A search wants recent messages too; open sessions have not been read since they started. Returns whether a
 *  read was asked for. */
export function freshenChatsearchIndex(): boolean {
  if (!started || !firstCycleDone || Date.now() - lastDoneAt <= FRESH_MS) return false;
  requestChatsearchRefresh();
  return true;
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
  firstCycleDone = false;
  lastDoneAt = 0;
  lastError = null;
  runner.stop();
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  unsubscribeMeta?.();
  unsubscribeMeta = null;
}

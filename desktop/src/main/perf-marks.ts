// Startup timing marks for the perf lab. Written to disk only when YOUCODED_PERF_LOG names a file.
// Sync append on purpose: a mark must survive a crash a millisecond later.
import fs from 'fs';

const PERF_LOG = process.env.YOUCODED_PERF_LOG || '';

// hitch-recorder.ts needs the boot marks in normal use too, so they are also kept in memory,
// capped because some marks repeat.
const MAX_KEPT = 120;
const kept: Array<{ name: string; t: number }> = [];

/** The marks recorded so far this launch (name + epoch ms), oldest first. A copy. */
export function getPerfMarks(): Array<{ name: string; t: number }> { return kept.slice(); }

export function perfMark(name: string, detail?: Record<string, unknown>): void {
  if (kept.length < MAX_KEPT) kept.push({ name, t: Date.now() });
  if (!PERF_LOG) return;
  try {
    fs.appendFileSync(PERF_LOG, JSON.stringify({ ...detail, name, t: Date.now(), pid: process.pid }) + '\n');
  } catch { /* never let instrumentation break boot */ }
}

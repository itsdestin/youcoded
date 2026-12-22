// The pure decisions behind "Use a local model" on the setup card: which model to suggest, and what the band
// above the message box says about the setup download.
import fs from 'fs';
import path from 'path';
import type { CuratedModel, DownloadProgress, InstalledLocalModel } from '../shared/model-manager-types';
import { atomicWriteSync } from './atomic-write';

const GiB = 1024 ** 3;

/** Never a 'large' one: tens of gigabytes is the wrong first download. */
export function pickSuggestedModel(curated: CuratedModel[], totalMemoryBytes: number): CuratedModel | null {
  if (curated.length === 0) return null;
  const small = curated.filter((m) => m.tier === 'small');
  const everyday = curated.filter((m) => m.tier === 'everyday');
  if (totalMemoryBytes < 16 * GiB) {
    if (small.length === 0) return everyday[0] ?? curated[0];
    return totalMemoryBytes < 12 * GiB ? small[0] : small[small.length - 1];
  }
  return everyday[0] ?? small[small.length - 1] ?? curated[0];
}

/** The download setup finished on — the only download the band ever announces. */
export interface SetupDownloadRecord {
  repo: string;
  quant: string;
  label: string;
  startedAt: number;
}

const RECORD_FILE = 'first-run-local-download.json';

export function readSetupDownload(dir: string): SetupDownloadRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, RECORD_FILE), 'utf8'));
    return parsed && typeof parsed.repo === 'string' && typeof parsed.quant === 'string' ? parsed : null;
  } catch { return null; }
}

export function writeSetupDownload(dir: string, record: SetupDownloadRecord): void {
  atomicWriteSync(path.join(dir, RECORD_FILE), JSON.stringify(record, null, 2));
}

export function clearSetupDownload(dir: string): void {
  try { fs.rmSync(path.join(dir, RECORD_FILE), { force: true }); } catch { /* nothing to clear */ }
}

import type { SetupDownloadStatus } from '../shared/first-run-types';
export type { SetupDownloadStatus };

const pct = (received: number, total: number | null | undefined) =>
  total && total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;

/** Null = show nothing. 'gone' = the setup model was deleted, so the record should go too.
 *  Only the first download, while nothing else can answer; never one from Settings. */
export function computeSetupDownloadStatus(input: {
  record: SetupDownloadRecord | null;
  otherUsable: boolean;
  /** The newest progress event for the record's repo + quant this launch, and the first one seen. */
  live: { latest: DownloadProgress; first: { at: number; bytes: number } } | null;
  /** Null = the list could not be read, which says nothing about what was deleted. */
  installed: InstalledLocalModel[] | null;
  now: number;
  /** The engine that runs local models. Absent = taken as installed. */
  engine?: { installed: boolean; installing: boolean; percent: number; error: string | null };
}): SetupDownloadStatus | 'gone' | null {
  const { record, otherUsable, live, installed, now, engine } = input;
  if (!record || otherUsable) return null;
  const base = { modelLabel: record.label };
  const engineReady = engine?.installed !== false;

  const row = installed?.find((m) => m.repo === record.repo && m.quant === record.quant);
  if (row?.status === 'complete' || live?.latest.state === 'done') {
    if (engineReady) return { ...base, state: 'done', percent: 100, minutesLeft: null };
    const failed = !engine!.installing && engine!.error ? { message: engine!.error } : {};
    return { ...base, state: 'engine', percent: engine!.percent, minutesLeft: null, ...failed };
  }
  // Another model that is complete and can run answers instead.
  if (engineReady && installed?.some((m) => m.status === 'complete')) return null;

  if (live && (live.latest.state === 'downloading' || live.latest.state === 'verifying')) {
    const { receivedBytes, totalBytes } = live.latest;
    const elapsed = now - live.first.at;
    const rate = elapsed > 0 ? (receivedBytes - live.first.bytes) / elapsed : 0; // bytes per ms
    // 5-second floor: the opening burst would promise a time it cannot keep.
    const minutesLeft = elapsed >= 5000 && rate > 0 && totalBytes > receivedBytes
      ? Math.max(1, Math.ceil((totalBytes - receivedBytes) / rate / 60000))
      : null;
    return { ...base, state: 'downloading', percent: pct(receivedBytes, totalBytes), minutesLeft };
  }

  // Nothing on disk and nothing moving: deleted (a pause or a failure mid-way leaves a part-file's row).
  if (installed && !row && (!live || live.latest.state === 'cancelled')) return 'gone';
  if (!installed && !live) return null;

  const why = live?.latest.state === 'cancelled' ? { paused: true }
    : live?.latest.state === 'error' && live.latest.message ? { message: live.latest.message }
    : {};
  return { ...base, state: 'stopped', percent: row ? pct(row.sizeBytes, row.totalSizeBytes) : 0, minutesLeft: null, ...why };
}

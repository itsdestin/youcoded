// The pure decisions behind "Use a local model" on the setup card: which model to suggest, and what the band
// above the message box says about the setup download.
import fs from 'fs';
import path from 'path';
import type { CuratedModel, DownloadProgress, InstalledLocalModel } from '../shared/model-manager-types';
import { atomicWriteSync } from './atomic-write';
import { log } from './logger';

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

/** Deleting the setup model ends its band; a download that failed would otherwise leave it up with nothing to resume. */
export function clearSetupDownloadFor(dir: string, row: InstalledLocalModel | undefined): void {
  const record = readSetupDownload(dir);
  if (record && row && row.repo === record.repo && row.quant === record.quant) clearSetupDownload(dir);
}

import type { SetupDownloadStatus } from '../shared/first-run-types';
export type { SetupDownloadStatus };

/** "Done" is repeated for a few seconds: several bands poll, and the first read forgets the record. */
export function createReadyNotice(forMs = 10_000) {
  let last: { status: SetupDownloadStatus; at: number } | null = null;
  return {
    note(status: SetupDownloadStatus, now: number): void { last = { status, at: now }; },
    read(now: number): SetupDownloadStatus | null { return last && now - last.at < forMs ? last.status : null; },
  };
}

const pct = (received: number, total: number | null | undefined) =>
  total && total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;

let runnerRun: Promise<void> | null = null;
let runnerError: string | null = null;

/** Why the model runner could not be installed this launch, once the retry has failed too. */
export function setupRunnerError(): string | null { return runnerError; }

/** Install the runner the setup model needs, trying twice. Nothing else ever retries a first install. Never rejects. */
export function ensureSetupRunner(engine: { installed(): boolean; install(): Promise<unknown> }, retryDelayMs = 5000): Promise<void> {
  if (engine.installed()) return Promise.resolve();
  runnerRun ??= (async () => {
    runnerError = null;
    for (let attempt = 1; attempt <= 2 && !engine.installed();) {
      try { await engine.install(); return; }
      catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        // Someone pressed Install in Settings. Wait it out without using up a try: if theirs fails,
        // ours still runs, so the band never sits on "Finishing" with nothing installing.
        if (!/already running/i.test(message)) {
          log('WARN', 'first-run', 'Model runner install failed', { attempt, error: message });
          if (attempt === 2) runnerError = message;
          attempt++;
          if (attempt > 2) break;
        }
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
  })().finally(() => { runnerRun = null; });
  return runnerRun;
}

/** The record points at nothing: no file, nothing moving, and not one this launch is still starting. */
export function isStaleSetupDownload(input: {
  record: SetupDownloadRecord;
  live: DownloadProgress | null;
  /** Null = the list could not be read, which proves nothing. */
  installed: InstalledLocalModel[] | null;
  launchedAt: number;
}): boolean {
  const { record, live, installed, launchedAt } = input;
  if (!installed) return false;
  const row = installed.find((m) => m.repo === record.repo && m.quant === record.quant);
  if (row && row.status !== 'untraceable') return false;
  if (live) return live.state === 'cancelled';
  return record.startedAt < launchedAt;
}

/** Null = show nothing. Only the first download, while nothing else can answer; never one from Settings. */
export function computeSetupDownloadStatus(input: {
  record: SetupDownloadRecord | null;
  otherUsable: boolean;
  /** The newest progress event for the record's repo + quant this launch, and the first one seen. */
  live: { latest: DownloadProgress; first: { at: number; bytes: number } } | null;
  installed: InstalledLocalModel[];
  now: number;
  /** The model runner: a downloaded model cannot answer without it. */
  runner: { installed: boolean; error: string | null };
}): SetupDownloadStatus | null {
  const { record, otherUsable, live, installed, now, runner } = input;
  if (!record || otherUsable) return null;
  const base = { modelLabel: record.label };

  const row = installed.find((m) => m.repo === record.repo && m.quant === record.quant);
  if (row?.status === 'complete' || live?.latest.state === 'done') {
    const full = { ...base, percent: 100, minutesLeft: null };
    if (runner.installed) return { ...full, state: 'done' };
    return runner.error ? { ...full, state: 'stopped', problem: runner.error, runnerFailed: true } : { ...full, state: 'finishing' };
  }
  // Another model that is complete and can run answers instead.
  if (runner.installed && installed.some((m) => m.status === 'complete')) return null;

  if (live && (live.latest.state === 'downloading' || live.latest.state === 'verifying')) {
    const { receivedBytes, totalBytes } = live.latest;
    const elapsed = now - live.first.at;
    const rate = elapsed > 0 ? (receivedBytes - live.first.bytes) / elapsed : 0; // bytes per ms
    // 5-second floor: the opening burst would promise a time it cannot keep.
    const minutesLeft = elapsed >= 5000 && rate > 0 && totalBytes > receivedBytes
      ? Math.max(1, Math.ceil((totalBytes - receivedBytes) / rate / 60000))
      : null;
    return { ...base, state: 'downloading', percent: pct(receivedBytes, totalBytes), minutesLeft, downloadId: live.latest.downloadId, modelId: live.latest.modelId ?? row?.id };
  }

  if (row?.status === 'unfinished' || live) {
    // "Setup closed" is only true when nothing happened this launch; otherwise say what did.
    const problem = live?.latest.state === 'cancelled' || (!live && row?.paused) ? 'The download is paused.' : live?.latest.message;
    return { ...base, state: 'stopped', percent: row ? pct(row.sizeBytes, row.totalSizeBytes) : 0, minutesLeft: null, ...(problem ? { problem } : {}), ...(row ? { modelId: row.id } : {}) };
  }
  // Recorded, but nothing on disk and nothing moving yet: the download is starting.
  return { ...base, state: 'downloading', percent: 0, minutesLeft: null };
}

import { describe, expect, it, vi } from 'vitest';
import { computeSetupDownloadStatus, ensureSetupRunner, isStaleSetupDownload, pickSuggestedModel, setupRunnerError, type SetupDownloadRecord } from '../src/main/first-run-local';
import type { CuratedModel, DownloadProgress, InstalledLocalModel } from '../src/shared/model-manager-types';

const GiB = 1024 ** 3;
const curated: CuratedModel[] = [
  { id: 'qwen35-2b', label: 'Qwen3.5 2B', hfRepo: 'a/2b', quantDefault: 'Q4', tier: 'small' },
  { id: 'qwen35-4b', label: 'Qwen3.5 4B', hfRepo: 'a/4b', quantDefault: 'Q4', tier: 'small' },
  { id: 'qwen35-9b', label: 'Qwen3.5 9B', hfRepo: 'a/9b', quantDefault: 'Q4', tier: 'everyday' },
  { id: 'big', label: 'Big', hfRepo: 'a/big', quantDefault: 'Q4', tier: 'large' },
];

describe('pickSuggestedModel', () => {
  it('suggests the smallest model on an 8 GB computer', () => {
    expect(pickSuggestedModel(curated, 8 * GiB)?.id).toBe('qwen35-2b');
  });
  it('suggests the largest small model between 12 and 16 GB', () => {
    expect(pickSuggestedModel(curated, 14 * GiB)?.id).toBe('qwen35-4b');
  });
  it('suggests an everyday model at 16 GB and above, and never a large one', () => {
    expect(pickSuggestedModel(curated, 16 * GiB)?.id).toBe('qwen35-9b');
    expect(pickSuggestedModel(curated, 256 * GiB)?.id).toBe('qwen35-9b');
  });
  it('answers null for an empty list', () => {
    expect(pickSuggestedModel([], 32 * GiB)).toBeNull();
  });
});

const ok = { installed: true, error: null };

describe('computeSetupDownloadStatus', () => {
  const record: SetupDownloadRecord = { repo: 'a/9b', quant: 'Q4', label: 'Qwen3.5 9B', startedAt: 0 };
  const progress = (over: Partial<DownloadProgress>): DownloadProgress => ({
    downloadId: 'd1', repo: 'a/9b', quant: 'Q4', state: 'downloading',
    receivedBytes: 0, totalBytes: 10 * GiB, currentPart: 1, parts: 1, ...over,
  });
  const row = (over: Partial<InstalledLocalModel>): InstalledLocalModel => ({
    id: 'm', sizeBytes: 4 * GiB, quant: 'Q4', quantDescription: '', parts: 1, status: 'unfinished',
    partsPresent: 1, totalSizeBytes: 10 * GiB, repo: 'a/9b', ...over,
  } as InstalledLocalModel);

  it('shows nothing without a setup download', () => {
    expect(computeSetupDownloadStatus({ runner: ok, record: null, otherUsable: false, live: null, installed: [], now: 0 })).toBeNull();
  });

  it('shows nothing when anything else can already answer (B-5)', () => {
    expect(computeSetupDownloadStatus({ runner: ok,
      record, otherUsable: true, live: { latest: progress({ receivedBytes: GiB }), first: { at: 0, bytes: 0 } }, installed: [], now: 1,
    })).toBeNull();
  });

  it('reports progress and a time left once the rate has settled', () => {
    const s = computeSetupDownloadStatus({ runner: ok,
      record, otherUsable: false, installed: [], now: 60_000,
      live: { latest: progress({ receivedBytes: 5 * GiB }), first: { at: 0, bytes: 4 * GiB } },
    });
    expect(s).toEqual({ state: 'downloading', modelLabel: 'Qwen3.5 9B', percent: 50, minutesLeft: 5, downloadId: 'd1' });
  });

  it('promises no time in the first five seconds', () => {
    const s = computeSetupDownloadStatus({ runner: ok,
      record, otherUsable: false, installed: [], now: 2_000,
      live: { latest: progress({ receivedBytes: GiB }), first: { at: 0, bytes: 0 } },
    });
    expect(s?.minutesLeft).toBeNull();
  });

  it('says stopped for a half-downloaded model after a restart (Q-7)', () => {
    const s = computeSetupDownloadStatus({ runner: ok, record, otherUsable: false, live: null, installed: [row({})], now: 0 });
    expect(s).toEqual({ state: 'stopped', modelLabel: 'Qwen3.5 9B', percent: 40, minutesLeft: null, modelId: 'm' });
  });

  it('says done once the model is complete', () => {
    const s = computeSetupDownloadStatus({ runner: ok, record, otherUsable: false, live: null, installed: [row({ status: 'complete' })], now: 0 });
    expect(s?.state).toBe('done');
  });

  it('ignores another model downloading', () => {
    const s = computeSetupDownloadStatus({ runner: ok, record, otherUsable: false, live: null, installed: [row({ repo: 'other/repo' })], now: 0 });
    expect(s).toEqual({ state: 'downloading', modelLabel: 'Qwen3.5 9B', percent: 0, minutesLeft: null });
  });

  it('steps aside once another model on this computer can answer', () => {
    const s = computeSetupDownloadStatus({ runner: ok, record, otherUsable: false, live: null, installed: [row({ repo: 'other/repo', status: 'complete' })], now: 0 });
    expect(s).toBeNull();
  });

  it('says a paused download is paused', () => {
    const s = computeSetupDownloadStatus({
      runner: ok, record, otherUsable: false, installed: [row({})], now: 0,
      live: { latest: progress({ state: 'cancelled' }), first: { at: 0, bytes: 0 } },
    });
    expect(s).toMatchObject({ state: 'stopped', problem: 'The download is paused.' });
  });

  it('still says paused after a restart, from what the pause saved', () => {
    const s = computeSetupDownloadStatus({ runner: ok, record, otherUsable: false, live: null, installed: [row({ paused: true })], now: 0 });
    expect(s).toMatchObject({ state: 'stopped', problem: 'The download is paused.' });
  });

  it('a downloaded model is not done until the runner that runs it is installed', () => {
    const at = (runner: { installed: boolean; error: string | null }) =>
      computeSetupDownloadStatus({ runner, record, otherUsable: false, live: null, installed: [row({ status: 'complete' })], now: 0 });
    expect(at({ installed: false, error: null })?.state).toBe('finishing');
    expect(at({ installed: false, error: 'No space left on device' })).toMatchObject({ state: 'stopped', runnerFailed: true, problem: 'No space left on device' });
  });

  it('says why a download failed this launch, not that setup was closed', () => {
    const s = computeSetupDownloadStatus({
      runner: ok, record, otherUsable: false, installed: [row({})], now: 0,
      live: { latest: progress({ state: 'error', message: 'No space left on the disk.' }), first: { at: 0, bytes: 0 } },
    });
    expect(s).toMatchObject({ state: 'stopped', problem: 'No space left on the disk.' });
  });

  it('forgets a record that points at nothing', () => {
    const stale = (over: Partial<Parameters<typeof isStaleSetupDownload>[0]>) =>
      isStaleSetupDownload({ record, live: null, installed: [], launchedAt: 1000, ...over });
    expect(stale({})).toBe(true);
    expect(stale({ installed: null })).toBe(false); // the list could not be read
    expect(stale({ installed: [row({})] })).toBe(false);
    expect(stale({ record: { ...record, startedAt: 2000 } })).toBe(false); // starting now
    expect(stale({ live: progress({ state: 'error' }) })).toBe(false); // show the error
    expect(stale({ live: progress({ state: 'cancelled' }) })).toBe(true);
  });
});

describe('ensureSetupRunner', () => {
  const engine = (install: () => Promise<unknown>) => ({ installed: () => false, install: vi.fn(install) });

  it('tries a failed install once more', async () => {
    let calls = 0;
    const e = engine(async () => { if (++calls === 1) throw new Error('fetch failed'); });
    await ensureSetupRunner(e, 0);
    expect(e.install).toHaveBeenCalledTimes(2);
    expect(setupRunnerError()).toBeNull();
  });

  it('keeps the reason after the retry fails, and tries again when asked again', async () => {
    const e = engine(async () => { throw new Error('Download stalled'); });
    await ensureSetupRunner(e, 0);
    expect(setupRunnerError()).toBe('Download stalled');
    await ensureSetupRunner(e, 0);
    expect(e.install).toHaveBeenCalledTimes(4);
  });

  it('waits out an install started in Settings, then installs it itself if that one failed', async () => {
    let calls = 0;
    const e = engine(async () => {
      if (++calls < 4) throw new Error('An engine install is already running.');
      throw new Error('Download stalled');
    });
    await ensureSetupRunner(e, 0);
    expect(e.install).toHaveBeenCalledTimes(5);
    expect(setupRunnerError()).toBe('Download stalled');
  });

  it('is not a failure when the install started in Settings succeeds', async () => {
    let installed = false;
    const e = { installed: () => installed, install: vi.fn(async () => { installed = true; throw new Error('An engine install is already running.'); }) };
    await ensureSetupRunner(e, 0);
    expect(e.install).toHaveBeenCalledTimes(1);
    expect(setupRunnerError()).toBeNull();
  });
});

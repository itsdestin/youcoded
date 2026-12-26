// The video poller (card 267 task 7, design §6/§13): one poller per owner, backoff, a deadline, 'unknown' never settles or releases, orphan
// adoption, download + label + settle, Stop. The ledger here is an in-memory stand-in so every interval runs on FAKE timers
// (test-suite-hygiene: no real setInterval); the crash and adoption tests below use the REAL ledger on real timers.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MediaJobs, type VideoJobRow, type MediaJobsDeps } from '../src/main/media/jobs';
import { MediaLedger } from '../src/main/media/ledger';
import { MediaAbortError, MediaProviderError } from '../src/main/media/errors';
import type { MediaJobFact } from '../src/shared/media-types';
import type { VideoPollResult } from '../src/main/media/types';

const CHAT = 'chat1';
let dir: string;
let charges: Map<string, { state: string; cost?: number }>;
let jobsInLedger: Map<string, any>;
let files: Record<string, any>;
let published: Array<{ chatKey: string; jobs: MediaJobFact[] }>;
let polls: VideoPollResult[]; let pollFn: ReturnType<typeof vi.fn>; let downloadFn: ReturnType<typeof vi.fn>; let labelFn: ReturnType<typeof vi.fn>;
let t: number;
let jobs: MediaJobs;
const orphans: any[] = [];

const row = (over: Partial<VideoJobRow> = {}): VideoJobRow => ({
  id: 'm_0123456789abcdef', chargeId: 'ch_1', account: 'acct', estimate: 0.8, chatKey: CHAT, provider: 'openrouter', jobId: 'vid_1', model: 'google/veo-3.1-lite',
  durationSec: 8, dir, stem: '2026-12-13 ocean loop', maker: 'Google Veo 3.1 Lite', service: 'openrouter', startedAt: t, ...over,
});

function makeDeps(over: Partial<MediaJobsDeps> = {}): MediaJobsDeps {
  return {
    ledger: {
      putJob: async (_k: string, j: any) => { jobsInLedger.set(j.id, j); },
      removeJob: async (_k: string, id: string) => { jobsInLedger.delete(id); },
      adoptOrphanJobs: async () => orphans.splice(0),
      settle: async (_k: string, id: string, cost: number) => { const c = charges.get(id)!; if (c.state !== 'sent') throw new Error('not sent'); charges.set(id, { state: 'settled', cost }); },
      markUnconfirmed: async (_k: string, id: string) => { const c = charges.get(id)!; if (c.state !== 'sent') throw new Error('not sent'); charges.set(id, { state: 'unconfirmed' }); },
      recordFile: async (id: string, rec: any) => { files[id] = rec; },
      view: () => ({ charges: [...charges].map(([id, c]) => ({ id, ...c })), jobs: [...jobsInLedger.values()] }) as any,
    },
    keyForRow: async (id) => (id === 'gone' ? undefined : 'key-' + id),
    video: { pollVideo: pollFn as any, downloadVideo: downloadFn as any },
    writeLabel: labelFn as any,
    publish: (chatKey, j) => { published.push({ chatKey, jobs: j }); },
    now: () => Date.now(),
    ...over,
  };
}
const last = () => published.at(-1)!.jobs.find((j) => j.mediaId === 'm_0123456789abcdef');
const ledgerSnapshot = () => ({ charges: Object.fromEntries(charges), jobs: [...jobsInLedger.keys()] });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-jobs-'));
  t = Date.now();
  charges = new Map([['ch_1', { state: 'sent' }], ['ch_2', { state: 'sent' }]]);
  jobsInLedger = new Map(); files = {}; published = []; polls = [];
  pollFn = vi.fn(async () => polls.shift() ?? { state: 'running' });
  downloadFn = vi.fn(async (_job: any, dest: string) => { await fs.writeFile(dest, 'mp4bytes'); return { bytes: 8 }; });
  labelFn = vi.fn(async () => ({ labelled: true }));
  jobs = new MediaJobs(makeDeps());
});
afterEach(async () => { jobs.dispose(); vi.useRealTimers(); await fs.rm(dir, { recursive: true, force: true }); });

// WHY the clock moves in one-second steps and waits for the poller to be idle after each: a poll round does REAL file work, which needs real turns
// of the event loop while the fake clock stands still. The wait is on the poller's own `idle` signal, not a guess; the 2 ms real sleep only yields.
import { setTimeout as realSleep } from 'node:timers/promises';
const whenIdle = async () => { for (let i = 0; i < 5000 && !jobs.idle; i++) await realSleep(2); for (let i = 0; i < 20; i++) { await vi.advanceTimersByTimeAsync(0); await new Promise<void>((r) => setImmediate(r)); } };
const settleIo = whenIdle;
// For calls that never answer: "idle" cannot come, so wait until every running step is parked on the service (its own signal).
const whenParked = async () => { for (let i = 0; i < 5000 && !(jobs.idle || jobs.parked); i++) await realSleep(2); for (let i = 0; i < 20; i++) { await vi.advanceTimersByTimeAsync(0); await new Promise<void>((r) => setImmediate(r)); } };
const advanceParked = async (ms: number, step = 1000) => { for (let left = ms; left > 0; left -= step) { await vi.advanceTimersByTimeAsync(Math.min(step, left)); await whenParked(); } };
const advance = async (ms: number) => { for (let left = ms; left > 0; left -= 1000) { await vi.advanceTimersByTimeAsync(Math.min(1000, left)); await whenIdle(); } };

describe('one poller per owner', () => {
  it('runs ONE timer for any number of jobs, and none when there are no jobs', async () => {
    expect(vi.getTimerCount()).toBe(0);
    await jobs.start(row());
    await jobs.start(row({ id: 'm_aaaaaaaaaaaaaaaa', chargeId: 'ch_2', jobId: 'vid_2' }));
    expect(vi.getTimerCount()).toBe(1);
    polls = [{ state: 'completed', costUsd: 0.4, costComputed: false }, { state: 'completed', costUsd: 0.4, costComputed: false }];
    await advance(60_000);
    expect(vi.getTimerCount()).toBe(0); // nothing left to watch: the timer is gone
    expect(jobsInLedger.size).toBe(0);
  });
  it('records the job in the ledger before anything is polled, with its owner fields', async () => {
    await jobs.start(row());
    expect(jobsInLedger.get('m_0123456789abcdef')).toMatchObject({ chargeId: 'ch_1', account: 'acct', estimate: 0.8, jobId: 'vid_1' });
    expect(pollFn).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ state: 'making' });
  });
});

describe('polling', () => {
  it('reports progress and an estimate of time left, and keeps polling', async () => {
    polls = [{ state: 'running', progress: 0.25 }];
    await jobs.start(row());
    await advance(5_000 + 1);
    expect(pollFn).toHaveBeenCalledTimes(1);
    expect(pollFn.mock.calls[0][1]).toMatchObject({ key: 'key-acct' });
    expect(last()).toMatchObject({ state: 'making', progress: 0.25 });
    expect(last()!.etaSec).toBeGreaterThan(0);
    await advance(30_000);
    expect(pollFn.mock.calls.length).toBeGreaterThan(1);
    expect(charges.get('ch_1')!.state).toBe('sent'); // still waiting: nothing settled
  });
  it('a progress given as a percent is read as one', async () => {
    polls = [{ state: 'running', progress: 40 }];
    await jobs.start(row());
    await advance(6_000);
    expect(last()!.progress).toBeCloseTo(0.4);
  });
  it('a transient unknown keeps polling, slower each time (backoff, capped), and never settles or releases', async () => {
    polls = Array.from({ length: 8 }, () => ({ state: 'unknown' as const, error: 'HTTP 503' }));
    await jobs.start(row());
    const stamps: number[] = [];
    pollFn.mockImplementation(async () => { stamps.push(Date.now()); return polls.shift() ?? { state: 'running' }; });
    await advance(10 * 60_000);
    const gaps = stamps.slice(1).map((s, i) => s - stamps[i]);
    expect(gaps.length).toBeGreaterThan(3);
    expect(gaps[1]).toBeGreaterThan(gaps[0]);                 // it backs off
    expect(Math.max(...gaps)).toBeLessThanOrEqual(60_000 + 5); // and is capped
    expect(charges.get('ch_1')!.state).toBe('sent');
    expect(files['m_0123456789abcdef']).toBeUndefined();
    expect(last()).toMatchObject({ state: 'making' });
  });
  it('a permanent unknown makes the charge unconfirmed; it is never settled or released on it', async () => {
    polls = [{ state: 'unknown', permanent: true, error: 'HTTP 404' }];
    await jobs.start(row());
    await advance(6_000);
    expect(charges.get('ch_1')!.state).toBe('unconfirmed');
    expect(jobsInLedger.size).toBe(0);
    expect(last()).toBeUndefined(); // WHY: once the file index holds the ending, the fact is dropped and the card reads media:info
    expect(jobs.factsFor(CHAT)).toEqual([]);
    expect(files['m_0123456789abcdef']).toMatchObject({ kind: 'video', jobState: 'unconfirmed', jobReason: 'lost', chargeId: 'ch_1' });
    expect(vi.getTimerCount()).toBe(0);
  });
  it('the deadline turns the charge into unconfirmed', async () => {
    await jobs.start(row());
    pollFn.mockResolvedValue({ state: 'running' });
    await advance(31 * 60_000);
    expect(charges.get('ch_1')!.state).toBe('unconfirmed');
    expect(files['m_0123456789abcdef']).toMatchObject({ jobState: 'unconfirmed', jobReason: 'timed-out' });
    expect(last()).toBeUndefined(); // WHY: once the file index holds the ending, the fact is dropped and the card reads media:info
    expect(jobs.factsFor(CHAT)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('a saved key that cannot be read for a moment is asked again later, not given up', async () => {
    let reads = 0;
    jobs.dispose();
    jobs = new MediaJobs(makeDeps({ keyForRow: async () => { if (++reads <= 2) throw new Error('keychain unavailable'); return 'key'; } }));
    polls = [{ state: 'completed', costUsd: 0.4, costComputed: false }];
    await jobs.start(row());
    await advance(6_000);
    expect(charges.get('ch_1')!.state).toBe('sent');
    await advance(120_000);
    expect(files['m_0123456789abcdef']).toMatchObject({ kind: 'video', name: '2026-12-13 ocean loop.mp4' });
    expect(charges.get('ch_1')).toEqual({ state: 'settled', cost: 0.4 });
  });
  it('a deleted account row means unconfirmed, not a guess', async () => {
    await jobs.start(row({ account: 'gone' }));
    await advance(6_000);
    expect(pollFn).not.toHaveBeenCalled();
    expect(charges.get('ch_1')!.state).toBe('unconfirmed');
    expect(files['m_0123456789abcdef']).toMatchObject({ jobState: 'unconfirmed', jobReason: 'lost' });
    expect(last()).toBeUndefined(); // WHY: once the file index holds the ending, the fact is dropped and the card reads media:info
    expect(jobs.factsFor(CHAT)).toEqual([]);
  });
});

describe('the service says it did not finish', () => {
  it.each(['failed', 'cancelled', 'expired'] as const)('%s keeps the charge as "may have been charged" and says why', async (state) => {
    polls = [{ state, error: 'it broke' }];
    await jobs.start(row());
    await advance(6_000);
    expect(charges.get('ch_1')!.state).toBe('unconfirmed'); // WHY not released: nothing in the reply says no money was billed
    expect(files['m_0123456789abcdef']).toMatchObject({ jobDetail: 'it broke', chargeId: 'ch_1', service: 'openrouter' });
    expect(last()).toBeUndefined(); // WHY: once the file index holds the ending, the fact is dropped and the card reads media:info
    expect(jobs.factsFor(CHAT)).toEqual([]);
    expect(files['m_0123456789abcdef']).toMatchObject({ jobState: 'failed', jobReason: state });
    expect(jobsInLedger.size).toBe(0);
  });
});

describe('completed: download, label, record, settle', () => {
  it('saves next to the project files, labels it, records it by media id and settles at the real cost', async () => {
    polls = [{ state: 'completed', costUsd: 0.4, costComputed: false }];
    await jobs.start(row());
    await advance(6_000);
    const file = path.join(dir, '2026-12-13 ocean loop.mp4');
    expect((await fs.readFile(file, 'utf8'))).toBe('mp4bytes');
    expect(labelFn).toHaveBeenCalledWith(file, 'mp4', expect.objectContaining({ maker: 'Google Veo 3.1 Lite' }));
    expect(charges.get('ch_1')).toEqual({ state: 'settled', cost: 0.4 });
    expect(files['m_0123456789abcdef']).toMatchObject({ kind: 'video', chatKey: CHAT, name: '2026-12-13 ocean loop.mp4', maker: 'Google Veo 3.1 Lite', costUsd: 0.4, durationSec: 8, mime: 'video/mp4' });
    expect(files['m_0123456789abcdef'].path).toBe(await fs.realpath(file));
    expect(jobsInLedger.size).toBe(0);
    expect(files['m_0123456789abcdef']).toMatchObject({ kind: 'video' });
    expect(last()).toBeUndefined(); // done: the fact is dropped, the card reads the file record
  });
  it('settles at the estimate when the service gave no price, and never overwrites a file', async () => {
    await fs.writeFile(path.join(dir, '2026-12-13 ocean loop.mp4'), 'someone else');
    polls = [{ state: 'completed' }];
    await jobs.start(row());
    await advance(6_000);
    expect(await fs.readFile(path.join(dir, '2026-12-13 ocean loop.mp4'), 'utf8')).toBe('someone else');
    expect(files['m_0123456789abcdef'].name).toBe('2026-12-13 ocean loop (2).mp4');
    expect(charges.get('ch_1')).toEqual({ state: 'settled', cost: 0.8 });
  });
  it('a missing label keeps the video (the label is best effort)', async () => {
    labelFn.mockResolvedValue({ labelled: false, reason: 'nope' });
    polls = [{ state: 'completed', costUsd: 0.4, costComputed: false }];
    await jobs.start(row());
    await advance(6_000);
    expect(files['m_0123456789abcdef']).toMatchObject({ kind: 'video' });
    expect(last()).toBeUndefined(); // done: the fact is dropped, the card reads the file record
    expect(charges.get('ch_1')!.state).toBe('settled');
  });
  const finished = { state: 'completed' as const, costUsd: 0.4, costComputed: false };
  // WHY whole minutes per step: the window is hours of back-off, far too many one-second steps.
  const minutes = async (n: number) => { for (let i = 0; i < n; i++) { await vi.advanceTimersByTimeAsync(60_000); await whenIdle(); } };

  it('download trouble is retried for hours before it ends as "could not be saved", settled (it was billed), with no stray file', async () => {
    downloadFn.mockRejectedValue(new Error('network'));
    pollFn.mockResolvedValue(finished);
    await jobs.start(row());
    await advance(10 * 60_000);
    expect(charges.get('ch_1')!.state).toBe('sent'); // still being made, as far as the card shows
    expect(last()).toMatchObject({ state: 'making' });
    expect([...jobsInLedger.keys()]).toEqual(['m_0123456789abcdef']);
    await minutes(8 * 60);
    expect(charges.get('ch_1')).toEqual({ state: 'settled', cost: 0.4 });
    expect(files['m_0123456789abcdef']).toMatchObject({ jobState: 'failed', jobReason: 'download' });
    expect(await fs.readdir(dir)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('a permanent refusal of the download ends at once', async () => {
    downloadFn.mockRejectedValue(new MediaProviderError('unknown', 'gone', 'HTTP 404', undefined, true));
    pollFn.mockResolvedValue(finished);
    await jobs.start(row());
    await advance(6_000);
    expect(charges.get('ch_1')).toEqual({ state: 'settled', cost: 0.4 });
    expect(files['m_0123456789abcdef']).toMatchObject({ jobState: 'failed', jobReason: 'download' });
  });
  it('after a restart, a video known to be finished outlasts a long time without a network', async () => {
    downloadFn.mockRejectedValue(new Error('network'));
    pollFn.mockResolvedValue(finished);
    await jobs.start(row());
    await advance(6_000);
    orphans.push({ ...jobsInLedger.get('m_0123456789abcdef'), owner: { instanceId: 'dead', pid: 1, startedAt: 0 } });
    jobs.dispose();
    jobs = new MediaJobs(makeDeps());
    pollFn.mockResolvedValue({ state: 'unknown', error: 'network' });
    await jobs.adopt();
    await minutes(3 * 60);
    expect(charges.get('ch_1')!.state).toBe('sent');
    pollFn.mockResolvedValue(finished);
    downloadFn.mockImplementation(async (_j: any, dest: string) => { await fs.writeFile(dest, 'mp4bytes'); return { bytes: 8 }; });
    await minutes(2);
    expect(files['m_0123456789abcdef']).toMatchObject({ kind: 'video', name: '2026-12-13 ocean loop.mp4' });
    expect(charges.get('ch_1')).toEqual({ state: 'settled', cost: 0.4 });
  });
  it('a download that fails once is tried again on the next round', async () => {
    downloadFn.mockRejectedValueOnce(new Error('blip'));
    polls = [{ state: 'completed', costUsd: 0.4, costComputed: false }, { state: 'completed', costUsd: 0.4, costComputed: false }];
    await jobs.start(row());
    await advance(60_000);
    expect(files['m_0123456789abcdef']).toMatchObject({ kind: 'video' });
    expect(last()).toBeUndefined(); // done: the fact is dropped, the card reads the file record
    expect(charges.get('ch_1')!.state).toBe('settled');
  });
});

describe('Stop', () => {
  it('cannot throw away a video the service has finished: the card is told it is being saved', async () => {
    downloadFn.mockRejectedValue(new Error('network'));
    pollFn.mockResolvedValue({ state: 'completed', costUsd: 0.4, costComputed: false });
    await jobs.start(row());
    await advance(6_000);
    expect(last()).toMatchObject({ state: 'making', saving: true });
    expect(await jobs.stop(CHAT, 'm_0123456789abcdef')).toBe(false);
    expect(charges.get('ch_1')!.state).toBe('sent');
    expect([...jobsInLedger.keys()]).toEqual(['m_0123456789abcdef']);
    // A restart still knows it is finished.
    orphans.push({ ...jobsInLedger.get('m_0123456789abcdef'), owner: { instanceId: 'dead', pid: 1, startedAt: 0 } });
    jobs.dispose();
    jobs = new MediaJobs(makeDeps());
    await jobs.adopt();
    expect(last()).toMatchObject({ state: 'making', saving: true });
  });
  it('stops watching: the charge becomes "may have been charged", the job is removed, nothing is settled', async () => {
    await jobs.start(row());
    expect(await jobs.stop(CHAT, 'm_0123456789abcdef')).toBe(true);
    expect(charges.get('ch_1')!.state).toBe('unconfirmed');
    expect(jobsInLedger.size).toBe(0);
    expect(files['m_0123456789abcdef']).toMatchObject({ jobState: 'unconfirmed', jobReason: 'stopped', chargeId: 'ch_1' });
    expect(last()).toBeUndefined(); // WHY: once the file index holds the ending, the fact is dropped and the card reads media:info
    expect(jobs.factsFor(CHAT)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    await advance(60_000);
    expect(pollFn).not.toHaveBeenCalled();
  });
  it('stops a poll that is in flight', async () => {
    pollFn.mockImplementation((_j: any, o: any) => new Promise((_res, rej) => o.signal.addEventListener('abort', () => rej(new MediaAbortError(true)))));
    await jobs.start(row());
    // WHY advanceParked, not advance: this poll never answers, so the poller can never be "idle" and advance() would burn its full real-time
    // idle wait (up to 10 s) on every one-second step after the poll starts, which blew the 30 s test timeout under machine load.
    await advanceParked(6_000);
    expect(pollFn).toHaveBeenCalledTimes(1);
    await jobs.stop(CHAT, 'm_0123456789abcdef');
    await advance(1_000);
    expect(charges.get('ch_1')!.state).toBe('unconfirmed');
  });
  it('refuses another chat, an unknown id, and a finished job', async () => {
    await jobs.start(row());
    expect(await jobs.stop('other-chat', 'm_0123456789abcdef')).toBe(false);
    expect(await jobs.stop(CHAT, 'm_ffffffffffffffff')).toBe(false);
    expect(charges.get('ch_1')!.state).toBe('sent');
    polls = [{ state: 'completed', costUsd: 0.4, costComputed: false }];
    await advance(6_000);
    expect(await jobs.stop(CHAT, 'm_0123456789abcdef')).toBe(false);
  });
});

describe('adopting a dead owner\'s jobs, and a restart', () => {
  it('polls what the ledger hands over, and drops a job whose charge was already settled', async () => {
    charges.set('ch_3', { state: 'settled', cost: 0.4 });
    orphans.push({ ...row(), owner: { instanceId: 'dead', pid: 1, startedAt: 0 } }, { ...row({ id: 'm_bbbbbbbbbbbbbbbb', chargeId: 'ch_3', jobId: 'vid_3' }), owner: { instanceId: 'dead', pid: 1, startedAt: 0 } });
    jobsInLedger.set('m_bbbbbbbbbbbbbbbb', {});
    expect(await jobs.adopt()).toBe(2);
    expect(jobsInLedger.has('m_bbbbbbbbbbbbbbbb')).toBe(false); // already settled: nothing to watch
    polls = [{ state: 'completed', costUsd: 0.4, costComputed: false }];
    await advance(6_000);
    expect(charges.get('ch_1')).toEqual({ state: 'settled', cost: 0.4 });
    expect(pollFn).toHaveBeenCalledTimes(1);
  });
  it('an adopted job gets a fresh deadline from adoption, and is polled first even when it is old', async () => {
    orphans.push({ ...row({ startedAt: t - 2 * 3600_000 }), owner: { instanceId: 'dead', pid: 1, startedAt: 0 } });
    await jobs.adopt();
    pollFn.mockResolvedValue({ state: 'running' });
    await advance(6_000);
    expect(pollFn).toHaveBeenCalledTimes(1);
    expect(charges.get('ch_1')!.state).toBe('sent'); // not written off just because it was already old
    await advance(20 * 60_000);
    expect(charges.get('ch_1')!.state).toBe('sent');
    await advance(12 * 60_000);
    expect(charges.get('ch_1')!.state).toBe('unconfirmed');
  });
  it('a provisional row written before the request (no job id) is written off as "may have been charged" by the app that adopts it', async () => {
    orphans.push({ ...row({ jobId: '' }), owner: { instanceId: 'dead', pid: 1, startedAt: 0 } });
    await jobs.adopt();
    await advance(6_000);
    expect(pollFn).not.toHaveBeenCalled();
    expect(charges.get('ch_1')!.state).toBe('unconfirmed');
    expect(files['m_0123456789abcdef']).toMatchObject({ jobState: 'unconfirmed', jobReason: 'lost' });
    expect(jobsInLedger.size).toBe(0);
  });
  it('facts for a chat include a job another live app owns (it is in the ledger, not in memory)', () => {
    jobsInLedger.set('m_cccccccccccccccc', { id: 'm_cccccccccccccccc' });
    expect(jobs.factsFor(CHAT)).toEqual([{ mediaId: 'm_cccccccccccccccc', state: 'making' }]);
  });
});

describe('a changed list is published, an unchanged one is not', () => {
  it('does not repeat itself while nothing changed', async () => {
    polls = [{ state: 'queued' }, { state: 'queued' }, { state: 'queued' }];
    await jobs.start(row());
    await advance(5_100);
    const n = published.length;
    await advance(11_000);
    expect(published.length).toBe(n);
  });
});

describe('a slow or hung service never blocks the others or the deadline', () => {
  it('a poll that never answers (and ignores its signal) is cut off after 30 s and does not hold up another job', async () => {
    pollFn.mockImplementation(async (job: any) => (job.jobId === 'vid_1' ? new Promise(() => {}) : { state: 'completed', costUsd: 0.4, costComputed: false }));
    await jobs.start(row());
    await jobs.start(row({ id: 'm_aaaaaaaaaaaaaaaa', chargeId: 'ch_2', jobId: 'vid_2', stem: '2026-12-13 other' }));
    await advanceParked(6_000);
    await vi.waitFor(() => expect(charges.get('ch_2')).toEqual({ state: 'settled', cost: 0.4 })); // the other job finished while job 1 hangs
    expect(charges.get('ch_1')!.state).toBe('sent');
    await advanceParked(40_000);
    expect(pollFn.mock.calls.filter((c: any[]) => c[0].jobId === 'vid_1').length).toBeGreaterThan(1); // the hung ask was cut off, so it asks again
    expect(charges.get('ch_1')!.state).toBe('sent'); // and it is still waiting, not written off
  });
  it('past the deadline, a job whose polls all hang ends only after many more unanswered asks', async () => {
    jobs.dispose();
    jobs = new MediaJobs(makeDeps({ deadlineMs: 60_000 })); // a short deadline: the rest is counted in asks, not minutes
    pollFn.mockImplementation(() => new Promise(() => {}));
    await jobs.start(row());
    await advanceParked(20 * 60_000);
    expect(charges.get('ch_1')!.state).toBe('sent');
    await advanceParked(30 * 60_000);
    expect(charges.get('ch_1')!.state).toBe('unconfirmed');
    expect(files['m_0123456789abcdef']).toMatchObject({ jobReason: 'timed-out' });
  });
  it('a computer that slept past the deadline and wakes without a network keeps the video', async () => {
    polls = [{ state: 'running' }, { state: 'unknown', error: 'network' }, { state: 'completed', costUsd: 0.4, costComputed: false }];
    await jobs.start(row());
    await advance(5_000);
    vi.setSystemTime(Date.now() + 40 * 60_000); // the lid was closed
    await advance(60_000);
    expect(files['m_0123456789abcdef']).toMatchObject({ kind: 'video', name: '2026-12-13 ocean loop.mp4' });
    expect(charges.get('ch_1')).toEqual({ state: 'settled', cost: 0.4 });
  });
  it('a job past its deadline is asked once more, and a finished video is still downloaded and settled', async () => {
    await jobs.start(row({ startedAt: t - 40 * 60_000 }));
    polls = [{ state: 'completed', costUsd: 0.4, costComputed: false }];
    await advance(6_000);
    expect(pollFn).toHaveBeenCalledTimes(1);
    expect(charges.get('ch_1')).toEqual({ state: 'settled', cost: 0.4 });
  });
  it('a download that stops delivering bytes is cut off after 60 s, and tried again later', async () => {
    let calls = 0;
    downloadFn.mockImplementation((_j: any, dest: string, o: any) => { calls++; return calls === 1
      ? new Promise((_res, rej) => o.signal.addEventListener('abort', () => rej(new MediaAbortError(true))))
      : fs.writeFile(dest, 'mp4bytes').then(() => ({ bytes: 8 })); });
    polls = [{ state: 'completed', costUsd: 0.4, costComputed: false }, { state: 'completed', costUsd: 0.4, costComputed: false }];
    await jobs.start(row());
    await advanceParked(6_000);
    expect(calls).toBe(1);
    expect(charges.get('ch_1')!.state).toBe('sent'); // still waiting on the stalled download
    // Each stall check reads the disk, then sets its next timer: wait for that before moving the clock again.
    const armed = vi.getTimerCount();
    const nextCheck = async () => {
      await advanceParked(10_000, 10_000);
      for (let w = 0; w < 1000 && vi.getTimerCount() < armed && charges.get('ch_1')!.state === 'sent'; w++) await realSleep(2);
    };
    for (let i = 0; i < 4; i++) await nextCheck();
    expect(calls).toBe(1); // under a minute of silence is not a stall
    for (let i = 0; i < 40 && charges.get('ch_1')!.state === 'sent'; i++) await nextCheck();
    expect(charges.get('ch_1')).toEqual({ state: 'settled', cost: 0.4 });
    expect(calls).toBe(2);
  });
});

describe('after the video is saved it is never fetched again', () => {
  it('a bookkeeping step that fails is retried alone: one download, one settle', async () => {
    const settle = vi.fn(async (_k: string, id: string, cost: number) => { if (settle.mock.calls.length === 1) throw new Error('lock busy'); charges.set(id, { state: 'settled', cost }); });
    jobs.dispose();
    jobs = new MediaJobs(makeDeps({ ledger: { ...makeDeps().ledger, settle } as any }));
    polls = [{ state: 'completed', costUsd: 0.4, costComputed: false }];
    await jobs.start(row());
    await advance(60_000);
    expect(downloadFn).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(pollFn).toHaveBeenCalledTimes(1);
    expect(charges.get('ch_1')).toEqual({ state: 'settled', cost: 0.4 });
    expect(jobsInLedger.size).toBe(0);
    expect(files['m_0123456789abcdef']).toMatchObject({ kind: 'video' });
  });
  it('a failed file record is retried too, and Stop is refused once the video is saved', async () => {
    const recordFile = vi.fn(async (id: string, rec: any) => { if (recordFile.mock.calls.length === 1) throw new Error('lock busy'); files[id] = rec; });
    jobs.dispose();
    jobs = new MediaJobs(makeDeps({ ledger: { ...makeDeps().ledger, recordFile } as any }));
    polls = [{ state: 'completed', costUsd: 0.4, costComputed: false }];
    await jobs.start(row());
    await advance(6_000);
    expect(await jobs.stop(CHAT, 'm_0123456789abcdef')).toBe(false); // saved: nothing left to stop
    expect(charges.get('ch_1')!.state).toBe('sent');
    await advance(60_000);
    expect(downloadFn).toHaveBeenCalledTimes(1);
    expect(charges.get('ch_1')).toEqual({ state: 'settled', cost: 0.4 });
  });
  it('Stop while the download runs cancels it, removes the half-made file and leaves "may have been charged"', async () => {
    downloadFn.mockImplementation(async (_j: any, dest: string, o: any) => { await fs.writeFile(dest + '.part', 'x'); // WHY checked: Stop may land while the bytes are being written, before a listener could be added
      return new Promise((_r, rej) => { if (o.signal.aborted) rej(new MediaAbortError(true)); else o.signal.addEventListener('abort', () => rej(new MediaAbortError(true))); }); });
    polls = [{ state: 'completed', costUsd: 0.4, costComputed: false }];
    await jobs.start(row());
    await advanceParked(6_000);
    expect(downloadFn).toHaveBeenCalledTimes(1);
    expect(await jobs.stop(CHAT, 'm_0123456789abcdef')).toBe(true);
    await advanceParked(1_000);
    expect(charges.get('ch_1')!.state).toBe('unconfirmed');
    await vi.waitFor(async () => expect((await fs.readdir(dir)).filter((n) => n.endsWith('.mp4'))).toEqual([]));
  });
  it('Stop pressed while a poll is out: an answer of "finished" arriving afterwards is ignored (no download, no settle)', async () => {
    let answer!: (r: VideoPollResult) => void;
    pollFn.mockImplementation(() => new Promise<VideoPollResult>((res) => { answer = res; }));
    await jobs.start(row());
    await advanceParked(6_000);
    expect(await jobs.stop(CHAT, 'm_0123456789abcdef')).toBe(true);
    answer({ state: 'completed', costUsd: 0.4, costComputed: false }); // a service that ignores the cancel and answers anyway
    await advance(1_000);
    expect(downloadFn).not.toHaveBeenCalled();
    expect(charges.get('ch_1')!.state).toBe('unconfirmed');
  });
  it('Stop pressed as the last bytes arrive: the file is removed and nothing is recorded or settled', async () => {
    let finish!: () => void;
    downloadFn.mockImplementation(async (_j: any, dest: string) => { await fs.writeFile(dest, 'bytes'); await new Promise<void>((r) => { finish = r; }); return { bytes: 5 }; }); // ignores the signal
    polls = [{ state: 'completed', costUsd: 0.4, costComputed: false }];
    await jobs.start(row());
    await advanceParked(6_000);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(await jobs.stop(CHAT, 'm_0123456789abcdef')).toBe(true);
    finish();
    await advance(1_000);
    expect((await fs.readdir(dir)).filter((n) => n.endsWith('.mp4'))).toEqual([]);
    expect(files['m_0123456789abcdef']).toMatchObject({ jobState: 'unconfirmed', jobReason: 'stopped' });
    expect(charges.get('ch_1')!.state).toBe('unconfirmed');
  });
  it('quitting during a download removes the placeholder file', async () => {
    downloadFn.mockImplementation((_j: any, _d: string, o: any) => new Promise((_r, rej) => o.signal.addEventListener('abort', () => rej(new MediaAbortError(true)))));
    polls = [{ state: 'completed', costUsd: 0.4, costComputed: false }];
    await jobs.start(row());
    await advanceParked(6_000);
    expect((await fs.readdir(dir)).length).toBe(1);
    jobs.dispose();
    await settleIo();
    expect(await fs.readdir(dir)).toEqual([]);
  });
});

describe('a video another running app owns', () => {
  it('is looked at again on a slow timer only while it exists, and adopted when its app dies', async () => {
    jobsInLedger.set('m_cccccccccccccccc', { id: 'm_cccccccccccccccc' });
    const adoptFn = vi.fn(async () => { jobsInLedger.delete('m_cccccccccccccccc'); return [] as any[]; });
    jobs.dispose();
    jobs = new MediaJobs(makeDeps({ ledger: { ...makeDeps().ledger, adoptOrphanJobs: adoptFn } as any }));
    expect(vi.getTimerCount()).toBe(0);
    jobs.factsFor(CHAT); // a chat that shows it opens
    expect(vi.getTimerCount()).toBe(1);
    await advance(61_000);
    expect(adoptFn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0); // nothing foreign any more: nothing runs
  });
});

describe('with the real ledger (real timers)', () => {
  let home: string;
  beforeEach(async () => { vi.useRealTimers(); home = await fs.mkdtemp(path.join(os.tmpdir(), 'media-jobs-ledger-')); });
  afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

  it('a crash between the paid request and the job record leaves "may have been charged" (the sent charge of a dead app)', async () => {
    const a = new MediaLedger({ homeRoot: home, instanceId: 'A', pid: 111, startedAt: 1, pidStartTime: async () => null, isPidAlive: () => true });
    await a.init();
    const r = await a.reserve('c', 0.8, 'acct'); if (!r.ok) throw new Error();
    await a.markSent('c', r.chargeId); // the request left... and the app died before putJob
    const b = new MediaLedger({ homeRoot: home, instanceId: 'B', pid: 222, startedAt: 2, pidStartTime: async () => null, isPidAlive: (pid) => pid === 222 });
    await b.init();
    expect(b.view('c').charges[0].state).toBe('unconfirmed');
    expect(b.view('c').spentUsd).toBeCloseTo(0.8);
  });
  it('a job whose owner died is adopted by the next app and finished there; settle happens once', async () => {
    const a = new MediaLedger({ homeRoot: home, instanceId: 'A', pid: 111, startedAt: 1, pidStartTime: async () => null });
    await a.init();
    const r = await a.reserve('c', 0.8, 'acct'); if (!r.ok) throw new Error();
    await a.markSent('c', r.chargeId);
    await a.putJob('c', { ...(row({ chargeId: r.chargeId, chatKey: 'c' }) as any) });
    const b = new MediaLedger({ homeRoot: home, instanceId: 'B', pid: 222, startedAt: 2, pidStartTime: async () => null, isPidAlive: (pid) => pid === 222 });
    await b.init();
    expect(b.view('c').charges[0].state).toBe('sent'); // init does not guess at a charge that has a job
    const polled = vi.fn(async () => ({ state: 'completed' as const, costUsd: 0.4, costComputed: false }));
    const mj = new MediaJobs(makeDeps({
      ledger: b as any, video: { pollVideo: polled as any, downloadVideo: downloadFn as any }, baseDelayMs: 5,
    }));
    expect(await mj.adopt()).toBe(1);
    await vi.waitFor(() => { expect(b.view('c').charges[0].state).toBe('settled'); expect(b.view('c').jobs).toEqual([]); }, { timeout: 5000, interval: 10 }); // the job is removed after the charge settles
    expect(b.view('c').spentUsd).toBeCloseTo(0.4);
    expect(b.view('c').jobs).toEqual([]);
    expect(b.fileInfo('m_0123456789abcdef')).toMatchObject({ kind: 'video', name: '2026-12-13 ocean loop.mp4' });
    mj.dispose();
  });
});

void ledgerSnapshot;

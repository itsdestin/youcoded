// The launch decision: setup screen or app. A slow answer must never open the app on a device that still needs setup.
import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'node:path';
import { decideFirstRun, FIRST_RUN_ANSWER_WAIT_MS } from '../src/renderer/state/first-run-launch';
import { readStripped } from './helpers/guard-scope';

afterEach(() => { vi.useRealTimers(); });

function later<T>() { let resolve!: (v: T) => void; let reject!: (e: unknown) => void; const p = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; }

describe('decideFirstRun', () => {
  it('a quick answer decides at once', async () => {
    const decide = vi.fn();
    decideFirstRun(async () => ({ currentStep: 'AUTHENTICATE' }), decide);
    await vi.waitFor(() => expect(decide).toHaveBeenCalledWith(true));
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it('waits well past 3 seconds for a slow answer instead of guessing "finished"', async () => {
    vi.useFakeTimers();
    const decide = vi.fn(); const answer = later<{ currentStep: string }>();
    decideFirstRun(() => answer.p, decide);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(decide).not.toHaveBeenCalled();
    answer.resolve({ currentStep: 'AUTHENTICATE' });
    await vi.advanceTimersByTimeAsync(0);
    expect(decide.mock.calls).toEqual([[true]]);
  });

  it('asks again after a failed ask (a backend still starting)', async () => {
    vi.useFakeTimers();
    const decide = vi.fn();
    const getState = vi.fn().mockRejectedValueOnce(new Error('not listening')).mockResolvedValue({ currentStep: 'AUTHENTICATE' });
    decideFirstRun(getState, decide);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(getState).toHaveBeenCalledTimes(2);
    expect(decide.mock.calls).toEqual([[true]]);
  });

  it('after the wait gives up the app opens, and a late "setup needed" still sends the person to setup', async () => {
    vi.useFakeTimers();
    const decide = vi.fn(); const answer = later<{ currentStep: string }>();
    decideFirstRun(() => answer.p, decide);
    await vi.advanceTimersByTimeAsync(FIRST_RUN_ANSWER_WAIT_MS);
    expect(decide.mock.calls).toEqual([[false]]);
    answer.resolve({ currentStep: 'AUTHENTICATE' });
    await vi.advanceTimersByTimeAsync(0);
    expect(decide.mock.calls).toEqual([[false], [true]]);
  });

  it('a late "finished" changes nothing, and nothing happens after unmount', async () => {
    vi.useFakeTimers();
    const decide = vi.fn(); const a = later<{ currentStep: string }>(); const b = later<{ currentStep: string }>();
    decideFirstRun(() => a.p, decide);
    await vi.advanceTimersByTimeAsync(FIRST_RUN_ANSWER_WAIT_MS);
    a.resolve({ currentStep: 'COMPLETE' });
    await vi.advanceTimersByTimeAsync(0);
    expect(decide.mock.calls).toEqual([[false]]);
    const decide2 = vi.fn();
    const stop = decideFirstRun(() => b.p, decide2);
    stop(); b.resolve({ currentStep: 'AUTHENTICATE' });
    await vi.advanceTimersByTimeAsync(FIRST_RUN_ANSWER_WAIT_MS);
    expect(decide2).not.toHaveBeenCalled();
  });

  it('no setup channel at all opens the app', () => {
    const decide = vi.fn();
    decideFirstRun(undefined, decide);
    expect(decide.mock.calls).toEqual([[false]]);
  });
});

// WHY source-read: main.ts boots Electron (windows, sockets, app events) and cannot be run in a unit test; these are
// the ordering and call-count facts of that boot which no other test can see, each a one-line deletion that would
// otherwise pass every other test. Comments are stripped so a mention in a comment cannot satisfy them.
describe('main.ts launch wiring for setup (source-read)', () => {
  const main = readStripped(path.join(__dirname, '..', 'src', 'main', 'main.ts'));

  it('both launch paths hand the setup channels their manager and wire the download hand-off', () => {
    expect(main.match(/bindFirstRunManager\(\{/g)?.length ?? 0).toBe(2);
    expect(main.match(/wireSetupDownloadHandoff\(\(\) =>/g)?.length ?? 0).toBe(2);
  });

  it('re-showing the wizard to an established install marks setup complete first', () => {
    // Without the mark, closing the window unsigned makes the next launch re-run the installers on a working install.
    const chores = readStripped(path.join(__dirname, '..', 'src', 'main', 'launch-chores.ts'));
    const i = chores.indexOf("forceStep('AUTHENTICATE'");
    expect(i, 'the launch no longer re-shows the wizard').toBeGreaterThan(0);
    expect(chores.slice(Math.max(0, i - 400), i)).toContain('markSetupCompleted()');
  });

  it('every launch binds the local setup channels the band above the message box reads after setup', () => {
    expect(readStripped(path.join(__dirname, '..', 'src', 'main', 'ipc-handlers.ts'))).toContain('bindFirstRunNative(');
  });
});

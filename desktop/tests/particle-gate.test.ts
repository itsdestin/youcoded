// @vitest-environment jsdom
// Particles move only while the window is on screen and (desktop) the one in use — Destin's option A, 2026-11-30.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { watchParticleGate } from '../src/renderer/components/particle-gate';

function setVisible(v: boolean) { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (v ? 'visible' : 'hidden') }); }

describe('particle gate', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('pauses when another app takes focus and resumes when focus returns', () => {
    vi.useFakeTimers(); setVisible(true);
    let focused = true; vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
    const calls: boolean[] = [];
    const stop = watchParticleGate((r) => calls.push(r), true);
    focused = false; window.dispatchEvent(new Event('blur')); vi.runAllTimers();
    focused = true; window.dispatchEvent(new Event('focus')); vi.runAllTimers();
    expect(calls).toEqual([true, false, true]);
    stop();
  });

  it('keeps moving when focus only moves into an embedded page in the same window', () => {
    vi.useFakeTimers(); setVisible(true);
    vi.spyOn(document, 'hasFocus').mockReturnValue(true); // an iframe holding focus still counts as this document's
    const calls: boolean[] = [];
    watchParticleGate((r) => calls.push(r), true);
    window.dispatchEvent(new Event('blur')); vi.runAllTimers();
    expect(calls).toEqual([true]);
  });

  it('pauses when hidden, and ignores focus where the app has no desktop window (phone, browser)', () => {
    vi.useFakeTimers(); setVisible(true);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const calls: boolean[] = [];
    const stop = watchParticleGate((r) => calls.push(r), false);
    setVisible(false); document.dispatchEvent(new Event('visibilitychange')); vi.runAllTimers();
    stop();
    window.dispatchEvent(new Event('focus')); vi.runAllTimers(); // after stop: no more calls
    expect(calls).toEqual([true, false]);
  });
});

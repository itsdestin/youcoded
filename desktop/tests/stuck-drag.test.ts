// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dragNeverStarted, watchForStuckDrags } from '../src/renderer/stuck-drag';

const fire = (type: string) => document.body.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
let release = vi.fn<() => void>();
let stop: () => void;
beforeEach(() => { vi.useFakeTimers(); release = vi.fn<() => void>(); stop = watchForStuckDrags(release); });
afterEach(() => { stop(); vi.useRealTimers(); });

it('releases the window when a drag begins and nothing follows', () => {
  fire('dragstart');
  vi.advanceTimersByTime(5000);
  expect(release).toHaveBeenCalledTimes(1);
  expect(dragNeverStarted()).toBe(true);
});

it('leaves a real drag alone however long it is held, and forgets an earlier stuck one', () => {
  fire('dragstart');
  vi.advanceTimersByTime(5000);
  fire('dragstart');
  fire('dragenter');
  vi.advanceTimersByTime(60_000);
  expect(release).toHaveBeenCalledTimes(1);
  expect(dragNeverStarted()).toBe(false);
});

it('ignores a drag the page itself refused', () => {
  const refuse = (e: Event) => e.preventDefault();
  document.body.addEventListener('dragstart', refuse);
  fire('dragstart');
  document.body.removeEventListener('dragstart', refuse);
  vi.advanceTimersByTime(5000);
  expect(release).not.toHaveBeenCalled();
});

// Raises the DEFAULT timeout of `vi.waitFor` / `vi.waitUntil`: vitest hardcodes 1,000ms with no config
// option, and testTimeout does not affect it, so loaded runners fail with what looks like a logic bug. An
// explicit per-call timeout (or numeric shorthand) still wins, and a never-true condition still fails with
// its own assertion error.
import { vi } from 'vitest';

/** Deliberately below vitest.config.ts's 30s testTimeout: a waitFor that gives
 *  up must lose to its own condition's error message, not to the test timeout,
 *  which reports nothing about what was being waited for. */
const DEFAULT_WAIT_FOR_MS = 15_000;

type WaitOptions = { timeout?: number; interval?: number };

function withDefaultTimeout<F extends (cb: never, options?: number | WaitOptions) => unknown>(original: F): F {
  return ((callback: never, options?: number | WaitOptions) =>
    original(
      callback,
      // A number is vitest's timeout shorthand — already explicit, leave it be.
      typeof options === 'number' ? options : { timeout: DEFAULT_WAIT_FOR_MS, ...options },
    )) as F;
}

vi.waitFor = withDefaultTimeout(vi.waitFor);
vi.waitUntil = withDefaultTimeout(vi.waitUntil);

// @testing-library's `waitFor` / `findBy*` keep their own 1,000ms default (asyncUtilTimeout). Only in
// jsdom files, so node files never load React DOM.
if (typeof globalThis.window !== 'undefined') {
  const { configure } = await import('@testing-library/react');
  configure({ asyncUtilTimeout: DEFAULT_WAIT_FOR_MS });
}

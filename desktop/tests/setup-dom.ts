// Per-test-file DOM setup (vitest `setupFiles`).
import { afterEach } from 'vitest';
import { __resetTagRegistryForTests } from '../src/renderer/hooks/useTagRegistry';
import { __resetRememberedOpenForTests } from '../src/renderer/hooks/useExpandAllToggle';

//
// jsdom has no ResizeObserver, which many components use. The stub is inert on purpose: nothing asserts on
// resize behaviour and jsdom cannot produce layout.
if (typeof globalThis.window !== 'undefined' && typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as any).ResizeObserver = ResizeObserverStub;
  (globalThis.window as any).ResizeObserver = ResizeObserverStub;
}

// Unmount every React tree after each test (the suite has no `globals`, so no auto-cleanup). A mounted
// component can leave work queued in React's scheduler that runs after jsdom is torn down, failing the RUN
// with "window is not defined" while every test passed. Inert under 'node': the guard precedes the import.
afterEach(async () => {
  if (typeof globalThis.window === 'undefined') return;
  const { cleanup } = await import('@testing-library/react');
  cleanup();
  // WHY: recovery deliberately survives a React unmount. Tests still need independent windows.
  const { flushRecoveryDrafts, recoveryDraftIds, clearRecoveryDraft } = await import('../src/renderer/state/draft-recovery');
  flushRecoveryDrafts();
  // A save the store refused stays in memory (Node 26 leaves jsdom without localStorage), so the next test would read it.
  try { for (const prefix of ['', 'composer:']) for (const id of recoveryDraftIds(prefix)) clearRecoveryDraft(prefix + id); }
  catch { /* a test may mock the draft store */ }
  try {
    for (const key of Object.keys(window.sessionStorage)) {
      if (key.startsWith('youcoded-draft-v1:')) window.sessionStorage.removeItem(key);
    }
  } catch { /* a test may deliberately make storage unavailable */ }
  // useTagRegistry is a module-level store, so it is reset here or one test's tags leak into the next.
  __resetTagRegistryForTests();
  // What was opened in a card is remembered in a module-level map for the same reason.
  __resetRememberedOpenForTests();
});

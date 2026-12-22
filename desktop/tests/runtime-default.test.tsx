// @vitest-environment jsdom
// The remembered runtime default for the new-session forms: an install set up with ChatGPT has no
// Claude login, so a form opening on "Claude Code" fails. BOTH forms read it for their initial value
// and for the reset after every create. new-chat-forms.test.tsx covers the forms' own use.
import { describe, it, expect, beforeEach, afterEach, beforeAll } from 'vitest';
import { defaultRuntime, persistRuntimeDefault } from '../src/renderer/components/RuntimeBinding';

const KEY = 'youcoded-runtime-default';

// jsdom exposes no usable `localStorage` here (same as drawer-width.test.ts), and
// RuntimeBinding reads the bare global like all renderer code, so stand up a
// Map-backed stand-in once for the file.
beforeAll(() => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, writable: true,
    value: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
    },
  });
});

// isNativeSupported() = desktop platform (not Android) + local connection (the
// module default) + the main-process capability flag on window.claude.
function stubNative(supported: boolean) {
  (window as any).__PLATFORM__ = 'electron';
  (window as any).claude = { native: { supported } };
}

describe('defaultRuntime()', () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(() => {
    localStorage.clear();
    delete (window as any).claude;
    delete (window as any).__PLATFORM__;
  });

  it('(a) no stored key → claude', () => {
    stubNative(true);
    expect(defaultRuntime()).toBe('claude');
  });

  it('(b) stored native + native supported → native', () => {
    stubNative(true);
    localStorage.setItem(KEY, 'native');
    expect(defaultRuntime()).toBe('native');
  });

  it('(c) stored native + native unsupported → STILL native; nothing falls back to Claude Code', () => {
    // Unavailable models never fall back to Claude Code (providers are equal): the model menu says none are
    // set up and offers Add provider.
    stubNative(false);
    localStorage.setItem(KEY, 'native');
    expect(defaultRuntime()).toBe('native');
    stubNative(true);
    (window as any).__PLATFORM__ = 'android';
    expect(defaultRuntime()).toBe('native');
  });

  it('(d) persistRuntimeDefault writes the key', () => {
    persistRuntimeDefault('native');
    expect(localStorage.getItem(KEY)).toBe('native');
    persistRuntimeDefault('claude');
    expect(localStorage.getItem(KEY)).toBe('claude');
  });
});

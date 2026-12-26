// @vitest-environment jsdom
// The remembered runtime default for the new-session forms: an install set up with ChatGPT has no
// Claude login, so a form opening on "Claude Code" fails. BOTH forms read it for their initial value
// and for the reset after every create. new-chat-forms.test.tsx covers the forms' own use.
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { useNewSessionForm } from '../src/renderer/components/NewSessionForm';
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

describe('a new chat when Claude is not signed in', () => {
  const LAST = { providerId: 'pv', modelId: 'gpt-5' };
  let status: ReturnType<typeof vi.fn>;
  const open = (state: string) => {
    localStorage.clear();
    localStorage.setItem('youcoded-last-binding', JSON.stringify(LAST));
    stubNative(true);
    (window as any).claude.capabilities = DESKTOP_WINDOW_CAPABILITIES;
    status = vi.fn(async () => ({ state }));
    (window as any).claude.claudeCode = { status };
    (window as any).claude.providers = { list: async () => [{ id: 'pv', type: 'openrouter', label: 'O', ready: true }], catalog: async () => [{ id: 'gpt-5', providerId: 'pv', label: 'GPT-5' }] };
    return renderHook(() => useNewSessionForm({ active: true }));
  };
  afterEach(() => { delete (window as any).claude; delete (window as any).__PLATFORM__; });

  it('opens on the model last used instead of one that cannot start', async () => {
    const { result } = open('signed-out');
    await waitFor(() => expect(result.current.modelChoice).toMatchObject({ runtime: 'native', ...LAST }));
  });

  it('stays on Claude when signed in', async () => {
    const { result } = open('signed-in');
    await waitFor(() => expect(status).toHaveBeenCalled());
    await act(async () => { await status.mock.results[0].value; });
    expect(result.current.runtime).toBe('claude');
  });
});

// A first-run API-key / ChatGPT / local setup stores 'native' only at its end, after the Welcome form already
// opened on 'claude'. The form must switch once setup hands off, or "Start session" launches a Claude Code
// that was never installed (release walk-through, 2026-11-01).
describe('useAdoptDefaultAfterSetup', () => {
  afterEach(() => { localStorage.clear(); delete (window as any).claude; delete (window as any).__PLATFORM__; });

  it('switches the Welcome form to the default setup stored, once setup ends', async () => {
    const { renderHook } = await import('@testing-library/react');
    const { useAdoptDefaultAfterSetup } = await import('../src/renderer/components/RuntimeBinding');
    stubNative(true);
    const seen: string[] = [];
    const { rerender } = renderHook(({ first }) => useAdoptDefaultAfterSetup(first, (r) => seen.push(r)), { initialProps: { first: true as boolean | null } });
    localStorage.setItem(KEY, 'native'); // setup finishing through an API key
    rerender({ first: false });
    expect(seen).toEqual(['native']);
  });

  it('leaves an install that was already set up alone', async () => {
    const { renderHook } = await import('@testing-library/react');
    const { useAdoptDefaultAfterSetup } = await import('../src/renderer/components/RuntimeBinding');
    stubNative(true);
    const seen: string[] = [];
    const { rerender } = renderHook(({ first }) => useAdoptDefaultAfterSetup(first, (r) => seen.push(r)), { initialProps: { first: null as boolean | null } });
    rerender({ first: false });
    expect(seen).toEqual([]);
  });
});

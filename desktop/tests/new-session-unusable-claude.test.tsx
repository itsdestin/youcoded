// @vitest-environment jsdom
// A saved or built-in Claude default this computer cannot run is left unchosen with Create off, never
// preselected (it would open a dead chat) and never swapped for another model.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';

const store = new Map<string, string>();
Object.defineProperty(window, 'localStorage', { configurable: true, value: {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); }, clear: () => store.clear(),
} });

import { useNewSessionForm } from '../src/renderer/components/NewSessionForm';

const bridge = (state: string) => { (window as any).claude = { claudeCode: { status: vi.fn(async () => ({ state })) } }; };
afterEach(() => { delete (window as any).claude; });

describe('new-session form, Claude default', () => {
  it('is left unchosen and cannot be created when Claude is signed out', async () => {
    bridge('signed-out');
    const { result } = renderHook(() => useNewSessionForm({ active: true }));
    await waitFor(() => expect(result.current.modelChoice).toBeNull());
    expect(result.current.createBlocked).toBe(true);
    const proceed = vi.fn();
    act(() => result.current.create(proceed));
    expect(proceed).not.toHaveBeenCalled();
  });

  it('stays chosen when Claude is signed in', async () => {
    bridge('signed-in');
    const { result } = renderHook(() => useNewSessionForm({ active: true }));
    await act(async () => {});
    expect(result.current.modelChoice).toEqual({ runtime: 'claude', alias: 'sonnet' });
    expect(result.current.createBlocked).toBe(false);
  });
});

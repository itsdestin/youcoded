// @vitest-environment jsdom
// A new chat must not open preselected on a model that cannot start while another one can.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, cleanup, waitFor, act } from '@testing-library/react';
import { useNewSessionForm, startingModel } from '../src/renderer/components/NewSessionForm';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

beforeEach(() => { Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: queueBrowserStorage() }); });
afterEach(() => { cleanup(); delete (window as any).claude; });

function bridge(state: string) {
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    claudeCode: { status: vi.fn().mockResolvedValue({ state }) },
    providers: {
      list: vi.fn().mockResolvedValue([{ id: 'mine', type: 'openai-compatible', label: 'Mine', ready: true }]),
      catalog: vi.fn().mockResolvedValue([{ id: 'small', providerId: 'mine', label: 'Small' }]),
    },
    models: { onDownloadProgress: () => () => {} },
  };
}

const form = () => renderHook(() => useNewSessionForm({ active: true }));

describe('the preselected model on a new chat', () => {
  it('moves off a signed-out Claude Code to a provider that is ready', async () => {
    bridge('signed-out');
    const { result } = form();
    act(() => result.current.load({ cwd: '/w', model: 'sonnet' }));
    await waitFor(() => expect(result.current.modelChoice).toEqual({ runtime: 'native', providerId: 'mine', modelId: 'small' }));
  });

  it('keeps Claude Code when it is signed in', async () => {
    bridge('signed-in');
    const { result } = form();
    act(() => result.current.load({ cwd: '/w', model: 'sonnet' }));
    await new Promise((r) => setTimeout(r, 30)); // settle (negative assertion): nothing may swap it
    expect(result.current.modelChoice).toEqual({ runtime: 'claude', alias: 'sonnet' });
  });

  it('never swaps a model the person saved as their default', async () => {
    bridge('signed-out');
    const { result } = form();
    act(() => result.current.load({ cwd: '/w', startModel: { runtime: 'claude', alias: 'opus[1m]' } }));
    await waitFor(() => expect(result.current.nb.nativeCreateBlocked).toBe(true));
    await new Promise((r) => setTimeout(r, 30)); // settle (negative assertion): nothing may swap it
    // Still their Claude default, but not named as something this form can start.
    expect([result.current.runtime, result.current.model]).toEqual(['claude', 'opus[1m]']);
    expect(result.current.modelChoice).toBeNull();
  });
});

describe('which model the form opens on when none was named', () => {
  const providers = [
    { id: 'or', type: 'openrouter', label: 'OpenRouter', ready: true },
    { id: 'gpt', type: 'chatgpt', label: 'ChatGPT Plan', ready: true },
    { id: 'here', type: 'local-engine', label: 'Local Models', ready: true },
  ];
  const dear = { id: 'vendor/most-expensive', providerId: 'or', label: 'Dear' };
  const curated = { id: '~deepseek/deepseek-flash-latest', providerId: 'or', label: 'Curated' };
  const plan = { id: 'gpt-5.6-terra', providerId: 'gpt', label: 'Terra' };
  const local = { id: 'llama', providerId: 'here', label: 'Llama' };

  it('takes one with no per-use charge over the first row of the catalog', () => {
    expect(startingModel(providers, [dear, local, curated, plan], null)).toBe(plan);
    expect(startingModel(providers, [dear, local, curated], null)).toBe(local);
  });
  it('takes a curated pick over the first row when every ready model is paid', () => {
    expect(startingModel(providers, [dear, curated], null)).toBe(curated);
  });
  it('takes the last one used over all of those', () => {
    expect(startingModel(providers, [dear, plan], { providerId: 'or', modelId: dear.id })).toBe(dear);
  });
});

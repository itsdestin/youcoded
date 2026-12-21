// @vitest-environment jsdom
// Setup that finished by itself (Claude Code was signed in already) must not erase a saved choice over a passing state (final review M6):
// a provider listed but not ready right now, or Antigravity signed out, keeps the person's saved default model and assistant.
// A provider that is gone, or Antigravity no longer installed, still gives way.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rememberSetupChoice } from '../src/renderer/components/first-run/remember-setup-choice';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

const MODEL = { runtime: 'native', providerId: 'pv-openrouter', modelId: 'openai/gpt-5' };

function computer(opts: { providers: Array<{ id: string; ready: boolean }>; agyState?: string }) {
  let startModel: unknown = MODEL;
  const set = vi.fn(async (patch: { startModel?: unknown }) => { startModel = patch.startModel; });
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    defaults: { get: vi.fn(async () => ({ startModel })), set },
    providers: { list: vi.fn(async () => opts.providers), catalog: vi.fn(async () => [{ providerId: 'pv-openrouter', id: 'openai/gpt-5' }]) },
    antigravity: { status: vi.fn(async () => ({ state: opts.agyState ?? 'ready' })) },
  };
  localStorage.setItem('youcoded-last-binding', JSON.stringify({ providerId: 'pv-openrouter', modelId: 'openai/gpt-5' }));
  return { set, startModel: () => startModel };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('setup that finished by itself', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });
  });
  afterEach(() => { vi.unstubAllGlobals(); delete (window as any).claude; });

  it('keeps a saved default model whose provider is listed but not ready right now', async () => {
    const c = computer({ providers: [{ id: 'pv-openrouter', ready: false }, { id: 'chatgpt', ready: true }] });
    rememberSetupChoice('by-itself');
    await settle();
    expect(c.set).not.toHaveBeenCalled();
    expect(c.startModel()).toEqual(MODEL);
    expect(localStorage.getItem('youcoded-last-binding')).not.toBeNull();
  });

  it('still clears one whose provider is gone', async () => {
    const c = computer({ providers: [{ id: 'chatgpt', ready: true }] });
    rememberSetupChoice('by-itself');
    await settle();
    expect(c.startModel()).toBeNull();
  });

  it('keeps Antigravity as the default assistant while it is signed out, and gives way once it is not installed', async () => {
    computer({ providers: [{ id: 'pv-openrouter', ready: true }], agyState: 'signed-out' });
    localStorage.setItem('youcoded-runtime-default', 'antigravity');
    rememberSetupChoice('by-itself');
    await settle();
    expect(localStorage.getItem('youcoded-runtime-default')).toBe('antigravity');
    (window as any).claude.antigravity.status = vi.fn(async () => ({ state: 'not-installed' }));
    rememberSetupChoice('by-itself');
    await settle();
    expect(localStorage.getItem('youcoded-runtime-default')).toBe('claude');
  });
});

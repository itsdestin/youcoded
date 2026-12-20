// @vitest-environment jsdom
// Assistant settings → Default model: with nothing picked, the row shows what a new session will really open on.
// An install set up through an API key remembers the app's own engine and its last model, and the new-session form
// opens on those; the row used to say "Claude Code · Sonnet" regardless.
import { describe, it, expect, beforeEach, beforeAll } from 'vitest';
import { startChoice, type AssistantDefaults } from '../src/renderer/components/assistant-settings/pages';

const BASE: AssistantDefaults = { skipPermissions: false, model: 'sonnet', projectFolder: '' };

// jsdom gives no usable localStorage here (as in runtime-default.test.tsx): a Map-backed stand-in for the file.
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

describe('startChoice', () => {
  beforeEach(() => { localStorage.clear(); delete (window as unknown as { claude?: unknown }).claude; });

  it('shows the remembered engine and model when new sessions open on the app\'s own engine', () => {
    localStorage.setItem('youcoded-runtime-default', 'native');
    localStorage.setItem('youcoded-last-binding', JSON.stringify({ providerId: 'openrouter', modelId: 'deepseek/flash' }));
    expect(startChoice(BASE)).toEqual({ runtime: 'native', providerId: 'openrouter', modelId: 'deepseek/flash' });
  });

  it('keeps Claude Code when that is the remembered engine, and a picked default always wins', () => {
    localStorage.setItem('youcoded-last-binding', JSON.stringify({ providerId: 'openrouter', modelId: 'deepseek/flash' }));
    expect(startChoice(BASE)).toEqual({ runtime: 'claude', alias: 'sonnet' });
    localStorage.setItem('youcoded-runtime-default', 'native');
    expect(startChoice({ ...BASE, startModel: { runtime: 'claude', alias: 'opus[1m]' } })).toEqual({ runtime: 'claude', alias: 'opus[1m]' });
  });
});

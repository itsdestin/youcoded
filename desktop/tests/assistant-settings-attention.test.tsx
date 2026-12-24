// @vitest-environment jsdom
// The red "needs attention" dot on Settings → Assistant settings must be rare and true: Android answers
// engine:status with `not-implemented-on-mobile`, which is not trouble.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import AssistantSettingsRow from '../src/renderer/components/assistant-settings/AssistantSettings';
import { startChoice, startSummary } from '../src/renderer/components/assistant-settings/pages';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

const DEFAULTS = { skipPermissions: false, model: 'sonnet', projectFolder: '' };

function stub(claude: Record<string, unknown>) {
  (window as any).claude = {
    providers: { list: async () => [], catalog: async () => [] },
    models: { installed: async () => [], curated: async () => [], onDownloadProgress: () => () => {} },
    on: { statusData: () => () => {} },
    off: () => {},
    firstRun: { getState: async () => ({ authMode: 'oauth', currentStep: 'COMPLETE' }) },
    search: { list: async () => [] },
    folders: { list: async () => [] },
    shell: { openExternal: () => {} },
    syncSpaces: { onEvent: () => () => {} },
    ...claude,
  };
}

const row = () => render(<AssistantSettingsRow defaults={DEFAULTS} onDefaultsChange={() => {}} />);
const dot = () => screen.queryByRole('img', { name: 'A provider needs attention' });

describe('Assistant settings — Android provider pages', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; vi.unstubAllGlobals(); });

  it('offers Cloud providers on Android when its backend supports native sessions', async () => {
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: true, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    stub({ native: { supported: true } });
    render(<AssistantSettingsRow defaults={DEFAULTS} onDefaultsChange={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Assistant settings/ }));
    expect(await screen.findByRole('button', { name: /Cloud providers/ })).toBeInTheDocument();
  });

  // "Add an API key" in this window's own model lists asks by the same autoOpen flag while it is already open.
  it('takes a deep link while already open, instead of holding it until it is closed', async () => {
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: true, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    vi.stubGlobal('localStorage', queueBrowserStorage());
    stub({ native: { supported: true } });
    const handled = vi.fn();
    const props = { defaults: DEFAULTS, onDefaultsChange: () => {}, onAutoOpenHandled: handled };
    const { rerender } = render(<AssistantSettingsRow {...props} />);
    fireEvent.click(screen.getByRole('button', { name: /Assistant settings/ }));
    await screen.findByRole('button', { name: /Cloud providers/ });
    rerender(<AssistantSettingsRow {...props} autoOpen autoOpenPage="general" />);
    expect(handled).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: /Cloud providers/ })).toBeNull();
  });
});

describe('Assistant settings — the attention dot', () => {
  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('stays off where there is no native runtime, whatever engine:status answers', async () => {
    // Android's real reply. `ok: false` means the question could not be asked.
    stub({
      native: { supported: false },
      engine: { status: async () => ({ ok: false, error: 'not-implemented-on-mobile' }) },
    });
    row();
    await waitFor(() => expect(screen.getByText('Assistant settings')).toBeInTheDocument());
    expect(dot()).toBeNull();
  });

  it('stays off for a transport failure on desktop — that is not a failed engine', async () => {
    stub({
      native: { supported: true },
      engine: { status: async () => ({ ok: false, error: 'bridge closed' }) },
      chatgpt: { supported: true, status: async () => ({ state: 'signed-out' }) },
    });
    row();
    await waitFor(() => expect(screen.getByText('Assistant settings')).toBeInTheDocument());
    expect(dot()).toBeNull();
  });

  it('comes on for an engine that actually failed to start', async () => {
    stub({
      native: { supported: true },
      engine: { status: async () => ({ state: 'error' }) },
      chatgpt: { supported: true, status: async () => ({ state: 'signed-out' }) },
    });
    row();
    expect(await screen.findByRole('img', { name: 'A provider needs attention' })).toBeInTheDocument();
  });

  it('comes on for a ChatGPT plan the provider has blocked', async () => {
    stub({
      native: { supported: true },
      engine: { status: async () => ({ state: 'ready' }) },
      chatgpt: { supported: true, status: async () => ({ state: 'blocked', email: 'd@example.com', reason: 'no' }) },
    });
    row();
    expect(await screen.findByRole('img', { name: 'A provider needs attention' })).toBeInTheDocument();
  });
});

/** The row's one-line summary uses the words the picker stored, never a raw model id. */
describe('Assistant settings — the row summary', () => {
  // WHY a stand-in: Node 26's own localStorage hides jsdom's here (helpers/queue-browser-storage.ts).
  beforeEach(() => { vi.stubGlobal('localStorage', queueBrowserStorage()); });
  afterEach(() => { vi.unstubAllGlobals(); });
  it('names a Claude default from its local labels', () => {
    expect(startSummary({ skipPermissions: false, model: 'opus[1m]', projectFolder: '' }))
      .toBe('Claude Code · Opus');
  });

  it('names a native default with the words the picker showed', () => {
    expect(startSummary({
      skipPermissions: false, model: 'sonnet', projectFolder: '',
      startModel: { runtime: 'native', providerId: 'p1', modelId: 'gpt-5.6-2026-04-01' },
      startModelLabel: { provider: 'ChatGPT', model: 'GPT-5.6' },
    })).toBe('ChatGPT · GPT-5.6');
  });

  // Someone who set up with Antigravity has no saved default model; their new chats start in Antigravity, not Claude Code's Sonnet.
  it('names Antigravity when setup chose it and no default model was saved', () => {
    localStorage.setItem('youcoded-runtime-default', 'antigravity');
    try {
      expect(startChoice(DEFAULTS)).toEqual({ runtime: 'antigravity' });
      expect(startSummary(DEFAULTS)).toBe('Antigravity');
    } finally { localStorage.removeItem('youcoded-runtime-default'); }
  });

  it('names the Antigravity model chosen, as the other providers\' rows do', () => {
    expect(startSummary({
      ...DEFAULTS,
      startModel: { runtime: 'antigravity', modelId: 'gemini-4-carbon' },
      startModelLabel: { provider: 'Google', model: 'Gemini 4 Carbon' },
    })).toBe('Antigravity · Gemini 4 Carbon');
  });

  it('a saved default model still wins over the assistant setup chose', () => {
    localStorage.setItem('youcoded-runtime-default', 'antigravity');
    try {
      expect(startSummary({ ...DEFAULTS, startModel: { runtime: 'claude', alias: 'opus[1m]' } })).toBe('Claude Code · Opus');
    } finally { localStorage.removeItem('youcoded-runtime-default'); }
  });

  it('falls back to the raw id only for a default saved by an older build', () => {
    expect(startSummary({
      skipPermissions: false, model: 'sonnet', projectFolder: '',
      startModel: { runtime: 'native', providerId: 'p1', modelId: 'gpt-5.6-2026-04-01' },
    })).toBe('gpt-5.6-2026-04-01');
  });
});

/** Settings > General's default model offers Antigravity only where it is set up. */
describe('Assistant settings — the default model offers Antigravity where it is set up', () => {
  beforeEach(() => { vi.stubGlobal('localStorage', queueBrowserStorage()); });
  afterEach(() => { cleanup(); delete (window as any).claude; vi.unstubAllGlobals(); });
  const agyRows = [
    { id: 'gemini-4-neon', providerId: 'antigravity', label: 'Gemini 4 Neon', agy: { status: 'ready', levels: [], current: true } },
    { id: 'gemini-4-carbon', providerId: 'antigravity', label: 'Gemini 4 Carbon', agy: { status: 'ready', levels: [] } },
  ];
  async function openSettings(status: (o?: { refresh?: boolean }) => Promise<unknown>, opts: {
    defaults?: Record<string, unknown>; onDefaultsChange?: (d: unknown) => void; savedList?: boolean;
  } = {}) {
    const asked = vi.fn(status);
    stub({
      native: { supported: false },
      // WHY savedList: the real catalog always carries the saved Antigravity list; only a screen showing Antigravity may ask agy for a new one.
      providers: { list: async () => [], catalog: async (o?: { antigravity?: boolean }) => (o?.antigravity || opts.savedList ? agyRows : []) },
      antigravity: { status: asked },
    });
    render(<AssistantSettingsRow defaults={{ ...DEFAULTS, ...opts.defaults } as any} onDefaultsChange={opts.onDefaultsChange ?? (() => {})} />);
    fireEvent.click(screen.getByRole('button', { name: /Assistant settings/ }));
    await screen.findByText('Default model');
    await waitFor(() => expect(asked).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); }); // settle: the status answer has arrived
    return asked;
  }
  async function openPicker(state: string) {
    await openSettings(async () => ({ state }));
    fireEvent.click(screen.getByRole('button', { name: /^Model:/ }));
  }

  it('lists Antigravity\'s models when it is signed in here', async () => {
    await openPicker('signed-in');
    expect(await screen.findByRole('button', { name: /^Gemini 4 Carbon/ })).toBeInTheDocument();
  });

  it('right after a launch, offers Antigravity\'s models from what was true last time, while it asks again', async () => {
    const asked = await openSettings((o) => (o?.refresh ? new Promise(() => {}) : Promise.resolve({ state: 'unknown', signedInLastTime: true })));
    expect(asked).toHaveBeenCalledWith({ refresh: true });
    fireEvent.click(screen.getByRole('button', { name: /^Model:/ }));
    expect(await screen.findByRole('button', { name: /^Gemini 4 Carbon/ })).toBeInTheDocument();
  });

  it('signed out, names a saved Antigravity default by its name, never its id', async () => {
    await openSettings(async () => ({ state: 'signed-out' }), { savedList: true, defaults: { startModel: { runtime: 'antigravity', modelId: 'gemini-4-carbon' } } });
    const button = screen.getByRole('button', { name: /^Model:/ });
    await waitFor(() => expect(button.textContent).toContain('Gemini 4 Carbon · Google'));
    expect(button.textContent).not.toContain('gemini-4-carbon');
  });

  it('signed out, names the model an Antigravity default with no model chosen starts on, from the saved list', async () => {
    await openSettings(async () => ({ state: 'signed-out' }), { savedList: true, defaults: { startModel: { runtime: 'antigravity' } } });
    const button = screen.getByRole('button', { name: /^Model:/ });
    await waitFor(() => expect(button.textContent).toContain('Gemini 4 Neon · Google'));
  });

  it('with no list of Antigravity models known, says Antigravity rather than the id', async () => {
    await openSettings(async () => ({ state: 'signed-out' }), { defaults: { startModel: { runtime: 'antigravity', modelId: 'gemini-4-carbon' } } });
    const button = screen.getByRole('button', { name: /^Model:/ });
    expect(button.textContent).toContain('Antigravity');
    expect(button.textContent).not.toContain('gemini-4-carbon');
  });

  it('keeps the name of an Antigravity model picked here, so the row can name it', async () => {
    const onDefaultsChange = vi.fn();
    await openSettings(async () => ({ state: 'signed-in' }), { onDefaultsChange });
    fireEvent.click(screen.getByRole('button', { name: /^Model:/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Gemini 4 Carbon/ }));
    expect(onDefaultsChange).toHaveBeenCalledWith(expect.objectContaining({
      startModel: { runtime: 'antigravity', modelId: 'gemini-4-carbon' },
      startModelLabel: { provider: 'Google', model: 'Gemini 4 Carbon' },
    }));
  });

  // The same model name can come from Antigravity and a cloud provider: each pick saves and names its own.
  it('beside a cloud provider and Claude, each model with the same name keeps its own provider when picked', async () => {
    const onDefaultsChange = vi.fn();
    const asked = vi.fn(async () => ({ state: 'signed-in' }));
    const cloud = { id: 'or-1', type: 'openrouter', label: 'OpenRouter', enabled: true, builtIn: true, hasKey: true, ready: true };
    const cloudRow = { id: 'google/gemini-4-carbon', providerId: 'or-1', label: 'Gemini 4 Carbon' };
    stub({
      capabilities: DESKTOP_WINDOW_CAPABILITIES, // a desktop window runs cloud models itself, so the picker lists them
      native: { supported: true },
      providers: { list: async () => [cloud], catalog: async () => [cloudRow, ...agyRows] },
      antigravity: { status: asked },
    });
    const view = render(<AssistantSettingsRow defaults={{ ...DEFAULTS, startModel: { runtime: 'antigravity', modelId: 'gemini-4-carbon' } } as any} onDefaultsChange={onDefaultsChange} />);
    fireEvent.click(screen.getByRole('button', { name: /Assistant settings/ }));
    await screen.findByText('Default model');
    const button = screen.getByRole('button', { name: /^Model:/ });
    await waitFor(() => expect(button.textContent).toContain('Gemini 4 Carbon · Google'));
    fireEvent.click(button);
    expect((await screen.findAllByRole('button', { name: /Sonnet/ })).length).toBeGreaterThan(0);
    fireEvent.change(await screen.findByLabelText('Search all models'), { target: { value: 'Carbon' } }); // a cloud model outside the recommended set
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Gemini 4 Carbon/ })).toHaveLength(2));
    const [agyPick, cloudPick] = ['Google', 'OpenRouter'].map((source) => screen.getAllByRole('button', { name: /^Gemini 4 Carbon/ }).find((b) => b.textContent!.includes(source))!);
    expect(agyPick).toBeTruthy(); expect(cloudPick).toBeTruthy();
    fireEvent.click(cloudPick);
    expect(onDefaultsChange).toHaveBeenLastCalledWith(expect.objectContaining({
      startModel: expect.objectContaining({ runtime: 'native', providerId: 'or-1', modelId: 'google/gemini-4-carbon' }),
      startModelLabel: expect.objectContaining({ model: 'Gemini 4 Carbon' }),
    }));
    view.unmount();
  });

  it('lists none when Antigravity is not set up', async () => {
    await openPicker('not-installed');
    await screen.findAllByRole('button', { name: /Sonnet/ });
    expect(screen.queryByRole('button', { name: /^Gemini 4 Carbon/ })).toBeNull();
  });
});

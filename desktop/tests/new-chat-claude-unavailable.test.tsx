// @vitest-environment jsdom
// A new chat must not open ready to create on a Claude that cannot answer (signed out, or no internet).
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BuddyNewSessionForm } from '../src/renderer/components/buddy/BuddyNewSessionForm';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const LOCAL = { providerId: 'local', modelId: 'qwen' };

function bridge({ claude = 'signed-out', last, saved, others = true }: { claude?: string; last?: object; saved?: object; others?: boolean } = {}) {
  const store = new Map<string, string>(last ? [['youcoded-last-binding', JSON.stringify(last)]] : []);
  Object.defineProperty(window, 'localStorage', { configurable: true, writable: true, value: {
    getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); },
  } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: window.localStorage });
  const create = vi.fn(async () => ({ id: 'new-1' }));
  (window as any).claude = {
    session: { create, getMeta: async () => ({ tags: [], flags: {}, note: '' }), terminalPrograms: async () => [] },
    defaults: { get: async () => ({ projectFolder: '/p', skipPermissions: false, model: 'sonnet', ...(saved ? { startModel: saved } : {}) }) },
    folders: { list: async () => [{ path: '/p', nickname: 'p' }] }, dialog: {}, syncSpaces: {}, tags: { list: async () => [] }, on: { tagsChanged: () => () => {} },
    providers: {
      list: async () => others ? [{ id: 'local', type: 'local-engine', label: 'On this computer', ready: true }, { id: 'or', type: 'openrouter', label: 'OpenRouter', ready: true }] : [],
      catalog: async () => [{ id: 'gpt', providerId: 'or', label: 'GPT' }, { id: 'qwen', providerId: 'local', label: 'Qwen' }],
    },
    claudeCode: { status: async () => ({ state: claude }) }, models: {},
    capabilities: DESKTOP_WINDOW_CAPABILITIES, native: { supported: true }, platformFacts: { platform: 'linux', wayland: false },
  };
  return create;
}

async function open() {
  render(<BuddyNewSessionForm onCreated={vi.fn()} onCancel={vi.fn()} />);
  await screen.findByRole('button', { name: /^Model:/ });
  await waitFor(() => expect(screen.getByText(/^p$/)).toBeTruthy());
}
const createButton = () => screen.getByRole('button', { name: 'Create session' }) as HTMLButtonElement;
const offline = () => vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);

describe('a new chat while Claude cannot answer', () => {
  it('signed out with no other model set up: Create is off, with why and a Sign in button', async () => {
    bridge({ others: false });
    await open();
    expect(await screen.findByText("Claude Code isn't signed in. Sign in, or choose another model.")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
    expect(createButton().disabled).toBe(true);
  });

  it('signed out after a chat on this computer: opens on that model', async () => {
    const create = bridge({ last: LOCAL });
    await open();
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model:/ }).textContent).toContain('Qwen'));
    await waitFor(() => expect(createButton().disabled).toBe(false));
    fireEvent.click(createButton());
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect((create.mock.calls as any[])[0][0].binding).toEqual(LOCAL);
  });

  it('offline: opens on a model on this computer, even signed in and after a cloud model', async () => {
    bridge({ claude: 'signed-in', last: { providerId: 'or', modelId: 'gpt' } });
    offline();
    await open();
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model:/ }).textContent).toContain('Qwen'));
  });

  it('a saved default model is never swapped for another', async () => {
    bridge({ last: LOCAL, saved: { runtime: 'claude', alias: 'sonnet' } });
    await open();
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeTruthy();
    // Shown as nothing chosen, not as the model that cannot start, and not swapped for the local one.
    expect(screen.getByRole('button', { name: /^Model:/ }).textContent).not.toMatch(/Sonnet|Qwen/);
    expect(createButton().disabled).toBe(true);
  });
});

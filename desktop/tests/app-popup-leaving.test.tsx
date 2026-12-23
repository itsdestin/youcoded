// @vitest-environment jsdom
// Popups in the REAL windows over the workbench fake backend: what leaving or Escape does to them.
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mountAgyApp } from './helpers/mount-agy-app';
import { goPhone } from '../src/renderer/components/header/phone-tabs';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';

beforeAll(async () => { await import('../src/renderer/App'); await import('../src/renderer/components/buddy/BuddyChatApp'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
afterEach(cleanup);

// WHY the long wall limit: a role query over the whole app can pass 15 s on a loaded machine; the CPU budget still bounds it.
const WAIT = { timeout: CPU_BOUND_WALL_LIMIT_MS };

describe('the instructions editor and the phone tab bar', () => {
  it.each(['settings', 'sessions'] as const)('the %s tab asks before closing Projects over typed text', async (tab) => {
    await mountAgyApp();
    // The header is redrawn once as the app starts, so the button found first may already be gone.
    await screen.findByRole('button', { name: 'Open projects' }, WAIT);
    fireEvent.click(screen.getByRole('button', { name: 'Open projects' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Instructions & memories/ }, WAIT));
    fireEvent.click((await screen.findAllByRole('button', { name: /^CLAUDE\.md/ }, WAIT))[0]);
    const edit = await screen.findByRole('button', { name: 'Edit' }, WAIT);
    await vi.waitFor(() => expect((edit as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(edit);
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit CLAUDE.md' }), { target: { value: 'typed' } });
    await act(async () => { goPhone(tab); });
    await screen.findByText(/has edits that are not saved yet/);
    expect(screen.getByRole('textbox', { name: 'Edit CLAUDE.md' })).toHaveProperty('value', 'typed');
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await vi.waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit CLAUDE.md' })).toBeNull());
  });
});

describe('Escape in the buddy chat window', () => {
  it('closes the warning on top first, and hides the window only when nothing is open', async () => {
    const toggleChat = vi.fn();
    await mountAgyApp({ buddy: true, sessions: [], beforeRender: () => {
      // The Skip permissions switch is offered only once Settings unlocks it.
      (window as any).__workbenchStore.setState((s: any) => ({ ...s, defaults: { ...s.defaults, skipPermissions: true } }));
      const { buddy } = window.claude as any;
      (window.claude as any).buddy = new Proxy(buddy ?? {}, { get: (t, k) => (k === 'toggleChat' ? toggleChat : Reflect.get(t, k)) });
    } });
    fireEvent.click(await screen.findByRole('button', { name: /^New session$/i }, WAIT));
    fireEvent.click(await screen.findByRole('switch', { name: 'Skip permissions' }, WAIT));
    await screen.findByRole('button', { name: 'Turn it on' });
    const escape = () => act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
    await escape();
    expect(screen.queryByRole('button', { name: 'Turn it on' })).toBeNull();
    expect(toggleChat).not.toHaveBeenCalled();
    await escape();
    expect(toggleChat).toHaveBeenCalledOnce();
  });
});

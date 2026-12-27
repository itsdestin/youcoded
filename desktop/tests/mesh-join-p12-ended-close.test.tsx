// @vitest-environment jsdom
// A chat that ended by itself: Close closes it (on every device); Resume and Try again are its opposite and must not.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, screen, act, within } from '@testing-library/react';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
vi.mock('../src/renderer/components/ChatView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'chat') };
});

import { mountBusyApp, FAKE_TIMERS, type BusyApp } from './helpers/busy-app';

const RESUME = { claudeSessionId: '3b0d5a11-9d0e-4f6c-8a43-5a2f0c9d1e77', projectSlug: '-home-x', projectPath: '/home/x' };
const destroys: unknown[][] = [];
const mount = async (talked: boolean): Promise<BusyApp> => {
  const app = await mountBusyApp({ sessions: 1, beforeMount: (claude) => {
    const session = claude.session;
    claude.session = new Proxy(session, { get: (t, k) => (k === 'destroy' ? async (...a: unknown[]) => { destroys.push(a); return true; } : t[k]) });
  } });
  if (talked) await (await app.beginReply('busy-1')).end();
  await app.emit('sessionDestroyed', 'busy-1', 1, null, RESUME);
  return app;
};
const press = async (app: BusyApp, name: string) => { await act(async () => { // (the notice's own buttons: other panels have a "Close" too)
  const notice = screen.getByText('Report bug').closest('button')!.parentElement!;
  fireEvent.click(within(notice).getByRole("button", { name })); }); await app.wait(500); };

beforeEach(() => { destroys.length = 0; vi.useFakeTimers({ toFake: [...FAKE_TIMERS] }); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('a chat that ended by itself', () => {
  it('Close closes it on every device', async () => {
    const app = await mount(true);
    await press(app, 'Close');
    expect(destroys).toEqual([['busy-1', { userClose: true }]]);
  });

  it('Resume ends the old tab here without closing the chat anywhere', async () => {
    const app = await mount(true);
    await press(app, 'Resume');
    expect(destroys).toEqual([['busy-1', { userClose: false }]]);
  });

  it('Try again, for a chat nothing was said in, does not close it either', async () => {
    const app = await mount(false);
    await press(app, 'Try again');
    expect(destroys).toEqual([['busy-1', { userClose: false }]]);
  });

  // The start check answers with a code, which is not words for a person.
  it('a resume refused by the start check never shows its code', async () => {
    const app = await mount(true);
    const create = vi.fn(async () => { throw new Error('mesh-start-check-failed'); });
    const session = (window as any).claude.session;
    (window as any).claude.session = new Proxy(session, { get: (t, k) => (k === 'create' ? create : t[k]) });
    await press(app, 'Resume');
    expect(create).toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('mesh-start-check-failed');
  });
});

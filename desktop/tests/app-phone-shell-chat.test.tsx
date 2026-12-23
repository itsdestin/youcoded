// @vitest-environment jsdom
// A plain terminal chat on a phone: the terminal there is look-only, so it needs the message box and key row
// (it had neither, and could not be typed into at all).
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent } from '@testing-library/react';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
// The harness learns which chat is on screen from this probe.
vi.mock('../src/renderer/components/ChatView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'chat') };
});
vi.mock('../src/renderer/device', async (original) => ({ ...(await original<object>()), phoneTerminalLayout: () => true }));

import { mountBusyApp, FAKE_TIMERS, type BusyApp } from './helpers/busy-app';

// The screens App loads on demand are warmed too, or their loads outlive the test.
beforeAll(async () => {
  await import('../src/renderer/App');
  await Promise.all([
    import('../src/renderer/components/SettingsPanel'), import('../src/renderer/components/ResumeBrowser'),
    import('../src/renderer/components/marketplace/MarketplaceScreen'), import('../src/renderer/components/library/LibraryScreen'),
    import('../src/renderer/components/game/GamePanel'),
  ]);
}, 120_000);

let app: BusyApp;
beforeEach(() => { vi.useFakeTimers({ toFake: [...FAKE_TIMERS] }); });
afterEach(() => { try { expect(app?.crashes() ?? []).toEqual([]); } finally { cleanup(); vi.useRealTimers(); } });

describe('App on a phone: a terminal chat', () => {
  it('has the message box and keys, no model chip, and Send types the line into it', async () => {
    const sent: unknown[][] = [];
    app = await mountBusyApp({
      sessions: 1,
      beforeMount: (claude) => {
        const session = claude.session;
        claude.session = new Proxy({}, { get: (_t, k: string) => (k === 'sendInput' ? (...a: any[]) => { sent.push(a); } : session[k]) });
      },
    });
    await app.emit('sessionCreated', { id: 'shell-1', name: 'fish', cwd: '/tmp', provider: 'shell', shellName: 'fish', status: 'active', createdAt: Date.now() });
    await app.wait(500);
    const box = document.querySelector<HTMLTextAreaElement>('textarea.input-bar-textarea')!;
    expect(box).toBeTruthy();
    expect(box.disabled).toBe(false);
    expect(box.placeholder).toBe('Type a command...');
    expect([...document.querySelectorAll('button')].some((b) => b.textContent === 'Esc')).toBe(true);
    expect(document.querySelector('[data-model-chip]')).toBeNull();
    await act(async () => { fireEvent.change(box, { target: { value: 'ls -la' } }); });
    await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
    await app.wait(100);
    expect(sent).toContainEqual(['shell-1', 'ls -la\r']);
    // A path starts with "/": it is not a command list being opened, in this chat or the next one looked at.
    await act(async () => { fireEvent.change(box, { target: { value: '/' } }); });
    await act(async () => { fireEvent.change(box, { target: { value: '/bin/ls' } }); });
    await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
    await app.wait(100);
    expect(sent).toContainEqual(['shell-1', '/bin/ls\r']);
    await app.switchTo(app.sessionIds[0]);
    await app.wait(500);
    expect(document.querySelector('.layer-scrim.opacity-100[data-layer="1"]')).toBeNull();
  });
});

// @vitest-environment jsdom
// The REAL App with one Antigravity chat open: no Claude-only / PTY-only surface may be reachable for it
// (terminal view via Ctrl+`, the permission-mode Shift+Tab). A Claude Code chat is the control for each.
import React from 'react';
import { beforeAll, describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));

// The two seams that let a test open the model popup in the real App without a click path: App hands its setter to
// useChatViewHandlers, and the popup records the `open` prop it was given.
const seam = vi.hoisted(() => ({ setOpen: null as null | ((o: boolean) => void), popupOpen: [] as boolean[] }));
vi.mock('../src/renderer/hooks/use-chatview-handlers', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, useChatViewHandlers: (setters: any) => { seam.setOpen = setters.setModelPickerOpen; return real.useChatViewHandlers(setters); } };
});
vi.mock('../src/renderer/components/ModelPickerPopup', async (importOriginal) => {
  const real = await importOriginal<any>();
  const Real = real.default;
  return { ...real, default: (props: any) => { seam.popupOpen.push(!!props.open); return <Real {...props} />; } };
});

import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { mountAgyApp, agySession, AGY_ID } from './helpers/mount-agy-app';
import { getAgySide, resetAgySideForTests } from '../src/renderer/state/agy-side-store';
import { setConnectionMode } from '../src/renderer/platform';

// WHY warmed here: importing the whole App is a one-time cost (test-suite-hygiene), never paid inside the first test.
beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
afterEach(() => { cleanup(); setConnectionMode('local'); vi.restoreAllMocks(); });

const viewMode = () => document.documentElement.dataset.viewMode;
const key = (init: KeyboardEventInit) => act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })); });

describe('App with an Antigravity chat open', () => {
  it('Ctrl+` does not open a terminal view for it; for a Claude Code chat it does', async () => {
    await mountAgyApp();
    await screen.findByLabelText('Settings');
    await waitFor(() => expect(viewMode()).toBe('chat'));
    key({ ctrlKey: true, key: '`' });
    expect(viewMode()).toBe('chat');
    cleanup();
    await mountAgyApp({ sessions: [agySession({ provider: 'claude', model: 'sonnet' })] });
    await screen.findByLabelText('Settings');
    key({ ctrlKey: true, key: '`' });
    await waitFor(() => expect(viewMode()).toBe('terminal'));
  });

  it('Shift+Tab sends nothing to a PTY it does not have', async () => {
    let sendInput!: ReturnType<typeof vi.fn>;
    await mountAgyApp({ beforeRender: () => {
      const api = window.claude.session;
      sendInput = vi.fn();
      window.claude.session = new Proxy(api, { get: (t, k) => (k === 'sendInput' ? sendInput : Reflect.get(t, k)) });
    } });
    await screen.findByLabelText('Settings');
    key({ shiftKey: true, key: 'Tab' });
    expect(sendInput).not.toHaveBeenCalledWith(AGY_ID, '\x1b[Z');
  });
});

describe('the Claude model popup', () => {
  const lastOpen = () => seam.popupOpen[seam.popupOpen.length - 1];
  it('never opens for an Antigravity chat (it would offer Claude aliases and type /model into a session with no PTY)', async () => {
    await mountAgyApp();
    await screen.findByLabelText('Settings');
    seam.popupOpen.length = 0;
    act(() => seam.setOpen!(true));
    expect(seam.popupOpen.length).toBeGreaterThan(0);
    expect(lastOpen()).toBe(false);
  });
  it('still opens for a Claude Code chat', async () => {
    await mountAgyApp({ sessions: [agySession({ provider: 'claude', model: 'sonnet' })] });
    await screen.findByLabelText('Settings');
    act(() => seam.setOpen!(true));
    expect(lastOpen()).toBe(true);
  });
});

describe('the Antigravity side state of a chat', () => {
  it('is forgotten when the chat is destroyed, so a resumed chat that reuses the id starts clean', async () => {
    resetAgySideForTests();
    let push!: (e: any) => void;
    await mountAgyApp({ beforeRender: () => {
      const on = window.claude.on;
      window.claude.on = new Proxy(on, { get: (t, k) => (k === 'agySideUpdate' ? (cb: any) => { push = cb; return () => {}; } : Reflect.get(t, k)) });
    } });
    await screen.findByLabelText('Settings');
    act(() => push({ sessionId: AGY_ID, update: { kind: 'mode', currentModeId: 'accept-edits' } }));
    act(() => push({ sessionId: AGY_ID, update: { kind: 'abnormal-stop', stopReason: 'refusal' } }));
    expect(getAgySide(AGY_ID).modeId).toBe('accept-edits');
    await act(async () => { await window.claude.session.destroy(AGY_ID); });
    expect(getAgySide(AGY_ID).modeId).toBeUndefined();
    expect(getAgySide(AGY_ID).abnormalStop).toBeUndefined();
  });
});

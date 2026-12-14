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

import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { mountAgyApp, agySession, AGY_ID } from './helpers/mount-agy-app';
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

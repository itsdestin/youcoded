// @vitest-environment jsdom
// The real App: a Claude Code chat whose process crashes or fails to start stays on screen and says so, with
// Resume and Close. A clean exit still removes the chat.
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

import { mountBusyApp, FAKE_TIMERS, type BusyApp } from './helpers/busy-app';

beforeAll(async () => { await import('../src/renderer/App'); }, 120_000);

let app: BusyApp;
let created: any[];
let destroyed: string[];
let createFails = false;
beforeEach(() => { vi.useFakeTimers({ toFake: [...FAKE_TIMERS] }); });
afterEach(() => {
  try { expect(app?.crashes() ?? []).toEqual([]); }
  finally { cleanup(); vi.useRealTimers(); }
});

async function mount(): Promise<void> {
  created = [];
  destroyed = [];
  createFails = false;
  app = await mountBusyApp({
    sessions: 2,
    beforeMount: (claude) => {
      const { session } = claude;
      claude.session = new Proxy({}, {
        get: (_t, k: string) => {
          if (k === 'create') return (opts: any) => { created.push(opts); return createFails ? Promise.reject(new Error('nope')) : session.create(opts); };
          if (k === 'destroy') return (id: string) => { destroyed.push(id); return session.destroy(id); };
          return session[k];
        },
      });
    },
  });
  created = [];
}

const buttons = (name: string) => [...document.querySelectorAll<HTMLElement>('button')].filter((b) => b.textContent?.trim() === name);
const says = (text: string) => (document.body.textContent ?? '').includes(text);
const composer = () => document.querySelector<HTMLTextAreaElement>('textarea.input-bar-textarea')!;
const pill = (id: string) => document.querySelector(`[data-session-id="${id}"]`);
const RESUME = { claudeSessionId: 'cc-1', projectSlug: 'p', projectPath: '/home/destin/p' };

async function press(el: HTMLElement | undefined): Promise<void> {
  expect(el).toBeTruthy();
  await act(async () => { fireEvent.click(el!, { detail: 1 }); });
  await app.wait(500);
}

describe('a Claude Code chat that ends badly', () => {
  it('stays, says it ended, and Close removes it', async () => {
    await mount();
    await app.emit('sessionDestroyed', 'busy-1', 1, null, RESUME);
    expect(pill('busy-1')).not.toBeNull();
    expect(says('Session ended unexpectedly.')).toBe(true);
    expect(composer().disabled).toBe(true);
    expect(composer().placeholder).toBe('This session has ended.');
    expect(buttons('Resume')).toHaveLength(1);
    await press(buttons('Close')[0]);
    expect(pill('busy-1')).toBeNull();
    expect(says('Session ended unexpectedly.')).toBe(false);
    expect(destroyed).toEqual(['busy-1']); // main forgets it for Welcome back
  });

  it('a reopening that fails leaves the ended chat where it was', async () => {
    await mount();
    await app.emit('sessionDestroyed', 'busy-1', 1, null, RESUME);
    createFails = true;
    await press(buttons('Resume')[0]);
    expect(pill('busy-1')).not.toBeNull();
    expect(says('Session ended unexpectedly.')).toBe(true);
  });

  it('Resume reopens the same conversation in place of the ended chat', async () => {
    await mount();
    await app.emit('sessionDestroyed', 'busy-1', 137, null, RESUME);
    expect(created).toEqual([]); // never by itself: a crash loop would follow
    await press(buttons('Resume')[0]);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ resumeSessionId: 'cc-1', provider: 'claude' });
    expect(pill('busy-1')).toBeNull();
  });

  it('a chat that failed before it ever started shows the same, not the startup cover', async () => {
    await mount();
    await app.emit('sessionCreated', {
      id: 'late-1', name: 'late chat', cwd: '/home/destin/p', permissionMode: 'normal', skipPermissions: false,
      status: 'active', createdAt: 1, provider: 'claude', awaitingStart: true,
    });
    await app.emit('sessionDestroyed', 'late-1', 1);
    expect(says('Session ended unexpectedly.')).toBe(true);
    expect(says('Initializing session...')).toBe(false);
    expect(buttons('Resume')).toHaveLength(0); // nothing was ever saved to resume
    expect(buttons('Close').length).toBeGreaterThan(0);
  });

  it('a clean exit still removes the chat', async () => {
    await mount();
    await app.emit('sessionDestroyed', 'busy-1', 0);
    expect(pill('busy-1')).toBeNull();
    expect(says('Session ended unexpectedly.')).toBe(false);
  });
});

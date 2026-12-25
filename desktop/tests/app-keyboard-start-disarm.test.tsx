// @vitest-environment jsdom
// The REAL App: a chat started from the keyboard that leaves this window where it was must not stay waiting to take
// the keyboard — otherwise the next chat switch jumps into the message box, even while arrowing along the chat strip.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
const seam = vi.hoisted(() => ({ props: null as any }));
vi.mock('../src/renderer/components/SessionStrip', async (importOriginal) => {
  const real = await importOriginal<any>(); const Real = real.default;
  return { ...real, default: (props: any) => { seam.props = props; return <Real {...props} />; } };
});

import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { agySession, mountAgyApp } from './helpers/mount-agy-app';
import { formatAgyError } from '../src/shared/agy-errors';
import { AGY_NOTICE_TITLE } from '../src/shared/agy-notice';
import { resetAgyNotice } from '../src/renderer/state/agy-notice';
import { resetFloatingNotices } from '../src/renderer/state/floating-notices';

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
beforeEach(() => {
  resetAgyNotice(); seam.props = null;
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as any;
});
afterEach(() => { cleanup(); resetFloatingNotices(); resetAgyNotice(); delete (window as any).matchMedia; });

let asked = vi.fn();
async function mount(create: (args: any) => Promise<unknown>, more?: (claude: any) => void) {
  asked = vi.fn(create);
  await mountAgyApp({ sessions: [agySession({ id: 'one', name: 'One' }), agySession({ id: 'two', name: 'Two' })], beforeRender: () => {
    const c = window.claude as any;
    c.session = new Proxy(c.session, { get: (t, k) => (k === 'create' ? asked : Reflect.get(t, k)) });
    more?.(c);
  } });
  await waitFor(() => expect(seam.props?.sessions).toHaveLength(2));
  await act(async () => {});
}
const frames = () => act(async () => { for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(() => r(null))); });
/** Starts a chat by key, waits for the start to end, then moves to another chat by key. True if the message box took the keyboard. */
async function startThenSwitch(start: { provider: 'antigravity' | 'claude'; newWindow?: boolean }, during?: () => Promise<void>): Promise<boolean> {
  fireEvent.keyDown(window, { key: 'Enter' });
  await act(async () => { void seam.props.onCreateSession('/p', false, 'm1', start.provider, start.newWindow); });
  // A Claude Code start first asks whether Claude Code is installed, so the request itself goes out a moment later.
  await waitFor(() => expect(asked).toHaveBeenCalled());
  await during?.();
  await frames();
  (document.activeElement as HTMLElement | null)?.blur();
  const other = seam.props.sessions.find((s: any) => s.id !== seam.props.activeSessionId).id;
  fireEvent.keyDown(window, { key: 'ArrowRight' });
  await act(async () => { seam.props.onSelectSession(other); });
  await frames();
  return !!document.activeElement?.matches('textarea');
}

describe('a chat start from the keyboard that leaves this window on the same chat', () => {
  // The control for the three below: a start that does land here takes the keyboard.
  it('a start that opens its chat here moves the keyboard to the message box', async () => {
    await mount(async () => agySession({ id: 'new' }));
    fireEvent.keyDown(window, { key: 'Enter' });
    await act(async () => { void seam.props.onCreateSession('/p', false, 'm1', 'antigravity'); });
    await frames();
    expect(document.activeElement?.matches('textarea')).toBe(true);
  });

  it('stops waiting when the start fails', async () => {
    await mount(async () => { throw new Error('no room'); });
    expect(await startThenSwitch({ provider: 'claude' })).toBe(false);
  });

  it('stops waiting when the Antigravity notice is cancelled', async () => {
    await mount(async () => { throw new Error(formatAgyError('notice-required', 'not accepted', 'plugin')); });
    expect(await startThenSwitch({ provider: 'antigravity' }, async () => {
      fireEvent.click(within(await screen.findByRole('dialog', { name: AGY_NOTICE_TITLE })).getByRole('button', { name: 'Cancel' }));
      await act(async () => {});
    })).toBe(false);
  });

  it('stops waiting when the chat opens in a new window', async () => {
    // A Claude Code chat is not typeable until its first hook, so it is handed to the new window before this one could focus it.
    let destroyed: (id: string) => void = () => {};
    const openDetached = vi.fn();
    await mount(async () => agySession({ id: 'elsewhere', provider: 'claude' }), (c) => {
      c.detach = { ...c.detach, openDetached };
      c.on = new Proxy(c.on, { get: (t, k) => (k === 'sessionDestroyed' ? (cb: any) => { destroyed = (id) => cb(id, 0); return () => {}; } : Reflect.get(t, k)) });
    });
    await act(async () => { seam.props.onSelectSession('two'); });   // the chat this window falls back to once the new one leaves
    expect(await startThenSwitch({ provider: 'claude', newWindow: true }, async () => {
      expect(openDetached).toHaveBeenCalled();
      await act(async () => { destroyed('elsewhere'); });   // the window it moved to owns it now
    })).toBe(false);
  });

  it('stops waiting when a second press only finds the chat already waiting for Claude Code to install', async () => {
    await mount(async () => agySession({ id: 'never' }), (c) => {
      c.claudeCode = { ...c.claudeCode, status: async () => ({ state: 'not-installed' }), install: () => new Promise(() => {}) };
    });
    const press = async () => {
      fireEvent.keyDown(window, { key: 'Enter' });
      await act(async () => { void seam.props.onCreateSession('/p', false, 'm1', 'claude'); });
      await frames();
    };
    await press();
    await waitFor(() => expect(seam.props.sessions).toHaveLength(3));
    const waiting = seam.props.activeSessionId;
    await press();
    expect(seam.props.activeSessionId).toBe(waiting);
    expect(seam.props.sessions).toHaveLength(3);
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await act(async () => { seam.props.onSelectSession('one'); });
    await frames();
    expect(document.activeElement?.matches('textarea')).toBe(false);
    expect(asked).not.toHaveBeenCalled();
  });
});

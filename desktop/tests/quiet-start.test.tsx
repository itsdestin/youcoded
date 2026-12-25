// @vitest-environment jsdom
// A new Claude Code chat opens at once, with nothing over it, while its assistant starts behind it. The first Send waits
// for the assistant and then goes out once; nothing is typed into Claude Code before that.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent } from '@testing-library/react';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
vi.mock('../src/renderer/components/ChatView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'chat') };
});
vi.mock('../src/renderer/components/TerminalView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'terminal') };
});

import { mountBusyApp, FAKE_TIMERS, type BusyApp } from './helpers/busy-app';
import { resetHeldMessages } from '../src/renderer/state/past-chat-reader';
import { setUnreadableStartupDialog } from '../src/renderer/state/startup-dialog-store';
import { START_SLOW_MS } from '../src/renderer/hooks/useStartupNotice';

(Element.prototype as any).scrollIntoView ??= () => {};
beforeAll(async () => { await import('../src/renderer/App'); }, 120_000);

describe('a chat whose assistant is still starting (whole app)', () => {
  let app: BusyApp;
  let id = '';
  const box = () => document.querySelector<HTMLTextAreaElement>('#root textarea.input-bar-textarea')!;
  const text = () => document.getElementById('root')!.textContent ?? '';
  const bubbles = (words: string) => [...document.querySelectorAll('#root .chat-pane')].map((p) => (p.textContent ?? '').split(words).length - 1).reduce((a, b) => a + b, 0);
  const sendInput = vi.fn();
  const typed = () => sendInput.mock.calls.map((c: any[]) => c[1] as string);
  const started = () => app.emit('hookEvent', { type: 'SessionStart', sessionId: id, payload: {} });
  const send = async (words: string) => {
    await act(async () => { fireEvent.change(box(), { target: { value: words } }); });
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
    await app.wait(300);
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    window.history.replaceState(null, '', '?startWait=90000000');
    sendInput.mockClear();
    app = await mountBusyApp({
      sessions: 1,
      // No host queue: the terminal is the only way out, so every write is seen.
      // The whole namespace is replaced: one member cannot be written through the shim's proxy.
      beforeMount: (claude) => {
        const { session } = claude;
        claude.session = new Proxy({}, { get: (_t, k: string) => (k === 'queue' || k === 'control' ? undefined : k === 'sendInput' ? sendInput : session[k]) });
      },
    });
    let made: any;
    await act(async () => { made = window.claude.session.create({ name: 'fresh', cwd: '/tmp', provider: 'claude' } as any); });
    await app.wait(500);
    id = (await made).id;
    await app.wait(100);
  });
  afterEach(() => { resetHeldMessages(); setUnreadableStartupDialog(id, null); window.history.replaceState(null, '', '/'); vi.restoreAllMocks(); vi.useRealTimers(); });

  it('shows the chat, ready to type in, with no page over it', () => {
    expect(text()).not.toMatch(/Initializing/i);
    expect(text()).toContain('Start a conversation with');
    expect(box().disabled).toBe(false);
    expect(document.querySelector('[data-chat-starting]')).not.toBeNull();
  });

  it('keeps an early message on screen, types nothing yet, and sends it once when the assistant is up', async () => {
    await send('hello early');
    expect(bubbles('hello early')).toBe(1);
    expect(box().value).toBe('');
    expect(document.querySelector('#root .chat-pane [data-testid="thinking-indicator"]')).not.toBeNull();
    await app.wait(20_000); // past the lost-Enter recovery
    expect(typed()).toEqual([]);
    await started();
    await app.wait(500);
    expect(typed().filter((t) => t.includes('hello early'))).toHaveLength(1);
    expect(bubbles('hello early')).toBe(1);
    expect(document.querySelector('[data-chat-starting]')).toBeNull();
  });

  it('keeps a second early message in the box', async () => {
    await send('first one');
    await send('second one');
    expect(box().value).toBe('second one');
    expect(bubbles('second one')).toBe(0);
  });

  it('a start that fails gives the words back and leaves no bubble', async () => {
    await send('do not lose me');
    await app.emit('sessionDestroyed', id, 1);
    expect(bubbles('do not lose me')).toBe(0);
    expect(box().value).toBe('do not lose me');
    expect(typed()).toEqual([]);
  });

  it('says so in the strip when Claude Code asks something the app cannot show, and again after an early send', async () => {
    await act(async () => { setUnreadableStartupDialog(id, { heading: '2 new MCP servers found' }); });
    expect(text()).toContain('2 new MCP servers found');
    await send('waiting with a question up');
    expect(text()).toContain('Answer in terminal view');
    expect(typed()).toEqual([]);
    await started();
    expect(text()).not.toContain('Answer in terminal view');
  });

  it('mentions a slow start only after silence', async () => {
    expect(text()).not.toContain('Something may be wrong');
    await app.wait(START_SLOW_MS + 500);
    expect(text()).toContain('Check terminal view');
    await started();
    expect(text()).not.toContain('Check terminal view');
  });
});

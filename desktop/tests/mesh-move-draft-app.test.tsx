// @vitest-environment jsdom
// Two-computer runs 11-13, through the REAL App: the window that LOST a chat to a move. The engine's events on that device, in the order the run logs show:
//   1. session:destroyed [old, 0]          (the chat's own tab ends)
//   2. session:created   {new watch tab}   (the window selects every new tab)
//   3. session:handed-over [old, new]      (the engine names the new tab; its own event, so a phone gets it unambiguously)
// The person was looking at a DIFFERENT chat and had typed text in the old tab: they must stay where they are, and the text must be waiting in the new tab. Nothing is sent.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { act, fireEvent } from '@testing-library/react';
import { applyWatchState } from '../src/renderer/state/watch-state';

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

import { CHAT_MOVED_AWAY } from '../src/renderer/utils/notice-words';
import { mountBusyApp, fireBridge, FAKE_TIMERS, type BusyApp } from './helpers/busy-app';

(Element.prototype as any).scrollIntoView ??= () => {};
beforeAll(async () => { await import('../src/renderer/App'); }, 120_000);

describe('a chat taken to another device, seen by the window that lost it (whole app)', () => {
  let app: BusyApp;
  const composer = () => document.querySelector<HTMLTextAreaElement>('#root textarea.input-bar-textarea')!;
  const WATCH = { id: 'watch-1', name: 'Moved chat', cwd: '/home/destin/busy-app', permissionMode: 'normal', skipPermissions: false, status: 'active', createdAt: 1_753_800_000_000, provider: 'claude', model: 'claude-sonnet-4-6' };
  // The three engine events on the losing device, in the orders the logs allow: the old tab's own end can arrive before the new tab exists (a), or only after the engine already named the new one (b).
  const ORDERS = { a: ['end', 'create', 'name'], b: ['create', 'name', 'end'], c: ['create', 'name'] } as const;
  const events = async (order: keyof typeof ORDERS) => {
    const old = app.sessionIds[0];
    for (const step of ORDERS[order]) {
      await act(async () => {
        if (step === 'end') fireBridge('sessionDestroyed', old, 0);
        else if (step === 'create') fireBridge('sessionCreated', WATCH);
        else fireBridge('sessionHandedOver', old, WATCH.id);
      });
      if (step === 'create') await act(async () => { fireBridge('hookEvent', { type: 'SessionStart', sessionId: WATCH.id, payload: {} }); });
      await app.wait(100);
    }
    await app.wait(500);
  };
  beforeEach(async () => { vi.useFakeTimers({ toFake: [...FAKE_TIMERS] }); app = await mountBusyApp({ sessions: 2 }); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(['a', 'b', 'c'] as const)('on a DIFFERENT chat (event order %s): stays there, and the typed text waits in the new tab', async (order) => {
    const [x, y] = app.sessionIds;
    await app.switchTo(x); await app.type('DRAFT-L1'); await app.switchTo(y);
    await events(order);
    expect(app.visibleId()).toBe(y);                 // never switched away
    expect(composer().value).toBe('');               // the chat on screen is untouched
    await app.switchTo(WATCH.id);
    expect(composer().value).toBe('DRAFT-L1');       // the draft is in the moved chat's new tab
  });

  it.each(['a', 'b', 'c'] as const)('on the OLD tab itself (event order %s): the new tab comes to the front with the typed text', async (order) => {
    const [x] = app.sessionIds;
    await app.switchTo(x); await app.type('DRAFT-L2');
    await events(order);
    // (not visibleId(): the probe keeps the closed old tab's last 'visible' mark) the box on screen holds the text, and it is the new tab's: the chat's own box
    expect(composer().value).toBe('DRAFT-L2');
  });

  // The same, when the moved chat's own tab is kept as a "moved" pill (the gate): its end must still be noted as on screen, or the later hand-over cannot tell.
  it.each(['a', 'b'] as const)('on the OLD tab that is kept as a moved pill (event order %s): the new tab still comes to the front with the typed text', async (order) => {
    const [x] = app.sessionIds;
    await app.switchTo(x); await app.type('DRAFT-L3');
    await act(async () => { fireBridge('sessionMoved', { sessionId: x, device: 'Laptop' }); });
    await events(order);
    expect(composer().value).toBe('DRAFT-L3');
  });

  // Two-computer try F: the watch tab came long after the old tab's session had ended (the other device was slow to answer).
  const endForMove = async (old: string) => { await act(async () => { fireBridge('sessionDestroyed', old, 0, null, true, 'claude-code:moved-chat'); }); await app.wait(100); };
  const open = async (info: Record<string, unknown>) => {
    await act(async () => { fireBridge('sessionCreated', info); });
    await act(async () => { fireBridge('hookEvent', { type: 'SessionStart', sessionId: WATCH.id, payload: {} }); });
    await app.wait(100);
  };
  const handedOver = async (old: string) => { await act(async () => { fireBridge('sessionHandedOver', old, WATCH.id); }); await app.wait(500); };

  it('a late watch tab does not pull a person who has since gone to another chat', async () => {
    const [x, y] = app.sessionIds;
    await app.switchTo(x); await app.type('DRAFT-F1');
    await endForMove(x);                             // the old tab was on screen when its session ended ...
    await app.switchTo(y); await app.wait(20_000);   // ... and the person left it while the open was still waiting
    await open({ ...WATCH, replacesTab: x });
    await handedOver(x);
    expect(app.visibleId()).toBe(y);
    expect(composer().value).toBe('');
    await app.switchTo(WATCH.id);
    expect(composer().value).toBe('DRAFT-F1');
  });

  it('a chat the person opens themselves while its old tab waits: they stay on the tab they opened', async () => {
    const [x, y] = app.sessionIds;
    await app.switchTo(x); await app.type('DRAFT-F2');
    await endForMove(x); await app.switchTo(y); await app.wait(5000);
    await open(WATCH);                               // no replacesTab: it came from the list
    expect(app.visibleId()).toBe(WATCH.id);
    await handedOver(x);                             // the main process then says which old tab it replaces
    expect(app.visibleId()).toBe(WATCH.id);
    expect(composer().value).toBe('DRAFT-F2');       // the new tab is on screen with the chat's own words
  });

  // A native chat keeps one id everywhere, so the new watch tab has the OLD tab's id: the handed-over event names a tab as its own replacement.
  it.each([['on the chat itself', false], ['on a different chat', true]] as const)('a chat whose new tab has the same id as the old one, person %s: the tab, its typed text and the choice of chat all stay', async (_name, elsewhere) => {
    const [x, y] = app.sessionIds;
    await app.switchTo(x); await app.type('DRAFT-S1');
    if (elsewhere) await app.switchTo(y);
    await endForMove(x);
    await act(async () => { fireBridge('sessionCreated', { ...WATCH, id: x, replacesTab: x }); });
    await act(async () => { fireBridge('sessionHandedOver', x, x); });
    await app.wait(20_000);   // past the time an unnamed old tab starts saying it moved
    if (elsewhere) { expect(app.visibleId()).toBe(y); await app.switchTo(x); }
    expect(composer().value).toBe('DRAFT-S1');
    expect(document.body.textContent).not.toContain(CHAT_MOVED_AWAY);
    // (the tab is still listed: switching away and back shows the same words)
    await app.switchTo(y); await app.switchTo(x);
    expect(composer().value).toBe('DRAFT-S1');
  });

  it('"Open chat" answering with the old tab\'s own id clears the sentence and keeps the tab', async () => {
    const [x, y] = app.sessionIds;
    await app.switchTo(x); await app.type('DRAFT-S2');
    await endForMove(x); await app.wait(10_000);
    expect(document.body.textContent).toContain(CHAT_MOVED_AWAY);
    (window as any).claude.mesh = { ...(window as any).claude.mesh, openChat: async () => { fireBridge('sessionCreated', { ...WATCH, id: x }); return { ok: true, sessionId: x }; } };
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Open chat')!;
    await act(async () => { button.click(); });
    await app.wait(2000);
    expect(document.body.textContent).not.toContain(CHAT_MOVED_AWAY);
    await app.switchTo(y); await app.switchTo(x);
    expect(composer().value).toBe('DRAFT-S2');
  });

  // Words typed and not sent stay until sent, edited or removed: a tab closed from another device (or any close) keeps them for the chat's next tab.
  const closeAndReopen = async (info: Record<string, unknown>) => {
    const [x] = app.sessionIds;
    await act(async () => { fireBridge('sessionDestroyed', x, 0, null, false, 'conv-own'); }); await app.wait(100);
    await act(async () => { fireBridge('sessionCreated', { ...WATCH, id: 'again', ...info }); });
    await act(async () => { fireBridge('hookEvent', { type: 'SessionStart', sessionId: 'again', payload: {} }); });
    await app.wait(500);   // (the window selects every new tab)
  };
  it.each([['resumed by its own id', { resumeSessionId: 'conv-own' }], ['resumed under a second id (a chat that moved back)', { resumeSessionId: 'conv-second', draftChat: 'conv-own' }]] as const)('a chat that runs here, closed by another device, then %s: the unsent words are back', async (_name, info) => {
    await app.switchTo(app.sessionIds[0]); await app.type('DRAFT-C1');
    await closeAndReopen(info);
    expect(composer().value).toBe('DRAFT-C1');
  });
  it('words removed before the close stay removed', async () => {
    await app.switchTo(app.sessionIds[0]); await app.type('DRAFT-C2'); await app.type('');
    await closeAndReopen({ resumeSessionId: 'conv-own' });
    expect(composer().value).toBe('');
  });
});

// A watched chat starts running on this computer while "Close session" is asking about its tab: the tab is replaced by the chat's own, and a question about the old one has nothing left to close.
describe('"Close session" open over a watched tab that the chat then arrives to replace (whole app)', () => {
  let app: BusyApp;
  beforeEach(async () => { vi.useFakeTimers({ toFake: [...FAKE_TIMERS] }); app = await mountBusyApp({ sessions: 2 }); localStorage.removeItem('youcoded-close-prompt-disabled'); });
  afterEach(() => { vi.useRealTimers(); });
  const asking = () => [...document.querySelectorAll('[role="dialog"]')].some((d) => d.textContent?.includes('Close session'));

  it('goes with the old tab', async () => {
    const [x, y] = app.sessionIds;
    await app.switchTo(y); await app.switchTo(x);
    await act(async () => { applyWatchState({ sessionId: x, hostDevice: 'phone', version: 'ab12', state: 'live' }); });
    const trigger = document.querySelector('[data-session-strip] path[d="M19 9l-7 7-7-7"]')!.closest('button')!;
    await act(async () => { fireEvent.click(trigger); });
    const row = document.querySelector(`[data-session-id="${y}"]`)!;
    await act(async () => { fireEvent.click(row.querySelector<HTMLButtonElement>('button[aria-label^="Close"]')!); });
    await app.wait(500);
    expect(asking()).toBe(true);
    await act(async () => { applyWatchState({ sessionId: y, hostDevice: 'phone', version: 'cd34', state: 'live' }); });
    await act(async () => { fireBridge('sessionCreated', { id: 'here-1', name: 'Arrived', cwd: '/home/destin/busy-app', permissionMode: 'normal', skipPermissions: false, status: 'active', createdAt: 1_753_800_000_000, provider: 'claude', model: 'claude-sonnet-4-6' }); });
    await act(async () => { fireBridge('sessionDestroyed', y, 0, 'here-1'); });
    await app.wait(500);
    expect(asking()).toBe(false);
  });
});

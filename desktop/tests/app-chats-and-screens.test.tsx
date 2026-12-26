// @vitest-environment jsdom
// The real App with several chats over the workbench's fake backend (tests/helpers/busy-app.tsx): every
// per-chat value follows its own chat, commands give one result wherever started, and screens take Escape
// one at a time. Values are compared between chats and across time, never with fixed wording.
import { noteExitChoice } from '../src/renderer/state/declined-exit';
import { getVisibleScreenText } from '../src/renderer/hooks/terminal-registry';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent } from '@testing-library/react';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
// Counts how often the game pane is built from scratch (kept-pane.test.tsx covers the hook; this covers App using it).
vi.mock('../src/renderer/components/game/GamePanel', async () => {
  const { useEffect } = await import('react');
  return { default: function GameProbe() {
    useEffect(() => { (window as any).__gameMounts += 1; }, []);
    return <div data-game-probe />;
  } };
});
// The harness learns which chat is on screen from this probe.
vi.mock('../src/renderer/components/ChatView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'chat') };
});

import { mountBusyApp, FAKE_TIMERS, type BusyApp } from './helpers/busy-app';
import { setConnectionMode } from '../src/renderer/platform';
import { REMOTE_REFRESH_EVENT, REMOTE_RECONNECTED_EVENT } from '../src/renderer/remote-events';
import { flushRecoveryDrafts, writeRecoveryDraft } from '../src/renderer/state/draft-recovery';
import { resetFloatingNotices } from '../src/renderer/state/floating-notices';
import { ReplyAttention } from '../src/main/reply-attention';

// The screens App loads on demand are warmed too: a first open would otherwise wait on real file reads the fake clock cannot advance.
beforeAll(async () => {
  await import('../src/renderer/App');
  await Promise.all([
    import('../src/renderer/components/SettingsPanel'), import('../src/renderer/components/ResumeBrowser'),
    import('../src/renderer/components/marketplace/MarketplaceScreen'), import('../src/renderer/components/library/LibraryScreen'),
    import('../src/renderer/components/game/GamePanel'),
  ]);
}, 120_000);

let app: BusyApp;
/** What the app asked the computer to do, in order: [channel, ...arguments]. */
let asked: unknown[][];
/** The computer's window-ownership pushes (a chat torn off, moved in, moved out). */
let windows: { acquired?: (p: any) => void; lost?: (p: any) => void };

/** Mounts three chats: busy-1 (Claude Code), a native one, another Claude Code one. */
async function mount(sessions = 3, before?: (claude: any) => void): Promise<BusyApp> {
  asked = [];
  windows = {};
  app = await mountBusyApp({
    sessions,
    beforeMount: (claude) => {
      // Whole namespaces are replaced: a single member cannot be written through the shim's proxy.
      const note = (channel: string, real: (...a: any[]) => any) => (...a: any[]) => { asked.push([channel, ...a]); return real(...a); };
      const { session, native, detach } = claude;
      const spy = (ns: any, name: string, keys: string[]) => new Proxy({}, {
        get: (_t, k: string) => (keys.includes(k) ? note(`${name}.${k}`, (...a: any[]) => ns[k](...a)) : ns[k]),
      });
      claude.attention = spy(claude.attention, 'attention', ['presence']);
      claude.session = spy(session, 'session', ['sendInput', 'noteSelected']);
      claude.native = spy(native, 'native', ['setPermissionMode', 'interrupt', 'send']);
      claude.detach = new Proxy({}, {
        get: (_t, k: string) => {
          if (k === 'onOwnershipAcquired') return (cb: (p: any) => void) => { windows.acquired = cb; return () => {}; };
          if (k === 'onOwnershipLost') return (cb: (p: any) => void) => { windows.lost = cb; return () => {}; };
          return detach[k];
        },
      });
      before?.(claude);
    },
  });
  return app;
}

beforeEach(() => { vi.useFakeTimers({ toFake: [...FAKE_TIMERS] }); });
afterEach(() => {
  try { expect(app?.crashes() ?? []).toEqual([]); }
  finally {
    cleanup();
    setConnectionMode('local');
    resetFloatingNotices(); // module-level: a notice left waiting would sit in front of the next test's
    vi.useRealTimers();
  }
});

// ── what a person sees ──────────────────────────────────────────────────────
const $ = <T extends Element = HTMLElement>(css: string) => document.querySelector<T & HTMLElement>(css);
const $$ = (css: string) => [...document.querySelectorAll<HTMLElement>(css)];
const button = (name: string | RegExp, within: ParentNode = document): HTMLElement | undefined =>
  [...within.querySelectorAll<HTMLElement>('button, [role="button"]')].find((b) => {
    const label = b.getAttribute('aria-label') ?? b.textContent?.trim() ?? '';
    return typeof name === 'string' ? label === name : name.test(label);
  });
const composer = () => $<HTMLTextAreaElement>('textarea.input-bar-textarea')!;
const chip = () => $('[data-model-chip]')?.textContent ?? '';
/** The status bar's permission button sits right before the tags one. */
const modeButton = (): HTMLElement => {
  const all = $$('button');
  return all[all.indexOf($('[data-guide-anchor="tags-notes"] button')!) - 1];
};
const mode = () => modeButton()?.textContent ?? '';
const view = () => document.documentElement.dataset.viewMode;
const dialogs = () => $$('[role="dialog"]');

async function click(el: Element | null | undefined, what = 'element'): Promise<void> {
  if (!el) throw new Error(`nothing to click: ${what}`);
  await act(async () => { fireEvent.pointerDown(el); fireEvent.pointerUp(el); fireEvent.click(el, { detail: 1 }); });
  await app.wait(400);
}
async function key(init: KeyboardEventInit, target: Element | Window = window): Promise<void> {
  await act(async () => { fireEvent.keyDown(target, init); });
  await app.wait(400);
}
const escape = () => key({ key: 'Escape' }, document.body);

/** The chat on screen, as the app tells the computer (true in chat and terminal view alike). */
const active = () => asked.filter((c) => c[0] === 'session.noteSelected').at(-1)?.[1] as string;
/** A chat's row in the open All sessions list (its pill in the header carries the same id). */
const row = (id: string) => $$(`[data-session-id="${id}"]`).find((r) => r.querySelector('[role="button"]'))!;
async function go(id: string): Promise<void> {
  await openStrip();
  await click(row(id)?.querySelector('[role="button"]'), `row ${id}`);
  expect(active()).toBe(id);
}

const openStrip = () => click($('[data-session-strip] path[d="M19 9l-7 7-7-7"]')?.closest('button'), 'All sessions');
/** The open chats as the All sessions list shows them: id → the whole row's words. */
async function stripRows(): Promise<Record<string, string>> {
  await openStrip();
  const rows = Object.fromEntries($$('[data-session-id]')
    .filter((r) => r.querySelector('[role="button"]'))
    .map((r) => [r.dataset.sessionId!, r.textContent ?? '']));
  await openStrip();
  return rows;
}
const openIds = async () => Object.keys(await stripRows());

/** Closes a chat from the list, answering the close prompt. */
async function close(id: string): Promise<void> {
  await openStrip();
  await click(button('Close session', row(id)), `close ${id}`);
  await click(button('Close session', dialogs().at(-1)), 'confirm close');
}

/** The computer announces a chat: started on a phone, in the buddy, or anywhere else. */
const announce = (id: string, over: Record<string, unknown> = {}) => app.emit('sessionCreated', {
  id, name: `chat ${id}`, cwd: '/home/destin/elsewhere', permissionMode: 'normal', skipPermissions: false,
  status: 'active', createdAt: 1, provider: 'claude', model: 'claude-sonnet-4-6', ...over,
});

/** Puts one past conversation on the computer, so Resume has something to list. */
const savedConversation = (name: string) => (window as any).__workbenchStore.setState((s: any) => ({
  ...s, past: [{ sessionId: 'saved-1', name, projectSlug: 'p', projectPath: '/home/destin/p', lastModified: 1, size: 1 }],
}));

/** Everything about the chat on screen that must be its own. */
const values = () => ({ chip: chip(), mode: mode(), view: view(), draft: composer()?.value ?? '' });

/** Gives each of the three chats a different permission mode, view and draft. */
async function makeThemDiffer(): Promise<Record<string, ReturnType<typeof values>>> {
  const [a, b, c] = app.sessionIds;
  const out: Record<string, ReturnType<typeof values>> = {};
  await key({ key: 'Tab', shiftKey: true });           // A: next Claude Code mode
  await key({ key: ' ', shiftKey: true });             // A: next model
  await app.type('draft for A');
  out[a] = values();
  await go(b);
  const wasB = mode();
  await click(modeButton(), 'native mode');            // B: next native mode
  expect(mode()).not.toBe(wasB);
  await app.type('draft for B');
  out[b] = values();
  await go(c);
  await key({ key: 'Tab', shiftKey: true });
  await key({ key: 'Tab', shiftKey: true });           // C: two modes on
  await app.type('draft for C');
  await key({ key: '`', ctrlKey: true });              // C: terminal view
  out[c] = { ...values(), draft: 'draft for C' };
  await go(a);
  return out;
}

async function expectEachKeeps(want: Record<string, ReturnType<typeof values>>, ids: string[]): Promise<void> {
  for (const id of ids) {
    await go(id);
    const got = values();
    // A terminal view has no message box to read; its draft is checked back in chat view.
    if (want[id].view === 'terminal') {
      expect({ ...got, draft: '' }).toEqual({ ...want[id], draft: '' });
      await key({ key: '`', ctrlKey: true });
      expect(composer().value).toBe(want[id].draft);
      await key({ key: '`', ctrlKey: true });
    } else expect(got).toEqual(want[id]);
  }
}

// ── the scenarios ───────────────────────────────────────────────────────────
describe('App: the game being played', () => {
  it('is not rebuilt by switching chats or going to the terminal view', async () => {
    (window as any).__gameMounts = 0;
    await mount();
    const [, b, c] = app.sessionIds;
    await click($('.header-controls-right rect[rx="2.5"]')?.closest('button'), 'Games');
    const shown = () => $$('[data-game-probe]').length;
    expect(shown()).toBe(1);
    await go(b);
    expect(shown()).toBe(1);
    await key({ key: '`', ctrlKey: true });
    expect(shown()).toBe(1);
    await go(c);
    expect(shown()).toBe(1);
    expect((window as any).__gameMounts).toBe(1);
  });
});

describe('App: each chat keeps its own values', () => {
  it('model, permission mode, view and draft follow their chat through switching and another chat closing', async () => {
    await mount();
    const [a, b, c] = app.sessionIds;
    const want = await makeThemDiffer();
    expect(new Set([want[a].mode, want[b].mode, want[c].mode]).size).toBe(3);
    expect(want[a].chip).not.toBe(want[c].chip);
    await expectEachKeeps(want, [a, b, c]);

    // Closing a chat that is NOT on screen leaves the one on screen alone.
    await go(a);
    await close(b);
    expect(active()).toBe(a);
    expect(await openIds()).toEqual([a, c]);
    await expectEachKeeps(want, [c, a]);

    // Closing the one on screen lands on the last remaining chat, with that chat's values.
    await close(a);
    expect(active()).toBe(c);
    expect(values()).toEqual(want[c]);
  });

  it('a new chat from the list takes the screen; renaming and resuming act on the right chat', async () => {
    await mount();
    const [a, b] = app.sessionIds;
    await app.type('draft for A');

    await openStrip();
    await click(button('+New session'), 'New session');
    await click(button('Create session'), 'Create session');
    const made = active();
    expect(app.sessionIds).not.toContain(made);
    expect(composer().value).toBe('');

    // Rename from the list renames that row only, and keeps the chat on screen.
    await openStrip();
    await click(button(/^Rename/, row(b)), 'rename');
    const box = $<HTMLInputElement>('#session-name')!;
    await act(async () => { fireEvent.change(box, { target: { value: 'Renamed by hand' } }); });
    await act(async () => { fireEvent.submit(box.closest('form')!); });
    await app.wait(500);
    await app.emit('sessionRenamed', b, 'Renamed by hand');
    const rows = await stripRows();
    expect(rows[b]).toContain('Renamed by hand');
    expect(rows[a]).not.toContain('Renamed by hand');
    expect(active()).toBe(made);

    // Resuming a saved conversation opens it in front; choosing it again reuses that tab.
    savedConversation('saved talk');
    const resume = async () => {
      await act(async () => {
        window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: { claudeSessionId: 'saved-1', projectSlug: 'p', projectPath: '/home/destin/p' } }));
      });
      await app.wait(1000);
    };
    await resume();
    const resumed = active();
    expect([a, b, made]).not.toContain(resumed);
    const count = (await openIds()).length;
    await go(a);
    expect(composer().value).toBe('draft for A');
    await resume();
    expect(active()).toBe(resumed);
    expect((await openIds()).length).toBe(count);
  });

  it('a resume that fails says why', async () => {
    let fail = false;
    await mount(2, (claude) => {
      const session = claude.session;
      claude.session = new Proxy({}, {
        get: (_t, k: string) => (k === 'create' ? (...a: any[]) => (fail ? Promise.reject(new Error('This conversation could not be resumed — its saved data is missing.')) : session.create(...a)) : session[k]),
      });
    });
    savedConversation('saved talk');
    fail = true;
    await act(async () => {
      window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: { claudeSessionId: 'saved-1', projectSlug: 'p', projectPath: '/home/destin/p' } }));
    });
    await app.wait(1000);
    expect(document.body.textContent).toContain("Couldn't resume this conversation");
    expect(document.body.textContent).toContain('saved data is missing'); // the computer's own reason
  });

  it('a resumed chat whose messages cannot be read says so instead of looking new, and Try again reads them', async () => {
    let fail = false;
    let opens = 0;
    await mount(2, (claude) => {
      const session = claude.session;
      claude.session = new Proxy({}, {
        get: (_t, k: string) => (k === 'open' ? (...a: any[]) => { if (!fail) return session.open(...a); opens++; return Promise.reject(new Error('read failed')); } : session[k]),
      });
    });
    savedConversation('saved talk');
    fail = true;
    await act(async () => {
      window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: { claudeSessionId: 'saved-1', projectSlug: 'p', projectPath: '/home/destin/p' } }));
    });
    await app.wait(5000); // past the two automatic tries
    expect(document.body.textContent).toContain("Couldn't load this conversation's");
    const asks = opens;
    await click(button('Try again'), 'Try again');
    expect(opens).toBe(asks + 1);
  });

  it('with no chat left, the welcome screen starts one and it takes the screen', async () => {
    await mount(2);
    for (const id of [...app.sessionIds].reverse()) await close(id);
    expect(composer()).toBeNull();
    // With nothing to resume the welcome screen opens its new-chat form by itself.
    await click(button('Start session'), 'welcome Start session');
    await app.wait(1000);
    expect(composer()).not.toBeNull();
    expect((await openIds())).toEqual([active()]);
    expect(app.sessionIds).not.toContain(active());
  });

  it('a new chat that reuses a closed chat\'s id starts clean', async () => {
    await mount();
    const [a, b, c] = app.sessionIds;
    const want = await makeThemDiffer();
    await go(b);
    const reply = await app.beginReply(b);
    await reply.words(1);
    await close(c);   // the terminal-view one, two permission modes on
    await close(b);   // the native one, with a reply under way
    await announce(c);
    expect(active()).toBe(c);
    expect(view()).toBe('chat');
    expect(mode()).not.toBe(want[c].mode);
    // The computer starts the new chat on its own default mode; the app must ask, not remember.
    void window.claude.native.setPermissionMode(b, 'ask'); // not awaited: its delay is on the fake clock
    await app.wait(500);
    await announce(b, { provider: 'native', model: 'x' });
    expect(active()).toBe(b);
    expect(mode()).not.toBe(want[b].mode);
    expect(document.body.textContent).not.toContain('word word'); // the old reply
    await go(a);
    expect(values()).toEqual(want[a]);
    // NOT held here: the unsent draft. A closed chat's draft comes back with a reused id.
  });
});

describe('App: a model switch', () => {
  it('shows on the status bar and in the list alike, and both go back when Claude reports the old model', async () => {
    await mount();
    const [a] = app.sessionIds;
    // What the row says after the folder: the engine and model, without the status dot's word.
    const listed = async () => (await stripRows())[a].split('busy-app')[1];
    const before = { chip: chip(), row: await listed() };
    await key({ key: ' ', shiftKey: true });
    const switched = { chip: chip(), row: await listed() };
    expect(switched.chip).not.toBe(before.chip);
    expect(switched.row).not.toBe(before.row);

    // The next turn says Claude is still on Sonnet.
    const event = (e: Record<string, unknown>) => app.emit('transcriptEvent', { sessionId: a, timestamp: Date.now(), ...e });
    await event({ type: 'user-message', uuid: 'u-m', data: { text: 'hi' } });
    await event({ type: 'assistant-text', uuid: 't-m', data: { text: 'yes', model: 'claude-sonnet-4-6' } });
    await event({ type: 'turn-complete', uuid: 'tc-m', data: {} });
    await app.wait(1000);
    expect(chip()).toBe(before.chip);
    expect(await listed()).toBe(before.row);
  });

  const LEAVES: Array<[string, (id: string) => Promise<unknown>]> = [
    ['moves to another window', (id) => act(async () => { windows.lost!({ sessionId: id }); })],
    ['ends', (id) => app.emit('sessionDestroyed', id, 0)],
  ];
  it.each(LEAVES)('stops being checked when the chat %s', async (_how, leave) => {
    const preference = vi.fn(async () => {});
    await mount(3, (claude) => {
      const model = claude.model;
      claude.model = new Proxy({}, { get: (_t, k: string) => (k === 'setPreference' ? preference : model[k]) });
    });
    const [a, , c] = app.sessionIds;
    const turn = async (id: string, uuid: string) => {
      const event = (e: Record<string, unknown>) => app.emit('transcriptEvent', { sessionId: id, timestamp: Date.now(), ...e });
      await event({ type: 'user-message', uuid: `u-${uuid}`, data: { text: 'hi' } });
      await event({ type: 'assistant-text', uuid: `t-${uuid}`, data: { text: 'yes', model: 'claude-sonnet-4-6' } });
      await event({ type: 'turn-complete', uuid: `tc-${uuid}`, data: {} });
      await app.wait(1000);
    };
    // c's model is known before a's is switched, so only a check of the switch could write a preference for c.
    await app.switchTo(c);
    await turn(c, 'w1');
    await app.switchTo(a);
    await key({ key: ' ', shiftKey: true });
    await leave(a);
    await app.wait(1000);
    expect(Object.keys(await stripRows())).not.toContain(a); // c, last in the list, takes the screen
    preference.mockClear();

    await turn(c, 'w2');
    expect(preference.mock.calls).toEqual([]);
  });
});
/** The computer's side of "has this reply been seen": the real rules (main/reply-attention.ts), fed with what the app reports.
 *  `tell` pushes its answer to the app, as the computer's per-session summary does. */
async function unreadKeeper(ids: string[]) {
  const computer = new ReplyAttention({
    conversationOf: (id) => id, sessionIds: () => ids, screenShowing: () => true, buddySession: () => null,
    reevaluate: () => {}, chime: () => {}, load: async () => ({}), save: () => {},
  });
  await computer.start();
  let heard = 0;
  const hear = () => {
    const reports = asked.filter((c) => c[0] === 'attention.presence');
    for (const r of reports.slice(heard)) computer.report('desktop', 1, r[1] as Parameters<ReplyAttention['report']>[2]);
    heard = reports.length;
  };
  const tell = async () => {
    hear();
    await app.emit('sessionSummary', { summaries: Object.fromEntries(ids.map((id) => [id, {
      working: false, awaitingCount: 0, attention: 'ok', hasHistory: true, queuedCount: 0, started: true, ready: !!computer.unseenOf(id),
    }])) });
  };
  const finishes = async (id: string) => {
    hear();
    const done = { working: false, held: false, settling: false, readable: true };
    computer.settle(id, { ...done, working: true, readable: false });
    computer.settle(id, done);
    await tell();
  };
  return { tell, finishes };
}

describe('App: what a chat you are not looking at is doing', () => {
  it('its row in the list alone says so, until you have looked, and every row keeps its own folder', async () => {
    await mount();
    const [a, b, c] = app.sessionIds;
    await announce('elsewhere-1');
    const computer = await unreadKeeper([a, b, c, 'elsewhere-1']);
    await go(a);
    await computer.tell();
    const quiet = await stripRows();
    expect(quiet['elsewhere-1']).toContain('elsewhere');
    expect(quiet[a]).toContain('busy-app');

    // A finished reply in B, and a question waiting in C.
    const reply = await app.beginReply(b);
    await reply.words(2);
    await reply.end();
    await computer.finishes(b);
    app.permissionRequest(c, 'ask-1', 'Bash', { command: 'ls' });
    await app.wait(1000);
    const busy = await stripRows();
    expect(busy[b]).not.toBe(quiet[b]);
    expect(busy[c]).not.toBe(quiet[c]);
    expect(busy[c]).not.toBe(busy[b].replace('session 2', 'session 3'));
    expect(busy[a]).toBe(quiet[a]);
    expect(busy['elsewhere-1']).toBe(quiet['elsewhere-1']);

    // Looking at B reads it; C still waits for an answer.
    await go(b);
    await computer.tell();
    await go(a);
    await computer.tell();
    const after = await stripRows();
    expect(after[b]).toBe(quiet[b]);
    expect(after[c]).toBe(busy[c]);
  });
});

describe('App: chats that arrive from outside, leave, or end', () => {
  it('a chat made elsewhere, moved between windows, taken over or crashed leaves the others as they were', async () => {
    await mount();
    const [a, b, c] = app.sessionIds;
    const want = await makeThemDiffer();

    // Made on a phone or in the buddy: it takes the screen with its own values.
    await announce('phone-1');
    expect(active()).toBe('phone-1');
    expect(composer().value).toBe('');
    // Announced again (a replay after reconnecting): nothing moves.
    await go(a);
    await announce('phone-1');
    expect(active()).toBe(a);
    expect((await openIds())).toEqual([a, b, c, 'phone-1']);

    // Moved into this window by dragging it here.
    await act(async () => {
      windows.acquired!({ sessionId: 'moved-in', freshWindow: true, sessionInfo: { id: 'moved-in', name: 'torn off', cwd: '/w', provider: 'claude', permissionMode: 'plan', model: 'claude-opus-4-6' } });
    });
    await app.wait(500);
    expect(active()).toBe('moved-in');
    expect(mode()).not.toBe(want[a].mode);
    // Moved out to another window: gone from here, the rest untouched.
    await act(async () => { windows.lost!({ sessionId: 'moved-in' }); });
    await app.wait(500);
    expect(await openIds()).toEqual([a, b, c, 'phone-1']);
    expect(active()).toBe('phone-1');

    // Taken over by another device: the tab stays, and says so instead of accepting messages.
    await go(a);
    await app.emit('sessionMoved', { sessionId: b, device: 'Kitchen laptop' });
    await app.emit('sessionDestroyed', b, 0);
    expect(active()).toBe(a);
    expect(await openIds()).toContain(b);
    await go(b);
    expect(document.body.textContent).toContain('Kitchen laptop');
    await go(a);
    expect(values()).toEqual(want[a]);

    // The one on screen crashes: it stays, says so, and takes no more messages.
    await app.emit('sessionDestroyed', a, 1);
    expect(await openIds()).toContain(a);
    expect(active()).toBe(a);
    expect(document.body.textContent).toContain('Session ended unexpectedly.');
    expect(composer().disabled).toBe(true);
    // It has messages, so they stay readable and the way back is on the notice, not on a cover over them.
    expect(button('Resume')!.closest('.assistant-bubble')).not.toBeNull();
    // Closing it asks nothing.
    await openStrip();
    await click(button('Close session', row(a)), 'close ended');
    expect(dialogs()).toEqual([]);
    expect(await openIds()).not.toContain(a);
    await go(c);
    expect({ ...values(), draft: '' }).toEqual({ ...want[c], draft: '' });
  });

  // Only a new window opens the chat it is handed. Dropped into an open one, the words must not wait on the chat's
  // record for someone to open it: a second move reads the message box and saved draft, never the record.
  it('a chat dropped into an open window keeps its unsent message before anyone opens it', async () => {
    await mount();
    const [a] = app.sessionIds;
    const ask = () => (window as any).__youcodedMovingDraft('moved-in') as { text: string; attachments: string[] };
    const info = { id: 'moved-in', name: 'dragged over', cwd: '/w', provider: 'claude', permissionMode: 'normal', model: 'claude-opus-4-6' };
    const arrive = async (text: string) => {
      await act(async () => {
        windows.acquired!({ sessionId: 'moved-in', freshWindow: false, sessionInfo: { ...info, initialInput: text, initialAttachments: ['/w/photo.png'] } });
      });
      await app.wait(500);
    };
    await arrive('half typed');
    expect(active()).toBe(a);
    expect(composer().value).toBe('');
    expect(ask()).toEqual({ text: 'half typed', attachments: ['/w/photo.png'] });

    // Moved on again, still unopened, then back.
    await act(async () => { windows.lost!({ sessionId: 'moved-in', draftMoved: true }); });
    await app.wait(500);
    expect(ask()).toEqual({ text: '', attachments: [] });
    await arrive('half typed');
    await go('moved-in');
    expect(composer().value).toBe('half typed');
    expect(ask()).toEqual({ text: 'half typed', attachments: ['/w/photo.png'] });
    // Deleted here: the words it arrived with do not come back.
    await app.type('');
    await go(a);
    await go('moved-in');
    expect(composer().value).toBe('');
  });

  // A page's chat never takes the screen, so it can be the only chat open; its cards are answered against its terminal.
  it('a page\'s chat with no other chat open still has its terminal', async () => {
    await mount(1);
    await app.emit('sessionDestroyed', 'busy-1', 0);
    await app.emit('sessionCreated', { id: 'page-1', name: 'New Session', cwd: '/tmp/p', provider: 'claude', permissionMode: 'normal', skipPermissions: false, status: 'active', createdAt: 1, pageId: 'personal:songs' });
    expect(document.body.textContent).toContain('No active session');
    expect(getVisibleScreenText('page-1')).not.toBeNull();
    expect(app.crashes()).toEqual([]);
  });

  it('a chat whose person chose "No, exit" just closes: no crash notice', async () => {
    await mount(2);
    const [a, b] = app.sessionIds;
    await go(a);
    noteExitChoice(a, 'No, exit');
    await app.emit('sessionDestroyed', a, 1);
    expect(await openIds()).toEqual([b]);
    expect(document.body.textContent).not.toContain('Session ended unexpectedly.');
  });

  it('a transcript line still waiting for its frame cannot undo the ended state', async () => {
    // Every listener for the two events, so both can be fired inside one frame (app.emit waits between calls).
    const heard: Record<string, Array<(...a: any[]) => void>> = { transcriptEvent: [], sessionDestroyed: [] };
    await mount(1, (claude) => {
      const real = claude.on;
      const on = new Proxy({}, {
        get: (_t, k: string) => (heard[k] ? (cb: (...a: any[]) => void) => { heard[k].push(cb); return real[k](cb); } : real[k]),
      });
      // The harness answers `on` itself, so the bridge is wrapped once more rather than written to.
      (window as any).claude = new Proxy(claude, { get: (t, k) => (k === 'on' ? on : t[k]) });
    });
    const [a] = app.sessionIds;
    // Already has a message, so the ended state is the notice under the messages, not the cover.
    await app.emit('transcriptEvent', { type: 'user-message', sessionId: a, uuid: 'first', timestamp: Date.now(), data: { text: 'hello' } });
    await act(async () => {
      for (const cb of heard.transcriptEvent) cb({ type: 'assistant-text', sessionId: a, uuid: 'last', timestamp: Date.now(), data: { text: 'last words' } });
      for (const cb of heard.sessionDestroyed) cb(a, 1);
    });
    await app.wait(1000);
    expect(document.body.textContent).toContain('last words');
    expect(document.body.textContent).toContain('Session ended unexpectedly.');
  });

  it('a crashed chat offers to resume its conversation, or to try again when it never had one', async () => {
    const created: any[] = [];
    await mount(3, (claude) => {
      const { session } = claude;
      claude.session = new Proxy({}, {
        get: (_t, k: string) => (k === 'create' ? (o: any) => { created.push(o); return session.create(o); } : session[k]),
      });
    });
    const [a, , c] = app.sessionIds;

    // Never talked in: nothing to resume, so the same start runs again.
    await app.emit('sessionDestroyed', c, 1);
    await go(c);
    expect(button('Resume')).toBeUndefined();
    created.length = 0;
    await click(button('Try again'), 'try again');
    expect(created).toHaveLength(1);
    expect(created[0].resumeSessionId).toBeUndefined();
    expect(await openIds()).not.toContain(c);

    // Talked in: Resume reopens that conversation.
    await go(a);
    const reply = await app.beginReply(a);
    await reply.words(1);
    await app.emit('sessionDestroyed', a, 1, undefined, { claudeSessionId: 'conv-a', projectSlug: 'p', projectPath: '/home/destin/p' });
    created.length = 0;
    await click(button('Resume'), 'resume');
    expect(created.map((o) => o.resumeSessionId)).toEqual(['conv-a']);
    expect(await openIds()).not.toContain(a);
  });

  it('a new chat that fails to start beside open ones says so, and Try again runs the same start', async () => {
    const tries: any[] = [];
    let failNext = false;
    await mount(3, (claude) => {
      const { session } = claude;
      claude.session = new Proxy({}, {
        get: (_t, k: string) => (k === 'create'
          ? (o: any) => {
            tries.push(o);
            if (!failNext) return session.create(o);
            failNext = false;
            return Promise.reject(new Error('the folder is gone'));
          }
          : session[k]),
      });
    });
    tries.length = 0;
    failNext = true;
    await openStrip();
    await click(button('+New session'), 'New session');
    await click(button('Create session'), 'Create session');
    expect(document.body.textContent).toContain('start the session: the');
    expect(document.body.textContent).toContain('the folder is gone'); // the computer's own reason
    await click(button('Try again'), 'try again');
    expect(tries).toHaveLength(2);
    expect(tries[1]).toEqual(tries[0]);
    expect(document.body.textContent).not.toContain("Couldn't start the session");
  });

  it('a shell tab that ends with an error code just closes', async () => {
    await mount();
    await announce('shell-1', { provider: 'shell', shellName: 'fish' });
    await app.emit('sessionDestroyed', 'shell-1', 1);
    expect(await openIds()).not.toContain('shell-1');
  });

  it('a crashed chat stays even when the computer later answers that it is gone', async () => {
    let gone = '';
    await mount(2, (claude) => {
      const session = claude.session;
      claude.session = new Proxy({}, {
        get: (_t, k: string) => (k === 'open' ? (req: any) => (req.sessionId === 'born-dead'
          ? (gone ? Promise.resolve({ ok: false, gone: true, error: 'not open' }) : Promise.reject(new Error('not yet')))
          : session.open(req)) : session[k]),
      });
    });
    await announce('born-dead', { awaitingStart: true });
    await app.emit('sessionDestroyed', 'born-dead', 1);
    gone = 'born-dead';
    await announce('phone-1'); // the list changes, so histories are asked for again
    await go('born-dead');
    expect(document.body.textContent).toContain('Session ended unexpectedly.');
  });
});

describe('App: reload and reconnect', () => {
  it('a reloaded window gets the same chats, the one it was on, and each chat\'s values back', async () => {
    await mount();
    const [a, b, c] = app.sessionIds;
    const want = await makeThemDiffer();
    // The computer keeps each chat's mode and model; the fake backend is told what the app set.
    const store = (window as any).__workbenchStore;
    store.setState((s: any) => ({ ...s, sessions: s.sessions.map((x: any) => (
      x.id === a ? { ...x, permissionMode: 'auto-accept', model: 'claude-opus-4-6' } : x.id === c ? { ...x, permissionMode: 'plan' } : x)) }));
    await go(b);
    const before = await stripRows();
    await app.reload();
    expect(active()).toBe(b);
    expect(Object.keys(await stripRows())).toEqual(Object.keys(before));
    expect(values()).toEqual({ ...want[b], view: 'chat' });
    await go(a);
    expect(composer().value).toBe('draft for A');
    expect(mode()).toBe(want[a].mode);
    await go(c);
    expect(mode()).toBe(want[c].mode);
    expect(composer().value).toBe('draft for C');
    expect(composer().disabled).toBe(false); // no "starting up" cover over a chat that was running
  });

  it('switching to another computer replaces every chat with that computer\'s', async () => {
    await mount();
    const c = app.sessionIds[2]; // the one showing its terminal here
    await makeThemDiffer();
    await go(c);
    const store = (window as any).__workbenchStore;
    store.setState((s: any) => ({ ...s, sessions: [{ id: c, name: 'their chat', cwd: '/there', provider: 'claude', permissionMode: 'normal', model: 'claude-haiku-4-5' }] }));
    await act(async () => { setConnectionMode('remote'); });
    await app.wait(1500);
    expect(await openIds()).toEqual([c]);
    expect(active()).toBe(c);
    expect(view()).toBe('chat');
    expect(chip()).toContain('Haiku');
  });
});

describe('App: a command does the same thing wherever it is started', () => {
  const typed = async (command: string) => {
    await app.type(command);
    await key({ key: 'Enter' }, composer());
  };
  const picked = async (command: string) => {
    await app.type('/');
    await app.type(command);
    await app.wait(500);
    const card = $$('button').find((el) => el.textContent?.startsWith(command));
    await click(card, `drawer ${command}`);
  };

  it('/model and /resume: typed in the message box or picked from the list', async () => {
    await mount();
    savedConversation('saved talk');
    const sent = () => asked.filter((c) => c[0] === 'session.sendInput').length;
    // What each command puts on screen: the model picker is a dialog, the past-chats screen lists the saved talk.
    const seen = () => ({ picker: dialogs().length, pastChats: document.body.textContent!.includes('saved talk') });
    const results: Record<string, unknown[]> = {};
    for (const [from, run] of [['typed', typed], ['picked', picked]] as const) {
      const got: unknown[] = [];
      for (const command of ['/model', '/resume']) {
        await run(command);
        await app.wait(600);
        got.push({ ...seen(), sent: sent(), draft: composer().value });
        await escape();
        await app.wait(600);
        expect(seen()).toEqual({ picker: 0, pastChats: false });
      }
      results[from] = got;
    }
    expect(results.picked).toEqual(results.typed);
    expect(results.typed).toEqual([
      { picker: 1, pastChats: false, sent: 0, draft: '' }, { picker: expect.any(Number), pastChats: true, sent: 0, draft: '' },
    ]);
  });
});

describe('App: a terminal chat (a plain shell, no assistant)', () => {
  it('is only ever its terminal: no message box or model, and no shortcut types into the person\'s own prompt', async () => {
    await mount(1);
    const [a] = app.sessionIds;
    await announce('shell-1', { provider: 'shell', shellName: 'fish' });
    await app.wait(500);
    expect(active()).toBe('shell-1');
    const asTerminal = () => ({ view: view(), box: !!composer(), chip: chip(), dialogs: dialogs().length });
    const plain = { view: 'terminal', box: false, chip: '', dialogs: 0 };
    expect(asTerminal()).toEqual(plain);
    for (const press of [{ key: '`', ctrlKey: true }, { key: 'Tab', shiftKey: true }, { key: ' ', shiftKey: true }]) {
      await key(press);
      expect(asTerminal()).toEqual(plain);
    }
    expect(asked.filter((c) => c[0] === 'session.sendInput')).toEqual([]);
    // The same keys still work in the Claude Code chat beside it.
    await go(a);
    expect(view()).toBe('chat');
    await key({ key: 'Tab', shiftKey: true });
    expect(asked.filter((c) => c[0] === 'session.sendInput').map((c) => c[1])).toEqual([a]);
  });
});

describe('App: a window that opens onto chats already running', () => {
  it('types nothing into a chat still at its own start-up questions, though its box is open; the list counts once', async () => {
    await mount();
    const [a, , c] = app.sessionIds;
    (window as any).__workbenchStore.setState((s: any) => ({ ...s, sessions: s.sessions.map((x: any) => (x.id === c ? { ...x, awaitingStart: true } : x)) }));
    const marked = vi.spyOn(performance, 'mark');
    await app.reload();
    // The start-up timing tool reads these two marks.
    expect(['yc:app-mounted', 'yc:sessions-listed'].map((m) => marked.mock.calls.filter((c) => c[0] === m).length)).toEqual([1, 1]);
    marked.mockRestore();
    const starting = () => document.querySelector('[data-chat-starting]') !== null;
    await go(a);
    expect([composer().disabled, starting()]).toEqual([false, false]);
    await go(c);
    expect([composer().disabled, starting()]).toEqual([false, true]);
    asked.length = 0;
    fireEvent.change(composer(), { target: { value: 'sent too early' } });
    await key({ key: 'Enter' }, composer());
    expect(asked.filter((x) => x[0] === 'session.sendInput')).toEqual([]);
    expect(composer().value).toBe(''); // it was taken, and waits
  });
});

describe('App: screens open, close and take Escape one at a time', () => {
  it('a shell chat that arrives closes Settings, so its terminal is seen', async () => {
    await mount(1);
    // styling-hook: the drawer stays mounted; this class is what puts it on screen
    const settingsOpen = () => !!$('.settings-drawer')?.parentElement?.classList.contains('translate-x-0');
    await click(button('Settings'), 'settings');
    expect(settingsOpen()).toBe(true);
    await announce('shell-1', { provider: 'shell' });
    await app.wait(500);
    expect(settingsOpen()).toBe(false);
  });

  it('Build new theme closes Settings, so the chat it was sent to is seen', async () => {
    await mount(1);
    // styling-hook: the drawer stays mounted; this class is what puts it on screen
    const settingsOpen = () => !!$('.settings-drawer')?.parentElement?.classList.contains('translate-x-0');
    await click(button('Settings'), 'settings');
    await click(button(/^Appearance/), 'appearance row');
    await click(button(/Build new theme/), 'build new theme');
    expect(settingsOpen()).toBe(false);
  });

  it('publishing a theme opens over Appearance, and closing it goes back there', async () => {
    await mount(1, (claude) => {
      const list = claude.theme.list;
      claude.theme = new Proxy(claude.theme, { get: (t: any, k: string) => (k === 'list' ? list : t[k]) });
    });
    // styling-hook: the drawer stays mounted; this class is what puts it on screen
    const settingsOpen = () => !!$('.settings-drawer')?.parentElement?.classList.contains('translate-x-0');
    await click(button('Settings'), 'settings');
    await click(button(/^Appearance/), 'appearance row');
    const share = $$('button, [role="button"]').find((b) => /publish|share/i.test(b.getAttribute('aria-label') ?? b.getAttribute('title') ?? ''));
    await click(share, 'share theme');
    await app.wait(500);
    const titles = () => dialogs().map((d) => d.getAttribute('aria-label'));
    expect(titles().some((t) => t?.startsWith('Publish:'))).toBe(true);
    expect(settingsOpen()).toBe(true);
    await escape();
    expect(titles()).toEqual(['Appearance']);
    expect(settingsOpen()).toBe(true);
  });

  it('update, marketplace, settings and a popup over settings; Escape never reaches the assistant while one is open', async () => {
    await mount(2);
    const [a] = app.sessionIds;
    const escSent = () => asked.filter((c) => c[0] === 'session.sendInput' && c[2] === '\x1b').length;
    
    await app.emit('statusData', { usage: null, contextMap: {}, gitBranchMap: {}, sessionStatsMap: {}, syncWarnings: [], updateStatus: { current: '1.0.0', latest: '1.0.0', update_available: false, download_url: null } });
    await click(button(/v1\.0\.0/) ?? $$('button').find((x) => x.textContent?.includes('v1.0.0')), 'version pill');
    expect(dialogs().length).toBe(1);
    await escape();
    expect(dialogs().length).toBe(0);

    const inMarket = () => !!button('Back to chat');
    await click(button('Open marketplace'), 'marketplace');
    expect(inMarket()).toBe(true);
    await escape();
    expect(inMarket()).toBe(false);

    // The drawer stays mounted when shut; it is on screen only while slid in.
    // styling-hook: the drawer stays mounted; this class is what puts it on screen
    const settingsOpen = () => !!$('.settings-drawer')?.parentElement?.classList.contains('translate-x-0');
    await click(button('Settings'), 'settings');
    expect(settingsOpen()).toBe(true);
    // A second screen on top of Settings: Escape closes that one and leaves Settings.
    await act(async () => { window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: { claudeSessionId: 'n', projectSlug: 'p', projectPath: '/p', provider: 'native' } })); });
    await app.wait(500);
    expect(dialogs().length).toBe(1);
    await escape();
    expect(dialogs().length).toBe(0);
    expect(settingsOpen()).toBe(true);
    await escape();
    expect(settingsOpen()).toBe(false);
    expect(escSent()).toBe(0);

    // Nothing open: Escape now goes to the chat on screen.
    await go(a);
    await escape();
    expect(escSent()).toBe(1);
  });
});

describe('App: first run', () => {
  it('shows setup until it finishes, then the app', async () => {
    // The computer's pushes about setup progress, captured so the test can finish it.
    let push: ((state: any) => void) | undefined;
    const state = (currentStep: string) => ({ currentStep, prerequisites: [], authMode: 'none', authComplete: false, overallProgress: 0, statusMessage: '' });
    app = await mountBusyApp({
      sessions: 2,
      firstScreenOnly: true,
      beforeMount: (claude) => {
        claude.firstRun = {
          getState: async () => state('AUTHENTICATE'),
          onStateChanged: (cb: (s: any) => void) => { push = cb; return () => {}; },
        };
      },
    });
    expect(composer()).toBeNull();
    expect(button('All sessions')).toBeUndefined();
    await act(async () => { push!(state('COMPLETE')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(composer() ?? button('Start session') ?? button('All sessions')).toBeTruthy();
  });
});

describe('App: what the computer reported after the window opened', () => {
  it('a finished compaction says what was freed, using the latest status reading', async () => {
    await mount(1);
    const [a] = app.sessionIds;
    const status = (used: number) => app.emit('statusData', {
      usage: null, contextMap: {}, gitBranchMap: {}, syncWarnings: [], sessionStatsMap: { [a]: { contextUsedTokens: used } },
    });
    await status(50_000);
    await app.emit('sessionLive', { kind: 'compact-start', sessionId: a, id: 'op-1' });
    await status(10_000);
    await app.emit('transcriptEvent', { type: 'compact-summary', sessionId: a, uuid: 'cs-1', timestamp: Date.now(), data: { operationId: 'op-1' } });
    expect(document.body.textContent).toContain((40_000).toLocaleString());
  });

  it('a chat list that failed to load is asked for again', async () => {
    let failed = false;
    asked = [];
    app = await mountBusyApp({
      sessions: 1,
      firstScreenOnly: true,
      beforeMount: (claude) => {
        const { session } = claude;
        claude.session = new Proxy({}, {
          get: (_t, k: string) => (k === 'list' ? () => {
            if (failed) return session.list();
            failed = true;
            return Promise.reject(new Error('not ready'));
          } : session[k]),
        });
      },
    });
    await app.wait(5000);
    expect(composer()).not.toBeNull();
  });

  it('a late answer from the computer left behind does not add its chats', async () => {
    let late: ((list: unknown[]) => void) | undefined;
    let hold = false;
    await mount(1, (claude) => {
      const { session } = claude;
      claude.session = new Proxy({}, {
        get: (_t, k: string) => (k === 'list' ? () => {
          if (!hold) return session.list();
          hold = false;
          return new Promise((resolve) => { late = resolve; });
        } : session[k]),
      });
    });
    hold = true;
    await act(async () => { setConnectionMode('remote'); });
    await app.wait(100);
    await act(async () => { setConnectionMode('local'); });
    await app.wait(1000);
    await act(async () => { late!([{ id: 'left-behind', name: 'theirs', cwd: '/there', provider: 'claude' }]); });
    await app.wait(1000);
    expect(await openIds()).toEqual(app.sessionIds);
  });

  it('words saved across a reload still come back when the computer changes before the first list answers', async () => {
    let first = true;
    let late: ((list: unknown[]) => void) | undefined;
    asked = [];
    app = await mountBusyApp({
      sessions: 1,
      firstScreenOnly: true,
      beforeMount: (claude) => {
        writeRecoveryDraft('waiting:busy-1', { text: 'typed before the reload', attachments: [] });
        flushRecoveryDrafts();
        const { session } = claude;
        claude.session = new Proxy({}, {
          get: (_t, k: string) => (k === 'list' ? () => {
            if (!first) return session.list();
            first = false;
            return new Promise((resolve) => { late = resolve; });
          } : session[k]),
        });
      },
    });
    await act(async () => { setConnectionMode('remote'); });
    await app.wait(100);
    await act(async () => { late!([]); });
    await app.wait(1500);
    expect(composer().value).toContain('typed before the reload');
  });

  it('after switching to a computer with no chats, the next chat made there takes the screen', async () => {
    let empty = false;
    await mount(1, (claude) => {
      const { session } = claude;
      claude.session = new Proxy({}, {
        get: (_t, k: string) => (k === 'list' ? () => (empty ? Promise.resolve([]) : session.list()) : session[k]),
      });
    });
    empty = true;
    await act(async () => { setConnectionMode('remote'); });
    await app.wait(1000);
    await announce('new-there');
    await app.wait(500);
    expect(active()).toBe('new-there');
  });

  it('tells other devices once that a chat has started, even when React renders twice', async () => {
    const told: string[] = [];
    asked = [];
    app = await mountBusyApp({
      sessions: 1,
      strict: true,
      firstScreenOnly: true,
      beforeMount: (claude) => {
        const { remote } = claude;
        claude.remote = new Proxy({}, {
          get: (_t, k: string) => (k === 'broadcastAction' ? (a: any) => told.push(a.sessionId) : remote[k]),
        });
      },
    });
    await announce('new-1', { awaitingStart: true });
    await app.emit('hookEvent', { type: 'SessionStart', sessionId: 'new-1', payload: {} });
    expect(told).toEqual(['new-1']);
  });
});

describe('App: an ended chat the computer says is gone', () => {
  // The computer answers 'gone' for a chat that has ended; asking for its history again must not take the tab away.
  it('stays after the chat list changes or the screen is refreshed, even if its history never loaded', async () => {
    const ended = new Set<string>();
    await mount(3, (claude) => {
      const session = claude.session;
      claude.session = new Proxy({}, {
        get: (_t, k: string) => (k !== 'open' ? session[k] : async (req: { sessionId: string }) => {
          if (req.sessionId !== 'broken-1') return session.open(req);
          if (ended.has(req.sessionId)) return { ok: false, gone: true, error: 'not open' };
          throw new Error('not ready yet');
        }),
      });
    });
    await announce('broken-1', { awaitingStart: true });
    ended.add('broken-1');
    await app.emit('sessionDestroyed', 'broken-1', 1);
    await announce('later-1');
    await app.wait(500);
    await act(async () => { window.dispatchEvent(new Event(REMOTE_REFRESH_EVENT)); });
    await app.wait(500);
    expect(await openIds()).toContain('broken-1');
  });

  // The answer to a request already on its way can still arrive after the chat ended.
  it('stays when a history request made before it ended answers that it is gone', async () => {
    let answer: (() => void) | undefined;
    await mount(3, (claude) => {
      const session = claude.session;
      claude.session = new Proxy({}, {
        get: (_t, k: string) => (k !== 'open' ? session[k] : (req: { sessionId: string }) => (req.sessionId !== 'broken-1'
          ? session.open(req)
          : new Promise((resolve) => { answer = () => resolve({ ok: false, gone: true, error: 'not open' }); }))),
      });
    });
    await announce('broken-1', { awaitingStart: true });
    await app.emit('sessionDestroyed', 'broken-1', 1);
    expect(answer).toBeDefined();
    await act(async () => { answer!(); });
    await app.wait(500);
    expect(await openIds()).toContain('broken-1');
  });

  // Announcements only add chats, so a reconnect has to ask which ones are still there.
  it('takes away the pill of a chat that closed while the connection was down', async () => {
    let gone: string | undefined;
    await mount(3, (claude) => {
      const { session } = claude;
      claude.session = new Proxy({}, {
        get: (_t, k: string) => (k === 'list'
          ? async () => (await session.list()).filter((s: any) => s.id !== gone)
          : session[k]),
      });
    });
    const [a, b, c] = app.sessionIds;
    expect(await openIds()).toEqual([a, b, c]);
    gone = b;
    await act(async () => { window.dispatchEvent(new Event(REMOTE_RECONNECTED_EVENT)); });
    await app.wait(1000);
    expect(await openIds()).toEqual([a, c]);
  });
});

// @vitest-environment jsdom
// The REAL App with one Antigravity chat open: no Claude-only / PTY-only surface may be reachable for it
// (terminal view via Ctrl+`, the permission-mode Shift+Tab). A Claude Code chat is the control for each.
import { beforeAll, describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, screen, waitFor, fireEvent } from '@testing-library/react';
import { formatAgyError } from '../src/shared/agy-errors';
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
import { applyAgySideUpdate, getAgySide, resetAgySideForTests } from '../src/renderer/state/agy-side-store';
import { resetFloatingNotices } from '../src/renderer/state/floating-notices';
import { setConnectionMode } from '../src/renderer/platform';

// WHY warmed here: importing the whole App is a one-time cost (test-suite-hygiene), never paid inside the first test.
beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
// WHY reset: the floating notice slots are module state, and only the first stay-until-closed notice is drawn, so one test's notice would hide the next's.
afterEach(() => { cleanup(); resetFloatingNotices(); setConnectionMode('local'); vi.restoreAllMocks(); });

const viewMode = () => document.documentElement.dataset.viewMode;
const key = (init: KeyboardEventInit) => act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })); });

describe('Shift+Tab in an Antigravity chat', () => {
  it('moves through Antigravity\'s own modes, warns before Auto, and Cancel there goes on to Default', async () => {
    const asked: string[] = [];
    const modes = ['default', 'accept-edits', 'auto', 'plan'].map((value) => ({ value, name: value }));
    const report = (mode: string) => act(() => { applyAgySideUpdate({ sessionId: AGY_ID, update: { kind: 'config', family: { id: 'a', name: 'A' }, levels: [], mode, modes } }); });
    const switchModel = async (_id: string, b: { mode: string }) => { asked.push(b.mode); report(b.mode); return { status: 'switched' }; };
    const sendInput = vi.fn();
    await mountAgyApp({ beforeRender: () => {
      const { native, session } = window.claude;
      (window.claude as any).native = new Proxy(native, { get: (t, k) => (k === 'switchModel' ? switchModel : Reflect.get(t, k)) });
      window.claude.session = new Proxy(session, { get: (t, k) => (k === 'sendInput' ? sendInput : Reflect.get(t, k)) });
    } });
    await screen.findByLabelText('Settings');
    await waitFor(() => expect(viewMode()).toBe('chat')); // the chat is the one on screen
    report('default');
    const shiftTab = async () => { key({ shiftKey: true, key: 'Tab' }); await act(async () => {}); };
    await shiftTab(); await shiftTab();
    expect(asked).toEqual(['accept-edits', 'plan']);
    await shiftTab();
    expect(asked).toEqual(['accept-edits', 'plan']); // nothing switched yet
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(asked).toEqual(['accept-edits', 'plan', 'default']));
    expect(sendInput).not.toHaveBeenCalled();
  });
});

describe('App with an Antigravity chat open', () => {
  it('Ctrl+` does not open a terminal view for it; for a Claude Code chat it does', async () => {
    await mountAgyApp();
    await screen.findByLabelText('Settings');
    await waitFor(() => expect(viewMode()).toBe('chat'));
    expect(screen.queryByTestId('wide-view-toggle')).toBeNull(); // the header draws no chat/terminal switch for it
    key({ ctrlKey: true, key: '`' });
    expect(viewMode()).toBe('chat');
    cleanup();
    await mountAgyApp({ sessions: [agySession({ provider: 'claude', model: 'sonnet' })] });
    await screen.findByLabelText('Settings');
    key({ ctrlKey: true, key: '`' });
    await waitFor(() => expect(viewMode()).toBe('terminal'));
    expect(screen.getByTestId('wide-view-toggle')).toBeInTheDocument();
  });

  it('Ctrl+` still opens the terminal view for a native chat (only Antigravity has nothing behind it)', async () => {
    await mountAgyApp({ sessions: [agySession({ provider: 'native', model: 'sonnet' })] });
    await screen.findByLabelText('Settings');
    await waitFor(() => expect(viewMode()).toBe('chat'));
    key({ ctrlKey: true, key: '`' });
    await waitFor(() => expect(viewMode()).toBe('terminal'));
  });

  it('a card asking for the terminal view is refused for Antigravity and honoured for a Claude Code chat', async () => {
    const ask = () => act(() => { window.dispatchEvent(new CustomEvent('youcoded:open-terminal-view', { detail: { sessionId: AGY_ID } })); });
    await mountAgyApp();
    await screen.findByLabelText('Settings');
    ask();
    expect(viewMode()).toBe('chat');
    cleanup();
    await mountAgyApp({ sessions: [agySession({ provider: 'claude', model: 'sonnet' })] });
    await screen.findByLabelText('Settings');
    ask();
    await waitFor(() => expect(viewMode()).toBe('terminal'));
  });

  // WHY one helper for both halves: the positive control must be the same key on the same wiring, differing only in the chat's provider.
  const shiftTabSends = async (sessions?: unknown[]) => {
    let sendInput!: ReturnType<typeof vi.fn>;
    await mountAgyApp({ ...(sessions ? { sessions } : {}), beforeRender: () => {
      const api = window.claude.session;
      sendInput = vi.fn();
      window.claude.session = new Proxy(api, { get: (t, k) => (k === 'sendInput' ? sendInput : Reflect.get(t, k)) });
    } });
    await screen.findByLabelText('Settings');
    key({ shiftKey: true, key: 'Tab' });
    return sendInput;
  };

  it('Shift+Tab sends nothing to a PTY it does not have; for a Claude Code chat it does', async () => {
    expect(await shiftTabSends()).not.toHaveBeenCalledWith(AGY_ID, '\x1b[Z');
    cleanup();
    expect(await shiftTabSends([agySession({ provider: 'claude', model: 'sonnet' })])).toHaveBeenCalledWith(AGY_ID, '\x1b[Z');
  });
});

describe('the model popup', () => {
  const lastOpen = () => seam.popupOpen[seam.popupOpen.length - 1];
  it('opens for an Antigravity chat but offers none of Claude Code\'s controls: no Effort, no Fast mode, no Claude aliases', async () => {
    await mountAgyApp();
    await screen.findByLabelText('Settings');
    seam.popupOpen.length = 0;
    act(() => seam.setOpen!(true));
    expect(lastOpen()).toBe(true);
    const dialog = await screen.findByRole('dialog', { name: 'Model' });
    expect(dialog.textContent).not.toMatch(/Effort|Fast mode/);
    expect(screen.queryByRole('button', { name: /^(Haiku|Sonnet|Opus|Fable)\b/ })).toBeNull();
  });
  it('an open model popup on an Antigravity chat closes when the person switches to a Claude Code tab', async () => {
    await mountAgyApp({ sessions: [agySession(), agySession({ id: 'claude-1', name: 'Claude chat', provider: 'claude', model: 'sonnet' })] });
    await screen.findByLabelText('Settings');
    act(() => seam.setOpen!(true)); // on the Antigravity chat: opens
    expect(lastOpen()).toBe(true);
    fireEvent.click([...document.querySelectorAll('button')].find((b) => b.querySelector('path[d="M19 9l-7 7-7-7"]'))!);
    const rows = await screen.findAllByRole('button', { name: 'Claude chat' });
    fireEvent.click(rows[rows.length - 1]);
    await waitFor(() => expect(document.querySelector('[data-chat-session-id="claude-1"]:not([aria-hidden="true"])')).not.toBeNull());
    await waitFor(() => expect(lastOpen()).toBe(false));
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
    act(() => push({ sessionId: AGY_ID, update: { kind: 'usage', used: 1, size: 2 } }));
    expect(getAgySide(AGY_ID).modeId).toBe('accept-edits');
    await act(async () => { await window.claude.session.destroy(AGY_ID, { userClose: true }); });
    expect(getAgySide(AGY_ID).modeId).toBeUndefined();
    expect(getAgySide(AGY_ID).usage).toBeUndefined();
  });
});

describe('every way an Antigravity chat leaves the screen forgets its side state', () => {
  const withSidePush = () => {
    resetAgySideForTests();
    const box = { push: (_e: any) => {}, moved: (_p: any) => {} };
    const install = () => {
      const on = window.claude.on;
      window.claude.on = new Proxy(on, { get: (t, k) => (k === 'agySideUpdate' ? (cb: any) => { box.push = cb; return () => {}; } : k === 'sessionMoved' ? (cb: any) => { box.moved = cb; return () => {}; } : Reflect.get(t, k)) });
    };
    return { box, install };
  };
  const seed = (box: { push: (e: any) => void }, id = AGY_ID) => { act(() => box.push({ sessionId: id, update: { kind: 'mode', currentModeId: 'accept-edits' } })); expect(getAgySide(id).modeId).toBe('accept-edits'); };

  it('Exit session on the Moved Gate', async () => {
    const { box, install } = withSidePush();
    await mountAgyApp({ beforeRender: install });
    await screen.findByLabelText('Settings');
    seed(box);
    act(() => box.moved({ sessionId: AGY_ID, device: 'a laptop', provider: 'antigravity' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Exit session' }));
    expect(getAgySide(AGY_ID).modeId).toBeUndefined();
  });

  it('a close confirmed on a phone (the computer\'s own closed notice never reaches that path)', async () => {
    const { box, install } = withSidePush();
    await mountAgyApp({ beforeRender: () => {
      install();
      localStorage.setItem('youcoded-close-prompt-disabled', '1'); // no prompt: the close goes straight to the computer
      const api = window.claude.session;
      // Answers true without the destroyed push, so only the phone's own finish step can clear anything.
      window.claude.session = new Proxy(api, { get: (t, k) => (k === 'destroy' ? async () => true : Reflect.get(t, k)) });
    } });
    await screen.findByLabelText('Settings');
    seed(box);
    act(() => setConnectionMode('remote')); // act as a phone: App's close goes through the pending-action path
    const chevron = () => [...document.querySelectorAll('button')].find((b) => b.querySelector('path[d="M19 9l-7 7-7-7"]'));
    fireEvent.click(await waitFor(() => { const c = chevron(); expect(c).toBeTruthy(); return c!; })); // open the session list
    // The row's X has no name of its own (a tooltip carries the words), so find it by its class.
    fireEvent.click(await waitFor(() => { const x = document.querySelector('button[class*="hover:text-red-400"]'); expect(x).not.toBeNull(); return x!; }));
    await waitFor(() => expect(getAgySide(AGY_ID).modeId).toBeUndefined());
  });

  it('reopening a saved Antigravity chat starts it clean', async () => {
    const { box, install } = withSidePush();
    await mountAgyApp({ beforeRender: () => {
      install();
      const api = window.claude.session;
      window.claude.session = new Proxy(api, { get: (t, k) => (k === 'create' ? vi.fn().mockRejectedValue(new Error('no')) : Reflect.get(t, k)) });
    } });
    await screen.findByLabelText('Settings');
    seed(box, 'saved-1');
    act(() => { window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: { claudeSessionId: 'saved-1', projectSlug: 'p', projectPath: '/tmp/p', provider: 'antigravity' } })); });
    await waitFor(() => expect(getAgySide('saved-1').modeId).toBeUndefined());
  });
});

describe('a failed Antigravity start or resume keeps the computer\'s own words', () => {
  const refuse = (code: any, detail: string) => () => {
    const api = window.claude.session;
    const create = vi.fn().mockRejectedValue(new Error(`Error invoking remote method 'session:create': Error: ${formatAgyError(code, 'agy said so', detail)}`));
    window.claude.session = new Proxy(api, { get: (t, k) => (k === 'create' ? create : Reflect.get(t, k)) });
  };
  it('a failed resume shows the stderr tail / exit code with the sentence', async () => {
    await mountAgyApp({ beforeRender: refuse('crashed-on-start', 'exit code 1\nstderr: boom') });
    await screen.findByLabelText('Settings');
    act(() => { window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: { claudeSessionId: 'x', projectSlug: 'p', projectPath: '/tmp/p', provider: 'antigravity' } })); });
    const said = await screen.findByText(/Antigravity stopped while it/);
    expect(said).toHaveTextContent(/exit code 1 · stderr/);
    expect(said).toHaveTextContent(/boom/); // the program's own last words, not only the label
  });
  const startFromMenu = async () => {
    // The session list's arrow has no name of its own, so find it by its chevron.
    fireEvent.click([...document.querySelectorAll('button')].find((b) => b.querySelector('path[d="M19 9l-7 7-7-7"]'))!);
    fireEvent.click(await screen.findByRole('button', { name: /New session$/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^(Create|Start) session$/ }));
  };
  it('a failed start with other chats open raises a notice that carries the details', async () => {
    await mountAgyApp({ beforeRender: refuse('spawn-failed', 'spawn agy ENOENT') });
    await screen.findByLabelText('Settings');
    await startFromMenu();
    await waitFor(() => expect(document.body.textContent).toMatch(/couldn't be started.*ENOENT/));
  });
  it('and leaves no stale in-place error to show when the last chat is closed later', async () => {
    await mountAgyApp({ beforeRender: refuse('start-failed', 'bad') });
    await screen.findByLabelText('Settings');
    await startFromMenu();
    await waitFor(() => expect(document.body.textContent).toMatch(/Antigravity couldn't open this/));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' })); // the notice is app-wide; only the in-place error could come back
    await act(async () => { await window.claude.session.destroy(AGY_ID, { userClose: true }); });
    await waitFor(() => expect(document.querySelector('[data-chat-session-id]')).toBeNull()); // no chat left: the empty screen is showing
    expect(screen.queryByText(/Antigravity couldn't open this/)).toBeNull();
  });
});

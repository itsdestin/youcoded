// @vitest-environment jsdom
// The REAL App: an Antigravity chat that could not start or reopen because nobody is signed in, and what runs again after the sign-in.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
// The header hands App's own "start a chat" to the session list; the tests call that instead of walking the form.
const seam = vi.hoisted(() => ({ create: null as any, select: null as any, resume: null as any, pick: null as any, endSignIn: [] as Array<(end: any) => void> }));
vi.mock('../src/renderer/components/SessionStrip', async (importOriginal) => {
  const real = await importOriginal<any>(); const Real = real.default;
  return { ...real, default: (props: any) => { seam.create = props.onCreateSession; seam.select = props.onSelectSession; return <Real {...props} />; } };
});
// A built-in chat asks for a model before it reopens; the tests pick one directly.
vi.mock('../src/renderer/components/model/ModelPicker', async (importOriginal) => ({
  ...(await importOriginal<any>()), default: (props: any) => { seam.pick = props.onSelect; return null; },
}));
// The Resume list's own rows are tested in its own file; here it only hands over App's resume.
vi.mock('../src/renderer/components/ResumeBrowser', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (props: any) => { seam.resume = props.onResume; return null; } };
});
// The browser part is tested in agy-sign-in.test.tsx; here each sign-in ends when the test says so.
vi.mock('../src/renderer/state/provider-sign-in-store', async (importOriginal) => ({
  ...(await importOriginal<any>()), signInAndWait: () => new Promise((resolve) => { seam.endSignIn.push(resolve); }),
}));

import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { agySession, mountAgyApp } from './helpers/mount-agy-app';
import { formatAgyError } from '../src/shared/agy-errors';
import { AGY_NOTICE_TITLE } from '../src/shared/agy-notice';
import { resetAgyNotice } from '../src/renderer/state/agy-notice';
import { addToStoredDraft } from '../src/renderer/components/composer-draft-recovery';
import { resetFloatingNotices } from '../src/renderer/state/floating-notices';
import SessionRefActions, { requestResume } from '../src/renderer/components/tool-views/SessionRefActions';
import { openPastChat, resetHeldMessages } from '../src/renderer/state/past-chat-reader';

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();

type Call = { args: any; resolve: (info: any) => void; reject: (e: Error) => void };
let calls: Call[];
let narrow = false;
let online = true;
let sends: any[];
let hook: (event: any) => void;
let push: { created: (info: any) => void; destroyed: (id: string) => void };
beforeEach(() => {
  calls = []; sends = []; push = { created: () => {}, destroyed: () => {} }; seam.endSignIn = []; narrow = false; online = true;
  window.matchMedia = ((q: string) => ({ matches: narrow && /max-width/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as any;
});
afterEach(async () => {
  cleanup();
  // A start no test answered would still be waiting for its announcement (screen-place.ts) and claim the next test's chat.
  for (const call of calls) call.reject(new Error('The test is over.'));
  await act(async () => {});
  resetFloatingNotices(); resetAgyNotice(); delete (window as any).matchMedia;
});

const proxied = (target: any, over: Record<string, unknown>) => new Proxy(target, { get: (t, k) => (k in over ? over[k as string] : Reflect.get(t, k)) });
const mount = async (opts: { sessions?: unknown[]; keepStorage?: boolean } = {}) => {
  await mountAgyApp({ sessions: [agySession({ id: 'open-1', name: 'Open chat' }), ...(opts.sessions ?? [])], keepStorage: opts.keepStorage, beforeRender: () => {
    const c = window.claude as any;
    c.session = proxied(c.session, {
      create: (args: any) => new Promise((resolve, reject) => { calls.push({ args, resolve, reject }); }),
      sendInput: (...a: any[]) => { sends.push(a); },
      canSend: () => online,
    });
    // The two pushes main makes around every create (below), caught so a test can send them in main's own order.
    c.on = proxied(c.on, {
      sessionCreated: (cb: any) => { push.created = cb; return () => {}; },
      hookEvent: (cb: any) => { hook = cb; return () => {}; },
      sessionDestroyed: (cb: any) => { push.destroyed = (id) => cb(id, 0); return () => {}; },
    });
    c.native = proxied(c.native, { send: async (...a: any[]) => { sends.push(a); return { status: 'sent' }; } });
  } });
  // Any chat: a window that loads again comes back on the one it was showing, and draws only that.
  await waitFor(() => expect(document.querySelector('[data-chat-session-id]')).not.toBeNull());
  await act(async () => {});
};
const signedOut = () => new Error(formatAgyError('auth-required', 'Authentication required', ''));
const start = (cwd: string, provider: string) => act(async () => { void seam.create(cwd, false, undefined, provider); });
const fail = (i: number) => act(async () => { calls[i].reject(signedOut()); });
const pressSignIn = async () => { fireEvent.click(await screen.findByRole('button', { name: 'Sign in with Google' })); await act(async () => {}); };
const end = (i: number, phase: any) => act(async () => { seam.endSignIn[i](phase); });

describe('a start that failed while another chat is open', () => {
  it('runs THAT start again after the sign-in, not a chat started since', async () => {
    await mount();
    await start('/agy', 'antigravity');
    await start('/other', 'claude');
    await fail(0);
    await pressSignIn();
    await end(0, { phase: 'signed-in' });
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2].args).toMatchObject({ cwd: '/agy', provider: 'antigravity' });
  });

  it('two failed starts are both run again after one sign-in', async () => {
    await mount();
    await start('/one', 'antigravity');
    await start('/two', 'antigravity');
    await fail(0); await fail(1);
    await pressSignIn();
    expect(seam.endSignIn).toHaveLength(1);
    await end(0, { phase: 'signed-in' });
    await waitFor(() => expect(calls.slice(2).map((c) => c.args.cwd).sort()).toEqual(['/one', '/two']));
  });

  it('a start that fails while the sign-in is open waits for that same sign-in', async () => {
    await mount();
    await start('/one', 'antigravity');
    await start('/two', 'antigravity');
    await fail(0);
    await pressSignIn();
    await fail(1);
    expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull();
    await end(0, { phase: 'signed-in' });
    await waitFor(() => expect(calls.slice(2).map((c) => c.args.cwd).sort()).toEqual(['/one', '/two']));
  });

  it('a start refused for any other reason says why, and Try again runs that start', async () => {
    await mount();
    await start('/built-in', 'native');
    await start('/other', 'claude');
    await act(async () => { calls[0].reject(new Error('That model is not available.')); });
    expect(await screen.findByText("Couldn't start the session: That model is not available.")).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(calls).toHaveLength(3);
    expect(calls[2].args).toMatchObject({ cwd: '/built-in', provider: 'native' });
    expect(screen.queryByText("Couldn't start the session: That model is not available.")).toBeNull();
  });

  it('after Cancel the same notice is back, and works again', async () => {
    await mount();
    await start('/agy', 'antigravity');
    await fail(0);
    await pressSignIn();
    await end(0, { phase: 'idle' });
    expect(calls).toHaveLength(1);
    await pressSignIn();
    await end(1, { phase: 'signed-in' });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].args).toMatchObject({ cwd: '/agy' });
  });

  it('a dismissed notice is over: a later sign-in does not start that chat', async () => {
    await mount();
    await start('/one', 'antigravity');
    await fail(0);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    await start('/two', 'antigravity');
    await fail(1);
    await pressSignIn();
    await end(0, { phase: 'signed-in' });
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2].args.cwd).toBe('/two');
  });
});

// The computer refuses in this order: no acceptance, then no sign-in (ipc-handlers.ts startSession).
describe('the very first chat: the notice, then the sign-in, then the chat', () => {
  const unaccepted = () => new Error(formatAgyError('notice-required', 'not accepted', 'plugin'));
  const notice = () => screen.findByRole('dialog', { name: AGY_NOTICE_TITLE });
  const goOn = async () => { fireEvent.click(within(await notice()).getByRole('button', { name: 'Continue' })); await act(async () => {}); };
  const noSignInYet = () => expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull();

  it('a new chat: each is asked once, and the same chat starts', async () => {
    await mount();
    await start('/agy', 'antigravity');
    await act(async () => { calls[0].reject(unaccepted()); });
    await notice();
    noSignInYet();
    await goOn();
    expect(calls[1].args).toMatchObject({ cwd: '/agy', agyNoticeAccepted: true });
    await fail(1);
    await pressSignIn();
    await end(0, { phase: 'signed-in' });
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2].args).toMatchObject({ cwd: '/agy', provider: 'antigravity' });
    expect(screen.queryByRole('dialog', { name: AGY_NOTICE_TITLE })).toBeNull();
  });

  it('starting again after the sign-in still meets the notice when nobody has accepted it', async () => {
    await mount();
    await start('/agy', 'antigravity');
    await fail(0);
    await pressSignIn();
    await end(0, { phase: 'signed-in' });
    await waitFor(() => expect(calls).toHaveLength(2));
    await act(async () => { calls[1].reject(unaccepted()); });
    fireEvent.click(within(await notice()).getByRole('button', { name: 'Cancel' }));
    await act(async () => {});
    expect(calls).toHaveLength(2);
  });

  describe.each([['a wide window', false], ['a phone-width window', true]])('a past chat written to, in %s', (_width, isNarrow) => {
    const CHAT = { sessionId: 'past-1', name: 'Old chat', projectSlug: 'p', projectPath: '/past', provider: 'antigravity' as const };
    const reopened = agySession({ id: 'past-1', name: 'Old chat', cwd: '/past' });
    const box = () => document.querySelector('form textarea') as HTMLTextAreaElement;
    const onScreen = (id: string) => waitFor(() => expect(document.querySelector(`[data-chat-session-id="${id}"]:not([aria-hidden="true"])`)).not.toBeNull());
    const send = () => act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
    const asked = async (i: number) => { await waitFor(() => expect(calls).toHaveLength(i + 1)); await act(async () => { calls[i].reject(unaccepted()); }); await notice(); };
    const opens = async (i: number) => { await waitFor(() => expect(calls).toHaveLength(i + 1)); await act(async () => { push.created(reopened); }); await act(async () => { calls[i].resolve(reopened); }); };
    const decline = async () => { fireEvent.click(within(await notice()).getByRole('button', { name: 'Cancel' })); await act(async () => {}); };
    const written = async (words = 'FIRST words') => {
      narrow = isNarrow;
      await mount();
      act(() => { addToStoredDraft('past:past-1', { text: '', attachments: ['/p/one.png'] }); openPastChat(CHAT); });
      await onScreen('past:past-1');
      fireEvent.input(box(), { target: { value: words } });
      await send();
      await asked(0);
    };
    const keptUnsent = () => { expect(box().value).toBe('FIRST words'); expect(screen.getAllByRole('button', { name: 'Remove one.png' })).toHaveLength(1); expect(sends).toEqual([]); };
    const sentOnce = async () => {
      await waitFor(() => expect(sends).toHaveLength(1));
      expect(sends[0][0]).toBe('past-1');
      expect(JSON.stringify(sends[0])).toMatch(/FIRST words.*one\.png|one\.png.*FIRST words/);
      expect(box().value).toBe('');
      expect(screen.queryByRole('button', { name: 'Remove one.png' })).toBeNull();
    };

    it('after Continue the waiting message goes out by itself, once, with its file', async () => {
      await written();
      expect(sends).toEqual([]);
      await goOn();
      await opens(1);
      await onScreen('past-1');
      await sentOnce();
    });

    it('its bubble stays up while the computer has not answered the send yet', async () => {
      await written();
      const send = vi.fn(() => new Promise(() => {}));
      (window.claude as any).native = proxied((window.claude as any).native, { send });
      await goOn();
      await opens(1);
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(document.querySelector('[data-chat-session-id="past-1"]')!.textContent).toContain('FIRST words');
    });

    it('the notice, then the sign-in: the message waits unsent in that chat, and one Send delivers it once', async () => {
      await written();
      await goOn();
      expect(calls[1].args).toMatchObject({ resumeSessionId: 'past-1', agyNoticeAccepted: true });
      await fail(1);
      keptUnsent();
      await pressSignIn();
      await end(0, { phase: 'signed-in' });
      await opens(2);
      await onScreen('past-1');
      await waitFor(keptUnsent);
      await send();
      await sentOnce();
      expect(screen.queryByRole('dialog', { name: AGY_NOTICE_TITLE })).toBeNull();
    });

    it('declined: the words and file are back in the past chat, and the next Send takes the screen and goes out once', async () => {
      await written();
      await decline();
      await onScreen('past:past-1');
      keptUnsent();
      await send();
      await goOn();
      await opens(1);
      await onScreen('past-1');
      await sentOnce();
    });

    it('declined, then left for another chat: the words wait in the past chat, and Resume from there takes the screen and keeps them', async () => {
      await written();
      await decline();
      await act(async () => { seam.select('open-1'); });
      await onScreen('open-1');
      expect(box().value).toBe('');
      fireEvent.input(box(), { target: { value: 'typed here' } });
      await act(async () => { requestResume({ id: 'past-1', title: 'Old chat', projectSlug: 'p', projectPath: '/past', provider: 'antigravity' } as any, { dangerous: false } as any); });
      await goOn();
      await opens(1);
      await onScreen('past-1');
      await waitFor(keptUnsent);
    });

    // YouCoded answers these two itself (agy-slash-commands.ts): Antigravity must never get them as a message, opened on screen or not.
    describe.each([['/clear', 'clear'], ['/compact keep names', 'compact']] as const)('%s waiting for the chat to open', (words, name) => {
      const run = vi.fn(async () => ({ ok: true }));
      const waiting = async () => { run.mockClear(); await written(words); (window.claude as any).native = proxied((window.claude as any).native, { [name]: run }); await goOn(); };

      it('is carried out once, on that chat, and leaves no message behind', async () => {
        await waiting();
        await opens(1);
        await onScreen('past-1');
        await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        expect((run.mock.calls[0] as unknown[])[0]).toBe('past-1');
        expect(sends).toEqual([]);
        expect(screen.queryByText(words)).toBeNull();
      });

      it('with another chat on screen it waits until that chat is opened', async () => {
        await waiting();
        await act(async () => { seam.select('open-1'); });
        await onScreen('open-1');
        await opens(1);
        await onScreen('open-1');
        expect(run).not.toHaveBeenCalled();
        expect(sends).toEqual([]);
        await act(async () => { seam.select('past-1'); });
        await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        expect(sends).toEqual([]);
      });
    });
  });
});

// Main emits `session-created` before Antigravity or the built-in assistant has started; a failed start
// sends `session:destroyed` and only then does the create reject. Claude Code has no such second step; an
// already-open conversation answers `reused` with no announcement.
const PROVIDERS = ['antigravity', 'claude', 'native'] as const;
const WIDTHS = [['a wide window', false], ['a phone-width window', true]] as const;
const CASES = WIDTHS.flatMap(([width, isNarrow]) => PROVIDERS.map((provider) => [provider, width, isNarrow] as const));
describe.each(CASES)('reopening a past %s chat from its message box, in %s', (provider, _width, isNarrow) => {
  const CHAT = { sessionId: 'past-1', name: 'Old chat', projectSlug: 'p', projectPath: '/past', provider: provider as any };
  // Claude Code gives the reopened chat an id of its own; the other two keep the conversation's.
  const ID = provider === 'claude' ? 'desk-1' : 'past-1';
  const info = () => ({ ...agySession({ id: ID, name: CHAT.name, cwd: '/past', provider }), ...(provider === 'claude' ? { resumeSessionId: 'past-1' } : {}) });
  const box = () => document.querySelector('form textarea') as HTMLTextAreaElement;
  const type = (text: string) => fireEvent.input(box(), { target: { value: text } });
  const send = () => act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
  const shown = (id: string) => waitFor(() => expect(document.querySelector(`[data-chat-session-id="${id}"]:not([aria-hidden="true"])`)).not.toBeNull());
  const announce = () => act(async () => { push.created(info()); });
  const answer = (i: number) => act(async () => { calls[i].resolve(info()); });
  const ready = () => act(async () => { hook({ type: 'SessionStart', sessionId: ID, payload: {} }); });
  const opens = async (i: number) => { await announce(); await answer(i); await shown(ID); if (provider === 'claude') await ready(); };
  const refuse = async (i: number, error = provider === 'antigravity' ? signedOut() : new Error('It would not start.')) => {
    if (provider !== 'claude') { await announce(); await act(async () => { push.destroyed(ID); }); }
    await act(async () => { calls[i].reject(error); });
  };
  const sent = () => sends.map((a) => JSON.stringify(a)).filter((a) => /FIRST|SECOND/.test(a));
  const again = async () => {
    if (provider !== 'antigravity') { fireEvent.click(await screen.findByRole('button', { name: 'Try again' })); return; }
    await pressSignIn();
    await end(seam.endSignIn.length - 1, { phase: 'signed-in' });
  };
  const pick = async () => {
    // WHY wait (merge with master): the past chat first looks for its own last model (providers list/catalog, async),
    // and only with none usable does the pre-resume picker open.
    await screen.findByRole('button', { name: 'Resume' });
    await act(async () => { seam.pick({ runtime: 'native', providerId: 'local', modelId: 'm1' }); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Resume' })); });
  };
  const openAndSend = async (text = 'FIRST words') => {
    narrow = isNarrow;
    await mount();
    act(() => openPastChat(CHAT));
    await shown('past:past-1');
    type(text);
    await send();
    if (provider === 'native') await pick();
    await waitFor(() => expect(calls).toHaveLength(1));
  };

  it('one message, no trouble: sent once, its bubble once, the box empty', async () => {
    await openAndSend();
    await opens(0);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toContain('FIRST words');
    expect(box().value).toBe('');
    expect(document.body.textContent!.split('FIRST words')).toHaveLength(2);
  });

  it('refused: the words are back in the past chat, which is still on screen; nothing was sent', async () => {
    await openAndSend();
    await refuse(0);
    await shown('past:past-1');
    expect(box().value).toBe('FIRST words');
    expect(sent()).toHaveLength(0);
  });

  it('refused, refused again, then opened: the words are in the reopened chat, unsent', async () => {
    await openAndSend();
    await refuse(0);
    await again();
    await waitFor(() => expect(calls).toHaveLength(2));
    await refuse(1);
    expect(box().value).toBe('FIRST words');
    await again();
    await waitFor(() => expect(calls).toHaveLength(3));
    await opens(2);
    await waitFor(() => expect(box().value).toBe('FIRST words'));
    expect(sent()).toHaveLength(0);
  });

  it.each([['before', false], ['after', true]])('typed and sent again %s the announcement: kept in the box, through the opening', async (_when, announced) => {
    await openAndSend();
    if (announced) await announce();
    type('SECOND words');
    await send();
    expect(box().value).toBe('SECOND words');
    expect(await screen.findByText('This conversation is not ready to send yet. Your message is still here.')).toBeInTheDocument();
    await opens(0);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toContain('FIRST words');
    expect(box().value).toBe('SECOND words');
  });

  it('typed but not sent while it reopens, then refused: both are in the box, in the order written', async () => {
    await openAndSend();
    type('SECOND words');
    await refuse(0);
    expect(box().value).toBe('FIRST words\n\nSECOND words');
    await again();
    await waitFor(() => expect(calls).toHaveLength(2));
    await opens(1);
    await waitFor(() => expect(box().value).toBe('FIRST words\n\nSECOND words'));
    expect(sent()).toHaveLength(0);
  });

  it('another chat looked at meanwhile: the words still follow', async () => {
    await openAndSend();
    await refuse(0);
    act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); }); // leaves the past chat
    await waitFor(() => expect(box().value).toBe(''));
    await again();
    await waitFor(() => expect(calls).toHaveLength(2));
    await opens(1);
    await waitFor(() => expect(box().value).toBe('FIRST words'));
    expect(sent()).toHaveLength(0);
  });

  it('refused while a different chat is on screen: the words wait in the past chat', async () => {
    await openAndSend();
    await act(async () => { seam.select('open-1'); });
    await shown('open-1');
    await refuse(0);
    expect(box().value).toBe('');
    act(() => openPastChat(CHAT));
    await shown('past:past-1');
    await waitFor(() => expect(box().value).toBe('FIRST words'));
    expect(sent()).toHaveLength(0);
  });

  // The other refusal order: nothing was announced at all (a lost reply, or main refused before making the session).
  it('refused before any announcement: Try again still runs, and the words follow', async () => {
    await openAndSend();
    await act(async () => { calls[0].reject(provider === 'antigravity' ? signedOut() : new Error('It would not start.')); });
    expect(box().value).toBe('FIRST words');
    await again();
    await waitFor(() => expect(calls).toHaveLength(2));
    await opens(1);
    await waitFor(() => expect(box().value).toBe('FIRST words'));
    expect(screen.queryByText('Choose a model to resume with')).toBeNull();
    expect(sent()).toHaveLength(0);
  });

  const attach = async (path: string) => {
    const file = Object.assign(new File(['x'], path.split('/').pop()!), { path });
    (window.claude as any).dialog = proxied((window.claude as any).dialog, { pathForFile: () => path });
    await act(async () => { fireEvent.drop(box().closest('.input-bar-container')!, { dataTransfer: { types: ['Files'], files: [file] } }); });
    await screen.findByRole('button', { name: `Remove ${path.split('/').pop()}` });
  };
  const chips = () => screen.queryAllByRole('button', { name: /^Remove / }).map((b) => b.getAttribute('aria-label') ?? b.textContent);

  it('opened, but the message cannot go out: it is back in the box with its file, ahead of what was typed since', async () => {
    narrow = isNarrow;
    await mount();
    act(() => openPastChat(CHAT));
    await shown('past:past-1');
    type('FIRST words'); await attach('/p/one.png');
    await send();
    if (provider === 'native') await pick();
    await waitFor(() => expect(calls).toHaveLength(1));
    type('SECOND words'); await attach('/p/two.png');
    online = false;
    await opens(0);
    await waitFor(() => expect(box().value).toBe('FIRST words\n\nSECOND words'));
    expect(chips()).toEqual(['Remove one.png', 'Remove two.png']);
    expect(sent()).toHaveLength(0);
  });

  const showChat = async (id: string) => { await act(async () => { seam.select(id); }); await shown(id); };
  // The window loads again: nothing in memory survives, only what it saved. WHY not vi.resetModules: the mocked session list above would keep
  // the old copy of the app's contexts, so the one in-memory store involved is emptied instead.
  const reload = async (sessions: unknown[]) => {
    window.dispatchEvent(new Event('pagehide'));
    cleanup(); resetHeldMessages(); resetFloatingNotices(); seam.select = null;
    await mount({ sessions, keepStorage: true });
  };

  it('reloaded while it reopens, and the chat is open by then: both texts are in its box, unsent', async () => {
    await openAndSend();
    type('SECOND words');
    await reload([info()]);
    await showChat(ID);
    await waitFor(() => expect(box().value).toBe('FIRST words\n\nSECOND words'));
    await ready();
    expect(sent()).toHaveLength(0);
  });

  it('reloaded while it reopens, and the start is refused after that: both texts are back in the past chat', async () => {
    await openAndSend();
    type('SECOND words');
    await reload([info()]);
    await showChat(ID);
    await waitFor(() => expect(box().value).toBe('FIRST words\n\nSECOND words'));
    await act(async () => { push.destroyed(ID); });
    act(() => openPastChat(CHAT));
    await shown('past:past-1');
    await waitFor(() => expect(box().value).toBe('FIRST words\n\nSECOND words'));
    expect(sent()).toHaveLength(0);
  });

  it('reloaded before it reopened: both texts are in the past chat, unsent', async () => {
    await openAndSend();
    type('SECOND words');
    await reload([]);
    act(() => openPastChat(CHAT));
    await shown('past:past-1');
    await waitFor(() => expect(box().value).toBe('FIRST words\n\nSECOND words'));
    expect(calls).toHaveLength(1);
    expect(sent()).toHaveLength(0);
  });

  it('a message that went out is not saved as unsent: after a reload the box is empty', async () => {
    await openAndSend();
    await opens(0);
    await waitFor(() => expect(sent()).toHaveLength(1));
    await reload([info()]);
    await showChat(ID);
    expect(box().value).toBe('');
    expect(sent()).toHaveLength(1);
  });

  it.each([['opens', true], ['is refused', false]])('run again while a different past chat is on screen: typing there keeps that one on screen when the first %s', async (_how, works) => {
    await openAndSend();
    await refuse(0);
    act(() => openPastChat({ ...CHAT, sessionId: 'past-2', name: 'Second old chat' }));
    await shown('past:past-2');
    await again();
    await waitFor(() => expect(calls).toHaveLength(2));
    type('OTHER words');
    await announce();
    await shown('past:past-2');
    expect(box().value).toBe('OTHER words');
    if (works) {
      await answer(1);
      await shown('past:past-2');
      expect(box().value).toBe('OTHER words');
      await showChat(ID);
      await waitFor(() => expect(box().value).toBe('FIRST words'));
      return;
    }
    await act(async () => { push.destroyed(ID); });
    await act(async () => { calls[1].reject(new Error('It would not start.')); });
    await shown('past:past-2');
    expect(box().value).toBe('OTHER words');
  });
});

// Where Resume can be clicked. The chat takes the screen on the announcement, named "Resuming…", unless the person moved on since the click.
const PLACES = ['a conversation card', 'the side panel', 'the Resume list', 'the past chat itself', 'the model picker'] as const;
describe.each(CASES)('Resume clicked for a past %s chat, in %s', (provider, _width, isNarrow) => {
  const ID = provider === 'claude' ? 'desk-1' : 'past-1';
  const CHAT = { sessionId: 'past-1', name: 'Old chat', projectSlug: 'p', projectPath: '/past', provider: provider as any };
  const ROW = { id: 'past-1', title: 'Old chat', projectSlug: 'p', projectPath: '/past', provider } as any;
  const info = () => ({ ...agySession({ id: ID, name: 'Resuming…', cwd: '/past', provider }), ...(provider === 'claude' ? { resumeSessionId: 'past-1' } : {}) });
  const box = () => document.querySelector('form textarea') as HTMLTextAreaElement;
  const onScreen = (id: string) => waitFor(() => expect(document.querySelector(`[data-chat-session-id="${id}"]:not([aria-hidden="true"])`)).not.toBeNull());
  const announce = () => act(async () => { push.created(info()); });
  const answer = (i = 0) => act(async () => { calls[i].resolve(info()); });
  const pickModel = async () => {
    await screen.findByRole('button', { name: 'Resume' }); // the picker opens after the async model lookup (pick above)
    await act(async () => { seam.pick({ runtime: 'native', providerId: 'local', modelId: 'm1' }); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Resume' })); });
  };
  const binding = provider === 'native' ? { providerId: 'local', modelId: 'm1' } : undefined;
  const clicked = async (place: typeof PLACES[number], upTo = 1) => {
    if (place === 'a conversation card' || place === 'the model picker') {
      const card = render(<SessionRefActions conversation={ROW} />);
      await act(async () => { fireEvent.click(within(card.container).getByRole('button', { name: /resume/i })); });
      if (provider === 'native') await pickModel();
    } else if (place === 'the side panel') {
      await act(async () => { requestResume(ROW, { model: undefined, dangerous: false, binding } as any); });
    } else if (place === 'the Resume list') {
      await act(async () => { void seam.resume('past-1', 'p', '/past', undefined, false, false, provider, binding, 'Old chat'); });
    } else {
      act(() => openPastChat(CHAT));
      await onScreen('past:past-1');
      await act(async () => { fireEvent.input(box(), { target: { value: 'FIRST words' } }); });
      await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
      if (provider === 'native') await pickModel();
    }
    await waitFor(() => expect(calls).toHaveLength(upTo));
  };
  // Only a built-in chat has a picker in between.
  const places = PLACES.filter((p) => p !== 'the model picker' || provider === 'native');
  // The past chat's own tab is that chat already: it stays, with the message just sent, until the answer.
  const expected = (place: string) => (place === 'the past chat itself' ? 'past:past-1' : ID);
  beforeEach(() => { narrow = isNarrow; });

  it.each(places)('%s: it takes the screen on the announcement', async (place) => {
    await mount();
    await clicked(place);
    await announce();
    await onScreen(expected(place));
    if (expected(place) === ID) expect(document.body.textContent).toContain('Resuming…');
    await answer();
    await onScreen(ID);
  });

  it.each(places)('%s: after going to another chat it opens without taking the screen', async (place) => {
    await mount({ sessions: [agySession({ id: 'z-1', name: 'Another', provider: 'native' })] });
    await act(async () => { seam.select('open-1'); });
    await clicked(place);
    await act(async () => { seam.select('z-1'); });
    await onScreen('z-1');
    await announce();
    await answer();
    await onScreen('z-1');
    await act(async () => { seam.select(ID); });
    await onScreen(ID);
  });

  it.each(places.filter((p) => p !== 'the past chat itself'))('%s: after typing in the chat on screen it opens without taking it', async (place) => {
    await mount();
    await clicked(place);
    fireEvent.input(box(), { target: { value: 'still typing' } });
    await announce();
    await onScreen('open-1');
    await answer();
    await onScreen('open-1');
    expect(box().value).toBe('still typing');
  });

  it('a message sent from the past chat goes out once it has opened, even with another chat on screen', async () => {
    await mount();
    await clicked('the past chat itself');
    await act(async () => { seam.select('open-1'); });
    await onScreen('open-1');
    await announce(); await answer();
    await act(async () => { hook({ type: 'SessionStart', sessionId: ID, payload: {} }); });
    await waitFor(() => expect(sends.filter((a) => JSON.stringify(a).includes('FIRST'))).toHaveLength(1));
    expect(JSON.stringify(sends.at(-1))).toContain(ID);
    await onScreen('open-1');
    await act(async () => { seam.select(ID); });
    await onScreen(ID);
    expect(document.body.textContent!.split('FIRST words')).toHaveLength(2);
    expect(sends.filter((a) => JSON.stringify(a).includes('FIRST'))).toHaveLength(1);
  });

  it('gone elsewhere after the announcement: the answer does not bring the chat back', async () => {
    await mount();
    await clicked('a conversation card');
    await announce();
    await onScreen(ID);
    await act(async () => { seam.select('open-1'); });
    await onScreen('open-1');
    await answer();
    await onScreen('open-1');
  });

  // Every way an attempt ends without the chat opening. Whatever was remembered for it ends too: a later click is a click of its own.
  const refuse = async (i: number, error: Error) => {
    if (provider !== 'claude') { await announce(); await act(async () => { push.destroyed(ID); }); }
    await act(async () => { calls[i].reject(error); });
  };
  const signInEnds = async (phase: any) => { await refuse(0, signedOut()); await pressSignIn(); await end(0, phase); };
  const takeOver = (held: boolean) => { const c = window.claude as any; c.syncSpaces = proxied(c.syncSpaces, { leaseQuery: async () => ({ held, self: false, device: 'Desk' }) }); };
  const endings: Record<string, () => Promise<void>> = {
    'the start was refused': () => refuse(0, new Error('It would not start.')),
    'the chat was closed while it was opening': async () => {
      await announce();
      await act(async () => { push.destroyed(ID); });
      await act(async () => { calls[0].reject(new Error('Closed.')); });
    },
    ...(provider !== 'antigravity' ? {} : {
      'the first-use notice was declined': async () => {
        await act(async () => { calls[0].reject(new Error(formatAgyError('notice-required', 'not accepted', 'plugin'))); });
        fireEvent.click(within(await screen.findByRole('dialog', { name: AGY_NOTICE_TITLE })).getByRole('button', { name: 'Cancel' }));
        await act(async () => {});
        resetAgyNotice(); // accepted on another screen since: what this click does is the point here, not a second notice
      },
      'the sign-in was cancelled': () => signInEnds({ phase: 'idle' }),
      'the sign-in failed': () => signInEnds({ phase: 'failed', message: 'It said no.' }),
      'the sign-in timed out': () => signInEnds({ phase: 'failed', message: 'It took too long.' }),
      'the connection was down at the sign-in': () => signInEnds({ phase: 'offline' }),
      'the sign-in worked and the start was refused after it': async () => {
        await signInEnds({ phase: 'signed-in' });
        await waitFor(() => expect(calls).toHaveLength(2));
        await refuse(1, signedOut());
      },
    }),
  };
  it.each(Object.keys(endings))('%s, then much later from another chat: the new click takes the screen', async (ending) => {
    await mount({ sessions: [agySession({ id: 'z-1', name: 'Another', provider: 'native' })] });
    await act(async () => { seam.select('open-1'); });
    await clicked('a conversation card');
    await endings[ending]();
    const before = calls.length;
    await act(async () => { seam.select('z-1'); });
    await onScreen('z-1');
    fireEvent.input(box(), { target: { value: 'typed here' } });
    await clicked('the side panel', before + 1);
    await announce();
    await onScreen(ID);
    await answer(before);
    await onScreen(ID);
  });

  it('the question about another computer was declined, then much later from another chat: the new click takes the screen', async () => {
    await mount({ sessions: [agySession({ id: 'z-1', name: 'Another', provider: 'native' })] });
    await act(async () => { seam.select('open-1'); });
    takeOver(true);
    await act(async () => { requestResume(ROW, { dangerous: false, binding } as any); });
    fireEvent.click(await screen.findByRole('button', { name: 'Never mind' }));
    await act(async () => {});
    takeOver(false);
    await act(async () => { seam.select('z-1'); });
    await onScreen('z-1');
    fireEvent.input(box(), { target: { value: 'typed here' } });
    await clicked('the side panel');
    await announce();
    await onScreen(ID);
  });

  const elsewhere = agySession({ id: 'phone-1', name: 'From the phone', provider: 'native' });
  it('a chat that appears by itself meanwhile does not count as moving on', async () => {
    await mount();
    await clicked('a conversation card');
    await act(async () => { push.created(elsewhere); });
    await onScreen('phone-1');
    await announce();
    await onScreen(ID);
    await answer();
    await onScreen(ID);
  });

  it('two that appear in the same moment do not count either', async () => {
    await mount();
    await clicked('a conversation card');
    await act(async () => { push.created(elsewhere); push.created({ ...elsewhere, id: 'phone-2' }); });
    await onScreen('phone-2');
    await announce();
    await onScreen(ID);
  });

  it('a new chat the person starts here meanwhile does count', async () => {
    await mount();
    await clicked('a conversation card');
    await start('/new', 'antigravity');
    const fresh = agySession({ id: 'new-1', name: 'New one' });
    await act(async () => { push.created(fresh); });
    await onScreen('new-1');
    await announce();
    await onScreen('new-1');
    await act(async () => { calls[1].resolve(fresh); });
    await answer();
    await onScreen('new-1');
  });

  it('both announced only after the person started a new chat: the new one keeps the screen', async () => {
    await mount();
    await clicked('a conversation card');
    await start('/new', 'antigravity');
    const fresh = agySession({ id: 'new-1', name: 'New one' });
    await announce();
    await act(async () => { push.created(fresh); });
    await onScreen('new-1');
    await act(async () => { calls[1].resolve(fresh); });
    await answer();
    await onScreen('new-1');
  });

  it('a second message typed in its own past chat, then a chat appearing by itself, is not moving on', async () => {
    await mount();
    await clicked('the past chat itself');
    fireEvent.input(box(), { target: { value: 'SECOND words' } });
    await act(async () => { push.created(elsewhere); });
    await onScreen('phone-1');
    await announce();
    await answer();
    await onScreen(ID);
    await waitFor(() => expect(box().value).toBe('SECOND words'));
  });

  // The phone with nothing running: its last past chat is on screen when another one is resumed.
  it.each([['another past chat', 'past-2'], ['that same past chat', 'past-1']])('from the side panel with %s on screen: it takes the screen, and a refusal gives the typed words back', async (_what, shownId) => {
    await mount();
    act(() => openPastChat({ ...CHAT, sessionId: shownId }));
    await onScreen(`past:${shownId}`);
    fireEvent.input(box(), { target: { value: 'unsent here' } });
    await clicked('the side panel');
    await announce();
    await onScreen(ID);
    if (provider === 'claude') { // announced means started: there is no refusal after it
      await answer();
      await onScreen(ID);
      if (shownId === 'past-1') await waitFor(() => expect(box().value).toBe('unsent here'));
      return;
    }
    await act(async () => { push.destroyed(ID); });
    await act(async () => { calls[0].reject(new Error('It would not start.')); });
    act(() => openPastChat({ ...CHAT, sessionId: shownId }));
    await onScreen(`past:${shownId}`);
    await waitFor(() => expect(box().value).toBe('unsent here'));
  });
});

// Another computer holds the chat: the question is asked while the message already waits.
describe('a past chat another computer holds', () => {
  const CHAT = { sessionId: 'past-1', name: 'Old chat', projectSlug: 'p', projectPath: '/past', provider: 'claude' as const };
  const box = () => document.querySelector('form textarea') as HTMLTextAreaElement;
  const sendWhileHeld = async () => {
    await mount();
    const c = window.claude as any;
    c.syncSpaces = proxied(c.syncSpaces, { leaseQuery: async () => ({ held: true, self: false, device: 'Desk' }) });
    act(() => openPastChat(CHAT));
    await waitFor(() => expect(document.querySelector('[data-chat-session-id="past:past-1"]')).not.toBeNull());
    fireEvent.change(box(), { target: { value: 'FIRST words' } });
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
    fireEvent.change(box(), { target: { value: 'SECOND words' } });
  };

  it('left there: both texts are back in the past chat, in order', async () => {
    await sendWhileHeld();
    fireEvent.click(await screen.findByRole('button', { name: 'Never mind' }));
    await waitFor(() => expect(box().value).toBe('FIRST words\n\nSECOND words'));
    expect(calls).toHaveLength(0);
  });

  it('taken over: both texts wait in the new tab, in order, unsent', async () => {
    await sendWhileHeld();
    fireEvent.click(await screen.findByRole('button', { name: 'Take over' }));
    await waitFor(() => expect(document.querySelector('[data-chat-session-id="past:past-1"]')).toBeNull());
    await waitFor(() => expect(box().value).toBe('FIRST words\n\nSECOND words'));
    expect(sends).toHaveLength(0);
  });
});

// A family picked on an unopened chat's chip applies to that one continue: the past tab's id is reused, so
// a pick left behind would return and overwrite a choice made live in between.
describe('a family picked on an unopened Antigravity chat', () => {
  const CHAT = { sessionId: 'past-1', name: 'Old chat', projectSlug: 'p', projectPath: '/past', provider: 'antigravity' as const };
  const info = () => agySession({ id: 'past-1', name: CHAT.name, cwd: '/past' });
  const box = () => document.querySelector('form textarea') as HTMLTextAreaElement;
  const shown = (id: string) => waitFor(() => expect(document.querySelector(`[data-chat-session-id="${id}"]:not([aria-hidden="true"])`)).not.toBeNull());
  const openAndSend = async (text: string, family?: string) => {
    act(() => openPastChat(CHAT));
    await shown('past:past-1');
    if (family) {
      await act(async () => { fireEvent.click(document.querySelector('[data-model-chip]')!); });
      await waitFor(() => expect(seam.pick).toBeTypeOf('function'));
      await act(async () => { seam.pick({ runtime: 'antigravity', modelId: family }); });
    }
    fireEvent.input(box(), { target: { value: text } });
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
  };

  it('is used for that continue only: opened unopened again later, the chat resumes on its saved family', async () => {
    await mount();
    seam.pick = null;
    await openAndSend('FIRST words', 'gemini-4-carbon');
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].args).toMatchObject({ provider: 'antigravity', resumeSessionId: 'past-1', model: 'gemini-4-carbon' });
    await act(async () => { push.created(info()); });
    await act(async () => { calls[0].resolve(info()); });
    await shown('past-1');
    // Closed, then opened from the menu again, unopened: no pick is carried over.
    await act(async () => { push.destroyed('past-1'); });
    await openAndSend('SECOND words');
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].args.model).toBeUndefined();
    expect(calls[1].args.effort).toBeUndefined();
  });
});

// A Claude pick on an unopened chat also sets the chip's model under the tab id; left unsent it must not
// show on a later open. The later open has a model the app cannot name, exposing a leftover.
describe('a Claude model picked on an unopened chat, then left unsent', () => {
  const CHAT = { sessionId: 'past-1', name: 'Old chat', projectSlug: 'p', projectPath: '/past', provider: 'claude' as const };
  const shown = (id: string) => waitFor(() => expect(document.querySelector(`[data-chat-session-id="${id}"]:not([aria-hidden="true"])`)).not.toBeNull());
  const chip = () => document.querySelector('[data-model-chip]')?.textContent ?? '';
  it('is not on the chip when the chat is opened unopened again', async () => {
    await mount();
    act(() => openPastChat({ ...CHAT, lastUsedModel: { modelId: 'sonnet', providerType: 'anthropic', providerLabel: 'Anthropic' } } as any));
    await shown('past:past-1');
    await waitFor(() => expect(chip()).toMatch(/Sonnet/));
    seam.pick = null;
    await act(async () => { fireEvent.click(document.querySelector('[data-model-chip]')!); });
    await waitFor(() => expect(seam.pick).toBeTypeOf('function'));
    await act(async () => { seam.pick({ runtime: 'claude', alias: 'opus' }); });
    await waitFor(() => expect(chip()).toMatch(/Opus/));
    // Left for another chat without sending: the pick is dropped.
    await act(async () => { seam.select('open-1'); });
    await shown('open-1');
    act(() => openPastChat({ ...CHAT, lastUsedModel: { modelId: 'some-model-the-app-cannot-name', providerType: 'anthropic', providerLabel: 'Anthropic' } } as any));
    await shown('past:past-1');
    await act(async () => {});
    expect(chip()).not.toMatch(/Opus/);
  });
});

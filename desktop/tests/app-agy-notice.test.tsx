// @vitest-environment jsdom
// The REAL App: the first-use notice before an Antigravity chat starts or reopens, and what happens to the words already typed.
import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
// The header hands App's own "start a chat" to the session list; the tests call that instead of walking the form (agy-create-flow walks it).
const seam = vi.hoisted(() => ({ create: null as any }));
vi.mock('../src/renderer/components/SessionStrip', async (importOriginal) => {
  const real = await importOriginal<any>(); const Real = real.default;
  return { ...real, default: (props: any) => { seam.create = props.onCreateSession; return <Real {...props} />; } };
});

import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { agySession, mountAgyApp } from './helpers/mount-agy-app';
import { formatAgyError } from '../src/shared/agy-errors';
import { AGY_NOTICE_TITLE } from '../src/shared/agy-notice';
import { answerAgyNotice, resetAgyNotice } from '../src/renderer/state/agy-notice';
import { getFloatingNotices, resetFloatingNotices } from '../src/renderer/state/floating-notices';
import { addToStoredDraft, readComposerDraft } from '../src/renderer/components/composer-draft-recovery';
import { openPastChat } from '../src/renderer/state/past-chat-reader';

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();

let calls: any[];
let needed: boolean;
let pushed: boolean | null;
let signedIn: boolean;
beforeEach(() => {
  calls = []; needed = true; pushed = null; signedIn = true; resetAgyNotice(); seam.create = null;
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as any;
});
afterEach(() => { cleanup(); resetFloatingNotices(); resetAgyNotice(); delete (window as any).matchMedia; });

const proxied = (target: any, over: Record<string, unknown>) => new Proxy(target, { get: (t, k) => (k in over ? over[k as string] : Reflect.get(t, k)) });
/** `create` answers as main does: refused until some start carries the acceptance, which then counts for every later one. */
const mount = async (sessions: unknown[] = [agySession({ id: 'open-1', name: 'Open chat' })], buddy = false, before?: () => void) => {
  await mountAgyApp({ sessions, buddy, beforeRender: () => {
    const c = window.claude as any;
    c.session = proxied(c.session, { create: async (args: any) => {
      calls.push(args);
      if (args.agyNoticeAccepted) needed = false;
      if (needed) throw new Error(formatAgyError('notice-required', 'not accepted', 'plugin'));
      if (!signedIn) throw new Error(formatAgyError('auth-required', 'Authentication required', ''));
      return agySession({ id: args.resumeSessionId ?? `new-${calls.length}`, cwd: args.cwd });
    } });
    c.on = proxied(c.on, { statusData: (cb: any) => { if (pushed !== null) cb({ agyNotice: { needed: pushed, plugin: true } }); return () => {}; } });
    before?.();
  } });
  if (sessions.length) await waitFor(() => expect(seam.create).not.toBeNull()); // no chat, no header
  await act(async () => {});
};
const notice = () => screen.findByRole('dialog', { name: AGY_NOTICE_TITLE });
const answer = async (name: string) => { fireEvent.click(within(await notice()).getByRole('button', { name })); await act(async () => {}); };
const start = () => act(async () => { void seam.create('/agy', false, 'm1', 'antigravity'); });
const PICKED = { name: 'Thesis', path: '/home/you/projects/thesis' };
const folder = () => screen.getByText('Project folder').parentElement!.querySelector('button')!;
/** Another folder and an Antigravity model, in whichever new-chat form is open. Returns its start button. */
const fillIn = async () => {
  await screen.findByText('Project folder');
  await waitFor(() => expect(folder()).not.toHaveTextContent('Select folder')); // the form first takes its saved folder
  fireEvent.click(folder());
  fireEvent.click(await screen.findByText(PICKED.path));
  fireEvent.click((await screen.findAllByRole('button', { name: 'Model' }))[0]);
  fireEvent.click((await screen.findAllByRole('button', { name: /^Gemini 4 Neon/ }))[0]);
  const go = () => screen.getByRole('button', { name: /^(Create|Start) session$/ });
  await waitFor(() => expect(go()).toBeEnabled());
  return go;
};
const filledIn = async () => {
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Model' })[0]).toHaveTextContent('Gemini 4 Neon'));
  expect(folder()).toHaveTextContent(PICKED.name);
};
const nothingOpened = () => { expect(document.body.textContent).not.toContain('was not accepted'); expect(getFloatingNotices().needsYou).toEqual([]); expect(screen.queryByRole('dialog', { name: AGY_NOTICE_TITLE })).toBeNull(); };

it.each([['told beforehand', true], ['not told yet', null]])('a new chat (the screen was %s): Cancel starts nothing and shows no error; a later Continue starts it, and later chats are not asked', async (_name, told) => {
  pushed = told;
  await mount();
  await start();
  await answer('Cancel');
  expect(calls.filter((c) => c.agyNoticeAccepted)).toEqual([]);
  nothingOpened();
  await start();
  await answer('Continue');
  await waitFor(() => expect(needed).toBe(false));
  expect(calls.at(-1)).toMatchObject({ cwd: '/agy', model: 'm1', provider: 'antigravity', agyNoticeAccepted: true });
  await start();
  expect(calls.at(-1).agyNoticeAccepted).toBeUndefined();
  nothingOpened();
});

// Not told yet = every app launch until the first status push, and every reloaded window.
it.each([['told beforehand', true], ['not told yet', null]])('the welcome form (%s): Cancel brings the form back as it was filled in, with no error', async (_name, told) => {
  pushed = told;
  await mount([]);
  fireEvent.click(await screen.findByRole('button', { name: 'New session' }));
  const go = await fillIn();
  fireEvent.click(go());
  await answer('Cancel');
  expect(calls.filter((c) => c.agyNoticeAccepted)).toEqual([]);
  nothingOpened();
  await filledIn();
  expect(document.body.textContent).not.toMatch(/Try again|Starting/);
  fireEvent.click(go());
  await answer('Continue');
  await waitFor(() => expect(calls.at(-1)).toMatchObject({ cwd: PICKED.path, model: 'gemini-4-neon', provider: 'antigravity', agyNoticeAccepted: true }));
});

// No chat is open yet, so the failed start is drawn on the empty screen itself.
it('the very first chat, signed out: the notice, then the sign-in, then the chat as it was filled in, each asked once', async () => {
  signedIn = false;
  await mount([]);
  const c = window.claude as any;
  c.antigravity = proxied(c.antigravity, { status: async () => ({ state: signedIn ? 'signed-in' : 'signed-out' }), signIn: async () => { signedIn = true; return true; } });
  fireEvent.click(await screen.findByRole('button', { name: 'New session' }));
  const go = await fillIn();
  fireEvent.click(go());
  await notice();
  expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull();
  await answer('Continue');
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in with Google' }));
  await waitFor(() => expect(calls).toHaveLength(3), { timeout: 10_000 });
  expect(calls.map((a) => !!a.agyNoticeAccepted)).toEqual([false, true, false]);
  expect(calls[2]).toMatchObject({ cwd: PICKED.path, model: 'gemini-4-neon', provider: 'antigravity' });
  nothingOpened();
});

// The buddy's window never hears beforehand: only the main one listens to the status push.
it.each([['the main window, told beforehand', true, false], ['the main window, not told yet', null, false], ["the buddy's window", null, true]])("the session strip's form (%s): Cancel brings it back as it was filled in, and the open chat keeps its words and files", async (_name, told, buddy) => {
  pushed = told;
  await mount(undefined, buddy);
  act(() => addToStoredDraft('open-1', { text: 'HALF written', attachments: ['/p/notes.txt'] }));
  fireEvent.click(await screen.findByLabelText('All sessions'));
  fireEvent.click(await screen.findByText('New session'));
  const go = await fillIn();
  fireEvent.click(go());
  await answer('Cancel');
  nothingOpened();
  await filledIn();
  expect(readComposerDraft('composer:open-1')).toMatchObject({ text: 'HALF written', attachments: ['/p/notes.txt'] });
  fireEvent.click(go());
  await answer('Continue');
  await waitFor(() => expect(calls.at(-1)).toMatchObject({ cwd: PICKED.path, model: 'gemini-4-neon', provider: 'antigravity', agyNoticeAccepted: true }));
});

// The floating window with no chat open: its own form, which stays on screen while the notice asks.
it('the floating window\'s empty screen: Cancel leaves the form as it was filled in, with no error', async () => {
  await mount([], true);
  fireEvent.click(await screen.findByRole('button', { name: 'New session' }));
  const go = await fillIn();
  fireEvent.click(go());
  await answer('Cancel');
  nothingOpened();
  await filledIn();
  expect(go()).toBeEnabled();
  expect(calls.filter((c) => c.agyNoticeAccepted)).toEqual([]);
  fireEvent.click(go());
  await answer('Continue');
  await waitFor(() => expect(calls.at(-1)).toMatchObject({ cwd: PICKED.path, model: 'gemini-4-neon', provider: 'antigravity', agyNoticeAccepted: true }));
});

// Create a page, Build a theme and Ask Your Assistant all open this one window; a comment's request is the way in that needs no other screen.
it('the form behind Create a page, Build a theme and Ask Your Assistant: the notice draws above it, and Cancel gives it back with its message', async () => {
  pushed = true;
  await mount();
  act(() => { window.dispatchEvent(new CustomEvent('youcoded:ask-in-new-session', { detail: { cwd: '/tmp/project', initialInput: 'Work through these comments' } })); });
  const form = await screen.findByRole('dialog', { name: 'Ask your assistant' });
  const go = await fillIn();
  await filledIn();
  fireEvent.click(go());
  // WHY the numbers: behind the form, the notice cannot be reached and the form's own buttons are off while it waits.
  const height = (el: HTMLElement) => { let z = 0; for (let n: HTMLElement | null = el; n; n = n.parentElement) z = Math.max(z, Number(n.style.zIndex) || 0); return z; };
  expect(height(await notice())).toBeGreaterThan(height(form));
  fireEvent.keyDown(document.body, { key: 'Escape' }); // the top window's Cancel, and only that window's
  await waitFor(() => expect(screen.queryByRole('dialog', { name: AGY_NOTICE_TITLE })).toBeNull());
  expect(calls).toEqual([]);
  expect(screen.getByRole('dialog', { name: 'Ask your assistant' })).toBeInTheDocument();
  await filledIn();
  fireEvent.click(go());
  await answer('Continue');
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]).toMatchObject({ cwd: PICKED.path, model: 'gemini-4-neon', provider: 'antigravity', agyNoticeAccepted: true, initialInput: 'Work through these comments' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Ask your assistant' })).toBeNull()); // the new chat is what shows
});

// The Tab key still reaches the form behind the notice.
it.each([['another model is picked', true], ['the form is closed', false]])('%s while the notice waits: Continue starts nothing by itself', async (_name, kept) => {
  pushed = true;
  await mount([], true);
  fireEvent.click(await screen.findByRole('button', { name: 'New session' }));
  const go = await fillIn();
  fireEvent.click(go());
  await notice();
  if (kept) {
    fireEvent.click(screen.getByRole('button', { name: 'Model' }));
    fireEvent.click((await screen.findAllByRole('button', { name: /^Orchestrator \(Neon\)/ }))[0]);
  } else cleanup();
  if (kept) await answer('Continue'); else await act(async () => { answerAgyNotice(true); });
  expect(calls.filter((c) => c.agyNoticeAccepted)).toEqual([]);
  if (!kept) return;
  nothingOpened();
  fireEvent.click(go());
  await waitFor(() => expect(calls.at(-1)).toMatchObject({ provider: 'antigravity', agyNoticeAccepted: true })); // asked once only
  expect(calls.at(-1).model).not.toBe('gemini-4-neon');
});

describe('the welcome screen', () => {
  const at = (over: Record<string, unknown>) => ({ currentStep: 'AUTHENTICATE', prerequisites: [], overallProgress: 100, statusMessage: '', authMode: 'none', authComplete: false, ...over });
  const SAVED = { 'youcoded-runtime-default': 'native', 'youcoded-last-binding': JSON.stringify({ providerId: 'chatgpt', modelId: 'gpt-5' }) };
  const setup = async (account: string) => {
    let say!: (s: unknown) => void;
    const startAuth = vi.fn();
    const clear = vi.fn(async () => undefined);
    await mount([], false, () => {
      const c = window.claude as any;
      for (const [key, value] of Object.entries(SAVED)) localStorage.setItem(key, value);
      c.defaults = proxied(c.defaults, { set: clear });
      c.firstRun = proxied(c.firstRun, { getState: async () => at({}), onStateChanged: (cb: any) => { say = cb; return cb; }, startAuth });
      c.antigravity = proxied(c.antigravity, { status: async () => ({ state: account }) });
    });
    fireEvent.click((await screen.findByText('A plan you already pay for')).closest('button')!);
    return { startAuth, clear, say: (over: Record<string, unknown>) => act(async () => { say(at(over)); }) };
  };

  it.each([['Use Antigravity', 'signed-in'], ['Log in with Google Antigravity', 'signed-out']])('"%s": the notice, then the sign-in if needed, then the chat, which is not asked again', async (button, account) => {
    pushed = true;
    const { startAuth, clear, say } = await setup(account);
    fireEvent.click(await screen.findByText(button));
    await answer('Cancel');
    expect(startAuth).not.toHaveBeenCalled();
    nothingOpened();
    expect(screen.getByText('Log in with Claude')).toBeInTheDocument(); // every choice is still there to press
    for (const [key, value] of Object.entries(SAVED)) expect(localStorage.getItem(key)).toBe(value); // a cancelled choice gives up nothing saved
    expect(clear).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(button));
    expect(startAuth).not.toHaveBeenCalled();
    await answer('Continue');
    expect(startAuth).toHaveBeenCalledTimes(1);
    expect(startAuth).toHaveBeenCalledWith('antigravity');
    if (account === 'signed-out') {
      await say({ authMode: 'antigravity' });
      expect(await screen.findByText(/Finish signing in to Antigravity there/)).toBeInTheDocument();
    }
    await say({ currentStep: 'COMPLETE', authMode: 'antigravity', authComplete: true });
    await screen.findByLabelText('Settings', {}, { timeout: 15_000 });
    expect(calls).toEqual([]);
    const start = /^(Start|Create) session$/;
    if (!screen.queryByRole('button', { name: start })) fireEvent.click((await screen.findAllByRole('button', { name: /^New session$/i })).at(-1)!);
    await waitFor(() => expect(screen.getByRole('button', { name: start })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: start }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ provider: 'antigravity', agyNoticeAccepted: true });
    nothingOpened();
  });
});

describe('a past chat written to', () => {
  const CHAT = { sessionId: 'past-1', name: 'Old chat', projectSlug: 'p', projectPath: '/past', provider: 'antigravity' as const };
  const box = () => document.querySelector('form textarea') as HTMLTextAreaElement;
  it('Cancel gives the words and files back and sends nothing; Continue reopens the chat', async () => {
    await mount();
    act(() => { addToStoredDraft('past:past-1', { text: '', attachments: ['/p/notes.txt'] }); openPastChat(CHAT); });
    await waitFor(() => expect(document.querySelector('[data-chat-session-id="past:past-1"]:not([aria-hidden="true"])')).not.toBeNull());
    fireEvent.change(box(), { target: { value: 'FIRST words' } });
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
    await answer('Cancel');
    await waitFor(() => expect(box().value).toBe('FIRST words'));
    expect(document.body.textContent).toContain('notes.txt');
    nothingOpened();
    expect(needed).toBe(true);
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
    await answer('Continue');
    await waitFor(() => expect(calls.at(-1)).toMatchObject({ resumeSessionId: 'past-1', agyNoticeAccepted: true }));
  });
});

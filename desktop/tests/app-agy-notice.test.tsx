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
import { resetAgyNotice } from '../src/renderer/state/agy-notice';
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
const mount = async (sessions: unknown[] = [agySession({ id: 'open-1', name: 'Open chat' })], buddy = false) => {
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
const nothingOpened = () => { expect(getFloatingNotices().needsYou).toEqual([]); expect(screen.queryByRole('dialog', { name: AGY_NOTICE_TITLE })).toBeNull(); };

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

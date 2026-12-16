// @vitest-environment jsdom
// The REAL App: an Antigravity chat that could not start or reopen because nobody is signed in, and what runs again after the sign-in.
import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
// The header hands App's own "start a chat" to the session list; the tests call that instead of walking the form.
const seam = vi.hoisted(() => ({ create: null as any, endSignIn: [] as Array<(end: any) => void> }));
vi.mock('../src/renderer/components/SessionStrip', async (importOriginal) => {
  const real = await importOriginal<any>(); const Real = real.default;
  return { ...real, default: (props: any) => { seam.create = props.onCreateSession; return <Real {...props} />; } };
});
// The browser part is tested in agy-sign-in.test.tsx; here each sign-in ends when the test says so.
vi.mock('../src/renderer/state/provider-sign-in-store', async (importOriginal) => ({
  ...(await importOriginal<any>()), signInAndWait: () => new Promise((resolve) => { seam.endSignIn.push(resolve); }),
}));

import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { agySession, mountAgyApp } from './helpers/mount-agy-app';
import { formatAgyError } from '../src/shared/agy-errors';
import { resetFloatingNotices } from '../src/renderer/state/floating-notices';
import { openPastChat } from '../src/renderer/state/past-chat-reader';

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();

type Call = { args: any; resolve: (info: any) => void; reject: (e: Error) => void };
let calls: Call[];
let narrow = false;
let sends: any[];
beforeEach(() => {
  calls = []; sends = []; seam.endSignIn = []; narrow = false;
  window.matchMedia = ((q: string) => ({ matches: narrow && /max-width/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as any;
});
afterEach(() => { cleanup(); resetFloatingNotices(); delete (window as any).matchMedia; });

const proxied = (target: any, over: Record<string, unknown>) => new Proxy(target, { get: (t, k) => (k in over ? over[k as string] : Reflect.get(t, k)) });
const mount = async () => {
  await mountAgyApp({ sessions: [agySession({ id: 'open-1', name: 'Open chat' })], beforeRender: () => {
    const c = window.claude as any;
    c.session = proxied(c.session, {
      create: (args: any) => new Promise((resolve, reject) => { calls.push({ args, resolve, reject }); }),
      sendInput: (...a: any[]) => { sends.push(a); },
    });
    c.native = proxied(c.native, { send: async (...a: any[]) => { sends.push(a); return { status: 'sent' }; } });
  } });
  await waitFor(() => expect(document.querySelector('[data-chat-session-id="open-1"]')).not.toBeNull());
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

describe.each([['a wide window', false], ['a phone-width window', true]])('a message typed into a past chat that is signed out, in %s', (_name, isNarrow) => {
  const CHAT = { sessionId: 'past-agy', name: 'Old Antigravity chat', projectSlug: 'p', projectPath: '/past', provider: 'antigravity' as any };
  const box = () => screen.getAllByRole('textbox').find((b) => b.tagName === 'TEXTAREA' && b.closest('form')) as HTMLTextAreaElement;
  const resumed = () => ({ ...agySession({ id: 'past-agy', name: CHAT.name, cwd: '/past' }), resumeSessionId: 'past-agy' });
  const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
  const send = () => act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
  const failOnce = async () => {
    narrow = isNarrow;
    await mount();
    act(() => openPastChat(CHAT));
    await waitFor(() => expect(box()).toBeTruthy());
    type('keep these words');
    await send();
    await waitFor(() => expect(calls).toHaveLength(1));
    await fail(0);
    await waitFor(() => expect(box().value).toBe('keep these words'));
  };
  // Each message is in exactly one place: sent, or in the box.
  const sentWords = () => sends.filter((a) => JSON.stringify(a).includes('these words'));

  it('is in the reopened chat\'s box after the sign-in, unsent', async () => {
    await failOnce();
    await pressSignIn();
    await end(0, { phase: 'signed-in' });
    await waitFor(() => expect(calls).toHaveLength(2));
    await act(async () => { calls[1].resolve(resumed()); });
    await waitFor(() => expect(document.querySelector('[data-chat-session-id="past-agy"]:not([aria-hidden="true"])')).not.toBeNull());
    await waitFor(() => expect(box().value).toBe('keep these words'));
    expect(sentWords()).toHaveLength(0);
  });

  it('sent again while the retry is running, it goes out exactly once and leaves the box empty', async () => {
    await failOnce();
    await pressSignIn();
    await end(0, { phase: 'signed-in' });
    await waitFor(() => expect(calls).toHaveLength(2));
    await send();
    await act(async () => { calls[1].resolve(resumed()); });
    await waitFor(() => expect(sentWords()).toHaveLength(1));
    expect(box().value).toBe('');
    expect(calls).toHaveLength(2);
  });

  it('follows along when another chat was looked at meanwhile', async () => {
    await failOnce();
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); }); // leaves the past chat
    await waitFor(() => expect(box().value).toBe(''));
    await pressSignIn();
    await end(0, { phase: 'signed-in' });
    await waitFor(() => expect(calls).toHaveLength(2));
    await act(async () => { calls[1].resolve(resumed()); });
    await waitFor(() => expect(box().value).toBe('keep these words'));
    expect(sentWords()).toHaveLength(0);
  });

  it('a second message sent while the chat is still reopening comes back to the box instead of vanishing', async () => {
    narrow = isNarrow;
    await mount();
    act(() => openPastChat(CHAT));
    await waitFor(() => expect(box()).toBeTruthy());
    type('first of these words'); await send();
    await waitFor(() => expect(calls).toHaveLength(1));
    type('second of these words'); await send();
    await waitFor(() => expect(box().value).toBe('second of these words'));
    await act(async () => { calls[0].resolve(resumed()); });
    await waitFor(() => expect(sentWords()).toHaveLength(1));
    expect(JSON.stringify(sentWords())).toContain('first of these words');
  });

  it('stays in the past chat\'s box when the retry fails too', async () => {
    await failOnce();
    await pressSignIn();
    await end(0, { phase: 'signed-in' });
    await waitFor(() => expect(calls).toHaveLength(2));
    await fail(1);
    expect(box().value).toBe('keep these words');
    expect(await screen.findByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
    expect(sentWords()).toHaveLength(0);
  });
});

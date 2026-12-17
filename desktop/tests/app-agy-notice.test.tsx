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
import { openPastChat } from '../src/renderer/state/past-chat-reader';

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();

let calls: any[];
let needed: boolean;
let pushed: boolean | null;
beforeEach(() => {
  calls = []; needed = true; pushed = null; resetAgyNotice(); seam.create = null;
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as any;
});
afterEach(() => { cleanup(); resetFloatingNotices(); resetAgyNotice(); delete (window as any).matchMedia; });

const proxied = (target: any, over: Record<string, unknown>) => new Proxy(target, { get: (t, k) => (k in over ? over[k as string] : Reflect.get(t, k)) });
/** `create` answers as main does: refused until some start carries the acceptance, which then counts for every later one. */
const mount = async (sessions: unknown[] = [agySession({ id: 'open-1', name: 'Open chat' })]) => {
  await mountAgyApp({ sessions, beforeRender: () => {
    const c = window.claude as any;
    c.session = proxied(c.session, { create: async (args: any) => {
      calls.push(args);
      if (args.agyNoticeAccepted) needed = false;
      if (needed) throw new Error(formatAgyError('notice-required', 'not accepted', 'plugin'));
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

it.each([['told beforehand', true], ['not told yet', null]])('the welcome form (%s): Cancel leaves no error; asked beforehand, the form stays as filled in', async (_name, told) => {
  pushed = told;
  await mount([]);
  fireEvent.click(await screen.findByRole('button', { name: 'New session' }));
  fireEvent.click((await screen.findAllByRole('button', { name: 'Model' }))[0]);
  fireEvent.click((await screen.findAllByRole('button', { name: /^Gemini 4 Neon/ }))[0]);
  const go = () => screen.queryByRole('button', { name: /^(Create|Start) session$/ });
  await waitFor(() => expect(go()).toBeEnabled());
  fireEvent.click(go()!);
  await answer('Cancel');
  expect(calls.filter((c) => c.agyNoticeAccepted)).toEqual([]);
  expect(document.body.textContent).not.toMatch(/Try again|Starting/);
  nothingOpened();
  if (!told) return;
  expect(screen.getAllByRole('button', { name: 'Model' })[0]).toHaveTextContent(/Gemini 4/);
  fireEvent.click(go()!);
  await answer('Continue');
  await waitFor(() => expect(calls.at(-1)).toMatchObject({ provider: 'antigravity', agyNoticeAccepted: true }));
});

describe('a past chat written to', () => {
  const CHAT = { sessionId: 'past-1', name: 'Old chat', projectSlug: 'p', projectPath: '/past', provider: 'antigravity' as const };
  const box = () => document.querySelector('form textarea') as HTMLTextAreaElement;
  it('Cancel gives the words back and sends nothing; Continue reopens the chat', async () => {
    await mount();
    act(() => openPastChat(CHAT));
    await waitFor(() => expect(document.querySelector('[data-chat-session-id="past:past-1"]:not([aria-hidden="true"])')).not.toBeNull());
    fireEvent.change(box(), { target: { value: 'FIRST words' } });
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
    await answer('Cancel');
    await waitFor(() => expect(box().value).toBe('FIRST words'));
    nothingOpened();
    expect(needed).toBe(true);
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); });
    await answer('Continue');
    await waitFor(() => expect(calls.at(-1)).toMatchObject({ resumeSessionId: 'past-1', agyNoticeAccepted: true }));
  });
});

// @vitest-environment jsdom
// App's side of the in-app quit warning, with fake window.claude.window close-request members set in
// `beforeMount` (App subscribes once at mount): a request shows QuitSessionsPrompt with its count, and a
// cancel for the same requestId clears it.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { act, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

// jsdom has no xterm renderer: without these fakes every TerminalView hits its ErrorBoundary and the mount
// refuses.
vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
// The mount's last step reads `lastVisible`, which only this probe wrapper fills.
vi.mock('../src/renderer/components/ChatView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'chat') };
});
vi.mock('../src/renderer/components/TerminalView', async (importOriginal) => {
  const real = await importOriginal<any>();
  return { ...real, default: (await import('./helpers/busy-app-probes')).probe(real.default, 'terminal') };
});

import { mountBusyApp, FAKE_TIMERS, type BusyApp } from './helpers/busy-app';

const WARM_IMPORT_BUDGET_MS = 120_000;
beforeAll(async () => { await import('../src/renderer/App'); }, WARM_IMPORT_BUDGET_MS);

type CloseRequest = { requestId: string; sessions: number };
type Cancelled = { requestId: string };

let app: BusyApp;
let fireCloseRequest: (req: CloseRequest) => void;
let fireCancelled: (payload: Cancelled) => void;
let answers: unknown[];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
  let onCloseRequestCb: ((req: CloseRequest) => void) | undefined;
  let onCancelledCb: ((payload: Cancelled) => void) | undefined;
  answers = [];
  app = await mountBusyApp({
    // Two sessions only so the mount's final switch through the All Sessions menu works.
    sessions: 2,
    // The mock shim's namespaces are a caching Proxy with no `set` trap, so assigning one member is silently
    // lost. Replace the whole `window` namespace; getId is forwarded because App reads it at boot.
    beforeMount: (claude) => {
      const realGetId = claude.window.getId.bind(claude.window);
      claude.window = {
        getId: realGetId,
        onCloseRequest: (cb: (req: CloseRequest) => void) => { onCloseRequestCb = cb; return () => { onCloseRequestCb = undefined; }; },
        onCloseRequestCancelled: (cb: (payload: Cancelled) => void) => { onCancelledCb = cb; return () => { onCancelledCb = undefined; }; },
        answerClose: (answer: unknown) => { answers.push(answer); },
      };
    },
  });
  fireCloseRequest = (req) => onCloseRequestCb?.(req);
  fireCancelled = (payload) => onCancelledCb?.(payload);
});

afterEach(() => {
  expect(app?.crashes() ?? []).toEqual([]);
  vi.useRealTimers();
});

describe('App — the in-app quit warning', () => {
  it('renders QuitSessionsPrompt with the pushed session count', async () => {
    await act(async () => { fireCloseRequest({ requestId: 'r1', sessions: 4 }); });
    expect(screen.getByText('You have 4 active sessions - proceed?')).toBeInTheDocument();
  });

  it('answering forwards the requestId alongside the choice', async () => {
    await act(async () => { fireCloseRequest({ requestId: 'r1', sessions: 2 }); });
    await act(async () => { screen.getByRole('button', { name: 'Close window' }).click(); });
    expect(answers).toEqual([{ requestId: 'r1', close: true, reopen: false }]);
    expect(screen.queryByText('You have 2 active sessions - proceed?')).not.toBeInTheDocument();
  });

  it('a window:close-request-cancelled push for the same requestId clears the prompt', async () => {
    await act(async () => { fireCloseRequest({ requestId: 'r1', sessions: 3 }); });
    expect(screen.getByText('You have 3 active sessions - proceed?')).toBeInTheDocument();
    await act(async () => { fireCancelled({ requestId: 'r1' }); });
    expect(screen.queryByText('You have 3 active sessions - proceed?')).not.toBeInTheDocument();
  });

  it('a cancelled push for a DIFFERENT requestId leaves the visible prompt alone', async () => {
    await act(async () => { fireCloseRequest({ requestId: 'r1', sessions: 3 }); });
    await act(async () => { fireCancelled({ requestId: 'stale-request' }); });
    expect(screen.getByText('You have 3 active sessions - proceed?')).toBeInTheDocument();
  });
});

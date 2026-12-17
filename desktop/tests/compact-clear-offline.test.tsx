// @vitest-environment jsdom
// Compact and Clear asked for while a phone or visiting browser is disconnected: nothing goes out, in any kind of chat.
// WHY it matters: the bridge holds such a request and sends it on reconnect, so a Clear could run long after the press and take out what
// another device had said in between.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
import { dispatchSlashCommand } from '../src/renderer/state/slash-command-dispatcher';
import { summariseAndContinue } from '../src/renderer/state/native-slash-actions';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { AGY_ID, agySession, mountAgyApp } from './helpers/mount-agy-app';

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const OFFLINE = 'Not connected — try again when you reconnect.';

describe('the context window in the status bar', () => {
  async function mount(provider: string) {
    let online = false;
    const asked: string[] = [];
    const note = (name: string, answer: unknown) => vi.fn(async (...args: unknown[]) => { asked.push(`${name} ${JSON.stringify(args.slice(1))}`); return answer; });
    const over = (api: any, with_: Record<string, unknown>) => new Proxy(api, { get: (t, k) => (k in with_ ? with_[k as string] : Reflect.get(t, k)) });
    await mountAgyApp({ sessions: [agySession({ provider })], beforeRender: () => {
      window.claude.on = over(window.claude.on, { statusData: (cb: any) => { cb({ contextMap: { [AGY_ID]: 50 }, gitBranchMap: {}, sessionStatsMap: {}, syncWarnings: [] }); return () => {}; } });
      window.claude.native = over(window.claude.native, { compact: note('compact', { ok: true }), clear: note('clear', { ok: true }) });
      window.claude.session = over(window.claude.session, {
        canSend: () => online, queue: { action: note('queue', { status: 'done' }) }, control: note('control', { status: 'accepted' }),
        sendInput: (_id: string, text: string) => { asked.push(`input ${text}`); return online; },
      });
    } });
    const press = async (name: string) => {
      fireEvent.click(await screen.findByRole('button', { name: /Context: 50% remaining/ }));
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name })); });
    };
    return { asked, press, connect: () => { online = true; } };
  }

  it.each([['claude'], ['native'], ['antigravity']])('%s chat: neither button asks for anything while disconnected, and the app says so', async (provider) => {
    const box = await mount(provider);
    for (const name of ['Compact', 'Clear and start over']) {
      await box.press(name);
      expect(box.asked, name).toEqual([]);
      expect(await screen.findByText(OFFLINE)).toBeInTheDocument();
    }
    // The same press once connected goes through, so the two above were refused and not simply lost.
    box.connect();
    await box.press('Clear and start over');
    await waitFor(() => expect(box.asked).toHaveLength(1));
  });
});

describe('the other ways to ask', () => {
  const withScreen = (canSend: boolean) => {
    const said: string[] = [];
    const hear = (e: Event) => said.push((e as CustomEvent).detail.message);
    window.addEventListener(APP_NOTICE_EVENT, hear);
    const native = { compact: vi.fn().mockResolvedValue({ ok: true }), continueTurn: vi.fn() };
    (window as any).claude = { capabilities: {}, session: { canSend: () => canSend }, native };
    return { said, native, done: () => window.removeEventListener(APP_NOTICE_EVENT, hear) };
  };

  it.each(['/compact', '/compact keep the plan', '/clear', '/reset', '/new'])('%s from the command list or a skill draws nothing and is not passed on', (raw) => {
    const box = withScreen(false);
    const dispatch = vi.fn(); const onToast = vi.fn();
    const result = dispatchSlashCommand({ raw, sessionId: 's', view: 'chat', files: [{ path: '/a', name: 'a', isImage: false }], dispatch, timeline: [], callbacks: { onToast } });
    box.done();
    expect(result).toEqual({ handled: true });
    expect(dispatch).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled(); // not "attachments were left out" of something that did not run
    expect(box.said).toEqual([OFFLINE]);
  });

  it('"Summarise and continue" on the too-long card', async () => {
    const offline = withScreen(false);
    await summariseAndContinue('s');
    offline.done();
    expect(offline.native.compact).not.toHaveBeenCalled();
    expect(offline.said).toEqual([OFFLINE]);
    const online = withScreen(true);
    await summariseAndContinue('s');
    online.done();
    expect(online.native.compact).toHaveBeenCalledWith('s');
    expect(online.native.continueTurn).toHaveBeenCalledWith('s');
  });
});

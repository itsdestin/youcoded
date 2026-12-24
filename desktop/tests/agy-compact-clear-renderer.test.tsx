// @vitest-environment jsdom
// The real App with one Antigravity chat open: every way to Compact or Clear reaches the computer's own channels, and what each answer shows.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
import { AGY_COMMAND_EVENT } from '../src/renderer/state/agy-side-feed';
import { resetAgySideForTests } from '../src/renderer/state/agy-side-store';
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { resetPendingForTests } from '../src/renderer/state/pending-action';
import { AGY_ID, agySession, mountAgyApp } from './helpers/mount-agy-app';

// WHY warmed here: importing the whole App is a one-time cost (test-suite-hygiene), never paid inside the first test.
beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
beforeEach(() => { resetAgySideForTests(); resetPendingForTests(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function mount() {
  const sides: Array<(e: any) => void> = []; const lives: Array<(e: any) => void> = [];
  const box = {
    side: (e: any) => sides.forEach((f) => f(e)), live: (e: any) => lives.forEach((f) => f(e)), interrupt: vi.fn(),
    send: vi.fn().mockResolvedValue({ status: 'sent' }), compact: vi.fn().mockResolvedValue({ ok: true }), clear: vi.fn().mockResolvedValue({ ok: true }), pty: vi.fn(),
  };
  await mountAgyApp({ sessions: [agySession()], beforeRender: () => {
    const on = window.claude.on;
    window.claude.on = new Proxy(on, { get: (t, k) => (k === 'agySideUpdate' ? (cb: any) => { sides.push(cb); return () => {}; } : k === 'sessionLive' ? (cb: any) => { lives.push(cb); return () => {}; } : Reflect.get(t, k)) });
    const over = (api: any, with_: Record<string, unknown>) => new Proxy(api, { get: (t, k) => (k in with_ ? with_[k as string] : Reflect.get(t, k)) });
    window.claude.native = over(window.claude.native, { send: box.send, compact: box.compact, clear: box.clear, interrupt: box.interrupt });
    window.claude.session = over(window.claude.session, { sendInput: box.pty });
  } });
  await screen.findByPlaceholderText('Message your assistant...'); // the chat itself is open, not just the window around it
  act(() => box.side({ sessionId: AGY_ID, update: { kind: 'usage', used: 500, size: 1000 } }));
  return box;
}
const type = (text: string) => {
  const input = screen.getByPlaceholderText('Message your assistant...');
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
};
const openContext = async () => fireEvent.click(await screen.findByRole('button', { name: /Context: 50% remaining/ }));

describe('Compact and Clear in an Antigravity chat', () => {
  it('the context popup offers both, and each reaches the computer, never agy as a message and never a terminal', async () => {
    const box = await mount();
    await openContext();
    fireEvent.click(await screen.findByRole('button', { name: 'Summarize' }));
    await waitFor(() => expect(box.compact).toHaveBeenCalledWith(AGY_ID, undefined));
    await openContext();
    fireEvent.click(await screen.findByRole('button', { name: 'Clear and start over' }));
    await waitFor(() => expect(box.clear).toHaveBeenCalledWith(AGY_ID));
    expect(box.send).not.toHaveBeenCalled();
    expect(box.pty).not.toHaveBeenCalled();
  });

  it('typed, or chosen in the command drawer, they do the same; agy\'s other commands still go to agy', async () => {
    const box = await mount();
    type('/compact keep the API names');
    await waitFor(() => expect(box.compact).toHaveBeenCalledWith(AGY_ID, 'keep the API names'));
    type('/new');
    await waitFor(() => expect(box.clear).toHaveBeenCalledTimes(1));
    act(() => { window.dispatchEvent(new CustomEvent(AGY_COMMAND_EVENT, { detail: { sessionId: AGY_ID, text: '/compact', send: true } })); });
    await waitFor(() => expect(box.compact).toHaveBeenCalledTimes(2));
    expect(box.send).not.toHaveBeenCalled();
    type('/goal ship it');
    await waitFor(() => expect(box.send).toHaveBeenCalledWith(AGY_ID, '/goal ship it', [], expect.any(String)));
  });

  it('Escape in a running chat shows on the Stop button that Stop was heard, like a press of the button', async () => {
    const box = await mount();
    type('my first words');
    const stop = await screen.findByRole('button', { name: 'Stop generating' });
    expect(stop).not.toHaveAttribute('data-stopping');
    act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(stop).toHaveAttribute('data-stopping', 'true');
    expect(box.interrupt).toHaveBeenCalledTimes(1);
  });

  it('nothing is cleared on screen until the computer says so, and a Clear that fails says it in the chat', async () => {
    const box = await mount();
    type('my first words');
    expect(await screen.findByText('my first words')).toBeInTheDocument();
    box.clear.mockResolvedValue({ ok: false, reason: 'error', detail: 'no room' });
    type('/clear');
    expect(await screen.findByText("Couldn't clear this conversation.")).toBeInTheDocument();
    expect(screen.getByText('my first words')).toBeInTheDocument();
  });

  it('a Clear whose answer was lost says nobody knows yet, and the "Conversation cleared" line takes that back', async () => {
    const box = await mount();
    act(() => box.live({ sessionId: AGY_ID, kind: 'clear', id: 'clear-old' })); // an earlier one, which a reconnect may play again
    type('my first words');
    expect(await screen.findByText('my first words')).toBeInTheDocument();
    const lost = Object.assign(new Error('Lost the connection before the computer answered.'), { outcomeUnknown: true });
    box.clear.mockRejectedValue(lost);
    type('/clear');
    const unsure = "Your computer didn't answer, so this conversation may or may not have been cleared.";
    expect(await screen.findByText(unsure)).toBeInTheDocument();
    expect(screen.queryByText("Couldn't clear this conversation.")).toBeNull();
    act(() => box.live({ sessionId: AGY_ID, kind: 'clear', id: 'clear-old' }));
    expect(screen.getByText(unsure)).toBeInTheDocument();
    act(() => box.live({ sessionId: AGY_ID, kind: 'clear', id: 'clear-new' }));
    await waitFor(() => expect(screen.queryByText(unsure)).toBeNull());
    // The line came through and only the answer was lost: it is known to have worked, so nothing is said.
    box.clear.mockImplementation(async () => { act(() => box.live({ sessionId: AGY_ID, kind: 'clear', id: 'clear-newer' })); await waitFor(() => expect(screen.getAllByText('Conversation cleared')).toHaveLength(3)); throw lost; });
    type('/clear');
    await waitFor(() => expect(box.clear).toHaveBeenCalledTimes(2));
    await act(async () => { await box.clear.mock.results[1].value.catch(() => {}); });
    expect(screen.queryByText(unsure)).toBeNull();
  });

  it('shows the same Stop button a reply has while it compacts, and Stop reaches agy', async () => {
    const box = await mount();
    const stop = () => screen.queryByRole('button', { name: 'Stop generating' });
    expect(stop()).toBeNull();
    act(() => box.live({ sessionId: AGY_ID, kind: 'compact-start', id: 'op' }));
    await waitFor(() => expect(stop()).not.toBeNull());
    expect(stop()!.getAttribute('data-live')).toBe('true');
    fireEvent.click(stop()!);
    expect(box.interrupt).toHaveBeenCalledWith(AGY_ID);
    act(() => box.live({ sessionId: AGY_ID, kind: 'compact-end', id: 'op', outcome: 'cancelled' }));
    await waitFor(() => expect(stop()).toBeNull());
  });

  it('a Compact with nothing to compact says so instead of spinning', async () => {
    const box = await mount();
    box.compact.mockResolvedValue({ ok: false, reason: 'nothing-to-compact' });
    type('/compact');
    expect(await screen.findByText(/Nothing to summarize yet/)).toBeInTheDocument();
  });
});

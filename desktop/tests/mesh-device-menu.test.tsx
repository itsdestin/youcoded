// @vitest-environment jsdom
// The device chip's menu and the confirmation popup for moving a chat (Mesh, watching deck 2 T-3..T-5, Destin 2026-12-07).
// Proved: the menu lists every paired device (the chat's device is the chosen row, an off device is greyed "(offline)" and cannot be picked, "Manage devices…" is last and asks Settings to open
// Devices); picking opens the one-job popup whose words are only what is true now (plain sentence when nothing is); Cancel does nothing; the main button brings the chat here or moves it away,
// closes the window's own copy only after the other device's copy is open, and a failure is the standard error with Try again naming the reason.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import '@testing-library/jest-dom/vitest';
// WHY a stand-in: the real picker reads this computer's providers and sign-in; the popup only needs "a model was picked" (the real one is drawn in the workbench picture)
vi.mock('../src/renderer/components/model/ModelPicker', () => ({ default: (p: { onSelect: (c: { runtime: 'claude'; alias: string }) => void; includeNative?: boolean }) => <button type="button" data-native={String(p.includeNative)} onClick={() => p.onSelect({ runtime: 'claude', alias: 'sonnet' })}>Choose a model…</button> }));
import { MeshDeviceChipGate, forgetMeshAnswer } from '../src/renderer/components/mesh/mesh-gate';
import { moveLines, type MoveSituation } from '../src/renderer/components/mesh/mesh-words';
import { OPEN_DEVICES_EVENT, takeOpenDevices } from '../src/renderer/components/mesh/open-devices';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { makeStoreWrapper } from './helpers/chat-store-harness';
import type { MeshDeviceRow, MeshMoveFacts, MeshMoveFactsResult, MeshMoveResult, MeshState } from '../src/shared/mesh-devices-types';
import { copyWords, failureWords } from '../src/renderer/components/mesh/mesh-words';

/** The named reason's sentence, from the screens' own table. */
const said = (reason: string, device?: string): string => (failureWords({ reason } as never, device) as { message: string }).message;

const dev = (id: string, name: string, o: Partial<MeshDeviceRow> = {}): MeshDeviceRow => ({ id, name, platform: 'linux', isThis: false, online: true, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false, ...o });
const DESKTOP = dev('desktop', 'Desktop', { isThis: true, online: false });
const PHONE = dev('phone', 'Phone');
const HOME = dev('home', 'Home server');
const LAPTOP = dev('laptop', 'Laptop', { online: false });
const SID = 's1';
const { wrapper: Store, store: chatStore } = makeStoreWrapper([SID]);
// the app's Escape stack lives at its root; the shared Menu and popup close through it
const render = (ui: ReactElement) => rtlRender(<EscCloseProvider>{ui}</EscCloseProvider>, { wrapper: Store });
const facts = (o: Partial<MeshMoveFacts> = {}): MeshMoveFactsResult => ({ ok: true, facts: { chatId: 'claude-code:abc', targetName: 'Phone', chatIsHere: true, projectNotShared: false, targetRefuses: null, replyRunning: false, runtime: 'claude-code', ...o } });

let moveFacts: ReturnType<typeof vi.fn>; let moveChat: ReturnType<typeof vi.fn>; let continueHere: ReturnType<typeof vi.fn>; let openChat: ReturnType<typeof vi.fn>; let destroy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  forgetMeshAnswer(); resetWatchStates(); takeOpenDevices();
  moveFacts = vi.fn(async () => facts());
  moveChat = vi.fn(async (): Promise<MeshMoveResult> => ({ ok: true, chatId: 'claude-code:abc' }));
  continueHere = vi.fn(async () => ({ ok: true, sessionId: 'abc', resume: { projectSlug: 'p', projectPath: '/p', provider: 'claude', model: null } }));
  openChat = vi.fn(async () => ({ ok: true, sessionId: 'watched' }));
  destroy = vi.fn(async () => undefined);
  const state: MeshState = { on: true, inSet: true, relay: 'ready', devices: [DESKTOP, PHONE, HOME, LAPTOP], hosting: null, joining: null, stale: null };
  (window as any).claude = { tags: { list: async () => [] }, session: { destroy }, on: {}, mesh: { state: async () => state, moveFacts, moveChat, continueHere, openChat } };
  window.addEventListener('youcoded:resume-here', (e) => (e as CustomEvent).detail.onResult(true), { once: true });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

const openMenu = async (label: RegExp | string) => {
  render(<MeshDeviceChipGate sessionId={SID} />);
  const chip = (await screen.findByText(label)).closest('button')!;
  fireEvent.click(chip);
  return chip;
};
const row = (name: RegExp | string) => screen.getByRole('menuitemradio', { name });

describe('the menu of devices', () => {
  it('lists every paired device: the chat\'s device is chosen, an off one is greyed "(offline)" and cannot be picked, "Manage devices…" is last', async () => {
    await openMenu('This computer');
    const items = screen.getAllByRole('menuitemradio');
    expect(items.map((i) => i.textContent)).toEqual(['This computer', 'Phone', 'Home server', 'Laptop (offline)', 'Manage devices…']);
    expect(row('This computer')).toHaveAttribute('aria-checked', 'true');
    expect(row('Phone')).toHaveAttribute('aria-checked', 'false');
    expect(row(/Laptop/)).toBeDisabled();
    expect(row('Phone')).not.toBeDisabled();
  });
  it('for a chat on another device the chosen row is that device, and this computer can be picked', async () => {
    act(() => { applyWatchState({ sessionId: SID, hostDevice: 'phone', version: 'ab12', state: 'live' }); });
    await openMenu('Phone');
    expect(row('Phone')).toHaveAttribute('aria-checked', 'true');
    expect(row('This computer')).not.toBeDisabled();
  });
  it('the chosen row is filled like the model picker\'s chosen model, with the same box as every other row', async () => {
    await openMenu('This computer');
    // styling-hook: the fill is the only mark that this row is the chosen one
    expect(row('This computer').className).toContain('bg-accent/15');
    // styling-hook: the fill is the only mark that this row is the chosen one
    expect(row('Phone').className).not.toContain('bg-accent/15');
    // one shape: the same corners and padding on the chosen row and the others
    for (const c of ['rounded-md', 'px-2', 'py-1.5']) { expect(row('This computer').className).toContain(c); expect(row('Phone').className).toContain(c); }
  });
  it('opens above the chip, and Escape closes it', async () => {
    await openMenu('This computer');
    // drawn in the page body and placed from the bottom edge, so the sideways row cannot clip it
    expect(screen.getByRole('menu').parentElement).toBe(document.body);
    expect(screen.getByRole('menu').style.bottom).not.toBe('');
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });
  it('"Manage devices…" asks Settings to open Devices', async () => {
    const seen = vi.fn(); window.addEventListener(OPEN_DEVICES_EVENT, seen);
    await openMenu('This computer');
    fireEvent.click(row('Manage devices…'));
    expect(seen).toHaveBeenCalled(); expect(takeOpenDevices()).toBe(true);
    window.removeEventListener(OPEN_DEVICES_EVENT, seen);
  });
  it('"Continue here" picked in the menu says how far behind this device is, as the strip does', async () => {
    (window as any).claude.mesh.chats = async () => [{ chatId: 'claude-code:abc', behindBy: 3 }];
    act(() => { applyWatchState({ sessionId: SID, hostDevice: 'laptop', version: 'ab12', chatId: 'claude-code:abc', state: 'host-offline' }); });
    await openMenu('Laptop');
    fireEvent.click(row('This computer'));
    await waitFor(() => expect(screen.getByRole('dialog').querySelector('[data-move-behind="3"]')).not.toBeNull());
  });
  it('picking the device the chat is on does nothing', async () => {
    await openMenu('This computer');
    fireEvent.click(row('This computer'));
    expect(screen.queryByRole('dialog')).toBeNull(); expect(moveFacts).not.toHaveBeenCalled();
  });
});

describe('moving a chat that runs here to another device', () => {
  // the facts have arrived once the move button can be pressed
  const ready = () => waitFor(() => expect(screen.getByRole('button', { name: 'Move to Phone' })).toBeEnabled());
  const pick = async () => { await openMenu('This computer'); fireEvent.click(row('Phone')); await screen.findByRole('dialog'); };
  it('asks first: the popup names the move, says where the chat goes when nothing is lost, and Cancel changes nothing', async () => {
    await pick();
    await ready();
    expect(screen.getByRole('dialog').querySelector('[data-move-goes-to="phone"]')).not.toBeNull();
    expect(screen.getAllByText('Move to Phone').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(moveChat).not.toHaveBeenCalled(); expect(destroy).not.toHaveBeenCalled();
  });
  it('never offers an always-allow line', async () => {
    await pick(); await ready();
    expect(screen.queryByText(/always allow/i)).toBeNull();
  });
  const projectWindow = (o: Partial<MeshMoveFacts>, holderNames?: string[]) => async () => {
    const fetchProjectFacts = vi.fn(async () => ({ ok: true, facts: { chat: 'claude-code:abc', name: 'thesis', holderName: 'x', holderNames, needBytes: 5, freeBytes: 50, enough: true, existing: false } }));
    const fetchProject = vi.fn(async (r: { status?: boolean }) => (r.status ? { ok: true, job: '', event: { type: 'done', job: 'j1', chat: 'claude-code:abc', folder: '/h/thesis', held: [] } } : { ok: true, job: 'j1' }));
    Object.assign((window as any).claude.mesh, { fetchProjectFacts, fetchProject });
    moveFacts.mockResolvedValue(facts(o));
    await openMenu('This computer');
    fireEvent.click(row('Phone'));
    expect(await screen.findByText('Continue on Phone')).toBeInTheDocument();
    return { fetchProjectFacts, fetchProject };
  };
  it.each([['missing there', { targetRefuses: 'project-missing' as const }], ['not synced', { projectNotShared: true }]])('the project %s opens the project window, and it can be sent without the files', async (_n, o) => {
    await projectWindow(o)();
    fireEvent.click(screen.getByRole('button', { name: 'Continue without project files' }));
    await waitFor(() => expect(moveChat).toHaveBeenCalledWith({ press: expect.any(String), sessionId: SID, to: 'phone', talk: true }));
  });
  it('when this device and another both have it, the window says so, this device first', async () => {
    // given before the window opens: it asks as soon as it loads
    await projectWindow({ targetRefuses: 'project-missing' }, ['Laptop', 'Desktop'])();
    await waitFor(() => expect(screen.getByRole('button', { name: /Enable sync/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /Enable sync/ }));
    expect(await screen.findByText('Files for “thesis” are stored only on this device and Laptop. Enable sync to access project files on Phone.')).toBeInTheDocument();
  });
  it('Enable sync copies the project on the OTHER device and moves the chat only once it is there', async () => {
    const { fetchProjectFacts, fetchProject } = await projectWindow({ targetRefuses: 'project-missing' })();
    await waitFor(() => expect(fetchProjectFacts).toHaveBeenCalledWith({ chatId: 'claude-code:abc', to: 'phone' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Enable sync/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /Enable sync/ }));
    // the computer in hand has the files, and the sentence says "this device" for it
    expect(await screen.findByText(copyWords.missing('thesis', ['this device'], 'Phone'))).toBeInTheDocument();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(screen.getByRole('button', { name: 'Enable sync and download' }));
    await waitFor(() => expect(fetchProject).toHaveBeenCalledWith({ chatId: 'claude-code:abc', to: 'phone' }));
    expect(moveChat).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    await waitFor(() => expect(moveChat).toHaveBeenCalledWith({ press: expect.any(String), sessionId: SID, to: 'phone' }));
  });
  it('the main button moves it, opens the chat on the other device, and only then closes this window\'s own copy', async () => {
    await pick();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Move to Phone' }));
    await waitFor(() => expect(destroy).toHaveBeenCalledWith(SID, { only: 'running' }));
    expect(moveChat).toHaveBeenCalledWith({ press: expect.any(String), sessionId: SID, to: 'phone' });
    expect(openChat).toHaveBeenCalledWith('claude-code:abc', true);
    expect(openChat.mock.invocationCallOrder[0]).toBeLessThan(destroy.mock.invocationCallOrder[0]);
  });
  it('a refusal leaves this copy alone and shows the standard error with Try again, naming the reason', async () => {
    moveChat.mockResolvedValueOnce({ ok: false, failure: { reason: 'chat-too-big' } });
    await pick();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Move to Phone' }));
    expect(await screen.findByText(/too big/)).toBeInTheDocument();
    expect(destroy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
    await waitFor(() => expect(destroy).toHaveBeenCalledWith(SID, { only: 'running' }));
    expect(moveChat).toHaveBeenCalledTimes(2);
  });
  it.each(['chat-checking', 'target-busy', 'chat-arriving'] as const)('%s is a wait: the move is asked again by itself, with no Try again', async (reason) => {
    moveChat.mockResolvedValueOnce({ ok: false, failure: { reason } });
    await pick(); await ready();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(screen.getByRole('button', { name: 'Move to Phone' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.queryByRole('button', { name: /Try again/ })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    await waitFor(() => expect(destroy).toHaveBeenCalledWith(SID, { only: 'running' }));
    expect(moveChat).toHaveBeenCalledTimes(2);
  });
  it('devices still comparing before the move is pressed do not turn the popup into an OK-only refusal', async () => {
    moveFacts.mockResolvedValue(facts({ targetRefuses: 'chat-checking' }));
    await pick(); await ready();
    expect(screen.queryByRole('button', { name: 'OK' })).toBeNull();
  });
  it('shows the busy state while the other device works', async () => {
    let answer: (r: MeshMoveResult) => void = () => undefined;
    moveChat.mockImplementation(() => new Promise<MeshMoveResult>((done) => { answer = done; }));
    await pick();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Move to Phone' }));
    expect(await screen.findByRole('button', { name: 'Moving to Phone…' })).toBeDisabled();
    // WHY answered before the test ends: while the move is out the app keeps asking "is it too late to cancel?" on a timer, which outlives the page here
    await act(async () => { answer({ ok: false, failure: { reason: 'chat-too-big' } }); });
  });
  it('does not claim a move when the other device never shows the chat: the standard error, nothing closed, and Try again only opens', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    openChat.mockResolvedValue({ ok: false, reason: 'runs-here' });
    await pick();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Move to Phone' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(await screen.findByRole('button', { name: /Try again/ })).toBeInTheDocument();
    expect(destroy).not.toHaveBeenCalled();
    openChat.mockResolvedValue({ ok: true, sessionId: 'w' });
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
    await waitFor(() => expect(destroy).toHaveBeenCalled());
    expect(moveChat).toHaveBeenCalledTimes(1);
  });
});

describe('a reply being written makes the move wait (it does not block)', () => {
  const WAITS = 'The switch waits for a running reply to end.';
  const startReply = (): void => { act(() => { chatStore.dispatch({ type: 'USER_PROMPT', sessionId: SID, content: 'hi', timestamp: 1, sendId: 'a' } as never); }); };
  const busyThenFree = (): void => { moveChat.mockResolvedValueOnce({ ok: false, failure: { reason: 'reply-running' } }); };
  it('the main button is enabled with the reply running; confirming asks at once (the running device holds what is waiting), shows the wait with OK and Cancel, and the move happens by itself when the device says it is idle', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openMenu('This computer');
    startReply();
    fireEvent.click(row('Phone')); await screen.findByRole('dialog');
    expect(await screen.findByText(WAITS)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move to Phone' })).not.toBeDisabled();
    busyThenFree();
    fireEvent.click(screen.getByRole('button', { name: 'Move to Phone' }));
    expect(await screen.findByRole('button', { name: 'OK' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(moveChat).toHaveBeenCalledTimes(1); expect(destroy).not.toHaveBeenCalled();   // still refused: stays waiting, no failure box
    expect(screen.queryByRole('button', { name: /Try again/ })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    await waitFor(() => expect(destroy).toHaveBeenCalledWith(SID, { only: 'running' }));
    expect(moveChat).toHaveBeenCalledTimes(2); expect(openChat).toHaveBeenCalledWith('claude-code:abc', true);
  });
  it('OK closes the popup but the move stays waiting; reopening shows the wait; Cancel from there drops it and nothing ever moves', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openMenu('This computer');
    startReply();
    fireEvent.click(row('Phone')); await screen.findByRole('dialog');
    await screen.findByText(WAITS);
    busyThenFree();
    fireEvent.click(screen.getByRole('button', { name: 'Move to Phone' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // reopen from the same menu: the wait is shown again
    fireEvent.click(screen.getByText('This computer').closest('button')!);
    fireEvent.click(row('Phone')); await screen.findByRole('dialog');
    expect(await screen.findByText(WAITS)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(moveChat).toHaveBeenCalledTimes(1); expect(destroy).not.toHaveBeenCalled();   // only the press itself; nothing after Cancel
  });
  it('a move that finds the reply running at the very moment of the tap also waits (no error box) and then goes through', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    busyThenFree();
    await openMenu('This computer');
    fireEvent.click(row('Phone')); await screen.findByRole('dialog');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Move to Phone' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Move to Phone' }));
    expect(await screen.findByText(WAITS)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Try again/ })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    await waitFor(() => expect(destroy).toHaveBeenCalledWith(SID, { only: 'running' }));
  });
  it('a different refusal while waiting ends the wait and is shown as the standard error (the chat stays where it was)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openMenu('This computer');
    startReply();
    fireEvent.click(row('Phone')); await screen.findByRole('dialog');
    await screen.findByText(WAITS);
    busyThenFree();
    moveChat.mockResolvedValueOnce({ ok: false, failure: { reason: 'chat-too-big' } });
    fireEvent.click(screen.getByRole('button', { name: 'Move to Phone' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    expect(await screen.findByText(/too big/)).toBeInTheDocument();
    expect(destroy).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(moveChat).toHaveBeenCalledTimes(2);   // it stopped trying
  });
  it('a chat brought here from another device waits the same way', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    act(() => { applyWatchState({ sessionId: SID, hostDevice: 'phone', version: 'ab12', state: 'live' }); });
    moveFacts.mockResolvedValue(facts({ chatIsHere: false, targetName: 'Desktop', replyRunning: true }));
    continueHere.mockResolvedValueOnce({ ok: false, failure: { reason: 'message-waiting' } });
    await openMenu('Phone');
    fireEvent.click(row('This computer')); await screen.findByRole('dialog');
    expect(await screen.findByText(WAITS)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue here' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(continueHere).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    // two tries to bring it here, then (the window having started it) one question: did it come up?
    await waitFor(() => expect(continueHere.mock.calls.filter(([r]) => !(r as { startedSession?: string }).startedSession)).toHaveLength(2));
  });
});

describe('the other device lacks the chat\'s model', () => {
  it('a Claude Code chat gets the app\'s model picker (Claude models only); the move waits for a pick and carries it', async () => {
    moveFacts.mockResolvedValue(facts({ targetRefuses: 'model-missing' }));
    await openMenu('This computer');
    fireEvent.click(row('Phone')); await screen.findByRole('dialog');
    expect(await screen.findByText(said('model-missing'), { exact: false })).toBeInTheDocument();
    const picker = screen.getByRole('button', { name: 'Choose a model…' });
    expect(picker).toHaveAttribute('data-native', 'false');
    expect(screen.getByRole('button', { name: 'Move to Phone' })).toBeDisabled();
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole('button', { name: 'Move to Phone' }));
    await waitFor(() => expect(moveChat).toHaveBeenCalledWith({ press: expect.any(String), sessionId: SID, to: 'phone', model: 'sonnet' }));
  });
  it('an assistant chat with no list from the other device: the plain refusal with OK', async () => {
    moveFacts.mockResolvedValue(facts({ targetRefuses: 'model-missing', runtime: 'native' }));
    await openMenu('This computer');
    fireEvent.click(row('Phone')); await screen.findByRole('dialog');
    expect(await screen.findByText(said('model-missing'), { exact: false })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Choose a model…' })).toBeNull();
    expect(screen.getByRole('button', { name: 'OK' })).toBeInTheDocument();
  });
  it('an assistant chat picks from the other device\'s own models before anything moves; Cancel moves nothing', async () => {
    const targetModels = { providers: [{ id: 'p2', label: 'Theirs', type: 'openai', ready: true as const }], catalog: [{ id: 'm2', providerId: 'p2', label: 'Their Model' }] };
    moveFacts.mockResolvedValue(facts({ targetRefuses: 'model-missing', runtime: 'native', targetModels }));
    await openMenu('This computer');
    fireEvent.click(row('Phone'));
    expect(await screen.findByRole('dialog', { name: /model/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(moveChat).not.toHaveBeenCalled();
  });
});

describe('bringing a chat that runs on another device here', () => {
  it('asks first, and the main button is the existing Continue here with its follow-through', async () => {
    act(() => { applyWatchState({ sessionId: SID, hostDevice: 'phone', version: 'ab12', state: 'live' }); });
    moveFacts.mockResolvedValue(facts({ chatIsHere: false, targetName: 'Desktop' }));
    await openMenu('Phone');
    fireEvent.click(row('This computer'));
    await screen.findByRole('dialog');
    expect(continueHere).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Continue here' }));
    await waitFor(() => expect(continueHere).toHaveBeenCalledWith({ press: expect.any(String), version: 'ab12' }));
  });
});

describe('the lines of the popup', () => {
  const base: MoveSituation = { fromHere: true, from: 'this device', to: 'Phone', replyRunning: false, commandsRunning: 0, helpersRunning: 0 };
  it('says nothing for a move that costs nothing', () => { expect(moveLines(base)).toEqual([]); });
  it('a reply being written adds the decided sentence first (the move waits; it does not refuse)', () => {
    expect(moveLines({ ...base, replyRunning: true, commandsRunning: 2 })).toEqual(['The switch waits for a running reply to end.', '2 commands running in the background will stop.']);
  });
  it('a chat running here: its commands and helpers stop', () => {
    expect(moveLines({ ...base, commandsRunning: 2, helpersRunning: 1 })).toEqual([
      '2 commands running in the background will stop.',
      '1 specialist still working will stop.',
    ]);
  });
  it('a chat on another device: the same facts, now about that device (its session is ended when the chat moves)', () => {
    expect(moveLines({ ...base, fromHere: false, from: 'Laptop', to: 'this device', commandsRunning: 1 })).toEqual([
      '1 command running in the background on Laptop will stop.',
    ]);
  });
  it('never uses the engine words', () => {
    const all = moveLines({ ...base, commandsRunning: 3, helpersRunning: 2 }).join(' ') + moveLines({ ...base, fromHere: false, commandsRunning: 1, helpersRunning: 1 }).join(' ');
    expect(all).not.toMatch(/\b(host|relay|roster|engine|folder|segment)/i);
  });
});

// a move swaps the tab under the chip (the chat shows as a watched one in a new tab): the popup that asked must not come back up over it
describe('after the tab under the chip changes', () => {
  it('does not ask again', async () => {
    const view = render(<MeshDeviceChipGate sessionId={SID} />);
    fireEvent.click((await screen.findByText('This computer')).closest('button')!);
    fireEvent.click(row('Phone'));
    await screen.findByRole('dialog');
    act(() => { applyWatchState({ sessionId: 'watched', hostDevice: 'phone', version: 'ab12', state: 'live' }); });
    view.rerender(<EscCloseProvider><MeshDeviceChipGate sessionId="watched" /></EscCloseProvider>);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

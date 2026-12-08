// @vitest-environment jsdom
// The device chip's menu and the confirmation popup for moving a chat (Mesh, watching deck 2 T-3..T-5, Destin 2026-12-07).
// Proved: the menu lists every paired device (the chat's device is the chosen row, an off device is greyed "(offline)" and cannot be picked, "Manage devices…" is last and asks Settings to open
// Devices); picking opens the one-job popup whose words are only what is true now (plain sentence when nothing is); Cancel does nothing; the main button brings the chat here or moves it away,
// closes the window's own copy only after the other device's copy is open, and a failure is the standard error with Try again naming the reason.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import '@testing-library/jest-dom/vitest';
import { MeshDeviceChipGate, forgetMeshAnswer } from '../src/renderer/components/mesh/mesh-gate';
import { moveLines, type MoveSituation } from '../src/renderer/components/mesh/mesh-words';
import { OPEN_DEVICES_EVENT, takeOpenDevices } from '../src/renderer/components/mesh/open-devices';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { makeStoreWrapper } from './helpers/chat-store-harness';
import type { MeshDeviceRow, MeshMoveFacts, MeshMoveFactsResult, MeshMoveResult, MeshState } from '../src/shared/mesh-devices-types';

const dev = (id: string, name: string, o: Partial<MeshDeviceRow> = {}): MeshDeviceRow => ({ id, name, platform: 'linux', isThis: false, online: true, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false, ...o });
const DESKTOP = dev('desktop', 'Desktop', { isThis: true, online: false });
const PHONE = dev('phone', 'Phone');
const HOME = dev('home', 'Home server');
const LAPTOP = dev('laptop', 'Laptop', { online: false });
const SID = 's1';
const { wrapper: Store, store: chatStore } = makeStoreWrapper([SID]);
// the app's Escape stack lives at its root; the shared Menu and popup close through it
const render = (ui: ReactElement) => rtlRender(<EscCloseProvider>{ui}</EscCloseProvider>, { wrapper: Store });
const facts = (o: Partial<MeshMoveFacts> = {}): MeshMoveFactsResult => ({ ok: true, facts: { chatId: 'claude-code:abc', targetName: 'Phone', chatIsHere: true, projectNotShared: false, targetRefuses: null, replyRunning: false, alwaysAllow: false, ...o } });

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
    expect(row('This computer').className).toContain('bg-accent/15');
    expect(row('Phone').className).not.toContain('bg-accent/15');
    // one shape: the same corners and padding on the chosen row and the others
    for (const c of ['rounded-md', 'px-2', 'py-1.5']) { expect(row('This computer').className).toContain(c); expect(row('Phone').className).toContain(c); }
  });
  it('opens above the chip, and Escape closes it', async () => {
    await openMenu('This computer');
    expect(screen.getByRole('menu').className).toContain('bottom-full');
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
  it('picking the device the chat is on does nothing', async () => {
    await openMenu('This computer');
    fireEvent.click(row('This computer'));
    expect(screen.queryByRole('dialog')).toBeNull(); expect(moveFacts).not.toHaveBeenCalled();
  });
});

describe('moving a chat that runs here to another device', () => {
  const pick = async () => { await openMenu('This computer'); fireEvent.click(row('Phone')); await screen.findByRole('dialog'); };
  it('asks first: the popup names the move, says one plain sentence when nothing is lost, and Cancel changes nothing', async () => {
    await pick();
    expect(await screen.findByText('The chat will continue on Phone.')).toBeInTheDocument();
    expect(screen.getAllByText('Move to Phone').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(moveChat).not.toHaveBeenCalled(); expect(destroy).not.toHaveBeenCalled();
  });
  it('lists the project and the always-allow rules only when the facts say so', async () => {
    moveFacts.mockResolvedValue(facts({ projectNotShared: true, alwaysAllow: true }));
    await pick();
    expect(await screen.findByText(/project's files are not shared/)).toBeInTheDocument();
    expect(screen.getByText(/always allow here will be asked again on Phone/)).toBeInTheDocument();
    expect(screen.queryByText('The chat will continue on Phone.')).toBeNull();
  });
  it('when the other device cannot take the chat it says so by name and offers only OK', async () => {
    moveFacts.mockResolvedValue(facts({ targetRefuses: 'project-missing' }));
    await pick();
    expect(await screen.findByText(/does not have this chat's project/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Move to Phone' })).toBeNull();
    expect(screen.getByRole('button', { name: 'OK' })).toBeInTheDocument();
  });
  it('the main button moves it, opens the chat on the other device, and only then closes this window\'s own copy', async () => {
    await pick();
    await screen.findByText('The chat will continue on Phone.');
    fireEvent.click(screen.getByRole('button', { name: 'Move to Phone' }));
    await waitFor(() => expect(destroy).toHaveBeenCalledWith(SID));
    expect(moveChat).toHaveBeenCalledWith({ sessionId: SID, to: 'phone' });
    expect(openChat).toHaveBeenCalledWith('claude-code:abc');
    expect(openChat.mock.invocationCallOrder[0]).toBeLessThan(destroy.mock.invocationCallOrder[0]);
  });
  it('a refusal leaves this copy alone and shows the standard error with Try again, naming the reason', async () => {
    moveChat.mockResolvedValueOnce({ ok: false, failure: { reason: 'target-busy' } });
    await pick();
    await screen.findByText('The chat will continue on Phone.');
    fireEvent.click(screen.getByRole('button', { name: 'Move to Phone' }));
    expect(await screen.findByText(/busy with another chat/)).toBeInTheDocument();
    expect(destroy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
    await waitFor(() => expect(destroy).toHaveBeenCalledWith(SID));
    expect(moveChat).toHaveBeenCalledTimes(2);
  });
  it('shows the busy state while the other device works', async () => {
    moveChat.mockImplementation(() => new Promise(() => undefined));
    await pick();
    await screen.findByText('The chat will continue on Phone.');
    fireEvent.click(screen.getByRole('button', { name: 'Move to Phone' }));
    expect(await screen.findByRole('button', { name: 'Moving to Phone…' })).toBeDisabled();
  });
  it('does not claim a move when the other device never shows the chat: the standard error, nothing closed, and Try again only opens', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    openChat.mockResolvedValue({ ok: false, reason: 'runs-here' });
    await pick();
    await screen.findByText('The chat will continue on Phone.');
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

describe('a reply being written blocks the move', () => {
  const REPLY = 'A reply is still being written. Wait for it to finish, or stop it, then move the chat.';
  it('says so in one line, disables the main button, and enables it by itself when the reply finishes', async () => {
    await openMenu('This computer');
    act(() => { chatStore.dispatch({ type: 'USER_PROMPT', sessionId: SID, content: 'hi', timestamp: 1, sendId: 'a' } as never); });
    fireEvent.click(row('Phone'));
    await screen.findByRole('dialog');
    expect(await screen.findByText(REPLY)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move to Phone' })).toBeDisabled();
    expect(moveChat).not.toHaveBeenCalled();
    act(() => { chatStore.dispatch({ type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: SID, uuid: 't1', timestamp: 2 } as never); });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Move to Phone' })).not.toBeDisabled());
    expect(screen.queryByText(REPLY)).toBeNull();
  });
  it('a device that refuses at the moment of moving (a reply started meanwhile) shows the same words as the standard error', async () => {
    moveChat.mockResolvedValueOnce({ ok: false, failure: { reason: 'reply-running' } });
    await openMenu('This computer');
    fireEvent.click(row('Phone')); await screen.findByRole('dialog');
    await screen.findByText('The chat will continue on Phone.');
    fireEvent.click(screen.getByRole('button', { name: 'Move to Phone' }));
    expect(await screen.findByText(REPLY)).toBeInTheDocument();
    expect(destroy).not.toHaveBeenCalled();
  });
  it('a device that cannot take the chat names why: model, sign-in, kind of chat', async () => {
    for (const [reason, words] of [['model-missing', /does not have this chat's model/], ['signed-out', /not signed in/], ['cannot-start', /cannot start this kind of chat/]] as const) {
      cleanup(); forgetMeshAnswer();
      moveFacts.mockResolvedValue(facts({ targetRefuses: reason }));
      await openMenu('This computer');
      fireEvent.click(row('Phone')); await screen.findByRole('dialog');
      expect(await screen.findByText(words)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Move to Phone' })).toBeNull();
    }
  });
});

describe('bringing a chat that runs on another device here', () => {
  it('asks first, and the main button is the existing Continue here with its follow-through', async () => {
    act(() => { applyWatchState({ sessionId: SID, hostDevice: 'phone', version: 'ab12', state: 'live' }); });
    moveFacts.mockResolvedValue(facts({ chatIsHere: false, targetName: 'Desktop', alwaysAllow: true }));
    await openMenu('Phone');
    fireEvent.click(row('This computer'));
    await screen.findByRole('dialog');
    expect(await screen.findByText('Things you chose to always allow on Phone will be asked again on this device.')).toBeInTheDocument();
    expect(continueHere).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Continue here' }));
    await waitFor(() => expect(continueHere).toHaveBeenCalledWith({ version: 'ab12' }));
  });
});

describe('the lines of the popup', () => {
  const base: MoveSituation = { fromHere: true, from: 'this device', to: 'Phone', replyRunning: false, commandsRunning: 0, helpersRunning: 0, projectNotShared: false, alwaysAllow: false };
  it('says nothing for a move that costs nothing', () => { expect(moveLines(base)).toEqual([]); });
  it('a reply being written is the only thing said: it blocks the move', () => {
    expect(moveLines({ ...base, replyRunning: true, commandsRunning: 2, projectNotShared: true })).toEqual(['A reply is still being written. Wait for it to finish, or stop it, then move the chat.']);
  });
  it('a chat running here: its commands and helpers stop; files and always-allow rules are named only when true', () => {
    expect(moveLines({ ...base, commandsRunning: 2, helpersRunning: 1, projectNotShared: true, alwaysAllow: true })).toEqual([
      '2 commands running in the background will stop.',
      '1 helper still working will stop.',
      "This project's files are not shared, so files changed here are not on Phone.",
      'Things you chose to always allow here will be asked again on Phone.',
    ]);
  });
  it('a chat on another device: the same facts, now about that device (its session is ended when the chat moves)', () => {
    expect(moveLines({ ...base, fromHere: false, from: 'Laptop', to: 'this device', commandsRunning: 1, projectNotShared: true, alwaysAllow: true })).toEqual([
      '1 command running in the background on Laptop will stop.',
      "This project's files are not shared, so files changed on Laptop are not on this device.",
      'Things you chose to always allow on Laptop will be asked again on this device.',
    ]);
  });
  it('never uses the engine words', () => {
    const all = moveLines({ ...base, commandsRunning: 3, helpersRunning: 2, projectNotShared: true, alwaysAllow: true }).join(' ') + moveLines({ ...base, fromHere: false, commandsRunning: 1, helpersRunning: 1, projectNotShared: true }).join(' ');
    expect(all).not.toMatch(/\b(host|relay|roster|engine|folder|segment)/i);
  });
});

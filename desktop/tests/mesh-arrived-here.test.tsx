// @vitest-environment jsdom
// A chat that was watched from here and then starts running on this computer: every popup and bar that was asking about "bring it here / send it on" goes away by itself.
// Nothing is left that can show an error over a chat that has arrived and works.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import '@testing-library/jest-dom/vitest';
import { MeshDeviceChipGate, forgetMeshAnswer } from '../src/renderer/components/mesh/mesh-gate';
import ContinueAsk from '../src/renderer/components/mesh/ContinueAsk';
import { WatchStrip } from '../src/renderer/components/mesh/WatchChat';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';
import { setChatStuck } from '../src/renderer/state/chat-stuck';
import { takeOpenDevices } from '../src/renderer/components/mesh/open-devices';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { makeStoreWrapper } from './helpers/chat-store-harness';
import type { MeshDeviceRow, MeshState } from '../src/shared/mesh-devices-types';

const dev = (id: string, name: string, o: Partial<MeshDeviceRow> = {}): MeshDeviceRow => ({ id, name, platform: 'linux', isThis: false, online: true, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false, ...o });
const SID = 's1';
const { wrapper: Store } = makeStoreWrapper([SID]);
const render = (ui: ReactElement) => rtlRender(<EscCloseProvider>{ui}</EscCloseProvider>, { wrapper: Store });
const watch = (host: string, state = 'live') => act(() => { applyWatchState({ sessionId: SID, hostDevice: host, version: 'ab12', chatId: 'claude-code:s1', state }); });
const arrives = () => watch('phone', 'closed');
const resumed = { ok: true, sessionId: 's1', resume: { projectSlug: 'p', projectPath: '/p', provider: 'claude', model: null } };

let continueHere: ReturnType<typeof vi.fn>; let moveChat: ReturnType<typeof vi.fn>; let live: (e: any) => void; let chats: any[];
beforeEach(() => {
  forgetMeshAnswer(); resetWatchStates(); takeOpenDevices(); setChatStuck(SID, null);
  continueHere = vi.fn(async () => resumed);
  moveChat = vi.fn(async () => ({ ok: true, chatId: 'claude-code:s1' }));
  chats = [{ chatId: 'claude-code:s1', sessionId: 's1', title: 'Chat', device: 'phone', deviceName: 'Phone', isThisDevice: false, deviceOnline: true, contents: 'here', cwd: null, lastUsedMs: null, model: null, runtime: 'claude-code', bytesHere: 0 }];
  const state: MeshState = { on: true, inSet: true, relay: 'ready', devices: [dev('desktop', 'Desktop', { isThis: true }), dev('phone', 'Phone'), dev('home', 'Home server')], hosting: null, joining: null, stale: null };
  (window as any).claude = {
    tags: { list: async () => [] }, session: { destroy: vi.fn(async () => undefined) }, on: { sessionLive: (cb: (e: any) => void) => { live = cb; return () => undefined; } },
    mesh: { state: async () => state, moveFacts: vi.fn(async () => ({ ok: true, facts: { chatId: 'claude-code:s1', targetName: 'x', chatIsHere: false, projectNotShared: false, targetRefuses: null, replyRunning: false, runtime: 'claude-code' } })), continueHere, moveChat, openChat: vi.fn(async () => ({ ok: true, sessionId: 'w' })), chats: async () => chats },
  };
});
afterEach(() => { cleanup(); });

const pick = async (target: RegExp | string) => {
  render(<MeshDeviceChipGate sessionId={SID} />);
  fireEvent.click((await screen.findByText('Phone')).closest('button')!);
  fireEvent.click(screen.getByRole('menuitemradio', { name: target }));
  await screen.findByRole('dialog');
  await waitFor(() => expect(screen.queryByText('Checking…')).toBeNull());
};
const noError = () => { expect(screen.queryByText(/did not finish|no reason/i)).toBeNull(); expect(screen.queryByText('Something went wrong')).toBeNull(); };
const gone = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

// the same popups on a computer's window and at a phone's width
describe.each([['computer', false], ['phone', true]] as const)('%s', (_name, narrow) => {
  beforeEach(() => { window.matchMedia = ((q: string) => ({ matches: narrow && q.includes('max-width'), media: q, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined })) as never; });

  describe('the device menu popup of a watched chat that arrives here', () => {
    it.each([['This computer'], ['Home server']])('%s: closes by itself', async (target) => {
      watch('phone'); await pick(target);
      arrives();
      await gone(); noError();
      expect(continueHere).not.toHaveBeenCalled(); expect(moveChat).not.toHaveBeenCalled();
    });
    it('a press in the instant the chat arrives counts as done', async () => {
      watch('phone'); await pick('This computer');
      const button = screen.getByRole('button', { name: 'Continue here' });
      act(() => { applyWatchState({ sessionId: SID, hostDevice: 'phone', version: 'ab12', state: 'closed' }); fireEvent.click(button); });
      await gone(); noError();
      expect(continueHere).not.toHaveBeenCalled();
    });
    it('a failure answered after the chat has arrived is not shown', async () => {
      let answer!: (r: unknown) => void;
      continueHere.mockImplementation(() => new Promise((r) => { answer = r; }));
      watch('phone'); await pick('This computer');
      fireEvent.click(screen.getByRole('button', { name: 'Continue here' }));
      await waitFor(() => expect(continueHere).toHaveBeenCalled());
      arrives(); await gone();
      await act(async () => { answer({ ok: false, failure: { reason: 'error' } }); });
      noError(); expect(screen.queryByRole('dialog')).toBeNull();
    });
    it('the engine starting the chat itself is done, not an error', async () => {
      continueHere.mockResolvedValue({ ok: true, sessionId: 's1', started: true });
      watch('phone'); await pick('This computer');
      fireEvent.click(screen.getByRole('button', { name: 'Continue here' }));
      await gone(); noError();
    });
    it('closes when the chat is already on the picked device', async () => {
      watch('phone'); await pick('Home server');
      watch('home');
      await gone(); noError(); expect(moveChat).not.toHaveBeenCalled();
    });
  });

  describe('"Continue this chat here?" over an open chat', () => {
    const ask = async () => {
      render(<ContinueAsk />);
      act(() => { live({ kind: 'mesh-needs-continue', sessionId: SID, chatId: 'claude-code:s1' }); });
      await screen.findByRole('dialog');
    };
    it('closes by itself when the chat arrives here', async () => {
      watch('phone', 'host-offline'); await ask();
      arrives(); await gone();
    });
    it('does not come back with an error from a press answered after it arrived', async () => {
      let answer!: (r: unknown) => void;
      continueHere.mockImplementation(() => new Promise((r) => { answer = r; }));
      watch('phone', 'host-offline'); await ask();
      fireEvent.click(screen.getByRole('button', { name: 'Continue here' }));
      await waitFor(() => expect(continueHere).toHaveBeenCalled());
      arrives(); await gone();
      await act(async () => { answer({ ok: false, failure: { reason: 'error' } }); });
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  describe('the "did not start here" bar', () => {
    it('goes once the chat runs here', async () => {
      chats[0].startFailed = { version: 'ab12', detail: 'x', from: null };
      watch('desktop'); render(<WatchStrip sessionId={SID} />);
      await waitFor(() => expect(document.querySelector('[data-watch-strip], [data-stuck-strip]') ?? screen.queryByRole('button', { name: /Try again/ })).not.toBeNull());
      await screen.findByRole('button', { name: /Try again/ });
      arrives();
      await waitFor(() => expect(screen.queryByRole('button', { name: /Try again/ })).toBeNull());
    });
  });
});

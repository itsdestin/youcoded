// @vitest-environment jsdom
// A built-in chat keeps one tab id on every device, so "the view of it from another device" and "the chat running here"
// have the same id. Ending one must never end the other. Real pieces: the strips the person presses, the real request
// the bridge sends, the computer's session:destroy handler and its watched-chat list.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { bindSessionOps } from '../src/main/ipc/session';
import { findChannel, serveRemoteChannel } from '../src/main/ipc/channel-table';
import { RemoteChats, bindRemoteChats } from '../src/main/mesh-remote-chats';
import { AudienceFills } from '../src/main/audience-fill';
import { bridgeMethods } from '../src/shared/bridge-methods';
import { IPC } from '../src/shared/backend-contract';
import { MeshWatchStripGate, forgetMeshAnswer } from '../src/renderer/components/mesh/mesh-gate';
import { StuckStrip } from '../src/renderer/components/mesh/StuckStrip';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';
import { makeStoreWrapper } from './helpers/chat-store-harness';

const SID = 'native-1'; // the tab, the watched view and the session running here: all one id
const CHAT = `native:${SID}`;
const WINDOW = 7;
let running: Set<string>;                  // sessions this computer runs
let ended: string[];                       // running sessions that were ended
let sent: Array<{ channel: string; args: unknown[] }>; // what the window was told
let chats: RemoteChats;

const proxy = () => ({
  version: 'v-there', hostDevice: 'laptop', state: 'live', close: () => {},
  subscribe(l: any) { queueMicrotask(() => l.onOpen?.({ ok: true, epoch: 'e', headSeq: 0, resume: 'page', before: [], after: [], hostSessionId: SID })); return () => {}; },
});
const watchIt = () => chats.show(proxy() as never, { windowId: WINDOW, name: 'the chat', provider: 'native' });
const viewShown = () => chats.owns(SID);
const tabEnded = () => sent.some((s) => s.channel === IPC.SESSION_DESTROYED && s.args[0] === SID);
/** What the engine does when it starts the chat here: the session first, then the views of it are closed. */
const engineStartsHere = () => { running.add(SID); chats.closeWatchesOf(CHAT, SID); };

const bridge = bridgeMethods({
  call: ((channel: string, payload: unknown) => (channel === 'session:destroy'
    ? Promise.resolve(findChannel(channel)!.handler(payload, { door: 'desktop', windowId: WINDOW } as never))
    : Promise.resolve(undefined))) as never,
});

beforeEach(() => {
  forgetMeshAnswer(); resetWatchStates();
  running = new Set(); ended = []; sent = [];
  chats = new RemoteChats({
    fills: new AudienceFills(), isLocalSession: (id) => running.has(id), defaultWindowId: () => WINDOW,
    toWindow: (_w, channel, args) => { sent.push({ channel, args }); }, chatOfVersion: () => CHAT,
  });
  bindRemoteChats(chats);
  bindSessionOps({ destroySession: async (id: string) => { if (!running.delete(id)) return false; ended.push(id); return true; } } as never);
  (window as any).claude = { session: { destroy: bridge.session.destroy }, on: {}, mesh: {} };
});
afterEach(() => { cleanup(); bindRemoteChats(null); bindSessionOps(null); });

describe('"Continue without project files" on a watched built-in chat', () => {
  it('the chat that starts here stays running and on screen', async () => {
    await watchIt();
    const on = { on: true, inSet: true, relay: 'ready', hosting: null, joining: null, stale: null, devices: [
      { id: 'desktop', name: 'Desktop', platform: 'linux', isThis: true, online: true, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false },
      { id: 'laptop', name: 'Laptop', platform: 'linux', isThis: false, online: false, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false }] };
    (window as any).claude.mesh = {
      state: async () => on,
      moveFacts: async () => ({ ok: true, facts: { chatId: CHAT, targetName: 'Desktop', chatIsHere: false, projectNotShared: false, targetRefuses: null, replyRunning: false, runtime: 'native' } }),
      continueHere: async (r: { talkOnly?: boolean }) => {
        if (!r.talkOnly) return { ok: false, failure: { reason: 'project-missing' } };
        engineStartsHere();
        return { ok: true, sessionId: SID };
      },
    };
    render(<MeshWatchStripGate sessionId={SID} />, { wrapper: makeStoreWrapper([SID]).wrapper });
    act(() => { applyWatchState({ sessionId: SID, hostDevice: 'laptop', version: 'v-there', state: 'host-offline' }); });
    const strip = await screen.findByRole('button', { name: 'Continue here' }) as HTMLButtonElement;
    await waitFor(() => expect(strip.disabled).toBe(false));
    fireEvent.click(strip);
    await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
    const popup = within(await screen.findByRole('dialog'));
    const main = await popup.findByRole('button', { name: 'Continue here' });
    await waitFor(() => expect((main as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(main);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue without project files' }));
    await waitFor(() => expect(running.has(SID) || ended.length > 0).toBe(true));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(ended, 'the chat that just started here was ended').toEqual([]);
    expect(running.has(SID)).toBe(true);
    expect(tabEnded(), 'its tab was taken off the screen').toBe(false);
  });
});

describe('"Send back" on a chat that could not start here', () => {
  it('leaves the view of it on the other device', async () => {
    running.add(SID);
    (window as any).claude.mesh = {
      moveChat: async () => { running.delete(SID); return { ok: true, chatId: CHAT }; },
      openChat: async () => { const r = await watchIt(); return r.ok ? { ok: true, sessionId: r.sessionId } : r; },
    };
    render(<StuckStrip sessionId={SID} stuck={{ kind: 'signed-out', from: { id: 'laptop', name: 'Laptop' }, chatId: CHAT }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send back to Laptop' }));
    // settle: nothing closes the view again
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    await vi.waitFor(() => expect(viewShown(), 'the view was closed with the old copy').toBe(true));
    expect(tabEnded()).toBe(false);
  });
});

// Every way of ending, against every state the one id can be in, from a computer window and from a phone's own page.
describe('ending a view and ending a running chat are two things', () => {
  const doors = {
    window: (what: Parameters<typeof bridge.session.destroy>[1]) => bridge.session.destroy(SID, what),
    'phone page': async (what: Parameters<typeof bridge.session.destroy>[1]) => {
      let asked: unknown;
      bridgeMethods({ call: ((_c: string, p: unknown) => { asked = p; return Promise.resolve(); }) as never }).session.destroy(SID, what);
      await serveRemoteChannel(findChannel('session:destroy')!, asked, { door: 'remote' } as never, { owner: true });
    },
  };
  for (const [from, end] of Object.entries(doors)) {
    it(`${from}: ending the view leaves the chat running here, and its tab`, async () => {
      await watchIt(); running.add(SID);
      await end({ only: 'view' });
      expect([viewShown(), ended, tabEnded()]).toEqual([false, [], false]);
    });
    it(`${from}: a view main has already dropped leaves nothing to end`, async () => {
      await watchIt(); engineStartsHere();
      await end({ only: 'view' });
      expect([ended, running.has(SID)]).toEqual([[], true]);
    });
    it(`${from}: ending the running chat leaves the view of it`, async () => {
      await watchIt();
      await end({ only: 'running' });
      expect([viewShown(), tabEnded(), ended]).toEqual([true, false, []]);
    });
    it(`${from}: ending the running chat ends it`, async () => {
      running.add(SID);
      await end({ only: 'running' });
      expect(ended).toEqual([SID]);
    });
    it(`${from}: the person's own close ends whichever the tab shows`, async () => {
      running.add(SID);
      await end({ userClose: true });
      expect(ended).toEqual([SID]);
      await watchIt();
      await end({ userClose: true });
      expect([viewShown(), tabEnded()]).toEqual([false, true]);
    });
  }
});

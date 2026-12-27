// @vitest-environment jsdom
// The footer's device chip says who runs the chat, for all three kinds. A built-in and an Antigravity chat keep one tab id on every device, so a
// window's record of "another device runs this" must end with the view it came from. Real pieces: the computer's watched-chat list, the window's
// record of it, the chip.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { RemoteChats } from '../src/main/mesh-remote-chats';
import { AudienceFills } from '../src/main/audience-fill';
import { IPC } from '../src/shared/backend-contract';
import { MeshDeviceChipGate, forgetMeshAnswer } from '../src/renderer/components/mesh/mesh-gate';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { makeStoreWrapper } from './helpers/chat-store-harness';

const WINDOW = 7;
const devices = [
  { id: 'desktop', name: 'Desktop', platform: 'linux', isThis: true, online: true, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false },
  { id: 'laptop', name: 'Laptop', platform: 'linux', isThis: false, online: false, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false }];
let running: Set<string>;
let chats: RemoteChats;

beforeEach(() => {
  forgetMeshAnswer(); resetWatchStates(); running = new Set();
  chats = new RemoteChats({
    fills: new AudienceFills(), isLocalSession: (id) => running.has(id), defaultWindowId: () => WINDOW, chatOfVersion: () => 'the-chat',
    toWindow: (_w, channel, args) => { if (channel === IPC.SESSION_WATCH_STATE) act(() => applyWatchState(args[0] as never)); },
  });
  (window as any).claude = { session: {}, on: {}, mesh: { state: async () => ({ on: true, inSet: true, relay: 'ready', devices, hosting: null, joining: null, stale: null }) } };
});
afterEach(() => cleanup());

const watchIt = async (tab: string, provider: 'claude' | 'native' | 'antigravity'): Promise<void> => {
  const proxy = { version: 'v', hostDevice: 'laptop', state: 'live', close: () => {}, nativeSend: async () => ({ state: 'not-sent', reason: 'no-answer', callId: 'c1' }), subscribe(l: any) { queueMicrotask(() => l.onOpen?.({ ok: true, epoch: 'e', headSeq: 0, resume: 'page', before: [], after: [], hostSessionId: tab })); return () => {}; } };
  const r = await chats.show(proxy as never, { windowId: WINDOW, provider });
  expect(r.ok).toBe(true);
};
const chip = async (tab: string): Promise<string> => {
  cleanup();
  const { wrapper: Store } = makeStoreWrapper([tab]);
  render(<EscCloseProvider><MeshDeviceChipGate sessionId={tab} /></EscCloseProvider>, { wrapper: Store });
  return (await screen.findByRole('button')).textContent!;
};

// `here` = the tab id of the session that runs the chat on this computer: Claude Code's gets a new one, the other two the chat's own
describe.each([['claude', 'there-tab', 'here-tab'], ['native', 'n1', 'n1'], ['antigravity', 'a1', 'a1']] as const)('the chip of a %s chat', (provider, there, here) => {
  it('moved here (the computer starts it, then closes the view)', async () => {
    await watchIt(there, provider); expect(await chip(there)).toBe('Laptop');
    running.add(here); chats.closeWatchesOf('the-chat', here);
    expect(await chip(here)).toBe('This computer');
  });
  it('"Continue here" with the other computer off, the view ended before the chat starts here', async () => {
    await watchIt(there, provider);
    chats.close(there);
    running.add(here);
    expect(await chip(here)).toBe('This computer');
  });
  it('"Continue here" with a message the other computer never confirmed', async () => {
    await watchIt(there, provider);
    await expect(chats.nativeSend(there, 'hello', [], 'send-1')).rejects.toThrow();
    running.add(here); chats.closeWatchesOf('the-chat', here);
    // (a Claude Code view has its own tab, and stays with its unconfirmed message beside the new one)
    expect(await chip(here)).toBe('This computer');
  });
  it('moved away, then taken back', async () => {
    running.add(here);
    expect(await chip(here)).toBe('This computer');
    running.delete(here);
    await watchIt(there, provider); expect(await chip(there)).toBe('Laptop');
    running.add(here); chats.closeWatchesOf('the-chat', here);
    expect(await chip(here)).toBe('This computer');
  });
  it('after the app restarts', async () => {
    await watchIt(there, provider);
    resetWatchStates();   // a new window knows nothing until it is told
    running.add(here); chats.closeWatchesOf('the-chat', here);
    expect(await chip(here)).toBe('This computer');
  });
});

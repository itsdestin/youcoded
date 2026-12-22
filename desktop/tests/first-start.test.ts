// After a move, a session only counts as started once it is really up: Claude Code can exit within moments of being started
// (two-computer run 19p: the start "succeeded", the process died, nothing ran the chat and nobody was told).
import { afterEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import { FirstStarts } from '../src/main/first-start';
import { makeMoveHost, type MoveHostDeps } from '../src/main/mesh-move-host';
import { bindMeshHost } from '../src/main/mesh/watch/app-bridge';
import { bindMoveHost } from '../src/main/mesh/move-bridge';
import { claudeModels } from '../src/main/host-models';
import { MeshDevicesUi } from '../src/main/mesh/devices-ui';

afterEach(() => { bindMeshHost(null); bindMoveHost(null); vi.useRealTimers(); });

describe('first start of a session', () => {
  it('is up at its first SessionStart, and not up when it exits with an error before that', async () => {
    const f = new FirstStarts();
    f.expect('d1', 'one'); f.up('d1'); f.ended('d1', 1);
    expect(await f.outcome('one')).toBe(true);
    f.expect('d2', 'two'); const two = f.outcome('two'); f.ended('d2', 1);
    expect(await two).toBe(false);
  });
  it('a session the person or the app closed is not a failed start', async () => {
    const f = new FirstStarts(); f.expect('d', 'c'); f.ended('d', 0);
    expect(await f.outcome('c')).toBe(true);
  });
  it('a session still alive after a short wait counts as up, and a chat nobody started is not judged', async () => {
    vi.useFakeTimers(); const f = new FirstStarts(5000); f.expect('d', 'c'); const r = f.outcome('c');
    await vi.advanceTimersByTimeAsync(5000);
    expect(await r).toBe(true);
    expect(await f.outcome('never')).toBe(true);
  });
});

it('a start on the target whose process exits at once answers "not started"', async () => {
  const live = new Map<string, string>();
  bindMeshHost({ sessionIdForChat: (c: string) => live.get(c) ?? null, chatIdForSession: () => null } as never);
  const app = makeMoveHost({
    busy: () => ({ reply: false, waiting: false }), providerOf: () => null, destroySession: async () => true, ownerOf: () => null,
    createSession: async () => { live.set('claude-code:c', 's'); return null; },
    claudeSignIn: async () => 'signed-in', modelsFor: async () => claudeModels(),
    cameUp: async () => false,
  } as MoveHostDeps);
  expect(await app.startSession({ chat: 'claude-code:c', cwd: os.tmpdir(), runtime: 'claude-code', model: null, provider: null, sessionId: 'c' })).toBe(false);
});

describe('Continue here, once the window has started the chat', () => {
  const rig = (up: boolean, online = true) => {
    const moveChatTo = vi.fn(async () => ({ ok: true as const, notes: [] }));
    bindMoveHost({ cameUp: async () => up } as never);
    const ui = new MeshDevicesUi({ holdForContinue: async () => ({ refused: null, notes: [], held: null }), releaseContinue: () => {}, takeOver: async () => 'e', chatOfVersion: () => 'claude-code:abc', inSet: () => true, hostStatus: () => ({ outcome: 'placed' }), removedHere: () => false, roster: { activeDevices: () => [] }, moveChatTo } as never);
    (ui as never as { chatFacts: () => Promise<unknown> }).chatFacts = async () => [{ chatId: 'claude-code:abc', device: 'aa', deviceName: 'Desktop', isThisDevice: false, deviceOnline: online, cwd: null }];
    return { ui, moveChatTo };
  };
  it('gives the chat back to the device it came from when it exited at once', async () => {
    const t = rig(false); await t.ui.continueHere({ chatId: 'claude-code:abc' });
    expect(await t.ui.continueHere({ chatId: 'claude-code:abc', startedSession: 'abc' })).toEqual({ ok: false, failure: { reason: 'cannot-start' } });
    expect(t.moveChatTo).toHaveBeenCalledWith('aa', 'claude-code:abc');
  });
  it('does nothing when it is up', async () => {
    const t = rig(true); await t.ui.continueHere({ chatId: 'claude-code:abc' });
    expect(await t.ui.continueHere({ chatId: 'claude-code:abc', startedSession: 'abc' })).toEqual({ ok: true, sessionId: 'abc' });
    expect(t.moveChatTo).not.toHaveBeenCalled();
  });
  it('keeps the chat here (it can be started again) when the other device is off', async () => {
    const t = rig(false, false); await t.ui.continueHere({ chatId: 'claude-code:abc' });
    expect(await t.ui.continueHere({ chatId: 'claude-code:abc', startedSession: 'abc' })).toEqual({ ok: false, failure: { reason: 'cannot-start' } });
    expect(t.moveChatTo).not.toHaveBeenCalled();
  });
});

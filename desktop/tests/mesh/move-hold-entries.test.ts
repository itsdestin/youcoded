// M7: while a chat is being moved away, EVERY way that feeds its session refuses, by one shared check at the entry of each: messages, raw terminal typing, skills, queue send-now, retry and continue, helper steering,
// /compact and /clear, mode steps and settings, and prompt answers. Stop is never held. The test goes by MECHANISM: it asks the channel table for each entry and calls it with the hold up.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findChannel } from '../../src/main/ipc/channel-table';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { bindSessionOps } from '../../src/main/ipc/session';
import { holdsWaiting, onClosedChatInput } from '../../src/main/ipc/watched';

const sendInput = vi.fn(() => false);

afterEach(() => { setActiveMeshUi(null); bindMeshHost(null); bindSessionOps(null); sendInput.mockClear(); });
function hold(on: boolean) {
  bindSessionOps({ sessionManager: { sendInput, isControlReady: () => false }, liveFacts: undefined } as never);
  bindMeshHost({ chatIdForSession: () => 'claude-code:abc', sessionIdForChat: () => 's1' } as never);
  setActiveMeshUi({ sendHeld: () => (on ? { why: 'moving', to: 'Desktop' } : null) } as never);
}
const nativeHost = () => ({ sendQueuedNow: vi.fn(() => true), retryStalledStep: vi.fn(), continueTurn: vi.fn(), invokeSkill: vi.fn(async () => ({ ok: true })), compact: vi.fn(async () => ({ ok: true })), clear: vi.fn(() => ({ ok: true })), steerFromUser: vi.fn(() => ({ ok: true })), isIdle: vi.fn(() => false), interrupt: vi.fn() });
const call = async (name: string, payload: unknown, host: ReturnType<typeof nativeHost>) => {
  const def = findChannel(name); if (!def) throw new Error(`no ${name}`);
  try { return await Promise.race([def.handler(payload as never, { runtime: { nativeHost: host, records: {}, agy: { has: () => false } }, door: 'desktop' } as never), new Promise((_r, rej) => setTimeout(() => rej(new Error(`${name} reached the app's session code`)), 500))]); } catch (e) { throw new Error(`${name}: ${(e as Error).message}`); }
};
const SAID = /Moving this chat to Desktop/;

describe('every entry that feeds the session of a chat being moved away refuses (by one shared check)', () => {
  it('answers that carry a message say the same sentence', async () => {
    hold(true); const h = nativeHost();
    expect(JSON.stringify(await call('session:claude-control', { sessionId: 's1', request: { kind: 'send-text', text: 'hi', sendId: 'a1' } }, h))).toMatch(SAID);
    expect(JSON.stringify(await call('session:claude-control', { sessionId: 's1', request: { kind: 'command', command: 'compact', args: '' } }, h))).toMatch(SAID);
    expect(JSON.stringify(await call('session:claude-control', { sessionId: 's1', request: { kind: 'command', command: 'clear', args: '' } }, h))).toMatch(SAID);
    expect(JSON.stringify(await call('native:invoke-skill', { sessionId: 's1', skill: 'x' }, h))).toMatch(SAID);
    expect(JSON.stringify(await call('native:compact', { sessionId: 's1' }, h))).toMatch(SAID);
    expect(JSON.stringify(await call('native:clear', { sessionId: 's1' }, h))).toMatch(SAID);
    expect(JSON.stringify(await call('specialists:steer', { sessionId: 's1', childId: 'c', text: 't' }, h))).toMatch(SAID);
    expect(JSON.stringify(await call('mode:cycle', { sessionId: 's1' }, h))).toMatch(SAID);
    expect(JSON.stringify(await call('mode:set', { sessionId: 's1', setting: 'fast', value: 'on' }, h))).toMatch(SAID);
    expect(JSON.stringify(await call('prompt:answer', { sessionId: 's1', request: { requestId: 'r', index: 1, label: 'x' } }, h))).toMatch(SAID);
    expect(h.invokeSkill).not.toHaveBeenCalled(); expect(h.compact).not.toHaveBeenCalled(); expect(h.clear).not.toHaveBeenCalled(); expect(h.steerFromUser).not.toHaveBeenCalled();
  });
  it('the entries that answer yes/no, or nothing, do nothing', async () => {
    hold(true); const h = nativeHost();
    expect(await call('native:queue-send-now', { sessionId: 's1', queueId: 'q' }, h)).toBe(false);
    await call('native:retry', { sessionId: 's1' }, h); await call('native:continue-turn', { sessionId: 's1' }, h);
    expect(h.sendQueuedNow).not.toHaveBeenCalled(); expect(h.retryStalledStep).not.toHaveBeenCalled(); expect(h.continueTurn).not.toHaveBeenCalled();
  });
  it('raw typing into the terminal is not sent while held, but a lone Escape (a stop) still is', async () => {
    hold(true);
    const def = findChannel('session:input')!;
    def.handler({ sessionId: 's1', text: 'rm -rf\r' } as never, {} as never);
    expect(sendInput).not.toHaveBeenCalled();
    def.handler({ sessionId: 's1', text: '\x1b' } as never, {} as never);     // a lone Escape (a stop) still goes through
    expect(sendInput).toHaveBeenCalledWith('s1', '\x1b');
  });
  it('typing into a chat that is closed here asks "Continue this chat here?": Enter in the terminal and a sent message, not single letters, not a chat on its way elsewhere', async () => {
    hold(true); const asked: string[] = []; onClosedChatInput((s, c) => asked.push(`${s} ${c}`)); const h = nativeHost();
    const input = findChannel('session:input')!;
    input.handler({ sessionId: 's1', text: 'ls\r' } as never, {} as never);
    expect(asked, 'being moved: it has its own words').toEqual([]);
    setActiveMeshUi({ sendHeld: () => ({ why: 'closed' }) } as never);
    input.handler({ sessionId: 's1', text: 'l' } as never, {} as never);
    expect(asked).toEqual([]);
    input.handler({ sessionId: 's1', text: '\r' } as never, {} as never);
    await call('native:compact', { sessionId: 's1' }, h);
    expect(asked).toEqual(['s1 claude-code:abc', 's1 claude-code:abc']);
    expect(sendInput).not.toHaveBeenCalled();
  });
  // two-computer run 19, chunk B: a late message pressed as the move starts. Answered loudly in both states, never as accepted; the renderer then gives the words back (tests/mesh-late-send-after-move.test.tsx).
  it('a queued send is refused with "retryable" and the device name while held, and once the session has ended it is answered as not taken, never as queued', async () => {
    const enqueue = { kind: 'enqueue', queueId: '11111111-1111-4111-8111-111111111111', payload: { sendEpoch: '22222222-2222-4222-8222-222222222222', sendId: 'send-1', originalText: 'LATE-MSG', attachments: [], displayContent: 'LATE-MSG' } };
    const queueAction = vi.fn(async () => ({ status: 'unavailable' }));
    bindSessionOps({ sessionManager: { sendInput, isControlReady: () => false, getSession: () => undefined }, liveFacts: undefined, queueAction } as never);
    bindMeshHost({ chatIdForSession: () => 'claude-code:abc', sessionIdForChat: () => null } as never);
    setActiveMeshUi({ sendHeld: () => ({ why: 'moving', to: 'Desktop' }) } as never);
    const def = findChannel('session:queue-action')!; const ctx = { runtime: {}, door: 'desktop' } as never;
    expect(await def.handler({ sessionId: 's1', action: enqueue } as never, ctx)).toMatchObject({ status: 'rejected', retryable: true, heldFor: 'Desktop' });
    expect(queueAction).not.toHaveBeenCalled();
    // the move has finished and the old session is gone: the hold is let go and nothing is running to take the message
    setActiveMeshUi({ sendHeld: () => null } as never);
    expect(await def.handler({ sessionId: 's1', action: enqueue } as never, ctx)).toMatchObject({ status: 'unavailable' });
  });
  // the moment a moved chat's new program is coming up where an older one was still marked: the chat still reads as closed
  it('a message sent in the instant a moved chat is starting is refused, not delivered; sent again once the program has reported in, it is delivered once', async () => {
    const enqueue = { kind: 'enqueue', queueId: '11111111-1111-4111-8111-111111111111', payload: { sendEpoch: '22222222-2222-4222-8222-222222222222', sendId: 'send-2', originalText: 'EARLY-MSG', attachments: [], displayContent: 'EARLY-MSG' } };
    const queueAction = vi.fn(async () => ({ status: 'queued' }));
    bindSessionOps({ sessionManager: { sendInput, isControlReady: () => true, getSession: () => ({ provider: 'claude' }) }, liveFacts: undefined, queueAction } as never);
    bindMeshHost({ chatIdForSession: () => 'claude-code:abc', sessionIdForChat: () => 's1' } as never);
    setActiveMeshUi({ sendHeld: () => ({ why: 'closed' }) } as never);
    const def = findChannel('session:queue-action')!; const ctx = { runtime: {}, door: 'desktop' } as never;
    const reply = await def.handler({ sessionId: 's1', action: enqueue } as never, ctx) as { status: string; heldFor?: string };
    expect(reply).toMatchObject({ status: 'rejected', retryable: true });
    expect(reply.heldFor, 'not said to be moving').toBeUndefined();
    expect(queueAction).not.toHaveBeenCalled();
    setActiveMeshUi({ sendHeld: () => null } as never);
    expect(await def.handler({ sessionId: 's1', action: enqueue } as never, ctx)).toMatchObject({ status: 'queued' });
    expect(queueAction).toHaveBeenCalledTimes(1);
  });
  it('a waiting message can be removed from a chat that waits for "Continue here" (its words go back to the box), not from one being moved', async () => {
    const queueAction = vi.fn(async () => ({ status: 'done' }));
    bindSessionOps({ sessionManager: { sendInput, isControlReady: () => false, getSession: () => ({ provider: 'claude' }) }, liveFacts: undefined, queueAction } as never);
    bindMeshHost({ chatIdForSession: () => 'claude-code:abc', sessionIdForChat: () => 's1' } as never);
    const def = findChannel('session:queue-action')!; const ctx = { runtime: {}, door: 'desktop' } as never;
    const remove = { sessionId: 's1', action: { kind: 'remove', itemId: '11111111-1111-4111-8111-111111111111' } };
    setActiveMeshUi({ sendHeld: () => ({ why: 'moving', to: 'Desktop' }) } as never);
    expect(await def.handler(remove as never, ctx)).toMatchObject({ status: 'rejected', retryable: true });
    expect(queueAction).not.toHaveBeenCalled();
    setActiveMeshUi({ sendHeld: () => ({ why: 'closed' }) } as never);
    expect(await def.handler(remove as never, ctx)).toMatchObject({ status: 'done' });
  });
  it('Stop is never held, and with no hold everything is as it was', async () => {
    hold(true); const h = nativeHost();
    await call('native:interrupt', { sessionId: 's1' }, h);
    expect(h.interrupt).toHaveBeenCalled();
    hold(false);
    expect(await call('native:queue-send-now', { sessionId: 's1', queueId: 'q' }, h)).toBe(true);
    expect(h.sendQueuedNow).toHaveBeenCalled();
  });
});

describe('a message waiting in line', () => {
  it('stays there while the chat is closed or needs an update, and travels with a chat that is moving', () => {
    hold(true);
    expect(holdsWaiting('s1')).toBe(false);
    for (const [why, stays] of [['closed', true], ['update', true]] as const) { setActiveMeshUi({ sendHeld: () => ({ why }) } as never); expect(holdsWaiting('s1')).toBe(stays); }
    setActiveMeshUi({ sendHeld: () => null } as never);
    expect(holdsWaiting('s1')).toBe(false);
  });
});

describe('a message sent to a chat that needs an update', () => {
  it('says the update sentence in both kinds of chat, never "moving"', async () => {
    hold(true); setActiveMeshUi({ sendHeld: () => ({ why: 'update' }) } as never);
    const h = nativeHost();
    expect(await call('native:send', { sessionId: 's1', text: 'hi', attachments: [] }, h)).toEqual({ status: 'failed', reason: 'update-needed' });
    const queued = await call('session:queue-action', { sessionId: 's1', action: { kind: 'enqueue', queueId: '11111111-2222-4333-8444-555555555555', payload: { sendEpoch: '66666666-7777-4888-9999-aaaaaaaaaaaa', sendId: 'send-1', originalText: 'hi', displayContent: 'hi', attachments: [] } } }, h);
    expect(queued).toMatchObject({ status: 'rejected', notSent: { reason: 'update-needed' } });
    expect(queued).not.toHaveProperty('heldFor');
  });
});

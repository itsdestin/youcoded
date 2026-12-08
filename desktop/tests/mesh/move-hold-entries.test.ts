// M7: while a chat is being moved away, EVERY way that feeds its session refuses, by one shared check at the entry of each: messages, raw terminal typing, skills, queue send-now, retry and continue, helper steering,
// /compact and /clear, mode steps and settings, and prompt answers. Stop is never held. The test goes by MECHANISM: it asks the channel table for each entry and calls it with the hold up.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findChannel } from '../../src/main/ipc/channel-table';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { bindSessionOps } from '../../src/main/ipc/session';

const sendInput = vi.fn(() => false);

afterEach(() => { setActiveMeshUi(null); bindMeshHost(null); bindSessionOps(null); sendInput.mockClear(); });
function hold(on: boolean) {
  bindSessionOps({ sessionManager: { sendInput, isControlReady: () => false }, liveFacts: undefined } as never);
  bindMeshHost({ chatIdForSession: () => 'claude-code:abc', sessionIdForChat: () => 's1' } as never);
  setActiveMeshUi({ sendHeld: () => (on ? 'Desktop' : null) } as never);
}
const nativeHost = () => ({ sendQueuedNow: vi.fn(() => true), retryStalledStep: vi.fn(), continueTurn: vi.fn(), invokeSkill: vi.fn(async () => ({ ok: true })), compact: vi.fn(async () => ({ ok: true })), clear: vi.fn(() => ({ ok: true })), steerFromUser: vi.fn(() => ({ ok: true })), interrupt: vi.fn() });
const call = async (name: string, payload: unknown, host: ReturnType<typeof nativeHost>) => {
  const def = findChannel(name); if (!def) throw new Error(`no ${name}`);
  try { return await Promise.race([def.handler(payload as never, { runtime: { nativeHost: host, records: {} }, door: 'desktop' } as never), new Promise((_r, rej) => setTimeout(() => rej(new Error(`${name} reached the app's session code`)), 500))]); } catch (e) { throw new Error(`${name}: ${(e as Error).message}`); }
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
  it('Stop is never held, and with no hold everything is as it was', async () => {
    hold(true); const h = nativeHost();
    await call('native:interrupt', { sessionId: 's1' }, h);
    expect(h.interrupt).toHaveBeenCalled();
    hold(false);
    expect(await call('native:queue-send-now', { sessionId: 's1', queueId: 'q' }, h)).toBe(true);
    expect(h.sendQueuedNow).toHaveBeenCalled();
  });
});

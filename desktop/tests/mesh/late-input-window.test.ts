// Two-computer run 19: a message sent about 0.1 s before a move completed was lost with no trace. The move asks the app "is anything on its way into this session" right after it sets the hold; input the
// session had taken (or was still taking) but Claude had not recorded yet read as "no", so the move sealed and ended the session under it. This drives the REAL entry handlers with a real record and shows the answer
// the move gets at each instant: while a queued send is still being taken, right after text is typed into the terminal, and after the line is recorded.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findChannel } from '../../src/main/ipc/channel-table';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { bindSessionOps } from '../../src/main/ipc/session';
import { SessionRecords } from '../../src/main/session-record';

afterEach(() => { setActiveMeshUi(null); bindMeshHost(null); bindSessionOps(null); });
const S = 's1';
const enqueue = { kind: 'enqueue', queueId: '11111111-1111-4111-8111-111111111111', payload: { sendEpoch: '22222222-2222-4222-8222-222222222222', sendId: 'send-1', originalText: 'LATE', attachments: [], displayContent: 'LATE' } };

describe('input the session has taken but Claude has not recorded is "busy" for a move, at every instant', () => {
  it('a queued send is visible to the move from the moment it passes the entry check, until its answer', async () => {
    const records = new SessionRecords(); records.begin(S);
    let answer!: (r: unknown) => void;
    const queueAction = vi.fn(() => new Promise((res) => { answer = res; }));
    bindSessionOps({ sessionManager: { sendInput: vi.fn(() => true), getSession: () => undefined }, liveFacts: undefined, queueAction } as never);
    bindMeshHost({ chatIdForSession: () => 'claude-code:abc', sessionIdForChat: () => S } as never);
    setActiveMeshUi({ sendHeld: () => null } as never);
    const ctx = { runtime: { records }, door: 'desktop' } as never;
    const pending = findChannel('session:queue-action')!.handler({ sessionId: S, action: enqueue } as never, ctx);
    expect(records.busy(S).reply).toBe(true);                        // before: false (nothing was noted until the disk work finished), so the move sealed and ended the session
    await vi.waitFor(() => expect(queueAction).toHaveBeenCalled());
    expect(records.busy(S).reply).toBe(true);
    answer({ status: 'queued' }); await pending;
    expect(records.busy(S).reply).toBe(false);                       // the send is over and (in this fake) nothing noted it as taken: the answer is honest both ways
  });
  it('a refused or failed queued send stops counting', async () => {
    const records = new SessionRecords(); records.begin(S);
    bindSessionOps({ sessionManager: { getSession: () => undefined }, queueAction: vi.fn(async () => { throw new Error('boom'); }) } as never);
    bindMeshHost({ chatIdForSession: () => 'claude-code:abc', sessionIdForChat: () => S } as never);
    setActiveMeshUi({ sendHeld: () => null } as never);
    await findChannel('session:queue-action')!.handler({ sessionId: S, action: enqueue } as never, { runtime: { records }, door: 'desktop' } as never).catch(() => undefined);
    expect(records.busy(S).reply).toBe(false);
  });
  it('text typed with Enter into the terminal counts at once (no send id needed) until its line is recorded; a bare answer to a pop-up does not count', () => {
    const records = new SessionRecords(); records.begin(S);
    bindSessionOps({ sessionManager: { sendInput: vi.fn(() => true) }, liveFacts: undefined } as never);
    bindMeshHost({ chatIdForSession: () => 'claude-code:abc', sessionIdForChat: () => S } as never);
    setActiveMeshUi({ sendHeld: () => null } as never);
    const def = findChannel('session:input')!; const ctx = { runtime: { records } } as never;
    def.handler({ sessionId: S, text: 'y\r' } as never, ctx);
    expect(records.busy(S).reply).toBe(false);
    def.handler({ sessionId: S, text: 'LATE-MSG reply exactly LATE-OK\r' } as never, ctx);
    expect(records.busy(S).reply).toBe(true);
    records.note(S, 'transcript:event', { sessionId: S, type: 'user-message', uuid: 'u1', timestamp: 1, data: { text: 'LATE-MSG reply exactly LATE-OK' } });
    records.note(S, 'transcript:event', { sessionId: S, type: 'turn-complete', uuid: 't1', timestamp: 2, data: {} });
    expect(records.busy(S).reply).toBe(false);
  });
});

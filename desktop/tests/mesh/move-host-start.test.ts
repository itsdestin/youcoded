// A hand-over starts the chat at its destination while a window there may be resuming it too: one start, and neither is called a failure.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeMoveHost, type MoveHostDeps } from '../../src/main/mesh-move-host';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { createResumeAdmission } from '../../src/main/conversations/resume-admission';

afterEach(() => bindMeshHost(null));

describe("a start that meets a window's own start of the same conversation", () => {
  it.each([[true], [false]])("waits for it (it comes up: %s) and starts nothing of its own", async (comesUp) => {
    let session: string | null = null; let starting = true;
    bindMeshHost({ sessionIdForChat: () => session, chatIdForSession: () => null } as never);
    const createSession = vi.fn(async () => ({ id: 'second' }));
    const host = makeMoveHost({ startingFor: () => starting, createSession, newChatWaitMs: 5_000 } as unknown as MoveHostDeps);
    setTimeout(() => { if (comesUp) session = 'first'; starting = false; }, 400);
    expect(await host.startSession({ chat: 'claude-code:c1', sessionId: 'c1', cwd: '/', runtime: 'claude-code', model: null, provider: null })).toBe(comesUp);
    expect(createSession).not.toHaveBeenCalled();
  });
  // what broke (review): the move looked done while the chat ran nowhere
  it('a window start still not up when the wait ends is reported as a failed start, and nothing of its own is started', async () => {
    bindMeshHost({ sessionIdForChat: () => null, chatIdForSession: () => null } as never);
    const createSession = vi.fn(async () => ({ id: 'second' }));
    const host = makeMoveHost({ startingFor: () => true, createSession, newChatWaitMs: 500 } as unknown as MoveHostDeps);
    expect(await host.startSession({ chat: 'claude-code:c1', sessionId: 'c1', cwd: '/', runtime: 'claude-code', model: null, provider: null })).toBe(false);
    expect(host.startFailure?.('claude-code:c1')).toBe('A window on this device was already starting this chat.');
    expect(createSession).not.toHaveBeenCalled();
  });
});

// The app's real start gate under both callers: what is counted is programs launched.
describe('the hand-over\'s start and the window\'s own resume', () => {
  type Order = 'window first' | 'hand-over first' | 'the same moment' | 'the window after it is up';
  const orders: Order[] = ['window first', 'hand-over first', 'the same moment', 'the window after it is up'];
  it.each((['claude-code', 'native'] as const).flatMap((runtime) => orders.map((order) => [runtime, order] as const)))('%s, %s: one program, and both get it', async (runtime, order) => {
    let session: string | null = null; let launches = 0; let launched!: () => void;
    const underWay = new Promise<void>((r) => { launched = r; });
    bindMeshHost({ sessionIdForChat: () => session, chatIdForSession: () => null } as never);
    const gate = createResumeAdmission<{ id: string }>({ acquire: async () => null, release: async () => undefined, getLive: () => (session ? { id: session } : undefined) });
    // ipc-handlers' createSession: the conversation is marked as starting, then the gate
    const starting = new Set<string>();
    const resume = async (): Promise<unknown> => {
      starting.add('c1');
      try {
        return await gate.open('c1', async () => { launches++; launched(); await new Promise((r) => setTimeout(r, 100)); session = `s${launches}`; return { id: session }; }, false);
      } finally { starting.delete('c1'); }
    };
    const host = makeMoveHost({ startingFor: () => starting.has('c1'), createSession: resume, cameUp: async () => true, modelsFor: async () => ({ native: [{ providerId: 'p', modelId: 'm', label: 'M' }], claude: [], providerLabels: {} }), newChatWaitMs: 5_000 } as unknown as MoveHostDeps);
    const handOver = (): Promise<boolean> => host.startSession({ chat: `${runtime}:c1`, sessionId: 'c1', cwd: '/', runtime, ...(runtime === 'native' ? { model: 'm', provider: 'p' } : { model: null, provider: null }) });
    let both: [Promise<boolean>, Promise<unknown>];
    if (order === 'window first') { const w = resume(); both = [handOver(), w]; }
    else if (order === 'the same moment') both = [handOver(), resume()];
    else if (order === 'hand-over first') { const h = handOver(); await underWay; both = [h, resume()]; }
    else { const h = handOver(); await h; both = [h, resume()]; }
    expect(await Promise.all(both)).toEqual([true, { id: 's1' }]);
    expect(launches).toBe(1);
  });
});

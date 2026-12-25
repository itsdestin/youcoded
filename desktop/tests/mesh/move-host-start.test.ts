// A hand-over starts the chat at its destination while a window there may be resuming it too: one start, and neither is called a failure.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeMoveHost, type MoveHostDeps } from '../../src/main/mesh-move-host';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';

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
});

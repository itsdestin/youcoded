// A chat another device starts here: this computer's own Skip permissions switch decides, and a mode or folder it names is used only when this computer knows it.
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeMoveHost, type MoveHostDeps } from '../../src/main/mesh-move-host';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';

afterEach(() => bindMeshHost(null));

const here = os.tmpdir();
function host(skipAllowed: boolean) {
  let session: string | null = null;
  bindMeshHost({ sessionIdForChat: () => session, chatIdForSession: (id: string) => (id ? 'claude-code:n1' : null) } as never);
  const createSession = vi.fn(async (_o: Record<string, unknown>, _own?: Record<string, unknown>) => { session = 's1'; return { id: 's1' }; });
  const createNewSession = vi.fn(async (_o: Record<string, unknown>, _own: Record<string, unknown>) => ({ id: 's2' }));
  const h = makeMoveHost({
    createSession, createNewSession, skipAllowed: async () => skipAllowed, cameUp: async () => true, projects: () => [{ path: here, nickname: 'P', addedAt: 0 }],
    modelsFor: async () => ({ native: [], claudeAliases: ['sonnet'], providerLabels: {} }), claudeSignIn: async () => 'signed-in', deviceModes: async () => ({ effort: 'auto', fast: false }),
  } as unknown as MoveHostDeps);
  return { h, createSession, createNewSession };
}
const moved = (mode: string | null, cwd: string | null = here) => ({ chat: 'claude-code:c1', sessionId: 'c1', cwd, runtime: 'claude-code' as const, model: null, provider: null, fresh: { cwd, model: null, mode, effort: null, fast: null } });
const wish = { kind: 'claude-code' as const, project: here, model: null, provider: null, preset: null, effort: null, fast: null, mode: 'bypass' as const };

describe('a chat another device starts here', () => {
  it.each([true, false])('skips permissions only when this computer allows it (%s)', async (allowed) => {
    const a = host(allowed);
    expect(await a.h.startSession(moved('bypass'))).toBe(true);
    expect(a.createSession.mock.calls[0][0].skipPermissions).toBe(allowed);
    expect(a.createSession.mock.calls[0][1]?.mode).toBe(allowed ? 'bypass' : undefined);
    const b = host(allowed);
    await b.h.startNewChat!(wish);
    expect(b.createNewSession.mock.calls[0][0].skipPermissions).toBe(allowed);
    expect((await b.h.newChatOffer!()).skipAllowed).toBe(allowed);
  });
  it('a mode this computer does not know is left out', async () => {
    const a = host(true);
    await a.h.startSession(moved('--anything'));
    expect(a.createSession.mock.calls[0][1]?.mode).toBeUndefined();
  });
  it('a new chat starts only in a folder saved here', async () => {
    const a = host(true);
    const other = process.cwd();
    expect(await a.h.canStart(moved(null, other))).toBe('project-missing');
    expect(await a.h.startSession(moved(null, other))).toBe(false);
    expect(a.createSession).not.toHaveBeenCalled();
    expect(await a.h.canStart(moved(null))).toBeNull();
  });
});

// @vitest-environment jsdom
// A best set signed out or offline is sent once you are signed in and the scores service answers.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
import { publishScore } from '../src/renderer/components/game/publish-score';

const account: { signedIn: boolean; user: { id: string } | null; startSignIn: () => void } = {
  signedIn: true, user: { id: 'github:1' }, startSignIn: () => {},
};
vi.mock('../src/renderer/state/account-context', () => ({ useAccount: () => account }));
vi.mock('../src/renderer/state/game-context', () => ({
  useGameState: () => ({ screen: 'lobby', connected: true, username: 'me', onlineUsers: [], partyError: null, challengeFrom: null }),
  useGameDispatch: () => () => {},
}));
vi.mock('../src/renderer/state/theme-context', () => ({ useTheme: () => ({ applyGameDefaultWidth: () => {} }) }));
vi.mock('../src/renderer/hooks/useMatchReport', () => ({ useMatchReport: () => {} }));
vi.mock('../src/renderer/components/game/FriendsPanel', () => ({ default: () => null }));

import ArcadeShell from '../src/renderer/components/game/ArcadeShell';

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  });
  account.user = { id: 'github:1' };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const ok = { ok: true as const, value: { best: 40, is_best: true } };
const offline = { ok: false as const, status: 0, message: 'fetch failed' };

function mount(submitScore: ReturnType<typeof vi.fn>) {
  (window as unknown as { claude: unknown }).claude = {
    arcade: { status: async () => ({ ok: true, value: {} }), leaderboard: async () => offline, submitScore },
  };
  const conn = { leaveGame: () => {}, reconnectLobby: () => {} } as never;
  return render(<ArcadeShell connection={conn} chessConnection={conn} />);
}

describe('a score that never reached the server', () => {
  it('is sent on the next signed-in visit, and only once', async () => {
    await publishScore({ submitScore: async () => offline } as never, 'flappy', 31, null);
    const submit = vi.fn(async () => ok);
    mount(submit);
    await waitFor(() => expect(submit).toHaveBeenCalledWith('flappy', 31));
    cleanup();
    mount(submit);
    // settle: nothing more should be sent
    await new Promise((r) => setTimeout(r, 20));
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('keeps the higher of two unsent runs', async () => {
    const down = { submitScore: async () => offline } as never;
    await publishScore(down, 'flappy', 31, null);
    await publishScore(down, 'flappy', 5, null);
    const submit = vi.fn(async () => ok);
    mount(submit);
    await waitFor(() => expect(submit).toHaveBeenCalledWith('flappy', 31));
  });

  it('is never posted to a different account', async () => {
    await publishScore({ submitScore: async () => offline } as never, 'flappy', 31, 'github:2');
    const submit = vi.fn(async () => ok);
    mount(submit);
    await new Promise((r) => setTimeout(r, 20));
    expect(submit).not.toHaveBeenCalled();
  });

  it('is not kept when the server refuses the number itself', async () => {
    await publishScore({ submitScore: async () => ({ ok: false, status: 400, message: 'bad' }) } as never, 'flappy', 31, null);
    const submit = vi.fn(async () => ok);
    mount(submit);
    await new Promise((r) => setTimeout(r, 20));
    expect(submit).not.toHaveBeenCalled();
  });

  it('drops a held score the server refuses when it is sent again', async () => {
    await publishScore({ submitScore: async () => offline } as never, 'flappy', 31, null);
    const refuse = vi.fn(async () => ({ ok: false, status: 400, message: 'bad' }));
    mount(refuse);
    await waitFor(() => expect(refuse).toHaveBeenCalledTimes(1));
    cleanup();
    mount(refuse);
    // settle: nothing more should be sent
    await new Promise((r) => setTimeout(r, 20));
    expect(refuse).toHaveBeenCalledTimes(1);
  });

  it('nothing is sent for a best with no unsent record', async () => {
    localStorage.setItem('youcoded-game-best-flappy', '99');
    const submit = vi.fn(async () => ok);
    mount(submit);
    await new Promise((r) => setTimeout(r, 20));
    expect(submit).not.toHaveBeenCalled();
  });
});

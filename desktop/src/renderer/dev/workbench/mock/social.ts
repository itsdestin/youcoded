import type { MarketplaceUser } from '../../../../main/marketplace-auth-store';
import { JAKE_ID, JAKE_USERNAME } from '../fake-party';
import {
  MIRA_ID,
  arcadeStatusFor,
  arcadeBoardFor,
  arcadeRecordsFor,
  arcadeVersusIsDown,
  type ArcadeScenario,
} from '../arcade-fixtures';
import type { Ns, MockContext } from './context';

// Workbench fake: account, friends and the arcade.

export function createSocialMocks(ctx: MockContext) {
  const { activeScenario } = ctx;
  // `?arcade=<state>` overrides the mapping: the `empty` scenario has no sessions, so no games button.
  const arcadeOverride = typeof location === 'undefined'
    ? null
    : new URLSearchParams(location.search).get('arcade');
  const arcadeScenario: ArcadeScenario =
    (arcadeOverride === 'empty' || arcadeOverride === 'alone'
      || arcadeOverride === 'degraded' || arcadeOverride === 'default')
      ? arcadeOverride
      : activeScenario === 'empty' ? 'empty'
      : activeScenario === 'stress' ? 'alone'
      : activeScenario === 'refused' ? 'degraded'
      : 'default';
  // Signed out is the default. The catch-all's `[]` is truthy, so the app thought a handle-less user had just
  // signed in. `?signedIn=1` flips it.
  const signedInSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('signedIn') === '1';
  // `?handleMissing=1` (with signedIn): no handle yet, so HandlePrompt opens.
  const handleMissingSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('handleMissing') === '1';
  const FIXTURE_USER: MarketplaceUser = {
    id: 'workbench:you', login: 'you', avatar_url: '', display_name: 'You',
    handle: handleMissingSwitch ? null : 'you',
  };
  const account: Ns<'account'> = {
    signedIn: async () => signedInSwitch,
    user: async () => (signedInSwitch ? FIXTURE_USER : null),
    // account-context calls refresh() on window focus, so it must mirror the switch or focus signs out.
    refresh: async () => (signedInSwitch ? FIXTURE_USER : null),
  };
  // One scripted friend, "Jake", so the lobby and a game work. Only when signed in.
  const jakeNowSec = Math.floor(Date.now() / 1000);
  const JAKE_FRIEND = {
    id: JAKE_ID, display_name: JAKE_USERNAME, handle: 'jake', avatar_url: null,
    last_seen_at: jakeNowSec, created_at: jakeNowSec - 86_400,
  };
  // `?friends=`: unset = Jake; `many` = four (online, in a game, last seen, never seen); `requests` adds one
  // each way; `none` = no friends.
  const friendsSwitch = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('friends');
  const friendCard = (id: string, name: string, lastSeen: number | null) => ({
    id, display_name: name, handle: name.toLowerCase(), avatar_url: null,
    last_seen_at: lastSeen, created_at: jakeNowSec - 86_400,
  });
  // `lots`: twelve friends, so the list scrolls.
  const LOTS = ['Ana', 'Ben', 'Cleo', 'Dev', 'Eli', 'Fay', 'Gus', 'Hana'].map((n, i) => friendCard(n.toLowerCase(), n, jakeNowSec - (i + 1) * 86_400));
  const friendList = !signedInSwitch || friendsSwitch === 'none' ? []
    : friendsSwitch === 'lots'
      ? [JAKE_FRIEND, friendCard(MIRA_ID, 'Mira', jakeNowSec), friendCard('sam', 'Sam', jakeNowSec - 3 * 3600), friendCard('ada', 'Ada', null), ...LOTS]
    : friendsSwitch === 'many' || friendsSwitch === 'requests'
      ? [JAKE_FRIEND, friendCard(MIRA_ID, 'Mira', jakeNowSec), friendCard('sam', 'Sam', jakeNowSec - 3 * 3600), friendCard('ada', 'Ada', null)]
      : [JAKE_FRIEND];
  const presenceUsers = friendsSwitch === 'none' ? []
    : friendsSwitch === 'many' || friendsSwitch === 'requests' || friendsSwitch === 'lots'
      ? [
        { id: JAKE_FRIEND.id, display_name: JAKE_FRIEND.display_name, handle: JAKE_FRIEND.handle, status: 'idle' },
        { id: MIRA_ID, display_name: 'Mira', handle: 'mira', status: 'in-game' },
      ]
      : [{ id: JAKE_FRIEND.id, display_name: JAKE_FRIEND.display_name, handle: JAKE_FRIEND.handle, status: 'idle' }];
  const requestList = friendsSwitch === 'requests'
    ? {
      incoming: [{ id: 'req-zed', from: { id: 'zed', display_name: 'Zed', handle: 'zed', avatar_url: null }, created_at: jakeNowSec }],
      outgoing: [{ id: 'req-lee', to: { id: 'lee', display_name: 'Lee', handle: 'lee', avatar_url: null }, created_at: jakeNowSec }],
    }
    : { incoming: [], outgoing: [] };
  // A set: usePresence and the account context both subscribe.
  type PresenceCb = (ev: { type: string; [k: string]: unknown }) => void;
  const presenceCallbacks = new Set<PresenceCb>();
  const presenceListener = (ev: Parameters<PresenceCb>[0]) => { for (const cb of presenceCallbacks) cb(ev); };
  let presenceLive = false;
  const social: Ns<'social'> = {
    sendRequest: async () => ({ ok: false, status: 404, message: 'No one has that handle' }),
    listRequests: async () => ({ ok: true, value: requestList }),
    acceptRequest: async () => ({ ok: true, value: undefined }),
    declineRequest: async () => ({ ok: true, value: undefined }),
    cancelRequest: async () => ({ ok: true, value: undefined }),
    // Jake is present even before presence reports him online.
    listFriends: async () => ({ ok: true, value: friendList }),
    unfriend: async () => ({ ok: true, value: undefined }),
    block: async () => ({ ok: true, value: undefined }),
    unblock: async () => ({ ok: true, value: undefined }),
    listBlocks: async () => ({ ok: true, value: [] }),
    presenceConnect: async () => {
      // `?network=offline`: never connects.
      if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('network') === 'offline') return { ok: true };
      presenceLive = true;
      // On a tick, not synchronous, to surface "connected before anyone listens" bugs.
      setTimeout(() => {
        if (!presenceLive) return; // disconnected again before this fired
        presenceListener({ type: 'connected' });
        // An outage goes through the real `error` frame, so the message comes from the reducer.
        if (arcadeVersusIsDown(arcadeScenario)) {
          presenceListener({ type: 'error', message: "Can't reach the game server" });
          return;
        }
        presenceListener({ type: 'presence', users: presenceUsers });
      }, 150);
      return { ok: true };
    },
    presenceDisconnect: async () => {
      presenceLive = false;
      // No `code`: the reducer's silent teardown path.
      presenceListener({ type: 'disconnected' });
      return { ok: true };
    },
    // No challenge handshake (GameLobby auto-plays), but a send must resolve ok or it reports CHALLENGE_FAILED.
    presenceSend: async (msg?: { type?: string; game?: string; opponent?: string; outcome?: string }) => {
      // The real server pushes the record once both players report; the echo stands in for the opponent, through
      // the same presence listener. The delay matters: the record arrives after the result card.
      if (msg?.type === 'game-result' && msg.game) {
        const before = arcadeRecordsFor(arcadeScenario, msg.game).value[0];
        const bump = msg.outcome === 'win' ? 'wins' : msg.outcome === 'loss' ? 'losses' : 'draws';
        setTimeout(() => {
          presenceListener({
            type: 'game-record',
            game: msg.game!,
            opponent: msg.opponent,
            source: 'attested',
            record: before
              ? { ...before, [bump]: (before[bump as 'wins'] ?? 0) + 1 }
              : { opponent_id: msg.opponent, game: msg.game, wins: 0, losses: 0, draws: 0, last_played_at: 0, [bump]: 1 },
          });
        }, 300);
      }
      return { ok: true };
    },
    onPresenceEvent: (cb) => {
      presenceCallbacks.add(cb);
      return () => { presenceCallbacks.delete(cb); };
    },
  };
  // Scenario -> arcade state:
  //   default      -> both played, Jake online
  //   empty        -> nothing played, nobody online
  //   stress       -> alone on the board
  //   refused      -> versus service unreachable, solo untouched
  const arcade = {
    status: async () => arcadeStatusFor(arcadeScenario),
    leaderboard: async (gameId: string) => arcadeBoardFor(arcadeScenario, gameId),
    // The real reply shape (ApiResult); `best` echoes the run.
    records: async (game?: string) => arcadeRecordsFor(arcadeScenario, game),
    submitScore: async (_gameId: string, score: number) =>
      ({ ok: true as const, value: { ok: true as const, best: score, best_at: Math.floor(Date.now() / 1000), runs: 1, is_best: true } }),
  };
  return { account, social, arcade };
}

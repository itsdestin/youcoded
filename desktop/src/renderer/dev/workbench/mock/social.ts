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
  // `?arcade=<state>` overrides the mapping. WHY it needs its own switch: the
  // app's `empty` scenario has NO SESSIONS, so the header — and with it the
  // games button — never renders, making the brand-new-arcade state
  // unreachable through the app scenario alone (measured: the capture missed
  // in all six themes with MISSING "[title='Games']").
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
  // Signed OUT is the honest default, and the `[]` catch-all gets it backwards:
  // account.signedIn() returning `[]` is TRUTHY, and account.user() returning
  // `[]` is a truthy object with no `handle` — so HandlePrompt concluded the
  // user had just signed in without a handle and threw a modal over the whole
  // app on every load.
  // `?signedIn=1` flips account.signedIn/user/refresh for filming — the
  // landing page's games scene needs Connect Four past its sign-in wall.
  // Signed OUT stays the default (see above) so the sign-in states themselves
  // stay reviewable.
  const signedInSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('signedIn') === '1';
  // `?handleMissing=1` (with `?signedIn=1`) fakes a just-signed-in account with no
  // handle yet, so `chat/handle-prompt`'s screen entry can open the real
  // HandlePrompt dialog instead of needing `noScreen`.
  const handleMissingSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('handleMissing') === '1';
  const FIXTURE_USER: MarketplaceUser = {
    id: 'workbench:you', login: 'you', avatar_url: '', display_name: 'You',
    handle: handleMissingSwitch ? null : 'you',
  };
  const account: Ns<'account'> = {
    signedIn: async () => signedInSwitch,
    user: async () => (signedInSwitch ? FIXTURE_USER : null),
    // account-context.tsx calls refresh() from a window "focus" listener that
    // attaches as soon as signedIn flips true (confirmed empirically: it fires
    // within seconds of the panel opening, well inside any real recording
    // session). Leaving this on the old `async () => null` silently flipped
    // `signedIn` back to false the first time the recording window regained
    // focus — sabotaging the exact scene Fix 2 exists for. Must mirror the switch.
    refresh: async () => (signedInSwitch ? FIXTURE_USER : null),
  };
  // Multiplayer games (Task 7c). Before this, `social` fell through to the
  // Proxy catch-all entirely — every call resolved `[]`/no-op, and
  // `onPresenceEvent` never invoked its callback, so GameLobby.tsx never left
  // its "Connecting…" spinner. This gives the workbench one scripted friend,
  // "Jake" — already added, already online — so the lobby (and, via
  // GameLobby.tsx's own auto-play effect, an actual game) work without a real
  // account or a real friend on the other end. Gated on signedInSwitch so a
  // signed-out workbench is unaffected: GameLobby.tsx shows SignInScreen
  // before any of this runs, and `presenceConnect` is never called either
  // (usePresence only connects when `useAccount().signedIn` is true, and that
  // reads from `account` above — same switch).
  const jakeNowSec = Math.floor(Date.now() / 1000);
  const JAKE_FRIEND = {
    id: JAKE_ID, display_name: JAKE_USERNAME, handle: 'jake', avatar_url: null,
    last_seen_at: jakeNowSec, created_at: jakeNowSec - 86_400,
  };
  // `?friends=` (games-social redesign, backlog row 11): the friends panel's
  // states. Unset = Jake alone (what the landing page films). `many` = four
  // friends — Jake online, Mira in a game, Sam last seen 3 hours ago, Ada never
  // seen — so every status pill shows at once. `requests` = `many` plus one
  // request each way. `none` = signed in with no friends yet.
  const friendsSwitch = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('friends');
  const friendCard = (id: string, name: string, lastSeen: number | null) => ({
    id, display_name: name, handle: name.toLowerCase(), avatar_url: null,
    last_seen_at: lastSeen, created_at: jakeNowSec - 86_400,
  });
  // `lots` (round 2, GQ-1): twelve friends, so the capped list has to scroll.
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
  // Holds the onPresenceEvent callbacks the app registers so presenceConnect can push events into them.
  // WHY a set (card #216): usePresence AND the account context (the "signed out by the app" notice) now
  // both subscribe, like the real channel allows; one slot let the second subscriber silence the first.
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
    // The only friend that exists in the workbench — Jake, always present so
    // FriendsScreen has something to show even before presence reports him
    // online (mirrors a real friends list, which loads independently of who's
    // currently connected).
    listFriends: async () => ({ ok: true, value: friendList }),
    unfriend: async () => ({ ok: true, value: undefined }),
    block: async () => ({ ok: true, value: undefined }),
    unblock: async () => ({ ok: true, value: undefined }),
    listBlocks: async () => ({ ok: true, value: [] }),
    presenceConnect: async () => {
      // `?network=offline`: a computer with no network never connects (the app's own
      // offline flag comes from workbench-mode.ts; the socket simply stays down).
      if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('network') === 'offline') return { ok: true };
      presenceLive = true;
      // Fire on a tick, not synchronously — usePresence.ts's onPresenceEvent
      // subscription and its presenceConnect() call happen in the same effect
      // (subscription first), but a real IPC round trip always has *some* gap,
      // and DEFAULT_LATENCY_MS-style delay here is what would surface a
      // "connected fires before anyone is listening" bug if one existed.
      setTimeout(() => {
        if (!presenceLive) return; // disconnected again before this fired
        presenceListener({ type: 'connected' });
        // §6.6's degraded case, taken through the REAL path: an `error` frame
        // is what a genuine outage sends, so the picker's "can't reach the game
        // server" line comes from the reducer rather than from a fixture that
        // no server would ever have produced. Solo tiles are untouched (§4.2).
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
      // No `code` → the reducer's silent "deliberate teardown" path, matching
      // what a real incognito toggle / sign-out looks like to usePresence.ts.
      presenceListener({ type: 'disconnected' });
      return { ok: true };
    },
    // Challenge/accept round-tripping isn't implemented — GameLobby.tsx's
    // auto-play effect skips straight to a game instead of waiting for a
    // click-through handshake with a bot. A real challenge send still needs
    // to resolve `ok` so `usePresence.challengePlayer` doesn't synthesize a
    // CHALLENGE_FAILED for a button a developer clicks while poking around.
    presenceSend: async (msg?: { type?: string; game?: string; opponent?: string; outcome?: string }) => {
      // A reported match settles (games §6.2). The real server holds the report
      // until BOTH players send a matching one, then pushes the agreed record
      // to each of them; here there is only one player, so the echo stands in
      // for the opponent agreeing. It goes back through the SAME presence
      // listener a real settlement uses, so the workbench exercises the actual
      // reducer path rather than a shortcut.
      //
      // The tick of delay is load-bearing for review: the record legitimately
      // arrives a moment AFTER the result card, and a screenshot taken before
      // it lands is a state real players will also see.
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
  // Games arcade (Step 1). Maps the workbench's own scenario switch onto the
  // arcade's four interesting states, so every state that is hard to reach by
  // accident — a board with only you on it, a service that is down, a player
  // who has never played — is one toolbar click away:
  //   default      -> played both, Jake online, everything up
  //   empty        -> brand-new install: nothing played, nobody online
  //   stress       -> you, alone on the board (the §6.5 invitation case)
  //   refused      -> versus service unreachable, solo untouched (§6.6)
  //
  const arcade = {
    status: async () => arcadeStatusFor(arcadeScenario),
    leaderboard: async (gameId: string) => arcadeBoardFor(arcadeScenario, gameId),
    // Answers in the REAL channel's shape (ApiResult around the Worker's reply)
    // so the renderer's "the server knows a higher best than this computer"
    // branch is exercised here rather than only in production. `best` echoes
    // the run: the workbench has no board to compare against.
    records: async (game?: string) => arcadeRecordsFor(arcadeScenario, game),
    submitScore: async (_gameId: string, score: number) =>
      ({ ok: true as const, value: { ok: true as const, best: score, best_at: Math.floor(Date.now() / 1000), runs: 1, is_best: true } }),
  };
  return { account, social, arcade };
}

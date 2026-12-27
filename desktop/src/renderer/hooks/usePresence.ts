import { useSettingsArrived } from '../state/settings-arrived';
import { useEffect, useRef, useCallback, useState } from 'react';
import { useGameDispatch } from '../state/game-context';
import { useAccount } from '../state/account-context';
import { OnlineUser } from '../state/game-types';
import { useOnRemoteReconnect } from './useOnRemoteReconnect';

// The socket lives in the platform layer (Electron main / SessionService); this hook states
// the desired state and turns relayed events into game-reducer actions.

type ServerUser = { id: string; display_name?: string; handle?: string | null; status?: string };

// A relayed account card → the reducer's account-keyed OnlineUser.
function toOnlineUser(u: ServerUser): OnlineUser {
  return {
    id: String(u.id),
    name: u.display_name ?? '',
    handle: u.handle ?? null,
    status: u.status === 'in-game' ? 'in-game' : 'idle',
  };
}

/** Gaps between re-asserting "connect" while the backend is silent; the last repeats. */
const CONNECT_REASSERT_MS = [4_000, 8_000, 15_000, 30_000];
const CONNECT_REASSERT_MAX = 8;

/** Backoff for re-reading a failed incognito read; the last repeats. */
const INCOGNITO_READ_RETRY_MS = [2_000, 5_000, 15_000, 30_000];

// isLeader: only the leader window holds the socket, or the account registers twice.
export function usePresence(isLeader: boolean = true) {
  const dispatch = useGameDispatch();
  const { signedIn, user } = useAccount();
  // The visible tag is the display name, else the login. A ref so the subscription does not
  // re-subscribe on profile refreshes.
  const nameRef = useRef<string>('');
  nameRef.current = user?.display_name ?? user?.login ?? '';

  const [incognito, setIncognitoState] = useState(false);
  // State, not a ref: the desired-state effect re-runs once it loads.
  const [incognitoLoaded, setIncognitoLoaded] = useState(false);
  const loadedRef = useRef(false);
  loadedRef.current = incognitoLoaded;

  // Until the incognito choice is read, nothing connects: treating a failed read as "not
  // incognito" would announce someone who chose it. Retried on backoff. The call is optional,
  // so branch on the promise. No getIncognito at all means no stored choice.
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const read = (attempt: number) => {
      const p = window.claude?.getIncognito?.();
      if (!p) { setIncognitoLoaded(true); return; }
      p.then((val: boolean) => {
        if (!alive) return;
        setIncognitoState(val ?? false);
        setIncognitoLoaded(true);
      }).catch(() => {
        if (!alive) return;
        // A reconnect or relayed switch may answer first; then stop asking.
        timer = setTimeout(() => { if (!loadedRef.current) read(attempt + 1); }, INCOGNITO_READ_RETRY_MS[Math.min(attempt, INCOGNITO_READ_RETRY_MS.length - 1)]);
      });
    };
    read(0);
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, []);
  // Re-read after a remote reconnect; only an answer changes it.
  useOnRemoteReconnect(() => {
    const p = window.claude?.getIncognito?.();
    p?.then((val: boolean) => { setIncognitoState(val ?? false); setIncognitoLoaded(true); }).catch(() => {});
  });
  useSettingsArrived(['appearOffline'], () => {
    void window.claude?.getIncognito?.()?.then((val: boolean) => { setIncognitoState(val ?? false); setIncognitoLoaded(true); }).catch(() => {}); // benign: the choice held stays
  });
  // A switch in another window or phone must reach the window holding the connection. It
  // rides the appearance relay (ThemeProvider ignores unknown keys).
  useEffect(() => {
    const onSync = window.claude?.appearance?.onSync;
    if (typeof onSync !== 'function') return;
    const unsub = onSync((prefs: any) => {
      if (prefs && typeof prefs.incognito === 'boolean') {
        setIncognitoState(prefs.incognito);
        setIncognitoLoaded(true);
      }
    });
    return () => { try { unsub?.(); } catch { /* already gone */ } };
  }, []);

  // Counts events proving the backend answered a connect. A deliberate local disconnect does
  // not count: it can arrive late, from the previous intent.
  const liveEventsRef = useRef(0);
  // Pushes sent during a remote drop are gone, so ask again (replays connected + roster).
  const [reassertTick, setReassertTick] = useState(0);
  useOnRemoteReconnect(() => setReassertTick(t => t + 1));

  // Connect only when signed in and leader; the events below drive reducer state.
  useEffect(() => {
    // Not until the incognito choice has loaded.
    if (!incognitoLoaded) return;
    // Incognito connects HIDDEN (sees friends, is not shown). Main refuses to connect if the
    // server cannot do that, so the fallback is "see no one", never "be seen".
    const shouldConnect = signedIn && isLeader;
    // .catch: an older computer refuses a phone's call; that is not an error.
    if (!shouldConnect) {
      void window.claude.social.presenceDisconnect().catch(() => {});
      return;
    }
    // Re-assert until the backend says anything: on a phone the call or its push can be lost
    // while the socket is connecting, leaving "Connecting…" forever. Safe: a connect on an open
    // socket just replays state.
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const heardAtStart = liveEventsRef.current;
    const attempt = (n: number) => {
      void window.claude.social.presenceConnect({ hidden: incognito }).catch(() => {});
      timer = setTimeout(() => {
        if (!alive || liveEventsRef.current !== heardAtStart) return;
        // Capped: an older computer refuses a remote browser presence, so no event ever comes.
        if (n + 1 >= CONNECT_REASSERT_MAX) return;
        attempt(n + 1);
      }, CONNECT_REASSERT_MS[Math.min(n, CONNECT_REASSERT_MS.length - 1)]);
    };
    attempt(0);
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [signedIn, incognito, incognitoLoaded, isLeader, reassertTick]);

  // Read by the send helpers without re-creating them.
  const incognitoRef = useRef(incognito);
  incognitoRef.current = incognito;

  // Relayed server frames and synthetic connection events → reducer actions.
  useEffect(() => {
    const unsub = window.claude.social.onPresenceEvent((ev) => {
      const e = ev as any;
      if (!(ev.type === 'disconnected' && e.reason === 'local')) liveEventsRef.current++;
      switch (ev.type) {
        case 'connected':
          dispatch({ type: 'PARTY_CONNECTED', username: nameRef.current });
          break;

        case 'disconnected':
          // 'local' is a deliberate disconnect: no code, so no error screen. A real drop carries its
          // close code so the user sees why.
          if (e.reason === 'local') {
            dispatch({ type: 'PARTY_DISCONNECTED' });
          } else {
            dispatch({ type: 'PARTY_DISCONNECTED', code: e.code, reason: e.reason });
          }
          break;

        case 'error':
          dispatch({
            type: 'PARTY_ERROR',
            message: String(e.message ?? "Lost the connection to the game server. We'll keep trying."),
          });
          break;

        case 'presence': {
          // Full online-friends snapshot; never map a malformed frame.
          const users = Array.isArray(e.users) ? e.users.map(toOnlineUser) : [];
          dispatch({ type: 'PRESENCE_UPDATE', online: users });
          break;
        }

        case 'user-joined':
          if (e.user) dispatch({ type: 'USER_JOINED', user: toOnlineUser(e.user) });
          break;

        case 'user-left':
          dispatch({ type: 'USER_LEFT', id: String(e.id) });
          break;

        case 'user-status':
          dispatch({ type: 'USER_STATUS', id: String(e.id), status: e.status === 'in-game' ? 'in-game' : 'idle' });
          break;

        case 'challenge':
          dispatch({
            type: 'CHALLENGE_RECEIVED',
            from: { id: String(e.from?.id), name: e.from?.display_name ?? '', handle: e.from?.handle ?? null },
            gameType: String(e.gameType ?? ''),
            code: String(e.code ?? ''),
          });
          break;

        case 'challenge-response': {
          // The server relays the responder's card in `from`.
          const by = { id: String(e.from?.id), name: e.from?.display_name ?? '', handle: e.from?.handle ?? null };
          if (e.accept) dispatch({ type: 'CHALLENGE_ACCEPTED', by });
          else dispatch({ type: 'CHALLENGE_DECLINED', by });
          break;
        }

        case 'challenge-failed':
          dispatch({ type: 'CHALLENGE_FAILED', target: String(e.target) });
          break;

        // Head-to-head records arrive already agreed by both players; show, never compute.
        case 'game-record': {
          const r = e.record as { wins?: unknown } | undefined;
          // A malformed record must not put NaN on screen.
          if (r && typeof r.wins === 'number') {
            // Opponent and match travel with the numbers: every window and remote browser receives this,
            // possibly minutes late, and the reducer drops any not for the match on screen.
            dispatch({
              type: 'MATCH_RECORDED',
              record: e.record as never,
              opponentId: String(e.opponent ?? ''),
              matchId: String(e.match_id ?? ''),
            });
          }
          break;
        }

        // Waiting on the opponent's report: nothing to show.
        case 'game-result-pending':
          break;

        // The server declined the report: nothing to show.
        case 'game-result-rejected':
          break;

        case 'pong':
          // Liveness only.
          break;

        // Main stayed disconnected because it could not promise to hide this device. The reason is
        // kept so the friends card says only what is true.
        case 'hidden-unsupported':
          dispatch({ type: 'PRESENCE_HIDDEN_BLOCKED', why: 'unsupported' });
          break;
        case 'hidden-check-failed':
          dispatch({ type: 'PRESENCE_HIDDEN_BLOCKED', why: 'unreachable' });
          break;

        // The UI offers nothing that gets refused while incognito.
        case 'refused':
          break;
      }
    });
    return unsub;
  }, [dispatch]);

  const updateStatus = useCallback((status: 'idle' | 'in-game') => {
    // Incognito: a status change would reveal this device.
    if (incognitoRef.current) return;
    // Fire-and-forget: a dropped status self-heals on the next snapshot.
    void window.claude.social.presenceSend({ type: 'status', status });
  }, []);

  const challengePlayer = useCallback((target: string, gameType: string, code: string) => {
    // Incognito: a challenge would reveal you.
    if (incognitoRef.current) { dispatch({ type: 'CHALLENGE_FAILED', target }); return; }
    // target is an ACCOUNT ID. If the send fails, synthesize CHALLENGE_FAILED so the UI does not
    // hang on waiting.
    void window.claude.social.presenceSend({ type: 'challenge', target, gameType, code }).then((res) => {
      if (!res.ok) dispatch({ type: 'CHALLENGE_FAILED', target });
    });
  }, [dispatch]);

  const respondToChallenge = useCallback((to: string, accept: boolean) => {
    // Fire-and-forget: no waiting state to recover.
    void window.claude.social.presenceSend({ type: 'challenge-response', to, accept });
  }, []);

  const toggleIncognito = useCallback(() => {
    setIncognitoState(prev => {
      const next = !prev;
      window.claude?.setIncognito?.(next);
      // Tell the other windows and phones.
      try { window.claude?.appearance?.broadcast?.({ incognito: next }); } catch { /* best effort */ }
      return next;
    });
  }, []);

  const reconnect = useCallback(() => {
    // Retry: clear the banner and bounce the socket.
    dispatch({ type: 'PARTY_ERROR_CLEARED' });
    // Keep the incognito state: a plain presenceConnect() means "visible" to main.
    void window.claude.social.presenceDisconnect().then(() => window.claude.social.presenceConnect({ hidden: incognitoRef.current }));
  }, [dispatch]);

  return { updateStatus, challengePlayer, respondToChallenge, incognito, toggleIncognito, reconnect };
}

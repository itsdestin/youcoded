// game.ts — game favourites, presence incognito and the arcade's scores (favorites:*, game:*, arcade:*), one body for
// both doors.
//
// Wire difference: a window sends a bare list for `favorites:set`, a phone wraps it as `{ favorites }`.
import { IPC } from '../../shared/backend-contract';
import { getFavorites, setFavorites, getIncognito, setIncognito } from '../prefs-service';
import { getArcadeOps } from '../arcade-handlers';
import { defineChannel, type MainChannelDef } from './channel-def';

/** No arcade ops (minimal boot, test). General message: the cause is unverified. */
const UNAVAILABLE = { ok: false as const, status: 0, message: 'Game scores are unavailable on this host.' };

export const gameChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.FAVORITES_GET, kind: 'handle', handler: () => getFavorites() }),
  defineChannel({
    name: IPC.FAVORITES_SET, kind: 'handle',
    // A phone wraps the list as { favorites }; a window sends the bare list.
    handler: (payload) => setFavorites((payload as { favorites?: unknown[] })?.favorites ?? payload),
  }),
  defineChannel({ name: IPC.GAME_GET_INCOGNITO, kind: 'handle', handler: () => getIncognito() }),
  defineChannel({ name: IPC.GAME_SET_INCOGNITO, kind: 'handle', handler: (incognito) => setIncognito(incognito) }),

  // Both doors share the stale-board cache, so their leaderboards never differ.
  defineChannel({ name: IPC.ARCADE_STATUS, kind: 'handle', handler: () => getArcadeOps()?.status() ?? UNAVAILABLE }),
  defineChannel({ name: IPC.ARCADE_LEADERBOARD, kind: 'handle', handler: (p) => getArcadeOps()?.leaderboard(p?.game) ?? UNAVAILABLE }),
  defineChannel({ name: IPC.ARCADE_SUBMIT_SCORE, kind: 'handle', handler: (p) => getArcadeOps()?.submitScore(p?.game, p?.score) ?? UNAVAILABLE }),
  defineChannel({ name: IPC.ARCADE_ROOM_TICKET, kind: 'handle', handler: (p) => getArcadeOps()?.roomTicket(String(p?.game ?? ''), String(p?.room ?? '')) ?? UNAVAILABLE }),
  // An absent game means EVERY game: never coerce it to '', which asks for the game named "".
  defineChannel({ name: IPC.ARCADE_RECORDS, kind: 'handle', handler: (p) => getArcadeOps()?.records(p?.game ?? undefined) ?? UNAVAILABLE }),
];

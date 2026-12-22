// Pure helpers for the friends list; `nowMs` is injected for determinism.

import type { OnlineUser } from '../../state/game-types';

export interface FriendRowData {
  id: string;
  name: string;
  handle: string | null;
  avatarUrl: string | null;
  lastSeenAt: number | null;
  online: OnlineUser | null; // null when not connected
}

// Mirrors FriendRow, kept structural so this stays a leaf.
interface ServerFriend {
  id: string;
  display_name: string;
  handle: string | null;
  avatar_url: string | null;
  last_seen_at: number | null;
}

/** Online first, then by name. */
export function mergeFriends(friends: ServerFriend[], online: OnlineUser[]): FriendRowData[] {
  const liveById = new Map(online.map((u) => [u.id, u]));
  return friends
    .map((f) => ({
      id: f.id,
      name: f.display_name,
      handle: f.handle,
      avatarUrl: f.avatar_url,
      lastSeenAt: f.last_seen_at,
      online: liveById.get(f.id) ?? null,
    }))
    .sort((a, b) => (a.online ? 0 : 1) - (b.online ? 0 : 1) || a.name.localeCompare(b.name));
}

/** Live presence wins over lastSeenAt. */
export function statusLabel(row: FriendRowData, nowMs: number): string {
  if (row.online) return row.online.status === 'in-game' ? 'In game' : 'Online';
  if (!row.lastSeenAt) return 'Offline';
  // Clamp clock skew.
  const mins = Math.max(0, Math.floor(nowMs / 1000 / 60 - row.lastSeenAt / 60));
  if (mins < 2) return 'Active just now';
  if (mins < 60) return `Last seen ${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `Last seen ${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `Last seen ${days}d ago`;
  return `Last seen ${new Date(row.lastSeenAt * 1000).toLocaleDateString()}`;
}

/**
 * The panel's connection state, shared by the friends card and game tiles. Offline (no
 * network) wins; `incognito` still receives presence over a hidden connection; `server` says
 * where it failed, not why.
 */
export type SocialState = 'offline' | 'incognito' | 'server' | 'connecting' | 'online';

export function socialState(s: { networkOnline: boolean; incognito?: boolean; connected: boolean; partyError: string | null }): SocialState {
  if (!s.networkOnline) return 'offline';
  // A server failure outranks incognito.
  if (s.partyError) return 'server';
  if (s.incognito) return 'incognito';
  return s.connected ? 'online' : 'connecting';
}

export const SOCIAL_STATE_COPY: Record<Exclude<SocialState, 'online'>, { tile: string; greysVersus: boolean }> = {
  offline: { tile: 'No internet connection', greysVersus: true },
  incognito: { tile: "You're incognito", greysVersus: false },
  server: { tile: "Can't reach the game server", greysVersus: true },
  connecting: { tile: 'Connecting…', greysVersus: false },
};

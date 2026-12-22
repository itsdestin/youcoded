// The friends list and requests, for the Games list's friends panel and a game's lobby. Never
// on screen together, so each fetches on mount.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useGameState } from '../../state/game-context';
import { useAccount } from '../../state/account-context';
import { mergeFriends } from './friends-data';
import type { FriendRow, RequestsPayload } from '../../state/marketplace-api-client';

// Mirrors useIpc.ts's unexported ApiResult.
export type ApiResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; message: string };

export function useFriends() {
  const state = useGameState();
  // Self-exclusion by account id: names are not unique.
  const { user } = useAccount();
  const myId = user?.id ?? null;

  const [friends, setFriends] = useState<FriendRow[] | null>(null);
  const [requests, setRequests] = useState<RequestsPayload | null>(null);
  const [rowError, setRowError] = useState<Record<string, string>>({});
  // The ref is the synchronous double-fire guard; the state drives disabled rows.
  const pendingRowsRef = useRef<Set<string>>(new Set());
  const [pendingRows, setPendingRows] = useState<Set<string>>(new Set());

  // A failed read is reported and keeps lists already shown, never "Loading" or "No friends".
  const [friendsError, setFriendsError] = useState<string | null>(null);
  const [requestsError, setRequestsError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    const asMessage = (e: unknown) => (e instanceof Error && e.message ? e.message : 'no answer came back');
    const [fr, rq] = await Promise.all([
      Promise.resolve(window.claude.social.listFriends()).catch((e: unknown) => ({ ok: false as const, status: 0, message: asMessage(e) })),
      Promise.resolve(window.claude.social.listRequests()).catch((e: unknown) => ({ ok: false as const, status: 0, message: asMessage(e) })),
    ]);
    if (fr.ok) { setFriends(fr.value as FriendRow[]); setFriendsError(null); }
    else setFriendsError(fr.message || 'the server did not say why');
    if (rq.ok) { setRequests(rq.value as RequestsPayload); setRequestsError(null); }
    else setRequestsError(rq.message || 'the server did not say why');
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  // An online user who is not yet a friend means a request was just accepted: refetch. The ref
  // keeps this from looping.
  const friendIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    friendIdsRef.current = new Set((friends ?? []).map((f) => f.id));
  }, [friends]);
  useEffect(() => {
    const hasUnknownOnline = state.onlineUsers.some(
      (u) => u.id !== myId && !friendIdsRef.current.has(u.id),
    );
    if (hasUnknownOnline) void refresh();
  }, [state.onlineUsers, myId, refresh]);

  const runMutation = useCallback(async (
    fn: () => Promise<ApiResult<unknown>>,
    key: string,
    fallback = 'Something went wrong. Try again.',
  ) => {
    if (pendingRowsRef.current.has(key)) return;
    pendingRowsRef.current.add(key);
    setPendingRows((prev) => new Set(prev).add(key));
    try {
      const res = await fn();
      if (!res.ok) {
        setRowError((prev) => ({ ...prev, [key]: res.message || fallback }));
        return;
      }
      setRowError((prev) => { const next = { ...prev }; delete next[key]; return next; });
      await refresh();
    } finally {
      pendingRowsRef.current.delete(key);
      setPendingRows((prev) => { const next = new Set(prev); next.delete(key); return next; });
    }
  }, [refresh]);

  return {
    merged: mergeFriends(friends ?? [], state.onlineUsers),
    incoming: requests?.incoming ?? [],
    outgoing: requests?.outgoing ?? [],
    loaded: friends !== null,
    friendsError,
    requestsError,
    refresh,
    runMutation,
    pendingRows,
    rowError,
  };
}

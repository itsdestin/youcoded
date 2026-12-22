// Which store a live session's automatic name belongs to, asked on every streamed event: never use isNativeSessionId
// (it walks the sessions folder). An id seen live as native is remembered so a late name still goes there.
export interface NamingIdentityDeps {
  /** desktop id -> store id (native ids map to themselves; a Claude Code id appears once a hook names it). */
  sessionIdMap: { get(id: string): string | undefined; has(id: string): boolean };
  /** In-memory: is this id a native session that is live right now? Never touches the disk. */
  isLiveNative: (storeId: string) => boolean;
}

export function createNamingIdentity(deps: NamingIdentityDeps) {
  const seenNative = new Set<string>();
  return (sessionId: string): { provider: string; storeId: string } | null => {
    const resolved = deps.sessionIdMap.get(sessionId) || sessionId;
    if (deps.isLiveNative(resolved)) seenNative.add(resolved);
    if (seenNative.has(resolved)) return { provider: 'native', storeId: resolved };
    if (deps.sessionIdMap.has(sessionId)) return { provider: 'claude', storeId: resolved };
    return null;
  };
}

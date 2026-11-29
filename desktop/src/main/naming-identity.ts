// Which store a LIVE session's automatic name belongs to (native or Claude Code), asked on every streamed event.
//
// WHY its own file (perf hitch audit 2026-11-29, desktop lane engine profile): this used isNativeSessionId, which
// for any id that is not a live native session (every Claude Code chat) falls back to a synchronous walk of the
// whole native sessions folder (readdir + lstat of every file). The namer asks on EVERY event of EVERY chat, so
// four replying chats over a 1,820-file history spent ~1.4 s per 90 s of the engine's only thread walking that
// folder. The namer only names live sessions, so the in-memory live check answers it; an id once seen live as
// native is remembered, so a name published just after that chat ends still goes to the native store. No disk.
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

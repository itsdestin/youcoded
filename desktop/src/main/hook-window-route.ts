// hook-window-route.ts — which windows a Claude Code hook event reaches.
//
// The owner (else main) window, plus every buddy chat watching the session: a watcher needs the
// start of an ask as well as its end. Listeners ignore types they do not draw.

/** Window ids (webContents ids) to deliver `event` to: the owner (or the fallback main window), then every watcher. */
export function hookWindowTargets(
  event: { type?: string } | null | undefined,
  ownerOrMain: number | null,
  watchers: Iterable<number>,
): number[] {
  const out: number[] = ownerOrMain == null ? [] : [ownerOrMain];
  if (!event?.type) return out;
  for (const w of watchers) if (!out.includes(w)) out.push(w);
  return out;
}

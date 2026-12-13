// "Show the chat again where it runs now", after a hand-over: asks a few times, because the new device's claim or copy can reach this one a moment late.
/** WHY about 32 s of asking (two-computer run 11: five seconds of asks ended in an empty window, and the new device's copy was listed here only seconds later): a hand-over must always end in a working watch tab. */
const OPEN_WATCH_TRIES = 40;
/** Asks `open` up to `tries` times. true when it opened. A reason that waiting cannot change ends it at once (false); `runs-here`, `no-such-chat`, `not-available` and `copy-not-here-yet` are waited for. */
export async function openWatchRetrying(open: () => Promise<{ ok: true; sessionId?: string } | { ok: false; reason: string } | undefined>, wait: () => Promise<void>, tries = OPEN_WATCH_TRIES, finished: () => boolean = () => false, /** told the new tab's id once it opened (so the window can carry the old tab's typed text there) */ opened?: (sessionId: string) => void): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    // WHY (review F5): a service that has stopped has nothing to open and must not be asked again, nor keep its timers alive
    if (finished()) return false;
    const r = await open();
    if (r?.ok) { if (r.sessionId) opened?.(r.sessionId); return true; }
    // WHY copy-not-here-yet is waited for (review): the control log names the new device before its copy is announced here; that is a moment's difference, not a refusal
    if (r && r.reason !== 'runs-here' && r.reason !== 'no-such-chat' && r.reason !== 'not-available' && r.reason !== 'copy-not-here-yet') return false;
    await wait();
  }
  return false;
}

// "Show the chat again where it runs now", after a hand-over: asks a few times, because the new device's claim or copy can reach this one a moment late.
/** WHY about 32 s of asking (two-computer run 11: five seconds of asks ended in an empty window, and the new device's copy was listed here only seconds later): a hand-over must always end in a working watch tab. */
const OPEN_WATCH_TRIES = 40;
/** How many `gone` answers are waited out (5 asks, four 0.8 s waits between them: about 3.2 s at the caller's pace) before it is believed. WHY small: `gone` is only the new device's session not being up for a moment; a chat that really was closed there stays gone, and the old tab that stays behind says so and offers to open the chat (App.tsx). */
const GONE_TRIES = 5;
/** Asks `open` up to `tries` times. true when it opened. A reason that waiting cannot change ends it at once (false); `runs-here`, `no-such-chat`, `not-available` and `copy-not-here-yet` are waited for. */
export async function openWatchRetrying(open: () => Promise<{ ok: true; sessionId?: string } | { ok: false; reason: string } | undefined>, wait: () => Promise<void>, tries = OPEN_WATCH_TRIES, finished: () => boolean = () => false, /** told the new tab's id once it opened (so the window can carry the old tab's typed text there) */ opened?: (sessionId: string) => void, /** told each time a refused open is about to be asked again (reason, attempt number): the rig and a person reading the log can see retries happen */ retrying?: (reason: string, attempt: number) => void): Promise<boolean> {
  let goneTries = 0;
  for (let i = 0; i < tries; i++) {
    // WHY (review F5): a service that has stopped has nothing to open and must not be asked again, nor keep its timers alive
    if (finished()) return false;
    const r = await open();
    if (r?.ok) { if (r.sessionId) opened?.(r.sessionId); return true; }
    // WHY copy-not-here-yet is waited for (review): the control log names the new device before its copy is announced here; that is a moment's difference, not a refusal
    // WHY `gone` is waited for, but only briefly (two-computer rig M4: the open was refused "gone" 140 ms after the session ended, and the window was left with no tab): right after a hand-over the new device may not have started its own
    // session yet, so it answers "the host does not have this chat" for a moment. That is the same kind of late arrival as the copy above. It is bounded (GONE_TRIES) because a chat that really was closed there is gone for good.
    if (r && r.reason === 'gone') { if (++goneTries >= GONE_TRIES) return false; }
    else if (r && r.reason !== 'runs-here' && r.reason !== 'no-such-chat' && r.reason !== 'not-available' && r.reason !== 'copy-not-here-yet') return false;
    retrying?.(r?.reason ?? 'no-answer', i + 1);
    await wait();
  }
  return false;
}

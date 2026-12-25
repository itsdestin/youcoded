// "Show the chat again where it runs now", after a hand-over: asks a few times, because the new device's claim or copy can reach this one a moment late.
/** WHY about 32 s of asking (two-computer run 11: five seconds of asks ended in an empty window, and the new device's copy was listed here only seconds later): a hand-over must always end in a working watch tab. */
const OPEN_WATCH_TRIES = 40;
/** How many `gone` answers are waited out before it is believed: about two minutes at the pauses below. WHY so long (two-computer run: 4 s was too short): right after a hand-over the new device
 *  answers "gone" until its program is up, and a slow computer takes far longer than a few seconds. WHY bounded: a chat that was really closed there is gone for good. */
const GONE_TRIES = 19;
/** `gone` answers asked at the quick pace; later ones are spaced out, and the hand-over stops waiting for them. */
const GONE_QUICK = 4;
const GONE_PAUSE_MAX_MS = 10_000;
/** WHY these are waited for without using up the tries (two-computer try F: the new device's first fill came more than 5 s late on a loaded machine, "host-offline", and the old tab was left for good): the hand-over has just
 *  happened, so the other device exists and will answer; only the link is slow or down. The caller spaces these out and stops the loop when nobody wants the tab any more. */
const UNREACHABLE = new Set(['host-offline', 'connecting', 'device-offline']);
// `not-hosted` is waited for too: the hand-over is written here before the new device has read it (two real computers: the old window stayed a dead tab).
/** Asks `open` up to `tries` times. true when it opened. A reason that waiting cannot change ends it at once (false); `runs-here`, `no-such-chat`, `not-available`, `copy-not-here-yet` and `not-hosted` are waited for. */
export async function openWatchRetrying(open: () => Promise<{ ok: true; sessionId?: string } | { ok: false; reason: string } | undefined>, wait: (reason?: string) => Promise<void>, tries = OPEN_WATCH_TRIES, finished: () => boolean = () => false, /** told the new tab's id once it opened (so the window can carry the old tab's typed text there) */ opened?: (sessionId: string) => void, /** told each time a refused open is about to be asked again (reason, attempt number): the rig and a person reading the log can see retries happen */ retrying?: (reason: string, attempt: number) => void): Promise<boolean> {
  let goneTries = 0;
  for (let i = 0, asked = 0; i < tries;) {
    // WHY (review F5): a service that has stopped has nothing to open and must not be asked again, nor keep its timers alive
    if (finished()) return false;
    const r = await open();
    if (r?.ok) { if (r.sessionId) opened?.(r.sessionId); return true; }
    // WHY copy-not-here-yet is waited for (review): the control log names the new device before its copy is announced here; that is a moment's difference, not a refusal
    // WHY `gone` is waited for, but only briefly (two-computer rig M4: the open was refused "gone" 140 ms after the session ended, and the window was left with no tab): right after a hand-over the new device may not have started its own
    // session yet, so it answers "the host does not have this chat" for a moment. That is the same kind of late arrival as the copy above. It is bounded (GONE_TRIES) because a chat that really was closed there is gone for good.
    const unreachable = !!r && UNREACHABLE.has(r.reason);
    if (r && r.reason === 'gone') { if (++goneTries >= GONE_TRIES) return false; }
    else if (r && !unreachable && r.reason !== 'runs-here' && r.reason !== 'no-such-chat' && r.reason !== 'not-available' && r.reason !== 'copy-not-here-yet' && r.reason !== 'not-hosted') return false;
    retrying?.(r?.reason ?? 'no-answer', ++asked);
    if (!unreachable) i++;
    await wait(r?.reason);
  }
  return false;
}

/** `paired` from the chat list: the device the list says the chat is on (what an open would ask) is still in the person's set. WHY the list and not the control log's host: a removed device's chat can have no host there while the list still shows it on that device, "off". */
export function stillPaired(rows: ReadonlyArray<{ chatId: string; hostDevice: string }>, chat: string, isMember: (device: string) => boolean): boolean {
  const on = rows.find((r) => r.chatId === chat)?.hostDevice;
  return !on || on === 'pending' || isMember(on);
}

type OpenResult = { ok: true; sessionId?: string } | { ok: false; reason: string } | undefined;
export interface WatchOpensDeps {
  /** Show the chat where it runs now. `wanted` is asked again once the other device answered: false = announce no tab. */
  open(chat: string, windowId: number | null, endedSessionId: string | undefined, wanted: () => boolean): Promise<OpenResult>;
  /** Tell the window which tab now shows the chat the ended tab showed. */
  swap(windowId: number, endedSessionId: string, sessionId: string): void;
  /** Does a session of the chat run on this device again? */
  runsHere(chat: string): boolean;
  /** The service has stopped. */
  finished(): boolean;
  /** Is the device that runs the chat now still one of the person's paired devices? A device that is only off still is. */
  paired(chat: string): Promise<boolean>;
  after(ms: number, fn: () => void): { cancel(): void };
  log(event: string, fields?: Record<string, string | number>): void;
}
interface Waiting { chat: string; windowId: number | null; ended: string | undefined; cancelled: boolean; done: boolean; wake: (() => void) | null; run: Promise<boolean> }
const PAUSE_MS = 800;
/** The longest pause between asks of a device that cannot be reached. A device coming back on ends a pause early (`wake`). */
const UNREACHABLE_PAUSE_MAX_MS = 30_000;

/**
 * The open that follows a hand-over, one per chat, and everything that can end it: it opened, the person closed the old tab, the chat was shown here another way (opened from a list, or taken back), or it moved away again.
 * WHY `open` answers as soon as the device is unreachable and goes on by itself: the hand-over waits for this answer before it forgets its note and takes the next move of the chat; a wait of minutes there would
 * leave a chat that came back and moved again running on two devices.
 */
export class WatchOpens {
  readonly #by = new Map<string, Waiting>();
  constructor(private readonly d: WatchOpensDeps) {}

  open(chat: string, windowId: number | null, endedSessionId?: string): Promise<boolean> {
    const going = this.#by.get(chat);
    // WHY joined only for the same old tab: a chat that came back and moved again has another old tab, and the earlier loop would swap the wrong one
    // WHY only a loop still going (`done`): a finished, refused one stays listed for `shownHere`; joining it meant a native chat (its tab id never changes) was never asked about again
    if (going && going.ended === endedSessionId && !going.cancelled && !going.done) return going.run;
    if (going) this.#cancel(going);
    const w: Waiting = { chat, windowId, ended: endedSessionId, cancelled: false, done: false, wake: null, run: Promise.resolve(false) };
    this.#by.set(chat, w);
    const over = (): boolean => this.d.finished() || w.cancelled || this.d.runsHere(chat);
    let answer!: (ok: boolean) => void;
    w.run = new Promise<boolean>((res) => { answer = res; });
    let pause = PAUSE_MS; let gone = 0; let lastRefusal = 'none'; let toldEarly = false;
    void openWatchRetrying(
      // WHY "off" and not given up when the chat's computer was removed: the old tab stays on screen, and it must still become the chat once one of the person's devices runs it again
      async () => { const r = (await this.d.paired(chat)) ? await this.d.open(chat, windowId, endedSessionId, () => !over()) : { ok: false as const, reason: 'device-offline' }; if (r && !r.ok) lastRefusal = r.reason; return r; },
      (reason) => new Promise<void>((res) => {
        const late = reason === 'gone' && ++gone > GONE_QUICK;
        const slow = late || (!!reason && UNREACHABLE.has(reason));
        const ms = slow ? Math.min(pause * (late ? 2 : 1), late ? GONE_PAUSE_MAX_MS : UNREACHABLE_PAUSE_MAX_MS) : PAUSE_MS;
        if (slow) { pause = Math.min(late ? ms : pause * 2, UNREACHABLE_PAUSE_MAX_MS); toldEarly = true; answer(false); }
        const timer = this.d.after(ms, () => done());
        const done = (): void => { w.wake = null; timer.cancel(); res(); };
        w.wake = done;
      }),
      undefined, over,
      (sessionId) => { this.#by.delete(chat); if (windowId !== null && endedSessionId) this.d.swap(windowId, endedSessionId, sessionId); },
      (reason, attempt) => this.d.log('handover-open-retry', { reason, attempt }),
    ).then((ok) => {
      w.done = true;
      // WHY logged here: the hand-over was already answered, so nobody else records that the tab did open (run 19r, an 8 s cut)
      if (ok && toldEarly) this.d.log('handover-watch-opened', { late: 'yes' });
      // WHY the entry stays after a refusal: the old tab is still there, and `shownHere` must still be able to replace it
      if (!ok && !over()) this.d.log('handover-open-refused', { reason: lastRefusal });
      answer(ok);
    }, () => { w.done = true; this.d.log('handover-open-threw'); answer(false); /* benign: the old tab stays and says the chat moved, with its own button to open it */ });
    return w.run;
  }

  /** Is an automatic open of this chat still asking? */
  pending(chat: string): boolean { const w = this.#by.get(chat); return !!w && !w.done && !w.cancelled; }

  /** A tab of `chat` is on screen by another route (opened from a list or the old tab's button, or the chat runs here again): the pending open stops and the old tab gives way to it. */
  shownHere(chat: string, sessionId: string): void {
    const w = this.#by.get(chat);
    // WHY the ended session itself is ignored: a last event of the dying session must not stop the open that replaces it
    if (!w || sessionId === w.ended) return;
    this.#by.delete(chat); this.#cancel(w);
    if (w.windowId !== null && w.ended) this.d.swap(w.windowId, w.ended, sessionId);
  }
  /** The person closed a tab: if it was the old tab of a moved chat, no new tab is wanted. */
  tabClosed(sessionId: string): void {
    for (const [chat, w] of this.#by) if (w.ended === sessionId) { this.#by.delete(chat); this.#cancel(w); }
  }
  /** Another device came on, or the connection is back: ask now instead of at the end of the pause. */
  wake(): void { for (const w of this.#by.values()) w.wake?.(); }
  close(): void { for (const w of this.#by.values()) this.#cancel(w); this.#by.clear(); }
  #cancel(w: Waiting): void { w.cancelled = true; w.wake?.(); }
}

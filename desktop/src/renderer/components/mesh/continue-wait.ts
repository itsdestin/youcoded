// "Continue here" for a chat whose messages are not all here yet ends by itself, so the screen asks again instead of the person.
import type { MeshContinueResult } from '../../../shared/mesh-devices-types';

// WHY ten minutes: a move may first fetch files for four (service.ts SIDE_AHEAD_LIMIT_MS) and, if they did not all come, wait five more before starting the chat
export const ARRIVE_LIMIT_MS = 10 * 60_000;
const STEP_MS = 2_000;
const HANDOVER_LOOK_MS = 200;

const arriving = (r: MeshContinueResult | undefined): boolean => !!r && !r.ok && (r.failure.reason === 'chat-arriving' || r.failure.reason === 'chat-checking');

/** The person giving a wait up. WHY it tells rather than being asked: a try can be out for most of a minute, and a Cancel has
 *  to reach the engine at once, in a hidden window too. */
export function stopFlag() {
  let stopped = false; const told = new Set<() => void>();
  return {
    get stopped() { return stopped; },
    set stopped(v: boolean) { stopped = v; if (v) told.forEach((f) => f()); },
    onStop(f: () => void): () => void { told.add(f); if (stopped) f(); return () => { told.delete(f); }; },
  };
}
export type StopFlag = ReturnType<typeof stopFlag>;

/** `call` until the chat is here or the limit passes (the last answer then carries the ordinary error). 'stopped': the person gave up while it was waiting. */
export async function continueWhenArrived<R = MeshContinueResult | undefined>(call: (press: string) => Promise<R>, o: { flag: StopFlag; /** another way the wait ends, asked between tries */ alsoStopped?: () => boolean; waiting: () => void; /** which answer means "not yet", for a call that answers in its own shape */ notYet?: (r: R) => boolean; /** tells the engine the person gave up, so a move not yet made does not happen; `look` only asks whether it is too late for that */ cancel?: (press: string, look?: boolean) => unknown; /** the hand-over is written: Cancel can no longer undo it */ handedOver?: () => void }): Promise<R | 'stopped'> {
  const notYet = o.notYet ?? ((r: R) => arriving(r as MeshContinueResult | undefined));
  const until = Date.now() + ARRIVE_LIMIT_MS;
  // one press, however many tries: a Cancel names it, so it never reaches a later press
  const stopped = () => o.flag.stopped || !!o.alsoStopped?.();
  const press = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  // Gives the press up, unless its hand-over is already written: the chat is coming here whatever the popup does, so it is finished and started (false)
  const giveUp = async (): Promise<boolean> => {
    const seen = await Promise.resolve(o.cancel?.(press, true)).catch(() => undefined /* benign: unknown counts as not written; the engine judges the Cancel */);
    if ((seen as { handedOver?: boolean } | undefined)?.handedOver) return false;
    void o.cancel?.(press);
    return true;
  };
  for (;;) {
    // WHY told again on every try: the flag tells a new listener at once if the person already gave up
    const unlisten = o.cancel ? o.flag.onStop(() => { void giveUp(); }) : undefined;
    // WHY asked only while the window shows: the answer only greys Cancel. The move and a Cancel go on without it.
    const look = o.cancel && o.handedOver ? setInterval(() => {
      if (document.hidden || o.flag.stopped) return;
      void Promise.resolve(o.cancel!(press, true)).then((a) => { if ((a as { handedOver?: boolean } | undefined)?.handedOver) o.handedOver!(); }, () => undefined /* benign: Cancel stays usable and the engine refuses a late one */);
    }, HANDOVER_LOOK_MS) : undefined;
    let r: R;
    try { r = await call(press); } finally { clearInterval(look); unlisten?.(); }
    if (stopped() && (r as { failure?: { reason?: string } } | undefined)?.failure?.reason === 'cancelled') return 'stopped';
    // WHY only an answer still waiting is dropped: one that went through has moved the chat here and must be finished
    if (!notYet(r) || Date.now() >= until) return r;
    if (stopped() && await giveUp()) return 'stopped';
    o.waiting();
    await new Promise<void>((done) => setTimeout(done, STEP_MS));
    if (stopped() && await giveUp()) return 'stopped';
  }
}

// "Continue here" for a chat whose messages are not all here yet ends by itself, so the screen asks again instead of the person.
import type { MeshContinueResult } from '../../../shared/mesh-devices-types';

export const ARRIVE_LIMIT_MS = 5 * 60_000;
const STEP_MS = 2_000;

const arriving = (r: MeshContinueResult | undefined): boolean => !!r && !r.ok && (r.failure.reason === 'chat-arriving' || r.failure.reason === 'chat-checking');

/** `call` until the chat is here or the limit passes (the last answer then carries the ordinary error). 'stopped': the person gave up while it was waiting. */
export async function continueWhenArrived<R extends MeshContinueResult | undefined>(call: () => Promise<R>, o: { stopped: () => boolean; waiting: () => void }): Promise<R | 'stopped'> {
  const until = Date.now() + ARRIVE_LIMIT_MS;
  for (;;) {
    const r = await call();
    // WHY only an answer still waiting is dropped: one that went through has moved the chat here and must be finished
    if (!arriving(r) || Date.now() >= until) return r;
    if (o.stopped()) return 'stopped';
    o.waiting();
    await new Promise<void>((done) => setTimeout(done, STEP_MS));
    if (o.stopped()) return 'stopped';
  }
}

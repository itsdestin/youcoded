// One limit on how much work judging ONE command may take, shared by every permission check.
//
// WHY (2026-12-16): the checks run on the app's main thread before any card is drawn, on text an assistant wrote. Each slow spelling that
// was fixed on its own left another one, and each stopped every chat and window. So the checks count what they do (`spend`), and when one
// command has used up its share the whole judgement stops: the person is asked with the "can't be confirmed" card, and nothing is offered
// for remembering. Counted in steps and not in time, so the same command always gets the same answer, on every computer.

/** One step is about one character looked at. Reading the longest command a computer can start takes well under half of this. */
export const WORK_LIMIT = 4_000_000;

/** Steps counted since the app started. Tests compare counts, never time; the Glob tool pauses by it. */
export const cost = { steps: 0 };

class OutOfWork extends Error {}

/** How much one judgement has used. Pass the same one to the steps of a judgement that has to wait in between. */
export interface Allowance { used: number }

let stopAt = Infinity;
/** What this judgement already worked out, so four checks do not each cut the same command into words. Emptied when it ends. */
const known = new Map<string, unknown>();

/** Count `steps` of work. Ends the judgement when its limit is reached. */
export function spend(steps: number): void {
  cost.steps += steps;
  if (cost.steps > stopAt) throw new OutOfWork();
}

/**
 * Run a check within the limit; `whenOut` is its answer once the limit is reached. A check called by another check shares that one's limit,
 * and the outermost answers for all of them. Not for a function that waits: nothing else may run in between.
 */
export function withinLimit<T>(run: () => T, whenOut: () => T, allowance: Allowance = { used: 0 }): T {
  if (stopAt !== Infinity) return run();
  if (allowance.used >= WORK_LIMIT) return whenOut();
  const from = cost.steps;
  stopAt = from + WORK_LIMIT - allowance.used;
  try {
    return run();
  } catch (error) {
    // A RangeError is the same fault in another form: commands inside commands, deeper than the program can follow.
    if (error instanceof OutOfWork || error instanceof RangeError) { allowance.used = WORK_LIMIT; return whenOut(); }
    throw error;
  } finally {
    stopAt = Infinity;
    allowance.used += cost.steps - from;
    known.clear();
  }
}

/** `make()`, worked out once per judgement. The result is shared: never change it. */
export function once<T>(key: string, make: () => T): T {
  if (stopAt === Infinity) return make();
  spend(1 + key.length / 8);
  if (!known.has(key)) known.set(key, make());
  return known.get(key) as T;
}

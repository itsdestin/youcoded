// One limit on the work of judging ONE command, shared by every permission check: they run on the main thread on text an
// assistant wrote, where a slow spelling freezes every window. When it is used up the person is asked ("can't be
// confirmed") and nothing is offered for remembering. Counted in steps, not time, so every computer answers the same.

/** One step is about one character looked at. Storing one file of 125,000 characters takes nearly all of it, an ordinary command a few thousand. */
export const WORK_LIMIT = 4_000_000;

/** Steps counted since the app started. Tests compare counts, never time; the Glob tool pauses by it. */
export const cost = { steps: 0 };

class OutOfWork extends Error {}

/** How much one judgement has used. Pass the same one to the steps of a judgement that has to wait in between. */
export interface Allowance { used: number }

let stopAt = Infinity;
/** What this judgement already worked out, so four checks do not each cut the same command into words. Emptied when it ends. */
const known = new Map<string, unknown>();

const forgetters: Array<() => void> = [];
/** A memory of one's own, emptied when a judgement ends, or a command that asked would run unasked on a second try. */
export const forgetAfterwards = (empty: () => void): void => { forgetters.push(empty); };
const forget = (): void => { known.clear(); for (const empty of forgetters) empty(); };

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
  forget(); // what was read outside a judgement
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
    forget();
  }
}

/** `make()`, worked out once per judgement. The result is shared: never change it. */
export function once<T>(key: string, make: () => T): T {
  if (stopAt === Infinity) return make();
  spend(1 + key.length / 8);
  if (!known.has(key)) known.set(key, make());
  return known.get(key) as T;
}

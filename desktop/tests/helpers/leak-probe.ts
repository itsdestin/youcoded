// Measures what a closed chat leaves behind: the size of every Map, Set and array held directly on the real owner
// objects (private fields too). Closures inside factory functions are invisible; those owners have their own tests.
export type Sizes = Record<string, number>;

/** Sizes of every Map / Set / array held directly on `obj`, keyed `<label>.<field>`. */
export function sizesOf(label: string, obj: object): Sizes {
  const out: Sizes = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value instanceof Map || value instanceof Set) out[`${label}.${key}`] = value.size;
    else if (Array.isArray(value)) out[`${label}.${key}`] = value.length;
  }
  return out;
}

/** Fields whose size grew from `before` to `after` (a field that did not exist before counts from 0). */
export function growth(before: Sizes, after: Sizes): Record<string, number> {
  const grew: Record<string, number> = {};
  for (const [k, v] of Object.entries(after)) {
    const d = v - (before[k] ?? 0);
    if (d > 0) grew[k] = d;
  }
  return grew;
}

/** Live timers and handles by kind, from the runtime itself (counts items, never milliseconds). */
export function activeResources(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of process.getActiveResourcesInfo()) out[name] = (out[name] ?? 0) + 1;
  return out;
}

/**
 * Waits until no kind of timer or handle is above `before`, and returns what still is (empty = nothing left).
 * Not vi.waitFor: it runs a timer of its own, which this would count. setImmediate runs once, so it is left out.
 */
export async function settledResources(before: Record<string, number>, budgetMs = 15_000): Promise<Record<string, number>> {
  const giveUpAt = Date.now() + budgetMs;
  for (;;) {
    const { Immediate: _ours, ...now } = activeResources();
    const left = growth(before, now);
    if (Object.keys(left).length === 0 || Date.now() > giveUpAt) return left;
    await new Promise<void>((r) => { setImmediate(r); });
  }
}

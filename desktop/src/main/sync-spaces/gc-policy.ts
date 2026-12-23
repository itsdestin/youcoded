// desktop/src/main/sync-spaces/gc-policy.ts
// Pure decision for the periodic LOCAL git gc (IO shell: GitTransport.maybeGc).

/** Next per-space sync counter and whether to gc (every Nth). A missing or mangled counter
 *  is 0, so it can never wedge sync. */
export function nextGcCounter(prev: number, n: number): { counter: number; shouldGc: boolean } {
  const base = Number.isInteger(prev) && prev >= 0 ? prev : 0;
  const counter = base + 1;
  // A bad interval must never mean "always gc".
  const interval = Number.isInteger(n) && n > 0 ? n : 50;
  return { counter, shouldGc: counter % interval === 0 };
}

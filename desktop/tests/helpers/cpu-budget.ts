import { afterEach, beforeEach, expect } from 'vitest';

// CPU-bound tests budget CPU time, not wall time: on a loaded machine a 1-3 s
// pure-CPU test can take 90 s of wall clock. The CPU budget still catches a cost
// turning quadratic; only a wide wall limit guards against a hang.

/** Wall-clock limit for a group budgeted with `budgetCpuPerTest`. Only a hang should reach
 *  it: a starved run of the slowest such test (≈3 s of CPU) took ~90 s of wall time, so this
 *  leaves room for a machine several times busier than that. */
export const CPU_BOUND_WALL_LIMIT_MS = 600_000;


/** CPU each test in a CPU-bound group may use. The heaviest use ~3 s when quiet and
 *  contention inflates CPU time 2-4×; a per-character cost turning per-message overshoots. */
export const CPU_BOUND_CPU_BUDGET_MS = 30_000;

/** Call inside a `describe` whose tests are pure CPU work: every test in it fails if it used
 *  more than `budgetMs` of CPU. Give the describe `{ timeout: CPU_BOUND_WALL_LIMIT_MS }` so the
 *  wall clock only catches a hang. */
export function budgetCpuPerTest(budgetMs = CPU_BOUND_CPU_BUDGET_MS): void {
  let start: NodeJS.CpuUsage | null = null;
  beforeEach(() => { start = process.cpuUsage(); });
  afterEach((ctx) => {
    if (!start) return;
    const used = process.cpuUsage(start);
    start = null;
    // WHY user time only (2026-12-05): system time is the kernel's work for this process — page faults when the machine is swapping, scheduler and lock waits when it is saturated. On a
    // shared machine in that state the same tests alone took 1-6 s and in a full run were charged 32-65 s, with nothing regressed. The cost this budget exists to catch (a per-character cost
    // turning per-message) is the program's own computation, which is user time.
    const ms = used.user / 1000;
    expect(ms, `"${ctx.task.name}" used ${Math.round(ms)} ms of user CPU (budget ${budgetMs} ms)`).toBeLessThanOrEqual(budgetMs);
  });
}

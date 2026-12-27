// Opt-in stress tool, off unless MESH_FAKE_SUSPEND_MS is set. WHY: a laptop that sleeps in the middle of a test run makes the WALL clock (Date.now) jump forward while the monotonic clock
// (performance.now, real timers) does not move. Two full verify runs failed that way. With this on, `Date.now()` leaps by MESH_FAKE_SUSPEND_MS once, MESH_FAKE_SUSPEND_AT_MS (default 1000)
// real milliseconds after this test file starts, which is what the sleep looks like to the code under test. Run any single test file with it to see if it survives a sleep.
const jump = Number(process.env.MESH_FAKE_SUSPEND_MS ?? 0);
if (jump > 0) {
  const real = Date.now.bind(Date); const t0 = performance.now(); const at = Number(process.env.MESH_FAKE_SUSPEND_AT_MS ?? 1000);
  Date.now = (): number => real() + (performance.now() - t0 >= at ? jump : 0);
}

// Seeded fuzz of the replicator against its own plain-array oracle (replicator-model.ts). A fast slice runs in the normal suite; long runs are opt-in:
//   MESH_REPLICATOR_FUZZ_SEEDS=2000 MESH_REPLICATOR_FUZZ_START=10000 npx vitest run tests/mesh/replicator-fuzz.test.ts
// A failure names the seed; rerun it alone with MESH_REPLICATOR_FUZZ_SEEDS=1 MESH_REPLICATOR_FUZZ_START=<seed>.
import * as fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runSeed } from './replicator-model';
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from '../helpers/cpu-budget';

const N = Number(process.env.MESH_REPLICATOR_FUZZ_SEEDS ?? 0);
const START = Number(process.env.MESH_REPLICATOR_FUZZ_START ?? 1);
const LONG = N > 0;
const SEEDS = LONG ? N : 10;
// The slowest seed (17103) takes about 10 s of wall time alone (measured 2026-12-04); contention inflates a process's own CPU 2-4x, so this stays clear of a correct run and far under a runaway.
const SEED_CPU_BUDGET_MS = 60_000;

// Seeds that once failed, kept as regression tests (each takes about a second): 605068 two live incarnations after an out-of-band retire raced a step; 616864 and 505206 an in-sync claim with
// lines missing; 601614 a serve session still open at the end; 815612 two devices asking each other for a parent at full speed; 712137 in-sync before any copy was set up; 300584 a second history after the only peer heard was repairing; 300026 a recopy that finished by forking; 72047 and 72203 signed points off a copy's own chain left behind by a refused batch; 14226 two peers on different sides of a writer that went back; 17103 a second version whose first line is over one frame and whose prefix was made locally.
// WHY a CPU budget and a wide wall limit: a seed runs on a virtual clock, so what it costs is work, not waiting. Alone, seed 17103 takes ~9 s and the rest 0.1 to 5 s; on a busy machine the same work
// took over 60 s of wall time with nothing regressed (full verify, 2026-12-04), so a wall timeout measured the machine. The CPU budget still catches the real regression (a seed that
// starts to do far more work); the wall limit only catches a hang.
describe('replicator fuzz: seeds that once failed', { timeout: CPU_BOUND_WALL_LIMIT_MS }, () => {
  budgetCpuPerTest(SEED_CPU_BUDGET_MS);
  for (const seed of [605068, 616864, 505206, 601614, 300584, 300026, 400382, 400398, 400712, 815612, 712137, 72047, 72203, 14226, 17103]) {
    it(`seed ${seed} passes`, async () => { await runSeed(seed); }); // 815612 used to ping-pong for minutes and grow to gigabytes: a minute is far more than it needs now
  }
});

describe('replicator fuzz', () => {
  it(`${SEEDS} seeds from ${START}: prefix of the oracle, in-sync means complete, nothing acknowledged is silently lost, nothing parked`, async () => {
    const ops: Record<string, number> = {}; const excuses: Record<string, number> = {};
    const failed: string[] = [];
    for (let seed = START; seed < START + SEEDS; seed++) {
      // a long run keeps going after a failing seed and lists every one at the end (a short slice stops at the first)
      const r = await runSeed(seed).catch((e: unknown) => { if (!LONG) throw e; failed.push(e instanceof Error ? e.message + (process.env.MESH_REPLICATOR_FAILSTACK ? ` STACK ${String((e.cause as Error | undefined)?.stack ?? e.stack).split('\n').slice(0, 7).join(' | ')}` : '') : String(e)); return null; });
      if (!r) continue;
      for (const [k, v] of Object.entries(r.ops)) ops[k] = (ops[k] ?? 0) + v;
      for (const e of r.excuses) { const k = e.split(':').slice(2).join(':'); excuses[k] = (excuses[k] ?? 0) + 1; }
    }
    // the counts go to a file (vitest hides a passing test's console); MESH_REPLICATOR_FUZZ_OUT names it
    if (process.env.MESH_REPLICATOR_FUZZ_OUT) fs.appendFileSync(process.env.MESH_REPLICATOR_FUZZ_OUT, `${JSON.stringify({ seeds: SEEDS, start: START, ops, excuses })}\n`);
    if (process.env.MESH_REPLICATOR_FUZZ_OUT && failed.length) fs.appendFileSync(process.env.MESH_REPLICATOR_FUZZ_OUT, `${JSON.stringify({ failed })}\n`);
    expect(failed).toEqual([]);
    expect(Object.values(ops).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
  }, 24 * 3_600_000);
});

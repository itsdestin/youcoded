// The Phase 0 T12b fuzzer, run against the REAL decide (design 10, Phase 5 exit line). Counts are small by default (the machine is shared); the full
// Phase 0 counts are behind environment variables and are meant to be run SERIALLY by the lead:
//   MESH_FUZZ_OLD=100000 MESH_FUZZ_WIDE=200000 MESH_FUZZ_READD=40000 MESH_FUZZ_GRID=1 npx vitest run src/main/mesh/control/decide-fuzz.test.ts
// (MESH_FUZZ_GRID is a stride over the 4,374-case grid: 1 = every case.) MESH_FUZZ_SEED moves the first seed; a failing seed replays exactly.
import { describe, it, expect, afterEach } from 'vitest';
import { check, gen, runCase, runFuzz, runGrid, setDecideImpl } from '../../../../tests/mesh/support/control/decide-sim';
import { decide } from './decide';

const num = (k: string, d: number): number => { const v = Number(process.env[k]); return Number.isFinite(v) && process.env[k] !== undefined && process.env[k] !== '' ? v : d; };
const SEED = num('MESH_FUZZ_SEED', 0);
afterEach(() => setDecideImpl(null));
const report = (t: { failures: Record<string, number>; firstSeeds: Record<string, number[]> }): string => JSON.stringify({ failures: t.failures, firstSeeds: Object.fromEntries(Object.entries(t.firstSeeds).map(([k, v]) => [k, v.slice(0, 8)])) });

describe('T12b fuzzer against the real decide', () => {
  it('old generator (3-5 devices): no lost finished reply, every device the same answer, any order', () => {
    const t = runFuzz({ runs: num('MESH_FUZZ_OLD', 150), seed: SEED + 100000 });
    expect(t.exceptions, report(t)).toBe(0);
    expect(t.failures, report(t)).toEqual({});
    expect(t.coverage.withRemoval).toBeGreaterThan(0);
  }, 3_600_000);
  it('wide generator (2-5 devices, mutual removals, restores, deletes)', () => {
    const t = runFuzz({ runs: num('MESH_FUZZ_WIDE', 150), seed: SEED + 1000000, wide: true });
    expect(t.exceptions, report(t)).toBe(0);
    expect(t.failures, report(t)).toEqual({});
    expect(t.coverage.withTakeover).toBeGreaterThan(0);
  }, 3_600_000);
  it('wide generator, then every removed device is re-paired (new identity) and everything settles again', () => {
    const t = runFuzz({ runs: num('MESH_FUZZ_READD', 60), seed: SEED + 2000000, wide: true, readd: true });
    expect(t.exceptions, report(t)).toBe(0);
    expect(t.failures, report(t)).toEqual({});
  }, 3_600_000);
  it('the takeover grid: a takeover at every line boundary, a third device behind at every count, every tail shape and order', () => {
    const g = runGrid(num('MESH_FUZZ_GRID', 12));
    expect(g.failures, JSON.stringify(g.examples)).toEqual({});
    expect(g.cases).toBeGreaterThan(300);
  }, 3_600_000);
  it('the harness can fail: an order-dependent decide is caught', () => {
    // WHY: a fuzzer that cannot fail proves nothing. This decide drops an entry depending on which entry arrived first.
    setDecideImpl((chat, es, r) => decide(chat, es.length > 3 && es[0].idHex < '8' ? es.slice(1) : es, r));
    const t = runFuzz({ runs: 80, seed: 100000 });
    expect(Object.keys(t.failures).length + t.exceptions).toBeGreaterThan(0);
  }, 600_000);
  it('a run is reproducible from its seed', () => {
    const a = gen(4242, { wide: true }); const b = gen(4242, { wide: true });
    expect(a).toEqual(b);
    const r1 = runCase(a.cfg, a.events); const r2 = runCase(b.cfg, b.events);
    expect(check(r1.w)).toEqual(check(r2.w));
  });
});

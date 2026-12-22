// Random sequences of moves (some failing part way), drop-offs, closes and restarts over 2 to 4 devices (random-moves-sim.ts). A short fixed set of seeds in the normal run; many with
//   MESH_SIM_FROM=1000 MESH_SIM_COUNT=500 nice -n 15 npx vitest run tests/mesh/random-moves.test.ts      (from desktop/)
// MESH_SIM_FOCUS=say,move,offline,online narrows the steps to look hard at one area.
// A failure prints its seed and the shortest list of steps that still fails. MESH_SIM_SEED=123 replays one and prints what every device shows after each step.
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeStep, kindOf, run, sequence, shorten, tagDevices, type Step } from './random-moves-sim';

// Step lists that once lost a message or left a chat running twice. Each fails when its fix is switched off. The normal run has only the first (the others are
// pinned faster in takeover-point.test.ts); MESH_SIM_KEPT=1 runs all three.
const move = (by: number, to: number, fault: 'refuse' | 'start' | null = null): Step => ({ k: 'move', by, to, fault, settle: true });
const step = (k: 'say' | 'stopped' | 'offline' | 'continue' | 'bare', d = -1, settle = true): Step => ({ k, d, settle });
const KEPT: Array<[string, number, Step[]]> = [
  ['a device that continued here offline stops running a chat that moved on', 4, [step('offline', 3, false), step('continue', 3), move(-1, 2)]],
  ['a stopped message comes along to the device that continues here', 3, [step('say'), step('stopped'), step('offline', 0), step('continue', 2)]],
  ['an old seal does not cut off turns written after a failed move', 3, [step('say'), move(-1, 1, 'start'), step('say'), step('say'), step('bare', 2)]],
];

beforeEach(() => { tagDevices(); });
afterEach(() => { vi.restoreAllMocks(); });

const SHORT = [30002];
const env = process.env;
const seeds = env.MESH_SIM_SEED ? [Number(env.MESH_SIM_SEED)] : env.MESH_SIM_COUNT ? Array.from({ length: Number(env.MESH_SIM_COUNT) }, (_, i) => Number(env.MESH_SIM_FROM ?? 0) + i) : SHORT;
const say = (line: string): void => { if (env.MESH_SIM_OUT) fs.appendFileSync(env.MESH_SIM_OUT, `${line}\n`); else process.stdout.write(`${line}\n`); };

describe('random moves between devices', () => {
  if (!env.MESH_SIM_SEED && !env.MESH_SIM_COUNT) for (const [name, devices, steps] of KEPT.slice(0, env.MESH_SIM_KEPT ? undefined : 1)) it(name, async () => { await run({ seed: 0, devices, steps }); }, 120_000);
  it(`${seeds.length} seeded sequences keep every promise`, async () => {
    const failed: string[] = []; const shortened = new Set<string>(); let clean = 0;
    for (const seed of seeds) {
      const seq = sequence(seed, env.MESH_SIM_FOCUS?.split(','));
      try { await run(seq, env.MESH_SIM_SEED ? say : undefined); clean++; } catch (e) {
        const kind = kindOf(e);
        // only the first few of a kind are shortened: that is what takes the time
        const nth = [...shortened].filter((x) => x.startsWith(`${kind}#`)).length;
        const small = nth < Number(env.MESH_SIM_SHORTEN ?? 2) && !env.MESH_SIM_SEED ? (shortened.add(`${kind}#${seed}`), await shorten(seq, kind)) : null;
        const line = `seed ${seed} (${seq.devices} devices) ${(e as Error).message.split('\n')[0]}${small ? `\n    shortest: ${small.steps.map(describeStep).join(' ; ')}` : ''}`;
        failed.push(line); say(`FAIL ${line}`);
        if (env.MESH_SIM_STOP || kind.includes('ENOSPC')) break;
      }
      if (env.MESH_SIM_OUT) say(`ran ${seed} clean=${clean} failed=${failed.length}`);
    }
    expect(failed, failed.join('\n')).toEqual([]);
  }, 24 * 3_600_000);
});

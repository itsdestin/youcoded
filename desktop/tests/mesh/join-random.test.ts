// Two groups, random days: removals, devices switched off, a kill at a random step of joining or following, restarts. Whatever the order:
// every device nobody removed ends in one group or says "pair again"; no removed device is in it or hears anything said there; no chat, name, note or tag is lost.
// Seeded, so a failure replays: MESH_JOIN_SEEDS=7 or MESH_JOIN_SEEDS=1-40. (The kill at every single file write of a join is join-sets-kill.test.ts.)
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { SWITCH_STEPS, type SwitchStep } from '../../src/main/mesh/join-sets';
import { makeChat, missing } from './join-chats';
import { JoinWorld, sleep, until } from './join-world';

let W: JoinWorld;
afterEach(async () => { await W?.close(); });

const seeds = (): number[] => {
  const spec = process.env.MESH_JOIN_SEEDS ?? '1-3';
  const [a, b] = spec.split('-').map(Number);
  return Array.from({ length: (b ?? a) - a + 1 }, (_x, i) => a + i);
};
function random(seed: number): { int(n: number): number; pick<T>(xs: T[]): T; chance(p: number): boolean } {
  let s = seed >>> 0 || 1;
  const next = (): number => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 2 ** 32; };
  for (let i = 0; i < 8; i++) next();
  return { int: (n) => Math.floor(next() * n), pick: (xs) => xs[Math.floor(next() * xs.length)], chance: (p) => next() < p };
}

async function day(seed: number): Promise<void> {
  const R = random(seed);
  W = await new JoinWorld().init();
  const X = ['A', 'A2', 'A3']; const Y = ['B', 'B2', 'B3'];
  const story: string[] = [];
  const trace = (s: string): void => { if (process.env.MESH_JOIN_TRACE) fs.appendFileSync(process.env.MESH_JOIN_TRACE, `${new Date().toISOString().slice(11, 19)} seed ${seed} ${s}\n`); };
  const say = (s: string): void => { story.push(s); trace(s); };
  let dead: string | null = null; let armed: { who: string; step: SwitchStep } | null = null;
  const hook = (who: string) => (s: SwitchStep): void => { if (dead === who || (armed?.who === who && armed.step === s)) { dead = who; armed = null; throw new Error(`injected kill at ${s}`); } };
  // WHY headsEveryMs: the world's 0.6 s re-announcing (50 times the app's) piles replies up behind the relay's send limit for minutes on a slow machine
  for (const n of [...X, ...Y]) await W.boot(n, { joinCrash: hook(n), headsEveryMs: 4000 });
  await W.makeSet('A', 'A2', 'A3'); await W.makeSet('B', 'B2', 'B3');
  const made: Array<[string, number]> = [['A', 1], ['A2', 2], ['A3', 3], ['B', 4], ['B2', 5], ['B3', 6]];
  for (const [n, i] of made) await makeChat(W, n, i);
  await until(async () => (await missing(W, X, made.slice(0, 3))).length === 0 && (await missing(W, Y, made.slice(3))).length === 0, `seed ${seed}: each group has its own chats`, 300_000);

  const removed = new Set<string>(); const off = new Set<string>();
  const stop = async (n: string): Promise<void> => { say(`off ${n}`); off.add(n); await W.stop(n); };
  const start = async (n: string): Promise<void> => { say(`on ${n}`); off.delete(n); await W.boot(n, { joinCrash: hook(n), headsEveryMs: 4000 }); };
  const remove = async (by: string, target: string): Promise<void> => { say(`${by} removes ${target}`); removed.add(target); await W.get(by).removeDevice(W.deviceId(target)); };

  // before the join
  if (R.chance(0.5)) await remove('A', R.pick(['A2', 'A3']));
  if (R.chance(0.5)) await remove('B', R.pick(['B2', 'B3']));
  for (const n of ['A2', 'A3', 'B2', 'B3']) if (!removed.has(n) && R.chance(0.3)) await stop(n);
  const host = R.chance(0.5) ? 'A' : 'B'; const joiner = host === 'A' ? 'B' : 'A';
  const survivors = host === 'A' ? X : Y; const movers = host === 'A' ? Y : X;
  const followers = movers.filter((n) => n !== joiner && !removed.has(n) && !off.has(n));
  if (R.chance(0.7)) { armed = { who: followers.length && R.chance(0.6) ? R.pick(followers) : joiner, step: R.pick([...SWITCH_STEPS]) }; say(`kill ${armed.who} at ${armed.step}`); }

  const target = await W.setIdOf(host);
  say(`${joiner} pairs into ${host}`);
  await W.pair(host, joiner, { waitDone: false });
  await until(async () => dead !== null || (await W.setIdOf(joiner)) === target, `seed ${seed}: joined or killed`, 240_000);
  // some time passes, then one more thing may go wrong while devices are still following
  await sleep(R.int(1500));
  if (R.chance(0.4)) { const n = R.pick(movers.filter((m) => !removed.has(m) && !off.has(m) && m !== joiner).concat(joiner)); await stop(n); }
  if (dead) { const n = dead as string; if (!off.has(n)) await stop(n); dead = null; await start(n); }
  for (const n of [...off]) await start(n);
  armed = null;
  // the joining device was killed before it had decided: the person simply pairs again
  if ((await W.setIdOf(joiner)) !== target) {
    try { await until(async () => (await W.setIdOf(joiner)) === target, 'finishes by itself', 20_000); } catch { say('pairs again'); await W.pair(host, joiner); }
  }
  if (dead) { const n = dead as string; await W.stop(n); dead = null; await start(n); }
  if (R.chance(0.4)) {
    const t = R.pick(movers.concat(survivors).filter((n) => n !== host && n !== joiner && !removed.has(n)));
    // a person can only remove a device their screen lists
    await until(() => W.get(host).status().activeDevices.includes(W.deviceId(t)), `seed ${seed}: the host lists ${t}: ${story.join('; ')}`, 240_000);
    await remove(host, t);
  }

  const staying = [...X, ...Y].filter((n) => !removed.has(n));
  const why = (): string => `seed ${seed}: ${story.join('; ')}`;
  const saysPairAgain = (n: string): boolean => { const s = W.get(n).status(); return !!s.leftInOldSet || s.othersSilentSince !== null || W.get(n).removedHere(); };
  const settled = async (): Promise<string[]> => {
    const bad: string[] = [];
    for (const n of staying) if ((await W.setIdOf(n)) !== target && !saysPairAgain(n)) bad.push(`${n} is neither in the group nor says to pair again`);
    for (const n of removed) if (W.get(host).status().activeDevices.includes(W.deviceId(n))) bad.push(`${n} was removed and is in the group`);
    return bad;
  };
  const eventually = async (check: () => Promise<string[]>, ms: number): Promise<void> => {
    let last: string[] = [];
    let said = Date.now();
    const progress = (): void => { if (process.env.MESH_JOIN_TRACE && Date.now() - said > 20_000) { said = Date.now(); fs.appendFileSync(process.env.MESH_JOIN_TRACE, `${why()} | ${new Date().toISOString().slice(11, 19)} ${JSON.stringify(last).slice(0, 400)}\n${W.logs.filter((l) => !/meeting|relay-holding/.test(l)).slice(-12).join('\n')}\n`); } };
    try { await until(async () => { last = await check(); progress(); return last.length === 0; }, 'settles', ms); } catch { throw new Error(why() + '\n' + last.join('\n')); }
  };
  trace('waiting: one group');
  await eventually(settled, 300_000);
  const inside: string[] = [];
  for (const n of staying) if ((await W.setIdOf(n)) === target) inside.push(n);
  // a removed device's own chat may or may not have reached the others before; everyone else's must be everywhere
  trace('waiting: every chat');
  await eventually(() => missing(W, inside, made.filter(([n]) => inside.includes(n))), 420_000);
  trace('waiting: a new note');
  await W.note(host, `after ${seed}`);
  trace('note sent');
  await eventually(async () => inside.filter((n) => n !== host && !W.inboxTexts(n).includes(`after ${seed}`)).map((n) => `${n} did not hear`), 180_000);
  for (const n of removed) expect(W.inboxTexts(n), why()).not.toContain(`after ${seed}`);
  trace('passed');
}

describe('two groups, random days', () => {
  for (const seed of seeds()) it(`seed ${seed}`, async () => { await day(seed); }, 1_500_000);
});

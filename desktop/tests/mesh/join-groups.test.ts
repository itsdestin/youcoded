// Joining two groups, the harder shapes: chains, two joins at once, super-hosts, and history. Real services over the stand-in relay (or the real Worker: join-world.ts init).
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tagKey } from '../../src/main/mesh/control/settings';
import { cc } from './support/store/fixtures';
import { JoinWorld, sameRoster, sleep, until } from './join-world';
import { rosterGate } from './roster-gate';

let W: JoinWorld;
afterEach(async () => { await W?.close(); });

const sid = (i: number): string => `0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f${String(10 + i)}`;
/** A chat started on `n`, with a name and a tag given there. */
async function makeChat(n: string, i: number): Promise<void> {
  const id = sid(i); const chat = `claude-code:${id}`;
  const d = path.join(W.devs.get(n)!.claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${id}.jsonl`), Buffer.concat([cc.user(`q ${n}`, { sessionId: id }), cc.block('m1', 'end_turn', 'text', { sessionId: id }), cc.turnDuration()]));
  await W.get(n).chatFeedPoke();
  await until(async () => (await W.get(n).chats()).some((c) => c.chatId === chat), `${n} lists its chat`);
  await W.get(n).renameChat(chat, `name from ${n}`);
  await W.get(n).setSetting(tagKey(`tag${i}`), 'label', `tag from ${n}`);
}
/** Every device lists every one of those chats with its name and lines, and every tag. */
async function hasAll(devices: string[], made: Array<[string, number]>): Promise<boolean> {
  for (const d of devices) {
    const rows = await W.get(d).chats();
    for (const [n, i] of made) {
      const r = rows.find((c) => c.chatId === `claude-code:${sid(i)}`);
      if (!r || r.title !== `name from ${n}` || !r.versions.some((v) => v.lines > 0)) return false;
      if ((await W.get(d).settingsOf(tagKey(`tag${i}`))).label !== `tag from ${n}`) return false;
    }
  }
  return true;
}
const oneSet = async (names: string[], set: string): Promise<boolean> => { for (const n of names) if ((await W.setIdOf(n)) !== set || W.get(n).status().activeDevices.length !== names.length || W.get(n).status().relay !== 'ready') return false; return true; };
const whereNow = async (names: string[]): Promise<string> => (await Promise.all(names.map(async (n) => `${n}:${(await W.setIdOf(n)).slice(0, 4)}/${W.get(n).status().activeDevices.length}`))).join(' ');
async function merged(names: string[], set: string, ms = 90_000): Promise<void> {
  try { await until(() => oneSet(names, set), 'one set', ms); } catch (e) { throw new Error(`${(e as Error).message}: ${await whereNow(names)}`); }
}

describe('a chain of joins', () => {
  it('A into B, then B into C, with a member of each group off during either step: everyone ends in C\'s group with every chat, name and tag', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'A2', 'B', 'B2', 'C']) await W.boot(n);
    await W.makeSet('A', 'A2'); await W.makeSet('B', 'B2'); await W.makeSet('C');
    const made: Array<[string, number]> = [['A2', 1], ['B2', 2], ['C', 3]];
    for (const [n, i] of made) await makeChat(n, i);
    await sleep(1500);
    await W.stop('A2');
    await W.pair('B', 'A');
    await until(async () => (await W.setIdOf('A')) === (await W.setIdOf('B')), 'A is in B\'s group', 60_000);
    await W.stop('B2');
    await W.pair('C', 'B');
    await W.boot('A2'); await W.boot('B2');
    const all = ['A', 'A2', 'B', 'B2', 'C'];
    await merged(all, await W.setIdOf('C'));
    await sameRoster(W, all);
    await until(() => hasAll(all, made), 'every chat, name and tag everywhere', 90_000);
  }, 300_000);
});

describe('two joins at once', () => {
  it('two devices of one group pairing into two different groups at the same moment: nothing is lost, and at most one more pairing puts everyone together', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'A2', 'B', 'C']) await W.boot(n);
    await W.makeSet('A', 'A2'); await W.makeSet('B'); await W.makeSet('C');
    await Promise.all([W.pair('A', 'B'), W.pair('C', 'A2')]);
    const all = ['A', 'A2', 'B', 'C'];
    await sleep(8000);
    const sets = await Promise.all(all.map((n) => W.setIdOf(n)));
    if (new Set(sets).size > 1) {
      const c = await W.setIdOf('C');
      const stray = all.find((_n, i) => sets[i] !== c) as string;
      await W.pair('C', stray);
      await sleep(4000);
    }
    await merged(all, await W.setIdOf('C'));
    await sameRoster(W, all);
  }, 300_000);
});

describe('super-hosts', () => {
  const boot = async (names: string[]): Promise<Record<string, boolean[]>> => {
    const said: Record<string, boolean[]> = {};
    for (const n of names) { said[n] = []; await W.boot(n, { keeperPath: true, holdingGraceMs: 200, onSuperHostChange: (on) => { said[n].push(on); } }); }
    return said;
  };
  for (const holder of ['B', 'B2']) {
    it(`both groups have one (the joining group's is ${holder === 'B' ? 'the device that types the code' : 'another of its devices'}): the code-showing group's stays, the other becomes an ordinary device`, async () => {
      W = await new JoinWorld().init();
      const said = await boot(['A', 'B', 'B2']);
      await W.makeSet('A'); await W.makeSet('B', 'B2');
      expect(await W.get('A').makeSuperHost()).toEqual({ ok: true });
      expect(await W.get(holder).makeSuperHost()).toEqual({ ok: true });
      await until(() => W.get('B').superHostId() === W.deviceId(holder) && W.get('B2').superHostId() === W.deviceId(holder), 'B\'s group names its own');
      await W.pair('A', 'B');
      const all = ['A', 'B', 'B2'];
      await merged(all, await W.setIdOf('A'));
      await until(() => all.every((n) => W.get(n).superHostId() === W.deviceId('A')) && !W.get(holder).holdsRole(), 'only A is the super-host', 60_000);
      await sleep(2000); // nothing may take it back
      expect(all.map((n) => W.get(n).superHostId())).toEqual([W.deviceId('A'), W.deviceId('A'), W.deviceId('A')]);
      expect(said[holder].at(-1)).toBe(false);
      expect(W.get(holder).status().superHostStoodDown).toBe(W.deviceId('A'));
    }, 240_000);
  }

  it('only the joining group has one: it is still the super-host of the joined group', async () => {
    W = await new JoinWorld().init();
    await boot(['A', 'B', 'B2']);
    await W.makeSet('A'); await W.makeSet('B', 'B2');
    expect(await W.get('B2').makeSuperHost()).toEqual({ ok: true });
    await until(() => W.get('B').superHostId() === W.deviceId('B2'), 'B\'s group names it');
    await W.pair('A', 'B');
    const all = ['A', 'B', 'B2'];
    await merged(all, await W.setIdOf('A'));
    await until(() => all.every((n) => W.get(n).superHostId() === W.deviceId('B2')), 'everyone names it', 30_000);
    expect(W.get('B2').status().superHostStoodDown).toBeNull();
  }, 240_000);

  it('the note reaches a device that was off, in a group with a super-host and the relay holding off (also switched off by the person)', async () => {
    W = await new JoinWorld().init();
    await boot(['A', 'B', 'B2', 'B3']);
    await W.makeSet('A'); await W.makeSet('B', 'B2', 'B3');
    expect(await W.get('B').makeSuperHost()).toEqual({ ok: true });
    await until(() => W.get('B2').status().holding === false, 'holding is off in the group with the super-host', 40_000);
    await W.get('B2').setRelayHolding(false);
    await W.stop('B3');
    await W.pair('A', 'B2');
    await until(async () => (await W.setIdOf('B')) === (await W.setIdOf('A')), 'the super-host followed', 60_000);
    await W.boot('B3', { keeperPath: true, holdingGraceMs: 200 });
    await merged(['A', 'B', 'B2', 'B3'], await W.setIdOf('A'));
  }, 240_000);
});

describe('the note arrives before the relay has been told', () => {
  it('a follower that reaches the new group first is turned away only for the moment, and is in by itself once the relay knows', async () => {
    W = await new JoinWorld().init();
    const gate = await rosterGate(W.relay.url);
    try {
      // the device that types the code goes through the gate: after it moves, ITS statements to the relay are the ones that admit its old group
      await W.boot('A'); await W.boot('B', { relayUrl: gate.url }); await W.boot('B2');
      await W.makeSet('A'); await W.makeSet('B', 'B2');
      await W.stop('B2');
      gate.hold();
      await W.pair('A', 'B', { waitDone: false });
      await until(async () => (await W.setIdOf('B')) === (await W.setIdOf('A')), 'B is in A\'s group', 60_000);
      await W.boot('B2');
      await until(async () => (await W.setIdOf('B2')) === (await W.setIdOf('A')), 'B2 followed', 60_000);
      await sleep(2000);
      expect(gate.held()).toBeGreaterThan(0);
      expect(W.get('B2').status().leftInOldSet).toBeNull();
      gate.release();
      await merged(['A', 'B', 'B2'], await W.setIdOf('A'));
      expect(W.get('B2').status().groupRefusesThisDevice).toBe(false);
      expect(W.get('B2').status().relayRefusesListedDevice).toBe(false);
    } finally { await W.close(); await gate.close(); }
  }, 240_000);
});

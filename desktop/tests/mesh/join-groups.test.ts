// Joining two groups, the harder shapes: chains, two joins at once, super-hosts, and history. Real services over the stand-in relay (or the real Worker: join-world.ts init).
import { afterEach, describe, expect, it } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { hasAll, makeChat } from './join-chats';
import { JoinWorld, sameRoster, sleep, until } from './join-world';
import { rosterGate } from './roster-gate';

let W: JoinWorld;
afterEach(async () => { await W?.close(); });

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
    for (const [n, i] of made) await makeChat(W, n, i);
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
    await until(() => hasAll(W, all, made), 'every chat, name and tag everywhere', 90_000);
  }, 300_000);
});

describe('two joins at once', () => {
  it('two devices of one group pairing into two different groups at the same moment: nothing is lost, and at most one more pairing puts everyone together', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'A2', 'B', 'C']) await W.boot(n);
    await W.makeSet('A', 'A2'); await W.makeSet('B'); await W.makeSet('C');
    // WHY the first may end unfinished: A2's join can move A while A is still taking B in, and A's invitation belongs to the group it leaves.
    const taking = W.pair('A', 'B').catch((e: Error) => { if (!e.message.includes('meeting-ended')) throw e; });
    await Promise.all([taking, W.pair('C', 'A2')]);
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

describe('the device taking another in is moved by its own group before it finishes', () => {
  it('the other device is told the pairing ended, stays as it was, and pairs on the next try', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'A2', 'B', 'C']) await W.boot(n);
    await W.makeSet('A', 'A2'); await W.makeSet('B'); await W.makeSet('C');
    const A = W.get('A'); const B = W.get('B'); const own = await W.setIdOf('B');
    await A.openRelay(); await W.ready('A');
    await B.joinWithCode((await A.openPairingViaRelay()).code);
    await until(() => !!A.pairingPrompt(), 'the host prompt');
    await W.pair('C', 'A2');   // moves A2's whole group, A included
    await until(() => !!B.joinStatus().failed, 'B is told', 60_000);
    expect(B.joinStatus().failed).toBe('meeting-ended');
    expect(await W.setIdOf('B')).toBe(own);
    await until(async () => (await W.setIdOf('A')) === (await W.setIdOf('C')) && A.status().relay === 'ready', 'A followed', 60_000);
    // WHY also C's own list: A can be in C's set before C has heard of it, and a device that appears between a yes and the welcome ends that pairing (the welcome must hold what was agreed to)
    await until(() => W.get('C').status().activeDevices.length === 3, 'C lists A', 60_000);
    await W.pair('C', 'B');
    const all = ['A', 'A2', 'B', 'C'];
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
      // settle: nothing may take it back
      await sleep(2000);
      expect(all.map((n) => W.get(n).superHostId())).toEqual([W.deviceId('A'), W.deviceId('A'), W.deviceId('A')]);
      expect(said[holder].at(-1)).toBe(false);
      expect(W.get(holder).status().superHostStoodDown).toBe(W.deviceId('A'));
      expect((await new MeshDevicesUi(W.get(holder)).state()).superHostStoodDown).toEqual({ id: W.deviceId('A'), name: 'A' });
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
    await W.get('B2').setCloudCaching(false);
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
      await until(() => gate.held() > 0, 'the held frames arrived at the gate', 60_000);
      expect(W.get('B2').status().leftInOldSet).toBeNull();
      gate.release();
      await merged(['A', 'B', 'B2'], await W.setIdOf('A'));
      expect(W.get('B2').status().groupRefusesThisDevice).toBe(false);
      expect(W.get('B2').status().relayRefusesListedDevice).toBe(false);
    } finally { await W.close(); await gate.close(); }
  }, 240_000);
});

describe('the chat list while a device changes group', () => {
  it('can be read the whole time: it never fails because the old group is being put away', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B']) await W.boot(n);
    await W.makeSet('A'); await W.makeSet('B');
    for (let i = 1; i <= 8; i++) await makeChat(W, i % 2 ? 'A' : 'B', i);
    await sleep(1500);
    const errors: string[] = []; let reading = true;
    const looks = (n: string): Array<() => Promise<unknown>> => [() => W.get(n).chats(), () => W.get(n).cloudCaching(), () => W.get(n).joinedBy(), () => W.get(n).flagsOf('no-such-chat'), () => W.get(n).chatSettings()];
    // one reader for each thing the window reads, so that each is often in the middle of a read when the store is put away
    const read = async (n: string, i: number): Promise<void> => { while (reading) { await looks(n)[i]().catch((e: unknown) => { errors.push(`${n} ${String(e)}`); }); await new Promise<void>((next) => setImmediate(next)); } };
    const readers = ['A', 'B'].flatMap((n) => [0, 1, 2, 3, 4].map((i) => read(n, i)));
    await W.pair('B', 'A');
    await merged(['A', 'B'], await W.setIdOf('B'));
    reading = false; await Promise.all(readers);
    expect(errors.slice(0, 3)).toEqual([]);
  }, 300_000);
});

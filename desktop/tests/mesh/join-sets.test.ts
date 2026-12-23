// Joining two device sets, through REAL services over the stand-in relay (design 2.4, 4.3, 5.1 "Joining two sets", threat model P-7).
// The rules of the join are in src/main/mesh/join-sets.ts; the crypto-level refusals (device counts, known devices, a lying host) are in join-sets-crypto.test.ts.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc } from './support/store/fixtures';
import { SWITCH_STEPS, type SwitchStep } from '../../src/main/mesh/join-sets';
import { RelayClient } from '../../src/main/mesh/relay-client';
import { generateIdentity } from '../../src/main/mesh/crypto/identity';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { JoinWorld, sameRoster, sleep, until } from './join-world';

let W: JoinWorld;
afterEach(async () => { await W?.close(); });

describe('two sets of one join', () => {
  it('B (a set of one) pairs to A (a set of one): A\'s person is asked "Add this device?" with both lists, B\'s person confirms the number, and they end as ONE set with A\'s identity', async () => {
    W = await new JoinWorld().init();
    await W.boot('A', { holdings: async () => ({ chats: 630, projects: 9 }) }); await W.boot('B', { holdings: async () => ({ chats: 212, projects: 4 }) });
    await W.get('A').createSet(); await W.get('A').openRelay(); await W.get('B').createSet(); await W.get('B').openRelay();
    await W.ready('A'); await W.ready('B');
    const aSet = await W.setIdOf('A'); const bSet = await W.setIdOf('B');
    expect(aSet).not.toBe(bSet);

    let asked = false;
    expect(W.get('B').isSetOfOne()).toBe(true);
    const { hostPrompt } = await W.pair('A', 'B', { onJoinPrompt: () => { asked = true; } });
    expect(asked, 'the person at the new device confirms too').toBe(true);
    expect(hostPrompt!.joining!.counts).toEqual({ chats: 212, projects: 4 });
    // the host's screen names every device that will end up together (the joining one first), read from B's signed roster
    expect(hostPrompt!.joining!.devices.map((d) => d.name)).toEqual(['B']);
    expect(hostPrompt!.joining!.setId).toBe(bSet);
    await until(() => W.get('B').status().activeDevices.length === 2 && W.get('A').status().activeDevices.length === 2, 'both see two devices');

    // THE RULE: the host's set survives, unchanged; the joiner's is abandoned
    expect(await W.setIdOf('B')).toBe(aSet);
    expect(await W.setIdOf('A')).toBe(aSet);
    await sameRoster(W, ['A', 'B']);
    // one relay room holds both; the old room of B has no live connection
    await until(() => W.get('B').status().relay === 'ready', 'B on the new room');
    const live = [...W.relay.conns].filter((c) => c.dev !== null).map((c) => c.room);
    expect(live.every((r) => r === aSet)).toBe(true);
    // the old roster log is kept (public data), under its old id
    expect(fs.existsSync(path.join(W.devs.get('B')!.dir, 'mesh', 'sets', bSet, 'roster.log'))).toBe(true);
    expect(fs.existsSync(path.join(W.devs.get('B')!.dir, 'mesh', 'next'))).toBe(false);

    await W.note('A', 'from A'); await W.note('B', 'from B');
    await W.allHeard(['A', 'B'], { A: 'from A', B: 'from B' });
  }, 90_000);
});

// ---------------------------------------------------------------- data: joining never deletes, re-ids or duplicates a chat
const S1 = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
const S2 = '7d2c91aa-3b4e-4c55-8a10-5f6e7d8c9b01';
const S3 = '5e5e5e5e-1111-4222-8333-444455556666';
const exchange = (n: number, sessionId: string) => [cc.user(`question ${n}`, { sessionId }), cc.block(`m${n}a`, 'tool_use', 'tool_use', { sessionId }), cc.toolResult(), cc.block(`m${n}b`, 'end_turn', 'text', { sessionId }), cc.turnDuration()];
const chatPath = (claudeDir: string, id: string): string => { const d = path.join(claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true }); return path.join(d, `${id}.jsonl`); };
async function rowsOf(w: JoinWorld, n: string): Promise<Record<string, { versions: Array<{ version: string; lines: number }> }>> {
  const out: Record<string, { versions: Array<{ version: string; lines: number }> }> = {};
  for (const r of await w.get(n).chats()) out[r.chatId] = { versions: r.versions.map((v) => ({ version: v.version, lines: v.lines })) };
  return out;
}
const copy = async (w: JoinWorld, n: string, chat: string): Promise<Buffer | null> => {
  const r = (await w.get(n).chats()).find((x) => x.chatId === chat);
  if (!r || r.versions.length !== 1 || r.versions[0].lines === 0) return null;
  return Buffer.concat(await w.get(n).chatLines(r.versions[0].version, 0, r.versions[0].lines));
};

describe('data across a join', () => {
  it('chats held on BOTH sides stay as they are (same version id, same bytes, one version each), copy to the other side, and a chat started after the join copies too', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B');
    await W.get('A').createSet(); await W.get('A').openRelay(); await W.get('B').createSet(); await W.get('B').openRelay();
    await W.ready('A'); await W.ready('B');
    const fa = chatPath(W.devs.get('A')!.claudeDir, S1); const fb = chatPath(W.devs.get('B')!.claudeDir, S2);
    fs.writeFileSync(fa, Buffer.concat([...exchange(1, S1), ...exchange(2, S1)]));
    fs.writeFileSync(fb, Buffer.concat([...exchange(1, S2), ...exchange(2, S2), ...exchange(3, S2)]));
    await W.get('A').chatFeedPoke(); await W.get('B').chatFeedPoke();
    const beforeB = await rowsOf(W, 'B'); const beforeA = await rowsOf(W, 'A');
    const idB = beforeB[`claude-code:${S2}`].versions[0].version;
    const idA = beforeA[`claude-code:${S1}`].versions[0].version;
    expect(beforeB[`claude-code:${S2}`].versions[0].lines).toBe(15);

    await W.pair('A', 'B');
    await until(async () => (await copy(W, 'A', `claude-code:${S2}`)) !== null && (await copy(W, 'B', `claude-code:${S1}`)) !== null, 'each side holds the other side\'s chat', 40_000);
    // bytes identical to the files, one version per chat, the ids did not change
    expect((await copy(W, 'A', `claude-code:${S2}`))!.equals(fs.readFileSync(fb))).toBe(true);
    expect((await copy(W, 'B', `claude-code:${S1}`))!.equals(fs.readFileSync(fa))).toBe(true);
    const afterA = await rowsOf(W, 'A'); const afterB = await rowsOf(W, 'B');
    expect(afterB[`claude-code:${S2}`].versions).toEqual([{ version: idB, lines: 15 }]);
    expect(afterA[`claude-code:${S1}`].versions).toEqual([{ version: idA, lines: 10 }]);
    expect(afterA[`claude-code:${S2}`].versions.map((v) => v.version)).toEqual([idB]);
    expect(afterB[`claude-code:${S1}`].versions.map((v) => v.version)).toEqual([idA]);
    // the chat file the feed watches keeps growing in the SAME version after the join (no duplicate version, no repeated line)
    fs.appendFileSync(fb, Buffer.concat(exchange(4, S2)));
    await W.get('B').chatFeedPoke();
    await until(async () => (await copy(W, 'A', `claude-code:${S2}`))?.equals(fs.readFileSync(fb)) === true, 'the grown chat reaches A in its one version', 40_000);
    expect((await rowsOf(W, 'B'))[`claude-code:${S2}`].versions).toHaveLength(1);
    // a chat that starts on B after the join
    const f3 = chatPath(W.devs.get('B')!.claudeDir, S3);
    fs.writeFileSync(f3, Buffer.concat(exchange(1, S3)));
    await W.get('B').chatFeedPoke();
    await until(async () => (await copy(W, 'A', `claude-code:${S3}`))?.equals(fs.readFileSync(f3)) === true, 'a chat started after the join reaches A', 40_000);
    // chat text never reaches a log
    expect(W.logs.join('\n')).not.toContain('question 1');
  }, 180_000);
});

// ---------------------------------------------------------------- convergence: every current member of both sets ends in the one merged set
/** A small seeded random number generator, so a failing order can be replayed. */
const rng = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const shuffle = <T,>(a: T[], r: () => number): T[] => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };

describe('convergence', () => {
  const shapes: Array<{ x: string[]; y: string[]; seed: number }> = [
    { x: ['A'], y: ['B'], seed: 1 },
    { x: ['A', 'C'], y: ['B'], seed: 2 },
    { x: ['A', 'C', 'D'], y: ['B', 'E'], seed: 3 },
    { x: ['A', 'C', 'D'], y: ['B', 'E'], seed: 4 },
  ];
  for (const sh of shapes) {
    it(`sets of ${sh.x.length}+${sh.y.length} (seed ${sh.seed}) with one member of each side asleep: every current member ends with the identical roster, one set id, and can exchange a note`, async () => {
      const r = rng(sh.seed);
      W = await new JoinWorld().init();
      for (const n of [...sh.x, ...sh.y]) await W.boot(n);
      await W.makeSet(...sh.x);
      await W.makeSet(...sh.y);
      const hostSet = await W.setIdOf(sh.x[0]);
      // one member of each side that is neither the host nor the joiner sleeps through the join (the process is stopped, as a closed laptop)
      const sleepers = [sh.x.slice(1), sh.y.slice(1)].filter((g) => g.length > 0).map((g) => g[Math.floor(r() * g.length)]);
      for (const n of sleepers) await W.stop(n);
      const awake = [...sh.x, ...sh.y].filter((n) => !sleepers.includes(n));
      await W.pair(sh.x[0], sh.y[0]);
      // wake them in a random order with random gaps
      for (const n of shuffle(sleepers, r)) { await sleep(Math.floor(r() * 300)); await W.boot(n); }
      const all = [...sh.x, ...sh.y];
      await until(async () => { for (const n of all) if ((await W.setIdOf(n)) !== hostSet || W.get(n).status().activeDevices.length !== all.length || W.get(n).status().relay !== 'ready') return false; return true; }, 'every device in the merged set', 60_000);
      await sameRoster(W, all);
      for (const n of all) expect(W.get(n).status().removedDevices).toEqual([]);
      expect(awake.length).toBeGreaterThanOrEqual(2);
      const notes = Object.fromEntries(all.map((n) => [n, `note from ${n} (${sh.seed})`]));
      for (const n of all) await W.note(n, notes[n]);
      await W.allHeard(all, notes, 60_000);
    }, 240_000);
  }
});

// ---------------------------------------------------------------- nothing changes unless both say yes; a removed device cannot use a join
describe('cancelling and refusing', () => {
  it('the joining person says no: both devices stay exactly as they were, and a second try works', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B'); await W.boot('C');
    await W.makeSet('A');
    await W.makeSet('B', 'C');
    await until(() => W.get('B').status().pendingDevices.length === 0 && W.get('A').status().relay === 'ready', 'B and C finished pairing'); // (C's first entry of its own is part of ordinary pairing)
    const bSet = await W.setIdOf('B'); const aSet = await W.setIdOf('A');
    const rosterB = W.get('B').status().rosterIds; const rosterA = W.get('A').status().rosterIds;
    await W.pair('A', 'B', { joinYes: false });
    await until(() => W.get('B').joinStatus().failed === 'declined-here', 'B declined');
    await sleep(500); // settle: nothing may happen after a no
    expect(await W.setIdOf('B')).toBe(bSet); expect(await W.setIdOf('A')).toBe(aSet);
    expect(W.get('B').status().rosterIds).toEqual(rosterB); expect(W.get('A').status().rosterIds).toEqual(rosterA);
    expect(fs.existsSync(path.join(W.devs.get('B')!.dir, 'mesh', 'next'))).toBe(false);
    // the second try, both yes, works (the host was never changed, so it can add B now)
    await W.pair('A', 'B');
    await W.settle(['A', 'B', 'C']);
    expect(await W.setIdOf('C')).toBe(aSet);
  }, 120_000);

  it('the HOST\'s person says no: the joiner sees a refusal and is unchanged', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B');
    await W.makeSet('A'); await W.makeSet('B');
    const bSet = await W.setIdOf('B');
    await W.pair('A', 'B', { hostYes: false });
    await until(() => !!W.get('B').joinStatus().failed, 'B told');
    expect(await W.setIdOf('B')).toBe(bSet);
    expect(W.get('A').status().rosterCount).toBe(1);
    expect(W.get('B').joinPrompt()).toBeNull();
  }, 60_000);

  it('a device the relay turns away with nothing to check can still join: the person\'s Join is a fresh pairing with a new identity (the host\'s person still confirms)', async () => {
    W = await new JoinWorld().init();
    W.relay.removalMode = 'withhold';
    await W.boot('A'); await W.boot('B'); await W.boot('C');
    await W.makeSet('A'); await W.makeSet('B', 'C');
    await W.get('C').removeDevice(W.deviceId('B'));
    await until(() => W.get('B').status().relayRefusesListedDevice || W.get('B').status().removedDevices.includes(W.deviceId('B')), 'B finds out (the relay turns it away)', 30_000);
    const idB = W.deviceId('B');
    await W.pair('A', 'B');
    expect(W.deviceId('B')).not.toBe(idB);
  }, 60_000);
});

// ---------------------------------------------------------------- a kill at every durable step: merged or not merged, never half
describe('a kill at every durable step', () => {
  // The two files that say which set a device is in (the key file on disk, the roster in memory) must always be of ONE set.
  // WHY two ways to look: after a kill at or after "keys-committed", the restart FINISHES the switch inside start() (join-flow recoverFiles, before the roster is read), so the very first look after start() must
  // already agree: no waiting, or a window where the keys are the new set's and the roster the old one's would pass unnoticed. A kill BEFORE the commit leaves a prepared switch that start() finishes in the
  // background (resumePrepared, then restartLive swaps the key file first and reloads the roster a moment later); that short window is not a half state, so there the test waits (up to 15 s) for the two to agree
  // and fails, with both ids, only if they never do.
  const consistent = async (n: string, how: 'at-once' | 'wait'): Promise<'x' | 'y'> => {
    const look = async (): Promise<{ keys?: string; roster?: string }> => ({ keys: (await W.get(n).keys.load())?.setId?.toString('hex'), roster: W.get(n).roster.verified?.setId.toString('hex') });
    if (how === 'at-once') { const l = await look(); expect(l.keys, 'the key file and the roster are of ONE set on the first look after the restart').toBe(l.roster); }
    else await vi.waitFor(async () => { const l = await look(); expect(l.keys).toBe(l.roster); }, { timeout: 15_000, interval: 25 });
    const rosterSet = (await look()).roster;
    return rosterSet === (await W.setIdOf('A')) ? 'x' : 'y';
  };
  for (const who of ['joiner', 'companion'] as const) {
    for (const step of SWITCH_STEPS) {
      it(`${who} killed at "${step}": it restarts into one set and ends merged or (before its preparation was complete) can merge again`, async () => {
        W = await new JoinWorld().init();
        let dead = false; let hit = false;
        const crash = (s: SwitchStep): void => { if (dead || s === step) { dead = true; hit = true; throw new Error(`injected kill at ${s}`); } };
        await W.boot('A'); await W.makeSet('A');
        await W.boot('B', who === 'joiner' ? { joinCrash: crash } : {}); await W.boot('C', who === 'companion' ? { joinCrash: crash } : {});
        await W.makeSet('B', 'C');
        const victim = who === 'joiner' ? 'B' : 'C';
        const other = who === 'joiner' ? 'C' : 'B';
        const aSet = await W.setIdOf('A');
        const joined = W.pair('A', 'B', { waitDone: false }).catch(() => undefined);
        await until(() => hit, `the kill point ${step} was reached`, 40_000);
        await joined;
        await W.stop(victim); // the process is gone; its files stay as the kill left them
        dead = false;
        await W.boot(victim, { joinCrash: undefined });
        const finishedAtStart = SWITCH_STEPS.indexOf(step) >= SWITCH_STEPS.indexOf('keys-committed');
        await consistent(victim, finishedAtStart ? 'at-once' : 'wait');
        // after every kill the device is in ONE set, and the sets' other members agree: it either completes the merge by itself, or (a kill before the merge was decided) merges when told again
        const preparedBefore = SWITCH_STEPS.indexOf(step) >= SWITCH_STEPS.indexOf('next-keys-written');
        if (preparedBefore || who === 'companion') {
          // WHY 240 s of REAL time (full-suite run at load ~130: the wait timed out at 60 s, then the same file passed alone): the restart resumes the merge by itself and on a timer
          // (service.ts activate -> afterChange -> join-flow maybeMove at start, again on every heads tick, plus the 3 s retry), and it logs nothing when it
          // succeeds, so a slow merge and a stuck one look the same in the log. Alone it merges in ~1 s; this is a bound on a starved machine, not a pause the merge needs.
          try { await until(async () => (await W.setIdOf(victim)) === aSet, `${victim} merged after the restart`, 240_000); }
          catch (e) {
            // WHY the failure carries the evidence: what the restarted device holds on disk and what it logged says which retry never came (diagnostic only)
            const d = W.devs.get(victim)!.dir; const ls = (x: string): string => { try { return fs.readdirSync(x).join(','); } catch { return '-'; } };
            throw new Error(`${(e as Error).message}\nDIAG dir=${ls(path.join(d, 'mesh'))} next=${ls(path.join(d, 'mesh', 'next'))} kinds=${W.get(victim).status().rosterIds.length}\nLOG\n${W.logs.filter((l) => l.startsWith(`${victim} `)).slice(-40).join('\n')}`);
          }
          await W.settle(['A', 'B', 'C'], 240_000);
          await sameRoster(W, ['A', 'B', 'C']);
          await W.note(victim, 'after the kill'); await W.allHeard(['A', 'B', 'C'], { [victim]: 'after the kill' }, 240_000);
          void other;
        } else {
          expect(await consistent(victim, 'wait')).toBe('y'); // not merged: still in its own set, whole
          expect(fs.existsSync(path.join(W.devs.get(victim)!.dir, 'mesh', 'next'))).toBe(false);
          await W.pair('A', 'B'); // the join can simply be done again
          await W.settle(['A', 'B', 'C'], 60_000);
          expect(await W.setIdOf('C')).toBe(aSet);
        }
      }, 600_000);
    }
  }
});

// ---------------------------------------------------------------- a failure that is NOT a kill: nobody restarts the device, so the retry must come from the device itself
describe('a device whose own follow fails once, without a restart', () => {
  for (const step of ['next-roster-written', 'next-keys-written', 'keys-committed', 'roster-in-place'] as const) {
    it(`still ends merged by itself when one attempt fails at "${step}" (the device is not restarted)`, async () => {
      W = await new JoinWorld().init();
      let failed = false;
      // WHY it fails ONCE and then lets the device alone: a failed disk write is not a kill, so no restart comes to finish the job; the device has to try again by itself
      const failOnce = (s: SwitchStep): void => { if (!failed && s === step) { failed = true; throw new Error(`injected failure at ${s}`); } };
      await W.boot('A'); await W.makeSet('A');
      await W.boot('B'); await W.boot('C', { joinCrash: failOnce });
      await W.makeSet('B', 'C');
      const aSet = await W.setIdOf('A');
      await W.pair('A', 'B', { waitDone: false });
      await until(() => failed, `the failure point ${step} was reached`, 40_000);
      await until(async () => (await W.setIdOf('C')) === aSet, `C merged although one attempt failed at ${step}`, 60_000);
      await W.settle(['A', 'B', 'C'], 60_000);
      await sameRoster(W, ['A', 'B', 'C']);
    }, 240_000);
  }
});

// ---------------------------------------------------------------- the old room, and removals around the time of the merge
describe('the abandoned set', () => {
  it('nobody of the merged set stays connected to the old relay room, and a stranger cannot start that room again', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B'); await W.boot('C');
    await W.makeSet('A'); await W.makeSet('B', 'C');
    const oldRoom = await W.setIdOf('B'); const newRoom = await W.setIdOf('A');
    await W.pair('A', 'B');
    await W.settle(['A', 'B', 'C']);
    await until(async () => (await W.setIdOf('C')) === newRoom, 'C moved');
    await until(() => [...W.relay.conns].every((c) => c.room !== oldRoom), 'every connection left the old room');
    // the old room is gone from the relay's point of view once idle; its key (the first device's) is not held by a stranger
    W.relay.idleErase(oldRoom);
    const stranger = new RelayClient({ url: W.relay.url, setId: Buffer.from(oldRoom, 'hex'), identity: generateIdentity(), createSet: true, baseDelayMs: 20 });
    stranger.start();
    await sleep(600); // settle: it must never get in
    expect(stranger.state).not.toBe('ready');
    stranger.stop();
    // no device of the merged set ever uses the old room again: notes keep flowing in the new one
    await W.note('C', 'still one set'); await W.allHeard(['A', 'B', 'C'], { C: 'still one set' });
    expect([...W.relay.conns].every((c) => c.room !== oldRoom)).toBe(true);
  }, 90_000);
});

describe('removals around the merge', () => {
  it('a device removed in the old set while the joiner had not heard of it ends removed in the merged set (the device that removed it writes the removal there when it follows), and gets nothing', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C', 'D']) await W.boot(n);
    await W.makeSet('A'); await W.makeSet('B', 'C', 'D');
    // B (the joiner) is cut off from its own set's relay room, D removes C meanwhile
    W.get('B').setOffline(true);
    await W.get('D').removeDevice(W.deviceId('C'));
    await W.pair('A', 'B', { waitDone: false });
    await sleep(300);
    W.get('B').setOffline(false); // B comes back: it learns of the removal and delivers its news
    const aSet = await W.setIdOf('A');
    await until(async () => (await W.setIdOf('B')) === aSet && (await W.setIdOf('D')) === aSet, 'B and D are in the merged set', 90_000);
    await W.settle(['A', 'B', 'D']);
    await sameRoster(W, ['A', 'B', 'D']);
    expect(W.get('A').status().activeDevices).not.toContain(W.deviceId('C'));
    await W.note('A', 'after the merge'); await W.allHeard(['A', 'B', 'D'], { A: 'after the merge' });
    expect(W.inboxTexts('C')).not.toContain('after the merge');
    expect(await W.setIdOf('C')).not.toBe(aSet);
  }, 240_000);
});

// ---------------------------------------------------------------- what moves over, and what is said when something could not
const rosterNames = (n: string): string[] => W.get(n).roster.activeDevices().map((d) => d.name).sort();
const inSet = async (n: string): Promise<string> => W.setIdOf(n);

describe('every device of both sets ends up in one, asking nothing', () => {
  it('a chat named on a device the joining set had already removed keeps its name and lines everywhere, and that device stays removed', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B'); await W.boot('C');
    await W.makeSet('B', 'C');
    const file = chatPath(W.devs.get('C')!.claudeDir, S1);
    fs.writeFileSync(file, Buffer.concat([...exchange(1, S1), ...exchange(2, S1)]));
    await W.get('C').chatFeedPoke();
    const chat = `claude-code:${S1}`;
    const row = async (n: string): Promise<string> => { const r = (await W.get(n).chats()).find((x) => x.chatId === chat); return r ? `${r.title}|${r.state}|${r.versions.map((v) => v.lines).join(',')}` : 'absent'; };
    await until(async () => (await row('B')).endsWith('|10'), 'B holds the chat', 40_000);
    await W.get('C').renameChat(chat, 'named on C');
    await until(async () => (await row('B')).startsWith('named on C'), 'B sees the name');
    await W.get('B').renameChat(chat, 'named on B after C');
    await W.get('B').removeDevice(W.deviceId('C'));
    const before = await row('B');
    expect(before).toBe('named on B after C|ok|10');
    await W.get('A').createSet(); await W.get('A').openRelay(); await W.ready('A');
    await W.pair('A', 'B');
    await until(async () => (await row('A')) === before && (await row('B')) === before, 'the chat is the same on A and B', 40_000);
    expect(rosterNames('A')).toEqual(['A', 'B']);
    expect(W.get('A').status().removedDevices).toContain(W.deviceId('C'));
  }, 120_000);

  it('a device the note did not know of is added by one that follows it, which posts its own note', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C', 'D']) await W.boot(n);
    await W.makeSet('A'); await W.makeSet('B', 'C');
    W.get('B').setOffline(true);           // B's note is written without ever having heard of D
    await W.pair('C', 'D');
    await W.pair('A', 'B', { waitDone: false });
    await sleep(300);
    W.get('B').setOffline(false);
    const aSet = await inSet('A');
    await until(async () => (await inSet('C')) === aSet && (await inSet('D')) === aSet, 'C followed and passed it on to D', 90_000);
    await W.settle(['A', 'B', 'C', 'D'], 60_000);
    await sameRoster(W, ['A', 'B', 'C', 'D']);
    expect((await W.get('D').joinedBy())!.by).toBe(W.deviceId('C'));
    // the follower is told once, with everyone it is now paired with, instead of one "added" notice per device
    const told = (await W.get('D').deviceNotices()).filter((n) => n.kind === 'followed' || n.kind === 'added');
    expect(told.map((n) => n.kind)).toEqual(['followed']);
    expect([...told[0].names!].sort()).toEqual(['A', 'B', 'C']);
    await W.get('D').ackDeviceNotices([told[0].key, ...told[0].alsoAck!]);
    expect((await W.get('D').deviceNotices()).filter((n) => n.kind === 'followed' || n.kind === 'added')).toEqual([]);
    expect((await W.get('C').joinedBy())!.by).toBe(W.deviceId('B'));
    expect((await new MeshDevicesUi(W.get('C')).state()).joinedBy?.id).toBe(W.deviceId('B')); // what the windows are given
  }, 240_000);

  it('a device that removed the joining one before reading its note stays where it is, keeps the others with it, and can say who was invited', async () => {
    W = await new JoinWorld().init();
    for (const n of ['A', 'B', 'C', 'D']) await W.boot(n);
    await W.makeSet('A'); await W.makeSet('B', 'C', 'D');
    const bSet = await inSet('B');
    await W.stop('D');
    W.get('C').setOffline(true);
    await W.pair('A', 'B');
    await W.get('C').removeDevice(W.deviceId('B'));
    W.get('C').setOffline(false);
    await W.boot('D');
    await until(() => W.get('D').status().removedDevices.includes(W.deviceId('B')), 'D hears of the removal', 40_000);
    await sleep(1500); // settle: nothing may move after that
    expect(await inSet('C')).toBe(bSet);
    expect(await inSet('D')).toBe(bSet);
    expect(W.get('C').status().removedInviters).toEqual([{ by: W.deviceId('B'), listed: expect.arrayContaining([W.deviceId('D')]) }]);
    expect((await new MeshDevicesUi(W.get('C')).state()).removedInviters).toEqual([{ by: { id: W.deviceId('B'), name: 'B' }, listed: expect.arrayContaining([{ id: W.deviceId('D'), name: 'D' }]) }]);
  }, 180_000);

  const DAY = 24 * 3_600_000;
  /** A with a clock the test moves, B switched off; `look` is what a screen on A would be told now. */
  const alone = async (): Promise<{ clock: () => number; move: (days: number) => void; look: () => Promise<string | undefined> }> => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B'); await W.makeSet('A', 'B');
    await W.stop('B'); await W.stop('A');
    let off = 0;
    const clock = (): number => Date.now() + off;
    await W.boot('A', { now: clock });
    const look = async (): Promise<string | undefined> => {
      await until(() => W.get('A').status().relay === 'ready', 'A reaches the relay');
      return (await new MeshDevicesUi(W.get('A'), { now: clock, graceMs: 0, longGraceMs: 0 }).state()).pairAgain;
    };
    expect(await look()).toBeUndefined();
    return { clock, move: (days) => { off += days * DAY; }, look };
  };

  it('a device back after longer than the relay keeps things, with nobody there, can say so', async () => {
    const a = await alone();
    await W.stop('A'); a.move(100);
    await W.boot('A', { now: a.clock });
    expect(await a.look()).toBe('away');
    // and still after another restart
    await W.stop('A'); await W.boot('A', { now: a.clock });
    expect(await a.look()).toBe('away');
  }, 60_000);

  it('a device that stayed on while every other one was off that long is not told it was disconnected', async () => {
    const a = await alone();
    for (let i = 0; i < 12; i++) { a.move(10); expect(await a.look()).toBeUndefined(); }
    expect(W.get('A').status().othersSilentSince).not.toBeNull();
  }, 60_000);

  it('a clock that was wrong for a while does not leave the claim behind', async () => {
    const a = await alone();
    a.move(100); await a.look();
    a.move(-100);
    expect(await a.look()).toBeUndefined();
    for (let i = 0; i < 12; i++) { a.move(10); expect(await a.look()).toBeUndefined(); }
  }, 60_000);
});

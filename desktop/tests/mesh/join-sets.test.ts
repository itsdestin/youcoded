// Joining two device sets, through REAL services over the stand-in relay (design 2.4, 4.3, 5.1 "Joining two sets", threat model P-7).
// The rules of the join are in src/main/mesh/join-sets.ts; the crypto-level refusals (device counts, known devices, a lying host) are in join-sets-crypto.test.ts.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { JoinRefused, SWITCH_STEPS, type SwitchStep } from '../../src/main/mesh/join-sets';
import { RelayClient } from '../../src/main/mesh/relay-client';
import { generateIdentity } from '../../src/main/mesh/crypto/identity';
import { JoinWorld, sameRoster, sleep, until } from './join-world';

let W: JoinWorld;
afterEach(async () => { await W?.close(); });

describe('two sets of one join', () => {
  it('B (a set of one) pairs to A (a set of one): A\'s person is asked "Add this device?" with both lists, B\'s person is NOT asked a second question (design 2.4), and they end as ONE set with A\'s identity', async () => {
    W = await new JoinWorld().init();
    await W.boot('A', { holdings: async () => ({ chats: 630, projects: 9 }) }); await W.boot('B', { holdings: async () => ({ chats: 212, projects: 4 }) });
    await W.get('A').createSet(); await W.get('A').openRelay(); await W.get('B').createSet(); await W.get('B').openRelay();
    await W.ready('A'); await W.ready('B');
    const aSet = await W.setIdOf('A'); const bSet = await W.setIdOf('B');
    expect(aSet).not.toBe(bSet);

    let asked = false;
    expect(W.get('B').isSetOfOne()).toBe(true);
    const { hostPrompt } = await W.pair('A', 'B', { onJoinPrompt: () => { asked = true; } });
    expect(asked, 'a device whose set is only itself is not asked to combine').toBe(false);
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
          // (service.ts activate -> afterChange -> join-flow maybeMove at start, again on every relay ready/connect and every heads tick, plus the 3 s follow retry), and it logs nothing when it
          // succeeds, so a slow merge and a stuck one look the same in the log. Alone it merges in ~1 s; this is a bound on a starved machine, not a pause the merge needs.
          try { await until(async () => (await W.setIdOf(victim)) === aSet, `${victim} merged after the restart`, 240_000); }
          catch (e) {
            // WHY the failure carries the evidence: what the restarted device holds on disk and what it logged says which retry never came (diagnostic only)
            const d = W.devs.get(victim)!.dir; const ls = (x: string): string => { try { return fs.readdirSync(x).join(','); } catch { return '-'; } };
            let moves = '-'; try { moves = fs.readFileSync(path.join(d, 'mesh', 'moves.json'), 'utf8'); } catch { /* diagnostic only */ }
            throw new Error(`${(e as Error).message}\nDIAG dir=${ls(path.join(d, 'mesh'))} next=${ls(path.join(d, 'mesh', 'next'))} moves=${moves} kinds=${W.get(victim).status().rosterIds.length}\nLOG\n${W.logs.filter((l) => l.startsWith(`${victim} `)).slice(-40).join('\n')}`);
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
describe('a companion whose own follow fails once, without a restart', () => {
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
  it('a device removed in the old set while the joiner had not heard of it is never admitted to the merged set (the gateway checks the old set as it is now, before sealing anything), and gets nothing', async () => {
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

describe('a companion is asked first (the product behaviour): what it is shown, and what a no leaves behind', () => {
  it('shows who moved it, the set, and every device it has never seen (name and short fingerprint); nothing changes until yes; on yes it is welcomed and follows', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B'); await W.boot('C', { moveConsent: 'ask' });
    await W.makeSet('A'); await W.makeSet('B', 'C');
    const aSet = await W.setIdOf('A'); const cSet = await W.setIdOf('C');
    await W.pair('A', 'B');
    await until(() => W.get('C').pendingMove() !== null, 'C is asked');
    const q = W.get('C').pendingMove()!;
    expect(q.fromName).toBe('B');
    expect(q.toSet).toBe(aSet);
    expect(q.devices.map((d) => d.name).sort()).toEqual(['A', 'B', 'C']);
    expect(q.unseen.map((d) => d.name)).toEqual(['A']); // A is the only device C has never seen
    expect(q.unseen[0].fingerprint).toMatch(/^[0-9a-f]{8}$/);
    await sleep(500); // settle: it must not move by itself
    expect(await W.setIdOf('C')).toBe(cSet);
    expect(W.get('A').status().activeDevices).not.toContain(W.deviceId('C')); // not listed in the host's set before its yes
    await W.get('C').decideMove(true);
    await until(async () => (await W.setIdOf('C')) === aSet, 'C welcomed and moved', 60_000);
    await W.settle(['A', 'B', 'C']);
    // The device that moved is not told about devices that were already in the set it chose to join (it joined into that history);
    // the other devices are told about it, naming the device that signed its admission.
    expect(await W.get('C').deviceNotices()).toEqual([]);
    // B signed C's admission, so A is told "C was added by B" and B (which did it) is not.
    const atA = await W.get('A').deviceNotices();
    expect(atA.map((n) => `${n.kind}:${n.name}<-${n.byName}`)).toEqual(['added:C<-B']);
    expect(await W.get('B').deviceNotices()).toEqual([]);
    await W.get('A').ackDeviceNotices(atA.map((n) => n.key));
    expect(await W.get('A').deviceNotices()).toEqual([]);
  }, 120_000);
  it('says no: stays in its old set whole, is not listed in the host set, and holds no working copy of that set\'s secret', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B'); await W.boot('C', { moveConsent: 'ask' });
    await W.makeSet('A'); await W.makeSet('B', 'C');
    const cSet = await W.setIdOf('C'); const aSet = await W.setIdOf('A');
    await W.pair('A', 'B');
    await until(() => W.get('C').pendingMove() !== null, 'C is asked');
    await W.get('C').decideMove(false);
    await until(async () => (await W.setIdOf('B')) === aSet, 'B merged', 60_000);
    await sleep(2000); // settle: nothing may move C now
    expect(await W.setIdOf('C')).toBe(cSet);
    expect(W.get('C').pendingMove()).toBeNull();
    expect(W.get('A').status().activeDevices).not.toContain(W.deviceId('C'));
    expect(W.get('A').status().activeDevices).toHaveLength(2);
    // nothing on C's disk opens the host set's secret: look for its 32 bytes anywhere under C's folder
    const secret = (await W.get('A').keys.load())!.secrets.get(1)!;
    const found: string[] = [];
    const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (fs.readFileSync(f).includes(secret)) found.push(f); } };
    walk(W.devs.get('C')!.dir);
    expect(found).toEqual([]);
  }, 120_000);
});

describe('a set of more than one device is still asked (the confirmation stays for real sets)', () => {
  it('B+C (two devices) pairs to A: the joining person is shown both lists and what each side holds, and must say yes; a set that once had a companion, now removed, is asked too', async () => {
    W = await new JoinWorld().init();
    await W.boot('A', { holdings: async () => ({ chats: 630, projects: 9 }) }); await W.boot('B', { holdings: async () => ({ chats: 212, projects: 4 }) }); await W.boot('C');
    await W.makeSet('A'); await W.makeSet('B', 'C');
    await until(() => W.get('B').status().pendingDevices.length === 0, 'B and C finished pairing');
    expect(W.get('B').isSetOfOne()).toBe(false);
    let shown = false;
    await W.pair('A', 'B', { onJoinPrompt: (p) => { shown = true; expect(p.host.counts).toEqual({ chats: 630, projects: 9 }); expect(p.mine.counts).toEqual({ chats: 212, projects: 4 }); expect(p.mine.devices.map((d) => d.name).sort()).toEqual(['B', 'C']); } });
    expect(shown).toBe(true);
  }, 120_000);
  it('a former two-device set reduced to one device is NOT a set of one (the removed companion may still hold the secret): it is asked', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B'); await W.boot('C');
    await W.makeSet('A'); await W.makeSet('B', 'C');
    await until(() => W.get('B').status().pendingDevices.length === 0, 'B and C finished pairing');
    await W.get('B').removeDevice(W.deviceId('C'));
    await until(() => W.get('B').status().activeDevices.length === 1, 'B is alone again');
    expect(W.get('B').isSetOfOne(), 'one active device, but a companion existed: not a set of one').toBe(false);
    let shown = false;
    await W.pair('A', 'B', { onJoinPrompt: () => { shown = true; } });
    expect(shown, 'the confirmation question is asked').toBe(true);
  }, 120_000);
});

describe('a set of one that stops being one before the offer arrives is asked after all', () => {
  it('the answer is decided when the offer arrives, not when the join began', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B');
    await W.makeSet('A'); await W.get('B').createSet(); await W.get('B').openRelay(); await W.ready('B');
    const spy = vi.spyOn(W.get('B'), 'isSetOfOne');
    spy.mockReturnValueOnce(true).mockReturnValue(false);                     // a set of one when the join begins; a companion has joined it by the time the offer comes
    let asked = false;
    await W.pair('A', 'B', { onJoinPrompt: () => { asked = true; } });
    expect(asked, 'the person is asked: it is a real set now').toBe(true);
    vi.restoreAllMocks();
  }, 120_000);
});

describe('a late companion is told, by name, that it was left behind (review t6/t8b, real services)', () => {
  it('D is admitted to the old set after A\'s person saw the list: D stays in the old set, A\'s set never lists it, and D reports it', async () => {
    W = await new JoinWorld().init();
    await W.boot('A'); await W.boot('B'); await W.boot('C'); await W.boot('D');
    await W.makeSet('B', 'C'); await W.get('A').createSet(); await W.get('A').openRelay(); await W.ready('A');
    const A = W.get('A'); const B = W.get('B');
    const { code } = await A.openPairingViaRelay();
    await B.joinWithCode(code);
    await until(() => !!A.pairingPrompt(), 'host prompt');
    const prompt = A.pairingPrompt()!;
    expect(prompt.joining!.devices.map((d) => d.name).sort()).toEqual(['B', 'C']);
    await W.pair('C', 'D'); // D is admitted to the old set while the host's person is still looking
    await until(() => B.status().activeDevices.length === 3, 'B hears about D', 30_000);
    await A.hostPairingDecide(prompt.conn, true);
    await until(() => !!B.joinPrompt(), 'joiner prompt');
    B.joinDecide(true);
    await until(() => B.joinStatus().done || !!B.joinStatus().failed, 'B done', 60_000);
    const aSet = await W.setIdOf('A');
    await until(async () => (await W.setIdOf('C')) === aSet, 'C moved', 60_000);
    await until(() => W.get('D').status().leftInOldSet !== null, 'D is told', 60_000);
    expect(W.get('D').status().leftInOldSet!.by).toBe('B');
    expect(await W.setIdOf('D')).not.toBe(aSet);
    expect(A.status().activeDevices).toHaveLength(3); // A, B, C: never D
    expect(A.status().activeDevices).not.toContain(W.deviceId('D'));
  }, 240_000);
});

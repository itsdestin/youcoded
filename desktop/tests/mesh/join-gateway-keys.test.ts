// The joiner's gateway into its OLD set must be able to read the old set's frames as the set is when the joiner leaves it, not as it was when the join was prepared.
// A removal made while the joiner was away (or a new secret the joiner itself makes on hearing of it) changes the old set's secret between "prepared" and "committed"; a gateway started from the
// older key copy could not open one answer of its companions, and the join waited for ever (live-run-10 follow-up; the cause of tests/mesh/join-sets.test.ts "removals around the merge" failing about half the time).
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { insecureTestSealer, MeshKeyStore } from '../../src/main/mesh/keystore';
import type { SwitchStep } from '../../src/main/mesh/join-sets';
import { JoinWorld, until } from './join-world';

let W: JoinWorld;
afterEach(async () => { await W?.close(); });

describe('the gateway into the old set', () => {
  it('starts from the old set\'s keys as they are at the commit, including a secret that arrived after the join was prepared', async () => {
    W = await new JoinWorld().init();
    let planted = false;
    // WHY at "plan-written": that step is the end of the preparation, the moment the older copy used to be taken; the commit comes about 1.5 s later (the last look for a crossing join)
    const afterPrepare = (s: SwitchStep): void => { if (s === 'plan-written' && !planted) { planted = true; void W.get('B').keys.update((k) => { k.secrets.set(97, Buffer.alloc(32, 7)); }); } };
    await W.boot('A'); await W.boot('B', { joinCrash: afterPrepare }); await W.boot('C');
    await W.makeSet('A'); await W.makeSet('B', 'C');
    await W.pair('A', 'B', { waitDone: false });
    await until(() => planted, 'the join was prepared', 40_000);
    const sets = path.join(W.devs.get('B')!.dir, 'mesh', 'sets');
    await until(() => fs.existsSync(sets) && fs.readdirSync(sets).length > 0, 'the old set was kept', 60_000);
    const oldSet = fs.readdirSync(sets)[0];
    const gw = path.join(sets, oldSet, 'ud', 'mesh');
    await until(() => fs.existsSync(path.join(gw, 'keys.bin')), 'the gateway has its keys', 60_000);
    const keys = await new MeshKeyStore(gw, insecureTestSealer({ testMode: true })).load();
    expect([...(keys?.secrets.keys() ?? [])], 'the gateway holds the secret that arrived after the preparation').toContain(97);
  }, 180_000);
});

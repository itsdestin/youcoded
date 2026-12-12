// A companion killed right after its first preparation step ("next-roster-written") leaves a folder that holds only the roster log, which the restart throws away: the device is back in its OLD set, with
// no memory of the invitation. What brings it across is the JOINER's gateway into the old set, which keeps offering the move until the companion answers. This pins exactly that, with the joiner
// switched off while the companion restarts (so nothing can be offered at that moment) and switched on again afterwards.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SwitchStep } from '../../src/main/mesh/join-sets';
import { JoinWorld, sameRoster, until } from './join-world';

let W: JoinWorld;
afterEach(async () => { await W?.close(); });

describe('a companion that was killed before its preparation was complete', () => {
  it('comes back into its old set with no leftover folder, and is brought across when the joiner is back and offers the move again', async () => {
    W = await new JoinWorld().init();
    let dead = false; let hit = false;
    const crash = (s: SwitchStep): void => { if (dead || s === 'next-roster-written') { dead = true; hit = true; throw new Error('injected kill'); } };
    await W.boot('A'); await W.makeSet('A');
    await W.boot('B'); await W.boot('C', { joinCrash: crash });
    await W.makeSet('B', 'C');
    const aSet = await W.setIdOf('A'); const oldSet = await W.setIdOf('B');
    const joined = W.pair('A', 'B', { waitDone: false }).catch(() => undefined);
    await until(() => hit, 'C reached the kill point', 40_000);
    await joined;
    await W.stop('C');
    await W.stop('B');                                              // nobody can offer the move while C restarts
    dead = false;
    await W.boot('C', { joinCrash: undefined });
    // back in its old set, and the half-made folder is gone
    await until(async () => (await W.setIdOf('C')) === oldSet, 'C is in its old set after the restart', 30_000);
    expect(fs.existsSync(path.join(W.devs.get('C')!.dir, 'mesh', 'next'))).toBe(false);
    // the joiner returns: its gateway offers the move to the companion, which merges without being restarted again
    await W.boot('B', { joinCrash: undefined });
    await until(async () => (await W.setIdOf('C')) === aSet, 'C was brought across by the joiner', 120_000);
    await W.settle(['A', 'B', 'C'], 120_000);
    await sameRoster(W, ['A', 'B', 'C']);
  }, 400_000);
});

// Directed regressions from the full-size fuzz runs (17 failing seeds in 340,000 runs, and one more found by the next round of runs). Each history below is the SMALLEST step list that still failed, found by
// shrinking the seed's list; each was a fault in the simulated devices or in the oracle's property (never in decide.ts: see the notes on the fixes in decide-sim.ts).
// A history is replayed exactly as runFuzz would, so a red one here means the same thing as a red seed there.
import { describe, expect, it } from 'vitest';
import { check, gen, readdAll, runCase, settle } from '../../../../tests/mesh/support/control/decide-sim';

const HISTORIES: Array<{ name: string; readd: boolean; cfg: any; events: any[] }> = [
  { name: "P3-reply-lost: the owner of a removed device's tail was spoken for with the lines it wrote AFTER taking the chat back (seed 2022741)", readd: true,
    cfg: {"n":2,"skews":[0,86400000],"copies":[null,"none","same"],"ranHere":[true,true,true]},
    events: [{"t":"rename","d":0,"seed":596270,"v":"n4"},{"t":"sync","d":0,"seed":784157,"a":0,"b":1,"frac":0.7,"lines":true},{"t":"part","d":0,"seed":124896,"groups":[0,1]},{"t":"takeover","d":1,"seed":135444,"why":"off"},{"t":"write","d":0,"seed":588872,"k":1,"fin":true},{"t":"heal","d":1,"seed":961622},{"t":"sync","d":0,"seed":894177,"a":1,"b":0,"frac":1,"lines":false},{"t":"takeover","d":0,"seed":825789,"why":"chip"},{"t":"remove","d":1,"seed":266357,"target":0},{"t":"write","d":0,"seed":393995,"k":3,"fin":true}] },
  { name: "P3-reply-lost: a re-paired taker set aside the old host's lines together with its own new reply (seed 2029937)", readd: true,
    cfg: {"n":3,"skews":[0,86400000,2592000000],"copies":[null,"longer","none"],"ranHere":[true,false,true]},
    events: [{"t":"write","d":1,"seed":139560,"k":2,"fin":false},{"t":"sync","d":0,"seed":281363,"a":2,"b":1,"frac":1,"lines":false},{"t":"format","d":1,"seed":845633,"v":1},{"t":"sync","d":2,"seed":273804,"a":1,"b":2,"frac":1,"lines":true},{"t":"delete","d":2,"seed":279277},{"t":"sync","d":2,"seed":695952,"a":2,"b":0,"frac":1,"lines":true},{"t":"part","d":1,"seed":985860,"groups":[0,0,1]},{"t":"sync","d":0,"seed":994523,"a":0,"b":1,"frac":1,"lines":true},{"t":"restore","d":1,"seed":623097},{"t":"restore","d":1,"seed":162700},{"t":"takeover","d":2,"seed":712083,"why":"chip"},{"t":"heal","d":1,"seed":949237},{"t":"sync","d":0,"seed":934858,"a":1,"b":2,"frac":0.7,"lines":false},{"t":"relate","d":2,"seed":962940},{"t":"mutual","d":2,"seed":42414,"target":1},{"t":"write","d":2,"seed":980523,"k":2,"fin":true}] },
  { name: "P7: a tail version whose release cites a device never effectively introduced (seed 114775)", readd: false,
    cfg: {"n":4,"skews":[0,86400000,2592000000,-86400000],"copies":[null,"longer","diff"],"ranHere":[true,true,true]},
    events: [{"t":"add","d":1,"seed":633214,"n":3},{"t":"remove","d":3,"seed":742580,"target":0},{"t":"write","d":0,"seed":478405,"k":1,"fin":true},{"t":"sync","d":0,"seed":157398,"a":2,"b":0,"frac":1,"lines":false},{"t":"release","d":0,"seed":807107}] },
  { name: "P7: a tail version that a later takeover naming its entry as parent absorbed once the removal's witness let that takeover stand (seed 2037739)", readd: true,
    cfg: {"n":2,"skews":[0,86400000],"copies":[null,"same","same"],"ranHere":[true,true,false]},
    events: [{"t":"write","d":1,"seed":963937,"k":1,"fin":true},{"t":"sync","d":0,"seed":893499,"a":1,"b":0,"frac":1,"lines":true},{"t":"sync","d":0,"seed":748386,"a":0,"b":1,"frac":0.7,"lines":true},{"t":"part","d":1,"seed":273086,"groups":[0,1]},{"t":"relate","d":1,"seed":205571},{"t":"takeover","d":1,"seed":42708,"why":"off"},{"t":"mutual","d":1,"seed":978695,"target":0},{"t":"write","d":1,"seed":27587,"k":1,"fin":false}] },
  { name: "P9: the author of the longer head can say so although the only other holder of that copy was removed (seed 121449)", readd: false,
    cfg: {"n":3,"skews":[0,86400000,2592000000],"copies":[null,"none","same"],"ranHere":[true,true,false]},
    events: [{"t":"sync","d":0,"seed":3975,"a":2,"b":1,"frac":0.3,"lines":false},{"t":"write","d":2,"seed":210669,"k":3,"fin":true},{"t":"sync","d":2,"seed":582940,"a":0,"b":1,"frac":0.3,"lines":true},{"t":"part","d":1,"seed":785031,"groups":[1,1,0]},{"t":"sync","d":2,"seed":197810,"a":0,"b":1,"frac":0.3,"lines":true},{"t":"takeover","d":1,"seed":97893,"why":"off"},{"t":"part","d":1,"seed":451164,"groups":[0,1,1]},{"t":"sync","d":2,"seed":431467,"a":1,"b":2,"frac":0.7,"lines":true},{"t":"write","d":1,"seed":576010,"k":1,"fin":true},{"t":"remove","d":0,"seed":678771,"target":1},{"t":"takeover","d":2,"seed":731422,"why":"chip"}] },
  { name: "P6: a restore that names a delete which later turned void still undoes the other delete it had seen (seed 1003139)", readd: false,
    cfg: {"n":3,"skews":[0,86400000,2592000000],"copies":[null,"none","none"],"ranHere":[true,true,false]},
    events: [{"t":"mutual","d":1,"seed":846254,"target":2},{"t":"sync","d":1,"seed":509630,"a":0,"b":2,"frac":0.3,"lines":true},{"t":"mutual","d":2,"seed":401689,"target":0},{"t":"delete","d":0,"seed":341428},{"t":"delete","d":2,"seed":863358},{"t":"sync","d":1,"seed":276629,"a":2,"b":1,"frac":0.7,"lines":true},{"t":"sync","d":0,"seed":323726,"a":2,"b":0,"frac":1,"lines":true},{"t":"takeover","d":1,"seed":7896,"why":"chip"},{"t":"restore","d":1,"seed":974750},{"t":"sync","d":2,"seed":923334,"a":1,"b":0,"frac":1,"lines":false},{"t":"mutual","d":0,"seed":455905,"target":1}] },
  { name: "P3-reply-lost: a self tail was never spoken for on behalf of a removed device because a parent tail of the same length had used the memo key (seed 2901430)", readd: true,
    cfg: {"n":3,"skews":[0,86400000,2592000000],"copies":[null,"longer","same"],"ranHere":[true,true,false]},
    events: [{"t":"write","d":2,"seed":416285,"k":2,"fin":false},{"t":"sync","d":0,"seed":650443,"a":0,"b":2,"frac":1,"lines":false},{"t":"mutual","d":0,"seed":322634,"target":2},{"t":"relate","d":2,"seed":399294},{"t":"takeover","d":2,"seed":883852,"why":"off"},{"t":"write","d":2,"seed":128380,"k":2,"fin":true}] },
];

describe('minimised histories from the full-size fuzz runs', () => {
  for (const h of HISTORIES) {
    it(h.name, () => {
      const { w } = runCase({ ...h.cfg }, h.events);
      if (h.readd) { readdAll(w); expect(settle(w)).toBeGreaterThanOrEqual(0); }
      expect(check(w).filter((f) => !f.prop.startsWith('P7') || f.prop === 'P7-id-vanished')).toEqual([]);
    });
  }
});

// (a chat that is deleted takes its version ids with it, as P7 says: here a second copy is folded back into a chat one device had deleted)
it('P7: an id of a deleted chat is not reported as vanished (seed 1001292)', () => {
  const { cfg, events } = gen(1001292, { wide: true });
  expect(check(runCase(cfg, events).w).map((f) => f.prop)).not.toContain('P7-id-vanished');
});

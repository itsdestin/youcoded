// On a same-wifi link a copy asks for about 32 pieces at once (the relay's allowance does not apply there); on the relay, 6. The window follows the path every turn:
// a link that goes mid-copy drops it back to 6 at once, one that appears widens it, and either way the file arrives whole (no piece lost, none counted twice).
import fs from 'fs';
import path from 'path';
import { randomBytes } from 'crypto';
import { describe, expect, it } from 'vitest';
import { jobRig, until, CHAT, A_HEX, B_HEX } from './fetch-rig';
import { KIND_FETCH_CHUNK, KIND_FETCH_GET } from '../../../src/main/mesh/files/fetch-wire';
import type { FetchFrame } from '../../../src/main/mesh/files/fetch';

const PIECE = 256 * 1024;
describe('the copy window follows the path', () => {
  for (const startDirect of [true, false]) {
    it(`${startDirect ? 'direct, then the link drops' : 'relay, then a link appears'}: the window changes at once and the file is whole`, async () => {
      const r = await jobRig({ clientOpts: { pieceWaitMs: 60_000, askWaitMs: 600_000 }, holderOpts: { idleMs: 3_600_000 } });   // WHY long: held pieces must not be asked for again while the test counts; and (full check at load 35: the copy never started, 'timed out waiting') the first questions to the holder and its idle timer run on wall clocks, which a starved machine overruns, so neither may end the job here
      const big = randomBytes(PIECE * 40); fs.writeFileSync(path.join(r.folderA, 'big.bin'), big); r.world.write('A', 'a.txt', 'x');
      r.direct.on = startDirect;
      const asked = new Set<number>(); const held: FetchFrame[] = []; let hold = true; let flipped = false; const outstandingAtNewAsk: number[] = []; const got = new Set<number>();
      r.drop.push((kind, from, _to, body) => {
        if (kind === KIND_FETCH_GET && from === B_HEX) { if (!asked.has(body.index)) { if (flipped) outstandingAtNewAsk.push(asked.size - got.size); asked.add(body.index); } return false; }
        // pieces are held back (and handed over later, once each) so the number asked at once can be read
        if (kind === KIND_FETCH_CHUNK && from === A_HEX && hold) { held.push({ header: { kind, from: Buffer.from(from, 'hex') }, body }); return true; }
        if (kind === KIND_FETCH_CHUNK) got.add(body.index);
        return false;
      });
      await r.fetcher.start(CHAT);
      await until(() => asked.size >= (startDirect ? 32 : 6));
      const before = asked.size;
      // settle: let any further (wrong) asks show up; the negative is that nothing beyond the window was asked
      await new Promise((res) => setTimeout(res, 200));
      expect(asked.size).toBe(before); expect(before).toBe(startDirect ? 32 : 6);
      r.direct.on = !startDirect; flipped = true;
      if (!startDirect) await until(() => asked.size >= 32);
      const mid = asked.size;
      // settle: the negative: on the relay again nothing new is asked while 32 are out, and a widened window stops at 32
      await new Promise((res) => setTimeout(res, 200));
      expect(asked.size).toBe(mid); expect(mid).toBe(32);
      hold = false; for (const f of held.splice(0)) { got.add((f.body as { index: number }).index); r.client.onFrame(f); }
      await r.fetcher.idle();
      expect(r.events.some((e) => e.type === 'failed')).toBe(false);
      expect(fs.readFileSync(path.join(r.registered[0].folder, 'big.bin')).equals(big)).toBe(true);
      // on the relay again, a new piece is asked only while fewer than 6 are still out
      if (startDirect) expect(Math.max(0, ...outstandingAtNewAsk)).toBeLessThanOrEqual(5);
    }, 120_000);
  }
});

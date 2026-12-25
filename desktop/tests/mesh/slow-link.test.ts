// File bytes never hold up a small live message: over a slow link, a large file keeps only about half a second queued ahead of a question.
// What is judged is the queue (bytes over the pretend speed), not the clock, so a busy computer cannot fail it. To measure instead:
// SLOW_LINK_BYTES, SLOW_LINK_RATE (0: unlimited) and SLOW_LINK_PRINT=1.
import fs from 'fs';
import { describe, expect, it } from 'vitest';
import { FetchClient, FetchHolder } from '../../src/main/mesh/files/fetch';
import { fetchBundle } from '../../src/main/mesh/side-files/transfer';
import { GROUP_FETCH } from '../../src/main/mesh/files/fetch-wire';
import { noise, slowPair } from './slow-link';
import { tmp } from './helpers';

const FILE_BYTES = Number(process.env.SLOW_LINK_BYTES || 1_500_000);
const RATE = Number(process.env.SLOW_LINK_RATE || 150 * 1024);

/** B downloads a file from A over the slow link while A asks B a small question every half second. */
async function run(rate: number, delayMs: number): Promise<{ waits: number[]; behind: number[]; ms: number; same: boolean; gave: string; copies: Array<Record<string, string | number>> }> {
  const { a, b } = await slowPair({ rate, delayMs });
  const file = noise(FILE_BYTES);
  const holder = new FetchHolder({ link: a.link, isMember: () => true, home: tmp('h-'), port: {} as never, side: { dir: tmp('out-'), pack: async (_body, out) => { fs.writeFileSync(out, file); return null; } } });
  const copies: Array<Record<string, string | number>> = [];
  const client = new FetchClient({ link: b.link, log: (e, f) => { if (e === 'fetch-copy') copies.push(f ?? {}); } });
  const answers = new Map<string, () => void>();
  a.on = (f) => { if (f.header.kind === 'note') answers.get((f.body as { text: string }).text)?.(); else void holder.onFrame(f); };
  b.on = (f) => { if (f.header.kind === 'note') b.link.sendLive({ group: GROUP_FETCH, kind: 'note', body: f.body as never, to: a.id.deviceId }); else client.onFrame(f); };
  const waits: number[] = []; const behind: number[] = []; let over = false;
  const asking = (async () => {
    for (let i = 0; !over; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (over) return;
      const at = performance.now();
      behind.push(a.behindMs());   // the file travels from A to B: this is the queue the question joins
      await new Promise<void>((resolve) => { answers.set(`q${i}`, resolve); a.link.sendLive({ group: GROUP_FETCH, kind: 'note', body: { text: `q${i}` }, to: b.id.deviceId }); });
      waits.push(performance.now() - at);
    }
  })();
  const started = performance.now();
  const into = tmp('in-');
  const got = await fetchBundle({ client, dir: into, from: a.hex, chat: 'native:c', floor: 0 });
  const ms = performance.now() - started;
  over = true; await asking;
  const same = got.ok && fs.readFileSync(got.file).equals(file);
  await a.link.stop(); await b.link.stop();
  return { waits, behind, ms, same, gave: got.ok ? '' : got.reason, copies };
}

describe('a slow link with a large file on it', () => {
  it('a question and its answer are not held up by the file', async () => {
    const r = await run(RATE, 20);
    if (process.env.SLOW_LINK_PRINT) process.stdout.write(`slow link: ${FILE_BYTES} bytes in ${(r.ms / 1000).toFixed(1)} s; a question waited at most ${Math.round(Math.max(...r.waits))} ms (${r.waits.length} asked)${r.gave ? `; the transfer gave up: ${r.gave}` : ''}\n`);
    expect(r.same).toBe(true);
    // the app's log says how much came and how long it took
    expect(r.copies).toHaveLength(1);
    expect(r.copies[0]).toMatchObject({ had: 0, again: 0, ok: 'yes' });
    expect(r.copies[0].bytes).toBeGreaterThanOrEqual(FILE_BYTES);
    if (RATE) expect(Math.max(0, ...r.behind)).toBeLessThan(1200);
  }, 400_000);
});

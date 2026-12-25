// A second press while a first project is copying over a slow link (two-computer run p23): the other device is on and sending, so nothing may call it off and the question
// waits its turn. The link here is what a slow one is: everything the holder sends arrives in the order sent, at a fixed rate, so an answer sits behind the file pieces before it.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BulkPace } from '../../src/main/mesh/bulk-pace';
import { FetchClient } from '../../src/main/mesh/files/fetch';
import { chunkBody, infoBody, KIND_FETCH_CHUNK, KIND_FETCH_GET, KIND_FETCH_INFO, KIND_FETCH_PROBE, parseGetBody, parseProbeBody } from '../../src/main/mesh/files/fetch-wire';
import { tmp } from './helpers';

const HOLDER = 'ab'.repeat(16);
const UNIT = 32 * 1024;

describe('a question asked while a copy is coming over a slow link', () => {
  it('waits behind the pieces and is answered: a device that is sending is not given up on', async () => {
    const file = randomBytes(UNIT * 24);
    let client!: FetchClient; let free = Date.now(); const timers: NodeJS.Timeout[] = [];
    // the holder's way to us: first in, first out, 200 KiB a second
    const arrive = (kind: string, body: unknown, bytes: number): void => {
      free = Math.max(free, Date.now()) + (bytes / (200 * 1024)) * 1000;
      timers.push(setTimeout(() => client.onFrame({ header: { kind, from: Buffer.from(HOLDER, 'hex') }, body }), free - Date.now()));
    };
    client = new FetchClient({
      askWaitMs: 100, askTries: 4, chunkBytes: UNIT,
      link: { sendLive: (a) => {
        if (a.kind === KIND_FETCH_GET) { const g = parseGetBody(a.body); arrive(KIND_FETCH_CHUNK, chunkBody({ id: g.id, index: g.index, bytes: file.subarray(g.index * g.size, (g.index + 1) * g.size) }), g.size); }
        if (a.kind === KIND_FETCH_PROBE) arrive(KIND_FETCH_INFO, infoBody({ id: parseProbeBody(a.body).id, ok: false, reason: 'no-project' }), 200);
        return true;
      } },
    });
    const dest = path.join(tmp('slow-'), 'copy');
    const copy = client.download(HOLDER, 'c'.repeat(24), { id: 'c'.repeat(24), ok: true, total: file.length, sha: createHash('sha256').update(file).digest() } as never, dest, () => {});
    await new Promise((r) => setTimeout(r, 200));
    const answer = await client.ask(HOLDER, 'claude-code:other');
    expect(answer).toEqual({ ok: false, reason: 'no-project' });
    expect(await copy).toEqual({ ok: true });
    expect(fs.statSync(dest).size).toBe(file.length);
    timers.forEach(clearTimeout);
  });

  it('a device that answers nothing and sends nothing is still given up on after the usual tries', async () => {
    const client = new FetchClient({ askWaitMs: 50, askTries: 3, link: { sendLive: () => true } });
    expect(await client.ask(HOLDER, 'claude-code:other')).toEqual({ ok: false, reason: 'no-answer' });
  });
});

describe('the pace after a quiet spell', () => {
  it('starts small again: a size measured on a fast link is not asked for in one go on a slow one', () => {
    let now = 1_000;
    const pace = new BulkPace(() => now);
    for (let i = 0; i < 40; i++) { const t = pace.take(pace.pieceBytes(), true)!; now += 5; t.arrived(); }
    const fast = pace.pieceBytes();
    expect(fast).toBeGreaterThan(31 * 1024);
    now += 60_000;                                   // nothing under way; the network may be another one
    pace.take(31 * 1024)!.done();
    expect(pace.pieceBytes()).toBe(31 * 1024);
  });
});

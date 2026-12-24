// The first copy's piece size: 768 KiB asked for, honoured up to a maximum, and a half-finished copy keeps its own size.
import fs from 'fs';
import path from 'path';
import os from 'os';
import { randomBytes } from 'crypto';
import { describe, expect, it } from 'vitest';
import { A_HEX, CHAT, jobRig, rig } from './fetch-rig';
import { FETCH_CHUNK_BYTES, FETCH_CHUNK_MAX, KIND_FETCH_CHUNK, KIND_FETCH_GET, getBody, parseGetBody } from '../../../src/main/mesh/files/fetch-wire';
import type { ResumeState } from '../../../src/main/mesh/files/fetch';

const SMALL = 256 * 1024;
const chunks = (r: { sent: Array<{ kind: string }> }): number => r.sent.filter((m) => m.kind === KIND_FETCH_CHUNK).length;
const fileOf = (r: { registered: Array<{ folder: string }> }): string => path.join(r.registered[0].folder, 'big.bin');

describe('piece size of a first copy', () => {
  it('asks for 768 KiB pieces: a quarter of the messages, same bytes', async () => {
    const r = await jobRig({ clientOpts: { chunkBytes: FETCH_CHUNK_BYTES } }); const big = randomBytes(3_000_000); fs.writeFileSync(path.join(r.folderA, 'big.bin'), big);
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(r.events.some((e) => e.type === 'failed')).toBe(false);
    expect(fs.readFileSync(fileOf(r)).equals(big)).toBe(true);
    expect(chunks(r)).toBeLessThanOrEqual(Math.ceil(3_100_000 / FETCH_CHUNK_BYTES) + 1);   // was about 12 at 256 KiB
  }, 60000);

  it('the holder never sends more than its maximum, and a request above it is refused at the door', () => {
    expect(FETCH_CHUNK_MAX).toBeLessThanOrEqual(768 * 1024);
    expect(() => parseGetBody(getBody({ id: 'a'.repeat(24), index: 0, size: FETCH_CHUNK_MAX + 1 }))).toThrow();
    expect(parseGetBody(getBody({ id: 'a'.repeat(24), index: 3, size: FETCH_CHUNK_MAX })).size).toBe(FETCH_CHUNK_MAX);
    expect(() => parseGetBody({ id: 'a'.repeat(24), index: 3 })).toThrow();   // the size is always said
  });

  it('a half-finished copy continues at the size it began with, across the change', async () => {
    const r = await rig({ clientOpts: { chunkBytes: FETCH_CHUNK_BYTES } }); const big = randomBytes(2_400_000); fs.writeFileSync(path.join(r.folderA, 'big.bin'), big);
    const begun = await r.client.begin(A_HEX, 'p1', CHAT); expect(begun.ok).toBe(true); if (!begun.ok) return;
    const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-chunk-')), 'part');
    fs.writeFileSync(dest, Buffer.alloc(0));
    let saved: { have: Set<number>; chunk: number } = { have: new Set(), chunk: SMALL };
    const mk = (have: Set<number>, chunk: number): ResumeState => ({ have, chunk, save: async (h, c) => { saved = { have: new Set(h), chunk: c }; } });
    // a copy that began at a smaller size and is cut (suspended) after some pieces
    const ctl = new AbortController();
    const first = await r.client.download(A_HEX, begun.id, begun.head, dest, (done) => { if (done >= 700_000) ctl.abort('suspend'); }, ctl.signal, mk(new Set(), SMALL));
    expect(first).toMatchObject({ ok: false }); expect(saved.chunk).toBe(SMALL); expect(saved.have.size).toBeGreaterThan(0);
    // the note names that size; today's default is bigger, and it must not be used for this file
    const asks: Array<number | undefined> = []; r.drop.push((kind, _f, _t, wire) => { if (kind === KIND_FETCH_GET) asks.push((wire as { size?: number }).size); return false; });
    const second = await r.client.download(A_HEX, begun.id, begun.head, dest, () => undefined, undefined, mk(saved.have, saved.chunk));
    expect(second).toEqual({ ok: true });                                           // the whole file's SHA-256 matched
    expect(fs.statSync(dest).size).toBe(begun.head.total);
    expect(asks.length).toBeGreaterThan(0); expect(asks.every((s) => s === SMALL)).toBe(true);
    expect(saved.chunk).toBe(SMALL);
  }, 90000);
});

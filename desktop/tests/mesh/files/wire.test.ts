import { describe, expect, it } from 'vitest';
import { decode, encode } from '../../../src/main/mesh/crypto/cbor';
import { BUNDLE_UNIT, chunkBody, parseChunkBody, parseTipBody, tipBody } from '../../../src/main/mesh/files/wire';

const tip = 'a'.repeat(40);
const chunk = (o: Record<string, unknown> = {}) => ({ project: 'p1', bundle: Buffer.alloc(16, 1), at: 0, total: 10, sha: Buffer.alloc(32, 2), newTip: tip, baseTip: null, bytes: Buffer.alloc(10, 3), ...o });
const rt = (v: unknown) => decode(encode(v as never));

describe('wire bodies are strict', () => {
  it('a tip round-trips', () => { expect(parseTipBody(rt(tipBody({ project: 'p1', tip, count: 3, ack: true })))).toEqual({ project: 'p1', tip, count: 3, ack: true }); });
  it('a tip with an id that is not 40 hex characters is malformed', () => { expect(() => parseTipBody(rt({ project: 'p1', tip: 'zz', count: 1, ack: false }))).toThrow(); });
  it('a tip with a newer field is read without it', () => { expect(parseTipBody(rt({ project: 'p1', tip, count: 1, ack: false, x: 1 }))).not.toHaveProperty('x'); });
  it('a project id with a path in it is malformed', () => { expect(() => parseTipBody(rt({ project: '../x', tip, count: 1, ack: false }))).toThrow(); });
  it('a chunk round-trips', () => { expect(parseChunkBody(rt(chunkBody(chunk() as never))).total).toBe(10); });
  it('the sizes must agree with each other (a hostile count cannot reserve more than it sends)', () => {
    expect(() => parseChunkBody(rt(chunk({ total: 9 })))).toThrow(); // runs past the end
    expect(() => parseChunkBody(rt(chunk({ at: 5, total: 20 })))).toThrow(); // not on a unit
  });
  it('a bundle over the limit is malformed before anything is allocated', () => { expect(() => parseChunkBody(rt(chunk({ total: 2 * BUNDLE_UNIT })), BUNDLE_UNIT)).toThrow(); });
  it('a middle part must be whole units', () => { expect(() => parseChunkBody(rt(chunk({ total: BUNDLE_UNIT + 5 })))).toThrow(); });
  it('a part over the frame budget is malformed', () => { expect(() => parseChunkBody(rt(chunk({ bytes: Buffer.alloc(25 * BUNDLE_UNIT), total: 25 * BUNDLE_UNIT })))).toThrow(); });
  it('an empty part is malformed', () => { expect(() => parseChunkBody(rt(chunk({ bytes: Buffer.alloc(0), total: 0 })))).toThrow(); });
});

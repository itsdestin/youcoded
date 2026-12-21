// The shared picture-preview loader for file cards (components/thumbnails/image-thumbs.ts).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createThumbLoader, MAX_CONCURRENT, CACHE_LIMIT } from '../src/renderer/components/thumbnails/image-thumbs';

let made = 0;
const revoked: string[] = [];
beforeEach(() => {
  made = 0; revoked.length = 0;
  (URL as any).createObjectURL = vi.fn(() => `blob:t${++made}`);
  (URL as any).revokeObjectURL = vi.fn((u: string) => revoked.push(u));
});
afterEach(() => vi.restoreAllMocks());

/** A worker double that answers every request after `release()`, recording what it was sent. */
function fakeWorker() {
  const sent: any[] = [];
  let port: any;
  const spawn = vi.fn(() => {
    port = { onmessage: null, onerror: null, terminate: vi.fn(), postMessage: (req: any) => sent.push(req) };
    return port;
  });
  const answerAll = () => { for (const req of sent.splice(0)) port.onmessage({ data: { id: req.id, ok: true, blob: new Blob(['x']) } }); };
  return { spawn, sent, answerAll };
}
const settle = () => new Promise((r) => setTimeout(r, 0)); // settle: let queued promise callbacks run

describe('image preview loader', () => {
  it('asks for raw bytes and sends them to the worker to shrink, never decoding on the page', async () => {
    const w = fakeWorker();
    const readBinary = vi.fn(async () => ({ ok: true, bytes: new Uint8Array([1, 2, 3]) }));
    const l = createThumbLoader({ readBinary, spawn: w.spawn });
    const p = l.load('/p/a.png', 'png', 'image/png', 1);
    await vi.waitFor(() => expect(w.sent).toHaveLength(1));
    expect(readBinary).toHaveBeenCalledWith('/p/a.png', { raw: true });
    expect(w.sent[0]).toMatchObject({ mime: 'image/png', passthrough: false });
    expect(w.sent[0].bytes).toBeInstanceOf(ArrayBuffer);
    w.answerAll();
    expect(await p).toBe('blob:t1');
  });

  it('hands a phone\'s base64 answer to the worker as text', async () => {
    const w = fakeWorker();
    const l = createThumbLoader({ readBinary: async () => ({ ok: true, base64: 'AQID' }), spawn: w.spawn });
    void l.load('/p/a.png', 'png', 'image/png');
    await vi.waitFor(() => expect(w.sent).toHaveLength(1));
    expect(w.sent[0].base64).toBe('AQID');
    expect(w.sent[0].bytes).toBeUndefined();
  });

  it('passes svg and gif through unshrunk (svg cannot decode in a worker; gif keeps its motion)', async () => {
    const w = fakeWorker();
    const l = createThumbLoader({ readBinary: async () => ({ ok: true, bytes: new Uint8Array([1]) }), spawn: w.spawn });
    void l.load('/p/a.svg', 'svg', 'image/svg+xml'); void l.load('/p/b.gif', 'gif', 'image/gif');
    await vi.waitFor(() => expect(w.sent).toHaveLength(2));
    expect(w.sent.every((r) => r.passthrough)).toBe(true);
  });

  it(`reads at most ${MAX_CONCURRENT} pictures at once, the rest wait their turn`, async () => {
    const w = fakeWorker();
    const readBinary = vi.fn(async () => ({ ok: true, bytes: new Uint8Array([1]) }));
    const l = createThumbLoader({ readBinary, spawn: w.spawn });
    const all = Array.from({ length: 20 }, (_, i) => l.load(`/p/${i}.png`, 'png', 'image/png'));
    await vi.waitFor(() => expect(w.sent).toHaveLength(MAX_CONCURRENT));
    await settle();
    expect(readBinary).toHaveBeenCalledTimes(MAX_CONCURRENT);
    for (let i = 0; i < 20 && w.sent.length; i++) { w.answerAll(); await settle(); await settle(); }
    await Promise.all(all);
    expect(readBinary).toHaveBeenCalledTimes(20);
  });

  it('keeps a finished preview: the same file and version is not read again', async () => {
    const w = fakeWorker();
    const readBinary = vi.fn(async () => ({ ok: true, bytes: new Uint8Array([1]) }));
    const l = createThumbLoader({ readBinary, spawn: w.spawn });
    const p1 = l.load('/p/a.png', 'png', 'image/png', 5);
    await vi.waitFor(() => expect(w.sent).toHaveLength(1)); w.answerAll();
    const u1 = await p1;
    expect(await l.load('/p/a.png', 'png', 'image/png', 5)).toBe(u1);
    expect(readBinary).toHaveBeenCalledTimes(1);
    // A changed file (new last-modified) gets a fresh preview.
    const p2 = l.load('/p/a.png', 'png', 'image/png', 6);
    await vi.waitFor(() => expect(w.sent).toHaveLength(1)); w.answerAll();
    expect(await p2).not.toBe(u1);
    expect(readBinary).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failure, so the next look tries again', async () => {
    const readBinary = vi.fn(async () => ({ ok: false }));
    const l = createThumbLoader({ readBinary, spawn: fakeWorker().spawn });
    expect(await l.load('/p/a.png', 'png', 'image/png')).toBeNull();
    await settle();
    expect(await l.load('/p/a.png', 'png', 'image/png')).toBeNull();
    expect(readBinary).toHaveBeenCalledTimes(2);
  });

  it('a worker failure shows the letter glyph (null), never throws', async () => {
    const w = fakeWorker();
    const l = createThumbLoader({ readBinary: async () => ({ ok: true, bytes: new Uint8Array([1]) }), spawn: w.spawn });
    const p = l.load('/p/a.png', 'png', 'image/png');
    await vi.waitFor(() => expect(w.sent).toHaveLength(1));
    (w.spawn.mock.results[0].value as any).onerror({ preventDefault() {} });
    expect(await p).toBeNull();
  });

  it('builds the picture without a worker when none can start (no shrink, still shown)', async () => {
    const l = createThumbLoader({ readBinary: async () => ({ ok: true, base64: 'AQID' }), spawn: null });
    expect(await l.load('/p/a.png', 'png', 'image/png')).toBe('blob:t1');
  });

  it(`lets go of the oldest previews past ${CACHE_LIMIT}, revoking their URLs`, async () => {
    const l = createThumbLoader({ readBinary: async () => ({ ok: true, bytes: new Uint8Array([1]) }), spawn: null });
    for (let i = 0; i < CACHE_LIMIT + 2; i++) await l.load(`/p/${i}.png`, 'png', 'image/png');
    expect(l.stats().cached).toBe(CACHE_LIMIT);
    expect(revoked).toEqual(['blob:t1', 'blob:t2']);
  });
});

// The shared picture-preview loader for file cards (components/thumbnails/image-thumbs.ts).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createThumbLoader, MAX_CONCURRENT, CACHE_LIMIT } from '../src/renderer/components/thumbnails/image-thumbs';
import { isAnimated, previewScale } from '../src/renderer/components/thumbnails/thumb-shape';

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

  it('a worker failure still shows the picture, built on the page as before', async () => {
    const w = fakeWorker();
    const l = createThumbLoader({ readBinary: async () => ({ ok: true, bytes: new Uint8Array([1]) }), spawn: w.spawn });
    const p = l.load('/p/a.png', 'png', 'image/png');
    await vi.waitFor(() => expect(w.sent).toHaveLength(1));
    (w.spawn.mock.results[0].value as any).onerror({ preventDefault() {} });
    expect(await p).toBe('blob:t1');
  });

  it('a card with no version reads the file each time, reusing the preview while the file is unchanged', async () => {
    let stamp = { mtimeMs: 100, size: 10 };
    const readBinary = vi.fn(async () => ({ ok: true, bytes: new Uint8Array([1]), ...stamp }));
    const l = createThumbLoader({ readBinary, spawn: null });
    const u1 = await l.load('/p/out.png', 'png', 'image/png');
    expect(await l.load('/p/out.png', 'png', 'image/png')).toBe(u1); // unchanged: same preview, not shrunk again
    expect(readBinary).toHaveBeenCalledTimes(2);
    stamp = { mtimeMs: 200, size: 10 }; // a tool overwrote the file at the same name
    expect(await l.load('/p/out.png', 'png', 'image/png')).not.toBe(u1);
  });

  it('skips the read when every card waiting for a picture has gone (pane closed mid-queue)', async () => {
    const w = fakeWorker();
    const readBinary = vi.fn(async () => ({ ok: true, bytes: new Uint8Array([1]) }));
    const l = createThumbLoader({ readBinary, spawn: w.spawn });
    const gone = new AbortController();
    const busy = Array.from({ length: MAX_CONCURRENT }, (_, i) => l.load(`/p/busy${i}.png`, 'png', 'image/png', 1));
    const queued = l.load('/p/late.png', 'png', 'image/png', 1, gone.signal);
    await vi.waitFor(() => expect(w.sent).toHaveLength(MAX_CONCURRENT));
    gone.abort();
    w.answerAll();
    await Promise.all(busy);
    expect(await queued).toBeNull();
    expect(readBinary).not.toHaveBeenCalledWith('/p/late.png', expect.anything());
  });

  it(`lets go of the oldest previews past ${CACHE_LIMIT}, revoking their URLs`, async () => {
    const l = createThumbLoader({ readBinary: async () => ({ ok: true, bytes: new Uint8Array([1]) }), spawn: null });
    for (let i = 0; i < CACHE_LIMIT + 2; i++) await l.load(`/p/${i}.png`, 'png', 'image/png', 1);
    expect(l.stats().cached).toBe(CACHE_LIMIT);
    expect(revoked).toEqual(['blob:t1', 'blob:t2']);
  });
});

describe('preview shape', () => {
  it('keeps the shorter edge sharp for cards that crop to fill, never enlarges, caps very long strips', () => {
    expect(previewScale(4800, 7200)).toBeCloseTo(640 / 4800);  // shorter edge to 640
    expect(previewScale(300, 200)).toBe(1);                     // already small: untouched
    expect(previewScale(20000, 700)).toBeCloseTo(2048 / 20000); // long strip: longer edge capped
  });
  it('recognises animated WebP and PNG from their headers', () => {
    const webp = (flags: number) => { const b = new Uint8Array(30); b.set([...'RIFF'].map((c) => c.charCodeAt(0)), 0); b.set([...'WEBPVP8X'].map((c) => c.charCodeAt(0)), 8); b[20] = flags; return b; };
    expect(isAnimated(webp(0x02))).toBe(true);
    expect(isAnimated(webp(0x10))).toBe(false);
    const chunk = (type: string, len = 0) => { const c = new Uint8Array(12 + len); c[3] = len; c.set([...type].map((x) => x.charCodeAt(0)), 4); return c; };
    const png = (...chunks: Uint8Array[]) => { const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); const out = new Uint8Array(sig.length + chunks.reduce((a, c) => a + c.length, 0)); out.set(sig); let p = sig.length; for (const c of chunks) { out.set(c, p); p += c.length; } return out; };
    expect(isAnimated(png(chunk('IHDR', 13), chunk('acTL', 8), chunk('IDAT', 4)))).toBe(true);
    expect(isAnimated(png(chunk('IHDR', 13), chunk('IDAT', 4), chunk('acTL', 8)))).toBe(false);
  });
});

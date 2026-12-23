// Compressed copies of the phone page's files. A request gets a quick compression at once; files under assets/ are
// content-hashed, so a cached copy never goes stale. A tighter brotli-11 copy (~12% smaller, but seconds of CPU) is made
// off the main thread, one file at a time, never while a phone waits.

import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

/** Keyed by request URLs, so it must be bounded. */
const MAX_ENTRIES = 64;
/** Only content-hashed files get the tight copy. */
const HASHED = /(^|\/)assets\//;

export class CompressedAssets {
  private copies = new Map<string, { body: Buffer; best: boolean }>();
  private queued = new Set<string>();
  private chain: Promise<void> = Promise.resolve();

  /** Compressed bytes now; also schedules a hashed file's tight copy. */
  get(urlPath: string, encoding: 'br' | 'gzip', data: Buffer): Buffer {
    const key = `${encoding}:${urlPath}`;
    const cached = this.copies.get(key);
    if (cached) return cached.body;
    // Quality 5 here: on a 2 MB chunk q5 takes ~40 ms, q11 ~5 s.
    const body = encoding === 'br'
      ? zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
      : zlib.gzipSync(data);
    this.put(key, { body, best: false });
    if (encoding === 'br' && HASHED.test(urlPath)) this.tighten(key, data);
    return body;
  }

  /** Queues tight copies of the files index.html names; resolves once queued (see idle()). */
  async warm(staticDir: string): Promise<void> {
    try {
      const html = await fs.promises.readFile(path.join(staticDir, 'index.html'), 'utf8');
      const files = [...new Set([...html.matchAll(/(?:src|href)="\.?\/?(assets\/[^"]+)"/g)].map((m) => m[1]))];
      for (const file of files) this.tighten(`br:/${file}`, await fs.promises.readFile(path.join(staticDir, file)));
    } catch { /* no build, or a file gone: phones still get the quick copies */ }
  }

  /** For tests. */
  idle(): Promise<void> {
    return this.chain;
  }

  private tighten(key: string, data: Buffer): void {
    if (this.copies.get(key)?.best || this.queued.has(key)) return;
    this.queued.add(key);
    this.chain = this.chain.then(() => new Promise<void>((resolve) => {
      zlib.brotliCompress(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length } }, (err, body) => {
        this.queued.delete(key);
        if (!err) this.put(key, { body, best: true });
        resolve();
      });
    }));
  }

  private put(key: string, copy: { body: Buffer; best: boolean }): void {
    if (!this.copies.has(key) && this.copies.size >= MAX_ENTRIES) this.copies.clear();
    this.copies.set(key, copy);
  }
}

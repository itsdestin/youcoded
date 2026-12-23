import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fetchToFile, type DownloadFetch } from '../src/main/download-stream';
import { diskFullRig } from './helpers/disk-full-writer';
import { Writable } from 'stream';

let dir: string;
let dest: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-stream-')); dest = path.join(dir, 'f.partial'); });
afterEach(() => { vi.useRealTimers(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });

const errors = {
  http: (s: number) => `HTTP ${s}`,
  empty: () => 'EMPTY',
};
const BODY = Buffer.from('0123456789abcdef');

/** Serves BODY honouring Range; `ignoreRange` always sends the whole file as a 200. */
function serving(opts: { ignoreRange?: boolean; noLength?: boolean } = {}) {
  const calls: Array<Parameters<DownloadFetch>[1]> = [];
  const fetchImpl: DownloadFetch = async (_url, init) => {
    calls.push(init);
    const range = init?.headers?.Range;
    const start = !opts.ignoreRange && range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
    if (start >= BODY.length) return new Response(null, { status: 416 });
    const body = BODY.subarray(start);
    return new Response(new Blob([new Uint8Array(body)]).stream(), {
      status: start > 0 ? 206 : 200,
      headers: opts.noLength ? {} : { 'content-length': String(body.length) },
    });
  };
  return { fetchImpl, calls };
}

describe('fetchToFile', () => {
  it('writes a fresh file with no Range header and no signal key in the fetch init', async () => {
    const s = serving();
    const out = await fetchToFile({ fetchImpl: s.fetchImpl, url: 'u', dest, errors });
    expect(fs.readFileSync(dest)).toEqual(BODY);
    expect(out.bytes).toBe(BODY.length);
    expect(s.calls[0]).toEqual({ headers: undefined });
    expect('signal' in s.calls[0]!).toBe(false);
  });

  it('passes the signal through to fetch when given one', async () => {
    const s = serving(); const ac = new AbortController();
    await fetchToFile({ fetchImpl: s.fetchImpl, url: 'u', dest, errors, signal: ac.signal });
    expect(s.calls[0]!.signal).toBe(ac.signal);
  });

  it('resumes from the existing bytes: sends Range, appends, and reports the WHOLE file size', async () => {
    fs.writeFileSync(dest, BODY.subarray(0, 5));
    const s = serving(); const seen: Array<[number, number | null]> = [];
    const out = await fetchToFile({ fetchImpl: s.fetchImpl, url: 'u', dest, errors, onProgress: (r, t) => seen.push([r, t]) });
    expect(s.calls[0]!.headers).toEqual({ Range: 'bytes=5-' });
    expect(fs.readFileSync(dest)).toEqual(BODY);
    expect(out.bytes).toBe(BODY.length);
    // total = Content-Length of the rest + the part already on disk
    expect(seen[seen.length - 1]).toEqual([BODY.length, BODY.length]);
  });

  it('restarts from zero when the server ignores Range and answers 200', async () => {
    fs.writeFileSync(dest, 'stale-stale');
    const s = serving({ ignoreRange: true });
    const out = await fetchToFile({ fetchImpl: s.fetchImpl, url: 'u', dest, errors });
    expect(fs.readFileSync(dest)).toEqual(BODY);
    expect(out.bytes).toBe(BODY.length);
  });

  it('a 416 (partial already whole or longer) deletes it and downloads once from zero', async () => {
    fs.writeFileSync(dest, Buffer.concat([BODY, Buffer.from('extra')]));
    const s = serving();
    await fetchToFile({ fetchImpl: s.fetchImpl, url: 'u', dest, errors });
    expect(fs.readFileSync(dest)).toEqual(BODY);
    expect(s.calls.map((c) => c?.headers?.Range)).toEqual([`bytes=${BODY.length + 5}-`, undefined]);
  });

  // WHY: all three old copies recursed on 416 forever against a server that sends it
  // even with no Range header; now it stops after one retry and says so.
  it('a server that answers 416 even without Range fails with the HTTP sentence after one retry', async () => {
    fs.writeFileSync(dest, 'abc');
    const fetchImpl = vi.fn<DownloadFetch>(async () => new Response(null, { status: 416 }));
    await expect(fetchToFile({ fetchImpl, url: 'u', dest, errors })).rejects.toThrow('HTTP 416');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('uses the caller\'s sentences for an HTTP error and an empty body', async () => {
    await expect(fetchToFile({ fetchImpl: async () => new Response(null, { status: 503 }), url: 'u', dest, errors })).rejects.toThrow('HTTP 503');
    await expect(fetchToFile({ fetchImpl: async () => new Response(null, { status: 200 }), url: 'u', dest, errors })).rejects.toThrow('EMPTY');
  });

  it('total is null when the server sends no Content-Length', async () => {
    const seen: Array<number | null> = [];
    await fetchToFile({ fetchImpl: serving({ noLength: true }).fetchImpl, url: 'u', dest, errors, onProgress: (_r, t) => seen.push(t) });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((t) => t === null)).toBe(true);
  });

  // WHY: voice wraps only the call to fetch; models and engine show raw errors everywhere.
  it('wraps a rejected fetch with errors.network, but leaves a mid-stream read error and an abort raw', async () => {
    const withNet = { ...errors, network: (e: unknown) => `NET: ${(e as Error).message}` };
    await expect(fetchToFile({ fetchImpl: async () => { throw new Error('refused'); }, url: 'u', dest, errors: withNet })).rejects.toThrow('NET: refused');
    await expect(fetchToFile({ fetchImpl: async () => { throw new Error('refused'); }, url: 'u', dest, errors })).rejects.toThrow('refused');
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    await expect(fetchToFile({ fetchImpl: async () => { throw abortErr; }, url: 'u', dest, errors: withNet })).rejects.toBe(abortErr);
    const midStream: DownloadFetch = async () => new Response(new ReadableStream({
      pull(c) { c.error(new Error('connection reset')); },
    }), { status: 200 });
    await expect(fetchToFile({ fetchImpl: midStream, url: 'u', dest, errors: withNet })).rejects.toThrow('connection reset');
  });

  it('throttles progress to one call per 250 ms but always ends with the final size', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const fetchImpl: DownloadFetch = async () => new Response(new ReadableStream<Uint8Array>({
      pull(c) {
        // All four 4-byte chunks land inside ONE 250 ms window.
        if (!(c as any).n) (c as any).n = 0;
        if ((c as any).n++ >= 4) { c.close(); return; }
        c.enqueue(new Uint8Array(4));
      },
    }), { status: 200, headers: { 'content-length': '16' } });
    const seen: number[] = [];
    await fetchToFile({ fetchImpl, url: 'u', dest, errors, onProgress: (r) => seen.push(r) });
    expect(seen).toEqual([4, 16]); // first chunk (lastEmit was 0) and the final call, nothing between
  });

  // WHY: a cancel keeps what was written so the next start resumes where it stopped.
  it('abort mid-read throws AbortError, keeps the bytes written, and a later call resumes from them', async () => {
    const ac = new AbortController();
    const fetchImpl: DownloadFetch = async () => new Response(new ReadableStream<Uint8Array>({
      pull(c) { c.enqueue(BODY.subarray(0, 6)); },
    }), { status: 200 });
    // The first progress call comes right after the first chunk is on disk: cancel there.
    await expect(fetchToFile({ fetchImpl, url: 'u', dest, errors, signal: ac.signal, onProgress: () => ac.abort() }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(fs.statSync(dest).size).toBe(6);
    const s = serving();
    await fetchToFile({ fetchImpl: s.fetchImpl, url: 'u', dest, errors });
    expect(s.calls[0]!.headers).toEqual({ Range: 'bytes=6-' });
    expect(fs.readFileSync(dest)).toEqual(BODY);
  });

  // The stream-error guard: removing `ws.on('error', …)` makes both cases red
  // (unhandled ENOSPC). Each downloader's own test pins that its wiring reaches here.
  it.each(['mid-stream', 'on-finish'] as const)('a disk-full stream error (%s) rejects with a plain sentence', async (mode) => {
    const rig = diskFullRig(mode);
    await expect(fetchToFile({ fetchImpl: async () => rig.response(), url: 'u', dest, errors, openWrite: rig.openWrite }))
      .rejects.toThrow('Not enough free space to finish the download.');
  });
});

// A drive pulled mid-download ended the row with "EIO: i/o error, write".
describe('a write that fails', () => {
  const broken = (code: string) => () => new Writable({ write: (_c, _e, done) => done(Object.assign(new Error(`${code}: i/o error, write`), { code })) });

  it.each(['EIO', 'EROFS', 'EACCES'])('%s names the folder and says the part is kept', async (code) => {
    await expect(fetchToFile({ fetchImpl: serving().fetchImpl, url: 'u', dest, errors, openWrite: broken(code) }))
      .rejects.toThrow(`Couldn't write to ${dir}. The part already downloaded is kept.`);
  });

  it('says the folder is gone only when it is', async () => {
    const far = path.join(dir, 'drive', 'f.partial');
    await expect(fetchToFile({ fetchImpl: serving().fetchImpl, url: 'u', dest: far, errors, openWrite: broken('ENOENT') }))
      .rejects.toThrow(`${path.join(dir, 'drive')} isn't there any more, so the download stopped.`);
  });
});

// WHY: a multi-gigabyte download must ride out a brief drop by itself and carry on from the bytes it has.
describe('fetchToFile with retry', () => {
  const retry = { delaysMs: [1, 1], gaveUp: (why: 'connection' | number) => `GAVE UP ${why}` };

  /** Each request sends the next `chunk` bytes from the asked-for offset, then drops the line. */
  function dropping(chunk: number) {
    const ranges: Array<string | undefined> = [];
    const fetchImpl: DownloadFetch = async (_u, init) => {
      ranges.push(init?.headers?.Range);
      const start = init?.headers?.Range ? Number(/bytes=(\d+)-/.exec(init.headers.Range)![1]) : 0;
      let sent = false;
      return new Response(new ReadableStream<Uint8Array>({
        pull(c) {
          if (!sent && chunk > 0) { sent = true; c.enqueue(new Uint8Array(BODY.subarray(start, start + chunk))); return; }
          if (start + chunk >= BODY.length) c.close(); else c.error(new TypeError('terminated'));
        },
      }), { status: start > 0 ? 206 : 200 });
    };
    return { fetchImpl, ranges };
  }

  it('resumes by Range after each drop, and counts tries only since the last new byte', async () => {
    const d = dropping(4);
    await fetchToFile({ fetchImpl: d.fetchImpl, url: 'u', dest, errors, retry });
    expect(fs.readFileSync(dest)).toEqual(BODY);
    // three drops with only two tries allowed: each brought bytes, so the count restarted
    expect(d.ranges).toEqual([undefined, 'bytes=4-', 'bytes=8-', 'bytes=12-']);
  });

  it('gives up with the caller\'s sentence when nothing new arrives', async () => {
    const d = dropping(0);
    await expect(fetchToFile({ fetchImpl: d.fetchImpl, url: 'u', dest, errors, retry })).rejects.toThrow('GAVE UP connection');
    expect(d.ranges.length).toBe(3);
  });

  it('retries a refused connection, 429 and 5xx', async () => {
    const good = serving();
    const answers: Array<() => Response> = [
      () => { throw new TypeError('fetch failed'); },
      () => new Response(null, { status: 503 }),
    ];
    const fetchImpl: DownloadFetch = async (u, init) => (answers.shift() ?? null)?.() ?? good.fetchImpl(u, init);
    await fetchToFile({ fetchImpl, url: 'u', dest, errors, retry });
    expect(fs.readFileSync(dest)).toEqual(BODY);
    const busy = vi.fn<DownloadFetch>(async () => new Response(null, { status: 429 }));
    await expect(fetchToFile({ fetchImpl: busy, url: 'u', dest: dest + '2', errors, retry })).rejects.toThrow('GAVE UP 429');
    expect(busy).toHaveBeenCalledTimes(3);
  });

  it('never retries a 4xx, a full disk or a pause', async () => {
    const gone = vi.fn<DownloadFetch>(async () => new Response(null, { status: 404 }));
    await expect(fetchToFile({ fetchImpl: gone, url: 'u', dest, errors, retry })).rejects.toThrow('HTTP 404');
    expect(gone).toHaveBeenCalledTimes(1);

    const rig = diskFullRig('mid-stream');
    const full = vi.fn<DownloadFetch>(async () => rig.response());
    await expect(fetchToFile({ fetchImpl: full, url: 'u', dest: dest + '2', errors, retry, openWrite: rig.openWrite })).rejects.toThrow();
    expect(full).toHaveBeenCalledTimes(1);

    // Pause pressed while waiting for the next try.
    const ac = new AbortController();
    const down = vi.fn<DownloadFetch>(async () => { setTimeout(() => ac.abort(), 1); throw new TypeError('fetch failed'); });
    await expect(fetchToFile({ fetchImpl: down, url: 'u', dest: dest + '3', errors, signal: ac.signal, retry: { ...retry, delaysMs: [60_000] } }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(down).toHaveBeenCalledTimes(1);
  });

  it('a pause that lands while the part-file is being measured is not slept through', async () => {
    const ac = new AbortController();
    // nextTick: after the failure is handled, before the file measurement that follows it comes back.
    const down = vi.fn<DownloadFetch>(async () => { process.nextTick(() => ac.abort()); throw new TypeError('fetch failed'); });
    await expect(fetchToFile({ fetchImpl: down, url: 'u', dest, errors, signal: ac.signal, retry: { ...retry, delaysMs: [60_000] } }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(down).toHaveBeenCalledTimes(1);
  });

  it('a request that never answers is given up after the stall limit, and tried again', async () => {
    const good = serving();
    let n = 0;
    const fetchImpl: DownloadFetch = (u, init) => (++n === 1 ? new Promise<Response>(() => {}) : good.fetchImpl(u, init));
    await fetchToFile({ fetchImpl, url: 'u', dest, errors, retry, stall: { ms: 20, message: 'QUIET' } });
    expect(fs.readFileSync(dest)).toEqual(BODY);
  });
});

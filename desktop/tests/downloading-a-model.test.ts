// A person downloads a local model: split files, resume, cancel, integrity, and the vision
// projector that rides along. Real ModelDownloader over a temp folder; only `fetch` is faked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { ModelDownloader } from '../src/main/models/model-downloader';
import type { DownloadProgress, QuantOption } from '../src/shared/model-manager-types';
import { diskFullRig } from './helpers/disk-full-writer';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const PART1 = Buffer.from('part-one-bytes');
const PART2 = Buffer.from('part-two-bytes!!');
const MMPROJ = Buffer.from('mmproj-bytes-here!');
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const F1 = 'sub/M-UD-Q4_K_XL-00001-of-00002.gguf';
const F2 = 'sub/M-UD-Q4_K_XL-00002-of-00002.gguf';
const FLAT1 = path.basename(F1);
const MANIFEST = `${FLAT1}.download.json`;
const bodies = { [FLAT1]: PART1, [path.basename(F2)]: PART2 };
const visionBodies = { 'V-Q4_K_M.gguf': PART1, 'mmproj-F16.gguf': MMPROJ };
const folder = () => path.join(dir, 'V-Q4_K_M');
const manifestOf = (p = MANIFEST) => JSON.parse(fs.readFileSync(path.join(dir, p), 'utf8'));

/** Serves resolve URLs by trailing filename, honouring Range. */
function serving(files: Record<string, Buffer>): typeof fetch {
  return (async (url: any, init?: any) => {
    const buf = files[decodeURIComponent(String(url).split('/').pop()!)];
    if (!buf) return new Response(null, { status: 404 });
    const range = init?.headers?.Range as string | undefined;
    const start = range ? Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0) : 0;
    const body = buf.subarray(start);
    return new Response(new Blob([new Uint8Array(body)]).stream(), {
      status: start > 0 ? 206 : 200, headers: { 'content-length': String(body.length) },
    });
  }) as typeof fetch;
}
// 404, not 5xx: a 5xx is retried.
const dead = (async () => new Response(null, { status: 404 })) as typeof fetch;
// Drips bytes until aborted. It MUST honour init.signal: real fetch rejects on abort, and a fake
// that never does would hang the test instead of proving cancellation.
const dripUntilAbort = (async (_u: any, init?: any) => {
  const signal: AbortSignal = init.signal;
  return new Response(new ReadableStream({
    pull(c) {
      if (signal.aborted) { c.error(new DOMException('Aborted', 'AbortError')); return; }
      c.enqueue(new Uint8Array(4));
      return new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 20);
        signal.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
      });
    },
  }), { status: 200, headers: { 'content-length': '99999' } });
}) as typeof fetch;

function quant(withSha = true): QuantOption {
  return {
    quant: 'UD-Q4_K_XL', description: 'x', files: [F1, F2],
    totalSizeBytes: PART1.length + PART2.length,
    sha256ByFile: { [F1]: withSha ? sha(PART1) : null, [F2]: withSha ? sha(PART2) : null },
  };
}
function visionQuant(over: Partial<QuantOption> = {}): QuantOption {
  return {
    quant: 'Q4_K_M', description: 'x', files: ['V-Q4_K_M.gguf'], totalSizeBytes: PART1.length,
    sha256ByFile: { 'V-Q4_K_M.gguf': sha(PART1) }, visionBytes: MMPROJ.length,
    visionFile: { path: 'mmproj-F16.gguf', size: MMPROJ.length, sha256: sha(MMPROJ) }, ...over,
  };
}
const textOnly = () => visionQuant({ visionBytes: undefined, visionFile: undefined });

/** Start a download and collect its events; `finish` waits for it (errors become the return value). */
async function go(fetchImpl: typeof fetch, repo: string, q: QuantOption) {
  const dl = new ModelDownloader(dir, fetchImpl);
  const events: DownloadProgress[] = [];
  const id = await dl.start(repo, q, (p) => events.push(p));
  const finish = () => dl.wait(id).then(() => null, (e: Error) => e);
  return { dl, id, events, finish, last: () => events[events.length - 1] };
}

describe('downloading a split model', () => {
  it('saves every part flat under its own name, checks the checksums, and writes a finished record up front', async () => {
    const seenManifest: boolean[] = [];
    const watching = (async (url: any, init?: any) => {
      seenManifest.push(fs.existsSync(path.join(dir, MANIFEST)));   // the record must exist before ANY byte is fetched
      return serving(bodies)(url, init);
    }) as typeof fetch;
    const r = await go(watching, 'unsloth/M-GGUF', quant());
    expect(await r.finish()).toBeNull();

    expect(fs.readFileSync(path.join(dir, FLAT1))).toEqual(PART1);
    expect(fs.readFileSync(path.join(dir, path.basename(F2)))).toEqual(PART2);
    expect(seenManifest).toEqual([true, true]);
    expect(r.last()).toMatchObject({ state: 'done', receivedBytes: PART1.length + PART2.length });
    expect(r.events.some((e) => e.state === 'verifying')).toBe(true);
    // Finished downloads keep their record (repo, projector) and are marked with completedAt.
    expect(manifestOf()).toMatchObject({ repo: 'unsloth/M-GGUF', quant: 'UD-Q4_K_XL', files: [F1, F2] });
    expect(typeof manifestOf().completedAt).toBe('number');
    expect(fs.readdirSync(dir).filter((f) => /\.(partial|tmp)$/.test(f))).toEqual([]);
  });

  it('continues a half-fetched part where it stopped, and refuses a second copy of the same download', async () => {
    fs.writeFileSync(path.join(dir, `${FLAT1}.partial`), PART1.subarray(0, 5));
    const fetchImpl = vi.fn(serving(bodies));
    const r = await go(fetchImpl as any, 'unsloth/M-GGUF', quant());
    await expect(r.dl.start('unsloth/M-GGUF', quant(), () => {})).rejects.toThrow(/already/i);
    expect(await r.finish()).toBeNull();
    expect(fs.readFileSync(path.join(dir, FLAT1))).toEqual(PART1);
    const first = fetchImpl.mock.calls.find((c) => String(c[0]).includes('00001'))!;
    expect((first[1] as any).headers.Range).toBe('bytes=5-');
  });

  it('keeps a complete half-file when the server answers "range not satisfiable", instead of starting over', async () => {
    const q: QuantOption = {
      quant: 'Q4', description: 'x', files: ['S-Q4.gguf'], totalSizeBytes: PART1.length,
      sha256ByFile: { 'S-Q4.gguf': sha(PART1) },
    };
    fs.writeFileSync(path.join(dir, 'S-Q4.gguf.partial'), PART1);
    const asked: any[] = [];
    const f = (async (_u: any, init?: any) => {
      asked.push(init?.headers?.Range);
      return init?.headers?.Range ? new Response(null, { status: 416 }) : new Response(new Blob([new Uint8Array(PART1)]).stream(), { status: 200 });
    }) as typeof fetch;
    expect(await (await go(f, 'o/S-GGUF', q)).finish()).toBeNull();
    expect(asked).toEqual([`bytes=${PART1.length}-`]); // no restart from zero
    expect(fs.readFileSync(path.join(dir, 'S-Q4.gguf'))).toEqual(PART1);
  });

  // WHY: model files are the largest downloads in the app. A write error raised outside a write callback must end
  // the download as a normal failure, never crash the app, and must never publish a half file.
  it.each(['mid-stream', 'on-finish'] as const)('a disk-full error (%s) fails the download saying there is no space and publishes nothing', async (mode) => {
    const rig = diskFullRig(mode);
    const dl = new ModelDownloader(dir, (async () => rig.response()) as unknown as typeof fetch, rig.openWrite);
    const events: DownloadProgress[] = [];
    const id = await dl.start('unsloth/M-GGUF', quant(false), (p) => events.push(p));
    await expect(dl.wait(id)).rejects.toThrow(/Not enough free space/);
    expect(events[events.length - 1]).toMatchObject({ state: 'error', message: expect.stringMatching(/free space[\s\S]*kept/) });
    expect(fs.existsSync(path.join(dir, FLAT1))).toBe(false);
  });

  it('a wrong checksum fails the download, deletes the bad file and publishes nothing', async () => {
    const bad = quant();
    bad.sha256ByFile[F1] = '0'.repeat(64);
    const r = await go(serving(bodies), 'unsloth/M-GGUF', bad);
    expect((await r.finish())?.message).toMatch(/arrived damaged/);
    expect(r.last().state).toBe('error');
    expect(fs.existsSync(path.join(dir, FLAT1))).toBe(false);
  });

  it('cancelling stops the stream, says cancelled, and keeps the partial file and record so it can resume', async () => {
    const r = await go(dripUntilAbort, 'unsloth/M-GGUF', quant(false));
    // WHY a signal, not a sleep: the cancel must land MID-download; the first progress event proves it started.
    await vi.waitFor(() => expect(r.events.length).toBeGreaterThan(0), { timeout: 5000 });
    expect(fs.existsSync(path.join(dir, MANIFEST))).toBe(true);
    r.dl.cancel(r.id);
    expect((await r.finish())?.message).toMatch(/cancel/i);
    expect(r.last().state).toBe('cancelled');
    expect(fs.existsSync(path.join(dir, `${FLAT1}.partial`))).toBe(true);
    // Saved, so it still reads as paused after a restart; a resume writes a record without it.
    expect(manifestOf().pausedAt).toBeTypeOf('number');
    // The drip's bytes are not the model's, so the resume starts from an empty part-file.
    fs.rmSync(path.join(dir, `${FLAT1}.partial`));
    const again = new ModelDownloader(dir, serving(bodies));
    const id2 = await again.start('unsloth/M-GGUF', quant(), () => {});
    expect(manifestOf().pausedAt).toBeUndefined();
    await again.wait(id2);
  });

  it('pausing during the check publishes nothing and keeps the part-file', async () => {
    const dl = new ModelDownloader(dir, serving(bodies));
    const events: DownloadProgress[] = [];
    const id = await dl.start('unsloth/M-GGUF', quant(), (p) => {
      events.push(p);
      if (p.state === 'verifying') dl.cancel(p.downloadId);
    });
    await expect(dl.wait(id)).rejects.toThrow(/cancel/i);
    expect(events.at(-1)?.state).toBe('cancelled');
    expect(fs.existsSync(path.join(dir, FLAT1))).toBe(false);
    expect(fs.existsSync(path.join(dir, `${FLAT1}.partial`))).toBe(true);
  });

  it('a failed download keeps the whole job in its record, and only the same publisher may continue it', async () => {
    const r = await go(dead, 'unsloth/M-GGUF', quant());
    await r.finish();
    expect(manifestOf()).toMatchObject({
      repo: 'unsloth/M-GGUF', quant: 'UD-Q4_K_XL', files: quant().files, totalSizeBytes: quant().totalSizeBytes,
    });
    // Byte-identical filenames from another publisher are different builds: continuing would only fail at the very end.
    await expect(r.dl.start('bartowski/M-GGUF', quant(), () => {})).rejects.toThrow(/already partly downloaded from unsloth\/M-GGUF/);
    const again = await r.dl.start('unsloth/M-GGUF', quant(), () => {});
    await r.dl.wait(again).catch(() => {});
  });
});

describe('downloading something that is already on disk', () => {
  it('a finished model keeps its vision file when fetched again, and a different publisher inherits nothing', async () => {
    const first = await go(serving(bodies), 'unsloth/M-GGUF', quant());
    await first.finish();
    const done = manifestOf();
    done.visionFile = { path: 'mmproj-F16.gguf', size: 900, sha256: null };
    fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(done));
    for (const n of Object.keys(bodies)) fs.rmSync(path.join(dir, n));

    await (await go(serving(bodies), 'unsloth/M-GGUF', quant())).finish();
    expect(manifestOf().visionFile).toEqual(done.visionFile);
    expect(typeof manifestOf().completedAt).toBe('number');

    // With its files gone a finished record is only history: another publisher's file may be taken.
    for (const n of Object.keys(bodies)) fs.rmSync(path.join(dir, n));
    await (await go(serving(bodies), 'bartowski/M-GGUF', quant())).finish();
    expect(manifestOf().repo).toBe('bartowski/M-GGUF');
    expect(manifestOf().visionFile).toBeUndefined();
  });

  it('refuses a same-named file from another publisher while the first is installed, or of another size with no record', async () => {
    await (await go(serving(bodies), 'unsloth/M-GGUF', quant())).finish();
    const dl = new ModelDownloader(dir, serving(bodies));
    await expect(dl.start('bartowski/M-GGUF', quant(), () => {})).rejects.toThrow(/unsloth\/M-GGUF[\s\S]*bartowski\/M-GGUF/);
    expect(manifestOf().repo).toBe('unsloth/M-GGUF');

    fs.writeFileSync(path.join(dir, 'S-Q4.gguf'), 'someone else');
    const before = fs.readdirSync(dir).sort();
    const single = { quant: 'Q4', description: 'x', files: ['S-Q4.gguf'], totalSizeBytes: PART1.length, sha256ByFile: {} };
    await expect(new ModelDownloader(dir, serving({ 'S-Q4.gguf': PART1 })).start('o/S-GGUF', single, () => {})).rejects.toThrow(/S-Q4\.gguf/);
    expect(fs.readdirSync(dir).sort()).toEqual(before);
  });

  it('a record of unknown origin (repo null) does not block anyone', async () => {
    fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify({
      v: 1, repo: null, quant: 'UD-Q4_K_XL', files: quant().files, totalSizeBytes: 30, sha256ByFile: {}, startedAt: 1,
    }));
    expect(await (await go(serving(bodies), 'unsloth/M-GGUF', quant())).finish()).toBeNull();
  });
});

describe('downloading a model that can see images', () => {
  it('fetches weights and projector as ONE job into one folder, with both sizes in the total', async () => {
    const r = await go(serving(visionBodies), 'unsloth/V-GGUF', visionQuant());
    expect(await r.finish()).toBeNull();
    expect(fs.readFileSync(path.join(folder(), 'V-Q4_K_M.gguf'))).toEqual(PART1);
    expect(fs.readFileSync(path.join(folder(), 'mmproj-F16.gguf'))).toEqual(MMPROJ);
    // A stray flat copy would win the id and hide the paired one from the engine.
    expect(fs.readdirSync(dir)).toEqual(['V-Q4_K_M']);
    expect(new Set(r.events.map((e) => e.downloadId))).toEqual(new Set([r.id]));
    expect(r.last()).toMatchObject({ state: 'done', totalBytes: PART1.length + MMPROJ.length, receivedBytes: PART1.length + MMPROJ.length, parts: 2 });
    // The projector is recorded (so "Add vision" exists) but is NOT in `files`: readers judge "finished" from that list.
    const m = manifestOf('V-Q4_K_M/V-Q4_K_M.gguf.download.json');
    expect(m.visionFile).toEqual({ path: 'mmproj-F16.gguf', size: MMPROJ.length, sha256: sha(MMPROJ) });
    expect(m.files).toEqual(['V-Q4_K_M.gguf']);
    expect(typeof m.completedAt).toBe('number');
  });

  it('a failed projector leaves the model complete and says so; a failed weights download does not claim that', async () => {
    const noProjector = await go(serving({ 'V-Q4_K_M.gguf': PART1 }), 'unsloth/V-GGUF', visionQuant());
    expect(await noProjector.finish()).toBeTruthy();
    expect(fs.readFileSync(path.join(folder(), 'V-Q4_K_M.gguf'))).toEqual(PART1);
    const m = manifestOf('V-Q4_K_M/V-Q4_K_M.gguf.download.json');
    expect(typeof m.completedAt).toBe('number');
    expect(m.visionFile.path).toBe('mmproj-F16.gguf');            // -> the row can offer "Add vision"
    const projectorMsg = noProjector.last().message!;
    expect(noProjector.last().state).toBe('error');

    fs.rmSync(folder(), { recursive: true });
    const noWeights = await go(serving({ 'mmproj-F16.gguf': MMPROJ }), 'unsloth/V-GGUF', visionQuant());
    await noWeights.finish();
    const weightsMsg = noWeights.last().message!;
    // Both carry the real failure; only the projector one adds that the model itself arrived.
    expect(weightsMsg).toMatch(/no longer on/);
    expect(projectorMsg).toContain(weightsMsg.replace(/\.$/, ''));
    expect(projectorMsg.length).toBeGreaterThan(weightsMsg.length);
  });

  it('closes an unpunctuated error before the wrapper sentence continues', async () => {
    const serve = (async () => new Response(new Blob([PART1]).stream(), { status: 200 })) as typeof fetch;
    const dl = new ModelDownloader(dir, serve, (file, opts) => {
      if (file.includes('mmproj')) throw new Error('EPERM: operation not permitted, open');
      return fs.createWriteStream(file, opts);
    });
    const events: DownloadProgress[] = [];
    const id = await dl.start('unsloth/V-GGUF', visionQuant({ sha256ByFile: { 'V-Q4_K_M.gguf': null } }), (p) => events.push(p));
    await dl.wait(id).catch(() => {});
    expect(events[events.length - 1].message).toMatch(/operation not permitted, open\. \S/);
  });

  it.each([401, 403])('a model that needs an account says so (%i)', async (status) => {
    const r = await go((async () => new Response('no', { status })) as typeof fetch, 'unsloth/V-GGUF', visionQuant());
    await r.finish();
    expect(r.last().message).toMatch(/signed-in account/);
  });

  it('a flat file and a folder of the same name are one model to the engine, so each end refuses to create the pair', async () => {
    fs.writeFileSync(path.join(dir, 'V-Q4_K_M.gguf'), PART1);
    const intoFolder = await new ModelDownloader(dir, serving(visionBodies)).start('unsloth/V-GGUF', visionQuant(), () => {}).catch((e: Error) => e);
    expect(intoFolder).toBeInstanceOf(Error);
    expect(fs.existsSync(folder())).toBe(false);
    fs.rmSync(path.join(dir, 'V-Q4_K_M.gguf'));

    fs.mkdirSync(folder());
    fs.writeFileSync(path.join(folder(), 'V-Q4_K_M.gguf'), PART1);
    const flat = await new ModelDownloader(dir, serving(visionBodies)).start('other/V-GGUF', textOnly() as any, () => {}).catch((e: Error) => e);
    expect(flat).toBeInstanceOf(Error);
    expect(fs.readdirSync(dir)).toEqual(['V-Q4_K_M']);          // no flat copy, no stray record
    // Two different situations, two different explanations — both name the file and send the person to Delete first.
    expect((flat as Error).message).not.toBe((intoFolder as Error).message);
    for (const e of [intoFolder, flat] as Error[]) expect(e.message).toMatch(/V-Q4_K_M\.gguf[\s\S]*Delete/);
    // Each names ITS situation by one key word: the pair is flat-without-projector vs a folder that can already see images.
    expect((intoFolder as Error).message).toMatch(/without/);
    expect((flat as Error).message).toMatch(/images/);
  });

  it('a plain FILE that happens to share the folder name is junk, not a model folder', async () => {
    fs.writeFileSync(path.join(dir, 'V-Q4_K_M'), 'not a folder');
    expect(await (await go(serving(visionBodies), 'other/V-GGUF', textOnly())).finish()).toBeNull();
    expect(fs.readFileSync(path.join(dir, 'V-Q4_K_M.gguf'))).toEqual(PART1);
  });

  it('resumes into the same folder and credits the projector bytes already fetched', async () => {
    fs.mkdirSync(folder());
    fs.writeFileSync(path.join(folder(), 'V-Q4_K_M.gguf'), PART1);
    fs.writeFileSync(path.join(folder(), 'mmproj-F16.gguf.partial'), MMPROJ.subarray(0, 6));
    const fetchImpl = vi.fn(serving(visionBodies));
    expect(await (await go(fetchImpl as any, 'unsloth/V-GGUF', visionQuant())).finish()).toBeNull();
    expect(fs.readFileSync(path.join(folder(), 'mmproj-F16.gguf'))).toEqual(MMPROJ);
    const call = fetchImpl.mock.calls.find((c) => String(c[0]).includes('mmproj'))!;
    expect((call[1] as any).headers.Range).toBe('bytes=6-');
  });
});

describe('downloading on a bad connection', () => {
  const FAST = { retryDelaysMs: [1], stallMs: 30 };

  it('carries on by itself after a dropped line', async () => {
    let n = 0;
    const fetchImpl = (async (_url: any, init?: any) => {
      const start = Number(/bytes=(\d+)-/.exec(init?.headers?.Range ?? '')?.[1] ?? 0);
      const drop = ++n === 1;
      let sent = false;
      return new Response(new ReadableStream<Uint8Array>({
        pull(c) {
          if (!sent) { sent = true; c.enqueue(new Uint8Array(PART1.subarray(start, drop ? 3 : undefined))); return; }
          if (drop) c.error(new TypeError('terminated')); else c.close();
        },
      }), { status: start ? 206 : 200 });
    }) as typeof fetch;
    const dl = new ModelDownloader(dir, fetchImpl, undefined, FAST);
    await dl.wait(await dl.start('unsloth/V-GGUF', textOnly() as any, () => {}));
    expect(fs.readFileSync(path.join(dir, 'V-Q4_K_M.gguf'))).toEqual(PART1);
    expect(n).toBe(2);
  });

  it('a connection that stays down ends in one plain sentence, not the fetch error', async () => {
    const down = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
    const dl = new ModelDownloader(dir, down, undefined, FAST);
    const events: DownloadProgress[] = [];
    const id = await dl.start('unsloth/M-GGUF', quant(), (p) => events.push(p));
    await dl.wait(id).catch(() => {});
    expect(events[events.length - 1].message).not.toMatch(/fetch failed/);
    expect(events[events.length - 1].message).toMatch(/connection/);
  });
});

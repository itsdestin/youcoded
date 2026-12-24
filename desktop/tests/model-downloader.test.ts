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
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

/** Serves resolve URLs by trailing filename, honoring Range. */
function fetchServing(bodies: Record<string, Buffer>): typeof fetch {
  return (async (url: any, init?: any) => {
    const name = decodeURIComponent(String(url).split('/').pop()!);
    const buf = bodies[name];
    if (!buf) return new Response(null, { status: 404 });
    let start = 0;
    const range = init?.headers?.Range as string | undefined;
    if (range) start = Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0);
    const body = buf.subarray(start);
    return new Response(new Blob([new Uint8Array(body)]).stream(), {
      status: start > 0 ? 206 : 200,
      headers: { 'content-length': String(body.length) },
    });
  }) as typeof fetch;
}

function quantOpt(withSha = true): QuantOption {
  return {
    quant: 'UD-Q4_K_XL', description: 'x',
    files: ['sub/M-UD-Q4_K_XL-00001-of-00002.gguf', 'sub/M-UD-Q4_K_XL-00002-of-00002.gguf'],
    totalSizeBytes: PART1.length + PART2.length,
    sha256ByFile: {
      'sub/M-UD-Q4_K_XL-00001-of-00002.gguf': withSha ? sha(PART1) : null,
      'sub/M-UD-Q4_K_XL-00002-of-00002.gguf': withSha ? sha(PART2) : null,
    },
  };
}
const bodies = {
  'M-UD-Q4_K_XL-00001-of-00002.gguf': PART1,
  'M-UD-Q4_K_XL-00002-of-00002.gguf': PART2,
};

describe('ModelDownloader', () => {
  it('downloads all parts FLAT into the cache dir (basenames), verifies sha256, reports done', async () => {
    const dl = new ModelDownloader(dir, fetchServing(bodies));
    const events: DownloadProgress[] = [];
    const id = await dl.start('unsloth/M-GGUF', quantOpt(), (p) => events.push(p));
    await dl.wait(id);
    // Flat basenames → cache-scan/router discovery sees them (Plan B convention).
    expect(fs.readFileSync(path.join(dir, 'M-UD-Q4_K_XL-00001-of-00002.gguf'))).toEqual(PART1);
    expect(fs.readFileSync(path.join(dir, 'M-UD-Q4_K_XL-00002-of-00002.gguf'))).toEqual(PART2);
    const last = events[events.length - 1];
    expect(last.state).toBe('done');
    expect(last.receivedBytes).toBe(PART1.length + PART2.length);
    expect(events.some((e) => e.state === 'verifying')).toBe(true);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.partial'))).toEqual([]);
  });

  it('resumes a part from its .partial file via Range', async () => {
    fs.writeFileSync(path.join(dir, 'M-UD-Q4_K_XL-00001-of-00002.gguf.partial'), PART1.subarray(0, 5));
    const fetchImpl = vi.fn(fetchServing(bodies));
    const dl = new ModelDownloader(dir, fetchImpl as any);
    const id = await dl.start('unsloth/M-GGUF', quantOpt(), () => {});
    await dl.wait(id);
    expect(fs.readFileSync(path.join(dir, 'M-UD-Q4_K_XL-00001-of-00002.gguf'))).toEqual(PART1);
    const firstCall = fetchImpl.mock.calls.find((c) => String(c[0]).includes('00001'));
    expect((firstCall![1] as any).headers.Range).toBe('bytes=5-');
  });

  it('sha256 mismatch → error state, bad file deleted, nothing published', async () => {
    const bad = quantOpt();
    bad.sha256ByFile['sub/M-UD-Q4_K_XL-00001-of-00002.gguf'] = '0'.repeat(64);
    const dl = new ModelDownloader(dir, fetchServing(bodies));
    const events: DownloadProgress[] = [];
    const id = await dl.start('unsloth/M-GGUF', bad, (p) => events.push(p));
    await expect(dl.wait(id)).rejects.toThrow(/arrived damaged/);
    expect(events[events.length - 1].state).toBe('error');
    expect(fs.existsSync(path.join(dir, 'M-UD-Q4_K_XL-00001-of-00002.gguf'))).toBe(false);
  });

  it('cancel: stops the stream, emits cancelled, KEEPS the .partial for resume', async () => {
    // The fake MUST honor init.signal, or the loop never breaks and the test hangs.
    const fetchImpl = (async (_url: any, init?: any) => {
      const signal: AbortSignal = init.signal;
      return new Response(new ReadableStream({
        pull(c) {
          if (signal.aborted) { c.error(new DOMException('Aborted', 'AbortError')); return; }
          c.enqueue(new Uint8Array(4));
          return new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 20);
            signal.addEventListener('abort',
              () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); },
              { once: true });
          });
        },
      }), { status: 200, headers: { 'content-length': '99999' } });
    }) as any;
    const dl = new ModelDownloader(dir, fetchImpl);
    const events: DownloadProgress[] = [];
    const id = await dl.start('unsloth/M-GGUF', quantOpt(false), (p) => events.push(p));
    // The first progress event proves the download started, so cancel lands mid-download; 5 s for loaded CI.
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(0), { timeout: 5000 });
    dl.cancel(id);
    await expect(dl.wait(id)).rejects.toThrow(/cancel/i);
    expect(events[events.length - 1].state).toBe('cancelled');
    expect(fs.existsSync(path.join(dir, 'M-UD-Q4_K_XL-00001-of-00002.gguf.partial'))).toBe(true);
    // Saved, so it still reads as paused after a restart; a resume writes a manifest without it.
    const manifestPath = path.join(dir, 'M-UD-Q4_K_XL-00001-of-00002.gguf.download.json');
    expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).pausedAt).toBeTypeOf('number');
    // The drip's bytes are not the model's, so start the resume from an empty part-file.
    fs.rmSync(path.join(dir, 'M-UD-Q4_K_XL-00001-of-00002.gguf.partial'));
    const again = new ModelDownloader(dir, fetchServing(bodies));
    const id2 = await again.start('unsloth/M-GGUF', quantOpt(), () => {});
    expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).pausedAt).toBeUndefined();
    await again.wait(id2);
  });

  it('refuses a second concurrent download of the same repo+quant', async () => {
    const dl = new ModelDownloader(dir, fetchServing(bodies));
    const id = await dl.start('unsloth/M-GGUF', quantOpt(), () => {});
    await expect(dl.start('unsloth/M-GGUF', quantOpt(), () => {})).rejects.toThrow(/already/i);
    await dl.wait(id);
  });

  // As above: a fake that never resolves cannot be cancelled.
  const dripUntilAbort = (async (_url: any, init?: any) => {
    const signal: AbortSignal = init.signal;
    return new Response(new ReadableStream({
      pull(c) {
        if (signal.aborted) { c.error(new DOMException('Aborted', 'AbortError')); return; }
        c.enqueue(new Uint8Array(4));
        return new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 20);
          signal.addEventListener('abort',
            () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); },
            { once: true });
        });
      },
    }), { status: 200, headers: { 'content-length': '99999' } });
  }) as typeof fetch;
  const MANIFEST = 'M-UD-Q4_K_XL-00001-of-00002.gguf.download.json';

  it('writes the manifest BEFORE the first byte, and STAMPS it on clean completion', async () => {
    const seen: string[] = [];
    const watching: typeof fetch = (async (url: any, init?: any) => {
      // Record whether the manifest already exists at the moment of each fetch.
      seen.push(fs.existsSync(path.join(dir, MANIFEST)) ? 'yes' : 'no');
      return fetchServing(bodies)(url, init);
    }) as typeof fetch;
    const dl = new ModelDownloader(dir, watching);
    const id = await dl.start('unsloth/M-GGUF', quantOpt(), () => {});
    await dl.wait(id);
    expect(seen).toEqual(['yes', 'yes']);   // present for every part's fetch
    // Was: the manifest was DELETED here. It now survives, carrying the repo
    // and (later) the vision projector a finished model still needs — and
    // completedAt is what marks it finished.
    expect(fs.existsSync(path.join(dir, MANIFEST))).toBe(true);
    const m = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
    expect(typeof m.completedAt).toBe('number');
    expect(m.repo).toBe('unsloth/M-GGUF');
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('a re-download of a FINISHED model keeps its vision file and is in flight again', async () => {
    const dl = new ModelDownloader(dir, fetchServing(bodies));
    await dl.wait(await dl.start('unsloth/M-GGUF', quantOpt(), () => {}));
    // Stand in for the vision projector §E1 will record on the finished download.
    const done = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
    done.visionFile = { path: 'mmproj-F16.gguf', size: 900, sha256: null };
    fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(done));
    // Delete the published parts, the way the user would before fetching again.
    for (const n of Object.keys(bodies)) fs.rmSync(path.join(dir, n));

    await dl.wait(await dl.start('unsloth/M-GGUF', quantOpt(), () => {}));
    const after = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
    expect(after.visionFile).toEqual({ path: 'mmproj-F16.gguf', size: 900, sha256: null });
    expect(typeof after.completedAt).toBe('number');   // it finished again
  });

  it('a FINISHED download from another repo is not "already partly downloaded"', async () => {
    // With its files gone, a stamped manifest is only history: another publisher's file may be taken.
    const dl = new ModelDownloader(dir, fetchServing(bodies));
    await dl.wait(await dl.start('unsloth/M-GGUF', quantOpt(), () => {}));
    for (const n of Object.keys(bodies)) fs.rmSync(path.join(dir, n));
    await dl.wait(await dl.start('bartowski/M-GGUF', quantOpt(), () => {}));
    const m = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
    expect(m.repo).toBe('bartowski/M-GGUF');
    expect(m.visionFile).toBeUndefined();   // and it inherits nothing from unsloth
  });

  it('refuses a same-named file from another publisher while the first is installed', async () => {
    // It used to say "done" at once, fetch nothing and record the old file as the new publisher's.
    const dl = new ModelDownloader(dir, fetchServing(bodies));
    await dl.wait(await dl.start('unsloth/M-GGUF', quantOpt(), () => {}));
    await expect(dl.start('bartowski/M-GGUF', quantOpt(), () => {})).rejects.toThrow(
      'M-UD-Q4_K_XL-00001-of-00002.gguf is already installed from unsloth/M-GGUF. Delete it in Local Models before downloading it from bartowski/M-GGUF.');
    expect(JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8')).repo).toBe('unsloth/M-GGUF');
  });

  it('refuses when a file of that name but another size is there with no record', async () => {
    fs.writeFileSync(path.join(dir, 'S-Q4.gguf'), 'someone else');
    const q = { quant: 'Q4', description: 'x', files: ['S-Q4.gguf'], totalSizeBytes: PART1.length, sha256ByFile: {} };
    const dl = new ModelDownloader(dir, fetchServing({ 'S-Q4.gguf': PART1 }));
    await expect(dl.start('o/S-GGUF', q, () => {})).rejects.toThrow('S-Q4.gguf is already installed.');
    expect(fs.readdirSync(dir)).toEqual(['S-Q4.gguf']);
  });

  it('an untraceable record (repo: null) blocks nothing', async () => {
    // §E3 writes this when it cannot work out where a pre-existing model came
    // from. It is not a rival publisher, so the same-filename guard must ignore it.
    fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify({
      v: 1, repo: null, quant: 'UD-Q4_K_XL', files: quantOpt().files,
      totalSizeBytes: 30, sha256ByFile: {}, startedAt: 1,
    }));
    const dl = new ModelDownloader(dir, fetchServing(bodies));
    let id = '';
    id = await dl.start('unsloth/M-GGUF', quantOpt(), () => {}); // must not reject
    // Awaited, not fire-and-forget: the fixture dir is deleted in afterEach, and
    // a download still writing into it fails as an unhandled rejection.
    await dl.wait(id);
  });

  it('keeps the manifest when the download is cancelled — that is what makes resume possible', async () => {
    const dl = new ModelDownloader(dir, dripUntilAbort);
    const id = await dl.start('unsloth/M-GGUF', quantOpt(false), () => {});
    // WHY wait for the manifest, not 60 ms: the test is "cancelling keeps the manifest", so the manifest has to exist
    // before the cancel; a pause only guessed that the download had got that far on a busy machine.
    // WHY 5 s: vi.waitFor defaults to 1 s, which a loaded CI machine can overrun.
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir, MANIFEST))).toBe(true), { timeout: 5000 });
    dl.cancel(id);
    await dl.wait(id).catch(() => {});
    expect(fs.existsSync(path.join(dir, MANIFEST))).toBe(true);
  });

  it('keeps the manifest when the download errors', async () => {
    const dead: typeof fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
    const dl = new ModelDownloader(dir, dead);
    const id = await dl.start('unsloth/M-GGUF', quantOpt(), () => {});
    await dl.wait(id).catch(() => {});
    expect(fs.existsSync(path.join(dir, MANIFEST))).toBe(true);
  });

  it('records the repo and the whole file set, so resume needs no network', async () => {
    const dead: typeof fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
    const dl = new ModelDownloader(dir, dead);
    const id = await dl.start('unsloth/M-GGUF', quantOpt(), () => {});
    await dl.wait(id).catch(() => {});
    const m = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
    expect(m.repo).toBe('unsloth/M-GGUF');
    expect(m.quant).toBe('UD-Q4_K_XL');
    expect(m.files).toEqual(quantOpt().files);
    expect(m.totalSizeBytes).toBe(quantOpt().totalSizeBytes);
  });

  it('refuses to continue a file that a DIFFERENT repo left behind', async () => {
    // Six+ Hugging Face accounts publish byte-identical filenames with different
    // builds (spec §1b). Range-continuing repo A's bytes with repo B's would
    // only be discovered when the integrity check fails at the very end.
    const dead: typeof fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
    const dl = new ModelDownloader(dir, dead);
    const id = await dl.start('unsloth/M-GGUF', quantOpt(), () => {});
    await dl.wait(id).catch(() => {});
    await expect(dl.start('bartowski/M-GGUF', quantOpt(), () => {}))
      .rejects.toThrow(/already partly downloaded from unsloth\/M-GGUF/);
    // The same repo may continue. Awaited (not fire-and-forget) because the
    // dead fetch rejects, and an unawaited rejection here surfaces as an
    // unhandled error that fails the whole run.
    let second = '';
    second = await dl.start('unsloth/M-GGUF', quantOpt(), () => {}); // must not reject
    await dl.wait(second).catch(() => {});
  });
});

// ── A vision model downloads BOTH files, in one job, into one folder ──
// The only layout in which llama-server pairs them is <cacheDir>/<id>/.

const MMPROJ = Buffer.from('mmproj-bytes-here!');

/** A single-file vision quant. `<cacheDir>/V-Q4_K_M/` is where it must land. */
function visionQuant(): QuantOption {
  return {
    quant: 'Q4_K_M', description: 'x',
    files: ['V-Q4_K_M.gguf'],
    totalSizeBytes: PART1.length,
    sha256ByFile: { 'V-Q4_K_M.gguf': sha(PART1) },
    visionBytes: MMPROJ.length,
    visionFile: { path: 'mmproj-F16.gguf', size: MMPROJ.length, sha256: sha(MMPROJ) },
  };
}
const visionBodies = { 'V-Q4_K_M.gguf': PART1, 'mmproj-F16.gguf': MMPROJ };
const folder = () => path.join(dir, 'V-Q4_K_M');

describe('ModelDownloader — the vision folder', () => {
  it('fetches weights AND projector in ONE job, into the folder, with both sizes in the total', async () => {
    const dl = new ModelDownloader(dir, fetchServing(visionBodies));
    const events: DownloadProgress[] = [];
    const id = await dl.start('unsloth/V-GGUF', visionQuant(), (p) => events.push(p));
    await dl.wait(id);

    expect(fs.readFileSync(path.join(folder(), 'V-Q4_K_M.gguf'))).toEqual(PART1);
    expect(fs.readFileSync(path.join(folder(), 'mmproj-F16.gguf'))).toEqual(MMPROJ);
    // Nothing flat: a stray copy beside the folder would WIN the id and hide
    // the paired one from the engine entirely.
    expect(fs.readdirSync(dir)).toEqual(['V-Q4_K_M']);

    // ONE download id across both legs, and one percentage that covers both.
    expect(new Set(events.map((e) => e.downloadId))).toEqual(new Set([id]));
    const last = events[events.length - 1];
    expect(last.state).toBe('done');
    expect(last.totalBytes).toBe(PART1.length + MMPROJ.length);
    expect(last.receivedBytes).toBe(PART1.length + MMPROJ.length);
    expect(last.parts).toBe(2);
    expect(fs.readdirSync(folder()).filter((f) => f.endsWith('.partial'))).toEqual([]);
  });

  it('writes visionFile into the manifest — the only thing that can reach the Add-vision state', async () => {
    // A first-ever download must record the projector, or vision is unreachable for that model.
    const dl = new ModelDownloader(dir, fetchServing(visionBodies));
    await dl.wait(await dl.start('unsloth/V-GGUF', visionQuant(), () => {}));
    const written = JSON.parse(
      fs.readFileSync(path.join(folder(), 'V-Q4_K_M.gguf.download.json'), 'utf8'));
    expect(written.visionFile).toEqual({ path: 'mmproj-F16.gguf', size: MMPROJ.length, sha256: sha(MMPROJ) });
    expect(typeof written.completedAt).toBe('number');
    // NOT a member of `files`: several readers judge "this download finished"
    // from that list alone, and a projector in it would make a half-fetched one
    // read as a published part.
    expect(written.files).toEqual(['V-Q4_K_M.gguf']);
  });

  it('a failed projector leg leaves the MODEL complete, and says so', async () => {
    const dl = new ModelDownloader(dir, fetchServing({ 'V-Q4_K_M.gguf': PART1 })); // no projector served
    const events: DownloadProgress[] = [];
    const id = await dl.start('unsloth/V-GGUF', visionQuant(), (p) => events.push(p));
    await expect(dl.wait(id)).rejects.toThrow();

    // The weights are published and the manifest is stamped: this model works.
    expect(fs.readFileSync(path.join(folder(), 'V-Q4_K_M.gguf'))).toEqual(PART1);
    const written = JSON.parse(
      fs.readFileSync(path.join(folder(), 'V-Q4_K_M.gguf.download.json'), 'utf8'));
    expect(typeof written.completedAt).toBe('number');
    expect(written.visionFile.path).toBe('mmproj-F16.gguf');   // -> vision: 'available'

    // Exact string: a substring match would pass with the wrapper dropped.
    const last = events[events.length - 1];
    expect(last.state).toBe('error');
    expect(last.message).toBe(
      'The model downloaded, but its vision file did not: This file is no longer on Hugging Face. '
      + "You can add it later from the model's row in Local Models.");
  });

  // A bare "HTTP 401" with a Resume button that can never work told nobody anything.
  it.each([401, 403])('a model that needs an account says so in words (%i)', async (status) => {
    const dl = new ModelDownloader(dir, (async () => new Response('no', { status })) as typeof fetch);
    const events: DownloadProgress[] = [];
    const id = await dl.start('unsloth/V-GGUF', visionQuant(), (p) => events.push(p));
    await expect(dl.wait(id)).rejects.toThrow();
    expect(events[events.length - 1].message).toBe("Hugging Face only gives this file to a signed-in account, which YouCoded can't use yet.");
  });

  it('closes an unpunctuated error before continuing the sentence', async () => {
    // The system's own write failures have no full stop, and the wrapper adds a sentence
    // after them. Without this the user reads a run-on.
    const serve = (async () => new Response(new Blob([PART1]).stream(), { status: 200 })) as typeof fetch;
    const dl = new ModelDownloader(dir, serve, (file, opts) => {
      if (file.includes('mmproj')) throw new Error('EPERM: operation not permitted, open');
      return fs.createWriteStream(file, opts);
    });
    const events: DownloadProgress[] = [];
    const id = await dl.start('unsloth/V-GGUF', { ...visionQuant(), sha256ByFile: { 'V-Q4_K_M.gguf': null } }, (p) => events.push(p));
    await expect(dl.wait(id)).rejects.toThrow();
    expect(events[events.length - 1].message).toBe(
      'The model downloaded, but its vision file did not: EPERM: operation not permitted, open. '
      + "You can add it later from the model's row in Local Models.");
  });

  it('a failed WEIGHTS leg reports the real error unwrapped', async () => {
    // The wrapper must not creep onto failures that are not the projector's:
    // "the model downloaded" would be a lie here.
    const dl = new ModelDownloader(dir, fetchServing({ 'mmproj-F16.gguf': MMPROJ }));
    const events: DownloadProgress[] = [];
    const id = await dl.start('unsloth/V-GGUF', visionQuant(), (p) => events.push(p));
    await expect(dl.wait(id)).rejects.toThrow();
    const last = events[events.length - 1];
    expect(last.state).toBe('error');
    expect(last.message).toBe('This file is no longer on Hugging Face.');
  });

    // ── The flat/folder name collision, refused from BOTH ends ────────────────
    // `X.gguf` and `X/` are ONE model id to the engine, which silently drops one unpredictably; either end can create
    // the pair.

  it('refuses a folder download when the model is already installed FLAT', async () => {
    fs.writeFileSync(path.join(dir, 'V-Q4_K_M.gguf'), PART1);
    const dl = new ModelDownloader(dir, fetchServing(visionBodies));
    // Leads with delete: "Add vision" only shows on rows whose manifest names a projector, which older downloads lack.
    await expect(dl.start('unsloth/V-GGUF', visionQuant(), () => {})).rejects.toThrow(
      'V-Q4_K_M.gguf is already downloaded without its vision file. '
      + 'Delete it in Local Models and download it again. '
      + 'If its row offers "Add vision", that adds the vision file on its own and keeps the model you have.');
    expect(fs.existsSync(folder())).toBe(false);
  });

  it('refuses a TEXT-ONLY download when that filename is already a vision folder', async () => {
    // Same filename from another publisher, without an mmproj, would land flat and never see the folder's manifest.
    fs.mkdirSync(folder(), { recursive: true });
    fs.writeFileSync(path.join(folder(), 'V-Q4_K_M.gguf'), PART1);
    const textOnly = { ...visionQuant(), visionBytes: undefined, visionFile: undefined };
    const dl = new ModelDownloader(dir, fetchServing(visionBodies));
    await expect(dl.start('other/V-GGUF', textOnly as any, () => {})).rejects.toThrow(
      'V-Q4_K_M.gguf is already downloaded as a model that can see images. '
      + 'Delete it in Local Models and download it again. '
      + 'If its row offers "Add vision", that adds the vision file on its own and keeps the model you have.');
    // Nothing flat was created, and no manifest was written beside it.
    expect(fs.readdirSync(dir)).toEqual(['V-Q4_K_M']);
  });

  it('a same-named FILE, not a directory, does not trip the folder guard', async () => {
    // The guard tests for a DIRECTORY at `<cacheDir>/V-Q4_K_M`. A file of that
    // exact name (no .gguf) is junk, not a model folder, and must not block a
    // legitimate download.
    fs.writeFileSync(path.join(dir, 'V-Q4_K_M'), 'not a folder');
    const textOnly = { ...visionQuant(), visionBytes: undefined, visionFile: undefined };
    const dl = new ModelDownloader(dir, fetchServing(visionBodies));
    await dl.wait(await dl.start('other/V-GGUF', textOnly as any, () => {}));
    expect(fs.readFileSync(path.join(dir, 'V-Q4_K_M.gguf'))).toEqual(PART1);
  });

  it('resumes into the SAME folder, crediting the projector already fetched', async () => {
    fs.mkdirSync(folder(), { recursive: true });
    fs.writeFileSync(path.join(folder(), 'V-Q4_K_M.gguf'), PART1);
    fs.writeFileSync(path.join(folder(), 'mmproj-F16.gguf.partial'), MMPROJ.subarray(0, 6));
    const fetchImpl = vi.fn(fetchServing(visionBodies));
    const dl = new ModelDownloader(dir, fetchImpl as any);
    await dl.wait(await dl.start('unsloth/V-GGUF', visionQuant(), () => {}));
    expect(fs.readFileSync(path.join(folder(), 'mmproj-F16.gguf'))).toEqual(MMPROJ);
    const projectorCall = fetchImpl.mock.calls.find((c) => String(c[0]).includes('mmproj'));
    expect((projectorCall![1] as any).headers.Range).toBe('bytes=6-');
  });

  it('keeps a complete .partial when the server answers 416, instead of re-downloading', async () => {
    const q: QuantOption = {
      quant: 'Q4', description: 'x', files: ['S-Q4.gguf'], totalSizeBytes: PART1.length,
      sha256ByFile: { 'S-Q4.gguf': sha(PART1) },
    };
    fs.writeFileSync(path.join(dir, 'S-Q4.gguf.partial'), PART1);
    const calls: any[] = [];
    const f = (async (_u: any, init?: any) => {
      calls.push(init?.headers?.Range);
      return init?.headers?.Range ? new Response(null, { status: 416 }) : new Response(new Blob([new Uint8Array(PART1)]).stream(), { status: 200 });
    }) as typeof fetch;
    const dl = new ModelDownloader(dir, f);
    const id = await dl.start('o/S-GGUF', q, () => {});
    await dl.wait(id);
    expect(calls).toEqual([`bytes=${PART1.length}-`]); // no restart from zero
    expect(fs.readFileSync(path.join(dir, 'S-Q4.gguf'))).toEqual(PART1);
  });
});

describe('ModelDownloader when the disk fills up', () => {
  // WHY: model files are the largest downloads in the app. A write error raised
  // outside a write callback must end the download as a normal failure, never
  // crash the app, and must never publish a half file.
  it.each(['mid-stream', 'on-finish'] as const)('a disk-full error (%s) fails the download with the system message and publishes nothing', async (mode) => {
    const rig = diskFullRig(mode);
    const fetchImpl = (async () => rig.response()) as unknown as typeof fetch;
    const dl = new ModelDownloader(dir, fetchImpl, rig.openWrite);
    const events: DownloadProgress[] = [];
    const id = await dl.start('unsloth/M-GGUF', quantOpt(false), (p) => events.push(p));
    await expect(dl.wait(id)).rejects.toThrow('Not enough free space to finish the download.');
    expect(events[events.length - 1]).toMatchObject({ state: 'error', message: 'Not enough free space to finish the download. The part already downloaded is kept.' });
    expect(fs.existsSync(path.join(dir, 'M-UD-Q4_K_XL-00001-of-00002.gguf'))).toBe(false);
  });
});

describe('ModelDownloader on a bad connection', () => {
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
    const q = { ...visionQuant(), visionFile: undefined, visionBytes: undefined };
    await dl.wait(await dl.start('unsloth/V-GGUF', q, () => {}));
    expect(fs.readFileSync(path.join(dir, 'V-Q4_K_M.gguf'))).toEqual(PART1);
    expect(n).toBe(2);
  });

  it('a connection that stays down ends in one plain sentence, not the fetch error', async () => {
    const down = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
    const dl = new ModelDownloader(dir, down, undefined, FAST);
    const events: DownloadProgress[] = [];
    const id = await dl.start('unsloth/M-GGUF', quantOpt(), (p) => events.push(p));
    await dl.wait(id).catch(() => {});
    expect(events[events.length - 1].message)
      .toBe('The download kept failing over the connection. The part already downloaded is kept.');
  });
});

describe('ModelDownloader — Pause during the check', () => {
  it('publishes nothing and keeps the part-file', async () => {
    const dl = new ModelDownloader(dir, fetchServing(bodies));
    const events: DownloadProgress[] = [];
    let id = '';
    id = await dl.start('unsloth/M-GGUF', quantOpt(), (p) => {
      events.push(p);
      if (p.state === 'verifying') dl.cancel(p.downloadId);
    });
    await expect(dl.wait(id)).rejects.toThrow(/cancel/i);
    expect(events.at(-1)?.state).toBe('cancelled');
    expect(fs.existsSync(path.join(dir, 'M-UD-Q4_K_XL-00001-of-00002.gguf'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'M-UD-Q4_K_XL-00001-of-00002.gguf.partial'))).toBe(true);
  });
});

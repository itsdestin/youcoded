// The library of local models on this computer: downloading into it (disk guard, drives, resume,
// the vision projector), asking whether a model fits in memory (and remembering "don't warn me
// again"), and giving models downloaded before records existed a known publisher. Real
// ModelManager / EngineManager / ManifestBackfill over a temp folder; only Hugging Face is faked.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeHome } from '../src/main/native-home';
import { EngineManager } from '../src/main/engine/engine-manager';
import { updateEngineConfig, DEFAULT_CONTEXT_SIZE } from '../src/main/engine/engine-config';
import { ENGINE_VERSION } from '../src/main/engine/engine-pin';
import { ModelManager } from '../src/main/models/model-manager';
import { ManifestBackfill, curatedRepoStem, isStaleBackfillMiss } from '../src/main/models/manifest-backfill';
import type { BackfillCandidate, BackfillLookups } from '../src/main/models/manifest-backfill';
import { SHIPPED_CURATED } from '../src/main/models/curated-models';
import { parseGgufName } from '../src/main/models/quant-parser';
import { readManifest, manifestPathFor } from '../src/main/models/download-manifest';
import type { CuratedModel, DownloadManifest, DownloadProgress, QuantOption } from '../src/shared/model-manager-types';

const GB = 1024 ** 3;
const DAY = 24 * 60 * 60 * 1000;
let root: string;
let home: NativeHome;
let cacheDir: string;
let userData: string;
let urls: string[];

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-lib-'));
  home = new NativeHome(path.join(root, 'home'));
  cacheDir = path.join(root, 'cache');
  userData = path.join(root, 'userData');
  fs.mkdirSync(cacheDir, { recursive: true });
  // Point the manager at the tmp cache — never at ~/.cache/llama.cpp.
  await updateEngineConfig(home, { cacheDir });
  urls = [];
});
// Retries: a late write from a download still settling throws ENOTEMPTY into a passing test.
afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

// Records every URL the downloader asks for, then fails (404: a 5xx would be retried) — most tests only need to see WHERE a
// download went, not to move bytes.
const recordingFetch = (async (url: any) => { urls.push(String(url)); return new Response(null, { status: 404 }); }) as typeof fetch;

/** An installed engine, so liveModels() falls back to the engine-off cache scan instead of [] (which zeroes every memory number). */
function plantEngine() {
  const dir = path.join(userData, 'engine', `${ENGINE_VERSION}-cpu`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'llama-server'), 'fake');
  fs.writeFileSync(path.join(dir, '.complete'), JSON.stringify({ version: ENGINE_VERSION, backend: 'cpu', binaryRelPath: 'llama-server' }));
}
interface Opts { freeDiskBytes?: number; totalMemBytes?: number; availableMemBytes?: number; mountContainer?: RegExp; fetchImpl?: typeof fetch; live?: Array<{ id: string; sizeBytes: number; loaded: boolean }> }
function rig(o: Opts = {}) {
  const engine = new EngineManager(home, userData, 9999);
  if (o.live) engine.liveModels = async () => o.live!.map((m) => ({ ...m, state: m.loaded ? 'loaded' as const : 'unloaded' as const }));
  const { live: _l, fetchImpl, ...rest } = o;
  const mm = new ModelManager(home, engine, userData, { fetchImpl: fetchImpl ?? recordingFetch, totalVramBytes: null, ...rest });
  return { engine, mm };
}
/** Resolves with the first error event: the fake fetch 404s, so a download that got past every guard ends here. */
const failure = (mm: ModelManager) => new Promise<DownloadProgress>((resolve) => {
  mm.on('download-progress', (p: DownloadProgress) => { if (p.state === 'error') resolve(p); });
});
const sparse = (file: string, bytes: number, content: Buffer | string = '') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.truncateSync(file, bytes);
};
const manifestJson = (over: object) => JSON.stringify({ v: 1, repo: 'o/X-GGUF', quant: 'Q4_K_M', files: ['X.gguf'], totalSizeBytes: 100, sha256ByFile: {}, startedAt: 1, ...over });
const quant = (file: string, size = 100) => ({ quant: 'Q4_K_M', description: '', files: [file], totalSizeBytes: size, sha256ByFile: {} }) as any;
/** A vision quant whose weights and projector are deliberately different sizes, so a guard counting one cannot pass by luck. */
const visionQuant = { quant: 'Q4_K_M', description: '', files: ['V-Q4_K_M.gguf'], totalSizeBytes: 3 * GB, sha256ByFile: { 'V-Q4_K_M.gguf': null }, visionBytes: GB, visionFile: { path: 'mmproj-F16.gguf', size: GB, sha256: null } } as any;

/** A minimal real GGUF v3 header: enough for the reader to answer EXACTLY, not with an "up to" ceiling. */
function miniGguf(): Buffer {
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const str = (v: string) => { const b = Buffer.from(v, 'utf8'); return Buffer.concat([u64(b.length), b]); };
  const kvs: Array<[string, number, Buffer]> = [
    ['general.architecture', 8, str('llama')], ['llama.block_count', 4, u32(32)], ['llama.attention.head_count', 4, u32(32)],
    ['llama.attention.head_count_kv', 4, u32(8)], ['llama.attention.key_length', 4, u32(128)], ['llama.attention.value_length', 4, u32(128)],
  ];
  return Buffer.concat([Buffer.from('GGUF', 'ascii'), u32(3), u64(0), u64(kvs.length), ...kvs.flatMap(([k, t, v]) => [str(k), u32(t), v])]);
}

describe('downloading into the library', () => {
  it('refuses when weights + projector will not fit, though the weights alone would, and says what the whole job needs', async () => {
    // The old guard reserved the weights alone and then ran the disk out partway through the projector.
    const err = await rig({ freeDiskBytes: 3.5 * GB }).mm.download('unsloth/V-GGUF', visionQuant).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/4\.3 GB[\s\S]*3\.8 GB/);        // the WHOLE job (4 GiB in decimal GB), not 3.0
    expect(urls).toEqual([]);
    expect(fs.existsSync(path.join(cacheDir, 'V-Q4_K_M'))).toBe(false);
  });

  it.each([
    ['plenty of room', 9 * GB, []],
    // 3 GB of the 4 GB job already sits in the folder: a resume is judged on what is LEFT (charging the
    // full size would tell the person to delete the very .partial that made it fit).
    ['the weights are already half-fetched', 1.2 * GB, [['V-Q4_K_M.gguf', 3 * GB]]],
    ['only the projector is on disk', 3.4 * GB, [['mmproj-F16.gguf', GB]]],
  ] as const)('lets the download start when %s', async (_n, free, onDisk) => {
    for (const [name, bytes] of onDisk) sparse(path.join(cacheDir, 'V-Q4_K_M', name), bytes);
    const { mm } = rig({ freeDiskBytes: free });
    const failed = failure(mm);
    await expect(mm.download('unsloth/V-GGUF', visionQuant)).resolves.toMatchObject({ downloadId: expect.any(String) });
    await failed;
  });

  it("resumes from the record on disk, even when Hugging Face's file list cannot be read, fetching only the missing part", async () => {
    fs.writeFileSync(path.join(cacheDir, 'Half-UD-Q4_K_XL-00001-of-00002.gguf'), Buffer.alloc(10));
    fs.writeFileSync(path.join(cacheDir, 'Half-UD-Q4_K_XL-00001-of-00002.gguf.download.json'), manifestJson({
      repo: 'unsloth/Half-GGUF', quant: 'UD-Q4_K_XL', files: ['a/Half-UD-Q4_K_XL-00001-of-00002.gguf', 'a/Half-UD-Q4_K_XL-00002-of-00002.gguf'],
    }));
    const { mm } = rig();
    const failed = failure(mm);
    await mm.resume('Half-UD-Q4_K_XL-00001-of-00002');
    await failed;
    urls = urls.filter((u) => u.includes('/resolve/'));
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('unsloth/Half-GGUF');
    expect(urls[0]).toContain('Half-UD-Q4_K_XL-00002-of-00002.gguf');
  });

  it('refuses to resume without a usable record — never made, origin unknown, or already finished — each for its own reason, and asks for nothing', async () => {
    fs.writeFileSync(path.join(cacheDir, 'Old-Q4_K_M.gguf.partial'), Buffer.alloc(10));
    fs.writeFileSync(path.join(cacheDir, 'Mystery-Q4_K_M.gguf.partial'), Buffer.alloc(10));
    fs.writeFileSync(path.join(cacheDir, 'Mystery-Q4_K_M.gguf.download.json'), manifestJson({ repo: null, files: ['Mystery-Q4_K_M.gguf'] }));
    fs.writeFileSync(path.join(cacheDir, 'Done-Q4_K_M.gguf'), Buffer.alloc(50));
    fs.writeFileSync(path.join(cacheDir, 'Done-Q4_K_M.gguf.download.json'), manifestJson({ files: ['a/Done-Q4_K_M.gguf'], completedAt: 2 }));   // the manifest outlives the download: completedAt is the test
    const { mm } = rig();
    await expect(mm.resume('Old-Q4_K_M')).rejects.toThrow(/where it came from/i);
    await expect(mm.resume('Mystery-Q4_K_M')).rejects.toThrow(/where it came from/i);
    await expect(mm.resume('Done-Q4_K_M')).rejects.toThrow(/already finished/i);
    expect(urls).toEqual([]);
  });

  it('resumes a vision download inside its folder and keeps the projector on the job', async () => {
    const folder = path.join(cacheDir, 'V-Q4_K_M');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'V-Q4_K_M.gguf.partial'), Buffer.alloc(10));
    fs.writeFileSync(path.join(folder, 'V-Q4_K_M.gguf.download.json'), manifestJson({
      repo: 'unsloth/V-GGUF', files: ['V-Q4_K_M.gguf'], totalSizeBytes: 50, visionFile: { path: 'mmproj-F16.gguf', size: 900, sha256: null },
    }));
    const { mm } = rig();
    const failed = failure(mm);
    await mm.resume('V-Q4_K_M');
    const err = await failed;
    // Dropping visionFile would send the remaining bytes FLAT, beside the folder that holds the rest.
    expect(err).toMatchObject({ totalBytes: 950, parts: 2 });
    expect(fs.existsSync(path.join(cacheDir, 'V-Q4_K_M.gguf.partial'))).toBe(false);
    expect(fs.existsSync(path.join(folder, 'V-Q4_K_M.gguf.partial'))).toBe(true);
  });

  it('adds the projector to a model already on disk: moves it into a folder, fetches ONLY the projector, and the row becomes vision-ready', async () => {
    const PROJECTOR = Buffer.from('an-eye-for-this-model');
    fs.writeFileSync(path.join(cacheDir, 'Eye-Q4_K_M.gguf'), Buffer.alloc(64));
    fs.writeFileSync(path.join(cacheDir, 'Eye-Q4_K_M.gguf.download.json'), manifestJson({
      repo: 'unsloth/Eye-GGUF', files: ['Eye-Q4_K_M.gguf'], totalSizeBytes: 64, completedAt: 2, visionFile: { path: 'mmproj-F16.gguf', size: PROJECTOR.length, sha256: null },
    }));
    // Anything but the projector 404s, so re-fetching the weights would fail the job loudly.
    const serving = (async (url: any) => {
      urls.push(String(url));
      if (!String(url).endsWith('mmproj-F16.gguf')) return new Response(null, { status: 404 });
      return new Response(new Blob([PROJECTOR]).stream(), { status: 200, headers: { 'content-length': String(PROJECTOR.length) } });
    }) as typeof fetch;
    const { mm, engine } = rig({ fetchImpl: serving, freeDiskBytes: 1_000_000_000 });
    const events: DownloadProgress[] = [];
    const settled = new Promise<DownloadProgress>((resolve) => {
      mm.on('download-progress', (p: DownloadProgress) => { events.push(p); if (p.state === 'done' || p.state === 'error') resolve(p); });
    });
    const { downloadId } = await mm.addVision('Eye-Q4_K_M');
    const last = await settled;
    expect(last).toMatchObject({ state: 'done', downloadId });
    // The SAME stream every other download uses, carrying the repo + quant the Local Models row matches on.
    expect(events.every((e) => e.repo === 'unsloth/Eye-GGUF' && e.quant === 'Q4_K_M')).toBe(true);
    expect(events.some((e) => e.state === 'downloading')).toBe(true);
    expect(urls).toEqual(['https://huggingface.co/unsloth/Eye-GGUF/resolve/main/mmproj-F16.gguf']);
    expect(fs.existsSync(path.join(cacheDir, 'Eye-Q4_K_M.gguf'))).toBe(false);       // no flat+folder pair for the engine to choose between
    expect(fs.readFileSync(path.join(cacheDir, 'Eye-Q4_K_M', 'mmproj-F16.gguf'))).toEqual(PROJECTOR);
    expect(fs.existsSync(path.join(cacheDir, 'Eye-Q4_K_M', 'Eye-Q4_K_M.gguf'))).toBe(true);
    expect((await engine.installedModels()).map((r) => [r.id, r.status, r.vision])).toEqual([['Eye-Q4_K_M', 'complete', 'ready']]);
  });
});

describe('resuming when the publisher has replaced the file', () => {
  it('takes the new checksum and drops the stale pieces when the publisher replaced the file', async () => {
    const names = ['Half-Q4_K_M-00001-of-00002.gguf', 'Half-Q4_K_M-00002-of-00002.gguf'];
    const fresh = Buffer.from('new contents');
    const sha = crypto.createHash('sha256').update(fresh).digest('hex');
    fs.writeFileSync(path.join(cacheDir, names[0]), 'old part one');
    fs.writeFileSync(path.join(cacheDir, `${names[1]}.partial`), 'old half');
    fs.writeFileSync(path.join(cacheDir, `${names[0]}.download.json`), JSON.stringify({
      v: 1, repo: 'o/Half-GGUF', quant: 'Q4_K_M', files: names, totalSizeBytes: 20,
      sha256ByFile: { [names[0]]: 'a'.repeat(64), [names[1]]: 'b'.repeat(64) }, startedAt: 1,
    }));
    const fetchImpl = (async (url: any) => String(url).includes('/tree/')
      ? new Response(JSON.stringify(names.map((p) => ({ type: 'file', path: p, size: fresh.length, lfs: { oid: sha } }))))
      : new Response(new Blob([fresh]).stream())) as typeof fetch;
    const mm = new ModelManager(home, new EngineManager(home, userData, 9999), userData, { fetchImpl, totalVramBytes: null });
    const settled = new Promise<DownloadProgress>((resolve) => {
      mm.on('download-progress', (p: DownloadProgress) => { if (p.state === 'error' || p.state === 'done') resolve(p); });
    });
    await mm.resume('Half-Q4_K_M-00001-of-00002');
    expect(await settled).toMatchObject({ state: 'done' });
    expect(names.map((n) => fs.readFileSync(path.join(cacheDir, n), 'utf8'))).toEqual(['new contents', 'new contents']);
  });

  it('does the same for a replaced vision file, leaving the finished model alone', async () => {
    const folder = path.join(cacheDir, 'S-Q4_K_M');
    fs.mkdirSync(folder, { recursive: true });
    const fresh = Buffer.from('new eyes');
    const sha = crypto.createHash('sha256').update(fresh).digest('hex');
    fs.writeFileSync(path.join(folder, 'S-Q4_K_M.gguf'), 'weights');
    fs.writeFileSync(path.join(folder, 'mmproj-F16.gguf.partial'), 'old');
    fs.writeFileSync(path.join(folder, 'S-Q4_K_M.gguf.download.json'), JSON.stringify({
      v: 1, repo: 'o/S-GGUF', quant: 'Q4_K_M', files: ['S-Q4_K_M.gguf'], totalSizeBytes: 7,
      sha256ByFile: { 'S-Q4_K_M.gguf': 'a'.repeat(64) },
      visionFile: { path: 'mmproj-F16.gguf', size: 9, sha256: 'c'.repeat(64) }, startedAt: 1,
    }));
    const fetchImpl = (async (url: any) => String(url).includes('/tree/')
      ? new Response(JSON.stringify([
        { type: 'file', path: 'S-Q4_K_M.gguf', size: 7, lfs: { oid: 'a'.repeat(64) } },
        { type: 'file', path: 'mmproj-F16.gguf', size: fresh.length, lfs: { oid: sha } },
      ]))
      : new Response(new Blob([fresh]).stream())) as typeof fetch;
    const mm = new ModelManager(home, new EngineManager(home, userData, 9999), userData, { fetchImpl, totalVramBytes: null });
    const settled = new Promise<DownloadProgress>((resolve) => {
      mm.on('download-progress', (p: DownloadProgress) => { if (p.state === 'error' || p.state === 'done') resolve(p); });
    });
    await mm.resume('S-Q4_K_M');
    expect(await settled).toMatchObject({ state: 'done' });
    expect(fs.readFileSync(path.join(folder, 'mmproj-F16.gguf'), 'utf8')).toBe('new eyes');
    expect(fs.readFileSync(path.join(folder, 'S-Q4_K_M.gguf'), 'utf8')).toBe('weights');
  });

  it('two presses of Resume on a replaced file do not delete the running download\'s own piece', async () => {
    const file = 'R-Q4_K_M.gguf';
    const fresh = Buffer.from('new contents');
    const sha = crypto.createHash('sha256').update(fresh).digest('hex');
    fs.writeFileSync(path.join(cacheDir, `${file}.partial`), 'old');
    fs.writeFileSync(path.join(cacheDir, `${file}.download.json`), JSON.stringify({
      v: 1, repo: 'o/R-GGUF', quant: 'Q4_K_M', files: [file], totalSizeBytes: 20,
      sha256ByFile: { [file]: 'a'.repeat(64) }, startedAt: 1,
    }));
    let listings = 0;
    let answerSecond!: () => void;
    let finishBody!: () => void;
    const fetchImpl = (async (url: any) => {
      if (String(url).includes('/tree/')) {
        if (++listings === 2) await new Promise<void>((r) => { answerSecond = r; });
        return new Response(JSON.stringify([{ type: 'file', path: file, size: fresh.length, lfs: { oid: sha } }]));
      }
      return new Response(new ReadableStream({
        start(c) { c.enqueue(fresh.subarray(0, 4)); finishBody = () => { c.enqueue(fresh.subarray(4)); c.close(); }; },
      }));
    }) as typeof fetch;
    const mm = new ModelManager(home, new EngineManager(home, userData, 9999), userData, { fetchImpl, totalVramBytes: null });
    const settled = new Promise<DownloadProgress>((resolve) => {
      mm.on('download-progress', (p: DownloadProgress) => { if (p.state === 'error' || p.state === 'done') resolve(p); });
    });
    const first = mm.resume('R-Q4_K_M');
    const second = mm.resume('R-Q4_K_M').catch(() => null);
    await first;
    const partial = path.join(cacheDir, `${file}.partial`);
    await vi.waitFor(() => expect(fs.readFileSync(partial, 'utf8')).toBe('new '));
    answerSecond?.();
    await second;
    finishBody();
    expect(await settled).toMatchObject({ state: 'done' });
  });

  // A phone can delete the model while Resume is still asking Hugging Face, before there is a download to cancel.
  it('does not download a model deleted while the file list was being read', async () => {
    const file = 'Gone-Q4_K_M.gguf';
    fs.writeFileSync(path.join(cacheDir, `${file}.partial`), 'half');
    fs.writeFileSync(path.join(cacheDir, `${file}.download.json`), JSON.stringify({
      v: 1, repo: 'o/Gone-GGUF', quant: 'Q4_K_M', files: [file], totalSizeBytes: 8,
      sha256ByFile: { [file]: 'a'.repeat(64) }, startedAt: 1,
    }));
    const asked: string[] = [];
    const engine = new EngineManager(home, userData, 9999);
    const fetchImpl = (async (url: any) => {
      asked.push(String(url));
      if (String(url).includes('/tree/')) await engine.deleteModel('Gone-Q4_K_M');
      return new Response('[]');
    }) as typeof fetch;
    const mm = new ModelManager(home, engine, userData, { fetchImpl, totalVramBytes: null });
    await expect(mm.resume('Gone-Q4_K_M')).rejects.toThrow(/deleted/);
    expect(asked.filter((u) => u.includes('/resolve/'))).toEqual([]);
  });
});

describe('a download that is running now', () => {
  const one = { quant: 'Q4_K_M', description: '', files: ['M-Q4_K_M.gguf'], totalSizeBytes: 100, sha256ByFile: {} };
  /** Sends ten bytes, then nothing until aborted. */
  const quiet = (async (_u: any, init?: any) => new Response(new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(10));
      init.signal.addEventListener('abort', () => c.error(new DOMException('Aborted', 'AbortError')));
    },
  }), { status: 200 })) as typeof fetch;

  function mk() {
    const engine = new EngineManager(home, userData, 9999);
    return { engine, mm: new ModelManager(home, engine, userData, { fetchImpl: quiet, totalVramBytes: null, freeDiskBytes: 1e12 }) };
  }

  it('is listed with its newest progress, even before its first byte is on disk', async () => {
    const { mm } = mk();
    const events: DownloadProgress[] = [];
    mm.on('download-progress', (p: DownloadProgress) => events.push(p));
    const { downloadId } = await mm.download('o/M-GGUF', one);
    // said at once, before any byte
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
    expect(events[0]).toMatchObject({ downloadId, state: 'downloading', receivedBytes: 0 });
    const [row] = await mm.installedModels();
    expect(row).toMatchObject({ id: 'M-Q4_K_M', status: 'unfinished', download: { downloadId, state: 'downloading' } });
    await mm.cancelFor('M-Q4_K_M');
    expect((await mm.installedModels())[0]?.download).toBeUndefined();
  });

  it('a download refused before its first byte stays listed as unfinished', async () => {
    const refused = (async () => new Response(null, { status: 403 })) as typeof fetch;
    const mm = new ModelManager(home, new EngineManager(home, userData, 9999), userData, { fetchImpl: refused, totalVramBytes: null, freeDiskBytes: 1e12 });
    const events: DownloadProgress[] = [];
    mm.on('download-progress', (p: DownloadProgress) => events.push(p));
    await mm.download('o/M-GGUF', one);
    await vi.waitFor(() => expect(events.at(-1)?.state).toBe('error'));
    const rows = await mm.installedModels();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ repo: 'o/M-GGUF', quant: 'Q4_K_M', status: 'unfinished' });
  });

  it('cancelFor stops the download and waits, so a delete leaves nothing behind', async () => {
    const { mm, engine } = mk();
    const events: DownloadProgress[] = [];
    mm.on('download-progress', (p: DownloadProgress) => events.push(p));
    // at once: no progress event has arrived yet
    await mm.download('o/M-GGUF', one);
    await mm.cancelFor('M-Q4_K_M');
    expect(events.at(-1)?.state).toBe('cancelled');
    await engine.deleteModel('M-Q4_K_M');
    expect(fs.readdirSync(cacheDir)).toEqual([]);
  });
});

describe('downloading into a folder the person added (an external drive)', () => {
  let drive: string;
  beforeEach(() => { drive = path.join(root, 'SanDisk'); fs.mkdirSync(drive); });
  const half = (where: string, id: string) => {
    fs.mkdirSync(where, { recursive: true });
    fs.writeFileSync(path.join(where, `${id}.gguf.partial`), Buffer.alloc(10));
    fs.writeFileSync(path.join(where, `${id}.gguf.download.json`), manifestJson({ repo: `o/${id}-GGUF`, files: [`${id}.gguf`] }));
  };
  const has = (...p: string[]) => fs.existsSync(path.join(...p));

  it('goes to This computer until a folder is chosen, then writes into the chosen folder', async () => {
    const { mm } = rig();
    await mm.addFolder(drive);
    const failed = (id: string) => new Promise<void>((r) => mm.on('download-progress', (p: DownloadProgress) => { if (p.downloadId === id && p.state === 'error') r(); }));
    const a = await mm.download('o/A-GGUF', quant('A-Q4_K_M.gguf'));
    await failed(a.downloadId);
    expect(has(cacheDir, 'A-Q4_K_M.gguf.download.json')).toBe(true);
    expect(has(drive, 'A-Q4_K_M.gguf.download.json')).toBe(false);
    await mm.setDownloadFolder(drive);
    const b = await mm.download('o/B-GGUF', quant('B-Q4_K_M.gguf'));
    await failed(b.downloadId);
    expect(has(drive, 'B-Q4_K_M.gguf.download.json')).toBe(true);
    expect(has(cacheDir, 'B-Q4_K_M.gguf.download.json')).toBe(false);
  });

  it('refuses plainly when the chosen drive is unplugged or an empty leftover mount point, and writes nothing on the computer', async () => {
    // An unmounted fstab-style mount point is still a directory, so "is a directory" alone let the download write onto the system disk.
    // Forward slashes: the app compares the folder that way (Windows CI, 2026-12-09).
    const escaped = root.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const leftover = rig({ mountContainer: new RegExp(`^${escaped}$`) }).mm;
    await leftover.addFolder(drive); await leftover.setDownloadFolder(drive);
    const msg = await leftover.download('o/A-GGUF', quant('A-Q4_K_M.gguf')).catch((e: Error) => e.message);
    expect(msg).toMatch(/"SanDisk"/);
    expect(fs.readdirSync(drive)).toEqual([]);

    const { mm } = rig();                                // same saved settings: the drive is already chosen
    fs.renameSync(drive, `${drive}.unplugged`);
    await expect(mm.download('o/A-GGUF', quant('A-Q4_K_M.gguf'))).rejects.toThrow(/"SanDisk"/);
    expect(fs.existsSync(drive)).toBe(false);          // the missing mount point was not re-created on the system disk
    expect(urls).toEqual([]);
  });

  it('refuses a model already installed in another folder, and judges free space on the DRIVE it will write to', async () => {
    // The drive holds Dup; downloads still go to This computer, so a second copy there would be unseen.
    fs.writeFileSync(path.join(drive, 'Dup-Q4_K_M.gguf'), Buffer.alloc(4));
    const { mm } = rig({ freeDiskBytes: 50 });
    await mm.addFolder(drive);
    await expect(mm.download('o/Dup-GGUF', quant('Dup-Q4_K_M.gguf'))).rejects.toThrow(/SanDisk/);   // names where the copy already is
    expect(has(cacheDir, 'Dup-Q4_K_M.gguf.download.json')).toBe(false);
    await mm.setDownloadFolder(drive);
    await expect(mm.download('o/Big-GGUF', quant('Big-Q4_K_M.gguf', 10 * GB))).rejects.toThrow(/space|free/i);
    expect(urls).toEqual([]);
  });

  it('resumes where the half-finished file IS (root or sub-folder), not where new downloads go, leaving nothing stranded', async () => {
    const sub = path.join(drive, 'organised', 'qwen');
    half(drive, 'Half-Q4_K_M');
    half(sub, 'Deep-Q4_K_M');
    const { mm } = rig();
    await mm.addFolder(drive);                          // new downloads still point at This computer
    for (const id of ['Half-Q4_K_M', 'Deep-Q4_K_M']) {
      const failed = failure(mm);                       // listen BEFORE resuming: the failing fetch can finish first
      await mm.resume(id);
      await failed;
    }
    expect(has(cacheDir, 'Half-Q4_K_M.gguf.download.json')).toBe(false);
    expect(has(drive, 'Half-Q4_K_M.gguf.download.json')).toBe(true);
    expect(has(sub, 'Deep-Q4_K_M.gguf.download.json')).toBe(true);
    expect(has(drive, 'Deep-Q4_K_M.gguf.download.json')).toBe(false);
    expect(has(drive, 'Deep-Q4_K_M.gguf.partial')).toBe(false);
  });

  it('a folder cannot be removed while a download is writing into it', async () => {
    let release: () => void = () => {};
    // The download starts fetching a moment AFTER download() returns; releasing before then released
    // nothing and left the fetch hanging past the test.
    let fetched: () => void = () => {};
    const fetchStarted = new Promise<void>((r) => { fetched = r; });
    const slow = (() => new Promise<Response>((r) => { release = () => r(new Response(null, { status: 500 })); fetched(); })) as typeof fetch;
    const { mm } = rig({ fetchImpl: slow });
    await mm.addFolder(drive); await mm.setDownloadFolder(drive);
    const { downloadId } = await mm.download('o/Slow-GGUF', quant('Slow-Q4_K_M.gguf'));
    await expect(mm.removeFolder(drive)).rejects.toThrow(/writing/);
    // WHY wait for it to stop: ending the test straight after cancel left the download still writing while
    // the shared teardown deleted the folder (ENOTEMPTY under load). Wait on its own last event.
    const stopped = new Promise<void>((r) => mm.on('download-progress', (p: DownloadProgress) => {
      if (p.state === 'cancelled' || p.state === 'error' || p.state === 'done') r();
    }));
    await fetchStarted;
    mm.cancel(downloadId); release();
    await stopped;
  });
});

describe('the memory estimate uses what the engine really gets', () => {
  // WHY: the fit badge must count the same key cache the engine is started with. Compression is OFF by
  // default, so an absent switch must read off on BOTH sides, or every model reads as fitting in half
  // the memory it needs.
  it.each([undefined, true, false] as const)('the estimate and the engine agree on cache compression when the switch is %s', async (stored) => {
    if (stored !== undefined) await updateEngineConfig(home, { speed: { compress: stored ? 'half' : 'off' } } as any);
    const engine = new EngineManager(home, userData, 9999);
    const mm = new ModelManager(home, engine, userData, { fetchImpl: recordingFetch, totalVramBytes: null });
    const spawnsCompressed = (engine as any).spawnConfig().speed?.compress === 'half';
    expect((mm as any).cacheTypes().k).toBe(spawnsCompressed ? 'q8_0' : 'f16');
    expect(spawnsCompressed).toBe(stored === true);
  });

  describe('which graphics-memory figure the fit is scored against', () => {
    const GIB = 1024 ** 3;
    // The engine's device list as written at install time: 84 GiB, from before a kernel setting raised
    // the chip's share of a shared-memory laptop.
    const STALE = [{ backend: 'Vulkan0', name: 'AMD Radeon 8060S', totalMiB: 86016, isGpu: true }];
    function withDevices(opts: Record<string, unknown>) {
      const engine = new EngineManager(home, userData, 9999);
      vi.spyOn(engine, 'installedDevices').mockReturnValue(STALE);
      return new ModelManager(home, engine, userData, { fetchImpl: recordingFetch, totalMemBytes: 121.5 * GIB, ...opts } as any);
    }

    it("uses today's shared-memory reading over the engine's install-time record", async () => {
      const mm = withDevices({ totalVramBytes: 116 * GIB, vramIsShared: true, vramIsLiveReading: true });
      const pool = await (mm as any).pool();
      expect(pool.poolBytes).toBe(116 * GIB);
      expect(pool.isShared).toBe(true);
    });

    it("keeps the engine's record when the probe's figure is not a live reading (an estimate)", async () => {
      const mm = withDevices({ totalVramBytes: 85 * GIB, vramIsShared: true });
      expect((await (mm as any).pool()).poolBytes).toBe(86016 * 1024 * 1024);
    });
  });
});

describe('asking whether a model fits in memory', () => {
  const GBS = { totalMemBytes: 16 * GB, availableMemBytes: 4 * GB };

  it('counts the projector once, reads the header from the model\'s real folder (exact, never "up to"), and ignores a draft file beside it', async () => {
    // Header read from the wrong path silently turns every estimate into a ceiling.
    const folder = path.join(cacheDir, 'V-Q4_K_M');
    sparse(path.join(folder, 'V-Q4_K_M.gguf'), 4 * GB, miniGguf());
    sparse(path.join(folder, 'mmproj-F16.gguf'), GB);
    plantEngine();
    const own = (await rig(GBS).mm.memoryCheck('V-Q4_K_M')).headline;
    expect(own).not.toContain('up to');
    expect(own).toMatch(/4\.3 GB model[^.]*1\.1 GB vision/);

    // A model on an external drive: header read from the DRIVE, projector once, speculative-decoding draft file not a second model.
    const sub = path.join(root, 'SanDisk', 'qwen27');
    sparse(path.join(sub, 'Q27-UD-Q8_K_XL.gguf'), 4 * GB, miniGguf());
    sparse(path.join(sub, 'mmproj-F16.gguf'), GB);
    sparse(path.join(sub, 'Q27-DFlash2-Q4_K_M.gguf'), 2 * GB);
    const { mm } = rig(GBS);
    await mm.addFolder(path.join(root, 'SanDisk'));
    const drive = (await mm.memoryCheck('Q27-UD-Q8_K_XL')).headline;
    expect(drive).not.toContain('up to');
    expect(drive).toMatch(/4\.3 GB model[^.]*1\.1 GB vision/);
    expect(drive).toMatch(/0\.0 GB already loaded/);
  });

  it("counts an installed model's bigger projector, and a RESIDENT model's projector in what is already loaded", async () => {
    // A projector is loaded WITH its model and reaches 2.6 GB on Qwen2.5-Omni: leaving it out says a model fits when it does not.
    // WHY exactly 1e9 bytes: the headline is 1000-based GB to one decimal, so 1024-based rounded 1.0 or 1.1 by luck.
    sparse(path.join(cacheDir, 'R-Q4_K_M', 'R-Q4_K_M.gguf'), 3 * GB);
    sparse(path.join(cacheDir, 'R-Q4_K_M', 'mmproj-F16.gguf'), 1e9);
    sparse(path.join(cacheDir, 'V-Q4_K_M', 'V-Q4_K_M.gguf'), 4 * GB);
    sparse(path.join(cacheDir, 'V-Q4_K_M', 'mmproj-F16.gguf'), 2 * GB);
    plantEngine();
    const { mm } = rig({ totalMemBytes: 64 * GB, availableMemBytes: 4 * GB, live: [
      { id: 'R-Q4_K_M', sizeBytes: 3 * GB, loaded: true }, { id: 'V-Q4_K_M', sizeBytes: 4 * GB, loaded: false }] });
    const loadedGb = (h: string) => Number(/([\d.]+) GB already loaded/.exec(h)![1]);
    const check = await mm.memoryCheck('V-Q4_K_M');
    expect(check.headline).toMatch(/4\.3 GB model[^.]*2\.1 GB vision/);
    const withProjector = loadedGb(check.headline);
    fs.rmSync(path.join(cacheDir, 'R-Q4_K_M', 'mmproj-F16.gguf'));
    // Exact delta: the absolute figure also carries an estimated KV cache.
    expect(withProjector - loadedGb((await mm.memoryCheck('V-Q4_K_M')).headline)).toBeCloseTo(1.0, 5);
  });

  it('a model already in memory is not warned about', async () => {
    plantEngine();
    fs.writeFileSync(path.join(cacheDir, 'M-Q4_K_M.gguf'), miniGguf());
    const { mm } = rig({ totalMemBytes: 8 * GB, availableMemBytes: 1 * GB, live: [{ id: 'M-Q4_K_M', sizeBytes: 8 * GB, loaded: true }] });
    expect((await mm.memoryCheck('M-Q4_K_M')).verdict).toBe('ok');
  });

  describe('and remembering "don\'t warn me about this model again"', () => {
    // The promise is made AT ONE CONTEXT LENGTH: the same model at four times the context needs about four
    // times the memory, so it cannot outlive a change to that length (the model's own, or the engine default).
    const dismissedAt = (contextLength: number) => ({ at: 1_757_000_000_000, contextLength });
    const settings = (id: string, entry: unknown) => updateEngineConfig(home, { models: { [id]: entry } } as any);
    // Only the header is written (padding to 8 GB is free on Linux but 3 s on Windows); the model is scored at the size liveModels reports.
    const plant = (id: string) => fs.writeFileSync(path.join(cacheDir, `${id}.gguf`), miniGguf());
    /** Plenty of memory in total but little free: the `tight` tier, the ONLY verdict anyone may dismiss. Rebuilt per call because settings are read at each check. */
    const check = (ids: string[], id: string, o: Opts = {}) => {
      plantEngine();
      return rig({ totalMemBytes: 64 * GB, availableMemBytes: 4 * GB, live: ids.map((i) => ({ id: i, sizeBytes: 8 * GB, loaded: false })), ...o }).mm.memoryCheck(id);
    };

    it('a dismissal at the default context silences the warning at that context — and only for that model', async () => {
      plant('M-Q4_K_M'); plant('B-Q4_K_M');
      expect((await check(['M-Q4_K_M'], 'M-Q4_K_M')).verdict).toBe('tight');       // the fixture really does warn
      await settings('M-Q4_K_M', { memoryWarningDismissed: dismissedAt(DEFAULT_CONTEXT_SIZE) });
      const after = await check(['M-Q4_K_M', 'B-Q4_K_M'], 'M-Q4_K_M');
      expect(after).toMatchObject({ verdict: 'ok', headline: '' });                // hidden, not emptied of text elsewhere
      expect((await check(['M-Q4_K_M', 'B-Q4_K_M'], 'B-Q4_K_M')).verdict).toBe('tight');
    });

    it("asks again when the context moves — the ENGINE-WIDE one (the model's own setting unchanged) or the model's own", async () => {
      plant('M-Q4_K_M');
      await settings('M-Q4_K_M', { contextLength: null, memoryWarningDismissed: dismissedAt(DEFAULT_CONTEXT_SIZE) });
      expect((await check(['M-Q4_K_M'], 'M-Q4_K_M')).verdict).toBe('ok');
      await updateEngineConfig(home, { contextSize: 131072 });
      const raised = await check(['M-Q4_K_M'], 'M-Q4_K_M');
      // Still the same tier, scored at the NEW length — not a hard block that would pass for another reason.
      expect(raised.verdict).toBe('tight');
      expect(raised.headline).toContain('128k');

      await settings('M-Q4_K_M', { contextLength: 32768, memoryWarningDismissed: dismissedAt(32768) });
      expect((await check(['M-Q4_K_M'], 'M-Q4_K_M')).verdict).toBe('ok');
      await settings('M-Q4_K_M', { contextLength: 131072, memoryWarningDismissed: dismissedAt(32768) });
      expect((await check(['M-Q4_K_M'], 'M-Q4_K_M')).verdict).toBe('tight');
    });

    it('never silences a too-large model, and a record missing either half is no dismissal at all', async () => {
      plant('H-Q4_K_M');
      await settings('H-Q4_K_M', { memoryWarningDismissed: dismissedAt(DEFAULT_CONTEXT_SIZE) });
      // 8 GB of weights on an 8 GB machine: a hard block, which a dismissal must not reach.
      expect((await check(['H-Q4_K_M'], 'H-Q4_K_M', { totalMemBytes: 8 * GB, availableMemBytes: GB })).verdict).toBe('too-large');

      plant('M-Q4_K_M');
      // config.json is a plain file a person can edit: a record that cannot answer "same length?" means ask again.
      for (const record of [{ contextLength: 32768 }, { at: 1_757_000_000_000 }, 1_757_000_000_000, { at: 1_757_000_000_000, contextLength: 0 }, null]) {
        await settings('M-Q4_K_M', { memoryWarningDismissed: record });
        expect((await check(['M-Q4_K_M'], 'M-Q4_K_M')).verdict, JSON.stringify(record)).toBe('tight');
      }
      await settings('M-Q4_K_M', { memoryWarningDismissed: dismissedAt(DEFAULT_CONTEXT_SIZE) });   // positive control: the same fixture, well-formed
      expect((await check(['M-Q4_K_M'], 'M-Q4_K_M')).verdict).toBe('ok');
    });
  });
});

// ── Giving models downloaded before records existed a known publisher ────────────────────────────
// Hashes are REAL (node's crypto over the fixture files, as the shipping code computes them); the
// publisher pairs were measured against the live Hugging Face API on 2026-09-05.

const MMPROJ = { path: 'mmproj-F16.gguf', size: 900, sha256: null };
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const hashOnDisk = (file: string) => sha(fs.readFileSync(path.join(cacheDir, file)));

function option(o: { quant: string; files: string[]; totalSizeBytes: number; sha256?: string | null; visionFile?: typeof MMPROJ }): QuantOption {
  const { sha256 = null, ...rest } = o;
  // Only the FIRST file's hash is ever read (the part on disk); Hugging Face leaves the rest null for non-LFS files.
  return { description: '', sha256ByFile: Object.fromEntries(o.files.map((f, i) => [f, i === 0 ? sha256 : null])), ...rest };
}
/** Plant a published .gguf and return the candidate row the cache scan would produce. `fill` makes same-size files differ in content. */
function plant(fileName: string, bytes: number, fill = 0, parts = 1): BackfillCandidate {
  fs.writeFileSync(path.join(cacheDir, fileName), Buffer.alloc(bytes, fill));
  return { dir: cacheDir, firstFileName: fileName, parts, bytesPublished: bytes };
}
interface Spec {
  curated?: CuratedModel[]; hits?: string[]; trees?: Record<string, QuantOption[]>;
  searchFails?: boolean; treeFails?: string[]; gate?: Promise<unknown>; now?: number;
}
/** Answers to the questions the backfill asks, with a call record. `maxConcurrent` proves the pass is sequential. */
function fakeLookups(spec: Spec) {
  const calls = { curated: 0, search: [] as string[], trees: [] as string[], maxConcurrent: 0 };
  let live = 0;
  const answer = async <T>(produce: () => T): Promise<T> => {
    live += 1;
    calls.maxConcurrent = Math.max(calls.maxConcurrent, live);
    try { await (spec.gate ?? Promise.resolve()); return produce(); } finally { live -= 1; }
  };
  const look: BackfillLookups = {
    curated: async () => { calls.curated += 1; return answer(() => spec.curated ?? []); },
    search: async (q) => {
      calls.search.push(q);
      return answer(() => {
        if (spec.searchFails) throw new Error('Hugging Face search is not reachable right now.');
        return (spec.hits ?? []).map((repo, i) => ({ repo, downloads: 1000 - i, likes: 0 }));
      });
    },
    quantOptions: async (repo) => {
      calls.trees.push(repo);
      return answer(() => {
        if (spec.treeFails?.includes(repo)) throw new Error('Could not list the files.');
        return spec.trees?.[repo] ?? [];
      });
    },
    now: () => spec.now ?? 1_700_000_000_000,
  };
  return { look, calls };
}
async function runPass(look: BackfillLookups, candidates: BackfillCandidate[]): Promise<void> {
  const backfill = new ManifestBackfill(look);
  backfill.kick(candidates);
  await backfill.whenIdle();
}
const repoOf = (c: BackfillCandidate) => readManifest(cacheDir, c.firstFileName)?.repo;

describe('finding where an old download came from — a wrong publisher is impossible', () => {
  // ggml-org and lmstudio-community publish 'gemma-4-E2B-it-Q8_0.gguf' at the IDENTICAL byte count with different
  // content and projectors: filename, quant, parts and size all pass for BOTH. Only the hash tells them apart.
  const SHARED = 4_967_497_152;
  const GGML = 'ggml-org/gemma-4-E2B-it-GGUF';
  const LMSTUDIO = 'lmstudio-community/gemma-4-E2B-it-GGUF';
  const FILE = 'gemma-4-E2B-it-Q8_0.gguf';
  const theirs = sha(Buffer.alloc(64, 0xb2));
  const both = (mine: string, other: string) => ({
    [GGML]: [option({ quant: 'Q8_0', files: [FILE], totalSizeBytes: SHARED, sha256: mine, visionFile: MMPROJ })],
    [LMSTUDIO]: [option({ quant: 'Q8_0', files: [FILE], totalSizeBytes: SHARED, sha256: other, visionFile: { path: 'mmproj-F16.gguf', size: 986_833_248, sha256: null } })],
  });
  const own = () => { const c = plant(FILE, 64, 0xa1); c.bytesPublished = SHARED; return c; };   // the real file is 5 GB; only its size matters

  it('picks the account whose bytes these ARE (not the first listed) and takes that account\'s projector', async () => {
    const c = own();
    await runPass(fakeLookups({ hits: [LMSTUDIO, GGML], trees: both(hashOnDisk(FILE), theirs) }).look, [c]);
    expect(readManifest(cacheDir, FILE)).toMatchObject({ repo: GGML, visionFile: MMPROJ });
  });

  it.each([
    ['the true publisher is not among the results', [LMSTUDIO], false],
    ['two accounts publish byte-identical copies', [LMSTUDIO, GGML], true],
  ])('writes NO repo when %s', async (_n, hits, mirrors) => {
    const c = own();
    const { look, calls } = fakeLookups({ hits, trees: both(hashOnDisk(FILE), mirrors ? hashOnDisk(FILE) : theirs) });
    await runPass(look, [c]);
    expect(calls.trees).toEqual(hits);
    expect(readManifest(cacheDir, FILE)).toMatchObject({ repo: null });
    expect(readManifest(cacheDir, FILE)?.visionFile).toBeUndefined();
  });

  it('refuses a repo that states no hash for its file', async () => {
    const c = plant(FILE, 64, 0xa1);
    await runPass(fakeLookups({ hits: [GGML], trees: { [GGML]: [option({ quant: 'Q8_0', files: [FILE], totalSizeBytes: 64, sha256: null, visionFile: MMPROJ })] } }).look, [c]);
    expect(repoOf(c)).toBeNull();
  });
});

describe('finding where an old download came from — the cheap filters, before anything is read', () => {
  it('reads each curated repo down to the stem its own files carry', () => {
    expect(curatedRepoStem('unsloth/gemma-4-12b-it-GGUF')).toBe('gemma-4-12b-it');
    expect(curatedRepoStem('unsloth/Qwen3.5-122B-A10B-GGUF')).toBe('Qwen3.5-122B-A10B');
    for (const m of SHIPPED_CURATED) {
      const stem = curatedRepoStem(m.hfRepo);
      expect(stem, m.hfRepo).not.toMatch(/-GGUF$/i);
      expect(parseGgufName(`${stem}-${m.quantDefault}.gguf`), m.hfRepo).toMatchObject({ base: stem, quant: m.quantDefault });
    }
  });

  it('a curated model PROVED to come from its listed repo resolves with no search, dated by the file, not the clock', async () => {
    const file = 'gemma-4-12b-it-UD-Q4_K_XL.gguf';
    const c = plant(file, 120);
    const { look, calls } = fakeLookups({
      curated: SHIPPED_CURATED, searchFails: true,       // any search at all fails loudly
      trees: { 'unsloth/gemma-4-12b-it-GGUF': [option({ quant: 'UD-Q4_K_XL', files: [file], totalSizeBytes: 120, sha256: hashOnDisk(file), visionFile: MMPROJ })] },
    });
    await runPass(look, [c]);
    expect(calls.search).toEqual([]);
    expect(calls.trees).toEqual(['unsloth/gemma-4-12b-it-GGUF']);
    const got = readManifest(cacheDir, file);
    expect(got).toMatchObject({ repo: 'unsloth/gemma-4-12b-it-GGUF', quant: 'UD-Q4_K_XL', visionFile: MMPROJ });
    expect(got?.repoCheckedAt).toBeUndefined();          // settled; nothing to re-ask
    expect(got?.completedAt).toBe(Math.round(fs.statSync(path.join(cacheDir, file)).mtimeMs));
  });

  it('a curated repo that is only PLAUSIBLE is arbitrated by the search, so the hash rule has no hole where the list has an entry', async () => {
    const file = 'gemma-4-12b-it-UD-Q4_K_XL.gguf';
    const c = plant(file, 120, 0xc3);
    const { look, calls } = fakeLookups({
      curated: SHIPPED_CURATED, hits: ['someone-else/gemma-4-12b-it-GGUF'],
      trees: {
        'unsloth/gemma-4-12b-it-GGUF': [option({ quant: 'UD-Q4_K_XL', files: [file], totalSizeBytes: 120, sha256: sha(Buffer.alloc(120, 0xd4)), visionFile: MMPROJ })],
        'someone-else/gemma-4-12b-it-GGUF': [option({ quant: 'UD-Q4_K_XL', files: [file], totalSizeBytes: 120, sha256: hashOnDisk(file), visionFile: MMPROJ })],
      },
    });
    await runPass(look, [c]);
    expect(calls.search).toEqual(['gemma-4-12b-it']);
    expect(repoOf(c)).toBe('someone-else/gemma-4-12b-it-GGUF');
  });

  it('a model the curated list does not name falls through to exactly ONE search', async () => {
    const c = plant('Qwen3.5-2B-Q8_0.gguf', 240);       // the list carries Qwen3.5 2B, but at another quant
    const { look, calls } = fakeLookups({
      curated: SHIPPED_CURATED, hits: ['unsloth/Qwen3.5-2B-GGUF'],
      trees: { 'unsloth/Qwen3.5-2B-GGUF': [option({ quant: 'Q8_0', files: ['Qwen3.5-2B-Q8_0.gguf'], totalSizeBytes: 240, sha256: hashOnDisk('Qwen3.5-2B-Q8_0.gguf'), visionFile: MMPROJ })] },
    });
    await runPass(look, [c]);
    expect(calls.search).toEqual(['Qwen3.5-2B']);
    expect(repoOf(c)).toBe('unsloth/Qwen3.5-2B-GGUF');
  });

  // Each repo below matches the file on everything EXCEPT the one thing that refuses it.
  it.each([
    ['the quant must match WHOLE, never as part of another', 'Qwen3.8-27B-Q8_0.gguf', 300, 1, [
      { quant: 'UD-Q8_K_XL', files: ['Qwen3.8-27B-Q8_0.gguf'] }, { quant: 'Q8_0_L', files: ['Qwen3.8-27B-Q8_0.gguf'] }]],
    ['a repo that renamed the file is not the file the person has', 'Qwen3.5-9B-Q8_0.gguf', 500, 1, [
      { quant: 'Q8_0', files: ['Qwen3.5-9B-instruct-Q8_0.gguf'] }]],
    ['a different NUMBER of parts is refused', 'Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf', 400, 4, [
      { quant: 'UD-Q4_K_XL', files: [1, 2, 3].map((n) => `Qwen3.8-Flash-Next-UD-Q4_K_XL-0000${n}-of-00004.gguf`) }]],
  ])('%s', async (_n, file, size, parts, listed) => {
    const c = plant(file, size, 0, parts);
    const hash = hashOnDisk(file);
    const stem = parseGgufName(file)!.base;
    const options = listed.map((l) => option({ ...l, totalSizeBytes: size, sha256: hash }));
    await runPass(fakeLookups({ hits: [`x/${stem}-GGUF`], trees: { [`x/${stem}-GGUF`]: options } }).look, [c]);
    expect(readManifest(cacheDir, file)).toMatchObject({ repo: null });
  });

  it('never reads a file whose size already rules the candidate out (the read would be gigabytes)', async () => {
    // The only way to see the gate: make reading IMPOSSIBLE. A hashed hopeless candidate throws — a lookup that could
    // not finish, so nothing is written and the model is retried forever. With the gate it is a clean, determinate miss.
    const c = plant('Qwen3.5-2B-Q8_0.gguf', 240);
    fs.rmSync(path.join(cacheDir, c.firstFileName));
    const { look } = fakeLookups({ hits: ['x/Qwen3.5-2B-GGUF'], trees: { 'x/Qwen3.5-2B-GGUF': [option({ quant: 'Q8_0', files: ['Qwen3.5-2B-Q8_0.gguf'], totalSizeBytes: 999_999, sha256: 'a'.repeat(64) })] } });
    await runPass(look, [c]);
    expect(readManifest(cacheDir, c.firstFileName)).toMatchObject({ repo: null, quant: 'Q8_0' });
  });

  it('a split set that resolves to nothing still records every part; a filename with no readable quant is left completely alone', async () => {
    const c = plant('Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf', 400, 0, 4);
    const first = fakeLookups({ hits: [] });
    await runPass(first.look, [c]);
    expect(first.calls.search).toEqual(['Qwen3.8-Flash-Next']);
    expect(readManifest(cacheDir, c.firstFileName)).toMatchObject({
      repo: null, quant: 'UD-Q4_K_XL', totalSizeBytes: 400,
      files: [1, 2, 3, 4].map((n) => `Qwen3.8-Flash-Next-UD-Q4_K_XL-0000${n}-of-00004.gguf`),
    });
    const junk = plant('some-random-download.gguf', 50);
    const second = fakeLookups({ curated: SHIPPED_CURATED, hits: ['a/b'] });
    await runPass(second.look, [junk]);
    expect(second.calls.curated).toBe(0);
    expect(second.calls.search).toEqual([]);
    expect(fs.existsSync(manifestPathFor(cacheDir, junk.firstFileName))).toBe(false);
  });
});

describe('finding where an old download came from — what is permanent and what is retried', () => {
  it('a search that FAILS writes nothing at all, and the next app run tries again and succeeds', async () => {
    const c = plant('gemma-4-E2B-it-Q8_0.gguf', 80);
    const offline = fakeLookups({ curated: SHIPPED_CURATED, searchFails: true });
    await runPass(offline.look, [c]);
    expect(offline.calls.search).toEqual(['gemma-4-E2B-it']);
    // NOT a miss: a manifest here would be "we looked and could not find it", written because the network failed.
    expect(fs.existsSync(manifestPathFor(cacheDir, c.firstFileName))).toBe(false);
    const online = fakeLookups({
      curated: SHIPPED_CURATED, hits: ['unsloth/gemma-4-E2B-it-GGUF'],
      trees: { 'unsloth/gemma-4-E2B-it-GGUF': [option({ quant: 'Q8_0', files: [c.firstFileName], totalSizeBytes: 80, sha256: hashOnDisk(c.firstFileName), visionFile: MMPROJ })] },
    });
    await runPass(online.look, [c]);
    expect(readManifest(cacheDir, c.firstFileName)).toMatchObject({ repo: 'unsloth/gemma-4-E2B-it-GGUF', visionFile: MMPROJ });
  });

  it('a repo listing that fails mid-pass abandons that model rather than calling it a miss', async () => {
    const c = plant('gpt-oss-20b-MXFP4.gguf', 300);
    const { look } = fakeLookups({
      hits: ['unsloth/gpt-oss-20b-GGUF', 'other/gpt-oss-20b-GGUF'], treeFails: ['other/gpt-oss-20b-GGUF'],
      trees: { 'unsloth/gpt-oss-20b-GGUF': [option({ quant: 'MXFP4', files: [c.firstFileName], totalSizeBytes: 300, sha256: hashOnDisk(c.firstFileName) })] },
    });
    await runPass(look, [c]);
    // One repo proved it holds these bytes, but the other could not be checked, so a byte-identical rival cannot be ruled out.
    expect(readManifest(cacheDir, c.firstFileName)).toBeNull();
  });

  it('a failed lookup is not retried for the rest of the app run, and a second kick during a pass is ignored', async () => {
    const c = plant('Qwen3.5-2B-Q8_0.gguf', 240);
    const failing = fakeLookups({ searchFails: true });
    const backfill = new ManifestBackfill(failing.look);
    backfill.kick([c]); await backfill.whenIdle();
    backfill.kick([c]); await backfill.whenIdle();       // the screen re-opening must not hammer Hugging Face once per render
    expect(failing.calls.search).toEqual(['Qwen3.5-2B']);

    const cs = [plant('Qwen3.5-9B-Q8_0.gguf', 20), plant('Qwen3.6-35B-A3B-UD-Q6_K_XL.gguf', 30)];
    let release = () => { /* replaced below */ };
    const gate = new Promise<void>((r) => { release = r; });
    const gated = fakeLookups({ hits: [], gate });
    const b2 = new ManifestBackfill(gated.look);
    b2.kick(cs); b2.kick(cs);
    release();
    await b2.whenIdle();
    expect(gated.calls.search).toEqual(['Qwen3.5-9B', 'Qwen3.6-35B-A3B']);   // all done, each once, and never two lookups at once
    expect(gated.calls.maxConcurrent).toBe(1);
  });

  it('dates a successful miss, and calls it stale only after a month', () => {
    const miss: DownloadManifest = { v: 1, repo: null, quant: 'Q8_0', files: ['M-Q8_0.gguf'], totalSizeBytes: 10, sha256ByFile: {}, startedAt: 1, completedAt: 1, repoCheckedAt: 1_000 * DAY };
    expect(isStaleBackfillMiss(miss, 1_000 * DAY + 29 * DAY)).toBe(false);
    expect(isStaleBackfillMiss(miss, 1_000 * DAY + 31 * DAY)).toBe(true);
    expect(isStaleBackfillMiss({ ...miss, repoCheckedAt: undefined }, 1_000 * DAY)).toBe(true);     // undated: asked again at the first chance
    expect(isStaleBackfillMiss({ ...miss, repo: 'a/b' }, 9_999 * DAY)).toBe(false);                 // a resolved record is never re-asked
    expect(isStaleBackfillMiss({ ...miss, completedAt: undefined }, 9_999 * DAY)).toBe(false);      // an unfinished download has bytes still coming
  });
});

describe('opening Local Models runs the backfill without ever holding the list up', () => {
  const engineWith = (look: BackfillLookups) => new EngineManager(home, userData, 9999, { backfillLookups: look });
  const plantRaw = (file: string, bytes: number, fill = 0) => fs.writeFileSync(path.join(cacheDir, file), Buffer.alloc(bytes, fill));
  const settle = async (mgr: EngineManager) => { await mgr.installedModels(); await mgr.backfillIdle(); };

  it('answers the list before the backfill has asked anything, so a slow Hugging Face can never hold it up', async () => {
    plantRaw('Qwen3.5-2B-Q8_0.gguf', 240);
    let release = () => { /* replaced below */ };
    const gate = new Promise<void>((r) => { release = r; });
    const { look, calls } = fakeLookups({ gate, searchFails: true });
    const mgr = engineWith(look);
    expect(await mgr.installedModels()).toHaveLength(1);       // would hang on the gate if the list waited for the pass
    expect(calls.curated).toBe(0);
    release();
    await mgr.backfillIdle();
  });

  it('gives a pre-feature download its publisher and its "Add vision", and never looks it up twice', async () => {
    plantRaw('gemma-4-E2B-it-Q8_0.gguf', 80, 0x7f);
    const { look, calls } = fakeLookups({
      curated: SHIPPED_CURATED, hits: ['unsloth/gemma-4-E2B-it-GGUF'],
      trees: { 'unsloth/gemma-4-E2B-it-GGUF': [option({ quant: 'Q8_0', files: ['gemma-4-E2B-it-Q8_0.gguf'], totalSizeBytes: 80, sha256: hashOnDisk('gemma-4-E2B-it-Q8_0.gguf'), visionFile: MMPROJ })] },
    });
    const mgr = engineWith(look);
    expect(await mgr.installedModels()).toEqual([expect.objectContaining({ id: 'gemma-4-E2B-it-Q8_0', status: 'complete', repo: null, vision: 'none', visionBytes: null })]);
    await mgr.backfillIdle();
    expect(await mgr.installedModels()).toEqual([expect.objectContaining({ repo: 'unsloth/gemma-4-E2B-it-GGUF', vision: 'available', visionBytes: 900 })]);
    await mgr.backfillIdle();
    expect(calls.search).toEqual(['gemma-4-E2B-it']);           // the record on disk is the answer now
    expect(calls.trees).toEqual(['unsloth/gemma-4-E2B-it-GGUF']);
  });

  it('a model nobody publishes is recorded as untraceable, dated, and not searched again', async () => {
    plantRaw('Mystery-Q4_K_M.gguf', 50);
    const { look, calls } = fakeLookups({ hits: [] });
    const mgr = engineWith(look);
    await settle(mgr);
    expect(readManifest(cacheDir, 'Mystery-Q4_K_M.gguf')).toMatchObject({
      repo: null, quant: 'Q4_K_M', files: ['Mystery-Q4_K_M.gguf'], totalSizeBytes: 50, repoCheckedAt: 1_700_000_000_000,
    });
    await settle(mgr);
    expect(calls.search).toEqual(['Mystery']);
  });

  it('asks again about a month-old miss and gets the answer this time, but not about yesterday\'s', async () => {
    plantRaw('Newcomer-Q8_0.gguf', 70, 0x5a);
    await settle(engineWith(fakeLookups({ hits: [], now: 1_000 * DAY }).look));
    expect(readManifest(cacheDir, 'Newcomer-Q8_0.gguf')).toMatchObject({ repo: null, repoCheckedAt: 1_000 * DAY });

    const tomorrow = fakeLookups({ hits: [], now: 1_001 * DAY });
    await settle(engineWith(tomorrow.look));
    expect(tomorrow.calls.search).toEqual([]);

    const later = fakeLookups({
      now: 1_031 * DAY, hits: ['newcomer/Newcomer-GGUF'],
      trees: { 'newcomer/Newcomer-GGUF': [option({ quant: 'Q8_0', files: ['Newcomer-Q8_0.gguf'], totalSizeBytes: 70, sha256: hashOnDisk('Newcomer-Q8_0.gguf'), visionFile: MMPROJ })] },
    });
    const mgr = engineWith(later.look);
    await settle(mgr);
    expect(later.calls.search).toEqual(['Newcomer']);
    expect(await mgr.installedModels()).toEqual([expect.objectContaining({ id: 'Newcomer-Q8_0', repo: 'newcomer/Newcomer-GGUF', vision: 'available' })]);
    await mgr.backfillIdle();
  });

  it('leaves alone a model that already has a record, and an unfinished download (bytes still coming, not a lost history)', async () => {
    plantRaw('Done-Q4_K_M.gguf', 50);
    fs.writeFileSync(path.join(cacheDir, 'Done-Q4_K_M.gguf.download.json'), manifestJson({ repo: 'unsloth/Done-GGUF', files: ['Done-Q4_K_M.gguf'], totalSizeBytes: 50, completedAt: 2 }));
    plantRaw('Half-UD-Q4_K_XL-00001-of-00004.gguf', 10);
    const { look, calls } = fakeLookups({ curated: SHIPPED_CURATED, searchFails: true });
    const mgr = engineWith(look);
    const rows = await mgr.installedModels();
    await mgr.backfillIdle();
    expect(rows.find((r) => r.id.startsWith('Half'))).toMatchObject({ status: 'untraceable', partsPresent: 1, parts: 4 });
    expect(calls.curated).toBe(0);                       // a short set has no complete file to hash
    expect(calls.search).toEqual([]);
    expect(readManifest(cacheDir, 'Done-Q4_K_M.gguf')?.completedAt).toBe(2);
  });
});

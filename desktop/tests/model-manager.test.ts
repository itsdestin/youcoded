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
import type { DownloadProgress } from '../src/shared/model-manager-types';

let root: string;
let home: NativeHome;
let cacheDir: string;
let urls: string[];

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-mgr-'));
  home = new NativeHome(root);
  cacheDir = path.join(root, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  // Point the manager at the tmp cache — never at ~/.cache/llama.cpp.
  await updateEngineConfig(home, { cacheDir });
  urls = [];
});
// Retries: a late write from a download still settling throws ENOTEMPTY into a passing test (test-suite-hygiene).
afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

// Records every URL the downloader asks for, then fails — the test only needs
// to see WHERE resume went, not to move bytes.
const recordingFetch = (async (url: any) => {
  urls.push(String(url));
  return new Response(null, { status: 404 });
}) as typeof fetch;

function manager(opts: { freeDiskBytes?: number } = {}): ModelManager {
  const userData = path.join(root, 'userData');
  const engine = new EngineManager(home, userData, 9999);
  return new ModelManager(home, engine, userData, {
    fetchImpl: recordingFetch, totalVramBytes: null, ...opts,
  });
}

describe('ModelManager — the memory estimate uses the cache the engine really gets', () => {
  // WHY: the fit badge must count the same key cache the supervisor spawns with.
  // Compression became OFF by default (b13146); an absent switch must read off on
  // BOTH sides, or every model reads as fitting in half the memory it needs.
  for (const stored of [undefined, true, false] as const) {
    it(`agrees with the engine when the switch is ${stored === undefined ? 'never set' : stored ? 'on' : 'off'}`, async () => {
      if (stored !== undefined) await updateEngineConfig(home, { speed: { compressCache: stored } } as any);
      const userData = path.join(root, 'userData');
      const engine = new EngineManager(home, userData, 9999);
      const mm = new ModelManager(home, engine, userData, { fetchImpl: recordingFetch, totalVramBytes: null });
      const spawnsCompressed = (engine as any).spawnConfig().speed?.compressCache === true;
      expect((mm as any).cacheTypes().k).toBe(spawnsCompressed ? 'q8_0' : 'f16');
      expect(spawnsCompressed).toBe(stored === true);
    });
  }
});

describe('ModelManager — which graphics-memory figure the fit is scored against', () => {
  const GIB = 1024 ** 3;
  // A device list written at install time, stale after a kernel setting raised the chip's memory share.
  const STALE = [{ backend: 'Vulkan0', name: 'AMD Radeon 8060S', totalMiB: 86016, isGpu: true }];
  function withDevices(opts: Record<string, unknown>) {
    const userData = path.join(root, 'userData');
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

  it("keeps the engine's record when the probe's figure is not a live reading (Apple's estimate)", async () => {
    const mm = withDevices({ totalVramBytes: 85 * GIB, vramIsShared: true });
    expect((await (mm as any).pool()).poolBytes).toBe(86016 * 1024 * 1024);
  });
});

describe('ModelManager.resume', () => {
  it("starts a download of the manifest's repo and file set, even when Hugging Face's file list cannot be read", async () => {
    fs.writeFileSync(path.join(cacheDir, 'Half-UD-Q4_K_XL-00001-of-00002.gguf'), Buffer.alloc(10));
    fs.writeFileSync(path.join(cacheDir, 'Half-UD-Q4_K_XL-00001-of-00002.gguf.download.json'), JSON.stringify({
      v: 1, repo: 'unsloth/Half-GGUF', quant: 'UD-Q4_K_XL',
      files: ['a/Half-UD-Q4_K_XL-00001-of-00002.gguf', 'a/Half-UD-Q4_K_XL-00002-of-00002.gguf'],
      totalSizeBytes: 100, sha256ByFile: {}, startedAt: 1,
    }));
    const mm = manager();
    const settled = new Promise<DownloadProgress>((resolve) => {
      mm.on('download-progress', (p: DownloadProgress) => { if (p.state === 'error') resolve(p); });
    });
    const { downloadId } = await mm.resume('Half-UD-Q4_K_XL-00001-of-00002');
    expect(downloadId).toBeTruthy();
    await settled;
    // Part 1 is already published, so the only file asked for is part 2.
    urls = urls.filter((u) => u.includes('/resolve/'));
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('unsloth/Half-GGUF');
    expect(urls[0]).toContain('Half-UD-Q4_K_XL-00002-of-00002.gguf');
  });

  // The old checksum fails a finished download and deletes it, so every Resume fetched gigabytes to throw them away.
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
    const mm = new ModelManager(home, new EngineManager(home, path.join(root, 'userData'), 9999), path.join(root, 'userData'), { fetchImpl, totalVramBytes: null });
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
    const mm = new ModelManager(home, new EngineManager(home, path.join(root, 'userData'), 9999), path.join(root, 'userData'), { fetchImpl, totalVramBytes: null });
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
    const mm = new ModelManager(home, new EngineManager(home, path.join(root, 'userData'), 9999), path.join(root, 'userData'), { fetchImpl, totalVramBytes: null });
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
    const engine = new EngineManager(home, path.join(root, 'userData'), 9999);
    const fetchImpl = (async (url: any) => {
      asked.push(String(url));
      if (String(url).includes('/tree/')) await engine.deleteModel('Gone-Q4_K_M');
      return new Response('[]');
    }) as typeof fetch;
    const mm = new ModelManager(home, engine, path.join(root, 'userData'), { fetchImpl, totalVramBytes: null });
    await expect(mm.resume('Gone-Q4_K_M')).rejects.toThrow(/deleted/);
    expect(asked.filter((u) => u.includes('/resolve/'))).toEqual([]);
  });

  it('names the real problem when there is no manifest', async () => {
    fs.writeFileSync(path.join(cacheDir, 'Old-Q4_K_M.gguf.partial'), Buffer.alloc(10));
    await expect(manager().resume('Old-Q4_K_M')).rejects.toThrow(/where it came from/i);
    expect(urls).toEqual([]);
  });

  it('refuses a manifest whose repo was never found — repo: null is untraceable', async () => {
    fs.writeFileSync(path.join(cacheDir, 'Mystery-Q4_K_M.gguf.partial'), Buffer.alloc(10));
    fs.writeFileSync(path.join(cacheDir, 'Mystery-Q4_K_M.gguf.download.json'), JSON.stringify({
      v: 1, repo: null, quant: 'Q4_K_M', files: ['Mystery-Q4_K_M.gguf'],
      totalSizeBytes: 50, sha256ByFile: {}, startedAt: 1,
    }));
    await expect(manager().resume('Mystery-Q4_K_M')).rejects.toThrow(/where it came from/i);
    expect(urls).toEqual([]);
  });

  it('refuses a FINISHED download — a surviving manifest is not something to resume', async () => {
    // The manifest outlives the download now, so its presence alone must not be
    // read as "there is more to fetch". completedAt is the test.
    fs.writeFileSync(path.join(cacheDir, 'Done-Q4_K_M.gguf'), Buffer.alloc(50));
    fs.writeFileSync(path.join(cacheDir, 'Done-Q4_K_M.gguf.download.json'), JSON.stringify({
      v: 1, repo: 'unsloth/Done-GGUF', quant: 'Q4_K_M', files: ['a/Done-Q4_K_M.gguf'],
      totalSizeBytes: 50, sha256ByFile: {}, startedAt: 1, completedAt: 2,
    }));
    await expect(manager().resume('Done-Q4_K_M')).rejects.toThrow(/already finished/i);
    expect(urls).toEqual([]);   // no bytes asked for, no Hugging Face call
  });
});

// ── The vision folder reaches ModelManager too (design §E2) ─────────────────

const GB = 1024 ** 3;
/** A vision quant whose weights and projector are deliberately different
 *  sizes, so a guard that counts only one of them cannot accidentally pass. */
const visionQuant = {
  quant: 'Q4_K_M', description: '',
  files: ['V-Q4_K_M.gguf'],
  totalSizeBytes: 3 * GB,
  sha256ByFile: { 'V-Q4_K_M.gguf': null },
  visionBytes: GB,
  visionFile: { path: 'mmproj-F16.gguf', size: GB, sha256: null },
};

describe('ModelManager.download — the disk guard reserves the projector', () => {
  it('refuses when weights + projector do not fit, though the weights alone would', async () => {
    // The guard reserves the whole job (weights + projector); the refusal quotes that total.
    await expect(manager({ freeDiskBytes: 3.5 * GB }).download('unsloth/V-GGUF', visionQuant as any)).rejects.toThrow(
      'Not enough free space: this download needs about 4.3 GB but only 3.8 GB is free.');
    expect(urls).toEqual([]);          // nothing was fetched
    expect(fs.existsSync(path.join(cacheDir, 'V-Q4_K_M'))).toBe(false);
  });

  it('allows it when both really do fit', async () => {
    const mm = manager({ freeDiskBytes: 9 * GB });
    const settled = new Promise<DownloadProgress>((resolve) => {
      mm.on('download-progress', (p: DownloadProgress) => { if (p.state === 'error') resolve(p); });
    });
    const { downloadId } = await mm.download('unsloth/V-GGUF', visionQuant as any);
    expect(downloadId).toBeTruthy();
    await settled;                     // the fake fetch 500s; the guard is what was tested
  });

  it('credits the PROJECTOR already on disk, not only the weights', async () => {
    // A projector already on disk counts: charging the whole job would refuse a download that fits.
    fs.mkdirSync(path.join(cacheDir, 'V-Q4_K_M'), { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'V-Q4_K_M', 'mmproj-F16.gguf'), '');
    fs.truncateSync(path.join(cacheDir, 'V-Q4_K_M', 'mmproj-F16.gguf'), GB);
    // 3.4 GB free: clears the 3 GB that is left (plus the guard's 5% margin),
    // and does not clear the whole 4 GB job.
    const mm = manager({ freeDiskBytes: 3.4 * GB });
    const settled = new Promise<DownloadProgress>((resolve) => {
      mm.on('download-progress', (p: DownloadProgress) => { if (p.state === 'error') resolve(p); });
    });
    await expect(mm.download('unsloth/V-GGUF', visionQuant as any)).resolves.toBeTruthy();
    await settled;
  });

  it('credits a half-fetched model file in the folder, so a resume is judged on what is LEFT', async () => {
    // A resume charged full size tells the user to delete the .partial that made it fit.
    fs.mkdirSync(path.join(cacheDir, 'V-Q4_K_M'), { recursive: true });
    // Sparse — statSync reports 3 GB, the disk holds nothing.
    fs.writeFileSync(path.join(cacheDir, 'V-Q4_K_M', 'V-Q4_K_M.gguf'), '');
    fs.truncateSync(path.join(cacheDir, 'V-Q4_K_M', 'V-Q4_K_M.gguf'), 3 * GB);
    const mm = manager({ freeDiskBytes: 1.2 * GB });
    const settled = new Promise<DownloadProgress>((resolve) => {
      mm.on('download-progress', (p: DownloadProgress) => { if (p.state === 'error') resolve(p); });
    });
    // 4 GB job, 3 GB of it already on disk in the FOLDER: 1 GB left, 1.2 free.
    await expect(mm.download('unsloth/V-GGUF', visionQuant as any)).resolves.toBeTruthy();
    await settled;
  });
});

describe('ModelManager.resume — a vision download resumes into its folder', () => {
  it('reads the manifest INSIDE the folder and keeps the projector on the job', async () => {
    const folder = path.join(cacheDir, 'V-Q4_K_M');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'V-Q4_K_M.gguf.partial'), Buffer.alloc(10));
    fs.writeFileSync(path.join(folder, 'V-Q4_K_M.gguf.download.json'), JSON.stringify({
      v: 1, repo: 'unsloth/V-GGUF', quant: 'Q4_K_M', files: ['V-Q4_K_M.gguf'],
      totalSizeBytes: 50, sha256ByFile: {}, startedAt: 1,
      visionFile: { path: 'mmproj-F16.gguf', size: 900, sha256: null },
    }));
    const mm = manager();
    const settled = new Promise<DownloadProgress>((resolve) => {
      mm.on('download-progress', (p: DownloadProgress) => { if (p.state === 'error') resolve(p); });
    });
    await mm.resume('V-Q4_K_M');
    const err = await settled;
    // Dropping visionFile here would send the remaining bytes FLAT, beside the
    // folder that holds the rest of them — where the engine serves neither.
    expect(err.totalBytes).toBe(950);
    expect(err.parts).toBe(2);
    expect(fs.existsSync(path.join(cacheDir, 'V-Q4_K_M.gguf.partial'))).toBe(false);
    expect(fs.existsSync(path.join(folder, 'V-Q4_K_M.gguf.partial'))).toBe(true);
  });
});

/** A foldered vision model on disk: `<cacheDir>/<id>/<id>.gguf` + its projector,
 *  both sparse so the sizes are real and the disk holds nothing. */
function plantVisionFolder(id: string, weightBytes: number, projectorBytes: number) {
  const folder = path.join(cacheDir, id);
  fs.mkdirSync(folder, { recursive: true });
  for (const [name, bytes] of [[`${id}.gguf`, weightBytes], ['mmproj-F16.gguf', projectorBytes]] as const) {
    fs.writeFileSync(path.join(folder, name), '');
    fs.truncateSync(path.join(folder, name), bytes);
  }
  return folder;
}

/** An installed engine, so liveModels() falls back to the engine-off cache scan
 *  instead of returning [] (which makes every memory number silently zero). */
function plantEngine(userData: string) {
  const dir = path.join(userData, 'engine', `${ENGINE_VERSION}-cpu`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'llama-server'), 'fake');
  fs.writeFileSync(path.join(dir, '.complete'),
    JSON.stringify({ version: ENGINE_VERSION, backend: 'cpu', binaryRelPath: 'llama-server' }));
}

describe('ModelManager.memoryCheck — the projector is memory too', () => {
  it("counts an installed model's projector, and names it in the numbers line", async () => {
    // A projector is loaded WITH its model (--mmproj) and reaches 2.6 GB on
    // Qwen2.5-Omni — five times the working-memory cushion — so leaving it out
    // could tell a user a model fits when it does not.
    const folder = path.join(cacheDir, 'V-Q4_K_M');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'V-Q4_K_M.gguf'), '');
    fs.truncateSync(path.join(folder, 'V-Q4_K_M.gguf'), 4 * GB);
    fs.writeFileSync(path.join(folder, 'mmproj-F16.gguf'), '');
    fs.truncateSync(path.join(folder, 'mmproj-F16.gguf'), 2 * GB);

    const userData = path.join(root, 'userData');
    // memoryCheck reads the model list, which is empty until an engine is
    // installed — plant a fake one so the ENGINE-OFF cache scan is used.
    const engineDir = path.join(userData, 'engine', `${ENGINE_VERSION}-cpu`);
    fs.mkdirSync(engineDir, { recursive: true });
    fs.writeFileSync(path.join(engineDir, 'llama-server'), 'fake');
    fs.writeFileSync(path.join(engineDir, '.complete'),
      JSON.stringify({ version: ENGINE_VERSION, backend: 'cpu', binaryRelPath: 'llama-server' }));
    const engine = new EngineManager(home, userData, 9999);
    const mm = new ModelManager(home, engine, userData, {
      fetchImpl: recordingFetch, totalVramBytes: null,
      totalMemBytes: 16 * GB, availableMemBytes: 5 * GB,
    });
    const verdict = await mm.memoryCheck('V-Q4_K_M');
    // Exact string: the headline is the ONLY thing the warning row draws, and a
    // substring match on "vision" would stay green if the size were wrong.
    expect(verdict.headline).toContain('4.3 GB model + 2.1 GB vision file');
  });
});

// ── The two numbers that only a FOLDERED model can get wrong ────────────────

/** A minimal real GGUF v3 header (scalars only, no tokenizer tail) — enough for
 *  the reader to answer EXACTLY rather than with a ceiling. That difference is
 *  the only observable proof that the header was read from the right path. */
function miniGguf(): Buffer {
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const str = (v: string) => { const b = Buffer.from(v, 'utf8'); return Buffer.concat([u64(b.length), b]); };
  const kvs: Array<[string, number, Buffer]> = [
    ['general.architecture', 8, str('llama')],
    ['llama.block_count', 4, u32(32)],
    ['llama.attention.head_count', 4, u32(32)],
    ['llama.attention.head_count_kv', 4, u32(8)],
    ['llama.attention.key_length', 4, u32(128)],
    ['llama.attention.value_length', 4, u32(128)],
  ];
  return Buffer.concat([
    Buffer.from('GGUF', 'ascii'), u32(3), u64(0), u64(kvs.length),
    ...kvs.flatMap(([k, t, v]) => [str(k), u32(t), v]),
  ]);
}

describe('a foldered model is found by the header reader and by the loaded-memory sum', () => {
  it("reads the model's HEADER from its folder — a wrong path degrades every estimate to 'up to'", async () => {
    // A vision model's file is in its folder. Reading the flat path fails silently into a ceiling estimate.
    const folder = path.join(cacheDir, 'V-Q4_K_M');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'V-Q4_K_M.gguf'), miniGguf());
    fs.truncateSync(path.join(folder, 'V-Q4_K_M.gguf'), 4 * GB);   // real header, real size, sparse
    fs.writeFileSync(path.join(folder, 'mmproj-F16.gguf'), '');
    fs.truncateSync(path.join(folder, 'mmproj-F16.gguf'), GB);

    const userData = path.join(root, 'userData');
    plantEngine(userData);
    const mm = new ModelManager(home, new EngineManager(home, userData, 9999), userData, {
      fetchImpl: recordingFetch, totalVramBytes: null,
      totalMemBytes: 16 * GB, availableMemBytes: 4 * GB,
    });
    const headline = (await mm.memoryCheck('V-Q4_K_M')).headline;
    // "up to" is the reader saying it could not understand the file. Reading the
    // right path removes it; reading the flat path puts it back.
    expect(headline).not.toContain('up to');
    expect(headline).toContain('4.3 GB model + 1.1 GB vision file');
  });

  it('a model in an ADDED folder (an external drive): exact context memory, projector counted once, draft head not a model (round 3)', async () => {
    // A drive-folder model: header read from the drive path, projector counted once, the draft file never a second model.
    const drive = path.join(root, 'SanDisk'); const sub = path.join(drive, 'qwen27');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'Q27-UD-Q8_K_XL.gguf'), miniGguf());
    fs.truncateSync(path.join(sub, 'Q27-UD-Q8_K_XL.gguf'), 4 * GB);          // real header, sparse size
    fs.writeFileSync(path.join(sub, 'mmproj-F16.gguf'), ''); fs.truncateSync(path.join(sub, 'mmproj-F16.gguf'), GB);
    fs.writeFileSync(path.join(sub, 'Q27-DFlash2-Q4_K_M.gguf'), ''); fs.truncateSync(path.join(sub, 'Q27-DFlash2-Q4_K_M.gguf'), 2 * GB);

    const userData = path.join(root, 'userData');
    plantEngine(userData);
    const mm = new ModelManager(home, new EngineManager(home, userData, 9999), userData, {
      fetchImpl: recordingFetch, totalVramBytes: null, totalMemBytes: 16 * GB, availableMemBytes: 4 * GB,
    });
    await mm.addFolder(drive);
    const headline = (await mm.memoryCheck('Q27-UD-Q8_K_XL')).headline;
    expect(headline).not.toContain('up to');                                  // the header was found on the drive
    expect(headline).toContain('4.3 GB model + 1.1 GB vision file');         // 1.1 GB once - not 2.1 (counted twice) and not 3+ (draft)
    expect(headline).toContain('with 0.0 GB already loaded');                 // the draft file is not a resident second model
  });

  it("counts a RESIDENT model's projector in what is already loaded", async () => {
    // loadedBytes includes projectors, or the next model is wrongly allowed. Projector is exactly 1e9 so the 1000-based
    // one-decimal headline does not flip with rounding.
    plantVisionFolder('R-Q4_K_M', 3 * GB, 1e9);          // the resident one
    plantVisionFolder('V-Q4_K_M', 4 * GB, 2 * GB);       // the one being checked
    const userData = path.join(root, 'userData');
    plantEngine(userData);
    const engine = new EngineManager(home, userData, 9999);
    // No engine is really running here, so state the residency directly — this
    // is the only way to exercise the `loaded` branch of loadedBytes.
    engine.liveModels = async () => ([
      { id: 'R-Q4_K_M', sizeBytes: 3 * GB, loaded: true, state: 'loaded' as const },
      { id: 'V-Q4_K_M', sizeBytes: 4 * GB, loaded: false, state: 'unloaded' as const },
    ]);
    const mm = new ModelManager(home, engine, userData, {
      fetchImpl: recordingFetch, totalVramBytes: null,
      totalMemBytes: 64 * GB, availableMemBytes: 4 * GB,
    });
    const loadedGb = (h: string) => Number(/([\d.]+) GB already loaded/.exec(h)![1]);
    const withProjector = loadedGb((await mm.memoryCheck('V-Q4_K_M')).headline);

    // Take the resident model's projector away and re-ask. Everything else is
    // identical, so the whole difference is that one file — asserted as an exact
    // delta, because the absolute figure also carries an estimated KV cache.
    fs.rmSync(path.join(cacheDir, 'R-Q4_K_M', 'mmproj-F16.gguf'));
    const withoutProjector = loadedGb((await mm.memoryCheck('V-Q4_K_M')).headline);
    expect(withProjector - withoutProjector).toBeCloseTo(1.0, 5);
  });
});

// ── The remembered memory warning ───────────────────────────────────────────
// "Don't warn me about this model again" holds at ONE context length, whether the length is the model's own or the
// engine-wide default it inherits.

/** A model on disk with a real GGUF header, so context memory is measured. Header only: every test takes the size from
 *  `liveModels`, and padding with truncateSync is slow on Windows (no sparse files) and timed tests out. */
function plantModel(id: string): void {
  fs.writeFileSync(path.join(cacheDir, `${id}.gguf`), miniGguf());
}

/** A machine with plenty of memory but little free: the `tight` tier, the only dismissible verdict. Rebuilt per call,
 *  as settings are read from config.json. */
function warnMachine(ids: string[], sizeBytes = 8 * GB): ModelManager {
  const userData = path.join(root, 'userData');
  plantEngine(userData);
  const engine = new EngineManager(home, userData, 9999);
  engine.liveModels = async () => ids.map((id) => ({
    id, sizeBytes, loaded: false, state: 'unloaded' as const,
  }));
  return new ModelManager(home, engine, userData, {
    fetchImpl: recordingFetch, totalVramBytes: null,
    totalMemBytes: 64 * GB, availableMemBytes: 4 * GB,
  });
}

/** Write one model's `engine.models` entry, as the settings save will. */
async function writeModelSettings(modelId: string, entry: unknown): Promise<void> {
  await updateEngineConfig(home, { models: { [modelId]: entry } } as any);
}

const dismissedAt = (contextLength: number) => ({ at: 1_757_000_000_000, contextLength });

describe('ModelManager.memoryCheck — the remembered warning', () => {
  it('a dismissal made at the default context silences the warning at the default', async () => {
    plantModel('M-Q4_K_M');
    // Before: this machine really does warn about this model. Without this
    // line the test below would pass on a fixture that never warned at all.
    expect((await warnMachine(['M-Q4_K_M']).memoryCheck('M-Q4_K_M')).verdict).toBe('tight');

    await writeModelSettings('M-Q4_K_M', { memoryWarningDismissed: dismissedAt(DEFAULT_CONTEXT_SIZE) });
    const after = await warnMachine(['M-Q4_K_M']).memoryCheck('M-Q4_K_M');
    expect(after.verdict).toBe('ok');
    // A silenced warning draws nothing — the row is hidden, not emptied of text.
    expect(after.headline).toBe('');
  });

  it("raising the ENGINE-WIDE context asks again, though this model's own setting never moved", async () => {
    // On the engine-wide default the model's own contextLength stays null: storing that would keep the dismissal alive.
    plantModel('M-Q4_K_M');
    await writeModelSettings('M-Q4_K_M', {
      contextLength: null, memoryWarningDismissed: dismissedAt(DEFAULT_CONTEXT_SIZE),
    });
    expect((await warnMachine(['M-Q4_K_M']).memoryCheck('M-Q4_K_M')).verdict).toBe('ok');

    await updateEngineConfig(home, { contextSize: 131072 });
    const after = await warnMachine(['M-Q4_K_M']).memoryCheck('M-Q4_K_M');
    expect(after.verdict).toBe('tight');
    // Still the same tier, scored at the NEW length: had the raise pushed it to
    // a hard block instead, this test would pass for a reason that has nothing
    // to do with the dismissal.
    expect(after.headline).toContain('for 128k context');
  });

  it("a model's own context setting moving asks again too", async () => {
    plantModel('M-Q4_K_M');
    await writeModelSettings('M-Q4_K_M', {
      contextLength: 32768, memoryWarningDismissed: dismissedAt(32768),
    });
    expect((await warnMachine(['M-Q4_K_M']).memoryCheck('M-Q4_K_M')).verdict).toBe('ok');

    await writeModelSettings('M-Q4_K_M', {
      contextLength: 131072, memoryWarningDismissed: dismissedAt(32768),
    });
    const after = await warnMachine(['M-Q4_K_M']).memoryCheck('M-Q4_K_M');
    expect(after.verdict).toBe('tight');
    expect(after.headline).toContain('for 128k context');
  });

  // Its memory is already counted in what is free: asking for it again warned about a model that was right there.
  it('a model already in memory is not warned about', async () => {
    plantModel('M-Q4_K_M');
    const mm = warnMachine(['M-Q4_K_M']);
    (mm as any).engine.liveModels = async () => [{ id: 'M-Q4_K_M', sizeBytes: 8 * GB, loaded: true, state: 'loaded' as const }];
    expect((await mm.memoryCheck('M-Q4_K_M')).verdict).toBe('ok');
  });

  it('a dismissal belongs to ONE model and does not answer for another', async () => {
    plantModel('A-Q4_K_M');
    plantModel('B-Q4_K_M');
    await writeModelSettings('A-Q4_K_M', { memoryWarningDismissed: dismissedAt(DEFAULT_CONTEXT_SIZE) });
    const mm = warnMachine(['A-Q4_K_M', 'B-Q4_K_M']);
    expect((await mm.memoryCheck('A-Q4_K_M')).verdict).toBe('ok');
    expect((await mm.memoryCheck('B-Q4_K_M')).verdict).toBe('tight');
  });

  it('a too-large model is never silenced — it is a hard block, not a warning', async () => {
    // Too large for weights alone: RuntimeBinding refuses, so no dismissal may reach it.
    plantModel('H-Q4_K_M');
    await writeModelSettings('H-Q4_K_M', { memoryWarningDismissed: dismissedAt(DEFAULT_CONTEXT_SIZE) });
    const userData = path.join(root, 'userData');
    plantEngine(userData);
    const engine = new EngineManager(home, userData, 9999);
    engine.liveModels = async () => ([
      { id: 'H-Q4_K_M', sizeBytes: 8 * GB, loaded: false, state: 'unloaded' as const },
    ]);
    const mm = new ModelManager(home, engine, userData, {
      fetchImpl: recordingFetch, totalVramBytes: null,
      totalMemBytes: 8 * GB, availableMemBytes: 1 * GB,
    });
    expect((await mm.memoryCheck('H-Q4_K_M')).verdict).toBe('too-large');
  });

  it('a stored dismissal missing EITHER half is no dismissal', async () => {
    // Hand-edited or older records without a length or time mean "ask again".
    plantModel('M-Q4_K_M');
    const broken = [
      { contextLength: 32768 },                    // no `at`
      { at: 1_757_000_000_000 },                   // no length
      1_757_000_000_000,                           // the bare timestamp R3-4 rejects
      { at: 1_757_000_000_000, contextLength: 0 }, // a length no model runs at
      null,
    ];
    for (const record of broken) {
      await writeModelSettings('M-Q4_K_M', { memoryWarningDismissed: record });
      expect((await warnMachine(['M-Q4_K_M']).memoryCheck('M-Q4_K_M')).verdict).toBe('tight');
    }
    // The positive control: the SAME fixture with a well-formed record does go
    // quiet. Without it, every line above would pass on a dismissal path that
    // was wired to nothing at all.
    await writeModelSettings('M-Q4_K_M', { memoryWarningDismissed: dismissedAt(DEFAULT_CONTEXT_SIZE) });
    expect((await warnMachine(['M-Q4_K_M']).memoryCheck('M-Q4_K_M')).verdict).toBe('ok');
  });
});

describe('ModelManager.addVision — the projector arrives on the ordinary download stream', () => {
  const PROJECTOR = Buffer.from('an-eye-for-this-model');

  /** Serves the mmproj by trailing filename; anything else is a 404, so a fetch
   *  of the WEIGHTS (which are already on disk and must not be re-downloaded)
   *  would fail the download loudly rather than pass unnoticed. */
  const servingProjector = (async (url: any) => {
    urls.push(String(url));
    if (!String(url).endsWith('mmproj-F16.gguf')) return new Response(null, { status: 404 });
    return new Response(new Blob([PROJECTOR]).stream(), {
      status: 200, headers: { 'content-length': String(PROJECTOR.length) },
    });
  }) as typeof fetch;

  it('moves the model into its folder, fetches the projector beside it, and the row becomes vision-ready', async () => {
    fs.writeFileSync(path.join(cacheDir, 'Eye-Q4_K_M.gguf'), Buffer.alloc(64));
    fs.writeFileSync(path.join(cacheDir, 'Eye-Q4_K_M.gguf.download.json'), JSON.stringify({
      v: 1, repo: 'unsloth/Eye-GGUF', quant: 'Q4_K_M', files: ['Eye-Q4_K_M.gguf'],
      totalSizeBytes: 64, sha256ByFile: {}, startedAt: 1, completedAt: 2,
      visionFile: { path: 'mmproj-F16.gguf', size: PROJECTOR.length, sha256: null },
    }));
    const userData = path.join(root, 'userData');
    const engine = new EngineManager(home, userData, 9999);
    const mm = new ModelManager(home, engine, userData, {
      fetchImpl: servingProjector, totalVramBytes: null, freeDiskBytes: 1_000_000_000,
    });
    const events: DownloadProgress[] = [];
    mm.on('download-progress', (p: DownloadProgress) => events.push(p));
    // The event, not a timer: the download is started by addVision and finishes
    // later, and asserting against the fixture before it settles is how a test
    // reads green while the work it is checking never happened.
    const settled = new Promise<DownloadProgress>((resolve) => {
      mm.on('download-progress', (p: DownloadProgress) => {
        if (p.state === 'done' || p.state === 'error') resolve(p);
      });
    });

    const { downloadId } = await mm.addVision('Eye-Q4_K_M');
    const last = await settled;

    expect(last.state).toBe('done');
    expect(last.downloadId).toBe(downloadId);
    // The SAME stream every other download uses, carrying the repo + quant the
    // Local Models row matches a live download on.
    expect(events.every((e) => e.repo === 'unsloth/Eye-GGUF' && e.quant === 'Q4_K_M')).toBe(true);
    expect(events.some((e) => e.state === 'downloading')).toBe(true);
    // Only the projector is fetched: the weights were already published.
    expect(urls).toEqual(['https://huggingface.co/unsloth/Eye-GGUF/resolve/main/mmproj-F16.gguf']);
    // On disk: the folder holds both files and the flat copy is gone, so there
    // is no pair for the engine to pick between.
    expect(fs.existsSync(path.join(cacheDir, 'Eye-Q4_K_M.gguf'))).toBe(false);
    expect(fs.readFileSync(path.join(cacheDir, 'Eye-Q4_K_M', 'mmproj-F16.gguf'))).toEqual(PROJECTOR);
    expect(fs.existsSync(path.join(cacheDir, 'Eye-Q4_K_M', 'Eye-Q4_K_M.gguf'))).toBe(true);
    // And the app now reports the state the eye is drawn from.
    const rows = await engine.installedModels();
    expect(rows.map((r) => [r.id, r.status, r.vision]))
      .toEqual([['Eye-Q4_K_M', 'complete', 'ready']]);
  });
});

// Card #333: downloads into a folder the user added (an external drive).
describe('ModelManager — downloading into an added folder', () => {
  let drive: string;
  const quant = (file: string, size = 100) => ({ quant: 'Q4_K_M', description: '', files: [file], totalSizeBytes: size, sha256ByFile: {} }) as any;
  const mkManager = (opts: { freeDiskBytes?: number; mountContainer?: RegExp } = {}) => {
    const userData = path.join(root, 'userData');
    const engine = new EngineManager(home, userData, 9999);
    return { engine, mm: new ModelManager(home, engine, userData, { fetchImpl: recordingFetch, totalVramBytes: null, ...opts }) };
  };
  beforeEach(() => { drive = path.join(root, 'SanDisk'); fs.mkdirSync(drive); });

  it('goes to This computer until a folder is chosen, then writes into the chosen folder', async () => {
    const { mm } = mkManager();
    await mm.addFolder(drive);
    const settled = (id: string) => new Promise<void>((r) => mm.on('download-progress', (p: DownloadProgress) => { if (p.downloadId === id && p.state === 'error') r(); }));
    const a = await mm.download('o/A-GGUF', quant('A-Q4_K_M.gguf'));
    await settled(a.downloadId);
    expect(fs.existsSync(path.join(cacheDir, 'A-Q4_K_M.gguf.download.json'))).toBe(true);
    expect(fs.existsSync(path.join(drive, 'A-Q4_K_M.gguf.download.json'))).toBe(false);
    await mm.setDownloadFolder(drive);
    const b = await mm.download('o/B-GGUF', quant('B-Q4_K_M.gguf'));
    await settled(b.downloadId);
    expect(fs.existsSync(path.join(drive, 'B-Q4_K_M.gguf.download.json'))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, 'B-Q4_K_M.gguf.download.json'))).toBe(false);
  });

  it('an empty leftover mount point (unmounted /mnt/usb) is "not connected" for a download too - nothing lands on the computer (final review)', async () => {
    // An unmounted fstab-style mount point is still a directory, so isDirectory alone let the download write into it,
    // on the computer's own disk. The folder scan already calls that same folder not connected.
    // WHY forward slashes: the mount check compares the parent path with \ turned into /.
    const escaped = root.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const { mm } = mkManager({ mountContainer: new RegExp(`^${escaped}$`) });
    await mm.addFolder(drive); await mm.setDownloadFolder(drive);       // `drive` is an empty folder on the same device as its parent
    await expect(mm.download('o/A-GGUF', quant('A-Q4_K_M.gguf'))).rejects.toThrow(/"SanDisk" isn't connected/);
    expect(fs.readdirSync(drive)).toEqual([]);                           // nothing was written into the leftover folder
    expect(urls).toEqual([]);
  });

  it('refuses plainly, naming the drive, when the chosen download folder is not connected - and writes nothing', async () => {
    const { mm } = mkManager();
    await mm.addFolder(drive); await mm.setDownloadFolder(drive);
    fs.renameSync(drive, `${drive}.unplugged`);
    await expect(mm.download('o/A-GGUF', quant('A-Q4_K_M.gguf'))).rejects.toThrow(/"SanDisk" isn't connected/);
    expect(fs.existsSync(drive)).toBe(false);          // the missing mount point was not re-created on the system disk
    expect(urls).toEqual([]);
  });

  it('checks the free space of the DRIVE it will write to, not of the computer', async () => {
    const { mm } = mkManager({ freeDiskBytes: 50 });
    await mm.addFolder(drive); await mm.setDownloadFolder(drive);
    await expect(mm.download('o/Big-GGUF', quant('Big-Q4_K_M.gguf', 10 * 1024 ** 3))).rejects.toThrow(/space|free/i);
    expect(urls).toEqual([]);
  });

  it('refuses a model already installed in another folder, so no unseen second copy is made', async () => {
    const { mm } = mkManager();
    fs.writeFileSync(path.join(drive, 'Dup-Q4_K_M.gguf'), Buffer.alloc(4));
    await mm.addFolder(drive);                          // the drive holds Dup; downloads still go to This computer
    await expect(mm.download('o/Dup-GGUF', quant('Dup-Q4_K_M.gguf'))).rejects.toThrow(/already installed in SanDisk/);
    expect(fs.existsSync(path.join(cacheDir, 'Dup-Q4_K_M.gguf.download.json'))).toBe(false);
  });

  it('resume continues in the folder the half-finished file is IN, not the folder chosen for new downloads', async () => {
    const { mm } = mkManager();
    fs.writeFileSync(path.join(drive, 'Half-Q4_K_M.gguf.partial'), Buffer.alloc(10));
    fs.writeFileSync(path.join(drive, 'Half-Q4_K_M.gguf.download.json'), JSON.stringify({ v: 1, repo: 'o/Half-GGUF', quant: 'Q4_K_M', files: ['Half-Q4_K_M.gguf'], totalSizeBytes: 100, sha256ByFile: {}, startedAt: 1 }));
    await mm.addFolder(drive);                          // downloads still point at This computer
    // Listen BEFORE resuming: the failing fetch can finish before resume() returns.
    const failed = new Promise<void>((r) => mm.on('download-progress', (p: DownloadProgress) => { if (p.state === 'error') r(); }));
    await mm.resume('Half-Q4_K_M');
    await failed;
    expect(fs.existsSync(path.join(cacheDir, 'Half-Q4_K_M.gguf.download.json'))).toBe(false);
    expect(fs.existsSync(path.join(drive, 'Half-Q4_K_M.gguf.download.json'))).toBe(true);
  });

  it('a folder cannot be removed while a download is writing into it', async () => {
    const { mm } = mkManager();
    await mm.addFolder(drive); await mm.setDownloadFolder(drive);
    let release: () => void = () => {};
    // The download starts fetching a moment AFTER download() returns; releasing
    // before then released nothing and left the fetch hanging past the test.
    let fetched: () => void = () => {};
    const fetchStarted = new Promise<void>((r) => { fetched = r; });
    (mm as any).opts.fetchImpl = (() => new Promise<Response>((r) => {
      release = () => r(new Response(null, { status: 500 })); fetched();
    })) as typeof fetch;
    (mm as any).downloaders.clear();
    const { downloadId } = await mm.download('o/Slow-GGUF', quant('Slow-Q4_K_M.gguf'));
    await expect(mm.removeFolder(drive)).rejects.toThrow(/download is writing into that folder/);
    // Wait for the download's own last event, or teardown deletes the folder mid-write (ENOTEMPTY).
    const stopped = new Promise<void>((r) => mm.on('download-progress', (p: DownloadProgress) => {
      if (p.state === 'cancelled' || p.state === 'error' || p.state === 'done') r();
    }));
    await fetchStarted;
    mm.cancel(downloadId); release();
    await stopped;
  });

  it('resume continues in the sub-folder the half-finished file is IN, not the folder root (F5)', async () => {
    const { mm } = mkManager();
    const sub = path.join(drive, 'organised', 'qwen');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'Deep-Q4_K_M.gguf.partial'), Buffer.alloc(10));
    fs.writeFileSync(path.join(sub, 'Deep-Q4_K_M.gguf.download.json'), JSON.stringify({ v: 1, repo: 'o/Deep-GGUF', quant: 'Q4_K_M', files: ['Deep-Q4_K_M.gguf'], totalSizeBytes: 100, sha256ByFile: {}, startedAt: 1 }));
    await mm.addFolder(drive);
    const failed = new Promise<void>((r) => mm.on('download-progress', (p: DownloadProgress) => { if (p.state === 'error') r(); }));
    await mm.resume('Deep-Q4_K_M');
    await failed;
    expect(fs.existsSync(path.join(sub, 'Deep-Q4_K_M.gguf.download.json'))).toBe(true);
    expect(fs.existsSync(path.join(drive, 'Deep-Q4_K_M.gguf.download.json'))).toBe(false);   // nothing stranded in the root
    expect(fs.existsSync(path.join(drive, 'Deep-Q4_K_M.gguf.partial'))).toBe(false);
  });
});

describe('ModelManager — a download that is running now', () => {
  const quant = { quant: 'Q4_K_M', description: '', files: ['M-Q4_K_M.gguf'], totalSizeBytes: 100, sha256ByFile: {} };
  /** Sends ten bytes, then nothing until aborted. */
  const quiet = (async (_u: any, init?: any) => new Response(new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(10));
      init.signal.addEventListener('abort', () => c.error(new DOMException('Aborted', 'AbortError')));
    },
  }), { status: 200 })) as typeof fetch;

  function mk() {
    const userData = path.join(root, 'userData');
    const engine = new EngineManager(home, userData, 9999);
    return { engine, mm: new ModelManager(home, engine, userData, { fetchImpl: quiet, totalVramBytes: null, freeDiskBytes: 1e12 }) };
  }

  it('is listed with its newest progress, even before its first byte is on disk', async () => {
    const { mm } = mk();
    const events: DownloadProgress[] = [];
    mm.on('download-progress', (p: DownloadProgress) => events.push(p));
    const { downloadId } = await mm.download('o/M-GGUF', quant);
    // said at once, before any byte
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
    expect(events[0]).toMatchObject({ downloadId, state: 'downloading', receivedBytes: 0 });
    const [row] = await mm.installedModels();
    expect(row).toMatchObject({ id: 'M-Q4_K_M', status: 'unfinished', download: { downloadId, state: 'downloading' } });
    await mm.cancelFor('M-Q4_K_M');
    expect((await mm.installedModels())[0]?.download).toBeUndefined();
  });

  it('a download refused before its first byte stays listed as unfinished', async () => {
    const userData = path.join(root, 'userData');
    const refused = (async () => new Response(null, { status: 403 })) as typeof fetch;
    const mm = new ModelManager(home, new EngineManager(home, userData, 9999), userData, { fetchImpl: refused, totalVramBytes: null, freeDiskBytes: 1e12 });
    const events: DownloadProgress[] = [];
    mm.on('download-progress', (p: DownloadProgress) => events.push(p));
    await mm.download('o/M-GGUF', quant);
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
    await mm.download('o/M-GGUF', quant);
    await mm.cancelFor('M-Q4_K_M');
    expect(events.at(-1)?.state).toBe('cancelled');
    await engine.deleteModel('M-Q4_K_M');
    expect(fs.readdirSync(cacheDir)).toEqual([]);
  });
});

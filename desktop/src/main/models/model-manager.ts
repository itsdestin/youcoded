// ModelManager: composition root for models:* IPC; wires the logic modules to the
// engine's cache dir and fans progress out as events.
import { EventEmitter } from 'events';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { NativeHome } from '../native-home';
import { EngineManager } from '../engine/engine-manager';
import { readEngineConfig, modelSettingsFor, DEFAULT_ENGINE_SPEED } from '../engine/engine-config';
import { readManifest, readManifestAsync, isManifestComplete, downloadDirFor, installedDirFor } from './download-manifest';
import { CuratedCatalog } from './curated-catalog';
import { HfClient, hfResolveUrl } from './hf-client';
import { ModelDownloader } from './model-downloader';
import { addVisionToModel, type AddVisionTiming } from './add-vision';
import { quantDescription } from './quant-parser';
import {
  estimateFit, checkDiskSpace, checkMemoryForLoad, kvCacheBytes, contextLengthFor,
  poolFromDevices, availableMemoryBytes, isResident, type MemoryVerdict, type KvCacheTypes, type MemoryPool,
} from './fit-estimator';
import {
  GgufHeaderCache, readLocalGgufHeader, fetchRemoteGgufHeader, hfHeaderStamp, localHeaderStamp,
  type GgufHeader,
} from './gguf-header';
import { detectGpu } from './gpu-detector';
import { scanLocalDownloads } from '../engine/cache-scan';
import { isDirectory, isLeftoverMountPoint } from '../engine/model-folders';
import type { EngineModel } from '../../shared/engine-types';
import type {
  CuratedModel, DownloadManifest, DownloadProgress, FitEstimate, HFSearchHit, InstalledLocalModel, QuantOption, ModelFolderInfo,
} from '../../shared/model-manager-types';

/** The warning this model's user dismissed, if any. Uses config.json's own reader
 *  so both agree on what a complete record is. */
function dismissedWarning(modelsSection: unknown, modelId: string): { contextLength: number } | null {
  return modelSettingsFor(modelsSection, modelId).memoryWarningDismissed;
}

export class ModelManager extends EventEmitter {
  private curated: CuratedCatalog;
  private hf: HfClient;
  // One downloader per destination folder; ids are unique, so cancel() asks all.
  private downloaders = new Map<string, ModelDownloader>();
  /** Keeps a folder from being removed under a running download. */
  private downloadDirs = new Map<string, string>();

  private headers: GgufHeaderCache;

  constructor(
    private home: NativeHome,
    private engine: EngineManager,
    userDataDir: string,
    // totalVramBytes: undefined = detect, null = force RAM-only (tests).
    private opts: {
      /** Where mount points live (a test seam); default is model-folders' MOUNT_CONTAINER. */
      mountContainer?: RegExp;
      /** For tests. */
      fetchImpl?: typeof fetch; totalMemBytes?: number; totalVramBytes?: number | null;
      /** Test seam: the injected VRAM is shared system memory. */
      vramIsShared?: boolean;
      /** Test seam: the injected VRAM was read this launch, so it outranks the
       *  engine's install-time record. */
      vramIsLiveReading?: boolean;
      /** Test seam. */
      availableMemBytes?: number;
      /** Test seam: ESM `statfsSync` cannot be spied on. */
      freeDiskBytes?: number;
      /** Test seam: shortens the "Add vision" waits. */
      addVisionTiming?: AddVisionTiming;
    } = {}
  ) {
    super();
    this.curated = new CuratedCatalog(userDataDir, opts.fetchImpl as any);
    this.hf = new HfClient(opts.fetchImpl as any);
    // Cached so the panel doesn't re-fetch headers on every open.
    this.headers = new GgufHeaderCache(userDataDir);
  }

  private cacheDir(): string { return readEngineConfig(this.home).cacheDir; }

  private getDownloader(dir: string): ModelDownloader {
    let dl = this.downloaders.get(dir);
    if (!dl) { dl = new ModelDownloader(dir, this.opts.fetchImpl); this.downloaders.set(dir, dl); }
    return dl;
  }

  // VRAM probed once (undefined = not yet); opts wins.
  private vramCache: { bytes: number | null; shared: boolean; live: boolean } | undefined = undefined;
  private async vram(): Promise<{ bytes: number | null; shared: boolean; live: boolean }> {
    if (this.opts.totalVramBytes !== undefined) {
      return { bytes: this.opts.totalVramBytes, shared: this.opts.vramIsShared === true, live: this.opts.vramIsLiveReading === true };
    }
    if (this.vramCache === undefined) {
      const gpu = await detectGpu();
      // `live`: shared AMD comes only from this launch's sysfs reading. Apple's figure
      // is a guess, so the engine's Metal record stays better.
      this.vramCache = {
        bytes: gpu.totalVramBytes,
        shared: gpu.sharedMemory === true,
        live: gpu.sharedMemory === true && gpu.vendor === 'amd',
      };
    }
    return this.vramCache;
  }

  /** Engine's first GPU device, else detected VRAM, else RAM. `isDedicatedVram`
   *  comes only from gpu-detector: Vulkan lists shared RAM as a "device" too. */
  private async pool(): Promise<MemoryPool & { isDedicatedVram: boolean; isShared: boolean }> {
    const vram = await this.vram();
    // A live reading outranks the engine's list, frozen at install: an AMD shared
    // allowance is a kernel setting that changes between boots.
    const base = vram.live && vram.bytes !== null && vram.bytes > 0
      ? { poolBytes: vram.bytes, poolIsGpu: true }
      : poolFromDevices(this.engine.installedDevices(), {
        totalMemBytes: this.opts.totalMemBytes ?? os.totalmem(),
        detectedVramBytes: vram.bytes,
      });
    return {
      ...base,
      // The pool is system RAM here (estimateFit's shared path).
      isShared: base.poolIsGpu && vram.shared,
      // Shared pools are NOT dedicated, or "pool + free RAM" counts bytes twice.
      isDedicatedVram: vram.bytes !== null && vram.bytes > 0 && !vram.shared,
    };
  }

  private available(): number {
    return this.opts.availableMemBytes ?? availableMemoryBytes();
  }

  /** Vision projector bytes per model id (loaded with the model). Scans disk, so
   *  pass the result down. */
  private visionBytesByModel(): Map<string, number> {
    const out = new Map<string, number>();
    for (const d of scanLocalDownloads(this.cacheDir())) {
      if (d.visionBytes > 0) out.set(d.modelId, d.visionBytes);
    }
    // Added-folder models, from the in-memory index.
    for (const [id, bytes] of this.engine.externalVisionBytes()) out.set(id, bytes);
    return out;
  }

  /** Raw `engine.models` section; absent means engine defaults. */
  private modelSettings(): unknown {
    try { return (this.home.readJson('config.json') as any)?.engine?.models ?? null; } catch { return null; }
  }

  /** Mirrors what the supervisor spawns: value cache always f16 (a quantized one is
   *  fatal without flash attention); key cache q8_0 only with compression on. */
  private cacheTypes(): KvCacheTypes {
    let compress = DEFAULT_ENGINE_SPEED.compressCache;
    try {
      const speed = (this.home.readJson('config.json') as any)?.engine?.speed;
      if (speed && typeof speed === 'object' && typeof speed.compressCache === 'boolean') {
        compress = speed.compressCache;
      }
    } catch { /* absent config → the shipped default */ }
    return { k: compress ? 'q8_0' : 'f16', v: 'f16' };
  }

  /** Best-effort: unreadable means the fallback estimate. */
  private async localHeader(modelId: string): Promise<GgufHeader | null> {
    // A vision model's weights sit in its own folder; a wrong path fails silently
    // into an upper-bound guess.
    const filePath = this.engine.modelFileInfo(modelId)?.path
      ?? path.join(installedDirFor(this.cacheDir(), modelId), `${modelId}.gguf`);
    try {
      const stamp = localHeaderStamp((await fs.promises.stat(filePath)).mtimeMs);
      const cached = this.headers.get(`local:${filePath}`, stamp);
      if (cached) return cached;
      const header = await readLocalGgufHeader(filePath);
      this.headers.set(`local:${filePath}`, stamp, header);
      return header;
    } catch {
      return null;
    }
  }

  /** Over HTTP Range. One per repo: all its quants share the shape. */
  private async repoHeader(repo: string, opts: QuantOption[]): Promise<GgufHeader | null> {
    const first = opts.find((o) => o.files.length > 0);
    if (!first) return null;
    const filePath = first.files[0];
    const stamp = hfHeaderStamp(first.sha256ByFile[filePath] ?? null);
    const cached = this.headers.get(`hf:${repo}`, stamp);
    if (cached) return cached;
    try {
      const header = await fetchRemoteGgufHeader(hfResolveUrl(repo, filePath), this.opts.fetchImpl as any);
      this.headers.set(`hf:${repo}`, stamp, header);
      return header;
    } catch {
      return null;
    }
  }

  /** Weights + KV of resident models. 'sleeping' is excluded (memory freed);
   *  'loading' counts, or a second model looks like it fits. */
  private async loadedBytes(
    models: EngineModel[], excludeId: string | null, vision = this.visionBytesByModel()
  ): Promise<number> {
    const cfg = readEngineConfig(this.home);
    const settings = this.modelSettings();
    const cache = this.cacheTypes();
    let sum = 0;
    for (const m of models) {
      if (m.id === excludeId) continue;
      if (!isResident(m.state)) continue;
      const ctx = contextLengthFor(m.id, settings, cfg.contextSize);
      const header = await this.localHeader(m.id);
      // Plus its projector; `sizeBytes` is weights only.
      sum += (m.sizeBytes ?? 0) + (vision.get(m.id) ?? 0)
        + kvCacheBytes(header, ctx, cache, m.sizeBytes ?? 0).bytes;
    }
    return sum;
  }

  /** Recommendations only; sizes and fit come from quants(). */
  curatedList(): Promise<CuratedModel[]> { return this.curated.get(); }

  search(query: string): Promise<HFSearchHit[]> { return this.hf.search(query); }

  /** Quants with a fit label. */
  async quants(repo: string): Promise<Array<QuantOption & { fit: FitEstimate }>> {
    const opts = await this.hf.quantOptions(repo);
    // Not downloaded yet, so no per-model setting applies.
    const contextLength = readEngineConfig(this.home).contextSize;
    const [header, pool, loadedBytes] = await Promise.all([
      this.repoHeader(repo, opts),
      this.pool(),
      this.engine.liveModels().then((m) => this.loadedBytes(m, null)).catch(() => 0),
    ]);
    const cache = this.cacheTypes();
    const availableBytes = this.available();
    const totalMemBytes = this.opts.totalMemBytes ?? os.totalmem();
    return opts.map((o) => {
      // Per quant: the headerless fallback scales with size.
      const kv = kvCacheBytes(header, contextLength, cache, o.totalSizeBytes);
      return {
      ...o,
      fit: estimateFit({
        modelBytes: o.totalSizeBytes,
        // The projector is resident too, and the row's size already includes it.
        visionBytes: o.visionBytes ?? 0,
        kvBytes: kv.bytes,
        kvIsUpperBound: kv.isUpperBound,
        contextLength,
        poolBytes: pool.poolBytes,
        poolIsGpu: pool.poolIsGpu,
        poolIsDedicatedVram: pool.isDedicatedVram,
        poolIsShared: pool.isShared,
        totalMemBytes,
        availableBytes,
        loadedBytes,
      }),
      };
    });
  }

  /** Create/swap-time guard. Unknown model or size → 'ok'. */
  async memoryCheck(modelId: string): Promise<MemoryVerdict> {
    const models = await this.engine.liveModels();
    const chosen = models.find((m) => m.id === modelId);
    const chosenBytes = chosen?.sizeBytes ?? 0;
    // Already in memory: what is free is free AFTER it, so counting it again warns about a model that is running.
    // A settings change unloads it first.
    if (chosenBytes <= 0 || isResident(chosen!.state)) return { verdict: 'ok', headline: '', detail: '' };
    const settings = this.modelSettings();
    // One scan, shared with loadedBytes.
    const vision = this.visionBytesByModel();
    // The model's own context length, not the engine default.
    const contextLength = contextLengthFor(modelId, settings, readEngineConfig(this.home).contextSize);
    const [header, pool, loadedBytes] = await Promise.all([
      this.localHeader(modelId),
      this.pool(),
      this.loadedBytes(models, modelId, vision),
    ]);
    const kv = kvCacheBytes(header, contextLength, this.cacheTypes(), chosenBytes);
    return checkMemoryForLoad({
      modelBytes: chosenBytes,
      // The projector alone can flip the verdict.
      visionBytes: vision.get(modelId) ?? 0,
      kvBytes: kv.bytes,
      kvIsUpperBound: kv.isUpperBound,
      contextLength,
      poolBytes: pool.poolBytes,
      poolIsGpu: pool.poolIsGpu,
      poolIsDedicatedVram: pool.isDedicatedVram,
      poolIsShared: pool.isShared,
      totalMemBytes: this.opts.totalMemBytes ?? os.totalmem(),
      availableBytes: this.available(),
      loadedBytes,
      dismissed: dismissedWarning(settings, modelId),
    });
  }

  /** Free bytes, walking up to the nearest existing ancestor (the cache dir may not
   *  exist yet). null = unknown, guard skipped. */
  private async freeBytesNear(dir: string): Promise<number | null> {
    if (this.opts.freeDiskBytes !== undefined) return this.opts.freeDiskBytes;
    let d = dir;
    for (let i = 0; i < 40; i++) {
      // Async: may be a slow external drive on a click path.
      try { const s = await fs.promises.statfs(d); return s.bavail * s.bsize; } catch { /* try parent */ } // benign: falls back to the parent folder
      const parent = path.dirname(d);
      if (parent === d) break;
      d = parent;
    }
    return null;
  }

  // In-flight remaining bytes, so two downloads can't both claim the same space.
  private inflight = new Map<string, { total: number; received: number; dir: string; modelId: string; latest: DownloadProgress }>();
  private jobs = new Map<string, { modelId: string; done: Promise<void> }>();
  /** Device of the nearest existing ancestor. */
  private async deviceOf(dir: string): Promise<number | null> {
    let d = dir;
    for (let i = 0; i < 40; i++) {
      try { return (await fs.promises.stat(d)).dev; } catch { /* try parent */ } // benign: falls back to the parent folder
      const parent = path.dirname(d);
      if (parent === d) break;
      d = parent;
    }
    return null;
  }
  /** Reserved bytes on the SAME device only. */
  private async reservedBytes(dir: string): Promise<number> {
    const mine = await this.deviceOf(dir);
    let sum = 0;
    for (const d of this.inflight.values()) {
      if (mine !== null && (await this.deviceOf(d.dir)) !== mine) continue;
      sum += Math.max(0, d.total - d.received);
    }
    return sum;
  }

  /** Published parts plus .partial, so a resume is judged on what is left. */
  private async bytesOnDiskFor(quant: QuantOption, targetDir: string): Promise<number> {
    // The download's OWN dir (a vision model's folder), or a resume is overcharged.
    const dir = downloadDirFor(targetDir, quant);
    let sum = 0;
    const paths = quant.visionFile ? [...quant.files, quant.visionFile.path] : quant.files;
    for (const filePath of paths) {
      const base = path.basename(filePath);
      for (const candidate of [base, `${base}.partial`]) {
        try { sum += (await fs.promises.stat(path.join(dir, candidate))).size; } catch { /* absent */ }
      }
    }
    return sum;
  }

  /** Disk guard, then start; progress on 'download-progress'. */
  async download(repo: string, quant: QuantOption, targetDir?: string): Promise<{ downloadId: string }> {
    // Undefined = the chosen folder. Resume and Add vision pass the model's own.
    const chosen = this.engine.downloadTarget();
    const target = targetDir ?? chosen.dir;
    const own = this.cacheDir();
    const firstId = path.basename(quant.files[0]).replace(/\.gguf$/i, '');
    if (target !== own) {
      // The drive may be unplugged; name it, claim no cause.
      const name = target === chosen.dir ? chosen.name : path.basename(target);
      // An unmounted mount point is still a directory and would fill the local disk.
      if (!(await isDirectory(target)) || await isLeftoverMountPoint(target, undefined, this.opts.mountContainer).catch(() => false)) { // benign: an unreadable folder is judged by isDirectory alone
        throw new Error(`The folder "${name}" isn't connected. Plug it in, or choose another download folder.`);
      }
      // Made here, async, so the downloader's sync steps find the drive awake.
      if (quant.visionFile) await fs.promises.mkdir(path.join(target, firstId)).catch((e: any) => { if (e?.code !== 'EEXIST') throw e; });
    }
    // Same model in two folders would leave the second copy invisible.
    const holder = this.engine.externalHolderOf(firstId);
    // A resume may target a sub-folder of the holder.
    const inHolder = holder && (target === holder.path || target.startsWith(holder.path + path.sep));
    if (holder && !inHolder) {
      throw new Error(`${firstId} is already installed in ${holder.name}. Delete it there first, or download to that folder.`);
    }
    if (target !== own && await fs.promises.stat(path.join(own, `${firstId}.gguf`)).then(() => true, () => false)) {
      throw new Error(`${firstId} is already installed on This computer. Delete it there first, or download to that folder.`);
    }
    const free = await this.freeBytesNear(target);
    if (free != null) {
      const refusal = checkDiskSpace(
        // Reserve the projector too (totalSizeBytes excludes it).
        quant.totalSizeBytes + (quant.visionFile?.size ?? 0),
        Math.max(0, free - await this.reservedBytes(target)),
        await this.bytesOnDiskFor(quant, target),
      );
      if (refusal) throw new Error(refusal);
    }
    const dl = this.getDownloader(target);
    // `start` is async; progress events carry their own id.
    const downloadId = await dl.start(repo, quant, (p: DownloadProgress) => {
      this.inflight.set(p.downloadId, { total: p.totalBytes, received: p.receivedBytes, dir: target, modelId: firstId, latest: p });
      this.emit('download-progress', p);
    });
    this.downloadDirs.set(downloadId, target);
    // Errors reach the UI as progress events; swallow here to avoid an unhandled
    // rejection.
    const done = dl.wait(downloadId).catch(() => {}).finally(() => { this.inflight.delete(downloadId); this.downloadDirs.delete(downloadId); this.jobs.delete(downloadId); });
    // Known from the start: a delete can arrive before the first progress event.
    this.jobs.set(downloadId, { modelId: firstId, done });
    return { downloadId };
  }

  cancel(downloadId: string): void { for (const dl of this.downloaders.values()) dl.cancel(downloadId); }

  /** Stop a model's running download and wait for it to let go of its files, before a delete. */
  async cancelFor(modelId: string): Promise<void> {
    const mine = [...this.jobs].filter(([, j]) => j.modelId === modelId);
    for (const [id] of mine) this.cancel(id);
    await Promise.all(mine.map(([, j]) => j.done));
  }

  /** The engine's list, each row carrying the download running for it now. */
  async installedModels(): Promise<InstalledLocalModel[]> {
    const rows = await this.engine.installedModels();
    for (const { modelId, latest: p } of this.inflight.values()) {
      if (p.state !== 'downloading' && p.state !== 'verifying') continue;
      const row = rows.find((m) => m.id === modelId);
      if (row) row.download = p;
      // Nothing on disk yet: the download still has a row, with its Pause.
      else rows.push({
        id: modelId, sizeBytes: p.receivedBytes, quant: p.quant, quantDescription: p.quant ? quantDescription(p.quant) : null, parts: p.parts,
        status: 'unfinished', partsPresent: 0, totalSizeBytes: p.totalBytes, repo: p.repo, download: p,
      });
    }
    return rows;
  }

  // ---- model folders: rules live in EngineManager / model-folders.ts

  modelFolders(opts: { probe?: boolean } = {}): Promise<ModelFolderInfo[]> { return this.engine.modelFolders(opts); }
  addFolder(folderPath: string): Promise<ModelFolderInfo[]> { return this.engine.addModelFolder(folderPath); }
  setDownloadFolder(folderPath: string | null): Promise<ModelFolderInfo[]> { return this.engine.setDownloadFolder(folderPath); }
  /** Refused while a download is writing there. */
  async removeFolder(folderPath: string): Promise<ModelFolderInfo[]> {
    if ([...this.downloadDirs.values()].some((d) => d === folderPath || d.startsWith(folderPath + path.sep))) {
      throw new Error('A download is writing into that folder. Cancel it or wait for it to finish, then remove the folder.');
    }
    return this.engine.removeModelFolder(folderPath);
  }

  /** `models:add-vision`. Move-then-fetch ordering lives in add-vision.ts. */
  async addVision(modelId: string): Promise<{ downloadId: string }> {
    return addVisionToModel(
      this.cacheDir(),
      modelId,
      {
        running: () => this.engine.engineRunning(),
        inFlightFor: (id) => this.engine.inFlightFor(id),
        unload: (id) => this.engine.unloadModel(id),
        modelState: (id) => this.engine.routerModelState(id),
        refreshModels: () => this.engine.refreshModels(),
      },
      // Always the app's own folder, the only place that repair exists.
      (repo, quant) => this.download(repo, quant, this.cacheDir()),
      this.opts.addVisionTiming ?? {},
    );
  }

  /** The manifest's checksums go stale when the publisher replaces a file: the resumed download would fetch
   *  everything, fail the check and delete it, every time. Asks once, briefly; null (no answer, nothing changed,
   *  or every file already here) means carry on from the record. Stale pieces are removed first. */
  private async republished(manifest: DownloadManifest, dir: string): Promise<QuantOption | null> {
    let option: QuantOption | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const listing = new HfClient(this.opts.fetchImpl as any, { maxAttempts: 1 }).quantOptions(manifest.repo!);
      const options = await Promise.race([listing, new Promise<never>((_r, reject) => { timer = setTimeout(() => reject(new Error('slow')), 5_000); })]);
      option = options.find((o) => o.files[0] === manifest.files[0]);
    } catch { return null; } // benign: offline is often why it stopped; the record still resumes
    finally { if (timer) clearTimeout(timer); }
    if (!option) return null;
    const differs = (a?: string | null, b?: string | null) => !!a && !!b && a !== b;
    const weights = option.totalSizeBytes !== manifest.totalSizeBytes
      || option.files.some((f) => differs(manifest.sha256ByFile[f], option!.sha256ByFile[f]));
    const old = manifest.visionFile;
    const next = old && option.visionFile?.path === old.path ? option.visionFile : old;
    const vision = !!old && !!next && (next.size !== old.size || differs(old.sha256, next.sha256));
    if (!weights && !vision) return null;
    const onDisk = (f: string) => path.join(dir, path.basename(f));
    const here = (f: string) => fs.promises.stat(onDisk(f)).then(() => true, () => false);
    // Only what is still being fetched is replaced: a finished model or vision file is never removed.
    const newWeights = weights && !(await Promise.all(manifest.files.map(here))).every(Boolean);
    const newVision = vision && !(await here(old!.path));
    if (!newWeights && !newVision) return null;
    // Split parts belong together, so finished parts go with the half-fetched one.
    for (const f of [...(newWeights ? manifest.files : []), ...(newVision ? [old!.path] : [])]) {
      await fs.promises.rm(onDisk(f), { force: true });
      await fs.promises.rm(`${onDisk(f)}.partial`, { force: true });
    }
    const eyes = newVision ? next! : old;
    return {
      quant: manifest.quant, description: '', files: manifest.files,
      totalSizeBytes: newWeights ? option.totalSizeBytes : manifest.totalSizeBytes,
      sha256ByFile: newWeights ? option.sha256ByFile : manifest.sha256ByFile,
      ...(eyes ? { visionFile: eyes, visionBytes: eyes.size } : {}),
    };
  }

  private resuming = new Map<string, Promise<{ downloadId: string }>>();
  /** Resume from the manifest; works with no listing (the network may be what failed). */
  resume(modelId: string): Promise<{ downloadId: string }> {
    // One at a time: a second press would remove stale pieces under the download the first one started.
    let pending = this.resuming.get(modelId);
    if (!pending) {
      pending = this.resumeOnce(modelId).finally(() => this.resuming.delete(modelId));
      this.resuming.set(modelId, pending);
    }
    return pending;
  }

  private async resumeOnce(modelId: string): Promise<{ downloadId: string }> {
    // The partial's folder, not necessarily the chosen one.
    const ext = this.engine.modelDirOf(modelId);
    const readRecord = async () => ext
      ? readManifestAsync(ext.dir, `${modelId}.gguf`)
      : readManifest(installedDirFor(this.cacheDir(), modelId), `${modelId}.gguf`);
    const manifest = await readRecord();
    // `repo: null` is the same as no manifest.
    if (!manifest || manifest.repo === null) {
      // The UI never offers Resume here; this guards IPC and remote.
      throw new Error(
        "This download has no record of where it came from, so it can't be resumed automatically. "
        + 'Find the model in search and download it again — it will continue from where it stopped.'
      );
    }
    if (isManifestComplete(manifest)) {
      // A finished download keeps its manifest, so this needs its own message.
      throw new Error('This download already finished, so there is nothing to resume.');
    }
    // Never while this model is already downloading: its part-file is in use.
    const running = [...this.jobs.values()].some((j) => j.modelId === modelId);
    const fresh = running ? null : await this.republished(manifest, ext ? ext.dir : installedDirFor(this.cacheDir(), modelId));
    // Asking takes seconds and there is no job yet for a Delete to cancel, so look again.
    if (!running && !await readRecord()) throw new Error('This model was deleted, so there is nothing to resume.');
    return this.download(manifest.repo, fresh ?? {
      quant: manifest.quant,
      description: '',
      files: manifest.files,
      totalSizeBytes: manifest.totalSizeBytes,
      sha256ByFile: manifest.sha256ByFile,
      // Carried forward, or remaining parts would be written flat beside the folder.
      ...(manifest.visionFile
        ? { visionFile: manifest.visionFile, visionBytes: manifest.visionFile.size }
        : {}),
    // Write to the partial's OWN dir (it may be nested), or the id ends up in two.
    // A vision partial is in <id>/, which the download makes, so target its parent.
    }, ext
      ? (manifest.visionFile && path.basename(ext.dir) === modelId ? path.dirname(ext.dir) : ext.dir)
      : this.cacheDir());
  }
}

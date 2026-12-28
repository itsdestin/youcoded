import { randomUUID } from 'crypto';
// The composition root ipc-handlers talks to: one EngineAcquisition and a lazy EngineSupervisor, engine config
// from ~/.youcoded/config.json, the engine:* surface, registryHook() for ProviderRegistry and
// catalogModels() for the model picker.
import { testCopyFolderRefusal } from '../test-copy';
import { EventEmitter } from 'events';
import * as path from 'path';
import * as fs from 'fs';
import { NativeHome } from '../native-home';
import { EngineAcquisition, InstalledEngine, EngineInstallDeferred, EngineAssetError, listDevices } from './engine-acquisition';
import type { EngineDevice } from './engine-acquisition';
import { speedTestRequest, readSpeedTimings, wholeModelBytes } from './speed-test';
import { makerSamplingFor } from './maker-sampling';
import { OwnEngine } from './own-engine';
import { EngineSupervisor, STOPPED_WHILE_STARTING, requestModelId, wasForceKilled, speedArgs } from './engine-supervisor';
import type { EngineSpawnConfig } from './engine-supervisor';
import { ENGINE_VERSION, OWN_ENGINE_VERSION, pickAsset, defaultBackend, assetVersion, isOwnVersion } from './engine-pin';
import type { EngineAsset } from './engine-pin';
import {
  readEngineConfig, updateEngineConfig, updateEngineSettings, nextStamp, settingsStamp, removeModelSettings,
  updateModelSettings, modelSettingsFor, updateModelFolders, migrateExtraFlags, modelFieldValue,
  cpuCores, readSpeed, ENGINE_MODEL_FIELDS, REPLY_FIELDS,
} from './engine-config';
import { localTurnOpen } from './local-turns';
import type { ModelSettingsPatch } from './engine-config';
import {
  presetFilePath, renderPresetFile, writePresetFile, parsePresetSections,
  parsePresetGlobal, parseExtraFlags, checkFlagsAgainstBinary, modelSectionEntries, globalSectionEntries,
} from './model-presets';
import type { BinaryCheckOptions, BinaryCheckResult } from './model-presets';
import { LoadTimes } from './load-times';
import { SettingsApply } from './settings-apply';
import {
  backendDeviceRefusal, isDeviceClassLoadError, smallestCompleteModel, routerErrorText, describeDuration,
  keptCurrentEngine, BACKEND_WORD, LOAD_PROBE_TIMEOUT_MS, type LoadProbeFailure,
} from './backend-switch-rules';
import { SlotPins, slotField } from './slot-pins';
import { contextLengthFor, kvCacheBytes } from '../models/fit-estimator';
import { readManifest, removeManifest, markManifestComplete, isManifestComplete, downloadTotalBytes } from '../models/download-manifest';
import { GgufHeaderCache, readLocalGgufHeader, localHeaderStamp, type GgufHeader } from '../models/gguf-header';
import { MtpFallback } from './mtp-fallback';
import {
  ModelFolderIndex, resolveFolders, toInstalledRow, driveNameFor, folderRefusal, isDirectory,
  type ExternalModel, type ResolvedFolder,
} from './model-folders';
import { classifyLoadFailure, driveAwayFailure, engineLoadReason, isRouterLoadFailure, loadFailureText, type LoadFailure } from './load-failure';
import * as os from 'os';
import { ManifestBackfill, defaultBackfillLookups, isStaleBackfillMiss } from '../models/manifest-backfill';
import type { BackfillCandidate, BackfillLookups } from '../models/manifest-backfill';
import { scanGgufCache, scanLocalDownloads, scanLocalDownloadsAsync, isComplete, visionModelIdsOnDisk } from './cache-scan';
import { parseGgufName, quantDescription } from '../models/quant-parser';
import { stripSplitSuffix } from '../../shared/gguf-split';
import { nativeModelLabel } from '../../shared/native-model-label';
import { detectGpu, backendOptions, gpuDeviceName } from '../models/gpu-detector';
import type { EngineHardware } from '../models/gpu-detector';
import type { GpuVendor } from '../../shared/model-manager-types';
import { checkRocmPrereqs } from './rocm-prereqs';
import { healInterruptedMove, interruptedMoveIds } from '../models/add-vision';
import type {
  EngineBackend, EngineInstallProgress, EngineStatus, EngineModel, EngineModelState, BackendOption,
  ReplyTimings, EngineSpeedSettings, EngineSettingsFacts,
} from '../../shared/engine-types';
import { SLEEP_MINUTE_CHOICES, PARALLEL_LIMITS } from '../../shared/engine-types';
import type { CatalogModel } from '../../shared/provider-types';
import type {
  InstalledLocalModel, ModelSettings, ModelSettingsWrite, ModelSettingsFacts, ReplySettings, StoredModelSettings,
  ModelFolderInfo,
} from '../../shared/model-manager-types';
import { REPLY_LIMITS, DRAFT_AHEAD_LIMITS, CONTEXT_CHOICES } from '../../shared/model-manager-types';

/** What ProviderRegistry's local-engine branch consumes. */
export interface LocalEngineHook {
  installed(): boolean;
  ensureRunning(): Promise<string>;   // OpenAI-compatible base URL (…/v1)
  fetchImpl(): typeof fetch;          // supervisor.trackedFetch — idle accounting sees every request
  /** Can the router actually SERVE this model right now? Fails OPEN. */
  ensureServable(modelId: string): Promise<boolean>;
  /** The drive's name when the model lives on an added folder that is not reachable, else null. */
  awayDrive?(modelId: string): Promise<string | null>;
  /** Report a finished reply's speed from the engine's final streamed frame. `null` (no timings)
   *  CLEARS the reading rather than leaving an older reply's number under a newer one. */
  recordReply(timings: ReplyTimings | null): void;
  /** The engine slot for a request: a chat's own (its session id), or the shared spare (slot-pins.ts). */
  slotFor?(modelId: string, key?: string, helper?: boolean): number | undefined;
}

/** The asset to install: the preferred backend if it ships one for this platform/arch, else CPU, else null.
 *  Returns the backend actually used. Windows arm64 has no Vulkan asset, only CPU. */
export function selectInstallAsset(
  platform: string, arch: string, preferred: EngineBackend
): { asset: EngineAsset; backend: EngineBackend } | null {
  const first = pickAsset(platform, arch, preferred);
  if (first) return { asset: first, backend: preferred };
  const cpu = pickAsset(platform, arch, 'cpu');
  if (cpu) return { asset: cpu, backend: 'cpu' };
  return null;
}

/** The window from a RAW /props reading, else our own configured -c, else a conservative default.
 *  A non-positive reading means "unknown": router mode reports `n_ctx: 0` for a model it has not loaded. */
export function resolveEffectiveContext(loadedRaw: unknown, configured: number | null): number {
  const loaded = typeof loadedRaw === 'number' && Number.isFinite(loadedRaw) && loadedRaw > 0 ? loadedRaw : null;
  return loaded ?? (configured && configured > 0 ? configured : 32_768);
}

// A model-less router-mode /props carries no slot field (measured on b10665), and a literal 0 means
// unknown, never "zero slots". A pure function so tests can reach the parsing.
export function resolveSlotCount(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null;
}

/** This computer's graphics chip: the only part of the card that is cached, because it cannot change while
 *  the app runs. Installed engine, ROCm libraries and reported devices are read fresh on every status(),
 *  since the panel is usually opened before anything is installed. */
export interface MachineChip { vendor: GpuVendor | null; gfxTarget: string | null; }

async function probeMachineChip(): Promise<MachineChip> {
  const gpu = await detectGpu();
  // Warm the ROCm reading on this deferred tick so synchronous status() reads it free.
  // AMD only: it shells out.
  if (gpu.vendor === 'amd') checkRocmPrereqs();
  return { vendor: gpu.vendor, gfxTarget: gpu.gfxTarget };
}

/** The graphics chip in the install's recorded device list. `undefined` = not known yet (no engine,
 *  or no list recorded); `null` = the engine looked and found none. */
function deviceNameOf(inst: InstalledEngine | null): string | null | undefined {
  return Array.isArray(inst?.devices) ? gpuDeviceName(inst.devices) : undefined;
}

// deleteModel: how long to wait for the engine to release a model (its process exits in ~150 ms,
// measured), and how hard a remove retries a busy file.
const RELEASE_WAIT_MS = 10_000;
/** After the standard engine could not be fetched to replace ours, how long until that is tried again. */
const STANDARD_RETRY_MS = 5 * 60_000;
/** How old a scan of the added folders may be before a plain reader (Settings opening, a send) asks for a new
 *  one. Long enough that one open of Settings is one scan; short enough that the next open is current. */
const FOLDER_READ_MAX_AGE_MS = 3_000;
const DELETE_RETRIES = 8;
const DELETE_RETRY_MS = 250;

/** Background attempts at one pin whose build would not start, before giving up on it. */
const AUTO_BOOT_TRIES = 2;

/** llama.cpp's own reply values, used where neither the file nor the maker says. */
const ENGINE_REPLY_DEFAULTS: ReplySettings = { temperature: 0.8, topK: 40, topP: 0.95, minP: 0.05, repeatPenalty: 1 };
const DEFAULT_DRAFT_AHEAD = Number(
  modelSectionEntries(null, { mtp: true }).find((e) => e.key === 'spec-draft-n-max')!.value,
);
const REPLY_WORDS: Record<keyof ReplySettings, string> = {
  temperature: 'Temperature', topK: 'Top K', topP: 'Top P', minP: 'Min P', repeatPenalty: 'Repeat penalty',
};
const SPEED_TEST_TIMEOUT_MS = 10 * 60_000;
const NOT_APPLIED = "Your last settings change hasn't taken effect yet. Run the speed test once it has.";

/** The supervisor's own wording for an engine that never came up. */
const START_FAILURE = /exited during startup|did not start within|could not be launched/;
/** Too slow says as much about a busy computer as about the engine. */
const SLOW_START = /did not start within/;
/** Another program holds the port: no engine would start. */
const PORT_TAKEN = /couldn't bind|address already in use/i;

// A quantized V cache is fatal whenever flash attention resolves off, and the engine decides that per model
// at load: nothing readable beforehand says it is safe here.
/** Above any model's trained length; the engine cannot even read far larger numbers. */
const MAX_CONTEXT = 1_048_576;
const CAN_COMPRESS_BOTH: boolean = false;

const sleepSeconds = (speed: EngineSpeedSettings): number =>
  (speed.sleepIdleMinutes === null ? -1 : speed.sleepIdleMinutes * 60);

export class EngineManager extends EventEmitter {
  private acquisition: EngineAcquisition;
  private readonly own: OwnEngine;
  private supervisor: EngineSupervisor | null = null;
  private supervisorBinary: string | null = null;
  private installing = false;
  /** The install() now running, for a second press to join, and its newest progress for status(). */
  private installRun: Promise<void> | null = null;
  private installProgress: EngineInstallProgress | null = null;
  private readonly settingsApply: SettingsApply;
  /** The supervisor state last acted on, to tell "just came up" from "still up" (notePresetInForce). */
  private lastSupervisorState: string | null = null;

  /** Past load durations on this machine — the bar's estimate where bytes can't be measured. */
  private readonly loadTimes: LoadTimes;
  /** Which engine slot each chat keeps (slot-pins.ts). Per run: slots empty when the engine restarts. */
  private readonly slotPins = new SlotPins();

  constructor(
    private home: NativeHome,
    // Kept on the instance: the manifest backfill's curated-list cache lives in here, built lazily.
    private userDataDir: string,
    private port: number,
    /** Test seams. `probeChip` stands in for the chip probe so a test can drive its FAILURE path. */
    private opts: {
      fetchImpl?: typeof fetch;
      supervisorOpts?: Record<string, unknown>;
      probeChip?: () => Promise<MachineChip>;
      /** What this computer is, for choosing our own build. Absent = always the standard engine. */
      hardware?: () => EngineHardware | null;
      /** Test seam: the verification load's cap. */
      loadProbeTimeoutMs?: number;
      /** Test seams for the settings-apply wait. */
      configApplyPollMs?: number;
      configApplyMaxWaitMs?: number;
      /** Test seam: `--list-devices`; the real one spawns the engine binary. */
      listDevices?: (binaryPath: string) => Promise<{ devices: EngineDevice[]; error?: string }>;
      /** Test seam: the save-time option check; the real one SPAWNS the engine binary. */
      checkFlags?: (opts: BinaryCheckOptions) => Promise<BinaryCheckResult>;
      /** Test seam: the backfill's curated list and Hugging Face answers. The default reaches the real
       *  network, so every suite that plants a complete model on disk must replace it. */
      backfillLookups?: BackfillLookups;
      /** Test seam: the added-folders index, so a suite can plant folders without a real drive. */
      folderIndex?: ModelFolderIndex;
    } = {}
  ) {
    super();
    this.folderIndex = opts.folderIndex ?? new ModelFolderIndex();
    this.swapWait = { pollMs: opts.configApplyPollMs ?? 1_000, maxMs: opts.configApplyMaxWaitMs ?? 10 * 60_000 };
    this.settingsApply = new SettingsApply({
      busy: () => this.replyInProgress(),
      // Per model: busy() is engine-wide, and a chat tab holds its model open without any request.
      inFlightFor: (id) => this.supervisor?.inFlightFor(id) ?? 0,
      writePresets: () => this.writeModelPresets(),
      reload: () => this.applyReload(),
      restart: () => this.applySpeed(),
      applyModels: (ids) => this.applyModelSettings(ids),
      markApplied: async (id) => { await updateModelSettings(this.home, id, { pendingApply: false }); },
      changed: () => { this.emit('status-changed'); },
    }, { pollMs: opts.configApplyPollMs, maxWaitMs: opts.configApplyMaxWaitMs });
    this.loadTimes = new LoadTimes(path.join(path.dirname(presetFilePath(home.root)), 'load-times.json'));
    // status() is synchronous and pull-only, so acquisition fills a missing device list in the background
    // and this callback pushes it; otherwise the "runs on" line stays wrong until some unrelated event.
    const engineRoot = path.join(userDataDir, 'engine');
    this.own = new OwnEngine(engineRoot, opts.hardware ?? (() => null));
    this.acquisition = new EngineAcquisition(
      engineRoot, opts.fetchImpl, () => this.emit('status-changed'), undefined, undefined,
      (version) => this.own.rank(version),
    );
  }

  // The index is IN MEMORY. Hot paths (preset writer, the 10 s model poll, spawnConfig) read it synchronously
  // and never touch a drive; only refreshFolders() does: single-flight, per-folder time-boxed, capped per caller.
  private readonly folderIndex: ModelFolderIndex;
  private readonly swapWait: { pollMs: number; maxMs: number };
  /** External sections the preset file was last written with; ensureServable rewrites only when they differ. */
  private writtenExternalSig = '[]';

  /** Draw from what is known and refresh behind it, so nothing waits on a drive to show.
   *  Only a folder NEVER looked at forces a wait (nothing to draw yet). */
  private async refreshFoldersSoft(capMs: number, maxAgeMs: number): Promise<void> {
    const paths = readEngineConfig(this.home).modelFolders.map((f) => f.path);
    if (paths.length > 0 && paths.every((p) => this.folderIndex.get(p) !== undefined)) {
      void this.refreshFolders(capMs, maxAgeMs).catch(() => {}); // benign: a slow or missing drive only means the list stays as it was
      return;
    }
    await this.refreshFolders(capMs, maxAgeMs);
  }

  /** Look at the added folders once in the background at app start, so the first Settings open draws at once. */
  warmFolders(): void { void this.refreshFolders(5000).catch(() => {}); } // benign: a slow or missing drive only means the first open waits for it

  /** The folder list as last sent, and the index version it was built from (modelFolders' probe path). */
  private lastFolderList: ModelFolderInfo[] | null = null;
  private lastFolderVersion = -1;

  private async refreshFolders(capMs: number, maxAgeMs?: number): Promise<void> {
    const paths = readEngineConfig(this.home).modelFolders.map((f) => f.path);
    if (paths.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // `maxAgeMs` = a plain reader (Settings opening, a send): take a recent scan or join the one running.
      // Without it the caller wants a scan at least as new as its own request (a download or delete finished).
      await Promise.race([this.folderIndex.refresh(paths, maxAgeMs === undefined ? {} : { maxAgeMs }), new Promise<void>((r) => { timer = setTimeout(r, capMs); })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  /** The added folders as resolved from the index, deduped ("first folder wins"). `ownIds` is whatever the
   *  caller already knows of the app's own models; the preset writer skips a clash itself, so [] is fine there. */
  private resolvedFolders(ownIds: Iterable<string> = []): ResolvedFolder[] {
    return resolveFolders(ownIds, readEngineConfig(this.home).modelFolders, this.folderIndex);
  }

  /** Complete, servable models in connected added folders: what gets a preset section. Incomplete sets never
   *  do (a section for a half-downloaded file is a ghost row that cannot load). */
  private externalPresetModels(): { id: string; path: string; mmproj: string | null }[] {
    return this.resolvedFolders().flatMap((f) => f.models.filter((m) => m.complete)
      .map((m) => ({ id: m.id, path: m.firstPath, mmproj: m.projectorPath })));
  }

  /** The folder list the last poll read from config.json (see spawnConfig), so a poll costs two config reads. */
  private pollFolders: { at: number; folders: ReturnType<typeof readEngineConfig>['modelFolders'] } | null = null;
  private externalEngineModels(): EngineModel[] {
    const fresh = this.pollFolders && Date.now() - this.pollFolders.at < 1500 ? this.pollFolders.folders : null;
    return (fresh ? resolveFolders([], fresh, this.folderIndex) : this.resolvedFolders()).flatMap((f) => f.models.filter((m) => m.complete)
      .map((m) => ({ id: m.id, sizeBytes: m.bytesPublished, loaded: false, state: 'unloaded' as const })));
  }

  /** A model in an added folder, by id (connected folders only). */
  private findExternal(id: string): { model: ExternalModel; folder: ResolvedFolder } | null {
    for (const folder of this.resolvedFolders()) {
      const model = folder.models.find((m) => m.id === id);
      if (model) return { model, folder };
    }
    return null;
  }

  /** Weights path and vision-file size for a model in an added folder, or null. Memory only, no I/O. */
  modelFileInfo(id: string): { path: string; visionBytes: number } | null {
    const hit = this.findExternal(id);
    return hit ? { path: hit.model.firstPath, visionBytes: hit.model.visionBytes } : null;
  }

  /** A model's own directory (where its manifest is) and its added folder (where a resumed download
   *  writes). Null = not in an added folder. */
  modelDirOf(id: string): { dir: string; folderPath: string } | null {
    const hit = this.findExternal(id);
    return hit ? { dir: hit.model.dir, folderPath: hit.folder.path } : null;
  }

  /** Vision-file bytes per model id, for models in added folders (memory-check input). */
  externalVisionBytes(): Map<string, number> {
    const out = new Map<string, number>();
    for (const f of this.resolvedFolders()) for (const m of f.models) if (m.visionBytes > 0) out.set(m.id, m.visionBytes);
    return out;
  }

  /** The folder that holds `id` in ANY added folder, connected or not - for "already installed elsewhere". */
  externalHolderOf(id: string): { name: string; path: string } | null {
    for (const f of this.resolvedFolders()) {
      if (f.models.some((m) => m.id === id) || f.away.some((r) => r.id === id)) return { name: f.name, path: f.path };
    }
    return null;
  }

  /** Where "Download" puts a new model: the app's own folder unless an added one was chosen.
   *  `connected` is the index's last answer; the caller checks the disk before writing. */
  downloadTarget(): { dir: string; name: string; builtIn: boolean; connected: boolean } {
    const cfg = readEngineConfig(this.home);
    const f = cfg.downloadFolder ? cfg.modelFolders.find((x) => x.path === cfg.downloadFolder) : undefined;
    if (!f) return { dir: cfg.cacheDir, name: 'This computer', builtIn: true, connected: true };
    return { dir: f.path, name: f.name, builtIn: false, connected: this.folderIndex.get(f.path)?.connected === true };
  }

  /** The "Model folders" list: the app's own folder first, then added ones in order. `probe` is the open
   *  screen's cheap re-check: it stats folder roots and scans only when one answers differently, so a
   *  timer never walks a drive. */
  async modelFolders(opts: { probe?: boolean } = {}): Promise<ModelFolderInfo[]> {
    const cfg = readEngineConfig(this.home);
    if (opts.probe) {
      const changed = await this.folderIndex.rootsChanged(cfg.modelFolders.map((f) => f.path));
      if (changed) await this.refreshFolders(2500);
      // Unchanged: resend the last list; rebuilding walks the app's own models folder on every tick.
      else if (this.lastFolderList && this.folderIndex.version === this.lastFolderVersion) return this.lastFolderList;
    } else {
      // Opening Settings is ONE scan however many widgets ask, drawn from what is known while it refreshes.
      await this.refreshFoldersSoft(2500, FOLDER_READ_MAX_AGE_MS);
    }
    const versionSeen = this.folderIndex.version;
    // The app's own folder is scanned once and used for both the count and the clash rule.
    const ownScan = await scanLocalDownloadsAsync(cfg.cacheDir);
    const own = ownScan.filter(isComplete).length;
    const resolved = this.resolvedFolders(ownScan.map((d) => d.modelId));
    const dl = cfg.downloadFolder;
    const list: ModelFolderInfo[] = [
      { path: cfg.cacheDir, name: 'This computer', builtIn: true, connected: true, modelCount: own, isDownloadTarget: dl === null },
      ...resolved.map((f) => ({
        path: f.path, name: f.name, builtIn: false, connected: f.connected,
        modelCount: f.connected ? f.models.filter((m) => m.complete).length : f.away.filter((r) => r.status === 'complete').length,
        // Said when a look was cut short or skipped models, so the screen can tell the user (never silently).
        ...(f.connected && this.folderNote(f.path) ? { note: this.folderNote(f.path)! } : {}),
        isDownloadTarget: dl === f.path,
      })),
    ];
    this.lastFolderList = list; this.lastFolderVersion = versionSeen;
    return list;
  }

  /** One plain line when the last look at a folder did not see everything, else null. */
  private folderNote(folderPath: string): string | null {
    const scan = this.folderIndex.get(folderPath);
    if (!scan?.connected) return null;
    if (scan.truncated || scan.unreliable || scan.skippedUnservable > 0) return "Some models here couldn't be listed.";
    return null;
  }

  /** Add a folder to the list. Lists, copies and moves nothing; the models in it simply start appearing. */
  async addModelFolder(requested: string): Promise<ModelFolderInfo[]> {
    const outside = testCopyFolderRefusal(requested);
    if (outside) throw new Error(outside);
    const cfg = readEngineConfig(this.home);
    const refusal = await folderRefusal(requested, cfg.cacheDir, cfg.modelFolders.map((f) => f.path), os.homedir());
    if (refusal) throw new Error(refusal);
    const real = await fs.promises.realpath(requested);
    await updateModelFolders(this.home, (cur) => ({
      folders: cur.folders.some((f) => f.path === real) ? cur.folders : [...cur.folders, { path: real, name: driveNameFor(real), seen: [] }],
      downloadFolder: cur.downloadFolder,
    }));
    await this.refreshFolders(5000);
    await this.refreshModels();
    return this.modelFolders();
  }

  /** Take a folder off the list. Touches no file. Refused while one of its models is answering a message
   *  (the reload that follows would cut the reply); the caller (ModelManager) checks downloads first. */
  async removeModelFolder(folderPath: string): Promise<ModelFolderInfo[]> {
    const hit = this.resolvedFolders().find((f) => f.path === folderPath);
    const busy = hit?.models.find((m) => this.inFlightFor(m.id) > 0);
    if (busy) throw new Error(`${busy.id} is answering a message right now. Remove the folder when it has finished.`);
    await updateModelFolders(this.home, (cur) => ({
      folders: cur.folders.filter((f) => f.path !== folderPath),
      // Stated explicitly: a removed download folder falls back to "This computer".
      downloadFolder: cur.downloadFolder === folderPath ? null : cur.downloadFolder,
    }));
    this.folderIndex.drop(folderPath);
    await this.refreshModels();
    return this.modelFolders();
  }

  /** Choose where new downloads go: null = This computer, else the path of an added folder. */
  async setDownloadFolder(folderPath: string | null): Promise<ModelFolderInfo[]> {
    const cfg = readEngineConfig(this.home);
    if (folderPath !== null && !cfg.modelFolders.some((f) => f.path === folderPath)) {
      throw new Error('That folder is not in the list. Add it first.');
    }
    await updateModelFolders(this.home, (cur) => ({ folders: cur.folders, downloadFolder: folderPath }));
    return this.modelFolders();
  }

  /** Built lazily, the first time a model on disk has no manifest: an app whose downloads all carry
   *  one never reads the curated cache or opens a socket. */
  private backfill: ManifestBackfill | null = null;

  private manifestBackfill(): ManifestBackfill {
    if (!this.backfill) {
      this.backfill = new ManifestBackfill(
        this.opts.backfillLookups ?? defaultBackfillLookups(this.userDataDir, this.opts.fetchImpl),
      );
    }
    return this.backfill;
  }

  /** Settles when the backfill pass in flight is over, so tests can tear down safely. */
  backfillIdle(): Promise<void> {
    return this.backfill?.whenIdle() ?? Promise.resolve();
  }

  /** The usable install, preferring the CONFIGURED backend so a leftover non-booting build
   *  cannot shadow the working one. */
  private currentInstall(): InstalledEngine | null {
    return this.acquisition.installed(readEngineConfig(this.home).backend ?? undefined);
  }

  /** The chip probe runs once, on a later tick: it shells out (nvidia-smi, PowerShell capped at 4 s each,
   *  ldconfig) and status() is synchronous. The 'status-changed' push is the only delivery of the answer,
   *  so it MUST fire on failure too, or the card waits forever. */
  private chip: MachineChip | null = null;
  private chipProbing = false;

  private warmChip(): void {
    if (this.chip || this.chipProbing) return;
    this.chipProbing = true;
    const probe = this.opts.probeChip ?? probeMachineChip;
    setImmediate(() => {
      void (async () => {
        try {
          this.chip = await probe();
        } catch {
          // A probe that throws still has to settle with an answer.
          this.chip = { vendor: null, gfxTarget: null };
        }
        this.chipProbing = false;
        // Outside the try/catch: the card waits on this push on both paths.
        this.emit('status-changed');
      })();
    });
  }

  /** Faster builds to offer now, recomputed per status() from the cached chip, the installed backend and
   *  ROCm prerequisites. Undefined until the chip probe has answered. */
  private currentBackendOptions(inst: InstalledEngine | null, cacheDir: string): BackendOption[] | undefined {
    const chip = this.chip;
    if (!chip) return undefined;
    // With no model on disk the last check (a real load) cannot run; say so on the row
    // so a switch is not read as fully proven.
    const note = scanGgufCache(cacheDir).length === 0
      ? 'Checked when your first model loads.'
      : undefined;
    return backendOptions({
      platform: process.platform,
      arch: process.arch,
      vendor: chip.vendor,
      gfxTarget: chip.gfxTarget,
      installedBackend: inst?.backend ?? null,
      // Free: the chip probe primed this cache.
      rocmPrereqsSatisfied: chip.vendor === 'amd' ? checkRocmPrereqs().satisfied : false,
    // Only on a pressable row: a 'needs-prereqs' row would read as two unrelated instructions.
    }).map((o) => (note && o.state === 'ready' ? { ...o, note } : o));
  }

  /** The compute devices recorded at install (`--list-devices`); the estimator scores against the first
   *  GPU's pool. Null for a marker without the field: fit-estimator then uses detected VRAM or RAM and
   *  never claims "fits on your GPU". */
  installedDevices(): unknown {
    return this.currentInstall()?.devices ?? null;
  }

  /** The last measured reply; `undefined`, never zero, until there is one. */
  private lastReply: ReplyTimings | undefined;

  /** Called at the end of every local reply. status() is pull-only, so the push is what updates the card. */
  recordReply(timings: ReplyTimings | null): void {
    this.lastReply = timings ?? undefined;
    this.emit('status-changed');
  }

  status(): EngineStatus {
    const cfg = readEngineConfig(this.home);
    const inst = this.currentInstall();
    const supState = this.supervisor?.status() ?? 'stopped';
    this.warmChip();
    return {
      // Undefined (not []) until the chip probe answers.
      backendOptions: this.currentBackendOptions(inst, cfg.cacheDir),
      deviceName: deviceNameOf(inst),
      // Undefined until known: the card must not assert "nothing loaded" or a speed unasked.
      loadedModelsBytes: this.supervisor?.loadedModelsBytes(),
      lastReply: this.lastReply,
      installing: this.installing,
      installProgress: this.installProgress,
      installed: inst !== null,
      installedVersion: inst?.version ?? null,
      // The version THIS computer should be on, so the card offers an update only when one applies.
      pinnedVersion: this.own.targetVersion(inst?.backend ?? cfg.backend ?? defaultBackend(process.platform)),
      backend: inst?.backend ?? null,
      state: inst === null ? 'not-installed' : supState,
      errorMessage: supState === 'error'
        ? 'The engine crashed repeatedly and was stopped. Press "Restart engine" to try again.'
        : undefined,
      cacheDir: cfg.cacheDir,
      contextSize: cfg.contextSize,
      port: this.port,
      speed: cfg.speed,
      // True = saved, not yet picked up by the engine ("Applies after the current reply").
      configApplyPending: this.settingsApply.pending,
      // Separate from `configApplyPending`, which is also true while an idle engine drains the queue:
      // only a busy engine means a reply is holding the change up.
      configApplyWaitingForReply: this.settingsApply.pending && this.replyInProgress(),
      configApplyError: this.settingsApply.error,
      // Only a RUNNING engine can answer: `presetActive` is false while stopped or starting,
      // which would wrongly report per-model settings as ignored.
      modelSettingsInForce: supState === 'running' ? (this.supervisor?.presetInForce() ?? false) : undefined,
      // Why, in the refuser's words; same run as the flag above.
      modelSettingsError: supState === 'running' ? (this.supervisor?.presetProblem() ?? null) : undefined,
    };
  }

  /** One engine-wide settings write (`engine:set-config`). Everything is checked before anything is saved;
   *  APPLYING waits on `settingsApply`, so no reply is interrupted. */
  setConfig(patch: { contextSize?: number; speed?: Partial<EngineSpeedSettings> }): Promise<void> {
    return this.queued('engine', () => this.saveConfig(patch));
  }

  private saveQueues = new Map<string, Promise<unknown>>();
  /** One save at a time per target: a save reads, waits on the engine's check, then writes. */
  private queued<T>(target: string, job: () => Promise<T>): Promise<T> {
    const next = (this.saveQueues.get(target) ?? Promise.resolve()).then(job);
    this.saveQueues.set(target, next.catch(() => {})); // benign: the caller of `next` gets the failure
    return next;
  }

  private async saveConfig(patch: { contextSize?: number; speed?: Partial<EngineSpeedSettings> }): Promise<void> {
    let cfg = readEngineConfig(this.home);
    let contextSize: number | undefined;
    if (patch.contextSize !== undefined) {
      if (!Number.isFinite(patch.contextSize) || patch.contextSize < 1024) {
        throw new Error('Context length must be at least 1024 tokens.');
      }
      if (patch.contextSize > MAX_CONTEXT) throw new Error(`Context length must be at most ${MAX_CONTEXT} tokens.`);
      contextSize = Math.floor(patch.contextSize);
    }
    const speed = await this.checkedSpeed(patch.speed ?? {});
    const next: EngineSpeedSettings = { ...cfg.speed, ...speed };
    const differs = (k: keyof EngineSpeedSettings) => next[k] !== cfg.speed[k];
    const contextChanged = contextSize !== undefined && contextSize !== cfg.contextSize;
    // Preset `[*]` values are re-read in place; command-line options need a fresh process.
    const reload = contextChanged || differs('sleepIdleMinutes') || differs('chunk');
    const restart = (['speculative', 'compress', 'parallel', 'threads', 'device'] as const).some(differs);
    if (contextSize === undefined && Object.keys(speed).length === 0) return;

    if (reload || restart) {
      // A chip that is gone is left off the command line, or no every-model change could ever be saved.
      const usable = await this.usableDevice(next.device);
      await this.dryRun({
        modelId: 'model', entries: [],
        globalEntries: globalSectionEntries({
          contextSize: contextSize ?? cfg.contextSize, sleepIdleSeconds: sleepSeconds(next), chunk: next.chunk,
        }),
        args: speedArgs({ ...next, device: usable }),
      });
      cfg = readEngineConfig(this.home);
    }
    await updateEngineSettings(this.home, { contextSize, speed });
    this.emit('status-changed');   // the saved value is visible at once
    if (reload) this.settingsApply.request('reload');
    if (restart) this.settingsApply.request('restart');
  }

  /** The patch with only known keys and valid values; a bad one throws a sentence for the screen. */
  private async checkedSpeed(patch: Partial<EngineSpeedSettings>): Promise<Partial<EngineSpeedSettings>> {
    const out: Partial<EngineSpeedSettings> = {};
    if (patch.speculative !== undefined) {
      if (typeof patch.speculative !== 'boolean') throw new Error('"Guess ahead" must be on or off.');
      out.speculative = patch.speculative;
    }
    if (patch.compress !== undefined) {
      if (patch.compress !== 'off' && patch.compress !== 'half' && patch.compress !== 'both') {
        throw new Error('Compression must be Off, Half or Both.');
      }
      if (patch.compress === 'both' && !CAN_COMPRESS_BOTH) {
        throw new Error("Compressing both halves isn't available: it can stop every model from loading on this computer.");
      }
      out.compress = patch.compress;
    }
    if (patch.sleepIdleMinutes !== undefined) {
      if (patch.sleepIdleMinutes !== null && !SLEEP_MINUTE_CHOICES.some((m) => m === patch.sleepIdleMinutes)) {
        throw new Error(`Sleep time must be ${SLEEP_MINUTE_CHOICES.join(', ')} minutes, or never.`);
      }
      out.sleepIdleMinutes = patch.sleepIdleMinutes;
    }
    if (patch.chunk !== undefined) {
      if (patch.chunk !== 'standard' && patch.chunk !== 'large' && patch.chunk !== 'largest') {
        throw new Error('Reading size must be Standard, Large or Largest.');
      }
      out.chunk = patch.chunk;
    }
    const count = (v: unknown, min: number, max: number, what: string): number | null => {
      if (v === null) return null;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
        throw new Error(`${what} must be a whole number from ${min} to ${max}, or Automatic.`);
      }
      return v;
    };
    if (patch.parallel !== undefined) out.parallel = count(patch.parallel, PARALLEL_LIMITS.min, PARALLEL_LIMITS.max, 'Replies at once');
    if (patch.threads !== undefined) out.threads = count(patch.threads, 1, cpuCores(), 'Processor threads');
    if (patch.device !== undefined) {
      if (patch.device !== null) {
        const devices = await this.devices();
        if (!devices?.some((d) => d.id === patch.device)) {
          throw new Error('That graphics chip is not one the engine can use on this computer.');
        }
      }
      out.device = patch.device;
    }
    return out;
  }

  /** Only the binary knows what it will start with: nothing it has not accepted is saved. */
  private async dryRun(opts: Omit<BinaryCheckOptions, 'binaryPath'>): Promise<void> {
    const binaryPath = this.currentInstall()?.binaryPath;
    if (!binaryPath) return;
    const verdict = await (this.opts.checkFlags ?? checkFlagsAgainstBinary)({ binaryPath, ...opts });
    if (verdict.ok) return;
    if (!verdict.unanswered) throw new Error(verdict.message);
    throw new Error(`The local engine did not answer the check, so nothing was changed. (${verdict.message})`);
  }

  private deviceCache: { binaryPath: string; devices: Promise<{ id: string; name: string }[] | null> } | null = null;

  /** The graphics chips `--list-devices` names, asked once per binary unless `fresh`; null = it could not say. */
  private devices(fresh = false): Promise<{ id: string; name: string }[] | null> {
    const binaryPath = this.currentInstall()?.binaryPath;
    if (!binaryPath) return Promise.resolve(null);
    if (fresh || this.deviceCache?.binaryPath !== binaryPath) {
      const list = this.opts.listDevices ?? listDevices;
      this.deviceCache = {
        binaryPath,
        devices: list(binaryPath).then((r) => {
          if (r.error) { this.deviceCache = null; return null; }   // ask again next time
          return r.devices.filter((d) => d.isGpu).map((d) => ({ id: d.backend, name: d.name }));
        }),
      };
    }
    return this.deviceCache.devices;
  }

  /** The saved chip, or null once the engine no longer lists it (unplugged, or another backend's name).
   *  Asked afresh: a chip can go while the app runs. */
  private async usableDevice(device: string | null): Promise<string | null> {
    if (!device) return null;
    const list = await this.devices(true);
    return list && !list.some((d) => d.id === device) ? null : device;
  }

  async engineSettingsFacts(): Promise<EngineSettingsFacts> {
    const stored = readEngineConfig(this.home).speed.device;
    return {
      ...(stored ? { storedDevice: stored } : {}),
      devices: (await this.devices(stored !== null)) ?? [],
      canCompressBoth: CAN_COMPRESS_BOTH,
      cores: cpuCores(),
      computerName: (this.computerName ??= os.hostname()),
    };
  }
  private computerName: string | null = null;

  /** Alias of setConfig for the `engine:set-context` callers. */
  async setContext(contextSize: number): Promise<void> {
    await this.setConfig({ contextSize });
  }

  /** Rewrite `~/.youcoded/engine/models.ini` from config.json + what is on disk: engine-wide values in `[*]`,
   *  one section per model. Sections only for ids the scan found: one for a deleted model resurrects it
   *  as a row that can never load. */
  private writeModelPresets(): void {
    const cfg = readEngineConfig(this.home);
    const filePath = presetFilePath(this.home.root);
    // A model with an unapplied change keeps the section on disk: `?reload=1` unloads a model whose section
    // changed, so another model's reload would cut its reply.
    const held = new Map<string, readonly string[]>();
    const waiting = Object.keys(cfg.models).filter((id) => cfg.models[id].pendingApply === true);
    // `[*]` needs the same hold while `needsReload`: models without their own value inherit its ctx-size,
    // so an unrelated reload (a download finishing) would carry the queued change and kill a reply.
    // The same goes for sleep time and reading size.
    const holdGlobal = this.settingsApply.needsReload;
    let existing = '';
    if (waiting.length > 0 || holdGlobal) {
      try { existing = fs.readFileSync(filePath, 'utf8'); } catch { existing = ''; } // no file yet = no section
    }
    if (waiting.length > 0) {
      const sections = parsePresetSections(existing);
      // NOT held: a section the spawn omitted because the engine refused it. This render restores it, so
      // the next reload 500s and other models' changes in that write wait for the next spawn. The engine
      // keeps its current presets; only the supervisor knows which id was dropped.
      for (const id of waiting) held.set(id, sections.get(id) ?? []);
    }
    const contents = renderPresetFile({
      contextSize: cfg.contextSize,
      sleepIdleSeconds: sleepSeconds(cfg.speed),
      chunk: cfg.speed.chunk,
      // Nothing on disk to hold: no engine reads different values, so the config's are written.
      globalLines: holdGlobal ? parsePresetGlobal(existing) : undefined,
      modelIds: scanGgufCache(cfg.cacheDir).map((m) => m.id),
      settings: cfg.models,
      preserve: held.size > 0 ? held : undefined,
      mtpModelIds: this.mtpModelIds,
      makerSampling: this.makerSampling,
      speculative: cfg.speed.speculative,
      externalModels: this.externalPresetModels(),
    });
    writePresetFile(filePath, contents);
    this.writtenExternalSig = JSON.stringify(this.externalPresetModels());
  }

  /** Ask the running router to re-read its preset file; no restart. Sends `?reload=1` itself because
   *  refreshModels() swallows failures, and a refused reload leaves the OLD settings in force with
   *  nothing looking wrong. */
  private async applyReload(): Promise<void> {
    if (!this.supervisor || this.supervisor.status() !== 'running') return; // its next boot reads the file
    const url = `http://127.0.0.1:${this.port}/models?reload=1`;
    const res = await this.supervisor.authedFetch(url, { method: 'GET' }); // authedFetch: the engine demands a password only its supervisor holds
    if (!res.ok) {
      const detail = res.statusText ? `${res.status} ${res.statusText}` : String(res.status);
      throw new Error(`The engine would not re-read its settings (HTTP ${detail}). It is still running with the previous ones.`);
    }
    // One reload only: it is a write, and the supervisor's model poll picks up what it unloaded.
    this.emit('status-changed');
  }

  /** Apply a speed switch by respawning. `supervisorBinary = null` is REQUIRED, or rebuildSupervisor dedups
   *  on binaryPath and the OLD flags return. A stopped engine stays stopped: booting it would take
   *  gigabytes of memory just to apply a setting. */
  private async applySpeed(): Promise<void> {
    const wasRunning = this.supervisor?.status() === 'running';
    if (this.supervisor) { await this.supervisor.stop(); this.supervisorBinary = null; }
    if (wasRunning) {
      const inst = this.currentInstall();
      if (inst) {
        await this.startEngine(inst);
      }
    }
    this.emit('status-changed');
  }

  /** One model's stored settings, including `pendingApply` and `lastLoadError`.
   *  An untouched model reads as all defaults. */
  modelSettings(modelId: string): StoredModelSettings {
    const stored = modelSettingsFor(readEngineConfig(this.home).models, modelId);
    const unread = stored.pendingApply && this.supervisor?.status() === 'running' && !this.supervisor.presetInForce();
    return unread ? { ...stored, presetOff: true } : stored;
  }

  /** Save one model's settings. The preset file is NOT rewritten here: any `?reload=1` unloads a changed
   *  model mid-reply, so the change is marked `pendingApply` and lands when the model is quiet.
   *  `dismissMemoryWarning` is a signal: main stamps the resolved context length itself. */
  setModelSettings(
    // The named shared type: every surface sends this one patch.
    modelId: string,
    patch: ModelSettingsWrite,
  ): Promise<StoredModelSettings> {
    return this.queued(`model:${modelId}`, () => this.saveModelSettings(modelId, patch, { undo: false }));
  }

  /** Put back everything changed since the model last loaded, so it can load again. */
  undoLastChange(modelId: string): Promise<StoredModelSettings> {
    return this.queued(`model:${modelId}`, () => {
      const before = this.modelSettings(modelId).lastChange?.before;
      if (!before) throw new Error('There is nothing to undo for this model.');
      return this.saveModelSettings(modelId, before, { undo: true });
    });
  }

  private async saveModelSettings(
    modelId: string, patch: ModelSettingsWrite, { undo }: { undo: boolean },
  ): Promise<StoredModelSettings> {
    if (typeof modelId !== 'string' || !modelId) throw new Error('A model settings save needs a model id.');
    const current = this.modelSettings(modelId);
    const clean: ModelSettingsPatch = {};
    const take = <K extends keyof ModelSettings>(key: K, refusal: string) => {
      if (patch[key] === undefined) return;
      const value = modelFieldValue(key, patch[key]);
      if (value === undefined) throw new Error(refusal);
      (clean as Partial<ModelSettings>)[key] = value;
    };

    // Same floor and sentence as the engine-wide setting.
    if (typeof patch.contextLength === 'number' && !(patch.contextLength >= 1024)) {
      throw new Error('Context length must be at least 1024 tokens.');
    }
    take('contextLength', 'Context length must be at least 1024 tokens.');
    take('keepLoaded', '"Keep loaded" must be on or off.');
    take('gpuLayers', 'Graphics-chip layers must be a whole number, or Auto.');
    take('extraFlags', 'Extra engine options must be text.');
    take('draftAhead', `How far to guess ahead must be a whole number from ${DRAFT_AHEAD_LIMITS.min} to ${DRAFT_AHEAD_LIMITS.max}.`);
    take('expertsOnCpu', '"Keep expert layers on the processor" must be on or off.');
    for (const key of REPLY_FIELDS) {
      const { min, max, whole } = REPLY_LIMITS[key];
      take(key, `${REPLY_WORDS[key]} must be a ${whole ? 'whole ' : ''}number from ${min} to ${max}.`);
    }

    // With no engine there is nothing to check typed options against.
    if (clean.extraFlags && clean.extraFlags !== current.extraFlags && !this.currentInstall()?.binaryPath) {
      throw new Error("The local engine isn't installed, so these extra options couldn't be checked. Nothing was changed.");
    }

    // Undo restores what was there, which may hold options a control has since taken over.
    if (clean.extraFlags !== undefined && !undo) {
      const parsed = parseExtraFlags(clean.extraFlags, { saved: current.extraFlags });
      // The parser's message is the user's — it names the option they typed.
      if (!parsed.ok) throw new Error(parsed.message);
    }

    if (!undo && typeof clean.contextLength === 'number' && clean.contextLength !== current.contextLength) {
      const file = await this.modelFile(modelId);
      const max = (file && (await this.localHeader(file))?.contextLength) || MAX_CONTEXT;
      if (clean.contextLength > max) throw new Error(`Context length for this model must be at most ${max} tokens.`);
    }

    // A save changing no engine field (a dismissal, the same values) must not mark pending:
    // applying ends in an unload the user did not ask for.
    const differing = (from: StoredModelSettings) => ENGINE_MODEL_FIELDS.filter((k) => clean[k] !== undefined && clean[k] !== from[k]);

    if (differing(current).length > 0) {
      // The router refuses to START on a bad line in ANY section, so one bad save takes every local model down.
      const cfg = readEngineConfig(this.home);
      await this.dryRun({
        modelId,
        entries: modelSectionEntries({ ...current, ...(clean as Partial<ModelSettings>) }, {
          mtp: cfg.speed.speculative && this.mtpModelIds.has(modelId),
          maker: this.makerSampling.get(modelId),
        }),
      });
    }

    // Read again: a finished speed test or a successful load may have written during the check.
    const latest = this.modelSettings(modelId);
    const changed = differing(latest);
    const changesEngine = changed.length > 0;
    const after: StoredModelSettings = { ...latest, ...(clean as Partial<ModelSettings>) };

    if (patch.dismissMemoryWarning !== undefined) {
      if (patch.dismissMemoryWarning) {
        // Resolved effective length as it will stand after this save. A renderer-supplied number could
        // keep the warning silenced for a model that now needs four times the memory.
        const cfg = readEngineConfig(this.home);
        clean.memoryWarningDismissed = {
          at: Date.now(),
          contextLength: contextLengthFor(modelId, { ...cfg.models, [modelId]: after }, cfg.contextSize),
        };
      } else {
        clean.memoryWarningDismissed = null;
      }
    }

    if (changesEngine) {
      clean.pendingApply = true;
      clean.settingsChangedAt = nextStamp(latest.settingsChangedAt);
      // The oldest value of each field wins: Undo goes back to what last loaded, not one save.
      const before: Record<string, unknown> = {
        ...Object.fromEntries(changed.map((k) => [k, latest[k]])), ...latest.lastChange?.before,
      };
      for (const [k, v] of Object.entries(before)) if (after[k as keyof ModelSettings] === v) delete before[k];
      clean.lastChange = undo || Object.keys(before).length === 0 ? null
        : { at: Date.now(), before: before as Partial<ModelSettings> };
      if (latest.speedTest) clean.speedTest = { ...latest.speedTest, settingsChanged: true };
    } else if (undo) {
      clean.lastChange = null;
    }
    await updateModelSettings(this.home, modelId, clean);
    // The old failure was the old settings'; the next load writes its own.
    if (changesEngine) await this.noteLoadError(modelId, null);
    this.emit('status-changed');    // the saved value is visible at once
    if (changesEngine) this.settingsApply.noteModel(modelId);
    return this.modelSettings(modelId);
  }

  /** What the settings window needs to draw one model's controls; null = no such model on disk. */
  async modelSettingsFacts(modelId: string): Promise<ModelSettingsFacts | null> {
    const file = await this.modelFile(modelId);
    if (!file) return null;
    const header = await this.localHeader(file);
    const maker = makerSamplingFor(file.fileName, header?.sampling);
    const { compress } = readEngineConfig(this.home).speed;
    const cache = { k: compress === 'off' ? 'f16' : 'q8_0', v: compress === 'both' ? 'q8_0' : 'f16' } as const;
    const sized = header ? CONTEXT_CHOICES.map((n) => [n, kvCacheBytes(header, n, cache)] as const) : null;
    return {
      contextMemory: sized && {
        bytes: Object.fromEntries(sized.map(([n, kv]) => [n, kv.bytes])),
        isUpperBound: sized.some(([, kv]) => kv.isUpperBound),
      },
      layerCount: header?.blockCount ?? null,
      maxContext: header?.contextLength ?? null,
      hasExperts: (header?.expertCount ?? 0) > 0,
      canDraftAhead: (header?.nextnPredictLayers ?? 0) > 0 && !this.modelSettings(modelId).noMtp,
      defaultDraftAhead: DEFAULT_DRAFT_AHEAD,
      own: { ...ENGINE_REPLY_DEFAULTS, ...(maker ?? {}), ...(header?.sampling ?? {}) },
    };
  }

  /** A model's weights (first part), by id: the app's own folder first, then added ones. */
  private async modelFile(modelId: string): Promise<{ path: string; fileName: string } | null> {
    const { cacheDir } = readEngineConfig(this.home);
    const own = (await scanLocalDownloadsAsync(cacheDir)).find((d) => d.modelId === modelId && isComplete(d));
    if (own) return { path: path.join(cacheDir, own.subdir ?? '', own.firstFileName), fileName: own.firstFileName };
    const ext = this.findExternal(modelId)?.model;
    return ext ? { path: ext.firstPath, fileName: path.basename(ext.firstPath) } : null;
  }

  /** The file's header, cached by modification time; null when it cannot be read. */
  private async localHeader(file: { path: string }): Promise<GgufHeader | null> {
    const headerCache = (this.headerCache ??= new GgufHeaderCache(this.userDataDir));
    try {
      const stamp = localHeaderStamp((await fs.promises.stat(file.path)).mtimeMs);
      const key = `local:${file.path}`;
      let header = headerCache.get(key, stamp);
      if (!header) { header = await readLocalGgufHeader(file.path); headerCache.set(key, stamp, header); }
      return header;
    } catch { return null; } // benign: an unreadable file has no facts
  }

  /** One speed-test request; its whole answer, or the failure in plain words. */
  private async speedRun(modelId: string, maxTokens?: number): Promise<string> {
    const res = await this.supervisor!.trackedFetch(`http://127.0.0.1:${this.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelId, ...speedTestRequest(randomUUID().slice(0, 8), maxTokens), ...slotField(this.slotPins.slotFor(modelId)),
      }),
      signal: AbortSignal.timeout(SPEED_TEST_TIMEOUT_MS),
    });
    const text = await res.text();   // read in full, or the engine stays "busy"
    if (!res.ok) {
      const failure = await this.explainLoadFailure(modelId, res.status, text);
      throw new Error(failure ? failure.plain : routerErrorText(res.status, text));
    }
    return text;
  }

  /** One fixed task against one model, timed by the engine itself. */
  async speedTest(modelId: string): Promise<StoredModelSettings> {
    const inst = this.currentInstall();
    if (!inst) throw new Error('The local engine is not installed yet.');
    if (this.inFlightFor(modelId) > 0) {
      throw new Error('This model is answering a message right now. Run the speed test when it has finished.');
    }
    const before = this.modelSettings(modelId);
    if (before.pendingApply || this.settingsApply.pending) throw new Error(NOT_APPLIED);
    const stamp = settingsStamp(this.home, modelId);
    await this.startEngine(inst);
    await this.supervisor!.ensureServable(modelId);
    await this.speedRun(modelId, 16);   // warm-up, not timed
    const text = await this.speedRun(modelId);
    const rss = await this.supervisor!.modelMemoryBytes(modelId).catch(() => undefined); // benign: memory is optional in a result
    const size = (await this.liveModels().catch(() => [])).find((m) => m.id === modelId)?.sizeBytes ?? null; // benign: without a size no memory figure is shown
    return this.queued(`model:${modelId}`, async () => {
      const now = this.modelSettings(modelId);
      const gpu = now.gpuLayers !== 0 && ((await this.devices())?.length ?? 1) > 0;
      const latest = { at: Date.now(), ...readSpeedTimings(text), memoryBytes: wholeModelBytes(rss, size, gpu) };
      const previous = before.speedTest?.settingsChanged ? before.speedTest.latest : now.speedTest?.previous;
      const saved = await updateModelSettings(this.home, modelId, {
        speedTest: {
          latest,
          ...(previous ? { previous } : {}),
          // Saved while the test ran, for this model or for all: this result predates it.
          ...(settingsStamp(this.home, modelId) !== stamp ? { settingsChanged: true as const } : {}),
        },
      });
      this.emit('status-changed');
      return saved;
    });
  }

  /** Put these models' saved settings into force: clear pending flags, write the preset, reload, then
   *  unload each so its next message loads with the new settings. */
  private async applyModelSettings(ids: readonly string[]): Promise<void> {
    // A run without the preset in force (fell back to the command line) cannot read these, and unloading
    // would cost a load for nothing: leave them pending for the next spawn. The waiter has already
    // dropped these ids, so it does not spin on them.
    if (this.supervisor?.status() === 'running' && !this.supervisor.presetInForce()) return;
    for (const id of ids) await updateModelSettings(this.home, id, { pendingApply: false });
    // The next load is the first with these settings, even if the last poll saw the model loaded.
    for (const id of ids) this.loadedSeen.delete(id);
    this.writeModelPresets();
    await this.applyReload();
    // The explicit unload makes sure each model reads its new settings on its next message.
    for (const id of ids) await this.unloadModel(id);
    this.emit('status-changed');
  }

  /** A fresh engine reads a freshly written models.ini, so every saved change is then applied; `pendingApply`
   *  outlives the process and must be cleared. Only on the TRANSITION into running (status-changed also
   *  fires while up), and only when the preset is really in force (not a command-line fallback boot). */
  private async notePresetInForce(): Promise<void> {
    const state = this.supervisor?.status() ?? null;
    if (state === this.lastSupervisorState) return;
    this.lastSupervisorState = state;
    if (state !== 'running' || !this.supervisor?.presetInForce()) return;
    let waiting: string[];
    try {
      const models = readEngineConfig(this.home).models;
      waiting = Object.keys(models).filter((id) => models[id].pendingApply === true);
    } catch { return; }   // unreadable config — the next spawn asks again
    if (waiting.length === 0) return;
    for (const id of waiting) this.settingsApply.forgetModel(id);
    for (const id of waiting) {
      try { await updateModelSettings(this.home, id, { pendingApply: false }); } catch { /* next spawn */ }
    }
    this.emit('status-changed');
  }

  /** Models `loaded` at the last look, so the failure note is checked once per load, not per poll. */
  private loadedSeen = new Set<string>();
  /** A model that loads (including on a send) clears its "failed to load last time" note. */
  private clearLoadErrorsOfLoaded(models: readonly { id: string; state?: string }[]): void {
    const now = new Set<string>();
    for (const m of models) {
      if (m.state !== 'loaded') continue;
      now.add(m.id);
      if (!this.loadedSeen.has(m.id)) {
        void this.noteLoadError(m.id, null);
        void this.forgetLastChange(m.id);
      }
    }
    this.loadedSeen = now;
  }

  /** Why a model left memory without being asked to (the engine died, a load failed), for the chat's strip.
   *  Forgotten once it loads again or is unloaded on purpose. */
  private readonly unloadReasons = new Map<string, string>();

  private withReasons(models: EngineModel[]): EngineModel[] {
    return models.map((m) => {
      if (m.state === 'loaded') this.unloadReasons.delete(m.id);
      else if (m.unloadReason) this.unloadReasons.set(m.id, m.unloadReason);
      const why = m.state === 'unloaded' ? this.unloadReasons.get(m.id) : undefined;
      return why ? { ...m, unloadReason: why } : m;
    });
  }

  /** A model that loaded has nothing to undo. Not while a save waits: that load ran the old settings. */
  private async forgetLastChange(modelId: string): Promise<void> {
    try {
      const s = this.modelSettings(modelId);
      if (!s.lastChange || s.pendingApply) return;
      await updateModelSettings(this.home, modelId, { lastChange: null });
      this.emit('status-changed');
    } catch { /* benign: the next load clears it */ }
  }

  /** Why a model failed to load, decided in load-failure.ts from the router's answer and the engine's output.
   *  Null when the answer is not a load failure. Also records it as the model's `lastLoadError`. */
  async explainLoadFailure(modelId: string, status: number, body: string, seen = this.loadNoteSeen(modelId)): Promise<LoadFailure | null> {
    const routerMessage = routerErrorText(status, body);
    if (!isRouterLoadFailure(routerMessage)) return null;
    // The engine writes the reason a moment BEFORE the router answers, but the pipe can lag: look twice.
    let reason = engineLoadReason(this.supervisor?.loadFailureOutput() ?? '', modelId);
    if (!reason) {
      await new Promise((r) => setTimeout(r, 250));
      reason = engineLoadReason(this.supervisor?.loadFailureOutput() ?? '', modelId);
    }
    let failure = classifyLoadFailure({ status, routerMessage, engineReason: reason });
    // An update that was skipped at launch: the newer engine it needs is one press away.
    if (failure.code === 'newer-engine' && this.currentInstall() && this.currentInstall()!.version !== ENGINE_VERSION) {
      failure = { ...failure, code: 'engine-outdated', plain: 'The local engine is out of date. Update it in Assistant settings → Local models.' };
    }
    const away = await this.driveAwayFor(modelId);
    if (away) failure = driveAwayFailure(away, failure.engineWords);
    void this.noteLoadError(modelId, loadFailureText(failure), seen);
    this.unloadReasons.set(modelId, failure.plain);
    const latest = this.latestModels();
    if (latest) this.emit('models-changed', latest);
    return failure;
  }

  /** The name of the added folder this model lives in, when that folder is not reachable right now. */
  private async driveAwayFor(modelId: string): Promise<string | null> {
    for (const f of this.resolvedFolders()) {
      const known = f.connected ? f.models.some((m) => m.id === modelId) : f.away.some((r) => r.id === modelId);
      if (!known) continue;
      if (!f.connected) return f.name;
      return (await isDirectory(f.path)) ? null : f.name;
    }
    return null;
  }

  /** Record or clear (null) a model's last load failure in the engine's words. Writes nothing when
   *  unchanged: this runs on every load and config is a locked file. */
  private noteLoadError(modelId: string, message: string | null, notedSince?: number): Promise<void> {
    // Explaining a failure can wait ~250 ms, so a later load's clear could be overwritten by the older
    // failure. Writes run one at a time per model, only the newest request writes, and a failure noticed
    // before ANY later note is dropped: the newest load attempt is what matters.
    const current = this.loadNoteSeq.get(modelId) ?? 0;
    if (notedSince !== undefined && notedSince !== current) return Promise.resolve();
    const seq = current + 1;
    this.loadNoteSeq.set(modelId, seq);
    const run = async () => {
      if (this.loadNoteSeq.get(modelId) !== seq) return;
      let had: string | null;
      try { had = this.modelSettings(modelId).lastLoadError ?? null; } catch { return; }
      if (had === message) return;
      try { await updateModelSettings(this.home, modelId, { lastLoadError: message }); } catch { return; }
      this.emit('status-changed');
    };
    const next = (this.loadNoteChain.get(modelId) ?? Promise.resolve()).then(run, run);
    this.loadNoteChain.set(modelId, next);
    return next;
  }
  /** Per-model count of load-error notes requested; see noteLoadError. */
  private loadNoteSeq = new Map<string, number>();
  private loadNoteChain = new Map<string, Promise<void>>();
  /** Snapshot taken when a failure is first seen, so a newer note (a later load) wins over it. */
  private loadNoteSeen(modelId: string): number { return this.loadNoteSeq.get(modelId) ?? 0; }

  /** Install the pinned engine. Vulkan first on win/linux, with a CPU fallback decided by a real
   *  verify-boot. Progress rides the 'install-progress' event. */
  install(opts: { auto?: boolean; beforeReveal?: () => boolean } = {}): Promise<void> {
    if (this.installRun && !opts.auto) {
      // A second press follows the run already going. A background update may postpone itself; a press does not.
      return this.installRun.catch((e) => { if (e instanceof EngineInstallDeferred) return this.install(opts); throw e; });
    }
    if (this.installing) return Promise.reject(new Error('An engine install is already running.'));
    this.installing = true;
    this.installRun = this.runInstall(opts).finally(() => this.installEnded());
    this.emit('status-changed');
    return this.installRun;
  }

  private onInstallProgress(p: EngineInstallProgress): void {
    this.installProgress = p;
    this.emit('install-progress', p);
  }

  private installEnded(): void {
    this.installing = false;
    this.installRun = null;
    this.installProgress = null;
    this.emit('status-changed');
  }

  private async runInstall(opts: { auto?: boolean; beforeReveal?: () => boolean }): Promise<void> {
    const onProgress = (p: EngineInstallProgress) => this.onInstallProgress(p);
    try {
      const cfg = readEngineConfig(this.home);
      const preferred = cfg.backend ?? defaultBackend(process.platform);
      const sel = selectInstallAsset(process.platform, process.arch, preferred);
      if (!sel) {
        throw new Error(`Local models are not available for this platform yet (${process.platform}/${process.arch}).`);
      }
      const { asset, backend } = sel;
      let bootedBackend: EngineBackend = backend;
      const hadEngine = this.currentInstall() !== null;
      let installed = await this.installOwn(backend, onProgress, opts.beforeReveal);
      if (!installed) try {
        const doubt = this.ownBootError;
        this.lastBootFailed = false;
        installed = await this.installAndVerify(asset, onProgress, opts.beforeReveal);
        // Only now is it ours that is at fault, not the computer.
        if (doubt !== null) this.own.giveUp(OWN_ENGINE_VERSION, SLOW_START.test(doubt));
      } catch (bootErr: any) {
        // One CPU retry when Vulkan won't START (no/old driver, headless). A failed download, checksum or
        // unpack rethrows: Try again resumes it. Only for a FIRST install: with an engine already working
        // (Update), CPU would delete it, run far slower and silently become the saved choice.
        const cpuAsset = backend === 'vulkan' && !opts.auto && !hadEngine ? pickAsset(process.platform, process.arch, 'cpu') : null;
        if (!this.lastBootFailed) throw bootErr;
        if (!cpuAsset) {
          throw hadEngine ? new Error(`Kept the current engine, because the new one would not start. ${bootErr?.message ?? bootErr}`) : bootErr;
        }
        installed = await this.installAndVerify(cpuAsset, onProgress);
        bootedBackend = 'cpu';
      }
      // Record a backend that differs from the platform default, only after a successful boot, so
      // installed() resolves to the build that works.
      if (bootedBackend !== defaultBackend(process.platform)) {
        await updateEngineConfig(this.home, { backend: bootedBackend });
      }
      // Prune only once a booted replacement exists; installed() prefers the pin anyway.
      this.acquisition.pruneOthers(installed);
      this.emit('status-changed');
    } catch (e: any) {
      if (!(e instanceof EngineInstallDeferred)) onProgress({ kind: 'error', message: e?.message ?? String(e) });
      throw e;
    }
  }

  /** Our build, where this computer gets it. Null = install the standard one instead. Throws when the
   *  engine already in place should simply stay: a failure that may pass, with a good engine working. */
  private async installOwn(
    backend: EngineBackend, onProgress: (p: EngineInstallProgress) => void, beforeReveal?: () => boolean,
  ): Promise<InstalledEngine | null> {
    this.ownBootError = null;
    const asset = this.own.asset(backend);
    if (!asset) return null;
    const had = this.currentInstall();
    this.lastBootFailed = false;
    try {
      // Its own 'error' event is held back: a standard install may follow, and only that one's outcome counts.
      return await this.installAndVerify(asset, (p) => { if (p.kind !== 'error') onProgress(p); }, beforeReveal);
    } catch (e) {
      if (e instanceof EngineInstallDeferred) throw e;
      if (this.lastBootFailed) {
        this.lastBootFailed = false;
        this.ownBootError = (e as Error).message;
        return null;
      }
      if (e instanceof EngineAssetError) this.own.badDownload();
      const good = had !== null && (had.version === ENGINE_VERSION || isOwnVersion(had.version));
      if (good && this.own.asset(backend)) throw e;
      return null;
    }
  }

  /** Install an asset and prove it runs, else undo. install() marks it complete before anything executes it
   *  and installed() prefers the pin, so an unrunnable build would replace a working one. The supervisor is
   *  dropped too: verifyBoot pointed it at the deleted binary. */
  private async installAndVerify(
    asset: EngineAsset, onProgress: (p: EngineInstallProgress) => void,
    beforeReveal?: () => boolean,
  ): Promise<InstalledEngine> {
    // Discard only what THIS call created: install() is idempotent, and a transient boot failure
    // must not delete a build that has been working.
    const dir = this.acquisition.installDir(assetVersion(asset), asset.backend);
    const preexisting = fs.existsSync(path.join(dir, '.complete'));
    const installed = await this.acquisition.install(asset, onProgress, { beforeReveal });
    try {
      // Ours answers /health on the processor alone if its Vulkan part will not load: that is not a start.
      if (asset.requiresGfx && !installed.devices?.some((d) => d.isGpu)) {
        throw new Error('The engine found no graphics chip.');
      }
      this.trying = true;
      await this.waitForReplyBeforeSwap(installed, onProgress);
      await this.verifyBoot(installed);
      return installed;
    } catch (bootErr: any) {
      // The app quit or the engine was restarted mid-boot: no verdict. A later start of ours has its own fallback.
      if (isOwnVersion(installed.version) && (this.closing || bootErr?.message === STOPPED_WHILE_STARTING)) return installed;
      this.lastBootFailed = true;
      if (!preexisting) {
        // Before the test boot the supervisor is still the old engine, possibly mid-reply.
        if (this.supervisorBinary === installed.binaryPath) await this.dropSupervisor(installed);
        else this.acquisition.discard(installed);
      }
      throw bootErr;
    } finally {
      this.trying = false;
    }
  }

  /** Set while one supervisor is being taken out and the next put in; every request waits it out. */
  private swapping: Promise<void> | null = null;

  /** The one way a supervisor is taken out of service. `replace` must move `this.supervisor` off the old one, and
   *  runs before anything waiting is let through, so a discarded build cannot be picked up again. */
  private async retireSupervisor(replace: () => void): Promise<void> {
    let done: () => void = () => {};
    this.swapping = new Promise<void>((r) => { done = r; });
    try {
      await this.supervisor?.retire(async () => {
        const inst = this.currentInstall();
        if (!inst) throw new Error('The local engine is not installed.');
        await this.rebuildSupervisor(inst);
        return this.supervisor!;
      });
    } finally {
      try { replace(); } finally { this.swapping = null; done(); }
    }
  }

  /** Stop and delete a build that failed its check. */
  private async dropSupervisor(failed: InstalledEngine): Promise<void> {
    try {
      await this.retireSupervisor(() => {
        this.supervisor = null;
        this.supervisorBinary = null;
        this.acquisition.discard(failed);
      });
    } catch { /* benign: it was already dead, and the build is gone either way */ }
  }

  /** Bring an installed engine up to the pin at launch, in the background: new model architectures need a
   *  newer llama.cpp and a user cannot know that. Never a first install (hundreds of MB stays the Install
   *  button). Never throws or blocks startup; a failure leaves the working engine as it was. */
  async autoUpdateOnLaunch(): Promise<void> {
    let releaseGate: () => void = () => {};
    this.lastBootFailed = false; // a manual install's leftover must never count against this run
    try {
      const inst = this.currentInstall();
      if (!inst) return;                          // no engine yet — first install stays a user action
      const target = this.own.targetVersion(inst.backend);
      if (inst.version === target) return;        // already current
      if (this.installing) return;                 // a manual install is already running
      // Swapping stops the engine and unloads its model; if a restored session already started it,
      // the next launch updates.
      if (this.supervisor && this.supervisor.status() !== 'stopped') return;
      // Cap: a build that downloads but will not start here would be fetched again at every launch.
      // The Update button still installs it on request.
      // A computer where the standard engine will not start either is not helped by fetching ours.
      const failures = await this.readAutoFailures(ENGINE_VERSION);
      if (failures >= AUTO_BOOT_TRIES) return;
      // Chats run on the old engine during the download; only the swap is closed, behind swapGate. Idleness
      // is decided at the last moment: a chat started meanwhile would be killed, so the swap is declined
      // (EngineInstallDeferred), the archive kept, and the next launch finishes.
      await this.install({
        auto: true,
        beforeReveal: () => {
          if (this.startsPending > 0) return false;
          if (this.supervisor && this.supervisor.status() !== 'stopped') return false;
          // Asked twice when ours will not start and the standard one follows: one gate for both.
          this.swapGate ??= new Promise<void>((resolve) => { releaseGate = resolve; });
          return true;
        },
      });
      // Leave the engine STOPPED: install() leaves it running, but nobody asked for this one and a new
      // process at startup is unexplainable to the user.
      if (this.supervisor) await this.supervisor.stop();
      this.emit('status-changed');
    } catch {
      // Swallowed: unattended work must not raise errors. install() already emitted 'error' progress.
      // Only a failed START counts toward the cap, not offline or a postponed swap.
      if (this.lastBootFailed) await this.writeAutoFailures(await this.readAutoFailures(ENGINE_VERSION) + 1);
    } finally {
      this.swapGate = null;
      releaseGate();
    }
  }

  private autoFailuresFile(): string {
    return path.join(this.userDataDir, 'engine', 'auto-update-failures.json');
  }

  /** Failed background starts of `version` (another version's count reads 0). Only the standard pin
   *  is ever written: our own build's failures are OwnEngine's. */
  private async readAutoFailures(version: string): Promise<number> {
    try {
      const j = JSON.parse(await fs.promises.readFile(this.autoFailuresFile(), 'utf8'));
      return j?.version === version && typeof j.count === 'number' ? j.count : 0;
    } catch { return 0; }
  }

  private async writeAutoFailures(count: number): Promise<void> {
    try {
      await fs.promises.mkdir(path.dirname(this.autoFailuresFile()), { recursive: true });
      await fs.promises.writeFile(this.autoFailuresFile(), JSON.stringify({ version: ENGINE_VERSION, count }));
    } catch { /* benign: losing the count only means one more background try */ }
  }

  /** Set while a new engine is being tried (install, switch): ordinary requests keep using whatever is current,
   *  so listing models cannot stop the build under test or test the old one in its place. */
  private trying = false;

  /** A reply is streaming, or a chat turn is between two of its steps: restarting would cut it off. */
  private replyInProgress(): boolean { return (this.supervisor?.busy?.() ?? false) || localTurnOpen(); }

  /** Booting a different binary stops the running engine, so let an unfinished reply finish first. Bounded like a
   *  saved setting (settings-apply.ts): a stream that never releases its hold cannot block the install for good. */
  private async waitForReplyBeforeSwap(installed: InstalledEngine, onProgress: (p: EngineInstallProgress) => void): Promise<void> {
    const busy = (): boolean => this.supervisorBinary !== installed.binaryPath && this.replyInProgress();
    if (!busy()) return;
    onProgress({ kind: 'waiting' });
    const deadline = Date.now() + this.swapWait.maxMs;
    while (busy() && Date.now() < deadline) await new Promise((r) => setTimeout(r, this.swapWait.pollMs));
  }

  /** Boot once and wait for /health. The engine is LEFT RUNNING (idle shutdown reaps it). */
  private async verifyBoot(installed: InstalledEngine): Promise<void> {
    this.onInstallProgress({ kind: 'checking' });
    await this.rebuildSupervisor(installed, true);
    await this.supervisor!.ensureRunning();
  }

  /** Everything the spawn needs, read from disk EACH time. `speed` and `models` are read raw and defensively
   *  (the file is hand-editable and shared): bad values mean the default. */
  private spawnConfig(forSpawn = false): EngineSpawnConfig {
    const cfg = readEngineConfig(this.home);
    const engine = (this.home.readJson('config.json') as { engine?: Record<string, any> } | null)?.engine;
    const speed = readSpeed(engine?.speed);
    // A chip the installed build does not name (another backend's ids) would stop it starting.
    if (speed.device && ((this.supervisorDevices && !this.supervisorDevices.some((d) => d.backend === speed.device))
      || this.goneDevice === speed.device)) {
      speed.device = null;
    }
    const models = engine?.models;
    // The preset signature is set only where the file is written (writeModelPresets, onPresetWritten):
    // stamping it here would hide a drive plugged in while running. A poll skips external sections.
    const externalModels = forSpawn ? this.externalPresetModels() : [];
    // Reused by the poll's own listing (externalEngineModels) instead of another config read.
    this.pollFolders = { at: Date.now(), folders: cfg.modelFolders };
    return {
      cacheDir: cfg.cacheDir,
      contextSize: cfg.contextSize,
      sleepIdleSeconds: sleepSeconds(speed),
      speed,
      models: models && typeof models === 'object' ? models : null,
      mtpModelIds: [...this.mtpModelIds],
      makerSampling: this.makerSampling,
      externalModels,
    };
  }

  private supervisorDevices: EngineDevice[] | null = null;
  /** The saved chip when the last pre-start listing did not name it. */
  private goneDevice: string | null = null;

  /** Ids of models whose file header carries MTP heads, refreshed before every spawn and preset rewrite.
   *  Read from the file, never the name: the same model ships with and without them, and MTP on a file
   *  without heads makes it refuse to load. */
  private mtpModelIds = new Set<string>();
  /** Set while a background engine update swaps the binary (autoUpdateOnLaunch). */
  private swapGate: Promise<void> | null = null;
  /** Engine starts in progress (rebuildSupervisor), see there. */
  private startsPending = 0;
  /** Set by stopAll(): nothing may start an engine after it. */
  private closing = false;
  /** Set by installAndVerify when a new build downloaded but would not start. */
  private lastBootFailed = false;
  /** Why ours would not boot in this install; held until the standard one proves the computer is fine. */
  private ownBootError: string | null = null;
  private headerCache: GgufHeaderCache | null = null;
  /** Per model, the maker's reply values its file lacks; learned with the MTP heads. */
  private makerSampling = new Map<string, Partial<ReplySettings>>();
  /** A model MTP stops from loading is loaded once more without it, and that is remembered (mtp-fallback.ts). */
  private mtpFallback = new MtpFallback({
    hasMtp: (id) => this.mtpModelIds.has(id) && this.spawnConfig().speed?.speculative !== false,
    reloadWithoutMtp: async (id) => { await this.refreshModels(); await this.loadModel(id); },
    remember: async (id) => { await updateModelSettings(this.home, id, { noMtp: true }); },
    restore: () => this.refreshModels(),
  });
  private expertModelIds = new Set<string>();
  private async refreshMtpModels(): Promise<void> {
    const { cacheDir, models } = readEngineConfig(this.home);
    const next = new Set<string>();
    const maker = new Map<string, Partial<ReplySettings>>();
    const consider = async (id: string, filePath: string) => {
      const header = await this.localHeader({ path: filePath });
      if (!header) return;   // unreadable file: no MTP and no maker values for it
      if ((header.expertCount ?? 0) > 0) this.expertModelIds.add(id);
      const values = makerSamplingFor(path.basename(filePath), header.sampling);
      if (values) maker.set(id, values);
      if (models[id]?.noMtp || this.mtpFallback.excluded(id)) return;   // MTP stopped it loading here
      // MoE models included. Measured, Qwen4-35B-A3B at a 24k-token chat: 47-56 t/s with MTP,
      // 28-33 without (n=3 drafts). One MTP stops from loading falls back (mtp-fallback.ts).
      if ((header.nextnPredictLayers ?? 0) > 0) next.add(id);
    };
    // The path comes from the scan, never `<dir>/<id>.gguf`: a folder model is named by its FOLDER and a
    // split set's file carries a part marker. Only the first part holds the heads.
    for (const d of await scanLocalDownloadsAsync(cacheDir)) {
      if (!isComplete(d)) continue;
      await consider(d.modelId, path.join(d.subdir ? path.join(cacheDir, d.subdir) : cacheDir, d.firstFileName));
    }
    // Added folders: headers are cached by mtime, and the pass is capped at 5 s so a slow drive cannot
    // hold up a spawn or reload. The rest is learned next refresh.
    const ext = this.externalPresetModels();
    if (ext.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => { for (const m of ext) await consider(m.id, m.path); })(),
          new Promise<void>((r) => { timer = setTimeout(r, 5000); }),
        ]);
      } finally { if (timer) clearTimeout(timer); }
    }
    this.mtpModelIds = next;
    this.makerSampling = maker;
  }

  /** `fromInstaller` is the install's own test boot, which runs INSIDE the swap and must not wait on it. */
  private async rebuildSupervisor(installed: InstalledEngine, fromInstaller = false): Promise<void> {
    if (fromInstaller) return this.rebuildSupervisorNow(installed, true);
    // Counted until one macrotask AFTER resolving: callers call ensureRunning() next, and until then the
    // supervisor reads 'stopped', so a background update could swap the binary under this start.
    this.startsPending++;
    try {
      if (this.swapGate) {
        // Starting during a background swap would race its test boot or run a binary about to be
        // deleted: wait, then use whatever is installed.
        await this.swapGate;
        installed = this.currentInstall() ?? installed;
      }
      await this.rebuildSupervisorNow(installed);
    } finally {
      setImmediate(() => { this.startsPending--; });
    }
  }

  private async rebuildSupervisorNow(installed: InstalledEngine, fromInstaller = false): Promise<void> {
    while (this.swapping) await this.swapping;
    if (this.supervisor && this.supervisorBinary === installed.binaryPath) return;
    // Never replace an engine that is answering, or while one is being tried; the next request after that swaps.
    if (!fromInstaller && this.supervisor && (this.trying || this.replyInProgress())) return;
    if (this.supervisor) await this.retireSupervisor(() => this.createSupervisor(installed));
    else this.createSupervisor(installed);
  }

  private createSupervisor(installed: InstalledEngine): void {
    this.supervisor = new EngineSupervisor({
      binaryPath: installed.binaryPath,
      port: this.port,
      engineRoot: path.join(this.userDataDir, 'engine'),
      pidFilePath: path.join(this.userDataDir, 'engine', `server-${this.port}.pid`),
      // A CALLBACK so config.json is re-read at every spawn and a restart picks up new settings.
      // forSpawn is true only for a real spawn; a poll's read is light.
      readConfig: (forSpawn?: boolean) => this.spawnConfig(forSpawn === true),
      onPresetWritten: (ext) => { this.writtenExternalSig = JSON.stringify(ext); },
      // Capped folder refresh first: the preset must know the drive's models without stalling the start.
      beforeSpawn: async () => {
        await this.refreshFolders(5000).catch(() => {}); // benign: a slow or missing drive only means the list is not refreshed; the saved list is used
        await this.refreshMtpModels();
        const device = readEngineConfig(this.home).speed.device;
        this.goneDevice = device && !(await this.usableDevice(device)) ? device : null;
        // Options typed before their control existed move into it, ahead of the preset that would drop them.
        await migrateExtraFlags(this.home, (id) => ({ draftAhead: this.mtpModelIds.has(id), experts: this.expertModelIds.has(id) }))
          .catch(() => {}); // benign: left where they are, and still written from there
      },
      externalModels: () => this.externalEngineModels(),
      presetPath: presetFilePath(this.home.root),
      // Beside models.ini: per machine, never synced.
      logPath: path.join(path.dirname(presetFilePath(this.home.root)), 'engine.log'),
      expectedLoadMs: (id: string, size: number | null) => this.loadTimes.expected(id, size),
      fetchImpl: this.opts.fetchImpl,
      ...(this.opts.supervisorOpts ?? {}),
    });
    this.supervisorBinary = installed.binaryPath;
    this.supervisorVersion = installed.version;
    this.supervisorDevices = installed.devices?.length ? installed.devices : null;
    if (isOwnVersion(installed.version)) this.own.memoryKill(); // count from here on
    // A brand-new supervisor has never been running, whatever the old one was.
    this.lastSupervisorState = null;
    // Fan out supervisor transitions so the EngineCard tracks crash/idle live.
    this.supervisor.on('status-changed', () => {
      void this.notePresetInForce();
      // The router itself crashed three times.
      if (this.supervisor?.status() === 'error') void this.moveToStandard();
      this.emit('status-changed');
    });
    this.supervisor.on('model-exit', (e: { modelId: string; code: number }) => this.noteModelExit(e));
    // A model the engine refuses at startup loses its preset section and never gets a router row,
    // so this event is the only place its failure shows.
    this.supervisor.on('preset-model-rejected', (e: { modelId: string; message: string }) => {
      void this.noteLoadError(e.modelId, e.message);
    });
    // The other source: a load that the router itself answered with an error.
    this.supervisor.on('model-load-result', (e: { modelId: string; ok: boolean; status: number | null; body: string }) => {
      const report = () => {
        if (e.ok || e.status === null) {
          // The request could not be made — say that, not a guess at why.
          void this.noteLoadError(e.modelId, e.ok ? null : (e.body || 'the engine could not be reached'));
          return;
        }
        // Same explainer as the send path, so chat and settings agree. Write again only if it recorded
        // nothing: a second write raced a later successful load's clear. `seen` covers both writes.
        const seen = this.loadNoteSeen(e.modelId);
        void this.explainLoadFailure(e.modelId, e.status, e.body, seen).then((f) => {
          if (!f) void this.noteLoadError(e.modelId, routerErrorText(e.status!, e.body), seen);
        });
      };
      if (this.mtpFallback.onLoadResult(e.modelId, e.ok, e.status !== null, report)) return;   // being retried without MTP
      report();
    });
    this.supervisor.on('crashed', (info) => this.emit('crashed', info));
    this.supervisor.on('load-timed', (e: { modelId: string; sizeBytes: number | null; ms: number }) => {
      this.loadTimes.record(e.modelId, e.sizeBytes, e.ms);
    });
    // Per-model residency, which the model-state coordinator turns into per-session banners.
    this.supervisor.on('models-changed', (models) => {
      this.clearLoadErrorsOfLoaded(models);
      this.emit('models-changed', this.withReasons(models));
    });
    if (this.closing) void this.supervisor.close(); // one built during quit must never start
  }

  private supervisorVersion: string | null = null;
  /** Set while ours is being swapped out; resolves to the standard engine's address, null if ours stays. */
  private abandoning: Promise<string | null> | null = null;
  private waitingToLeave = false;
  private standardFailedAt = -Infinity;

  /** Start the engine; if ours will not start, move to the standard one and start that. */
  private async startEngine(inst: InstalledEngine): Promise<string> {
    if (this.abandoning) { await this.abandoning; inst = this.currentInstall() ?? inst; }
    await this.rebuildSupervisor(inst);
    try {
      return await this.supervisor!.ensureRunning();
    } catch (e: any) {
      const why = String(e?.message ?? '');
      // Not during an install: its test boot has its own fallback.
      const moving = this.abandoning ?? null; // another request that failed with this one is already on it
      if (!moving && (this.installBusy() || !isOwnVersion(this.supervisorVersion ?? ''))) throw e;
      if (!START_FAILURE.test(why)) throw e;
      if (!moving && (PORT_TAKEN.test(why) || this.own.memoryKill())) throw e;
      const url = await (moving ?? this.moveToStandard(SLOW_START.test(why)));
      if (url === null) throw e;
      return url;
    }
  }

  /** A model process of ours dying again and again. A model we unloaded, too little memory or a bad model
   *  file is not the engine's fault. */
  private noteModelExit({ modelId, code }: { modelId: string; code: number }): void {
    if (code === 0 || !isOwnVersion(this.supervisorVersion ?? '')) return;
    const output = this.supervisor?.loadFailureOutput() ?? '';
    if (this.own.memoryKill() || wasForceKilled(output, modelId)) return;
    const reason = engineLoadReason(output, modelId);
    const kind = reason ? classifyLoadFailure({ status: 500, routerMessage: 'failed to load', engineReason: reason }).kind : null;
    if (kind === 'memory' || kind === 'permanent') return;
    if (this.own.noteCrash()) void this.moveToStandardWhenIdle();
  }

  /** After crashes. Ours still answers, so nothing is held up: the standard engine is fetched first if it is
   *  not here, and a streaming reply is never cut off. */
  private async moveToStandardWhenIdle(): Promise<void> {
    if (this.waitingToLeave) return;
    this.waitingToLeave = true;
    try {
      if (!(await this.fetchSpare())) return;
      while (this.supervisor?.busy() && !this.closing) await new Promise((r) => { setTimeout(r, 250).unref?.(); });
    } finally { this.waitingToLeave = false; }
    await this.moveToStandard();
  }

  /** The standard engine on disk beside ours, downloaded if needed. False if it could not be had. It stays
   *  there even if it will not start, so it is fetched once. */
  private fetchSpare(): Promise<boolean> {
    return (this.spareFetch ??= this.fetchSpareNow().finally(() => { this.spareFetch = null; }));
  }
  private spareFetch: Promise<boolean> | null = null;
  /** An install someone asked for, as opposed to our own fetch of the spare, which a move can join. */
  private installBusy(): boolean { return this.installing && !this.spareFetch; }

  private async fetchSpareNow(): Promise<boolean> {
    if (this.acquisition.standard('vulkan')) return true;
    const asset = pickAsset(process.platform, process.arch, 'vulkan');
    if (!asset || this.installing || this.closing || Date.now() - this.standardFailedAt < STANDARD_RETRY_MS) return false;
    this.installing = true;
    try {
      await this.acquisition.install(asset, (p) => { if (p.kind !== 'error') this.emit('install-progress', p); });
      return true;
    } catch {
      this.standardFailedAt = Date.now();
      return false; // benign: ours stays, and whoever asked reports its own failure
    } finally { this.installing = false; }
  }

  /** Serve the standard engine instead of ours. Ours is given up only once the standard one RUNS here;
   *  otherwise the computer is the problem and ours stays. */
  private moveToStandard(doubtful = false): Promise<string | null> {
    if (this.abandoning) return this.abandoning;
    const version = this.supervisorVersion;
    if (this.installBusy() || this.closing || !version || !isOwnVersion(version)) return Promise.resolve(null);
    this.abandoning = (async () => {
      let url: string | null = null;
      if (!(await this.fetchSpare())) return null;
      let release: () => void = () => {};
      this.swapGate = new Promise<void>((resolve) => { release = resolve; });
      this.installing = true;
      this.own.setAside(version);
      try {
        const spare = this.acquisition.standard('vulkan');
        if (spare) {
          // `true`: an open chat turn must not keep ours in place, or ours would be deleted while it runs.
          await this.rebuildSupervisorNow(spare, true);
          if (!this.closing) url = await this.supervisor!.ensureRunning();
        }
        if (url !== null) {
          this.own.giveUp(version, doubtful);
          if (spare && !doubtful) this.acquisition.discard({ ...spare, dir: this.acquisition.installDir(version, 'vulkan') });
        }
      } catch { /* benign: ours stays, and the caller reports its own error */ } finally {
        if (url === null) this.own.takeBack(version);
        this.installing = false;
        this.swapGate = null;
        release();
      }
      this.emit('status-changed');
      return url;
    })().finally(() => { this.abandoning = null; });
    return this.abandoning;
  }

  /** Best-effort per-model unload — used when the last session bound to a model
   *  goes away (frees its memory immediately, ahead of the 5-min sleep). */
  async unloadModel(modelId: string): Promise<void> {
    this.unloadReasons.delete(modelId);
    if (!this.supervisor) return;
    await this.supervisor.unloadModel(modelId);
  }

  /** The last session on `modelId` closed: free its memory UNLESS "keep loaded" is set.
   *  Separate from `unloadModel`, so an explicit unload still means it. */
  async releaseModel(modelId: string): Promise<void> {
    let keepLoaded = false;
    // NativeHome rethrows non-ENOENT errors and nobody can receive one here; unreadable = not set.
    try { keepLoaded = this.modelSettings(modelId).keepLoaded; } catch { keepLoaded = false; }
    if (keepLoaded) return;
    await this.unloadModel(modelId);
  }

  /** The [Reload Model] button: boot if needed and warm the model. ensureServable first, for a GGUF that
   *  arrived after the router booted; otherwise the user's first send finds out. */
  async loadModel(modelId: string): Promise<void> {
    const inst = this.currentInstall();
    if (!inst) throw new Error('The local engine is not installed yet.');
    await this.startEngine(inst);
    await this.supervisor!.ensureServable(modelId);
    await this.supervisor!.loadModel(modelId, this.slotPins.slotFor(modelId)); // the spare slot: never a chat's reading
  }

  /** Is llama-server running? "Add vision" skips unloading and polling when nothing holds the file. */
  engineRunning(): boolean {
    return this.supervisor?.status() === 'running';
  }

  /** Requests naming this model in flight; zero with no engine. */
  inFlightFor(modelId: string): number {
    return this.supervisor?.inFlightFor(modelId) ?? 0;
  }

  latestModels(): EngineModel[] | null { const l = this.supervisor?.latestModels(); return l ? this.withReasons(l) : null; } // null = not running

  /** The router's own word on one model's residency; `null` = could not be
   *  determined, NEVER "unloaded" (EngineSupervisor.routerModelState). */
  async routerModelState(modelId: string): Promise<EngineModelState | null> {
    if (!this.supervisor) return null;
    return this.supervisor.routerModelState(modelId);
  }

  /** Make the running router re-scan --models-dir after a download or delete. No-op when stopped. */
  async refreshModels(): Promise<void> {
    // Forget the cached folder list: it holds "This computer - N models", which this call invalidates.
    this.lastFolderList = null;
    if (!this.supervisor) return;
    // Folders first: the preset written below must know what is on the drives now.
    await this.refreshFolders(4000).catch(() => {}); // benign: a slow or missing drive only means the list is not refreshed; the saved list is used
    // This reload re-reads presets anyway, so pending changes for IDLE models ride along.
    // Busy ones keep their old section.
    const merged = await this.settingsApply.takeIdleModels();
    // A new download may have MTP heads: learn that before its section is written.
    await this.refreshMtpModels().catch(() => {});
    try { this.writeModelPresets(); } catch { /* keep the file the engine already read */ }
    await this.supervisor.refreshModels();
    for (const id of merged) await this.unloadModel(id);
    this.emit('status-changed');
  }

  /** Can the router serve `modelId` now? Fails OPEN: false means it listed its models without this one. */
  async ensureServable(modelId: string): Promise<boolean> {
    if (!this.supervisor) return true;
    // A drive plugged in after the engine started has no preset section: rewrite the file if the
    // sections are out of date, then the supervisor's re-scan finds it.
    if (readEngineConfig(this.home).modelFolders.length > 0) {
      // Only for an unknown id: every local send passes here and must not walk the drives.
      if (!this.externalPresetModels().some((m) => m.id === modelId) && !(await this.ownFolderHolds(readEngineConfig(this.home).cacheDir, modelId))) {
        await this.refreshFolders(3000, FOLDER_READ_MAX_AGE_MS).catch(() => {}); // benign: a slow or missing drive only means the list is not refreshed; the saved list is used
      }
      if (JSON.stringify(this.externalPresetModels()) !== this.writtenExternalSig) {
        try { this.writeModelPresets(); } catch { /* keep the file the engine already read */ } // benign: the settings file the engine already read stays
      }
    }
    return this.supervisor.ensureServable(modelId);
  }

  /** Live per-model residency for the create-time memory guard + coordinator. */
  async liveModels(): Promise<EngineModel[]> {
    const inst = this.currentInstall();
    if (!inst) return [];
    await this.rebuildSupervisor(inst);
    return this.supervisor!.listModels();
  }

  private restarting: Promise<void> | null = null;

  /** User-initiated recovery: clear the strike-out and boot fresh. */
  restart(): Promise<void> {
    // A second press during the boot would stop the half-started engine.
    this.restarting ??= this.restartNow().finally(() => { this.restarting = null; });
    return this.restarting;
  }

  private async restartNow(): Promise<void> {
    const inst = this.currentInstall();
    if (!inst) throw new Error('The local engine is not installed yet.');
    await this.rebuildSupervisor(inst);
    const supervisor = this.supervisor!;
    // An old error card's button can arrive after the engine came back: stopping it would cut off
    // whichever chat is mid-reply.
    if (supervisor.status() === 'running' && supervisor.busy()) return;
    supervisor.resetStrikes();
    // A start already under way is the fresh boot asked for.
    if (supervisor.status() !== 'starting') await supervisor.stop();
    await this.startEngine(inst);
  }

  registryHook(): LocalEngineHook {
    return {
      installed: () => this.currentInstall() !== null,
      ensureRunning: async () => {
        const inst = this.currentInstall();
        if (!inst) {
          // 'not-set-up': the chat card shows this sentence with Switch model and Open settings.
          throw Object.assign(new Error('Local models need a one-time engine install — open Assistant settings → Local models and press Install.'), { errorCode: 'not-set-up' });
        }
        return this.startEngine(inst);
      },
      ensureServable: async (modelId: string) => this.ensureServable(modelId),
      awayDrive: (modelId) => this.driveAwayFor(modelId),
      recordReply: (timings) => this.recordReply(timings),
      slotFor: (modelId, key, helper) => this.slotPins.slotFor(modelId, key, helper),
      // Bound lazily: the supervisor may not exist yet when the registry is
      // constructed; by the time the AI SDK fetches, ensureRunning built it.
      fetchImpl: () => async (input: any, init?: any) => {
        // Mid-turn requests do not ask for a start first: during a swap they would reach a closed port.
        if (this.abandoning) await this.abandoning;
        if (!this.supervisor) return (this.opts.fetchImpl ?? fetch)(input, init);
        const res = await this.supervisor.trackedFetch(input, init);
        // A failed LOAD answers a bare 500 the layers above would retry. Swap in the engine's reason and verdict
        // (load-failure.ts) so they can tell "try again" from "can never work".
        if (res.ok || res.status < 400) return res;
        const modelId = requestModelId(init);
        if (!modelId) return res;
        let text = '';
        try { text = await res.clone().text(); } catch { return res; } // benign: an unreadable error body is passed on untouched
        const f = await this.explainLoadFailure(modelId, res.status, text);
        if (!f) return res;
        return new Response(JSON.stringify({
          error: { code: res.status, message: f.engineWords || f.plain, type: 'model_load_failed', metadata: { loadFailure: { kind: f.kind, code: f.code, plain: f.plain, words: f.engineWords } } },
        }), { status: res.status, headers: { 'Content-Type': 'application/json' } });
      },
    };
  }

  /** Local rows for ModelCatalog.get(). contextLength is the CONFIGURED -c —
   *  the engine truncates there regardless of the model's trained max, and
   *  HarnessSession sizes its history window from this number. */
  async catalogModels(): Promise<CatalogModel[]> {
    const inst = this.currentInstall();
    if (inst === null) return [];
    const cfg = readEngineConfig(this.home);
    await this.rebuildSupervisor(inst);
    const models = await this.supervisor!.listModels();
    // The files too: the router may not have re-scanned yet (visionModelIdsOnDisk).
    const onDiskVision = visionModelIdsOnDisk(cfg.cacheDir);
    // Models in added folders: a paired projector on disk is the same sound "yes" (index = memory).
    for (const f of this.resolvedFolders()) for (const m of f.models) if (m.complete && m.projectorPath) onDiskVision.add(m.id);
    // Two qualities of one model share a friendly name; those keep the file name so they can be told apart.
    const named = models.map((m) => nativeModelLabel(m.id));
    return models.map((m, i) => {
      const row: CatalogModel = {
        id: m.id,
        providerId: 'local',
        // The id stays the first-part filename (the engine's address); the label is what a person reads.
        label: named.indexOf(named[i]) === named.lastIndexOf(named[i]) ? named[i] : stripSplitSuffix(m.id),
        contextLength: cfg.contextSize,
        local: { sizeBytes: m.sizeBytes ?? 0, quant: 'unknown', installed: true, state: m.state },
      };
      // The session's vision resolver reads this. Assigned only when known: if the router was never asked,
      // `supportsVision` stays undefined, since `false` would silently drop attachments.
      if (m.inputModalities) row.supportsVision = m.inputModalities.includes('image');
      else if (onDiskVision.has(m.id)) row.supportsVision = true; // router silent → trust the files
      return row;
    });
  }

  /** The context window to size history and compaction from (live /props n_ctx, else configured -c), plus the
   *  slot count from the same response. Boots the engine if needed. NEVER throws: a status read must not
   *  break session create. */
  async effectiveContextWindow(modelId: string): Promise<{ contextLength: number; totalSlots: number | null }> {
    try {
      const inst = this.currentInstall();
      // No engine: no live number and no slot count (unknown, not zero).
      if (!inst) return { contextLength: resolveEffectiveContext(null, null), totalSlots: null };
      await this.startEngine(inst);
      // /props is at ROOT, not /v1; not trackedFetch, so no idle-clock bump. A bare one reports n_ctx 0.
      // Name the model only when `GET /models` says `loaded` (measured on b10665, router mode): naming an
      // unloaded or sleeping one AUTOLOADS it, blocking with no timeout and maybe evicting a live chat's model.
      const models = await this.supervisor!.listModels();
      const resident = models.find((m) => m.id === modelId)?.state === 'loaded';
      const propsUrl = resident
        ? `http://127.0.0.1:${this.port}/props?model=${encodeURIComponent(modelId)}`
        : `http://127.0.0.1:${this.port}/props`;
      const res = await this.supervisor!.authedFetch(propsUrl, { method: 'GET' });
      const props: any = await res.json();
      // The context field has drifted across llama.cpp builds: read both.
      // Pass n_ctx through, never divide by slots: with no `--parallel`, b10665 shares the whole -c between all
      // slots (measured: 16384 with 4). Only an explicit `--parallel N` would report -c / N.
      const loadedRaw = props?.default_generation_settings?.n_ctx ?? props?.n_ctx ?? null;
      // b10665 calls the slot count `total_slots`; `n_slots` covers older builds.
      const totalSlots = resolveSlotCount(props?.total_slots ?? props?.n_slots);
      if (totalSlots) this.slotPins.setSlotCount(modelId, totalSlots);
      // Fall back to THIS MODEL's configured -c, not a constant: a model-less /props reports n_ctx 0, and a
      // guessed 32k overflows a phantom budget. A live reading still wins: it shows server clamping.
      const cfg = readEngineConfig(this.home);
      const configured = contextLengthFor(modelId, cfg.models, cfg.contextSize);
      return { contextLength: resolveEffectiveContext(loadedRaw, configured), totalSlots };
    } catch {
      // Same on error: our own -c over a guess; slot count unknown.
      try {
        const cfg = readEngineConfig(this.home);
        return {
          contextLength: resolveEffectiveContext(null, contextLengthFor(modelId, cfg.models, cfg.contextSize)),
          totalSlots: null,
        };
      } catch {
        return { contextLength: 32_768, totalSlots: null };
      }
    }
  }

  /** Switch to a GPU build, keeping it only if proven: device list, boot, then a real 1-token load (the
   *  download is 204-612 MB). The CURRENT backend is written to config BEFORE the download: with a null
   *  `backend`, a surviving `-rocm`/`-cuda` dir sorts before `-vulkan` and would become current. */
  async setBackend(backend: EngineBackend): Promise<void> {
    // Never overlap with install() or the launch auto-update (shared scratch files).
    // The flag is taken before any await.
    if (this.installing) throw new Error('An engine install is already running.');
    this.installing = true;
    try {
      this.emit('status-changed');
      await this.setBackendUnguarded(backend);
    } finally {
      this.trying = false;
      this.installEnded();
    }
  }

  private async setBackendUnguarded(backend: EngineBackend): Promise<void> {
    const asset = this.own.asset(backend) ?? pickAsset(process.platform, process.arch, backend);
    if (!asset) {
      throw new Error(`That backend is not available for this platform (${process.platform}/${process.arch}).`);
    }
    const onProgress = (p: EngineInstallProgress) => this.onInstallProgress(p);
    // The engine in use now, named explicitly; null only when nothing is installed.
    let previous = this.currentInstall()?.backend ?? null;
    if (previous === backend) {
      // installed() already selects the target (readdir order on a null config: a leftover dir), so
      // pin what the user would otherwise be on.
      const fallback = this.acquisition.installed(defaultBackend(process.platform));
      previous = fallback && fallback.backend !== backend ? fallback.backend : null;
    }
    if (previous) await updateEngineConfig(this.home, { backend: previous });
    // Read BEFORE the idempotent install(). Same question install() asks: a marker without its binary
    // is not usable and gets reinstalled, so it does not count as pre-existing.
    const preexisting = this.usableInstallExists(this.acquisition.installDir(assetVersion(asset), asset.backend));
    const installed = await this.acquisition.install(asset, onProgress);

    // 1. What does the build say it can run on?
    const deviceRefusal = backendDeviceRefusal(backend, installed.devices, installed.devicesError);
    if (deviceRefusal) {
      await this.undoSwitch(installed, preexisting, previous);
      throw new Error(deviceRefusal);
    }

    // 2. It boots. From here until the verdict, nothing else may swap the engine.
    this.trying = true;
    await this.waitForReplyBeforeSwap(installed, onProgress);
    try {
      await this.verifyBoot(installed);
    } catch (bootErr) {
      await this.undoSwitch(installed, preexisting, previous);
      throw bootErr;
    }

    // 3. It runs a model: a ROCm build for other chips boots fine, then fails on the first token
    //    with "no kernel image is available for execution on the device".
    const cacheDir = readEngineConfig(this.home).cacheDir;
    const model = smallestCompleteModel(scanGgufCache(cacheDir));
    // No model on disk: the check is skipped, and the row's note says so (currentBackendOptions).
    const load = model ? await this.probeModelLoad(model.id) : null;
    if (load && load.kind === 'unreachable') {
      // A wrong-chip GPU build commonly ABORTS the child, so silence is evidence about the build.
      await this.undoSwitch(installed, preexisting, previous);
      throw new Error(
        `Kept the current engine: the ${BACKEND_WORD[backend] ?? backend} build stopped answering while loading a model `
        + `— "${load.message}". Nothing was changed.`
      );
    }
    if (load && isDeviceClassLoadError(load.message)) {
      await this.undoSwitch(installed, preexisting, previous);
      throw new Error(keptCurrentEngine(BACKEND_WORD[backend] ?? backend, `"${load.message}"`));
    }

    // 4. Every backend check passed.
    await updateEngineConfig(this.home, { backend });
    this.emit('status-changed');

    // Not device-class = a MODEL problem: keep the switch, but throw so the card shows it. Throwing skips the
    // IPC handler's status return, so the 'status-changed' emit above is the card's only refresh.
    if (load) {
      throw new Error(
        `Switched to ${BACKEND_WORD[backend] ?? backend}. The engine started and found your graphics chip, `
        + `but the model "${model!.id}" did not load — "${load.message}".`
      );
    }
  }

  /** The same test `EngineAcquisition.install()` uses: a marker AND the binary it names. */
  private usableInstallExists(dir: string): boolean {
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(dir, '.complete'), 'utf8')) as { binaryRelPath?: unknown };
      if (typeof marker.binaryRelPath !== 'string') return false;
      return fs.existsSync(path.join(dir, marker.binaryRelPath));
    } catch {
      return false;
    }
  }

  /** Put the machine back as the switch found it: pin config to the previous engine, and delete the new
   *  directory ONLY if this call created it. */
  private async undoSwitch(
    installed: InstalledEngine, preexisting: boolean, previous: EngineBackend | null,
  ): Promise<void> {
    // Unconditional and first. A second write of the pre-download pin on purpose: that one survives a
    // crash, this one a future mid-flow config write.
    if (previous) await updateEngineConfig(this.home, { backend: previous });
    if (!preexisting) {
      // Drop the supervisor only if it points at the deleted binary; otherwise it is the old engine,
      // possibly mid-reply, and stop() has no in-flight guard.
      if (this.supervisorBinary === installed.binaryPath) await this.dropSupervisor(installed);
      else this.acquisition.discard(installed);
    }
    // Installed engine and offered switch changed back; nothing else pushes that.
    this.emit('status-changed');
  }

  /** Load a model for one token; null on success. "Answered with an error" and "unreachable" differ: only
   *  the first can be the model's fault. Uses trackedFetch so idle shutdown cannot reap the server
   *  mid-load, with its own timeout. */
  private async probeModelLoad(modelId: string): Promise<LoadProbeFailure | null> {
    const doFetch = this.supervisor ? this.supervisor.trackedFetch : (this.opts.fetchImpl ?? fetch);
    const timeoutMs = this.opts.loadProbeTimeoutMs ?? LOAD_PROBE_TIMEOUT_MS;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const res = await doFetch(`http://127.0.0.1:${this.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: modelId, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false,
          ...slotField(this.slotPins.slotFor(modelId)),   // the spare slot: never a chat's reading
        }),
        signal: abort.signal,
      });
      // Read the body on success too: trackedFetch counts the request in flight until then, which
      // blocks idle shutdown and settings changes.
      const text = await res.text().catch(() => '');
      if (res.ok) return null;
      return { kind: 'answered', message: routerErrorText(res.status, text) };
    } catch (e: any) {
      // Not made, or too slow: report what happened, never a guess at why.
      const message = abort.signal.aborted
        ? `the engine did not finish loading a model within ${describeDuration(timeoutMs)}`
        : (e?.message ?? String(e)).trim() || 'the engine could not be reached';
      return { kind: 'unreachable', message };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Every download in the cache dir with quant metadata. Unlike liveModels() it does NOT filter
   *  incomplete sets: Settings is where you act on them. */
  async installedModels(): Promise<InstalledLocalModel[]> {
    const cacheDir = readEngineConfig(this.home).cacheDir;
    // Heal a half-finished "Add vision" move BEFORE reading rows, or the model shows as two broken
    // rows and the sweep below discards the record of where it came from.
    for (const id of interruptedMoveIds(cacheDir)) {
      try { healInterruptedMove(cacheDir, id); } catch { /* best-effort — the rows still render */ }
    }
    const rows: InstalledLocalModel[] = [];
    // Complete downloads with no manifest, handed to the backfill at the end; nothing here waits.
    const backfillable: BackfillCandidate[] = [];
    for (const d of scanLocalDownloads(cacheDir)) {
      const complete = isComplete(d);
      // A vision model's files and manifest live in its own folder, so use the download's dir.
      const dir = d.subdir === null ? cacheDir : path.join(cacheDir, d.subdir);
      const manifest = d.hasManifest ? readManifest(dir, d.firstFileName) : null;
      if (complete && d.hasManifest) {
        // A manifest beside a complete set is normal. Sweep an unreadable one; heal an unstamped one
        // (crash before stamping): it is the only record of the source repo.
        if (!manifest) {
          try { removeManifest(dir, d.firstFileName); } catch { /* best-effort */ }
        } else if (!isManifestComplete(manifest)) {
          // "Complete" comes from the filenames' part count. A pending projector does not count: the
          // weights are complete, and a missing projector is `vision: 'available'`.
          try { markManifestComplete(dir, d.firstFileName, Date.now()); } catch { /* best-effort */ }
        }
        // Re-ask an old "found nothing" lookup (a search can answer 200 and be wrong), on the SAME clock
        // the record was stamped with, or a fake one makes every miss look ancient.
        const nowForRecheck = this.opts.backfillLookups?.now() ?? Date.now();
        if (manifest && isStaleBackfillMiss(manifest, nowForRecheck)) {
          backfillable.push({
            dir, firstFileName: d.firstFileName, parts: d.partsDeclared, bytesPublished: d.bytesPublished,
          });
        }
      } else if (complete) {
        // No record of its source: look it up once, to know whether a vision file exists.
        backfillable.push({
          dir, firstFileName: d.firstFileName, parts: d.partsDeclared, bytesPublished: d.bytesPublished,
        });
      }
      // "Unfinished" facts come only from an in-flight manifest.
      const unfinished = !complete && manifest != null && !isManifestComplete(manifest);
      // Everything a delete removes (weights, projector, .partial), so the confirmation names it all.
      const bytesOnDisk = d.bytesPublished + d.bytesPartial + d.visionBytes;
      if (!complete && bytesOnDisk === 0 && !unfinished) {
        // No bytes and nothing to resume: remove the leftover manifest.
        try { removeManifest(dir, d.firstFileName); } catch { /* best-effort */ }
        continue;
      }
      const parsed = parseGgufName(d.firstFileName);
      rows.push({
        id: d.modelId,
        // Includes the .partial, so the delete confirmation names what is given up.
        sizeBytes: bytesOnDisk,
        // The manifest's quant is Hugging Face's exact string, which live progress events carry.
        quant: (unfinished ? manifest?.quant : undefined) ?? parsed?.quant ?? null,
        quantDescription: parsed ? quantDescription(parsed.quant) : null,
        parts: d.partsDeclared,
        status: complete ? 'complete' : unfinished ? 'unfinished' : 'untraceable',
        partsPresent: d.partsPresent,
        totalSizeBytes: unfinished ? downloadTotalBytes(manifest!) : null,
        ...(unfinished && manifest!.pausedAt ? { paused: true } : {}),
        // Complete rows report repo too: a vision model's projector can still be downloading, and rows match
        // live downloads on repo + quant (which fixes the model id; a flat + folder duplicate is refused
        // in ModelDownloader.start). Without it: no progress bar, "Add vision", and Delete would not cancel.
        repo: manifest?.repo ?? null,
        // 'ready' is read off disk (projector beside the weights = `--mmproj`); 'available' off the
        // manifest (the repo ships one this copy lacks), answered by "Add vision".
        vision: d.hasProjector ? 'ready' : manifest?.visionFile ? 'available' : 'none',
        // The projector's size on disk, else the size "Add vision (0.9 GB)" quotes.
        visionBytes: d.hasProjector ? d.visionBytes : manifest?.visionFile?.size ?? null,
      });
    }
    // Fire-and-forget: the list never waits on Hugging Face.
    if (backfillable.length > 0) this.manifestBackfill().kick(backfillable);
    // Added folders, after the app's own. toInstalledRow only READS: no repair or sweep touches them.
    rows.push(...await this.externalInstalledRows(rows.map((r) => r.id)));
    return rows;
  }

  /** Installed rows of added folders: live from the index, or remembered and `connected: false`.
   *  Waits at most 2.5 s for a scan. */
  private async externalInstalledRows(ownIds: string[]): Promise<InstalledLocalModel[]> {
    if (readEngineConfig(this.home).modelFolders.length === 0) return [];
    await this.refreshFoldersSoft(2500, FOLDER_READ_MAX_AGE_MS).catch(() => {}); // benign: a slow or missing drive only means the list is not refreshed; the saved list is used
    const resolved = this.resolvedFolders(ownIds);
    const out: InstalledLocalModel[] = [];
    for (const f of resolved) {
      if (f.connected) {
        for (const m of f.models) { const r = toInstalledRow(m, f); if (r) out.push(r); }
      } else {
        for (const r of f.away) out.push({ ...r, folder: { path: f.path, name: f.name, connected: false } });
      }
    }
    void this.rememberFolders(resolved).catch(() => {}); // benign: a slow or missing drive only means the list is not refreshed; the saved list is used
    return out;
  }

  /** Keep each connected folder's last good list (`seen`) to survive unplugging: complete rows only,
   *  only on change, never from a partial scan (it must not shrink the memory). */
  private async rememberFolders(resolved: ResolvedFolder[]): Promise<void> {
    const cfg = readEngineConfig(this.home);
    const updates = new Map<string, InstalledLocalModel[]>();
    for (const f of resolved) {
      const look = this.folderIndex.get(f.path);
      if (!f.connected || look?.truncated || look?.unreliable) continue;   // a partial look never shrinks the memory
      const rows = f.models.filter((m) => m.complete).map((m) => toInstalledRow(m, f))
        .filter((r): r is InstalledLocalModel => r !== null).map(({ folder: _f, ...rest }) => rest as InstalledLocalModel);
      const had = cfg.modelFolders.find((x) => x.path === f.path)?.seen;
      if (had && JSON.stringify(had) !== JSON.stringify(rows)) updates.set(f.path, rows);
      else if (!had) updates.set(f.path, rows);
    }
    if (updates.size === 0) return;
    await updateModelFolders(this.home, (cur) => ({
      folders: cur.folders.map((x) => (updates.has(x.path) ? { ...x, seen: updates.get(x.path)! } : x)),
      downloadFolder: cur.downloadFolder,
    }));
  }

  // Per-tier default model and last-used stats: do NOT add until the model picker consumes them,
  // a write-only stat is dead state.

  /** Unloading a model would cut its reply off. A model that is only loading may be deleted. */
  refuseWhileAnswering(id: string): void {
    if ((this.supervisor?.answeringFor(id) ?? 0) > 0) throw new Error(`${id} is answering a message right now. Delete it when it has finished.`);
  }

  /** Delete a model (all parts). Unload, then WAIT for the process to exit: Windows refuses to remove an
   *  open file (EBUSY/EPERM) and unload returns early. Removes retry, which also covers antivirus. */
  async deleteModel(id: string, shownFiles?: readonly string[]): Promise<void> {
    this.refuseWhileAnswering(id);
    const cfg = readEngineConfig(this.home);
    // Added folders have a narrower delete; the app's own folder wins an id clash.
    if (cfg.modelFolders.length > 0 && !(await this.ownFolderHolds(cfg.cacheDir, id))) {
      const ext = this.findExternal(id);
      if (ext) { await this.deleteExternalModel(ext.model, ext.folder, cfg.cacheDir, shownFiles); return; }
      // On an unplugged drive: say so rather than report a delete that did nothing.
      const away = this.externalHolderOf(id);
      if (away) throw new Error(`${away.name} isn't connected. Plug it in to delete ${id} from it.`);
    }
    // The id is unchecked IPC input (phones and remote web too) and the folder delete is recursive:
    // accept only a plain file name, never empty, '.' or '..'.
    if (!id || id === '.' || id === '..' || id !== path.basename(id) || id.includes('\\') || id.includes('\0')) {
      throw new Error(`Invalid model id: ${JSON.stringify(id)}`);
    }
    if (this.supervisor?.status() === 'running') {
      await this.supervisor.unloadModel(id);
      await this.waitUntilReleased(id);
    }
    const rm = (p: string, recursive = false) =>
      fs.promises.rm(p, { force: true, recursive, maxRetries: DELETE_RETRIES, retryDelay: DELETE_RETRY_MS });
    // A vision model IS its folder (the engine names it by it): one recursive remove.
    const folder = path.join(cfg.cacheDir, id);
    const isFolderModel = await fs.promises.stat(folder).then((st) => st.isDirectory(), () => false);
    if (isFolderModel) {
      await rm(folder, true);
    } else {
      // A multi-part id points at part 00001 — delete every sibling part.
      const partMatch = /-(\d{5})-of-(\d{5})$/.exec(id);
      const names = partMatch
        ? Array.from({ length: Number(partMatch[2]) }, (_, i) =>
            `${id.replace(/-\d{5}-of-\d{5}$/, '')}-${String(i + 1).padStart(5, '0')}-of-${partMatch[2]}.gguf`)
        : [`${id}.gguf`];
      for (const name of names) {
        await rm(path.join(cfg.cacheDir, name));
        await rm(path.join(cfg.cacheDir, `${name}.partial`));
      }
      // The manifest describes files that no longer exist — remove it with them.
      removeManifest(cfg.cacheDir, `${id}.gguf`);
    }
    // Settings go with the model, and so does the queued apply, which would otherwise write
    // the entry back during refreshModels().
    this.settingsApply.forgetModel(id);
    try { await removeModelSettings(this.home, id); } catch { /* best-effort — the files are already gone */ }
    // Or the router keeps advertising a model that fails on use.
    await this.refreshModels();
    this.emit('status-changed');
  }

  /** Is `id` one of the app's OWN folder's models? (flat file, or a vision model's folder) */
  private async ownFolderHolds(cacheDir: string, id: string): Promise<boolean> {
    const exists = (p: string) => fs.promises.stat(p).then(() => true, () => false);
    return (await exists(path.join(cacheDir, `${id}.gguf`))) || (await exists(path.join(cacheDir, id)));
  }

  /** Delete from an added folder: EXACTLY the files the scan listed, each re-checked as a regular file inside
   *  the folder. Never recursive; the model's directory goes only if empty and not the folder itself. */
  private async deleteExternalModel(model: ExternalModel, folder: ResolvedFolder, cacheDir: string, shownFiles?: readonly string[]): Promise<void> {
    if (this.supervisor?.status() === 'running') {
      await this.supervisor.unloadModel(model.id);
      await this.waitUntilReleased(model.id);
    }
    // The list may be minutes old: look at the drive again, for this model, before removing anything.
    await this.refreshFolders(5000).catch(() => {}); // benign: a slow or missing drive only means the list is not refreshed; the saved list is used
    const now = this.findExternal(model.id);
    if (!now || now.folder.path !== folder.path) {
      throw new Error(`${model.id} can't be found in ${folder.name} any more. Check that the drive is connected, then try again.`);
    }
    // The delete works from a fresh look: if its file names differ from those shown to the user, refuse.
    if (shownFiles) {
      const fresh = now.model.files.map((f) => path.basename(f.path)).sort();
      const shown = [...shownFiles].sort();
      if (fresh.length !== shown.length || fresh.some((n, i) => n !== shown[i])) {
        throw new Error("This model's files changed since the list was shown. Nothing was deleted - check the new list and try again.");
      }
    }
    const root = path.resolve(folder.path);
    for (const f of now.model.files) {
      const abs = path.resolve(f.path);
      const rel = path.relative(root, abs);
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;   // outside the folder: never ours
      let st: fs.Stats;
      try { st = await fs.promises.lstat(abs); } catch { continue; }              // benign: already gone
      if (!st.isFile()) continue;                                                  // a link or folder: leave it
      await fs.promises.rm(abs, { force: true, maxRetries: DELETE_RETRIES, retryDelay: DELETE_RETRY_MS });
    }
    if (path.resolve(now.model.dir) !== root) await fs.promises.rmdir(now.model.dir).catch(() => {}); // only if empty // benign: rmdir only succeeds on an empty folder; a non-empty one is left
    this.settingsApply.forgetModel(model.id);
    await this.refreshFolders(5000).catch(() => {}); // benign: a slow or missing drive only means the list is not refreshed; the saved list is used
    // The settings go with the model - unless another folder still holds a copy under the same id.
    if (!this.findExternal(model.id) && !(await this.ownFolderHolds(cacheDir, model.id))) {
      try { await removeModelSettings(this.home, model.id); } catch { /* best-effort */ } // benign: stale settings are harmless
    }
    await this.refreshModels();
    this.emit('status-changed');
  }

  /** Resolves once the engine no longer lists `id` as loaded, loading or asleep, or after
   *  RELEASE_WAIT_MS; the delete's retries then cover a slow exit. */
  private async waitUntilReleased(id: string): Promise<void> {
    const deadline = Date.now() + RELEASE_WAIT_MS;
    while (Date.now() < deadline && this.supervisor?.status() === 'running') {
      let row: EngineModel | undefined;
      try { row = (await this.supervisor.listModels()).find((m) => m.id === id); } catch { return; }
      if (!row || row.state === 'unloaded') return;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  /** App-quit teardown: nothing writes or spawns once this resolves. */
  async stopAll(): Promise<void> {
    this.closing = true;
    await this.settingsApply.stop();
    if (this.supervisor) await this.supervisor.close();
  }
}

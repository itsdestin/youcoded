// Engine section of ~/.youcoded/config.json. It is PER-MACHINE (nothing syncs it). The engine version pin
// lives in CODE (engine-pin.ts): a synced pin would tell another machine to trust a binary it never verified.
// All writes go through NativeHome's locked mutateJson (dev instance and built app share ~/.youcoded).
import * as path from 'path';
import * as os from 'os';
import { NativeHome } from '../native-home';
import type { EngineBackend, EngineSpeedSettings } from '../../shared/engine-types';
import type { StoredModelSettings, InstalledLocalModel } from '../../shared/model-manager-types';

const FILE = 'config.json';

export interface EngineConfig {
  cacheDir: string;              // LLAMA_CACHE — where GGUFs live
  backend: EngineBackend | null; // null = platform default (engine-pin defaultBackend)
  contextSize: number;           // -c for llama-server; inherited by every model instance
  speed: EngineSpeedSettings;
  /** Keyed by the router's model id; only models the user has touched appear. */
  models: Record<string, StoredModelSettings>;
  /** Folders the user ADDED (an external drive), in the order added. `cacheDir` is never in this list. */
  modelFolders: ModelFolderConfig[];
  /** Where "Download" puts a new model: one of `modelFolders`' paths, or null = `cacheDir`
   *  ("This computer"). A path that matches no added folder reads back as null. */
  downloadFolder: string | null;
}

/** One added folder. `seen` is the last good scan of it, kept so an UNPLUGGED drive's models can stay
 *  listed (dimmed) instead of vanishing with no explanation. */
export interface ModelFolderConfig {
  path: string;
  name: string;
  seen: InstalledLocalModel[];
}

// WHY a cap: `seen` is rewritten into config.json on a change and is read on every config read. A drive
// with thousands of files must not make that file huge; 500 models is far beyond any real folder.
const MAX_SEEN_PER_FOLDER = 500;

// A native chat opens with 13-19k tokens of instructions and tools, so 32k leaves too little room; 128k+
// would allocate a huge KV cache. The Local Models fit verdicts use this number.
export const DEFAULT_CONTEXT_SIZE = 65536;

// Speculative decoding is ON: llama-server ignores a draft it has no model for.
// Cache compression is OFF: on b13146 an 8-bit K cache makes long chats slower on the GPU builds measured
// (CUDA/HIP convert it to f16 every step). The switch stays for machines short on memory.
export const DEFAULT_ENGINE_SPEED: EngineSpeedSettings = { speculative: true, compressCache: false };

// Every field means "engine default", so no entry and this object behave identically.
export const DEFAULT_MODEL_SETTINGS: StoredModelSettings = {
  contextLength: null,
  keepLoaded: false,
  gpuLayers: 'auto',
  extraFlags: '',
  memoryWarningDismissed: null,
};

export function defaultCacheDir(homedir: string = os.homedir()): string {
  // llama.cpp's own default, so models pulled with llama-cli appear in YouCoded and vice versa.
  return path.join(homedir, '.cache', 'llama.cpp');
}

// Must list every EngineBackend: a missing one reads back as null, so the next launch silently runs the
// platform default. engine-config.test.ts enforces it.
const BACKENDS: ReadonlySet<string> = new Set(['vulkan', 'cpu', 'metal', 'cuda', 'rocm']);

/** A missing or malformed switch means "never chosen" and takes its default, not "off". */
function readSpeed(raw: unknown): EngineSpeedSettings {
  const s = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  return {
    speculative: typeof s?.speculative === 'boolean' ? s.speculative : DEFAULT_ENGINE_SPEED.speculative,
    compressCache: typeof s?.compressCache === 'boolean' ? s.compressCache : DEFAULT_ENGINE_SPEED.compressCache,
  };
}

/** One model's stored settings, validated field by field: a bad value in this hand-editable file would
 *  reach the engine's preset file and take the engine down (model-presets.ts). */
export function modelSettingsFor(
  modelsSection: unknown, modelId: string,
): StoredModelSettings {
  const models = modelsSection && typeof modelsSection === 'object'
    ? (modelsSection as Record<string, unknown>) : null;
  const raw = models?.[modelId];
  const e = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const ctx = typeof e?.contextLength === 'number' && Number.isFinite(e.contextLength) && e.contextLength > 0
    ? Math.floor(e.contextLength) : null;
  const layers = e?.gpuLayers === 'auto' ? 'auto' as const
    : typeof e?.gpuLayers === 'number' && Number.isFinite(e.gpuLayers) && e.gpuLayers >= 0
      ? Math.floor(e.gpuLayers) : DEFAULT_MODEL_SETTINGS.gpuLayers;
  // A dismissal without the context length it was made at is ignored, so the memory warning is asked again.
  const dismissed = e?.memoryWarningDismissed;
  const d = dismissed && typeof dismissed === 'object' ? (dismissed as Record<string, unknown>) : null;
  const dLen = typeof d?.contextLength === 'number' && Number.isFinite(d.contextLength) && d.contextLength > 0
    ? Math.floor(d.contextLength) : null;
  const dAt = typeof d?.at === 'number' && Number.isFinite(d.at) ? d.at : null;
  const out: StoredModelSettings = {
    contextLength: ctx,
    keepLoaded: e?.keepLoaded === true,
    gpuLayers: layers,
    extraFlags: typeof e?.extraFlags === 'string' ? e.extraFlags : DEFAULT_MODEL_SETTINGS.extraFlags,
    memoryWarningDismissed: dLen !== null && dAt !== null ? { at: dAt, contextLength: dLen } : null,
  };
  if (e?.pendingApply === true) out.pendingApply = true;
  // An empty string is treated as no error: it would render an empty "why it
  // failed" line in the dialog, which reads as a bug rather than as silence.
  if (typeof e?.lastLoadError === 'string' && e.lastLoadError.trim()) out.lastLoadError = e.lastLoadError;
  if (e?.noMtp === true) out.noMtp = true;
  return out;
}

function readModels(raw: unknown): Record<string, StoredModelSettings> {
  const section = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const out: Record<string, StoredModelSettings> = {};
  if (!section) return out;
  for (const id of Object.keys(section)) out[id] = modelSettingsFor(section, id);
  return out;
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** One remembered row, rebuilt field by field: a bad value in the file must never reach the Installed list. */
function readSeenRow(raw: unknown): InstalledLocalModel | null {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!r || typeof r.id !== 'string' || !r.id || !num(r.sizeBytes)) return null;
  const files = Array.isArray(r.files)
    ? r.files.flatMap((f) => {
        const o = f && typeof f === 'object' ? (f as Record<string, unknown>) : null;
        return o && typeof o.name === 'string' && num(o.sizeBytes) ? [{ name: o.name, sizeBytes: o.sizeBytes }] : [];
      })
    : [];
  return {
    id: r.id,
    sizeBytes: r.sizeBytes,
    quant: typeof r.quant === 'string' ? r.quant : null,
    quantDescription: typeof r.quantDescription === 'string' ? r.quantDescription : null,
    parts: num(r.parts) && r.parts >= 1 ? Math.floor(r.parts) : 1,
    status: r.status === 'unfinished' || r.status === 'untraceable' ? r.status : 'complete',
    partsPresent: num(r.partsPresent) ? Math.floor(r.partsPresent) : 1,
    totalSizeBytes: num(r.totalSizeBytes) ? r.totalSizeBytes : null,
    repo: typeof r.repo === 'string' ? r.repo : null,
    vision: r.vision === 'ready' || r.vision === 'available' ? r.vision : 'none',
    visionBytes: num(r.visionBytes) ? r.visionBytes : null,
    files,
  };
}

/** `engine.modelFolders`, validated. Entries with a non-absolute or duplicate path, or one that is the
 *  app's own folder, are dropped (a hand-edited file must not make the app scan a relative path). */
function readModelFolders(raw: unknown, cacheDir: string): ModelFolderConfig[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelFolderConfig[] = [];
  const seenPaths = new Set<string>([cacheDir]);
  for (const item of raw) {
    const o = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
    if (!o || typeof o.path !== 'string' || !path.isAbsolute(o.path) || seenPaths.has(o.path)) continue;
    seenPaths.add(o.path);
    const seen = Array.isArray(o.seen)
      ? o.seen.slice(0, MAX_SEEN_PER_FOLDER).map(readSeenRow).filter((m): m is InstalledLocalModel => m !== null)
      : [];
    out.push({ path: o.path, name: typeof o.name === 'string' && o.name ? o.name : path.basename(o.path) || o.path, seen });
  }
  return out;
}

export function readEngineConfig(home: NativeHome): EngineConfig {
  const cfg = home.readJson(FILE) as any;
  const e = cfg && typeof cfg === 'object' ? (cfg as any).engine : null;
  const cacheDir = typeof e?.cacheDir === 'string' && e.cacheDir ? e.cacheDir : defaultCacheDir();
  const modelFolders = readModelFolders(e?.modelFolders, cacheDir);
  return {
    cacheDir,
    backend: typeof e?.backend === 'string' && BACKENDS.has(e.backend) ? (e.backend as EngineBackend) : null,
    contextSize: typeof e?.contextSize === 'number' && Number.isFinite(e.contextSize) && e.contextSize > 0
      ? Math.floor(e.contextSize) : DEFAULT_CONTEXT_SIZE,
    speed: readSpeed(e?.speed),
    models: readModels(e?.models),
    modelFolders,
    downloadFolder: typeof e?.downloadFolder === 'string' && modelFolders.some((f) => f.path === e.downloadFolder) ? e.downloadFolder : null,
  };
}

/** Change the added folders and/or download folder inside the file lock. The result is re-validated, so
 *  nothing the reader would drop is written. Returns the state as stored. */
export async function updateModelFolders(
  home: NativeHome,
  change: (cur: { folders: ModelFolderConfig[]; downloadFolder: string | null }) => { folders: ModelFolderConfig[]; downloadFolder: string | null },
): Promise<{ folders: ModelFolderConfig[]; downloadFolder: string | null }> {
  let result: { folders: ModelFolderConfig[]; downloadFolder: string | null } = { folders: [], downloadFolder: null };
  await home.mutateJson(FILE, (cur) => {
    const file = (cur && typeof cur === 'object' ? cur : { v: 1 }) as any;
    if (typeof file.v !== 'number') file.v = 1;
    const engine = (file.engine ?? {}) as any;
    const cacheDir = typeof engine.cacheDir === 'string' && engine.cacheDir ? engine.cacheDir : defaultCacheDir();
    const folders = readModelFolders(engine.modelFolders, cacheDir);
    const dl = typeof engine.downloadFolder === 'string' && folders.some((f) => f.path === engine.downloadFolder) ? engine.downloadFolder : null;
    const next = change({ folders: folders.map((f) => ({ ...f, seen: [...f.seen] })), downloadFolder: dl });
    const cleaned = readModelFolders(next.folders, cacheDir);
    const nextDl = next.downloadFolder && cleaned.some((f) => f.path === next.downloadFolder) ? next.downloadFolder : null;
    file.engine = { ...engine, modelFolders: cleaned, downloadFolder: nextDl };
    result = { folders: cleaned, downloadFolder: nextDl };
    return file;
  });
  return result;
}

/** Drop one model's settings on delete: a leftover section becomes an unremovable ghost row in the preset
 *  file, and a re-download would inherit the old context length and flags. */
export async function removeModelSettings(home: NativeHome, modelId: string): Promise<void> {
  await home.mutateJson(FILE, (cur) => {
    const file = (cur && typeof cur === 'object' ? cur : { v: 1 }) as any;
    const models = file?.engine?.models;
    if (!models || typeof models !== 'object' || !(modelId in models)) return file;
    delete models[modelId];
    return file;
  });
}

/** Merge a patch into the `engine` section, ONE LEVEL DEEP: passing `models` or `speed` replaces that whole
 *  object. Use updateModelSettings / updateEngineSpeed for those. */
export async function updateEngineConfig(home: NativeHome, patch: Partial<EngineConfig>): Promise<void> {
  await home.mutateJson(FILE, (cur) => {
    // Preserve sibling top-level keys.
    const file = (cur && typeof cur === 'object' ? cur : { v: 1 }) as any;
    if (typeof file.v !== 'number') file.v = 1;
    file.engine = { ...(file.engine ?? {}), ...patch };
    return file;
  });
}

/** `pendingApply: false` and `lastLoadError: null` mean "remove"; an absent key means "leave alone". */
export type ModelSettingsPatch =
  Partial<Omit<StoredModelSettings, 'pendingApply' | 'lastLoadError'>>
  & { pendingApply?: boolean; lastLoadError?: string | null };

/** Merge a patch into ONE model's settings and return them. The merge happens under the file lock so two
 *  windows cannot lose each other's save, and the result is re-validated. */
export async function updateModelSettings(
  home: NativeHome, modelId: string, patch: ModelSettingsPatch,
): Promise<StoredModelSettings> {
  let result: StoredModelSettings = { ...DEFAULT_MODEL_SETTINGS };
  await home.mutateJson(FILE, (cur) => {
    const file = (cur && typeof cur === 'object' ? cur : { v: 1 }) as any;
    if (typeof file.v !== 'number') file.v = 1;
    const engine = (file.engine ?? {}) as any;
    const models = engine.models && typeof engine.models === 'object' ? engine.models : {};
    // Start from the VALIDATED value, so a half-written hand edit is not carried forward.
    const merged: Record<string, unknown> = { ...modelSettingsFor(models, modelId) };
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) merged[key] = value;
    }
    // "Remove" values are written as absent keys.
    if (merged.pendingApply !== true) delete merged.pendingApply;
    if (typeof merged.lastLoadError !== 'string' || !merged.lastLoadError.trim()) delete merged.lastLoadError;
    if (merged.noMtp !== true) delete merged.noMtp;
    // A COMPUTED key, never `models[modelId] = …` on a fresh literal: model ids
    // are filenames, so `__proto__` is an id a user can create.
    const nextModels = { ...models, [modelId]: merged };
    file.engine = { ...engine, models: nextModels };
    result = modelSettingsFor(nextModels, modelId);
    return file;
  });
  return result;
}

/** Merge a PARTIAL speed patch under the file lock, so changing one switch never resets the other. */
export async function updateEngineSpeed(
  home: NativeHome, patch: Partial<EngineSpeedSettings>,
): Promise<void> {
  await home.mutateJson(FILE, (cur) => {
    const file = (cur && typeof cur === 'object' ? cur : { v: 1 }) as any;
    if (typeof file.v !== 'number') file.v = 1;
    const engine = (file.engine ?? {}) as any;
    // Only stored keys, never readSpeed()'s filled-in defaults: those would freeze into the file and an
    // untouched switch could not follow a later change of default.
    const stored: Partial<EngineSpeedSettings> = {};
    const s = engine.speed && typeof engine.speed === 'object' ? engine.speed : {};
    if (typeof s.speculative === 'boolean') stored.speculative = s.speculative;
    if (typeof s.compressCache === 'boolean') stored.compressCache = s.compressCache;
    file.engine = { ...engine, speed: { ...stored, ...patch } };
    return file;
  });
}

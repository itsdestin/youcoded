// Engine section of ~/.youcoded/config.json. It is PER-MACHINE (nothing syncs it). The engine version pin
// lives in CODE (engine-pin.ts): a synced pin would tell another machine to trust a binary it never verified.
// All writes go through NativeHome's locked mutateJson (dev instance and built app share ~/.youcoded).
import * as path from 'path';
import * as os from 'os';
import { NativeHome } from '../native-home';
import { normaliseArgKey } from './model-presets';
import {
  DEFAULT_CONTEXT_SIZE, DEFAULT_ENGINE_SPEED, SLEEP_MINUTE_CHOICES, PARALLEL_LIMITS,
  type EngineBackend, type EngineSpeedSettings,
} from '../../shared/engine-types';
import {
  DEFAULT_MODEL_FIELDS, REPLY_LIMITS, DRAFT_AHEAD_LIMITS,
  type StoredModelSettings, type InstalledLocalModel, type ModelSettings, type ReplySettings, type SpeedTestResult,
} from '../../shared/model-manager-types';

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

export { DEFAULT_CONTEXT_SIZE };

// Every field means "engine default", so no entry and this object behave identically.
export const DEFAULT_MODEL_SETTINGS: StoredModelSettings = {
  ...DEFAULT_MODEL_FIELDS,
  memoryWarningDismissed: null,
};

/** A model's reply settings, by field name. */
export const REPLY_FIELDS = Object.keys(REPLY_LIMITS) as (keyof ReplySettings)[];

/** The settings fields that change what the engine runs. */
export const ENGINE_MODEL_FIELDS = Object.keys(DEFAULT_MODEL_FIELDS) as (keyof ModelSettings)[];

export const cpuCores = (): number => os.availableParallelism?.() ?? os.cpus().length;

const inRange = (v: unknown, min: number, max: number, whole?: boolean): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max && (!whole || Number.isInteger(v));

/** One model field as stored, or undefined when the value cannot be that field. The save path, the file read
 *  and the extra-options migration all ask here, so they cannot disagree about what is valid. */
export function modelFieldValue<K extends keyof ModelSettings>(key: K, v: unknown): ModelSettings[K] | undefined {
  const out = (x: unknown) => x as ModelSettings[K] | undefined;
  switch (key) {
    case 'contextLength':
      return out(v === null ? null : typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined);
    case 'keepLoaded':
    case 'expertsOnCpu':
      return out(typeof v === 'boolean' ? v : undefined);
    case 'gpuLayers':
      return out(v === 'auto' ? v : typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);
    case 'extraFlags':
      return out(typeof v === 'string' ? v : undefined);
    case 'draftAhead':
      return out(v === null || inRange(v, DRAFT_AHEAD_LIMITS.min, DRAFT_AHEAD_LIMITS.max, true) ? v : undefined);
    default: {
      const limit = REPLY_LIMITS[key as keyof ReplySettings];
      return out(limit && (v === null || inRange(v, limit.min, limit.max, limit.whole)) ? v : undefined);
    }
  }
}

export function defaultCacheDir(homedir: string = os.homedir()): string {
  // llama.cpp's own default, so models pulled with llama-cli appear in YouCoded and vice versa.
  return path.join(homedir, '.cache', 'llama.cpp');
}

// Must list every EngineBackend: a missing one reads back as null, so the next launch silently runs the
// platform default. engine-config.test.ts enforces it.
const BACKENDS: ReadonlySet<string> = new Set(['vulkan', 'cpu', 'metal', 'cuda', 'rocm']);

/** A missing, malformed or out-of-range value means "never chosen" and takes its default. */
export function readSpeed(raw: unknown): EngineSpeedSettings {
  const s = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const d = DEFAULT_ENGINE_SPEED;
  return {
    speculative: typeof s.speculative === 'boolean' ? s.speculative : d.speculative,
    // `compressCache: true` is what older versions saved for 'half'.
    compress: s.compress === 'off' || s.compress === 'half' || s.compress === 'both' ? s.compress
      : s.compressCache === true ? 'half' : d.compress,
    sleepIdleMinutes: s.sleepIdleMinutes === null ? null
      : SLEEP_MINUTE_CHOICES.find((m) => m === s.sleepIdleMinutes) ?? d.sleepIdleMinutes,
    chunk: s.chunk === 'large' || s.chunk === 'largest' ? s.chunk : d.chunk,
    parallel: inRange(s.parallel, PARALLEL_LIMITS.min, PARALLEL_LIMITS.max, true) ? s.parallel : null,
    threads: inRange(s.threads, 1, cpuCores(), true) ? s.threads : null,
    device: typeof s.device === 'string' && /^[A-Za-z0-9_.:-]{1,40}$/.test(s.device) ? s.device : null,
  };
}

function readSpeedResult(raw: unknown): SpeedTestResult | null {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!r || typeof r.at !== 'number' || !Number.isFinite(r.at)) return null;
  const rate = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  return { at: r.at, readPerSecond: rate(r.readPerSecond), writePerSecond: rate(r.writePerSecond), memoryBytes: rate(r.memoryBytes) };
}

function readLastChange(raw: unknown): StoredModelSettings['lastChange'] {
  const c = raw && typeof raw === 'object' ? (raw as { at?: unknown; before?: unknown }) : null;
  if (!c || typeof c.at !== 'number' || !c.before || typeof c.before !== 'object') return undefined;
  const before: Record<string, unknown> = {};
  for (const key of ENGINE_MODEL_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(c.before, key)) continue;
    const v = modelFieldValue(key, (c.before as Record<string, unknown>)[key]);
    if (v !== undefined) before[key] = v;
  }
  return Object.keys(before).length > 0 ? { at: c.at, before: before as Partial<ModelSettings> } : undefined;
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
  const fields = { ...DEFAULT_MODEL_FIELDS } as unknown as Record<string, unknown>;
  for (const key of ENGINE_MODEL_FIELDS) fields[key] = modelFieldValue(key, e?.[key]) ?? DEFAULT_MODEL_FIELDS[key];
  // A dismissal without the context length it was made at is ignored, so the memory warning is asked again.
  const dismissed = e?.memoryWarningDismissed;
  const d = dismissed && typeof dismissed === 'object' ? (dismissed as Record<string, unknown>) : null;
  const dLen = typeof d?.contextLength === 'number' && Number.isFinite(d.contextLength) && d.contextLength > 0
    ? Math.floor(d.contextLength) : null;
  const dAt = typeof d?.at === 'number' && Number.isFinite(d.at) ? d.at : null;
  const out: StoredModelSettings = {
    ...(fields as unknown as ModelSettings),
    memoryWarningDismissed: dLen !== null && dAt !== null ? { at: dAt, contextLength: dLen } : null,
  };
  if (e?.pendingApply === true) out.pendingApply = true;
  // An empty string is treated as no error: it would render an empty "why it
  // failed" line in the dialog, which reads as a bug rather than as silence.
  if (typeof e?.lastLoadError === 'string' && e.lastLoadError.trim()) out.lastLoadError = e.lastLoadError;
  if (e?.noMtp === true) out.noMtp = true;
  if (typeof e?.settingsChangedAt === 'number' && Number.isFinite(e.settingsChangedAt)) out.settingsChangedAt = e.settingsChangedAt;
  const lastChange = readLastChange(e?.lastChange);
  if (lastChange) out.lastChange = lastChange;
  const test = e?.speedTest && typeof e.speedTest === 'object' ? (e.speedTest as Record<string, unknown>) : null;
  const latest = readSpeedResult(test?.latest);
  if (latest) {
    const previous = readSpeedResult(test?.previous);
    out.speedTest = { latest, ...(previous ? { previous } : {}), ...(test?.settingsChanged === true ? { settingsChanged: true as const } : {}) };
  }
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

/** `pendingApply: false` and `lastLoadError` / `lastChange: null` mean "remove"; an absent key means "leave alone". */
export type ModelSettingsPatch =
  Partial<Omit<StoredModelSettings, 'pendingApply' | 'lastLoadError' | 'lastChange'>>
  & { pendingApply?: boolean; lastLoadError?: string | null; lastChange?: StoredModelSettings['lastChange'] | null };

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
    if (!merged.lastChange) delete merged.lastChange;
    // A COMPUTED key, never `models[modelId] = …` on a fresh literal: model ids
    // are filenames, so `__proto__` is an id a user can create.
    const nextModels = { ...models, [modelId]: merged };
    file.engine = { ...engine, models: nextModels };
    result = modelSettingsFor(nextModels, modelId);
    return file;
  });
  return result;
}

/** Extra options that now have a per-model control. */
const MOVED_FLAGS: ReadonlyMap<string, keyof ModelSettings> = new Map<string, keyof ModelSettings>([
  ['temperature', 'temperature'], ['top-k', 'topK'], ['top-p', 'topP'], ['min-p', 'minP'],
  ['repeat-penalty', 'repeatPenalty'], ['cpu-moe', 'expertsOnCpu'], ['spec-draft-n-max', 'draftAhead'],
]);

/** Which controls a model's settings window draws; an option without one stays in the text box. */
type ModelAbilities = { draftAhead: boolean; experts: boolean };

/** One model's extra options with every movable one taken out, or null when nothing moves. An option moves only
 *  into an unset field with a valid value; anything else stays exactly as typed. */
function movedFlags(entry: Record<string, unknown>, has: ModelAbilities): Record<string, unknown> | null {
  if (typeof entry.extraFlags !== 'string') return null;
  const groups: { flag: string | null; tokens: string[] }[] = [];
  for (const token of entry.extraFlags.split(/\s+/).filter(Boolean)) {
    if (token.startsWith('--')) groups.push({ flag: normaliseArgKey(token), tokens: [token] });
    else if (groups.length > 0 && groups[groups.length - 1].tokens.length === 1) groups[groups.length - 1].tokens.push(token);
    else groups.push({ flag: null, tokens: [token] });
  }
  const otherDrafter = groups.some((g) => g.flag === 'spec-type' && g.tokens[1] !== 'draft-mtp');
  const next: Record<string, unknown> = { ...entry };
  const moved = new Set<string>();
  for (const [flag, field] of MOVED_FLAGS) {
    const last = groups.filter((g) => g.flag === flag).pop();   // the engine takes the last one
    if (!last) continue;
    if (field === 'draftAhead' && (!has.draftAhead || otherDrafter)) continue;
    if (field === 'expertsOnCpu' && !has.experts) continue;   // no switch to show it on
    const unset = field === 'expertsOnCpu' ? next[field] !== true : modelFieldValue(field, next[field]) == null;
    if (!unset) continue;
    const raw = last.tokens[1];
    const value = field === 'expertsOnCpu'
      ? (raw === undefined || raw === '1' || raw === 'true' ? true : undefined)
      : raw !== undefined && raw.trim() !== '' ? modelFieldValue(field, Number(raw)) : undefined;
    if (value === undefined) continue;
    next[field] = value;
    moved.add(flag);
  }
  if (moved.size === 0) return null;
  next.extraFlags = groups.filter((g) => g.flag === null || !moved.has(g.flag)).flatMap((g) => g.tokens).join(' ');
  return next;
}

/** Idempotent, under the config file lock, and writes nothing when there is nothing to move. */
export async function migrateExtraFlags(home: NativeHome, abilities: (modelId: string) => ModelAbilities): Promise<void> {
  const pending = (models: unknown) => (models && typeof models === 'object'
    ? Object.entries(models as Record<string, any>).flatMap(([id, m]) => {
      const next = m && typeof m === 'object' ? movedFlags(m, abilities(id)) : null;
      return next ? [[id, next] as const] : [];
    })
    : []);
  const cfg = home.readJson(FILE) as any;
  if (pending(cfg?.engine?.models).length === 0) return;
  await home.mutateJson(FILE, (cur) => {
    const file = cur as any;
    const moved = pending(file?.engine?.models);
    if (moved.length === 0) return file;
    // fromEntries, never assignment: an id may be `__proto__`.
    file.engine = { ...file.engine, models: { ...file.engine.models, ...Object.fromEntries(moved) } };
    return file;
  });
}

/** The speed keys the user has actually set, never filled-in defaults: those would freeze into the file and an
 *  untouched switch could not follow a later change of default. */
function storedSpeed(raw: unknown): Partial<EngineSpeedSettings> {
  const s = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const read = readSpeed(s) as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(DEFAULT_ENGINE_SPEED)) if (key in s && read[key] === s[key]) out[key] = s[key];
  if (!('compress' in out) && s.compressCache === true) out.compress = 'half';
  return out as Partial<EngineSpeedSettings>;
}

/** A time that always moves forward, so two saves in one millisecond still differ. */
export function nextStamp(previous: unknown): number {
  return Math.max(Date.now(), typeof previous === 'number' && Number.isFinite(previous) ? previous + 1 : 0);
}

/** Changes whenever a setting that reaches this model is saved, the every-model ones included. */
export function settingsStamp(home: NativeHome, modelId: string): string {
  const engine = (home.readJson(FILE) as { engine?: { settingsChangedAt?: unknown } } | null)?.engine;
  return `${String(engine?.settingsChangedAt ?? '')}/${modelSettingsFor((engine as any)?.models, modelId).settingsChangedAt ?? ''}`;
}

/** One locked write for a whole every-model save. It also marks every speed test as taken before this change. */
export async function updateEngineSettings(
  home: NativeHome, patch: { contextSize?: number; speed?: Partial<EngineSpeedSettings> },
): Promise<void> {
  await home.mutateJson(FILE, (cur) => {
    const file = (cur && typeof cur === 'object' ? cur : { v: 1 }) as any;
    if (typeof file.v !== 'number') file.v = 1;
    const engine = { ...(file.engine ?? {}) } as any;
    if (patch.contextSize !== undefined) engine.contextSize = patch.contextSize;
    engine.settingsChangedAt = nextStamp(engine.settingsChangedAt);
    if (patch.speed && Object.keys(patch.speed).length > 0) engine.speed = { ...storedSpeed(engine.speed), ...patch.speed };
    if (engine.models && typeof engine.models === 'object') {
      engine.models = Object.fromEntries(Object.entries(engine.models as Record<string, any>).map(([id, m]) => (
        m?.speedTest ? [id, { ...m, speedTest: { ...m.speedTest, settingsChanged: true } }] : [id, m]
      )));
    }
    file.engine = engine;
    return file;
  });
}

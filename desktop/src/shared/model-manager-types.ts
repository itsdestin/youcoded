// Model-manager shapes, shared between main and renderer. No Node/Electron imports.

// This union, curated-catalog.ts's validList and the panel's tier headers are coupled: change them together.
type ModelTier = 'small' | 'everyday' | 'large';

/** A curated entry. No baked sizes: fit is computed from live quant sizes; quantDefault names the quant offered. */
export interface CuratedModel {
  id: string;             // stable curated id, e.g. 'qwen35-4b'
  label: string;          // display name, e.g. 'Qwen3.5 4B'
  hfRepo: string;         // 'unsloth/Qwen3.5-4B-GGUF'
  quantDefault: string;   // e.g. 'UD-Q4_K_XL'
  contextLength?: number; // model's trained context (informational; engine -c governs)
  tier: ModelTier;
  notes?: string;         // one plain-language line shown on the card
  /** The maker's own published reply values, for files that carry none. Only the keys the maker states. */
  sampling?: Partial<ReplySettings>;
}

/** One downloadable quant variant of an HF repo, after filename parsing. */
export interface QuantOption {
  quant: string;              // 'Q4_K_M', 'UD-Q4_K_XL', 'F16', …
  /** What tells this option apart from another in the same repo with the SAME
   *  quant name ('noMTP', 'AD', a folder). Absent on an ordinary repo. Shown
   *  beside the quant, and part of the option's identity (quantOptionKey). */
  variant?: string;
  description: string;        // plain language: 'Recommended balance of quality and size'
  files: string[];            // repo-relative paths, multi-part sets in order
  totalSizeBytes: number;
  sha256ByFile: Record<string, string | null>; // from lfs.oid; null when HF omits it
  /** The vision projector (`mmproj-*.gguf`), downloaded with the model into its own folder so the engine pairs them. Null =
   *  text only. NOT in `files`: that list is the split parts of this quant, and "download finished" is judged from it alone. */
  visionBytes?: number | null;
  visionFile?: ManifestVisionFile;
}

type FitLabel = 'fits' | 'tight' | 'too-large';
export interface FitEstimate {
  fit: FitLabel;
  // An explicit estimate (no fake precision); wording differs for full GPU, split and RAM-only (fit-estimator.ts).
  label: string;
  /** The numbers behind the verdict. contextBytes comes from the model's header at the context length that will be used.
   *  Absent from an older main: show the verdict alone. */
  breakdown?: {
    modelBytes: number;
    contextBytes: number;
    contextLength: number;
    visionBytes?: number;
    /** Present when the verdict is 'tight' or 'too-large': the one thing the user
     *  can do about it, in their own settings (R8). The bubble ends with this line. */
    advice?: string;
    /** contextBytes is a CEILING (header not fully understood): say "up to N GB". */
    contextBytesIsUpperBound?: boolean;
    /** The machine-side numbers the verdict used, for the fit pill's tooltip. Absent from an older main. */
    memory?: FitMemory;
  };
}

/** What the fit verdict compared, all in bytes. Every field is what estimateFit used. */
interface FitMemory {
  /** Model + vision file + context memory + working headroom. */
  needBytes: number;
  /** The graphics chip's memory (or its share of system memory); absent when no GPU was found. */
  gpuBytes?: number;
  /** True when gpuBytes is a share of the same memory everything else uses. */
  gpuIsShared?: boolean;
  /** Memory the computer reports free right now. */
  freeNowBytes: number;
  /** Held by local models already loaded. */
  loadedBytes: number;
  /** The most this model can have before it spills over (the "fits" line is 90% of it). */
  roomBytes: number;
  /** All the memory this computer has. */
  totalBytes?: number;
  /** One plain sentence: why the verdict came out as it did. Written in main so the
   *  bubble and the verdict can never disagree. */
  why: string;
}

/** Graphics chip maker. Only nvidia and amd have a faster build; the others are recorded to say nothing faster exists. */
export type GpuVendor = 'nvidia' | 'amd' | 'apple' | 'intel';

/** Best-effort GPU probe. Integrated GPUs report null VRAM (shared RAM), yet `vendor`/`gfxTarget` are still filled: an AMD
 *  APU may be covered by the ROCm build. */
export interface GpuInfo {
  name: string | null;             // e.g. 'NVIDIA GeForce RTX 4090' — captured for diagnostics/future display (not shown in v1)
  totalVramBytes: number | null;   // dedicated VRAM; null = unknown/none → RAM-only fit
  vendor: GpuVendor | null;        // null = nothing recognisable was found
  /** AMD/Linux only: the ROCm compute target ('gfx1151'). It must be in the ROCm build's target list or the build dies at the
   *  first token. */
  gfxTarget: string | null;
  /** `totalVramBytes` is SHARED system memory (Apple Silicon, AMD APU). The estimator must never add it to free RAM: same
   *  bytes. Absent = dedicated. */
  sharedMemory?: boolean;
}

export interface HFSearchHit { repo: string; downloads: number; likes: number; }

type DownloadState = 'downloading' | 'verifying' | 'done' | 'error' | 'cancelled';
export interface DownloadProgress {
  downloadId: string;
  repo: string;
  quant: string;
  /** The model being downloaded (its first file's name): two versions can share repo and quant. Absent from an older host. */
  modelId?: string;
  /** The option's `variant`, so a progress row finds ITS option when two share a quant. */
  variant?: string;
  state: DownloadState;
  receivedBytes: number;      // across ALL parts
  totalBytes: number;
  currentPart: number;        // 1-based
  parts: number;
  message?: string;           // plain language, present for state 'error'
}

/** A download's state on disk; a model is usable only with every declared part.
 *    complete    — every part present
 *    unfinished  — short of parts with an UNSTAMPED manifest → resumable
 *    untraceable — short of parts with no usable manifest → no Resume
 *  A manifest stamped `completedAt` never makes a row 'unfinished'. */
type LocalModelStatus = 'complete' | 'unfinished' | 'untraceable';

export interface InstalledLocalModel {
  id: string;                 // the router-served model id (filename minus .gguf)
  sizeBytes: number;          // bytes ON DISK: published parts, plus the .partial when unfinished
  // From the manifest (Hugging Face's exact string, which progress events carry), else the filename. The renderer matches a
  // live download to its row on repo + quant.
  quant: string | null;
  quantDescription: string | null;
  parts: number;              // declared part count; 1 for single-file models
  status: LocalModelStatus;
  partsPresent: number;       // published .gguf files found for this set
  // From the manifest. Null totalSizeBytes (untraceable) means show NO percentage rather than a made-up one.
  totalSizeBytes: number | null;
  /** Stopped because the person paused it, not because something went wrong. */
  paused?: boolean;
  repo: string | null;        // e.g. 'unsloth/Qwen3.8-Flash-Next-GGUF'
  /** 'ready' = projector beside the model and image input reported; 'available' = the repo has one this download lacks;
   *  'none' = text only (also an older main). */
  vision?: 'ready' | 'available' | 'none';
  visionBytes?: number | null;
  /** Only for a model in an added folder. `connected: false` = drive unplugged: a remembered row, dimmed, no actions. */
  folder?: { path: string; name: string; connected: boolean };
  /** Added-folder models: every file a delete removes, from the same scan that found the model. */
  files?: { name: string; sizeBytes: number }[];
  /** The download running for it now: a screen opened mid-download gets no push until bytes arrive. */
  download?: DownloadProgress;
}

/** One folder for the "Model folders" card: the app's own (`builtIn`) first, then added ones in order. */
export interface ModelFolderInfo {
  path: string;
  name: string;               // drive/volume label, or the folder's own name; "This computer" for the app's own
  builtIn: boolean;           // true = the app's own folder: never removable
  connected: boolean;         // false = unplugged: its models stay listed, dimmed
  modelCount: number;         // models listed from it (the remembered count while unplugged)
  isDownloadTarget: boolean;
  /** One short plain line when the last look at this folder did not see everything (a limit hit, a read failed, models skipped). */
  note?: string;  // where "Download" puts new models
}

/** Per-model engine settings, written to the router's preset file. Each has a "use the default" state. */
export interface ModelSettings {
  contextLength: number | null;   // null = the engine-wide context length
  keepLoaded: boolean;            // true = never auto-sleep this model
  gpuLayers: number | 'auto';     // how many layers live on the graphics chip
  extraFlags: string;             // raw llama-server flags, power users only
  /** Tokens drafted ahead per step (`spec-draft-n-max`). null = the app's default; only models with next-token heads. */
  draftAhead: number | null;
  /** Keep mixture-of-experts weights on the processor (`cpu-moe`). Only models built from experts. */
  expertsOnCpu: boolean;
  // The five reply settings. null = the model's own value (its file, else the maker's published value, else the
  // engine's). The app sends none of these with a message, so the preset value is the one in force.
  temperature: number | null;
  topK: number | null;
  topP: number | null;
  minP: number | null;
  repeatPenalty: number | null;
}

/** Every user-settable field before the user touches it: each means "the default". */
export const DEFAULT_MODEL_FIELDS: ModelSettings = {
  contextLength: null, keepLoaded: false, gpuLayers: 'auto', extraFlags: '', draftAhead: null, expertsOnCpu: false,
  temperature: null, topK: null, topP: null, minP: null, repeatPenalty: null,
};

/** The five reply settings, always resolved to a number. */
export interface ReplySettings {
  temperature: number; topK: number; topP: number; minP: number; repeatPenalty: number;
}

/** Accepted ranges, enforced in main and offered by the controls. Past these, replies turn to nonsense or loop. */
export const REPLY_LIMITS: Record<keyof ReplySettings, { min: number; max: number; whole?: true }> = {
  temperature: { min: 0, max: 2 },
  topK: { min: 0, max: 200, whole: true },
  topP: { min: 0, max: 1 },
  minP: { min: 0, max: 1 },
  repeatPenalty: { min: 1, max: 2 },
};
export const DRAFT_AHEAD_LIMITS = { min: 1, max: 8 } as const;

/** One run of the fixed speed task. A rate the engine did not report is null, never a guess. */
export interface SpeedTestResult {
  at: number;                       // epoch ms
  readPerSecond: number | null;     // prompt tokens per second
  writePerSecond: number | null;    // generated tokens per second
  memoryBytes: number | null;       // the model process's resident memory after the run
}

/** What `engine.models[modelId]` holds: the dialog's settings plus fields the app keeps itself.
 *  `memoryWarningDismissed` records the RESOLVED context length it was dismissed at: a timestamp, or the nullable
 *  per-model `contextLength`, would keep it alive after the engine-wide default was raised. */
export interface StoredModelSettings extends ModelSettings {
  memoryWarningDismissed: { at: number; contextLength: number } | null;
  /** Saved but not yet in the engine: rewriting models.ini would unload a model mid-reply, so it waits for idle. */
  pendingApply?: true;
  /** In the answer only, never stored: the running engine started without per-model settings, so a pending change
   *  waits for its next start. */
  presetOff?: true;
  /** Why it last failed to load, in the engine's words: the router's load error, or the startup rejection of its preset
   *  section (which is then dropped, so it gets no router row). Observed by the app, never set by the user. */
  lastLoadError?: string;
  /** MTP drafting stopped this model loading here (engine/mtp-fallback.ts); it runs without MTP from then on. */
  noMtp?: boolean;
  /** For each field changed since the model last loaded, the value it had then, so a model that stops loading
   *  can be put back. Cleared once the model loads, or by the undo itself. */
  lastChange?: { at: number; before: Partial<ModelSettings> };
  /** When an engine setting of this model was last saved; a speed test compares it across its run. */
  settingsChangedAt?: number;
  /** The newest speed test, and the one before the last settings change. */
  /** `settingsChanged`: an engine setting was saved since `latest`, so the next test moves it to `previous`. */
  speedTest?: { latest: SpeedTestResult; previous?: SpeedTestResult; settingsChanged?: true };
}

/** The ONE patch shape `models:set-settings` accepts. Partial of `ModelSettings`: the observed fields are not writable.
 *  `dismissMemoryWarning` is a signal, not the stored record: only main can resolve the effective context length, and a
 *  renderer's number would silence the warning after it grew. `false` clears it. */
export type ModelSettingsWrite = Partial<ModelSettings> & { dismissMemoryWarning?: boolean };

/** What the settings window needs to know about one model before it can draw its controls. Null = not known
 *  (the file could not be read): the control then offers no model-specific limit. */
export interface ModelSettingsFacts {
  layerCount: number | null;      // for the graphics-chip layers list
  maxContext: number | null;      // the longest context the model was trained for
  hasExperts: boolean;            // show "keep expert layers on the processor"
  canDraftAhead: boolean;         // show "how far to guess ahead"
  defaultDraftAhead: number;
  /** The reply values in force when a setting is left alone. */
  own: ReplySettings;
  /** Estimated working memory at each of `CONTEXT_CHOICES`, at the compression in force; null when the file's header
   *  cannot be read. `isUpperBound`: say "up to". */
  contextMemory: { bytes: Record<number, number>; isUpperBound: boolean } | null;
}

/** The context lengths the settings lists offer. */
export const CONTEXT_CHOICES = [16384, 32768, 65536, 131072, 262144] as const;

/** A model's vision projector as the manifest records it. */
export interface ManifestVisionFile {
  path: string;                                 // repo-relative path
  size: number;
  sha256: string | null;                        // HF lfs.oid when the repo publishes one
}

/** Written beside a download BEFORE its first byte, with the whole QuantOption, so a leftover .partial resumes without
 *  Hugging Face. It OUTLIVES the download (only record of repo and projector), so `completedAt`, not existence, says done. */
export interface DownloadManifest {
  v: 1;
  // null = looked and found no repo: cannot be resumed and never blocks a same-named download.
  repo: string | null;
  quant: string;
  files: string[];                              // repo-relative paths, part 1 first
  totalSizeBytes: number;
  sha256ByFile: Record<string, string | null>;
  startedAt: number;                            // epoch ms
  completedAt?: number;                         // epoch ms; absent = still unfinished
  pausedAt?: number;                            // epoch ms the person paused it; gone once it resumes
  visionFile?: ManifestVisionFile;              // absent = this repo has no projector
  // When the repo backfill last failed (only beside `repo: null`). A search can succeed and be wrong (incident, new repo),
  // so it is retried rather than costing the model its vision for good.
  repoCheckedAt?: number;                       // epoch ms
}

export interface DetectedEndpoint {
  kind: 'ollama' | 'lmstudio';
  label: string;              // 'Ollama (local)' / 'LM Studio (local)'
  baseUrl: string;            // the /v1 URL to store on the provider entry
  modelCount: number | null;
  alreadyAdded: boolean;      // an enabled openai-compatible provider with this baseUrl exists
}

/** A quant option's identity: two can share a quant name. */
export function quantOptionKey(o: { quant: string; variant?: string }): string {
  return o.variant ? `${o.quant}@${o.variant}` : o.quant;
}

/** Window event: a model was removed here, so screens already open read their lists again. */
export const LOCAL_MODELS_CHANGED_EVENT = 'youcoded:local-models-changed';

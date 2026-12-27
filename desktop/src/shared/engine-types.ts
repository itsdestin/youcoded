// Engine-layer shapes, shared between main and renderer. No Node/Electron imports.

export type EngineBackend = 'vulkan' | 'cpu' | 'metal' | 'cuda' | 'rocm';

export type EngineRunState = 'not-installed' | 'stopped' | 'starting' | 'running' | 'error';

/** A faster engine build the card may offer, only when main detected the matching graphics chip. `needs-prereqs` = the chip
 *  is there but the runtime software is not (Linux ROCm): the card shows the install guide instead. */
export interface BackendOption {
  backend: EngineBackend;
  label: string;                     // 'Switch to CUDA (faster on NVIDIA)'
  state: 'ready' | 'needs-prereqs';
  /** An extra sentence main knows and the renderer cannot, e.g. "Checked when your first model loads." */
  note?: string;
}

/** What is missing before a backend can be installed, and how to get it.
 *  `command` is the one line for THIS Linux flavour, and is null for two very
 *  different reasons that `reason` tells apart — see below. */
export interface EnginePrereqs {
  backend: EngineBackend;
  satisfied: boolean;
  distro: string | null;             // 'Arch Linux', 'Ubuntu 24.04', …
  command: string | null;            // 'sudo pacman -S rocm-hip-runtime hipblas rocblas'
  docsUrl: string;
  explainer: string;                 // one plain sentence: what the software is
  /** Why `command` is absent: 'needs-amd-repo' = AMD's repository must be registered first, so the guide is the answer;
   *  'unknown-distro' = the system could not be identified. Never tell a named distro it was not recognised. */
  reason?: 'needs-amd-repo' | 'unknown-distro';
}

/** How much of each prompt the engine reads in one step. Larger sizes cost memory. */
export type EngineChunk = 'standard' | 'large' | 'largest';
/** Context-memory compression: 'half' = the K half (8-bit), 'both' = K and V. 'both' is fatal without flash attention. */
export type EngineCompress = 'off' | 'half' | 'both';

/** Every engine-wide setting except context length. All apply to every model. */
export interface EngineSpeedSettings {
  speculative: boolean;              // --spec-default
  compress: EngineCompress;          // --cache-type-k / --cache-type-v q8_0
  sleepIdleMinutes: number | null;   // [*] sleep-idle-seconds; null = never
  chunk: EngineChunk;                // [*] batch-size / ubatch-size
  parallel: number | null;           // --parallel; null = the engine's own count
  threads: number | null;            // --threads; null = the engine's own count
  device: string | null;             // --device; null = every graphics chip the engine finds
}

/** The engine-wide context length until the user picks one. A native chat opens with 13-19k tokens of instructions
 *  and tools, so 32k leaves too little room; 128k+ would allocate a huge KV cache. */
export const DEFAULT_CONTEXT_SIZE = 65536;

/** Every engine-wide setting before the user touches it. Compression is off: on b13146 an 8-bit K cache makes long
 *  chats slower on the GPU builds measured. A saved config stores only what the user set. */
export const DEFAULT_ENGINE_SPEED: EngineSpeedSettings = {
  speculative: true, compress: 'off', sleepIdleMinutes: 15, chunk: 'standard', parallel: null, threads: null, device: null,
};

export const SLEEP_MINUTE_CHOICES = [5, 15, 30, 60] as const;
export const PARALLEL_LIMITS = { min: 1, max: 8 } as const;

/** What the every-model settings window needs to know about this computer. */
export interface EngineSettingsFacts {
  /** Graphics chips the engine can use, in its own order and words. Fewer than two = nothing to choose. */
  devices: { id: string; name: string }[];
  /** Whether compressing both halves is safe here (flash attention works on the chip in use). */
  canCompressBoth: boolean;
  /** The chip in the saved settings, if any. Not in `devices` = not used until it is back. */
  storedDevice?: string;
  /** Processor cores, for the threads list. */
  cores: number;
  /** This computer's name, for a phone or browser managing it. */
  computerName: string;
}

/** Speed of one finished reply from llama-server's last streamed frame. EITHER may be absent (a fully cached prompt has no
 *  read rate); show the other. A reading with neither never reaches here. */
export interface ReplyTimings {
  promptPerSecond?: number;
  generatePerSecond?: number;
}

export interface EngineStatus {
  installed: boolean;
  installedVersion: string | null;   // e.g. 'b9986' once installed
  pinnedVersion: string;             // what engine-pin.ts currently wants (differs after a pin bump)
  backend: EngineBackend | null;     // backend of the installed build
  state: EngineRunState;
  errorMessage?: string;             // plain language; present when state === 'error'
  cacheDir: string;                  // where GGUF models live (LLAMA_CACHE)
  contextSize: number;               // configured -c (the context-length knob reads this)
  port: number;
  // All optional: an older main omits them.
  /** The device the engine will run on, from `llama-server --list-devices`. Null = CPU only. */
  deviceName?: string | null;
  /** Σ `sizeBytes` of **`loaded`** rows only: a `sleeping` model's memory is freed. `undefined` = not asked yet. */
  loadedModelsBytes?: number;
  /** An install, update or build switch is running, whoever started it, and how far it has got. */
  installing?: boolean;
  installProgress?: EngineInstallProgress | null;
  /** Speed of the latest reply. Absent until measured, never a zero for "unknown". */
  lastReply?: ReplyTimings | null;
  /** Faster builds this machine could switch to. Empty = nothing to offer. */
  backendOptions?: BackendOption[];
  speed?: EngineSpeedSettings;
  /** Saved but not yet in the engine because a reply is streaming. */
  configApplyPending?: boolean;
  /** True only when a reply is what it waits for: `configApplyPending` is also true briefly on an idle machine. */
  configApplyWaitingForReply?: boolean;
  /** The REAL failure text from applying a saved change, never a guess. Its own field because the call already answered. */
  configApplyError?: string | null;
  /** False when the RUNNING engine started without its per-model settings file, so every model uses engine-wide settings; the
   *  card must say so or the fallback is silent. `undefined` = not applicable, never "not in force". */
  modelSettingsInForce?: boolean;
  /** Why, in the OS's or engine's own words. Null = in force, or nothing legible (never invent a cause). */
  modelSettingsError?: string | null;
}

export type EngineInstallProgress =
  | { kind: 'download'; receivedBytes: number; totalBytes: number | null }
  | { kind: 'verify' }
  | { kind: 'unpack' }
  /** Downloaded; the swap waits for the reply now streaming, which stopping the engine would cut off. */
  | { kind: 'waiting' }
  /** The new engine is starting (and, on a switch, loading a model). Can take minutes. */
  | { kind: 'checking' }
  | { kind: 'done'; version: string; backend: EngineBackend }
  | { kind: 'error'; message: string };

/** Residency from GET /models `status.value`. 'sleeping' = auto-slept, memory freed. 'unloaded' = not resident (or a cache
 *  scan with the engine off). See docs/engine-dependencies.md. */
export type EngineModelState = 'unloaded' | 'loading' | 'loaded' | 'sleeping';

/** One GGUF the engine can serve — from GET /models when running, else a cache scan. */
export interface EngineModel {
  id: string;              // what /v1/chat/completions expects in its "model" field
  sizeBytes: number | null;
  loaded: boolean;         // convenience: state === 'loaded'. False from a cache scan.
  state: EngineModelState; // 'unloaded' when derived from a cache scan (engine not running)
  /** While loading: bytes resident (the child's VmRSS, monotonic, clamped to sizeBytes). Undefined off Linux. */
  loadedBytes?: number;
  /** While loading with no byte measure: how long past loads took, so the bar fills by time and says "about". */
  loadExpectedMs?: number;
  /** Why an unloaded model is not in memory, when nobody asked: the engine died or a load failed. A sentence. */
  unloadReason?: string;
  /** Input kinds from GET /models `architecture.input_modalities`; 'image' once an `mmproj-*.gguf` is paired. `undefined` =
   *  nobody asked the router (engine-off scan): treat as "don't know", never `false`. */
  inputModalities?: string[];
}

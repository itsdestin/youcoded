// "Will this model run on this computer right now?" = model file + vision file +
// KV cache (sized from the GGUF header at the real context length) + headroom.
//
// DIRECTION RULE: an under-estimate says a model fits when it will thrash, so every
// rounding, fallback and unknown errs HIGH. It reverses only for `too-large`, a
// non-dismissible block on session creation: there the KV term may raise a verdict
// to `tight` only, and system memory counts too (`-ngl auto` splits GPU/CPU).
import * as os from 'os';
import * as fs from 'fs';
import { execFileSync } from 'child_process';
import type { GgufHeader } from './gguf-header';
import type { EngineModelState } from '../../shared/engine-types';
import type { FitEstimate } from '../../shared/model-manager-types';
import { formatGbNumber } from '../../shared/format-bytes';

const GB = 1024 ** 3;
const MIB = 1024 ** 2;

/** Compute buffers, graph, router. Deliberately generous. */
export const WORKING_HEADROOM_BYTES = 512 * MIB;

type KvCacheType = 'f16' | 'q8_0';
const ELEMENT_BYTES: Record<KvCacheType, number> = { f16: 2, q8_0: 1 };

/** q8_0 is 32 values in a 34-byte block; errs high for f16. */
const KV_BLOCK_OVERHEAD = 34 / 32;

/** A sliding layer holds min(full, pad(window × slots + ubatch, 256)) tokens
 *  (llama-kv-cache-iswa.cpp). Both are engine defaults we never override:
 *  ubatch 512, and `--parallel auto` = 4 slots (modelling 1 under-counts 3x).
 *  A per-model `--parallel`/`--ubatch-size` flag would make these wrong. */
const UBATCH_TOKENS = 512;
const SEQ_SLOTS = 4;
const CACHE_PAD_TOKENS = 256;

/** Guess when the header is unreadable: scales with context and model size (a
 *  flat figure is far too low for a big model). Always flagged an upper bound. */
const FALLBACK_KV_MIN_BYTES = 2 * GB;
const FALLBACK_KV_MODEL_FRACTION = 0.25;
const FALLBACK_KV_CONTEXT = 32768;

/** llama.cpp stores SSM and convolution state in f32. */
const RECURRENT_ELEMENT_BYTES = 4;

function padUp(n: number, multiple: number): number {
  return Math.ceil(n / multiple) * multiple;
}

export interface KvCacheTypes { k: KvCacheType; v: KvCacheType }
export interface KvEstimate {
  bytes: number;
  /** A ceiling: present as "up to N GB". */
  isUpperBound: boolean;
}

/** KV cache bytes at `contextLength`. Per layer: recurrent layers hold none,
 *  sliding layers keep a window, the trailing shared layers store none, and the
 *  head count is per layer (never the scalar: it can differ 8x between layers). */
export function kvCacheBytes(
  header: GgufHeader | null,
  contextLength: number,
  cache: KvCacheTypes,
  /** Weights size, for the fallback only. */
  modelBytes = 0,
): KvEstimate {
  const fallback = (): KvEstimate => ({
    bytes: Math.max(FALLBACK_KV_MIN_BYTES, modelBytes * FALLBACK_KV_MODEL_FRACTION)
      * (Math.max(1, contextLength) / FALLBACK_KV_CONTEXT),
    isUpperBound: true,
  });
  if (!header || !contextLength || contextLength <= 0) return fallback();

  const layers = header.blockCount;
  const dK = header.keyLength;
  const dV = header.valueLength;
  if (layers === null || layers <= 0 || dK === null || dV === null) return fallback();

  const kBytes = ELEMENT_BYTES[cache.k];
  const vBytes = ELEMENT_BYTES[cache.v];
  // A file without `_swa` keys uses one width everywhere (Gemma 4 halves them).
  const dKswa = header.keyLengthSwa ?? dK;
  const dVswa = header.valueLengthSwa ?? dV;

  let isUpperBound = header.contextBytesIsUpperBound;

  // llama.cpp pads to 256 tokens.
  const fullTokens = padUp(contextLength, CACHE_PAD_TOKENS);
  const window = header.slidingWindow;
  const hasWindow = window !== null && window > 0;
  // Padding is applied inside the min, so sliding never exceeds full.
  const slidingTokens = hasWindow
    ? Math.min(fullTokens, padUp(window * SEQ_SLOTS + UBATCH_TOKENS, CACHE_PAD_TOKENS))
    : fullTokens;
  if (header.slidingLayers && !hasWindow) {
    // Window width unknown: count as full attention, and flag as a ceiling.
    isUpperBound = true;
  }

  // The LAST n layers store no KV (llama.cpp gemma4.cpp). n >= layer count means
  // we misread the file: count every layer and flag it, never a silent zero.
  const shared = header.sharedKvLayers ?? 0;
  let layersWithOwnKv = layers;
  if (shared > 0 && shared < layers) layersWithOwnKv = layers - shared;
  else if (shared >= layers) isUpperBound = true;

  let bytes = 0;
  for (let il = 0; il < layers; il++) {
    if (il >= layersWithOwnKv) continue; // shares an earlier layer's cache
    if (header.recurrentLayers?.[il]) continue; // recurrent: no attention KV
    const heads = header.headCountKvLayers?.[il] ?? header.headCountKv;
    if (heads === null || heads === undefined || !Number.isFinite(heads) || heads <= 0) {
      // A partial sum would under-count; use the ceiling.
      return fallback();
    }
    const slides = header.slidingLayers?.[il] === true && hasWindow;
    const perToken = heads * ((slides ? dKswa : dK) * kBytes + (slides ? dVswa : dV) * vBytes);
    bytes += (slides ? slidingTokens : fullTokens) * perToken;
  }

  const recurrentState = recurrentStateBytes(header);
  // Unreadable SSM shape would under-count by hundreds of MB.
  if (recurrentState === null) return fallback();

  return { bytes: bytes * KV_BLOCK_OVERHEAD + recurrentState, isUpperBound };
}

/** State held by a hybrid model's recurrent layers, per layer per slot (formula
 *  from llama.cpp; hundreds of MB on Qwen 3.x). Independent of context length, so
 *  lowering context cannot shrink it. */
function recurrentStateBytes(header: GgufHeader): number | null {
  const recurrent = header.recurrentLayers?.filter(Boolean).length ?? 0;
  if (recurrent === 0) return 0;
  const dState = header.ssmStateSize;
  const dInner = header.ssmInnerSize;
  const dConv = header.ssmConvKernel;
  const nGroup = Number.isFinite(header.ssmGroupCount) ? header.ssmGroupCount! : 1;
  // Test finiteness, not null: `undefined * 4` is NaN, which fails every threshold.
  if (![dState, dInner, dConv].every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)) return null;
  const perLayer = dState! * dInner! + (dConv! - 1) * (dInner! + 2 * nGroup * dState!);
  return recurrent * SEQ_SLOTS * perLayer * RECURRENT_ELEMENT_BYTES;
}

/** A device from `llama-server --list-devices`, read from the engine's `.complete`
 *  marker JSON: validate everything. `totalMiB: null` = unmeasured, NOT zero
 *  (zero would hard-block every model). */
interface EngineMarkerDevice {
  /** e.g. `Vulkan0`: match by prefix. */
  backend?: string;
  name?: string;
  totalMiB?: number | null;
  freeMiB?: number | null;
  /** Software renderers (llvmpipe) report system RAM as VRAM. */
  isGpu?: boolean;
}

export interface MemoryPool {
  poolBytes: number;
  /** Only then may we say "fits on your GPU". */
  poolIsGpu: boolean;
}

/** Counting these as graphics memory would double-count RAM. */
const SOFTWARE_RASTERISERS = /llvmpipe|swiftshader|softwarerasterizer/i;

/** First GPU the engine reported, else probed VRAM, else total RAM. `devices` is
 *  absent on older installs. */
export function poolFromDevices(
  devices: unknown,
  opts: { totalMemBytes: number; detectedVramBytes?: number | null },
): MemoryPool {
  const list = Array.isArray(devices) ? (devices as EngineMarkerDevice[]) : [];
  for (const d of list) {
    if (!d || typeof d !== 'object') continue;
    // The name checks only catch a marker that did not set the flag.
    if (d.isGpu === false) continue;
    const backend = typeof d.backend === 'string' ? d.backend : '';
    const name = typeof d.name === 'string' ? d.name : '';
    if (/^cpu/i.test(backend)) continue;
    if (SOFTWARE_RASTERISERS.test(name) || SOFTWARE_RASTERISERS.test(backend)) continue;
    // Unmeasured or nonsense: skip to the next device.
    const total = typeof d.totalMiB === 'number' && Number.isFinite(d.totalMiB) ? d.totalMiB : 0;
    if (total <= 0) continue;
    return { poolBytes: total * MIB, poolIsGpu: true };
  }
  const vram = opts.detectedVramBytes ?? null;
  if (vram !== null && vram > 0) return { poolBytes: vram, poolIsGpu: true };
  return { poolBytes: opts.totalMemBytes, poolIsGpu: false };
}

/** Holding memory now? 'sleeping' has freed it; 'loading' counts, since the
 *  memory is being taken and leaving it out under-counts. */
export function isResident(state: EngineModelState): boolean {
  return state === 'loaded' || state === 'loading';
}

/** Seams for the platform readers. */
export interface MemoryProbe {
  platform?: NodeJS.Platform;
  readFileSync?: (path: string, encoding: 'utf8') => string;
  runCommand?: (command: string, args: string[]) => string;
  freemem?: () => number;
}

/** Memory available to a new model now. Linux and macOS count reclaimable pages;
 *  Windows `os.freemem()` under-states, which only over-warns. */
export function availableMemoryBytes(probe: MemoryProbe = {}): number {
  const platform = probe.platform ?? process.platform;
  const freemem = probe.freemem ?? os.freemem;
  try {
    if (platform === 'linux') {
      const text = (probe.readFileSync ?? fs.readFileSync)('/proc/meminfo', 'utf8');
      const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text);
      if (m) return Number(m[1]) * 1024;
    } else if (platform === 'darwin') {
      const text = (probe.runCommand ?? defaultRunCommand)('vm_stat', []);
      const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? 4096);
      const pages = (label: string) => Number(new RegExp(`^Pages ${label}:\\s+(\\d+)\\.`, 'm').exec(text)?.[1] ?? 0);
      // Reclaimable without swapping.
      const total = pages('free') + pages('inactive') + pages('purgeable');
      if (total > 0) return total * pageSize;
    }
  } catch {
    // Reader failed: os.freemem() under-states, which only over-warns.
  }
  return freemem();
}

/** `vm_stat` runs on the main thread, so a wedged one must not freeze windows.
 *  The os.freemem() fallback only makes verdicts more cautious. */
export const VM_STAT_TIMEOUT_MS = 2_000;

function defaultRunCommand(command: string, args: string[]): string {
  return execFileSync(command, args, { encoding: 'utf8', timeout: VM_STAT_TIMEOUT_MS });
}

/** The model's own context setting, else the engine default. `modelsSection` is
 *  unvalidated `engine.models` from config.json. */
export function contextLengthFor(modelId: string, modelsSection: unknown, engineContextSize: number): number {
  const models = modelsSection && typeof modelsSection === 'object' ? (modelsSection as Record<string, unknown>) : null;
  const entry = models?.[modelId];
  const own = entry && typeof entry === 'object' ? (entry as { contextLength?: unknown }).contextLength : undefined;
  if (typeof own === 'number' && Number.isFinite(own) && own > 0) return Math.floor(own);
  return engineContextSize;
}

export interface FitInputs {
  modelBytes: number;
  /** Vision projector; can be GBs, enough to flip a verdict. */
  visionBytes?: number;
  kvBytes: number;
  kvIsUpperBound?: boolean;
  contextLength: number;
  poolBytes: number;
  poolIsGpu: boolean;
  /** True only when the pool is a discrete card's own memory, not system RAM. */
  poolIsDedicatedVram?: boolean;
  /** The pool is the GPU's share of system RAM (Apple Silicon, AMD APU). */
  poolIsShared?: boolean;
  /** Physical RAM: caps the split tier on shared-memory machines. */
  totalMemBytes?: number;
  availableBytes: number;
  /** Weights + KV of `loaded` models (never `sleeping`). */
  loadedBytes: number;
}

const ADVICE = "To use less memory, lower Context length (how much of a chat it remembers) in this model's Settings.";

/**
 * need = model + vision + KV + headroom:
 *   need <= (pool − loaded) × 0.9        → fits
 *   need <= (pool − loaded) + available  → tight (may split GPU + RAM)
 *   need <= what the computer has in all → tight ("close other apps first")
 *   above                                → too-large (hard block)
 * The split tier matters: `-ngl auto` runs a 12 GB model on an 8 GB card.
 */
export function estimateFit(input: FitInputs): FitEstimate {
  const vision = input.visionBytes ?? 0;
  const base = input.modelBytes + vision + WORKING_HEADROOM_BYTES;
  const need = base + input.kvBytes;
  const poolFree = Math.max(0, input.poolBytes - input.loadedBytes);

  // Split ceiling: pool + available, capped at physical RAM when the pool IS system
  // memory (else the same bytes count twice). A discrete card is extra memory.
  const shared = input.poolIsShared === true && !input.poolIsDedicatedVram;
  // Shared memory: the chip's allowance and free RAM are the same bytes, so room is
  // the SMALLER of the two, never the sum, and the only hard ceiling is RAM.
  const room = shared ? Math.min(poolFree, input.availableBytes) : poolFree;
  const reachableNow = input.poolIsDedicatedVram || input.totalMemBytes === undefined
    ? poolFree + input.availableBytes
    : Math.min(poolFree + input.availableBytes, input.totalMemBytes);
  // "Too large" is about the machine, not this minute: what other apps hold comes back when they close, so it
  // is judged on totals. Without a total, only what is reachable now is known.
  const splitCeiling = input.totalMemBytes === undefined
    ? (shared ? Math.max(room, poolFree + input.availableBytes) : reachableNow)
    : shared ? Math.max(room, input.totalMemBytes)
      : input.poolIsDedicatedVram ? input.poolBytes + input.totalMemBytes
        : input.totalMemBytes;

  const tierFor = (n: number): FitEstimate['fit'] => {
    if (n <= room * 0.9) return 'fits';
    if (n <= room) return 'tight';
    if (n <= splitCeiling) return 'tight';
    return 'too-large';
  };

  let fit = tierFor(need);
  // KV is computed, not measured, so it alone never causes the too-large block;
  // lowering context is what the advice line suggests.
  const clamped = fit === 'too-large' && tierFor(base) !== 'too-large';
  if (clamped) fit = 'tight';

  // Inside what the machine has, but not while other apps hold it.
  const shortNow = fit === 'tight' && !clamped && !shared && need > reachableNow;
  // Don't claim "splits" when only the clamp rescued it.
  const splits = fit === 'tight' && need > poolFree && !clamped && !shortNow;
  return {
    fit,
    label: clamped ? 'Will be tight — slow or forgetful' : labelFor(fit, input.poolIsGpu, splits),
    breakdown: {
      modelBytes: input.modelBytes,
      contextBytes: input.kvBytes,
      contextLength: input.contextLength,
      ...(vision > 0 ? { visionBytes: vision } : {}),
      ...(input.kvIsUpperBound ? { contextBytesIsUpperBound: true } : {}),
      ...(fit === 'fits' ? {} : { advice: ADVICE }),
      memory: {
        needBytes: need,
        ...(input.poolIsGpu ? { gpuBytes: input.poolBytes } : {}),
        ...(shared ? { gpuIsShared: true } : {}),
        freeNowBytes: input.availableBytes,
        loadedBytes: input.loadedBytes,
        roomBytes: room,
        ...(input.totalMemBytes !== undefined ? { totalBytes: input.totalMemBytes } : {}),
        why: whyFor({ fit, clamped, splits, shortNow, shared, poolIsGpu: input.poolIsGpu, need, room, poolFree, available: input.availableBytes, ceiling: splitCeiling, contextLength: input.contextLength, needIsUpperBound: input.kvIsUpperBound === true }),
      },
    },
  };
}

/** Explanation for the fit pill, written beside the tiers so they cannot disagree. */
function whyFor(f: {
  fit: FitEstimate['fit']; clamped: boolean; splits: boolean; shortNow: boolean; shared: boolean; poolIsGpu: boolean;
  need: number; room: number; poolFree: number; available: number; ceiling: number; contextLength: number;
  needIsUpperBound: boolean;
}): string {
  const g = (n: number) => `${formatGbNumber(n)} GB`;
  // Hedge the same figure the breakdown row hedges with "up to".
  const needs = `It needs ${f.needIsUpperBound ? 'up to ' : ''}${g(f.need)}`;
  const ctxK = Math.round(f.contextLength / 1024);
  if (f.clamped) return `The model itself fits, but its memory for a ${ctxK}k conversation does not.`;
  if (f.fit === 'too-large') return `${needs}, more than the ${g(f.ceiling)} this computer can give it.`;
  // Without a GPU the room is total minus loaded, so never call it "free".
  if (f.fit === 'fits') {
    return f.poolIsGpu
      ? `${needs} and the graphics chip has ${g(f.room)} to give it, so it runs entirely there.`
      : `${needs} and this computer has ${g(f.room)} of memory for it.`;
  }
  // `splits` is also true on RAM-only machines, which have no chip to name.
  if (f.splits && f.poolIsGpu) {
    return `${needs}, more than the graphics chip's ${g(f.poolFree)}, so the rest runs on the main processor, which is slower.`;
  }
  // Short right now, or shared memory where free memory rather than the chip's share is the limit.
  if (f.shortNow || (f.shared && f.available < f.poolFree)) {
    return `${needs} and only ${g(f.available)} is free right now. Closing other apps frees more.`;
  }
  // Name what holds the room; don't say "close to" when the need is past it.
  const holder = f.poolIsGpu && !f.shared ? 'the graphics chip' : 'this computer';
  return f.need > f.room
    ? `${needs}, more than the ${g(f.room)} ${holder} can give it right now.`
    : `${needs}, close to all of the ${g(f.room)} ${holder} can give it.`;
}

function labelFor(fit: FitEstimate['fit'], poolIsGpu: boolean, splits: boolean): string {
  if (fit === 'too-large') return 'Too large for this machine';
  if (fit === 'fits') return poolIsGpu ? 'Runs fast — fits on your GPU' : 'Should run well on this machine';
  // A split model runs, only slower; say both.
  if (splits && poolIsGpu) return 'Runs slower — too big for your graphics card alone';
  return 'Will be tight — close other apps first';
}

/** Can this machine load the model right now? (estimateFit asks "ever?".) Blocks
 *  only when clearly too large, else a dismissible warning. Pure. */
export interface MemoryVerdict {
  verdict: 'ok' | 'tight' | 'too-large';
  /** The warning row's numbers line, the only field it draws; '' when ok. */
  headline: string;
  /** Not rendered; part of the IPC shape. '' when ok. */
  detail: string;
}

export interface MemoryCheckInputs extends FitInputs {
  /** A dismissal holds only for the context length it was made at. `too-large`
   *  cannot be dismissed. */
  dismissed?: { contextLength: number } | null;
}

export function checkMemoryForLoad(input: MemoryCheckInputs): MemoryVerdict {
  const vision = input.visionBytes ?? 0;
  const need = input.modelBytes + vision + input.kvBytes + WORKING_HEADROOM_BYTES;
  const fit = estimateFit(input);
  const g = (n: number) => formatGbNumber(n); // display is 1000-based like Hugging Face; the math above is GiB
  const ctxK = Math.round(input.contextLength / 1024);
  // The vision file appears only if the model has one.
  const upTo = input.kvIsUpperBound ? 'up to ' : '';
  const headline =
    `${g(input.modelBytes)} GB model`
    + (vision > 0 ? ` + ${g(vision)} GB vision file` : '')
    + ` + ${upTo}${g(input.kvBytes)} GB for ${ctxK}k context`
    + `, with ${g(input.loadedBytes)} GB already loaded.`;

  if (fit.fit === 'too-large') {
    return {
      verdict: 'too-large',
      headline,
      detail:
        `That is more than this computer can give it, even with nothing else running. `
        + `It would fail to load or run extremely slowly. ${ADVICE} `
        + `A smaller model, or a more compressed version of this one (a lower "quant"), also works.`,
    };
  }

  // A model that fits entirely on a separate graphics chip does not wait on free system memory, and setup
  // has already said it runs fast there: warning "may not fit in available memory" would contradict that.
  const onOwnChip = input.poolIsDedicatedVram === true && fit.fit === 'fits';
  // `available` already excludes resident models: don't subtract `loadedBytes`.
  if (!onOwnChip && need > input.availableBytes) {
    if (input.dismissed && input.dismissed.contextLength === input.contextLength) {
      return { verdict: 'ok', headline: '', detail: '' };
    }
    return {
      verdict: 'tight',
      headline,
      detail:
        `That is more than the ${g(input.availableBytes)} GB this computer has free right now. `
        + `YouCoded will unload an older model to make room, and if it still does not fit your `
        + `computer falls back to slower disk-backed memory. You can continue. ${ADVICE}`,
    };
  }

  return { verdict: 'ok', headline: '', detail: '' };
}

/** Null if it fits, else a refusal; 5% margin for the .partial. A resume must not
 *  be charged for bytes already on disk, or users delete the partial. */
export function checkDiskSpace(downloadBytes: number, freeBytes: number, alreadyOnDiskBytes = 0): string | null {
  const needBytes = Math.max(0, downloadBytes - alreadyOnDiskBytes);
  if (freeBytes >= needBytes * 1.05) return null;
  const needGb = formatGbNumber(needBytes);
  const freeGb = formatGbNumber(freeBytes);
  return `Not enough free space: this download needs about ${needGb} GB but only ${freeGb} GB is free.`;
}

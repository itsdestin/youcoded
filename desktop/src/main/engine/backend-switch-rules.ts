// The rules a switch to a GPU build is judged by: what proves the build usable, and what the user is told when
// it is not. A refused switch leaves them where they started; no sentence here guesses at a cause.
import type { EngineDevice } from './engine-acquisition';
import type { EngineBackend, EngineModel } from '../../shared/engine-types';



/** Device-id PREFIXES each GPU build must report (`CUDA0`, `ROCm0`, as `--list-devices` prints them).
 *  Vulkan/cpu/metal are absent on purpose: Vulkan's fall back to the processor is by design, so those
 *  builds are never refused for running on the CPU. */
const REQUIRED_DEVICE_PREFIX: Partial<Record<EngineBackend, string>> = { cuda: 'CUDA', rocm: 'ROCm' };

/** How each build is named to the user; the card and these sentences use the same word. */
export const BACKEND_WORD: Partial<Record<EngineBackend, string>> = { cuda: 'CUDA', rocm: 'ROCm' };

/** Refusal for a GPU build downloaded, found unusable and thrown away.
 *  `detail` is the engine's own words. */
export function keptCurrentEngine(word: string, detail: string): string {
  return `Kept the current engine: the ${word} build found no graphics chip it can use — ${detail}. Nothing was changed.`;
}

/** Null when the install may be kept (always for non-GPU backends), else the refusal. `devicesError` is
 *  read FIRST: a binary that would not start (missing library) and a machine with no matching chip both
 *  leave the device list empty, and must not be reported as each other. */
export function backendDeviceRefusal(
  backend: EngineBackend,
  devices: EngineDevice[] | undefined,
  devicesError: string | undefined,
): string | null {
  const prefix = REQUIRED_DEVICE_PREFIX[backend];
  if (!prefix) return null;
  const word = BACKEND_WORD[backend] ?? backend;
  // The binary could not be asked at all. Quote it verbatim, never paraphrase.
  if (devicesError) {
    return `Kept the current engine: the ${word} build could not be asked which graphics chip it would use — "${devicesError}". Nothing was changed.`;
  }
  // No list AND no error: acquisition writes one or the other, so the marker is unreadable.
  // Say so; it is not a claim about the hardware.
  if (devices === undefined) {
    return `Kept the current engine: the ${word} build could not be asked which graphics chip it would use — it recorded no device list. Nothing was changed.`;
  }
  if (devices.some((d) => typeof d?.backend === 'string' && d.backend.startsWith(prefix))) return null;
  // It answered with no matching device: show the device names it printed.
  const listed = devices
    .map((d) => (typeof d?.name === 'string' ? d.name.trim() : ''))
    .filter(Boolean)
    .join(', ');
  return keptCurrentEngine(word, listed ? `it reported: ${listed}` : 'it reported no devices at all');
}

/** Cap on the 1-token verification load. Generous (a cold read off a slow disk is minutes) but bounded,
 *  or a wedged build leaves the Switch button disabled with nothing else on screen.
 *  Overridable for tests only (`loadProbeTimeoutMs`). */
export const LOAD_PROBE_TIMEOUT_MS = 10 * 60_000;
/** A duration in readable units: the cap is minutes in production, milliseconds under test. */
export function describeDuration(ms: number): string {
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} minutes`;
  if (ms >= 1_000) return `${Math.round(ms / 1_000)} seconds`;
  return `${ms} ms`;
}

/** A failed verification load. An engine that ANSWERS with an error describes the model or the build;
 *  one that cannot be reached describes itself. */
export interface LoadProbeFailure {
  kind: 'answered' | 'unreachable';
  message: string;
}

/** "Not enough memory" wording from llama.cpp, HIP and CUDA. Checked FIRST because `CUDA error: <msg>`
 *  is printed for every checked failure, out of memory included; a model that does not fit must not get
 *  a good build deleted. */
const ALLOCATION_WORDING = ['out of memory', 'failed to allocate', 'cannot allocate', 'insufficient memory'];

/** The BUILD cannot run on this chip (not: the model file is bad). The prefix regex covers every vendor:
 *  the HIP build says `ROCm`/`hip`, not `CUDA`. Anything else (corrupt GGUF, unreadable architecture, too
 *  big) is a MODEL problem and must not discard a working engine. */
const DEVICE_CLASS_LOAD_ERRORS = ['no kernel image', 'invalid device function', 'hiperror'];
const DEVICE_CLASS_ERROR_PREFIX = /(cuda|rocm|hip) error: /i;

export function isDeviceClassLoadError(text: string): boolean {
  const lower = text.toLowerCase();
  // Memory is not a verdict on the hardware, whichever vendor prefix it wears.
  if (ALLOCATION_WORDING.some((needle) => lower.includes(needle))) return false;
  if (DEVICE_CLASS_LOAD_ERRORS.some((needle) => lower.includes(needle))) return true;
  return DEVICE_CLASS_ERROR_PREFIX.test(text);
}

/** The cheapest complete model to prove a switch with: a 1-token load reads the whole file, so the
 *  smallest waits least. Null when there is none. */
export function smallestCompleteModel(models: EngineModel[]): EngineModel | null {
  let best: EngineModel | null = null;
  for (const m of models) {
    if (typeof m.sizeBytes !== 'number') continue;
    if (best === null || m.sizeBytes < (best.sizeBytes as number)) best = m;
  }
  return best;
}

/** The router's own message out of a failed completion (`{"error":{"message":"…"}}`), else the body's
 *  first line, else the HTTP status. Never invents a cause. */
export function routerErrorText(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown }; message?: unknown };
    const msg = typeof parsed?.error?.message === 'string' ? parsed.error.message
      : typeof parsed?.message === 'string' ? parsed.message
      : null;
    if (msg && msg.trim()) return msg.trim();
  } catch { /* benign: not JSON, so fall through to the raw body */ }
  const raw = body.trim();
  // A whole HTML error page is unreadable; one line is still the server's own words.
  if (raw) return raw.split(/\r?\n/)[0].slice(0, 300);
  return `the engine answered HTTP ${status} with no message`;
}

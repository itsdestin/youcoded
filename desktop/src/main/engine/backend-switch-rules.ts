// The rules a switch to a GPU build is judged by: what proves the build usable, and what the person is told when it is not.
import type { EngineDevice } from './engine-acquisition';
import type { EngineBackend, EngineModel } from '../../shared/engine-types';

// ---------------------------------------------------------------------------
// Switching to a GPU build: what has to be TRUE before the switch is kept
// (design §A4). The whole point of this block is that a user who presses
// "Switch to ROCm" and lands on a build their machine cannot run must end up
// exactly where they started, told the truth about why. Every sentence below
// either quotes the engine's own words or states something we measured — never
// a guessed cause.
// ---------------------------------------------------------------------------

/** The device id each GPU build must actually report before we keep it. These
 *  are PREFIXES of the engine's own printed device id (`CUDA0`, `ROCm0`), not
 *  our EngineBackend names — engine-acquisition records `device.backend`
 *  verbatim from `llama-server --list-devices`.
 *
 *  Absent for vulkan / cpu / metal on purpose: the Vulkan install's fall back
 *  to the processor is by design (install() relies on it), so those builds are
 *  never refused for running on the CPU. */
const REQUIRED_DEVICE_PREFIX: Partial<Record<EngineBackend, string>> = { cuda: 'CUDA', rocm: 'ROCm' };

/** How each build is named to the user. The card and these sentences must say
 *  the same word for the same thing. */
export const BACKEND_WORD: Partial<Record<EngineBackend, string>> = { cuda: 'CUDA', rocm: 'ROCm' };

/** The refusal a user reads when a GPU build is downloaded, found unusable and
 *  thrown away again. `detail` is the engine's own words — quoted where the
 *  engine produced a sentence, plain where it produced a list. */
export function keptCurrentEngine(word: string, detail: string): string {
  return `Kept the current engine: the ${word} build found no graphics chip it can use — ${detail}. Nothing was changed.`;
}

/** Does the freshly installed build actually see a chip it can use?
 *
 *  Reads `devicesError` FIRST, and that ordering is the point (T2 handoff): a
 *  binary that would not START (a missing `libamdhip64.so.7`, a linker error)
 *  and a machine that genuinely has no matching graphics chip both leave the
 *  marker's device list empty, and they are completely different answers for
 *  the user. Flattening them into one sentence would tell someone whose ROCm
 *  libraries are simply missing that their graphics card is unsupported.
 *
 *  Returns null when the install may be kept — including for every non-GPU
 *  backend, which has nothing to prove here. */
export function backendDeviceRefusal(
  backend: EngineBackend,
  devices: EngineDevice[] | undefined,
  devicesError: string | undefined,
): string | null {
  const prefix = REQUIRED_DEVICE_PREFIX[backend];
  if (!prefix) return null;
  const word = BACKEND_WORD[backend] ?? backend;
  // The binary could not be asked at all. Quote it verbatim; the reason is in
  // its own text (a missing library, a timeout) and we do not paraphrase it.
  if (devicesError) {
    return `Kept the current engine: the ${word} build could not be asked which graphics chip it would use — "${devicesError}". Nothing was changed.`;
  }
  // No list AND no error: acquisition writes one or the other on every path, so
  // this is a marker we cannot read rather than a machine with no chip. Say the
  // absence, do not turn it into a claim about the hardware.
  if (devices === undefined) {
    return `Kept the current engine: the ${word} build could not be asked which graphics chip it would use — it recorded no device list. Nothing was changed.`;
  }
  if (devices.some((d) => typeof d?.backend === 'string' && d.backend.startsWith(prefix))) return null;
  // It answered, and what it answered has no matching device in it. The engine's
  // own words here are the device names it printed, so those are what we show.
  const listed = devices
    .map((d) => (typeof d?.name === 'string' ? d.name.trim() : ''))
    .filter(Boolean)
    .join(', ');
  return keptCurrentEngine(word, listed ? `it reported: ${listed}` : 'it reported no devices at all');
}

/** How long a 1-token load of the SMALLEST model on disk may take before we
 *  stop waiting. Generous — a cold read off a slow disk is minutes — but
 *  bounded, because without it a wedged build leaves the Switch button
 *  disabled with the download bar already gone and nothing else on screen.
 *  Overridable for tests only (`loadProbeTimeoutMs`); production never sets it. */
export const LOAD_PROBE_TIMEOUT_MS = 10 * 60_000;
/** A duration in the units a reader would use for it. The verification load's
 *  cap is ten minutes in production and milliseconds under test, and neither
 *  reads correctly in the other's units. */
export function describeDuration(ms: number): string {
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} minutes`;
  if (ms >= 1_000) return `${Math.round(ms / 1_000)} seconds`;
  return `${ms} ms`;
}

/** What a failed verification load tells us. The distinction is the whole
 *  point: an engine that ANSWERS with an error is describing the model or the
 *  build, while an engine that cannot be reached at all is describing itself. */
export interface LoadProbeFailure {
  kind: 'answered' | 'unreachable';
  message: string;
}

/** Wording that means "not enough memory", in the shapes llama.cpp, HIP and
 *  CUDA all use. Checked BEFORE anything else, because `ggml_cuda_error()`
 *  prints `CUDA error: <msg>` for EVERY checked failure it handles — out of
 *  memory included. Without this, a user whose model simply does not fit would
 *  have a perfectly good CUDA build deleted and be told it "found no graphics
 *  chip it can use", which is a cause we never established. */
const ALLOCATION_WORDING = ['out of memory', 'failed to allocate', 'cannot allocate', 'insufficient memory'];

/** The load failed because the BUILD cannot run on this chip, rather than
 *  because the model file is bad (design §A4).
 *
 *  Two shapes. The needles are the messages a wrong-architecture GPU build
 *  produces when it has no compiled kernel for the installed chip. The prefix
 *  regex catches the whole family in one go: ggml stamps every checked GPU
 *  failure with its backend's name, and THAT NAME IS NOT ALWAYS "CUDA" — the
 *  in-repo proof is T2's own device ids, where the HIP build reports `ROCm0`
 *  and not `CUDA0`; both come from the same upstream rename. Listing only
 *  CUDA's spelling would let `ROCm error: hipErrorNoDevice` through as a model
 *  problem, keep the switch, and blame the user's file — on exactly the
 *  backend this machine uses.
 *
 *  Anything else — a corrupt GGUF, an architecture the engine cannot read, a
 *  model too big for the memory — is a MODEL problem, and discarding a working
 *  engine over one broken file is the wrong trade. Matched case-insensitively
 *  because these strings reach us through several layers of error wrapping. */
const DEVICE_CLASS_LOAD_ERRORS = ['no kernel image', 'invalid device function', 'hiperror'];
const DEVICE_CLASS_ERROR_PREFIX = /(cuda|rocm|hip) error: /i;

export function isDeviceClassLoadError(text: string): boolean {
  const lower = text.toLowerCase();
  // Memory is not a verdict on the hardware, whichever vendor prefix it wears.
  if (ALLOCATION_WORDING.some((needle) => lower.includes(needle))) return false;
  if (DEVICE_CLASS_LOAD_ERRORS.some((needle) => lower.includes(needle))) return true;
  return DEVICE_CLASS_ERROR_PREFIX.test(text);
}

/** The cheapest complete model to prove the switch with — a 1-token load has to
 *  read the whole file into the graphics chip, so the smallest one costs the
 *  user the least waiting. Null when the cache holds nothing complete. */
export function smallestCompleteModel(models: EngineModel[]): EngineModel | null {
  let best: EngineModel | null = null;
  for (const m of models) {
    if (typeof m.sizeBytes !== 'number') continue;
    if (best === null || m.sizeBytes < (best.sizeBytes as number)) best = m;
  }
  return best;
}

/** The router's own message out of a failed completion. llama-server answers a
 *  load failure with `{"error":{"message":"…"}}`; a proxy or a crash can answer
 *  with anything at all, so the raw body is the last resort and the HTTP status
 *  is the one after that. Never invents a cause — if the server said nothing we
 *  say only what we know, which is the status code. */
export function routerErrorText(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown }; message?: unknown };
    const msg = typeof parsed?.error?.message === 'string' ? parsed.error.message
      : typeof parsed?.message === 'string' ? parsed.message
      : null;
    if (msg && msg.trim()) return msg.trim();
  } catch { /* benign: not JSON, so fall through to the raw body */ }
  const raw = body.trim();
  // A whole HTML error page in a FieldError is unreadable; one line of it is
  // still the server's own words.
  if (raw) return raw.split(/\r?\n/)[0].slice(0, 300);
  return `the engine answered HTTP ${status} with no message`;
}

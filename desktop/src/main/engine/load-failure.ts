// The ONE place that decides what a failed local-model load MEANS and whether retrying can help. The router's
// HTTP 500 "failed to load" carries no reason; it is in the engine's output (`engineLoadReason`). Rules match
// the engine's real sentences (tests/load-failure.test.ts). Unrecognised is 'unknown': shown verbatim, never
// retried automatically, never given an invented cause.

type LoadFailureKind =
  /** The file or engine can never do this as it is: unreadable, wrong, damaged, missing, unsupported. Never retried. */
  | 'permanent'
  /** The engine was not ready or could not be reached. A bounded retry with backoff can help. */
  | 'temporary'
  /** The machine ran out of memory. Not retried blindly: the same request fails the same way. */
  | 'memory'
  /** Not recognised. Not retried automatically; the person may press Try again. */
  | 'unknown';

export interface LoadFailure {
  kind: LoadFailureKind;
  /** Stable code the chat card words (renderer error-card-copy.ts) and tests pin. */
  code: string;
  /** One plain sentence that states only what the engine's words establish. */
  plain: string;
  /** The engine's own sentence, prefix removed - shown as the card's detail and in model settings. */
  engineWords: string;
}

interface Rule { re: RegExp; kind: LoadFailureKind; code: string; plain: string }

// Order matters: the first rule that matches wins, so the specific ones come before the broad ones.
const RULES: readonly Rule[] = [
  // The engine named the thing it does not know. These are the engine's own sentences.
  { re: /unknown pre-tokenizer type/i, kind: 'permanent', code: 'newer-engine',
    plain: 'This model needs a newer version of the local engine than YouCoded has.' },
  { re: /unknown model architecture|unsupported model architecture|unknown architecture/i, kind: 'permanent', code: 'newer-engine',
    plain: 'This model needs a newer version of the local engine than YouCoded has.' },
  // Missing / unplugged. (engine-manager overrides this with the drive's name when it knows the drive is away.)
  // Only the model's own file: an add-on file that is missing is shown in the engine's words.
  { re: /failed to open GGUF file/i, kind: 'permanent', code: 'file-missing',
    plain: "The model file couldn't be opened." },
  // Not a model file at all.
  { re: /invalid magic characters|failed to read magic|not a (?:valid )?GGUF|bad magic/i, kind: 'permanent', code: 'not-gguf',
    plain: "This file isn't a valid model file." },
  // A model file that stops early or is damaged.
  { re: /not within the file bounds|corrupted or incomplete|failed to read key-value pairs|failed to read tensor|file is truncated|data is not within/i,
    kind: 'permanent', code: 'damaged', plain: 'This model file looks damaged or incomplete.' },
  // Something else the engine says it does not support.
  { re: /unsupported|not supported|missing tensor|wrong number of tensors|invalid (?:value|type) for key/i, kind: 'permanent', code: 'unsupported',
    plain: "The local engine can't load this model." },
  // Out of memory (llama.cpp / ggml / Vulkan / CUDA wording).
  { re: /out of (?:device |host |video )?memory|OutOfDeviceMemory|OutOfHostMemory|failed to allocate|unable to allocate|memory allocation of size|cudaMalloc failed|insufficient memory|cannot allocate memory/i,
    kind: 'memory', code: 'out-of-memory', plain: "There isn't enough memory to load this model." },
  // The engine was not ready, or could not be reached. A passing condition.
  { re: /ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|fetch failed|ETIMEDOUT|timed out|timeout|Loading model|server is busy|no slot available|still starting|temporarily unavailable|service unavailable/i,
    kind: 'temporary', code: 'engine-busy', plain: "The local engine wasn't ready." },
];

/** Strip llama.cpp's log decoration off one line: `[45273] 0.00.406.873 E llama_model_load: error loading model: X`
 *  becomes `X`. Only the wrapper goes; the sentence is the engine's own, kept verbatim. */
function bare(line: string): string {
  return line
    .replace(/^\s*(?:\[\d+\]\s+)?[\d.]+\s+[A-Z]\s+/, '')       // pid + timestamp + level
    .replace(/^\s*\[\d+\]\s+/, '')                               // an argument error has the pid only
    .replace(/^(?:srv|cmn)\s+/, '')                              // the engine's source tag
    .replace(/^[A-Za-z_][\w.]*:\s+/, '')                          // the function name
    .replace(/^error loading model:\s+(?=\S)/i, '')              // the wrapper that repeats itself
    .trim();
}

// Lines that only say "it failed" without saying why: skipped when looking for the reason.
const GENERIC = [
  /llama_model_load_from_file_impl:\s*failed to load model/i,
  /common_fit_params:/i,
  /common_init_:\s*failed to load model/i,
  /load_model:\s*failed to load model/i,
  /llama_server:\s*exiting due to model loading error/i,
  /llama_model_loader:\s*failed to load model from/i,
  /operator\(\)/i,
];

/** Why `modelId` failed to load, or ''. The reason is the first non-generic error line before the
 *  router's "instance name=<id> exited" (the most specific one). */
export function engineLoadReason(output: string, modelId: string): string {
  const lines = output.split(/\r?\n/);
  let end = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes(`instance name=${modelId} exited`)) { end = i; break; }
  }
  if (end < 0) return '';
  // Walk back to this load's start (the previous model's exit, or the "loading model" line), at most 80 lines.
  let start = Math.max(0, end - 80);
  for (let i = end - 1; i >= start; i--) {
    if (/instance name=\S+ exited/.test(lines[i]) || /load_model: loading model/.test(lines[i])) { start = i + 1; break; }
  }
  for (let i = start; i < end; i++) {
    const l = lines[i];
    // Errors only. An option the engine cannot read is printed bare, with no log level.
    if (!/\sE\s/.test(l) && !/^\s*(?:\[\d+\]\s+)?error(?: while handling argument|:)/.test(l)) continue;
    if (GENERIC.some((g) => g.test(l))) continue;
    const words = bare(l);
    if (words) return words;
  }
  return '';
}

/** Decide what a load failure is. `routerMessage` is the router's own sentence (or the failed request's error text);
 *  `engineReason` is `engineLoadReason`'s answer ('' when none). `status` is the HTTP status, null when the request
 *  could not be made at all. */
export function classifyLoadFailure(input: { status: number | null; routerMessage: string; engineReason: string }): LoadFailure {
  const { status, routerMessage, engineReason } = input;
  const words = engineReason || routerMessage;
  const haystack = `${engineReason}\n${routerMessage}`;
  // A request that never reached the engine, or a busy/unavailable answer, is a passing condition.
  if (status === null || status === 503 || status === 504 || status === 408 || status === 429) {
    const hit = RULES.find((r) => r.re.test(haystack) && r.kind !== 'temporary');
    if (hit) return { kind: hit.kind, code: hit.code, plain: hit.plain, engineWords: words };
    return { kind: 'temporary', code: 'engine-busy', plain: "The local engine wasn't ready.", engineWords: words };
  }
  for (const r of RULES) {
    if (r.re.test(haystack)) return { kind: r.kind, code: r.code, plain: r.plain, engineWords: words };
  }
  // Nothing recognised: the engine's words (or the router's) ARE the message. No cause is invented.
  return { kind: 'unknown', code: 'unknown-load-failure', plain: words || 'The model could not be loaded.', engineWords: words };
}

/** A missing drive is a known fact, not inferred from the engine's words. */
export function driveAwayFailure(drive: string, engineWords: string): LoadFailure {
  return { kind: 'permanent', code: 'drive-away', plain: `${drive} isn't connected. Plug it in to load this model.`, engineWords };
}

/** The failure as an error the chat card reads the way it reads the engine's own verdict (classifyFailure). */
export function loadFailureError(f: LoadFailure): Error {
  return Object.assign(new Error(f.plain), {
    data: { error: { type: 'model_load_failed', metadata: { loadFailure: { kind: f.kind, code: f.code, plain: f.plain, words: f.engineWords } } } },
  });
}

/** How the failure is stored as a model's `lastLoadError` and shown in model settings: the plain sentence, then the
 *  engine's own words in brackets when they say more than the plain sentence does. */
export function loadFailureText(f: LoadFailure): string {
  if (!f.engineWords || f.plain === f.engineWords) return f.plain;
  return `${f.plain} (${f.engineWords})`;
}

/** Is a router answer a LOAD failure (as opposed to some other server error)? The router's own wording for it. */
export function isRouterLoadFailure(routerMessage: string): boolean {
  return /failed to load/i.test(routerMessage);
}

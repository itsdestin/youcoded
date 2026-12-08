// The ONE place that decides what a failed local-model load MEANS and whether trying again can help
// (card #333, round 3).
//
// WHY this exists: when the engine could not read a model (Qwen4's "unknown pre-tokenizer type"), the router
// answered every request with HTTP 500 "model name=X failed to load" - and three layers each retried it as if it
// were a passing server hiccup (the AI SDK's own retries, then the harness's step ladder, each retry restarting
// the loading bar). A file the engine cannot read does not become readable by asking again.
//
// The router's 500 carries no reason; the reason is in the engine's own output (one line, written just before the
// router answers). So there are two inputs: that line (`engineLoadReason`) and the router's message. Rules match
// the engine's real sentences, captured from the pinned build (b10665) - see tests/load-failure.test.ts, which
// carries them verbatim. Anything unrecognised is 'unknown': shown in the engine's own words, never retried
// automatically, and never given an invented cause (docs/error-message-standards.md).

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
  { re: /No such file or directory|failed to open GGUF file|file not found|cannot open/i, kind: 'permanent', code: 'file-missing',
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

/** The engine's own sentence about why `modelId` failed to load, from its recent output, or '' when it said none.
 *  The reason is an error line written just before the router's "instance name=<id> exited" line; the first
 *  line there that is not a generic "failed to load" wrapper is the reason (it is the most specific: the
 *  gguf / vocabulary / tensor / allocation step that actually failed). */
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
    if (!/\sE\s/.test(l)) continue;                                // errors only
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

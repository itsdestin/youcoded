// The router's settings file, `~/.youcoded/engine/models.ini` (`--models-preset`): `[*]` is
// inherited by every model; each model may override keys in its own section.
//
// THE MOST DANGEROUS FILE THE APP WRITES: one unknown key or unparsable line makes llama-server
// exit at the next spawn, losing EVERY local model.
// A section naming no file on disk becomes a ghost model, so only scanned ids get one.
// A value is cut SILENTLY at `#` or `;`, so those are refused at save time.
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { ARG_ALIASES } from './engine-pin';
import type { ModelSettings, ReplySettings } from '../../shared/model-manager-types';
import type { EngineChunk } from '../../shared/engine-types';

/** `<NativeHome.root>/engine/models.ini` — the file `--models-preset` points at. */
export function presetFilePath(homeRoot: string): string {
  return path.join(homeRoot, 'engine', 'models.ini');
}

/** The section every model inherits from (llama.cpp's `COMMON_PRESET_DEFAULT_NAME`). */
const GLOBAL_SECTION = '*';

// llama.cpp's exact key grammar: a key outside it fails the whole file.
const INI_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

// Long form only: a single dash is how a negative VALUE is written (`--n-predict -1`).
const FLAG_TOKEN_RE = /^--[A-Za-z_][A-Za-z0-9_.-]*$/;

/** Why an option is refused. Each kind's sentence must be true of EVERY key under it. */
type ReservedReason =
  | 'controls'    // a settings control writes it
  | 'managed'     // ours, with no control to point the user at
  | 'engine-wide' // ours, and set for EVERY model at once — a per-model value is ignored
  | 'network' | 'remote' | 'writes' | 'runs' | 'exposes' | 'connection';

const RESERVED: ReadonlyMap<string, ReservedReason> = new Map<string, ReservedReason>([
  // --- Managed by the app ----------------------------------------------------
  // Every 'controls' key has a control to send the user to.
  ['ctx-size', 'controls'], ['n-gpu-layers', 'controls'], ['sleep-idle-seconds', 'controls'],
  ['spec-draft-n-max', 'controls'], ['cpu-moe', 'controls'], ['temperature', 'controls'], ['top-k', 'controls'],
  ['top-p', 'controls'], ['min-p', 'controls'], ['repeat-penalty', 'controls'],
  ['host', 'managed'], ['port', 'managed'], ['model', 'managed'],
  ['models-dir', 'managed'], ['models-preset', 'managed'], ['models-max', 'managed'],
  ['mmproj', 'managed'], ['alias', 'managed'],

  // --- Set once, for every model, on the engine's command line ---------------
  // The router's command line is merged over every preset, so a per-model value here
  // would be accepted and silently overridden.
  ['cache-type-k', 'engine-wide'], ['cache-type-v', 'engine-wide'],

  // --- Fetches over the network --------------------------------------------
  // llama.cpp does not strip these from presets; each could start a multi-gigabyte
  // download the app never showed.
  ['hf-repo', 'network'], ['hf-file', 'network'], ['hf-token', 'network'],
  ['hf-repo-draft', 'network'], ['model-url', 'network'], ['docker-repo', 'network'],
  ['mmproj-url', 'network'],
  // One-word model presets: each replaces the picked model and may download weights.
  ['embd-gemma-default', 'network'], ['fim-qwen-1.5b-default', 'network'],
  ['fim-qwen-3b-default', 'network'], ['fim-qwen-7b-default', 'network'],
  ['fim-qwen-7b-spec', 'network'], ['fim-qwen-14b-spec', 'network'],
  ['fim-qwen-30b-default', 'network'], ['gpt-oss-20b-default', 'network'],
  ['gpt-oss-120b-default', 'network'], ['vision-gemma-4b-default', 'network'],
  ['vision-gemma-12b-default', 'network'],

  // --- Sends this model's work to another computer ---------------------------
  // `--rpc` moves the model's work, prompts included, to another computer.
  ['rpc', 'remote'],

  // --- Writes outside the model folder --------------------------------------
  // Files the app does not manage or clean up (`log-prompts-dir` records what is typed).
  ['log-file', 'writes'], ['log-prompts-dir', 'writes'], ['slot-save-path', 'writes'],
  ['lookup-cache-dynamic', 'writes'], ['cache-disk', 'writes'],

  // --- Starts other programs -------------------------------------------------
  // These give the engine tools, shells or binaries to run.
  ['tools', 'runs'], ['tools-runtime', 'runs'], ['agent', 'runs'],
  ['mcp-servers-config', 'runs'], ['mcp-servers-json', 'runs'],
  ['video-ffmpeg-dir', 'runs'],

  // --- Opens a way in for something that is not YouCoded ---------------------
  // These serve or forward files and requests.
  ['media-path', 'exposes'], ['path', 'exposes'], ['ui-mcp-proxy', 'exposes'], ['service-sock', 'exposes'],

  // --- Breaks the app's own connection to the model --------------------------
  // Both reach the model process: it would answer 401 (`api-key-file`) or 404 (`api-prefix`).
  ['api-key-file', 'connection'], ['api-prefix', 'connection'],
]);

export const RESERVED_KEYS: ReadonlySet<string> = new Set(RESERVED.keys());

/** Reserved only because a control exists now: a config saved earlier may still hold them in extra options. */
const SAVED_BEFORE_CONTROLS: ReadonlySet<string> = new Set([
  'spec-draft-n-max', 'cpu-moe', 'temperature', 'top-k', 'top-p', 'min-p', 'repeat-penalty',
]);

const RESERVED_SENTENCE: Record<ReservedReason, string> = {
  controls: 'is set from the controls above. Change it there instead.',
  managed: 'is set by YouCoded and cannot be changed here.',
  'engine-wide': 'is set by YouCoded for every model at once, so setting it for one model here would have no effect.',
  network: 'is not allowed here: it would make the engine fetch files from the internet on its own.',
  remote: "is not allowed here: it would send this model's work — your prompts and the model itself — to another computer over the network.",
  writes: 'is not allowed here: it would make the engine write files outside your models folder.',
  runs: 'is not allowed here: it would let the engine start other programs on this computer.',
  exposes: 'is not allowed here: it would open a way for something other than YouCoded to read or reach files through the engine.',
  connection: 'is not allowed here: it would change how YouCoded connects to this model.',
};

/** For a `no-` spelling: the reason sentences would describe the opposite of what was typed. */
const NEGATED_SENTENCE = 'is decided by YouCoded, so neither spelling can be set here.';

/** Canonical long name for any spelling. Do not copy the alias table into a plain object
 *  (see engine-pin.ts). */
export function normaliseArgKey(rawKey: string): string {
  const key = rawKey.replace(/^-+/, '');
  const canonical = ARG_ALIASES[key];
  return typeof canonical === 'string' ? canonical : key;
}

/** Why this canonical key is refused, or null. `no-` spellings keep their own names, so they are
 *  stripped here or each reserved option's negative would pass. */
export function reservedReason(canonicalKey: string): ReservedReason | null {
  return reservedMatch(canonicalKey)?.reason ?? null;
}

/** `viaNegation`: the user typed the OFF spelling, so the message differs. */
export function reservedMatch(
  canonicalKey: string
): { reason: ReservedReason; viaNegation: boolean } | null {
  const direct = RESERVED.get(canonicalKey);
  if (direct) return { reason: direct, viaNegation: false };
  const stripped = RESERVED.get(canonicalKey.replace(/^no-/, ''));
  return stripped ? { reason: stripped, viaNegation: true } : null;
}

export function isReservedKey(canonicalKey: string): boolean {
  return reservedReason(canonicalKey) !== null;
}

/** Does `[id]` read back as the SAME id? Ids are filenames. `]` or a newline breaks the file;
 *  leading whitespace is eaten (ghost row); `*` would reset the global section. */
export function isWritableSectionName(id: string): boolean {
  if (!id || id === GLOBAL_SECTION) return false;
  if (/[\]\r\n]/.test(id)) return false;
  if (/^[ \t]/.test(id)) return false;
  return true;
}

/** `key` is canonical and already reserved-checked. */
export interface PresetEntry {
  key: string;
  value: string;
}

export type ExtraFlagsResult =
  | { ok: true; entries: PresetEntry[] }
  | { ok: false; message: string };

/** `--key value` → `key = value`, bare `--key` → `key = 1`; reserved or unwritable keys refused.
 *  Splitting on whitespace also keeps newlines out of values. */
export function parseExtraFlags(raw: string, opts: { alreadySaved?: boolean; saved?: string } = {}): ExtraFlagsResult {
  const tokens = (raw ?? '').split(/\s+/).filter((t) => t.length > 0);
  // A Map: keys are typed text, and may be `__proto__` or `constructor`.
  const entries = new Map<string, string>();
  let pendingKey: string | null = null;
  let pendingToken = '';

  const flush = () => {
    if (pendingKey !== null) entries.set(pendingKey, '1'); // bare flag = on
    pendingKey = null;
  };

  // What is already in the box may stay there; only adding or changing it is refused.
  const parsedSaved = opts.saved ? parseExtraFlags(opts.saved, { alreadySaved: true }) : null;
  const kept = new Map(parsedSaved?.ok ? parsedSaved.entries.map((e) => [e.key, e.value]) : []);

  for (const [index, token] of tokens.entries()) {
    if (token.startsWith('--')) {
      flush();
      if (!FLAG_TOKEN_RE.test(token)) {
        return { ok: false, message: `"${token}" is not an option name. Write each one as --name or --name value.` };
      }
      const canonical = normaliseArgKey(token);
      // Unreachable today, kept so a future alias-table change cannot write an unparsable key.
      if (!INI_KEY_RE.test(canonical)) {
        return { ok: false, message: `"${token}" cannot be saved — the engine's settings file has no way to write it.` };
      }
      let match = reservedMatch(canonical);
      // Rendering what was saved before the control existed: one refusal would drop EVERY extra option.
      const value = tokens[index + 1]?.startsWith('--') === false ? tokens[index + 1] : '1';
      if (match && SAVED_BEFORE_CONTROLS.has(canonical.replace(/^no-/, ''))
        && (opts.alreadySaved || kept.get(canonical) === value)) match = null;
      if (match) {
        // For an alias, also name the canonical option, which the user can look up.
        const via = canonical === token.slice(2) ? '' : ` (another name for --${canonical})`;
        const sentence = match.viaNegation ? NEGATED_SENTENCE : RESERVED_SENTENCE[match.reason];
        return { ok: false, message: `${token}${via} ${sentence}` };
      }
      pendingKey = canonical;
      pendingToken = token;
      continue;
    }
    if (pendingKey === null) {
      return { ok: false, message: `"${token}" does not follow an option. Write each one as --name or --name value.` };
    }
    // llama.cpp silently cuts a value at `#` or `;`; save time is the only chance to say so.
    if (/[#;]/.test(token)) {
      return {
        ok: false,
        message: `The value for ${pendingToken} cannot contain # or ; — the engine reads everything after those as a comment.`,
      };
    }
    // Control characters would reach the model process's command line as-is.
    // eslint-disable-next-line no-control-regex -- matching control characters is the point
    if (/[\u0000-\u001f\u007f]/.test(token)) {
      return { ok: false, message: `The value for ${pendingToken} cannot contain control characters.` };
    }
    entries.set(pendingKey, token);
    pendingKey = null;
  }
  flush();

  return { ok: true, entries: [...entries].map(([key, value]) => ({ key, value })) };
}

/** What a section depends on besides the user's own settings. */
export interface SectionContext {
  /** The file has next-token heads and guessing ahead is on. */
  mtp?: boolean;
  /** The maker's published reply values the model file does not carry itself. */
  maker?: Partial<ReplySettings>;
}

const REPLY_KEYS: readonly (readonly [keyof ReplySettings, string, string])[] = [
  ['temperature', 'temp', 'temperature'], ['topK', 'top-k', 'top-k'], ['topP', 'top-p', 'top-p'],
  ['minP', 'min-p', 'min-p'], ['repeatPenalty', 'repeat-penalty', 'repeat-penalty'],
];

/** One model's section lines; `[]` for all defaults. A malformed number is dropped: the engine
 *  would throw at load time. */
export function modelSectionEntries(
  settings: Partial<ModelSettings> | null | undefined, ctx: SectionContext = {},
): PresetEntry[] {
  const out: PresetEntry[] = [];
  const s: Partial<ModelSettings> = settings && typeof settings === 'object' ? settings : {};

  const context = intOrNull(s.contextLength);
  if (context !== null && context > 0) out.push({ key: 'ctx-size', value: String(context) });

  // 'auto' is llama-server's default, so it writes nothing. The UI's 999 ("all") is clamped.
  if (s.gpuLayers !== undefined && s.gpuLayers !== 'auto') {
    const layers = intOrNull(s.gpuLayers);
    if (layers !== null && layers >= 0) out.push({ key: 'n-gpu-layers', value: String(layers) });
  }

  // -1 = never auto-sleep; otherwise inherit [*].
  if (s.keepLoaded === true) out.push({ key: 'sleep-idle-seconds', value: '-1' });
  if (s.expertsOnCpu === true) out.push({ key: 'cpu-moe', value: '1' });
  for (const [field, key] of REPLY_KEYS) {
    const v = s[field];
    if (typeof v === 'number' && Number.isFinite(v)) out.push({ key, value: String(v) });
  }

  const extra = parseExtraFlags(typeof s.extraFlags === 'string' ? s.extraFlags : '', { alreadySaved: true });
  // Bad flags here mean a hand-edited or older config: drop them, never write them.
  const own = extra.ok ? extra.entries : [];
  // Keys from the controls win, under any spelling.
  const claimed = new Set(out.map((e) => normaliseArgKey(e.key)));
  for (const entry of own) if (!claimed.has(entry.key)) { out.push(entry); claimed.add(entry.key); }

  for (const [field, key, canonical] of REPLY_KEYS) {
    const v = ctx.maker?.[field];
    if (typeof v === 'number' && !claimed.has(canonical)) out.push({ key, value: String(v) });
  }

  // Never spec lines for a model without the heads: it refuses to load.
  if (ctx.mtp) {
    const draft = intOrNull(s.draftAhead);
    const ahead = draft !== null && draft > 0 ? String(draft) : null;
    // A user's own `spec-*` option wins over ours; their draft length still applies to MTP.
    if (!own.some((e) => e.key.startsWith('spec-'))) {
      for (const e of MTP_ENTRIES) out.push(e.key === 'spec-draft-n-max' && ahead ? { key: e.key, value: ahead } : e);
    } else if (ahead && !claimed.has('spec-draft-n-max') && own.every((e) => e.key !== 'spec-type' || e.value === 'draft-mtp')) {
      out.push({ key: 'spec-draft-n-max', value: ahead });
    }
  }

  return out;
}

/** The `[*]` lines every model inherits. */
export function globalSectionEntries(input: {
  contextSize: number; sleepIdleSeconds: number; chunk?: EngineChunk;
}): PresetEntry[] {
  const out: PresetEntry[] = [];
  const ctx = intOrNull(input.contextSize);
  if (ctx !== null && ctx > 0) out.push({ key: 'ctx-size', value: String(ctx) });
  const sleep = intOrNull(input.sleepIdleSeconds);
  if (sleep !== null) out.push({ key: 'sleep-idle-seconds', value: String(sleep) });
  // `batch-size` stays at the engine's 2048, which both sizes fit under.
  if (input.chunk === 'large') out.push({ key: 'ubatch-size', value: '1024' });
  if (input.chunk === 'largest') out.push({ key: 'ubatch-size', value: '2048' });
  return out;
}

/** A model outside `--models-dir` (added folder): served only by its own preset section.
 *  Probe: test-engine/probe-external-models.mjs. */
export interface ExternalPresetModel {
  id: string;
  path: string;
  mmproj?: string | null;
}

/** Can this path be a preset value? `#`/`;` truncate it silently, a newline breaks the file,
 *  and a relative path resolves against a directory we do not control. */
export function isWritablePresetPath(p: unknown): p is string {
  return typeof p === 'string' && p.length > 0 && path.isAbsolute(p) && !/[#;\r\n\0]/.test(p) && p === p.trim();
}

export interface PresetFileInput {
  /** `[*] ctx-size`. Never on the command line: it would outrank a model's own value. */
  contextSize: number;
  /** `[*] sleep-idle-seconds`, same reason. */
  sleepIdleSeconds: number;
  chunk?: EngineChunk;
  /** The `[*]` lines on disk, written instead of the values above while an engine-wide change is waiting. */
  globalLines?: readonly string[];
  /** Per id, the maker's values its file lacks: see modelSectionEntries. */
  makerSampling?: ReadonlyMap<string, Partial<ReplySettings>>;
  /** Ids the cache scan found; any other section becomes a ghost model. */
  modelIds: readonly string[];
  /** `config.json` → `engine.models`. Ids with no entry get no section. */
  settings?: Readonly<Record<string, Partial<ModelSettings>>> | null;
  /** Sections copied verbatim from the file on disk. A changed section unloads its model on
   *  reload, so a model mid-reply keeps what it runs. Empty array = it had no section. */
  preserve?: ReadonlyMap<string, readonly string[]>;
  /** Ids whose GGUF has next-token heads (`<arch>.nextn_predict_layers` > 0): see MTP_ENTRIES. */
  mtpModelIds?: ReadonlySet<string>;
  /** The "Speculative decoding" switch. Off → no MTP either. */
  speculative?: boolean;
  /** Added-folder models, read from memory so writing never waits on a drive. */
  externalModels?: readonly ExternalPresetModel[];
}

/** MTP drafting, a large reply speed-up. Per model, never on the command line: a model without
 *  the heads refuses to load. The child also gets the command line's `--spec-default`.
 *  See docs/engine-dependencies.md. */
const MTP_ENTRIES: readonly PresetEntry[] = [
  { key: 'spec-type', value: 'draft-mtp' },
  { key: 'spec-draft-n-max', value: '2' },
];

/** `[*]`'s lines in the file on disk. Lets a deferred global change stay deferred when another
 *  reload rewrites the file, instead of cutting a reply. */
export function parsePresetGlobal(contents: string): string[] {
  const out: string[] = [];
  let inGlobal = false;
  for (const raw of (contents ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[(.+)\]$/.exec(line);
    if (header) { inGlobal = header[1] === GLOBAL_SECTION; continue; }
    if (inGlobal && line !== '') out.push(line);
  }
  return out;
}

/** Per-model sections as raw lines, `[*]` excluded. The last repeated header wins, as in
 *  llama.cpp. */
export function parsePresetSections(contents: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const raw of (contents ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      const name = header[1];
      if (name === GLOBAL_SECTION) { current = null; continue; }
      current = [];
      out.set(name, current);
      continue;
    }
    if (line === '' || current === null) continue;
    current.push(line);
  }
  return out;
}

/** Render the whole file. Pure — `writePresetFile` does the I/O. */
export function renderPresetFile(input: PresetFileInput): string {
  const lines: string[] = [`[${GLOBAL_SECTION}]`];
  if (input.globalLines && input.globalLines.length > 0) lines.push(...input.globalLines);
  else for (const e of globalSectionEntries(input)) lines.push(`${e.key} = ${e.value}`);
  lines.push('');
  const section = (id: string) => modelSectionEntries(lookupSettings(input.settings, id), {
    mtp: input.speculative !== false && input.mtpModelIds?.has(id) === true,
    maker: input.makerSampling?.get(id),
  }).map((e) => `${e.key} = ${e.value}`);

  const written = new Set<string>();
  for (const id of input.modelIds) {
    // A repeated `[id]` header RESETS the section, erasing its keys.
    if (written.has(id) || !isWritableSectionName(id)) continue;
    written.add(id);
    const held = input.preserve?.get(id);
    const body = held !== undefined ? [...held] : section(id);
    // No empty sections: any section flips the model's `source` to `preset` in GET /models.
    if (body.length === 0) continue;
    lines.push(`[${id}]`);
    for (const line of body) lines.push(line);
    lines.push('');
  }

  // Added-folder models: same rules, and a bad path (fatal to the whole file) is not written.
  for (const ext of input.externalModels ?? []) {
    if (written.has(ext.id) || !isWritableSectionName(ext.id) || !isWritablePresetPath(ext.path)) continue;
    written.add(ext.id);
    lines.push(`[${ext.id}]`, `model = ${ext.path}`);
    if (isWritablePresetPath(ext.mmproj)) lines.push(`mmproj = ${ext.mmproj}`);
    const held = input.preserve?.get(ext.id);
    const extra = held !== undefined
      ? held.filter((l) => !/^(model|mmproj)\s*=/.test(l))
      : section(ext.id);
    for (const line of extra) lines.push(line);
    lines.push('');
  }

  return lines.join('\n');
}

/** Temp then rename: dev and built apps share `~/.youcoded/`, and a half-written file stops the
 *  engine. The temp name carries the pid so two writers never share one. */
export function writePresetFile(filePath: string, contents: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, contents);
  fs.renameSync(tmp, filePath);
}

/** `unanswered`: the engine gave no verdict; `message` then says why. */
export type BinaryCheckResult = { ok: true } | { ok: false; message: string; unanswered?: true };

export interface BinaryCheckOptions {
  /** The installed llama-server. */
  binaryPath: string;
  /** Used as the section name so the engine's error names this model. */
  modelId: string;
  entries: readonly PresetEntry[];
  /** The would-be `[*]` lines, and the would-be command-line options, for an every-model change. */
  globalEntries?: readonly PresetEntry[];
  args?: readonly string[];
  /** How long to wait for a verdict before giving up and ACCEPTING (see below). */
  timeoutMs?: number;
  /** How long SIGTERM gets before SIGKILL, and again after it. Test seam. */
  killGraceMs?: number;
  /** Test seam. */
  spawnImpl?: typeof spawn;
  tmpRoot?: string;
}

function unanswered(why: unknown): BinaryCheckResult {
  return { ok: false, unanswered: true, message: why instanceof Error ? why.message : String(why) };
}

/** Runs the binary against a throwaway preset: only it knows its options, and one typo saved
 *  means no local models. A non-zero exit is a refusal; a timeout, spawn or file failure is `unanswered`.
 *  Neither is accepted. */
export async function checkFlagsAgainstBinary(opts: BinaryCheckOptions): Promise<BinaryCheckResult> {
  const { binaryPath, modelId, entries, globalEntries = [], args = [] } = opts;
  if (entries.length === 0 && globalEntries.length === 0 && args.length === 0) return { ok: true };

  // An unwritable id would fail the check for the wrong reason: use a neutral name.
  const section = isWritableSectionName(modelId) ? modelId : 'model';
  const spawnFn = opts.spawnImpl ?? spawn;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  let dir: string;
  try {
    dir = fs.mkdtempSync(path.join(opts.tmpRoot ?? os.tmpdir(), 'youcoded-preset-'));
  } catch (e) {
    return unanswered(e);
  }

  try {
    const modelsDir = path.join(dir, 'models');
    fs.mkdirSync(modelsDir);
    const iniPath = path.join(dir, 'check.ini');
    fs.writeFileSync(
      iniPath,
      [
        ...(globalEntries.length > 0 ? [`[${GLOBAL_SECTION}]`, ...globalEntries.map((e) => `${e.key} = ${e.value}`)] : []),
        ...(entries.length > 0 ? [`[${section}]`, ...entries.map((e) => `${e.key} = ${e.value}`)] : []),
        '',
      ].join('\n')
    );

    // A taken port would exit non-zero and be quoted as the flag's error.
    const port = await freePort();

    let child: ReturnType<typeof spawn> | null = null;
    const result = await new Promise<BinaryCheckResult>((resolve) => {
      let settled = false;
      let stderr = '';
      let timer: NodeJS.Timeout | null = null;
      child = spawnFn(
        binaryPath,
        [
          '--host', '127.0.0.1', '--port', String(port), '--no-webui',
          '--models-dir', modelsDir, '--models-preset', iniPath, ...args,
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] }
      );

      const finish = (outcome: BinaryCheckResult) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        // Kill THIS child only. SIGKILL follows: GPU init can ignore SIGTERM.
        try { child?.kill('SIGTERM'); } catch { /* already gone */ }
        resolve(outcome);
      };

      timer = setTimeout(() => finish(unanswered(`no answer after ${Math.round(timeoutMs / 1000)} seconds`)), timeoutMs);
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderr = `${stderr}${chunk}`.slice(-8000); // bounded: llama-server is chatty
        // The preset is parsed before this prints, so "listening" means accepted.
        if (stderr.includes('listening on')) finish({ ok: true });
      });
      child.on('error', (e) => finish(unanswered(e)));
      child.on('exit', (code) => {
        // `null` = killed by a signal, and 0 before listening says nothing either.
        if (code === 0 || code === null) return finish(unanswered('it stopped without saying why'));
        finish({ ok: false, message: engineErrorLine(stderr, code) });
      });
    });
    // Wait for the child to exit before its temp directory is deleted.
    if (child) await killAndWait(child, opts.killGraceMs);
    return result;
  } catch (e) {
    return unanswered(e);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** After SIGTERM: SIGKILL a survivor. Bounded; timers unref'd so a save cannot hold the app open. */
function killAndWait(child: ReturnType<typeof spawn>, graceMs = 1_500): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    child.once('exit', finish);
    const t1 = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      const t2 = setTimeout(finish, graceMs);
      if (typeof t2.unref === 'function') t2.unref();
    }, graceMs);
    if (typeof t1.unref === 'function') t1.unref();
  });
}

/** The engine's own last error line minus its log prefix; never a guessed cause. */
export function engineErrorLine(stderr: string, exitCode: number): string {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  const errorLine = [...lines].reverse().find((l) => / E /.test(l)) ?? lines[lines.length - 1];
  if (!errorLine) return `The local engine rejected this setting and exited with code ${exitCode}.`;
  return errorLine.replace(/^[\d.]+\s+[A-Z]\s+\S+\s+[^:]*:\s*/, '');
}

function intOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : null;
}

/** Own properties only: ids are filenames, so `constructor.gguf` is possible. */
function lookupSettings(
  settings: Readonly<Record<string, Partial<ModelSettings>>> | null | undefined, id: string
): Partial<ModelSettings> | null {
  if (!settings || typeof settings !== 'object') return null;
  if (!Object.prototype.hasOwnProperty.call(settings, id)) return null;
  const value = (settings as Record<string, unknown>)[id];
  return value && typeof value === 'object' ? (value as Partial<ModelSettings>) : null;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

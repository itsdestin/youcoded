// Guards for the router's per-model settings file. A defect here is llama-server exiting 1 at startup, with every local
// model gone and no explanation, hence the many hostile cases.
// Before deleting a guard that "looks redundant": NaN context length and the alias table's prototype hazard are each
// defended TWICE, so breaking one half stays green; the `claimed` set in `modelSectionEntries` and the `INI_KEY_RE`
// branch are unreachable by test.
// The INI grammar was measured on the pinned llama.cpp; test-engine/probe-presets.mjs re-proves it on a real engine.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  renderPresetFile, writePresetFile, presetFilePath, parseExtraFlags, normaliseArgKey,
  isReservedKey, isWritableSectionName, modelSectionEntries, checkFlagsAgainstBinary, reservedReason, reservedMatch,
  engineErrorLine, RESERVED_KEYS, isWritablePresetPath, parsePresetSections,
} from '../src/main/engine/model-presets';
import { DEFAULT_MODEL_FIELDS, type ModelSettings } from '../src/shared/model-manager-types';
import { ARG_ALIASES } from '../src/main/engine/engine-pin';

const DEFAULTS: ModelSettings = DEFAULT_MODEL_FIELDS;
const base = { contextSize: 32768, sleepIdleSeconds: 900 };

/** The section body for one id, as lines, or null when it got no section. */
function section(file: string, id: string): string[] | null {
  const lines = file.split('\n');
  const start = lines.indexOf(`[${id}]`);
  if (start === -1) return null;
  const out: string[] = [];
  for (let i = start + 1; i < lines.length && !lines[i].startsWith('['); i++) {
    if (lines[i]) out.push(lines[i]);
  }
  return out;
}

describe('model-presets — the [*] global block', () => {
  it('writes the engine-wide context length and auto-sleep, and writes them FIRST', () => {
    const file = renderPresetFile({ ...base, modelIds: [] });
    expect(file.split('\n').slice(0, 3)).toEqual(['[*]', 'ctx-size = 32768', 'sleep-idle-seconds = 900']);
  });

  it('drops a context length that could not be a context length', () => {
    for (const contextSize of [0, -5]) {
      expect(renderPresetFile({ contextSize, sleepIdleSeconds: 900, modelIds: [] })).not.toMatch(/ctx-size/);
    }
  });

  it('drops a value that is not a real number rather than writing it', () => {
    // `ctx-size = NaN` is not a parse error — it is a std::stoi throw when the
    // model loads, which kills that model with a message no user can act on.
    const file = renderPresetFile({ contextSize: Number.NaN, sleepIdleSeconds: 900, modelIds: [] });
    expect(file).not.toMatch(/ctx-size/);
    expect(file).toMatch(/sleep-idle-seconds = 900/);
  });
});

describe('model-presets — which models get a section', () => {
  it('writes a section only for an id the cache scan found', () => {
    const file = renderPresetFile({
      ...base,
      modelIds: ['present'],
      settings: { present: { ...DEFAULTS, contextLength: 8192 }, deleted: { ...DEFAULTS, contextLength: 4096 } },
    });
    expect(section(file, 'present')).toEqual(['ctx-size = 8192']);
    // A stale section resurrects a deleted model as a ghost row that can never
    // load and cannot be removed from inside the app (probed).
    expect(section(file, 'deleted')).toBeNull();
  });

  it('writes no section for a model that is on every default', () => {
    const file = renderPresetFile({ ...base, modelIds: ['plain'], settings: { plain: { ...DEFAULTS } } });
    expect(section(file, 'plain')).toBeNull();
  });

  it('writes each of the three per-model keys only when it is set', () => {
    const file = renderPresetFile({
      ...base,
      modelIds: ['m'],
      settings: { m: { contextLength: 16384, keepLoaded: true, gpuLayers: 24, extraFlags: '--temp 0.6' } },
    });
    expect(section(file, 'm')).toEqual([
      'ctx-size = 16384', 'n-gpu-layers = 24', 'sleep-idle-seconds = -1', 'temperature = 0.6',
    ]);
  });

  it("omits n-gpu-layers for 'auto' and writes 999 for all-layers", () => {
    const auto = renderPresetFile({ ...base, modelIds: ['m'], settings: { m: { ...DEFAULTS, gpuLayers: 'auto', keepLoaded: true } } });
    expect(section(auto, 'm')).toEqual(['sleep-idle-seconds = -1']);
    const all = renderPresetFile({ ...base, modelIds: ['m'], settings: { m: { ...DEFAULTS, gpuLayers: 999 } } });
    expect(section(all, 'm')).toEqual(['n-gpu-layers = 999']);
  });

  it('never reads a settings key it does not OWN', () => {
    // Model ids are FILENAMES, so `constructor.gguf` is a file a user can make,
    // and a plain-object lookup would answer with a Function.
    expect(section(renderPresetFile({ ...base, modelIds: ['constructor'], settings: {} }), 'constructor')).toBeNull();
    // The one that is not merely theoretical: settings reached through a
    // PROTOTYPE rather than the file's own keys. A plain lookup cannot tell the
    // two apart and would apply a setting config.json does not contain.
    const inherited = Object.create({ ghost: { ...DEFAULTS, contextLength: 4096 } });
    expect(section(renderPresetFile({ ...base, modelIds: ['ghost'], settings: inherited }), 'ghost')).toBeNull();
  });

  it('drops a context length that is zero or negative', () => {
    for (const contextLength of [0, -5]) {
      const file = renderPresetFile({ ...base, modelIds: ['m'], settings: { m: { ...DEFAULTS, contextLength } } });
      expect(section(file, 'm')).toBeNull();
    }
  });
});

describe('model-presets — hostile model ids (they are filenames)', () => {
  it.each([
    ['a]b', 'a `]` ends the header early and the WHOLE file fails to parse'],
    ['a\nb', 'a line break does the same'],
    [' leading', 'a leading space is eaten by the grammar, so it reads back as a different, ghost model'],
    ['\tleading', 'so is a leading tab'],
    ['', 'an empty header is not a header'],
  ])('refuses to write a section for %j (%s)', (id) => {
    expect(isWritableSectionName(id)).toBe(false);
    const file = renderPresetFile({ ...base, modelIds: [id], settings: { [id]: { ...DEFAULTS, contextLength: 4096 } } });
    expect(file).not.toContain(`[${id}]`);
    expect(file).not.toContain('4096');
  });

  it('refuses a model literally called "*" — a second [*] header RESETS the global block', () => {
    expect(isWritableSectionName('*')).toBe(false);
    const file = renderPresetFile({ ...base, modelIds: ['*'], settings: { '*': { ...DEFAULTS, contextLength: 4096 } } });
    expect(file.split('\n').filter((l) => l === '[*]')).toHaveLength(1); // the global one, and only it
    expect(file).not.toContain('4096');
  });

  it.each(['a[b', 'a#b', 'a=b', 'a\tb', 'trailing ', 'café-ø'])(
    'still writes a section for %j — verified to round-trip on b10665', (id) => {
      expect(isWritableSectionName(id)).toBe(true);
      const file = renderPresetFile({ ...base, modelIds: [id], settings: { [id]: { ...DEFAULTS, contextLength: 4096 } } });
      expect(section(file, id)).toEqual(['ctx-size = 4096']);
    }
  );

  it('writes a repeated id once — a duplicate header ERASES the first section', () => {
    const file = renderPresetFile({
      ...base, modelIds: ['dup', 'dup'], settings: { dup: { ...DEFAULTS, contextLength: 4096 } },
    });
    expect(file.split('\n').filter((l) => l === '[dup]')).toHaveLength(1);
  });
});

describe('model-presets — the extra-flag tokeniser', () => {
  it('turns --key value into key = value and a bare --key into key = 1', () => {
    const r = parseExtraFlags('--mirostat 2 --flash-attn');
    expect(r).toEqual({ ok: true, entries: [{ key: 'mirostat', value: '2' }, { key: 'flash-attn', value: '1' }] });
  });

  it('reads a negative number as a VALUE, not as another option', () => {
    // `--n-predict -1` is a real thing to type; a tokeniser that treats one dash
    // as an option name refuses it for no reason.
    expect(parseExtraFlags('--n-predict -1')).toEqual({ ok: true, entries: [{ key: 'n-predict', value: '-1' }] });
  });

  it('keeps the last value when the same option is typed twice, however it is spelled', () => {
    const r = parseExtraFlags('--predict 5 --n-predict 9');
    expect(r).toEqual({ ok: true, entries: [{ key: 'n-predict', value: '9' }] });
  });

  it('rejects a value that does not follow an option', () => {
    const r = parseExtraFlags('0.6');
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.message).toContain('does not follow an option');
  });

  it.each(['-c 4096', '--1st 2', '---x 1', '--a.b] 1'])('rejects the badly-shaped %j', (raw) => {
    const r = parseExtraFlags(raw);
    expect(r.ok).toBe(false);
  });

  it.each([
    ['--chat-template a#b', '#'],
    ['--chat-template x;y', ';'],
  ])('rejects %j, because the engine SILENTLY cuts the value at the %s', (raw) => {
    const r = parseExtraFlags(raw);
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.message).toContain('comment');
  });

  it('rejects a control character in a value', () => {
    const r = parseExtraFlags('--chat-template a\u0007b');
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.message).toContain('control characters');
  });
});

describe('model-presets — alias normalisation and the reserved list', () => {
  it('collapses short, long and environment spellings onto one canonical name', () => {
    expect(normaliseArgKey('--c')).toBe('ctx-size');
    expect(normaliseArgKey('ctx-size')).toBe('ctx-size');
    expect(normaliseArgKey('LLAMA_ARG_CTX_SIZE')).toBe('ctx-size');
    expect(normaliseArgKey('--ngl')).toBe('n-gpu-layers');
    expect(normaliseArgKey('--temp')).toBe('temperature');
  });

  it('resolves every alias to a name the INI grammar can actually hold', () => {
    // What the unreachable INI_KEY_RE branch in parseExtraFlags rests on: if any
    // canonical name were not ident-shaped, writing it would make the WHOLE file
    // unparseable rather than refusing one option.
    const ident = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
    const offenders = Object.values(ARG_ALIASES).filter((v) => !ident.test(v));
    expect(offenders).toEqual([]);
  });

  it('cannot be fooled into returning a Function for an inherited name', () => {
    // engine-pin's table is prototype-less on purpose; copying it into a plain
    // object would make `--valueOf` resolve to Function.prototype.valueOf, sail
    // past a string denylist, and be stringified into the file.
    for (const name of ['valueOf', 'constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      expect(normaliseArgKey(`--${name}`)).toBe(name);
    }
    expect(parseExtraFlags('--valueOf 1')).toEqual({ ok: true, entries: [{ key: 'valueOf', value: '1' }] });
  });

  it('keeps the whole reserved list accounted for, by reason', () => {
    // A count so the list cannot shrink; probe-presets.mjs verifies each is a real llama-server option.
    const byReason = new Map<string, number>();
    for (const key of RESERVED_KEYS) {
      const reason = reservedReason(key);
      expect(reason, key).not.toBeNull();
      byReason.set(reason!, (byReason.get(reason!) ?? 0) + 1);
    }
    expect(Object.fromEntries(byReason)).toEqual({
      controls: 10,    // every key a per-model control writes
      managed: 8,      // the rest of the design's signed list, with no control to point at
      'engine-wide': 2, // cache-type-k/-v — set for every model on the router CLI
      network: 18,     // anything that fetches: hf-*, model-url, docker-repo, mmproj-url, 11 model presets
      remote: 1,       // rpc — the model's work leaves the computer
      writes: 5,       // log-file, log-prompts-dir, slot-save-path, lookup-cache-dynamic
      runs: 6,         // tools, tools-runtime, agent, the two mcp-servers-*, video-ffmpeg-dir
      exposes: 4,      // media-path, path, ui-mcp-proxy
      connection: 2,   // api-key-file, api-prefix
    });
  });

  it('rejects every reserved option, including through an alias', () => {
    for (const key of RESERVED_KEYS) expect(isReservedKey(key)).toBe(true);
    for (const [raw, expected] of [
      // The three with a control get sent to it…
      ['--ctx-size 8192', 'set from the controls above'],
      ['--c 8192', 'set from the controls above'],
      ['--LLAMA_ARG_CTX_SIZE 8192', 'set from the controls above'],
      ['--ngl 20', 'set from the controls above'],
      // …and the ones with NO control must not be, because there is no host,
      // model or mmproj control to go and look for.
      ['--m /tmp/x.gguf', 'set by YouCoded and cannot be changed here'],
      ['--alias x', 'set by YouCoded and cannot be changed here'],
      ['--host 0.0.0.0', 'set by YouCoded and cannot be changed here'],
      // The router's command line overrides every preset for these two, so say "would have no effect"; `--ctk` is an alias.
      ['--cache-type-k f16', 'for every model at once, so setting it for one model here would have no effect'],
      ['--ctk f16', 'for every model at once, so setting it for one model here would have no effect'],
      ['--cache-type-v f16', 'for every model at once, so setting it for one model here would have no effect'],
    ] as Array<[string, string]>) {
      const r = parseExtraFlags(raw);
      expect(r.ok, raw).toBe(false);
      expect(r.ok === false && r.message, raw).toContain(expected);
    }
  });

  it('never describes a NEGATED spelling as doing what its positive does', () => {
    // `--no-agent` turns tools OFF, so its message must not say it lets the engine start programs.
    expect(reservedMatch('agent')).toEqual({ reason: 'runs', viaNegation: false });
    expect(reservedMatch('no-agent')).toEqual({ reason: 'runs', viaNegation: true });
    expect(reservedMatch('no-mmproj-auto')).toBeNull();
    for (const raw of ['--no-agent', '--no-ui-mcp-proxy', '--no-host']) {
      const r = parseExtraFlags(raw);
      expect(r.ok, raw).toBe(false);
      const message = r.ok === false ? r.message : '';
      expect(message, raw).toContain('neither spelling can be set here');
      expect(message, raw).not.toContain('would let the engine start');
      expect(message, raw).not.toContain('would open a way');
      expect(message, raw).not.toContain('controls above');
    }
  });

  it('refuses every option that would make the engine reach the network, the disk or another program', () => {
    // One key per REASON; the sentence describes what the option does, never guesses intent.
    const cases: Array<[string, string]> = [
      ['--hf-repo unsloth/x-GGUF', 'fetch files from the internet'],
      ['--hfd unsloth/x-GGUF', 'fetch files from the internet'],          // through an alias
      ['--model-url https://example.com/x.gguf', 'fetch files from the internet'],
      ['--gpt-oss-20b-default', 'fetch files from the internet'],         // a one-word model preset
      ['--log-prompts-dir /tmp/p', 'write files outside your models folder'],
      ['--tools all', 'start other programs'],
      ['--video-ffmpeg-dir /tmp/bin', 'start other programs'],
      ['--media-path /home/me', 'read or reach files through the engine'],
      ['--api-key-file /tmp/keys', 'how YouCoded connects to this model'],
      ['--api-prefix /x', 'how YouCoded connects to this model'],
      // --rpc sends weights and computation to another machine: it needs its own sentence.
      ['--rpc 10.0.0.5:50052', 'to another computer over the network'],
    ];
    for (const [raw, expected] of cases) {
      const r = parseExtraFlags(raw);
      expect(r.ok, raw).toBe(false);
      expect(r.ok === false && r.message, raw).toContain(expected);
    }
  });

  it('still allows the options that only read one local file the user named', () => {
    // Deliberately available: each reads a file the user typed the path to, and
    // its effect stays inside that one model's own generation — no fetch, no
    // write, nothing started. A power user with an unusual GGUF needs these.
    for (const raw of [
      '--lora /tmp/a.gguf', '--control-vector /tmp/v.gguf', '--spec-draft-model /tmp/d.gguf',
      '--chat-template-file /tmp/t.jinja', '--grammar-file /tmp/g.gbnf',
      '--json-schema-file /tmp/s.json', '--lookup-cache-static /tmp/l.bin', '--offline',
    ]) {
      expect(parseExtraFlags(raw).ok, raw).toBe(true);
    }
  });

  it('strips a leading no- before the reserved check, and only then', () => {
    // A negative spelling normalises to its OWN canonical key, so without the
    // strip `--no-host` walks straight past a list that only knows `host`.
    expect(isReservedKey('no-host')).toBe(true);
    expect(parseExtraFlags('--no-host').ok).toBe(false);
    // …but the strip must not swallow options that merely start with "no-":
    // `--no-mmap` is the user asking for the opposite of `--mmap`, and llama.cpp
    // keeps it as its own key.
    expect(parseExtraFlags('--no-mmap')).toEqual({ ok: true, entries: [{ key: 'no-mmap', value: '1' }] });
    // And the OFF short forms do not look negative at all until they are
    // normalised, which is the other half of why the order matters.
    expect(normaliseArgKey('--nkvo')).toBe('no-kv-offload');
    expect(parseExtraFlags('--nkvo')).toEqual({ ok: true, entries: [{ key: 'no-kv-offload', value: '1' }] });
    // The strip covers the new safety entries too: `--no-agent` is a real flag.
    expect(parseExtraFlags('--no-agent').ok).toBe(false);
    // …and `--no-mmproj` still is not `mmproj`: it normalises to `no-mmproj-auto`,
    // whose stripped form is `mmproj-auto`, which nobody manages.
    expect(parseExtraFlags('--no-mmproj')).toEqual({ ok: true, entries: [{ key: 'no-mmproj-auto', value: '1' }] });
  });

  it('drops an unsaveable extra-flags string rather than writing it into the file', () => {
    // Reaching this means config.json was hand-edited or written by an older
    // build: the flags cost that one user their customisation, the file costs
    // EVERY model on the next spawn.
    const file = renderPresetFile({
      ...base, modelIds: ['m'], settings: { m: { ...DEFAULTS, contextLength: 4096, extraFlags: '--alias a#b' } },
    });
    expect(section(file, 'm')).toEqual(['ctx-size = 4096']);
  });

  it('a managed option typed into the extra-flags box cannot change what is written', () => {
    // It is refused as reserved long before this point; the assertion is that the
    // section still reflects the Context length control and nothing else.
    expect(modelSectionEntries({ contextLength: 4096, keepLoaded: false, gpuLayers: 'auto', extraFlags: '--ctx-size 99' }))
      .toEqual([{ key: 'ctx-size', value: '4096' }]);
  });
});

describe('model-presets — writing the file', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-presets-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('creates ~/.youcoded/engine/ and lands the file whole', () => {
    const target = presetFilePath(root);
    expect(target).toBe(path.join(root, 'engine', 'models.ini'));
    writePresetFile(target, renderPresetFile({ ...base, modelIds: [] }));
    expect(fs.readFileSync(target, 'utf8')).toContain('ctx-size = 32768');
    // Temp file + rename, never a partial file: ~/.youcoded is shared between a
    // dev instance and the built app, and a reader that catches half of this
    // file gets an engine that will not start.
    expect(fs.readdirSync(path.join(root, 'engine'))).toEqual(['models.ini']);
  });

  it('uses a per-process temp name so two writers never share one', () => {
    // A directory where the file goes makes the rename — and only the rename —
    // fail, which leaves the temp file on disk under its real name.
    const target = presetFilePath(root);
    fs.mkdirSync(target, { recursive: true });
    expect(() => writePresetFile(target, 'x')).toThrow();
    expect(fs.existsSync(`${target}.${process.pid}.tmp`)).toBe(true);
  });
});

// A stand-in for the spawned llama-server: exactly the surface the check uses.
class FakeChild extends EventEmitter {
  stderr = new EventEmitter();
  signals: string[] = [];
  exitCode: number | null = null;
  signalCode: string | null = null;
  get killed(): boolean { return this.signals.length > 0; }
  kill(signal?: string): boolean {
    this.signals.push(signal ?? 'SIGTERM');
    // A real child ends when it is killed; without this the post-verdict wait
    // would sit out its whole grace period on every test.
    this.signalCode = signal ?? 'SIGTERM';
    setTimeout(() => this.emit('exit', null), 0);
    return true;
  }
}

describe('model-presets — asking the binary whether a flag is real', () => {
  const entries = [{ key: 'not-a-real-flag', value: '7' }];

  function run(drive: (child: FakeChild) => void, extra: Record<string, unknown> = {}) {
    const child = new FakeChild();
    let spawnArgs: string[] = [];
    // The check file is deleted the moment the promise settles, so the only
    // place to read it is here, while the "process" is being started.
    let ini = '';
    const spawnImpl = vi.fn((_bin: string, args: string[]) => {
      spawnArgs = args;
      ini = fs.readFileSync(args[args.indexOf('--models-preset') + 1], 'utf8');
      return child;
    }) as any;
    const promise = checkFlagsAgainstBinary({
      binaryPath: '/fake/llama-server', modelId: 'gemma-4-E2B-it-Q8_0', entries, spawnImpl, timeoutMs: 50, ...extra,
    });
    // Wait for the spawn rather than sleeping at it: the check does real I/O
    // (mkdtemp, and asking the OS for a free port) before the child exists.
    const spawned = vi.waitFor(() => expect(spawnImpl).toHaveBeenCalled()).then(() => drive(child));
    return { promise, child, spawnImpl, spawned, args: () => spawnArgs, ini: () => ini };
  }

  it('rejects on a non-zero exit and quotes the engine, not a guess', async () => {
    const { promise } = run((child) => {
      child.stderr.emit('data', "0.00.050.247 E srv  llama_server: failed to initialize router models: option 'not-a-real-flag' not recognized in preset 'gemma-4-E2B-it-Q8_0'\n");
      child.emit('exit', 1);
    });
    await expect(promise).resolves.toEqual({
      ok: false,
      message: "failed to initialize router models: option 'not-a-real-flag' not recognized in preset 'gemma-4-E2B-it-Q8_0'",
    });
  });

  it('accepts the INSTANT the engine says it is listening — not when the timeout runs out', async () => {
    // Synchronous assert right after "listening": only the early-accept branch can signal by then. Both paths return
    // {ok:true}, so a long timeout would hide its loss.
    const { promise, child, spawned } = run(
      (c) => c.stderr.emit('data', '0.00.045.005 I srv  llama_server: listening on http://127.0.0.1:9317\n'),
      { timeoutMs: 10_000 }
    );
    await spawned;
    expect(child.signals).toEqual(['SIGTERM']);
    await expect(promise).resolves.toEqual({ ok: true });
  });

  it('escalates to SIGKILL rather than leaving an orphan holding a deleted folder', async () => {
    // llama-server can sit in a GPU init call and ignore SIGTERM, which is
    // exactly the state a timed-out check is in. The temp folder is removed the
    // moment this returns, so a survivor would be an orphan holding it open.
    const child = new FakeChild();
    child.kill = function (signal?: string) { this.signals.push(signal ?? 'SIGTERM'); return true; }; // ignores TERM
    const spawnImpl = vi.fn(() => child) as any;
    const promise = checkFlagsAgainstBinary({
      binaryPath: '/fake/llama-server', modelId: 'm', entries, spawnImpl, timeoutMs: 10, killGraceMs: 20,
    });
    await expect(promise).resolves.toMatchObject({ ok: false, unanswered: true });
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('reads an exit with no code as our own kill, never as a rejection', async () => {
    const { promise } = run((c) => c.emit('exit', null));
    await expect(promise).resolves.toEqual({ ok: false, unanswered: true, message: 'it stopped without saying why' });
  });

  it('says it got no answer, with the reason, when the check could not run at all', async () => {
    await expect(run((c) => c.emit('error', new Error('ENOENT'))).promise).resolves.toEqual({ ok: false, unanswered: true, message: 'ENOENT' });
    await expect(run(() => { /* silence until the timeout */ }).promise).resolves.toMatchObject({ unanswered: true, message: 'no answer after 0 seconds' });
  });

  it('does not spawn anything when there is nothing to check', async () => {
    const spawnImpl = vi.fn();
    await expect(checkFlagsAgainstBinary({
      binaryPath: '/fake/llama-server', modelId: 'm', entries: [], spawnImpl: spawnImpl as any,
    })).resolves.toEqual({ ok: true });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("checks under the model's own name, so the engine's message names the model", async () => {
    const { promise, ini } = run((c) => c.emit('exit', 1), { modelId: 'tiny-model-Q4' });
    await promise;
    expect(ini().split('\n')[0]).toBe('[tiny-model-Q4]');
  });

  it('checks under a neutral name when the model id cannot be written as a section', async () => {
    // Otherwise a user with `a]b.gguf` on disk saves a perfectly good --temp 0.6
    // and gets told the config file could not be parsed — an error about the
    // check file itself, with nothing to do with what they typed.
    const { promise, ini } = run((c) => c.emit('exit', 1), { modelId: 'a]b' });
    await promise;
    expect(ini().split('\n')[0]).toBe('[model]');
    expect(ini()).toContain('not-a-real-flag = 7');
  });
});

describe('model-presets — the message the user is shown', () => {
  it('strips only the log prefix from the engine\'s own line', () => {
    expect(engineErrorLine("0.00.050.247 E srv  llama_server: failed to initialize router models: option 'x' not recognized in preset 'y'", 1))
      .toBe("failed to initialize router models: option 'x' not recognized in preset 'y'");
  });

  it('takes the LAST error line, not the first, and never the chatter around them', () => {
    // Real stderr carries several E lines and the last one is the failure that
    // actually stopped the engine; an earlier one is a symptom on the way there.
    const stderr = [
      '0.00.049.485 I srv   load_models: Loaded 0 cached model presets',
      '0.00.049.900 E srv   load_models: failed to load model preset',
      '0.00.050.247 E srv  llama_server: failed to parse server config file: /tmp/x.ini',
      '0.00.050.900 I srv    operator(): cleaning up before exit...',
    ].join('\n');
    expect(engineErrorLine(stderr, 1)).toBe('failed to parse server config file: /tmp/x.ini');
  });

  it('says only what it knows when the engine said nothing', () => {
    expect(engineErrorLine('', 1)).toBe('The local engine rejected this setting and exited with code 1.');
  });
});

describe('model-presets — MTP drafting for models whose file carries the heads', () => {
  const mtp = new Set(['qwen-mtp']);

  it('turns MTP on in the section of a model that has the heads, and only that model', () => {
    const file = renderPresetFile({ ...base, modelIds: ['qwen-mtp', 'gemma-plain'], mtpModelIds: mtp, speculative: true });
    expect(section(file, 'qwen-mtp')).toEqual(['spec-type = draft-mtp', 'spec-draft-n-max = 2']);
    // A model without the heads refuses to LOAD with spec-type draft-mtp, so it
    // must get no MTP line — and, on all defaults, no section at all.
    expect(section(file, 'gemma-plain')).toBeNull();
    expect(file).not.toMatch(/^\[\*\][^[]*spec-/m);
  });

  it('adds nothing when the Speculative decoding switch is off', () => {
    const file = renderPresetFile({ ...base, modelIds: ['qwen-mtp'], mtpModelIds: mtp, speculative: false });
    expect(section(file, 'qwen-mtp')).toBeNull();
  });

  it("keeps the user's own spec option instead of adding ours", () => {
    const file = renderPresetFile({
      ...base, modelIds: ['qwen-mtp'], mtpModelIds: mtp, speculative: true,
      settings: { 'qwen-mtp': { ...DEFAULTS, extraFlags: '--spec-type ngram-mod' } },
    });
    expect(section(file, 'qwen-mtp')).toEqual(['spec-type = ngram-mod']);
  });

  it('sits beside the model\'s own settings', () => {
    const file = renderPresetFile({
      ...base, modelIds: ['qwen-mtp'], mtpModelIds: mtp, speculative: true,
      settings: { 'qwen-mtp': { ...DEFAULTS, contextLength: 65536 } },
    });
    expect(section(file, 'qwen-mtp')).toEqual(['ctx-size = 65536', 'spec-type = draft-mtp', 'spec-draft-n-max = 2']);
  });

  it('leaves a held section exactly as the running engine read it', () => {
    const file = renderPresetFile({
      ...base, modelIds: ['qwen-mtp'], mtpModelIds: mtp, speculative: true,
      preserve: new Map([['qwen-mtp', ['ctx-size = 8192']]]),
    });
    expect(section(file, 'qwen-mtp')).toEqual(['ctx-size = 8192']);
  });
});

describe('models in added folders get a preset section of their own (card #333)', () => {
  const base = { contextSize: 4096, sleepIdleSeconds: 900, modelIds: [] as string[] };

  it('writes [id] with the absolute path, and a vision model\'s projector beside it', () => {
    const text = renderPresetFile({ ...base, externalModels: [
      { id: 'Drive-Q4_K_M', path: '/run/media/me/My Drive/ai models/Drive-Q4_K_M.gguf' },
      { id: 'Eye-Q8_0', path: '/mnt/x/Eye-Q8_0.gguf', mmproj: '/mnt/x/mmproj-F16.gguf' },
    ] });
    const sections = parsePresetSections(text);
    expect(sections.get('Drive-Q4_K_M')).toEqual(['model = /run/media/me/My Drive/ai models/Drive-Q4_K_M.gguf']);
    expect(sections.get('Eye-Q8_0')).toEqual(['model = /mnt/x/Eye-Q8_0.gguf', 'mmproj = /mnt/x/mmproj-F16.gguf']);
  });

  it('a model\'s own settings ride in the same section', () => {
    const text = renderPresetFile({ ...base, externalModels: [{ id: 'M', path: '/x/M.gguf' }], settings: { M: { contextLength: 8192, keepLoaded: true } } });
    expect(parsePresetSections(text).get('M')).toEqual(['model = /x/M.gguf', 'ctx-size = 8192', 'sleep-idle-seconds = -1']);
  });

  it('never writes a path that would corrupt the file - # ; a line break, a relative path, stray spaces - and never repeats a header', () => {
    for (const bad of ['/x/a#b.gguf', '/x/a;b.gguf', '/x/a\nb.gguf', 'rel/a.gguf', ' /x/a.gguf', '/x/a.gguf ', '/x/a\0.gguf']) {
      expect(isWritablePresetPath(bad)).toBe(false);
      expect(renderPresetFile({ ...base, externalModels: [{ id: 'Bad', path: bad }] })).not.toContain('[Bad]');
    }
    const text = renderPresetFile({ ...base, modelIds: ['Dup'], settings: { Dup: { contextLength: 1000 } }, externalModels: [{ id: 'Dup', path: '/x/Dup.gguf' }, { id: 'Two', path: '/x/Two.gguf' }, { id: 'Two', path: '/y/Two.gguf' }] });
    expect(text.match(/^\[Dup\]$/gm)).toHaveLength(1);          // the app's own model wins the name
    expect(text.match(/^\[Two\]$/gm)).toHaveLength(1);
    expect(parsePresetSections(text).get('Two')).toEqual(['model = /x/Two.gguf']);
  });

  it('a bad projector path drops only the projector, not the model', () => {
    const text = renderPresetFile({ ...base, externalModels: [{ id: 'M', path: '/x/M.gguf', mmproj: '/x/mm#proj.gguf' }] });
    expect(parsePresetSections(text).get('M')).toEqual(['model = /x/M.gguf']);
  });

  it('an unsafe section NAME is refused for an external model too', () => {
    expect(renderPresetFile({ ...base, externalModels: [{ id: 'a]b', path: '/x/a.gguf' }] })).not.toContain('a]b');
  });

  it('a held (not-yet-applied) external model keeps the lines the engine already read, but never a second model = line', () => {
    const held = new Map([['M', ['model = /x/M.gguf', 'ctx-size = 2048']]]);
    const text = renderPresetFile({ ...base, externalModels: [{ id: 'M', path: '/x/M.gguf' }], settings: { M: { contextLength: 9999 } }, preserve: held });
    expect(parsePresetSections(text).get('M')).toEqual(['model = /x/M.gguf', 'ctx-size = 2048']);
  });
});

describe('model-presets — the lines each settings control writes', () => {
  const lines = (s: Partial<ModelSettings>, ctx: Parameters<typeof modelSectionEntries>[1] = {}) =>
    modelSectionEntries({ ...DEFAULT_MODEL_FIELDS, ...s }, ctx).map((e) => `${e.key} = ${e.value}`);

  it('writes nothing for a model nobody has touched', () => {
    expect(lines({})).toEqual([]);
  });

  it('writes each reply value and the experts switch exactly', () => {
    expect(lines({ temperature: 0, topK: 7, topP: 0.5, minP: 0.1, repeatPenalty: 1.2, expertsOnCpu: true }).sort()).toEqual(
      ['cpu-moe = 1', 'min-p = 0.1', 'repeat-penalty = 1.2', 'temp = 0', 'top-k = 7', 'top-p = 0.5'],
    );
  });

  it('writes the draft length only for a model that has a drafter', () => {
    expect(lines({ draftAhead: 4 }, { mtp: true })).toContain('spec-draft-n-max = 4');
    expect(lines({ draftAhead: 4 })).toEqual([]);
    expect(lines({}, { mtp: true })).toContain('spec-draft-n-max = 2');
  });

  it('writes the maker value only where the user set nothing', () => {
    const maker = { temperature: 0.7, topK: 20 };
    expect(lines({ temperature: 1.1 }, { maker }).sort()).toEqual(['temp = 1.1', 'top-k = 20']);
  });

  it('refuses the new control keys typed into the extra box', () => {
    for (const flag of ['--temp 1', '--top-k 1', '--top-p 1', '--min-p 0', '--repeat-penalty 1', '--cpu-moe',
      '--spec-draft-n-max 2']) {
      expect(parseExtraFlags(flag).ok, flag).toBe(false);
    }
  });

  it('allows per-model reading size, replies at once, threads and chip: the engine takes each per model', () => {
    for (const flag of ['--batch-size 64', '--ubatch-size 64', '--parallel 2', '--threads 2', '--device Vulkan0']) {
      expect(parseExtraFlags(flag).ok, flag).toBe(true);
    }
  });

  it('never refuses an edit because of what the box already holds', () => {
    const saved = '--top-p 7 --mlock';
    expect(parseExtraFlags('--top-p 7 --mlock --no-mmap', { saved }).ok).toBe(true);
    expect(parseExtraFlags('--top-p 8 --mlock', { saved }).ok).toBe(false);
    expect(parseExtraFlags('--top-k 3', { saved }).ok).toBe(false);
  });

  it('writes reading size into [*] only when it is not standard', () => {
    const file = (chunk: 'standard' | 'large' | 'largest') => renderPresetFile({ ...base, chunk, modelIds: [] });
    expect(file('standard')).not.toMatch(/batch-size/);
    expect(file('large')).toContain('ubatch-size = 1024\n');
    expect(file('largest')).toContain('ubatch-size = 2048\n');
  });
});

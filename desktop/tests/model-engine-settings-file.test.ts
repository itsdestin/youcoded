// The per-model settings file the local engine reads at startup (models.ini). A defect here is not
// one model failing: it is llama-server exiting at startup with every local model gone. So the
// hostile cases are many. Real renderPresetFile / parseExtraFlags / checkFlagsAgainstBinary; the
// only fake is the spawned engine process.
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
import type { ModelSettings } from '../src/shared/model-manager-types';
import { ARG_ALIASES } from '../src/main/engine/engine-pin';

const DEFAULTS: ModelSettings = { contextLength: null, keepLoaded: false, gpuLayers: 'auto', extraFlags: '' };
const base = { contextSize: 32768, sleepIdleSeconds: 900 };

/** One id's section body as lines, or null when it got no section. */
const section = (file: string, id: string) => parsePresetSections(file).get(id) ?? null;
const render = (modelIds: string[], settings: Record<string, Partial<ModelSettings>>, more: object = {}) =>
  renderPresetFile({ ...base, modelIds, settings: Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, { ...DEFAULTS, ...v }])), ...more } as any);
const flagError = (raw: string) => { const r = parseExtraFlags(raw); return r.ok ? null : r.message; };

describe('what gets written for each model', () => {
  it('writes the engine-wide block first, and leaves out numbers that could not be real', () => {
    expect(renderPresetFile({ ...base, modelIds: [] }).split('\n').slice(0, 3))
      .toEqual(['[*]', 'ctx-size = 32768', 'sleep-idle-seconds = 900']);
    // `ctx-size = NaN` is a std::stoi throw at model load, with a message nobody can act on.
    for (const contextSize of [0, -5, Number.NaN]) {
      const f = renderPresetFile({ contextSize, sleepIdleSeconds: 900, modelIds: [] });
      expect(f).not.toMatch(/ctx-size/);
      expect(f).toMatch(/sleep-idle-seconds = 900/);
    }
  });

  it('gives a section only to a model that was found and has something non-default, with each key only when set', () => {
    const file = render(['present', 'plain', 'm', 'auto'], {
      present: { contextLength: 8192 }, deleted: { contextLength: 4096 }, plain: {},
      m: { contextLength: 16384, keepLoaded: true, gpuLayers: 24, extraFlags: '--temp 0.6' },
      auto: { gpuLayers: 'auto', keepLoaded: true },
    });
    expect(section(file, 'present')).toEqual(['ctx-size = 8192']);
    expect(section(file, 'deleted')).toBeNull();     // a stale section would resurrect a deleted model as an unremovable ghost row
    expect(section(file, 'plain')).toBeNull();
    expect(section(file, 'm')).toEqual(['ctx-size = 16384', 'n-gpu-layers = 24', 'sleep-idle-seconds = -1', 'temperature = 0.6']);
    expect(section(file, 'auto')).toEqual(['sleep-idle-seconds = -1']);   // 'auto' layers writes nothing
    expect(section(render(['m'], { m: { gpuLayers: 999 } }), 'm')).toEqual(['n-gpu-layers = 999']);
    for (const contextLength of [0, -5]) expect(section(render(['m'], { m: { contextLength } }), 'm')).toBeNull();
  });

  it('only reads settings the config really owns — a filename like "constructor" or an inherited entry is no settings', () => {
    expect(section(renderPresetFile({ ...base, modelIds: ['constructor'], settings: {} }), 'constructor')).toBeNull();
    const inherited = Object.create({ ghost: { ...DEFAULTS, contextLength: 4096 } });
    expect(section(renderPresetFile({ ...base, modelIds: ['ghost'], settings: inherited }), 'ghost')).toBeNull();
  });

  it('refuses model names (they are filenames) that would corrupt the file, and keeps writing ones that round-trip', () => {
    for (const id of ['a]b', 'a\nb', ' leading', '\tleading', '']) {
      expect(isWritableSectionName(id), JSON.stringify(id)).toBe(false);
      const file = render([id], { [id]: { contextLength: 4096 } });
      expect(file).not.toContain(`[${id}]`);
      expect(file).not.toContain('4096');
    }
    expect(isWritableSectionName('*')).toBe(false);
    // A second [*] header would RESET the global block.
    expect(render(['*'], { '*': { contextLength: 4096 } }).split('\n').filter((l) => l === '[*]')).toHaveLength(1);
    for (const id of ['a[b', 'a#b', 'a=b', 'a\tb', 'trailing ', 'café-ø']) {
      expect(isWritableSectionName(id), id).toBe(true);
      expect(section(render([id], { [id]: { contextLength: 4096 } }), id)).toEqual(['ctx-size = 4096']);
    }
    // A duplicate header ERASES the first section.
    expect(render(['dup', 'dup'], { dup: { contextLength: 4096 } }).split('\n').filter((l) => l === '[dup]')).toHaveLength(1);
  });

  it('turns speculative decoding on only for models whose file carries the heads, and only when the switch is on', () => {
    const mtp = new Set(['qwen-mtp']);
    const on = (settings: Record<string, Partial<ModelSettings>> = {}, more: object = {}) =>
      render(['qwen-mtp', 'gemma-plain'], settings, { mtpModelIds: mtp, speculative: true, ...more });
    expect(section(on(), 'qwen-mtp')).toEqual(['spec-type = draft-mtp', 'spec-draft-n-max = 3']);
    expect(section(on(), 'gemma-plain')).toBeNull();     // a model without the heads refuses to LOAD with this line
    expect(on()).not.toMatch(/^\[\*\][^[]*spec-/m);
    expect(section(on({}, { speculative: false }), 'qwen-mtp')).toBeNull();
    expect(section(on({ 'qwen-mtp': { extraFlags: '--spec-type ngram-mod' } }), 'qwen-mtp')).toEqual(['spec-type = ngram-mod']);   // the user's own wins
    expect(section(on({ 'qwen-mtp': { contextLength: 65536 } }), 'qwen-mtp')).toEqual(['ctx-size = 65536', 'spec-type = draft-mtp', 'spec-draft-n-max = 3']);
  });

  it('models in added folders get their own section with an absolute path, a projector, and never a corrupting path', () => {
    const b = { contextSize: 4096, sleepIdleSeconds: 900, modelIds: [] as string[] };
    const text = renderPresetFile({ ...b, externalModels: [
      { id: 'Drive-Q4_K_M', path: '/run/media/me/My Drive/ai models/Drive-Q4_K_M.gguf' },
      { id: 'Eye-Q8_0', path: '/mnt/x/Eye-Q8_0.gguf', mmproj: '/mnt/x/mmproj-F16.gguf' },
      { id: 'M', path: '/x/M.gguf', mmproj: '/x/mm#proj.gguf' },       // a bad projector path drops only the projector
      { id: 'a]b', path: '/x/a.gguf' },
    ], settings: { 'Eye-Q8_0': { contextLength: 8192, keepLoaded: true } as any } });
    const s = parsePresetSections(text);
    expect(s.get('Drive-Q4_K_M')).toEqual(['model = /run/media/me/My Drive/ai models/Drive-Q4_K_M.gguf']);
    expect(s.get('Eye-Q8_0')).toEqual(['model = /mnt/x/Eye-Q8_0.gguf', 'mmproj = /mnt/x/mmproj-F16.gguf', 'ctx-size = 8192', 'sleep-idle-seconds = -1']);
    expect(s.get('M')).toEqual(['model = /x/M.gguf']);
    expect(text).not.toContain('a]b');

    for (const bad of ['/x/a#b.gguf', '/x/a;b.gguf', '/x/a\nb.gguf', 'rel/a.gguf', ' /x/a.gguf', '/x/a.gguf ', '/x/a\0.gguf']) {
      expect(isWritablePresetPath(bad), JSON.stringify(bad)).toBe(false);
      expect(renderPresetFile({ ...b, externalModels: [{ id: 'Bad', path: bad }] })).not.toContain('[Bad]');
    }
    const dup = renderPresetFile({ ...b, modelIds: ['Dup'], settings: { Dup: { contextLength: 1000 } as any },
      externalModels: [{ id: 'Dup', path: '/x/Dup.gguf' }, { id: 'Two', path: '/x/Two.gguf' }, { id: 'Two', path: '/y/Two.gguf' }] });
    expect(dup.match(/^\[Dup\]$/gm)).toHaveLength(1);      // the app's own model wins the name
    expect(dup.match(/^\[Two\]$/gm)).toHaveLength(1);
    expect(parsePresetSections(dup).get('Two')).toEqual(['model = /x/Two.gguf']);
  });

  it('leaves a section the running engine already read exactly as it was, with no second model line', () => {
    const held = new Map([['qwen-mtp', ['ctx-size = 8192']]]);
    expect(section(renderPresetFile({ ...base, modelIds: ['qwen-mtp'], mtpModelIds: new Set(['qwen-mtp']), speculative: true, preserve: held }), 'qwen-mtp'))
      .toEqual(['ctx-size = 8192']);
    const heldExt = new Map([['M', ['model = /x/M.gguf', 'ctx-size = 2048']]]);
    const t = renderPresetFile({ ...base, modelIds: [], externalModels: [{ id: 'M', path: '/x/M.gguf' }], settings: { M: { contextLength: 9999 } as any }, preserve: heldExt });
    expect(parsePresetSections(t).get('M')).toEqual(['model = /x/M.gguf', 'ctx-size = 2048']);
  });

  it('drops an extra-flags string that cannot be saved, and a managed option typed there never overrides the controls', () => {
    expect(section(render(['m'], { m: { contextLength: 4096, extraFlags: '--alias a#b' } }), 'm')).toEqual(['ctx-size = 4096']);
    expect(modelSectionEntries({ contextLength: 4096, keepLoaded: false, gpuLayers: 'auto', extraFlags: '--ctx-size 99' }))
      .toEqual([{ key: 'ctx-size', value: '4096' }]);
  });

  describe('on disk', () => {
    let root: string;
    beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-presets-')); });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('creates the engine folder and lands the file whole, via a per-process temp name', () => {
      const target = presetFilePath(root);
      expect(target).toBe(path.join(root, 'engine', 'models.ini'));
      writePresetFile(target, renderPresetFile({ ...base, modelIds: [] }));
      expect(fs.readFileSync(target, 'utf8')).toContain('ctx-size = 32768');
      expect(fs.readdirSync(path.join(root, 'engine'))).toEqual(['models.ini']);   // no half-written leftovers for a reader to catch
      // A directory where the file goes makes only the rename fail, leaving the temp under its real name.
      fs.rmSync(target);
      fs.mkdirSync(target);
      expect(() => writePresetFile(target, 'x')).toThrow();
      expect(fs.existsSync(`${target}.${process.pid}.tmp`)).toBe(true);
    });
  });
});

describe('the extra-flags box', () => {
  it('reads --key value, bare flags, negative numbers, and keeps the last of a repeated option however spelled', () => {
    expect(parseExtraFlags('--temperature 0.6 --flash-attn')).toEqual({ ok: true, entries: [{ key: 'temperature', value: '0.6' }, { key: 'flash-attn', value: '1' }] });
    expect(parseExtraFlags('--n-predict -1')).toEqual({ ok: true, entries: [{ key: 'n-predict', value: '-1' }] });
    expect(parseExtraFlags('--temp 0.6 --temperature 0.9')).toEqual({ ok: true, entries: [{ key: 'temperature', value: '0.9' }] });
  });

  it('rejects input the engine would silently mangle', () => {
    for (const raw of ['0.6', '-c 4096', '--1st 2', '---x 1', '--a.b] 1']) expect(flagError(raw), raw).not.toBeNull();
    // The engine CUTS a value at # or ; without complaint; a control character would corrupt the file.
    const comment = flagError('--chat-template a#b');
    expect(comment).not.toBeNull();
    expect(flagError('--chat-template x;y')).toBe(comment);
    expect(flagError('--chat-template a\u0007b')).not.toBeNull();
    expect(flagError('--chat-template a\u0007b')).not.toBe(comment);
  });

  it('collapses short, long and environment spellings onto one name the file format can hold', () => {
    for (const [raw, key] of [['--c', 'ctx-size'], ['ctx-size', 'ctx-size'], ['LLAMA_ARG_CTX_SIZE', 'ctx-size'], ['--ngl', 'n-gpu-layers'], ['--temp', 'temperature'], ['--nkvo', 'no-kv-offload']]) {
      expect(normaliseArgKey(raw)).toBe(key);
    }
    // If any canonical name were not identifier-shaped, writing it would make the WHOLE file unparseable.
    expect(Object.values(ARG_ALIASES).filter((v) => !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(v))).toEqual([]);
    // The alias table is prototype-less on purpose: `--valueOf` must stay a plain name, not a Function.
    for (const name of ['valueOf', 'constructor', 'toString', 'hasOwnProperty', '__proto__']) expect(normaliseArgKey(`--${name}`)).toBe(name);
    expect(parseExtraFlags('--valueOf 1')).toEqual({ ok: true, entries: [{ key: 'valueOf', value: '1' }] });
  });

  it('refuses every reserved option (also by alias and with no-), each with the explanation for its kind', () => {
    const reasons = new Map<string, number>();
    for (const key of RESERVED_KEYS) {
      expect(isReservedKey(key)).toBe(true);
      const reason = reservedReason(key);
      expect(reason, key).not.toBeNull();
      reasons.set(reason!, (reasons.get(reason!) ?? 0) + 1);
    }
    // A count per kind, so the list cannot quietly shrink (each entry is a real llama-server option).
    expect(Object.fromEntries(reasons)).toEqual({
      controls: 3, managed: 8, 'engine-wide': 2, network: 18, remote: 1, writes: 4, runs: 6, exposes: 3, connection: 2,
    });
    // The explanation is the part after the typed name; it depends on the KIND of option, never on the spelling.
    const why = (raw: string) => flagError(raw)!.replace(/^.*? is /, '');
    expect(why('--ctx-size 8192')).toBe(why('--c 8192'));
    expect(why('--ctx-size 8192')).toBe(why('--ngl 20'));
    expect(why('--cache-type-k f16')).toBe(why('--ctk f16'));
    expect(why('--hf-repo u/x-GGUF')).toBe(why('--hfd u/x-GGUF'));
    const kinds = ['--ctx-size 8192', '--host 0.0.0.0', '--cache-type-k f16', '--hf-repo u/x-GGUF', '--rpc 10.0.0.5:50052',
      '--log-prompts-dir /tmp/p', '--tools all', '--media-path /home/me', '--api-prefix /x'];
    expect(new Set(kinds.map(why)).size).toBe(kinds.length);
    for (const raw of ['--model-url https://example.com/x.gguf', '--gpt-oss-20b-default', '--m /tmp/x.gguf', '--alias x']) expect(flagError(raw), raw).not.toBeNull();
  });

  it('a negated spelling is described as its own thing, never as doing what its positive does', () => {
    expect(reservedMatch('agent')).toEqual({ reason: 'runs', viaNegation: false });
    expect(reservedMatch('no-agent')).toEqual({ reason: 'runs', viaNegation: true });
    expect(reservedMatch('no-mmproj-auto')).toBeNull();
    const why = (raw: string) => flagError(raw)!.replace(/^.*? is /, '');
    for (const raw of ['--no-agent', '--no-ui-mcp-proxy', '--no-host']) {
      expect(flagError(raw), raw).not.toBeNull();
      expect(why(raw), raw).not.toBe(why(raw.replace('--no-', '--')));
    }
    expect(why('--no-agent')).toBe(why('--no-host'));     // one shared "YouCoded decides this" explanation
    // Options that merely START with "no-" are their own keys and stay allowed.
    expect(parseExtraFlags('--no-mmap')).toEqual({ ok: true, entries: [{ key: 'no-mmap', value: '1' }] });
    expect(parseExtraFlags('--nkvo')).toEqual({ ok: true, entries: [{ key: 'no-kv-offload', value: '1' }] });
    expect(parseExtraFlags('--no-mmproj')).toEqual({ ok: true, entries: [{ key: 'no-mmproj-auto', value: '1' }] });
  });

  it('still allows options that only read one local file the person named', () => {
    for (const raw of ['--lora /tmp/a.gguf', '--control-vector /tmp/v.gguf', '--spec-draft-model /tmp/d.gguf', '--chat-template-file /tmp/t.jinja',
      '--grammar-file /tmp/g.gbnf', '--json-schema-file /tmp/s.json', '--lookup-cache-static /tmp/l.bin', '--offline']) {
      expect(parseExtraFlags(raw).ok, raw).toBe(true);
    }
  });
});

// A stand-in for the spawned llama-server: exactly the surface the check uses.
class FakeChild extends EventEmitter {
  stderr = new EventEmitter();
  signals: string[] = [];
  exitCode: number | null = null;
  signalCode: string | null = null;
  kill(signal?: string): boolean {
    this.signals.push(signal ?? 'SIGTERM');
    this.signalCode = signal ?? 'SIGTERM';
    setTimeout(() => this.emit('exit', null), 0);   // a real child ends when killed
    return true;
  }
}

describe('asking the engine binary whether an extra flag is real', () => {
  const entries = [{ key: 'not-a-real-flag', value: '7' }];
  function run(drive: (child: FakeChild) => void, extra: Record<string, unknown> = {}) {
    const child = new FakeChild();
    let ini = '';
    // The check file is deleted when the promise settles, so read it while the "process" starts.
    const spawnImpl = vi.fn((_bin: string, args: string[]) => {
      ini = fs.readFileSync(args[args.indexOf('--models-preset') + 1], 'utf8');
      return child;
    }) as any;
    const promise = checkFlagsAgainstBinary({ binaryPath: '/fake/llama-server', modelId: 'gemma-4-E2B-it-Q8_0', entries, spawnImpl, timeoutMs: 50, ...extra });
    const spawned = vi.waitFor(() => expect(spawnImpl).toHaveBeenCalled()).then(() => drive(child));
    return { promise, child, spawnImpl, spawned, ini: () => ini };
  }

  it('rejects on a non-zero exit quoting the engine, and takes the LAST error line without the log prefix', async () => {
    const stderr = [
      '0.00.049.485 I srv   load_models: Loaded 0 cached model presets',
      '0.00.049.900 E srv   load_models: failed to load model preset',
      "0.00.050.247 E srv  llama_server: option 'not-a-real-flag' not recognized in preset 'x'",
      '0.00.050.900 I srv    operator(): cleaning up before exit...',
    ].join('\n');
    const { promise } = run((c) => { c.stderr.emit('data', stderr + '\n'); c.emit('exit', 1); });
    await expect(promise).resolves.toEqual({ ok: false, message: "option 'not-a-real-flag' not recognized in preset 'x'" });
    expect(engineErrorLine('0.00.050.247 E srv  llama_server: boom', 1)).toBe('boom');
    expect(engineErrorLine('', 3)).toMatch(/3/);          // says only what it knows when the engine said nothing
  });

  it('accepts the instant the engine says it is listening (not when the timeout runs out) and stops the process', async () => {
    // Timeout 10 s and a SYNCHRONOUS check right after: only the early-accept branch can have signalled by then.
    const { promise, child, spawned } = run((c) => c.stderr.emit('data', '0.00.045.005 I srv  llama_server: listening on http://127.0.0.1:9317\n'), { timeoutMs: 10_000 });
    await spawned;
    expect(child.signals).toEqual(['SIGTERM']);
    await expect(promise).resolves.toEqual({ ok: true });
  });

  it('escalates to SIGKILL rather than leave an orphan holding the deleted temp folder', async () => {
    const child = new FakeChild();
    child.kill = function (signal?: string) { this.signals.push(signal ?? 'SIGTERM'); return true; };   // ignores TERM
    const spawnImpl = vi.fn(() => child) as any;
    await expect(checkFlagsAgainstBinary({ binaryPath: '/fake/llama-server', modelId: 'm', entries, spawnImpl, timeoutMs: 10, killGraceMs: 20 }))
      .resolves.toEqual({ ok: true });
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('never rejects for a verdict it did not reach: our own kill, a spawn error, silence, or nothing to check', async () => {
    await expect(run((c) => c.emit('exit', null)).promise).resolves.toEqual({ ok: true });
    await expect(run((c) => c.emit('error', new Error('ENOENT'))).promise).resolves.toEqual({ ok: true });
    await expect(run(() => { /* silence until the timeout */ }).promise).resolves.toEqual({ ok: true });
    const spawnImpl = vi.fn();
    await expect(checkFlagsAgainstBinary({ binaryPath: '/fake/llama-server', modelId: 'm', entries: [], spawnImpl: spawnImpl as any })).resolves.toEqual({ ok: true });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("checks under the model's own name, or a neutral one when that name cannot be a section", async () => {
    const own = run((c) => c.emit('exit', 1), { modelId: 'tiny-model-Q4' });
    await own.promise;
    expect(own.ini().split('\n')[0]).toBe('[tiny-model-Q4]');
    const odd = run((c) => c.emit('exit', 1), { modelId: 'a]b' });
    await odd.promise;
    expect(odd.ini().split('\n')[0]).toBe('[model]');       // else a perfectly good --temp is blamed on the check file itself
    expect(odd.ini()).toContain('not-a-real-flag = 7');
  });
});

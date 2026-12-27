// Local Engine Settings (#388) cases, kept when the file they lived in was rebuilt as scenario files.
// Guards for the router's per-model settings file. A defect here is llama-server exiting 1 at startup, with every local
// model gone and no explanation, hence the many hostile cases.
// Before deleting a guard that "looks redundant": NaN context length and the alias table's prototype hazard are each
// defended TWICE, so breaking one half stays green; the `claimed` set in `modelSectionEntries` and the `INI_KEY_RE`
// branch are unreachable by test.
// The INI grammar was measured on the pinned llama.cpp; test-engine/probe-presets.mjs re-proves it on a real engine.
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import {
  renderPresetFile, parseExtraFlags, 
  modelSectionEntries, checkFlagsAgainstBinary, reservedReason, 
  RESERVED_KEYS,
} from '../src/main/engine/model-presets';
import { DEFAULT_MODEL_FIELDS, type ModelSettings } from '../src/shared/model-manager-types';

const base = { contextSize: 32768, sleepIdleSeconds: 900 };


describe('model-presets — the extra-flag tokeniser', () => {
  it('turns --key value into key = value and a bare --key into key = 1', () => {
    const r = parseExtraFlags('--mirostat 2 --flash-attn');
    expect(r).toEqual({ ok: true, entries: [{ key: 'mirostat', value: '2' }, { key: 'flash-attn', value: '1' }] });
  });

  it('keeps the last value when the same option is typed twice, however it is spelled', () => {
    const r = parseExtraFlags('--predict 5 --n-predict 9');
    expect(r).toEqual({ ok: true, entries: [{ key: 'n-predict', value: '9' }] });
  });
});

describe('model-presets — alias normalisation and the reserved list', () => {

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

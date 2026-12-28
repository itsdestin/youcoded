import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeHome } from '../src/main/native-home';
import {
  readEngineConfig, updateEngineConfig, updateEngineSettings, defaultCacheDir,
  modelSettingsFor, DEFAULT_CONTEXT_SIZE, DEFAULT_MODEL_SETTINGS, updateModelFolders, migrateExtraFlags,
} from '../src/main/engine/engine-config';
import { DEFAULT_MODEL_FIELDS } from '../src/shared/model-manager-types';
import { DEFAULT_ENGINE_SPEED, type EngineBackend } from '../src/shared/engine-types';

// An exhaustive Record, so adding an EngineBackend without adding it to engine-config's allowlist fails to
// COMPILE; otherwise the choice silently reverts on the next launch.
const EVERY_BACKEND: Record<EngineBackend, true> = {
  vulkan: true, cpu: true, metal: true, cuda: true, rocm: true,
};

let root: string;
let home: NativeHome;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-config-'));
  home = new NativeHome(root);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('engine-config', () => {
  it('returns platform defaults when config.json is absent', () => {
    const cfg = readEngineConfig(home);
    expect(cfg.cacheDir).toBe(defaultCacheDir());
    expect(cfg.backend).toBeNull();
    expect(cfg.contextSize).toBe(DEFAULT_CONTEXT_SIZE);
  });

  it('round-trips a partial update without touching other config.json keys', async () => {
    await home.writeJson('config.json', { v: 1, somethingElse: { keep: true } });
    await updateEngineConfig(home, { backend: 'cpu' });
    const cfg = readEngineConfig(home);
    expect(cfg.backend).toBe('cpu');
    expect(cfg.cacheDir).toBe(defaultCacheDir()); // untouched fields stay default
    const raw = home.readJson('config.json') as any;
    expect(raw.somethingElse).toEqual({ keep: true }); // sibling keys survive
  });

  it('round-trips every backend the app can install, ROCm included', async () => {
    for (const backend of Object.keys(EVERY_BACKEND) as EngineBackend[]) {
      await updateEngineConfig(home, { backend });
      expect(readEngineConfig(home).backend).toBe(backend);
    }
  });

  it('ignores malformed engine values (wrong types) and falls back to defaults', async () => {
    await home.writeJson('config.json', { v: 1, engine: { cacheDir: 42, backend: 'quantum', contextSize: -5 } });
    const cfg = readEngineConfig(home);
    expect(cfg.cacheDir).toBe(defaultCacheDir());
    expect(cfg.backend).toBeNull();
    expect(cfg.contextSize).toBe(DEFAULT_CONTEXT_SIZE);
  });
});

// ---------------------------------------------------------------------------
// engine.speed and per-model settings. THE RULE: an absent key means default behaviour (old, hand-edited and
// fresh files alike).
// ---------------------------------------------------------------------------
describe('engine.speed', () => {
  it('is speculative ON and cache compression OFF when nothing has ever been saved', () => {
    expect(readEngineConfig(home).speed).toEqual({ speculative: true, compress: 'off', sleepIdleMinutes: 15, chunk: 'standard', parallel: null, threads: null, device: null });
  });

  it('a saved switch keeps the OTHER one at its default rather than changing it too', async () => {
    await updateEngineSettings(home, { speed: { speculative: false } });
    expect(readEngineConfig(home).speed).toEqual({ speculative: false, compress: 'off', sleepIdleMinutes: 15, chunk: 'standard', parallel: null, threads: null, device: null });
    // …and the same the other way round, from the file this time.
    await updateEngineSettings(home, { speed: { compress: 'half' } });
    expect(readEngineConfig(home).speed).toEqual({ speculative: false, compress: 'half', sleepIdleMinutes: 15, chunk: 'standard', parallel: null, threads: null, device: null });
  });

  it('saving one switch does not write the other one\'s default into the file', async () => {
    // A default frozen into the file could never follow a later change of default.
    await updateEngineSettings(home, { speed: { speculative: false } });
    expect((home.readJson('config.json') as any).engine.speed).toEqual({ speculative: false });
  });

  it('a partial write does not replace the whole object on disk', async () => {
    await updateEngineSettings(home, { speed: { speculative: false, compress: 'off' } });
    await updateEngineSettings(home, { speed: { speculative: true } });
    // Read the RAW file, not the defaulting reader: a reader that fills in a
    // missing key would hide the very loss this checks for.
    expect((home.readJson('config.json') as any).engine.speed)
      .toEqual({ speculative: true, compress: 'off' });
  });

  it('a switch written as something other than true/false reads as its default', async () => {
    await home.writeJson('config.json', { v: 1, engine: { speed: { speculative: 'yes', compress: 1 } } });
    expect(readEngineConfig(home).speed).toEqual({ speculative: true, compress: 'off', sleepIdleMinutes: 15, chunk: 'standard', parallel: null, threads: null, device: null });
    await home.writeJson('config.json', { v: 1, engine: { speed: 'fast' } });
    expect(readEngineConfig(home).speed).toEqual({ speculative: true, compress: 'off', sleepIdleMinutes: 15, chunk: 'standard', parallel: null, threads: null, device: null });
  });

  it('leaves the context length and cache dir alone', async () => {
    await updateEngineConfig(home, { contextSize: 65_536, cacheDir: '/models' });
    await updateEngineSettings(home, { speed: { compress: 'off' } });
    const cfg = readEngineConfig(home);
    expect(cfg.contextSize).toBe(65_536);
    expect(cfg.cacheDir).toBe('/models');
  });
});

describe('engine.models — per-model settings', () => {
  it('is empty when nothing has been configured', () => {
    expect(readEngineConfig(home).models).toEqual({});
  });

  it('round-trips one model\'s full settings', async () => {
    await updateEngineConfig(home, {
      models: {
        'gemma-4-E2B-it-Q8_0': {
          ...DEFAULT_MODEL_FIELDS,
          contextLength: 16_384,
          keepLoaded: true,
          gpuLayers: 24,
          extraFlags: '--temp 0.6',
          memoryWarningDismissed: { at: 1_757_000_000_000, contextLength: 16_384 },
        },
      },
    });
    expect(readEngineConfig(home).models['gemma-4-E2B-it-Q8_0']).toEqual({
      ...DEFAULT_MODEL_FIELDS,
      contextLength: 16_384,
      keepLoaded: true,
      gpuLayers: 24,
      extraFlags: '--temp 0.6',
      memoryWarningDismissed: { at: 1_757_000_000_000, contextLength: 16_384 },
    });
  });

  it('fills every missing key of a half-written entry with the untouched-model default', async () => {
    await home.writeJson('config.json', { v: 1, engine: { models: { 'half-written': { contextLength: 8_192 } } } });
    // The whole object, not one field: a default that quietly became `true`
    // (keep loaded) or a number (gpu layers) changes how the engine runs.
    expect(readEngineConfig(home).models['half-written']).toEqual({
      ...DEFAULT_MODEL_FIELDS,
      contextLength: 8_192,
      keepLoaded: false,
      gpuLayers: 'auto',
      extraFlags: '',
      memoryWarningDismissed: null,
    });
  });

  it('modelSettingsFor answers defaults for a model that has no entry at all', () => {
    expect(modelSettingsFor(readEngineConfig(home).models, 'never-configured')).toEqual(DEFAULT_MODEL_SETTINGS);
    expect(modelSettingsFor(null, 'never-configured')).toEqual(DEFAULT_MODEL_SETTINGS);
    expect(modelSettingsFor({ x: 'nonsense' }, 'x')).toEqual(DEFAULT_MODEL_SETTINGS);
  });

  it('drops values the engine could not run', async () => {
    await home.writeJson('config.json', {
      v: 1,
      engine: {
        models: {
          bad: { contextLength: -5, keepLoaded: 'yes', gpuLayers: 'all', extraFlags: 7 },
        },
      },
    });
    expect(readEngineConfig(home).models.bad).toEqual(DEFAULT_MODEL_SETTINGS);
  });

  it('a dismissal WITHOUT the context length it was made at is no dismissal', async () => {
    await home.writeJson('config.json', {
      v: 1,
      engine: {
        models: {
          // A bare timestamp — the shape this field deliberately is NOT. It
          // cannot answer "is this the same context length as when they said
          // don't warn me?", so it must not count as an answer.
          'bare-timestamp': { memoryWarningDismissed: 1_757_000_000_000 },
          'no-length': { memoryWarningDismissed: { at: 1_757_000_000_000 } },
          'no-time': { memoryWarningDismissed: { contextLength: 32_768 } },
        },
      },
    });
    const models = readEngineConfig(home).models;
    expect(models['bare-timestamp'].memoryWarningDismissed).toBeNull();
    expect(models['no-length'].memoryWarningDismissed).toBeNull();
    expect(models['no-time'].memoryWarningDismissed).toBeNull();
  });

  it('carries pendingApply only when it is really set', async () => {
    await home.writeJson('config.json', {
      v: 1,
      engine: { models: { waiting: { pendingApply: true }, done: { pendingApply: false } } },
    });
    const models = readEngineConfig(home).models;
    expect(models.waiting.pendingApply).toBe(true);
    expect(models.done.pendingApply).toBeUndefined();
  });
});

describe('engine-config: model folders (card #333)', () => {
  const row = { id: 'A-Q4_K_M', sizeBytes: 5, quant: 'Q4_K_M', quantDescription: null, parts: 1, status: 'complete', partsPresent: 1, totalSizeBytes: null, repo: null, vision: 'none', visionBytes: null, files: [{ name: 'A-Q4_K_M.gguf', sizeBytes: 5 }] } as any;

  it('reads no folders and "This computer" as the download folder when nothing was ever added', () => {
    const cfg = readEngineConfig(home);
    expect(cfg.modelFolders).toEqual([]);
    expect(cfg.downloadFolder).toBeNull();
  });

  it('keeps the added folders in the order added, with what was last seen in each, and the download choice', async () => {
    await updateModelFolders(home, () => ({
      folders: [{ path: '/m/b', name: 'B', seen: [row] }, { path: '/m/a', name: 'A', seen: [] }],
      downloadFolder: '/m/a',
    }));
    const cfg = readEngineConfig(home);
    expect(cfg.modelFolders.map((f) => f.path)).toEqual(['/m/b', '/m/a']);
    expect(cfg.modelFolders[0].seen).toEqual([row]);
    expect(cfg.downloadFolder).toBe('/m/a');
  });

  it('drops relative, duplicate and own-folder entries, and a download folder that is not in the list', async () => {
    await home.writeJson('config.json', { v: 1, engine: {
      cacheDir: '/own',
      modelFolders: [{ path: 'relative/dir', name: 'x' }, { path: '/own', name: 'own' }, { path: '/ok', name: 'Ok' }, { path: '/ok', name: 'Again' }, 'junk', null],
      downloadFolder: '/not-listed',
    } });
    const cfg = readEngineConfig(home);
    expect(cfg.modelFolders.map((f) => f.path)).toEqual(['/ok']);
    expect(cfg.downloadFolder).toBeNull();
  });

  it('rebuilds each remembered row field by field, so a hand-edited bad value never reaches the list', async () => {
    await home.writeJson('config.json', { v: 1, engine: { modelFolders: [{ path: '/m', name: 'M', seen: [
      { id: 'Good', sizeBytes: 3, status: 'bogus', parts: -2, files: [{ name: 'a.gguf', sizeBytes: 3 }, { name: 5 }] },
      { id: '', sizeBytes: 1 }, { id: 'NoSize' }, 'x',
    ] }] } });
    const [f] = readEngineConfig(home).modelFolders;
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ id: 'Good', status: 'complete', parts: 1, vision: 'none', files: [{ name: 'a.gguf', sizeBytes: 3 }] });
  });

  it('changes the list without touching the engine\'s other settings or other config keys', async () => {
    await home.writeJson('config.json', { v: 1, other: { keep: 1 }, engine: { backend: 'cpu', contextSize: 4096, models: { M: { keepLoaded: true } } } });
    await updateModelFolders(home, (c) => ({ folders: [...c.folders, { path: '/m', name: 'M', seen: [] }], downloadFolder: c.downloadFolder }));
    const raw = home.readJson('config.json') as any;
    expect(raw.other).toEqual({ keep: 1 });
    expect(raw.engine.backend).toBe('cpu');
    expect(raw.engine.contextSize).toBe(4096);
    expect(raw.engine.models.M.keepLoaded).toBe(true);
    expect(raw.engine.modelFolders).toHaveLength(1);
  });

  it('two changes made at once both land (merged inside the lock)', async () => {
    await Promise.all(['/m/1', '/m/2', '/m/3'].map((p) => updateModelFolders(home, (c) => ({ folders: [...c.folders, { path: p, name: p, seen: [] }], downloadFolder: c.downloadFolder }))));
    expect(readEngineConfig(home).modelFolders).toHaveLength(3);
  });
});

describe('new settings fields', () => {
  it('reads an out-of-range or wrong-type value as its default', async () => {
    await home.writeJson('config.json', { v: 1, engine: {
      speed: { compress: 'all', sleepIdleMinutes: 7, chunk: 'huge', parallel: 0, threads: -1, device: 4 },
      models: { m: { draftAhead: 999, expertsOnCpu: 'yes', temperature: -1, topK: 1.5, topP: 2, minP: 'x', repeatPenalty: 99 } },
    } });
    const cfg = readEngineConfig(home);
    expect(cfg.speed).toEqual(DEFAULT_ENGINE_SPEED);
    expect(cfg.models.m).toEqual(DEFAULT_MODEL_SETTINGS);
  });

  it('moves a typed flag into its field once, and never drops one it cannot use', async () => {
    await home.writeJson('config.json', { v: 1, engine: { models: {
      m: { extraFlags: '--temp 0.5 --top-p 7 --mlock' },
    } } });
    const none = () => ({ draftAhead: false, experts: false });
    await migrateExtraFlags(home, none);
    const once = readEngineConfig(home).models.m;
    expect(once.temperature).toBe(0.5);
    expect(once.topP).toBeNull();
    expect(once.extraFlags).toBe('--top-p 7 --mlock');
    await migrateExtraFlags(home, none);
    expect(readEngineConfig(home).models.m).toEqual(once);
  });

  it('leaves --cpu-moe in the text box of a model that has no switch for it', async () => {
    await home.writeJson('config.json', { v: 1, engine: { models: { m: { extraFlags: '--cpu-moe' } } } });
    await migrateExtraFlags(home, () => ({ draftAhead: false, experts: false }));
    expect(readEngineConfig(home).models.m).toMatchObject({ extraFlags: '--cpu-moe', expertsOnCpu: false });
    await migrateExtraFlags(home, () => ({ draftAhead: false, experts: true }));
    expect(readEngineConfig(home).models.m).toMatchObject({ extraFlags: '', expertsOnCpu: true });
  });
});

// EngineManager with the real child_process (install/update, backends, devices, downloads, context window).
// engine-manager-router.test.ts mocks spawn file-wide, hence the split.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeHome } from '../src/main/native-home';
import {
  EngineManager, selectInstallAsset, resolveEffectiveContext,
} from '../src/main/engine/engine-manager';
import { backendDeviceRefusal, isDeviceClassLoadError, smallestCompleteModel, routerErrorText } from '../src/main/engine/backend-switch-rules';
import { EngineAcquisition, EngineInstallDeferred } from '../src/main/engine/engine-acquisition';
import { ENGINE_VERSION } from '../src/main/engine/engine-pin';
import { updateEngineConfig, readEngineConfig, updateModelSettings } from '../src/main/engine/engine-config';
import { presetFilePath } from '../src/main/engine/model-presets';
import { T, buildGguf } from './helpers/gguf-fixture';
import { ModelFolderIndex } from '../src/main/engine/model-folders';

// The real ROCm prerequisite reading asks THIS machine; both row states must be drivable.
const prereqState = vi.hoisted(() => ({ satisfied: true }));
vi.mock('../src/main/engine/rocm-prereqs', () => ({
  checkRocmPrereqs: () => ({
    backend: 'rocm', satisfied: prereqState.satisfied, distro: 'Arch Linux',
    command: prereqState.satisfied ? null : 'sudo pacman -S --needed rocm-hip-runtime hipblas rocblas',
    docsUrl: 'https://rocm.docs.amd.com/', explainer: 'AMD\'s software for its graphics chips.',
  }),
}));

// The manifest backfill would look up Hugging Face for every manifest-less model (network, 45s each offline).
// Only the DEFAULT lookups are replaced; manifest-backfill.test.ts covers its behaviour.
vi.mock('../src/main/models/manifest-backfill', async (importActual) => ({
  ...(await importActual<typeof import('../src/main/models/manifest-backfill')>()),
  defaultBackfillLookups: () => ({
    curated: async () => [],
    search: async () => { throw new Error('the engine-manager suite must not reach the network'); },
    quantOptions: async () => { throw new Error('the engine-manager suite must not reach the network'); },
    now: () => 0,
  }),
}));

describe('the failure this unblocks', () => {
  it('64k is enough for the ROADMAP-sized read that died at a phantom 32k', () => {
    // 100_000 chars of tool output ~= 25_000 tokens, plus a ~6_000-token system
    // prompt. Comfortable inside 64k; over budget against 32_768 once the
    // reserved output allowance is subtracted.
    const toolTokens = Math.ceil(100_000 / 4);
    const systemTokens = 6_000;
    const budget = (ctx: number) => ctx - 4_096 - 1_024;   // fitToContext's reservation

    expect(toolTokens + systemTokens).toBeGreaterThan(budget(32_768));   // what happened
    expect(toolTokens + systemTokens).toBeLessThan(budget(64_000));      // what should have
  });
});

// ---------------------------------------------------------------------------
// Router-mode /props reports a literal `"n_ctx": 0`, so `loaded ?? configured` does NOT fall back. These
// drive the expression that computes the value, not an assumed one.
// ---------------------------------------------------------------------------
describe('resolveEffectiveContext — what /props actually sends', () => {
  it('falls back on a literal 0 — the exact router-mode reading', () => {
    // {"model_path":"none","n_ctx":0} with -c 128000 configured.
    expect(resolveEffectiveContext(0, 128_000)).toBe(128_000);
  });

  it('falls back on null/undefined too', () => {
    expect(resolveEffectiveContext(null, 128_000)).toBe(128_000);
    expect(resolveEffectiveContext(undefined, 128_000)).toBe(128_000);
  });

  it('treats a negative or non-numeric reading as unknown, not as a window', () => {
    expect(resolveEffectiveContext(-1, 64_000)).toBe(64_000);
    expect(resolveEffectiveContext('64000', 64_000)).toBe(64_000);
    expect(resolveEffectiveContext(NaN, 64_000)).toBe(64_000);
  });

  it('a REAL live reading still wins over the configured value', () => {
    // The server clamped our -c down for VRAM: believe the server.
    expect(resolveEffectiveContext(8_192, 128_000)).toBe(8_192);
  });

  it('with nothing known at all, the conservative default stands', () => {
    expect(resolveEffectiveContext(0, null)).toBe(32_768);
  });
});

// Everything below plants files in a temp home, so each section owns its
// temp directories and hooks inside its describe.
describe('EngineManager — on a temp home', () => {
  let root: string;
  let userData: string;
  let home: NativeHome;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-mgr-'));
    userData = path.join(root, 'userData');
    home = new NativeHome(root);
  });
  // WHY maxRetries: a background write the manager started (drive scans, status
  // files) can land after the test ends; a bare rmSync then throws ENOTEMPTY into
  // a passing test under load (test-suite-hygiene → teardown retries).
  afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));

  /** Plant a fake usable install so status()/hook tests need no download. */
  function plantInstall(backend = 'cpu') {
    const dir = path.join(userData, 'engine', `${ENGINE_VERSION}-${backend}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'llama-server.exe'), 'fake');
    fs.writeFileSync(path.join(dir, '.complete'),
      JSON.stringify({ version: ENGINE_VERSION, backend, binaryRelPath: 'llama-server.exe' }));
  }

  describe('EngineManager — MTP drafting is turned on per model, from the model file', () => {
    // WHY from the file: `--spec-type draft-mtp` makes a model WITHOUT the heads
    // refuse to load, and the same family ships with and without them.
    async function plantFiles() {
      const cacheDir = path.join(root, 'cache');
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'qwen-heads-Q8_0.gguf'), buildGguf([
        { key: 'general.architecture', type: T.string, value: 'qwen35' },
        { key: 'qwen35.block_count', type: T.u32, value: 65 },
        { key: 'qwen35.nextn_predict_layers', type: T.u32, value: 1 },
      ]));
      // Heads on a mixture of experts: gets MTP too (Qwen4-35B-A3B measured a large writing gain).
      fs.writeFileSync(path.join(cacheDir, 'qwen-moe-heads-Q6_K.gguf'), buildGguf([
        { key: 'general.architecture', type: T.string, value: 'qwen35moe' },
        { key: 'qwen35moe.block_count', type: T.u32, value: 41 },
        { key: 'qwen35moe.nextn_predict_layers', type: T.u32, value: 1 },
        { key: 'qwen35moe.expert_count', type: T.u32, value: 256 },
      ]));
      fs.writeFileSync(path.join(cacheDir, 'gemma-plain-Q8_0.gguf'), buildGguf([
        { key: 'general.architecture', type: T.string, value: 'gemma4' },
        { key: 'gemma4.block_count', type: T.u32, value: 35 },
      ]));
      await updateEngineConfig(home, { cacheDir });
    }
    const presetText = () => fs.readFileSync(presetFilePath(home.root), 'utf8');

    it('writes MTP into the section of every model with heads, mixture-of-experts included, and not for a plain model', async () => {
      await plantFiles();
      const mgr = new EngineManager(home, userData, 9999, {});
      await (mgr as any).refreshMtpModels();
      (mgr as any).writeModelPresets();
      const file = presetText();
      expect(file).toMatch(/\[qwen-heads-Q8_0\]\nspec-type = draft-mtp\nspec-draft-n-max = 3/);
      expect(file).not.toMatch(/\[gemma-plain-Q8_0\]/);
      expect(file).toMatch(/\[qwen-moe-heads-Q6_K\]\nspec-type = draft-mtp\nspec-draft-n-max = 3/);
      expect([...(mgr as any).spawnConfig().mtpModelIds].sort()).toEqual(['qwen-heads-Q8_0', 'qwen-moe-heads-Q6_K']);
    });

    it('reads the heads from the FIRST part of a model downloaded in parts', async () => {
      // A split model's description and heads are in part 1 only (followers hold weights).
      const cacheDir = path.join(root, 'cache');
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'qwen-split-UD-Q4_K_XL-00001-of-00002.gguf'), buildGguf([
        { key: 'general.architecture', type: T.string, value: 'qwen35moe' },
        { key: 'qwen35moe.block_count', type: T.u32, value: 41 },
        { key: 'qwen35moe.nextn_predict_layers', type: T.u32, value: 1 },
      ]));
      fs.writeFileSync(path.join(cacheDir, 'qwen-split-UD-Q4_K_XL-00002-of-00002.gguf'), buildGguf([
        { key: 'split.no', type: T.u32, value: 1 },
        { key: 'split.count', type: T.u32, value: 2 },
      ]));
      await updateEngineConfig(home, { cacheDir });
      const mgr = new EngineManager(home, userData, 9999, {});
      await (mgr as any).refreshMtpModels();
      (mgr as any).writeModelPresets();
      expect([...(mgr as any).spawnConfig().mtpModelIds])
        .toEqual(['qwen-split-UD-Q4_K_XL-00001-of-00002']);
      expect(presetText()).toMatch(/\[qwen-split-UD-Q4_K_XL-00001-of-00002\]\nspec-type = draft-mtp\nspec-draft-n-max = 3/);
    });

    it('finds the heads of a model that sits in a folder whose name is not its file name', async () => {
      // The router names a folder's model by the FOLDER, so the path must come from the scan, not be rebuilt
      // as `<folder>/<id>.gguf`, or MTP goes silently off.
      const cacheDir = path.join(root, 'cache');
      const folder = path.join(cacheDir, 'my-qwen4');
      fs.mkdirSync(folder, { recursive: true });
      const withHeads = buildGguf([
        { key: 'general.architecture', type: T.string, value: 'qwen35moe' },
        { key: 'qwen35moe.block_count', type: T.u32, value: 41 },
        { key: 'qwen35moe.nextn_predict_layers', type: T.u32, value: 1 },
      ]);
      fs.writeFileSync(path.join(folder, 'Qwen4-UD-Q4_K_XL-00001-of-00002.gguf'), withHeads);
      fs.writeFileSync(path.join(folder, 'Qwen4-UD-Q4_K_XL-00002-of-00002.gguf'), buildGguf([
        { key: 'split.no', type: T.u32, value: 1 },
      ]));
      // And a single file in a folder of another name.
      fs.mkdirSync(path.join(cacheDir, 'my-dense'), { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'my-dense', 'Dense-Q8_0.gguf'), withHeads);
      await updateEngineConfig(home, { cacheDir });
      const mgr = new EngineManager(home, userData, 9999, {});
      await (mgr as any).refreshMtpModels();
      expect([...(mgr as any).spawnConfig().mtpModelIds].sort()).toEqual(['my-dense', 'my-qwen4']);
    });

    it('writes no MTP for a model it was remembered to stop from loading on this computer', async () => {
      await plantFiles();
      await updateModelSettings(home, 'qwen-heads-Q8_0', { noMtp: true });
      const mgr = new EngineManager(home, userData, 9999, {});
      await (mgr as any).refreshMtpModels();
      (mgr as any).writeModelPresets();
      expect(presetText()).not.toMatch(/\[qwen-heads-Q8_0\]/);
      // The other model with heads is unaffected: the memory is per model.
      expect((mgr as any).spawnConfig().mtpModelIds).toEqual(['qwen-moe-heads-Q6_K']);
      expect(presetText()).not.toMatch(/noMtp|no-mtp/i);   // the memory never reaches the engine's file
    });

    it('writes no MTP when Speculative decoding is switched off', async () => {
      await plantFiles();
      const mgr = new EngineManager(home, userData, 9999, {});
      await mgr.setConfig({ speed: { speculative: false } });
      await (mgr as any).refreshMtpModels();
      (mgr as any).writeModelPresets();
      expect(presetText()).not.toMatch(/spec-type/);
    });
  });

  describe.skipIf(process.platform === 'win32')('EngineManager — the device-list backfill reaches the UI', () => {
    it('emits status-changed once acquisition fills in a pre-feature marker', async () => {
      // status() is pull-only; without this push an older install keeps showing the wrong "runs on" line.
      // Also guards the third EngineAcquisition constructor argument.
      const dir = path.join(userData, 'engine', `${ENGINE_VERSION}-cpu`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'llama-server'),
        "#!/bin/sh\ncat <<'EOF'\nAvailable devices:\n  Vulkan0: AMD Radeon 8060S Graphics (RADV STRIX_HALO) (86016 MiB, 83660 MiB free)\nEOF\n",
        { mode: 0o755 });
      fs.writeFileSync(path.join(dir, '.complete'),
        JSON.stringify({ version: ENGINE_VERSION, backend: 'cpu', binaryRelPath: 'llama-server' }));

      const mgr = new EngineManager(home, userData, 9999, {
        // The chip probe pushes 'status-changed' too; parking it on a never-settling promise means a push here
        // IS the backfill's.
        probeChip: () => new Promise(() => { /* never settles */ }),
      });
      let changed = 0;
      mgr.on('status-changed', () => { changed++; });
      expect(mgr.status().installed).toBe(true);   // starts the backfill
      await vi.waitFor(() => { expect(changed).toBeGreaterThan(0); });
      expect(JSON.parse(fs.readFileSync(path.join(dir, '.complete'), 'utf8')).devices[0].totalMiB).toBe(86016);
    });
  });

  describe('selectInstallAsset (Fix: platforms without the preferred backend)', () => {
    it('falls back to CPU when the preferred backend has no asset for this platform/arch (win arm64)', () => {
      const sel = selectInstallAsset('win32', 'arm64', 'vulkan'); // no win-arm64 vulkan asset ships
      expect(sel?.backend).toBe('cpu');
      expect(sel?.asset.backend).toBe('cpu');
    });
    it('uses the preferred backend when it ships an asset', () => {
      expect(selectInstallAsset('win32', 'x64', 'vulkan')?.backend).toBe('vulkan');
    });
    it('returns null when neither the preferred backend nor CPU ships an asset', () => {
      expect(selectInstallAsset('sunos', 'mips', 'vulkan')).toBeNull();
    });
  });

  // The chip probe runs OFF the first status() call, so `backendOptions` arrives by 'status-changed' push: if
  // that push can be missed, the card waits for ever.
  describe('EngineManager — the deferred chip probe and the live device line', () => {
    const settled = () => new Promise((r) => setTimeout(r, 0));
    const AMD_CHIP = { vendor: 'amd' as const, gfxTarget: 'gfx1151' };
    // WHY: these assert an AMD machine is offered ROCm, but EngineManager reads the runner's
    // process.platform/arch, so they are pinned.
    const realPlatform = process.platform;
    const realArch = process.arch;
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });
    });
    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
      Object.defineProperty(process, 'arch', { value: realArch, configurable: true });
    });
    // The real two-device reading from this machine (engine-acquisition.test.ts):
    // the software renderer reports 124406 MiB of system RAM and is not a GPU.
    const REAL_DEVICES = [
      { backend: 'Vulkan0', name: 'AMD Radeon 8060S Graphics (RADV STRIX_HALO)', totalMiB: 86016, freeMiB: 83633, isGpu: true },
      { backend: 'Vulkan1', name: 'llvmpipe (LLVM 22.1.6, 256 bits)', totalMiB: 124406, freeMiB: 80073, isGpu: false },
    ];

    /** Plant an install whose marker carries a device list, the way T2 writes it. */
    function plantInstallWithDevices(backend: string, devices: unknown) {
      const dir = path.join(userData, 'engine', `${ENGINE_VERSION}-${backend}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'llama-server.exe'), 'fake');
      fs.writeFileSync(path.join(dir, '.complete'),
        JSON.stringify({ version: ENGINE_VERSION, backend, binaryRelPath: 'llama-server.exe', devices }));
    }

    it('status() answers immediately without backendOptions, then pushes them', async () => {
      // A marker that ALREADY carries devices, so T2's lazy backfill does not run
      // and emit a second 'status-changed' — this test counts the chip probe's push.
      plantInstallWithDevices('vulkan', REAL_DEVICES);
      const mgr = new EngineManager(home, userData, 9999, { probeChip: async () => AMD_CHIP });
      let pushes = 0;
      mgr.on('status-changed', () => { pushes += 1; });

      // The first answer must not block on the probe, so it cannot carry it.
      expect(mgr.status().backendOptions).toBeUndefined();

      await settled();
      expect(pushes).toBe(1);
      expect(mgr.status().backendOptions?.map((o) => o.backend)).toEqual(['rocm']);
    });

    it('a probe that THROWS still pushes, and settles on "nothing to offer"', async () => {
      // Devices already in the marker, for the same reason as above.
      plantInstallWithDevices('vulkan', REAL_DEVICES);
      const mgr = new EngineManager(home, userData, 9999, {
        probeChip: async () => { throw new Error('nvidia-smi wedged'); },
      });
      let pushes = 0;
      mgr.on('status-changed', () => { pushes += 1; });

      mgr.status();
      await settled();
      // The push fired on the failure path — this is what keeps the card from
      // hanging when a graphics driver misbehaves.
      expect(pushes).toBe(1);
      expect(mgr.status().backendOptions).toEqual([]);
    });

    // An older install gets BOTH pushes (chip probe and device backfill); the card must end with chip and
    // device name.
    it('an older install with no device list gets both pushes, and ends up complete', async () => {
      plantInstall('vulkan'); // no `devices` key — every install made before T2
      const mgr = new EngineManager(home, userData, 9999, { probeChip: async () => AMD_CHIP });
      let pushes = 0;
      mgr.on('status-changed', () => { pushes += 1; });

      mgr.status();
      await settled();
      expect(pushes).toBeGreaterThanOrEqual(1);
      expect(mgr.status().backendOptions?.map((o) => o.backend)).toEqual(['rocm']);
    });

    it('asks the machine ONCE, however many times status() is called', async () => {
      plantInstall();
      let calls = 0;
      const mgr = new EngineManager(home, userData, 9999, {
        probeChip: async () => { calls += 1; return { vendor: null, gfxTarget: null }; },
      });
      mgr.status(); mgr.status(); mgr.status();
      await settled();
      mgr.status();
      await settled();
      expect(calls).toBe(1);
    });

    // The panel reads status() BEFORE any engine exists; a cached answer would say "Processor only" for ever.
    it('the device name appears on the FIRST status after an install, not the next app run', async () => {
      const mgr = new EngineManager(home, userData, 9999, { probeChip: async () => AMD_CHIP });
      // Nothing installed yet: not known, which is NOT the same as "no GPU".
      expect(mgr.status().deviceName).toBeUndefined();
      await settled();
      expect(mgr.status().deviceName).toBeUndefined();

      plantInstallWithDevices('vulkan', REAL_DEVICES);
      expect(mgr.status().deviceName).toBe('AMD Radeon 8060S Graphics');
    });

    it('a switch to another backend shows THAT build\'s device, not the old one\'s', async () => {
      plantInstallWithDevices('vulkan', REAL_DEVICES);
      const mgr = new EngineManager(home, userData, 9999, { probeChip: async () => AMD_CHIP });
      mgr.status();          // kicks the probe
      await settled();
      expect(mgr.status().deviceName).toBe('AMD Radeon 8060S Graphics');
      // A ROCm install names its device differently, and the config now prefers it.
      plantInstallWithDevices('rocm', [{ backend: 'ROCm0', name: 'AMD Radeon Graphics (gfx1151)', totalMiB: 65536, freeMiB: 60000, isGpu: true }]);
      await updateEngineConfig(home, { backend: 'rocm' });
      const s = mgr.status();
      expect(s.backend).toBe('rocm');
      expect(s.deviceName).toBe('AMD Radeon Graphics');
      // …and the switch it is already on is no longer offered.
      expect(s.backendOptions).toEqual([]);
    });

    it('an engine that reports only a software renderer says "no GPU", not "not known"', () => {
      plantInstallWithDevices('vulkan', [REAL_DEVICES[1]]);
      const mgr = new EngineManager(home, userData, 9999, { probeChip: async () => AMD_CHIP });
      expect(mgr.status().deviceName).toBeNull();
    });

    it('a marker with no device list at all is "not known", never "no GPU"', () => {
      // Every install made before the device list existed. T2 backfills these
      // lazily; until it does, the card must not claim the processor is the answer.
      plantInstall('vulkan');
      const mgr = new EngineManager(home, userData, 9999, { probeChip: async () => AMD_CHIP });
      expect(mgr.status().deviceName).toBeUndefined();
    });

    it('a corrupt marker degrades to "not known" rather than throwing', () => {
      const dir = path.join(userData, 'engine', `${ENGINE_VERSION}-vulkan`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'llama-server.exe'), 'fake');
      fs.writeFileSync(path.join(dir, '.complete'),
        JSON.stringify({ version: ENGINE_VERSION, backend: 'vulkan', binaryRelPath: 'llama-server.exe' }));
      const mgr = new EngineManager(home, userData, 9999, { probeChip: async () => AMD_CHIP });
      // Corrupt it AFTER the install is discovered, so we exercise the read path.
      fs.writeFileSync(path.join(dir, '.complete'), '{not json');
      expect(() => mgr.status()).not.toThrow();
      expect(mgr.status().deviceName).toBeUndefined();
    });

    it('a machine with no AMD or NVIDIA chip is offered nothing', async () => {
      plantInstall('vulkan');
      const mgr = new EngineManager(home, userData, 9999, {
        probeChip: async () => ({ vendor: 'intel' as const, gfxTarget: null }),
      });
      mgr.status();          // kicks the probe — nothing asks the machine unprompted
      await settled();
      expect(mgr.status().backendOptions).toEqual([]);
    });
  });

  describe('EngineManager', () => {
    it('status(): not-installed before any install; installed afterwards', () => {
      const mgr = new EngineManager(home, userData, 9999);
      expect(mgr.status().state).toBe('not-installed');
      expect(mgr.status().installed).toBe(false);
      plantInstall();
      const s = mgr.status();
      expect(s.installed).toBe(true);
      expect(s.installedVersion).toBe(ENGINE_VERSION);
      expect(s.backend).toBe('cpu');
      expect(s.state).toBe('stopped');
      expect(s.pinnedVersion).toBe(ENGINE_VERSION);
    });

    it('registryHook(): installed() false → ensureRunning throws install guidance', async () => {
      const mgr = new EngineManager(home, userData, 9999);
      const hook = mgr.registryHook();
      expect(hook.installed()).toBe(false);
      await expect(hook.ensureRunning()).rejects.toThrow(/Assistant settings → Local models/);
    });

    it('catalogModels(): cache-scan models become providerId "local" CatalogModel rows carrying the CONFIGURED context size', async () => {
      plantInstall();
      const cacheDir = path.join(root, 'gguf-cache');
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'tiny-Q4_K_M.gguf'), Buffer.alloc(4));
      await home.mutateJson('config.json', () => ({ v: 1, engine: { cacheDir, contextSize: 8192 } }));
      const mgr = new EngineManager(home, userData, 9999);
      const models = await mgr.catalogModels();
      expect(models).toEqual([{
        id: 'tiny-Q4_K_M',
        providerId: 'local',
        label: 'Tiny',
        contextLength: 8192, // the -c we spawn with, NOT the model's trained max
        local: { sizeBytes: 4, quant: 'unknown', installed: true, state: 'unloaded' },
      }]);
    });

    it('catalogModels(): two qualities of one model keep names that tell them apart', async () => {
      plantInstall();
      const cacheDir = path.join(root, 'gguf-cache');
      fs.mkdirSync(cacheDir, { recursive: true });
      for (const n of ['tiny-Q4_K_M', 'tiny-Q8_0', 'Other-7B-UD-Q4_K_XL']) fs.writeFileSync(path.join(cacheDir, `${n}.gguf`), Buffer.alloc(4));
      await home.mutateJson('config.json', () => ({ v: 1, engine: { cacheDir } }));
      const models = await new EngineManager(home, userData, 9999).catalogModels();
      expect(models.map((m) => m.label).sort()).toEqual(['Other 7B', 'tiny-Q4_K_M', 'tiny-Q8_0']);
    });

    it('installedModels(): quant parsing + summed multi-part size + parts', async () => {
      plantInstall();
      const cacheDir = path.join(root, 'cache'); fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'M-UD-Q4_K_XL-00001-of-00002.gguf'), Buffer.alloc(2));
      fs.writeFileSync(path.join(cacheDir, 'M-UD-Q4_K_XL-00002-of-00002.gguf'), Buffer.alloc(3));
      await home.mutateJson('config.json', () => ({ v: 1, engine: { cacheDir } }));
      const mgr = new EngineManager(home, userData, 9999);
      const models = await mgr.installedModels();
      // sizeBytes is summed across parts; a complete row needs no manifest fields.
      expect(models).toEqual([{
        id: 'M-UD-Q4_K_XL-00001-of-00002', sizeBytes: 5,
        quant: 'UD-Q4_K_XL', quantDescription: expect.stringMatching(/unsloth/i),
        parts: 2, partsPresent: 2, status: 'complete',
        // No manifest at all, so nothing knows this model's repo — and a flat set
        // with no projector beside it is text-only (T15).
        totalSizeBytes: null, repo: null, vision: 'none', visionBytes: null,
      }]);
    });

    it('deleteModel(): refuses ids that are not plain file names (never wipes the models folder or its parent)', async () => {
      plantInstall();
      const cacheDir = path.join(root, 'cache'); fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'keep.gguf'), Buffer.alloc(1));
      await home.mutateJson('config.json', () => ({ v: 1, engine: { cacheDir } }));
      const mgr = new EngineManager(home, userData, 9999);
      for (const bad of ['', '.', '..', '../cache', '../x', 'a/b', 'a\\b']) {
        await expect(mgr.deleteModel(bad)).rejects.toThrow(/Invalid model id/);
      }
      expect(fs.readdirSync(cacheDir)).toEqual(['keep.gguf']);
      expect(fs.existsSync(root)).toBe(true);
    });

    it('deleteModel(): removes every part + partials', async () => {
      plantInstall();
      const cacheDir = path.join(root, 'cache'); fs.mkdirSync(cacheDir, { recursive: true });
      for (const n of ['M-UD-Q4_K_XL-00001-of-00002.gguf', 'M-UD-Q4_K_XL-00002-of-00002.gguf']) {
        fs.writeFileSync(path.join(cacheDir, n), Buffer.alloc(1));
      }
      await home.mutateJson('config.json', () => ({ v: 1, engine: { cacheDir } }));
      const mgr = new EngineManager(home, userData, 9999);
      await mgr.deleteModel('M-UD-Q4_K_XL-00001-of-00002');
      expect(fs.readdirSync(cacheDir)).toEqual([]);
    });

    it('deleteModel() waits for the engine to release a loaded model before removing its file', async () => {
      // Windows cannot delete a file a process still holds open, and the unload
      // call returns before the model's process has exited.
      plantInstall();
      const cacheDir = path.join(root, 'cache'); fs.mkdirSync(cacheDir, { recursive: true });
      const file = path.join(cacheDir, 'M-Q4_K_M.gguf');
      fs.writeFileSync(file, Buffer.alloc(1));
      await home.mutateJson('config.json', () => ({ v: 1, engine: { cacheDir } }));
      const mgr = new EngineManager(home, userData, 9999, { fetchImpl: (async () => ({ ok: true, status: 200 })) as any });
      let polls = 0;
      const fileStillThereWhileLoaded: boolean[] = [];
      (mgr as any).supervisor = {
        status: () => 'running',
        listModels: async () => {
          polls += 1;
          fileStillThereWhileLoaded.push(fs.existsSync(file));
          return [{ id: 'M-Q4_K_M', state: polls < 3 ? 'loaded' : 'unloaded' }];
        },
        refreshModels: async () => {},
        unloadModel: async () => {},
        answeringFor: () => 0,
        authedFetch: async () => ({ ok: true, status: 200 }),
      };
      (mgr as any).refreshModels = async () => {};
      await mgr.deleteModel('M-Q4_K_M');
      expect(polls).toBe(3);
      expect(fileStillThereWhileLoaded).toEqual([true, true, true]);
      expect(fs.existsSync(file)).toBe(false);
    });
  });

  describe('EngineManager — local downloads', () => {
    let cacheDir: string;
    let manager: EngineManager;

    beforeEach(async () => {
      // A real cache dir under the per-test tmp root. Without this the manager
      // reads ~/.cache/llama.cpp — the developer's actual models.
      cacheDir = path.join(root, 'cache');
      fs.mkdirSync(cacheDir, { recursive: true });
      await updateEngineConfig(home, { cacheDir });
      manager = new EngineManager(home, userData, 9999);
    });

    const manifest = (repo: string, files: string[], totalSizeBytes: number) => JSON.stringify({
      v: 1, repo, quant: 'UD-Q4_K_XL', files, totalSizeBytes, sha256ByFile: {}, startedAt: 1,
    });
    /** A manifest for a download that FINISHED (kept after completion). */
    const doneManifest = (repo: string, files: string[], totalSizeBytes: number) => JSON.stringify({
      v: 1, repo, quant: 'UD-Q4_K_XL', files, totalSizeBytes, sha256ByFile: {},
      startedAt: 1, completedAt: 2,
      visionFile: { path: 'mmproj-F16.gguf', size: 900, sha256: null },
    });

    it('reports a complete model, an unfinished one with its manifest, and an untraceable one', async () => {
      fs.writeFileSync(path.join(cacheDir, 'Whole-Q4_K_M.gguf'), Buffer.alloc(50));
      fs.writeFileSync(path.join(cacheDir, 'Half-UD-Q4_K_XL-00001-of-00004.gguf'), Buffer.alloc(10));
      fs.writeFileSync(path.join(cacheDir, 'Half-UD-Q4_K_XL-00003-of-00004.gguf.partial'), Buffer.alloc(5));
      fs.writeFileSync(path.join(cacheDir, 'Half-UD-Q4_K_XL-00001-of-00004.gguf.download.json'),
        manifest('unsloth/Half-GGUF', ['Half-UD-Q4_K_XL-00001-of-00004.gguf'], 100));
      fs.writeFileSync(path.join(cacheDir, 'Old-UD-Q4_K_XL-00001-of-00002.gguf'), Buffer.alloc(20));

      const rows = await manager.installedModels();
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));

      expect(byId['Whole-Q4_K_M']).toMatchObject({
        status: 'complete', sizeBytes: 50, parts: 1, partsPresent: 1,
        totalSizeBytes: null, repo: null,
      });
      expect(byId['Half-UD-Q4_K_XL-00001-of-00004']).toMatchObject({
        status: 'unfinished', sizeBytes: 15, parts: 4, partsPresent: 1,
        totalSizeBytes: 100, repo: 'unsloth/Half-GGUF', quant: 'UD-Q4_K_XL',
      });
      expect(byId['Old-UD-Q4_K_XL-00001-of-00002']).toMatchObject({
        status: 'untraceable', sizeBytes: 20, parts: 2, partsPresent: 1,
        totalSizeBytes: null, repo: null,
      });
    });

    it('a download that stopped before its first byte is an unfinished row at 0 bytes', async () => {
      fs.writeFileSync(path.join(cacheDir, 'New-Q4_K_M.gguf.download.json'),
        manifest('unsloth/New-GGUF', ['New-Q4_K_M.gguf'], 100));
      const rows = await manager.installedModels();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: 'New-Q4_K_M', status: 'unfinished', sizeBytes: 0, totalSizeBytes: 100, repo: 'unsloth/New-GGUF',
      });
    });

    it('an unreadable manifest with no bytes is nothing the user can act on — dropped and removed', async () => {
      fs.writeFileSync(path.join(cacheDir, 'Junk-Q4_K_M.gguf.download.json'), '{not json');
      expect(await manager.installedModels()).toEqual([]);
      expect(fs.existsSync(path.join(cacheDir, 'Junk-Q4_K_M.gguf.download.json'))).toBe(false);
    });

    // The manifest OUTLIVES the download (the only record of the source repo); completedAt, not presence, says
    // it is over.
    it('KEEPS a finished manifest beside a complete set, and never calls it unfinished', async () => {
      fs.writeFileSync(path.join(cacheDir, 'Whole-Q4_K_M.gguf'), Buffer.alloc(50));
      fs.writeFileSync(path.join(cacheDir, 'Whole-Q4_K_M.gguf.download.json'),
        doneManifest('a/b', ['Whole-Q4_K_M.gguf'], 50));
      const rows = await manager.installedModels();
      expect(rows[0].status).toBe('complete');
      expect(fs.existsSync(path.join(cacheDir, 'Whole-Q4_K_M.gguf.download.json'))).toBe(true);
      const kept = JSON.parse(fs.readFileSync(path.join(cacheDir, 'Whole-Q4_K_M.gguf.download.json'), 'utf8'));
      expect(kept.completedAt).toBe(2);                       // untouched
      expect(kept.visionFile.path).toBe('mmproj-F16.gguf');   // what §E needs later
    });

    it('a complete set whose manifest was never stamped is HEALED, not thrown away', async () => {
      // The crash window: the last part published, the app died before the stamp.
      fs.writeFileSync(path.join(cacheDir, 'Whole-Q4_K_M.gguf'), Buffer.alloc(50));
      fs.writeFileSync(path.join(cacheDir, 'Whole-Q4_K_M.gguf.download.json'),
        manifest('a/b', ['Whole-Q4_K_M.gguf'], 50));
      const rows = await manager.installedModels();
      expect(rows[0].status).toBe('complete');
      const healed = JSON.parse(fs.readFileSync(path.join(cacheDir, 'Whole-Q4_K_M.gguf.download.json'), 'utf8'));
      expect(typeof healed.completedAt).toBe('number');
      expect(healed.repo).toBe('a/b');
    });

    it("keeps a repo: null \"not found on Hugging Face\" record — sweeping it would make the lookup repeat forever", async () => {
      // "We searched Hugging Face for this model and found nothing" is a REAL
      // record: it is what stops the search running again on every render.
      fs.writeFileSync(path.join(cacheDir, 'Mystery-Q4_K_M.gguf'), Buffer.alloc(50));
      fs.writeFileSync(path.join(cacheDir, 'Mystery-Q4_K_M.gguf.download.json'), JSON.stringify({
        v: 1, repo: null, quant: 'Q4_K_M', files: ['Mystery-Q4_K_M.gguf'],
        totalSizeBytes: 50, sha256ByFile: {}, startedAt: 1, completedAt: 2,
      }));
      const rows = await manager.installedModels();
      expect(rows[0]).toMatchObject({ id: 'Mystery-Q4_K_M', status: 'complete', repo: null });
      expect(fs.existsSync(path.join(cacheDir, 'Mystery-Q4_K_M.gguf.download.json'))).toBe(true);
      const kept = JSON.parse(fs.readFileSync(path.join(cacheDir, 'Mystery-Q4_K_M.gguf.download.json'), 'utf8'));
      expect(kept.repo).toBeNull();
      expect(kept.completedAt).toBe(2);   // not re-stamped either
    });

    it('a stamped manifest with no bytes at all is a leftover, not an unfinished row', async () => {
      // The files were deleted from under a finished download: nothing to resume,
      // nothing to show, so the record goes with them.
      fs.writeFileSync(path.join(cacheDir, 'Gone-Q4_K_M.gguf.download.json'),
        doneManifest('a/b', ['Gone-Q4_K_M.gguf'], 50));
      expect(await manager.installedModels()).toEqual([]);
      expect(fs.existsSync(path.join(cacheDir, 'Gone-Q4_K_M.gguf.download.json'))).toBe(false);
    });

    // ── The three vision states ──
    // 'ready'     — projector beside the weights (loads with --mmproj)
    // 'available' — the repo has a projector this copy lacks (second leg failed, or the app died between)
    // 'none'      — no projector for this family
    const visionFolder = (id: string, opts: { projector: boolean }) => {
      const folder = path.join(cacheDir, id);
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, `${id}.gguf`), Buffer.alloc(60));
      if (opts.projector) fs.writeFileSync(path.join(folder, 'mmproj-F16.gguf'), Buffer.alloc(7));
      fs.writeFileSync(path.join(folder, `${id}.gguf.download.json`), JSON.stringify({
        v: 1, repo: 'unsloth/V-GGUF', quant: 'Q4_K_M', files: [`${id}.gguf`],
        totalSizeBytes: 60, sha256ByFile: {}, startedAt: 1, completedAt: 2,
        visionFile: { path: 'mmproj-F16.gguf', size: 900, sha256: null },
      }));
      return folder;
    };

    it("vision 'ready': the projector is on disk, and the row's size admits to it", async () => {
      visionFolder('V-Q4_K_M', { projector: true });
      const rows = await manager.installedModels();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: 'V-Q4_K_M', status: 'complete', vision: 'ready',
        // The projector's REAL size on disk, not the manifest's remote figure.
        visionBytes: 7,
        // Weights + projector: this is what deleting the folder gives back.
        sizeBytes: 67,
        // Flipped by T15 — the row needs it to match its own download's progress.
        repo: 'unsloth/V-GGUF',
      });
    });

    it('a complete row admits to a projector still arriving, because Delete removes it too', async () => {
      // deleteModel removes the folder recursively — .partial files included — so
      // a complete row that reported published bytes only understated what the
      // confirmation was about to throw away.
      const folder = visionFolder('V-Q4_K_M', { projector: false });
      fs.writeFileSync(path.join(folder, 'mmproj-F16.gguf.partial'), Buffer.alloc(11));
      const rows = await manager.installedModels();
      expect(rows[0]).toMatchObject({ id: 'V-Q4_K_M', status: 'complete', sizeBytes: 71 });
    });

    it("vision 'available': the manifest names a projector that is not on disk", async () => {
      // Both the failed-second-leg and crash-recovery cases.
      visionFolder('V-Q4_K_M', { projector: false });
      const rows = await manager.installedModels();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: 'V-Q4_K_M', status: 'complete', vision: 'available',
        // The size the row's "Add vision (0.9 GB)" label has to quote, which can
        // only come from the manifest — nothing of it is on disk.
        visionBytes: 900,
        sizeBytes: 60,
      });
    });

    it("vision 'none': a model whose repo ships no projector", async () => {
      fs.writeFileSync(path.join(cacheDir, 'Plain-Q4_K_M.gguf'), Buffer.alloc(50));
      fs.writeFileSync(path.join(cacheDir, 'Plain-Q4_K_M.gguf.download.json'),
        manifest('a/b', ['Plain-Q4_K_M.gguf'], 50));
      const rows = await manager.installedModels();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: 'Plain-Q4_K_M', vision: 'none', visionBytes: null });
    });

    it('deleteModel removes the whole folder AND the model\'s own settings', async () => {
      visionFolder('V-Q4_K_M', { projector: true });
      fs.writeFileSync(path.join(cacheDir, 'V-Q4_K_M', 'mmproj-F16.gguf.partial'), Buffer.alloc(3));
      await home.mutateJson('config.json', (cur: any) => ({
        ...cur,
        engine: { ...(cur?.engine ?? {}), models: { 'V-Q4_K_M': { contextLength: 4096 }, 'Other': { keepLoaded: true } } },
      }));
      await manager.deleteModel('V-Q4_K_M');
      expect(fs.existsSync(path.join(cacheDir, 'V-Q4_K_M'))).toBe(false);
      expect(fs.readdirSync(cacheDir)).toEqual([]);
      // Pruned — a section for a model that no longer exists renders a ghost row
      // in the router's preset file, and a re-download would inherit its context.
      const cfg = home.readJson('config.json') as any;
      expect(Object.keys(cfg.engine.models)).toEqual(['Other']);
    });

    it('deleteModel removes the manifest along with the parts', async () => {
      fs.writeFileSync(path.join(cacheDir, 'M-Q4_K_M.gguf.partial'), Buffer.alloc(10));
      fs.writeFileSync(path.join(cacheDir, 'M-Q4_K_M.gguf.download.json'), '{}');
      // No supervisor is running in this fixture, so refreshModels() is a no-op
      // — deleteModel needs no engine.
      await manager.deleteModel('M-Q4_K_M');
      expect(fs.readdirSync(cacheDir)).toEqual([]);
    });

    // T17: the move into a folder is more than one syscall, so a crash can land
    // between them. The ordering makes that harmless for what the engine SERVES;
    // this is what makes it harmless for the user.
    it('undoes an Add-vision move a crash stopped half way, instead of sweeping the record away', async () => {
      // Steps 1-2 of the move done (folder made, record moved), step 3 not.
      fs.writeFileSync(path.join(cacheDir, 'Half-UD-Q4_K_XL.gguf'), Buffer.alloc(10));
      fs.mkdirSync(path.join(cacheDir, 'Half-UD-Q4_K_XL'));
      fs.writeFileSync(
        path.join(cacheDir, 'Half-UD-Q4_K_XL', 'Half-UD-Q4_K_XL.gguf.download.json'),
        doneManifest('unsloth/Half-GGUF', ['Half-UD-Q4_K_XL.gguf'], 10));

      const rows = await manager.installedModels();

      // ONE whole model with its repo and Add-vision link. Removing the folder row instead leaves an empty
      // folder that makes every later Add vision fail at mkdir.
      expect(rows.map((r) => [r.id, r.status, r.repo, r.vision]))
        .toEqual([['Half-UD-Q4_K_XL', 'complete', 'unsloth/Half-GGUF', 'available']]);
      expect(fs.existsSync(path.join(cacheDir, 'Half-UD-Q4_K_XL.gguf.download.json'))).toBe(true);
      expect(fs.existsSync(path.join(cacheDir, 'Half-UD-Q4_K_XL'))).toBe(false);
    });

  });

  // ---------------------------------------------------------------------------
  // T19 — the engine card's "last reply N read / M write per second" fact.
  // ---------------------------------------------------------------------------
  describe('EngineManager — the last reply\'s speed', () => {
    /** b10665's exact reading for a real streamed reply. */
    const REAL_READING = { promptPerSecond: 84.05715886803026, generatePerSecond: 37.821109441135555 };

    it('is ABSENT until a reply has actually been measured — never a zero', () => {
      plantInstall();
      const mgr = new EngineManager(home, userData, 9999);
      // The card reads `if (status.lastReply)`, so a `{0, 0}` here would print
      // "last reply 0 read / 0 write per second" to every user who has not sent a
      // message yet. Absence is the only honest answer before the first reply.
      expect(mgr.status().lastReply).toBeUndefined();
      // Same three-state rule as deviceName: not asked yet is not an answer.
      expect(mgr.status().loadedModelsBytes).toBeUndefined();
    });

    it('status() reports the supervisor\'s loaded-model total, not a fixed absence', () => {
      // Deliberately white-box (spawning llama-server is not possible here). Asserting only `undefined` on a
      // stopped engine would pass with the field unwired.
      plantInstall();
      const mgr = new EngineManager(home, userData, 9999);
      (mgr as any).supervisor = { status: () => 'running', presetInForce: () => true, presetProblem: () => null, loadedModelsBytes: () => 9_527_502_048 };
      expect(mgr.status().loadedModelsBytes).toBe(9_527_502_048);
      // And a supervisor that has not been asked yet passes its absence through.
      (mgr as any).supervisor = { status: () => 'running', presetInForce: () => true, presetProblem: () => null, loadedModelsBytes: () => undefined };
      expect(mgr.status().loadedModelsBytes).toBeUndefined();
    });

    it('T23: reports per-model settings for a RUNNING engine only, never a starting one', () => {
      // A starting supervisor has not written its preset, so the value would be the PREVIOUS run's.
      plantInstall();
      const mgr = new EngineManager(home, userData, 9999);
      (mgr as any).supervisor = { status: () => 'starting', presetInForce: () => false, presetProblem: () => null, loadedModelsBytes: () => undefined };
      expect(mgr.status().modelSettingsInForce).toBeUndefined();
      (mgr as any).supervisor = { status: () => 'running', presetInForce: () => false, presetProblem: () => null, loadedModelsBytes: () => undefined };
      expect(mgr.status().modelSettingsInForce).toBe(false);
    });

    it('T23: "waiting for a reply" means the ENGINE IS BUSY, not merely that a change is queued', () => {
      // `configApplyPending` is true as soon as a change is queued, even with nothing running; the card must
      // not say a reply is holding it up.
      plantInstall();
      const mgr = new EngineManager(home, userData, 9999);
      const sup: any = { status: () => 'running', presetInForce: () => true, presetProblem: () => null, loadedModelsBytes: () => undefined, busy: () => false };
      (mgr as any).supervisor = sup;
      (mgr as any).settingsApply.waiter = Promise.resolve();
      expect(mgr.status().configApplyPending).toBe(true);
      expect(mgr.status().configApplyWaitingForReply).toBe(false);
      sup.busy = () => true;
      expect(mgr.status().configApplyWaitingForReply).toBe(true);
    });

    /** A manager whose supervisor is a stand-in, already built for the planted install. */
    function withSupervisor(over: Record<string, unknown>) {
      plantInstall();
      const mgr = new EngineManager(home, userData, 9999);
      const sup: any = {
        status: () => 'running', busy: () => false, resetStrikes: vi.fn(),
        stop: vi.fn(async () => {}), ensureRunning: vi.fn(async () => 'url'), ...over,
      };
      (mgr as any).supervisor = sup;
      (mgr as any).supervisorBinary = (mgr as any).currentInstall().binaryPath;
      return { mgr, sup };
    }

    // An old error card's "Restart engine" can be pressed after the engine came back.
    it('restart() leaves a running engine alone while a reply is streaming', async () => {
      const { mgr, sup } = withSupervisor({ busy: () => true });
      await mgr.restart();
      expect(sup.stop).not.toHaveBeenCalled();
    });

    it('a second restart() during the first joins it instead of stopping the half-started engine', async () => {
      let ready!: () => void;
      const boot = new Promise<void>((res) => { ready = res; });
      const { mgr, sup } = withSupervisor({ status: () => 'error', ensureRunning: vi.fn(() => boot) });
      const both = [mgr.restart(), mgr.restart()];
      await vi.waitFor(() => expect(sup.ensureRunning).toHaveBeenCalled());
      ready();
      await Promise.all(both);
      expect(sup.stop).toHaveBeenCalledOnce();
      expect(sup.ensureRunning).toHaveBeenCalledOnce();
    });

    it('restart() does not stop a start that is already under way', async () => {
      const { mgr, sup } = withSupervisor({ status: () => 'starting' });
      await mgr.restart();
      expect(sup.stop).not.toHaveBeenCalled();
      expect(sup.ensureRunning).toHaveBeenCalledOnce();
    });

    it('recordReply stores the exact rates and pushes status-changed', () => {
      plantInstall();
      const mgr = new EngineManager(home, userData, 9999);
      let pushes = 0;
      mgr.on('status-changed', () => { pushes++; });
      mgr.recordReply(REAL_READING);
      // Exact, not rounded and not a range: the card divides these two numbers
      // between "read" and "write", and swapping them is a silent wrong fact.
      expect(mgr.status().lastReply).toEqual(REAL_READING);
      // status() is pull-only. Without the push the card keeps the old number.
      expect(pushes).toBeGreaterThan(0);
    });

    it('recordReply(null) CLEARS the reading rather than leaving a stale one', () => {
      plantInstall();
      const mgr = new EngineManager(home, userData, 9999);
      mgr.recordReply(REAL_READING);
      expect(mgr.status().lastReply).toEqual(REAL_READING);
      // A reply whose final frame carried no timings must not leave the PREVIOUS
      // reply's speed on screen labelled "last reply".
      mgr.recordReply(null);
      expect(mgr.status().lastReply).toBeUndefined();
    });

    it('registryHook() exposes recordReply, so the provider tap can reach it', () => {
      plantInstall();
      const mgr = new EngineManager(home, userData, 9999);
      mgr.registryHook().recordReply(REAL_READING);
      expect(mgr.status().lastReply).toEqual(REAL_READING);
    });
  });

  // setBackend: a downloaded build (hundreds of MB) can be valid and still not run on THIS chip, so prove it
  // or put the machine back and say why in the engine's words.
  //
  // Messages are asserted with toBe: the failures differ only in their sentence.
  // ---------------------------------------------------------------------------
  describe('EngineManager.setBackend — the device check, the real load, and what gets thrown away', () => {
    const ROCM_DIR = () => path.join(userData, 'engine', `${ENGINE_VERSION}-rocm`);
    const realPlatform = process.platform;
    const realArch = process.arch;

    // Pinned to linux/x64 (a platform with a ROCm asset), or macOS/arm64 runners would skip the suite.
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });
    });
    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
      Object.defineProperty(process, 'arch', { value: realArch, configurable: true });
      vi.restoreAllMocks();
    });

    const ROCM_DEVICE = { backend: 'ROCm0', name: 'AMD Radeon Graphics (gfx1151)', totalMiB: 65536, freeMiB: 60000, isGpu: true };
    const SOFTWARE_ONLY = [{ backend: 'Vulkan0', name: 'llvmpipe (LLVM 22.1.6, 256 bits)', totalMiB: 124406, freeMiB: 80073, isGpu: false }];

    /** Write a ROCm install's directory + marker exactly as engine-acquisition
     *  would after a successful unpack + device probe. */
    function writeRocmInstall(marker: { devices?: unknown; devicesError?: string }) {
      const dir = ROCM_DIR();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'llama-server'), 'fake');
      fs.writeFileSync(path.join(dir, '.complete'), JSON.stringify({
        version: ENGINE_VERSION, backend: 'rocm', binaryRelPath: 'llama-server',
        devices: marker.devices ?? [],
        ...(marker.devicesError ? { devicesError: marker.devicesError } : {}),
      }));
      return {
        version: ENGINE_VERSION, backend: 'rocm' as const,
        binaryPath: path.join(dir, 'llama-server'), dir,
        devices: (marker.devices ?? []) as any,
        ...(marker.devicesError ? { devicesError: marker.devicesError } : {}),
      };
    }

    /** Stand in for the 204 MB download. The directory must NOT exist before the
     *  call — `preexisting` is read off disk before install() runs, and it is
     *  what decides whether a failed switch may delete anything. */
    function stubDownload(mgr: EngineManager, marker: { devices?: unknown; devicesError?: string }) {
      vi.spyOn((mgr as any).acquisition, 'install').mockImplementation(async () => writeRocmInstall(marker));
    }

    /** The build boots — that check has its own coverage; these tests are about
     *  everything on either side of it. */
    function stubBoots(mgr: EngineManager) {
      vi.spyOn(mgr as unknown as { verifyBoot: () => Promise<void> }, 'verifyBoot').mockResolvedValue(undefined);
    }

    /** The exact message of a rejected switch. `rejects.toThrow` matches on a
     *  SUBSTRING, which is worthless here — the three refusals share most of
     *  their text and differ exactly where the bug would be. */
    async function refusalOf(p: Promise<unknown>): Promise<string> {
      try { await p; } catch (e: any) { return e.message; }
      throw new Error('expected setBackend to reject, but it resolved');
    }

    /** One completed model in the cache, so the real-load step has something to
     *  load. Returns the id the router would be asked for. */
    async function plantModel(): Promise<string> {
      const cacheDir = path.join(root, 'cache');
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'tiny-Q4_K_M.gguf'), Buffer.alloc(4));
      await updateEngineConfig(home, { cacheDir });
      return 'tiny-Q4_K_M';
    }

    /** A router that answers one completion with the given failure. */
    function failingRouter(status: number, body: string) {
      const calls: string[] = [];
      const fetchImpl = (async (url: any) => {
        calls.push(String(url));
        return new Response(body, { status, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch;
      return { calls, fetchImpl };
    }

    it('switching graphics support waits for the reply that is streaming before stopping the engine', async () => {
      plantInstall('vulkan');
      const mgr = new EngineManager(home, userData, 9999, { configApplyPollMs: 5 });
      stubDownload(mgr, { devices: [ROCM_DEVICE] });
      stubBoots(mgr);
      let streaming = true;
      (mgr as any).supervisor = { busy: () => streaming, stop: async () => {}, status: () => 'running' };
      (mgr as any).supervisorBinary = 'the-old-build';
      const seen: string[] = [];
      mgr.on('install-progress', (p: { kind: string }) => seen.push(p.kind));
      const boot = vi.mocked((mgr as any).verifyBoot);
      const done = mgr.setBackend('rocm').catch(() => {});
      await vi.waitFor(() => expect(seen).toContain('waiting'));
      expect(boot).not.toHaveBeenCalled();
      streaming = false;
      await vi.waitFor(() => expect(boot).toHaveBeenCalled());
      await done;
    });

    it('while an update waits for a reply, the model list and local requests keep the running engine', async () => {
      // The revealed build is already what currentInstall() names, so any ordinary caller used to stop the busy one.
      plantInstall('vulkan');
      const mgr = new EngineManager(home, userData, 9999, { configApplyPollMs: 5 });
      stubDownload(mgr, { devices: [ROCM_DEVICE] });
      stubBoots(mgr);
      let streaming = true;
      const stop = vi.fn(async () => {});
      (mgr as any).supervisor = { busy: () => streaming, stop, status: () => 'running', listModels: async () => [], ensureRunning: async () => 'url' };
      (mgr as any).supervisorBinary = 'the-old-build';
      const seen: string[] = [];
      mgr.on('install-progress', (p: { kind: string }) => seen.push(p.kind));
      const done = mgr.install().catch(() => {});
      await vi.waitFor(() => expect(seen).toContain('waiting'));
      await mgr.liveModels();
      await mgr.catalogModels();
      await mgr.registryHook().ensureRunning();
      expect(stop).not.toHaveBeenCalled();
      streaming = false;
      await done;
    });

    it('a build that lists no matching device is thrown away, and the sentence names what it DID report', async () => {
      plantInstall('vulkan');
      const mgr = new EngineManager(home, userData, 9999);
      stubDownload(mgr, { devices: SOFTWARE_ONLY });
      stubBoots(mgr);

      expect(await refusalOf(mgr.setBackend('rocm'))).toBe(
        'Kept the current engine: the ROCm build found no graphics chip it can use — '
        + 'it reported: llvmpipe (LLVM 22.1.6, 256 bits). Nothing was changed.'
      );
      // The 204 MB that cannot run is gone, and the working engine is back.
      expect(fs.existsSync(ROCM_DIR())).toBe(false);
      expect(mgr.status().backend).toBe('vulkan');
      expect(readEngineConfig(home).backend ?? null).not.toBe('rocm');
    });

    it('a build that reports nothing at all says so, rather than naming a device it never mentioned', async () => {
      plantInstall('vulkan');
      const mgr = new EngineManager(home, userData, 9999);
      stubDownload(mgr, { devices: [] });
      stubBoots(mgr);
      expect(await refusalOf(mgr.setBackend('rocm'))).toBe(
        'Kept the current engine: the ROCm build found no graphics chip it can use — '
        + 'it reported no devices at all. Nothing was changed.'
      );
    });

    // A missing ROCm library and an unsupported chip both leave the device list empty but need different
    // actions, so `devicesError` is read first.
    it('a binary that will not START gets its own sentence, quoting the loader — never the "no graphics chip" one', async () => {
      plantInstall('vulkan');
      const mgr = new EngineManager(home, userData, 9999);
      const loaderError = 'llama-server --list-devices failed: llama-server: error while loading shared libraries: '
        + 'libamdhip64.so.7: cannot open shared object file: No such file or directory';
      stubDownload(mgr, { devices: [], devicesError: loaderError });
      stubBoots(mgr);

      const msg = await refusalOf(mgr.setBackend('rocm'));
      expect(msg).toBe(
        `Kept the current engine: the ROCm build could not be asked which graphics chip it would use — "${loaderError}". Nothing was changed.`
      );
      expect(msg).not.toContain('found no graphics chip');
      expect(fs.existsSync(ROCM_DIR())).toBe(false);
    });

    it('a load that fails on the kernel image throws the build away and quotes the router', async () => {
      plantInstall('vulkan');
      await plantModel();
      const router = failingRouter(500, JSON.stringify({
        error: { message: 'HIP error: no kernel image is available for execution on the device' },
      }));
      const mgr = new EngineManager(home, userData, 9999, { fetchImpl: router.fetchImpl });
      stubDownload(mgr, { devices: [ROCM_DEVICE] });   // it DOES list a ROCm device
      stubBoots(mgr);                                   // and it DOES boot

      expect(await refusalOf(mgr.setBackend('rocm'))).toBe(
        'Kept the current engine: the ROCm build found no graphics chip it can use — '
        + '"HIP error: no kernel image is available for execution on the device". Nothing was changed.'
      );
      expect(router.calls).toEqual(['http://127.0.0.1:9999/v1/chat/completions']);
      expect(fs.existsSync(ROCM_DIR())).toBe(false);
      expect(readEngineConfig(home).backend ?? null).not.toBe('rocm');
    });

    it('a load that fails on the MODEL keeps the switch, keeps the build, and still says what happened', async () => {
      plantInstall('vulkan');
      const modelId = await plantModel();
      const router = failingRouter(500, JSON.stringify({
        error: { message: "failed to load model: unknown model architecture 'qwen4exp'" },
      }));
      const mgr = new EngineManager(home, userData, 9999, { fetchImpl: router.fetchImpl });
      stubDownload(mgr, { devices: [ROCM_DEVICE] });
      stubBoots(mgr);

      expect(await refusalOf(mgr.setBackend('rocm'))).toBe(
        'Switched to ROCm. The engine started and found your graphics chip, '
        + `but the model "${modelId}" did not load — "failed to load model: unknown model architecture 'qwen4exp'".`
      );
      // Nothing was thrown away and the switch stands: one broken file is not a
      // reason to delete a working engine.
      expect(fs.existsSync(ROCM_DIR())).toBe(true);
      expect(readEngineConfig(home).backend).toBe('rocm');
    });

    it("a successful model load's answer is read to the end, so the engine is not left looking busy", async () => {
      // The real fetch here is the supervisor's trackedFetch, which counts a request
      // as running until its body is read or cancelled — an unread success body kept
      // the engine "busy" forever (settings waited 10 minutes; idle shutdown never ran).
      plantInstall('vulkan');
      await plantModel();
      let drained = false;
      const fetchImpl = (async () => new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode('{"choices":[]}')); c.close(); },
      }), { status: 200 }) as unknown as Response) as unknown as typeof fetch;
      const mgr = new EngineManager(home, userData, 9999, {
        fetchImpl: (async (u: any, i: any) => {
          const res = await fetchImpl(u, i);
          const text = res.text.bind(res);
          (res as any).text = async () => { const t = await text(); drained = true; return t; };
          return res;
        }) as unknown as typeof fetch,
      });
      stubDownload(mgr, { devices: [ROCM_DEVICE] });
      stubBoots(mgr);
      await mgr.setBackend('rocm');
      expect(readEngineConfig(home).backend).toBe('rocm');
      expect(drained).toBe(true);
    });

    it('an install that was ALREADY on disk is never deleted, however the check fails', async () => {
      plantInstall('vulkan');
      // Here the real acquisition.install() runs: it finds this marker, sees a
      // device list already recorded and returns it untouched. Pressing Switch on
      // a build that is already downloaded must not be able to delete it.
      writeRocmInstall({ devices: SOFTWARE_ONLY });
      const mgr = new EngineManager(home, userData, 9999);
      stubBoots(mgr);

      expect(await refusalOf(mgr.setBackend('rocm'))).toContain('found no graphics chip it can use');
      expect(fs.existsSync(path.join(ROCM_DIR(), '.complete'))).toBe(true);
      // The directory survives, so the config pin matters: by readdir order `b10665-rocm` sorts before
      // `b10665-vulkan` and the refused build would become current.
      expect(readEngineConfig(home).backend).toBe('vulkan');
      expect(mgr.status().backend).toBe('vulkan');
    });

    it('a refusal whose directory could NOT be deleted still leaves the old engine current', async () => {
      // discard() returns false when the binary may still be open (Windows right after verifyBoot); the config
      // pin must hold anyway.
      plantInstall('vulkan');
      const mgr = new EngineManager(home, userData, 9999);
      stubDownload(mgr, { devices: SOFTWARE_ONLY });
      stubBoots(mgr);
      vi.spyOn((mgr as any).acquisition, 'discard').mockReturnValue(false);

      await refusalOf(mgr.setBackend('rocm'));
      expect(fs.existsSync(path.join(ROCM_DIR(), '.complete'))).toBe(true);   // it really is still there
      expect(readEngineConfig(home).backend).toBe('vulkan');
      expect(mgr.status().backend).toBe('vulkan');
    });

    it('the engine the user is running is pinned BEFORE the download, not after the refusal', async () => {
      // A quit or crash during download-boot-load runs no cleanup, so the pin is on disk before the first byte
      // moves.
      plantInstall('vulkan');
      const mgr = new EngineManager(home, userData, 9999);
      let backendAtDownload: string | null = null;
      vi.spyOn((mgr as any).acquisition, 'install').mockImplementation(async () => {
        backendAtDownload = readEngineConfig(home).backend ?? null;
        return writeRocmInstall({ devices: SOFTWARE_ONLY });
      });
      stubBoots(mgr);
      await refusalOf(mgr.setBackend('rocm'));
      expect(backendAtDownload).toBe('vulkan');
    });

    it('a marker whose binary is missing is NOT "already on disk" — install() reinstalls over it', async () => {
      plantInstall('vulkan');
      // The half-install: a marker, no binary. acquisition.install() treats this
      // as a fresh install, so the directory that exists afterwards IS this
      // call's — and refusing to discard it would strand the refused build.
      const dir = ROCM_DIR();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '.complete'), JSON.stringify({
        version: ENGINE_VERSION, backend: 'rocm', binaryRelPath: 'llama-server', devices: [],
      }));
      const mgr = new EngineManager(home, userData, 9999);
      stubDownload(mgr, { devices: SOFTWARE_ONLY });
      stubBoots(mgr);

      await refusalOf(mgr.setBackend('rocm'));
      expect(fs.existsSync(dir)).toBe(false);
    });

    it('the device check does NOT stop the engine the user is running', async () => {
      // The old engine may be mid-reply and stop() has no in-flight guard.
      plantInstall('vulkan');
      const mgr = new EngineManager(home, userData, 9999);
      const stop = vi.fn(async () => {});
      (mgr as any).supervisor = { status: () => 'running', presetInForce: () => true, presetProblem: () => null, stop };
      (mgr as any).supervisorBinary = path.join(userData, 'engine', `${ENGINE_VERSION}-vulkan`, 'llama-server.exe');
      stubDownload(mgr, { devices: SOFTWARE_ONLY });
      stubBoots(mgr);

      await refusalOf(mgr.setBackend('rocm'));
      expect(stop).not.toHaveBeenCalled();
      expect((mgr as any).supervisor).not.toBeNull();
    });

    it('…but DOES drop a supervisor pointing at the binary being deleted', async () => {
      plantInstall('vulkan');
      const mgr = new EngineManager(home, userData, 9999);
      const stop = vi.fn(async () => {});
      stubDownload(mgr, { devices: [ROCM_DEVICE] });
      // verifyBoot is what repoints the supervisor at the new build; when the
      // boot then fails, that binary is about to be deleted underneath it.
      vi.spyOn(mgr as unknown as { verifyBoot: () => Promise<void> }, 'verifyBoot')
        .mockImplementation(async () => {
          (mgr as any).supervisor = { status: () => 'running', presetInForce: () => true, presetProblem: () => null, retire: stop };
          (mgr as any).supervisorBinary = path.join(ROCM_DIR(), 'llama-server');
          throw new Error('port busy');
        });

      await refusalOf(mgr.setBackend('rocm'));
      expect(stop).toHaveBeenCalledTimes(1);
      expect((mgr as any).supervisor).toBeNull();
    });

    it('an engine that cannot be reached at all is a BUILD problem — the switch is refused, not kept', async () => {
      // A GPU build compiled for the wrong chip commonly aborts the child rather
      // than answering with an error document. Filing that as "the model is
      // broken" would keep the switch and leave every future model failing.
      plantInstall('vulkan');
      await plantModel();
      const fetchImpl = (async () => { throw new Error('fetch failed'); }) as unknown as typeof fetch;
      const mgr = new EngineManager(home, userData, 9999, { fetchImpl });
      stubDownload(mgr, { devices: [ROCM_DEVICE] });
      stubBoots(mgr);

      expect(await refusalOf(mgr.setBackend('rocm'))).toBe(
        'Kept the current engine: the ROCm build stopped answering while loading a model — "fetch failed". Nothing was changed.'
      );
      expect(fs.existsSync(ROCM_DIR())).toBe(false);
      expect(readEngineConfig(home).backend).toBe('vulkan');
    });

    it('a load that never finishes is bounded, and reported as the engine not answering', async () => {
      plantInstall('vulkan');
      await plantModel();
      // Honours the abort signal, like undici does — the timeout is what ends it.
      const fetchImpl = ((_url: any, init: any) => new Promise((_res, rej) => {
        init.signal.addEventListener('abort', () => rej(new Error('This operation was aborted')));
      })) as unknown as typeof fetch;
      const mgr = new EngineManager(home, userData, 9999, { fetchImpl, loadProbeTimeoutMs: 5 });
      stubDownload(mgr, { devices: [ROCM_DEVICE] });
      stubBoots(mgr);

      expect(await refusalOf(mgr.setBackend('rocm'))).toBe(
        'Kept the current engine: the ROCm build stopped answering while loading a model '
        + '— "the engine did not finish loading a model within 5 ms". Nothing was changed.'
      );
      expect(readEngineConfig(home).backend).toBe('vulkan');
    });

    it("a ROCm-prefixed device error is caught, and a CUDA out-of-memory is not", async () => {
      // Both arrive through the same ggml error macro; only one is a verdict on
      // the build. Driven end to end, because the consequence is opposite:
      // one deletes a 204 MB download, the other must not.
      plantInstall('vulkan');
      await plantModel();
      const rocmMgr = new EngineManager(home, userData, 9999, {
        fetchImpl: failingRouter(500, JSON.stringify({ error: { message: 'ROCm error: hipErrorNoDevice' } })).fetchImpl,
      });
      stubDownload(rocmMgr, { devices: [ROCM_DEVICE] });
      stubBoots(rocmMgr);
      expect(await refusalOf(rocmMgr.setBackend('rocm'))).toBe(
        'Kept the current engine: the ROCm build found no graphics chip it can use — "ROCm error: hipErrorNoDevice". Nothing was changed.'
      );
      expect(fs.existsSync(ROCM_DIR())).toBe(false);

      const oomMgr = new EngineManager(home, userData, 9999, {
        fetchImpl: failingRouter(500, JSON.stringify({ error: { message: 'CUDA error: out of memory' } })).fetchImpl,
      });
      stubDownload(oomMgr, { devices: [ROCM_DEVICE] });
      stubBoots(oomMgr);
      // A model that does not fit is not a broken build: the download stays and
      // the switch stands, and the message never claims a cause.
      expect(await refusalOf(oomMgr.setBackend('rocm'))).toContain('did not load — "CUDA error: out of memory"');
      expect(fs.existsSync(ROCM_DIR())).toBe(true);
      expect(readEngineConfig(home).backend).toBe('rocm');
    });

    it('with no model on disk the load step is SKIPPED, and the switch is still kept', async () => {
      plantInstall('vulkan');
      const cacheDir = path.join(root, 'empty-cache');
      fs.mkdirSync(cacheDir, { recursive: true });
      await updateEngineConfig(home, { cacheDir });
      // Any request at all is a failure: there is nothing to load, so asking the
      // router to load it would 400 and be read as a broken switch.
      const router = failingRouter(500, '{"error":{"message":"no kernel image"}}');
      const mgr = new EngineManager(home, userData, 9999, { fetchImpl: router.fetchImpl });
      stubDownload(mgr, { devices: [ROCM_DEVICE] });
      stubBoots(mgr);

      await expect(mgr.setBackend('rocm')).resolves.toBeUndefined();
      expect(router.calls).toEqual([]);
      expect(readEngineConfig(home).backend).toBe('rocm');
    });

    it('refuses a second install or switch while a switch is running, and frees the lock afterwards', async () => {
      plantInstall('vulkan');
      const mgr = new EngineManager(home, userData, 9999);
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const installSpy = vi.spyOn((mgr as any).acquisition, 'install').mockImplementation(async () => {
        await gate;
        throw new Error('download failed');
      });
      const first = mgr.setBackend('rocm');
      // setBackend writes config before it downloads; wait until it is mid-download.
      await vi.waitFor(() => expect(installSpy).toHaveBeenCalledTimes(1));
      // WHY: two installs share scratch files and would clobber each other.
      expect(await refusalOf(mgr.setBackend('rocm'))).toBe('An engine install is already running.');
      expect(await refusalOf(mgr.install())).toBe('An engine install is already running.');
      expect(installSpy).toHaveBeenCalledTimes(1);
      release();
      expect(await refusalOf(first)).toBe('download failed');
      // Lock released even though the switch failed.
      installSpy.mockRejectedValue(new Error('again'));
      expect(await refusalOf(mgr.setBackend('rocm'))).toBe('again');
    });

    it('and the faster-engine row says the check is still to come while the cache is empty', async () => {
      plantInstall('vulkan');
      const cacheDir = path.join(root, 'empty-cache-2');
      fs.mkdirSync(cacheDir, { recursive: true });
      await updateEngineConfig(home, { cacheDir });
      const mgr = new EngineManager(home, userData, 9999, {
        probeChip: async () => ({ vendor: 'amd' as const, gfxTarget: 'gfx1151' }),
      });
      mgr.status();                                   // kicks the deferred chip probe
      await new Promise((r) => setTimeout(r, 0));
      expect(mgr.status().backendOptions?.map((o) => o.state)).toEqual(['ready']);
      expect(mgr.status().backendOptions?.map((o) => o.note))
        .toEqual(['Checked when your first model loads.']);

      // One completed download and the note is gone — the check can run now.
      fs.writeFileSync(path.join(cacheDir, 'tiny-Q4_K_M.gguf'), Buffer.alloc(4));
      expect(mgr.status().backendOptions?.map((o) => o.note)).toEqual([undefined]);
    });

    it('but a row that is still asking for AMD\'s software gets no second instruction', async () => {
      // "ROCm needs AMD's software installed first. Checked when your first model
      // loads." is two unrelated instructions in one line, on the one row where
      // the user already has something else to do.
      prereqState.satisfied = false;
      try {
        plantInstall('vulkan');
        const cacheDir = path.join(root, 'empty-cache-3');
        fs.mkdirSync(cacheDir, { recursive: true });
        await updateEngineConfig(home, { cacheDir });
        const mgr = new EngineManager(home, userData, 9999, {
          probeChip: async () => ({ vendor: 'amd' as const, gfxTarget: 'gfx1151' }),
        });
        mgr.status();
        await new Promise((r) => setTimeout(r, 0));
        expect(mgr.status().backendOptions?.map((o) => o.state)).toEqual(['needs-prereqs']);
        expect(mgr.status().backendOptions?.map((o) => o.note)).toEqual([undefined]);
      } finally { prereqState.satisfied = true; }
    });

    it('a successful switch writes the config only after every check has passed', async () => {
      plantInstall('vulkan');
      await plantModel();
      const calls: string[] = [];
      // Sampled inside the two checks: the config must still be untouched at the LAST one.
      let backendAtBoot: string | null = null;
      let backendAtLoad: string | null = null;
      const fetchImpl = (async (url: any) => {
        calls.push(String(url));
        backendAtLoad = readEngineConfig(home).backend ?? null;
        return new Response('{"choices":[{"message":{"content":"hi"}}]}', { status: 200 });
      }) as unknown as typeof fetch;
      const mgr = new EngineManager(home, userData, 9999, { fetchImpl });
      stubDownload(mgr, { devices: [ROCM_DEVICE] });
      vi.spyOn(mgr as unknown as { verifyBoot: () => Promise<void> }, 'verifyBoot')
        .mockImplementation(async () => { backendAtBoot = readEngineConfig(home).backend ?? null; });

      await expect(mgr.setBackend('rocm')).resolves.toBeUndefined();
      expect(backendAtBoot).not.toBe('rocm');
      expect(backendAtLoad).not.toBe('rocm');
      expect(calls).toEqual(['http://127.0.0.1:9999/v1/chat/completions']);
      expect(readEngineConfig(home).backend).toBe('rocm');
    });
  });

  // The pure halves of the rules above, exercised directly — the orchestration
  // tests drive them through a stubbed download, so these are what pin the
  // wording and the classification themselves.
  describe('setBackend rules', () => {
    it('reads devicesError BEFORE the device list', () => {
      // Both are the "empty list" shape; only the error tells them apart.
      expect(backendDeviceRefusal('rocm', [], 'boom')).toBe(
        'Kept the current engine: the ROCm build could not be asked which graphics chip it would use — "boom". Nothing was changed.'
      );
      expect(backendDeviceRefusal('rocm', [], undefined)).toBe(
        'Kept the current engine: the ROCm build found no graphics chip it can use — it reported no devices at all. Nothing was changed.'
      );
    });

    it('matches on the engine\'s printed device id prefix, not on our backend name', () => {
      const rocm = [{ backend: 'ROCm0', name: 'AMD Radeon Graphics', totalMiB: 1, freeMiB: 1, isGpu: true }];
      const cuda = [{ backend: 'CUDA0', name: 'NVIDIA GeForce RTX 4090', totalMiB: 1, freeMiB: 1, isGpu: true }];
      expect(backendDeviceRefusal('rocm', rocm, undefined)).toBeNull();
      expect(backendDeviceRefusal('cuda', cuda, undefined)).toBeNull();
      // …and each build refuses the other's device.
      expect(backendDeviceRefusal('cuda', rocm, undefined)).toContain('found no graphics chip');
      expect(backendDeviceRefusal('rocm', cuda, undefined)).toContain('found no graphics chip');
    });

    it('never refuses a build whose CPU fallback is by design', () => {
      // install() RELIES on Vulkan falling back to the processor. Refusing it
      // here would break first install on every machine without a graphics card.
      for (const b of ['vulkan', 'cpu', 'metal'] as const) {
        expect(backendDeviceRefusal(b, [], 'anything at all')).toBeNull();
      }
    });

    it('a marker with no device list is "we could not ask", never "you have no chip"', () => {
      expect(backendDeviceRefusal('rocm', undefined, undefined)).toBe(
        'Kept the current engine: the ROCm build could not be asked which graphics chip it would use — it recorded no device list. Nothing was changed.'
      );
    });

    it('separates a build that cannot run on this chip from a model that cannot be read', () => {
      for (const deviceClass of [
        'HIP error: no kernel image is available for execution on the device',
        'CUDA error: invalid device function',
        'hipErrorNoBinaryForGpu',
        'ggml_cuda_compute_forward: ROCm error: invalid configuration argument',
      ]) expect(isDeviceClassLoadError(deviceClass)).toBe(true);

      for (const modelClass of [
        "failed to load model: unknown model architecture 'qwen4exp'",
        'llama_model_load: error loading model: invalid split file',
        'failed to allocate buffer of size 12884901888',
      ]) expect(isDeviceClassLoadError(modelClass)).toBe(false);
    });

    it("catches every vendor's spelling of a device error, not just CUDA's", () => {
      // ggml stamps GPU errors with the backend's name (`ROCm`, not only `CUDA`), or a ROCm failure is blamed
      // on the model file.
      expect(isDeviceClassLoadError('ROCm error: hipErrorNoDevice')).toBe(true);
      expect(isDeviceClassLoadError('HIP error: hipErrorInvalidDevice')).toBe(true);
      expect(isDeviceClassLoadError('CUDA error: an illegal memory access was encountered')).toBe(true);
    });

    it('never blames the hardware for running out of memory, whatever prefix it wears', () => {
      // ggml prints `CUDA error:` for out of memory too, which must not count as "no usable graphics chip"
      // (it would delete a good build).
      for (const oom of [
        'CUDA error: out of memory',
        'ROCm error: out of memory',
        'HIP error: failed to allocate 12 GiB on device 0',
        'cudaMalloc failed: out of memory',
      ]) expect(isDeviceClassLoadError(oom)).toBe(false);
    });

    it('proves the switch with the SMALLEST complete model — a 1-token load reads the whole file', () => {
      const m = (id: string, sizeBytes: number | null) => ({ id, sizeBytes, loaded: false, state: 'unloaded' as const });
      expect(smallestCompleteModel([m('big', 30_000), m('small', 900), m('mid', 4_000)])?.id).toBe('small');
      expect(smallestCompleteModel([])).toBeNull();
      // A row with no size cannot be compared; it is never the answer while a
      // measurable one exists, and never invented into one when it does not.
      expect(smallestCompleteModel([m('unknown', null)])).toBeNull();
    });

    it('quotes the router\'s own message, and says only the status when there is none', () => {
      expect(routerErrorText(500, '{"error":{"message":"no kernel image"}}')).toBe('no kernel image');
      expect(routerErrorText(400, '{"message":"model not found"}')).toBe('model not found');
      expect(routerErrorText(502, '<html><body>Bad gateway</body></html>\nmore'))
        .toBe('<html><body>Bad gateway</body></html>');
      expect(routerErrorText(503, '   ')).toBe('the engine answered HTTP 503 with no message');
    });
  });
  // Card #333: models in folders the user ADDED (an external drive). Real temp folders stand in for the drive;
  // "unplugging" is renaming the folder away.
  describe('EngineManager — model folders outside the app\'s own', () => {
    let drive: string;
    let own: string;
    const put = (rel: string, bytes = 4) => {
      const p = path.join(drive, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, Buffer.alloc(bytes));
      return p;
    };
    const mk = async () => {
      plantInstall();
      own = path.join(root, 'own'); fs.mkdirSync(own, { recursive: true });
      drive = path.join(root, 'SanDisk'); fs.mkdirSync(drive, { recursive: true });
      await updateEngineConfig(home, { cacheDir: own });
      return new EngineManager(home, userData, 9999);
    };

    it('adding a folder lists its models after the app\'s own, and removing it stops listing them but touches no file', async () => {
      const mgr = await mk();
      fs.writeFileSync(path.join(own, 'Home-Q4_K_M.gguf'), Buffer.alloc(2));
      put('deep/er/Away-Q8_0.gguf', 9);
      const folders = await mgr.addModelFolder(drive);
      expect(folders.map((f) => [f.name, f.builtIn, f.modelCount])).toEqual([['This computer', true, 1], ['SanDisk', false, 1]]);
      const rows = await mgr.installedModels();
      expect(rows.map((r) => r.id)).toEqual(['Home-Q4_K_M', 'Away-Q8_0']);
      expect(rows[0].folder).toBeUndefined();                       // the app's own rows are exactly as before
      expect(rows[1].folder).toEqual({ path: drive, name: 'SanDisk', connected: true });
      await mgr.removeModelFolder(drive);
      expect((await mgr.installedModels()).map((r) => r.id)).toEqual(['Home-Q4_K_M']);
      expect(fs.existsSync(path.join(drive, 'deep/er/Away-Q8_0.gguf'))).toBe(true);   // Remove touched nothing
    });

    it('an unplugged drive\'s models stay listed, marked not connected, and come back when it returns', async () => {
      const mgr = await mk();
      put('M-Q4_K_M.gguf', 7);
      await mgr.addModelFolder(drive);
      await mgr.installedModels();                                   // remembers what is there
      await vi.waitFor(() => expect(readEngineConfig(home).modelFolders[0].seen).toHaveLength(1));
      const gone = `${drive}.unplugged`;
      fs.renameSync(drive, gone);
      // The open screen's cheap check notices the root changed and re-reads the drive (no waiting for a reopen).
      await mgr.modelFolders({ probe: true });
      const away = await mgr.installedModels();
      expect(away).toHaveLength(1);
      expect(away[0]).toMatchObject({ id: 'M-Q4_K_M', sizeBytes: 7, folder: { name: 'SanDisk', connected: false } });
      expect((await mgr.modelFolders())[1]).toMatchObject({ connected: false, modelCount: 1 });
      fs.renameSync(gone, drive);
      await mgr.modelFolders({ probe: true });          // plugged back in: the same cheap check brings it back
      expect((await mgr.installedModels())[0].folder!.connected).toBe(true);
    });

    it('a model id held by two folders is listed once, the first folder\'s, and the other copy is not deleted', async () => {
      const mgr = await mk();
      const second = path.join(root, 'Second'); fs.mkdirSync(second);
      put('Same-Q4_K_M.gguf', 5); fs.writeFileSync(path.join(second, 'Same-Q4_K_M.gguf'), Buffer.alloc(6));
      await mgr.addModelFolder(drive); await mgr.addModelFolder(second);
      const rows = await mgr.installedModels();
      expect(rows).toHaveLength(1);
      expect(rows[0].folder!.path).toBe(drive);
      await mgr.deleteModel('Same-Q4_K_M');
      expect(fs.existsSync(path.join(second, 'Same-Q4_K_M.gguf'))).toBe(true);
    });

    it('delete removes exactly the model\'s own files: its parts, vision file and manifest - never a neighbour, a drafter, a link or a note', async () => {
      const mgr = await mk();
      put('m/Eye-Q4_K_M.gguf', 10); put('m/mmproj-Eye-F16.gguf', 3); put('m/Eye-Q4_K_M.gguf.download.json', 1);
      put('m/mtp-Eye-Q4_K_M.gguf', 8);            // a drafter beside it: another job's file
      put('m/notes.txt'); put('m/Other-Q8_0.gguf'); put('keep/Keep-Q4_K_M.gguf');
      await mgr.addModelFolder(drive);
      const before = (await mgr.installedModels()).find((r) => r.id === 'Eye-Q4_K_M')!;
      expect(before.files!.map((f) => f.name).sort()).toEqual(['Eye-Q4_K_M.gguf', 'Eye-Q4_K_M.gguf.download.json', 'mmproj-Eye-F16.gguf']);
      await mgr.deleteModel('Eye-Q4_K_M');
      const left = fs.readdirSync(path.join(drive, 'm')).sort();
      expect(left).toEqual(['Other-Q8_0.gguf', 'mtp-Eye-Q4_K_M.gguf', 'notes.txt']);
      expect(fs.existsSync(path.join(drive, 'keep', 'Keep-Q4_K_M.gguf'))).toBe(true);
    });

    it('delete never follows a link out of the folder', async () => {
      const mgr = await mk();
      const outside = path.join(root, 'outside.gguf'); fs.writeFileSync(outside, 'precious');
      put('Real-Q4_K_M.gguf');
      await mgr.addModelFolder(drive);
      await mgr.installedModels();
      // Swap the listed file for a link to something outside the folder, after the list was made.
      fs.rmSync(path.join(drive, 'Real-Q4_K_M.gguf')); fs.symlinkSync(outside, path.join(drive, 'Real-Q4_K_M.gguf'));
      await mgr.deleteModel('Real-Q4_K_M').catch(() => {});
      expect(fs.readFileSync(outside, 'utf8')).toBe('precious');
    });

    it('deleting from a drive that is not connected is refused with a plain message and removes nothing', async () => {
      const mgr = await mk();
      put('M-Q4_K_M.gguf');
      await mgr.addModelFolder(drive); await mgr.installedModels();
      await vi.waitFor(() => expect(readEngineConfig(home).modelFolders[0].seen).toHaveLength(1));   // remembered
      fs.renameSync(drive, `${drive}.unplugged`);
      await mgr.modelFolders({ probe: true });
      await mgr.installedModels();
      await expect(mgr.deleteModel('M-Q4_K_M')).rejects.toThrow(/SanDisk isn't connected/);
      expect(fs.existsSync(path.join(`${drive}.unplugged`, 'M-Q4_K_M.gguf'))).toBe(true);
    });

    it('the app\'s own folder\'s delete is unchanged when folders have been added', async () => {
      const mgr = await mk();
      fs.writeFileSync(path.join(own, 'Home-Q4_K_M.gguf'), Buffer.alloc(2)); put('Other-Q4_K_M.gguf');
      await mgr.addModelFolder(drive);
      await mgr.deleteModel('Home-Q4_K_M');
      expect(fs.existsSync(path.join(own, 'Home-Q4_K_M.gguf'))).toBe(false);
      expect(fs.existsSync(path.join(drive, 'Other-Q4_K_M.gguf'))).toBe(true);
    });

    it('refuses a folder inside, or containing, the app\'s own, and one already listed', async () => {
      const mgr = await mk();
      fs.mkdirSync(path.join(own, 'sub'));
      await expect(mgr.addModelFolder(path.join(own, 'sub'))).rejects.toThrow(/app's own model folder/);
      await expect(mgr.addModelFolder(root)).rejects.toThrow(/contains the app's own/);
      await mgr.addModelFolder(drive);
      await expect(mgr.addModelFolder(drive)).rejects.toThrow(/already in the list/);
    });

    it('downloads go to This computer until a folder is chosen; removing the chosen folder puts them back', async () => {
      const mgr = await mk();
      await mgr.addModelFolder(drive);
      expect(mgr.downloadTarget()).toMatchObject({ dir: own, builtIn: true });
      await mgr.setDownloadFolder(drive);
      expect(mgr.downloadTarget()).toMatchObject({ dir: drive, name: 'SanDisk', builtIn: false });
      await expect(mgr.setDownloadFolder('/not/listed')).rejects.toThrow(/not in the list/);
      await mgr.removeModelFolder(drive);
      expect(mgr.downloadTarget()).toMatchObject({ dir: own, builtIn: true });
    });

    it('removing a folder is refused while one of its models is answering a message', async () => {
      const mgr = await mk();
      put('Busy-Q4_K_M.gguf');
      await mgr.addModelFolder(drive);
      vi.spyOn(mgr, 'inFlightFor').mockReturnValue(1);
      await expect(mgr.removeModelFolder(drive)).rejects.toThrow(/answering a message/);
      expect(readEngineConfig(home).modelFolders).toHaveLength(1);
    });

    it('the settings file names each complete model on the drive by its absolute path - and never a half-downloaded one or a drafter', async () => {
      const mgr = await mk();
      put('My Drive/Full-Q4_K_M.gguf'); put('My Drive/mtp-Full-Q4_K_M.gguf'); put('Half-Q8_0-00001-of-00003.gguf');
      put('Eye-Q4_K_M.gguf'); put('mmproj-Eye-F16.gguf');
      await mgr.addModelFolder(drive);
      (mgr as any).writeModelPresets();
      const ini = fs.readFileSync(presetFilePath(home.root), 'utf8');
      expect(ini).toContain(`[Full-Q4_K_M]\nmodel = ${path.join(drive, 'My Drive', 'Full-Q4_K_M.gguf')}`);
      expect(ini).toContain(`mmproj = ${path.join(drive, 'mmproj-Eye-F16.gguf')}`);
      expect(ini).not.toContain('Half-Q8_0');
      expect(ini).not.toMatch(/\[mtp-/);
    });

    it('an unplugged drive writes no section for its models (a missing file would only be a ghost row)', async () => {
      const mgr = await mk();
      put('M-Q4_K_M.gguf');
      await mgr.addModelFolder(drive);
      fs.renameSync(drive, `${drive}.unplugged`);
      await mgr.modelFolders({ probe: true });
      await mgr.installedModels();
      (mgr as any).writeModelPresets();
      expect(fs.readFileSync(presetFilePath(home.root), 'utf8')).not.toContain('M-Q4_K_M');
    });

    it('a send to the app\'s own model never scans the drives; a send to an id nobody knows does, once (F1)', async () => {
      plantInstall();
      own = path.join(root, 'own'); fs.mkdirSync(own, { recursive: true });
      drive = path.join(root, 'SanDisk'); fs.mkdirSync(drive, { recursive: true });
      await updateEngineConfig(home, { cacheDir: own });
      fs.writeFileSync(path.join(own, 'Home-Q4_K_M.gguf'), Buffer.alloc(2));
      put('Away-Q8_0.gguf');
      const idx = new ModelFolderIndex();
      const refresh = vi.spyOn(idx, 'refresh');
      const mgr = new EngineManager(home, userData, 9999, { folderIndex: idx });
      await mgr.addModelFolder(drive);
      (mgr as any).supervisor = { ensureServable: async () => true };
      refresh.mockClear();
      await mgr.ensureServable('Home-Q4_K_M');             // the app's own model
      await mgr.ensureServable('Away-Q8_0');                // a model already known on the drive
      expect(refresh).not.toHaveBeenCalled();
      await mgr.ensureServable('Nobody-Q4_K_M');            // unknown: a drive plugged in later could hold it
      await mgr.ensureServable('Nobody-Q4_K_M');
      expect(refresh).toHaveBeenCalledTimes(2);             // asked twice, but as a plain reader (the index answers once)
      expect(refresh.mock.calls.every((c) => (c[1] as any)?.maxAgeMs > 0)).toBe(true);
    });

    it('opening Settings asks the drives once however many parts of the screen ask (F4)', async () => {
      const idx = new ModelFolderIndex();
      const scanSpy = vi.spyOn(idx as any, 'scan');
      plantInstall();
      own = path.join(root, 'own'); fs.mkdirSync(own, { recursive: true });
      drive = path.join(root, 'SanDisk'); fs.mkdirSync(drive, { recursive: true });
      put('M-Q4_K_M.gguf');
      await updateEngineConfig(home, { cacheDir: own });
      const mgr = new EngineManager(home, userData, 9999, { folderIndex: idx });
      await mgr.addModelFolder(drive);
      scanSpy.mockClear();
      await Promise.all([mgr.modelFolders(), mgr.modelFolders(), mgr.installedModels()]);
      expect(scanSpy).not.toHaveBeenCalled();               // the scan addModelFolder just did is fresh enough
    });

    it('the first send after an engine start does not rewrite the settings file (F7)', async () => {
      const mgr = await mk();
      put('M-Q4_K_M.gguf');
      await mgr.addModelFolder(drive);
      (mgr as any).writeModelPresets();                      // the file as the spawn left it (a poll's read no longer counts as a write)
      const writes = vi.spyOn(mgr as any, 'writeModelPresets');
      (mgr as any).supervisor = { ensureServable: async () => true };
      await mgr.ensureServable('M-Q4_K_M');
      expect(writes).not.toHaveBeenCalled();
    });

    it('one supervisor poll reads config.json no more often than before folders existed: twice (final review)', async () => {
      // Every model poll (10 s, 400 ms while loading) runs on the main thread; each read parses the whole file, which
      // carries up to 500 remembered rows per folder. The poll's own folder listing reuses the read it just made.
      const mgr = await mk();
      put('Old-Q4_K_M.gguf');
      await mgr.addModelFolder(drive);
      const reads = vi.spyOn(home, 'readJson');
      (mgr as any).spawnConfig(false);                       // what the supervisor's cacheDir() does at the top of a poll
      (mgr as any).externalEngineModels();                   // and the listing it then asks for
      expect(reads.mock.calls.filter(([n]) => n === 'config.json')).toHaveLength(2);
    });

    it('the folder card count for This computer follows a delete or a finished download while Settings stays open (final review)', async () => {
      const mgr = await mk();
      put('Old-Q4_K_M.gguf');
      await mgr.addModelFolder(drive);
      fs.writeFileSync(path.join(own, 'Home-Q4_K_M.gguf'), Buffer.alloc(8));
      const count = async () => (await mgr.modelFolders({ probe: true })).find((f) => f.builtIn)!.modelCount;
      expect(await mgr.modelFolders()).toBeTruthy();
      expect(await count()).toBe(1);
      fs.rmSync(path.join(own, 'Home-Q4_K_M.gguf'));          // deleted in the app's own folder
      await mgr.refreshModels();                               // every delete and finished download calls this
      expect(await count()).toBe(0);
    });

    it('a poll between the folder refresh and the send does not make the settings file look current (final review)', async () => {
      // A drive plugged in while running: the supervisor's model poll must not mark models.ini current without
      // writing it, or the send skips the rewrite and the router answers "model not found".
      const mgr = await mk();
      put('Old-Q4_K_M.gguf');
      await mgr.addModelFolder(drive);
      (mgr as any).writeModelPresets();
      put('New-Q4_K_M.gguf');
      await (mgr as any).refreshFolders(2500);               // the index now knows New-Q4_K_M
      (mgr as any).spawnConfig(false); (mgr as any).spawnConfig(false);   // two polls land before the send
      const writes = vi.spyOn(mgr as any, 'writeModelPresets');
      (mgr as any).supervisor = { ensureServable: async () => true };
      await mgr.ensureServable('New-Q4_K_M');
      expect(writes).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(presetFilePath(home.root), 'utf8')).toContain('[New-Q4_K_M]');
    });

    it('deleting refuses when the files changed since the popup listed them, and removes nothing (F8)', async () => {
      const mgr = await mk();
      put('m/Eye-Q4_K_M.gguf', 10);
      await mgr.addModelFolder(drive);
      await mgr.installedModels();
      put('m/Eye-Q4_K_M.gguf.download.json', 1);              // a manifest appears after the popup was drawn
      await expect(mgr.deleteModel('Eye-Q4_K_M', ['Eye-Q4_K_M.gguf'])).rejects.toThrow(/changed since the list was shown/);
      expect(fs.existsSync(path.join(drive, 'm', 'Eye-Q4_K_M.gguf'))).toBe(true);
      await mgr.deleteModel('Eye-Q4_K_M', ['Eye-Q4_K_M.gguf', 'Eye-Q4_K_M.gguf.download.json']);   // the list the user now sees
      expect(fs.existsSync(path.join(drive, 'm', 'Eye-Q4_K_M.gguf'))).toBe(false);
    });

    it('a folder whose look was cut short or skipped models carries one plain note; a clean one carries none (W-3)', async () => {
      const mgr = await mk();
      put('ok/Fine-Q4_K_M.gguf'); put('bad#dir/Hash-Q4_K_M.gguf');
      await mgr.addModelFolder(drive);
      expect((await mgr.modelFolders())[1].note).toBe("Some models here couldn't be listed.");
      fs.rmSync(path.join(drive, 'bad#dir'), { recursive: true });
      await (mgr as any).refreshFolders(2500);
      expect((await mgr.modelFolders())[1].note).toBeUndefined();
    });

    it('opening Settings draws from what is known and refreshes behind it; a folder never looked at is waited for (round 2, c)', async () => {
      plantInstall();
      own = path.join(root, 'own'); fs.mkdirSync(own, { recursive: true });
      drive = path.join(root, 'SanDisk'); fs.mkdirSync(drive, { recursive: true });
      put('M-Q4_K_M.gguf');
      await updateEngineConfig(home, { cacheDir: own });
      let slow = false; let release: () => void = () => {};
      const idx = new ModelFolderIndex({ scan: async (r) => {
        if (slow) await new Promise<void>((res) => { release = res; });
        return (await import('../src/main/engine/model-folders')).scanModelFolder(r);
      }, now: () => Date.now() + (slow ? 60_000 : 0) });
      const mgr = new EngineManager(home, userData, 9999, { folderIndex: idx });
      await mgr.addModelFolder(drive);                       // the folder is known now
      slow = true;                                           // the drive turns slow, and the last look is old
      const t = Date.now();
      const list = await mgr.modelFolders();                 // must NOT wait for the slow scan
      expect(Date.now() - t).toBeLessThan(1000);
      expect(list[1].connected).toBe(true);
      expect(list[1].modelCount).toBe(1);
      release(); await new Promise((r) => setTimeout(r, 20));
    });

    it('the open screen\'s check sends the same list again when nothing changed, and a fresh one when something did (round 2, e)', async () => {
      const mgr = await mk();
      put('M-Q4_K_M.gguf');
      await mgr.addModelFolder(drive);
      await mgr.modelFolders();
      await new Promise((r) => setTimeout(r, 30));           // the refresh behind the first answer lands
      const a = await mgr.modelFolders({ probe: true });     // picks that refresh up
      const b = await mgr.modelFolders({ probe: true });
      expect(b).toBe(a);                                     // nothing changed: not rebuilt (own folder not walked again)
      put('N-Q4_K_M.gguf');
      await (mgr as any).refreshFolders(2500);
      const c = await mgr.modelFolders({ probe: true });
      expect(c).not.toBe(b);
      expect(c[1].modelCount).toBe(2);
    });

    // ---- A model the engine cannot load ----
    const QWEN4_LOG = [
      "[45273] 0.00.056.041 I srv    load_model: loading model '/x/Qwen4.gguf'",
      "[45273] 0.00.406.873 E llama_model_load: error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'",
      '[45273] 0.00.406.882 E llama_model_load_from_file_impl: failed to load model',
      '[45273] 0.00.756.333 E srv  llama_server: exiting due to model loading error',
      '2.29.886.834 I srv    operator(): instance name=Qwen4 exited with status 1',
    ].join('\n');
    const routerFails = (id: string) => new Response(JSON.stringify({ error: { code: 500, message: `model name=${id} failed to load`, type: 'server_error' } }), { status: 500 });
    const sendFor = (mgr: any, id: string, log: string) => {
      mgr.supervisor = { trackedFetch: async () => routerFails(id), loadFailureOutput: () => log, latestModels: () => null };
      return mgr.registryHook().fetchImpl()('http://x/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: id }) });
    };

    it('a send that fails to load answers with the engine\'s own reason and a verdict, and records it for model settings', async () => {
      const mgr = await mk();
      const res = await sendFor(mgr, 'Qwen4', QWEN4_LOG);
      expect(res.status).toBe(500);
      const err = (await res.json()).error;
      expect(err.type).toBe('model_load_failed');
      expect(err.message).toBe("error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'");
      expect(err.metadata.loadFailure).toMatchObject({ kind: 'permanent', code: 'newer-engine' });
      await vi.waitFor(() => expect(mgr.modelSettings('Qwen4').lastLoadError).toMatch(/needs a newer version of the local engine.*qwen4/));
    });

    it('an error that is not a load failure passes through untouched', async () => {
      const mgr = await mk();
      (mgr as any).supervisor = { trackedFetch: async () => new Response('{"error":{"message":"the request exceeds the available context size"}}', { status: 400 }), loadFailureOutput: () => '', latestModels: () => null };
      const res = await (mgr as any).registryHook().fetchImpl()('http://x', { method: 'POST', body: JSON.stringify({ model: 'Qwen4' }) });
      expect((await res.json()).error.message).toMatch(/exceeds the available context/);
    });

    it('a model on a drive that is not connected says so by name, whatever the engine\'s words were', async () => {
      const mgr = await mk();
      put('Away-Q8_0.gguf');
      await mgr.addModelFolder(drive);
      await mgr.installedModels();
      await vi.waitFor(() => expect(readEngineConfig(home).modelFolders[0].seen).toHaveLength(1));   // the remembered row is saved
      fs.renameSync(drive, `${drive}.unplugged`);
      await mgr.modelFolders({ probe: true });
      const res = await sendFor(mgr, 'Away-Q8_0', QWEN4_LOG.replace(/Qwen4/g, 'Away-Q8_0'));
      const err = (await res.json()).error;
      expect(err.metadata.loadFailure).toMatchObject({ kind: 'permanent', code: 'drive-away' });
      await vi.waitFor(() => expect(mgr.modelSettings('Away-Q8_0').lastLoadError).toMatch(/isn't connected/));
    });

    it('the failed-to-load note goes away once the model is loaded', async () => {
      const mgr = await mk();
      await sendFor(mgr, 'Qwen4', QWEN4_LOG);
      await vi.waitFor(() => expect(mgr.modelSettings('Qwen4').lastLoadError).toBeTruthy());
      (mgr as any).clearLoadErrorsOfLoaded([{ id: 'Qwen4', state: 'loaded' }]);
      await vi.waitFor(() => expect(mgr.modelSettings('Qwen4').lastLoadError).toBeUndefined());
    });

    it('a half-failed scan never shrinks the remembered rows or the settings file (F2)', async () => {
      const mgr = await mk();
      put('a/One-Q4_K_M.gguf'); put('b/Two-Q4_K_M.gguf');
      await mgr.addModelFolder(drive);
      await mgr.installedModels();
      await vi.waitFor(() => expect(readEngineConfig(home).modelFolders[0].seen).toHaveLength(2));
      fs.chmodSync(path.join(drive, 'b'), 0o000);
      try {
        await (mgr as any).refreshFolders(2500);
        const rows = await mgr.installedModels();
        expect(rows.map((r) => r.id).sort()).toEqual(['One-Q4_K_M', 'Two-Q4_K_M']);
        (mgr as any).writeModelPresets();
        expect(fs.readFileSync(presetFilePath(home.root), 'utf8')).toContain('[Two-Q4_K_M]');
        // settle: the assertion is that NOTHING changed - a partial look must not shrink the remembered list.
        await new Promise((r) => setTimeout(r, 50));
        expect(readEngineConfig(home).modelFolders[0].seen).toHaveLength(2);
      } finally { fs.chmodSync(path.join(drive, 'b'), 0o755); }
    });

    it('a hand-edited folder path that is not a folder shows as not connected and stops nothing', async () => {
      const mgr = await mk();
      await home.mutateJson('config.json', (c: any) => ({ ...c, engine: { ...c.engine, modelFolders: [{ path: path.join(root, 'never-existed'), name: 'Ghost' }] } }));
      const rows = await mgr.installedModels();
      expect(rows).toEqual([]);
      expect((await mgr.modelFolders())[1]).toMatchObject({ name: 'Ghost', connected: false, modelCount: 0 });
    });
  });

});

// Launch auto-update of the local engine. EngineAcquisition.install() marks a directory complete BEFORE the
// binary runs, and installed() prefers the pinned version, so an engine that unpacks but will not START would
// shadow a working older one.
describe('launch auto-update', () => {
  let root: string;
  let userData: string;
  let engineRoot: string;
  let home: NativeHome;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-auto-'));
    userData = path.join(root, 'userData');
    engineRoot = path.join(userData, 'engine');
    home = new NativeHome(root);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    // WHY maxRetries: same late-write teardown race as the suite above.
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  /** Plant a usable install of an arbitrary version — the point of these tests is
   *  the version MISMATCH, so the version has to be a parameter. */
  function plant(version: string, backend = 'cpu'): string {
    const dir = path.join(engineRoot, `${version}-${backend}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'llama-server.exe'), 'fake');
    fs.writeFileSync(path.join(dir, '.complete'),
      JSON.stringify({ version, backend, binaryRelPath: 'llama-server.exe' }));
    return dir;
  }

  const OLD = 'b0001'; // any version that is not the pin

  describe('EngineManager.autoUpdateOnLaunch', () => {
    it('updates when the installed engine is older than the pin', async () => {
      plant(OLD);
      const mgr = new EngineManager(home, userData, 9999);
      const install = vi.spyOn(mgr, 'install').mockResolvedValue(undefined);
      await mgr.autoUpdateOnLaunch();
      expect(install).toHaveBeenCalledTimes(1);
    });

    it('does NOT first-install when no engine is present — that stays the user\'s call', async () => {
      const mgr = new EngineManager(home, userData, 9999);
      const install = vi.spyOn(mgr, 'install').mockResolvedValue(undefined);
      await mgr.autoUpdateOnLaunch();
      expect(install).not.toHaveBeenCalled();
    });

    it('does nothing when the installed engine already matches the pin', async () => {
      plant(ENGINE_VERSION);
      const mgr = new EngineManager(home, userData, 9999);
      const install = vi.spyOn(mgr, 'install').mockResolvedValue(undefined);
      await mgr.autoUpdateOnLaunch();
      expect(install).not.toHaveBeenCalled();
    });

    it('skips while the engine is running — swapping the binary would unload a resident model', async () => {
      plant(OLD);
      const mgr = new EngineManager(home, userData, 9999);
      // Stand in for a supervisor that already booted (a session restored fast
      // enough can start one before this runs). Next launch picks the update up.
      (mgr as unknown as { supervisor: { status: () => string } }).supervisor = { status: () => 'running' };
      const install = vi.spyOn(mgr, 'install').mockResolvedValue(undefined);
      await mgr.autoUpdateOnLaunch();
      expect(install).not.toHaveBeenCalled();
    });

    it('leaves the engine STOPPED afterwards — nobody asked for a process at startup', async () => {
      plant(OLD);
      const mgr = new EngineManager(home, userData, 9999);
      const stop = vi.fn(async () => {});
      // install() leaves the engine running by design; the auto path must undo that.
      vi.spyOn(mgr, 'install').mockImplementation(async () => {
        (mgr as unknown as { supervisor: unknown }).supervisor = { status: () => 'running', stop };
      });
      await mgr.autoUpdateOnLaunch();
      expect(stop).toHaveBeenCalledTimes(1);
    });

    it('never throws, and leaves the working engine in place, when the update fails', async () => {
      const oldDir = plant(OLD);
      const mgr = new EngineManager(home, userData, 9999);
      vi.spyOn(mgr, 'install').mockRejectedValue(new Error('offline'));
      await expect(mgr.autoUpdateOnLaunch()).resolves.toBeUndefined();
      expect(fs.existsSync(path.join(oldDir, '.complete'))).toBe(true);
      expect(mgr.status().installedVersion).toBe(OLD);
    });
  });

  describe('EngineManager.autoUpdateOnLaunch — the swap itself', () => {
    type Internals = {
      acquisition: EngineAcquisition;
      supervisor: unknown;
      supervisorBinary: string | null;
      swapGate: Promise<void> | null;
      verifyBoot: (i: unknown) => Promise<void>;
      rebuildSupervisor: (i: unknown) => Promise<void>;
    };
    /** Stand-in for acquisition.install that follows its real protocol: ask
     *  beforeReveal at the last moment, then make the new install visible. */
    function fakeAcquisitionInstall(mgr: EngineManager, onBeforeReveal?: () => void) {
      const inner = mgr as unknown as Internals;
      return vi.spyOn(inner.acquisition, 'install').mockImplementation(async (asset, _onP, opts = {}) => {
        onBeforeReveal?.();
        if (opts.beforeReveal && !opts.beforeReveal()) throw new EngineInstallDeferred();
        const dir = plant(ENGINE_VERSION, asset.backend);
        return { version: ENGINE_VERSION, backend: asset.backend, binaryPath: path.join(dir, 'llama-server.exe'), dir };
      });
    }

    // WHY skipped on macOS: there is no Vulkan build for the Mac (engine-pin.ts lists only Metal there), so the
    // install never starts and nothing is attempted — same reason as the user-pressed sibling below.
    it.skipIf(process.platform === 'darwin')('a graphics build that will not start keeps the old engine and never falls back to the CPU build', async () => {
      const oldDir = plant(OLD, 'vulkan');
      await updateEngineConfig(home, { backend: 'vulkan' });
      const mgr = new EngineManager(home, userData, 9999);
      const acqInstall = fakeAcquisitionInstall(mgr);
      vi.spyOn(mgr as unknown as Internals, 'verifyBoot').mockRejectedValue(new Error('no Vulkan driver'));
      await mgr.autoUpdateOnLaunch();
      // One attempt, at the user's own backend — no second, CPU, attempt.
      expect(acqInstall.mock.calls.map(([a]) => a.backend)).toEqual(['vulkan']);
      expect(readEngineConfig(home).backend).toBe('vulkan');
      expect(fs.existsSync(path.join(oldDir, '.complete'))).toBe(true);
      expect(mgr.status().installedVersion).toBe(OLD);
    });

    it.skipIf(process.platform === 'darwin')('a user-pressed install still falls back to the CPU build when the graphics build will not start', async () => {
      await updateEngineConfig(home, { backend: 'vulkan' });
      const mgr = new EngineManager(home, userData, 9999);
      const acqInstall = fakeAcquisitionInstall(mgr);
      vi.spyOn(mgr as unknown as Internals, 'verifyBoot').mockImplementation(async (i: any) => {
        if (i.backend === 'vulkan') throw new Error('no Vulkan driver');
      });
      await mgr.install();
      expect(acqInstall.mock.calls.map(([a]) => a.backend)).toEqual(['vulkan', 'cpu']);
    });

    // Update on a working graphics engine: a new build that will not start must not swap in the slow one.
    it.skipIf(process.platform === 'darwin')('a user-pressed update keeps the working graphics engine when the new build will not start', async () => {
      const oldDir = plant(OLD, 'vulkan');
      await updateEngineConfig(home, { backend: 'vulkan' });
      const mgr = new EngineManager(home, userData, 9999);
      const acqInstall = fakeAcquisitionInstall(mgr);
      vi.spyOn(mgr as unknown as Internals, 'verifyBoot').mockRejectedValue(new Error('no Vulkan driver'));
      await expect(mgr.install()).rejects.toThrow(/Kept the current engine.*no Vulkan driver/s);
      expect(acqInstall.mock.calls.map(([a]) => a.backend)).toEqual(['vulkan']);
      expect(readEngineConfig(home).backend).toBe('vulkan');
      expect(fs.existsSync(path.join(oldDir, '.complete'))).toBe(true);
      expect(mgr.status()).toMatchObject({ installedVersion: OLD, backend: 'vulkan' });
    });

    // A dropped download is not a build that will not start: falling back would save the slow build as the choice.
    it.skipIf(process.platform === 'darwin')('a graphics download that fails makes no CPU attempt and saves no backend', async () => {
      const mgr = new EngineManager(home, userData, 9999);
      const acqInstall = vi.spyOn((mgr as unknown as Internals).acquisition, 'install').mockRejectedValue(new Error('terminated'));
      await expect(mgr.install()).rejects.toThrow('terminated');
      expect(acqInstall.mock.calls.map(([a]) => a.backend)).toEqual(['vulkan']);
      expect(readEngineConfig(home).backend).toBeNull();
    });

    it('a running install is visible in status(), and a second press joins it', async () => {
      const mgr = new EngineManager(home, userData, 9999);
      let fail!: (e: Error) => void;
      const acqInstall = vi.spyOn((mgr as unknown as Internals).acquisition, 'install').mockImplementation(async (_a, onP) => {
        onP({ kind: 'download', receivedBytes: 5, totalBytes: 10 });
        return new Promise((_r, reject) => { fail = reject; });
      });
      const seen: Array<boolean | undefined> = [];
      mgr.on('status-changed', () => seen.push(mgr.status().installing));
      const first = mgr.install();
      await vi.waitFor(() => expect(acqInstall).toHaveBeenCalled());
      expect(mgr.status()).toMatchObject({ installing: true, installProgress: { kind: 'download', receivedBytes: 5 } });
      const second = mgr.install();
      fail(new Error('terminated'));
      await expect(first).rejects.toThrow('terminated');
      await expect(second).rejects.toThrow('terminated');
      expect(acqInstall).toHaveBeenCalledTimes(1);
      expect(mgr.status().installing).toBe(false);
      expect(seen[0]).toBe(true);
      expect(seen.at(-1)).toBe(false);
    });

    // The "would not start" mark must not survive into the next press.
    it.skipIf(process.platform === 'darwin')('after a build that would not start, a later failed download still makes no CPU attempt', async () => {
      const mgr = new EngineManager(home, userData, 9999);
      const acqInstall = fakeAcquisitionInstall(mgr);
      vi.spyOn(mgr as unknown as Internals, 'verifyBoot').mockRejectedValue(new Error('will not start'));
      await expect(mgr.install()).rejects.toThrow();
      acqInstall.mockReset();
      acqInstall.mockRejectedValue(new Error('terminated'));
      await expect(mgr.install()).rejects.toThrow('terminated');
      expect(acqInstall).toHaveBeenCalledTimes(1);
    });

    it('a chat started during the download postpones the swap to the next launch', async () => {
      const oldDir = plant(OLD);
      const mgr = new EngineManager(home, userData, 9999);
      const verify = vi.spyOn(mgr as unknown as Internals, 'verifyBoot').mockResolvedValue(undefined);
      const progress = vi.fn();
      mgr.on('install-progress', progress);
      // The engine is started (by a chat) while the archive downloads.
      fakeAcquisitionInstall(mgr, () => {
        (mgr as unknown as Internals).supervisor = { status: () => 'running', stop: vi.fn(async () => {}) };
      });
      await expect(mgr.autoUpdateOnLaunch()).resolves.toBeUndefined();
      expect(verify).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(oldDir, '.complete'))).toBe(true);
      expect((mgr as unknown as { currentInstall: () => { version: string } }).currentInstall().version).toBe(OLD);
      // Postponing is not a failure: nothing tells the user something went wrong.
      expect(progress.mock.calls.some(([p]) => p.kind === 'error')).toBe(false);
      expect((mgr as unknown as Internals).swapGate).toBeNull();
    });

    it('a build that will not start is tried twice in the background, then left for the Update button', async () => {
      plant(OLD);
      const mgr = new EngineManager(home, userData, 9999);
      const acqInstall = fakeAcquisitionInstall(mgr);
      vi.spyOn(mgr as unknown as Internals, 'verifyBoot').mockRejectedValue(new Error('will not start'));
      for (let i = 0; i < 4; i++) await mgr.autoUpdateOnLaunch();
      expect(acqInstall).toHaveBeenCalledTimes(2);
      // A user-pressed install is never capped.
      await expect(mgr.install()).rejects.toThrow();
      expect(acqInstall.mock.calls.length).toBeGreaterThan(2);
    });

    it('being offline never counts toward that cap', async () => {
      plant(OLD);
      const mgr = new EngineManager(home, userData, 9999);
      const acqInstall = vi.spyOn((mgr as unknown as Internals).acquisition, 'install').mockRejectedValue(new Error('offline'));
      for (let i = 0; i < 4; i++) await mgr.autoUpdateOnLaunch();
      expect(acqInstall).toHaveBeenCalledTimes(4);
    });

    it('an engine start already on its way when the swap is decided postpones the swap', async () => {
      plant(OLD);
      const mgr = new EngineManager(home, userData, 9999);
      const verify = vi.spyOn(mgr as unknown as Internals, 'verifyBoot').mockResolvedValue(undefined);
      // A chat has entered rebuildSupervisor but not yet reached ensureRunning, so
      // the supervisor still reads 'stopped'.
      fakeAcquisitionInstall(mgr, () => { (mgr as unknown as { startsPending: number }).startsPending = 1; });
      await mgr.autoUpdateOnLaunch();
      expect(verify).not.toHaveBeenCalled();
      expect((mgr as unknown as { currentInstall: () => { version: string } }).currentInstall().version).toBe(OLD);
    });

    it('an engine start asked for during the swap waits for it, then runs the NEW engine', async () => {
      plant(OLD);
      const mgr = new EngineManager(home, userData, 9999);
      const inner = mgr as unknown as Internals;
      fakeAcquisitionInstall(mgr);
      let finishBoot!: () => void;
      let chatStart: Promise<void> | null = null;
      let startedDuringSwap = false;
      vi.spyOn(inner, 'verifyBoot').mockImplementation(() => new Promise<void>((resolve) => {
        // A chat asks for the engine while the new build's test boot is running,
        // holding the install it read before the swap (the old one).
        const oldInstall = { version: OLD, backend: 'cpu', binaryPath: path.join(engineRoot, `${OLD}-cpu`, 'llama-server.exe') };
        chatStart = inner.rebuildSupervisor(oldInstall).then(() => { startedDuringSwap = inner.swapGate !== null; });
        finishBoot = resolve;
      }));
      const update = mgr.autoUpdateOnLaunch();
      await vi.waitFor(() => expect(finishBoot).toBeTypeOf('function'));
      expect(inner.supervisor).toBeNull();      // the chat is waiting, not starting
      finishBoot();
      await update;
      await chatStart;
      expect(startedDuringSwap).toBe(false);
      // Re-read after the wait: the old binary it was holding has been pruned.
      expect(inner.supervisorBinary).toContain(`${ENGINE_VERSION}-`);
      expect(fs.existsSync(inner.supervisorBinary!)).toBe(true);
    });
  });

  describe('EngineManager.install — what may be discarded', () => {
    it('keeps a pre-existing install of the pinned version when a re-install fails to boot', async () => {
      // install() is idempotent, so a transient boot failure there must not delete a working build. Every
      // backend is planted so nothing downloads.
      const dir = plant(ENGINE_VERSION, 'cpu');
      plant(ENGINE_VERSION, 'vulkan');
      plant(ENGINE_VERSION, 'metal');
      const mgr = new EngineManager(home, userData, 9999);
      // Every backend attempt fails to boot; install() then rejects.
      vi.spyOn(mgr as unknown as { verifyBoot: () => Promise<void> }, 'verifyBoot')
        .mockRejectedValue(new Error('port busy'));
      await expect(mgr.install()).rejects.toThrow();
      expect(fs.existsSync(path.join(dir, '.complete'))).toBe(true);
      expect(mgr.status().installedVersion).toBe(ENGINE_VERSION);
    });
  });

  describe('EngineAcquisition.discard', () => {
    it('removes an install so installed() falls back to the older working one', () => {
      plant(OLD);
      const newDir = plant(ENGINE_VERSION);
      const acq = new EngineAcquisition(engineRoot);
      // Pinned wins while it is on disk — that is exactly the shadowing hazard.
      expect(acq.installed()?.version).toBe(ENGINE_VERSION);
      expect(acq.discard({ version: ENGINE_VERSION, backend: 'cpu', binaryPath: '', dir: newDir })).toBe(true);
      expect(acq.installed()?.version).toBe(OLD);
    });
  });

  describe('EngineAcquisition.pruneOthers', () => {
    it('removes other installs but never touches non-install siblings', () => {
      const oldDir = plant(OLD);
      const keepDir = plant(ENGINE_VERSION);
      // install() manages these itself — pruning must not race it.
      const archive = path.join(engineRoot, 'llama-x.tar.gz.download');
      fs.writeFileSync(archive, 'partial');
      const scratch = path.join(engineRoot, `${ENGINE_VERSION}-vulkan.unpacking`);
      fs.mkdirSync(scratch, { recursive: true });

      new EngineAcquisition(engineRoot)
        .pruneOthers({ version: ENGINE_VERSION, backend: 'cpu', binaryPath: '', dir: keepDir });

      expect(fs.existsSync(oldDir)).toBe(false);
      expect(fs.existsSync(keepDir)).toBe(true);
      expect(fs.existsSync(archive)).toBe(true);
      expect(fs.existsSync(scratch)).toBe(true);
    });
  });
});

describe('a chat on a computer with no engine', () => {
  it('is told in the not-set-up card, which has Open settings (Try again could never work)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-none-'));
    try {
      const mgr = new EngineManager(new NativeHome(root), path.join(root, 'userData'), 9999);
      await expect(mgr.registryHook().ensureRunning()).rejects.toMatchObject({ errorCode: 'not-set-up', message: expect.stringMatching(/engine install/) });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('why a model is not in memory reaches the chat', () => {
  it('a failed load is carried on the unloaded model until it loads or is unloaded on purpose', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-reason-'));
    try {
      const mgr = new EngineManager(new NativeHome(root), path.join(root, 'userData'), 9999);
      const row = { id: 'm', sizeBytes: 1, loaded: false, state: 'unloaded' as const };
      (mgr as any).supervisor = {
        latestModels: () => [row], unloadModel: async () => {},
        loadFailureOutput: () => '0.1 E llama_model_load: error loading model: unable to allocate Vulkan0 buffer\nsrv operator(): instance name=m exited with status 1\n',
      };
      const seen: any[] = [];
      mgr.on('models-changed', (m) => seen.push(m[0]));
      await mgr.explainLoadFailure('m', 500, JSON.stringify({ error: { message: 'model name=m failed to load' } }));
      const why = "There isn't enough memory to load this model.";
      expect(seen.at(-1)).toMatchObject({ state: 'unloaded', unloadReason: why });
      expect(mgr.latestModels()![0].unloadReason).toBe(why);
      await mgr.unloadModel('m');
      expect(mgr.latestModels()![0].unloadReason).toBeUndefined();
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); }
  });
});

describe('a new engine is never swapped in under a reply', () => {
  let root: string;
  let userData: string;
  let home: NativeHome;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-busy-'));
    userData = path.join(root, 'userData');
    home = new NativeHome(root);
  });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });

  function plant(backend: string) {
    const dir = path.join(userData, 'engine', `${ENGINE_VERSION}-${backend}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'llama-server'), 'fake');
    fs.writeFileSync(path.join(dir, '.complete'), JSON.stringify({ version: ENGINE_VERSION, backend, binaryRelPath: 'llama-server' }));
    return { version: ENGINE_VERSION, backend: backend as 'cpu', binaryPath: path.join(dir, 'llama-server'), dir };
  }

  it('an ordinary request keeps a busy engine instead of replacing it', async () => {
    const mgr = new EngineManager(home, userData, 9999);
    const stop = vi.fn(async () => {});
    Object.assign(mgr as any, { supervisor: { busy: () => true, stop }, supervisorBinary: '/old' });
    await (mgr as any).rebuildSupervisor(plant('cpu'));
    expect(stop).not.toHaveBeenCalled();
    expect((mgr as any).supervisorBinary).toBe('/old');
  });

  it('testing a new engine says it is checking', async () => {
    const mgr = new EngineManager(home, userData, 9999);
    const seen: string[] = [];
    mgr.on('install-progress', (p) => seen.push(p.kind));
    vi.spyOn(mgr as any, 'rebuildSupervisor').mockImplementation(async () => {
      (mgr as any).supervisor = { ensureRunning: async () => '' };
    });
    await (mgr as any).verifyBoot(plant('cpu'));
    expect(seen).toEqual(['checking']);
  });

  // Opening the model picker during the test used to rebuild to the old engine and stop the one being tried.
  it.skipIf(process.platform === 'darwin')('listing models while a switch is being tested leaves the tested engine alone', async () => {
    const old = plant('cpu');
    await updateEngineConfig(home, { backend: 'cpu' });
    const mgr = new EngineManager(home, userData, 9999);
    vi.spyOn((mgr as any).acquisition as EngineAcquisition, 'install').mockImplementation(async () => plant('vulkan') as any);
    const stop = vi.fn(async () => {});
    let underTest = '';
    vi.spyOn(mgr as any, 'verifyBoot').mockImplementation(async (i: any) => {
      underTest = i.binaryPath;
      Object.assign(mgr as any, { supervisor: { busy: () => false, stop }, supervisorBinary: i.binaryPath });
      await (mgr as any).rebuildSupervisor(old); // what catalogModels / liveModels do
    });
    await mgr.setBackend('vulkan');
    expect(stop).not.toHaveBeenCalled();
    expect((mgr as any).supervisorBinary).toBe(underTest);
  });
});

describe('a model that is answering cannot be deleted', () => {
  it('refuses, and leaves the file, instead of cutting the reply off', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-del-'));
    try {
      const home = new NativeHome(root);
      const cacheDir = path.join(root, 'cache');
      fs.mkdirSync(cacheDir);
      fs.writeFileSync(path.join(cacheDir, 'M-Q4_K_M.gguf'), 'weights');
      await updateEngineConfig(home, { cacheDir });
      const mgr = new EngineManager(home, path.join(root, 'userData'), 9999);
      (mgr as any).supervisor = { answeringFor: () => 1, status: () => 'running' };
      await expect(mgr.deleteModel('M-Q4_K_M')).rejects.toThrow('M-Q4_K_M is answering a message right now. Delete it when it has finished.');
      expect(fs.existsSync(path.join(cacheDir, 'M-Q4_K_M.gguf'))).toBe(true);
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); }
  });
});

describe('a model that needs a newer engine, when an update is waiting', () => {
  it.each([['b0001', 'engine-outdated'], [ENGINE_VERSION, 'newer-engine']])('installed %s reads as %s', async (version, code) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-old-'));
    try {
      const userData = path.join(root, 'userData');
      const dir = path.join(userData, 'engine', `${version}-cpu`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'llama-server'), 'fake');
      fs.writeFileSync(path.join(dir, '.complete'), JSON.stringify({ version, backend: 'cpu', binaryRelPath: 'llama-server' }));
      const mgr = new EngineManager(new NativeHome(root), userData, 9999);
      (mgr as any).supervisor = { latestModels: () => null, loadFailureOutput: () => "0.1 E llama_model_load: error loading model: unknown model architecture: 'x'\nsrv operator(): instance name=m exited with status 1\n" };
      const noted = vi.spyOn(mgr as any, 'noteLoadError');
      const f = await mgr.explainLoadFailure('m', 500, JSON.stringify({ error: { message: 'model name=m failed to load' } }));
      expect(f?.code).toBe(code);
      await noted.mock.results[0]?.value; // it saves in the background: removing the folder under it fails now and then
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); }
  });
});

describe('a saved setting the running engine cannot read', () => {
  it('is marked as waiting for the next start, not for a reply', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-preset-'));
    try {
      const home = new NativeHome(root);
      const mgr = new EngineManager(home, path.join(root, 'userData'), 9999);
      await updateModelSettings(home, 'm', { keepLoaded: true, pendingApply: true });
      expect(mgr.modelSettings('m').presetOff).toBeUndefined();
      (mgr as any).supervisor = { status: () => 'running', presetInForce: () => false };
      expect(mgr.modelSettings('m').presetOff).toBe(true);
      (mgr as any).supervisor = { status: () => 'running', presetInForce: () => true };
      expect(mgr.modelSettings('m').presetOff).toBeUndefined();
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); }
  });
});

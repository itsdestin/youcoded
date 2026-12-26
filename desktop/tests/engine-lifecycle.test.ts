// EngineManager lifecycle: what is installed, which chip and device the card shows, switching to a faster build, the
// model files on disk (downloads, vision, folders on a drive), load failures, and launch auto-update.
// Real child_process here; tests/engine-routing.test.ts drives the running router against a faked spawn.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs'; import * as path from 'path';
import {
  EngineManager, selectInstallAsset, resolveEffectiveContext,
} from '../src/main/engine/engine-manager';
import { backendDeviceRefusal, isDeviceClassLoadError, smallestCompleteModel, routerErrorText } from '../src/main/engine/backend-switch-rules';
import { EngineAcquisition, EngineInstallDeferred } from '../src/main/engine/engine-acquisition';
import { ENGINE_VERSION } from '../src/main/engine/engine-pin';
import { updateEngineConfig, readEngineConfig, updateModelSettings } from '../src/main/engine/engine-config';
import { presetFilePath } from '../src/main/engine/model-presets';
import { ModelFolderIndex } from '../src/main/engine/model-folders';
import { T, buildGguf } from './helpers/gguf-fixture';
import { makeRig, plantInstall, type Rig } from './helpers/engine-rig';

// Whether a faster-engine row is 'ready' or 'needs-prereqs' depends on THIS machine's AMD libraries; both must be drivable.
const prereq = vi.hoisted(() => ({ satisfied: true }));
vi.mock('../src/main/engine/rocm-prereqs', () => ({
  checkRocmPrereqs: () => ({
    backend: 'rocm', satisfied: prereq.satisfied, distro: 'Arch Linux',
    command: prereq.satisfied ? null : 'sudo pacman -S --needed rocm-hip-runtime hipblas rocblas',
    docsUrl: 'https://rocm.docs.amd.com/', explainer: 'AMD\'s software for its graphics chips.',
  }),
}));
// WHY: the manifest backfill would look every model up on Hugging Face (network, 45 s each when offline). Only the
// default lookups are replaced; the real backfill still runs.
vi.mock('../src/main/models/manifest-backfill', async (importActual) => ({
  ...(await importActual<typeof import('../src/main/models/manifest-backfill')>()),
  defaultBackfillLookups: () => ({
    curated: async () => [],
    search: async () => { throw new Error('the engine-manager suite must not reach the network'); },
    quantOptions: async () => { throw new Error('the engine-manager suite must not reach the network'); },
    now: () => 0,
  }),
}));

let rig: Rig;
beforeEach(() => { rig = makeRig('engine-life-'); });
afterEach(() => { vi.restoreAllMocks(); prereq.satisfied = true; return rig.cleanup(); });
const mgr = (opts: Record<string, unknown> = {}) => new EngineManager(rig.home, rig.userData, 9999, opts);
const plant = (backend = 'cpu', o: { version?: string; devices?: unknown } = {}) => plantInstall(rig.userData, backend, o);
const priv = (m: EngineManager) => m as any;
const settled = () => new Promise((r) => setTimeout(r, 0));
const write = (p: string, bytes: number | string | Buffer = 4) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, typeof bytes === 'number' ? Buffer.alloc(bytes) : bytes); return p; };
const cache = (...p: string[]) => path.join(rig.cacheDir, ...p);
const setCache = (dir = rig.cacheDir) => updateEngineConfig(rig.home, { cacheDir: dir });
const readJson = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));
const preset = () => fs.readFileSync(presetFilePath(rig.home.root), 'utf8');
/** WHY: engine-manager reads process.platform/arch from the runner, and an AMD machine is only OFFERED ROCm on linux/x64. */
function pinLinuxX64() {
  const [plat, arch] = [process.platform, process.arch];
  beforeEach(() => { Object.defineProperty(process, 'platform', { value: 'linux', configurable: true }); Object.defineProperty(process, 'arch', { value: 'x64', configurable: true }); });
  afterEach(() => { Object.defineProperty(process, 'platform', { value: plat, configurable: true }); Object.defineProperty(process, 'arch', { value: arch, configurable: true }); });
}

// REGRESSION: router mode answers /props `{n_ctx:0}` while no model is resident; a 0 reading used to fall to a phantom
// 32k while the server served -c 64000, so a big read overflowed and the turn died with "messages must not be empty".
describe('the context window the engine reports', () => {
  it.each([ // [live /props n_ctx, configured -c, expected]
    [0, 128_000, 128_000], [null, 128_000, 128_000], [undefined, 128_000, 128_000],
    [-1, 64_000, 64_000], ['64000', 64_000, 64_000], [NaN, 64_000, 64_000],
    [8_192, 128_000, 8_192], // the server clamped our -c for memory: believe the server
    [0, null, 32_768],
  ])('resolve(%s, %s) is %s', (live, configured, expected) => {
    expect(resolveEffectiveContext(live as never, configured)).toBe(expected);
  });
});

describe('installing and the faster-engine choice', () => {
  it('picks an asset per platform, falling back to the processor build', () => {
    expect(selectInstallAsset('win32', 'arm64', 'vulkan')?.backend).toBe('cpu');
    const v = selectInstallAsset('win32', 'x64', 'vulkan');
    expect([v?.backend, v?.asset.backend]).toEqual(['vulkan', 'vulkan']);
    expect(selectInstallAsset('sunos' as never, 'mips' as never, 'vulkan')).toBeNull();
  });

  it('is not-installed until an engine appears, and the hook then points a person at Settings', async () => {
    const m = mgr();
    expect([m.status().state, m.status().installed]).toEqual(['not-installed', false]);
    expect(m.registryHook().installed()).toBe(false);
    // The not-set-up card has Open settings; "Try again" could never work.
    await expect(m.registryHook().ensureRunning()).rejects.toMatchObject({ errorCode: 'not-set-up', message: expect.stringMatching(/settings → Local models/i) });
    plant();
    expect(m.status()).toMatchObject({ installed: true, installedVersion: ENGINE_VERSION, backend: 'cpu', state: 'stopped', pinnedVersion: ENGINE_VERSION });
  });

  it('the card\'s live facts: last reply speed is absent until measured, replaced or cleared by each reply with a push, and the loaded size and "waiting for a reply" follow the engine', () => {
    plant(); const m = mgr(); let pushes = 0; m.on('status-changed', () => { pushes++; });
    expect([m.status().lastReply, m.status().loadedModelsBytes]).toEqual([undefined, undefined]); // never a zero before the first reply
    const READING = { promptPerSecond: 84.05, generatePerSecond: 37.82 };
    m.recordReply(READING);
    expect(m.status().lastReply).toEqual(READING); // exact: read and write must not swap
    expect(pushes).toBeGreaterThan(0); // status() is pull-only: without the push the card keeps the old number
    m.registryHook().recordReply({ promptPerSecond: 1, generatePerSecond: 2 });
    expect(m.status().lastReply).toEqual({ promptPerSecond: 1, generatePerSecond: 2 });
    m.recordReply(null); // a reply with no timings must not leave the previous one labelled "last reply"
    expect(m.status().lastReply).toBeUndefined();
    const sup: any = { status: () => 'running', presetInForce: () => true, presetProblem: () => null, loadedModelsBytes: () => 9_527_502_048, busy: () => false };
    priv(m).supervisor = sup;
    expect(m.status().loadedModelsBytes).toBe(9_527_502_048);
    priv(m).settingsApply.waiter = Promise.resolve(); // a queued change on an idle engine is not "waiting for a reply"
    expect([m.status().configApplyPending, m.status().configApplyWaitingForReply]).toEqual([true, false]);
    sup.busy = () => true;
    expect(m.status().configApplyWaitingForReply).toBe(true);
    sup.status = () => 'starting'; sup.presetInForce = () => false; // a starting engine has no settings answer yet
    expect(m.status().modelSettingsInForce).toBeUndefined();
  });

  describe('restart()', () => {
    function withSupervisor(over: Record<string, unknown>) {
      plant(); const m = mgr();
      const sup: any = { status: () => 'running', busy: () => false, resetStrikes: vi.fn(), stop: vi.fn(async () => {}), ensureRunning: vi.fn(async () => 'url'), ...over };
      priv(m).supervisor = sup;
      priv(m).supervisorBinary = priv(m).currentInstall().binaryPath;
      return { m, sup };
    }

    it('leaves a running engine alone while a reply is streaming, and does not stop a start already under way', async () => {
      const busy = withSupervisor({ busy: () => true });
      await busy.m.restart();
      expect(busy.sup.stop).not.toHaveBeenCalled();
      const starting = withSupervisor({ status: () => 'starting' });
      await starting.m.restart();
      expect(starting.sup.stop).not.toHaveBeenCalled();
      expect(starting.sup.ensureRunning).toHaveBeenCalledOnce();
    });

    it('a second restart() during the first joins it instead of stopping the half-started engine', async () => {
      let ready!: () => void;
      const boot = new Promise<void>((res) => { ready = res; });
      const { m, sup } = withSupervisor({ status: () => 'error', ensureRunning: vi.fn(() => boot) });
      const both = [m.restart(), m.restart()];
      await vi.waitFor(() => expect(sup.ensureRunning).toHaveBeenCalled());
      ready();
      await Promise.all(both);
      expect(sup.stop).toHaveBeenCalledOnce();
      expect(sup.ensureRunning).toHaveBeenCalledOnce();
    });
  });

  it.skipIf(process.platform === 'win32')('an engine installed before device lists existed is filled in in the background, and the card is told', async () => {
    const dir = path.join(rig.userData, 'engine', `${ENGINE_VERSION}-cpu`);
    write(path.join(dir, 'llama-server'), "#!/bin/sh\ncat <<'EOF'\nAvailable devices:\n  Vulkan0: AMD Radeon 8060S Graphics (RADV STRIX_HALO) (86016 MiB, 83660 MiB free)\nEOF\n");
    fs.chmodSync(path.join(dir, 'llama-server'), 0o755);
    fs.writeFileSync(path.join(dir, '.complete'), JSON.stringify({ version: ENGINE_VERSION, backend: 'cpu', binaryRelPath: 'llama-server' }));
    // WHY the chip probe never settles: it also pushes 'status-changed', so parking it leaves the backfill the only emitter.
    const m = mgr({ probeChip: () => new Promise(() => {}) });
    let changed = 0; m.on('status-changed', () => { changed++; });
    expect(m.status().installed).toBe(true); // starts the backfill
    await vi.waitFor(() => { expect(changed).toBeGreaterThan(0); });
    expect(readJson(path.join(dir, '.complete')).devices[0].totalMiB).toBe(86016);
  });
});

// The chip probe runs OFF the first status() call, so options arrive on a 'status-changed' push; everything that can
// change during a run is recomputed on every status() rather than cached.
describe('a new engine is never swapped in under a reply', () => {
  const planted = (backend: string) => {
    const dir = path.join(rig.userData, 'engine', `${ENGINE_VERSION}-${backend}`);
    write(path.join(dir, 'llama-server'), 'fake');
    fs.writeFileSync(path.join(dir, '.complete'), JSON.stringify({ version: ENGINE_VERSION, backend, binaryRelPath: 'llama-server' }));
    return { version: ENGINE_VERSION, backend: backend as 'cpu', binaryPath: path.join(dir, 'llama-server'), dir };
  };

  it('an ordinary request keeps a busy engine instead of replacing it, and testing a new one says it is checking', async () => {
    const m = mgr();
    const stop = vi.fn(async () => {});
    Object.assign(priv(m), { supervisor: { busy: () => true, stop }, supervisorBinary: '/old' });
    await priv(m).rebuildSupervisor(planted('cpu'));
    expect(stop).not.toHaveBeenCalled();
    expect(priv(m).supervisorBinary).toBe('/old');

    const fresh = mgr();
    const seen: string[] = [];
    fresh.on('install-progress', (p: { kind: string }) => seen.push(p.kind));
    vi.spyOn(priv(fresh), 'rebuildSupervisor').mockImplementation(async () => { priv(fresh).supervisor = { ensureRunning: async () => '' }; });
    await priv(fresh).verifyBoot(planted('cpu'));
    expect(seen).toEqual(['checking']);
  });

  it.skipIf(process.platform === 'darwin')('listing models while a switch is being tested leaves the tested engine alone', async () => {
    const old = planted('cpu');
    await updateEngineConfig(rig.home, { backend: 'cpu' });
    const m = mgr();
    vi.spyOn(priv(m).acquisition as EngineAcquisition, 'install').mockImplementation(async () => planted('vulkan') as any);
    const stop = vi.fn(async () => {});
    let underTest = '';
    vi.spyOn(priv(m), 'verifyBoot').mockImplementation(async (i: any) => {
      underTest = i.binaryPath;
      Object.assign(priv(m), { supervisor: { busy: () => false, stop }, supervisorBinary: i.binaryPath });
      await priv(m).rebuildSupervisor(old); // what catalogModels / liveModels do
    });
    await m.setBackend('vulkan');
    expect(stop).not.toHaveBeenCalled();
    expect(priv(m).supervisorBinary).toBe(underTest);
  });
});

describe('the chip probe and the "runs on" line', () => {
  pinLinuxX64();
  const AMD = { vendor: 'amd' as const, gfxTarget: 'gfx1151' };
  const DEVICES = [
    { backend: 'Vulkan0', name: 'AMD Radeon 8060S Graphics (RADV STRIX_HALO)', totalMiB: 86016, freeMiB: 83633, isGpu: true },
    { backend: 'Vulkan1', name: 'llvmpipe (LLVM 22.1.6, 256 bits)', totalMiB: 124406, freeMiB: 80073, isGpu: false },
  ];
  const counted = (probeChip: () => Promise<any>) => {
    const m = mgr({ probeChip }); const c = { pushes: 0, probes: 0 };
    m.on('status-changed', () => { c.pushes++; });
    return { m, c, probe: probeChip };
  };

  it('answers status() at once, pushes the faster-engine options when the probe lands, and asks the machine only once', async () => {
    plant('vulkan', { devices: DEVICES });
    let calls = 0;
    const { m, c } = counted(async () => { calls++; return AMD; });
    expect(m.status().backendOptions).toBeUndefined(); // the first answer must not wait on the probe
    m.status(); m.status();
    await settled();
    expect(c.pushes).toBe(1);
    expect(m.status().backendOptions?.map((o) => o.backend)).toEqual(['rocm']);
    expect(calls).toBe(1);
  });

  it.each([
    ['a probe that throws', async () => { throw new Error('nvidia-smi wedged'); }],
    ['a machine with no AMD or NVIDIA chip', async () => ({ vendor: 'intel' as const, gfxTarget: null })],
  ])('%s still pushes (so the card never hangs) and is offered nothing', async (_n, probe) => {
    plant('vulkan', { devices: DEVICES });
    const { m, c } = counted(probe as never);
    m.status(); await settled();
    expect(c.pushes).toBe(1);
    expect(m.status().backendOptions).toEqual([]);
  });

  it('shows the device on the FIRST status after an install, and follows a switch to another build', async () => {
    const { m } = counted(async () => AMD);
    expect(m.status().deviceName).toBeUndefined(); // nothing installed: not known, which is NOT "no GPU"
    await settled();
    plant('vulkan', { devices: DEVICES });
    expect(m.status().deviceName).toBe('AMD Radeon 8060S Graphics');
    plant('rocm', { devices: [{ backend: 'ROCm0', name: 'AMD Radeon Graphics (gfx1151)', totalMiB: 65536, freeMiB: 60000, isGpu: true }] });
    await updateEngineConfig(rig.home, { backend: 'rocm' });
    expect(m.status()).toMatchObject({ backend: 'rocm', deviceName: 'AMD Radeon Graphics', backendOptions: [] }); // already on it: not offered
  });

  it.each([
    ['only a software renderer is "no GPU"', (d: string) => plant('vulkan', { devices: [DEVICES[1]] }), null],
    ['a marker without a device list is "not known"', (d: string) => plant('vulkan'), undefined],
    ['a corrupt marker degrades to "not known"', (d: string) => { plant('vulkan'); fs.writeFileSync(path.join(rig.userData, 'engine', `${ENGINE_VERSION}-vulkan`, '.complete'), '{not json'); }, undefined],
  ])('%s', (_n, setup, expected) => {
    setup('');
    const { m } = counted(async () => AMD);
    expect(() => m.status()).not.toThrow();
    expect(m.status().deviceName).toBe(expected);
  });

  it('an older install with no device list gets both pushes and still ends up offered the faster build', async () => {
    plant('vulkan');
    const { m, c } = counted(async () => AMD);
    m.status(); await settled();
    expect(c.pushes).toBeGreaterThanOrEqual(1);
    expect(m.status().backendOptions?.map((o) => o.backend)).toEqual(['rocm']);
  });
});

describe('MTP drafting is turned on per model, from the model file', () => {
  // WHY from the file: `--spec-type draft-mtp` makes a model WITHOUT the heads refuse to load, and one family ships both.
  it.each([
    ['every model with heads, mixture-of-experts included, gets MTP; a plain model does not', async (_m: EngineManager) => {}, true],
    ['a model remembered as "stop MTP on this computer": none, and the memory never reaches the engine file', async () => { await updateModelSettings(rig.home, 'qwen-heads-Q8_0', { noMtp: true }); }, false],
    ['Speculative decoding switched off: none', async (m: EngineManager) => { await m.setConfig({ speed: { speculative: false } }); }, false],
  ])('%s', async (_n, setup, on) => {
    const gguf = (file: string, kv: Array<{ key: string; type: number; value: any }>) => write(cache(file), buildGguf(kv as never));
    gguf('qwen-heads-Q8_0.gguf', [{ key: 'general.architecture', type: T.string, value: 'qwen35' }, { key: 'qwen35.block_count', type: T.u32, value: 65 }, { key: 'qwen35.nextn_predict_layers', type: T.u32, value: 1 }]);
    gguf('qwen-moe-heads-Q6_K.gguf', [{ key: 'general.architecture', type: T.string, value: 'qwen35moe' }, { key: 'qwen35moe.block_count', type: T.u32, value: 41 }, { key: 'qwen35moe.nextn_predict_layers', type: T.u32, value: 1 }, { key: 'qwen35moe.expert_count', type: T.u32, value: 256 }]);
    gguf('gemma-plain-Q8_0.gguf', [{ key: 'general.architecture', type: T.string, value: 'gemma4' }, { key: 'gemma4.block_count', type: T.u32, value: 35 }]);
    await setCache();
    const m = mgr(); await setup(m);
    await priv(m).refreshMtpModels(); priv(m).writeModelPresets();
    const file = preset();
    if (on) {
      expect(file).toMatch(/\[qwen-heads-Q8_0\]\nspec-type = draft-mtp\nspec-draft-n-max = 2/);
      expect(file).not.toMatch(/\[gemma-plain-Q8_0\]/);
      // Mixture-of-experts models measured a large writing gain too (Qwen 35B-A3B), so they are not excluded.
      expect(file).toMatch(/\[qwen-moe-heads-Q6_K\]\nspec-type = draft-mtp\nspec-draft-n-max = 2/);
      expect([...priv(m).spawnConfig().mtpModelIds].sort()).toEqual(['qwen-heads-Q8_0', 'qwen-moe-heads-Q6_K']);
    } else if (_n.startsWith('a model remembered')) {
      // The memory is per model: only the remembered one loses MTP, and the memory never reaches the engine file.
      expect(file).not.toMatch(/\[qwen-heads-Q8_0\]/);
      expect(priv(m).spawnConfig().mtpModelIds).toEqual(['qwen-moe-heads-Q6_K']);
      expect(file).not.toMatch(/noMtp|no-mtp/i);
    } else {
      expect(file).not.toMatch(/spec-type|noMtp|no-mtp/i);
    }
  });
});

// WHY (master, 2026-12-13, card #358): a model downloaded in parts, or one inside a folder named differently from its
// file, silently lost MTP — the heads live only in part 1, and the id is the FOLDER name for a folder's model.
describe('MTP drafting finds a model that is split into parts or sits in a differently named folder', () => {
  const heads = () => buildGguf([
    { key: 'general.architecture', type: T.string, value: 'qwen35moe' },
    { key: 'qwen35moe.block_count', type: T.u32, value: 41 },
    { key: 'qwen35moe.nextn_predict_layers', type: T.u32, value: 1 },
  ]);
  const follower = () => buildGguf([{ key: 'split.no', type: T.u32, value: 1 }, { key: 'split.count', type: T.u32, value: 2 }]);

  it('reads the heads from the FIRST part of a model downloaded in parts (the followers hold weights only)', async () => {
    write(cache('qwen-split-UD-Q4_K_XL-00001-of-00002.gguf'), heads());
    write(cache('qwen-split-UD-Q4_K_XL-00002-of-00002.gguf'), follower());
    await setCache();
    const m = mgr(); await priv(m).refreshMtpModels(); priv(m).writeModelPresets();
    expect([...priv(m).spawnConfig().mtpModelIds]).toEqual(['qwen-split-UD-Q4_K_XL-00001-of-00002']);
    expect(preset()).toMatch(/\[qwen-split-UD-Q4_K_XL-00001-of-00002\]\nspec-type = draft-mtp\nspec-draft-n-max = 2/);
  });

  it('finds the heads of a model in a folder whose name is not its file name, split or single', async () => {
    write(cache('my-qwen4', 'Qwen4-UD-Q4_K_XL-00001-of-00002.gguf'), heads());
    write(cache('my-qwen4', 'Qwen4-UD-Q4_K_XL-00002-of-00002.gguf'), follower());
    write(cache('my-dense', 'Dense-Q8_0.gguf'), heads());
    await setCache();
    const m = mgr(); await priv(m).refreshMtpModels();
    expect([...priv(m).spawnConfig().mtpModelIds].sort()).toEqual(['my-dense', 'my-qwen4']);
  });
});

describe('models on disk: catalog, rows, delete', () => {
  it('lists cache models for the catalog with the CONFIGURED context, and sums multi-part sets with their quant', async () => {
    plant();
    write(cache('tiny-Q4_K_M.gguf'), 4);
    await rig.home.mutateJson('config.json', () => ({ v: 1, engine: { cacheDir: rig.cacheDir, contextSize: 8192 } }));
    expect(await mgr().catalogModels()).toEqual([{
      id: 'tiny-Q4_K_M', providerId: 'local', label: 'Tiny',
      contextLength: 8192, // the -c we spawn with, NOT the model's trained max
      local: { sizeBytes: 4, quant: 'unknown', installed: true, state: 'unloaded' },
    }]);
    write(cache('M-UD-Q4_K_XL-00001-of-00002.gguf'), 2); write(cache('M-UD-Q4_K_XL-00002-of-00002.gguf'), 3);
    const rows = await mgr().installedModels();
    expect(rows.find((r) => r.id === 'M-UD-Q4_K_XL-00001-of-00002')).toEqual({
      id: 'M-UD-Q4_K_XL-00001-of-00002', sizeBytes: 5, quant: 'UD-Q4_K_XL', quantDescription: expect.stringMatching(/unsloth/i),
      parts: 2, partsPresent: 2, status: 'complete', totalSizeBytes: null, repo: null, vision: 'none', visionBytes: null,
    });
    await mgr().deleteModel('M-UD-Q4_K_XL-00001-of-00002'); // every part goes
    expect(fs.readdirSync(rig.cacheDir)).toEqual(['tiny-Q4_K_M.gguf']);
  });

  it('two qualities of one model keep names that tell them apart', async () => {
    plant(); await setCache();
    for (const n of ['tiny-Q4_K_M', 'tiny-Q8_0', 'Other-7B-UD-Q4_K_XL']) write(cache(`${n}.gguf`), 4);
    expect((await mgr().catalogModels()).map((r) => r.label).sort()).toEqual(['Other 7B', 'tiny-Q4_K_M', 'tiny-Q8_0']);
  });

  it('a model that is answering refuses to be deleted and keeps its file, instead of cutting the reply off', async () => {
    write(cache('M-Q4_K_M.gguf'), 'weights'); await setCache();
    const m = mgr();
    priv(m).supervisor = { answeringFor: () => 1, status: () => 'running' };
    await expect(m.deleteModel('M-Q4_K_M')).rejects.toThrow(/M-Q4_K_M/);
    expect(fs.existsSync(cache('M-Q4_K_M.gguf'))).toBe(true);
  });

  it('a saved setting the running engine cannot read is marked as waiting for the next start', async () => {
    const m = mgr();
    await updateModelSettings(rig.home, 'm', { keepLoaded: true, pendingApply: true });
    expect(m.modelSettings('m').presetOff).toBeUndefined();
    priv(m).supervisor = { status: () => 'running', presetInForce: () => false };
    expect(m.modelSettings('m').presetOff).toBe(true);
    priv(m).supervisor = { status: () => 'running', presetInForce: () => true };
    expect(m.modelSettings('m').presetOff).toBeUndefined();
  });

  it('delete refuses ids that are not plain file names, so it can never wipe the models folder or its parent', async () => {
    plant();
    write(cache('keep.gguf'), 1); await setCache();
    const m = mgr();
    for (const bad of ['', '.', '..', '../cache', '../x', 'a/b', 'a\\b']) await expect(m.deleteModel(bad)).rejects.toThrow(/Invalid model id/);
    expect(fs.readdirSync(rig.cacheDir)).toEqual(['keep.gguf']);
    expect(fs.existsSync(rig.root)).toBe(true);
  });

  it('delete waits for the engine to release a loaded model before removing its file', async () => {
    // WHY: Windows cannot delete a file a process holds open, and the unload call returns before that process has exited.
    plant();
    const file = write(cache('M-Q4_K_M.gguf'), 1); await setCache();
    const m = mgr({ fetchImpl: (async () => ({ ok: true, status: 200 })) as any });
    let polls = 0; const stillThere: boolean[] = [];
    priv(m).supervisor = { status: () => 'running', refreshModels: async () => {}, unloadModel: async () => {}, answeringFor: () => 0, authedFetch: async () => ({ ok: true, status: 200 }), listModels: async () => { polls++; stillThere.push(fs.existsSync(file)); return [{ id: 'M-Q4_K_M', state: polls < 3 ? 'loaded' : 'unloaded' }]; } };
    priv(m).refreshModels = async () => {};
    await m.deleteModel('M-Q4_K_M');
    expect([polls, stillThere, fs.existsSync(file)]).toEqual([3, [true, true, true], false]);
  });
});

describe('downloads: what each model row says', () => {
  const manifest = (repo: string | null, files: string[], total: number, extra: object = {}) => JSON.stringify({
    v: 1, repo, quant: 'UD-Q4_K_XL', files, totalSizeBytes: total, sha256ByFile: {}, startedAt: 1, ...extra,
  });
  const done = { completedAt: 2, visionFile: { path: 'mmproj-F16.gguf', size: 900, sha256: null } };
  beforeEach(async () => { await setCache(); });
  const rowsById = async () => Object.fromEntries((await mgr().installedModels()).map((r) => [r.id, r]));

  it('tells complete, unfinished (with its record), untraceable and not-yet-started downloads apart', async () => {
    write(cache('Whole-Q4_K_M.gguf'), 50);
    write(cache('Half-UD-Q4_K_XL-00001-of-00004.gguf'), 10); write(cache('Half-UD-Q4_K_XL-00003-of-00004.gguf.partial'), 5);
    write(cache('Half-UD-Q4_K_XL-00001-of-00004.gguf.download.json'), manifest('unsloth/Half-GGUF', ['Half-UD-Q4_K_XL-00001-of-00004.gguf'], 100));
    write(cache('Old-UD-Q4_K_XL-00001-of-00002.gguf'), 20);
    write(cache('New-Q4_K_M.gguf.download.json'), manifest('unsloth/New-GGUF', ['New-Q4_K_M.gguf'], 100)); // stopped before its first byte
    const r = await rowsById();
    expect(r['Whole-Q4_K_M']).toMatchObject({ status: 'complete', sizeBytes: 50, parts: 1, partsPresent: 1, totalSizeBytes: null, repo: null });
    expect(r['Half-UD-Q4_K_XL-00001-of-00004']).toMatchObject({ status: 'unfinished', sizeBytes: 15, parts: 4, partsPresent: 1, totalSizeBytes: 100, repo: 'unsloth/Half-GGUF', quant: 'UD-Q4_K_XL' });
    expect(r['Old-UD-Q4_K_XL-00001-of-00002']).toMatchObject({ status: 'untraceable', sizeBytes: 20, parts: 2, partsPresent: 1 });
    expect(r['New-Q4_K_M']).toMatchObject({ status: 'unfinished', sizeBytes: 0, totalSizeBytes: 100, repo: 'unsloth/New-GGUF' });
  });

  it('keeps finished records, heals an unstamped one, keeps a "not found on Hugging Face" one, and sweeps records of nothing', async () => {
    write(cache('Done-Q4_K_M.gguf'), 50); write(cache('Done-Q4_K_M.gguf.download.json'), manifest('a/b', ['Done-Q4_K_M.gguf'], 50, done));
    write(cache('Crash-Q4_K_M.gguf'), 50); write(cache('Crash-Q4_K_M.gguf.download.json'), manifest('a/b', ['Crash-Q4_K_M.gguf'], 50)); // died before the stamp
    write(cache('Mystery-Q4_K_M.gguf'), 50); write(cache('Mystery-Q4_K_M.gguf.download.json'), manifest(null, ['Mystery-Q4_K_M.gguf'], 50, { completedAt: 2 }));
    write(cache('Junk-Q4_K_M.gguf.download.json'), '{not json');
    write(cache('Gone-Q4_K_M.gguf.download.json'), manifest('a/b', ['Gone-Q4_K_M.gguf'], 50, done)); // files deleted from under it
    const r = await rowsById();
    expect(Object.keys(r).sort()).toEqual(['Crash-Q4_K_M', 'Done-Q4_K_M', 'Mystery-Q4_K_M']);
    for (const id of Object.keys(r)) expect(r[id].status).toBe('complete');
    expect(r['Mystery-Q4_K_M'].repo).toBeNull();
    const rec = (id: string) => readJson(cache(`${id}.gguf.download.json`));
    expect(rec('Done-Q4_K_M')).toMatchObject({ completedAt: 2, visionFile: { path: 'mmproj-F16.gguf' } }); // untouched
    expect(typeof rec('Crash-Q4_K_M').completedAt).toBe('number'); // healed
    expect(rec('Mystery-Q4_K_M')).toMatchObject({ repo: null, completedAt: 2 }); // sweeping it would repeat the lookup forever
    expect(fs.existsSync(cache('Junk-Q4_K_M.gguf.download.json'))).toBe(false);
    expect(fs.existsSync(cache('Gone-Q4_K_M.gguf.download.json'))).toBe(false);
  });

  it('knows vision: ready, available (projector missing), none; and undoes a half-finished Add-vision move', async () => {
    const folder = (id: string, projector: boolean) => {
      write(cache(id, `${id}.gguf`), 60); if (projector) write(cache(id, 'mmproj-F16.gguf'), 7);
      write(cache(id, `${id}.gguf.download.json`), manifest('unsloth/V-GGUF', [`${id}.gguf`], 60, done));
    };
    folder('Ready-Q4_K_M', true); folder('Avail-Q4_K_M', false);
    folder('Arriving-Q4_K_M', false); write(cache('Arriving-Q4_K_M', 'mmproj-F16.gguf.partial'), 11);
    write(cache('Plain-Q4_K_M.gguf'), 50); write(cache('Plain-Q4_K_M.gguf.download.json'), manifest('a/b', ['Plain-Q4_K_M.gguf'], 50));
    // A crash between the steps of the move: the weights still beside, the record already inside a new folder.
    write(cache('Half-UD-Q4_K_XL.gguf'), 10); write(cache('Half-UD-Q4_K_XL', 'Half-UD-Q4_K_XL.gguf.download.json'), manifest('unsloth/Half-GGUF', ['Half-UD-Q4_K_XL.gguf'], 10, done));
    const r = await rowsById();
    expect(r['Ready-Q4_K_M']).toMatchObject({ status: 'complete', vision: 'ready', visionBytes: 7, sizeBytes: 67, repo: 'unsloth/V-GGUF' }); // the REAL projector size
    expect(r['Avail-Q4_K_M']).toMatchObject({ vision: 'available', visionBytes: 900, sizeBytes: 60 }); // only the manifest knows its size
    expect(r['Arriving-Q4_K_M']).toMatchObject({ status: 'complete', sizeBytes: 71 }); // Delete removes the partial too, so the row admits to it
    expect(r['Plain-Q4_K_M']).toMatchObject({ vision: 'none', visionBytes: null });
    expect(r['Half-UD-Q4_K_XL']).toMatchObject({ status: 'complete', repo: 'unsloth/Half-GGUF', vision: 'available' });
    expect(fs.existsSync(cache('Half-UD-Q4_K_XL'))).toBe(false); // one whole model, not two broken halves
    expect(fs.existsSync(cache('Half-UD-Q4_K_XL.gguf.download.json'))).toBe(true);
  });

  it('delete removes a vision folder, partials, the record and the model\'s own settings, and no other model\'s', async () => {
    write(cache('V-Q4_K_M', 'V-Q4_K_M.gguf'), 60); write(cache('V-Q4_K_M', 'mmproj-F16.gguf.partial'), 3);
    write(cache('M-Q4_K_M.gguf.partial'), 10); write(cache('M-Q4_K_M.gguf.download.json'), '{}');
    await rig.home.mutateJson('config.json', (cur: any) => ({ ...cur, engine: { ...cur.engine, models: { 'V-Q4_K_M': { contextLength: 4096 }, Other: { keepLoaded: true } } } }));
    const m = mgr();
    await m.deleteModel('V-Q4_K_M'); await m.deleteModel('M-Q4_K_M');
    expect(fs.readdirSync(rig.cacheDir)).toEqual([]);
    expect(Object.keys((rig.home.readJson('config.json') as any).engine.models)).toEqual(['Other']); // a ghost section would render a ghost row
  });
});

// setBackend: "Switch to ROCm" must never leave local models silently broken. The build can be valid and still unable
// to run on THIS chip, so the rule is: prove it, or put the machine back exactly as it was.
describe('switching to a faster engine build', () => {
  pinLinuxX64();
  const ROCM_DIR = () => path.join(rig.userData, 'engine', `${ENGINE_VERSION}-rocm`);
  const ROCM_DEVICE = { backend: 'ROCm0', name: 'AMD Radeon Graphics (gfx1151)', totalMiB: 65536, freeMiB: 60000, isGpu: true };
  const SOFTWARE = [{ backend: 'Vulkan0', name: 'llvmpipe (LLVM 22.1.6, 256 bits)', totalMiB: 124406, freeMiB: 80073, isGpu: false }];
  type Marker = { devices?: unknown; devicesError?: string };
  function writeRocm(marker: Marker) {
    const dir = ROCM_DIR(); write(path.join(dir, 'llama-server'), 'fake');
    fs.writeFileSync(path.join(dir, '.complete'), JSON.stringify({ version: ENGINE_VERSION, backend: 'rocm', binaryRelPath: 'llama-server', devices: marker.devices ?? [], ...(marker.devicesError ? { devicesError: marker.devicesError } : {}) }));
    return { version: ENGINE_VERSION, backend: 'rocm' as const, binaryPath: path.join(dir, 'llama-server'), dir, devices: (marker.devices ?? []) as any, ...(marker.devicesError ? { devicesError: marker.devicesError } : {}) };
  }
  const boots = (m: EngineManager) => vi.spyOn(priv(m), 'verifyBoot').mockResolvedValue(undefined);
  /** A vulkan-installed manager whose 204 MB ROCm "download" yields `marker` and whose build boots. */
  function armed(marker: Marker, opts: Record<string, unknown> = {}) {
    plant('vulkan'); const m = mgr(opts);
    vi.spyOn(priv(m).acquisition, 'install').mockImplementation(async () => writeRocm(marker)); boots(m);
    return m;
  }
  const plantModel = async () => { write(cache('tiny-Q4_K_M.gguf'), 4); await setCache(); return 'tiny-Q4_K_M'; };
  const routerSays = (status: number, message: string) => ({ calls: [] as string[], fetchImpl: null as any, make() { this.fetchImpl = (async (u: any) => { this.calls.push(String(u)); return new Response(JSON.stringify({ error: { message } }), { status }); }) as any; return this; } }).make();
  async function refusalOf(p: Promise<unknown>): Promise<string> { try { await p; } catch (e: any) { return e.message; } throw new Error('expected setBackend to reject'); }
  const cfgBackend = () => readEngineConfig(rig.home).backend ?? null;

  // WHY the key-idea regexes, plus the state checks: the three refusals share most of their sentence, and what differs is
  // what happened to the download (thrown away vs kept) and which cause is named.
  it.each([
    ['a build listing no matching device', { devices: SOFTWARE }, null, /no graphics chip.*llvmpipe/s, 'refused'],
    ['a build reporting no devices at all', { devices: [] }, null, /no devices at all/, 'refused'],
    ['a binary that will not START quotes the loader, never "no chip"', { devices: [], devicesError: 'llama-server: error while loading shared libraries: libamdhip64.so.7' }, null, /libamdhip64\.so\.7/, 'refused', /found no graphics chip/],
    ['a load failing on the kernel image', { devices: [ROCM_DEVICE] }, routerSays(500, 'HIP error: no kernel image is available for execution on the device'), /no kernel image/, 'refused'],
    ['a ROCm-prefixed device error', { devices: [ROCM_DEVICE] }, routerSays(500, 'ROCm error: hipErrorNoDevice'), /hipErrorNoDevice/, 'refused'],
    ['an engine that cannot be reached is a BUILD problem', { devices: [ROCM_DEVICE] }, { calls: [], fetchImpl: (async () => { throw new Error('fetch failed'); }) as any }, /fetch failed/, 'refused'],
    ['a load that never finishes is bounded', { devices: [ROCM_DEVICE] }, { calls: [], fetchImpl: ((_u: any, init: any) => new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))))) as any, extra: { loadProbeTimeoutMs: 5 } }, /5 ms/, 'refused'],
    ['a MODEL that will not load keeps the build and the switch', { devices: [ROCM_DEVICE] }, routerSays(500, "failed to load model: unknown model architecture 'qwen4exp'"), /qwen4exp/, 'kept'],
    ['a CUDA out-of-memory is not a verdict on the build', { devices: [ROCM_DEVICE] }, routerSays(500, 'CUDA error: out of memory'), /out of memory/, 'kept'],
  ] as const)('%s', async (_n, marker, router: any, msg, outcome, not?: RegExp) => {
    plant('vulkan'); await plantModel();
    const m = mgr({ ...(router ? { fetchImpl: router.fetchImpl } : {}), ...(router?.extra ?? {}) });
    vi.spyOn(priv(m).acquisition, 'install').mockImplementation(async () => writeRocm(marker)); boots(m);
    const text = await refusalOf(m.setBackend('rocm'));
    expect(text).toMatch(msg); if (not) expect(text).not.toMatch(not);
    if (outcome === 'refused') {
      expect(fs.existsSync(ROCM_DIR())).toBe(false); // the build that cannot run is gone and the working engine is back
      expect([cfgBackend(), m.status().backend]).toEqual(['vulkan', 'vulkan']);
    } else {
      expect(fs.existsSync(ROCM_DIR())).toBe(true); // one broken file is not a reason to delete a working engine
      expect(cfgBackend()).toBe('rocm');
    }
    if (router?.calls?.length) expect(router.calls).toEqual(['http://127.0.0.1:9999/v1/chat/completions']);
  });

  it('refuses a second install or switch while a switch is running, and frees the lock afterwards', async () => {
    plant('vulkan'); const m = mgr();
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const install = vi.spyOn(priv(m).acquisition, 'install').mockImplementation(async () => { await gate; throw new Error('download failed'); });
    const first = m.setBackend('rocm');
    // setBackend writes config before it downloads; wait until it is mid-download.
    await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(1));
    // WHY: two installs share scratch files and would clobber each other.
    expect(await refusalOf(m.setBackend('rocm'))).toMatch(/already running/);
    expect(await refusalOf(m.install())).toMatch(/already running/);
    expect(install).toHaveBeenCalledTimes(1);
    release();
    expect(await refusalOf(first)).toBe('download failed');
    // Lock released even though the switch failed.
    install.mockRejectedValue(new Error('again'));
    expect(await refusalOf(m.setBackend('rocm'))).toBe('again');
  });

  it('never deletes an install that was ALREADY on disk, even when the directory cannot be deleted; pins the old engine BEFORE downloading', async () => {
    plant('vulkan'); writeRocm({ devices: SOFTWARE }); // real install() finds this marker and returns it untouched
    const m = mgr(); boots(m);
    await refusalOf(m.setBackend('rocm'));
    // WHY the pin: without it installed() falls to raw directory order, where rocm sorts before vulkan, and the refused
    // build would become the engine every model loads on under a message saying "Nothing was changed".
    expect([fs.existsSync(path.join(ROCM_DIR(), '.complete')), cfgBackend(), m.status().backend]).toEqual([true, 'vulkan', 'vulkan']);

    fs.rmSync(ROCM_DIR(), { recursive: true });
    await rig.home.mutateJson('config.json', (c: any) => ({ ...c, engine: { ...c.engine, backend: undefined } })); // WHY: the first half already pinned vulkan, which would make the pin check below vacuous
    const m2 = armed({ devices: SOFTWARE }); // a refusal whose delete FAILS (Windows still holds the exe)
    vi.spyOn(priv(m2).acquisition, 'discard').mockReturnValue(false);
    let atDownload: string | null = null;
    vi.spyOn(priv(m2).acquisition, 'install').mockImplementation(async () => { atDownload = cfgBackend(); return writeRocm({ devices: SOFTWARE }); });
    await refusalOf(m2.setBackend('rocm'));
    expect(atDownload).toBe('vulkan'); // a quit mid-download must not leave the old engine unpinned
    expect([fs.existsSync(path.join(ROCM_DIR(), '.complete')), cfgBackend(), m2.status().backend]).toEqual([true, 'vulkan', 'vulkan']);
  });

  it('a marker whose binary is missing is not "already on disk": its directory is this call\'s to delete', async () => {
    plant('vulkan'); write(path.join(ROCM_DIR(), '.complete'), JSON.stringify({ version: ENGINE_VERSION, backend: 'rocm', binaryRelPath: 'llama-server', devices: [] }));
    const m = mgr(); vi.spyOn(priv(m).acquisition, 'install').mockImplementation(async () => writeRocm({ devices: SOFTWARE })); boots(m);
    await refusalOf(m.setBackend('rocm'));
    expect(fs.existsSync(ROCM_DIR())).toBe(false);
  });

  it('the device check leaves the running engine alone, but a boot failure drops a supervisor pointing at the deleted binary', async () => {
    const m = armed({ devices: SOFTWARE }); const stop = vi.fn(async () => {});
    priv(m).supervisor = { status: () => 'running', presetInForce: () => true, presetProblem: () => null, stop };
    priv(m).supervisorBinary = path.join(rig.userData, 'engine', `${ENGINE_VERSION}-vulkan`, 'llama-server.exe');
    await refusalOf(m.setBackend('rocm'));
    expect(stop).not.toHaveBeenCalled(); // tearing it down would kill a streaming answer under a "nothing changed" message
    expect(priv(m).supervisor).not.toBeNull();

    const m2 = mgr(); const stop2 = vi.fn(async () => {});
    vi.spyOn(priv(m2).acquisition, 'install').mockImplementation(async () => writeRocm({ devices: [ROCM_DEVICE] }));
    vi.spyOn(priv(m2), 'verifyBoot').mockImplementation(async () => { // verifyBoot is what repoints the supervisor at the new build
      priv(m2).supervisor = { status: () => 'running', presetInForce: () => true, presetProblem: () => null, retire: stop2 };
      priv(m2).supervisorBinary = path.join(ROCM_DIR(), 'llama-server'); throw new Error('port busy');
    });
    await refusalOf(m2.setBackend('rocm'));
    expect(stop2).toHaveBeenCalledTimes(1);
    expect(priv(m2).supervisor).toBeNull();
  });

  it('switching waits for the reply that is streaming before stopping the engine', async () => {
    const m = armed({ devices: [ROCM_DEVICE] }, { configApplyPollMs: 5 });
    let streaming = true;
    priv(m).supervisor = { busy: () => streaming, stop: async () => {}, status: () => 'running' };
    priv(m).supervisorBinary = 'the-old-build';
    const seen: string[] = [];
    m.on('install-progress', (p: { kind: string }) => seen.push(p.kind));
    const boot = vi.mocked(priv(m).verifyBoot);
    const done = m.setBackend('rocm').catch(() => {});
    await vi.waitFor(() => expect(seen).toContain('waiting'));
    expect(boot).not.toHaveBeenCalled();
    streaming = false;
    await vi.waitFor(() => expect(boot).toHaveBeenCalled());
    await done;
  });

  it('while an update waits for a reply, the model list and local requests keep the running engine', async () => {
    const m = armed({ devices: [ROCM_DEVICE] }, { configApplyPollMs: 5 });
    let streaming = true;
    const stop = vi.fn(async () => {});
    priv(m).supervisor = { busy: () => streaming, stop, status: () => 'running', listModels: async () => [], ensureRunning: async () => 'url' };
    priv(m).supervisorBinary = 'the-old-build';
    const seen: string[] = [];
    m.on('install-progress', (p: { kind: string }) => seen.push(p.kind));
    const done = m.install().catch(() => {});
    await vi.waitFor(() => expect(seen).toContain('waiting'));
    await m.liveModels();
    await m.catalogModels();
    await m.registryHook().ensureRunning();
    expect(stop).not.toHaveBeenCalled();
    streaming = false;
    await done;
  });

  it('a successful switch writes config only after every check, and reads the load\'s answer to the end', async () => {
    plant('vulkan'); await plantModel();
    // WHY the sampling: a write one line too early leaves a user switched to a build that then failed its load.
    let atBoot: string | null = null, atLoad: string | null = null, drained = false; const calls: string[] = [];
    const fetchImpl = (async (u: any) => {
      calls.push(String(u)); atLoad = cfgBackend();
      const res = new Response('{"choices":[]}', { status: 200 }); const text = res.text.bind(res);
      (res as any).text = async () => { const t = await text(); drained = true; return t; }; // an unread body keeps the engine "busy" for ever
      return res;
    }) as any;
    const m = mgr({ fetchImpl });
    vi.spyOn(priv(m).acquisition, 'install').mockImplementation(async () => writeRocm({ devices: [ROCM_DEVICE] }));
    vi.spyOn(priv(m), 'verifyBoot').mockImplementation(async () => { atBoot = cfgBackend(); });
    await expect(m.setBackend('rocm')).resolves.toBeUndefined();
    expect([atBoot, atLoad]).not.toContain('rocm');
    expect(calls).toEqual(['http://127.0.0.1:9999/v1/chat/completions']);
    expect([cfgBackend(), drained]).toEqual(['rocm', true]);
  });

  it('with no model on disk the load step is skipped and the switch kept; the row says the check is still to come, unless it already asks for AMD software', async () => {
    plant('vulkan'); await setCache();
    const router = routerSays(500, 'no kernel image'); // any request at all would read as a broken switch
    const m = mgr({ fetchImpl: router.fetchImpl, probeChip: async () => ({ vendor: 'amd' as const, gfxTarget: 'gfx1151' }) });
    m.status(); await settled();
    expect(m.status().backendOptions?.map((o) => [o.state, !!o.note])).toEqual([['ready', true]]);
    write(cache('tiny-Q4_K_M.gguf'), 4); // one finished download and the note is gone
    expect(m.status().backendOptions?.map((o) => !!o.note)).toEqual([false]);
    fs.rmSync(cache('tiny-Q4_K_M.gguf'));
    prereq.satisfied = false; // "needs AMD's software" + "checked when your first model loads" would be two instructions in one line
    expect(m.status().backendOptions?.map((o) => [o.state, !!o.note])).toEqual([['needs-prereqs', false]]);
    prereq.satisfied = true;
    vi.spyOn(priv(m).acquisition, 'install').mockImplementation(async () => writeRocm({ devices: [ROCM_DEVICE] })); boots(m);
    await expect(m.setBackend('rocm')).resolves.toBeUndefined();
    expect([router.calls, cfgBackend()]).toEqual([[], 'rocm']);
  });

  describe('the rules behind it', () => {
    it('reads devicesError BEFORE the device list, matches the engine\'s device-id prefix, and never refuses a by-design CPU fallback', () => {
      const withError = backendDeviceRefusal('rocm', [], 'boom');
      expect(withError).toContain('boom');
      expect(backendDeviceRefusal('rocm', [], undefined)).not.toBe(withError);
      const rocm = [{ backend: 'ROCm0', name: 'AMD', totalMiB: 1, freeMiB: 1, isGpu: true }];
      const cuda = [{ backend: 'CUDA0', name: 'NVIDIA', totalMiB: 1, freeMiB: 1, isGpu: true }];
      expect([backendDeviceRefusal('rocm', rocm, undefined), backendDeviceRefusal('cuda', cuda, undefined)]).toEqual([null, null]);
      expect(backendDeviceRefusal('cuda', rocm, undefined)).not.toBeNull(); // each build refuses the other's device
      expect(backendDeviceRefusal('rocm', cuda, undefined)).not.toBeNull();
      for (const b of ['vulkan', 'cpu', 'metal'] as const) expect(backendDeviceRefusal(b, [], 'anything')).toBeNull(); // install() relies on it
      const noList = backendDeviceRefusal('rocm', undefined, undefined); // "could not ask" is never "you have no chip"
      expect(noList).not.toBeNull(); expect(noList).not.toBe(backendDeviceRefusal('rocm', [], undefined));
    });

    // WHY: OOM is also prefixed `CUDA error:`; it must NEVER blame the hardware (deleting a good build over an unproven cause).
    it.each([
      ['HIP error: no kernel image is available for execution on the device', true], ['CUDA error: invalid device function', true],
      ['hipErrorNoBinaryForGpu', true], ['ggml_cuda_compute_forward: ROCm error: invalid configuration argument', true],
      ['ROCm error: hipErrorNoDevice', true], ['HIP error: hipErrorInvalidDevice', true], ['CUDA error: an illegal memory access was encountered', true],
      ["failed to load model: unknown model architecture 'qwen4exp'", false], ['llama_model_load: error loading model: invalid split file', false],
      ['failed to allocate buffer of size 12884901888', false], ['CUDA error: out of memory', false], ['ROCm error: out of memory', false],
      ['HIP error: failed to allocate 12 GiB on device 0', false], ['cudaMalloc failed: out of memory', false],
    ])('isDeviceClassLoadError(%j) is %s', (text, expected) => { expect(isDeviceClassLoadError(text)).toBe(expected); });

    it('proves the switch with the SMALLEST model, and quotes the router\'s own message', () => {
      const m = (id: string, sizeBytes: number | null) => ({ id, sizeBytes, loaded: false, state: 'unloaded' as const });
      expect(smallestCompleteModel([m('big', 30_000), m('small', 900), m('mid', 4_000)])?.id).toBe('small');
      expect([smallestCompleteModel([]), smallestCompleteModel([m('unknown', null)])]).toEqual([null, null]);
      expect(routerErrorText(500, '{"error":{"message":"no kernel image"}}')).toBe('no kernel image');
      expect(routerErrorText(400, '{"message":"model not found"}')).toBe('model not found');
      expect(routerErrorText(502, '<html><body>Bad gateway</body></html>\nmore')).toBe('<html><body>Bad gateway</body></html>');
      expect(routerErrorText(503, '   ')).toMatch(/503/);
    });
  });
});

// Card #333: models in folders the user ADDED (an external drive). "Unplugging" is renaming the folder away.
describe('model folders outside the app\'s own', () => {
  let drive: string, own: string;
  const put = (rel: string, bytes = 4) => write(path.join(drive, rel), bytes);
  const unplug = async (m: EngineManager) => { fs.renameSync(drive, `${drive}.unplugged`); await m.modelFolders({ probe: true }); };
  const remembered = (n = 1) => vi.waitFor(() => expect(readEngineConfig(rig.home).modelFolders[0].seen).toHaveLength(n));
  async function mk(opts: Record<string, unknown> = {}) {
    plant(); own = rig.cacheDir; drive = path.join(rig.root, 'SanDisk'); fs.mkdirSync(drive);
    await setCache(own); return mgr(opts);
  }

  it('adding lists a drive\'s models after the app\'s own; removing stops listing them but touches no file; bad additions and the download target', async () => {
    const m = await mk();
    write(path.join(own, 'Home-Q4_K_M.gguf'), 2); put('deep/er/Away-Q8_0.gguf', 9);
    const folders = await m.addModelFolder(drive);
    expect(folders.map((f) => [f.name, f.builtIn, f.modelCount])).toEqual([['This computer', true, 1], ['SanDisk', false, 1]]);
    const rows = await m.installedModels();
    expect(rows.map((r) => r.id)).toEqual(['Home-Q4_K_M', 'Away-Q8_0']);
    expect([rows[0].folder, rows[1].folder]).toEqual([undefined, { path: drive, name: 'SanDisk', connected: true }]);
    // Refused: inside the app's own, containing it, or already listed. (Message wording is for people; the refusal is the point.)
    fs.mkdirSync(path.join(own, 'sub'));
    await expect(m.addModelFolder(path.join(own, 'sub'))).rejects.toThrow();
    await expect(m.addModelFolder(rig.root)).rejects.toThrow();
    await expect(m.addModelFolder(drive)).rejects.toThrow();
    // Downloads go to This computer until a folder is chosen; removing the chosen folder puts them back.
    expect(m.downloadTarget()).toMatchObject({ dir: own, builtIn: true });
    await m.setDownloadFolder(drive);
    expect(m.downloadTarget()).toMatchObject({ dir: drive, name: 'SanDisk', builtIn: false });
    await expect(m.setDownloadFolder('/not/listed')).rejects.toThrow();
    vi.spyOn(m, 'inFlightFor').mockReturnValue(1); // one of its models is answering a message
    await expect(m.removeModelFolder(drive)).rejects.toThrow();
    expect(readEngineConfig(rig.home).modelFolders).toHaveLength(1);
    vi.mocked(m.inFlightFor).mockReturnValue(0);
    await m.removeModelFolder(drive);
    expect(m.downloadTarget()).toMatchObject({ dir: own, builtIn: true });
    expect((await m.installedModels()).map((r) => r.id)).toEqual(['Home-Q4_K_M']);
    expect(fs.existsSync(path.join(drive, 'deep/er/Away-Q8_0.gguf'))).toBe(true);
  });

  it('an unplugged drive\'s models stay listed (not connected), come back when it returns, cannot be deleted, and name the drive when a send needs them', async () => {
    const m = await mk(); put('Away-Q8_0.gguf', 7);
    await m.addModelFolder(drive); await m.installedModels(); await remembered();
    await unplug(m);
    const away = await m.installedModels();
    expect(away).toHaveLength(1);
    expect(away[0]).toMatchObject({ id: 'Away-Q8_0', sizeBytes: 7, folder: { name: 'SanDisk', connected: false } });
    expect((await m.modelFolders())[1]).toMatchObject({ connected: false, modelCount: 1 });
    priv(m).writeModelPresets();
    expect(preset()).not.toContain('Away-Q8_0'); // a missing file would only be a ghost row
    await expect(m.deleteModel('Away-Q8_0')).rejects.toThrow(/SanDisk/);
    expect(fs.existsSync(path.join(`${drive}.unplugged`, 'Away-Q8_0.gguf'))).toBe(true);
    const res = await sendFor(m, 'Away-Q8_0', QWEN4_LOG.replace(/Qwen4/g, 'Away-Q8_0'));
    expect((await res.json()).error.metadata.loadFailure).toMatchObject({ kind: 'permanent', code: 'drive-away' });
    await vi.waitFor(() => expect(m.modelSettings('Away-Q8_0').lastLoadError).toMatch(/SanDisk|connected/));
    fs.renameSync(`${drive}.unplugged`, drive);
    await m.modelFolders({ probe: true });
    expect((await m.installedModels())[0].folder!.connected).toBe(true);
  });

  it('delete removes exactly the model\'s own files, never a neighbour, drafter or note, never follows a link, and refuses stale lists', async () => {
    const m = await mk();
    put('m/Eye-Q4_K_M.gguf', 10); put('m/mmproj-Eye-F16.gguf', 3);
    put('m/mtp-Eye-Q4_K_M.gguf', 8); put('m/notes.txt'); put('m/Other-Q8_0.gguf'); put('keep/Keep-Q4_K_M.gguf');
    write(path.join(own, 'Home-Q4_K_M.gguf'), 2);
    await m.addModelFolder(drive);
    await m.installedModels();
    put('m/Eye-Q4_K_M.gguf.download.json', 1); // a record appears after the popup was drawn
    await expect(m.deleteModel('Eye-Q4_K_M', ['Eye-Q4_K_M.gguf'])).rejects.toThrow(); // changed since shown: removes nothing
    expect(fs.existsSync(path.join(drive, 'm', 'Eye-Q4_K_M.gguf'))).toBe(true);
    const files = (await m.installedModels()).find((r) => r.id === 'Eye-Q4_K_M')!.files!.map((f) => f.name).sort();
    expect(files).toEqual(['Eye-Q4_K_M.gguf', 'Eye-Q4_K_M.gguf.download.json', 'mmproj-Eye-F16.gguf']);
    await m.deleteModel('Eye-Q4_K_M', files);
    expect(fs.readdirSync(path.join(drive, 'm')).sort()).toEqual(['Other-Q8_0.gguf', 'mtp-Eye-Q4_K_M.gguf', 'notes.txt']);
    expect(fs.existsSync(path.join(drive, 'keep', 'Keep-Q4_K_M.gguf'))).toBe(true);
    await m.deleteModel('Home-Q4_K_M'); // the app's own folder is unchanged by added folders
    expect(fs.existsSync(path.join(own, 'Home-Q4_K_M.gguf'))).toBe(false);
    const outside = write(path.join(rig.root, 'outside.gguf'), 'precious'); put('Real-Q4_K_M.gguf');
    await m.installedModels();
    fs.rmSync(path.join(drive, 'Real-Q4_K_M.gguf')); fs.symlinkSync(outside, path.join(drive, 'Real-Q4_K_M.gguf')); // swapped after listing
    await m.deleteModel('Real-Q4_K_M').catch(() => {});
    expect(fs.readFileSync(outside, 'utf8')).toBe('precious');
  });

  it('a model id held by two folders is listed once (the first folder\'s) and the other copy is not deleted', async () => {
    const m = await mk(); const second = path.join(rig.root, 'Second'); fs.mkdirSync(second);
    put('Same-Q4_K_M.gguf', 5); write(path.join(second, 'Same-Q4_K_M.gguf'), 6);
    await m.addModelFolder(drive); await m.addModelFolder(second);
    const rows = await m.installedModels();
    expect([rows.length, rows[0].folder!.path]).toEqual([1, drive]);
    await m.deleteModel('Same-Q4_K_M');
    expect(fs.existsSync(path.join(second, 'Same-Q4_K_M.gguf'))).toBe(true);
  });

  it('the engine\'s settings file names each complete drive model by absolute path, never a half-download, drafter or ghost folder', async () => {
    const m = await mk();
    put('My Drive/Full-Q4_K_M.gguf'); put('My Drive/mtp-Full-Q4_K_M.gguf'); put('Half-Q8_0-00001-of-00003.gguf'); put('Eye-Q4_K_M.gguf'); put('mmproj-Eye-F16.gguf');
    await m.addModelFolder(drive); priv(m).writeModelPresets();
    expect(preset()).toContain(`[Full-Q4_K_M]\nmodel = ${path.join(drive, 'My Drive', 'Full-Q4_K_M.gguf')}`);
    expect(preset()).toContain(`mmproj = ${path.join(drive, 'mmproj-Eye-F16.gguf')}`);
    expect(preset()).not.toMatch(/Half-Q8_0|\[mtp-/);
    // A hand-edited path that is no folder shows as not connected and stops nothing.
    await rig.home.mutateJson('config.json', (c: any) => ({ ...c, engine: { ...c.engine, modelFolders: [{ path: path.join(rig.root, 'never-existed'), name: 'Ghost' }] } }));
    expect((await m.modelFolders()).find((f) => f.name === 'Ghost')).toMatchObject({ connected: false, modelCount: 0 });
  });

  // WHY 20 s: this is only the allowance a rescan gets before giving up. None of these
  // tests is about running out of it, and 2.5 s was overrun on a busy machine, which
  // left the list stale and failed the test for no real reason.
  const RESCAN_MS = 20_000;

  it('a half-failed scan never shrinks the remembered rows or the settings file; a cut-short folder carries a note, a clean one none', async () => {
    const m = await mk(); put('a/One-Q4_K_M.gguf'); put('b/Two-Q4_K_M.gguf'); put('bad#dir/Hash-Q4_K_M.gguf');
    await m.addModelFolder(drive); await m.installedModels(); await remembered(2);
    expect((await m.modelFolders())[1].note).toBeTruthy();
    fs.rmSync(path.join(drive, 'bad#dir'), { recursive: true });
    await priv(m).refreshFolders(RESCAN_MS);
    expect((await m.modelFolders())[1].note).toBeUndefined();
    fs.chmodSync(path.join(drive, 'b'), 0o000);
    try {
      await priv(m).refreshFolders(RESCAN_MS);
      expect((await m.installedModels()).map((r) => r.id).sort()).toEqual(['One-Q4_K_M', 'Two-Q4_K_M']);
      priv(m).writeModelPresets(); expect(preset()).toContain('[Two-Q4_K_M]');
      await new Promise((r) => setTimeout(r, 50)); // settle: the assertion is that NOTHING changed
      expect(readEngineConfig(rig.home).modelFolders[0].seen).toHaveLength(2);
    } finally { fs.chmodSync(path.join(drive, 'b'), 0o755); }
  });

  it('does not rescan drives more than needed: sends, Settings opens, polls and the settings-file rewrite', async () => {
    const idx = new ModelFolderIndex(); const refresh = vi.spyOn(idx, 'refresh'); const scan = vi.spyOn(idx as any, 'scan');
    const m = await mk({ folderIndex: idx });
    write(path.join(own, 'Home-Q4_K_M.gguf'), 2); put('Away-Q8_0.gguf'); put('Old-Q4_K_M.gguf');
    await m.addModelFolder(drive);
    priv(m).supervisor = { ensureServable: async () => true };
    refresh.mockClear();
    await m.ensureServable('Home-Q4_K_M'); await m.ensureServable('Away-Q8_0'); // own and already-known models never scan
    expect(refresh).not.toHaveBeenCalled();
    await m.ensureServable('Nobody-Q4_K_M'); await m.ensureServable('Nobody-Q4_K_M'); // unknown: a drive plugged in later could hold it
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(refresh.mock.calls.every((c) => (c[1] as any)?.maxAgeMs > 0)).toBe(true); // a plain reader (the index answers once)
    scan.mockClear();
    await Promise.all([m.modelFolders(), m.modelFolders(), m.installedModels()]); // opening Settings asks once, not per part
    expect(scan).not.toHaveBeenCalled();
    // WHY: every model poll (10 s) runs on the main thread and each read parses the whole file; folders must not add a third.
    const reads = vi.spyOn(rig.home, 'readJson');
    priv(m).spawnConfig(false); priv(m).externalEngineModels();
    expect(reads.mock.calls.filter(([n]) => n === 'config.json')).toHaveLength(2);
    // The first send after a start does not rewrite the file the spawn left; a poll between refresh and send must not
    // make a STALE file look current (the router would answer "model not found").
    priv(m).writeModelPresets(); const writes = vi.spyOn(priv(m), 'writeModelPresets');
    await m.ensureServable('Old-Q4_K_M');
    expect(writes).not.toHaveBeenCalled();
    put('New-Q4_K_M.gguf'); await priv(m).refreshFolders(RESCAN_MS);
    priv(m).spawnConfig(false); priv(m).spawnConfig(false);
    await m.ensureServable('New-Q4_K_M');
    expect(writes).toHaveBeenCalledTimes(1);
    expect(preset()).toContain('[New-Q4_K_M]');
  });

  it('the open screen: draws from what is known without waiting on a slow drive, resends the same list when nothing changed, and tracks deletes', async () => {
    let slow = false; let release: () => void = () => {};
    const idx = new ModelFolderIndex({ scan: async (r) => { if (slow) await new Promise<void>((res) => { release = res; }); return (await import('../src/main/engine/model-folders')).scanModelFolder(r); }, now: () => Date.now() + (slow ? 60_000 : 0) });
    const m = await mk({ folderIndex: idx }); put('M-Q4_K_M.gguf');
    await m.addModelFolder(drive);
    slow = true; // the drive turns slow, and the last look is old
    const t = Date.now(); const list = await m.modelFolders();
    expect(Date.now() - t).toBeLessThan(1000);
    expect([list[1].connected, list[1].modelCount]).toEqual([true, 1]);
    release(); await new Promise((r) => setTimeout(r, 30)); slow = false; // settle: let the released background scan land
    const a = await m.modelFolders({ probe: true }); const b = await m.modelFolders({ probe: true });
    expect(b).toBe(a); // nothing changed: not rebuilt
    put('N-Q4_K_M.gguf'); await priv(m).refreshFolders(RESCAN_MS);
    const c = await m.modelFolders({ probe: true });
    expect([c === b, c[1].modelCount]).toEqual([false, 2]);
    write(path.join(own, 'Home-Q4_K_M.gguf'), 8); // the This-computer count follows a delete while Settings stays open
    const count = async () => (await m.modelFolders({ probe: true })).find((f) => f.builtIn)!.modelCount;
    await m.modelFolders();
    expect(await count()).toBe(1);
    fs.rmSync(path.join(own, 'Home-Q4_K_M.gguf')); await m.refreshModels();
    expect(await count()).toBe(0);
  });

  // Round 3: a model the engine cannot load.
  const QWEN4_LOG = [
    "[45273] 0.00.056.041 I srv    load_model: loading model '/x/Qwen4.gguf'",
    "[45273] 0.00.406.873 E llama_model_load: error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'",
    '[45273] 0.00.406.882 E llama_model_load_from_file_impl: failed to load model',
    '[45273] 0.00.756.333 E srv  llama_server: exiting due to model loading error',
    '2.29.886.834 I srv    operator(): instance name=Qwen4 exited with status 1',
  ].join('\n');
  const sendFor = (m: any, id: string, log: string, res?: Response) => {
    m.supervisor = { trackedFetch: async () => res ?? new Response(JSON.stringify({ error: { code: 500, message: `model name=${id} failed to load`, type: 'server_error' } }), { status: 500 }), loadFailureOutput: () => log, latestModels: () => null };
    return m.registryHook().fetchImpl()('http://x/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: id }) });
  };

  it('a send that fails to load answers with the engine\'s reason and a verdict, records it for model settings, and clears it once loaded; other errors pass through', async () => {
    const m = await mk();
    const res = await sendFor(m, 'Qwen4', QWEN4_LOG);
    expect(res.status).toBe(500);
    const err = (await res.json()).error;
    expect([err.type, err.message]).toEqual(['model_load_failed', "error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'"]);
    expect(err.metadata.loadFailure).toMatchObject({ kind: 'permanent', code: 'newer-engine' });
    await vi.waitFor(() => expect(m.modelSettings('Qwen4').lastLoadError).toMatch(/newer version.*qwen4/s));
    priv(m).clearLoadErrorsOfLoaded([{ id: 'Qwen4', state: 'loaded' }]);
    await vi.waitFor(() => expect(m.modelSettings('Qwen4').lastLoadError).toBeUndefined());
    const other = await sendFor(m, 'Qwen4', '', new Response('{"error":{"message":"the request exceeds the available context size"}}', { status: 400 }));
    expect((await other.json()).error.message).toMatch(/exceeds the available context/);
  });
});

describe('why a model is not in memory reaches the chat', () => {
  it.each([['b0001', 'engine-outdated'], [ENGINE_VERSION, 'newer-engine']])('a model needing a newer engine on installed %s reads as %s', async (version, code) => {
    const dir = path.join(rig.userData, 'engine', `${version}-cpu`);
    write(path.join(dir, 'llama-server'), 'fake');
    fs.writeFileSync(path.join(dir, '.complete'), JSON.stringify({ version, backend: 'cpu', binaryRelPath: 'llama-server' }));
    const m = mgr();
    priv(m).supervisor = { latestModels: () => null, loadFailureOutput: () => "0.1 E llama_model_load: error loading model: unknown model architecture: 'x'\nsrv operator(): instance name=m exited with status 1\n" };
    const noted = vi.spyOn(priv(m), 'noteLoadError');
    const f = await m.explainLoadFailure('m', 500, JSON.stringify({ error: { message: 'model name=m failed to load' } }));
    expect(f?.code).toBe(code);
    await noted.mock.results[0]?.value; // it saves in the background: removing the folder under it fails now and then
  });

  it('a failed load is carried on the unloaded model until it loads or is unloaded on purpose', async () => {
    const m = mgr();
    const row = { id: 'm', sizeBytes: 1, loaded: false, state: 'unloaded' as const };
    priv(m).supervisor = {
      latestModels: () => [row], unloadModel: async () => {},
      loadFailureOutput: () => '0.1 E llama_model_load: error loading model: unable to allocate Vulkan0 buffer\nsrv operator(): instance name=m exited with status 1\n',
    };
    const seen: any[] = [];
    m.on('models-changed', (rows: any[]) => seen.push(rows[0]));
    await m.explainLoadFailure('m', 500, JSON.stringify({ error: { message: 'model name=m failed to load' } }));
    expect(seen.at(-1)).toMatchObject({ state: 'unloaded', unloadReason: expect.any(String) });
    expect(m.latestModels()![0].unloadReason).toBe(seen.at(-1).unloadReason);
    await m.unloadModel('m');
    expect(m.latestModels()![0].unloadReason).toBeUndefined();
  });
});

// WHY: EngineAcquisition.install() renames a directory into place BEFORE anything runs the binary and installed()
// prefers the pin, so an engine that unpacks but will not START would shadow a working older install — survivable when
// a person pressed Install, not silently at every launch.
describe('launch auto-update', () => {
  const OLD = 'b0001'; const engineRoot = () => path.join(rig.userData, 'engine');
  const spyInstall = (m: EngineManager) => vi.spyOn(m, 'install').mockResolvedValue(undefined);

  it.each([
    ['updates when the installed engine is older than the pin', () => plant('cpu', { version: OLD }), 1],
    ['does NOT first-install when none is present (that stays the user\'s call)', () => {}, 0],
    ['does nothing when the installed engine already matches the pin', () => plant(), 0],
    ['skips while the engine runs (swapping the binary would unload a resident model)', (m: EngineManager) => { plant('cpu', { version: OLD }); priv(m).supervisor = { status: () => 'running' }; }, 0],
  ])('%s', async (_n, setup, installs) => {
    const m = mgr(); (setup as any)(m);
    const install = spyInstall(m);
    await m.autoUpdateOnLaunch();
    expect(install).toHaveBeenCalledTimes(installs);
  });

  describe('the swap itself', () => {
    type Inner = {
      acquisition: EngineAcquisition; supervisor: unknown; supervisorBinary: string | null; swapGate: Promise<void> | null;
      startsPending: number; verifyBoot: (i: unknown) => Promise<void>; rebuildSupervisor: (i: unknown) => Promise<void>;
      currentInstall: () => { version: string };
    };
    const inner = (m: EngineManager) => m as unknown as Inner;
    /** Stand-in for acquisition.install that follows its real protocol: ask beforeReveal at the last moment, then make the new install visible. */
    function fakeAcquisitionInstall(m: EngineManager, onBeforeReveal?: () => void) {
      return vi.spyOn(inner(m).acquisition, 'install').mockImplementation(async (asset, _onP, opts = {}) => {
        onBeforeReveal?.();
        if (opts.beforeReveal && !opts.beforeReveal()) throw new EngineInstallDeferred();
        const dir = plant(asset.backend);
        return { version: ENGINE_VERSION, backend: asset.backend, binaryPath: path.join(dir, 'llama-server.exe'), dir };
      });
    }

    // WHY skipped on macOS: there is no Vulkan build for the Mac (engine-pin.ts lists only Metal there), so nothing is attempted.
    it.skipIf(process.platform === 'darwin')('a graphics build that will not start keeps the old engine and never falls back to the CPU build', async () => {
      const oldDir = plant('vulkan', { version: OLD });
      await updateEngineConfig(rig.home, { backend: 'vulkan' });
      const m = mgr();
      const acqInstall = fakeAcquisitionInstall(m);
      vi.spyOn(inner(m), 'verifyBoot').mockRejectedValue(new Error('no Vulkan driver'));
      await m.autoUpdateOnLaunch();
      // One attempt, at the user's own backend: no second, CPU, attempt.
      expect(acqInstall.mock.calls.map(([a]) => a.backend)).toEqual(['vulkan']);
      expect(readEngineConfig(rig.home).backend).toBe('vulkan');
      expect(fs.existsSync(path.join(oldDir, '.complete'))).toBe(true);
      expect(m.status().installedVersion).toBe(OLD);
    });

    // Only a FIRST install falls back: with an engine already working, CPU would silently replace it.
    it.skipIf(process.platform === 'darwin')('a first install still falls back to the CPU build when the graphics build will not start', async () => {
      await updateEngineConfig(rig.home, { backend: 'vulkan' });
      const m = mgr();
      const acqInstall = fakeAcquisitionInstall(m);
      vi.spyOn(inner(m), 'verifyBoot').mockImplementation(async (i: any) => { if (i.backend === 'vulkan') throw new Error('no Vulkan driver'); });
      await m.install();
      expect(acqInstall.mock.calls.map(([a]) => a.backend)).toEqual(['vulkan', 'cpu']);
    });

    it.skipIf(process.platform === 'darwin')('a user-pressed update keeps the working graphics engine when the new build will not start, and a later failed download makes no CPU attempt', async () => {
      const oldDir = plant('vulkan', { version: OLD });
      await updateEngineConfig(rig.home, { backend: 'vulkan' });
      const m = mgr();
      const acqInstall = fakeAcquisitionInstall(m);
      vi.spyOn(inner(m), 'verifyBoot').mockRejectedValue(new Error('no Vulkan driver'));
      await expect(m.install()).rejects.toThrow(/no Vulkan driver/);
      expect(acqInstall.mock.calls.map(([a]) => a.backend)).toEqual(['vulkan']);
      expect(readEngineConfig(rig.home).backend).toBe('vulkan');
      expect(fs.existsSync(path.join(oldDir, '.complete'))).toBe(true);
      expect(m.status()).toMatchObject({ installedVersion: OLD, backend: 'vulkan' });
      acqInstall.mockReset();
      acqInstall.mockRejectedValue(new Error('terminated'));
      await expect(m.install()).rejects.toThrow('terminated');
      expect(acqInstall).toHaveBeenCalledTimes(1);
    });

    it.skipIf(process.platform === 'darwin')('a graphics download that fails makes no CPU attempt and saves no backend', async () => {
      const m = mgr();
      const acqInstall = vi.spyOn(inner(m).acquisition, 'install').mockRejectedValue(new Error('terminated'));
      await expect(m.install()).rejects.toThrow('terminated');
      expect(acqInstall.mock.calls.map(([a]) => a.backend)).toEqual(['vulkan']);
      expect(readEngineConfig(rig.home).backend).toBeNull();
    });

    it('a running install is visible in status(), and a second press joins it', async () => {
      const m = mgr();
      let fail!: (e: Error) => void;
      const acqInstall = vi.spyOn(inner(m).acquisition, 'install').mockImplementation(async (_a, onP) => {
        onP({ kind: 'download', receivedBytes: 5, totalBytes: 10 });
        return new Promise((_r, reject) => { fail = reject; });
      });
      const seen: Array<boolean | undefined> = [];
      m.on('status-changed', () => seen.push(m.status().installing));
      const first = m.install();
      await vi.waitFor(() => expect(acqInstall).toHaveBeenCalled());
      expect(m.status()).toMatchObject({ installing: true, installProgress: { kind: 'download', receivedBytes: 5 } });
      const second = m.install();
      fail(new Error('terminated'));
      await expect(first).rejects.toThrow('terminated');
      await expect(second).rejects.toThrow('terminated');
      expect(acqInstall).toHaveBeenCalledTimes(1);
      expect(m.status().installing).toBe(false);
      expect(seen[0]).toBe(true);
      expect(seen.at(-1)).toBe(false);
    });

    it('a chat started during the download postpones the swap to the next launch', async () => {
      const oldDir = plant('cpu', { version: OLD });
      const m = mgr();
      const verify = vi.spyOn(inner(m), 'verifyBoot').mockResolvedValue(undefined);
      const progress = vi.fn(); m.on('install-progress', progress);
      // The engine is started (by a chat) while the archive downloads.
      fakeAcquisitionInstall(m, () => { inner(m).supervisor = { status: () => 'running', stop: vi.fn(async () => {}) }; });
      await expect(m.autoUpdateOnLaunch()).resolves.toBeUndefined();
      expect(verify).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(oldDir, '.complete'))).toBe(true);
      expect(inner(m).currentInstall().version).toBe(OLD);
      // Postponing is not a failure: nothing tells the user something went wrong.
      expect(progress.mock.calls.some(([p]) => p.kind === 'error')).toBe(false);
      expect(inner(m).swapGate).toBeNull();
    });

    it('an engine start already on its way when the swap is decided postpones the swap too', async () => {
      plant('cpu', { version: OLD });
      const m = mgr();
      const verify = vi.spyOn(inner(m), 'verifyBoot').mockResolvedValue(undefined);
      // A chat has entered rebuildSupervisor but not yet reached ensureRunning, so the supervisor still reads 'stopped'.
      fakeAcquisitionInstall(m, () => { inner(m).startsPending = 1; });
      await m.autoUpdateOnLaunch();
      expect(verify).not.toHaveBeenCalled();
      expect(inner(m).currentInstall().version).toBe(OLD);
    });

    it('a build that will not start is tried twice in the background, then left for the Update button', async () => {
      plant('cpu', { version: OLD });
      const m = mgr();
      const acqInstall = fakeAcquisitionInstall(m);
      vi.spyOn(inner(m), 'verifyBoot').mockRejectedValue(new Error('will not start'));
      for (let i = 0; i < 4; i++) await m.autoUpdateOnLaunch();
      expect(acqInstall).toHaveBeenCalledTimes(2);
      // A user-pressed install is never capped.
      await expect(m.install()).rejects.toThrow();
      expect(acqInstall.mock.calls.length).toBeGreaterThan(2);
    });

    it('being offline never counts toward that cap', async () => {
      plant('cpu', { version: OLD });
      const m = mgr();
      const download = vi.spyOn(inner(m).acquisition, 'install').mockRejectedValue(new Error('offline'));
      for (let i = 0; i < 4; i++) await m.autoUpdateOnLaunch();
      expect(download).toHaveBeenCalledTimes(4);
    });

    it('an engine start asked for during the swap waits for it, then runs the NEW engine', async () => {
      plant('cpu', { version: OLD });
      const m = mgr();
      fakeAcquisitionInstall(m);
      let finishBoot!: () => void;
      let chatStart: Promise<void> | null = null;
      let startedDuringSwap = false;
      vi.spyOn(inner(m), 'verifyBoot').mockImplementation(() => new Promise<void>((resolve) => {
        // A chat asks for the engine while the new build's test boot is running, holding the install it read before the swap.
        const oldInstall = { version: OLD, backend: 'cpu', binaryPath: path.join(engineRoot(), `${OLD}-cpu`, 'llama-server.exe') };
        chatStart = inner(m).rebuildSupervisor(oldInstall).then(() => { startedDuringSwap = inner(m).swapGate !== null; });
        finishBoot = resolve;
      }));
      const update = m.autoUpdateOnLaunch();
      await vi.waitFor(() => expect(finishBoot).toBeTypeOf('function'));
      expect(inner(m).supervisor).toBeNull();      // the chat is waiting, not starting
      finishBoot();
      await update;
      await chatStart;
      expect(startedDuringSwap).toBe(false);
      // Re-read after the wait: the old binary it was holding has been pruned.
      expect(inner(m).supervisorBinary).toContain(`${ENGINE_VERSION}-`);
      expect(fs.existsSync(inner(m).supervisorBinary!)).toBe(true);
    });
  });

  it('leaves the engine STOPPED afterwards, and never throws (keeping the working engine) when the update fails', async () => {
    plant('cpu', { version: OLD }); const m = mgr(); const stop = vi.fn(async () => {});
    vi.spyOn(m, 'install').mockImplementation(async () => { priv(m).supervisor = { status: () => 'running', stop, presetInForce: () => true, presetProblem: () => null, loadedModelsBytes: () => undefined }; }); // install() leaves it running by design
    await m.autoUpdateOnLaunch();
    expect(stop).toHaveBeenCalledTimes(1);
    vi.mocked(m.install).mockRejectedValue(new Error('offline'));
    await expect(m.autoUpdateOnLaunch()).resolves.toBeUndefined();
    expect(m.status().installedVersion).toBe(OLD);
  });

  it('a failed re-install keeps a pre-existing pinned install; discard falls back to the older one; pruning leaves non-installs alone', async () => {
    const dir = plant('cpu'); plant('vulkan'); plant('metal'); // every backend install() might reach: nothing is downloaded
    const m = mgr(); vi.spyOn(priv(m), 'verifyBoot').mockRejectedValue(new Error('port busy'));
    await expect(m.install()).rejects.toThrow();
    expect([fs.existsSync(path.join(dir, '.complete')), m.status().installedVersion]).toEqual([true, ENGINE_VERSION]);
    fs.rmSync(engineRoot(), { recursive: true });

    const oldDir = plant('cpu', { version: OLD }); const newDir = plant('cpu');
    const acq = new EngineAcquisition(engineRoot());
    expect(acq.installed()?.version).toBe(ENGINE_VERSION); // pinned wins while on disk: exactly the shadowing hazard
    expect(acq.discard({ version: ENGINE_VERSION, backend: 'cpu', binaryPath: '', dir: newDir })).toBe(true);
    expect(acq.installed()?.version).toBe(OLD);
    const keep = plant('cpu'); // pruning must not race install()'s own archive and scratch directories
    const archive = write(path.join(engineRoot(), 'llama-x.tar.gz.download'), 'partial');
    const scratch = path.join(engineRoot(), `${ENGINE_VERSION}-vulkan.unpacking`); fs.mkdirSync(scratch, { recursive: true });
    acq.pruneOthers({ version: ENGINE_VERSION, backend: 'cpu', binaryPath: '', dir: keep });
    expect([oldDir, keep, archive, scratch].map((p) => fs.existsSync(p))).toEqual([false, true, true, true]);
  });
});

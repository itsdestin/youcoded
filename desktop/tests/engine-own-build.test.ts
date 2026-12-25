import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeHome } from '../src/main/native-home';
import { holdLocalTurn } from '../src/main/engine/local-turns';
import { EngineManager } from '../src/main/engine/engine-manager';
import { EngineAssetError, EngineInstallDeferred } from '../src/main/engine/engine-acquisition';
import type { EngineAcquisition } from '../src/main/engine/engine-acquisition';
import { updateEngineConfig, readEngineConfig } from '../src/main/engine/engine-config';
import {
  ENGINE_VERSION, OWN_ENGINE_ASSETS, OWN_ENGINE_REVIEWED_AGAINST, pickAsset, pickOwnAsset, assetUrl, assetVersion, ARG_ALIASES,
} from '../src/main/engine/engine-pin';
import { soleGfxTarget } from '../src/main/models/gpu-detector';
import * as net from 'net';
import { modelExits, wasForceKilled } from '../src/main/engine/engine-supervisor';
import { parseExtraFlags } from '../src/main/engine/model-presets';

vi.mock('../src/main/engine/rocm-prereqs', () => ({ checkRocmPrereqs: () => ({ satisfied: false, missing: [] }) }));

const OWN = OWN_ENGINE_ASSETS[0].version!;
const STRIX = { platform: 'linux', arch: 'x64', gfxTarget: 'gfx1151' };

describe('which computers get our own build', () => {
  it('only Linux x64 on a gfx1151 chip, on the Vulkan engine', () => {
    expect(pickOwnAsset('linux', 'x64', 'vulkan', 'gfx1151')?.version).toBe(OWN);
    expect(pickOwnAsset('linux', 'x64', 'vulkan', 'gfx1150')).toBeNull();
    expect(pickOwnAsset('linux', 'x64', 'vulkan', null)).toBeNull();
    expect(pickOwnAsset('linux', 'arm64', 'vulkan', 'gfx1151')).toBeNull();
    expect(pickOwnAsset('win32', 'x64', 'vulkan', 'gfx1151')).toBeNull();
    expect(pickOwnAsset('linux', 'x64', 'rocm', 'gfx1151')).toBeNull();
    expect(pickOwnAsset('linux', 'x64', 'cpu', 'gfx1151')).toBeNull();
  });

  it('a chip is named only when every AMD graphics chip is the same one and there is no NVIDIA card', () => {
    expect(soleGfxTarget('amd', ['gfx1151'])).toBe('gfx1151');
    expect(soleGfxTarget('amd', ['gfx1151', 'gfx1151'])).toBe('gfx1151');
    expect(soleGfxTarget('amd', ['gfx1151', 'gfx1100'])).toBeNull();
    expect(soleGfxTarget('nvidia', ['gfx1151'])).toBeNull();
    expect(soleGfxTarget(null, ['gfx1151'])).toBeNull();
    expect(soleGfxTarget('amd', [])).toBeNull();
  });

  it('our build is pinned over https with a checksum, and the standard rows are untouched', () => {
    const own = OWN_ENGINE_ASSETS[0];
    expect(own.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(assetUrl(own)).toBe(`https://github.com/itsdestin/llama.cpp/releases/download/${OWN}/${own.assetName}`);
    expect(own.binaryRelPath).toBe(`llama-${OWN}/llama-server`);
    const standard = pickAsset('linux', 'x64', 'vulkan')!;
    expect(assetVersion(standard)).toBe(ENGINE_VERSION);
    expect(assetUrl(standard)).toBe(`https://github.com/ggml-org/llama.cpp/releases/download/${ENGINE_VERSION}/${standard.assetName}`);
  });

  // A failure here means the standard pin moved: rebuild ours on the newer llama.cpp (or decide it may
  // lag), then update OWN_ENGINE_REVIEWED_AGAINST. See docs/engine-dependencies.md.
  it('our build was looked at against the current standard pin', () => {
    expect(OWN_ENGINE_REVIEWED_AGAINST).toBe(ENGINE_VERSION);
  });

  it('the app tells the engine manager what this computer is', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'create-runtime.ts'), 'utf8');
    expect(src).toMatch(/new EngineManager\([^;]*hardware: engineHardware/);
  });
});

describe('options only our newer base has', () => {
  it.each(['--cache-disk /tmp/x', '--cdisk /tmp/x', '--service-sock /tmp/a.sock'])('%s cannot be typed for a model', (flags) => {
    expect(parseExtraFlags(flags).ok).toBe(false);
  });
  it('their other spellings resolve to one name', () => {
    expect(ARG_ALIASES.LLAMA_ARG_KV_UNIFIED_PREEMPT).toBe('kv-unified-preempt');
  });
});

describe('a model process that exits', () => {
  it('is read from the engine output, with its status', () => {
    const out = '0.1 I srv        operator(): instance name=Qwen 3 exited with status 1\nother\nsrv: instance name=b exited with status 0\n';
    expect(modelExits(out)).toEqual([{ modelId: 'Qwen 3', code: 1 }, { modelId: 'b', code: 0 }]);
  });

  it('is told apart from one the router killed itself, for that load only', () => {
    const exit = 'srv: instance name=m exited with status 1\n';
    expect(wasForceKilled(`W srv unload: model name=m is still loading, force-killing\n${exit}`, 'm')).toBe(true);
    expect(wasForceKilled(`W srv op: force-killing child process for name=m after timeout\n${exit}`, 'm')).toBe(true);
    expect(wasForceKilled(`W srv unload: model name=m is still loading, force-killing\n${exit}E boom\n${exit}`, 'm')).toBe(false);
    expect(wasForceKilled(`W srv unload: model name=m2 is still loading, force-killing\n${exit}`, 'm')).toBe(false);
  });
});

describe.skipIf(process.platform !== 'linux')('our own engine build on a Strix Halo', () => {
  let root: string;
  let userData: string;
  let engineRoot: string;
  let home: NativeHome;
  /** Versions whose download fails, with the error it fails with. */
  let downloadFails: Record<string, Error>;
  let downloaded: string[];
  let bootFails: Set<string>;
  let noGpu: Set<string>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-own-'));
    userData = path.join(root, 'userData');
    engineRoot = path.join(userData, 'engine');
    home = new NativeHome(root);
    downloadFails = {};
    downloaded = [];
    bootFails = new Set();
    noGpu = new Set();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  const dirOf = (version: string, backend = 'vulkan') => path.join(engineRoot, `${version}-${backend}`);
  const has = (version: string, backend = 'vulkan') => fs.existsSync(path.join(dirOf(version, backend), '.complete'));
  const gpu = { backend: 'Vulkan0', name: 'AMD', totalMiB: 1, freeMiB: 1, isGpu: true };

  function plant(version: string, backend = 'vulkan'): string {
    const dir = dirOf(version, backend);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'llama-server'), 'fake');
    fs.writeFileSync(path.join(dir, '.complete'),
      JSON.stringify({ version, backend, binaryRelPath: 'llama-server', devices: noGpu.has(version) ? [] : [gpu] }));
    return dir;
  }

  /** A manager whose downloads and test boots are stand-ins that follow the real protocol. */
  function manager(hardware: typeof STRIX | null = STRIX) {
    const mgr = new EngineManager(home, userData, 9999, { hardware: () => hardware });
    const inner = mgr as unknown as { acquisition: EngineAcquisition; verifyBoot: (i: { version: string }) => Promise<void> };
    vi.spyOn(inner.acquisition, 'install').mockImplementation(async (asset, _onProgress, opts = {}) => {
      const version = assetVersion(asset);
      const dir = dirOf(version, asset.backend);
      if (!has(version, asset.backend)) {
        downloaded.push(`${version}-${asset.backend}`);
        if (downloadFails[version]) throw downloadFails[version];
        if (opts.beforeReveal && !opts.beforeReveal()) throw new EngineInstallDeferred();
        plant(version, asset.backend);
      }
      return { version, backend: asset.backend, binaryPath: path.join(dir, 'llama-server'), dir, devices: noGpu.has(version) ? [] : [gpu] };
    });
    vi.spyOn(inner, 'verifyBoot').mockImplementation(async (i) => {
      if (bootFails.has(i.version)) throw new Error('The local engine exited during startup without any output.');
    });
    return mgr;
  }

  const versions = (mgr: EngineManager) => [mgr.status().installedVersion, mgr.status().pinnedVersion];

  it('a first install downloads only ours', async () => {
    const mgr = manager();
    await mgr.install();
    expect(downloaded).toEqual([`${OWN}-vulkan`]);
    expect(versions(mgr)).toEqual([OWN, OWN]);
    expect(readEngineConfig(home).backend).toBeNull();
  });

  it.each([['another AMD chip', { ...STRIX, gfxTarget: 'gfx1100' }], ['an unknown computer', null]])(
    'a first install on %s downloads the standard one', async (_n, hw) => {
      const mgr = manager(hw);
      await mgr.install();
      expect(downloaded).toEqual([`${ENGINE_VERSION}-vulkan`]);
      expect(versions(mgr)).toEqual([ENGINE_VERSION, ENGINE_VERSION]);
    });

  it.each(['rocm', 'cpu'] as const)('someone who picked %s keeps the standard one', async (backend) => {
    plant(ENGINE_VERSION, backend);
    await updateEngineConfig(home, { backend });
    const mgr = manager();
    await mgr.autoUpdateOnLaunch();
    expect(downloaded).toEqual([]);
    expect(versions(mgr)).toEqual([ENGINE_VERSION, ENGINE_VERSION]);
    expect(mgr.status().backend).toBe(backend);
  });

  it('someone who picked ROCm keeps it even with ours still on disk', async () => {
    plant(OWN);
    plant(ENGINE_VERSION, 'rocm');
    await updateEngineConfig(home, { backend: 'rocm' });
    expect(manager().status().backend).toBe('rocm');
  });

  it('an existing standard install moves to ours at launch and keeps the standard one as the spare', async () => {
    plant(ENGINE_VERSION);
    const mgr = manager();
    await mgr.autoUpdateOnLaunch();
    expect(versions(mgr)).toEqual([OWN, OWN]);
    expect(has(ENGINE_VERSION)).toBe(true);
  });

  it('an older standard install is kept as the spare until there is a newer one', async () => {
    plant('b0001');
    const mgr = manager();
    await mgr.autoUpdateOnLaunch();
    expect(has(OWN)).toBe(true);
    expect(has('b0001')).toBe(true);
    expect(versions(mgr)).toEqual([OWN, OWN]);
  });

  it('an older build of ours is removed once the new one works', async () => {
    plant('yc-strix-halo-0');
    plant(ENGINE_VERSION);
    const mgr = manager();
    await mgr.autoUpdateOnLaunch();
    expect(versions(mgr)).toEqual([OWN, OWN]);
    expect(has('yc-strix-halo-0')).toBe(false);
  });

  it('nothing is downloaded for someone already on ours, whatever the standard pin says', async () => {
    plant(OWN);
    plant('b0001'); // a spare from before a standard bump
    const mgr = manager();
    await mgr.autoUpdateOnLaunch();
    expect(downloaded).toEqual([]);
    expect(versions(mgr)).toEqual([OWN, OWN]);
  });

  it('ours not starting on a first install falls back, and is not tried again', async () => {
    bootFails.add(OWN);
    const mgr = manager();
    await mgr.install();
    expect(versions(mgr)).toEqual([ENGINE_VERSION, ENGINE_VERSION]);
    expect(has(OWN)).toBe(false);
    expect(readEngineConfig(home).backend).toBeNull();
    downloaded = [];
    const next = manager();
    await next.autoUpdateOnLaunch();
    expect(downloaded).toEqual([]);
  });

  it('ours finding no graphics chip counts as not starting', async () => {
    noGpu.add(OWN);
    const mgr = manager();
    await mgr.install();
    expect(versions(mgr)).toEqual([ENGINE_VERSION, ENGINE_VERSION]);
  });

  it('a failure remembered for an earlier build of ours does not hold back the new one', async () => {
    fs.mkdirSync(engineRoot, { recursive: true });
    fs.writeFileSync(path.join(engineRoot, 'own-engine-failures.json'), JSON.stringify({ version: 'yc-strix-halo-0', count: 2 }));
    plant(ENGINE_VERSION);
    const mgr = manager();
    await mgr.autoUpdateOnLaunch();
    expect(versions(mgr)).toEqual([OWN, OWN]);
  });

  it('a bad download of ours falls back, is tried once more, then left alone', async () => {
    downloadFails[OWN] = new EngineAssetError('integrity');
    await manager().install();
    expect(has(ENGINE_VERSION)).toBe(true);
    downloaded = [];
    await manager().autoUpdateOnLaunch();
    expect(downloaded).toEqual([`${OWN}-vulkan`]);
    downloaded = [];
    const mgr = manager();
    await mgr.autoUpdateOnLaunch();
    expect(downloaded).toEqual([]);
    expect(versions(mgr)).toEqual([ENGINE_VERSION, ENGINE_VERSION]);
  });

  it('being offline never gives up on ours', async () => {
    plant(ENGINE_VERSION);
    downloadFails[OWN] = new TypeError('fetch failed');
    for (let i = 0; i < 3; i++) await manager().autoUpdateOnLaunch();
    expect(downloaded).toHaveLength(3);
    delete downloadFails[OWN];
    const mgr = manager();
    await mgr.autoUpdateOnLaunch();
    expect(versions(mgr)).toEqual([OWN, OWN]);
  });

  it('a passing failure fetching a newer build of ours keeps the older one', async () => {
    plant('yc-strix-halo-0');
    plant(ENGINE_VERSION);
    downloadFails[OWN] = new TypeError('fetch failed');
    const mgr = manager();
    await mgr.autoUpdateOnLaunch();
    expect(has('yc-strix-halo-0')).toBe(true);
    expect(mgr.status().installedVersion).toBe('yc-strix-halo-0');
  });

  /** Replace the supervisor with a stand-in that fails to start for the given versions. */
  function fakeSupervisors(mgr: EngineManager, failing: Set<string>) {
    const inner = mgr as unknown as Record<string, any>;
    vi.spyOn(inner as any, 'rebuildSupervisorNow').mockImplementation(async (i: any) => {
      inner.supervisorBinary = i.binaryPath;
      inner.supervisorVersion = i.version;
      inner.supervisor = {
        ensureRunning: async () => {
          if (failing.has(i.version)) throw new Error('The local engine exited during startup without any output.');
          return `url-of-${i.version}`;
        },
        status: () => 'stopped', busy: () => false, loadedModelsBytes: () => undefined, presetInForce: () => false, presetProblem: () => null, stop: async () => {}, close: async () => {}, loadFailureOutput: () => inner.fakeOutput ?? '',
      };
    });
    return inner;
  }

  it('ours failing to start later answers from the standard spare, with no download', async () => {
    plant(OWN);
    plant(ENGINE_VERSION);
    const mgr = manager();
    fakeSupervisors(mgr, new Set([OWN]));
    await expect(mgr.registryHook().ensureRunning()).resolves.toBe(`url-of-${ENGINE_VERSION}`);
    expect(downloaded).toEqual([]);
    expect(has(OWN)).toBe(false);
    expect(versions(mgr)).toEqual([ENGINE_VERSION, ENGINE_VERSION]);
  });

  it('ours failing to start inside an open chat turn really moves to the standard one', async () => {
    plant(OWN);
    plant(ENGINE_VERSION);
    const mgr = manager();
    const inner = mgr as unknown as Record<string, any>;
    vi.spyOn(inner as any, 'createSupervisor').mockImplementation((i: any) => {
      inner.supervisorBinary = i.binaryPath;
      inner.supervisorVersion = i.version;
      inner.supervisor = {
        ensureRunning: async () => {
          if (i.version === OWN) throw new Error('The local engine exited during startup without any output.');
          return `url-of-${i.version}`;
        },
        status: () => 'stopped', busy: () => false, retire: async () => {}, loadedModelsBytes: () => undefined, presetInForce: () => false, presetProblem: () => null,
      };
    });
    const release = holdLocalTurn();
    try {
      await expect(mgr.registryHook().ensureRunning()).resolves.toBe(`url-of-${ENGINE_VERSION}`);
    } finally { release(); }
    expect(has(OWN)).toBe(false);
  });

  it('two requests at once both get the standard engine, with no spare on disk', async () => {
    plant(OWN);
    const mgr = manager();
    fakeSupervisors(mgr, new Set([OWN]));
    const hook = mgr.registryHook();
    await expect(Promise.all([hook.ensureRunning(), hook.ensureRunning()])).resolves.toEqual(Array(2).fill(`url-of-${ENGINE_VERSION}`));
    expect(downloaded).toEqual([`${ENGINE_VERSION}-vulkan`]);
  });

  it('ours stops starting while the spare is already downloading after crashes: that download is used', async () => {
    plant(OWN);
    const failing = new Set<string>();
    const mgr = manager();
    const inner = fakeSupervisors(mgr, failing);
    await mgr.registryHook().ensureRunning();
    let finish: () => void = () => {};
    const fetched = vi.spyOn(inner.acquisition, 'install').mockImplementation(async () => {
      await new Promise<void>((r) => { finish = r; });
      plant(ENGINE_VERSION);
    });
    fetched.mockClear();
    await crashes(mgr, 3);
    failing.add(OWN);
    const next = mgr.registryHook().ensureRunning();
    finish();
    await expect(next).resolves.toBe(`url-of-${ENGINE_VERSION}`);
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it('ours failing to start with no spare downloads the standard one', async () => {
    plant(OWN);
    const mgr = manager();
    fakeSupervisors(mgr, new Set([OWN]));
    await expect(mgr.registryHook().ensureRunning()).resolves.toBe(`url-of-${ENGINE_VERSION}`);
    expect(downloaded).toEqual([`${ENGINE_VERSION}-vulkan`]);
    expect(has(OWN)).toBe(false);
  });

  it('an older build of ours failing does not rule out the new one', async () => {
    plant('yc-strix-halo-0');
    plant(ENGINE_VERSION);
    const mgr = manager();
    fakeSupervisors(mgr, new Set(['yc-strix-halo-0']));
    await expect(mgr.registryHook().ensureRunning()).resolves.toBe(`url-of-${ENGINE_VERSION}`);
    await mgr.autoUpdateOnLaunch();
    expect(downloaded).toEqual([`${OWN}-vulkan`]);
  });

  it('a standard engine that fails to start is reported as before', async () => {
    plant(ENGINE_VERSION);
    const mgr = manager(null);
    fakeSupervisors(mgr, new Set([ENGINE_VERSION]));
    await expect(mgr.registryHook().ensureRunning()).rejects.toThrow('exited during startup');
  });

  async function crashes(mgr: EngineManager, times: number) {
    const inner = mgr as unknown as { noteModelExit(e: { modelId: string; code: number }): void; abandoning: Promise<unknown> | null };
    for (let i = 0; i < times; i++) inner.noteModelExit({ modelId: 'm', code: 1 });
    await new Promise((r) => setImmediate(r));
    await inner.abandoning;
  }

  it('three model crashes move to the standard one', async () => {
    plant(OWN);
    plant(ENGINE_VERSION);
    const mgr = manager();
    fakeSupervisors(mgr, new Set());
    await mgr.registryHook().ensureRunning();
    await crashes(mgr, 2);
    expect(mgr.status().installedVersion).toBe(OWN);
    await crashes(mgr, 1);
    expect(mgr.status().installedVersion).toBe(ENGINE_VERSION);
    await expect(mgr.registryHook().ensureRunning()).resolves.toBe(`url-of-${ENGINE_VERSION}`);
  });

  it('a model too big for memory, or a clean exit, is not a crash', async () => {
    plant(OWN);
    plant(ENGINE_VERSION);
    const mgr = manager();
    const inner = fakeSupervisors(mgr, new Set());
    await mgr.registryHook().ensureRunning();
    inner.fakeOutput = '0.1 E ggml_vulkan: failed to allocate buffer\n0.2 I srv operator(): instance name=m exited with status 1\n';
    await crashes(mgr, 5);
    inner.noteModelExit({ modelId: 'm', code: 0 });
    expect(mgr.status().installedVersion).toBe(OWN);
  });

  it('closing a chat while its model loads is not a crash', async () => {
    plant(OWN);
    plant(ENGINE_VERSION);
    const mgr = manager();
    const inner = fakeSupervisors(mgr, new Set());
    await mgr.registryHook().ensureRunning();
    inner.fakeOutput = 'W srv unload: model name=m is still loading, force-killing\nI srv op(): instance name=m exited with status 1\n';
    await crashes(mgr, 5);
    expect(mgr.status().installedVersion).toBe(OWN);
  });

  it('a process the system killed for memory is not a crash', async () => {
    plant(OWN);
    plant(ENGINE_VERSION);
    const mgr = manager();
    const inner = fakeSupervisors(mgr, new Set());
    await mgr.registryHook().ensureRunning();
    vi.spyOn(inner.own, 'memoryKill').mockReturnValue(true);
    await crashes(mgr, 5);
    expect(mgr.status().installedVersion).toBe(OWN);
  });

  it('crashes while another reply streams: that reply finishes, new messages are not held up', async () => {
    plant(OWN);
    plant(ENGINE_VERSION);
    const mgr = manager();
    const inner = fakeSupervisors(mgr, new Set());
    await mgr.registryHook().ensureRunning();
    let streaming = true;
    inner.supervisor.busy = () => streaming;
    await crashes(mgr, 3);
    await expect(mgr.registryHook().ensureRunning()).resolves.toBe(`url-of-${OWN}`);
    streaming = false;
    await vi.waitFor(() => expect(mgr.status().installedVersion).toBe(ENGINE_VERSION));
  });

  it('the next step of a reply waits for a swap instead of reaching a closed port', async () => {
    plant(OWN);
    const mgr = manager();
    const inner = fakeSupervisors(mgr, new Set());
    await mgr.registryHook().ensureRunning();
    let finish: () => void = () => {};
    inner.abandoning = new Promise<void>((r) => { finish = r; });
    const asked: string[] = [];
    inner.supervisor.trackedFetch = async () => { asked.push('ours'); return new Response('{}'); };
    const step = mgr.registryHook().fetchImpl()('http://x');
    inner.supervisor = { ...inner.supervisor, trackedFetch: async () => { asked.push('standard'); return new Response('{}'); } };
    expect(asked).toEqual([]);
    finish();
    await step;
    expect(asked).toEqual(['standard']);
  });

  it('nothing starting here is the computer, not ours: ours stays, now and at the next launch', async () => {
    plant(OWN);
    plant(ENGINE_VERSION);
    const failing = new Set([OWN, ENGINE_VERSION]);
    const mgr = manager();
    fakeSupervisors(mgr, failing);
    await expect(mgr.registryHook().ensureRunning()).rejects.toThrow('exited during startup');
    expect(versions(mgr)).toEqual([OWN, OWN]);
    failing.clear();
    await expect(mgr.registryHook().ensureRunning()).resolves.toBe(`url-of-${OWN}`);
    expect(versions(manager())).toEqual([OWN, OWN]);
  });

  it('a crash with no spare while offline keeps ours in use', async () => {
    plant(OWN);
    downloadFails[ENGINE_VERSION] = new TypeError('fetch failed');
    const mgr = manager();
    fakeSupervisors(mgr, new Set());
    await mgr.registryHook().ensureRunning();
    await crashes(mgr, 3);
    expect(versions(mgr)).toEqual([OWN, OWN]);
    await expect(mgr.registryHook().ensureRunning()).resolves.toBe(`url-of-${OWN}`);
  });

  it('while the standard engine downloads after crashes, ours keeps answering', async () => {
    plant(OWN);
    const mgr = manager();
    const inner = fakeSupervisors(mgr, new Set());
    await mgr.registryHook().ensureRunning();
    let finish: () => void = () => {};
    vi.spyOn(inner.acquisition, 'install').mockImplementation(async () => {
      await new Promise<void>((r) => { finish = r; });
      plant(ENGINE_VERSION);
    });
    await crashes(mgr, 3);
    await expect(mgr.registryHook().ensureRunning()).resolves.toBe(`url-of-${OWN}`);
    finish();
    await vi.waitFor(() => expect(versions(mgr)).toEqual([ENGINE_VERSION, ENGINE_VERSION]));
  });

  it('a standard engine that will not start either is downloaded once, not again and again', async () => {
    plant(OWN);
    const mgr = manager();
    fakeSupervisors(mgr, new Set([OWN, ENGINE_VERSION]));
    for (let i = 0; i < 3; i++) await expect(mgr.registryHook().ensureRunning()).rejects.toThrow('exited during startup');
    expect(downloaded).toEqual([`${ENGINE_VERSION}-vulkan`]);
    expect(versions(mgr)).toEqual([OWN, OWN]);
  });

  it('quitting while a switch waits for a reply starts no engine', async () => {
    plant(OWN);
    plant(ENGINE_VERSION);
    const mgr = manager();
    const inner = fakeSupervisors(mgr, new Set());
    await mgr.registryHook().ensureRunning();
    let streaming = true;
    inner.supervisor.busy = () => streaming;
    await crashes(mgr, 3);
    await mgr.stopAll();
    streaming = false;
    await vi.waitFor(() => expect(inner.waitingToLeave).toBe(false));
    expect(inner.supervisorVersion).toBe(OWN);
  });

  it('a first install where neither starts does not rule ours out', async () => {
    bootFails.add(OWN);
    bootFails.add(ENGINE_VERSION);
    const asset = pickAsset('linux', 'x64', 'cpu')!;
    downloadFails[assetVersion(asset)] = new TypeError('fetch failed');
    await expect(manager().install()).rejects.toThrow();
    bootFails.clear();
    downloadFails = {};
    const mgr = manager();
    await mgr.install();
    expect(versions(mgr)).toEqual([OWN, OWN]);
  });

  describe('with the real process handling', () => {
    /** Engines as small scripts: ours runs `own`, the standard one serves /health on the port it is given. */
    async function real(own: string) {
      const serve = `#!${process.execPath}\nrequire('http').createServer((q,r)=>r.end('{"status":"ok","data":[]}')).listen(+process.argv[process.argv.indexOf('--port')+1],'127.0.0.1')\n`;
      for (const [v, body] of [[OWN, own], [ENGINE_VERSION, serve]] as const) {
        const bin = path.join(plant(v), 'llama-server');
        fs.writeFileSync(bin, body);
        fs.chmodSync(bin, 0o755);
      }
      const port = await new Promise<number>((r) => {
        const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); });
      });
      const mgr = new EngineManager(home, userData, port, { hardware: () => STRIX, supervisorOpts: { readyPollMs: 20 } });
      return { mgr, sup: () => (mgr as unknown as { supervisor: { stop(): Promise<void>; status(): string } | null }).supervisor };
    }
    const HANGS = '#!/bin/sh\nexec sleep 20\n';

    it('quitting or restarting while ours is starting does not rule it out', async () => {
      const { mgr, sup } = await real(HANGS);
      const start = mgr.registryHook().ensureRunning().then(() => 'up', (e: Error) => e.message);
      await vi.waitFor(() => expect((sup() as unknown as { child: unknown })?.child).toBeTruthy());
      await sup()!.stop();
      expect(await start).toContain('was stopped while it was starting');
      expect(has(OWN)).toBe(true);
      expect(fs.existsSync(path.join(engineRoot, 'own-engine-failures.json'))).toBe(false);
    });

    it('a taken port does not rule it out', async () => {
      const { mgr } = await real('#!/bin/sh\necho "E srv start: couldn\'t bind HTTP server socket" >&2\nexit 1\n');
      await expect(mgr.registryHook().ensureRunning()).rejects.toThrow("couldn't bind");
      expect(has(OWN)).toBe(true);
    });

    it('ours broken for real: the standard one answers in the same request', async () => {
      const { mgr, sup } = await real('#!/bin/sh\necho "error while loading shared libraries" >&2\nexit 127\n');
      await expect(mgr.registryHook().ensureRunning()).resolves.toContain('/v1');
      expect(versions(mgr)).toEqual([ENGINE_VERSION, ENGINE_VERSION]);
      expect(has(OWN)).toBe(false);
      await sup()!.stop();
    });
  });
});

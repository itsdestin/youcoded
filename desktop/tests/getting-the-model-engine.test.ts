// "Get the engine that runs local models": download it, check it, unpack it, and ask it what graphics memory it has.
// Real tar archives, real files on disk, a fake network and a fake llama-server shell script (POSIX only).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { execFileSync } from 'child_process';
import { EngineAcquisition, EngineAssetError, EngineInstallDeferred, parseDeviceList, isGpuDeviceName } from '../src/main/engine/engine-acquisition';
import { ENGINE_VERSION } from '../src/main/engine/engine-pin';
import type { EngineAsset } from '../src/main/engine/engine-pin';
import type { EngineInstallProgress } from '../src/shared/engine-types';
import { diskFullRig } from './helpers/disk-full-writer';

let tmp: string;
let engineRoot: string;
let archivePath: string;
let asset: EngineAsset;

// On Windows a bare `tar` resolves to Git's GNU tar, which cannot read `C:\...`; System32's bsdtar can (as production does).
const TAR_BIN = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
const posix = process.platform !== 'win32';
const BIN_REL = path.join('build', 'bin', 'llama-server');

// The `--list-devices` block EXACTLY as the pinned binary prints it (captured by running it read-only).
const GPU_LINE = '  Vulkan0: AMD Radeon 8060S Graphics (RADV STRIX_HALO) (86016 MiB, 83660 MiB free)';
const REAL_ONE_GPU = ['Available devices:', GPU_LINE, ''].join('\n');
const GPU_DEVICE = { backend: 'Vulkan0', name: 'AMD Radeon 8060S Graphics (RADV STRIX_HALO)', totalMiB: 86016, freeMiB: 83660, isGpu: true };
// Mesa's software driver: its 124406 MiB is system RAM, which is why it must not count as a GPU.
const LLVMPIPE_LINE = '  Vulkan1: llvmpipe (LLVM 22.1.6, 256 bits) (124406 MiB, 80073 MiB free)';

/** A stand-in llama-server printing `stdout`; `sideEffect` runs first (to COUNT calls or observe the install dir). */
const fakeBinary = (stdout: string, sideEffect = '') => `#!/bin/sh\n${sideEffect}\ncat <<'YCEOF'\n${stdout}YCEOF\n`;
const HANG = "#!/bin/sh\ntrap '' TERM\nwhile true; do sleep 1; done\n";

/** A real tar.gz containing build/bin/<file>, so the system-tar unpack runs end to end. */
function makeArchive(dir: string, name: string, files: Record<string, string> = { 'llama-server': '#!/bin/sh\necho fake\n' }): string {
  const stage = path.join(dir, `stage-${name}`);
  fs.mkdirSync(path.join(stage, 'build', 'bin'), { recursive: true });
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(stage, 'build', 'bin', f), body);
  const out = path.join(dir, `${name}.tar.gz`);
  execFileSync(TAR_BIN, ['-czf', out, '-C', stage, 'build']);
  return out;
}
const sha256 = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const downloads = () => fs.readdirSync(engineRoot).filter((f) => f.endsWith('.download'));
const markerOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, '.complete'), 'utf8'));

/** A fetch that serves a different file per asset name, honouring Range; `noLength` hides Content-Length from HEAD. */
function fetchServing(files: Record<string, string>, noLength: string[] = []): typeof fetch {
  return (async (url: any, init?: any) => {
    const name = Object.keys(files).find((n) => String(url).includes(n));
    if (!name) return new Response(null, { status: 404 });
    const buf = fs.readFileSync(files[name]);
    if (init?.method === 'HEAD') {
      return new Response(null, { status: 200, headers: noLength.includes(name) ? {} : { 'content-length': String(buf.length) } });
    }
    const start = Number(/bytes=(\d+)-/.exec(init?.headers?.Range ?? '')?.[1] ?? 0);
    if (start >= buf.length) return new Response(null, { status: 416 });
    const body = buf.subarray(start);
    return new Response(new Blob([body]).stream(), { status: start > 0 ? 206 : 200, headers: { 'content-length': String(body.length) } });
  }) as typeof fetch;
}
/** An acquisition that downloads `archive` as the main asset (an install of a fixture binary). */
const acquisitionFor = (archive: string, ...rest: any[]) => new (EngineAcquisition as any)(engineRoot, fetchServing({ [asset.assetName]: archive }), ...rest) as EngineAcquisition;
const assetFor = (archive: string): EngineAsset => ({ ...asset, sha256: sha256(archive) });

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-acq-'));
  engineRoot = path.join(tmp, 'engine');
  archivePath = makeArchive(tmp, 'fixture');
  asset = {
    platform: 'linux', arch: 'x64', backend: 'cpu',
    assetName: `llama-${ENGINE_VERSION}-bin-test-x64.tar.gz`,
    sha256: sha256(archivePath), binaryRelPath: BIN_REL,
  };
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));

/** Plant a finished install by hand, with whatever marker fields and binary body the case needs. */
function plant(backend: string, bin: string, marker: object = {}, mode = 0o755): string {
  const dir = path.join(engineRoot, `${ENGINE_VERSION}-${backend}`);
  fs.mkdirSync(path.dirname(path.join(dir, BIN_REL)), { recursive: true });
  fs.writeFileSync(path.join(dir, BIN_REL), bin, { mode });
  fs.writeFileSync(path.join(dir, '.complete'), JSON.stringify({ version: ENGINE_VERSION, backend, binaryRelPath: BIN_REL, ...marker }));
  return dir;
}

describe('installing the engine', () => {
  it('downloads, verifies, unpacks, writes the marker LAST, reports progress and leaves no scratch files', async () => {
    const acq = acquisitionFor(archivePath);
    const events: EngineInstallProgress[] = [];
    const installed = await acq.install(asset, (p) => events.push(p));
    expect(fs.existsSync(installed.binaryPath)).toBe(true);
    expect([installed.version, installed.backend]).toEqual([ENGINE_VERSION, 'cpu']);
    expect(markerOf(installed.dir).binaryRelPath).toBe(BIN_REL);
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain('download');
    expect(kinds).toContain('verify');
    expect(events[events.length - 1]).toEqual({ kind: 'done', version: ENGINE_VERSION, backend: 'cpu' });
    expect(downloads()).toEqual([]);
    // installed() finds it, and forgets it when the binary vanishes.
    expect(acq.installed()?.dir).toBe(installed.dir);
    fs.rmSync(installed.binaryPath);
    expect(acq.installed()).toBeNull();
  });

  it('installed(preferBackend) picks the matching build when two builds of one version coexist', async () => {
    const acq = acquisitionFor(archivePath);
    await acq.install(asset, () => {});
    plant('vulkan', 'fake');
    expect(acq.installed('cpu')?.backend).toBe('cpu');
    expect(acq.installed('vulkan')?.backend).toBe('vulkan');
    expect(acq.installed()).not.toBeNull();
  });

  it('refuses a download that fails its checksum and deletes it; resumes a partial one with a Range request', async () => {
    const acq = acquisitionFor(archivePath);
    await expect(acq.install({ ...asset, sha256: '0'.repeat(64) }, () => {})).rejects.toThrow(/arrived damaged/);
    expect(acq.installed()).toBeNull();
    expect(downloads()).toEqual([]);
    // A partial left by an earlier try is continued, not restarted.
    fs.writeFileSync(path.join(engineRoot, `${asset.assetName}.download`), fs.readFileSync(archivePath).subarray(0, 10));
    const events: EngineInstallProgress[] = [];
    const installed = await acq.install(asset, (p) => events.push(p));
    expect(fs.existsSync(installed.binaryPath)).toBe(true);
    // WHY: the resumed-bytes arithmetic runs through the shared downloader: the bar must finish at exactly
    // the full size and never overshoot by double-counting the 10 bytes already on disk.
    const full = fs.readFileSync(archivePath).length;
    const seen = events.filter((e) => e.kind === 'download') as Array<{ receivedBytes: number; totalBytes: number | null }>;
    expect(seen.every((d) => d.receivedBytes <= full)).toBe(true);
    expect(seen[seen.length - 1]).toMatchObject({ receivedBytes: full, totalBytes: full });
  });

  it.each([
    ['a sign-in page instead of the file', () => new Response('<html>Sign in</html>'), false],
    ['a proxy refusing', () => new Response('no', { status: 403 }), false],
    ['a file that is not the pinned one', () => new Response('other bytes'), true],
    ['a file gone from the server', () => new Response('no', { status: 404 }), true],
  ])('%s: only the server\'s own fault is an asset error', async (_n, answer, assetFault) => {
    const acq = new EngineAcquisition(engineRoot, (async () => answer()) as typeof fetch);
    const err = await acq.install(asset, () => {}).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err instanceof EngineAssetError).toBe(assetFault);
  });

  it('never marks a half-unpacked or binary-less install as usable, and a write failure rejects cleanly', async () => {
    const noBinary = makeArchive(tmp, 'nobin', { README: 'nope' });
    const a = acquisitionFor(noBinary);
    await expect(a.install(assetFor(noBinary), () => {})).rejects.toThrow(/did not contain/);
    expect(a.installed()).toBeNull();
    // A DIRECTORY where the .download file must go: an unhandled stream 'error' would crash the main process.
    const slot = path.join(engineRoot, `${asset.assetName}.download`);
    fs.rmSync(slot, { force: true });
    fs.mkdirSync(slot, { recursive: true });
    const b = acquisitionFor(archivePath);
    await expect(b.install(asset, () => {})).rejects.toThrow();
    expect(b.installed()).toBeNull();
    // A `.unpacking` directory is complete for an instant before the rename, and is still never adopted.
    fs.rmSync(engineRoot, { recursive: true, force: true });
    const partial = plant('cpu', 'fake');
    fs.renameSync(partial, `${partial}.unpacking`);
    expect(acquisitionFor(archivePath).installed()).toBeNull();
  });

  it('an install the caller postpones at the last moment leaves nothing visible and keeps the verified download', async () => {
    const acq = acquisitionFor(archivePath);
    const events: EngineInstallProgress[] = [];
    let askedWithUnpackedBinary = false;
    await expect(acq.install(asset, (p) => events.push(p), {
      beforeReveal: () => {
        // Asked at the LAST moment: unpacked and checked, but not yet visible.
        askedWithUnpackedBinary = fs.existsSync(path.join(`${acq.installDir(ENGINE_VERSION, 'cpu')}.unpacking`, asset.binaryRelPath))
          && acq.installed() === null;
        return false;
      },
    })).rejects.toBeInstanceOf(EngineInstallDeferred);
    expect(askedWithUnpackedBinary).toBe(true);
    expect(acq.installed()).toBeNull();
    expect(fs.existsSync(acq.installDir(ENGINE_VERSION, 'cpu'))).toBe(false);
    // The next attempt only unpacks: the verified archive is still there.
    expect(downloads()).toHaveLength(1);
    // Postponing is not a failure, so no error event.
    expect(events.some((e) => e.kind === 'error')).toBe(false);
    // Agreeing installs as usual.
    const installed = await acq.install(asset, () => {}, { beforeReveal: () => true });
    expect(acq.installed()?.dir).toBe(installed.dir);
  });

  // WHY: engine archives are hundreds of MB. A write error raised outside a write callback must reject the
  // install as a normal failure, never crash the app, and never leave something that looks installed.
  it.each(['mid-stream', 'on-finish'] as const)('a disk-full error (%s) rejects the install with the system message and installs nothing', async (mode) => {
    const rig = diskFullRig(mode);
    const fetchImpl = (async (_url: any, init?: any) => (
      init?.method === 'HEAD'
        ? new Response(null, { status: 200, headers: { 'content-length': '24' } })
        : rig.response()
    )) as typeof fetch;
    const acq = new EngineAcquisition(engineRoot, fetchImpl, undefined, undefined, rig.openWrite);
    await expect(acq.install(asset, () => {})).rejects.toThrow(/Not enough free space/);
    expect(acq.installed()).toBeNull();
  });

  it('sweeps scratch downloads a failed install stranded, but keeps the partial it can resume', async () => {
    fs.mkdirSync(engineRoot, { recursive: true });
    const stale = path.join(engineRoot, 'llama-b9992-bin-win-cuda-12.4-x64.zip.download');
    fs.writeFileSync(stale, 'x'.repeat(1024));
    fs.writeFileSync(path.join(engineRoot, `${asset.assetName}.download`), fs.readFileSync(archivePath).subarray(0, 10));
    await acquisitionFor(archivePath).install(asset, () => {});
    expect(fs.existsSync(stale)).toBe(false);
    expect(downloads()).toEqual([]);
  });
});

describe('installing the engine with its runtime archive (the Windows CUDA build)', () => {
  const RT = 'cudart-fixture.tar.gz';
  let runtime: string;
  let withRuntime: EngineAsset;
  let files: Record<string, string>;
  beforeEach(() => {
    runtime = makeArchive(tmp, 'runtime', { 'cudart64_12.dll': 'x'.repeat(4096) });
    withRuntime = { ...asset, runtime: { assetName: RT, sha256: sha256(runtime) } };
    files = { [asset.assetName]: archivePath, [RT]: runtime };
  });

  it('unpacks the runtime beside the binary, as ONE progress stream whose total is the sum from the first event', async () => {
    const sum = fs.statSync(archivePath).size + fs.statSync(runtime).size;
    const events: EngineInstallProgress[] = [];
    const installed = await new EngineAcquisition(engineRoot, fetchServing(files)).install(withRuntime, (p) => events.push(p));
    // Beside the binary, not a sibling dir: that is what lets the CUDA build load its runtime.
    expect(fs.existsSync(path.join(installed.dir, 'build', 'bin', 'cudart64_12.dll'))).toBe(true);
    expect(fs.existsSync(installed.binaryPath)).toBe(true);
    expect(downloads()).toEqual([]);
    const dl = events.filter((e) => e.kind === 'download') as Extract<EngineInstallProgress, { kind: 'download' }>[];
    // "611 MB" can be said before a byte moves, instead of doubling the number halfway.
    expect(dl.every((d) => d.totalBytes === sum)).toBe(true);
    const received = dl.map((d) => d.receivedBytes);
    expect(received).toEqual([...received].sort((a, b) => a - b));
    expect(received[received.length - 1]).toBe(sum);
  });

  it('the size probe sums both archives, and says null rather than a partial sum when one is unknown', async () => {
    const sum = fs.statSync(archivePath).size + fs.statSync(runtime).size;
    expect((await new EngineAcquisition(engineRoot, fetchServing(files)).probeDownloadSize(withRuntime)).totalBytes).toBe(sum);
    const partial = await new EngineAcquisition(engineRoot, fetchServing(files, [RT])).probeDownloadSize(withRuntime);
    expect(partial.totalBytes).toBeNull();
    expect(partial.parts.map((p) => p.bytes !== null)).toEqual([true, false]);
  });

  it('a runtime with a wrong checksum installs nothing, says so as ITS fault, and keeps the good engine archive for the retry', async () => {
    const log: string[] = [];
    const inner = fetchServing(files);
    const counting = (async (url: any, init?: any) => { log.push(`${init?.method ?? 'GET'} ${String(url).split('/').pop()}`); return inner(url, init); }) as typeof fetch;
    const acq = new EngineAcquisition(engineRoot, counting);
    const bad = { ...withRuntime, backend: 'cuda' as EngineAsset['backend'], runtime: { assetName: RT, sha256: '0'.repeat(64) } };
    // The engine-archive failure and the runtime failure must read differently: one says re-download the engine, one the runtime.
    const engineFault = await acquisitionFor(archivePath).install({ ...asset, sha256: '1'.repeat(64) }, () => {}).catch((e) => String(e.message));
    const runtimeFault = await acq.install(bad, () => {}).catch((e) => String(e.message));
    expect(runtimeFault).toMatch(/arrived damaged/);
    expect(runtimeFault).toMatch(/runtime/i);
    expect(engineFault).not.toMatch(/runtime/i);
    expect(acq.installed()).toBeNull();
    // The corrupt one is gone; the engine archive, which passed its OWN checksum, is kept (239 MB of the user's connection).
    expect(downloads()).toEqual([`${asset.assetName}.download`]);
    log.length = 0;
    await acq.install({ ...withRuntime, backend: 'cuda' as EngineAsset['backend'] }, () => {});
    // Before this, a complete file was Range-requested, answered 416, deleted and pulled again from byte zero.
    expect(log).not.toContain(`GET ${asset.assetName}`);
    expect(log).toContain(`GET ${RT}`);
    expect(acq.installed()).not.toBeNull();
  });
});

describe('reading the device list the engine prints', () => {
  it('reads id, name (parentheses and all) and both memory numbers; keeps order; marks only the REAL gpu', () => {
    expect(parseDeviceList(REAL_ONE_GPU)).toEqual([GPU_DEVICE]);
    const two = parseDeviceList(['Available devices:', GPU_LINE, LLVMPIPE_LINE, ''].join('\n'))!;
    expect(two.map((d) => d.backend)).toEqual(['Vulkan0', 'Vulkan1']);
    expect(two.map((d) => d.isGpu)).toEqual([true, false]);
  });

  it('software renderers are CPU, so nothing downstream takes llvmpipe for the graphics pool', () => {
    const only = parseDeviceList(['Available devices:', LLVMPIPE_LINE.replace('Vulkan1', 'Vulkan0'), ''].join('\n'))!;
    expect(only[0].isGpu).toBe(false);
    expect(isGpuDeviceName('SwiftShader Device (Subzero)')).toBe(false);
    expect(isGpuDeviceName(GPU_DEVICE.name)).toBe(true);
  });

  it('"(none)" is an EMPTY list but unreadable output is NULL; trailing notes and odd lines never become fake data', () => {
    expect(parseDeviceList('Available devices:\n  (none)\n')).toEqual([]);
    expect(parseDeviceList('error while handling argument "--list-devices"')).toBeNull();
    expect(parseDeviceList('')).toBeNull();
    const trailing = ['Available devices:', GPU_LINE, 'note: built with RPC support', '  rpc: some later section', ''].join('\n');
    expect(parseDeviceList(trailing)!.map((d) => d.backend)).toEqual(['Vulkan0']);
    // An unknown shape keeps its name and reports NO memory (never 0).
    expect(parseDeviceList('Available devices:\n  SYCL0: Some Future Device\n')).toEqual([
      { backend: 'SYCL0', name: 'Some Future Device', totalMiB: null, freeMiB: null, isGpu: true },
    ]);
  });
});

describe.skipIf(!posix)('asking the installed engine for its devices', () => {
  it('probes the unpacked binary BEFORE the rename so no half-described install is ever visible, and records the list', async () => {
    const finalDir = path.join(engineRoot, `${ENGINE_VERSION}-cpu`);
    const sawFinal = path.join(tmp, 'saw-final-dir');
    const probe = makeArchive(tmp, 'probe', { 'llama-server': fakeBinary(REAL_ONE_GPU, `[ -e "${finalDir}" ] && echo yes > "${sawFinal}"`) });
    const installed = await acquisitionFor(probe).install(assetFor(probe), () => {});
    expect(fs.existsSync(sawFinal)).toBe(false);
    const marker = markerOf(installed.dir);
    expect(marker.devices).toEqual([GPU_DEVICE]);
    expect(marker.devicesError).toBeUndefined();
    expect(installed.devices).toEqual(marker.devices);
  });

  it('a binary that cannot answer records WHY and still installs (it may still run models)', async () => {
    const acq = acquisitionFor(archivePath);   // the default fixture prints "fake": no device block
    const installed = await acq.install(asset, () => {});
    const marker = markerOf(installed.dir);
    expect(marker.devices).toEqual([]);
    expect(marker.devicesError).toMatch(/--list-devices/);
    expect(acq.installed()?.dir).toBe(installed.dir);
  });

  it('a wedged binary is given up on two ways, and the two reasons read differently', async () => {
    // Driven through the production seam at a fraction of the real caps: what is under test is the MECHANISM.
    // Child cap (untrappable kill) alone ends the wait here...
    const hang = makeArchive(tmp, 'hang', { 'llama-server': HANG });
    // The outer deadline is far later: on a busy machine reaping the killed child takes over half a second.
    const childCap = { timeoutMs: 250, deadlineMs: 4_000 };
    const a = acquisitionFor(hang, undefined, childCap);
    const first = await a.install(assetFor(hang), () => {});
    expect(markerOf(first.dir).devices).toEqual([]);
    expect(a.installed()?.dir).toBe(first.dir);   // the install stands
    const childMsg: string = markerOf(first.dir).devicesError;
    expect(childMsg).toMatch(/--list-devices/);
    expect(childMsg).not.toMatch(/would not stop/);
    // The child-cap reason names the cap it hit (seconds), which is what tells it from a binary that exited with an error.
    expect(childMsg).toContain(String(childCap.timeoutMs / 1000));
    // ...and with the child cap pushed out of reach, the outer deadline is the ONLY thing that can end the wait.
    fs.rmSync(engineRoot, { recursive: true, force: true });
    const started = Date.now();
    const b = acquisitionFor(hang, undefined, { timeoutMs: 60_000, deadlineMs: 300 });
    const second = await b.install(assetFor(hang), () => {});
    const outerMsg: string = markerOf(second.dir).devicesError;
    // It used the OVERRIDDEN deadline, not the production one (separates 0.3s from 17s; not a budget).
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(outerMsg).toMatch(/would not stop/);
    expect(outerMsg).toContain(String(300 / 1000));
    expect(outerMsg).not.toBe(childMsg);
  });
});

describe.skipIf(!posix)('filling in the device list for an install made before the feature existed', () => {
  const oldInstall = (counter?: string) => plant('cpu', fakeBinary(REAL_ONE_GPU, counter ? `echo x >> "${counter}"` : ''));
  const spawns = (counter: string) => fs.readFileSync(counter, 'utf8').trim().split('\n');

  it('fills it in on the first read without making that read wait, and tells the caller', async () => {
    const dir = oldInstall();
    let notified = 0;
    const acq = new EngineAcquisition(engineRoot, fetchServing({}), () => { notified++; });
    expect(acq.installed()?.devices).toBeUndefined();   // status() must not wait on a spawned process
    await vi.waitFor(() => expect(markerOf(dir).devices?.[0]?.name).toBe(GPU_DEVICE.name));
    expect(notified).toBe(1);
    expect(acq.installed()?.devices?.[0]?.totalMiB).toBe(86016);
  });

  it('spawns the binary ONCE however many reads race, and never again after', async () => {
    const counter = path.join(tmp, 'spawns');
    const dir = oldInstall(counter);
    const acq = new EngineAcquisition(engineRoot, fetchServing({}));
    acq.installed(); acq.installed(); acq.installed();
    await vi.waitFor(() => expect(markerOf(dir).devices).toBeDefined());
    for (let i = 0; i < 5; i++) acq.installed();
    // settle (negative assertion): repeat calls must not record a second spawn.
    await new Promise((r) => setTimeout(r, 50));
    expect(spawns(counter)).toHaveLength(1);
  });

  it('pressing Install on the build you already run leaves a device list behind, joining a backfill already in flight', async () => {
    const dir = oldInstall();
    const acq = new EngineAcquisition(engineRoot, fetchServing({}));
    acq.installed();   // status() starts the backfill; Install must wait for it rather than return devices: undefined
    const again = await acq.install(asset, () => {});
    expect(again.dir).toBe(dir);
    expect(again.devices?.[0]?.totalMiB).toBe(86016);
    expect(markerOf(dir).devices).toHaveLength(1);
  });

  it('a one-off probe failure does not pin a permanent refusal: a stale error is re-probed and removed with it', async () => {
    const dir = plant('cpu', fakeBinary(REAL_ONE_GPU), { devices: [], devicesError: 'llama-server --list-devices did not answer within 15s' });
    const again = await acquisitionFor(archivePath).install(asset, () => {});
    expect(again.dir).toBe(dir);
    expect(again.devices?.[0]?.name).toBe(GPU_DEVICE.name);
    expect(again.devicesError).toBeUndefined();
    const marker = markerOf(dir);
    expect(marker.devicesError).toBeUndefined();
    expect(marker.devices).toHaveLength(1);
  });

  it('a binary that cannot run is never retried, and records the engine\'s own words', async () => {
    const counter = path.join(tmp, 'bad-spawns');
    const dir = plant('cpu', `#!/bin/sh\necho x >> "${counter}"\necho "libamdhip64.so.7: cannot open shared object file" >&2\nexit 1\n`);
    const acq = new EngineAcquisition(engineRoot, fetchServing({}));
    acq.installed();
    await vi.waitFor(() => {
      const m = markerOf(dir);
      expect(m.devicesError).toContain('libamdhip64.so.7: cannot open shared object file');
      expect(m.devices).toEqual([]);
    });
    for (let i = 0; i < 5; i++) acq.installed();
    // settle (negative assertion): repeat calls must not record a second spawn.
    await new Promise((r) => setTimeout(r, 50));
    expect(spawns(counter)).toHaveLength(1);
  });
});

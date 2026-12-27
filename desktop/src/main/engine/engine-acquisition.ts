// Engine acquisition: download the pinned llama.cpp release asset,
// SHA-256-verify against engine-pin.ts, unpack into userData/engine/
// <version>-<backend>/. The invariant: NEVER leave a half-unpacked dir marked
// usable — unpack goes into a `.unpacking` sibling, the `.complete` marker is
// written INSIDE it last, and only then is it renamed into place.
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { EngineAsset } from './engine-pin';
import { ENGINE_VERSION, assetUrl, assetVersion, isOwnVersion } from './engine-pin';
import type { EngineBackend, EngineInstallProgress } from '../../shared/engine-types';
import { fetchToFile, isDiskFull, DOWNLOAD_RETRY_DELAYS_MS, DOWNLOAD_STALL_MS, type OpenWrite } from '../download-stream';
import { sha256Hex } from '../file-digest';
import { atomicWriteSync } from '../atomic-write';

const execFileAsync = promisify(execFile);

// On Windows, `tar` MUST be the System32 bsdtar (libarchive): it reads BOTH the
// .zip Windows engine builds AND .tar.gz. A bare `tar` on PATH can resolve to
// Git's GNU tar, which CANNOT read zip and fails the unpack.
function systemTar(): string {
  return process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar';
}

/** One compute device from `llama-server --list-devices`, frozen into the `.complete` marker at
 *  install so later code need not spawn the engine to know the graphics memory. */
export interface EngineDevice {
  /** The engine's own device id (`Vulkan0`, `CUDA0`), verbatim: `--device` accepts it
   *  and the post-install check matches on its prefix. */
  backend: string;
  name: string;
  /** **null means "not measured"** (unrecognised line shape), never 0: a zero would
   *  read downstream as "no memory". */
  totalMiB: number | null;
  freeMiB: number | null;
  /** False for software renderers (llvmpipe, SwiftShader): they are the CPU, and report
   *  system RAM as "VRAM". */
  isGpu: boolean;
}

/** What pressing Install will actually pull, per archive and in total. */
export interface EngineDownloadSize {
  /** Sum over every archive, or **null when any part's size is unknown** — a
   *  partial sum presented as a whole is worse than saying nothing. */
  totalBytes: number | null;
  parts: { assetName: string; bytes: number | null }[];
}

export interface InstalledEngine {
  version: string;
  backend: EngineBackend;
  binaryPath: string;   // absolute path to llama-server(.exe)
  dir: string;
  /** From the marker. `undefined` = not backfilled yet; `[]` = no GPU at all. */
  devices?: EngineDevice[];
  /** Why the device list is unknown, in the engine's own words. Set when
   *  `--list-devices` could not be run or read; `devices` is then `[]`, and the
   *  pair says "we don't know", never "there is nothing here". */
  devicesError?: string;
}

interface CompleteMarker {
  version: string;
  backend: EngineBackend;
  binaryRelPath: string;
  devices?: EngineDevice[];
  devicesError?: string;
}

// The cap is for a wedged GPU driver. execFile's `timeout` only signals the child, so it is
// SIGKILL AND the call races a hard deadline (uninterruptible sleep cannot be killed).
const LIST_DEVICES_TIMEOUT_MS = 15_000;
// A little past the signal, so the child's own failure is normally what gets reported.
const LIST_DEVICES_DEADLINE_MS = LIST_DEVICES_TIMEOUT_MS + 2_000;

/** Test seam: tests shrink the two caps above; production never passes them. */
export interface DeviceProbeTimeouts { timeoutMs: number; deadlineMs: number }
const DEFAULT_PROBE_TIMEOUTS: DeviceProbeTimeouts = {
  timeoutMs: LIST_DEVICES_TIMEOUT_MS, deadlineMs: LIST_DEVICES_DEADLINE_MS,
};

/** Thrown by install() when its caller's `beforeReveal` check declines the swap.
 *  Not a failure: the unpacked copy is thrown away, the downloaded archives are
 *  kept, so the next attempt only unpacks. */
export class EngineInstallDeferred extends Error {
  constructor() { super('Engine update postponed: the engine is in use.'); this.name = 'EngineInstallDeferred'; }
}

/** The file on the server is wrong or gone (checksum, HTTP 404/410, layout): retrying soon will not help.
 *  A network or disk failure is NOT this. */
export class EngineAssetError extends Error {
  constructor(message: string) { super(message); this.name = 'EngineAssetError'; }
}

async function looksLikeWebPage(file: string): Promise<boolean> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(64), 0, 64, 0);
    return buffer.toString('latin1', 0, bytesRead).trimStart().startsWith('<');
  } finally { await handle.close(); }
}

export class EngineAcquisition {
  /** Backfill runs per install dir this process. Failures are kept too, or `status()` would
   *  re-spawn a broken binary constantly. A promise, not a flag, so `install()` can await an
   *  in-flight run. */
  private devicesBackfilled = new Map<string, Promise<void>>();

  /** engineRoot = <userData>/engine: per-machine, never synced. */
  constructor(
    private engineRoot: string,
    private fetchImpl: typeof fetch = fetch,
    /** Called after a lazy backfill rewrites a marker, so the caller re-reads it
     *  instead of showing "Processor only" until another engine event. */
    private onMarkerUpdated?: () => void,
    /** Test seam only — see DeviceProbeTimeouts. */
    private probeTimeouts: DeviceProbeTimeouts = DEFAULT_PROBE_TIMEOUTS,
    /** Test seam only — see OpenWrite. */
    private openWrite: OpenWrite = fs.createWriteStream,
    /** Which installed versions are wanted, lowest first; null = only if nothing wanted is there. */
    private rank: (version: string) => number | null = (v) => (v === ENGINE_VERSION ? 0 : null),
    /** Test seam only: the waits between tries, and how long silence lasts before one. */
    private limits: { retryDelaysMs: readonly number[]; stallMs: number } =
      { retryDelaysMs: DOWNLOAD_RETRY_DELAYS_MS, stallMs: DOWNLOAD_STALL_MS },
  ) {}

  installDir(version: string, backend: EngineBackend): string {
    return path.join(this.engineRoot, `${version}-${backend}`);
  }

  private usable(): InstalledEngine[] {
    let entries: string[] = [];
    try { entries = fs.readdirSync(this.engineRoot); } catch { return []; } // benign: no engine folder yet
    const found: InstalledEngine[] = [];
    for (const name of entries) {
      // `.unpacking` can hold a valid marker just before the rename; never adopt it.
      if (name.endsWith('.unpacking')) continue;
      const dir = path.join(this.engineRoot, name);
      try {
        const marker = JSON.parse(fs.readFileSync(path.join(dir, '.complete'), 'utf8')) as CompleteMarker;
        const binaryPath = path.join(dir, marker.binaryRelPath);
        if (fs.existsSync(binaryPath)) {
          found.push({
            version: marker.version, backend: marker.backend, binaryPath, dir,
            devices: marker.devices, devicesError: marker.devicesError,
          });
        }
      } catch { /* no marker / unreadable → not a usable install; skip */ }
    }
    return found;
  }

  /** The newest upstream install of `backend`, whatever is preferred: what ours falls back to. */
  standard(backend: EngineBackend): InstalledEngine | null {
    return this.usable().filter((f) => f.backend === backend && !isOwnVersion(f.version))
      .sort((a, b) => a.version.localeCompare(b.version, 'en', { numeric: true })).at(-1) ?? null;
  }

  /** Newest usable install (marker + binary), preferring the wanted versions (`rank`). preferBackend is the
   *  one that actually booted: a leftover non-booting dir also has a valid marker and could
   *  shadow it. */
  installed(preferBackend?: EngineBackend): InstalledEngine | null {
    const found = this.usable();
    const wanted = found.flatMap((f) => { const r = this.rank(f.version); return r === null ? [] : [{ f, r }]; })
      .sort((a, b) => a.r - b.r).map((w) => w.f);
    let chosen: InstalledEngine | null = null;
    if (preferBackend) chosen = wanted.find((f) => f.backend === preferBackend) ?? null;
    // Among the unwanted, an upstream build before one of ours that was given up on.
    chosen ??= wanted[0] ?? found.find((f) => !isOwnVersion(f.version)) ?? found[0] ?? null;
    // Older installs have no device list: fill it in once, in the background,
    // because the synchronous status() calls this.
    if (chosen && chosen.devices === undefined) void this.backfillDevices(chosen);
    return chosen;
  }

  /** Fills a marker's device list. The write is atomic: an unparsable marker would make
   *  a working engine look uninstalled. Never throws; failure goes in `devicesError`. */
  private backfillDevices(install: InstalledEngine, force = false): Promise<void> {
    const inFlight = this.devicesBackfilled.get(install.dir);
    // `force` skips the cache: without it a one-off probe failure stays in the marker
    // forever and the post-install device check keeps refusing the build.
    if (inFlight && !force) return inFlight;
    const run = this.runBackfill(install, force);
    this.devicesBackfilled.set(install.dir, run);
    return run;
  }

  private async runBackfill(install: InstalledEngine, force = false): Promise<void> {
    const probed = await listDevices(install.binaryPath, this.probeTimeouts);
    try {
      const markerPath = path.join(install.dir, '.complete');
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as CompleteMarker;
      // A second install may have filled it meanwhile.
      if (marker.devices !== undefined && !force) return;
      marker.devices = probed.devices;
      if (probed.error) marker.devicesError = probed.error;
      // A successful re-probe must remove the stale error.
      else delete marker.devicesError;
      atomicWriteSync(markerPath, JSON.stringify(marker));
    } catch { return; /* unreadable/unwritable marker → leave it alone */ }
    this.onMarkerUpdated?.();
  }

  /** Remove a freshly installed engine that will not BOOT: `installed()` prefers the pinned
   *  version, so it would shadow a working older one. False if the dir could not be removed. */
  discard(installed: InstalledEngine): boolean {
    try {
      fs.rmSync(installed.dir, { recursive: true, force: true });
      return !fs.existsSync(installed.dir);
    } catch {
      return false;
    }
  }

  /** Delete every install but `keep`, and beside one of ours, a standard one of the same backend: the
   *  spare it falls back to without downloading. Call only AFTER the replacement has proven it boots.
   *  Best-effort: failing to reclaim disk must not fail an engine update. */
  pruneOthers(keep: InstalledEngine): void {
    let entries: string[] = [];
    try { entries = fs.readdirSync(this.engineRoot); } catch { return; }
    const spares = isOwnVersion(keep.version)
      ? entries.filter((n) => n.endsWith(`-${keep.backend}`) && !isOwnVersion(n)
        && fs.existsSync(path.join(this.engineRoot, n, '.complete')))
      : [];
    const pin = `${ENGINE_VERSION}-${keep.backend}`;
    const spare = spares.includes(pin) ? pin : spares.sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
    for (const name of entries) {
      const dir = path.join(this.engineRoot, name);
      if (dir === keep.dir || name === spare) continue;
      // Only installs (with a marker): the root also holds `.download` and
      // `.unpacking` scratch that install() manages.
      if (!fs.existsSync(path.join(dir, '.complete'))) continue;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  }

  /** Total bytes Install will pull (engine plus any runtime archive, hundreds of MB for CUDA),
   *  asked before downloading so the confirmation and progress bar agree. `totalBytes` is null if
   *  any part is unknown: a partial sum would understate it. */
  async probeDownloadSize(asset: EngineAsset): Promise<EngineDownloadSize> {
    const wanted = [asset.assetName, ...(asset.runtime ? [asset.runtime.assetName] : [])];
    const parts: { assetName: string; bytes: number | null }[] = [];
    for (const assetName of wanted) {
      parts.push({ assetName, bytes: await this.headContentLength(assetUrl({ ...asset, assetName })) });
    }
    const totalBytes = parts.every((p) => p.bytes !== null)
      ? parts.reduce((sum, p) => sum + (p.bytes ?? 0), 0)
      : null;
    return { totalBytes, parts };
  }

  async install(
    asset: EngineAsset, onProgress: (p: EngineInstallProgress) => void,
    opts: { beforeReveal?: () => boolean } = {},
  ): Promise<InstalledEngine> {
    const version = assetVersion(asset);
    const finalDir = this.installDir(version, asset.backend);
    // Idempotent: an already-usable install of this exact version+backend is
    // returned as-is (the panel's Install button can be pressed twice).
    const existingMarker = path.join(finalDir, '.complete');
    if (fs.existsSync(existingMarker)) {
      try {
        const m = JSON.parse(fs.readFileSync(existingMarker, 'utf8')) as CompleteMarker;
        const bin = path.join(finalDir, m.binaryRelPath);
        if (fs.existsSync(bin)) {
          const already: InstalledEngine = {
            version, backend: asset.backend, binaryPath: bin, dir: finalDir,
            devices: m.devices, devicesError: m.devicesError,
          };
          // Re-probe when the list is missing or the last probe failed: the post-install
          // device check reads the marker and refuses on a `devicesError`.
          if (already.devices === undefined || already.devicesError !== undefined) {
            await this.backfillDevices(already, already.devices !== undefined);
            const refreshed = this.readMarker(finalDir);
            already.devices = refreshed?.devices;
            already.devicesError = refreshed?.devicesError;
          }
          onProgress({ kind: 'done', version, backend: asset.backend });
          return already;
        }
      } catch { /* corrupt marker → reinstall below */ }
    }

    fs.mkdirSync(this.engineRoot, { recursive: true });
    const archivePath = path.join(this.engineRoot, `${asset.assetName}.download`);
    const runtimePath = asset.runtime
      ? path.join(this.engineRoot, `${asset.runtime.assetName}.download`)
      : null;
    // Sweep stranded `.download` archives (failed installs, old pins), keeping the
    // two this install can resume from.
    const keep = new Set([archivePath, ...(runtimePath ? [runtimePath] : [])]);
    for (const name of fs.readdirSync(this.engineRoot)) {
      if (!name.endsWith('.download')) continue;
      const p = path.join(this.engineRoot, name);
      if (keep.has(p)) continue;
      try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
    try {
      // Both sizes first, so progress quotes the real total from the first event.
      const planned = await this.probeDownloadSize(asset);
      onProgress({ kind: 'download', receivedBytes: 0, totalBytes: planned.totalBytes });

      await this.download(assetUrl(asset), archivePath, onProgress, {
        plannedTotal: planned.totalBytes, expectedBytes: planned.parts[0].bytes,
      });

      onProgress({ kind: 'verify' });
      const hash = await sha256Hex(archivePath);
      if (hash !== asset.sha256) {
        const webPage = await looksLikeWebPage(archivePath);
        fs.rmSync(archivePath, { force: true });
        // A sign-in page from public WiFi or a proxy says nothing about the file on the server.
        if (webPage) throw new Error('Engine download failed: this network answered with a web page instead of the file.');
        throw new EngineAssetError('The downloaded engine arrived damaged. Please try installing again.');
      }

      if (asset.runtime && runtimePath) {
        // Offset by the first archive so the bar keeps climbing.
        const already = fs.statSync(archivePath).size;
        await this.download(
          assetUrl({ ...asset, assetName: asset.runtime.assetName }),
          runtimePath, onProgress,
          { offsetBytes: already, plannedTotal: planned.totalBytes, expectedBytes: planned.parts[1].bytes },
        );
        onProgress({ kind: 'verify' });
        const runtimeHash = await sha256Hex(runtimePath);
        if (runtimeHash !== asset.runtime.sha256) {
          // ONLY the corrupt one goes; the retry reuses the verified engine archive.
          fs.rmSync(runtimePath, { force: true });
          throw new EngineAssetError(
            `The ${asset.backend.toUpperCase()} runtime files arrived damaged. Please try installing again.`
          );
        }
      }

      onProgress({ kind: 'unpack' });
      const partialDir = `${finalDir}.unpacking`;
      fs.rmSync(partialDir, { recursive: true, force: true });
      fs.mkdirSync(partialDir, { recursive: true });
      await execFileAsync(systemTar(), ['-xf', archivePath, '-C', partialDir]);
      // The runtime unpacks into the SAME directory: Windows loads those DLLs from the
      // .exe's folder, and CUDA dies at load otherwise.
      if (runtimePath) await execFileAsync(systemTar(), ['-xf', runtimePath, '-C', partialDir]);

      const binaryPath = path.join(partialDir, asset.binaryRelPath);
      if (!fs.existsSync(binaryPath)) {
        throw new EngineAssetError(
          `The engine archive did not contain ${asset.binaryRelPath} — this version of YouCoded expects a file that is not there.`
        );
      }
      if (process.platform !== 'win32') fs.chmodSync(binaryPath, 0o755);

      // Probe BEFORE the rename so the marker is complete the instant the install is
      // visible. A failed probe does not fail the install.
      const probed = await listDevices(binaryPath, this.probeTimeouts);

      // Marker LAST, then atomic rename, so a crash leaves no finalDir or a usable one.
      // beforeReveal must stay SYNCHRONOUS and right before the swap: the background update
      // closes its gate in the same tick, so no chat can start the old binary between.
      if (opts.beforeReveal && !opts.beforeReveal()) throw new EngineInstallDeferred();
      const marker: CompleteMarker = {
        version, backend: asset.backend, binaryRelPath: asset.binaryRelPath,
        devices: probed.devices,
        ...(probed.error ? { devicesError: probed.error } : {}),
      };
      fs.writeFileSync(path.join(partialDir, '.complete'), JSON.stringify(marker));
      fs.rmSync(finalDir, { recursive: true, force: true });
      fs.renameSync(partialDir, finalDir);
      fs.rmSync(archivePath, { force: true });
      if (runtimePath) fs.rmSync(runtimePath, { force: true });

      onProgress({ kind: 'done', version, backend: asset.backend });
      return {
        version, backend: asset.backend,
        binaryPath: path.join(finalDir, asset.binaryRelPath), dir: finalDir,
        devices: marker.devices, devicesError: marker.devicesError,
      };
    } catch (caught: any) {
      // The download has its own words; this is the unpack filling the disk.
      const e = isDiskFull(caught) && !/^Not enough free space/.test(caught?.message ?? '')
        ? new Error('Not enough free space to unpack the engine. Free some space, then try again.', { cause: caught })
        : caught;
      if (!(e instanceof EngineInstallDeferred)) onProgress({ kind: 'error', message: e?.message ?? String(e) });
      throw e;
    } finally {
      fs.rmSync(`${finalDir}.unpacking`, { recursive: true, force: true });
    }
  }

  private readMarker(dir: string): CompleteMarker | null {
    try { return JSON.parse(fs.readFileSync(path.join(dir, '.complete'), 'utf8')) as CompleteMarker; }
    catch { return null; }
  }

  /** Content-Length via HEAD. Null on any failure — the caller turns that into
   *  "size unknown", never into a zero or a guess. */
  private async headContentLength(url: string): Promise<number | null> {
    try {
      // A silent server must not hold the install before it has shown anything.
      const res = await this.fetchImpl(url, { method: 'HEAD', signal: AbortSignal.timeout(15_000) });
      // Some servers answer HEAD with a body; release it or the socket leaks.
      await res.body?.cancel().catch(() => {});
      if (!res.ok) return null;
      const len = Number(res.headers.get('content-length'));
      return Number.isFinite(len) && len > 0 ? len : null;
    } catch { return null; }
  }

  /** Streaming download with Range resume. `offsetBytes`/`plannedTotal` make several archives one
   *  progress stream. `expectedBytes` leaves a complete file alone: resuming one gets a 416 and
   *  re-downloads it all (the checksum still verifies kept bytes). */
  private async download(
    url: string, dest: string, onProgress: (p: EngineInstallProgress) => void,
    opts: { offsetBytes?: number; plannedTotal?: number | null; expectedBytes?: number | null } = {},
  ): Promise<void> {
    const { offsetBytes = 0, plannedTotal = null, expectedBytes = null } = opts;
    let start = 0;
    try { start = fs.statSync(dest).size; } catch { /* no partial */ }

    if (expectedBytes !== null && start === expectedBytes) {
      onProgress({ kind: 'download', receivedBytes: offsetBytes + start, totalBytes: plannedTotal ?? offsetBytes + start });
      return;
    }

    let refused = false;  // gone from the server; a 401/403/407 can be this network's proxy
    await fetchToFile({
      fetchImpl: this.fetchImpl, url, dest, openWrite: this.openWrite,
      errors: {
        http: (status) => {
          refused = status === 404 || status === 410;
          return `Engine download failed: the server answered with error ${status}.`;
        },
        empty: () => 'Engine download failed: the server sent nothing.',
      },
      onProgress: (received, ownTotal) => onProgress({
        kind: 'download',
        receivedBytes: offsetBytes + received,
        totalBytes: plannedTotal ?? (ownTotal === null ? null : ownTotal + offsetBytes),
      }),
      stall: { ms: this.limits.stallMs, message: 'Engine download failed: the server stopped sending. The part already downloaded is kept.' },
      retry: {
        delaysMs: this.limits.retryDelaysMs,
        gaveUp: (why) => why === 'connection'
          ? 'The engine download kept failing over the connection. The part already downloaded is kept.'
          : `Engine download failed: the server kept answering with error ${why}. The part already downloaded is kept.`,
      },
    }).catch((e: Error) => { throw refused ? new EngineAssetError(e.message) : e; });
  }
}

// Software renderers present like real Vulkan cards, so only the NAME tells them apart.
const SOFTWARE_RENDERERS = ['llvmpipe', 'swiftshader'];

// `  Vulkan0: AMD Radeon 8060S Graphics (RADV STRIX_HALO) (86016 MiB, 83660 MiB free)`
// The name is lazy and the memory group is anchored to end-of-line, so a name
// that contains its OWN parentheses (every RADV device does) is not truncated.
const DEVICE_LINE = /^\s+(\S+):\s*(.+?)\s*\((\d+)\s*MiB,\s*(\d+)\s*MiB free\)\s*$/;
// Fallback for a device line in an unrecognised shape: keep the id and the name
// honestly, drop the numbers rather than invent them.
const DEVICE_LINE_LOOSE = /^\s+(\S+):\s*(\S.*?)\s*$/;

/** Parse `llama-server --list-devices` ("Available devices:" then indented lines, or "(none)").
 *  Returns null when the output is not a listing at all: NOT the same as "no devices". */
export function parseDeviceList(output: string): EngineDevice[] | null {
  const lines = output.split(/\r?\n/);
  const headerAt = lines.findIndex((l) => /^Available devices:\s*$/.test(l));
  if (headerAt === -1) return null;
  const devices: EngineDevice[] = [];
  for (const line of lines.slice(headerAt + 1)) {
    if (!line.trim()) continue;
    // The block ends at the first unindented line; later notes must not count as devices.
    if (!/^\s/.test(line)) break;
    // `(none)` has no colon, so neither pattern claims it.
    const m = DEVICE_LINE.exec(line);
    if (m) {
      devices.push({
        backend: m[1], name: m[2],
        totalMiB: Number(m[3]), freeMiB: Number(m[4]),
        isGpu: isGpuDeviceName(m[2]),
      });
      continue;
    }
    const loose = DEVICE_LINE_LOOSE.exec(line);
    if (loose) {
      devices.push({
        backend: loose[1], name: loose[2], totalMiB: null, freeMiB: null,
        isGpu: isGpuDeviceName(loose[2]),
      });
    }
  }
  return devices;
}

/** A software renderer is the processor wearing a graphics card's name. */
export function isGpuDeviceName(name: string): boolean {
  const lower = name.toLowerCase();
  return !SOFTWARE_RENDERERS.some((sw) => lower.includes(sw));
}

/** Run the binary's `--list-devices`. Never throws: failures return `{ devices: [], error }`
 *  in the engine's own words. */
export async function listDevices(
  binaryPath: string, timeouts: DeviceProbeTimeouts = DEFAULT_PROBE_TIMEOUTS,
): Promise<{ devices: EngineDevice[]; error?: string }> {
  let stdout = '';
  let stderr = '';
  let deadline: NodeJS.Timeout | undefined;
  try {
    // cwd = the binary's own folder so it finds the libraries and DLLs unpacked
    // beside it (the Windows CUDA runtime lands there).
    const run = execFileAsync(binaryPath, ['--list-devices'], {
      timeout: timeouts.timeoutMs,
      // SIGKILL: a catchable signal may be ignored and the promise never settle.
      killSignal: 'SIGKILL',
      cwd: path.dirname(binaryPath),
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    // Even SIGKILL cannot reap an uninterruptible process, so stop waiting ourselves.
    const timedOut = Symbol('list-devices-deadline');
    const r = await Promise.race([
      run,
      new Promise<typeof timedOut>((resolve) => {
        deadline = setTimeout(() => resolve(timedOut), timeouts.deadlineMs);
        deadline.unref?.();   // never hold the process open on this alone
      }),
    ]);
    if (r === timedOut) {
      // Don't leave the child running behind us, and don't let its eventual
      // rejection surface as an unhandled promise (which crashes main).
      try { run.child?.kill('SIGKILL'); } catch { /* already gone */ }
      void run.catch(() => {});
      return {
        devices: [],
        error: `llama-server --list-devices did not answer within ${timeouts.deadlineMs / 1000}s and would not stop`,
      };
    }
    stdout = r.stdout; stderr = r.stderr;
  } catch (e: any) {
    // A failed run often prints the block first; take it if there.
    stdout = String(e?.stdout ?? '');
    stderr = String(e?.stderr ?? '');
    const parsed = parseDeviceList(stdout);
    if (parsed) return { devices: parsed };
    const detail = (stderr.trim().split(/\r?\n/).pop() || e?.message || String(e)).trim();
    return {
      devices: [],
      error: e?.killed
        ? `llama-server --list-devices did not answer within ${timeouts.timeoutMs / 1000}s`
        : `llama-server --list-devices failed: ${detail}`,
    };
  } finally {
    clearTimeout(deadline);
  }
  const parsed = parseDeviceList(stdout);
  if (parsed) return { devices: parsed };
  const detail = (stderr.trim().split(/\r?\n/).pop() || stdout.trim().split(/\r?\n/).pop() || '').trim();
  return {
    devices: [],
    error: `llama-server --list-devices printed no device list${detail ? `: ${detail}` : ''}`,
  };
}

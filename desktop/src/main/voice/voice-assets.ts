// Installs the speech engine and model into <userData>/voice/ (pins in
// voice-pin.ts). Runs no external program: must work on any machine without dev
// tools, so tarballs are un-gzipped and un-tarred here.
//
// Invariant: never leave a half-unpacked directory marked usable. Download,
// verify, unpack into a `.unpacking` sibling, marker LAST, rename.
//
// Uses Electron's net.fetch (honours the system proxy; real reason in
// err.message). Digests carry their algorithm and encoding.
import * as fs from 'fs';
import { promises as fsp } from 'fs';
import * as path from 'path';
import { unpackInWorker, type UnpackFn } from './unpack-service';
import * as zlib from 'zlib';
import * as electron from 'electron';
import { formatBytes } from '../../shared/format-bytes';
import type { DigestPin, VoiceArchive } from './voice-pin';
import { VOICE_NO_SPACE_START } from '../../shared/voice-types';
import { fetchToFile, type OpenWrite } from '../download-stream';
import { fileDigest } from '../file-digest';
import {
  SHERPA_VERSION, VOICE_MODEL_FILES, VOICE_MODEL_ID,
  MODEL_REQUIRED_REL_PATHS, VOICE_WRAPPERS, MODEL_DIR_NAME,
  pickRuntime, unsupportedReason, totalDownloadBytes,
  voiceRoot, runtimeDir, addonPath, wrapperEntryPath, modelDir,
} from './voice-pin';


/** `downloading` is one percentage over both halves; `unpacking` has none. */
export type VoiceAssetProgress =
  | { phase: 'downloading'; receivedBytes: number; totalBytes: number; percent: number }
  | { phase: 'unpacking' }
  | { phase: 'ready' }
  | { phase: 'error'; message: string };

/** Paths the worker uses as given. */
export interface InstalledVoiceAssets {
  voiceRoot: string;
  addonPath: string;
  wrapperEntryPath: string;
  modelDir: string;
}

/** `net.fetch` isn't assignable to `typeof fetch`. */
export type VoiceFetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;

// Lazy namespace access: the electron test stub has no `net`.
const defaultFetch: VoiceFetch = (url, init) => electron.net.fetch(url, init);

/** A set of files installed with voice typing's safeguards; the runtime download
 *  is shared. */
export interface VoiceFileSet {
  /** A pin bump changes it, so the folder is replaced. */
  id: string;
  /** Plain name for error messages. */
  label: string;
  /** Installed here, marker inside. */
  rootDir: string;
  /** Folder holding the files. */
  innerDir: string;
  files: Array<{ rel: string; url: string; digest: DigestPin; bytes: number }>;
  /** A voice published only as one .tar.bz2: `files` is empty. */
  archive?: { url: string; digest: DigestPin; bytes: number; /** the size once unpacked, for the free-space check */ unpackedBytes: number; requiredRelPaths: string[] };
  /** Last step on verified files, before the move into place; may consume downloads. */
  finish?: { run(dir: string): Promise<void>; makes: string[] };
}

interface CompleteMarker {
  sherpaVersion: string;
  /** Must exist to count as usable. */
  requiredRelPaths: string[];
  /** Records WHICH model this is, so a re-pin under the same name re-downloads. */
  archiveDigest?: string;
  /** Each required file's size when installed; absent on older installs. */
  sizes?: Record<string, number>;
}

/** `p`, or a rejection the moment `signal` aborts (the work behind `p` is left to end by itself). */
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  return Promise.race([p, new Promise<never>((_r, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  })]);
}

const shared = new Map<string, VoiceAssets>();
/** The app's one installer for a data folder. Voice typing and Read aloud must use the same one, or their
 *  downloads cannot see each other. `fetchImpl` is for tests. */
export function sharedVoiceAssets(userDataPath: string, fetchImpl?: VoiceFetch): VoiceAssets {
  let assets = shared.get(userDataPath);
  if (!assets) shared.set(userDataPath, (assets = new VoiceAssets(userDataPath, fetchImpl)));
  return assets;
}

export class VoiceAssets {
  private fetchImpl: VoiceFetch;

  constructor(
    private userDataPath: string,
    fetchImpl?: VoiceFetch,
    /** Tests only; the app always unpacks in a worker thread. */
    private unpack: UnpackFn = unpackInWorker,
    /** Test seam; after `unpack`, which tests pass third. */
    private openWrite: OpenWrite = fs.createWriteStream,
    private stallMs = 60_000,
    /** Waits before trying a failed download again. */
    private retryDelaysMs: number[] = [1_000, 4_000, 10_000],
  ) {
    this.fetchImpl = fetchImpl ?? defaultFetch;
  }

  /** Whether installed or not. */
  paths(): InstalledVoiceAssets {
    return {
      voiceRoot: voiceRoot(this.userDataPath),
      addonPath: addonPath(this.userDataPath),
      wrapperEntryPath: wrapperEntryPath(this.userDataPath),
      modelDir: modelDir(this.userDataPath),
    };
  }

  /** Non-null only if both halves have a marker AND every promised file exists. */
  installed(): InstalledVoiceAssets | null {
    const p = this.paths();
    if (!this.isComplete(runtimeDir(this.userDataPath))) return null;
    if (!this.isComplete(this.modelRoot(), VOICE_MODEL_ID)) return null;
    return p;
  }

  /** Same rule as `installed`. */
  fileSetInstalled(set: VoiceFileSet): boolean {
    return this.isComplete(runtimeDir(this.userDataPath)) && this.isComplete(set.rootDir, set.id);
  }

  private fileSetInFlight = new Map<string, Promise<void>>();
  /** Every install takes its turn here, voice typing's too: they share the runtime folder, its archive and scratch. */
  private turn: Promise<unknown> = Promise.resolve();
  private inTurn<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const p = this.turn.then(() => { signal?.throwIfAborted(); return run(); });
    this.turn = p.catch(() => {}); // benign: the next install only waits for this one to end; its own caller got the error
    // A cancelled install answers at once, even while still waiting behind another; `turn` still waits for it to end.
    return untilAborted(p, signal);
  }

  /** Overridable to test a full disk. */
  protected async freeBytes(dir: string): Promise<number> {
    const st = await fsp.statfs(dir);
    return Number(st.bavail) * Number(st.bsize);
  }

  /** Refused while downloading. */
  async removeFileSet(set: VoiceFileSet): Promise<void> {
    if (this.fileSetInFlight.has(set.id)) throw new Error('The voice is being downloaded right now.');
    await fsp.rm(set.rootDir, { recursive: true, force: true });
    await fsp.rm(`${set.rootDir}.download`, { recursive: true, force: true });
    await fsp.rm(`${set.rootDir}.unpacking`, { recursive: true, force: true });
  }

  /** Downloads what is missing, verifies, installs. Same-set calls join. */
  async installFileSet(set: VoiceFileSet, onProgress: (p: VoiceAssetProgress) => void, signal?: AbortSignal): Promise<void> {
    const running = this.fileSetInFlight.get(set.id);
    // Joining another caller's download (two voices share the pronunciation data): our Cancel answers at once, and
    // theirs must not fail us, so we start it again ourselves.
    if (running) {
      return untilAborted(running, signal).catch((e) => {
        if (signal?.aborted || (e as Error)?.name !== 'AbortError') throw e;
        return this.installFileSet(set, onProgress, signal);
      });
    }
    const p = this.inTurn(() => this.runInstallFileSet(set, onProgress, signal), signal).finally(() => this.fileSetInFlight.delete(set.id));
    this.fileSetInFlight.set(set.id, p);
    return p;
  }

  private async runInstallFileSet(set: VoiceFileSet, onProgress: (p: VoiceAssetProgress) => void, signal?: AbortSignal): Promise<void> {
    if (this.fileSetInstalled(set)) { onProgress({ phase: 'ready' }); return; }
    const runtime = pickRuntime(process.platform, process.arch);
    if (!runtime) {
      const message = `Reading aloud with the built-in voice is not available on this computer (${process.platform} ${process.arch}) — the speech engine is not published for it.`;
      onProgress({ phase: 'error', message });
      throw new Error(message);
    }
    const root = voiceRoot(this.userDataPath);
    const runtimeFinal = runtimeDir(this.userDataPath);
    const needRuntime = !this.isComplete(runtimeFinal);
    // Part-files sit beside the final folder: resumable, and renames stay on one disk.
    const partDir = `${set.rootDir}.download`;
    const partial = `${set.rootDir}.unpacking`;
    await fsp.mkdir(root, { recursive: true });
    const totalBytes = (needRuntime ? runtime.bytes + VOICE_WRAPPERS.bytes : 0) + set.files.reduce((n, f) => n + f.bytes, 0) + (set.archive?.bytes ?? 0);
    // Check space up front; an archive sits on disk twice at peak.
    const needOnDisk = totalBytes + (set.archive?.unpackedBytes ?? 0);
    const free = await this.freeBytes(root).catch(() => Infinity);
    if (free < needOnDisk) {
      const message = noSpaceMessage(needOnDisk);
      onProgress({ phase: 'error', message });
      throw new Error(message);
    }
    let carried = 0;
    const report = (inThis: number) => {
      const receivedBytes = carried + inThis;
      onProgress({ phase: 'downloading', receivedBytes, totalBytes, percent: totalBytes > 0 ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100)) : 0 });
    };
    const runtimeArchive = path.join(root, `${runtime.npmPackage}-${SHERPA_VERSION}.tgz.download`);
    const wrapperArchive = path.join(root, `${VOICE_WRAPPERS.npmPackage}-${SHERPA_VERSION}.tgz.download`);
    try {
      if (needRuntime) {
        await this.getVerified(runtime, runtimeArchive, report, signal); carried += runtime.bytes;
        await this.getVerified(VOICE_WRAPPERS, wrapperArchive, report, signal); carried += VOICE_WRAPPERS.bytes;
      }
      for (const f of set.files) {
        const dest = path.join(partDir, ...f.rel.split('/'));
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        await this.getVerified({ label: `${set.label}'s ${f.rel}`, url: f.url, digest: f.digest, bytes: f.bytes, requiredRelPaths: [] }, dest, report, signal);
        carried += f.bytes;
      }
      const archiveFile = path.join(partDir, 'voice.tar.bz2');
      if (set.archive) {
        await fsp.mkdir(partDir, { recursive: true });
        await this.getVerified({ label: `${set.label}`, url: set.archive.url, digest: set.archive.digest, bytes: set.archive.bytes, requiredRelPaths: [] }, archiveFile, report, signal);
        carried += set.archive.bytes;
      }
      report(0);
      onProgress({ phase: 'unpacking' });
      if (needRuntime) {
        const runtimePartial = `${runtimeFinal}.unpacking`;
        await fsp.rm(runtimePartial, { recursive: true, force: true });
        await fsp.mkdir(runtimePartial, { recursive: true });
        await unpackTarGz(runtimeArchive, runtimePartial);
        await unpackTarGz(wrapperArchive, runtimePartial);
        requireLayout(runtimePartial, runtime.requiredRelPaths, 'speech runtime');
        requireLayout(runtimePartial, VOICE_WRAPPERS.requiredRelPaths, 'speech runtime');
        await writeMarkerAndRename(runtimePartial, runtimeFinal, [...runtime.requiredRelPaths, ...VOICE_WRAPPERS.requiredRelPaths]);
        await fsp.rm(runtimeArchive, { force: true });
        await fsp.rm(wrapperArchive, { force: true });
      }
      await fsp.rm(partial, { recursive: true, force: true });
      for (const f of set.files) {
        const to = path.join(partial, set.innerDir, ...f.rel.split('/'));
        await fsp.mkdir(path.dirname(to), { recursive: true });
        await fsp.rename(path.join(partDir, ...f.rel.split('/')), to);
      }
      if (set.archive) {
        await fsp.mkdir(partial, { recursive: true });
        await this.unpack(archiveFile, partial); // off the main thread
      }
      await set.finish?.run(path.join(partial, set.innerDir));
      const left: VoiceFileSet['files'] = [];
      for (const f of set.files) {
        const there = await fsp.access(path.join(partial, set.innerDir, ...f.rel.split('/'))).then(() => true, () => false);
        if (there || !set.finish) left.push(f); // without a last step nothing may be missing, so requireLayout below must still see it
      }
      const required = [...left.map((f) => `${set.innerDir}/${f.rel}`), ...[...(set.archive?.requiredRelPaths ?? []), ...(set.finish?.makes ?? [])].map((r) => `${set.innerDir}/${r}`)];
      requireLayout(partial, required, set.label);
      await writeMarkerAndRename(partial, set.rootDir, required, set.id);
      await fsp.rm(partDir, { recursive: true, force: true });
      onProgress({ phase: 'ready' });
    } catch (e: unknown) {
      // A disk filling mid-download reads like the pre-check.
      const err = isDiskFull(e) ? new Error(noSpaceMessage(totalBytes)) : e;
      onProgress({ phase: 'error', message: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      // Scratch never survives a failure; part-files do, so a retry resumes.
      await fsp.rm(partial, { recursive: true, force: true });
      await fsp.rm(`${runtimeFinal}.unpacking`, { recursive: true, force: true });
    }
  }

  private modelRoot(): string {
    return path.join(voiceRoot(this.userDataPath), 'model');
  }

  private isComplete(dir: string, expectDigest?: string): boolean {
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(dir, '.complete'), 'utf8')) as CompleteMarker;
      if (marker.sherpaVersion !== SHERPA_VERSION) return false;
      // Unpacked from a different archive than today's pin: re-download.
      if (expectDigest && marker.archiveDigest !== expectDigest) return false;
      return marker.requiredRelPaths.every((rel) => fs.existsSync(path.join(dir, rel)));
    } catch {
      return false; // no marker, unreadable marker, or half-deleted → not usable
    }
  }

  /** After the engine failed to load: a required file that is empty, or not the size it was installed at (a power
   *  cut can leave one short), unmarks its folder so the download is offered again. A scan of names alone misses it. */
  async removeIfDamaged(): Promise<boolean> {
    let removed = false;
    for (const dir of [runtimeDir(this.userDataPath), this.modelRoot()]) {
      const markerFile = path.join(dir, '.complete');
      // benign: no readable marker means this folder already counts as not installed
      const marker = await fsp.readFile(markerFile, 'utf8').then((t) => JSON.parse(t) as CompleteMarker).catch(() => null);
      for (const rel of marker?.requiredRelPaths ?? []) {
        const st = await fsp.stat(path.join(dir, rel)).catch(() => null); // benign: a missing file already counts as not installed
        const size = marker!.sizes?.[rel];
        if (st?.isFile() && (st.size === 0 || (size !== undefined && st.size !== size))) {
          await fsp.rm(markerFile, { force: true });
          removed = true;
          break;
        }
      }
    }
    return removed;
  }

  /** In-flight install. Each unpack deletes its scratch dir, so two concurrent
   *  installs destroy each other: a second caller joins the first. */
  private inFlight: Promise<InstalledVoiceAssets> | null = null;

  /** Idempotent; a concurrent call joins. */
  async install(onProgress: (p: VoiceAssetProgress) => void, signal?: AbortSignal): Promise<InstalledVoiceAssets> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.inTurn(() => this.runInstall(onProgress, signal), signal).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async runInstall(onProgress: (p: VoiceAssetProgress) => void, signal?: AbortSignal): Promise<InstalledVoiceAssets> {
    const already = this.installed();
    if (already) {
      onProgress({ phase: 'ready' });
      return already;
    }

    const runtime = pickRuntime(process.platform, process.arch);
    if (!runtime) {
      // Windows-on-ARM has no published runtime: say so.
      const message = unsupportedReason(process.platform, process.arch)
        ?? `Voice typing is not available on this computer (${process.platform} ${process.arch}).`;
      onProgress({ phase: 'error', message });
      throw new Error(message);
    }

    const root = voiceRoot(this.userDataPath);
    const runtimeFinal = runtimeDir(this.userDataPath);
    const modelFinal = this.modelRoot();
    fs.mkdirSync(root, { recursive: true });

    // Read aloud may have installed the runtime already.
    const needRuntime = !this.isComplete(runtimeFinal);
    const totalBytes = totalDownloadBytes(runtime) - (needRuntime ? 0 : runtime.bytes + VOICE_WRAPPERS.bytes);
    // Check space up front, as Read aloud does; what is already part-downloaded needs no more room.
    const have = await Promise.all(
      [...(needRuntime ? [runtime.npmPackage, VOICE_WRAPPERS.npmPackage].map((n) => `${n}-${SHERPA_VERSION}.tgz`) : []), ...VOICE_MODEL_FILES.map((f) => f.name)]
        .map((name) => fsp.stat(path.join(root, `${name}.download`)).then((st) => st.size, () => 0)));
    const needed = totalBytes - have.reduce((n, b) => n + b, 0);
    const free = await this.freeBytes(root).catch(() => Infinity);
    if (free < needed) {
      const message = noSpaceMessage(needed);
      onProgress({ phase: 'error', message });
      throw new Error(message);
    }
    let carried = 0; // bytes from earlier archives; keeps the bar monotonic
    const report = (receivedInThisArchive: number) => {
      const receivedBytes = carried + receivedInThisArchive;
      onProgress({
        phase: 'downloading',
        receivedBytes,
        totalBytes,
        percent: totalBytes > 0 ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100)) : 0,
      });
    };

    const runtimeArchive = path.join(root, `${runtime.npmPackage}-${SHERPA_VERSION}.tgz.download`);
    const wrapperArchive = path.join(root, `${VOICE_WRAPPERS.npmPackage}-${SHERPA_VERSION}.tgz.download`);
    // Downloaded where a failed install won't sweep them, so 639 MB resumes.
    const modelDownloads = VOICE_MODEL_FILES.map((f) => ({
      file: f, dest: path.join(root, `${f.name}.download`),
    }));

    try {
      if (needRuntime) {
        await this.getVerified(runtime, runtimeArchive, report, signal);
        carried += runtime.bytes;
        await this.getVerified(VOICE_WRAPPERS, wrapperArchive, report, signal);
        carried += VOICE_WRAPPERS.bytes;
      }
      for (const { file, dest } of modelDownloads) {
        await this.getVerified(
          { label: `the speech model's ${file.name}`, url: file.url, digest: file.digest, bytes: file.bytes, requiredRelPaths: [] },
          dest, report, signal,
        );
        carried += file.bytes;
      }
      report(0);

      onProgress({ phase: 'unpacking' });

      // Runtime: both tarballs are rooted at `package/`, so wrappers' require of
      // './sherpa-onnx.node' resolves. Order matters: the wrapper's package.json wins.
      if (needRuntime) {
        const runtimePartial = `${runtimeFinal}.unpacking`;
        fs.rmSync(runtimePartial, { recursive: true, force: true });
        fs.mkdirSync(runtimePartial, { recursive: true });
        await unpackTarGz(runtimeArchive, runtimePartial);
        await unpackTarGz(wrapperArchive, runtimePartial);
        requireLayout(runtimePartial, runtime.requiredRelPaths, 'speech runtime');
        requireLayout(runtimePartial, VOICE_WRAPPERS.requiredRelPaths, 'speech runtime');
        await writeMarkerAndRename(runtimePartial, runtimeFinal, [
          ...runtime.requiredRelPaths, ...VOICE_WRAPPERS.requiredRelPaths,
        ]);
      }

      // The model files only need moving; renames are atomic.
      const modelPartial = `${modelFinal}.unpacking`;
      fs.rmSync(modelPartial, { recursive: true, force: true });
      fs.mkdirSync(path.join(modelPartial, MODEL_DIR_NAME), { recursive: true });
      for (const { file, dest } of modelDownloads) {
        fs.renameSync(dest, path.join(modelPartial, MODEL_DIR_NAME, file.name));
      }
      requireLayout(modelPartial, MODEL_REQUIRED_REL_PATHS, 'speech model');
      await writeMarkerAndRename(modelPartial, modelFinal, MODEL_REQUIRED_REL_PATHS, VOICE_MODEL_ID);

      fs.rmSync(runtimeArchive, { force: true });
      fs.rmSync(wrapperArchive, { force: true });

      onProgress({ phase: 'ready' });
      return this.paths();
    } catch (e: unknown) {
      // The real reason; the card prints it verbatim. A disk filling mid-download reads like the pre-check.
      const err = isDiskFull(e) ? new Error(noSpaceMessage(totalBytes)) : e;
      onProgress({ phase: 'error', message: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      // Scratch goes; partial downloads stay for resume.
      fs.rmSync(`${runtimeFinal}.unpacking`, { recursive: true, force: true });
      fs.rmSync(`${modelFinal}.unpacking`, { recursive: true, force: true });
    }
  }

  /** Download (resumable) and check the pin before unpacking. A dropped connection, a stall or a busy server is
   *  tried again from where it stopped; a wrong fingerprint is fetched once more from the start. */
  private async getVerified(
    archive: VoiceArchive, dest: string, report: (received: number) => void, signal?: AbortSignal,
  ): Promise<void> {
    let hiccups = 0;
    let refetched = false;
    for (;;) {
      let status = 0;
      let actual: string;
      signal?.throwIfAborted();
      try {
        const short = await this.download(archive, dest, report, (s) => { status = s; }, signal);
        actual = await fileDigest(dest, archive.digest);
        if (actual === archive.digest.digest) return;
        // Ended before the length the server gave: the part-file is good so far, so the next request resumes it.
        if (short) throw new Error(`Could not download ${archive.label}: the connection ended before the whole file arrived.`);
      } catch (e) {
        if (signal?.aborted || hiccups >= this.retryDelaysMs.length || !worthRetrying(e, status)) throw e;
        await new Promise((r) => setTimeout(r, this.retryDelaysMs[hiccups++]));
        continue;
      }
      // Or a corrupt file is "resumed" forever.
      fs.rmSync(dest, { force: true });
      if (!refetched) { refetched = true; continue; }
      throw new Error(
        `${capitalise(archive.label)} did not download correctly — its ${describeDigest(archive.digest)} `
        + `should be ${archive.digest.digest} but the downloaded file is ${actual}. `
        + `The file was discarded; try the download again.`,
      );
    }
  }

  /** Range resume; npm and GitHub both support it. */
  private async download(
    archive: VoiceArchive, dest: string, report: (received: number) => void, onHttpError: (status: number) => void, signal?: AbortSignal,
  ): Promise<boolean> {
    let start = 0;
    try { start = fs.statSync(dest).size; } catch { /* no partial file yet */ }

    // An already-complete part-file is digested instead of re-requested (which 416s
    // and restarts from zero).
    if (start >= archive.bytes) {
      const good = await digestMatches(dest, archive.digest);
      if (good) { report(archive.bytes); return false; }
      fs.rmSync(dest, { force: true }); // fetchToFile then starts from zero
    }

    // Range/416/restart live in download-stream.ts. The net-failure wrapper applies
    // only to the fetch call; the pre-check above re-fetches corrupt files silently.
    let expected: number | null = null;
    const { bytes } = await fetchToFile({
      fetchImpl: this.fetchImpl, url: archive.url, dest, openWrite: this.openWrite, signal,
      // Downloads take turns, so a silent stall would block all later ones.
      stall: { ms: this.stallMs, message: `Could not download ${archive.label}: nothing arrived for a minute. Try again; it carries on from where it stopped.` },
      errors: {
        http: (status) => { onHttpError(status); return `Could not download ${archive.label}: the server responded with HTTP ${status}.`; },
        empty: () => `Could not download ${archive.label}: the server sent an empty response.`,
        network: (e) => `Could not download ${archive.label}: ${networkReason(e)}`,
      },
      onProgress: (received, total) => { expected = total; report(received); },
    });
    return expected !== null && bytes < expected;
  }
}


// Follows `cause`: download-stream.ts wraps a full disk in its own sentence, which voice replaces with its own.
const isDiskFull = (e: unknown): boolean => (e as { code?: string })?.code === 'ENOSPC' || /ENOSPC/.test(e instanceof Error ? e.message : String(e))
  || (e instanceof Error && e.cause !== undefined && isDiskFull(e.cause));

/** Not a full or refused disk, and not an answer that would be the same next time (404 and other 4xx). */
function worthRetrying(e: unknown, httpStatus: number): boolean {
  const code = (e as { code?: string })?.code ?? '';
  if (isDiskFull(e) || ['EDQUOT', 'EACCES', 'EPERM', 'EROFS'].includes(code)) return false;
  return !httpStatus || httpStatus >= 500 || httpStatus === 408 || httpStatus === 429;
}

/** True if the file already matches the pin. */
async function digestMatches(file: string, pin: DigestPin): Promise<boolean> {
  try { return (await fileDigest(file, pin)) === pin.digest; } catch { return false; }
}

/** Names the digest shape in mismatch messages. */
function describeDigest(pin: DigestPin): string {
  const algo = pin.algo === 'sha256' ? 'SHA-256' : 'SHA-512';
  return `${algo} fingerprint (${pin.encoding})`;
}

/** One sentence for both the up-front check and mid-download. */
function noSpaceMessage(neededBytes: number): string {
  return `${VOICE_NO_SPACE_START} on this computer for the voice. About ${formatBytes(neededBytes)} is needed.`;
}
function capitalise(s: string): string {
  return s.length > 0 ? s[0].toUpperCase() + s.slice(1) : s;
}

function networkReason(e: unknown): string {
  if (e instanceof Error) {
    // Electron: reason is in message, no cause.
    if (e.message) return e.message;
    // Node: message is "fetch failed"; the cause has it.
    const cause = (e as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) return cause.message;
  }
  return String(e);
}


/** Un-tars an npm tarball in-process. Anything the format allows that these
 *  don't contain (links, sparse files) is refused, so a changed shape fails loudly. */
async function unpackTarGz(archive: string, destDir: string): Promise<void> {
  const tar = await gunzip(await fs.promises.readFile(archive));
  const BLOCK = 512;
  let offset = 0;
  let longName: string | null = null;
  let wrote = 0;

  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    // A zero block ends the archive.
    if (header.every((b) => b === 0)) break;

    const str = (from: number, len: number) => {
      const raw = header.subarray(from, from + len);
      const nul = raw.indexOf(0);
      return raw.subarray(0, nul === -1 ? raw.length : nul).toString('utf8');
    };
    // Octal; empty means zero.
    const octal = (from: number, len: number) => {
      const text = str(from, len).trim();
      return text ? parseInt(text, 8) : 0;
    };

    const size = octal(124, 12);
    const type = String.fromCharCode(header[156]) || '0';
    const prefix = str(345, 155);
    const name = longName ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
    longName = null;

    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) {
      throw new Error(`${path.basename(archive)} is truncated — an entry says it is ${size} bytes but the archive ends first.`);
    }
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    // GNU long name for the NEXT entry.
    if (type === 'L') { longName = tar.subarray(dataStart, dataEnd).toString('utf8').replace(/\0+$/, ''); continue; }
    // PAX metadata we don't use.
    if (type === 'x' || type === 'g') continue;
    if (type === '5') { fs.mkdirSync(safeJoin(destDir, name), { recursive: true }); continue; }
    if (type !== '0' && type !== '\0' && type !== '') {
      throw new Error(
        `${path.basename(archive)} contains "${name}", which is a kind of entry this app does not unpack (tar type "${type}"). `
        + `The download was not installed.`,
      );
    }

    const target = safeJoin(destDir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, tar.subarray(dataStart, dataEnd));
    wrote += 1;
  }

  if (wrote === 0) throw new Error(`${path.basename(archive)} contained no files.`);
}

function gunzip(buf: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zlib.gunzip(buf, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

/** Refuses names that escape `destDir`: a pin only checks what was published, this
 *  stops a bad publish writing elsewhere. */
function safeJoin(destDir: string, entryName: string): string {
  const cleaned = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
  const target = path.resolve(destDir, cleaned);
  const root = path.resolve(destDir);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Refusing to unpack "${entryName}": it points outside the folder being installed into.`);
  }
  return target;
}

function requireLayout(dir: string, requiredRelPaths: string[], what: string): void {
  for (const rel of requiredRelPaths) {
    if (!fs.existsSync(path.join(dir, rel))) {
      throw new Error(
        `The ${what} archive did not contain ${rel} — this version of YouCoded expects a file that is not there.`,
      );
    }
  }
}

/** Marker LAST, then atomic rename. */
async function writeMarkerAndRename(
  partialDir: string, finalDir: string, requiredRelPaths: string[], archiveDigest?: string,
): Promise<void> {
  const sizes: Record<string, number> = {};
  for (const rel of requiredRelPaths) sizes[rel] = (await fsp.stat(path.join(partialDir, rel))).size;
  const marker: CompleteMarker = { sherpaVersion: SHERPA_VERSION, requiredRelPaths, archiveDigest, sizes };
  fs.writeFileSync(path.join(partialDir, '.complete'), JSON.stringify(marker));
  fs.rmSync(finalDir, { recursive: true, force: true });
  fs.renameSync(partialDir, finalDir);
}

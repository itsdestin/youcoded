// Downloads quant file sets from Hugging Face into the llama.cpp cache dir.
//   - files land FLAT under cacheDir by basename (probe-download.mjs pins it),
//     except vision models, which get `<cacheDir>/<id>/` with projector and
//     manifest, as one job with one progress total.
//   - `.partial` then atomic rename; resumed by Range; cancel keeps it.
//   - sha256 is verified when known; a mismatch deletes and errors.
//   - the manifest survives completion, stamped completedAt.
import * as fs from 'fs';
import * as path from 'path';
import { ulid } from 'ulid';
import { hfResolveUrl } from './hf-client';
import { writeManifestAsync, readManifestAsync, markManifestCompleteAsync, markManifestPausedAsync, isManifestComplete, downloadDirFor } from './download-manifest';
import type { DownloadProgress, QuantOption } from '../../shared/model-manager-types';
import { fetchToFile, DOWNLOAD_RETRY_DELAYS_MS, DOWNLOAD_STALL_MS, type OpenWrite } from '../download-stream';
import { sha256Hex } from '../file-digest';

interface ActiveDownload {
  key: string; // repo::quant file: concurrency guard
  abort: AbortController;
  promise: Promise<void>;
  cancelled: boolean;
}

export class ModelDownloader {
  private active = new Map<string, ActiveDownload>(); // by downloadId

  constructor(
    private cacheDir: string,
    private fetchImpl: typeof fetch = fetch,
    // Test seam (see OpenWrite).
    private openWrite: OpenWrite = fs.createWriteStream,
    // Test seam: the waits between tries, and how long silence lasts before one.
    private limits: { retryDelaysMs: readonly number[]; stallMs: number } =
      { retryDelaysMs: DOWNLOAD_RETRY_DELAYS_MS, stallMs: DOWNLOAD_STALL_MS },
  ) {}

  /** Progress via onProgress; await wait(id) for the outcome. Rejects if already
   *  running. All file calls are async: a stalled drive must not freeze the app. */
  async start(repo: string, quant: QuantOption, onProgress: (p: DownloadProgress) => void): Promise<string> {
    // Keyed by first file: two options can share a quant name.
    const key = `${repo}::${quant.files[0]}`;
    for (const d of this.active.values()) {
      if (d.key === key) throw new Error('That model is already downloading.');
    }
    // Claim the key before awaiting, so two starts can't both pass.
    if (this.starting.has(key)) throw new Error('That model is already downloading.');
    this.starting.add(key);
    try {
      return await this.begin(key, repo, quant, onProgress);
    } finally { this.starting.delete(key); }
  }
  private readonly starting = new Set<string>();

  private async begin(key: string, repo: string, quant: QuantOption, onProgress: (p: DownloadProgress) => void): Promise<string> {
    const firstFile = path.basename(quant.files[0]);
    // Resolved once so manifest, .partial and published files stay together.
    const dir = downloadDirFor(this.cacheDir, quant);
    // NEVER let `X.gguf` and `X/` both exist: one model id, and which the engine
    // serves follows directory order, so a half-filled folder can shadow a working
    // model. Both directions are refused. This one: vision download over a flat model.
    if (dir !== this.cacheDir && await pathExists(path.join(this.cacheDir, firstFile))) {
      throw new Error(refuseCollision(firstFile, 'flat'));
    }
    // Text-only download over a vision model's folder; the other publisher's manifest
    // is inside it, so the guard below would not see it.
    if (dir === this.cacheDir && await isDirectory(path.join(this.cacheDir, firstFile.replace(/\.gguf$/i, '')))) {
      throw new Error(refuseCollision(firstFile, 'folder'));
    }
    // Manifest before any bytes, so a crash leaves a trail.
    await fs.promises.mkdir(dir, { recursive: true });
    const prior = await readManifestAsync(dir, firstFile);
    // Only an UNFINISHED download blocks; `repo: null` is never a rival publisher.
    if (prior && !isManifestComplete(prior) && prior.repo !== null && prior.repo !== repo) {
      // Same filename, other publisher: resuming its .partial would fail the hash only
      // at the end.
      throw new Error(
        `${firstFile} is already partly downloaded from ${prior.repo}. `
        + `Delete that download in Local Models before downloading it from ${repo}.`
      );
    }
    // run() keeps a file that is already there, so another publisher's (or an unrecorded one of another
    // size) would be reported done and relabelled as this one. A split set's part sizes are not known.
    const have = await statSize(path.join(dir, firstFile));
    if (have !== null && prior?.repo !== repo && (prior?.repo || (quant.files.length === 1 && have !== quant.totalSizeBytes))) {
      throw new Error(
        `${firstFile} is already installed${prior?.repo ? ` from ${prior.repo}` : ''}. `
        + `Delete it in Local Models before downloading it from ${repo}.`
      );
    }
    await writeManifestAsync(dir, repo, quant, Date.now());

    const downloadId = ulid();
    const abort = new AbortController();
    const entry: ActiveDownload = {
      key, abort, cancelled: false, promise: Promise.resolve(),
    };
    entry.promise = this.run(downloadId, repo, quant, dir, entry, onProgress)
      .finally(() => { /* keep the entry until wait() consumers observe it */ });
    this.active.set(downloadId, entry);
    return downloadId;
  }

  async wait(downloadId: string): Promise<void> {
    const entry = this.active.get(downloadId);
    if (!entry) return;
    try { await entry.promise; } finally { this.active.delete(downloadId); }
  }

  cancel(downloadId: string): void {
    const entry = this.active.get(downloadId);
    if (!entry) return;
    entry.cancelled = true;
    entry.abort.abort();
  }


  private async run(
    downloadId: string, repo: string, quant: QuantOption, dir: string,
    entry: ActiveDownload, onProgress: (p: DownloadProgress) => void
  ): Promise<void> {
    const vision = quant.visionFile ?? null;
    // The projector is its own leg, never in `quant.files` (readers treat that as the
    // complete split set). Counted only for the progress shown.
    const parts = quant.files.length + (vision ? 1 : 0);
    const base: Omit<DownloadProgress, 'state' | 'receivedBytes' | 'currentPart'> = {
      downloadId, repo, modelId: path.basename(quant.files[0]).replace(/\.gguf$/i, ''), quant: quant.quant, ...(quant.variant ? { variant: quant.variant } : {}), parts,
      totalBytes: quant.totalSizeBytes + (vision?.size ?? 0),
    };
    let doneBytes = 0; // completed parts
    // Once true, a projector failure must not be reported as the model failing.
    let weightsPublished = false;
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      for (let i = 0; i < quant.files.length; i++) {
        const filePath = quant.files[i];
        const fileName = path.basename(filePath);
        const finalPath = path.join(dir, fileName);
        const partialPath = `${finalPath}.partial`;
        const already = await statSize(finalPath);
        if (already !== null) { // already installed (re-download after partial delete)
          doneBytes += already;
          continue;
        }
        const emit = (received: number, state: DownloadProgress['state'] = 'downloading') =>
          onProgress({ ...base, state, receivedBytes: doneBytes + received, currentPart: i + 1 });
        // Said before the server answers, or pressing Download shows nothing on a slow line.
        emit(await statSize(partialPath) ?? 0);

        const received = await this.downloadFile(
          hfResolveUrl(repo, filePath), partialPath, entry.abort.signal, emit,
          quant.files.length === 1 ? quant.totalSizeBytes : undefined
        );

        const expected = quant.sha256ByFile[filePath];
        if (expected) {
          emit(received, 'verifying');
          const actual = await sha256Hex(partialPath);
          if (actual !== expected) {
            await fs.promises.rm(partialPath, { force: true });
            throw new Error(`${fileName} failed its integrity check — the download was corrupted. Please try again.`);
          }
        }
        // Pause pressed during the check: nothing is published; Resume finds the part-file whole.
        if (entry.abort.signal.aborted) throw new Error('paused');
        // Atomic publish.
        await fs.promises.rename(partialPath, finalPath);
        doneBytes += received;
      }
      weightsPublished = true;
      // Stamp, don't delete. Not in a finally: cancel/error must stay unstamped so they
      // can resume. Done BEFORE the projector leg: the model is usable, and a missing
      // projector is recovered by "Add vision", not Resume.
      await markManifestCompleteAsync(dir, path.basename(quant.files[0]), Date.now());
      if (vision) {
        const fileName = path.basename(vision.path);
        const finalPath = path.join(dir, fileName);
        const visionAlready = await statSize(finalPath);
        if (visionAlready !== null) {
          doneBytes += visionAlready;
        } else {
          const partialPath = `${finalPath}.partial`;
          const emit = (received: number, state: DownloadProgress['state'] = 'downloading') =>
            onProgress({ ...base, state, receivedBytes: doneBytes + received, currentPart: parts });
          const received = await this.downloadFile(
            hfResolveUrl(repo, vision.path), partialPath, entry.abort.signal, emit, vision.size
          );
          if (vision.sha256) {
            emit(received, 'verifying');
            const actual = await sha256Hex(partialPath);
            if (actual !== vision.sha256) {
              await fs.promises.rm(partialPath, { force: true });
              throw new Error(`${fileName} failed its integrity check — the download was corrupted. Please try again.`);
            }
          }
          if (entry.abort.signal.aborted) throw new Error('paused');
          await fs.promises.rename(partialPath, finalPath);
          doneBytes += received;
        }
      }
      onProgress({ ...base, state: 'done', receivedBytes: doneBytes, currentPart: parts });
    } catch (e: any) {
      if (entry.cancelled) {
        // Before the event, so a screen that rereads on it already sees "paused".
        await markManifestPausedAsync(dir, path.basename(quant.files[0]), Date.now())
          .catch(() => { /* benign: the row then reads as interrupted after a restart, and resumes the same */ });
        onProgress({ ...base, state: 'cancelled', receivedBytes: doneBytes, currentPart: parts });
        throw new Error('Download cancelled.');
      }
      const detail = e?.message ?? String(e);
      // Forward the real cause verbatim (only close the sentence), plus what the user
      // can't see: the weights are fine.
      const closed = /[.!?]$/.test(detail.trim()) ? detail.trim() : `${detail.trim()}.`;
      const message = weightsPublished
        ? `The model downloaded, but its vision file did not: ${closed} `
          + `You can add it later from the model's row in Local Models.`
        : detail;
      onProgress({ ...base, state: 'error', receivedBytes: doneBytes, currentPart: parts, message });
      throw e;
    }
  }

  /** Range/416/restart/cancel/disk-full live in download-stream.ts; `run()` owns
   *  verify and the rename. Cancel keeps the .partial. */
  private async downloadFile(
    url: string, partialPath: string, signal: AbortSignal,
    emit: (receivedInFile: number) => void,
    expectedBytes?: number
  ): Promise<number> {
    const { bytes } = await fetchToFile({
      fetchImpl: this.fetchImpl, url, dest: partialPath, signal, openWrite: this.openWrite,
      errors: {
        // 401 is also what a private or renamed page answers, so no claim about why it needs one.
        http: (status) => status === 401 || status === 403 ? "Hugging Face only gives this file to a signed-in account, which YouCoded can't use yet."
          : status === 404 ? 'This file is no longer on Hugging Face.'
            : `Hugging Face responded with HTTP ${status}.`,
        empty: () => 'Empty download response.',
      },
      onProgress: (received) => emit(received),
      stall: { ms: this.limits.stallMs, message: 'Hugging Face stopped sending. The part already downloaded is kept.' },
      retry: {
        delaysMs: this.limits.retryDelaysMs,
        gaveUp: (why) => why === 'connection'
          ? 'The download kept failing over the connection. The part already downloaded is kept.'
          : `Hugging Face kept answering with HTTP ${why}. The part already downloaded is kept.`,
      },
      keepCompleteOn416: { expectedBytes },
    });
    return bytes;
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try { return (await fs.promises.stat(p)).isDirectory(); } catch { return false; }
}

/** Async so a slow drive cannot block the main thread. */
async function pathExists(p: string): Promise<boolean> {
  try { await fs.promises.stat(p); return true; } catch { return false; }
}

async function statSize(p: string): Promise<number | null> {
  try { return (await fs.promises.stat(p)).size; } catch { return null; }
}

/** Lead with DELETE: the "Add vision" link needs a manifest naming a projector,
 *  which older downloads lack, so it is only offered conditionally. */
function refuseCollision(firstFile: string, existing: 'flat' | 'folder'): string {
  const what = existing === 'flat'
    ? `${firstFile} is already downloaded without its vision file.`
    : `${firstFile} is already downloaded as a model that can see images.`;
  return `${what} Delete it in Local Models and download it again. `
    + `If its row offers "Add vision", that adds the vision file on its own and keeps the model you have.`;
}


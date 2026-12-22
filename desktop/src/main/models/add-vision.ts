// "Add vision": move an installed model into its own folder and fetch its vision
// projector beside it (llama-server pairs them only that way, and names the model
// by the folder — docs/engine-dependencies.md).
//
// ORDER IS THE POINT: `X.gguf` and `X/` are ONE model id to the router, which
// serves whichever directory order gives it. A half-filled folder can shadow the
// working flat file, so both must never be loadable at once (see moveIntoOwnFolder).
import * as fs from 'fs';
import * as path from 'path';
import type { EngineModelState } from '../../shared/engine-types';
import type { QuantOption } from '../../shared/model-manager-types';
import { scanLocalDownloads, isComplete } from '../engine/cache-scan';
import { readManifest, manifestPathFor } from './download-manifest';

/** What this needs from the engine; an interface so the ordering is testable. */
export interface AddVisionEngine {
  /** With no llama-server running, the unload and poll are skipped. */
  running(): boolean;
  /** This model's requests in flight. Not the session ref-count, which an open
   *  chat tab never releases. */
  inFlightFor(modelId: string): number;
  /** Best-effort. */
  unload(modelId: string): Promise<void>;
  /** The router's word on residency. `null` = unknown, never "unloaded". */
  modelState(modelId: string): Promise<EngineModelState | null>;
  /** `GET /models?reload=1`. */
  refreshModels(): Promise<void>;
}

/** Injectable so tests need not wait out the real bounds. */
export interface AddVisionTiming {
  /** In-flight wait: poll interval, then how long before going ahead anyway. */
  idlePollMs?: number;
  idleMaxWaitMs?: number;
  /** "Is it unloaded yet?" poll interval and hard bound. */
  unloadPollMs?: number;
  unloadTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const IDLE_POLL_MS = 1_000;
const IDLE_MAX_WAIT_MS = 10 * 60_000;
const UNLOAD_POLL_MS = 250;
// `POST /models/unload` answers BEFORE the model child exits, and renaming an open
// file fails on Windows, so the poll is what makes the move safe.
const UNLOAD_TIMEOUT_MS = 15_000;

/** Only when the router answered and kept saying the model was resident. */
export const STILL_BUSY_MESSAGE = 'The model is still busy — try again in a moment.';

/** The router never gave a usable answer, so no cause is claimed. */
export function routerSilentMessage(modelId: string): string {
  return `The engine did not answer when asked whether ${modelId} is still loaded, so its file was left alone.`;
}

export function healFailedMessage(modelId: string, osError: string, cacheDir: string, folder: string): string {
  return `Could not put ${modelId} back together after an interrupted move: ${osError}. `
    + `Its files are split between ${cacheDir} and ${folder}.`;
}

export function moveFailedMessage(modelId: string, osError: string): string {
  return `Could not move ${modelId} into its own folder: ${osError}. Nothing was changed.`;
}

/** Not everything was put back, so this says where the files are. */
export function rollbackFailedMessage(
  modelId: string, osError: string, rollbackError: string, folder: string, cacheDir: string
): string {
  return `Could not move ${modelId} into its own folder: ${osError}. Putting its files back failed too: `
    + `${rollbackError}. Some of them are now in ${folder} — move them back into ${cacheDir} `
    + 'to use the model again.';
}

/** Move the model into its own folder (if still flat) and fetch the projector.
 *  Returns the download id. `startDownload` is ModelManager.download, so disk
 *  guard and progress events apply. */
export async function addVisionToModel(
  cacheDir: string,
  modelId: string,
  engine: AddVisionEngine,
  startDownload: (repo: string, quant: QuantOption) => Promise<{ downloadId: string }>,
  timing: AddVisionTiming = {},
): Promise<{ downloadId: string }> {
  const sleep = timing.sleep ?? ((ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); }));
  const now = timing.now ?? Date.now;

  // Heal a crashed earlier attempt first, or the record looks missing.
  healInterruptedMove(cacheDir, modelId);

  const row = scanLocalDownloads(cacheDir).find((d) => d.modelId === modelId);
  if (!row) {
    throw new Error(`${modelId} is not in your models folder, so there is nothing to add a vision file to.`);
  }
  if (!isComplete(row)) {
    throw new Error(`${modelId} has not finished downloading, so its vision file cannot be added yet.`);
  }
  if (row.hasProjector) {
    throw new Error(`${modelId} already has its vision file.`);
  }
  const currentDir = row.subdir === null ? cacheDir : path.join(cacheDir, row.subdir);
  const manifest = row.hasManifest ? readManifest(currentDir, row.firstFileName) : null;
  // `repo: null` = the model was never identified, so there is nothing to fetch.
  if (!manifest || manifest.repo === null) {
    throw new Error(
      `There is no record of where ${modelId} came from, so its vision file cannot be downloaded. `
      + 'Delete it in Local Models and download it again.'
    );
  }
  const visionFile = manifest.visionFile;
  if (!visionFile) {
    throw new Error(`${modelId}'s download record does not name a vision file, so there is nothing to add.`);
  }
  // The folder the engine reads is named by model id, and downloadDirFor names it
  // from the manifest's first file; if they differ the projector is never loaded.
  const manifestId = path.basename(manifest.files[0] ?? '').replace(/\.gguf$/i, '');
  if (manifestId !== modelId) {
    throw new Error(
      `${modelId}'s download record describes a different file (${manifestId || 'none'}), `
      + 'so its vision file cannot be placed where the engine would read it. '
      + 'Delete it in Local Models and download it again.'
    );
  }

  // 1. Wait until idle, bounded. Going ahead is safe: the unload poll below is what
  // protects the file.
  const idleDeadline = now() + (timing.idleMaxWaitMs ?? IDLE_MAX_WAIT_MS);
  while (engine.inFlightFor(modelId) > 0 && now() < idleDeadline) {
    await sleep(timing.idlePollMs ?? IDLE_POLL_MS);
  }

  // 2-3. Unload and wait for the child to be gone. Not when stopped: modelState
  // would answer null and the move would be refused.
  if (engine.running()) {
    await engine.unload(modelId);
    const unloadDeadline = now() + (timing.unloadTimeoutMs ?? UNLOAD_TIMEOUT_MS);
    for (;;) {
      const state = await engine.modelState(modelId);
      // Only 'unloaded' ends the wait: a 'sleeping' child still holds its file.
      if (state === 'unloaded') break;
      if (now() >= unloadDeadline) {
        // Unanswered and still-resident are different facts; don't claim a cause.
        throw new Error(state === null ? routerSilentMessage(modelId) : STILL_BUSY_MESSAGE);
      }
      await sleep(timing.unloadPollMs ?? UNLOAD_POLL_MS);
    }
  }

  // 4-5. Skipped when already in a folder (projector leg failed earlier): only
  // the download is needed.
  const movedIntoFolder = row.subdir === null;
  if (movedIntoFolder) {
    moveIntoOwnFolder(cacheDir, modelId, row.firstFileName, row.partsDeclared);
    // Tell the router now, or a send meanwhile fails "model not found". The reload
    // that pairs the projector is on download 'done' in ipc-handlers.ts.
    await engine.refreshModels();
  }

  // 6. Rebuilt from the manifest as resume() does; published weights are skipped.
  return startDownload(manifest.repo, {
    quant: manifest.quant,
    description: '',
    files: manifest.files,
    totalSizeBytes: manifest.totalSizeBytes,
    sha256ByFile: manifest.sha256ByFile,
    visionFile,
    visionBytes: visionFile.size,
  });
}

/** Injectable because ESM `fs` exports cannot be spied on, and rollback must be
 *  testable. */
export interface MoveOps {
  mkdir(dir: string): void;
  rename(from: string, to: string): void;
  /** Non-recursive on purpose: refuses a non-empty folder. */
  rmdir(dir: string): void;
}

export const REAL_MOVE_OPS: MoveOps = {
  mkdir: (dir) => { fs.mkdirSync(dir); },
  rename: (from, to) => { fs.renameSync(from, to); },
  rmdir: (dir) => { fs.rmdirSync(dir); },
};

function setFileNames(firstFileName: string, partsDeclared: number): string[] {
  if (partsDeclared <= 1) return [firstFileName];
  const total = String(partsDeclared).padStart(5, '0');
  const stem = firstFileName.replace(/-\d{5}-of-\d{5}\.gguf$/i, '');
  return Array.from({ length: partsDeclared }, (_, i) =>
    `${stem}-${String(i + 1).padStart(5, '0')}-of-${total}.gguf`);
}

/** One order for move, rollback and heal (reversed): companions, model file, then
 *  follower parts, filtered to what is in `dir`. */
function plannedMoveOrder(dir: string, firstFileName: string, partsDeclared: number): string[] {
  const parts = setFileNames(firstFileName, partsDeclared);
  const exists = (name: string) => fs.existsSync(path.join(dir, name));
  const companions = [
    path.basename(manifestPathFor(dir, firstFileName)),
    ...parts.map((name) => `${name}.partial`),
  ].filter(exists);
  return [...companions, ...parts.filter(exists)];
}

/** Undo a move a crash stopped half way: flat and whole again. Without this a
 *  retry can't find the record, or a split model vanishes from the picker.
 *  Returns true if it moved something; acts only when there is no projector, part
 *  of the set is flat, and both sides add up to exactly one complete set. */
export function healInterruptedMove(cacheDir: string, modelId: string, ops: MoveOps = REAL_MOVE_OPS): boolean {
  const rows = scanLocalDownloads(cacheDir).filter((d) => d.modelId === modelId);
  const flat = rows.find((d) => d.subdir === null);
  const inFolder = rows.find((d) => d.subdir === modelId);
  if (!flat || !inFolder) return false;
  if (inFolder.hasProjector) return false;
  if (flat.partsPresent < 1) return false;
  // Exactly one set: never merge two different downloads of one filename.
  if (flat.partsPresent + inFolder.partsPresent !== flat.partsDeclared) return false;

  const folder = path.join(cacheDir, modelId);
  // Reversed, like rollback: the one rename of the model file flips which side loads.
  const order = plannedMoveOrder(folder, flat.firstFileName, flat.partsDeclared).reverse();
  for (const name of order) {
    try {
      ops.rename(path.join(folder, name), path.join(cacheDir, name));
    } catch (e: any) {
      // Safe to stop: every step keeps the invariant.
      throw new Error(healFailedMessage(modelId, osErrorText(e), cacheDir, folder));
    }
  }
  try { ops.rmdir(folder); } catch { /* something else is in there — leave it alone */ }
  return true;
}

export function interruptedMoveIds(cacheDir: string): string[] {
  const byId = new Map<string, { flat: boolean; folder: boolean }>();
  for (const d of scanLocalDownloads(cacheDir)) {
    const seen = byId.get(d.modelId) ?? { flat: false, folder: false };
    if (d.subdir === null) seen.flat = true; else seen.folder = true;
    byId.set(d.modelId, seen);
  }
  return [...byId.entries()].filter(([, v]) => v.flat && v.folder).map(([id]) => id);
}

/** Move a flat model into `<cacheDir>/<modelId>/`, or put back what moved.
 *  The order leaves no instant where both sides are loadable:
 *    1. mkdir, not recursive (an existing folder must be reported);
 *    2. manifest and `.partial` (not `*.gguf`, so still not a model);
 *    3. the model file, one atomic rename that flips which layout holds it;
 *    4. follower parts (never addressed as models on their own).
 *  Rollback replays it in reverse. Nothing may have the files open. */
export function moveIntoOwnFolder(
  cacheDir: string, modelId: string, firstFileName: string, partsDeclared: number,
  ops: MoveOps = REAL_MOVE_OPS
): void {
  const folder = path.join(cacheDir, modelId);
  const order = plannedMoveOrder(cacheDir, firstFileName, partsDeclared);

  try {
    ops.mkdir(folder);
  } catch (e: any) {
    throw new Error(moveFailedMessage(modelId, osErrorText(e)));
  }
  const moved: string[] = [];
  try {
    for (const name of order) {
      ops.rename(path.join(cacheDir, name), path.join(folder, name));
      moved.push(name);
    }
  } catch (e: any) {
    const failure = osErrorText(e);
    try {
      for (const name of [...moved].reverse()) {
        ops.rename(path.join(folder, name), path.join(cacheDir, name));
      }
      ops.rmdir(folder);
    } catch (undoErr: any) {
      throw new Error(rollbackFailedMessage(modelId, failure, osErrorText(undoErr), folder, cacheDir));
    }
    throw new Error(moveFailedMessage(modelId, failure));
  }
}

/** The OS's own words; the trailing stop is dropped for the message template. */
function osErrorText(e: any): string {
  const raw = (e?.message ?? String(e)).trim();
  return raw.replace(/\.$/, '') || 'the operating system gave no reason';
}

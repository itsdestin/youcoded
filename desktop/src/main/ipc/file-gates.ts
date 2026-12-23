// file-gates.ts — the folder gates a PHONE's file reads pass before anything is looked up.
//
// Each file channel declares its gate as `remoteGuard`. A phone-named root must be one the computer itself
// shows (saved folders, indexed projects). A live session's folder counts ONLY for that session's recorded files
// (`records: true`), or a phone could reach any file by starting a session there.
import fs from 'fs';
import path from 'path';
import { isKnownRoot, isKnownProjectRef } from '../artifacts/read-service';
import * as os from 'os';
import { ownRecordingKey, recordingsRootReal } from '../media/recording-store';
import { everyProjectInstructionsPath } from '../harness/injection/project-instructions';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { normalizeTypedPath } from '../phone-read-deny';
import type { MainChannelCtx } from './channel-def';

type Refusal = { ok: false; error: string };

/** The folders of this phone's door's open sessions; none when called off the phone door. */
const sessionRoots = (ctx: MainChannelCtx): string[] => ctx.remote?.sessionRoots() ?? [];

export async function refuseUnknownRoot(root: unknown, ctx: MainChannelCtx, opts: { records?: boolean } = {}): Promise<Refusal | null> {
  if (typeof root !== 'string' || root.length === 0) return { ok: false, error: 'bad-request' };
  const known = opts.records ? await isKnownRoot(root, sessionRoots(ctx)) : await isKnownRoot(root);
  return known ? null : { ok: false, error: 'not-allowed' };
}

export async function refuseUnknownProject(projectId: unknown, ctx: MainChannelCtx, opts: { records?: boolean } = {}): Promise<Refusal | null> {
  if (typeof projectId !== 'string' || projectId.length === 0) return { ok: false, error: 'bad-request' };
  return (await isKnownProjectRef(projectId, opts.records ? sessionRoots(ctx) : [])) ? null : { ok: false, error: 'not-allowed' };
}

/** A paired phone or browser looking at a computer; false for the Android app's own page, which owns its backend. */
export const isVisitor = (ctx: MainChannelCtx): boolean => ctx.door === 'remote' && !ctx.desktop;

/**
 * A visiting screen writes files in a project, but not these: a page's `.share` record holds the yes to a stranger's
 * notes, and creating the every-project instructions is done on the computer (editing them is not). Judged on the
 * real folder as well as the typed one, so a link or different capitals do not get round it.
 */
export async function refuseProtectedWrite(ctx: MainChannelCtx, ...targets: Array<string | undefined | null>): Promise<boolean> {
  if (!isVisitor(ctx)) return false;
  const everyProject = everyProjectInstructionsPath();
  const home = await fs.promises.stat(path.dirname(everyProject)).catch(() => null); // benign: no folder yet, the typed name is still judged
  for (const target of targets) {
    if (typeof target !== 'string' || !target) continue;
    const folder = path.dirname(path.resolve(target));
    const real = await fs.promises.realpath(folder).catch(() => folder); // benign: a missing folder is judged by its typed name
    if ([folder, real].some((f) => f.split(/[\\/]/).some((seg) => seg.toLowerCase() === '.share'))) return true;
    // normalizeTypedPath: Windows opens `CLAUDE.md.` and `CLAUDE.md::$DATA` as CLAUDE.md.
    if (path.basename(normalizeTypedPath(canonicalize(path.resolve(target), null))).toLowerCase() !== 'claude.md') continue;
    const at = await fs.promises.stat(real).catch(() => null); // benign: as above
    const sameFolder = folder === path.dirname(everyProject) || (!!home && !!at && at.dev === home.dev && at.ino === home.ino);
    if (sameFolder && !await fs.promises.stat(everyProject).then(() => true, () => false)) return true; // benign: missing is what is being asked
  }
  return false;
}

/** A phone may read a recording only if its chat has an open session it can see (the folder is outside every
 *  project). `sessionsOf` maps a chat key to session ids; a key may itself be one. Other files: null. */
export async function refuseUnseenRecording(absolutePath: unknown, ctx: MainChannelCtx, sessionsOf: (chatKey: string) => string[]): Promise<Refusal | null> {
  if (typeof absolutePath !== 'string' || !ctx.remote) return null;
  const rootReal = await recordingsRootReal(os.homedir());
  const real = await fs.promises.realpath(absolutePath).catch(() => null); // benign: a missing path just means no recording is in the way; the caller refuses it next
  const key = rootReal && real ? ownRecordingKey(real, rootReal) : null;
  if (!key) return null;
  const seen = [key, ...sessionsOf(key)].some((sid) => !!ctx.remote!.sessionCwd(sid));
  return seen ? null : { ok: false, error: 'not-allowed' };
}

// file-gates.ts — the folder gates a PHONE's file reads pass before anything is looked up.
//
// Each file channel declares its gate as `remoteGuard`. A phone-named root must be one the computer itself
// shows (saved folders, indexed projects). A live session's folder counts ONLY for that session's recorded files
// (`records: true`), or a phone could reach any file by starting a session there.
import fs from 'fs';
import { isKnownRoot, isKnownProjectRef } from '../artifacts/read-service';
import * as os from 'os';
import { ownRecordingKey, recordingsRootReal } from '../media/recording-store';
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

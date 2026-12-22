// media.ts — the media channels: answer the money card, and look up / read a made file by media id.
//
// Phone policy: answer, info, read and clear-unconfirmed are open to a phone (reads capped at 10 MB); open-file,
// reveal-file and save-as act on the COMPUTER's files and stay desktopOnly. Pinned in phone-open-channels.json.
import * as os from 'os';
import { IPC } from '../../shared/backend-contract';
import { getMediaSupport } from '../media/service';
import { saveRecording, deleteRecording } from '../media/recording-store';
import { defineChannel, type MainChannelDef } from './channel-def';

const support = () => { const s = getMediaSupport(); if (!s) throw new Error('media is not ready'); return s; };

/** The chat a recording belongs to. The session must exist (a check the page cannot fake). The ledger's chat key
 *  outlives restart and /clear and is what a chat delete removes; session id until Claude Code reports one. */
function recordingChatKey(sessionId: unknown, ctx: { desktop?: any; remote?: any }): string | undefined {
  if (typeof sessionId !== 'string') return undefined;
  const exists = !!(ctx.desktop?.sessionManager.getSession(sessionId)?.cwd ?? ctx.remote?.sessionCwd(sessionId));
  if (!exists) return undefined;
  return getMediaSupport()?.chatKeys.keyOf(sessionId) ?? sessionId;
}
/** Every folder this chat's recordings can be in: its chat key, and its session id (a Claude Code chat recorded before its conversation id was known). */
function recordingChatKeys(sessionId: unknown, ctx: { desktop?: any; remote?: any }): string[] {
  const k = recordingChatKey(sessionId, ctx);
  return k === undefined ? [] : [...new Set([k, sessionId as string])];
}

export const mediaChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.MEDIA_ANSWER, kind: 'handle', handler: (p) => support().answer(p) }),
  defineChannel({ name: IPC.MEDIA_INFO, kind: 'handle', handler: (p) => support().info(p?.sessionId, p?.mediaId) }),
  defineChannel({ name: IPC.MEDIA_READ, kind: 'handle', handler: (p, ctx) => support().read(p?.sessionId, p?.mediaId, { remote: ctx.door === 'remote' }) }),
  // Ids only, never a path: main resolves the path from its own ledger. save-as gets the calling window for its dialog.
  defineChannel({ name: IPC.MEDIA_OPEN_FILE, kind: 'handle', desktopOnly: true, handler: (p) => support().openFile(p?.sessionId, p?.mediaId) }),
  defineChannel({ name: IPC.MEDIA_REVEAL_FILE, kind: 'handle', desktopOnly: true, handler: (p) => support().revealFile(p?.sessionId, p?.mediaId) }),
  defineChannel({ name: IPC.MEDIA_SAVE_AS, kind: 'handle', desktopOnly: true, handler: (p, ctx) => support().saveAs(p?.sessionId, p?.mediaId, ctx.sender) }),
  // Stop on a video being made: ids only; main resolves the chat from the session id, so a screen can only stop its own chat's video.
  defineChannel({ name: IPC.MEDIA_STOP_VIDEO, kind: 'handle', handler: (p) => support().stopVideo(p?.sessionId, p?.mediaId) }),
  defineChannel({ name: IPC.MEDIA_CLEAR_UNCONFIRMED, kind: 'handle', handler: (p) => support().clearUnconfirmed(p?.sessionId, p?.chargeId) }),
  // Recordings: a paired phone or remote browser is refused (`remoteAllowed: false`); deliberately not in
  // phone-open-channels.json. The folder comes from the session id, never from the page.
  defineChannel({
    name: IPC.RECORDING_SAVE, kind: 'handle', remoteAllowed: false,
    handler: (p, ctx) => saveRecording({ chatKey: recordingChatKey(p?.sessionId, ctx), homeDir: os.homedir(), wav: p?.wav }),
  }),
  // Removes a recording taken out of the message box before sending; main only deletes a recorder-named file in this chat's folder.
  defineChannel({
    name: IPC.RECORDING_DELETE, kind: 'handle', remoteAllowed: false,
    handler: (p, ctx) => deleteRecording({ chatKeys: recordingChatKeys(p?.sessionId, ctx), homeDir: os.homedir(), filePath: p?.path }),
  }),
  // Read aloud's voice setting: a paired phone cannot change the computer's settings.
  defineChannel({ name: IPC.MEDIA_PREFS_GET, kind: 'handle', remoteAllowed: false, handler: async () => ({ readAloud: (await support().prefs.get()).readAloud }) }),
  defineChannel({ name: IPC.MEDIA_PREFS_SET, kind: 'handle', remoteAllowed: false, handler: async (p) => ({ readAloud: (await support().prefs.update({ readAloud: p?.readAloud ?? {} })).readAloud }) }),
];

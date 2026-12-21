// media.ts — the media channels (card 267, design §11): answer the money card, and look up / read a made file by media id.
//
// Phone policy (Destin, media-creation deck; design §11 "allow" column): answer, info, read and clear-unconfirmed are open to a paired phone and a
// remote browser (a phone's read keeps the 10 MB ceiling: `remote: ctx.door === 'remote'`). open-file, reveal-file and save-as act on the COMPUTER's
// files, so they stay desktopOnly; the chat hides those items on a phone, so there is no dead button. Pinned in tests/fixtures/phone-open-channels.json.
import * as os from 'os';
import { IPC } from '../../shared/backend-contract';
import { getMediaSupport } from '../media/service';
import { saveRecording, deleteRecording } from '../media/recording-store';
import { defineChannel, type MainChannelDef } from './channel-def';

const support = () => { const s = getMediaSupport(); if (!s) throw new Error('media is not ready'); return s; };

/** The chat a recording belongs to. WHY the session must exist (its folder lookup is the check the page cannot fake) and why the ledger's chat key: it is the id that
 *  outlives a restart and a /clear (a native chat's own id; a Claude Code chat's first conversation id), which is what a chat delete removes. A Claude Code chat that has
 *  not reported its conversation yet uses its session id for now. */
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
  // WHY (card 267 G3) ids only, never a path: main resolves the path from its own ledger. save-as gets the calling window so the dialog sits on it.
  defineChannel({ name: IPC.MEDIA_OPEN_FILE, kind: 'handle', desktopOnly: true, handler: (p) => support().openFile(p?.sessionId, p?.mediaId) }),
  defineChannel({ name: IPC.MEDIA_REVEAL_FILE, kind: 'handle', desktopOnly: true, handler: (p) => support().revealFile(p?.sessionId, p?.mediaId) }),
  defineChannel({ name: IPC.MEDIA_SAVE_AS, kind: 'handle', desktopOnly: true, handler: (p, ctx) => support().saveAs(p?.sessionId, p?.mediaId, ctx.sender) }),
  // Stop on a video being made: ids only; main resolves the chat from the session id, so a screen can only stop its own chat's video.
  defineChannel({ name: IPC.MEDIA_STOP_VIDEO, kind: 'handle', handler: (p) => support().stopVideo(p?.sessionId, p?.mediaId) }),
  defineChannel({ name: IPC.MEDIA_CLEAR_UNCONFIRMED, kind: 'handle', handler: (p) => support().clearUnconfirmed(p?.sessionId, p?.chargeId) }),
  // Recordings (card 267 task 10, design §11): the computer's windows and the Android app's own page save one; a paired phone or a remote browser is refused
  // (`remoteAllowed: false`: it has no microphone on this computer's behalf) and its mic menu has no Attach a recording. The folder is found from the session id,
  // never sent by the page. Not in tests/fixtures/phone-open-channels.json on purpose.
  defineChannel({
    name: IPC.RECORDING_SAVE, kind: 'handle', remoteAllowed: false,
    handler: (p, ctx) => saveRecording({ chatKey: recordingChatKey(p?.sessionId, ctx), homeDir: os.homedir(), wav: p?.wav, wavBase64: p?.wavBase64 }),
  }),
  // A recording taken out of the message box before sending is removed again (review 2026-12-13). Same policy as save; main only deletes a file the recorder named in this chat's folder.
  defineChannel({
    name: IPC.RECORDING_DELETE, kind: 'handle', remoteAllowed: false,
    handler: (p, ctx) => deleteRecording({ chatKeys: recordingChatKeys(p?.sessionId, ctx), homeDir: os.homedir(), filePath: p?.path }),
  }),
  // Read aloud's voice setting (design §11): computer and the Android app only. A paired phone is refused: it cannot change the computer's settings.
  defineChannel({ name: IPC.MEDIA_PREFS_GET, kind: 'handle', remoteAllowed: false, handler: async () => ({ readAloud: (await support().prefs.get()).readAloud }) }),
  defineChannel({ name: IPC.MEDIA_PREFS_SET, kind: 'handle', remoteAllowed: false, handler: async (p) => ({ readAloud: (await support().prefs.update({ readAloud: p?.readAloud ?? {} })).readAloud }) }),
];

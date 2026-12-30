// mesh.ts — the Devices screens' channels (design 2.4): the list of devices, adding one, joining, removing, the 30-day offer.
//
// WHY every entry is a thin call to MeshDevicesUi and nothing else: the engine lives in main/mesh/ and is switched OFF for users. With the
// switch off `activeMeshUi()` is null, `mesh:state` answers `{ on: false }` (so the Settings row stays hidden) and every verb answers a named
// "off" failure having done nothing; no mesh code is loaded and nothing is created by these calls.
// WHY remoteAllowed:false: adding or removing a device is decided at the device itself, never from a browser that merely visits this computer
// (design 8: any device may add or remove; the confirm is the tap on THIS device's own screen). The Android app's own screen is the backend's owner, so it still gets the
// real answers. A visiting browser's refused `mesh:state` is read by the shim as "off".
import type { MeshWatchTerminalResult } from '../../shared/mesh-watch-types';
import { IPC } from '../../shared/backend-contract';
import { activeMeshUi, meshOffState, setMeshPushSink } from '../mesh/active';
import type { MeshDevicesUi } from '../mesh/devices-ui';
import type { MeshChatFact } from '../../shared/mesh-devices-types';
import type { MainChannelCtx } from './channel-def';
import fs from 'fs';
import path from 'path';
import { log } from '../logger';
import { defineChannel, type MainChannelDef } from './channel-def';
import { remoteChats } from '../mesh-remote-chats';
import { MAX_UPLOAD_BYTES } from '../upload-store';
import { originalFileName } from '../../shared/upload-name';
import type { MeshUploadResult, MeshWatchCallResult } from '../../shared/mesh-watch-types';

/** A model picked in the chooser. */
const picked = (b: { providerId?: unknown; modelId?: unknown } | undefined) => (typeof b?.providerId === 'string' && typeof b.modelId === 'string' ? { providerId: b.providerId, modelId: b.modelId } : undefined);
// WHY guarded by tests/mesh/ipc-fields.test.ts: these rebuild a request field by field, and a field not named here is silently lost.
/** Only strings of the right kind reach the engine layer. */
/** The screen's id of one press of a move button. */
const pressOf = (r: { press?: unknown } | undefined): { press?: string } => (typeof r?.press === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(r.press) ? { press: r.press } : {});
const moveReq = (r: { chatId?: unknown; version?: unknown; sessionId?: unknown; to?: unknown; model?: unknown; talk?: unknown; binding?: { providerId?: unknown; modelId?: unknown }; press?: unknown } | undefined) => ({ ...(r?.talk === true ? { talk: true } : {}), ...pressOf(r), model: typeof r?.model === 'string' ? r.model : undefined, binding: picked(r?.binding), sessionId: typeof r?.sessionId === 'string' ? r.sessionId : undefined, chatId: typeof r?.chatId === 'string' ? r.chatId : undefined, version: typeof r?.version === 'string' ? r.version : undefined, to: typeof r?.to === 'string' ? r.to : '' });
const OFF: { ok: false; failure: { reason: 'off' } } = { ok: false, failure: { reason: 'off' } };
/** Run `fn` on the service's screen layer, or answer `off` when the Mesh is not running. */
const live = <T, O>(fn: (ui: MeshDevicesUi) => T | Promise<T>, off: O): T | O | Promise<T> => { const ui = activeMeshUi(); return ui ? fn(ui) : off; };

// THE ONE THING a visiting browser may do with the Mesh (Destin: "i want full parity"): the bar over a chat that did not start here. It has its OWN calls; every general Mesh call stays closed to it.
// Each takes the chat and nothing else. The two buttons need that visitor to have its watched tab open and the failure still on record; "Send back" takes its computer from the record.
async function stuckForVisit(chatId: unknown, ctx: MainChannelCtx): Promise<MeshChatFact | null> {
  const ui = activeMeshUi();
  if (!ui || typeof chatId !== 'string' || ctx.audienceId === undefined || !remoteChats()?.visitHasOpen(chatId, ctx.audienceId)) return null;
  return (await ui.chatFacts(chatId))?.find((f) => f.chatId === chatId && f.startFailed) ?? null;
}
/** A press with nothing left to act on: the bar goes by itself, so the screen says nothing. */
const NOTHING_TO_DO: { ok: false; failure: { reason: 'cancelled' } } = { ok: false, failure: { reason: 'cancelled' } };

/** Restarts handed to a visitor to open, waiting to hear that it did: the app then checks the chat really started. */
const toConfirm = new Map<string, string>();

// WHY their own list: `meshChannels` stays entirely closed to a visit, and tests hold it to that.
export const meshVisitChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.MESH_VISIT_RECORD, kind: 'handle', handler: async (req, ctx) => { const f = await stuckForVisit(req?.chatId, ctx); return f ? { chatId: f.chatId, startFailed: f.startFailed } : null; } }),
  defineChannel({ name: IPC.MESH_VISIT_TRY_AGAIN, kind: 'handle', handler: async (req, ctx) => {
    const f = await stuckForVisit(req?.chatId, ctx);
    if (!f) return NOTHING_TO_DO;
    const r = await live((ui) => ui.continueHere({ chatId: f.chatId }), OFF);
    if (r.ok && 'resume' in r && r.resume) toConfirm.set(`${ctx.audienceId} ${f.chatId}`, r.sessionId);
    return r;
  } }),
  // WHY no watched tab is asked for here: opening the restarted chat has just replaced it. Once, and only after this visitor's own "Try again".
  defineChannel({ name: IPC.MESH_VISIT_STARTED, kind: 'handle', handler: async (req, ctx) => {
    const ui = activeMeshUi(); const chatId = typeof req?.chatId === 'string' ? req.chatId : '';
    if (!ui || !(await ui.chatFacts(chatId))?.some((f) => f.chatId === chatId)) return NOTHING_TO_DO;
    const key = `${ctx.audienceId} ${chatId}`; const started = toConfirm.get(key);
    if (started === undefined) return NOTHING_TO_DO;
    toConfirm.delete(key);
    return live((u) => u.continueHere({ chatId, startedSession: started }), OFF);
  } }),
  defineChannel({ name: IPC.MESH_VISIT_SEND_BACK, kind: 'handle', handler: async (req, ctx) => {
    const f = await stuckForVisit(req?.chatId, ctx); const from = f?.startFailed?.from;
    return f && from ? live((ui) => ui.moveChat({ chatId: f.chatId, to: from.id }), OFF) : NOTHING_TO_DO;
  } }),
];

export const meshChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.MESH_STATE, kind: 'handle', remoteAllowed: false, handler: (_p, ctx) => { setMeshPushSink(ctx.desktop?.sendToWindows); return live((ui) => ui.state(), meshOffState()); } }),
  defineChannel({ name: IPC.MESH_ADD_OPEN, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.addOpen(), OFF) }),
  defineChannel({ name: IPC.MESH_ADD_CLOSE, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.addClose(), OFF) }),
  defineChannel({ name: IPC.MESH_ADD_DECIDE, kind: 'handle', remoteAllowed: false, handler: ({ approve, id, number }) => live((ui) => ui.addDecide(approve === true, typeof id === 'string' && typeof number === 'string' ? { id, number } : undefined), OFF) }),
  defineChannel({ name: IPC.MESH_JOIN, kind: 'handle', remoteAllowed: false, handler: ({ code }) => live((ui) => ui.join(String(code ?? '')), OFF) }),
  defineChannel({ name: IPC.MESH_JOIN_DECIDE, kind: 'handle', remoteAllowed: false, handler: ({ approve, number }) => live((ui) => ui.joinDecide(approve === true, typeof number === 'string' ? number : undefined), OFF) }),
  defineChannel({ name: IPC.MESH_JOIN_CANCEL, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.joinCancel(), OFF) }),
  defineChannel({ name: IPC.MESH_REMOVE_PREVIEW, kind: 'handle', remoteAllowed: false, handler: ({ device }) => live((ui) => ui.removePreview(String(device ?? '')), OFF) }),
  defineChannel({ name: IPC.MESH_REMOVE, kind: 'handle', remoteAllowed: false, handler: ({ devices }) => live((ui) => ui.remove(Array.isArray(devices) ? devices.map(String) : []), { ...OFF, removed: [], pending: [], notRemoved: [] }) }),
  defineChannel({ name: IPC.MESH_STALE_ANSWER, kind: 'handle', remoteAllowed: false, handler: ({ device, remove }) => live((ui) => ui.staleAnswer(String(device ?? ''), remove === true), OFF) }),
  // "Laptop was added by Phone" / "removed by": ask what is new, and say what was shown. The push that tells a window to ask (IPC.MESH_NOTICES_CHANGED) has no entry here, like every main -> window event.
  defineChannel({ name: IPC.MESH_NOTICES, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.notices(), []) }),
  defineChannel({ name: IPC.MESH_UNSENT, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.unsent({ version: String(req?.version ?? ''), ...(typeof req?.drop === 'string' ? { drop: req.drop } : {}) }), []) }),
  defineChannel({ name: IPC.MESH_DELETE_SECOND_VERSION, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.deleteSecondVersion(String(req?.chatId ?? ''), String(req?.version ?? '')), OFF) }),
  defineChannel({ name: IPC.MESH_RESUME_SECOND_VERSION, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.resumeSecondVersion(String(req?.chatId ?? ''), String(req?.version ?? ''), { model: req?.model, binding: req?.binding }), OFF) }),
  defineChannel({ name: IPC.MESH_CONTINUE_HERE, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.continueHere({ chatId: typeof req?.chatId === 'string' ? req.chatId : undefined, version: typeof req?.version === 'string' ? req.version : undefined, ...(req?.talkOnly === true ? { talkOnly: true } : {}), ...(req?.restricted === true ? { restricted: true } : {}), ...(typeof req?.startedSession === 'string' ? { startedSession: req.startedSession } : {}), ...(picked(req?.binding) ? { binding: picked(req?.binding) } : {}), ...(typeof req?.model === 'string' ? { model: req.model } : {}), ...pressOf(req) }), OFF) }),
  // "Copy this chat's project to this device": window-only like the rest (a visiting browser or phone is refused). The progress / done / failed event (IPC.MESH_FETCH_PROJECT_EVENT) has no entry here, like every main -> window event.
  defineChannel({ name: IPC.MESH_FETCH_PROJECT_FACTS, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => { const c = typeof req?.chatId === 'string' ? req.chatId : ''; const v = typeof req?.version === 'string' ? req.version : undefined; if (typeof req?.to === 'string') return ui.fetchProjectFacts(c, v, req.to); return v === undefined ? ui.fetchProjectFacts(c) : ui.fetchProjectFacts(c, v); }, OFF) }),
  // Sync problems (owner deck project-copy-3 Q-1): window-only; the change push (IPC.MESH_SYNC_PROBLEMS_CHANGED) has no entry here, like every main -> window event.
  defineChannel({ name: IPC.MESH_SYNC_PROBLEMS, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.syncProblems(), { ok: true as const, projects: [], canResetup: false }) }),
  // Restore from GitHub (main + every mesh-backup branch) on a fresh device. Window-only.
  defineChannel({ name: IPC.MESH_RESTORE_FROM_GITHUB, kind: 'handle', remoteAllowed: false, handler: async () => (activeMeshUi() ? (await import('../mesh/switchover/restore-github')).restoreFromGithubNow() : OFF) }),
  // Restore from the chosen backup provider (Destin, DECISIONS 8: GitHub, Google Drive and iCloud are equals, one feature). GitHub goes to the same restore as above; Drive and iCloud have no restore yet, so they say so by name
  // (never "nothing to restore"). Window-only.
  defineChannel({ name: IPC.MESH_RESTORE_FROM_BACKUP, kind: 'handle', remoteAllowed: false, handler: async (req) => {
    if (req?.provider === 'github') return activeMeshUi() ? (await import('../mesh/switchover/restore-github')).restoreFromGithubNow() : OFF;
    return { ok: false as const, failure: { reason: 'not-available' as const } };
  } }),
  // "Back up now" (the Try again of a failed backup): window-only. It runs the real push-only backup through the old engine's own sync; nothing is re-implemented here.
  defineChannel({ name: IPC.MESH_BACKUP_NOW, kind: 'handle', remoteAllowed: false, handler: async () => (await import('../sync-spaces/service')).backupNow() }),
  defineChannel({ name: IPC.MESH_RESETUP_PROJECT, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.resetupProject(typeof req?.project === 'string' ? req.project : ''), { ok: false as const, failure: { reason: 'off' } }) }),
  defineChannel({ name: IPC.MESH_RENAME_FOR_WINDOWS, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.renameForWindows(req ?? {}), { ok: false as const, failure: { reason: 'off' as const } }) }),
  defineChannel({ name: IPC.MESH_LOCATE_PROJECT, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.locateProject(req ?? {}), { ok: false as const, reason: 'off' as const }) }),
  defineChannel({ name: IPC.MESH_OTHER_PROJECTS, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.otherProjects(), []) }),
  // WHY a list: a window opened (or reloaded) after a copy began, or an app restarted with a copy carrying on by itself, asks for the copies in flight once and then follows the events.
  defineChannel({ name: IPC.MESH_FETCH_PROJECT_ACTIVE, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.fetchProjectActive(), { jobs: [] }) }),
  defineChannel({ name: IPC.MESH_FETCH_PROJECT, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => { const id = typeof req?.chatId === 'string' ? req.chatId : ''; const how = req?.existing === 'combine' || req?.existing === 'apart' ? req.existing : undefined; if (typeof req?.to === 'string') return ui.fetchProjectOn(req.to, id, req.stop === true ? 'stop' : req.status === true ? 'status' : how ?? 'start'); if (req?.moving === true) return ui.fetchProject(id, how, true); return how ? ui.fetchProject(id, how) : ui.fetchProject(id); }, OFF) }),
  // WHY (live run 18: the renderer's console line never reached desktop.log): the one line that proves a chat switched to its project's files. Nothing is passed in, so no chat text or name can reach the log; with the Mesh off it does nothing.
  defineChannel({ name: IPC.MESH_NOTE_SWITCHED, kind: 'handle', remoteAllowed: false, handler: () => { if (!activeMeshUi()) return { ok: false }; log('INFO', 'Mesh', 'project-switched'); return { ok: true }; } }),
  defineChannel({ name: IPC.MESH_FETCH_PROJECT_CANCEL, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.cancelFetchProject(typeof req?.job === 'string' ? req.job : ''), { ok: false }) }),
  // "Run it there" (watching deck 2, T-3..T-5). remoteAllowed:false like the rest: the tap is on this device.
  defineChannel({ name: IPC.MESH_MOVE_FACTS, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.moveFacts(moveReq(req)), OFF) }),
  defineChannel({ name: IPC.MESH_MOVE_CHAT, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.moveChat(moveReq(req)), OFF) }),
  defineChannel({ name: IPC.MESH_CANCEL_MOVE, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.cancelMove({ ...moveReq(req), ...(req?.look === true ? { look: true } : {}) }), OFF) }),
  // A new chat that runs on another device. Window-only like the rest; what arrives is checked again here and by the other device (mesh/watch/policy.ts).
  defineChannel({ name: IPC.MESH_NEW_CHAT_OFFER, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.newChatOffer(String(req?.device ?? '')), { ok: false as const, reason: 'off' as const }) }),
  defineChannel({ name: IPC.MESH_NEW_CHAT_START, kind: 'handle', remoteAllowed: false, handler: (req, ctx) => live(async (ui) => {
    const r = await ui.startChatOn(String(req?.device ?? ''), String(req?.request ?? ''), req?.wish, ctx.sender?.id);
    log('INFO', 'Mesh', `start a chat on another device: ${r.ok ? 'ok' : `refused (${r.reason})`}`);
    return r;
  }, { ok: false as const, reason: 'off' as const }) }),
  // Large files not on this device (main/mesh/files/large-fetch.ts). Window-only like the rest.
  defineChannel({ name: IPC.MESH_WATCHED_FILES, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.watchedFiles(String(req?.chatId ?? ''), Array.isArray(req?.paths) ? req.paths.filter((p): p is string => typeof p === 'string').slice(0, 2000) : []), { ok: false as const }) }),
  defineChannel({ name: IPC.MESH_PROJECT_FILES, kind: 'handle', remoteAllowed: false, handler: ({ folder }) => live((ui) => ui.projectFiles(String(folder ?? '')), OFF) }),
  defineChannel({ name: IPC.MESH_PROJECT_FILE_GET, kind: 'handle', remoteAllowed: false, handler: ({ folder, path: file }) => live((ui) => ui.projectFile('get', String(folder ?? ''), String(file ?? '')), { ok: false }) }),
  defineChannel({ name: IPC.MESH_PROJECT_FILE_STOP, kind: 'handle', remoteAllowed: false, handler: ({ folder, path: file }) => live((ui) => ui.projectFile('stop', String(folder ?? ''), String(file ?? '')), { ok: false }) }),
  // "Restore deleted files": window-only like the rest. With the Mesh off: an empty list / a named "off".
  defineChannel({ name: IPC.MESH_TRASH_LIST, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.trashList(), { ok: true as const, projects: [] }) }),
  defineChannel({ name: IPC.MESH_TRASH_RESTORE, kind: 'handle', remoteAllowed: false, handler: ({ ids }) => live((ui) => ui.trashRestore(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : []), OFF) }),
  defineChannel({ name: IPC.MESH_TRASH_RESTORE_ALL, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.trashRestore(null), OFF) }),
  // Battery exemption (phone only; DECISIONS §2). Window-only like the rest. Status: `available` is false off a phone. Request opens Android's own question; the screen asks Status again when the person returns (no push).
  // The "asked once after pairing" memory is this device's own small file (mesh/battery.ts).
  defineChannel({ name: IPC.MESH_BATTERY_EXEMPTION_STATUS, kind: 'handle', remoteAllowed: false, handler: async () => { const h = await import('../headless/host-bridge'); return (await import('../mesh/battery')).batteryStatus({ has: h.hasHost, call: h.hostCall }); } }),
  defineChannel({ name: IPC.MESH_BATTERY_EXEMPTION_REQUEST, kind: 'handle', remoteAllowed: false, handler: async () => { const h = await import('../headless/host-bridge'); return (await import('../mesh/battery')).batteryRequest({ has: h.hasHost, call: h.hostCall }); } }),
  defineChannel({ name: IPC.MESH_BATTERY_ASK_SHOWN, kind: 'handle', remoteAllowed: false, handler: async () => ({ shown: await (await import('../mesh/battery')).readBatteryAskShown((await import('electron')).app.getPath('userData')) }) }),
  // The same-wifi setting (DECISIONS section 9: on by default; the build's test-mode fence still decides `available`). Window-only. With the Mesh off both answer off/off.
  defineChannel({ name: IPC.MESH_DIRECT_GET, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.directGet(), { enabled: false, available: false }) }),
  // Super-host (phase 2): rename this device, make it the set's super-host, stop being it. Window-only (the tap is on this device); with the Mesh off each answers a named "off".
  defineChannel({ name: IPC.MESH_RENAME_DEVICE, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.renameThisDevice(typeof req?.name === 'string' ? req.name : ''), OFF) }),
  defineChannel({ name: IPC.MESH_MAKE_SUPER_HOST, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.makeSuperHost(), OFF) }),
  defineChannel({ name: IPC.MESH_REMOVE_SUPER_HOST, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.stopSuperHost(), OFF) }),
  defineChannel({ name: IPC.MESH_DIRECT_SET, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.directSet(req?.enabled === true), { enabled: false, available: false }) }),
  defineChannel({ name: IPC.MESH_SET_CLOUD_CACHING, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.setCloudCaching(req?.on === true), OFF) }),
  defineChannel({ name: IPC.MESH_SET_KEEP_OLD_CHATS, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.setKeepOldChats(req?.on === true), OFF) }),
  // Windows and macOS only: nothing listens until the person has answered the network-access window once. Window-only; with the Mesh off the answer is `shown: false` and nothing is saved.
  defineChannel({ name: IPC.MESH_DIRECT_ASK_SHOWN, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.directAskShown(), { shown: false }) }),
  defineChannel({ name: IPC.MESH_DIRECT_ASK_SHOWN_SET, kind: 'handle', remoteAllowed: false, handler: (req) => live((ui) => ui.setDirectAskShown(req?.shown !== false), { shown: false }) }),
  defineChannel({ name: IPC.MESH_BATTERY_ASK_SHOWN_SET, kind: 'handle', remoteAllowed: false, handler: async ({ shown }) => { await (await import('../mesh/battery')).writeBatteryAskShown((await import('electron')).app.getPath('userData'), shown !== false); return { ok: true }; } }),
  defineChannel({ name: IPC.MESH_NOTICES_ACK, kind: 'handle', remoteAllowed: false, handler: ({ keys }) => live((ui) => ui.ackNotices(keys), OFF) }),
  // The Resume list's chats from every paired device (owner decks "Chats"). `remoteAllowed:false` like the rest: a visiting browser is refused, and the Android app's own page is the backend's owner.
  defineChannel({ name: IPC.MESH_CHATS, kind: 'handle', remoteAllowed: false, handler: async (req) => (await live((ui) => ui.chatFacts(typeof req?.chatId === 'string' ? req.chatId : undefined), null)) ?? [] }),
  defineChannel({ name: IPC.MESH_CANCEL_OPEN_CHAT, kind: 'handle', remoteAllowed: false, handler: ({ chatId }, ctx) => live((ui) => ui.cancelOpenChat(String(chatId ?? ''), ctx.sender?.id), { ok: false as const, reason: 'off' }) }),
  defineChannel({ name: IPC.MESH_OPEN_CHAT, kind: 'handle', remoteAllowed: false, handler: ({ chatId, look }, ctx) => live(async (ui) => {
    const r = await ui.openChat(String(chatId ?? ''), ctx.sender?.id, undefined, undefined, look === true);
    // WHY an INFO line (live bug: a window was left empty after a move and nothing said why): the named result, no chat words
    log('INFO', 'Mesh', `open chat on another device: ${r.ok ? 'ok' : `refused (${r.reason})`}`);
    return r;
  }, { ok: false as const, reason: 'off' }) }),
  // Destin, watching deck W-13, 2026-12-07: full parity. A file, picture or drop for a chat another device RUNS is uploaded to that device first (chunked, checked, capped at the phone's 25 MB), and the path ON THAT DEVICE comes back for the message to name.
  // remoteAllowed:false like the rest: it reads a file of THIS computer by path, so only this computer's own windows may ask.
  // Destin, watching deck W-13, 2026-12-07: full parity. A read of something only the device RUNNING a watched chat knows (the plan menu on its screen, the models it can use). Window-only, like the upload.
  defineChannel({ name: IPC.MESH_WATCH_CALL, kind: 'handle', remoteAllowed: false, handler: async ({ sessionId, name, payload }): Promise<MeshWatchCallResult> => {
    const watching = remoteChats();
    if (typeof sessionId !== 'string' || !watching?.owns(sessionId)) return { ok: false, reason: 'not-watching' };
    return watching.call(sessionId, String(name ?? ''), payload);
  } }),
  // the look-only terminal of a watched chat: asked by the view while it is visible
  defineChannel({ name: IPC.MESH_WATCH_TERMINAL, kind: 'handle', remoteAllowed: false, handler: async (req): Promise<MeshWatchTerminalResult> => {
    const watching = remoteChats();
    if (typeof req?.sessionId !== 'string' || !watching?.owns(req.sessionId)) return { ok: false, reason: 'none' };
    const cols = Number.isSafeInteger(req.cols) && (req.cols as number) > 0 ? req.cols : undefined;
    return watching.terminal(req.sessionId, req.on !== false, typeof req.since === 'number' ? req.since : null, cols);
  } }),
  defineChannel({ name: IPC.MESH_UPLOAD_ATTACHMENT, kind: 'handle', remoteAllowed: false, handler: async (req): Promise<MeshUploadResult> => uploadForWatchedChat(req) }),
];

const TOO_BIG: MeshUploadResult = { ok: false, reason: 'too-big', message: 'That file is over 25 MB, the most that can be sent to the other device. Attach a smaller one.' };
async function uploadForWatchedChat(req: { sessionId?: unknown; name?: unknown; localPath?: unknown; data?: unknown } | undefined): Promise<MeshUploadResult> {
  const watching = remoteChats();
  const sessionId = typeof req?.sessionId === 'string' ? req.sessionId : '';
  if (!sessionId || !watching?.owns(sessionId)) return { ok: false, reason: 'not-watching', message: 'This chat is not open from another device.' };
  let bytes: Buffer;
  let name = typeof req?.name === 'string' && req.name ? req.name : '';
  if (typeof req?.data === 'string') {
    // WHY the check on the text first: base64 is 4 characters per 3 bytes, so an oversized paste is refused before it is decoded into memory
    if (Math.floor((req.data.length * 3) / 4) > MAX_UPLOAD_BYTES) return TOO_BIG;
    bytes = Buffer.from(req.data, 'base64');
  } else if (typeof req?.localPath === 'string' && path.isAbsolute(req.localPath)) {
    try {
      const st = await fs.promises.stat(req.localPath);
      if (!st.isFile()) return { ok: false, reason: 'unreadable', message: 'That is not a file that can be sent.' };
      if (st.size > MAX_UPLOAD_BYTES) return TOO_BIG;
      bytes = await fs.promises.readFile(req.localPath);
    } catch {
      // (the file moved or cannot be opened: said as it is; the file itself is never named in a log)
      return { ok: false, reason: 'unreadable', message: 'That file could not be read. Check it is still there and try again.' };
    }
    name = name || originalFileName(req.localPath); // (a phone's upload loses the time prefix it was stored under)
  } else return { ok: false, reason: 'bad-request', message: 'Nothing to send.' };
  return watching.upload(sessionId, name || 'upload', bytes);
}

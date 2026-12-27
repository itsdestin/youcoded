// mesh-move-host.ts — what the app tells the Mesh about running, ending and starting its own sessions, for "run it there" (the app side of mesh/move-bridge.ts).
// Kept outside mesh/ for the same reason mesh-host-app.ts is: the Mesh must not import the session manager. Everything here is a thin translation to code the app already has.
import fs from 'node:fs';
import path from 'node:path';
import { pathKey } from './saved-folders';
import { peerFolderIsDir } from './peer-folder';
import { NEW_CHAT_MODES } from '../shared/mesh-chat-kind';
import type { MoveHostApp, NewChatStart, SignInRefusal } from './mesh/move-bridge';
import type { MeshNewChatOffer, MeshNewChatWish } from '../shared/mesh-devices-types';
import { NO_FOLDER_CWD } from '../shared/no-folder';
import { meshHost } from './mesh/watch/app-bridge';
import { tellUpdateNeeded } from './ipc/watched';
import { resolveChatModel, type HostModels } from './host-models';
import type { ModelBinding } from '../shared/provider-types';
import { kindOfChatId, providerOfKind, byKind, type MeshChatKind } from '../shared/mesh-chat-kind';

export interface MoveHostDeps {
  /** Is a live Claude Code session already resuming this conversation (started by this device's own window, perhaps not yet registered as the chat's session)? */
  settling?(sessionId: string): Promise<boolean | 'closed'> | null;
  unsent?: MoveHostApp['unsent'];
  dropUnsent?: MoveHostApp['dropUnsent'];
  watchedWaiting?: MoveHostApp['watchedWaiting'];
  takeInWaiting?: MoveHostApp['takeInWaiting'];
  startingFor?(conversationId: string): boolean;
  /** This computer's Skip permissions switch in Assistant settings. */
  skipAllowed?(): Promise<boolean>;
  /** This computer's own folders that need no saving: its home and No folder. */
  ownFolders?: string[];
  /** The computer's own record of a session: a reply being written or about to be (a send taken whose line is not recorded yet), and messages waiting to be sent. */
  busy(sessionId: string): { reply: boolean; waiting: boolean };
  busyWhy?(sessionId: string): string;
  /** Ids of every live session on this device (for "is any reply running", mesh/awake.ts). Optional: without it that answer is always no. */
  liveSessionIds?(): string[];
  /** Send an open session the steps of these helpers again (their files have just arrived). */
  showHelpers?(sessionId: string, runtime: MeshChatKind, keys: string[]): void;
  /** The app's own teardown (the one session:destroy runs). */
  /** `chat` (when the end is a move away) is told to the window so its old tab can offer to open the chat where it runs now. */
  destroySession(sessionId: string, chat?: string): Promise<boolean>;
  /** The messages still waiting in a session, with their words. */
  holdWaiting?(sessionId: string): Promise<void>;
  unsure?(sessionId: string): boolean;
  /** Stop sending a session's waiting messages for a move, and undo that (MoveTargetPort). */
  pauseWaiting?(sessionId: string): Promise<string[]>;
  resumeWaiting?(sessionId: string, ids: string[]): Promise<void>;
  /** The window that owns a session (null: none, a phone's, or unknown). */
  ownerOf(sessionId: string): number | null;
  /** The app's own session start with no window attached (what a phone's session:create runs): the session belongs to the primary window as a background tab, no focus taken. */
  /** The person's saved project folders (the New Chat form's list). */
  /** A running session's folder, model, effort and Fast mode, for a chat with no message yet. */
  sessionFacts?(sessionId: string): Promise<{ cwd: string | null; model: string | null; effort: string | null; fast: boolean | null }>;
  /** Keep a new chat's own effort and Fast mode under its id. */
  keepModes?(chatId: string, modes: { effort?: string; fast?: boolean }): Promise<void>;
  projects?(): Array<{ path: string; nickname: string }>;
  /** This device's last effort level and Fast mode. */
  deviceModes?(): Promise<{ effort: string; fast: boolean }>;
  /** A new chat: `own` carries what no caller of `session:create` may name (start mode, effort, Fast). Answers the app's session id. */
  createNewSession?(opts: { name: string; cwd: string; skipPermissions: boolean; provider: 'claude' | 'native' | 'antigravity'; model?: string; binding?: ModelBinding; preset?: string }, own: NewChatOwn): Promise<{ id: string }>;
  isLive?(sessionId: string): boolean;
  /** How long a new chat may take to report its conversation id (a test shortens it). */
  newChatWaitMs?: number;
  createSession(opts: { name: string; cwd: string; skipPermissions: boolean; provider: 'claude' | 'native' | 'antigravity'; resumeSessionId?: string; model?: string; binding?: ModelBinding; meshStart: true; talkOnly?: { transcriptCwd: string | null }; contextNote?: string }, own?: NewChatOwn): Promise<unknown>;
  /** The permission mode a live session is in right now (null: unknown). */
  modeOf?(sessionId: string): string | null;
  /** The provider id a live assistant session runs on (null: none or not an assistant chat). */
  providerOf(sessionId: string): string | null;
  /** THIS device's own list of models for that kind of chat: the same function the watching model picker's `models:available` answers from (host-models.ts). */
  modelsFor(runtime: MeshChatKind, /** the chat's folder, whose own Claude Code settings count */ cwd?: string | null): Promise<HostModels>;
  /** The scratch folder a talk-only chat runs in (created if needed): ONE shared folder for every talk-only chat, `<userData>/talk-only/shared`, inside the app's own data folder (the chat id is ignored). Never the person's home folder. */
  talkOnlyDir?(chat: string): Promise<string>;
  /** Resolves false when the session just started for this conversation exited before it was up (main/first-start.ts). */
  cameUp?(conversationId: string): Promise<boolean | 'closed'>;
  startWhy?(conversationId: string): string | undefined;
  /** The account's sign-in state ('signed-in' | 'signed-out' | 'not-installed' | 'unknown'). */
  claudeSignIn(): Promise<string>;
  /** Can Antigravity run here right now? Null = yes, or nothing says it cannot. */
  antigravityRefusal?(): Promise<Extract<SignInRefusal, `agy-${string}`> | null>;
}

export interface NewChatOwn { mode?: string; effort?: string; fast?: boolean; conversationId?: string }
const NEW_CHAT_WAIT_MS = 45_000;

/**
 * The sign-in state a takeover is judged on. WHY not the plain state (two-computer test: a device with no working sign-in took a chat over and stalled at Claude's theme chooser): the account check keeps a definite answer
 * for 60 s, so a sign-in that was removed or ended a moment ago still read "signed in"; and a login whose end time has passed reads "signed-in" with `expired`, which cannot run a chat either.
 * `unknown` (the check itself failed) stays unknown: nothing is claimed about a device the check could not read (claude-account-types.ts).
 */
export function signInForTakeover(s: { state: string; expired?: boolean }): string {
  return s.state === 'signed-in' && s.expired === true ? 'signed-out' : s.state;
}

export function makeMoveHost(d: MoveHostDeps): MoveHostApp {
  const sessionOf = (chat: string): string | null => meshHost()?.sessionIdForChat(chat) ?? null;
  const failures = new Map<string, string>();
  // WHY one function for both the start check and the takeover (two-computer run 3: three different routes took a chat over on a device with no Claude sign-in): the assistant's own providers carry their own sign-in, so only a Claude chat is asked.
  const signInRefusal = async (runtime: MeshChatKind): Promise<SignInRefusal | null> => {
    // (the assistant's providers are checked by the model match)
    if (byKind(runtime, { 'claude-code': false, native: true, antigravity: false })) return null;
    if (byKind(runtime, { 'claude-code': false, native: false, antigravity: true })) return (await d.antigravityRefusal?.()) ?? null;
    const state = await d.claudeSignIn();
    // WHY two answers: "not signed in" with a Sign in button is untrue when Claude Code is not there at all
    if (state === 'not-installed') return 'claude-missing';
    return state === 'signed-out' ? 'signed-out' : null;
  };
  const folders = async (): Promise<Array<{ path: string; name: string }>> => {
    const out: Array<{ path: string; name: string }> = [];
    for (const f of d.projects?.() ?? []) {
      try { if ((await fs.promises.stat(f.path)).isDirectory()) out.push({ path: f.path, name: f.nickname }); } catch { /* benign: a saved folder that is gone is not offered */ }
    }
    return out;
  };
  /** EVERY start another device causes goes through here: this computer's Skip permissions switch decides, and only a mode this computer knows is used. */
  const startForAnother = async <O extends { skipPermissions?: boolean }, W extends NewChatOwn | undefined>(create: (opts: O, own: W) => Promise<unknown>, kind: MeshChatKind, opts: O, own: W): Promise<unknown> => {
    const allowed = (await d.skipAllowed?.()) === true;
    const known = own?.mode && NEW_CHAT_MODES[kind].includes(own.mode) && (allowed || own.mode !== 'bypass') ? own.mode : undefined;
    return create({ ...opts, skipPermissions: allowed && opts.skipPermissions === true }, (own && { ...own, mode: known }) as W);
  };
  const saved = (folder: string): boolean => (d.projects?.() ?? []).some((f) => pathKey(f.path) === pathKey(folder));
  /** A chat with nothing said in it names its folder on the other device's word alone: only a folder saved here is used. */
  const unsavedFolder = (a: { fresh?: unknown; talkOnly?: boolean; cwd: string | null }): boolean => !!a.fresh && !a.talkOnly && !!a.cwd && !saved(a.cwd) && !(d.ownFolders ?? []).some((f) => pathKey(f) === pathKey(a.cwd!));
  const offerNewChat = async (): Promise<MeshNewChatOffer> => {
    const native = await d.modelsFor('native'); const agy = await d.modelsFor('antigravity');
    const kinds: MeshNewChatOffer['kinds'] = [];
    for (const kind of ['claude-code', 'native', 'antigravity'] as const) kinds.push({ kind, refusal: await signInRefusal(kind) });
    return {
      projects: await folders(), kinds,
      skipAllowed: (await d.skipAllowed?.()) === true,
      claudeModels: (await d.modelsFor('claude-code')).claudeAliases,
      nativeModels: {
        providers: [...new Set(native.native.map((x) => x.providerId))].map((id) => ({ id, label: native.providerLabels[id] ?? id, type: native.providerTypes?.[id] ?? '', ready: true as const })),
        catalog: native.native.map((x) => ({ id: x.modelId, providerId: x.providerId, label: x.label })),
      },
      agyModels: agy.native.map((x) => ({ id: x.modelId, label: x.label })),
      defaults: (await d.deviceModes?.()) ?? { effort: 'auto', fast: false },
    };
  };
  /** Start a new chat and answer its mesh id (known at once: the app chooses a new chat's id, so no start-up question holds it up). A start with no id in time is ended again. */
  const startNewChat = async (wish: MeshNewChatWish): Promise<NewChatStart> => {
    if (!d.createNewSession) return { ok: false, reason: 'not-available' };
    const cannot = (detail: string): NewChatStart => ({ ok: false, reason: 'cannot-start', detail: detail.slice(0, 500) });
    // WHY only a folder this device itself offers: a paired device never names a path of its own choosing
    const project = wish.project === null ? null : (await folders()).find((f) => f.path === wish.project);
    if (project === undefined) return { ok: false, reason: 'project-missing' };
    const models = await d.modelsFor(wish.kind);
    const picked = resolveChatModel(models, wish.kind, wish.model, wish.provider);
    const agyModel = byKind(wish.kind, { 'claude-code': false, native: false, antigravity: true }) ? wish.model : null;
    if (!picked.ok || (agyModel && !models.native.some((m) => m.modelId === agyModel))) return { ok: false, reason: 'model-missing' };
    const model = picked.alias ?? agyModel ?? undefined;
    let id: string;
    try {
      ({ id } = (await startForAnother(d.createNewSession, wish.kind, {
        name: project?.name ?? 'No folder', cwd: project?.path ?? NO_FOLDER_CWD, skipPermissions: wish.mode === 'bypass', provider: providerOfKind(wish.kind),
        ...(model ? { model } : {}), ...(picked.binding ? { binding: picked.binding } : {}), ...(wish.preset ? { preset: wish.preset } : {}),
      }, { ...(wish.mode ? { mode: wish.mode } : {}), ...(wish.effort ? { effort: wish.effort } : {}), ...(wish.fast !== null ? { fast: wish.fast } : {}) })) as { id: string });
    } catch (e) { return cannot(e instanceof Error ? e.message : String(e)); /* benign: the cause goes to the asking device */ }
    const until = Date.now() + (d.newChatWaitMs ?? NEW_CHAT_WAIT_MS);
    for (;;) {
      const chat = meshHost()?.chatIdForSession(id);
      if (chat) return { ok: true, chat };
      if (d.isLive && !d.isLive(id)) return cannot('The program exited while starting.');
      if (Date.now() >= until) break;
      await new Promise<void>((r) => setTimeout(r, 200));
    }
    await d.destroySession(id).catch(() => { /* benign: it may already be ending */ });
    return cannot('The program did not finish starting.');
  };
  return {
    newChatOffer: offerNewChat,
    freshFacts: async (chat) => {
      const s = sessionOf(chat); if (!s || !d.sessionFacts) return null;
      return { ...(await d.sessionFacts(s)), mode: d.modeOf?.(s) ?? null };
    },
    offersProject: saved,
    startNewChat,
    helpersLanded: (chat, keys) => { const id = sessionOf(chat); if (id) d.showHelpers?.(id, kindOfChatId(chat), keys); },
    hasSession: (chat) => sessionOf(chat) !== null,
    needsUpdate: (chat) => { const s = sessionOf(chat); if (s) tellUpdateNeeded(s, chat); },
    replyRunning: (chat) => { const s = sessionOf(chat); return s ? d.busy(s).reply : false; },
    // WHY every live session and not only mesh chats: a reply being written on this device is lost if it sleeps, whoever is watching (mesh/awake.ts)
    replyWhy: (chat) => { const s = sessionOf(chat); return s ? d.busyWhy?.(s) ?? '' : ''; },
    anyReplyRunning: () => (d.liveSessionIds?.() ?? []).some((id) => d.busy(id).reply),
    // (only one that may already have arrived holds a move: the others are paused and go with the chat)
    messageWaiting: (chat) => { const s = sessionOf(chat); return s ? d.unsure?.(s) ?? d.busy(s).waiting : false; },
    pauseWaiting: async (chat) => { const s = sessionOf(chat); return s ? (await d.pauseWaiting?.(s)) ?? [] : []; },
    resumeWaiting: async (chat, ids) => { const s = sessionOf(chat); if (s) await d.resumeWaiting?.(s, ids); },
    providerOf: (chat) => { const s = sessionOf(chat); return s ? d.providerOf(s) : null; },
    modeOf: (chat) => { const s = sessionOf(chat); return s ? d.modeOf?.(s) ?? null : null; },
    async endSession(chat) {
      const s = sessionOf(chat);
      if (!s) return { windowId: null };
      const windowId = d.ownerOf(s);
      // WHY first, and a failure stops the end: a message still waiting must be kept before the session it lives in goes
      await d.holdWaiting?.(s);
      await d.destroySession(s, chat);
      return { windowId, sessionId: s };
    },
    async canStart(a) {
      if (unsavedFolder(a)) return 'project-missing';
      // WHY the sign-in question comes FIRST (two-computer run 4: with the app's hook relay missing, a device with no sign-in was told "cannot start this kind of chat" and never the real reason): an unsigned device always gets the sign-in answer.
      { const signed = await signInRefusal(a.runtime); if (signed) return signed; }
      // (agy's tools cannot be switched off, so it has no way to talk without the files)
      if (a.talkOnly && byKind(a.runtime, { 'claude-code': false, native: false, antigravity: true })) return 'cannot-start';
      // WHY a talk-only start skips this: it is the one start that is MEANT to run without the project folder (in a scratch folder, no tools).
      // WHY a talk-only check includes the scratch folder: it must be creatable BEFORE the chat is taken over, or the start would fail afterwards.
      if (a.talkOnly) { try { if (!d.talkOnlyDir) return 'cannot-start'; await d.talkOnlyDir(a.chat); } catch { return 'cannot-start'; /* benign: no scratch folder = this device cannot start it; named, nothing changed */ } }
      if (!a.talkOnly && a.cwd && !(await peerFolderIsDir(a.cwd))) return 'project-missing';
      // WHY one model check for every kind of chat: the target's OWN list (host-models.ts) decides, so a move is refused `model-missing` exactly when the model picker of a watching device would not offer the chat's model.
      // An assistant ("native") chat is started on the SAME provider and model it ran on, when this device has that pair: the person asked for this by tapping Move and confirming, and the resume-time picker's rule
      // ("never auto-launch a binding", App.tsx) exists so a chat never starts on a stale or absent model, which this exact-match check against the target's list also prevents.
      // (an Antigravity chat keeps its model in its own saved file, and agy picks it up)
      if (!resolveChatModel(await d.modelsFor(a.runtime, a.cwd), a.runtime, a.model, a.provider).ok) return 'model-missing';
      return null;
    },
    signInRefusal,
    async offer() {
      const m = await d.modelsFor('native');
      return {
        providers: [...new Set(m.native.map((x) => x.providerId))].map((id) => ({ id, label: m.providerLabels[id] ?? id, type: m.providerTypes?.[id] ?? '', ready: true as const })),
        catalog: m.native.map((x) => ({ id: x.modelId, providerId: x.providerId, label: x.label })),
      };
    },
    async claudeModelHere(model, cwd) { return resolveChatModel(await d.modelsFor('claude-code', cwd), 'claude-code', model).ok; },
    async nativeBinding(model, provider) {
      const r = resolveChatModel(await d.modelsFor('native'), 'native', model, provider);
      return r.ok ? r.binding ?? null : null;
    },
    cameUp: async (conversationId) => (await d.cameUp?.(conversationId)) ?? true,
    startFailure: (chat) => failures.get(chat),
    settling: (sessionId) => d.settling?.(sessionId) ?? null,
    unsent: (runtime, ids) => d.unsent?.(runtime, ids) ?? Promise.resolve([]),
    dropUnsent: (runtime, ids, id) => d.dropUnsent?.(runtime, ids, id) ?? Promise.resolve(),
    watchedWaiting: (chat) => d.watchedWaiting?.(chat) ?? [],
    takeInWaiting: (runtime, id, rows) => d.takeInWaiting?.(runtime, id, rows) ?? Promise.resolve(),
    async startSession(a) {
      if (sessionOf(a.chat)) return true;
      failures.delete(a.chat);
      const failed = (why: string): false => { failures.set(a.chat, why.slice(0, 500)); return false; };
      // WHY (live bug: a second process on one conversation was possible): this device's own window may have started the chat a moment ago and not yet been registered as its session. Never start a second one beside it.
      // WHY waited out and not refused: a window's start of this conversation is the same start. One that is still not up after it is reported.
      if (byKind(a.runtime, { 'claude-code': true, native: false, antigravity: false }) && d.startingFor?.(a.sessionId)) {
        for (const until = Date.now() + (d.newChatWaitMs ?? NEW_CHAT_WAIT_MS); d.startingFor(a.sessionId) && !sessionOf(a.chat) && Date.now() < until;) await new Promise((r) => setTimeout(r, 200));
        return sessionOf(a.chat) ? true : failed('A window on this device was already starting this chat.');
      }
      // WHY the folder is checked again HERE (talk-only engine): a start with no project folder is either talk-only (asked for by name) or refused. It never falls back to the home folder, and a native chat never
      // starts a fresh empty copy of itself under the same id (session-manager.ts meshStart; ipc-handlers.ts).
      if (!a.talkOnly) {
        if (!a.cwd && !a.fresh) return failed('This chat has no project folder on this device.');
        if (a.cwd && (unsavedFolder(a) || !(await peerFolderIsDir(a.cwd)))) return failed(`Not a folder: ${a.cwd}`);
      }
      if (a.talkOnly && byKind(a.runtime, { 'claude-code': false, native: false, antigravity: true })) return failed('Antigravity cannot run without files.');
      const picked = resolveChatModel(await d.modelsFor(a.runtime, a.cwd), a.runtime, a.model, a.provider);
      if (!picked.ok) return failed(`This device no longer has the chat's model (${a.model ?? 'unknown'}).`); // the device lost the model between the check and the start: the chat stays this device's and starts when someone opens it
      const provider = providerOfKind(kindOfChatId(a.chat));
      try {
        // WHY the scratch folder is made inside the try: a failure to make it is a failed start, like any other, never a start in the wrong folder
        if (a.talkOnly && !d.talkOnlyDir) return failed('No folder to continue in without project files.'); // no scratch folder to run in: a talk-only start is refused, never run somewhere else
        const cwd = a.talkOnly ? await d.talkOnlyDir!(a.chat) : a.cwd ?? NO_FOLDER_CWD;
        // WHY a new start under the same id for a chat with no message yet: there is no file to resume
        const fresh = a.fresh && byKind(a.runtime, { 'claude-code': true, native: false, antigravity: true }) ? a.fresh : null;
        const own: NewChatOwn | undefined = fresh ? { ...(fresh.mode ? { mode: fresh.mode } : {}), ...(fresh.effort ? { effort: fresh.effort } : {}), ...(fresh.fast !== null ? { fast: fresh.fast } : {}), conversationId: a.sessionId } : undefined;
        await startForAnother(d.createSession, kindOfChatId(a.chat), { name: path.basename(a.cwd ?? cwd) /* WHY the project's name even when talk-only: no new words on the tab; a resumed chat takes its stored title anyway */, cwd, skipPermissions: fresh?.mode === 'bypass', provider, ...(fresh ? {} : { resumeSessionId: a.sessionId }), meshStart: true, ...(a.talkOnly ? { talkOnly: { transcriptCwd: a.cwd } } : {}), ...(a.note ? { contextNote: a.note } : {}), ...(picked.alias ? { model: picked.alias } : {}), ...(picked.binding ? { binding: picked.binding } : {}) }, own);
        // (not waited for when new: it may be asking "Trust this folder?", which the person answers from any device)
        if (own) {
          const s = sessionOf(a.chat); if (!s) return failed('The program started and then had no session.');
          if (own.effort !== undefined || own.fast !== undefined) await d.keepModes?.(s, own);
          return true;
        }
      } catch (e) { return failed(e instanceof Error ? e.message : String(e)); /* benign: the cause goes to the caller, who leaves the chat this device's */ }
      // WHY: see first-start.ts. A program that exits at once is answered "cannot start", so the chat goes back.
      // (only Claude Code comes up after its start returns)
      const up = byKind(a.runtime, { 'claude-code': false, native: true, antigravity: true }) ? true : await d.cameUp?.(a.sessionId);
      if (up === false) return failed(d.startWhy?.(a.sessionId) ?? 'The program exited while starting.');
      // WHY true with no session: it was closed on purpose while starting; "false" would reopen it on the device it left
      if (up === 'closed') return true;
      return sessionOf(a.chat) !== null || failed('The program started and then had no session.');
    },
  };
}

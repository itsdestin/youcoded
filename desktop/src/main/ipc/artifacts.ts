// The artifact viewer / Project Files channels (artifacts:*). Phone limits (folder gate, smaller
// size ceiling, watch cap, private files) are declared on each entry. A phone may open, record a tapped file,
// save, rename and un-list; the remaining writes are `remoteAllowed: false`.
//
// SECURITY: read roots and the write boundary are enforced inside read-service.ts and
// write-authorization.ts; do not add a second copy here.
import { activeMeshUi } from '../mesh/active';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { IPC } from '../../shared/backend-contract';
import { REMOTE_TEXT_PREVIEW_MAX_BYTES, REMOTE_BINARY_PREVIEW_MAX_BYTES } from '../../shared/remote-file-limits';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import {
  appendVersion, readSidecar, readSidecarShared, writeSidecar, renameArtifact, removeArtifactRecord,
} from '../artifacts/artifact-store';
import { listProjects, removeProject } from '../artifacts/central-index';
import { listProjectsIndex } from '../artifacts/projects-index';
import { isVisit } from '../mesh-lists';
import { invalidateDiscoveryCache } from '../artifacts/project-file-discovery';
import { ensureProject, ensureProjectCoalesced, applyGitTreatmentCoalesced } from '../artifacts/project-manager';
import { sweepStaleTmp } from '../artifacts/cas-write';
import { watchProject, unwatchProject, dropSubscriber, noteOwnWrite, invalidateSidecarIdCache } from '../artifacts/project-watcher';
import { authorizeArtifactWrite } from '../artifacts/write-authorization';
import { importFile } from '../artifacts/import-file';
import { noteProjectActive } from '../artifacts/sidecar-cleanup';
import {
  listSessionFiles, listProjectFiles, listAllFiles, listFolder, readArtifactText, readArtifactBytes,
  searchArtifactContent, checkArtifactExistence, resolveArtifactPath, judgeRecordLocation, isKnownRoot,
  isWithinRoot,
} from '../artifacts/read-service';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';
import { remoteChats } from '../mesh-remote-chats';
import { sessionOpsWhenReady } from './session';
import { MESH_CHAT_KINDS } from '../../shared/mesh-chat-kind';
import { isVisitor, refuseUnknownRoot, refuseUnknownProject, refuseUnseenRecording } from './file-gates';
import { originalFileName } from '../../shared/upload-name';
import { isPhoneDeniedFile, KEPT_ON_COMPUTER } from '../phone-read-deny';
import { getMediaSupport } from '../media/service';

// The central index lives here.
const CLAUDE_DIR = path.join(os.homedir(), '.claude');

// A phone shows two at once; four allows a switch without a socket pinning a watcher per folder.
const MAX_WATCHED_ROOTS_PER_SOCKET = 4;

const ARTIFACT_CHANGED = IPC.ARTIFACTS_CHANGED;
/** A phone's change reaches every screen, itself included: own writes are hidden from the folder watcher. */
const sendChanged = (ctx: MainChannelCtx, payload: unknown) => {
  if (ctx.desktop) ctx.desktop.sendToWindows(ARTIFACT_CHANGED, payload);
  else ctx.broadcast(ARTIFACT_CHANGED, payload);
};
/** A paired phone or browser; the phone app on its own backend has `desktop` and is the owner. */
/** A phone may change files in a folder the computer shows or an open chat runs in. */
const phoneFolderGate = async (p: { projectRoot?: unknown } | undefined, ctx: MainChannelCtx) =>
  (await refuseUnknownRoot(p?.projectRoot, ctx, { records: true })) ?? undefined;
/** A phone's answer when a read throws. */
const readFailure = (e: unknown) => ({ ok: false, error: String((e as Error)?.message ?? e) });
const badRequest = { ok: false, error: 'bad-request' };

/** The Mesh chat a tab of a chat another device runs shows ("kind:id"). Null: that is not known. */
const watchedChatOf = (sessionId: string): string | null => activeMeshUi()?.chatOfVersion(remoteChats()?.versionOf(sessionId) ?? '') ?? null;

/** A Claude Code session's conversation id when it differs from its desktop id. */
const conversationIdFor = (ctx: MainChannelCtx, id: string): string | undefined => {
  // a watched tab is named by the OTHER device's session id: its files are filed under the chat's own id, which outlives that session
  if (remoteChats()?.owns(id)) { const chat = watchedChatOf(id); const own = chat?.slice(chat.indexOf(':') + 1); return own && own !== id ? own : undefined; }
  const mapped = ctx.runtime?.sessionState.sessionIdMap.get(id);
  return mapped && mapped !== id ? mapped : undefined;
};

/** A chat another device runs is listed from ONE folder of this device: its synced copy of that chat's project. WHY: the other device's own folder path may also exist here, holding different files. */
async function mayList(sessionId: string, projectRoot: string): Promise<boolean> {
  if (!remoteChats()?.owns(sessionId)) return true;
  const chat = watchedChatOf(sessionId);
  const copy = chat ? await activeMeshUi()?.watchedFiles(chat, []) : undefined;
  return !!copy?.ok && canonicalize(copy.folder, null) === canonicalize(projectRoot, null);
}

/** Include/exclude entries are stored as canonical ABSOLUTE paths; FilesTab passes either kind. */
const toCanonicalAbs = (projectRoot: string, p: string): string => {
  const fwd = p.replace(/\\/g, '/');
  const isAbs = /^[a-zA-Z]:\//.test(fwd) || fwd.startsWith('/');
  return canonicalize(isAbs ? fwd : `${projectRoot.replace(/\\/g, '/')}/${fwd}`, null);
};

// A crashed or closed renderer never sends unwatch; release its refs on destroy.
const watchedSenders = new Set<number>();

/** A file attached to a message on another device (or since swept from this one's temp folder) is named in the chat by its old path; the copy the Mesh holds is offered beside the
 *  ordinary answer. A phone or browser reads the copy like any file (private names are still refused at the read). `chats`: only that chat's own copies. */
async function withAttachedCopy<T extends object>(ctx: MainChannelCtx, root: unknown, filePath: string, asked: { at?: unknown; sessionId?: unknown }, answer: T): Promise<T | (T & { copy?: string; use?: boolean; arriving?: boolean })> {
  if (typeof filePath !== 'string') return answer;
  // no folder = the asker wants only the copy (a watched or saved chat): the path itself is not looked at
  const found = await activeMeshUi()?.attachmentCopy(filePath, { at: typeof asked.at === 'number' ? asked.at : undefined, chats: chatsOf(ctx, asked.sessionId), lookAtPath: !!root });
  return found ? { ...answer, ...found } : answer;
}

/** The ids the chat in a window may be kept under in the Mesh. Undefined: the asker named none. */
function chatsOf(ctx: MainChannelCtx, sessionId: unknown): string[] | undefined {
  const ui = activeMeshUi(); if (!ui || typeof sessionId !== 'string' || !sessionId) return undefined;
  if (remoteChats()?.owns(sessionId)) { const chat = watchedChatOf(sessionId); return chat ? [chat] : []; }
  const id = sessionId.replace(/^preview:/, '');      // a saved chat being read
  return MESH_CHAT_KINDS.map((kind) => ui.chatKeyFor(kind, conversationIdFor(ctx, id) ?? id));
}

/** The file an import would write: it can replace one already there. */
const writtenFile = (p: { sourcePath?: unknown; destDir?: unknown } | undefined): string | undefined =>
  (typeof p?.sourcePath === 'string' && typeof p.destDir === 'string' ? path.join(p.destDir, originalFileName(p.sourcePath)) : undefined);

export const artifactsChannels: MainChannelDef[] = [
  // ── Reads ────────────────────────────────────────────────────────────────────

  defineChannel({
    name: IPC.ARTIFACTS_LIST_SESSION, kind: 'handle', peerAllowed: true, scope: 'session', watched: 'watch-call',
    remoteOnError: readFailure,
    // records: true — a session's own folder counts.
    remoteGuard: async (p, ctx) => {
      if (typeof p?.sessionId !== 'string') return badRequest;
      // (a paired device watching the chat names no folder: the handler takes it from the session)
      if (ctx.peer) return undefined;
      return (await refuseUnknownRoot(p.projectRoot, ctx, { records: true })) ?? undefined;
    },
    handler: async ({ sessionId, projectRoot }, ctx) => {
      if (ctx.peer) {
        const own = (await sessionOpsWhenReady(ctx)).sessionManager.getSession(sessionId)?.cwd;
        return own ? listSessionFiles(sessionId, own, conversationIdFor(ctx, sessionId)) : { ok: true, artifacts: [] };
      }
      return (await mayList(sessionId, projectRoot)) ? listSessionFiles(sessionId, projectRoot, conversationIdFor(ctx, sessionId)) : { ok: true, artifacts: [] };
    },
  }),

  // Tracked sidecar records only (no disk discovery). Tombstones ARE returned; callers filter.
  defineChannel({
    name: IPC.ARTIFACTS_LIST_PROJECT, kind: 'handle',
    remoteOnError: readFailure,
    remoteGuard: async (p, ctx) => (await refuseUnknownProject(p?.projectId, ctx, { records: true })) ?? undefined,
    handler: ({ projectId, opts }) => listProjectFiles(projectId, opts),
  }),

  // The folder as on disk, plus tracked files discovery missed.
  defineChannel({
    name: IPC.ARTIFACTS_LIST_ALL_FILES, kind: 'handle',
    remoteOnError: readFailure,
    remoteGuard: async (p, ctx) => (await refuseUnknownProject(p?.projectId, ctx)) ?? undefined,
    handler: ({ projectId, opts }) => listAllFiles(projectId, opts),
  }),

  // One folder, a page at a time (folder-listing.ts applies its own in-folder checks).
  defineChannel({
    name: IPC.ARTIFACTS_LIST_FOLDER, kind: 'handle',
    remoteOnError: readFailure,
    remoteGuard: async (p, ctx) => {
      if (typeof p?.relDir !== 'string') return badRequest;
      return (await refuseUnknownProject(p.projectId, ctx)) ?? undefined;
    },
    handler: ({ projectId, relDir, opts }, ctx) => listFolder(projectId, relDir, isVisitor(ctx) ? { ...opts, refusePrivate: true } : opts),
  }),

  // A path tapped in chat. A phone may open any file except private ones (phone-read-deny.ts).
  defineChannel({
    name: IPC.ARTIFACTS_RESOLVE_PATH, kind: 'handle',
    remoteOnError: readFailure,
    remoteGuard: async (p, ctx) => {
      if (typeof p?.path !== 'string' || p.path.length === 0) return badRequest;
      // no folder: only a kept copy of an attached file is looked up, never the path
      if (p.projectRoot === '') return undefined;
      return (await refuseUnknownRoot(p.projectRoot, ctx, { records: true })) ?? undefined;
    },
    handler: async ({ projectRoot, path: filePath, sessionId, at }, ctx) =>
      withAttachedCopy(ctx, projectRoot, filePath, { at, sessionId }, projectRoot === '' ? { ok: false as const, error: 'not-found' } : await resolveArtifactPath(projectRoot, filePath, {
        refusePrivate: isVisitor(ctx),
        // A path relative to a folder the assistant `cd`d into is also tried beside this chat's files.
        ...(typeof sessionId === 'string' && sessionId
          ? { nearSession: { sessionId, conversationId: conversationIdFor(ctx, sessionId) } }
          : {}),
      })),
  }),

  defineChannel({
    name: IPC.ARTIFACTS_LIST_PROJECTS_INDEX, kind: 'handle',
    remoteOnError: readFailure,
    handler: (opts, ctx) => listProjectsIndex(opts, isVisit(ctx)),
  }),

  // `full` opts into a BIGGER read, not an unbounded one (FULL_READ_MAX_BYTES).
  defineChannel({
    name: IPC.ARTIFACTS_GET, kind: 'handle',
    remoteOnError: readFailure,
    remoteGuard: async (p, ctx) => {
      if (typeof p?.artifactId !== 'string') return badRequest;
      return phoneFolderGate(p, ctx);
    },
    remotePayload: (p) => ({ ...p, maxBytes: REMOTE_TEXT_PREVIEW_MAX_BYTES }),
    // maxBytes applies to a phone only.
    handler: ({ projectRoot, artifactId, full, maxBytes }, ctx) => readArtifactText(projectRoot, artifactId, { full: full === true, maxBytes: ctx.door === 'remote' ? maxBytes : undefined, refusePrivate: isVisitor(ctx) }),
  }),

  // SECURITY: returns file contents and a phone can reach it. No folder gate here because
  // read-service.ts checks the resolved file itself.
  defineChannel({
    name: IPC.ARTIFACTS_READ_BINARY, kind: 'handle',
    remoteOnError: readFailure,
    remotePayload: (p) => ({ ...p, maxBytes: REMOTE_BINARY_PREVIEW_MAX_BYTES }),
    // A recording is readable by a phone only for a chat it can see.
    remoteGuard: async (p, ctx) => (await refuseUnseenRecording(p?.absolutePath, ctx, (k) => getMediaSupport()?.chatKeys.sessionsOf(k) ?? [])) ?? undefined,
    // `raw` (bytes, not base64) for computer windows and phones that accept binary frames.
    handler: ({ absolutePath, maxBytes, raw }, ctx) => readArtifactBytes(absolutePath, { extraRoots: ctx.remote?.sessionRoots(), anyFolder: isVisitor(ctx), maxBytes: ctx.door === 'remote' ? maxBytes : undefined, refusePrivate: isVisitor(ctx), raw: raw === true && (ctx.door !== 'remote' || ctx.remote?.acceptsBinary?.() === true) }),
  }),

  defineChannel({
    name: IPC.ARTIFACTS_SEARCH_CONTENT, kind: 'handle',
    remoteOnError: readFailure,
    remoteGuard: async (p, ctx) => (await refuseUnknownRoot(p?.projectRoot, ctx)) ?? undefined,
    handler: ({ projectRoot, query }, ctx) => searchArtifactContent(projectRoot, query, { refusePrivate: isVisitor(ctx) }),
  }),

  // Lets missing files show as deleted without mutating the sidecar.
  defineChannel({
    name: IPC.ARTIFACTS_CHECK_EXISTENCE, kind: 'handle',
    remoteOnError: readFailure,
    remoteGuard: async (p, ctx) => (await refuseUnknownRoot(p?.projectRoot, ctx, { records: true })) ?? undefined,
    handler: ({ projectRoot, artifactIds }) => checkArtifactExistence(projectRoot, artifactIds),
  }),

  // ── Watching a folder for changes made outside the app ─────────────
  // Refcounted in project-watcher.ts; ipc-handlers.ts pushes the events.
  defineChannel({
    name: IPC.ARTIFACTS_WATCH_PROJECT, kind: 'handle',
    remoteOnError: readFailure,
    // A watcher walks the whole tree on the main thread and holds OS handles, so a phone is
    // limited in which folders and how many.
    remoteGuard: async (p, ctx) => {
      const refused = await refuseUnknownRoot(p?.projectRoot, ctx);
      if (refused) return { ok: false, error: refused.error };
      const watched = ctx.remote?.watchedRoots;
      if (watched && !watched.has(p.projectRoot) && watched.size >= MAX_WATCHED_ROOTS_PER_SOCKET) return { ok: false, error: 'too-many' };
      return undefined;
    },
    handler: async ({ projectRoot }, ctx) => {
      if (typeof projectRoot !== 'string' || projectRoot.length === 0) return { ok: false };
      // A phone's id is negative (never a window id) and dies with its socket.
      if (ctx.remote) {
        ctx.remote.watchedRoots.add(projectRoot);
        return watchProject(projectRoot, ctx.remote.watchSubscriberId());
      }
      const sender = ctx.sender;
      if (!sender) return { ok: false };
      if (!watchedSenders.has(sender.id)) {
        watchedSenders.add(sender.id);
        sender.once?.('destroyed', () => {
          watchedSenders.delete(sender.id);
          dropSubscriber(sender.id);
        });
        // A reload keeps the window id and never fires 'destroyed'; without this the old page's
        // counts keep the watcher open. The new page re-subscribes later.
        const releaseOldPage = () => dropSubscriber(sender.id);
        sender.on?.('did-start-navigation', (details: { isMainFrame?: boolean; isSameDocument?: boolean }) => {
          if (details?.isMainFrame && !details.isSameDocument) releaseOldPage();
        });
        sender.on?.('render-process-gone', releaseOldPage);
      }
      return watchProject(projectRoot, sender.id);
    },
  }),

  defineChannel({
    name: IPC.ARTIFACTS_UNWATCH_PROJECT, kind: 'handle',
    handler: async ({ projectRoot }, ctx) => {
      if (typeof projectRoot !== 'string' || projectRoot.length === 0) return { ok: false };
      if (ctx.remote) {
        const watchId = ctx.remote.currentWatchId();
        if (watchId !== undefined) {
          unwatchProject(projectRoot, watchId);
          ctx.remote.watchedRoots.delete(projectRoot);
        }
        return { ok: true };
      }
      if (ctx.sender) unwatchProject(projectRoot, ctx.sender.id);
      return { ok: true };
    },
  }),

  // Remote only: a short-lived link to stream a file. Refusal codes are data the card shows, so
  // this channel must never join the shim's REJECT_ON_NOT_OK.
  defineChannel({
    name: IPC.ARTIFACTS_DOWNLOAD, kind: 'handle',
    remoteOnError: readFailure,
    handler: async (payload, ctx) => {
      if (!ctx.remote) return { ok: false, code: 'not-remote' };
      // The record route is honoured only for a folder the computer shows or a live session runs
      // in; elsewhere the path alone decides.
      const recordRoot = typeof payload?.projectRoot === 'string' && typeof payload?.artifactId === 'string'
        && await isKnownRoot(payload.projectRoot, ctx.remote.sessionRoots());
      const request = recordRoot
        ? { absolutePath: payload.absolutePath, projectRoot: payload.projectRoot, artifactId: payload.artifactId }
        : { absolutePath: payload?.absolutePath };
      return ctx.remote.mintDownload(request);
    },
  }),

  // ── Writes ───────────────────────────────────────────────────────────────────

  // Opening a long conversation replays ~1,000 of these at once: use the coalesced helpers and
  // appendVersion's per-project queue. Never call appendVersionsDirect from a handler.
  defineChannel({
    name: IPC.ARTIFACTS_APPEND_VERSION, kind: 'handle',
    // A phone records only the file its user tapped. The assistant's own changes are recorded by the
    // computer; a phone replaying a long chat would otherwise send them all again.
    remoteGuard: async (p, ctx) => {
      const a = p?.args;
      if (typeof p?.sessionId !== 'string' || typeof a?.path !== 'string') return badRequest;
      if (a.type !== 'read' || a.author !== 'user') return { ok: false, error: 'recorded-by-computer' };
      const refused = await phoneFolderGate(p, ctx);
      if (refused) return refused;
      // The handler trusts absolutePath, so it may only say what was judged here.
      if (a.kind !== 'external' && a.absolutePath != null) return badRequest;
      const target = a.kind === 'external' ? a.absolutePath : path.join(p.projectRoot, a.path);
      if (typeof target !== 'string' || !path.isAbsolute(target)) return badRequest;
      if ((await fs.promises.stat(target).catch(() => null))?.isDirectory()) return { ok: false, error: 'not-a-file' }; // benign: a file that is gone is still recorded
      return (await isPhoneDeniedFile(target)) ? { ok: false, error: KEPT_ON_COMPUTER } : undefined;
    },
    handler: async ({ projectRoot, sessionId, args }, ctx) => {
      // WHY (two-computer test, 2026-12-12): watching a chat that runs on ANOTHER computer replays its file writes here with THAT computer's folder path.
      // Recording one made this computer create the missing folder (plus a hidden .youcoded inside), and an empty folder at that path counts as "the project is here":
      // "Continue here" then skipped the "Enable sync and download" offer and the project never arrived. A folder that is not on this computer is never created for a record.
      if (!(await fs.promises.stat(projectRoot).then((st) => st.isDirectory(), () => false /* benign: no such folder = not this computer's project */))) return { ok: false, project: undefined as never };
      // A tapped path can name anything (`/dev/zero`). The assistant's own were files when made.
      if (args.type === 'read' && args.author === 'user') {
        const st = await fs.promises.stat(args.absolutePath ?? path.join(projectRoot, args.path)).catch(() => null); // benign: a file that is gone is still recorded (above)
        if (st && !st.isFile()) return { ok: false as const, error: 'not-a-file' as const };
      }
      const { project } = await ensureProjectCoalesced(CLAUDE_DIR, projectRoot, sessionId);
      await applyGitTreatmentCoalesced(projectRoot);
      // Daily idle cleanup archives records of long-gone files (already hidden, so no change event).
      noteProjectActive(projectRoot, () => invalidateSidecarIdCache(projectRoot));
      const result = await appendVersion(projectRoot, project.id, project.name, {
        path: args.path,
        kind: args.kind,
        absolutePath: args.absolutePath,
        sessionId,
        type: args.type,
        author: args.author,
        toolUseId: typeof args.toolUseId === 'string' && args.toolUseId ? args.toolUseId : undefined,
        // A Claude Code resume gets a new desktop id; this keeps earlier files listed.
        conversationId: conversationIdFor(ctx, sessionId),
      });
      // AFTER the queued append resolves, or a watcher rebuild could read the OLD sidecar.
      invalidateSidecarIdCache(projectRoot);
      invalidateDiscoveryCache(projectRoot);
      // A deduped append (replayed tool call) must not announce an edit.
      if (!result.deduped) {
        sendChanged(ctx, { projectRoot, artifactId: result.artifactId, kind: args.type, by: args.author });
      }
      return { ok: result.committed, project };
    },
  }),

  defineChannel({
    name: IPC.ARTIFACTS_RENAME, kind: 'handle',
    remoteGuard: phoneFolderGate,
    handler: async ({ projectRoot, artifactId, newName }, ctx) => {
      if (isVisitor(ctx)) {
        // Neither a private file, nor a new name that would make one (the extension is kept).
        const sidecar = await readSidecarShared(projectRoot);
        const a = sidecar && !('corrupted' in sidecar) ? sidecar.artifacts.find((x) => x.id === artifactId) : undefined;
        const from = a && (a.kind === 'internal' ? path.join(projectRoot, a.path) : a.absolutePath);
        // Renaming a folder would take the private files in it out from under the names that protect them.
        const st = from ? await fs.promises.stat(from).catch(() => null) : null; // benign: renameArtifact answers for a missing file
        if (st && !st.isFile()) return { ok: false as const, error: 'not-a-file' };
        if (from && await isPhoneDeniedFile(from, path.join(path.dirname(from), String(newName).trim() + path.extname(a!.path)))) {
          return { ok: false as const, error: KEPT_ON_COMPUTER };
        }
      }
      const result = await renameArtifact(projectRoot, artifactId, newName);
      invalidateSidecarIdCache(projectRoot); // watcher path-to-id map is stale
      if (result.ok) sendChanged(ctx, { projectRoot, artifactId, kind: 'rename', by: 'user' });
      return result;
    },
  }),

  // Removes the tracking RECORD, never the file.
  defineChannel({
    name: IPC.ARTIFACTS_REMOVE_RECORD, kind: 'handle',
    remoteGuard: phoneFolderGate,
    handler: async ({ projectRoot, artifactId }, ctx) => {
      const result = await removeArtifactRecord(projectRoot, artifactId);
      invalidateSidecarIdCache(projectRoot); // watcher path-to-id map is stale
      if (result.ok) sendChanged(ctx, { projectRoot, artifactId, kind: 'remove', by: 'user' });
      return result;
    },
  }),

  // baseMtimeMs rejects a save ('conflict') if the file changed. `confirmed` is required here for
  // needs-confirm paths so a caller cannot skip the dialog.
  defineChannel({
    name: IPC.ARTIFACTS_SAVE, kind: 'handle',
    remoteGuard: phoneFolderGate,
    handler: async ({ projectRoot, projectId, projectName, artifactId, content: newContent, sessionId, ...opts }, ctx) => {
      const sidecar = await readSidecarShared(projectRoot);
      const artifact = (sidecar && !('corrupted' in sidecar))
        ? sidecar.artifacts.find((a) => a.id === artifactId)
        : undefined;

      let fullPath: string;
      // Judge a `../` record as artifacts:get does, so the tier sees its REAL location.
      const judged = artifact ? await judgeRecordLocation(projectRoot, artifact) : null;
      if (judged && !judged.ok) return judged.error === 'missing' ? { ok: false as const, error: 'artifact-not-found' } : judged;
      if (judged?.ok) {
        fullPath = judged.realPath;
      } else if (artifact) {
        // Both branches must go through the checks below: a sidecar path is not trusted.
        fullPath = artifact.kind === 'internal'
          ? path.join(projectRoot, artifact.path)
          : artifact.absolutePath!;
      } else {
        // Discovered file: the id is a relative path. Reject traversal before touching disk.
        const resolved = path.resolve(projectRoot, artifactId);
        const root = path.resolve(projectRoot);
        if (!isWithinRoot(resolved, root)) {
          return { ok: false as const, error: 'artifact-not-found' };
        }
        fullPath = resolved;
      }

      // This feature's security boundary; keep it pinned by its tests.
      const auth = await authorizeArtifactWrite({
        projectRoot,
        fullPath,
        mustStayInRoot: !artifact || artifact.kind === 'internal',
        baseMtimeMs: opts?.baseMtimeMs,
        confirmed: opts?.confirmed,
      });
      if (!auth.ok) return auth;
      const realPath = auth.realPath;
      if (isVisitor(ctx) && await isPhoneDeniedFile(fullPath, realPath)) return { ok: false as const, error: KEPT_ON_COMPUTER };

      // Atomic write with a pid+time temp name (dev and built app must not share one). It lands in
      // the user's tree and is never overwritten, so sweep orphans and unlink on failure.
      noteOwnWrite(realPath);
      await sweepStaleTmp(path.dirname(realPath), path.basename(realPath));
      const tmpPath = `${realPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        // Copy the original's mode: a fresh temp file would drop the executable bit or privacy.
        const origMode = await fs.promises.stat(realPath).then((s) => s.mode & 0o7777).catch(() => null); // benign: no original file yet, keep default mode
        await fs.promises.writeFile(tmpPath, newContent, 'utf8');
        if (origMode !== null) await fs.promises.chmod(tmpPath, origMode);
        await fs.promises.rename(tmpPath, realPath);
      } catch (e) {
        try { await fs.promises.unlink(tmpPath); } catch { /* already gone */ }
        throw e;
      }
      const st = await fs.promises.stat(realPath).catch(() => null);

      if (artifact) {
        invalidateSidecarIdCache(projectRoot);
        await appendVersion(projectRoot, projectId, projectName, {
          path: artifact.path,
          kind: artifact.kind,
          absolutePath: artifact.absolutePath,
          sessionId,
          type: 'edit',
          author: 'user',
        });
      } else {
        // No sidecar write for discovered files: editing must not create a .youcoded/ folder.
        invalidateDiscoveryCache(projectRoot);
      }
      sendChanged(ctx, { projectRoot, artifactId, kind: 'edit', by: 'user' });
      // Fresh token so the editor can keep saving.
      return { ok: true as const, mtimeMs: st?.mtimeMs };
    },
  }),

  // Policy lives in artifacts/import-file.ts. 'replace' may overwrite only disclosedCollisions,
  // the names the dialog showed the user.
  defineChannel({
    name: IPC.ARTIFACTS_IMPORT_FILE, kind: 'handle', remoteOnError: readFailure,
    // Into a project the computer shows; neither end, nor the file it would write, may be on the private list.
    remoteGuard: async (p, ctx) => (await refuseUnknownRoot(p?.projectRoot, ctx))
      ?? (await isPhoneDeniedFile(p?.sourcePath, p?.destDir, writtenFile(p)) ? { ok: false as const, error: KEPT_ON_COMPUTER } : undefined),
    handler: ({ projectRoot, sourcePath, destDir, opts }) => importFile({
      projectRoot, sourcePath, destDir,
      mode: opts.mode,
      onCollision: opts.onCollision,
      disclosedCollisions: opts.disclosedCollisions,
    }),
  }),

  // Pins a file into the tracked set. No renderer calls it; existing sidecars still carry pins.
  // A record must exist, or the pin shows nothing.
  defineChannel({
    name: IPC.ARTIFACTS_INCLUDE_EXTERNAL, kind: 'handle', remoteAllowed: false,
    handler: async ({ projectRoot, absolutePath }, ctx) => {
      const canonical = toCanonicalAbs(projectRoot, absolutePath);
      const rootCanon = canonicalize(projectRoot, null);
      const isInternal = canonical === rootCanon || canonical.startsWith(rootCanon + '/');

      // type 'read': a pin, not an edit.
      const { project } = await ensureProject(CLAUDE_DIR, projectRoot, 'manual-include');
      invalidateSidecarIdCache(projectRoot); // watcher path-to-id map is stale
      const appendResult = await appendVersion(projectRoot, project.id, project.name, {
        path: isInternal ? canonical.slice(rootCanon.length + 1) : (canonical.split('/').pop() ?? canonical),
        kind: isInternal ? 'internal' : 'external',
        absolutePath: isInternal ? null : canonical,
        sessionId: 'manual-include',
        type: 'read',
        author: 'user',
      });

      // Pin and clear any exclude, retrying on conflict.
      for (let attempt = 0; attempt < 5; attempt++) {
        const sidecar = await readSidecar(projectRoot);
        if (!sidecar || 'corrupted' in sidecar) return { ok: false as const, error: 'sidecar-missing' };
        const originalUpdatedAt = sidecar.updatedAt;
        const alreadyIncluded = sidecar.manualIncludes.some((i) => i.path === canonical);
        const hadExclude = sidecar.manualExcludes.includes(canonical);
        if (alreadyIncluded && !hadExclude) break; // nothing to change
        if (!alreadyIncluded) {
          sidecar.manualIncludes.push({ path: canonical, addedAt: new Date().toISOString(), addedBy: 'user' });
        }
        sidecar.manualExcludes = sidecar.manualExcludes.filter((p) => p !== canonical);
        sidecar.updatedAt = new Date().toISOString();
        const w = await writeSidecar(projectRoot, originalUpdatedAt, sidecar);
        if (w.committed) break;
      }
      sendChanged(ctx, { projectRoot, artifactId: appendResult.artifactId, kind: 'include', by: 'user' });
      return { ok: true as const };
    },
  }),

  // Un-pins and adds a sticky manualExcludes entry; never touches the file. No renderer calls
  // it; existing sidecars and trackedArtifacts() still use manualExcludes.
  defineChannel({
    name: IPC.ARTIFACTS_EXCLUDE, kind: 'handle', remoteAllowed: false,
    handler: async ({ projectRoot, canonicalPath }, ctx) => {
      const canonical = toCanonicalAbs(projectRoot, canonicalPath);
      for (let attempt = 0; attempt < 5; attempt++) {
        const sidecar = await readSidecar(projectRoot);
        if (!sidecar || 'corrupted' in sidecar) return { ok: false as const, error: 'sidecar-missing' };
        const originalUpdatedAt = sidecar.updatedAt;
        sidecar.manualIncludes = sidecar.manualIncludes.filter((i) => i.path !== canonical);
        if (!sidecar.manualExcludes.includes(canonical)) sidecar.manualExcludes.push(canonical);
        sidecar.updatedAt = new Date().toISOString();
        const w = await writeSidecar(projectRoot, originalUpdatedAt, sidecar);
        if (w.committed) break;
      }
      sendChanged(ctx, { projectRoot, artifactId: null, kind: 'exclude', by: 'user' });
      return { ok: true as const };
    },
  }),

  // Removes only the tracking record (and, if deleteSidecar, .youcoded/artifacts.json), never files.
  defineChannel({
    name: IPC.ARTIFACTS_DELETE_PROJECT, kind: 'handle', remoteAllowed: false,
    handler: async ({ projectId, deleteSidecar }) => {
      const projects = await listProjects(CLAUDE_DIR);
      const p = projects.find((x) => x.id === projectId);
      if (!p) return { ok: false as const, error: 'project-not-found' };
      await removeProject(CLAUDE_DIR, projectId);
      if (deleteSidecar) {
        const sidecarPath = path.join(p.path, '.youcoded', 'artifacts.json');
        try {
          await fs.promises.unlink(sidecarPath);
        } catch {
          // Ignore ENOENT — sidecar may already be absent
        }
      }
      return { ok: true as const };
    },
  }),
];

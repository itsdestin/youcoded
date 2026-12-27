// The artifact viewer / Project Files channels (artifacts:*). Phone limits (folder gate, smaller
// size ceiling, watch cap, private files) are declared on each entry. A phone may open, record a tapped file,
// save, rename and un-list; the remaining writes are `remoteAllowed: false`.
//
// SECURITY: read roots and the write boundary are enforced inside read-service.ts and
// write-authorization.ts; do not add a second copy here.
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
import { invalidateDiscoveryCache } from '../artifacts/project-file-discovery';
import { ensureProject, ensureProjectCoalesced, applyGitTreatmentCoalesced } from '../artifacts/project-manager';
import { sweepStaleTmp, renameReplacing, tmpPathFor } from '../artifacts/cas-write';
import { watchArtifact, unwatchArtifact, dropArtifactWatches, phoneWatchesTooMany, type WatchedThing } from '../artifacts/artifact-watch';
import { ownWrite } from '../watch-hub';
import { locateFolder } from '../artifacts/folder-listing';
import { authorizeArtifactRead, authorizeArtifactWrite } from '../artifacts/write-authorization';
import { importFile } from '../artifacts/import-file';
import { moveFileComments } from '../doc-comments/doc-comments-store';
import { noteProjectActive } from '../artifacts/sidecar-cleanup';
import {
  listSessionFiles, listProjectFiles, listAllFiles, listFolder, readArtifactText, readArtifactBytes,
  searchArtifactContent, checkArtifactExistence, resolveArtifactPath, judgeRecordLocation, isKnownRoot,
  isWithinRoot,
} from '../artifacts/read-service';
import { getFileVersions } from '../artifacts/file-versions';
import { getConversationStore, resolveSessionName } from '../conversations/service';
import { isRealSessionName } from '../../shared/session-title';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';
import { isVisitor, refuseProtectedWrite, refuseUnknownRoot, refuseUnknownProject, refuseUnseenRecording } from './file-gates';
import { originalFileName } from '../../shared/upload-name';
import { isPhoneDeniedFile, KEPT_ON_COMPUTER } from '../phone-read-deny';
import { getMediaSupport } from '../media/service';

// The central index lives here.
const CLAUDE_DIR = path.join(os.homedir(), '.claude');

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

/** A Claude Code session's conversation id when it differs from its desktop id. */
const conversationIdFor = (ctx: MainChannelCtx, id: string): string | undefined => {
  const mapped = ctx.runtime?.sessionState.sessionIdMap.get(id);
  return mapped && mapped !== id ? mapped : undefined;
};

/** Include/exclude entries are stored as canonical ABSOLUTE paths; FilesTab passes either kind. */
const toCanonicalAbs = (projectRoot: string, p: string): string => {
  const fwd = p.replace(/\\/g, '/');
  const isAbs = /^[a-zA-Z]:\//.test(fwd) || fwd.startsWith('/');
  return canonicalize(isAbs ? fwd : `${projectRoot.replace(/\\/g, '/')}/${fwd}`, null);
};

/** Where a record's file is, for Save and for earlier versions. Callers still authorize the path. */
async function recordFile(projectRoot: string, artifactId: string) {
  const sidecar = await readSidecarShared(projectRoot);
  const artifact = (sidecar && !('corrupted' in sidecar))
    ? sidecar.artifacts.find((a) => a.id === artifactId)
    : undefined;
  // Judge a `../` record as artifacts:get does, so the tier sees its REAL location.
  const judged = artifact ? await judgeRecordLocation(projectRoot, artifact) : null;
  if (judged && !judged.ok) return { ok: false as const, refusal: judged.error === 'missing' ? { ok: false as const, error: 'artifact-not-found' as const } : judged };
  let fullPath: string;
  if (judged?.ok) {
    fullPath = judged.realPath;
  } else if (artifact) {
    // Both branches must go through the caller's checks: a sidecar path is not trusted.
    fullPath = artifact.kind === 'internal'
      ? path.join(projectRoot, artifact.path)
      : artifact.absolutePath!;
  } else {
    // Discovered file: the id is a relative path. Reject traversal before touching disk.
    const resolved = path.resolve(projectRoot, artifactId);
    if (!isWithinRoot(resolved, path.resolve(projectRoot))) {
      return { ok: false as const, refusal: { ok: false as const, error: 'artifact-not-found' as const } };
    }
    fullPath = resolved;
  }
  return { ok: true as const, artifact, fullPath, mustStayInRoot: !artifact || artifact.kind === 'internal' };
}

const watchedThing = (p: { projectRoot?: unknown; artifactId?: unknown; relDir?: unknown } | undefined): WatchedThing | null => {
  if (typeof p?.projectRoot !== 'string' || !p.projectRoot) return null;
  if (typeof p.artifactId === 'string' && p.artifactId) return { projectRoot: p.projectRoot, artifactId: p.artifactId };
  return typeof p.relDir === 'string' ? { projectRoot: p.projectRoot, relDir: p.relDir } : null;
};

/** Where the thing to watch really is, by the same checks as reading it. */
async function placeOf(thing: WatchedThing, refusePrivate: boolean): Promise<{ ok: true; realPath: string } | { ok: false; error: string }> {
  if ('relDir' in thing) return locateFolder(thing.projectRoot, thing.relDir, refusePrivate);
  const file = await recordFile(thing.projectRoot, thing.artifactId);
  if (!file.ok) return file.refusal;
  // What is deleted is watched where it was, from the nearest folder still there, so it shows again when it comes back.
  let at = file.fullPath;
  let auth = await authorizeArtifactRead(thing.projectRoot, at, file.mustStayInRoot);
  while (!auth.ok && 'orphan' in auth && path.dirname(at) !== at) {
    at = path.dirname(at);
    auth = await authorizeArtifactRead(thing.projectRoot, at, file.mustStayInRoot);
  }
  if (!auth.ok) return { ok: false, error: 'error' in auth ? auth.error : 'artifact-not-found' };
  const realPath = path.join(auth.realPath, path.relative(at, file.fullPath));
  if (refusePrivate && await isPhoneDeniedFile(file.fullPath, realPath)) return { ok: false, error: KEPT_ON_COMPUTER };
  return { ok: true, realPath };
}

// A crashed, closed or reloaded page never sends unwatch, so its watches are dropped here. The number moves on when the
// page does: a watch still being checked for the old page must not be left to the new one.
const watchedPages = new Map<number, number>();
type Sender = NonNullable<MainChannelCtx['sender']>;
function pageOf(sender: Sender): number {
  if (!watchedPages.has(sender.id)) {
    watchedPages.set(sender.id, 0);
    const release = () => {
      if (watchedPages.has(sender.id)) watchedPages.set(sender.id, watchedPages.get(sender.id)! + 1);
      dropArtifactWatches(sender.id);
    };
    sender.once?.('destroyed', () => { watchedPages.delete(sender.id); release(); });
    // A reload keeps the window id and never fires 'destroyed'.
    sender.on?.('did-start-navigation', (details: { isMainFrame?: boolean; isSameDocument?: boolean }) => {
      if (details?.isMainFrame && !details.isSameDocument) release();
    });
    sender.on?.('render-process-gone', release);
  }
  return watchedPages.get(sender.id)!;
}

/** The file an import would write: it can replace one already there. */
const writtenFile = (p: { sourcePath?: unknown; destDir?: unknown } | undefined): string | undefined =>
  (typeof p?.sourcePath === 'string' && typeof p.destDir === 'string' ? path.join(p.destDir, originalFileName(p.sourcePath)) : undefined);

export const artifactsChannels: MainChannelDef[] = [
  // ── Reads ────────────────────────────────────────────────────────────────────

  defineChannel({
    name: IPC.ARTIFACTS_LIST_SESSION, kind: 'handle',
    remoteOnError: readFailure,
    // records: true — a session's own folder counts.
    remoteGuard: async (p, ctx) => {
      if (typeof p?.sessionId !== 'string') return badRequest;
      return (await refuseUnknownRoot(p.projectRoot, ctx, { records: true })) ?? undefined;
    },
    handler: ({ sessionId, projectRoot }, ctx) => listSessionFiles(sessionId, projectRoot, conversationIdFor(ctx, sessionId)),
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
      return (await refuseUnknownRoot(p.projectRoot, ctx, { records: true })) ?? undefined;
    },
    handler: ({ projectRoot, path: filePath, sessionId }, ctx) =>
      resolveArtifactPath(projectRoot, filePath, {
        refusePrivate: isVisitor(ctx),
        // A path relative to a folder the assistant `cd`d into is also tried beside this chat's files.
        ...(typeof sessionId === 'string' && sessionId
          ? { nearSession: { sessionId, conversationId: conversationIdFor(ctx, sessionId) } }
          : {}),
      }),
  }),

  defineChannel({
    name: IPC.ARTIFACTS_LIST_PROJECTS_INDEX, kind: 'handle',
    remoteOnError: readFailure,
    handler: (opts) => listProjectsIndex(opts),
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
    // Open chats' folders count, as they do for text. A paired screen may see any file it can attach, minus the private list.
    handler: ({ absolutePath, maxBytes, raw, attachment }, ctx) => readArtifactBytes(absolutePath, { ...(attachment === true ? { attachment: true } : {}), extraRoots: ctx.remote ? ctx.remote.sessionRoots() : ctx.door === 'remote' ? undefined : ctx.desktop?.sessionRoots?.(), anyFolder: isVisitor(ctx), maxBytes: ctx.door === 'remote' ? maxBytes : undefined, refusePrivate: isVisitor(ctx), raw: raw === true && (ctx.door !== 'remote' || ctx.remote?.acceptsBinary?.() === true) }),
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

  // Earlier versions of a file the assistant changed. Names, dates and chat titles only, never contents.
  // Not for a paired phone: the list of what a phone may call is Destin's to widen, and it cannot restore.
  defineChannel({
    name: IPC.ARTIFACTS_VERSIONS, kind: 'handle', remoteAllowed: false,
    handler: async ({ projectRoot, artifactId }) => {
      const store = getFileVersions();
      if (!store) return { ok: false as const, error: 'unavailable' };
      const file = await recordFile(projectRoot, artifactId);
      // A record that no longer resolves has nothing to show; any other refusal keeps its reason.
      if (!file.ok) {
        return file.refusal.error === 'artifact-not-found' ? { ok: true as const, versions: [], missing: true, excluded: false } : { ok: false as const, error: file.refusal.error };
      }
      const found = await store.list(file.fullPath);
      const names = new Map<string, string | undefined>();
      for (const id of new Set(found.versions.flatMap((v) => (v.chatId ? [v.chatId] : [])))) {
        const stored = (await getConversationStore()?.get('native', id))?.title ?? '';
        const { name } = await resolveSessionName('native', id, stored);
        names.set(id, isRealSessionName(name) ? name : undefined);
      }
      return {
        ok: true as const, missing: found.missing, excluded: found.excluded,
        versions: found.versions.map(({ chatId, ...v }) => ({ ...v, chatName: chatId ? names.get(chatId) : undefined })),
      };
    },
  }),

  // ── Live refresh of the file or folder on screen (artifact-watch.ts; ipc-handlers.ts pushes) ─────────────
  defineChannel({
    name: IPC.ARTIFACTS_WATCH, kind: 'handle',
    remoteOnError: readFailure,
    // The gates of reading it: a file as artifacts:get, a folder as artifacts:list-folder.
    remoteGuard: async (p, ctx) => {
      const thing = watchedThing(p);
      if (!thing) return badRequest;
      const refused = await refuseUnknownRoot(thing.projectRoot, ctx, { records: 'artifactId' in thing });
      if (refused) return refused;
      const phone = ctx.remote?.currentWatchId();
      return phone !== undefined && phoneWatchesTooMany(thing, phone) ? { ok: false, error: 'too-many' } : undefined;
    },
    handler: async (p, ctx) => {
      const thing = watchedThing(p);
      if (!thing || (!ctx.remote && !ctx.sender)) return { ok: false };
      const page = ctx.remote ? undefined : pageOf(ctx.sender!);
      const at = await placeOf(thing, isVisitor(ctx));
      if (!at.ok) return at;
      if (!ctx.remote) {
        if (watchedPages.get(ctx.sender!.id) !== page) return { ok: false };
        watchArtifact(thing, at.realPath, ctx.sender!.id);
        return { ok: true };
      }
      if (ctx.isConnected?.() === false) return { ok: false };
      // Asked again: many requests sent at once all pass the gate before the first is counted.
      const phone = ctx.remote.watchSubscriberId();
      if (phoneWatchesTooMany(thing, phone)) return { ok: false, error: 'too-many' };
      watchArtifact(thing, at.realPath, phone);
      return { ok: true };
    },
  }),

  defineChannel({
    name: IPC.ARTIFACTS_UNWATCH, kind: 'handle',
    handler: async (p, ctx) => {
      const thing = watchedThing(p);
      if (!thing) return { ok: false };
      const screen = ctx.remote ? ctx.remote.currentWatchId() : ctx.sender?.id;
      if (screen !== undefined) unwatchArtifact(thing, screen);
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
      // A tapped path can name anything (`/dev/zero`). The assistant's own were files when made.
      if (args.type === 'read' && args.author === 'user') {
        const st = await fs.promises.stat(args.absolutePath ?? path.join(projectRoot, args.path)).catch(() => null); // benign: a file that is gone is still recorded (above)
        if (st && !st.isFile()) return { ok: false as const, error: 'not-a-file' as const };
      }
      const { project } = await ensureProjectCoalesced(CLAUDE_DIR, projectRoot, sessionId);
      await applyGitTreatmentCoalesced(projectRoot);
      // Daily idle cleanup archives records of long-gone files (already hidden, so no change event).
      noteProjectActive(projectRoot);
      const result = await appendVersion(projectRoot, project.id, project.name, {
        path: args.path,
        kind: args.kind,
        absolutePath: args.absolutePath,
        sessionId,
        type: args.type,
        author: args.author,
        toolUseId: typeof args.toolUseId === 'string' && args.toolUseId ? args.toolUseId : undefined,
        comment: args.comment === true,
        // A Claude Code resume gets a new desktop id; this keeps earlier files listed.
        conversationId: conversationIdFor(ctx, sessionId),
      });
      // AFTER the queued append resolves, or a watcher rebuild could read the OLD sidecar.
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
        // A file with no record is named by its path in the project (artifact-store's renameUnrecorded).
        const from = a ? (a.kind === 'internal' ? path.join(projectRoot, a.path) : a.absolutePath) : path.resolve(projectRoot, artifactId);
        // Renaming a folder would take the private files in it out from under the names that protect them.
        const st = from ? await fs.promises.stat(from).catch(() => null) : null; // benign: renameArtifact answers for a missing file
        if (st && !st.isFile()) return { ok: false as const, error: 'not-a-file' };
        const to = from && path.join(path.dirname(from), String(newName).trim() + path.extname(a ? a.path : from));
        if (from && (await isPhoneDeniedFile(from, to) || await refuseProtectedWrite(ctx, from, to))) {
          return { ok: false as const, error: KEPT_ON_COMPUTER };
        }
      }
      const before = await recordFile(projectRoot, artifactId);
      const result = await renameArtifact(projectRoot, artifactId, newName);
      if (result.ok) {
        invalidateDiscoveryCache(projectRoot); // or the project's file list keeps the old name
        // Its earlier versions and comments are kept by path, so they move with it.
        if (result.newPath && before.ok) {
          const renamed = path.join(path.dirname(before.fullPath), path.basename(result.newPath));
          await getFileVersions()?.move(before.fullPath, renamed);
          if (renamed !== before.fullPath) await moveFileComments({ from: before.fullPath, to: renamed });
        }
        sendChanged(ctx, { projectRoot, artifactId, kind: 'rename', by: 'user' });
      }
      return result;
    },
  }),

  // Removes the tracking RECORD, never the file.
  defineChannel({
    name: IPC.ARTIFACTS_REMOVE_RECORD, kind: 'handle',
    remoteGuard: phoneFolderGate,
    handler: async ({ projectRoot, artifactId }, ctx) => {
      const result = await removeArtifactRecord(projectRoot, artifactId);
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
      const file = await recordFile(projectRoot, artifactId);
      if (!file.ok) return file.refusal;
      const { artifact, fullPath, mustStayInRoot } = file;

      // This feature's security boundary; keep it pinned by its tests.
      const auth = await authorizeArtifactWrite({
        projectRoot,
        fullPath,
        mustStayInRoot,
        baseMtimeMs: opts?.baseMtimeMs,
        confirmed: opts?.confirmed,
      });
      if (!auth.ok) return auth;
      const realPath = auth.realPath;
      if (isVisitor(ctx) && (await isPhoneDeniedFile(fullPath, realPath) || await refuseProtectedWrite(ctx, fullPath, realPath))) return { ok: false as const, error: KEPT_ON_COMPUTER };

      // A rename would replace a read-only file, and the person locked it on purpose (Restore checks the same).
      // A file that is not there yet is fine: saving recreates it.
      const locked = await fs.promises.access(realPath, fs.constants.W_OK).then(() => false, (e) => e.code !== 'ENOENT');
      if (locked) return { ok: false as const, error: 'not-writable' as const };

      // Atomic write with a pid+time temp name (dev and built app must not share one). It lands in
      // the user's tree and is never overwritten, so sweep orphans and unlink on failure.
      await sweepStaleTmp(path.dirname(realPath), path.basename(realPath));
      const tmpPath = tmpPathFor(realPath);
      try {
        // Copy the original's mode: a fresh temp file would drop the executable bit or privacy.
        const origMode = await fs.promises.stat(realPath).then((s) => s.mode & 0o7777).catch(() => null); // benign: no original file yet, keep default mode
        // Mode at creation too (as atomic-write.ts): a folder that refuses chmod must not widen a private file.
        await fs.promises.writeFile(tmpPath, newContent, { encoding: 'utf8', mode: origMode ?? undefined });
        // benign: a network or FUSE folder can refuse chmod; the mode was only being kept.
        if (origMode !== null) await fs.promises.chmod(tmpPath, origMode).catch(() => {});
        await ownWrite(realPath, () => renameReplacing(tmpPath, realPath));
      } catch (e) {
        try { await fs.promises.unlink(tmpPath); } catch { /* already gone */ }
        throw e;
      }
      const st = await fs.promises.stat(realPath).catch(() => null);

      if (artifact) {
        // The file is already written: a history that cannot be updated must not report the save as
        // failed, or the next Save is refused as a conflict with the user's own text.
        try {
          await appendVersion(projectRoot, projectId, projectName, {
            path: artifact.path,
            kind: artifact.kind,
            absolutePath: artifact.absolutePath,
            sessionId,
            type: 'edit',
            author: 'user',
          });
        } catch (e) {
          console.warn('[artifacts] saved, but the file history could not be updated:', e);
        }
      } else {
        // No sidecar write for discovered files: editing must not create a .youcoded/ folder.
        invalidateDiscoveryCache(projectRoot);
      }
      sendChanged(ctx, { projectRoot, artifactId, kind: 'edit', by: 'user' });
      // Fresh token so the editor can keep saving.
      return { ok: true as const, mtimeMs: st?.mtimeMs };
    },
  }),

  // Put an earlier version back. A write like Save, so a phone paired to this computer is refused.
  defineChannel({
    name: IPC.ARTIFACTS_RESTORE_VERSION, kind: 'handle', remoteAllowed: false,
    handler: async ({ projectRoot, artifactId, versionId, confirmed }, ctx) => {
      const store = getFileVersions();
      if (!store) return { ok: false as const, message: "YouCoded couldn't restore this version." };
      const file = await recordFile(projectRoot, artifactId);
      if (!file.ok) return { ok: false as const, message: "YouCoded couldn't find where this file belongs, so it can't be put back." };
      const result = await store.restore({ projectRoot, fullPath: file.fullPath, mustStayInRoot: file.mustStayInRoot, versionId, confirmed: confirmed === true });
      if (result.ok) {
        invalidateDiscoveryCache(projectRoot);
        // A change like Save: the record's time is what tells a file card to redraw its picture.
        const sidecar = file.artifact ? await readSidecarShared(projectRoot) : null;
        if (file.artifact && sidecar && !('corrupted' in sidecar)) {
          const { path: recordPath, kind, absolutePath } = file.artifact;
          await appendVersion(projectRoot, sidecar.projectId, sidecar.name, {
            path: recordPath, kind, absolutePath, sessionId: 'project-view', type: 'edit', author: 'user',
          }).catch((e) => console.warn('[artifacts] restored, but the file history could not be updated:', e));
        }
        sendChanged(ctx, { projectRoot, artifactId, kind: 'edit', by: 'user' });
      }
      return result;
    },
  }),

  // Policy lives in artifacts/import-file.ts. 'replace' may overwrite only disclosedCollisions,
  // the names the dialog showed the user.
  defineChannel({
    name: IPC.ARTIFACTS_IMPORT_FILE, kind: 'handle', remoteOnError: readFailure,
    // Into a project the computer shows; neither end, nor the file it would write, may be on the private list.
    remoteGuard: async (p, ctx) => (await refuseUnknownRoot(p?.projectRoot, ctx))
      ?? (await isPhoneDeniedFile(p?.sourcePath, p?.destDir, writtenFile(p)) || await refuseProtectedWrite(ctx, writtenFile(p))
        ? { ok: false as const, error: KEPT_ON_COMPUTER } : undefined),
    handler: async ({ projectRoot, sourcePath, destDir, opts }) => {
      const result = await importFile({
        projectRoot, sourcePath, destDir,
        mode: opts.mode,
        onCollision: opts.onCollision,
        disclosedCollisions: opts.disclosedCollisions,
      });
      // A moved file takes its comments; a copy leaves them with the original.
      if (result?.ok && !result.skipped && opts.mode === 'move') {
        await moveFileComments({ from: sourcePath, to: path.join(projectRoot, result.relPath), intoProject: projectRoot });
      }
      return result;
    },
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

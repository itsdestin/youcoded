// The ONE resolve-and-open path for a file mentioned in chat (filepath pill, SendUserFile
// card, App.tsx's auto-open via `openFilepath`): session list → the host's answer for that
// path → artifactify; bridges without that channel use the whole-project lookup.
//
// A click in chat ALWAYS opens the artifact viewer, NEVER Project View (artifacts rule).
import { useCallback } from 'react';
import { useArtifactStoreOptional } from '../state/ArtifactContext';
import { useCompactSurface } from '../state/compact-surface-context';
import type { ArtifactState } from '../state/artifact-tracker';
import type { ArtifactAction } from '../state/artifact-actions';
import type { ArtifactRecord } from '../../shared/artifacts/types';
import { findBestMatch, buildArtifactifyArgs } from '../components/filepath-match';
import { describeReadError } from '../components/artifact-views/read-error-copy';
import { isWatchedChat } from '../state/watch-state';
import { chatCopyFolder, watchedCopyPath } from '../utils/chat-shell';
import { getCapabilities } from '../platform';
import { hasProjectFiles, inFolder, lookUpProjectFile } from '../components/mesh/project-files';
import { originalFileName } from '../../shared/upload-name';
import { plainMessage } from '../utils/ipc-error';
import { attachedFile, showAttachedFile, type AttachedFile } from '../state/attached-file-store';
import { whenEditsSaved } from '../components/artifact-views/dirty-editor-guard';
import { requestPdfPage } from '../components/artifact-views/pdf-page-request';

export interface OpenFilepathCtx {
  state: ArtifactState;
  dispatch: (action: ArtifactAction) => void;
}

export interface OpenFilepathOptions {
  // Default true: open the drawer up front so a click answers at once. False (auto-open nobody
  // clicked): open only once a match is found, or it shows the file LIST; a miss does nothing.
  drawerOpensImmediately?: boolean;
  // The page a PDF citation asks for.
  page?: number;
  // Set by a message's own attachment chip: that message's time, so the version attached then is what opens.
  at?: number;
}

// Stale-tap guard: a slow lookup must not replace a file tapped later. Each TAP takes a
// per-session number. Auto-opens take none and yield to taps, never the reverse.
const BUSY_AFTER_MS = 300;
const latestTapBySession = new Map<string, number>();
const tapInFlightBySession = new Map<string, number>();
let tapSerial = 0;

// `copy`: this computer holds the file as it was attached to a message; `use`: open that rather than the path (nothing is there, or it has changed since that message).
type MeshCopy = { copy?: string; use?: boolean };
type HostAnswer =
  | ({ ok: true; artifact: ArtifactRecord } & MeshCopy)
  // searchedNearby / elsewhere: the host also looked beside this chat's files for a short path.
  | ({ ok: false; error: string; searchedNearby?: boolean; elsewhere?: string[] } & MeshCopy);
type HostLookup =
  | { kind: 'answer'; answer: HostAnswer }
  | { kind: 'no-channel' }            // this bridge cannot answer: use the older lookup
  | { kind: 'failed'; detail: string }; // the question was asked and did not come back

/**
* Ask the host which file this path names. 'no-channel' (use the older lookup) ONLY when the
* bridge lacks it: a `remote-unsupported` rejection, or Android resolving
* `not-implemented-on-mobile` as data. Any other rejection is reported as a failure: falling
* back would download the whole project list and then claim the file wasn't found.
*/
async function askHost(
  resolvePath: (projectRoot: string, filePath: string, sessionId?: string) => Promise<any>,
  cwd: string,
  path: string,
  sessionId?: string,
): Promise<HostLookup> {
  let res: any;
  try {
    res = sessionId ? await resolvePath(cwd, path, sessionId) : await resolvePath(cwd, path);
  } catch (err: any) {
    const detail = err?.message ? String(err.message) : String(err ?? '');
    return /^remote-unsupported\b/.test(detail) ? { kind: 'no-channel' } : { kind: 'failed', detail };
  }
  if (res?.ok === true && res.artifact && typeof res.artifact.id === 'string') {
    return { kind: 'answer', answer: { ok: true, artifact: res.artifact } };
  }
  if (res?.ok === false && res.error === 'not-implemented-on-mobile') return { kind: 'no-channel' };
  if (res?.ok === false && typeof res.error === 'string') {
    const elsewhere = Array.isArray(res.elsewhere) ? res.elsewhere.filter((p: unknown): p is string => typeof p === 'string' && p.length > 0) : [];
    return { kind: 'answer', answer: {
      ok: false, error: res.error,
      ...(typeof res.copy === 'string' ? { copy: res.copy, use: res.use === true } : {}),
      ...(res.searchedNearby === true ? { searchedNearby: true } : {}),
      ...(elsewhere.length > 0 ? { elsewhere } : {}),
    } };
  }
  // Unrecognisable answer: treat as no channel.
  return { kind: 'no-channel' };
}

/**
* Drawer note for a host refusal. Each sentence states only what the code proves; an unknown
* code is shown as sent.
*/
function describeRefusal(error: string, name: string): string {
  switch (error) {
    case 'not-found':
      return `Couldn’t open ${name} — no file exists at that path.`;
    case 'not-a-file':
      return `Couldn’t open ${name} — that path isn’t a file (folders can’t be opened here).`;
    case 'protected-path':
      return `Couldn’t open ${name}. ${describeReadError('protected-path')}`;
    case 'kept-on-computer':
      return `Couldn’t open ${name}. ${describeReadError('kept-on-computer')}`;
    case 'not-allowed':
      // Remote host only: the folder is not one it knows, so nothing in it is handed out.
      return `Couldn’t open ${name} from this device — this chat’s folder isn’t available to remote devices (it isn’t a saved project or the folder of an open chat on the computer).`;
    case 'outside-project':
      return `Couldn’t open ${name} from this device — it’s outside this chat’s project folder.`;
    default:
      return `Couldn’t open ${name}: ${error}`;
  }
}

// WHY the system's own opener (which shows a program or script in its folder and never runs it): the copy sits in the app's own data folder, not in any project.
// A phone or browser has no such opener: the app's own viewer reads the copy there.
async function openCopy(copy: string, failed: (message: string) => void, name: string): Promise<void> {
  if (!getCapabilities().openInOs) { showAttachedFile({ path: copy, name }); return; }
  const err = await window.claude.shell.openPath(copy);
  if (err) failed(`Couldn’t open ${name}: ${err}`);
}
/** Open the copy of an attached file, if this computer holds one that should be opened. WHY an empty folder for a watched or saved chat: nothing at `path` itself, which may be
 *  another device's, is then looked at. `at`: the message whose chip was tapped. A copy still on its way is waited for, with `busy` shown once the wait is felt. */
async function openAttachedCopy(path: string, o: { sessionId: string; root?: string; at?: number; failed: (message: string) => void; name: string; busy: () => void; wanted: () => boolean }): Promise<'opened' | 'none' | 'superseded'> {
  const resolvePath = (window.claude as any)?.artifacts?.resolvePath;
  if (typeof resolvePath !== 'function') return 'none';
  const slow = setTimeout(() => { if (o.wanted()) o.busy(); }, BUSY_AFTER_MS);
  try {
    let res: any;
    do {
      res = await Promise.resolve(resolvePath(o.root ?? '', path, o.sessionId, o.at)).catch(() => null /* benign: no copy to offer: the screen says what it always says */);
      if (!o.wanted()) return 'superseded';
      if (res?.arriving === true) o.busy();
    } while (res?.arriving === true);
    if (typeof res?.copy !== 'string' || res.use !== true) return 'none';
    await openCopy(res.copy, o.failed, o.name);
    return 'opened';
  } finally { clearTimeout(slow); }
}

export async function openFilepath(
  ctx: OpenFilepathCtx,
  sessionId: string,
  path: string,
  options?: OpenFilepathOptions
): Promise<void> {
  const { state } = ctx;
  const drawerOpensImmediately = options?.drawerOpensImmediately ?? true;
  // A chat another device runs: the path is THAT device's, so nothing here may look it up, record it or read it on this one (a same-named local file would be shown in its place).
  // A click shows this device's synced copy of it in the files panel, as a local chat's click does; without one the panel says plainly that this lives on the other device (SessionDrawer.tsx).
  // An auto-open nobody clicked does nothing.
  const name = originalFileName(path.replace(/[\\/]+$/, '')) || path;
  const watched = isWatchedChat(sessionId);
  const cwdNow = ctx.state.sessionCwd?.[sessionId];
  // a watched chat with a copy here: the file in the copy, and the copy's folder as this chat's folder
  let copyHere: { file: string; folder: string } | undefined;
  // The exception to the rule above: a file attached to a message, whose copy this computer holds. Asked first for a message's own chip (the panel's list would open the file
  // as it is now), and for a watched or saved chat, which has nothing else to open.
  if (drawerOpensImmediately && (watched || !cwdNow || options?.at !== undefined)) {
    // a saved chat being read has no files panel: its wait and its failure are said in the file popup
    const saved = sessionId.startsWith('preview:');
    const mine = ++tapSerial; latestTapBySession.set(sessionId, mine);
    let waiting = false;
    const popup: AttachedFile = { name };
    const failed = (message: string) => {
      if (saved) { showAttachedFile({ name, error: message, retry: () => void openFilepath(ctx, sessionId, path, options) }); return; }
      ctx.dispatch({ type: 'DRAWER_OPENED', sessionId }); ctx.dispatch({ type: 'PILL_RESOLVE_FAILED', sessionId, message });
    };
    const busy = () => {
      if (waiting) return;
      waiting = true;
      if (saved) { showAttachedFile(popup); return; }
      ctx.dispatch({ type: 'DRAWER_OPENED', sessionId }); ctx.dispatch({ type: 'PILL_ERROR_CLEARED', sessionId }); ctx.dispatch({ type: 'PILL_RESOLVE_STARTED', sessionId, name });
    };
    // closing the popup, or tapping another file, gives this one up
    const wanted = () => latestTapBySession.get(sessionId) === mine && (!saved || !waiting || attachedFile() === popup);
    const did = await openAttachedCopy(path, { sessionId, root: watched ? '' : cwdNow, at: options?.at, failed, name, busy, wanted });
    if (did === 'superseded') return;
    if (waiting && !saved) ctx.dispatch({ type: 'PILL_ERROR_CLEARED', sessionId });
    // the popup either shows the file now, or has nothing more to say
    if (did === 'opened') { if (attachedFile() === popup) showAttachedFile(null); return; }
    if (saved) { failed(`Couldn’t open ${name}.`); return; }
    if (watched) {
      const here = await watchedCopyPath(sessionId, path);
      if (!wanted() || here === 'missing') return;
      const folder = chatCopyFolder(sessionId);
      if (here && folder) copyHere = { file: here, folder };
    }
  }
  if (watched && !copyHere) { if (drawerOpensImmediately) ctx.dispatch({ type: 'DRAWER_OPENED', sessionId }); return; }
  if (copyHere) path = copyHere.file;

  let token: number;
  if (drawerOpensImmediately) {
    token = ++tapSerial;
    latestTapBySession.set(sessionId, token);
    tapInFlightBySession.set(sessionId, token);
  } else {
    // An auto-open yields to a tap in progress.
    if (tapInFlightBySession.has(sessionId)) return;
    token = latestTapBySession.get(sessionId) ?? 0;
  }
  const isCurrent = () => (latestTapBySession.get(sessionId) ?? 0) === token;
  // Every dispatch goes through this, so a superseded lookup cannot touch the drawer.
  const dispatch = (action: ArtifactAction) => {
    if (!isCurrent()) return;
    // Asked before the file is shown, so its viewer opens straight at the page.
    if (action.type === 'ACTIVE_ARTIFACT_SET' && options?.page) requestPdfPage(action.artifactId, options.page);
    ctx.dispatch(action);
  };

  // `why` is only what is actually known. Most failures never checked whether the file exists,
  // so none may say "wasn't found".
  const failed = (why?: string) => {
    if (!drawerOpensImmediately) return; // deferred mode: silent no-op, nothing was ever shown
    dispatch({
      type: 'PILL_RESOLVE_FAILED',
      sessionId,
      message: why ? `Couldn’t open ${name} — ${why}` : `Couldn’t open ${name}.`,
    });
  };

  try {
    // Open the drawer first, showing "Opening <name>…", so the click answers at once and a
    // failure does not sit beside "Nothing here yet".
    if (drawerOpensImmediately) {
      dispatch({ type: 'DRAWER_OPENED', sessionId });
      dispatch({ type: 'PILL_ERROR_CLEARED', sessionId });
      dispatch({ type: 'PILL_RESOLVE_STARTED', sessionId, name });
    }
    const failWith = (message: string) => {
      if (!drawerOpensImmediately) return; // deferred mode: silent no-op, nothing was ever shown
      dispatch({ type: 'PILL_RESOLVE_FAILED', sessionId, message });
    };
    // Show a record that may not be in the session's list yet.
    const show = (artifact: ArtifactRecord) => {
      if (!drawerOpensImmediately) dispatch({ type: 'DRAWER_OPENED', sessionId });
      dispatch({ type: 'SESSION_ARTIFACT_UPSERTED', sessionId, artifact });
      // An Office edit open in the panel saves first.
      whenEditsSaved(() => dispatch({ type: 'ACTIVE_ARTIFACT_SET', sessionId, artifactId: artifact.id }));
    };

    // 1. In the session's live list? findBestMatch prefers an exact path. Always pass cwd to it:
    //    full paths are compared, so a same-named file elsewhere never opens instead.
    const cwd = copyHere?.folder ?? state.sessionCwd?.[sessionId];
    const sessMatch = findBestMatch(state.sessionArtifacts[sessionId] ?? [], path, cwd);
    if (sessMatch) {
      if (!drawerOpensImmediately) dispatch({ type: 'DRAWER_OPENED', sessionId });
      whenEditsSaved(() => dispatch({ type: 'ACTIVE_ARTIFACT_SET', sessionId, artifactId: sessMatch.id }));
      return;
    }

    // Nothing matched: ARTIFACTIFY, the only path that persists a new record.
    // `unrecordable` is what is known about a path that cannot be
    // recorded. Without a root there is nothing to resolve.
    if (!cwd) { failed('YouCoded doesn’t know which folder this conversation is in.'); return; }
    const folder: string = cwd;

    // `target` is the file to record when it is not the tapped text (the absolute location the
    // host found). Returns the selected id, or null.
    const artifactify = async (unrecordable?: string, target: string = path): Promise<string | null> => {
      const args = buildArtifactifyArgs(target, folder);
      // Null only for a `~` path: the renderer has no home directory.
      if (!args) { failed(unrecordable ?? 'paths that start with ~ can’t be opened from chat yet.'); return null; }
      const recorded = await (window.claude as any).artifacts.appendVersion(folder, sessionId, args);
      if (!isCurrent()) return null;
      // Refused (a folder or device, or a private file over remote access): nothing was recorded.
      if (typeof recorded?.error === 'string') { failWith(describeRefusal(recorded.error, name)); return null; }
      const refreshed = await (window.claude as any).artifacts.listSession(sessionId, folder);
      if (!isCurrent()) return null;
      let selected: string | null = null;
      if (refreshed?.ok && Array.isArray(refreshed.artifacts)) {
        // The folder is required, or a same-named file elsewhere could open instead.
        const added = findBestMatch(refreshed.artifacts as ArtifactRecord[], target, folder);
        if (added) {
          // Deferred mode holds this back too: loading without a match reveals the list.
          if (!drawerOpensImmediately) dispatch({ type: 'DRAWER_OPENED', sessionId });
          dispatch({ type: 'SESSION_ARTIFACTS_LOADED', sessionId, artifacts: refreshed.artifacts });
          whenEditsSaved(() => dispatch({ type: 'ACTIVE_ARTIFACT_SET', sessionId, artifactId: added.id }));
          selected = added.id;
        } else if (drawerOpensImmediately) {
          dispatch({ type: 'SESSION_ARTIFACTS_LOADED', sessionId, artifacts: refreshed.artifacts });
        }
      }
      // Recorded but not listed back: nothing more is known.
      if (!selected) failed();
      return selected;
    };

    // Open the ONE file the host found elsewhere, as a tap on its full path would.
    const openFoundElsewhere = async (abs: string): Promise<void> => {
      const resolvePath = (window.claude as any)?.artifacts?.resolvePath;
      const again: HostLookup = await askHost(resolvePath, folder, abs);
      if (!isCurrent()) return;
      const second = again.kind === 'answer' ? again.answer : null;
      if (second?.ok) {
        show(second.artifact);
      } else if (second && second.error === 'outside-project' && getCapabilities().projectWrites) {
        await artifactify(undefined, abs);
      } else {
        // The second look is the truth now.
        failWith(second ? describeRefusal(second.error, name)
          : again.kind === 'failed' && again.detail ? `Couldn’t open ${name}: ${again.detail}` : `Couldn’t open ${name}.`);
      }
    };

    // WHY recorded straight away: the copy's own list is read again when its panel first appears, which would drop a file only looked up
    if (copyHere) { await artifactify(); return; }

    // A large file of this project that is not on this device yet: its screen offers the download.
    const away = hasProjectFiles() ? await lookUpProjectFile(folder, path) : undefined;
    if (!isCurrent()) return;
    if (away && !away.file.hasOld) {
      // Beside the chat's folder, but in the same project: named by where it is.
      const rel = inFolder(folder, away.absolute);
      show({ id: rel ?? away.absolute, path: rel ?? away.absolute, kind: rel ? 'internal' : 'external', absolutePath: rel ? null : away.absolute, lastModified: '', status: 'active', versions: [], comments: [], tags: [], discovered: true } as ArtifactRecord);
      return;
    }

    try {
      // 2. Ask the host about THIS path, rather than downloading the whole project list (large over
      //    remote) and then needing a write a phone cannot make. No `await` when the method is
      //    missing, so the older lookup starts in the same tick.
      const resolvePath = (window.claude as any)?.artifacts?.resolvePath;
      const lookup: HostLookup = typeof resolvePath === 'function'
        // sessionId only on a tap: it lets the host look beside this chat's files, a guess an
        // auto-open must not act on.
        ? await askHost(resolvePath, folder, path, drawerOpensImmediately ? sessionId : undefined)
        : { kind: 'no-channel' };
      if (!isCurrent()) return;
      if (lookup.kind === 'failed') {
        failWith(lookup.detail ? `Couldn’t open ${name}: ${lookup.detail}` : `Couldn’t open ${name}.`);
        return;
      }
      if (lookup.kind === 'answer') {
        const answer = lookup.answer;
        if (answer.copy && answer.use && drawerOpensImmediately) {
          await openCopy(answer.copy, failWith, name);
          dispatch({ type: 'PILL_ERROR_CLEARED', sessionId });
          return;
        }
        if (answer.ok) {
          // Deferred mode never selects a discovered (ephemeral) record; see step 3.
          if (drawerOpensImmediately || !answer.artifact.discovered) { show(answer.artifact); return; }
          // Deferred + discovered: record it first; a read-only screen cannot, so stay silent.
          if (!getCapabilities().projectWrites) return;
          await artifactify();
          return;
        }
        // Outside the folder a desktop still records and opens it; a read-only device is told.
        if (answer.error === 'outside-project' && getCapabilities().projectWrites) {
          // A `~/` path cannot be recorded: say what the host established, not "not found".
          await artifactify(`Couldn’t open ${name} — it’s outside this chat’s project folder, and a path starting with ~ can’t be opened from outside the folder.`);
          return;
        }
        if (answer.error === 'not-found' && answer.elsewhere?.length === 1 && drawerOpensImmediately) {
          await openFoundElsewhere(answer.elsewhere[0]);
          return;
        }
        if (answer.error === 'not-found' && (answer.elsewhere?.length ?? 0) > 1) {
          // Never guess between two real files.
          failWith(`Couldn’t open ${name} — this chat has files named that in more than one folder:\n${answer.elsewhere!.join('\n')}`);
          return;
        }
        if (answer.error === 'not-found' && answer.searchedNearby) {
          failWith(`Couldn’t open ${name} — it isn’t in this chat’s folder (${folder}) or next to the other files this chat worked on.`);
          return;
        }
        failWith(describeRefusal(answer.error, name));
        return;
      }

      // 3. No host lookup: resolve against the whole project. Sidecar (listProject, cheap) first;
      //    the listAllFiles disk walk (seconds on a big project) only on a miss.
      const projRes = await (window.claude as any).artifacts.listProject(folder);
      if (!isCurrent()) return;
      const trackedList: ArtifactRecord[] = projRes?.ok ? (projRes.artifacts ?? []) : [];
      let projMatch: ArtifactRecord | undefined = findBestMatch(trackedList, path, folder);
      // Deferred mode must not select an ephemeral record from the disk scan: a concurrent
      // listSession refresh replaces the session list, drops that id, and force-opens the file
      // list. It artifactifies instead (persisted). Cost: a `~/` path opens nothing there.
      if (!projMatch && drawerOpensImmediately) {
        const filesRes = await (window.claude as any).artifacts.listAllFiles(folder);
        if (!isCurrent()) return;
        const filesList: ArtifactRecord[] = filesRes?.ok ? (filesRes.files ?? []) : [];
        projMatch = findBestMatch(filesList, path, folder);
      }
      if (projMatch) { show(projMatch); return; }

      // 4. Nothing matched: artifactify.
      await artifactify();
    } catch (e) {
      // A bridge call failed: name the reason.
      failed(plainMessage(e, 'something went wrong while looking for it.'));
    }
  } finally {
    // Auto-opens may run again, unless a newer tap has taken over.
    if (drawerOpensImmediately && tapInFlightBySession.get(sessionId) === token) {
      tapInFlightBySession.delete(sessionId);
    }
  }
}

export function useOpenFilepath(sessionId: string): (path: string, options?: OpenFilepathOptions) => Promise<void> {
  // Optional: the buddy window and sandbox have no ArtifactProvider (click is a no-op). Read
  // the store at click time, so file pills do not redraw on every artifact change.
  const store = useArtifactStoreOptional();
  const onOpenFile = useCompactSurface()?.onOpenFile;
  return useCallback(async (path: string, options?: OpenFilepathOptions) => {
    if (!store) return;
    if (options?.drawerOpensImmediately !== false) onOpenFile?.();
    await openFilepath({ state: store.getState(), dispatch: store.dispatch }, sessionId, path, options);
  }, [store, sessionId, onOpenFile]);
}

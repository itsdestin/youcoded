// Views and edits one artifact; shared by SessionDrawer and ProjectView so the edit and
// conflict-detection logic exists once.
import { featureWorks } from '../../feature-gate';
import { BigViewer } from '../mesh/BigFile';
import { useProjectFile, useGetOnOpen } from '../mesh/project-files';
import { announceFailed } from '../../utils/announce';
import { openFile } from '../../utils/open-file';
import { plainMessage } from '../../utils/ipc-error';
import { lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, forwardRef, useImperativeHandle, Suspense } from 'react';
import { getViewer, getEditViewer, rendersFromBytesOnly, isTextContentViewer, isCodeEditorViewer, isCommentableBinaryViewer } from './RendererRegistry';
import { PartialFileBanner, OlderEncodingBanner } from './PartialFileBanner';
import { useMeasuredHeight } from '../../hooks/use-measured-height';
import { canEditArtifact, confirmMessage, draftFileStatus, absoluteArtifactPath } from './edit-permission';
import { FileVersionsDialog } from './FileVersionsDialog';
import { getCapabilities } from '../../platform';
import { ViewerErrorBoundary } from './ViewerErrorBoundary';
import { FileReloadContext } from './useArtifactBytes';
import { toLf, withLineEndings } from './line-endings';
import type { ArtifactRecord } from '../../../shared/artifacts/types';
import { editTier, EDIT_MAX_BYTES } from '../../../shared/artifacts/editable-path-policy';
import { canonicalize } from '../../../shared/artifacts/canonicalize';
import { DiskConflictNotice } from './DiskConflictNotice';
import { LoadingState, ErrorState } from '../ui/states';
import { Button, Callout, FieldError } from '../ui';
import { CenterLoading } from './BinaryContent';
import { RemoteFileCard } from './RemoteFileCard';
import { describeReadError } from './read-error-copy';
import { isRemoteMode } from '../../platform';
// Reading mode (default) vs Comments mode (the comment panel). Each host draws its own
// Comments button and calls toggleComments().
import { CommentsActionsInPaneContext, CommentsCloseContext } from '../comments/CommentsPaneFrame';
import { CodeCommentsRail } from '../comments/CodeCommentsRail';
import { CodeCommentPopover } from '../comments/CodeCommentPopover';
import { requestThreadAgain } from '../comments/CommentsMargin';
import { useDocComments } from '../../state/doc-comments-store';
import { ChatOriginContext } from '../../utils/chat-shell';
import { commentTargetFor } from '../comments/comment-target';
import { useNarrowByRef } from '../../hooks/use-container-narrow';
// Comments mode needs more width than the drawer's default. The optional variants no-op
// when there is no ArtifactProvider (tests), where the plain hooks would throw.
import { useArtifactSelectorOptional, useArtifactDispatchOptional } from '../../state/ArtifactContext';

import { openEditorSearch, revealLineIn } from './cm/editor-registry';
import { draftKey, stashDraft, takeDraft, clearDraft, settleDraft, rememberDraft, fingerprint } from './draft-store';
import { ScreenMark } from '../../shoot-mode';
import { isOfficeEditable } from '../office/office-files';
import { preloadPhoneEditor, useOfficeAvailable } from '../office/office-availability';
import { flushOffice, useSaveState } from '../office/office-store';
import { holdUnsavedEditor } from '../../state/unsaved-editors';
import { formatBytes } from '../../../shared/format-bytes';
// Office files edit in the Office editor; lazy, so its code loads only on Edit.
const OfficeInlineEditor = lazy(() => import('../office/OfficeInlineEditor').then((m) => ({ default: m.OfficeInlineEditor })));

// The real save failure: specific when the cause is known, the raw error string when not.
function saveErrorMessage(res: any): string {
  const err = res?.error;
  if (err === 'protected-path') {
    return 'This file is protected and cannot be edited in YouCoded — paths under .git, .youcoded, and credential folders can change what runs on your machine.';
  }
  if (err === 'needs-confirm') {
    return 'Editing this file needs an explicit confirmation. Leave and re-enter edit mode to confirm.';
  }
  // A `../` record refused at save time says the same as when it is opened.
  if (err === 'outside-projects' || err === 'not-in-home-project' || err === 'record-unreadable') return describeReadError(err, res?.code);
  if (err === 'not-writable') return 'Not saved: this file can’t be changed. It may be locked as read-only. Copy your text before closing.';
  if (err === 'artifact-not-found') {
    return res.folderMissing
      ? 'Not saved: the folder this file was in was moved or deleted. Copy your text before closing.'
      : 'Not saved: YouCoded couldn’t find where this file belongs. Copy your text before closing.';
  }
  return `Save failed: ${String(err ?? 'unknown error')}`;
}

/**
 * Saves a parked draft from the refused-quit prompt through the editor's own save path, with
 * the draft's base token. With no token it reports a conflict rather than saving blind;
 * `force` (Save anyway, confirmed) overwrites. Success clears the draft.
 */
/** A paired screen may change files, but the earlier-versions list and Restore are not opened to it. */
const canSeeVersions = (): boolean => getCapabilities().projectWrites && featureWorks('file-versions');

export async function saveParkedDraft(p: {
  projectRoot: string; projectId: string; projectName: string; artifact: ArtifactRecord; sessionId: string;
  draft: string; baseMtimeMs: number | null; resolvedPath?: string | null; force?: boolean; confirmed?: boolean;
}): Promise<import('../../state/unsaved-editors').ParkedSaveResult> {
  // The write tier is judged on the RESOLVED path (a link may lead into a settings folder);
  // a settings file asks first, inline.
  const abs = p.resolvedPath ?? absoluteArtifactPath(p.projectRoot, p.artifact);
  const needsConfirm = editTier(canonicalize(abs, null)) === 'needs-confirm';
  if (needsConfirm && !p.confirmed) return { needsConfirm: true };
  if (!p.force && p.baseMtimeMs === null) return { conflict: true, unknown: true };
  const opts: { baseMtimeMs?: number; confirmed?: boolean } = {};
  if (!p.force && p.baseMtimeMs !== null) opts.baseMtimeMs = p.baseMtimeMs;
  if (needsConfirm) opts.confirmed = true;
  let res: any;
  try {
    res = await window.claude.artifacts.save(p.projectRoot, p.projectId, p.projectName, p.artifact.id, p.draft, p.sessionId, opts);
  } catch (e) {
    return { error: `Save failed: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (res && res.ok) { clearDraft(draftKey(p.projectRoot, p.artifact.id)); return { ok: true }; }
  if (res && res.error === 'conflict') return { conflict: true };
  // needs-confirm asks inline; protected-path offers Discard only.
  if (res && res.error === 'needs-confirm') return { needsConfirm: true };
  if (res && res.error === 'protected-path') return { protected: true };
  return { error: saveErrorMessage(res) };
}

// Lets an outer chrome (the SessionDrawer header) drive edit mode while this component keeps
// the edit/save/conflict logic. Paired with onEditStateChange so the header re-renders.
export interface ActiveArtifactHandle {
  isEditable: boolean;
  editing: boolean;
  /** True when edit mode holds changes not yet on disk — hosts must gate
   * selection/close behind the unsaved-changes prompt when set */
  dirty: boolean;
  /** Office files save themselves as you edit: hosts show one "Done" instead of
   *  Save + Cancel, and saveEdit/cancelEdit both just leave edit mode. */
  autosaves: boolean;
  startEdit(): void;
  /** Resolves true when the save landed — false means the pane is showing a
   * conflict or error and the caller should NOT proceed with navigation. */
  saveEdit(): Promise<boolean>;
  cancelEdit(): void;
  /** Route find-in-document to CodeMirror's search panel (its DOM is virtualized, so
   *  ContentFindBar misses off-screen matches). Returns true when handled. */
  openFind(): boolean;
  /** Scroll the code editor to a 1-indexed line (search jump-to-hit).
   * Retries briefly — the lazy CM6 chunk may still be mounting when a search
   * result opens a file. No-op for non-code viewers. */
  revealLine(line: number): void;
  /** Switch between Reading and Comments mode; paired with onCommentsStateChange. */
  toggleComments(): void;
  /** The "Earlier versions" list; offered only when onEditStateChange says `versions`. */
  openVersions(): void;
  /** Leave Comments and shrink an expanded panel, so a message just sent is in view. */
  showChat(): void;
}

/** What the host header needs to draw the Comments button. */
export interface CommentsHeaderState {
  /** False on viewers with no text to anchor to (images, PDFs…) and while editing. */
  available: boolean;
  active: boolean;
  count: number;
  /** The full comment column is on screen — Comments mode AND wide enough
   *  for the margin (not collapsed to its marker rail). */
  paneVisible: boolean;
  /** Where the comment cards sit, measured from this view's right edge: `actionsRight`/
   *  `actionsWidth` line the floating actions up with the cards; `paneLeft` is the pane's
   *  outer left edge, so Comments/Edit can clear it. */
  actionsRight: number;
  actionsWidth: number;
  paneLeft: number;
  /** Bottom of the host's positioning box to 8px above the pane's bottom edge, so floating
   *  actions keep the cards' inset from a rounded border. */
  actionsBottom: number;
}

/** Metadata from the artifacts:get response that content alone cannot carry —
 * hosts thread it through so the pane can route binary files and render the
 * too-large notice instead of a blank viewer. */
export interface ArtifactContentInfo {
  binary?: boolean;
  /** Content is only the first EDIT_MAX_BYTES of a larger file (drives the partial-view
   *  banner). Does not gate saving; size does. */
  truncated?: boolean;
  sizeBytes?: number;
  /** The file is not UTF-8: shown, never editable, or a save would replace its bytes. */
  olderEncoding?: boolean;
  /** A password or key file, or a link to one: no draft of it is stored. */
  secret?: boolean;
  /** Where the host judged a `../` record to be. The record stays relative until repaired,
   *  and byte viewers read by absolute path, so they use this. */
  resolvedPath?: string;
}

/** Read lifecycle of the artifact's content, so `content === null` is never read as "gone"
 * while loading, and a read error never shows as a deleted file.
 *  - loading: artifacts:get in flight
 *  - ready:   resolved (content may still be null for binary files)
 *  - missing: the read returned orphan:true
 *  - error:   the read failed; show the real error */
export type ArtifactContentState =
  | { phase: 'loading' }
  | { phase: 'ready' }
  | { phase: 'missing' }
  // `code` is the handler's error code; `sizeBytes` comes with 'too-large' over remote access so
  // RemoteFileCard can offer Download. `resolvedPath` is the file that Download asks for.
  | { phase: 'error'; message: string; code?: string; sizeBytes?: number; resolvedPath?: string };

export interface ActiveArtifactViewProps {
  artifact: ArtifactRecord;
  content: string | null;
  contentInfo?: ArtifactContentInfo | null;
  /** Read state. Omitted = null content is treated as missing. */
  contentState?: ArtifactContentState;
  /** Re-runs the failed read — wired to the error state's Retry button. */
  onRetryRead?: () => void;
  /** An earlier version was put back: the host's file list is out of date. */
  onRestored?: () => void;
  /** Hand a whole artifacts:get response back to the host, so text and its facts (size,
   *  truncation) update together. */
  onDiskRead?: (res: any) => void;
  projectRoot: string;
  projectId: string;
  projectName: string;
  sessionId: string;
  onContentChange: (content: string | null) => void;
  // Fires whenever editability / edit-mode changes so the host header can update.
  /** `banner`: a bar floats over the bottom of the file, so the host lifts its own floating buttons. */
  onEditStateChange?: (s: { isEditable: boolean; editing: boolean; autosaves?: boolean; versions?: boolean; banner?: boolean; bannerHeight?: number }) => void;
  /** Fires when the Comments button's state changes; the host draws the
   *  button (and the floating actions, unless commentsActionsInPane). */
  onCommentsStateChange?: (s: CommentsHeaderState) => void;
  /** For a host with no floating button cluster: Ask Your Assistant floats inside the comment
   *  panel, and `beforeAsk` runs before it sends. */
  commentsActionsInPane?: React.ContextType<typeof CommentsActionsInPaneContext>;
  /** Host's Ctrl+F bar is open — forwarded so a viewer can move its own floating
   *  controls out from under it. */
  findBarOpen?: boolean;
}

export const ActiveArtifactView = forwardRef<ActiveArtifactHandle, ActiveArtifactViewProps>(function ActiveArtifactView({
  artifact, content, contentInfo, contentState, onRetryRead, onRestored, projectRoot, projectId, projectName, sessionId, onContentChange, onDiskRead,
  onEditStateChange, onCommentsStateChange, commentsActionsInPane, findBarOpen = false,
}, ref) {
  // A caller without contentState treats null content as missing.
  const readState: ArtifactContentState = contentState
    ?? (content === null ? { phase: 'missing' } : { phase: 'ready' });
  const absolutePath = contentInfo?.resolvedPath ?? absoluteArtifactPath(projectRoot, artifact);
  // A large file of a synced project that is not here yet. With an older version here, that one opens as usual.
  const meshFile = useProjectFile(projectRoot, artifact.kind === 'internal' ? artifact.path : artifact.absolutePath);
  const notHere = meshFile && !meshFile.hasOld ? meshFile : undefined;
  useGetOnOpen(notHere, `${projectRoot}\0${artifact.path}`);
  // Once it has arrived, read it.
  const wasNotHere = useRef<string | null>(null);
  useEffect(() => {
    if (!notHere && wasNotHere.current === artifact.path) onRetryRead?.();
    wasNotHere.current = notHere ? artifact.path : null;
  }, [notHere, artifact.path, onRetryRead]);

  // Mirror of main's write policy, only to hide the Edit button; main enforces it on
  // artifacts:save (after resolving symlinks, so a miss here is still rejected).
  const tier = editTier(canonicalize(absolutePath, null));
  // Any text file is editable. The four conditions live in edit-permission.ts so the button,
  // entering edit mode, restoring a stashed draft and saving cannot disagree.
  // Office files are not text: the Office editor saves them itself, so no draft machinery
  // applies. Only where the Office add-on is installed; the namespace exists on remote and
  // the phone too.
  const officeAvailable = useOfficeAvailable();
  const office = isOfficeEditable(artifact.path) && officeAvailable;
  useEffect(() => { if (office) preloadPhoneEditor(artifact.path); }, [office, artifact.path]);
  const isEditable = office ? tier !== 'denied' : canEditArtifact(contentInfo, content, tier);
  const [versionsOpen, setVersionsOpen] = useState(false);
  useEffect(() => { setVersionsOpen(false); }, [artifact.id, projectRoot]);

  // Edit state is owned here so the conflict banner can read and reset it.
  const [editing, setEditing] = useState(false);
  // Drafts are LF; `base` is what they are compared with (line-endings.ts).
  const [draft, setDraft] = useState(() => toLf(content ?? ''));
  const base = useMemo(() => (content === null ? null : toLf(content)), [content]);
  // Holds the on-disk version when a concurrent write is detected.
  const [conflict, setConflict] = useState<{ disk: string } | null>(null);
  // Save failures shown to the user.
  const [saveError, setSaveError] = useState<string | null>(null);
  // Concurrency token from artifacts:get, sent back as baseMtimeMs so a save over a changed
  // file is rejected. null = no token yet.
  // WHY: cleanup must retain the outgoing file's tokens, not a new selection's.
  const mtimeRef = useMemo(() => ({ current: null as number | null }), [artifact.id, projectRoot, artifact.path]);
  // WHY: a watcher may read newer disk metadata; recovery must keep the draft's original base.
  const recoveryBaseRef = useMemo(() => ({ current: null as number | null }), [artifact.id, projectRoot, artifact.path]);
  // Set only for a restored draft whose file has changed since: it stays flagged until the person decides.
  const staleBaseRef = useMemo(() => ({ current: null as string | null }), [artifact.id, projectRoot, artifact.path]);
  const rootRef = useRef<HTMLDivElement>(null);
  // Mirrors for the unmount stash, which must read CURRENT values. The host clears content
  // before committing a selection switch, so each selection (and path, for a same-ID rename)
  // keeps its own snapshot and cleanup still sees its dirty draft.
  const stateRef = useMemo(() => ({ current: { editing: false, draft: '', content: null as string | null,
                            contentInfo: null as ArtifactContentInfo | null | undefined } }), [artifact.id, projectRoot, artifact.path]);
  useLayoutEffect(() => {
    stateRef.current = { editing, draft, content, contentInfo };
  });
  // Each selection/read lifecycle owns its own deliveries, including an A→B→A round trip.
  const readScope = useRef({ active: false });
  useLayoutEffect(() => {
    const scope = { active: true };
    readScope.current = scope;
    return () => { scope.active = false; };
  }, [artifact.id, projectRoot, artifact.path, onDiskRead]);
  // A stashed draft waits for content before re-entering edit mode; earlier, the draft-reset
  // effect would overwrite it.
  const pendingRestoreRef = useRef<ReturnType<typeof takeDraft>>(undefined);
  const firstRunRef = useRef(true);

  // A restored draft goes back into the editor, with the conflict notice if the file is no longer the one it was typed over.
  const applyDraft = (pending: NonNullable<ReturnType<typeof takeDraft>>, disk: string) => {
    setDraft(toLf(pending.draft));
    mtimeRef.current = pending.mtimeMs;
    recoveryBaseRef.current = pending.mtimeMs;
    const changed = pending.base !== undefined && pending.base !== fingerprint(toLf(disk)) && toLf(pending.draft) !== toLf(disk);
    staleBaseRef.current = changed ? pending.base! : null;
    if (changed) setConflict({ disk });
    setEditing(true);
  };

  // Reset draft when content reloads from disk (e.g. artifact selection changes)
  useEffect(() => {
    setDraft(base ?? '');
    setConflict(null);
    // Hand a stashed draft (draft-store.ts) back once real content has resolved.
    const pending = pendingRestoreRef.current;
    // Never re-enter edit mode on a file we could not save: the stash would bypass the
    // hidden Edit button.
    if (pending && content !== null && canEditArtifact(contentInfo, content, tier)) {
      pendingRestoreRef.current = undefined;
      applyDraft(pending, content);
      settleDraft(draftKey(projectRoot, artifact.id), true); // back in the editor
    } else if (pending && content !== null) {
      // Can't be edited any more: the draft stays parked (and listed), never dropped.
      pendingRestoreRef.current = undefined;
      settleDraft(draftKey(projectRoot, artifact.id), false);
    }
  }, [content, artifact.id]);

  // Leave edit mode on a file switch: the host nulls content before re-reading, and a save
  // clicked in that gap would write an empty draft over the file.
  useEffect(() => {
    setEditing(false);
    setSaveError(null);
    mtimeRef.current = null; // token belongs to the previous file
    recoveryBaseRef.current = null;
    const key = draftKey(projectRoot, artifact.id);
    pendingRestoreRef.current = takeDraft(key);
    // On first mount content may already be resolved and the content effect will not run
    // again, so restore now. On a switch, content is still the previous file's: the content
    // effect applies the draft when the right bytes land.
    if (firstRunRef.current) {
      firstRunRef.current = false;
      const pending = pendingRestoreRef.current;
      if (pending && stateRef.current.content !== null
          && canEditArtifact(stateRef.current.contentInfo, stateRef.current.content, tier)) {
        pendingRestoreRef.current = undefined;
        applyDraft(pending, stateRef.current.content);
        settleDraft(key, true);
      }
    }
    return () => {
      // Switched away (or unmounted) before a taken draft could be applied: it stays parked.
      if (pendingRestoreRef.current) { pendingRestoreRef.current = undefined; settleDraft(key, false); }
      // Unmounting while dirty stashes the draft, so unguarded layout changes keep it.
      const cur = stateRef.current;
      if (cur.editing && cur.content !== null && cur.draft !== toLf(cur.content)) {
        // Listed in the refused-quit prompt by file name only.
        const draftText = cur.draft;
        const fileText = withLineEndings(draftText, cur.content);
        const baseMtimeMs = recoveryBaseRef.current;
        const resolvedPath = cur.contentInfo?.resolvedPath ?? null;
        stashDraft(key, {
          draft: draftText, mtimeMs: staleBaseRef.current === null ? baseMtimeMs : null,
          secret: cur.contentInfo?.secret,
          path: resolvedPath ?? absoluteArtifactPath(projectRoot, artifact),
          base: staleBaseRef.current ?? fingerprint(toLf(cur.content)),
          name: artifact.path.split(/[\\/]/).pop() || artifact.path,
          available: () => draftFileStatus(projectRoot, artifact),
          save: (o) => saveParkedDraft({ projectRoot, projectId, projectName, artifact, sessionId, draft: fileText, baseMtimeMs: staleBaseRef.current === null ? baseMtimeMs : null, resolvedPath, ...o }),
        });
      }
    };
  }, [artifact.id, projectRoot, artifact.path]);

  // On-disk changes, in read or edit mode: a clean viewer refetches silently; a dirty editor
  // gets the conflict banner. `by` is ignored: a 'user' save from another window is the same.
  const dirty = editing && base !== null && draft !== base;
  const changeDraft = useCallback((value: string) => {
    setDraft(value);
    const key = draftKey(projectRoot, artifact.id);
    if (value === base) clearDraft(key);
    else rememberDraft(key, { draft: value, mtimeMs: recoveryBaseRef.current, path: absolutePath, secret: contentInfo?.secret,
      base: staleBaseRef.current ?? (base === null ? undefined : fingerprint(base)), name: artifact.path.split(/[\\/]/).pop() });
  }, [projectRoot, artifact.id, artifact.path, absolutePath, contentInfo?.secret, base]);
  // A ref, so the watcher subscribes once per file instead of on every keystroke, and still
  // sees the current dirty state when a disk reply arrives.
  // "Load the whole file" is remembered for this file: every later read asks for all of it, or a
  // change on disk would cut it back to the first part.
  const wholeFileRef = useRef<string | null>(null);
  const fileKey = `${projectRoot}\0${artifact.id}`;
  const readDisk = useCallback((): Promise<any> => (wholeFileRef.current === fileKey
    ? window.claude.artifacts.get(projectRoot, artifact.id, { full: true })
    : window.claude.artifacts.get(projectRoot, artifact.id)), [fileKey, projectRoot, artifact.id]);
  const watchRef = useRef({ dirty, draft, content, onContentChange, onDiskRead, onRetryRead });
  const [fileChanges, setFileChanges] = useState(0);
  watchRef.current = { dirty, draft, content, onContentChange, onDiskRead, onRetryRead };
  useEffect(() => {
    const scope = readScope.current;
    // artifacts.onChanged is optional — gracefully skip if IPC not wired yet
    let removedCheck: ReturnType<typeof setTimeout> | undefined;
    const unsubFn = window.claude.artifacts?.onChanged?.((evt: any) => {
      if (!scope.active || evt.projectRoot !== projectRoot || evt.artifactId !== artifact.id) return;
      clearTimeout(removedCheck);
      // Some programs save by removing and re-adding: look a moment later before calling it gone.
      // A 'user' removal drops only the list entry, and pictures and Office files read themselves.
      if (evt.kind === 'remove') {
        if (evt.by !== 'user' && !rendersFromBytesOnly(artifact.path)) removedCheck = setTimeout(() => refresh(true), 300);
        return;
      }
      refresh(false);
    });
    function refresh(removed: boolean) {
      if (!scope.active) return;
      setFileChanges((n) => n + 1);
      // These render from their own bytes. artifacts:get would set an image's content to ''
      // and make it look like an editable text file.
      if (rendersFromBytesOnly(artifact.path)) return;
      readDisk().then((res: any) => {
        if (!scope.active || !res || !res.ok) return;
        if (res.orphan) {
          // Re-run the host's read, which says the file is gone. Never over unsaved typing.
          const { dirty, onRetryRead } = watchRef.current;
          if (removed && !dirty) { setEditing(false); onRetryRead?.(); }
          return;
        }
        // Read state on DELIVERY: typing may have started. Advancing the base text/token
        // would erase that draft; metadata still travels (truncation blocks saving).
        const { dirty, draft, content, onContentChange, onDiskRead } = watchRef.current;
        const disk = res.content ?? '';
        if (dirty) {
          if (onDiskRead) onDiskRead({ ...res, content });
          if (disk === content) {
            // Only read or touched: not a conflict. Take the new token or the next Save reports one.
            if (typeof res.mtimeMs === 'number') { mtimeRef.current = res.mtimeMs; recoveryBaseRef.current = res.mtimeMs; }
          } else if (toLf(disk) !== draft) setConflict({ disk });
        } else {
          if (typeof res.mtimeMs === 'number') mtimeRef.current = res.mtimeMs;
          if (onDiskRead) onDiskRead(res);
          else if (disk !== content) onContentChange(disk);
        }
      // benign: a background refresh; the next change event or Save re-checks the disk. Without this catch it would
      // only become an unhandled rejection.
      }).catch(() => {});
    }
    return () => { clearTimeout(removedCheck); if (typeof unsubFn === 'function') unsubFn(); };
  }, [artifact.id, projectRoot, artifact.path, onDiskRead]);

  // ── Edit lifecycle callbacks (passed down to MarkdownView as controlled props) ──
  const handleStartEdit = useCallback(() => {
    if (office) { setEditing(true); return; }
    // Confirm-tier paths get one click before editing (mistake prevention; main holds the real
    // boundary). Also guards keyboard or ref paths on files that cannot be saved.
    if (!canEditArtifact(contentInfo, content, tier)) return;
    if (tier === 'needs-confirm' && !window.confirm(confirmMessage(canonicalize(absolutePath, null)))) {
      return;
    }
    // Re-read on entering edit mode: fresh text plus the concurrency token for the save.
    const scope = readScope.current;
    readDisk().then((res: any) => {
      if (!scope.active || !res || !res.ok || res.orphan) return;
      if (typeof res.mtimeMs === 'number') {
        mtimeRef.current = res.mtimeMs;
        recoveryBaseRef.current = res.mtimeMs;
        const cur = stateRef.current;
        if (cur.editing && cur.content !== null && cur.draft !== toLf(cur.content)) {
          rememberDraft(draftKey(projectRoot, artifact.id), { draft: cur.draft, mtimeMs: res.mtimeMs, path: absolutePath, secret: res.secret,
            base: fingerprint(toLf(cur.content)), name: artifact.path.split(/[\\/]/).pop() });
        }
      }
      if (onDiskRead) onDiskRead(res);
      else if (typeof res.content === 'string' && res.content !== content) onContentChange(res.content);
      // Now only partly loaded, or no longer UTF-8: back out, saving would damage it.
      if (res.truncated || res.olderEncoding) setEditing(false);
    }).catch(() => { /* stale content + no token — save falls back to unguarded */ });
    setEditing(true);
    staleBaseRef.current = null;
    setConflict(null);
    setSaveError(null);
  }, [office, tier, absolutePath, projectRoot, artifact.id, content, contentInfo, onContentChange, onDiskRead]);

  // opts.force skips the concurrency token ("Keep mine"). An object, so an event argument
  // from onClick can never read as force.
  const handleSave = useCallback(async (opts?: { force?: boolean }): Promise<boolean> => {
    // Office saves as you type; Done waits (at most 5 s) for the last save. A failed one keeps
    // the editor open with its reason.
    if (office) { const r = await flushOffice(absolutePath); if (!r.ok) return false; setEditing(false); return true; }
    // While content is null (loading, orphan, binary) a write would replace the file with the
    // placeholder draft. Keep this hard-blocked.
    if (content === null) return false;
    // Only "Keep mine" may overwrite a known conflict.
    if (conflict && !opts?.force) return false;
    // Saving a prefix would overwrite the whole file, and main cannot detect truncation.
    if (!canEditArtifact(contentInfo, content, tier)) {
      // Never a silent no-op: the button would otherwise do nothing at all.
      setSaveError(contentInfo?.olderEncoding
        ? 'This file is now saved in an older text format, so saving would change it. Copy your changes out before closing.'
        : `YouCoded is only showing part of this file (it is over ${formatBytes(EDIT_MAX_BYTES)}), so saving would overwrite the rest. Copy your changes out before closing.`);
      return false;
    }
    // Never save without a token: main skips its changed-on-disk check when none arrives. So
    // read the file now: same text → save with this token; different → conflict banner; gone
    // → save; unreadable → refuse and say so. "Keep mine" skips this on purpose.
    if (!opts?.force && mtimeRef.current === null) {
      let disk: any = null;
      try { disk = await readDisk(); } catch { disk = null; }
      if (!(disk && disk.ok && disk.orphan)) {
        if (!disk || !disk.ok || typeof disk.mtimeMs !== 'number') {
          setSaveError("YouCoded couldn't check whether this file changed since you opened it, so nothing was saved. Try saving again.");
          return false;
        }
        mtimeRef.current = disk.mtimeMs;
        if ((disk.content ?? '') !== content) {
          setConflict({ disk: disk.content ?? '' });
          return false;
        }
      }
    }
    const saveOpts: { baseMtimeMs?: number; confirmed?: boolean } = {};
    if (!opts?.force && mtimeRef.current !== null) saveOpts.baseMtimeMs = mtimeRef.current;
    if (tier === 'needs-confirm') saveOpts.confirmed = true; // dialog shown at startEdit
    // A rejected save (the handler rethrows write errors) is shown like an answered failure;
    // editor and draft stay.
    const fileText = withLineEndings(draft, content);
    let res: any;
    try {
      res = await window.claude.artifacts.save(
        projectRoot, projectId, projectName, artifact.id, fileText, sessionId, saveOpts
      );
    } catch (e) { res = { ok: false, error: plainMessage(e, 'the file could not be written') }; }
    if (res && res.ok) {
      if (typeof res.mtimeMs === 'number') mtimeRef.current = res.mtimeMs;
      clearDraft(draftKey(projectRoot, artifact.id));
      // WHY now, not at the next render: the watcher's re-read of this very write can land first, would
      // still see the old text as "unsaved typing over it", and put that old text back on screen.
      watchRef.current = { ...watchRef.current, dirty: false, content: fileText };
      // The file now IS what was written: whole, not binary, this size. Hand back the facts too, so
      // the next editability check is right.
      if (onDiskRead) {
        onDiskRead({ ok: true, content: fileText, binary: false, truncated: false,
                     sizeBytes: new TextEncoder().encode(fileText).length, mtimeMs: res.mtimeMs });
      } else {
        onContentChange(fileText);
      }
      setEditing(false);
      setConflict(null);
      setSaveError(null);
      return true;
    }
    if (res && res.error === 'conflict') {
      // Disk moved under the token: show the conflict instead of overwriting.
      // A failed re-read lands in the message below, not a rejection (Keep mine never catches).
      let disk: any = null;
      try { disk = await readDisk(); } catch { disk = null; } // benign: null falls through to the visible 'could not be re-read' message
      if (disk && disk.ok && !disk.orphan) {
        if (typeof disk.mtimeMs === 'number') mtimeRef.current = disk.mtimeMs;
        setConflict({ disk: disk.content ?? '' });
      } else {
        setSaveError('Save failed: the file changed on disk and could not be re-read.');
      }
      return false;
    }
    setSaveError(saveErrorMessage(res));
    return false;
  }, [office, absolutePath, projectRoot, projectId, projectName, artifact.id, draft, sessionId, onContentChange, onDiskRead, tier, content, contentInfo, conflict]);

  // Ticking a task-list box in the reading view saves the file with that item changed. The
  // view holds no token, so it re-reads and refuses on any difference, then shows the disk
  // version and why.
  const handleToggleTask = useCallback(async (next: string) => {
    if (office || editing || content === null || conflict || next === content) return;
    if (!canEditArtifact(contentInfo, content, tier) || tier === 'needs-confirm') return;
    let disk: any = null;
    try { disk = await readDisk(); } catch { disk = null; }
    if (!disk || !disk.ok || disk.orphan || typeof disk.mtimeMs !== 'number') {
      setSaveError("YouCoded couldn't check this file before saving, so the checkbox wasn't saved. Try again.");
      return;
    }
    if ((disk.content ?? '') !== content) {
      // Changed since it was drawn: show the new version and let the person tick again.
      if (onDiskRead) onDiskRead(disk); else onContentChange(disk.content ?? '');
      setSaveError('This file changed while you had it open, so the checkbox wasn\'t saved. It now shows the latest version.');
      return;
    }
    let res: any;
    try { res = await window.claude.artifacts.save(projectRoot, projectId, projectName, artifact.id, next, sessionId, { baseMtimeMs: disk.mtimeMs }); }
    catch (e) { res = { ok: false, error: plainMessage(e, 'the file could not be written') }; } // a rejection is a failed save
    if (res && res.ok) {
      if (typeof res.mtimeMs === 'number') mtimeRef.current = res.mtimeMs;
      setSaveError(null);
      watchRef.current = { ...watchRef.current, content: next };
      if (onDiskRead) {
        onDiskRead({ ok: true, content: next, binary: false, truncated: false,
                     sizeBytes: new TextEncoder().encode(next).length, mtimeMs: res.mtimeMs });
      } else {
        onContentChange(next);
      }
      return;
    }
    if (res && res.error === 'conflict') {
      // If this re-read fails, still show the message below.
      let again: any = null;
      try { again = await readDisk(); } catch { again = null; } // benign: the message below is still shown
      if (again && again.ok && !again.orphan) { if (onDiskRead) onDiskRead(again); else onContentChange(again.content ?? ''); }
      setSaveError('This file changed while you had it open, so the checkbox wasn\'t saved. It now shows the latest version.');
      return;
    }
    setSaveError(saveErrorMessage(res));
  }, [office, editing, content, conflict, contentInfo, tier, projectRoot, projectId, projectName, artifact.id, sessionId, onDiskRead, onContentChange]);

  const handleCancel = useCallback(() => {
    clearDraft(draftKey(projectRoot, artifact.id));
    setDraft(base ?? '');
    setEditing(false);
    setConflict(null);
    setSaveError(null);
  }, [base, projectRoot, artifact.id]);
  // The refused-quit prompt's Discard reaches the latest cancel.
  const cancelRef = useRef(handleCancel);
  cancelRef.current = handleCancel;
  // …and so does its Save.
  const saveRef = useRef(handleSave);
  saveRef.current = handleSave;

  // ── Conflict resolution actions ──
  const resolveKeepMine = useCallback(() => {
    // "Keep mine" means overwrite, so the token is skipped.
    handleSave({ force: true });
  }, [handleSave]);

  const resolveUseDisk = useCallback(() => {
    if (!conflict) return;
    // "disk", not "Claude": a watcher cannot know who wrote the file.
    clearDraft(draftKey(projectRoot, artifact.id));
    setDraft(toLf(conflict.disk));
    setEditing(false);
    setConflict(null);
    // The conflict's `disk` string may itself be a prefix: re-read so content and metadata agree.
    if (onDiskRead) {
      // Explicit reads obey the same scope as watcher deliveries.
      const scope = readScope.current;
      readDisk()
        .then((res: any) => { if (scope.active) onDiskRead(res); })
        .catch(() => { /* keep the disk string already in hand */ });
    } else {
      onContentChange(conflict.disk);
    }
  }, [conflict, onContentChange, onDiskRead, projectRoot, artifact.id]);

  // "Load the whole file" re-asks without the cap; main still refuses above
  // FULL_READ_MAX_BYTES. Must stay above the early returns below (rules of hooks).
  const loadFull = useCallback(() => {
    const scope = readScope.current;
    wholeFileRef.current = fileKey;
    // Only the current file's read speaks; an orphan answer is not a failure.
    Promise.resolve(window.claude.artifacts.get(projectRoot, artifact.id, { full: true }))
      .then((res: any) => {
        if (!scope.active) return;
        if (res && res.ok === false && !res.orphan) { announceFailed('load the whole file', res.error); return; }
        if (onDiskRead) onDiskRead(res);
      }, (e: unknown) => { if (scope.active) announceFailed('load the whole file', e); });
  }, [projectRoot, artifact.id, onDiskRead, fileKey]);

  // Office saves a hand edit by itself, so the file's list is told here or the line under it still reads "viewed".
  // Once at the first save and once on leaving, not at every autosave.
  const officeSavedAt = useSaveState(absolutePath).savedAt;
  const officeRecorded = useRef<{ path: string; at?: string; first: boolean }>({ path: absolutePath, at: officeSavedAt, first: true });
  useEffect(() => {
    const seen = officeRecorded.current;
    if (seen.path !== absolutePath) { officeRecorded.current = { path: absolutePath, at: officeSavedAt, first: true }; return; }
    if (!officeSavedAt || officeSavedAt === seen.at || (editing && !seen.first) || artifact.discovered) return;
    officeRecorded.current = { path: absolutePath, at: officeSavedAt, first: !editing };
    Promise.resolve(window.claude.artifacts?.appendVersion?.(projectRoot, sessionId, {
      path: artifact.path, kind: artifact.kind, absolutePath: artifact.absolutePath, type: 'edit', author: 'user',
    }))
      .then(() => onRestored?.())
      .catch((e: unknown) => console.warn('[artifacts] saved, but the file history could not be updated:', e));
  }, [officeSavedAt, editing, absolutePath]);

  const dispatch = useArtifactDispatchOptional();
  const drawerExpanded = useArtifactSelectorOptional((s) => s.drawerExpanded);
  // Expose edit control to the host header (SessionDrawer).
  useImperativeHandle(ref, () => ({
    isEditable,
    editing,
    dirty,
    autosaves: office,
    startEdit: handleStartEdit,
    saveEdit: () => handleSave(),
    cancelEdit: handleCancel,
    openFind: () => openEditorSearch(rootRef.current),
    revealLine: (line: number) => {
      // Retry over a few frames: the editor is a lazy chunk and may not be registered yet.
      let attempts = 0;
      const tryReveal = () => {
        if (revealLineIn(rootRef.current, line)) return;
        if (attempts++ < 20) setTimeout(tryReveal, 50);
      };
      tryReveal();
    },
    toggleComments: () => setCommentsMode((m) => (m === 'comments' ? 'reading' : 'comments')),
    openVersions: () => setVersionsOpen(true),
    showChat: () => {
      // Cleared first, or the Comments effect below toggles the panel back open.
      autoExpandedRef.current = false;
      setCommentsMode('reading');
      if (drawerExpanded) dispatch?.({ type: 'DRAWER_EXPAND_TOGGLED' });
    },
  }), [isEditable, editing, dirty, office, handleStartEdit, handleSave, handleCancel, dispatch, drawerExpanded]);

  // Guard app quit / window close while dirty. Also held in unsaved-editors, so a quit refuses
  // BEFORE teardown instead of after every session has stopped.
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', handler);
    // Listed and discardable in the refused-quit prompt (file name only).
    const release = holdUnsavedEditor({ name: artifact.path.split(/[\\/]/).pop() || artifact.path, save: () => saveRef.current(), discard: () => cancelRef.current() });
    return () => { window.removeEventListener('beforeunload', handler); release(); };
  }, [dirty]);

  // Read mode routes by file type (heavy viewers are lazy). Edit mode always routes to an
  // editor: most read viewers have no edit UI.
  const ViewerComponent = editing
    ? (office ? OfficeInlineEditor : getEditViewer(artifact.path))
    : getViewer(artifact.path, {
        // Assert text only when a get response sniffed the bytes.
        textHint: contentInfo ? contentInfo.binary === false : undefined,
        // A text extension with binary bytes has content:null: route it to BinaryFallback, not a blank pane.
        binaryHint: contentInfo?.binary === true,
      });

  // Only text viewers render `content`, so only they can show a PREFIX (.svg/.html render from
  // their own bytes). A text extension that sniffed binary is told apart here, so the handoff
  // can say which of the two it is.
  const sniffedBinaryTextFile = contentInfo?.binary === true
    && isTextContentViewer(getViewer(artifact.path));

  // Comments only on viewers with text to anchor to, plus Word and Excel.
  const showComments = !editing && (isTextContentViewer(ViewerComponent) || isCommentableBinaryViewer(ViewerComponent));
  const showCodeRail = showComments && isCodeEditorViewer(ViewerComponent);
  // The drawer pane is fixed-width whatever the window size, so measure the PANE.
  const narrowPane = useNarrowByRef(rootRef, 640);

  // Reading mode on every file open; this instance is reused across files.
  const [commentsMode, setCommentsMode] = useState<'reading' | 'comments'>('reading');
  const [focusThreadId, setFocusThreadId] = useState<string | undefined>(undefined);
  useEffect(() => { setCommentsMode('reading'); setFocusThreadId(undefined); }, [artifact.id]);
  // Read the store here too: "Open in comments" on a RESOLVED thread must reveal it (hidden by
  // default). An outside file's comments go by its real location (comment-target.ts).
  const commentAt = useMemo(() => commentTargetFor(artifact, projectRoot), [artifact.kind, artifact.path, artifact.absolutePath, projectRoot]);
  const { comments: pathComments, setShowResolved: setPathShowResolved } = useDocComments(commentAt.path, commentAt.projectRoot);
  // Open comments only.
  const openCount = pathComments.filter((c) => !c.resolved).length;
  // The host places its floating buttons from this view's right edge, so measure where the
  // cards are (framing, padding and scrollbar move them). [data-comments-list] is the padded
  // card list; [data-comments-pane] the outer edge.
  const [paneGeom, setPaneGeom] = useState({ actionsRight: 8, actionsWidth: 240, paneLeft: 256, actionsBottom: 36 });
  useEffect(() => {
    if (commentsMode !== 'comments') return;
    const root = rootRef.current;
    let ro: ResizeObserver | null = null;
    // The pane is a lazy chunk: look on the next frame.
    const raf = requestAnimationFrame(() => {
      const list = root?.querySelector<HTMLElement>('[data-comments-list]');
      const pane = root?.querySelector<HTMLElement>('[data-comments-pane]');
      if (!root || !list || !pane) return;
      const measure = () => {
        const r = root.getBoundingClientRect();
        const l = list.getBoundingClientRect();
        const p = pane.getBoundingClientRect();
        // The host's buttons are positioned in root's offsetParent, so measure the bottom from it.
        const host = (root.offsetParent as HTMLElement | null)?.getBoundingClientRect() ?? r;
        const next = {
          actionsRight: Math.round(r.right - (l.right - 8)),
          actionsWidth: Math.round(l.width - 16),
          paneLeft: Math.round(r.right - p.left),
          actionsBottom: Math.round(host.bottom - p.bottom + 8),
        };
        setPaneGeom((cur) => (cur.actionsRight === next.actionsRight && cur.actionsWidth === next.actionsWidth
          && cur.paneLeft === next.paneLeft && cur.actionsBottom === next.actionsBottom ? cur : next));
      };
      measure();
      ro = new ResizeObserver(measure);
      ro.observe(root);
      ro.observe(list);
    });
    return () => { cancelAnimationFrame(raf); ro?.disconnect(); };
  }, [commentsMode, artifact.id, showCodeRail, narrowPane]);

  // The Comments button lives in the host's header: state goes out by callback, like Edit/Save.
  useEffect(() => {
    // paneVisible means the full panel: text viewers keep hover highlights below 640px;
    // code's panel stays full width.
    const paneVisible = commentsMode === 'comments' && showComments && (showCodeRail || !narrowPane);
    onCommentsStateChange?.({ available: showComments, active: commentsMode === 'comments', count: openCount, paneVisible, ...paneGeom });
  }, [showComments, showCodeRail, narrowPane, commentsMode, openCount, paneGeom, onCommentsStateChange]);
  // The comment panel's own ×.
  const closeCommentsPane = useCallback(() => setCommentsMode('reading'), []);
  const openComments = useCallback((commentId?: string) => {
    if (commentId) {
      if (pathComments.find((c) => c.id === commentId)?.resolved) setPathShowResolved(true);
      // An explicit click is honoured even after a remount (CommentsMargin's HANDLED_THREADS).
      requestThreadAgain(commentAt.path);
      setFocusThreadId(commentId);
    }
    setCommentsMode('comments');
  }, [pathComments, setPathShowResolved, commentAt.path]);

  // Comments mode needs more than the drawer's default width, so entering it in a narrow pane
  // turns on the drawer's own Expand, and leaving restores it. The flag is global: under a
  // 640px window, leaving may also un-expand the chat behind (accepted).
  const autoExpandedRef = useRef(false);
  const previousExpandedRef = useRef(drawerExpanded);
  // narrowPane settles frames after the mode flips, so the effect also depends on it;
  // autoExpandedRef keeps expand/restore to exactly once.
  useEffect(() => {
    const justShrank = previousExpandedRef.current === true && drawerExpanded === false;
    previousExpandedRef.current = drawerExpanded;
    // Shrink means back to hover comments: release our expansion before changing mode, so no
    // effect toggles the drawer open again.
    if (justShrank && commentsMode === 'comments') {
      autoExpandedRef.current = false;
      setCommentsMode('reading');
      setFocusThreadId(undefined);
      return;
    }
    if (!dispatch) return; // no provider (tests)
    if (commentsMode === 'comments') {
      if (narrowPane && !drawerExpanded && !autoExpandedRef.current) {
        dispatch({ type: 'DRAWER_EXPAND_TOGGLED' });
        autoExpandedRef.current = true;
      }
    } else if (autoExpandedRef.current) {
      dispatch({ type: 'DRAWER_EXPAND_TOGGLED' });
      autoExpandedRef.current = false;
    }
  }, [commentsMode, narrowPane, drawerExpanded, dispatch]);
  // Restore on unmount too, or the flag outlives this component.
  useEffect(() => () => {
    if (autoExpandedRef.current) dispatch?.({ type: 'DRAWER_EXPAND_TOGGLED' });
  }, [dispatch]);

  const showPartialBanner = !editing
    && contentInfo?.truncated === true
    && typeof contentInfo.sizeBytes === 'number'
    && isTextContentViewer(ViewerComponent);

  // The partial-file bar takes the same spot and already means no editing.
  const showOlderEncodingNote = !editing && !showPartialBanner && contentInfo?.olderEncoding === true
    && isTextContentViewer(ViewerComponent);
  // Tells the host header so it can swap pencil and save/cancel.
  // Text files only. A PDF the assistant remade has a copy, offered only once the file is gone. Office files have their own history, and during
  // an edit a restore would fight the draft.
  const textFile = !office && !rendersFromBytesOnly(artifact.path) && !contentInfo?.binary;
  // The bar over the file's foot wraps on a phone, so the host needs its real height.
  const [barRef, barHeight] = useMeasuredHeight();

  useEffect(() => {
    onEditStateChange?.({ isEditable, editing, autosaves: office, versions: textFile && !editing && canSeeVersions(), banner: showPartialBanner || showOlderEncodingNote, bannerHeight: barHeight });
  }, [isEditable, editing, office, textFile, showPartialBanner, showOlderEncodingNote, barHeight, onEditStateChange]);

  // A missing file offers its earlier versions only when there is one to bring back.
  const [canRecreate, setCanRecreate] = useState(false);
  const missing = !editing && readState.phase === 'missing';
  useEffect(() => {
    setCanRecreate(false);
    if (!missing || !canSeeVersions()) return;
    let current = true;
    Promise.resolve(window.claude.artifacts?.versions?.(projectRoot, artifact.id))
      .then((r) => { if (current && r?.ok) setCanRecreate(r.versions.some((v) => !v.tooLarge)); })
      // benign: without the list the pane still says the file is gone, and the header button still opens it.
      .catch(() => {});
    return () => { current = false; };
  }, [missing, projectRoot, artifact.id]);
  const versionsDialog = (
    <FileVersionsDialog
      open={versionsOpen}
      onClose={() => setVersionsOpen(false)}
      projectRoot={projectRoot}
      artifactId={artifact.id}
      fileName={artifact.path.split(/[\\/]/).pop() || artifact.path}
      // Read again here: the change event reaches this computer's windows only, not the phone app.
      onRestored={() => { onRetryRead?.(); onRestored?.(); }}
    />
  );

  if (notHere) return <BigViewer file={notHere} />;
  // Read states are rendered here once for every viewer. A live editor stays on screen.
  if (!editing && readState.phase === 'loading') {
    // Local reads take milliseconds, so this is usually one frame.
    return (
      <div className="h-full flex items-center justify-center">
        <LoadingState what="file" />
      </div>
    );
  }
  if (!editing && readState.phase === 'missing') {
    // Only for a real orphan. With a re-read, Try again lets a restored file reappear.
    if (onRetryRead) {
      return (
        <div className="p-4">
          {/* With a copy to bring back, Try again could not help. */}
          {canRecreate
            ? <Callout tone="danger" role="alert" actions={<Button size="sm" variant="primary" onClick={() => setVersionsOpen(true)}>Earlier versions</Button>}>
                This file is no longer on disk.
              </Callout>
            : <ErrorState message="This file is no longer on disk." onRetry={onRetryRead} />}
          {versionsDialog}
        </div>
      );
    }
    return <div className="text-fg-muted text-sm p-4">This file is no longer on disk.</div>;
  }
  if (!editing && readState.phase === 'error' && readState.code === 'too-large' && isRemoteMode()) {
    // Too large for a phone preview: offer Download, not Retry.
    return <RemoteFileCard path={readState.resolvedPath ?? absoluteArtifactPath(projectRoot, artifact)} sizeBytes={readState.sizeBytes} reason="too-large" projectRoot={projectRoot} artifactId={artifact.id} />;
  }
  if (!editing && readState.phase === 'error') {
    // The real failure, never "no longer on disk" (a permissions error is not a deletion).
    return (
      <div className="p-4">
        {/* With no way to retry, no Try again button. */}
        {onRetryRead
          ? <ErrorState message={readState.message} onRetry={onRetryRead} />
          : <FieldError as="div">{readState.message}</FieldError>}
      </div>
    );
  }

  return (
    <CommentsActionsInPaneContext.Provider value={commentsActionsInPane ?? null}>
    <CommentsCloseContext.Provider value={closeCommentsPane}>
    {/* WHY: the viewers below open/reveal files; they must say which chat the file came from (chat-shell.ts). */}
    <ChatOriginContext.Provider value={sessionId}>
    <div ref={rootRef} className="h-full flex flex-col relative">
      {versionsDialog}
      {/* The file changed on disk under unsaved edits. */}
      {conflict && (
        <DiskConflictNotice disk={toLf(conflict.disk)} draft={draft} onUseDisk={resolveUseDisk} onKeepMine={resolveKeepMine} />
      )}
      {/* Save failure, with the real error. */}
      {saveError && (
        // The real error stays its words.
        <div className="px-3 py-2 shrink-0">
          <Callout tone="danger" actions={<Button size="sm" variant="secondary" onClick={() => setSaveError(null)}>Dismiss</Button>}>
            {saveError}
          </Callout>
        </div>
      )}
      <div className="flex-1 overflow-hidden flex">
        <div className="flex-1 min-w-0 h-full">
          {/* Catches lazy chunk-load failures and render crashes; keyed so a switch starts clean. */}
          <ViewerErrorBoundary key={artifact.id} path={artifact.path}>
          {/* Same wording as the read placeholder above. */}
          <Suspense fallback={<CenterLoading what="file" />}>
            {/* Inside Suspense, so `shoot` marks the file only once its viewer loaded. */}
            <ScreenMark name={`chat/files/open/${artifact.id}`} />
            <FileReloadContext.Provider value={fileChanges}>
            <ViewerComponent
              path={commentAt.path}
              artifactId={artifact.id}
              content={content}
              contentInfo={contentInfo}
              sniffedBinaryTextFile={sniffedBinaryTextFile}
              absolutePath={absolutePath}
              isEditable={isEditable}
              editing={editing}
              draft={draft}
              onDraftChange={changeDraft}
              onToggleTask={isEditable ? handleToggleTask : undefined}
              onCancelEdit={handleCancel}
              findBarOpen={findBarOpen}
              commentsMode={commentsMode}
              onOpenComments={openComments}
              focusThreadId={focusThreadId}
              projectRoot={commentAt.projectRoot}
            />
            </FileReloadContext.Provider>
          </Suspense>
          </ViewerErrorBoundary>
        </div>
        {/* Code files link comments to LINES, not highlights (CM6 virtualizes its DOM). */}
        {showCodeRail && commentsMode === 'comments' && (
          <CodeCommentsRail path={commentAt.path} projectRoot={commentAt.projectRoot} />
        )}
        {/* Code's Reading-mode floating comment box; no mode switch needed to type a note. */}
        {showCodeRail && commentsMode === 'reading' && (
          <CodeCommentPopover path={commentAt.path} projectRoot={commentAt.projectRoot} />
        )}
      </div>
      {/* Floats over the bottom of the pane, outside the scroller, so a partial view cannot
          scroll away and look complete. */}
      {showPartialBanner && (
        <PartialFileBanner
          barRef={barRef}
          sizeBytes={contentInfo!.sizeBytes!}
          onLoadFull={loadFull}
          onOpenExternally={() => openFile(absolutePath, 'open the file', sessionId)}
        />
      )}
      {showOlderEncodingNote && <OlderEncodingBanner barRef={barRef} />}
    </div>
    </ChatOriginContext.Provider>
    </CommentsCloseContext.Provider>
    </CommentsActionsInPaneContext.Provider>
  );
});

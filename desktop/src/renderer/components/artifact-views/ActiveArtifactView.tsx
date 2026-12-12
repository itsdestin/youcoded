// ActiveArtifactView — shared component for viewing and editing a single artifact.
// Extracted from SessionDrawer.tsx (Task 7.2) so both SessionDrawer and ProjectView
// can use it identically without duplicating the edit state + conflict-detection logic.
import { announceFailed } from '../../utils/announce';
import { plainMessage } from '../../utils/ipc-error';
import { lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, forwardRef, useImperativeHandle, Suspense } from 'react';
import { getViewer, getEditViewer, rendersFromBytesOnly, isTextContentViewer, isCodeEditorViewer, isCommentableBinaryViewer } from './RendererRegistry';
import { PartialFileBanner } from './PartialFileBanner';
import { canEditArtifact, draftFileStatus } from './edit-permission';
import { ViewerErrorBoundary } from './ViewerErrorBoundary';
import type { ArtifactRecord } from '../../../shared/artifacts/types';
import { editTier, EDIT_MAX_BYTES } from '../../../shared/artifacts/editable-path-policy';
import { canonicalize } from '../../../shared/artifacts/canonicalize';
import { UnifiedDiff } from '../diff/UnifiedDiff';
import { LoadingState, ErrorState } from '../ui/states';
import { Button, Callout, FieldError, SectionLabel } from '../ui';
import { CenterLoading } from './BinaryContent';
import { RemoteFileCard } from './RemoteFileCard';
import { describeReadError } from './read-error-copy';
import { isRemoteMode } from '../../platform';
// Doc comments (round 2, Destin): Reading mode (default) vs Comments mode
// (the comment panel). Every host draws the Comments button itself (the file
// drawer as a floating pill beside Edit, the Projects screen as a header tool
// beside Edit) and calls toggleComments().
import { CommentsActionsInPaneContext, CommentsCloseContext } from '../comments/CommentsPaneFrame';
import { CodeCommentsRail } from '../comments/CodeCommentsRail';
import { CodeCommentPopover } from '../comments/CodeCommentPopover';
import { requestThreadAgain } from '../comments/CommentsMargin';
import { useDocComments } from '../../state/doc-comments-store';
import { ChatOriginContext, openPathFromChat } from '../../utils/chat-shell';
import { commentTargetFor } from '../comments/comment-target';
import { useNarrowByRef } from '../../hooks/use-container-narrow';
// Round 3: Comments mode needs margin-card room the drawer's DEFAULT width
// doesn't have (see the effect below's own WHY) — reuses the drawer's
// existing Expand control's shared state rather than inventing a second
// "wide" concept for this one mode. Optional variants: several existing
// ActiveArtifactView tests render it with no ArtifactProvider ancestor at
// all (it didn't read this store before), and the throwing hooks would take
// down every one of them rather than just no-op the auto-expand.
import { useArtifactSelectorOptional, useArtifactDispatchOptional } from '../../state/ArtifactContext';

/** Absolute on-disk path of an artifact — the same join SessionDrawer and
 *  FilesTab make for Copy path, so Download asks the host for the same file. */
function absoluteArtifactPath(projectRoot: string, a: ArtifactRecord): string {
  return a.kind === 'internal'
    ? `${projectRoot.replace(/\\/g, '/').replace(/\/+$/, '')}/${a.path.replace(/\\/g, '/')}`
    : (a.absolutePath ?? a.path);
}
import { openEditorSearch, revealLineIn } from './cm/editor-registry';
import { draftKey, stashDraft, takeDraft, clearDraft, settleDraft, rememberDraft } from './draft-store';
import { ScreenMark } from '../../shoot-mode';
import { isOfficeEditable } from '../office/office-files';
import { useOfficeAvailable } from '../office/office-availability';
import { flushOffice } from '../office/office-store';
import { holdUnsavedEditor } from '../../state/unsaved-editors';
import { formatBytes } from '../../../shared/format-bytes';
// Office files edit in the Euro-Office editor (design stage, 2026-09-28) — lazy,
// so the editor code loads only when someone presses Edit on one.
const OfficeInlineEditor = lazy(() => import('../office/OfficeInlineEditor').then((m) => ({ default: m.OfficeInlineEditor })));

// Confirm-tier wording (D5): name the actual consequence, per path family.
// Never a vague "are you sure" — the user should know what the file DOES.
function confirmMessage(canonPath: string): string {
  const base = canonPath.split('/').pop() ?? canonPath;
  if (base === '.envrc') {
    return 'direnv runs this file as shell commands when you enter the folder.\n\nEdit it anyway?';
  }
  if (base === '.env' || base.startsWith('.env.')) {
    return 'This file usually contains secrets like API keys and passwords.\n\nEdit it anyway?';
  }
  return 'This file configures Claude — settings and hooks here can run commands on your machine.\n\nEdit it anyway?';
}

// Surface the REAL save failure (error-message-standards): specific when we
// know the cause, the raw error string when we do not — never a guessed cause.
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
  return `Save failed: ${String(err ?? 'unknown error')}`;
}

/**
 * Save a parked draft from the refused-quit prompt (Task 6 fix round 13) — the editor's own save
 * path (artifacts:save: the same write authorization, temp file + rename and changed-on-disk
 * check in main), with the draft's own base token. Without a token nothing can tell whether the
 * file changed since, so that is reported as a possible conflict, never saved blind; `force`
 * (Save anyway, confirmed) overwrites. On success the draft is cleared (its mark with it).
 */
export async function saveParkedDraft(p: {
  projectRoot: string; projectId: string; projectName: string; artifact: ArtifactRecord; sessionId: string;
  draft: string; baseMtimeMs: number | null; resolvedPath?: string | null; force?: boolean; confirmed?: boolean;
}): Promise<import('../../state/unsaved-editors').ParkedSaveResult> {
  // The write tier is judged on the RESOLVED path, as the editor does (a link may lead into a
  // settings folder); a settings file asks first, inline (fix round 14) — never a dead-end message.
  const abs = p.resolvedPath ?? (p.artifact.kind === 'internal'
    ? `${p.projectRoot.replace(/\\/g, '/').replace(/\/+$/, '')}/${p.artifact.path.replace(/\\/g, '/')}`
    : (p.artifact.absolutePath ?? p.artifact.path));
  const needsConfirm = editTier(canonicalize(abs, null)) === 'needs-confirm';
  if (needsConfirm && !p.confirmed) return { needsConfirm: true };
  if (!p.force && p.baseMtimeMs === null) return { conflict: true, unknown: true };
  const opts: { baseMtimeMs?: number; confirmed?: boolean } = {};
  if (!p.force && p.baseMtimeMs !== null) opts.baseMtimeMs = p.baseMtimeMs;
  if (needsConfirm) opts.confirmed = true;
  let res: any;
  try {
    res = await (window.claude as any).artifacts.save(p.projectRoot, p.projectId, p.projectName, p.artifact.id, p.draft, p.sessionId, opts);
  } catch (e) {
    return { error: `Save failed: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (res && res.ok) { clearDraft(draftKey(p.projectRoot, p.artifact.id)); return { ok: true }; }
  if (res && res.error === 'conflict') return { conflict: true };
  // Main's own answers the prompt can act on (fix round 15): a settings file → the inline
  // question (never the editor's "re-enter edit mode" advice); a protected path → Discard only.
  if (res && res.error === 'needs-confirm') return { needsConfirm: true };
  if (res && res.error === 'protected-path') return { protected: true };
  return { error: saveErrorMessage(res) };
}

// Imperative handle so an external chrome (the SessionDrawer header toolbar) can
// drive edit mode while ActiveArtifactView keeps owning the edit/save/conflict
// logic. Paired with onEditStateChange so the header re-renders on state change.
export interface ActiveArtifactHandle {
  isEditable: boolean;
  editing: boolean;
  /** True when edit mode holds changes not yet on disk — hosts must gate
   * selection/close behind the unsaved-changes prompt when set (D3). */
  dirty: boolean;
  /** Office files save themselves as you edit: hosts show one "Done" instead of
   *  Save + Cancel, and saveEdit/cancelEdit both just leave edit mode. */
  autosaves: boolean;
  startEdit(): void;
  /** Resolves true when the save landed — false means the pane is showing a
   * conflict or error and the caller should NOT proceed with navigation. */
  saveEdit(): Promise<boolean>;
  cancelEdit(): void;
  /** Route find-in-document into the CodeMirror search panel when the active
   * viewer is CM6 (its DOM is virtualized — ContentFindBar would silently
   * miss off-viewport matches). Returns true when handled. */
  openFind(): boolean;
  /** Scroll the code editor to a 1-indexed line (search jump-to-hit).
   * Retries briefly — the lazy CM6 chunk may still be mounting when a search
   * result opens a file. No-op for non-code viewers. */
  revealLine(line: number): void;
  /** Switch between Reading and Comments mode — driven by the host header's
   *  Comments button (round 4), paired with onCommentsStateChange. */
  toggleComments(): void;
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
  /** Where the comment cards sit, measured from this view's right edge:
   *  `actionsRight`/`actionsWidth` line the floating comment actions up with
   *  the cards; `paneLeft` is the comment pane's outer left edge, so
   *  Comments/Edit can clear it. Measured rather than assumed because the
   *  pane's framing (round 15), its scrollbar and its padding all move them. */
  actionsRight: number;
  actionsWidth: number;
  paneLeft: number;
  /** Distance from the bottom of the host's positioning box to 8px above the
   *  pane's bottom edge — so the floating actions keep the cards' 8px inset
   *  from a rounded panel's bottom border too (round 16). */
  actionsBottom: number;
}

/** Metadata from the artifacts:get response that content alone cannot carry —
 * hosts thread it through so the pane can route binary files and render the
 * too-large notice instead of a blank viewer. */
export interface ArtifactContentInfo {
  binary?: boolean;
  /** The content is only the first EDIT_MAX_BYTES of a larger file — drives the
   *  partial-view banner. Does NOT gate saving; size does (Stage 2B). */
  truncated?: boolean;
  sizeBytes?: number;
  /** Where the host judged a `../` record to be (read-service.ts). The record
   *  still holds a relative location until the repair rewrites it, and the
   *  byte viewers read by absolute path — so they use this instead (F3). */
  resolvedPath?: string;
}

/** Read-lifecycle state for the active artifact's content. Fix for the
 * "no longer on disk" flash: `content === null` used to be ONE signal meaning
 * both "the read hasn't resolved yet" and "the file is gone", so every open
 * flashed the alarming missing-file message for the read's duration. The
 * phases keep those apart — and keep read ERRORS (protected path, permission
 * failure) from masquerading as a deleted file, which would be a guessed
 * cause in a user-facing string (error-message-standards).
 *  - loading: artifacts:get is in flight — render a quiet placeholder
 *  - ready:   the read resolved (content may still be null for binary files)
 *  - missing: the read genuinely returned orphan:true — the file is gone
 *  - error:   the read failed — surface the REAL error, never "gone" */
export type ArtifactContentState =
  | { phase: 'loading' }
  | { phase: 'ready' }
  | { phase: 'missing' }
  // `code` is the handler's own error code (e.g. 'too-large') and `sizeBytes`
  // rides with it: over remote access a too-large answer carries the file's real
  // size so the phone can show "24.0 MB · PDF" with a Download button rather
  // than a bare error (RemoteFileCard).
  // `resolvedPath`: where the host judged a `../` record to be, on a too-large
  // answer — the phone's Download asks for that file (re-review C5).
  | { phase: 'error'; message: string; code?: string; sizeBytes?: number; resolvedPath?: string };

export interface ActiveArtifactViewProps {
  artifact: ArtifactRecord;
  content: string | null;
  contentInfo?: ArtifactContentInfo | null;
  /** Where the content read stands (see ArtifactContentState). Omitted =
   * legacy behavior: null content is treated as missing. Both real hosts
   * (SessionDrawer, FilesTab) pass it via useArtifactContent. */
  contentState?: ArtifactContentState;
  /** Re-runs the failed read — wired to the error state's Retry button. */
  onRetryRead?: () => void;
  /** Hand a WHOLE artifacts:get response back to the host so the text and the
   *  facts about the text (size, truncation) update together. Without this a
   *  refetch can leave metadata frozen at whatever the first read said. */
  onDiskRead?: (res: any) => void;
  projectRoot: string;
  projectId: string;
  projectName: string;
  sessionId: string;
  onContentChange: (content: string | null) => void;
  // When true, the viewer hides its own Edit/Save/Cancel buttons — the host
  // (SessionDrawer) renders them in its header instead. ProjectView omits this.
  controlsInHeader?: boolean;
  // Fires whenever editability / edit-mode changes so the host header can update.
  onEditStateChange?: (s: { isEditable: boolean; editing: boolean; autosaves?: boolean }) => void;
  /** Fires when the Comments button's state changes; the host draws the
   *  button (and the floating actions, unless commentsActionsInPane). */
  onCommentsStateChange?: (s: CommentsHeaderState) => void;
  /** The host has no floating button cluster (the Projects screen's file
   *  overlay): Ask Your Assistant then floats inside the comment panel, and
   *  `beforeAsk` runs before it sends (see CommentsActionsInPaneContext). */
  commentsActionsInPane?: React.ContextType<typeof CommentsActionsInPaneContext>;
  /** Host's Ctrl+F bar is open — forwarded so a viewer can move its own floating
   *  controls out from under it. */
  findBarOpen?: boolean;
}

export const ActiveArtifactView = forwardRef<ActiveArtifactHandle, ActiveArtifactViewProps>(function ActiveArtifactView({
  artifact, content, contentInfo, contentState, onRetryRead, projectRoot, projectId, projectName, sessionId, onContentChange, onDiskRead,
  controlsInHeader = false, onEditStateChange, onCommentsStateChange, commentsActionsInPane, findBarOpen = false,
}, ref) {
  // Legacy default: a caller that doesn't thread contentState keeps the OLD
  // semantics (null content = missing) rather than silently losing the
  // missing-file notice. Both shipped hosts pass the real state.
  const readState: ArtifactContentState = contentState
    ?? (content === null ? { phase: 'missing' } : { phase: 'ready' });
  // Resolve the absolute path depending on artifact kind. Forward slashes
  // throughout — a backslash projectRoot + '/' + relative path yields a mixed-
  // separator string that looks broken in copy-path/reveal on Windows.
  const absolutePath = contentInfo?.resolvedPath ?? (artifact.kind === 'internal'
    ? `${projectRoot.replace(/\\/g, '/').replace(/\/+$/, '')}/${artifact.path.replace(/\\/g, '/')}`
    : (artifact.absolutePath ?? artifact.path));

  // Renderer MIRROR of the D5 write policy — main enforces the real boundary
  // in artifacts:save; this only hides the Edit affordance so the UI never
  // offers an action main would refuse. (Main resolves symlinks first, so a
  // mirror miss here fails safe: the save is still rejected.)
  const tier = editTier(canonicalize(absolutePath, null));
  // D4: ANY text file is editable — the old md/markdown/txt allowlist is gone.
  // The four conditions (resolved content, policy, binary sniff, SIZE) live in
  // one predicate so the affordance, entering edit mode, restoring a stashed
  // draft, and the save call cannot disagree — see edit-permission.ts.
  // Office files are not text: they edit in the Office editor, which saves them
  // itself (office-questions#Q-open-mode, #Q-save), so none of the text-draft
  // machinery below applies. Only where the app can run the editors: a desktop whose
  // Office add-on is installed (Task 6 — the namespace itself exists on remote and the phone
  // too, where Office stays off until phones get it, #Q-phones).
  const officeAvailable = useOfficeAvailable();
  const office = isOfficeEditable(artifact.path) && officeAvailable;
  const isEditable = office ? tier !== 'denied' : canEditArtifact(contentInfo, content, tier);

  // ── Task 6.4: controlled edit state (lifted from MarkdownView) ──
  // Owning edit state here lets the conflict banner read/reset it without
  // requiring a refactor of each individual viewer component.
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(content ?? '');
  // conflict.disk holds the on-disk version when a concurrent write is detected
  const [conflict, setConflict] = useState<{ disk: string } | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  // Surfaced save failures — replaces the old console-only error path (§2.4).
  const [saveError, setSaveError] = useState<string | null>(null);
  // Optimistic-concurrency token from artifacts:get, round-tripped into save as
  // baseMtimeMs so a save over a changed file is rejected instead of silently
  // clobbering it (spec §12.9). null = no token yet → save runs unguarded.
  // WHY: cleanup must retain the outgoing file's tokens, not a new selection's.
  const mtimeRef = useMemo(() => ({ current: null as number | null }), [artifact.id, projectRoot, artifact.path]);
  // WHY: a watcher may read newer disk metadata; recovery must keep the draft's original base.
  const recoveryBaseRef = useMemo(() => ({ current: null as number | null }), [artifact.id, projectRoot, artifact.path]);
  const rootRef = useRef<HTMLDivElement>(null);
  // Mirrors for the unmount stash below — cleanup closures must read the
  // CURRENT values, not the ones captured when the effect last ran.
  // contentInfo rides along so the first-mount draft restore can ask the same
  // editability question as every other entry point (edit-permission.ts).
  // WHY: the host clears content before committing a selection switch. Keep a
  // separate committed snapshot per selection so cleanup still sees its dirty
  // draft. Include path: a same-ID rename also clears the host's content. Its
  // cleanup parks the old draft, then setup takes it under the unchanged root/ID key.
  const stateRef = useMemo(() => ({ current: { editing: false, draft: '', content: null as string | null,
                            contentInfo: null as ArtifactContentInfo | null | undefined } }), [artifact.id, projectRoot, artifact.path]);
  useLayoutEffect(() => {
    stateRef.current = { editing, draft, content, contentInfo };
  });
  // WHY each selection/read lifecycle owns its deliveries, including an A→B→A
  // round trip. Invalidate before passive cleanup, and also on retry/unmount.
  const readScope = useRef({ active: false });
  useLayoutEffect(() => {
    const scope = { active: true };
    readScope.current = scope;
    return () => { scope.active = false; };
  }, [artifact.id, projectRoot, artifact.path, onDiskRead]);
  // A stashed draft waiting for content to resolve before it re-enters edit
  // mode (restoring before the fetch lands would fight the draft-reset effect).
  const pendingRestoreRef = useRef<ReturnType<typeof takeDraft>>(undefined);
  const firstRunRef = useRef(true);

  // Reset draft when content reloads from disk (e.g. artifact selection changes)
  useEffect(() => {
    setDraft(content ?? '');
    setConflict(null);
    setShowDiff(false);
    // Draft-stash restoration (draft-store.ts): an unguarded unmount (games
    // panel, view toggle, Project View, pill click, …) stashed the dirty
    // draft; the file is open again, so hand it back — edit mode, draft, and
    // concurrency token — once real content has resolved.
    const pending = pendingRestoreRef.current;
    // A stashed draft must not re-enter edit mode on a file we could not save
    // (over the size cap, binary, policy-denied). Without this the unmount
    // stash is a way around the hidden Edit button.
    if (pending && content !== null && canEditArtifact(contentInfo, content, tier)) {
      pendingRestoreRef.current = undefined;
      setDraft(pending.draft);
      mtimeRef.current = pending.mtimeMs;
      recoveryBaseRef.current = pending.mtimeMs;
      setEditing(true);
      settleDraft(draftKey(projectRoot, artifact.id), true); // back in the editor (fix round 11)
    } else if (pending && content !== null) {
      // Can't be edited any more: the draft stays parked (and listed), never dropped.
      pendingRestoreRef.current = undefined;
      settleDraft(draftKey(projectRoot, artifact.id), false);
    }
  }, [content, artifact.id]);

  // Fix: leave edit mode when the user switches to a DIFFERENT file. Edit mode
  // used to survive the switch (only the draft reset), so file B opened in the
  // editor holding whatever draft state file A left behind. Now that the host
  // nulls content before re-reading, a save clicked during that gap would write
  // an empty draft over the file — exiting edit mode closes that window.
  useEffect(() => {
    setEditing(false);
    setSaveError(null);
    mtimeRef.current = null; // token belongs to the previous file
    recoveryBaseRef.current = null;
    const key = draftKey(projectRoot, artifact.id);
    pendingRestoreRef.current = takeDraft(key);
    // On the FIRST mount content may already be resolved (host kept it warm),
    // in which case the content effect above has already run this commit and
    // will not run again — restore immediately. On artifact SWITCHES content
    // is about to be nulled + refetched by the host, so restoring now would
    // apply the draft against the previous file's stale content; the content
    // effect picks the pending entry up when the right bytes land.
    if (firstRunRef.current) {
      firstRunRef.current = false;
      const pending = pendingRestoreRef.current;
      if (pending && stateRef.current.content !== null
          && canEditArtifact(stateRef.current.contentInfo, stateRef.current.content, tier)) {
        pendingRestoreRef.current = undefined;
        setDraft(pending.draft);
        mtimeRef.current = pending.mtimeMs;
      recoveryBaseRef.current = pending.mtimeMs;
        setEditing(true);
        settleDraft(key, true);
      }
    }
    return () => {
      // Switched away (or unmounted) before a taken draft could be applied: it stays parked.
      if (pendingRestoreRef.current) { pendingRestoreRef.current = undefined; settleDraft(key, false); }
      // THE SAFETY NET: unmounting (or switching away) while dirty stashes
      // the draft instead of discarding it. Guarded paths never reach here
      // dirty — Discard runs cancelEdit first; unguarded paths (any layout
      // change that unmounts the drawer) degrade to draft-survives.
      const cur = stateRef.current;
      if (cur.editing && cur.content !== null && cur.draft !== cur.content) {
        // Named and savable from the refused-quit prompt (fix rounds 11–13): the file name only.
        const draftText = cur.draft;
        const baseMtimeMs = recoveryBaseRef.current;
        const resolvedPath = cur.contentInfo?.resolvedPath ?? null;
        stashDraft(key, {
          draft: draftText, mtimeMs: baseMtimeMs, name: artifact.path.split(/[\\/]/).pop() || artifact.path,
          available: () => draftFileStatus(projectRoot, artifact),
          save: (o) => saveParkedDraft({ projectRoot, projectId, projectName, artifact, sessionId, draft: draftText, baseMtimeMs, resolvedPath, ...o }),
        });
      }
    };
  }, [artifact.id, projectRoot, artifact.path]);

  // ── React to on-disk changes (external writes, saves from other windows) ──
  // Runs regardless of edit mode — the old version gated on `editing` AND
  // filtered on by === 'agent', which nothing ever emitted, so the banner was
  // unreachable dead code and read mode always showed stale content (spec §2.1).
  // Now: clean viewer → silently refetch; dirty editor → raise the conflict
  // banner with the disk version. `by` is deliberately ignored: a 'user' save
  // from another window needs exactly the same handling as an 'external' write.
  const dirty = editing && content !== null && draft !== content;
  const changeDraft = useCallback((value: string) => {
    setDraft(value);
    const key = draftKey(projectRoot, artifact.id);
    if (value === content) clearDraft(key);
    else rememberDraft(key, { draft: value, mtimeMs: recoveryBaseRef.current, name: artifact.path.split(/[\\/]/).pop() });
  }, [projectRoot, artifact.id, artifact.path, content]);
  // WHY a ref: the watcher below used to list dirty/draft/content (and the host
  // callbacks) as effect deps, so EVERY keystroke in the editor tore the IPC
  // subscription down and built a new one. It now subscribes once per file and
  // reads these through the ref when the disk reply arrives, so typing during
  // an in-flight read receives the same protection as an already-dirty editor.
  const watchRef = useRef({ dirty, draft, content, onContentChange, onDiskRead });
  watchRef.current = { dirty, draft, content, onContentChange, onDiskRead };
  useEffect(() => {
    const scope = readScope.current;
    // artifacts.onChanged is optional — gracefully skip if IPC not wired yet
    const unsubFn = (window.claude as any).artifacts?.onChanged?.((evt: any) => {
      if (!scope.active || evt.projectRoot !== projectRoot || evt.artifactId !== artifact.id) return;
      if (evt.kind === 'remove') return; // orphan handling is the host's concern
      // These files render from their own bytes, never from `content`. Asking
      // artifacts:get here would re-open the text path we just closed -- and its
      // `res.content ?? ''` would set an IMAGE's content to the empty string,
      // which downstream reads as an ordinary editable text file (spec §4.1).
      if (rendersFromBytesOnly(artifact.path)) return;
      (window.claude as any).artifacts.get(projectRoot, artifact.id).then((res: any) => {
        if (!scope.active || !res || !res.ok || res.orphan) return;
        // WHY read current state on DELIVERY: typing can begin while this read
        // is pending. Advancing the base text/token would erase that draft and
        // let an ordinary Save overwrite the external writer. Metadata still
        // travels (a newly truncated file must immediately become unsavable).
        const { dirty, draft, content, onContentChange, onDiskRead } = watchRef.current;
        const disk = res.content ?? '';
        if (dirty) {
          if (onDiskRead) onDiskRead({ ...res, content });
          if (disk !== draft) setConflict({ disk });
        } else {
          if (typeof res.mtimeMs === 'number') mtimeRef.current = res.mtimeMs;
          if (onDiskRead) onDiskRead(res);
          else if (disk !== content) onContentChange(disk);
        }
      // WHY silent: a background refresh after another program changed the file. The text on screen is still what was last
      // read, and the next change event or a Save (which re-checks the file on disk) catches up, so a failed refresh needs no
      // notice; without this catch it would only become an unhandled rejection.
      }).catch(() => {});
    });
    return typeof unsubFn === 'function' ? unsubFn : undefined;
  }, [artifact.id, projectRoot, artifact.path, onDiskRead]);

  // ── Edit lifecycle callbacks (passed down to MarkdownView as controlled props) ──
  const handleStartEdit = useCallback(() => {
    if (office) { setEditing(true); return; }
    // Confirm-tier paths get one deliberate click BEFORE editing starts, not a
    // surprise refusal at save time (D5 — mistake-prevention, not security; the
    // hard boundary is main's).
    // Belt and braces: the Edit button is already hidden for these, but a
    // keyboard path or a host ref must not open an editor on a file whose save
    // we would have to refuse.
    if (!canEditArtifact(contentInfo, content, tier)) return;
    if (tier === 'needs-confirm' && !window.confirm(confirmMessage(canonicalize(absolutePath, null)))) {
      return;
    }
    // Refresh from disk on entering edit mode: picks up staleness the watcher
    // may have missed AND captures the concurrency token the save round-trips.
    const scope = readScope.current;
    (window.claude as any).artifacts.get(projectRoot, artifact.id).then((res: any) => {
      if (!scope.active || !res || !res.ok || res.orphan) return;
      if (typeof res.mtimeMs === 'number') {
        mtimeRef.current = res.mtimeMs;
        recoveryBaseRef.current = res.mtimeMs;
        const cur = stateRef.current;
        if (cur.editing && cur.content !== null && cur.draft !== cur.content) {
          rememberDraft(draftKey(projectRoot, artifact.id), { draft: cur.draft, mtimeMs: res.mtimeMs, name: artifact.path.split(/[\\/]/).pop() });
        }
      }
      if (onDiskRead) onDiskRead(res);
      else if (typeof res.content === 'string' && res.content !== content) onContentChange(res.content);
      // The affordance was decided on the size we knew a moment ago. If THIS
      // read says the file is now only partly loaded, back straight out — the
      // editor would be holding a prefix and the save would truncate.
      if (res.truncated) setEditing(false);
    }).catch(() => { /* stale content + no token — save falls back to unguarded */ });
    setEditing(true);
    setConflict(null);
    setSaveError(null);
  }, [office, tier, absolutePath, projectRoot, artifact.id, content, contentInfo, onContentChange, onDiskRead]);

  // opts.force: skip the concurrency token — the deliberate "Keep mine"
  // overwrite. Shaped as an options object so accidental event-object args
  // (onClick={handleSave}) can never read as force=true.
  const handleSave = useCallback(async (opts?: { force?: boolean }): Promise<boolean> => {
    // The Office editor saves as you type (3 s after the last change); Done waits for that
    // last save, at most 5 s, so leaving never drops the final few seconds of typing. A save
    // that failed keeps the editor open, where its reason and the save-failed actions show (I1).
    if (office) { const r = await flushOffice(absolutePath); if (!r.ok) return false; setEditing(false); return true; }
    // The §2.2 empty-file guarantee: while content is null (the fetch
    // transient, an orphan, a binary file) there is NOTHING valid to save — a
    // write here would truncate the file to the placeholder draft. This is the
    // single highest-risk regression in the workstream; keep it hard-blocked.
    if (content === null) return false;
    // WHY only the explicit Keep mine action may overwrite a known conflict;
    // Save must not bypass the reader's unresolved choice or advance its base.
    if (conflict && !opts?.force) return false;
    // Saving a PREFIX would write 2 MB over the whole 8 MB file. Hard-blocked
    // here as well as at the affordance — main cannot detect truncation itself
    // (a shrinking file is legitimate), so this is a renderer-side guarantee.
    if (!canEditArtifact(contentInfo, content, tier)) {
      // Never a silent no-op: the button would otherwise do nothing at all.
      // Specific and accurate — this is the ONE reason this branch fires.
      setSaveError(`YouCoded is only showing part of this file (it is over ${formatBytes(EDIT_MAX_BYTES)}), so saving would overwrite the rest. Copy your changes out before closing.`);
      return false;
    }
    // WHY a save never goes out without a token (error inventory 2026-09-10, false
    // message 11): the token normally comes from startEdit's read, and if that read
    // failed or had not landed, the save sent no baseMtimeMs — and main's
    // write-authorization skips the "changed on disk" check when none arrives. Another
    // writer's newer version was silently overwritten behind a normal, successful save.
    // So with no token, read the file NOW and let what is on disk decide:
    //   · same text the editor loaded → nobody changed it; save guarded by THIS read's token.
    //   · different text              → it did change; raise the conflict banner, write nothing.
    //   · no longer there (orphan)    → there is no newer version to lose; save as before.
    //   · unreadable                  → the check cannot be made; refuse, and say so.
    // "Keep mine" (opts.force) skips all of this on purpose: it means overwrite.
    if (!opts?.force && mtimeRef.current === null) {
      let disk: any = null;
      try { disk = await (window.claude as any).artifacts.get(projectRoot, artifact.id); } catch { disk = null; }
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
    // A REJECTED save (the handler rethrows write errors) used to do nothing: the editor stayed open and no banner appeared (card #134).
    // It is a failed save like an answered one - the same "Save failed: <real reason>" banner, and the editor and draft stay as they are.
    let res: any;
    try {
      res = await (window.claude as any).artifacts.save(
        projectRoot, projectId, projectName, artifact.id, draft, sessionId, saveOpts
      );
    } catch (e) { res = { ok: false, error: plainMessage(e, 'the file could not be written') }; }
    if (res && res.ok) {
      if (typeof res.mtimeMs === 'number') mtimeRef.current = res.mtimeMs;
      clearDraft(draftKey(projectRoot, artifact.id));
      // After a successful save the file IS the draft: definitively whole, not
      // a prefix, and exactly this many bytes. Hand back the facts, not just
      // the text, so the next editability check is right.
      if (onDiskRead) {
        onDiskRead({ ok: true, content: draft, binary: false, truncated: false,
                     sizeBytes: new TextEncoder().encode(draft).length, mtimeMs: res.mtimeMs });
      } else {
        onContentChange(draft);
      }
      setEditing(false);
      setConflict(null);
      setSaveError(null);
      return true;
    }
    if (res && res.error === 'conflict') {
      // Disk moved under the token — surface the conflict UI instead of
      // silently clobbering whatever was written (spec §12.9).
      // WHY: a failed re-read must land in the 'could not be re-read' banner below, not reject handleSave (Keep mine never catches it).
      let disk: any = null;
      try { disk = await (window.claude as any).artifacts.get(projectRoot, artifact.id); } catch { disk = null; } // benign: null falls through to the visible 'could not be re-read' message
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

  // Ticking a task-list checkbox in the reading view (MarkdownView → onToggleTask): save the file with that one item
  // changed. WHY it re-reads the disk first and refuses on any difference: the reading view holds no concurrency token,
  // and a tick must never overwrite a newer version (same rule as handleSave's no-token path). On any refusal the
  // viewer is refreshed to what is on disk and the reason is shown, so the box never lies about what was saved.
  const handleToggleTask = useCallback(async (next: string) => {
    if (office || editing || content === null || conflict || next === content) return;
    if (!canEditArtifact(contentInfo, content, tier) || tier === 'needs-confirm') return;
    let disk: any = null;
    try { disk = await (window.claude as any).artifacts.get(projectRoot, artifact.id); } catch { disk = null; }
    if (!disk || !disk.ok || disk.orphan || typeof disk.mtimeMs !== 'number') {
      setSaveError("YouCoded couldn't check this file before saving, so the checkbox wasn't saved. Try again.");
      return;
    }
    if ((disk.content ?? '') !== content) {
      // Changed since it was drawn: show the new version instead and let the person tick again.
      if (onDiskRead) onDiskRead(disk); else onContentChange(disk.content ?? '');
      setSaveError('This file changed while you had it open, so the checkbox wasn\'t saved. It now shows the latest version.');
      return;
    }
    let res: any;
    try { res = await (window.claude as any).artifacts.save(projectRoot, projectId, projectName, artifact.id, next, sessionId, { baseMtimeMs: disk.mtimeMs }); }
    catch (e) { res = { ok: false, error: plainMessage(e, 'the file could not be written') }; } // same as above: a rejection is a failed save
    if (res && res.ok) {
      if (typeof res.mtimeMs === 'number') mtimeRef.current = res.mtimeMs;
      setSaveError(null);
      if (onDiskRead) {
        onDiskRead({ ok: true, content: next, binary: false, truncated: false,
                     sizeBytes: new TextEncoder().encode(next).length, mtimeMs: res.mtimeMs });
      } else {
        onContentChange(next);
      }
      return;
    }
    if (res && res.error === 'conflict') {
      // WHY: if this re-read fails, still show the 'checkbox wasn't saved' message below instead of rejecting silently.
      let again: any = null;
      try { again = await (window.claude as any).artifacts.get(projectRoot, artifact.id); } catch { again = null; } // benign: the message below is still shown
      if (again && again.ok && !again.orphan) { if (onDiskRead) onDiskRead(again); else onContentChange(again.content ?? ''); }
      setSaveError('This file changed while you had it open, so the checkbox wasn\'t saved. It now shows the latest version.');
      return;
    }
    setSaveError(saveErrorMessage(res));
  }, [office, editing, content, conflict, contentInfo, tier, projectRoot, projectId, projectName, artifact.id, sessionId, onDiskRead, onContentChange]);

  const handleCancel = useCallback(() => {
    clearDraft(draftKey(projectRoot, artifact.id));
    setDraft(content ?? '');
    setEditing(false);
    setConflict(null);
    setSaveError(null);
  }, [content, projectRoot, artifact.id]);
  // The refused-quit prompt's discard reaches the latest cancel (the effect below holds it).
  const cancelRef = useRef(handleCancel);
  cancelRef.current = handleCancel;

  // ── Conflict resolution actions ──
  const resolveKeepMine = useCallback(() => {
    // Deliberate force-overwrite: "Keep mine" MEANS clobber what is on disk,
    // so the concurrency token is skipped by design.
    handleSave({ force: true });
  }, [handleSave]);

  const resolveUseDisk = useCallback(() => {
    if (!conflict) return;
    // Accept whatever is on disk: update UI content and exit edit mode. The
    // action says "disk", not "Claude" — a watcher cannot know WHO wrote the
    // file (git checkout, formatter, another editor), and naming Claude would
    // be a guessed cause in a user-facing string (spec §8.2).
    clearDraft(draftKey(projectRoot, artifact.id));
    setDraft(conflict.disk);
    setEditing(false);
    setConflict(null);
    // The conflict's `disk` string came from an artifacts:get and may ITSELF be
    // a prefix. Re-read so the pane ends up holding content and metadata that
    // agree — accepting a conflict must not be a way to end up with a prefix
    // that still looks whole.
    if (onDiskRead) {
      // WHY explicit read actions own the same generation as watcher deliveries.
      const scope = readScope.current;
      (window.claude as any).artifacts.get(projectRoot, artifact.id)
        .then((res: any) => { if (scope.active) onDiskRead(res); })
        .catch(() => { /* keep the disk string already in hand */ });
    } else {
      onContentChange(conflict.disk);
    }
  }, [conflict, onContentChange, onDiskRead, projectRoot, artifact.id]);

  // "Load the whole file" on the partial-view banner. Re-asks WITHOUT the cap;
  // main still refuses above FULL_READ_MAX_BYTES, so this can never become an
  // unbounded read. Declared HERE with the other hooks — putting it lower would
  // place it after the loading/missing/error early returns, making it a
  // conditionally-called hook (React error + a lint failure).
  const loadFull = useCallback(() => {
    const scope = readScope.current;
    // Card #134 round 4: a refused or rejected read used to do nothing at all (the banner just stayed). Only the current file's
    // read speaks (scope.active), and a deliberate "file moved" answer (orphan) is not a failure.
    Promise.resolve((window.claude as any).artifacts.get(projectRoot, artifact.id, { full: true }))
      .then((res: any) => {
        if (!scope.active) return;
        if (res && res.ok === false && !res.orphan) { announceFailed('load the whole file', res.error); return; }
        if (onDiskRead) onDiskRead(res);
      }, (e: unknown) => { if (scope.active) announceFailed('load the whole file', e); });
  }, [projectRoot, artifact.id, onDiskRead]);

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
      // Retry across a few frames: the editor is a lazy chunk and mounts in an
      // effect, so it may not be registered yet when the host calls this right
      // after opening the file.
      let attempts = 0;
      const tryReveal = () => {
        if (revealLineIn(rootRef.current, line)) return;
        if (attempts++ < 20) setTimeout(tryReveal, 50);
      };
      tryReveal();
    },
    toggleComments: () => setCommentsMode((m) => (m === 'comments' ? 'reading' : 'comments')),
  }), [isEditable, editing, dirty, office, handleStartEdit, handleSave, handleCancel]);

  // Desktop app-quit / window-close guard while dirty (D3). Android never
  // fires beforeunload usefully — its back navigation goes through the
  // useEscClose stack in the hosts instead.
  // Also held in unsaved-editors so a quit refuses BEFORE teardown rather than meeting this
  // veto after every session was stopped (Task 6 fix round 9).
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', handler);
    // Named (file name only) and discardable from the refused-quit prompt (fix round 11).
    const release = holdUnsavedEditor({ name: artifact.path.split(/[\\/]/).pop() || artifact.path, discard: () => cancelRef.current() });
    return () => { window.removeEventListener('beforeunload', handler); release(); };
  }, [dirty]);

  // Notify the host whenever editability / edit-mode changes so its header
  // can swap the pencil ↔ save/cancel icons.
  useEffect(() => {
    onEditStateChange?.({ isEditable, editing, autosaves: office });
  }, [isEditable, editing, office, onEditStateChange]);

  // The Registry returns a real component for every type (heavy viewers —
  // pdf/docx/xlsx — are React.lazy, so they're code-split but still rendered
  // here). The <Suspense> boundary below resolves the lazy chunk transparently.
  // Read mode routes by file type; EDIT mode always routes to an actual
  // editor component — most read viewers (HtmlView iframe, CsvView grid) have
  // no edit UI, so "Edit" on those files used to render nothing.
  const ViewerComponent = editing
    ? (office ? OfficeInlineEditor : getEditViewer(artifact.path))
    : getViewer(artifact.path, {
        // Only assert text when a get response actually sniffed the bytes —
        // absent info keeps the registry's conservative extension routing.
        textHint: contentInfo ? contentInfo.binary === false : undefined,
        // Fix: a text extension whose bytes sniffed binary (.md with NUL
        // bytes) has content:null — its text viewer would render a blank
        // pane, so the registry reroutes it to BinaryFallback.
        binaryHint: contentInfo?.binary === true,
      });

  // Only text viewers render from `content`, so only they can be showing a
  // PREFIX. An over-cap .svg or .html takes the text path (SVG stays editable,
  // D5) but renders from its own bytes / a srcDoc — a banner there would
  // announce a partial view of something that is complete on screen.
  // A text-EXTENSION file whose bytes sniffed binary: the format is supported,
  // this file just isn't text. Told apart here (where the routing decision
  // lives) so the handoff can say which of the two it is.
  const sniffedBinaryTextFile = contentInfo?.binary === true
    && isTextContentViewer(getViewer(artifact.path));

  // Doc comments (round 2, Destin): only on a viewer that renders real text —
  // a binary preview (image/pdf/csv grid) has nothing a selection or a line
  // number could anchor to. Comments mode/Reading mode is a distinct toggle
  // now, not always-on: "kinda be a distinct 'mode' entered by the user".
  // Word and Excel files joined on 2026-09-24 (isCommentableBinaryViewer).
  const showComments = !editing && (isTextContentViewer(ViewerComponent) || isCommentableBinaryViewer(ViewerComponent));
  const showCodeRail = showComments && isCodeEditorViewer(ViewerComponent);
  // SessionDrawer's pane is a fixed ~480px regardless of window width, so the
  // review bar needs the PANE's own width, same reasoning as MarkdownView's
  // margin collapse (use-container-narrow.ts has the full WHY).
  const narrowPane = useNarrowByRef(rootRef, 640);

  // Reading mode is the default every time a file opens (brief: "READING
  // MODE (default when a file opens)") — reset on every artifact switch
  // rather than a single mount-time default, since this component instance
  // is reused across files (SessionDrawer/ProjectView never remount it).
  const [commentsMode, setCommentsMode] = useState<'reading' | 'comments'>('reading');
  const [focusThreadId, setFocusThreadId] = useState<string | undefined>(undefined);
  useEffect(() => { setCommentsMode('reading'); setFocusThreadId(undefined); }, [artifact.id]);
  // WHY read the store here too (Comments mode/ReadingHighlights each read
  // it independently): "Open in comments" on a RESOLVED thread must reveal
  // it — Comments mode hides resolved by default, and jumping to a thread
  // nobody can see would look like the link did nothing.
  // Card #207: an outside file's comments go by its real location (comment-target.ts).
  const commentAt = useMemo(() => commentTargetFor(artifact, projectRoot), [artifact.kind, artifact.path, artifact.absolutePath, projectRoot]);
  const { comments: pathComments, setShowResolved: setPathShowResolved } = useDocComments(commentAt.path, commentAt.projectRoot);
  // The Comments button's number counts OPEN comments only — "Comments 4"
  // with two already resolved read as four things still waiting on you.
  const openCount = pathComments.filter((c) => !c.resolved).length;
  // Rounds 11 + 15: measure where the comment cards actually are. The host
  // positions its floating buttons from this view's right edge, and the
  // cards' distance from that edge depends on the pane's framing, its
  // padding and whether its list shows a scrollbar — so it is measured, not
  // assumed. [data-comments-list] is the padded card list (cards sit 8px
  // inside it; its box already excludes the list's own scrollbar);
  // [data-comments-pane] is the pane's outer edge.
  const [paneGeom, setPaneGeom] = useState({ actionsRight: 8, actionsWidth: 240, paneLeft: 256, actionsBottom: 36 });
  useEffect(() => {
    if (commentsMode !== 'comments') return;
    const root = rootRef.current;
    let ro: ResizeObserver | null = null;
    // The pane mounts with the viewer (a lazy chunk): look on the next frame.
    const raf = requestAnimationFrame(() => {
      const list = root?.querySelector<HTMLElement>('[data-comments-list]');
      const pane = root?.querySelector<HTMLElement>('[data-comments-pane]');
      if (!root || !list || !pane) return;
      const measure = () => {
        const r = root.getBoundingClientRect();
        const l = list.getBoundingClientRect();
        const p = pane.getBoundingClientRect();
        // The host's floating buttons are positioned inside root's
        // offsetParent (the doc column, which also holds the metadata strip
        // below this view), so the bottom is measured from THAT box.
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

  // Round 4 (Destin): the Comments button lives in the host's header icon
  // row "alongside the other actions" — same imperative-handle + state
  // callback pattern the header already uses for Edit/Save.
  useEffect(() => {
    // paneVisible reports the full panel only: text viewers keep hoverable
    // highlights below 640px instead of a slim rail; code's panel stays full width.
    const paneVisible = commentsMode === 'comments' && showComments && (showCodeRail || !narrowPane);
    onCommentsStateChange?.({ available: showComments, active: commentsMode === 'comments', count: openCount, paneVisible, ...paneGeom });
  }, [showComments, showCodeRail, narrowPane, commentsMode, openCount, paneGeom, onCommentsStateChange]);
  // The comment panel's own × (review deck R-3).
  const closeCommentsPane = useCallback(() => setCommentsMode('reading'), []);
  const openComments = useCallback((commentId?: string) => {
    if (commentId) {
      if (pathComments.find((c) => c.id === commentId)?.resolved) setPathShowResolved(true);
      // An explicit click is always honoured once; only REMOUNTS are ignored
      // (CommentsMargin's HANDLED_THREADS).
      requestThreadAgain(commentAt.path);
      setFocusThreadId(commentId);
    }
    setCommentsMode('comments');
  }, [pathComments, setPathShowResolved, commentAt.path]);

  // CHANGE (Destin, testing the dev instance): code files used to force-
  // switch into the WHOLE Comments panel the instant a fresh draft appeared
  // (this used to be a `useEffect` calling `openComments(pathFocusId)` here,
  // added because CodeEditorView never wired up commentsMode/onOpenComments
  // at all — types.ts's own WHY: "CodeEditorView's simpler treatment ...
  // lives entirely in ActiveArtifactView instead" — and build-menu.ts's "Add
  // comment" writes straight into the store with no callback of its own, so
  // nothing flipped the mode without this). Code now matches markdown/text:
  // Reading mode renders `<CodeCommentPopover>` below (the same small
  // floating box ReadingHighlights shows, anchored through CM6's own
  // `coordsAtPos` instead of a DOM Range — CM6 virtualizes, so there's no
  // <mark> to measure), and the mode never has to change just to type a note.

  // Round 3 (item 6): Comments mode needs the margin's card width; the
  // drawer's DEFAULT ~480px pane (SessionDrawer's --right-pane-width) has
  // none, which is why it used to fall back to a bottom sheet that covered
  // the composer. Fix: entering Comments mode at that width flips the
  // drawer's existing Expand control — the same one the header's ⛶ button
  // drives — and flipping it back on exit restores exactly what the user
  // had. Reusing that shared flag (over inventing a second "wide" concept)
  // does mean it's global, not per-file: if the app window itself is under
  // 640px wide while Project View's file tab (already full-width in
  // practice, so narrowPane there is normally false) has Comments mode
  // open, exiting will also un-expand whatever chat session is behind it —
  // an accepted, rare edge case flagged in the round-3 report rather than
  // solved with a second, viewer-local width flag.
  const dispatch = useArtifactDispatchOptional();
  const drawerExpanded = useArtifactSelectorOptional((s) => s.drawerExpanded);
  const autoExpandedRef = useRef(false);
  const previousExpandedRef = useRef(drawerExpanded);
  // Round 3 coordinator review (defect 1): `narrowPane` starts `false` and
  // only becomes `true` once useNarrowByRef's ResizeObserver fires — one or
  // more frames after commentsMode flips to 'comments'. A deps array of just
  // `[commentsMode]` ran this ONCE, at the instant of the click, and missed
  // narrowPane's real value entirely (still measuring), so the auto-expand
  // silently never fired and the margin stayed at the default cramped
  // width — reproduced with the artifact list open AND closed. Depending on
  // narrowPane/drawerExpanded too makes the effect re-check as they settle;
  // `autoExpandedRef` still guards it to firing (and un-firing) exactly once.
  useEffect(() => {
    const justShrank = previousExpandedRef.current === true && drawerExpanded === false;
    previousExpandedRef.current = drawerExpanded;
    // WHY: Shrink means return to hover comments, not leave a hidden Comments mode active.
    // Release the expansion we owned before changing mode so neither this effect nor its
    // reading-mode cleanup toggles the drawer straight back open.
    if (justShrank && commentsMode === 'comments') {
      autoExpandedRef.current = false;
      setCommentsMode('reading');
      setFocusThreadId(undefined);
      return;
    }
    if (!dispatch) return; // no provider (e.g. a unit test rendering this in isolation) — nothing to reuse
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
  // Restore on unmount too (closing the file entirely while still expanded
  // for it) — otherwise the flag leaks past this component's own lifetime.
  useEffect(() => () => {
    if (autoExpandedRef.current) dispatch?.({ type: 'DRAWER_EXPAND_TOGGLED' });
  }, [dispatch]);

  const showPartialBanner = !editing
    && contentInfo?.truncated === true
    && typeof contentInfo.sizeBytes === 'number'
    && isTextContentViewer(ViewerComponent);

  // ── Read-lifecycle gate (the "no longer on disk" flash fix) ──
  // Rendered HERE, once, instead of per-viewer null-content branches, so every
  // viewer (code, markdown, html, csv, …) gets the same honest treatment.
  // `!editing` keeps a live editor (and its draft) on screen no matter what —
  // in practice editing is exited on every artifact switch, so these states
  // only ever show read-mode. Mounting the viewer only after the read resolves
  // is safe: ViewerErrorBoundary is keyed by artifact.id, so a switch remounts
  // the viewer tree anyway.
  if (!editing && readState.phase === 'loading') {
    // Quiet placeholder, house LoadingState primitive (braille spinner) —
    // local reads resolve in milliseconds, so this is usually a single frame.
    return (
      <div className="h-full flex items-center justify-center">
        <LoadingState what="file" />
      </div>
    );
  }
  if (!editing && readState.phase === 'missing') {
    // ONLY shown when artifacts:get genuinely returned orphan:true.
    // WHY ErrorState when the host can re-read (guide "File viewers" known deviation, 2026-10-13):
    // a missing file was a grey line with nothing to press. Try again re-runs the same read the
    // failed-read box below uses (onRetryRead), so a file put back — a branch switched back, an
    // undo — reappears without reopening it. A host with no re-read keeps the plain line.
    if (onRetryRead) {
      return (
        <div className="p-4">
          <ErrorState message="This file is no longer on disk." onRetry={onRetryRead} />
        </div>
      );
    }
    return <div className="text-fg-muted text-sm p-4">This file is no longer on disk.</div>;
  }
  if (!editing && readState.phase === 'error' && readState.code === 'too-large' && isRemoteMode()) {
    // A phone asked for a file over its preview ceiling. Not an error to retry —
    // the host answered honestly with the size — so the card offers Download
    // (questions deck 2026-09-10, Q-6/Q-8).
    return <RemoteFileCard path={readState.resolvedPath ?? absoluteArtifactPath(projectRoot, artifact)} sizeBytes={readState.sizeBytes} reason="too-large" projectRoot={projectRoot} artifactId={artifact.id} />;
  }
  if (!editing && readState.phase === 'error') {
    // The REAL failure with a Retry — never mapped to "no longer on disk"
    // (a permissions error is not a deleted file).
    return (
      <div className="p-4">
        {/* WHY no Try again without a handler (final review F38): it was wired to a no-op, a
            button that did nothing. With no way to retry here, the failure is the shared
            one-line error box (FieldError) with nothing to press. */}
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
      {/* Conflict banner — shown when the file changes on disk while the user
          has UNSAVED edits. Three actions: keep draft, accept the disk version,
          or view a real unified diff (shared UnifiedDiff renderer). */}
      {conflict && (
        // Theme-independent amber (matches ContextEditorOverlay's blast-radius
        // banner — the house pattern for warnings). The previous `dark:` variants
        // followed the OS color scheme, NOT the active YouCoded theme (the app
        // themes via data-theme, not a .dark class), so the banner could render
        // light-mode colors under a dark theme.
        // WHY the shared notice box (small-fixes-3#SF3-10): this was dark-amber words on a fixed
        // cream strip with underlined-text buttons — status colour in words, and underlined text is
        // not a button (guide "Buttons"). Now the warning notice box with its buttons inside at
        // the right, the way Unsaved changes before quit offers Discard / Save: the outlined
        // choices first, keeping your version (the save) filled last.
        <div className="px-3 py-2 shrink-0">
          <Callout tone="warning" actions={<>
            <Button size="sm" variant="secondary" onClick={() => setShowDiff((v) => !v)}>{showDiff ? 'Hide diff' : 'View diff'}</Button>
            <Button size="sm" variant="secondary" onClick={resolveUseDisk}>Use disk version</Button>
            <Button size="sm" onClick={resolveKeepMine}>Keep mine</Button>
          </>}>
            This file changed on disk while you were editing.
          </Callout>
        </div>
      )}
      {/* Save-failure banner — the real error, inline, dismissible. Replaces
          the old console-only failure path where a failed save looked identical
          to a successful one (§2.4). Theme-independent like the conflict banner. */}
      {saveError && (
        // The danger notice box with its Dismiss inside (small-fixes-3#SF3-10): it was dark-red words
        // on a fixed pink strip. The real error stays its words.
        <div className="px-3 py-2 shrink-0">
          <Callout tone="danger" actions={<Button size="sm" variant="secondary" onClick={() => setSaveError(null)}>Dismiss</Button>}>
            {saveError}
          </Callout>
        </div>
      )}
      {/* Real unified diff (jsdiff via the shared UnifiedDiff — same renderer as
          the tool cards). Direction: disk → draft, i.e. what "Keep mine" would
          change on disk. Replaces the old two-<pre> columns, which were not a
          diff at all (spec §6.2). */}
      {showDiff && conflict && (
        // WHY the bottom line on an outer box (2026-10-15, the one scroll fade): the diff fades at
        // its scrolled edges, and the fade is a mask — on this box it would fade its own bottom
        // line too while more is below. The outer box keeps the line and the 40% cap.
        <div className="border-b border-edge shrink-0 max-h-[40%] flex flex-col">
        <div className="scroll-mask overflow-auto min-h-0 p-2">
          {/* WHY SectionLabel (decisions "Heading ladder": small labels in normal case, no spaced
              capitals): this was the retired `tracking-wider uppercase` eyebrow. */}
          <SectionLabel className="mb-1">What keeping yours changes (disk → your draft)</SectionLabel>
          {/* fill: the wrapper above is already the scroll surface
              (overflow-auto max-h-[40%]) — without fill, UnifiedDiff's own
              15-line cap + button stacked a second scrollbar inside it and
              hid the rest of a long conflict diff behind that inner cap
              (review round 1, 2026-09-18). */}
          <UnifiedDiff oldStr={conflict.disk} newStr={draft} fill />
        </div>
        </div>
      )}
      <div className="flex-1 overflow-hidden flex">
        <div className="flex-1 min-w-0 h-full">
          {/* Boundary catches lazy chunk-load failures + viewer render crashes
              (Suspense alone can't — lazy() THROWS its rejection). Keyed by
              artifact so switching files retries with a clean slate. */}
          <ViewerErrorBoundary key={artifact.id} path={artifact.path}>
          {/* WHY CenterLoading: the shared LoadingState, one wording ("Loading file…") with the read
              above, not a second hand-typed "Loading viewer…" (guide "File viewers", 2026-10-13). */}
          <Suspense fallback={<CenterLoading what="file" />}>
            {/* Photo-only build: inside Suspense, so `shoot` marks the file only once its viewer loaded. */}
            <ScreenMark name={`chat/files/open/${artifact.id}`} />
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
              onStartEdit={handleStartEdit}
              onSaveEdit={handleSave}
              onToggleTask={isEditable ? handleToggleTask : undefined}
              onCancelEdit={handleCancel}
              hideControls={controlsInHeader}
              findBarOpen={findBarOpen}
              commentsMode={commentsMode}
              onOpenComments={openComments}
              focusThreadId={focusThreadId}
              projectRoot={commentAt.projectRoot}
            />
          </Suspense>
          </ViewerErrorBoundary>
        </div>
        {/* Code files: the same Comments panel, linked to LINES rather than
            in-text highlights (CM6 virtualises its DOM — CodeCommentsRail's
            own comment has the WHY). Comments mode only; Reading mode for code
            is the plain editor, full width, same as markdown. */}
        {showCodeRail && commentsMode === 'comments' && (
          <CodeCommentsRail path={commentAt.path} projectRoot={commentAt.projectRoot} />
        )}
        {/* CHANGE: Reading mode's own small floating box (see the import's
            WHY) — the code-file equivalent of ReadingHighlights' popover,
            replacing the old force-switch-to-panel effect. */}
        {showCodeRail && commentsMode === 'reading' && (
          <CodeCommentPopover path={commentAt.path} projectRoot={commentAt.projectRoot} />
        )}
      </div>
      {/* Partial-view notice — floats over the BOTTOM of the doc pane, in the
          spot the Edit pill would occupy (a file this large is read-only, so
          that pill is gone). Outside the viewer's scroll container, so it
          cannot scroll away and leave a partial view looking complete. */}
      {showPartialBanner && (
        <PartialFileBanner
          sizeBytes={contentInfo!.sizeBytes!}
          onLoadFull={loadFull}
          onOpenExternally={() => { void openPathFromChat(sessionId, absolutePath); }}
        />
      )}
    </div>
    </ChatOriginContext.Provider>
    </CommentsCloseContext.Provider>
    </CommentsActionsInPaneContext.Provider>
  );
});

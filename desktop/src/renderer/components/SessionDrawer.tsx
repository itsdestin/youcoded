// SessionDrawer — slide-in panel listing the files collected during a session ("push sidebar"): the selected
// file takes the full panel width and a collapsible, pinnable list narrows it. The per-file top bar offers
// click-to-rename, copy, download and fullscreen.
import { announceFailed } from '../utils/announce';
import { openFile } from '../utils/open-file';
import { useWatchedNotice } from '../state/watch-state';
import { useCopyFolder, WatchedFileRecords } from './mesh/WatchedFiles';
import { useProjectFiles } from './mesh/project-files';
import { useActiveProject } from '../hooks/useActiveProject';
import { revealFromChat } from '../utils/chat-shell';
import { isUnsupportedHere } from '../utils/ipc-error';
import { copyText } from './context-menu/clipboard';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useArtifactSelector, useArtifactDispatch } from '../state/ArtifactContext';
import { useTheme } from '../state/theme-context';
import { clampDrawerWidth, applyDrawerWidthVar } from '../state/drawer-width';
import { useEscClose } from '../hooks/use-esc-close';
import { useProjectWatch } from '../hooks/useProjectWatch';
import { useGitFileStatus } from '../hooks/useGitFileStatus';
import { useMissingArtifacts, refreshMissingArtifacts, checkableArtifactIds } from '../hooks/useMissingArtifacts';
import { gitFooterState } from '../utils/git-footer';
import { ActiveArtifactView, type ActiveArtifactHandle, type CommentsHeaderState } from './artifact-views/ActiveArtifactView';
import { MenuIcon } from './context-menu/menu-icons';
import { Menu, MenuItem } from './ui/Menu';
import { CommentsFloatingActions } from './comments/CommentsFloatingActions';
import { commentTargetFor } from './comments/comment-target';
import SessionPreviewPane from './SessionPreviewPane';
// COPY serves the "Referenced conversations" list below and the preview header (Resume + tag/note sheet), so
// this import stays if that list is removed.
import { COPY } from '../../shared/chatsearch-refs';
import { useArtifactContent, contentPathFor } from './artifact-views/useArtifactContent';
import { useUnsavedGuard } from './artifact-views/UnsavedChangesDialog';
import { ContentFindBar } from './ContentFindBar';
import { GitReviewView } from './git/GitReviewView';
import { DiscardConfirmDialog } from './git/DiscardConfirmDialog';
import { runGuardedDiscard } from './git/discard-guard';
import { fileTypeGroup } from '../../shared/artifacts/categorization';
import type { FileTypeGroup } from '../../shared/artifacts/categorization';
import { getCapabilities } from '../platform';
import { useFileVersionsScreen } from './artifact-views/use-file-versions-screen';
import { HistoryGlyph } from './office/office-icons';
import { canDownload, canShare, downloadFile, shareFile } from './artifact-views/download-file';
import { formatRelativeTime } from '../utils/format-time';
import { Button, CloseButton, Dialog, EmptyState, ErrorState, FieldError, Pill, SearchFilterPill, SectionLabel, Tooltip } from './ui';
import { FileFilterPopover } from './project-view/FileFilterPopover';
import { useResolvedConversations } from '../hooks/useResolvedConversations';
import { useTagRegistry } from '../hooks/useTagRegistry';
import { usePreviewMeta } from '../hooks/usePreviewMeta';
import { useNarrowViewport } from '../hooks/use-narrow-viewport';
import { useNarrowByRef } from '../hooks/use-container-narrow';
import { resumeBlockedReason, requestResume } from './tool-views/SessionRefActions';
import { TagGlyph } from './tags/glyphs';
import { SessionCardTags, SessionCardMeta, CompleteToggle } from './SessionCardDetails';
import { useResumeOptions, ResumeOptionsForm } from './ResumeOptions';
import type { PastSession } from '../../shared/types';
import { triggerTip } from './guide/tips';
import { SessionDetails } from './tags/SessionDetails';
import { useScrollFade } from '../hooks/useScrollFade';
import './ui/Dialog.css';
import { ScreenMark, useScreenOpen } from '../shoot-mode';
import { officeHeaderAction, useOfficeEditScreen, useOfficeVersions } from './office/use-office-edit-screen';
import { PanelIcon as Ic, PanelIconButton as IconBtn } from './panel-icon-button';
import { ArtifactListItem, statusInfo, lastModifiedInSession, fileNameOf, baseName, extOf, formatSize } from './session-drawer/file-row';

type SortKey = 'recent' | 'name';

// Under this width the list (210px) leaves the file too thin to read, so the two take turns. The default 480px
// panel keeps both.
const ONE_PANE_BELOW_PX = 440;

// Maps the rename IPC's error codes to user-facing copy. Falls back to a
// generic message so an unexpected code still surfaces *something* rather than
// silently keeping the old name.
function renameErrorCopy(code: unknown): string {
  switch (code) {
    case 'name-taken': return 'A file with that name already exists.';
    case 'invalid-name': return 'That name has characters that aren’t allowed.';
    case 'file-missing': return 'The original file is no longer on disk.';
    case 'artifact-not-found': return 'This file is no longer tracked.';
    // Fix: the default copy below tells the user to "try a different name",
    // which cannot work here — 'no-path' means the record's saved location
    // itself is invalid, not that the new name was rejected. Renaming can't
    // fix a bad stored path, so this needs its own message (error-message
    // standards: accurate, not a guess that sends the user down a dead end).
    case 'no-path': return 'This file’s saved location is invalid, so it can’t be renamed.';
    case 'protected-path': return 'This file is protected, so it can’t be renamed here.';
    case 'permission-denied': return 'This computer didn’t allow the rename. The file or folder may be read-only.';
    default: return 'Couldn’t rename the file.';
  }
}

// How long the file list will wait for the on-disk check before giving up and
// painting anyway. Short enough that nobody perceives it as loading, long
// enough to cover a local check on a large project. See listSettling below.
const SETTLE_HOLD_MS = 500;

interface Props {
  sessionId: string;
  projectRoot: string;
  projectId: string;
  projectName: string;
  /** The session's own working folder. Distinct from `projectRoot`, which is
   *  resolved through an ASYNC projects-index lookup and is therefore '' for
   *  the first moments of every drawer open. The on-disk check keys off this
   *  one so it can answer before the drawer paints — and so it shares its
   *  answer with the header file badge, which keys off the same value. */
  cwd: string;
}

// Floating Comments button, in the floating Edit cluster just left of Edit. Pressed (accent ring) while
// Comments mode is on; the count badge uses the header Files button's recipe (HeaderBar.tsx).
function CommentsBtn({ state, onClick }: { state: CommentsHeaderState; onClick: () => void }) {
  const title = state.active ? 'Back to reading' : 'Comments';
  return (
    // The shared Button: `raised` is for a control sitting ON content (solid fill and outline, so it stays
    // readable over the document).
    <Button
      variant="raised"
      size="lg"
      aria-pressed={state.active}
      title={title}
      onClick={onClick}
      className={`pointer-events-auto gap-2 shadow-lg ${state.active ? 'text-fg border-accent ring-1 ring-accent' : ''}`}
    >
      <MenuIcon name="comment" className="w-4 h-4" />
      Comments
      {/* G-19: label + muted numeral, never an accent badge (G-8). */}
      {state.count > 0 && <span className="text-fg-muted">{state.count}</span>}
    </Button>
  );
}

// Reveal-in-folder glyph — folder + eye at the corner (approved mockup 2-prime).
// Lives outside PATHS: the eye uses a thinner stroke (1.5) and a FILLED pupil,
// which the uniform-stroke Ic helper cannot express.
function RevealFolderIc({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M10.5 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.93a2 2 0 0 1 1.67.9l.81 1.2a2 2 0 0 0 1.69.9H20a2 2 0 0 1 2 2v3.5" />
      <path strokeWidth={1.5} d="M12.5 18.3s1.9-3.3 5.25-3.3S23 18.3 23 18.3s-1.9 3.3-5.25 3.3-5.25-3.3-5.25-3.3Z" />
      <circle cx="17.75" cy="18.3" r="1.3" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** The header's "open elsewhere" button: Open in Office for a file Office edits, otherwise Open with the
 *  default app. */
function OpenElsewhereBtn({ office, onOpenExternal }: { office: ReturnType<typeof officeHeaderAction>; onOpenExternal: () => void }) {
  if (office) return <IconBtn title={office.title} glyph={office.glyph} onClick={office.onClick} />;
  return <IconBtn name="external" title="Open with the default app" onClick={onOpenExternal} />;
}

interface FileAction { label: string; name?: 'share' | 'download' | 'copypath'; glyph?: React.ReactNode; run: () => void }

/** The open file's extra actions: a row of icons, or one "More" menu where the panel is thin. */
function FileActions({ actions, folded, copied }: { actions: Array<FileAction | false | null | '' | undefined>; folded: boolean; copied: boolean }) {
  const [open, setOpen] = useState(false);
  const list = actions.filter((a): a is FileAction => !!a);
  if (list.length === 0) return null;
  if (!folded) {
    return <>{list.map((a) => (a.name === 'copypath'
      ? <IconBtn key={a.label} name={copied ? 'check' : 'copypath'} title={copied ? 'Copied' : a.label} onClick={a.run} />
      : <IconBtn key={a.label} name={a.name} glyph={a.glyph} title={a.label} onClick={a.run} />))}</>;
  }
  return (
    <Menu open={open} onOpenChange={setOpen} align="right" label="File actions" className="w-44"
      trigger={<IconBtn name={copied ? 'check' : undefined} glyph={copied ? undefined : <MoreDots />} title={copied ? 'Copied' : 'More'} onClick={() => setOpen((v) => !v)} />}>
      {list.map((a) => <MenuItem key={a.label} onSelect={a.run}>{a.label}</MenuItem>)}
    </Menu>
  );
}

function MoreDots() {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" />
    </svg>
  );
}

// React.memo, and the reason it is worth the wrapper: this component lives
// inside ChatView, which re-renders on EVERY streamed token. Its five props are
// all plain strings that only change when you switch conversation or project, so
// a shallow compare skips the whole drawer — the file list, the open file's
// viewer, the git footer — for the entire length of a reply. It has no chat
// subscription of its own; the one thing it does watch is ITS session's slice
// of the artifact store (per-key selectors below), so another session's file
// activity does not redraw it either.
const LocalSessionDrawer = React.memo(function LocalSessionDrawer({ sessionId, projectRoot, projectId, projectName, cwd, watched }: Props & { /** the synced copy of a chat another device runs */ watched?: boolean }) {
  // One selector per value: each reads only THIS session's entry, so another session's file write does not
  // redraw this drawer. Defaults (`?? []`) stay outside the selectors: a fresh array inside reads as a change.
  const dispatch = useArtifactDispatch();
  const { showDeletedArtifacts, setShowDeletedArtifacts, drawerWidth, setDrawerWidth, resetDrawerWidth } = useTheme();
  const allArtifacts = useArtifactSelector((s) => s.sessionArtifacts[sessionId]) ?? [];
  // Drawer open/closed AND the selected artifact are per-session (remembered
  // across switches). This drawer instance belongs to `sessionId`.
  const drawerOpen = useArtifactSelector((s) => s.drawerOpenBySession[sessionId] ?? false);
  const activeArtifactId = useArtifactSelector((s) => s.activeArtifactBySession[sessionId] ?? null);
  // A previewed past conversation occupies the content pane INSTEAD of an
  // artifact — mutually exclusive with activeArtifactId (see artifact-tracker.ts).
  const activePreview = useArtifactSelector((s) => s.activeSessionPreviewBySession[sessionId] ?? null);
  // "Referenced conversations" list.
  const referenced = useArtifactSelector((s) => s.referencedSessionsBySession[sessionId]) ?? [];

  // ── Preview header: Resume + tag/note sheet ──
  // Called unconditionally (there is an early return below; rules of hooks). useResolvedConversations is a
  // no-op for `[]`, so an idle drawer costs nothing.
  const previewResolved = useResolvedConversations(activePreview ? [activePreview.id] : []);
  const previewRow = activePreview
    ? previewResolved.results.find((r) => (r.status === 'ok' ? r.id === activePreview.id : r.query === activePreview.id)) ?? null
    : null;
  // The Resume Browser's own registry — same tags, same colors, one source.
  const previewTagRegistry = useTagRegistry();
  // Tags/note come from the meta store, NOT the search index (A1): the index
  // only refreshes at launch/session-end, so it would show a tag as applied
  // (or missing) that the store already disagrees with. `usePreviewMeta`
  // returns a no-op api when `activePreview` is null.
  const previewMeta = usePreviewMeta(activePreview ? activePreview.id : null);
  const narrowViewport = useNarrowViewport();
  const [previewSheetOpen, setPreviewSheetOpen] = useState(false);
  // The tags tip's moment: the first time the drawer is on screen with the
  // Organize button that opens the tag editor (guide/tips.ts).
  useEffect(() => { if (activePreview) triggerTip('tags'); }, [activePreview]);
  // The same two session defaults the Resume Browser is handed by App. Read
  // here rather than threaded through the drawer's props: the drawer is
  // rendered from three places (chat, terminal, expanded) and none of them
  // carries them today.
  const [sessionDefaults, setSessionDefaults] = useState({ model: 'sonnet', skipPermissions: false });
  useEffect(() => {
    (window as unknown as { claude?: { defaults?: { get?: () => Promise<{ model?: string; skipPermissions?: boolean }> } } })
      .claude?.defaults?.get?.()
      .then((d) => { if (d) setSessionDefaults({ model: d.model ?? 'sonnet', skipPermissions: !!d.skipPermissions }); })
      .catch(() => {});
    // Read again per preview: the Skip permissions unlock may have changed in Settings since.
  }, [activePreview?.id]);
  // Session details is a Dialog now: it closes itself on Esc and on a click outside.
  // Sheet must not survive a preview swap/close — reopening on a DIFFERENT
  // conversation's Preview click must not silently show the outgoing one's
  // still-open tag sheet.
  useEffect(() => { setPreviewSheetOpen(false); }, [activePreview?.id]);

  // The resume card at the foot of the preview. `previewRow` is resumable only once `chatsearch:resolve`
  // answers 'ok'; until then, or when it cannot be resumed here, the card says why instead of offering Resume.
  const previewOk = previewRow && previewRow.status === 'ok' ? previewRow : null;
  const previewBlockedReason = previewOk ? resumeBlockedReason(previewOk) : null;
  const previewNotReadyReason = previewOk
    ? previewBlockedReason
    : previewRow?.status === 'ambiguous'
      ? COPY.ambiguousId(previewRow.candidates.length)
      : previewRow?.status === 'unknown'
        ? COPY.unknownId
        : previewResolved.loading ? COPY.lookingUp(1) : COPY.unknownId;
  // The conversation in the shape the card parts take. The search index does
  // not record a file size (0 → not shown) or the last model, so the details
  // line is the date; tags, note and flags come from the meta store.
  const previewCard: PastSession | null = previewOk && activePreview ? {
    sessionId: previewOk.id,
    name: activePreview.title || previewOk.title,
    projectSlug: previewOk.projectSlug,
    projectPath: previewOk.projectPath,
    lastModified: Date.parse(previewOk.lastActive) || 0,
    size: 0,
    provider: previewOk.provider,
    flags: previewMeta.loading ? { complete: previewOk.complete } : previewMeta.flags,
    tags: previewMeta.tags,
    note: previewMeta.note || undefined,
    missingProject: previewOk.missingProject,
    notSyncedYet: previewOk.notSyncedYet,
  } : null;
  const previewResume = useResumeOptions(sessionDefaults.model, sessionDefaults.skipPermissions);
  // Fresh choices for each previewed conversation, from the Settings defaults
  // once they have loaded.
  useEffect(() => {
    previewResume.resetFor(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resetFor is redefined every render.
  }, [activePreview?.id, sessionDefaults.model, sessionDefaults.skipPermissions]);
  // Live external-change events while the drawer is actually visible — the
  // watcher in main is refcounted, so open drawers on the same project share one.
  // (Subscribed below, after listRetry exists: a reconnect re-lists through it.)
  // Set when a pill click couldn't resolve; cleared on next click/selection/close.
  const pillError = useArtifactSelector((s) => s.pillError?.[sessionId] ?? null);
  // Set while a tapped file is still being looked up (its name), or the drawer would open onto "Nothing here
  // yet" for seconds on a phone.
  const pillPending = useArtifactSelector((s) => s.pillPending?.[sessionId] ?? null);

  // Re-list this session's files whenever the drawer opens against a RESOLVED project root (useActiveProject),
  // which is not always the raw cwd: the drawer must show what is on disk now.
  // The real message when the list could not be fetched: a failure is a state with a Retry, never an empty
  // list that claims to know.
  const [listError, setListError] = useState<string | null>(null);
  const [listRetry, setListRetry] = useState(0);
  // Over remote access the files the assistant touched while the phone was
  // disconnected never arrived as events — re-list once the watch is back
  // (batch 3, R12). The desktop never fires the reconnect.
  useProjectWatch(drawerOpen && projectRoot ? projectRoot : null, () => setListRetry((n) => n + 1));
  useEffect(() => {
    if (!drawerOpen || !projectRoot || !sessionId) return;
    let cancelled = false;
    setListError(null);
    window.claude.artifacts?.listSession?.(sessionId, projectRoot)
      .then((r: any) => {
        if (cancelled) return;
        if (r && r.ok === false) { setListError(typeof r.error === 'string' ? r.error : ''); return; }
        if (!r?.ok || !Array.isArray(r.artifacts)) return;
        dispatch({ type: 'SESSION_ARTIFACTS_LOADED', sessionId, artifacts: r.artifacts });
      })
      .catch((err: any) => {
        // The drawer keeps whatever rows it already had, and says why it could
        // not refresh them — never a guess about the cause.
        if (!cancelled) setListError(err?.message ? String(err.message) : '');
      });
    return () => { cancelled = true; };
  }, [drawerOpen, projectRoot, sessionId, dispatch, listRetry]);

  // Multi-select type filter; EMPTY set = all types. Matches Project View.
  const [types, setTypes] = useState<ReadonlySet<FileTypeGroup>>(() => new Set());
  const [searchQuery, setSearchQuery] = useState('');  // filter the artifact list
  const searchQueryLower = searchQuery.trim().toLowerCase();
  // Orphans (files gone from disk) are folded into the same "deleted" state as explicit delete versions. The
  // verdict lives in a project-scoped shared cache that is never cleared before its replacement arrives, so the
  // list is settled on the first frame (hooks/useMissingArtifacts.ts).
  const checkableIds = useMemo(() => checkableArtifactIds(allArtifacts), [allArtifacts]);
  const { missingIds: orphanIds, known: orphansKnown } =
    useMissingArtifacts(cwd || null, checkableIds);
  // Opening the drawer re-verifies disk state even when the id set has not
  // changed — the moment the list is about to be READ is the moment it most
  // needs to be right. It refreshes IN PLACE, so nothing blanks meanwhile.
  useEffect(() => {
    if (!drawerOpen || !cwd || checkableIds.length === 0) return;
    void refreshMissingArtifacts(cwd, checkableIds);
    // Dep is the whole ARRAY (plus the drawer-open edge), not the id set the hook watches: a rename, status flip
    // or re-created file changes what is on disk without changing ids. Back-to-back requests coalesce.
  }, [drawerOpen, cwd, allArtifacts, checkableIds]);

  // Files of a synced project that are not on this device yet are not on disk, and are not deleted either.
  const away = useProjectFiles(projectRoot);
  const artifacts = useMemo(() => {
    return allArtifacts.filter((a) => {
      if (types.size > 0 && !types.has(fileTypeGroup(a.path))) return false;
      const isDeleted = a.status === 'deleted' || (orphanIds.has(a.id) && !away.has(a.path));
      if (isDeleted && !showDeletedArtifacts) return false;
      return true;
    });
  }, [allArtifacts, showDeletedArtifacts, orphanIds, types, away]);
  const hiddenCount = allArtifacts.length - artifacts.length;
  // Deleted files "Show deleted" would add to the list as it is filtered and searched now.
  const hiddenDeletedCount = useMemo(() => {
    if (showDeletedArtifacts) return 0;
    const q = searchQueryLower;
    return allArtifacts.filter((a) => (a.status === 'deleted' || orphanIds.has(a.id))
      && (types.size === 0 || types.has(fileTypeGroup(a.path)))
      && (!q || (a.path.split('/').pop() ?? a.path).toLowerCase().includes(q))).length;
  }, [allArtifacts, showDeletedArtifacts, orphanIds, types, searchQueryLower]);
  // Look up the open document in the UNFILTERED list — toggling "Hide code" /
  // "Show deleted" while viewing a now-filtered-out file must not blank the
  // content pane (the file is still open; only the LIST hides it).
  const active = allArtifacts.find((a) => a.id === activeArtifactId);
  // Photo-only build: `shoot` opens a file in the viewer by id (fixture files a-sent-chart,
  // a-sent-diagram, a-sent-pdf).
  useScreenOpen('chat/files/open', (id) => { if (id) dispatch({ type: 'ACTIVE_ARTIFACT_SET', sessionId, artifactId: id }); }, allArtifacts.map((a) => a.id));
  // Fetch, null-gate on switch and loading/missing/error phases live in useArtifactContent, so "loading" is
  // never read as "no longer on disk".
  const { content, setContent, contentInfo, contentState, retryRead, applyDiskRead } =
    useArtifactContent(projectRoot, active?.id ?? null, contentPathFor(active));

  // ── B2 panel UI state ──
  // The list stays open once toggled; it closes on the ☰ toggle, on selecting an
  // artifact, or on entering edit mode. (No pin — that was removed by request.)
  const [listOpen, setListOpen] = useState(false);  // push list shown
  const expanded = useArtifactSelector((s) => s.drawerExpanded);            // fill-the-region (shared, drives ChatView)
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  // Inline rename failure message (e.g. name taken). Null = no error.
  const [renameError, setRenameError] = useState<string | null>(null);
  // Guards against the Enter-then-blur double-commit (both fire on the input).
  const renameActiveRef = useRef(false);
  // Lets us re-focus the rename input after a failed commit (autoFocus only
  // fires on first mount; the field stays mounted across a failed attempt).
  const renameInputRef = useRef<HTMLInputElement>(null);
  // Edit control is owned by ActiveArtifactView; the header drives it through
  // this ref + mirrors its state so the toolbar can swap pencil ↔ save/cancel.
  const editRef = useRef<ActiveArtifactHandle>(null);
  useFileVersionsScreen(editRef, (id) => dispatch({ type: 'ACTIVE_ARTIFACT_SET', sessionId, artifactId: id }));
  useOfficeEditScreen(editRef, (id) => dispatch({ type: 'ACTIVE_ARTIFACT_SET', sessionId, artifactId: id }), allArtifacts.map((a) => a.id));
  const [editState, setEditState] = useState<{ isEditable: boolean; editing: boolean; autosaves?: boolean; versions?: boolean; banner?: boolean; bannerHeight?: number }>({ isEditable: false, editing: false });
  const [commentsState, setCommentsState] = useState<CommentsHeaderState>({ available: false, active: false, count: 0, paneVisible: false, actionsRight: 8, actionsWidth: 240, paneLeft: 256, actionsBottom: 36 });
  // The floating buttons stand on the strip under the file, which can wrap onto more lines.
  const [footerEl, setFooterEl] = useState<HTMLDivElement | null>(null);
  const [footerHeight, setFooterHeight] = useState(0);
  useEffect(() => {
    if (!footerEl || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setFooterHeight(footerEl.offsetHeight));
    ro.observe(footerEl);
    return () => ro.disconnect();
  }, [footerEl]);
  // A bar over the foot of the file (Large file, View only) takes the buttons' spot: stand above it.
  const floatBottom = Math.max(36, footerHeight);
  // 68 clears a one-line bar; a wrapped one (phone width) is taller.
  const bannerLift = editState.banner ? Math.max(68, (editState.bannerHeight ?? 0) + 22) : 0;
  // Entering Comments mode folds the file list away however it was entered
  // (the Comments button, clicking a highlight, a sent pill) — the floating
  // comment actions share Edit's hide-while-the-list-is-open rule, so with the
  // list open "Ask Your Assistant" would be hidden the moment the mode opened.
  useEffect(() => {
    if (commentsState.active) setListOpen(false);
  }, [commentsState.active]);
  // D3: every navigation away from a dirty editor goes through this guard
  // (Save / Discard / Cancel dialog) instead of silently discarding the draft.
  const { guard: guardUnsaved, dialog: unsavedDialog, askForScreenshot } = useUnsavedGuard(
    editRef, active ? (active.path.split('/').pop() ?? active.path) : 'This file');
  // Content pane node — the list collapses when the user engages the artifact
  // here (clicks into it or scrolls it), not when they merely preview by
  // clicking list rows.
  const contentRef = useRef<HTMLDivElement>(null);
  const asideRef = useRef<HTMLDivElement>(null);
  const tightPanel = useNarrowByRef(asideRef, ONE_PANE_BELOW_PX);
  // A phone already takes turns by CSS; a thin side panel does the same.
  const oneAtATime = narrowViewport || tightPanel;
  const [findOpen, setFindOpen] = useState(false);     // Ctrl+F find-in-document
  const [sortBy, setSortBy] = useState<SortKey>('recent');
  // Taking turns, an open list hides the content: anything opened from elsewhere (a chat pill, a row under
  // "referenced", a panel dragged thin) must put it away. A count, not the file id: re-opening the same file counts.
  const openedCount = useArtifactSelector((s) => s.openedCountBySession?.[sessionId]);
  // Also when nothing is left open: the list shows by itself then, and a leftover "open" would swallow an Escape.
  const nothingOpen = !active && !activePreview;
  useEffect(() => {
    if (oneAtATime) setListOpen(false);
  }, [oneAtATime, openedCount, nothingOpen]);

  // Sort and visibility toggles sit behind ONE trigger (FileFilterPopover). Click-outside is owned HERE: the
  // parent wraps trigger AND popover in one ref and closes on mousedown outside it.
  const [filterOpen, setFilterOpen] = useState(false);
  const filterWrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!filterOpen) return;
    const onDown = (e: MouseEvent) => {
      if (filterWrapRef.current && !filterWrapRef.current.contains(e.target as Node)) {
        setFilterOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [filterOpen]);
  const canOpenInOs = getCapabilities().openInOs, canGit = getCapabilities().git; // R4-1: two capabilities (was one `getPlatform() === 'electron'` for both)
  const gitReviewOpen = useArtifactSelector((s) => s.gitReviewBySession?.[sessionId] ?? false);
  // Footer git status only for the open file, only while the drawer is visible.
  const gitStatus = useGitFileStatus(projectRoot, active && canGit ? active.path : null, drawerOpen, active?.id ?? null);
  const gitFooter = gitFooterState(gitStatus);
  // Discard confirm. discardError is the review view's one error surface (its externalError prop), cleared when
  // a new git op runs inside the view and when review closes.
  const [discardAsk, setDiscardAsk] = useState<{ willTrash: boolean } | null>(null);
  // WHY (screen coverage): photo-only build. `shoot` opens a file and raises the Revert confirm / the "Unsaved changes" prompt
  // directly (the real routes are Review changes → Revert, and Edit → Esc, but a mark must show BEFORE any click). Same states
  // those routes set; nothing else changes. No-ops outside the photo-only build.
  useScreenOpen('chat/files/revert', (id) => { if (id) { dispatch({ type: 'ACTIVE_ARTIFACT_SET', sessionId, artifactId: id }); setDiscardAsk({ willTrash: false }); } }, allArtifacts.map((a) => a.id));
  useScreenOpen('chat/files/unsaved', (id) => { if (id) { dispatch({ type: 'ACTIVE_ARTIFACT_SET', sessionId, artifactId: id }); askForScreenshot(); } }, allArtifacts.map((a) => a.id));
  const [discardError, setDiscardError] = useState<string | null>(null);
  // Token for in-flight discards (runGuardedDiscard): bumped on close so a late error cannot surface in a
  // reopened review.
  const discardRunRef = useRef(0);
  const closeGitReview = useCallback(() => {
    discardRunRef.current += 1;
    setDiscardError(null);
    dispatch({ type: 'GIT_REVIEW_CLOSED', sessionId });
  }, [dispatch, sessionId]);

  // No selection AND no preview → force the list visible so the user can
  // pick something. A live preview counts as a selection, same as an artifact.
  const showList = !active && !activePreview ? true : listOpen;

  // ── Rename: the filename itself is the trigger ──
  const startRename = useCallback(() => {
    if (!active) return;
    setRenameDraft(baseName(active.path));
    setRenameError(null);
    renameActiveRef.current = true;
    setRenaming(true);
  }, [active]);

  const cancelRename = useCallback(() => {
    renameActiveRef.current = false;
    setRenaming(false);
    setRenameError(null);
  }, []);

  // `viaEnter` distinguishes an explicit Enter commit from a blur commit. On a
  // failed Enter we re-focus the field so the user can immediately retry; on a
  // failed blur we keep the field open with the error but DON'T steal focus
  // back (that would trap the cursor — you could never click away from a bad
  // name). Either way the error is shown rather than silently swallowed.
  const commitRename = useCallback(async (viaEnter = false) => {
    if (!renameActiveRef.current || !active) return;
    renameActiveRef.current = false;
    const next = renameDraft.trim();
    if (!next || next === baseName(active.path)) { // unchanged / empty → no-op
      setRenaming(false);
      setRenameError(null);
      return;
    }
    // A file with no record changes id when renamed, which would strand unsaved typing.
    if ((active as any).discovered && editRef.current?.dirty) {
      setRenameError('Save or cancel your changes first.');
      renameActiveRef.current = true;
      return;
    }
    let res: any;
    try { res = await window.claude.artifacts.rename(projectRoot, active.id, next); }
    catch (e) { // WHY: "not available here" (phone/remote; the shim says so itself) is not a failed rename: close quietly. Any other rejection is.
      if (isUnsupportedHere(e)) { setRenaming(false); setRenameError(null); return; } res = { ok: false, rejected: e }; }
    if (res?.ok) {
      setRenaming(false);
      setRenameError(null);
      // No record holds a file opened from a chat link: move the one on screen to its new path.
      if ((active as any).discovered && res.newPath) {
        dispatch({ type: 'SESSION_ARTIFACT_UPSERTED', sessionId, artifact: { ...active, id: res.newPath, path: res.newPath }, replaces: active.id });
      }
      // Re-list from the (now-updated) sidecar so the header + list show the new name.
      const r = await window.claude.artifacts.listSession(sessionId, projectRoot);
      if (r?.ok && Array.isArray(r.artifacts)) {
        dispatch({ type: 'SESSION_ARTIFACTS_LOADED', sessionId, artifacts: r.artifacts });
      }
    } else {
      // Failure (name-taken / invalid / etc.) — keep the field open with the old
      // name and surface WHY, so the rename doesn't silently appear to do nothing.
      setRenameError(res?.rejected ? "Couldn't rename this file." : renameErrorCopy(res?.error));
      renameActiveRef.current = true; // re-arm so the next Enter/blur commits again
      setRenaming(true);
      if (viaEnter) requestAnimationFrame(() => renameInputRef.current?.focus());
    }
  }, [active, renameDraft, projectRoot, sessionId, dispatch]);

  // Absolute on-disk path of the active artifact (for copy-path + reveal).
  // Forward slashes throughout — mixing a backslash projectRoot with '/' joins
  // reads broken in the clipboard on Windows.
  const absolutePath = active
    ? (active.kind === 'internal'
        ? `${projectRoot.replace(/\\/g, '/').replace(/\/+$/, '')}/${active.path.replace(/\\/g, '/')}`
        : (active.absolutePath ?? active.path))
    : '';

  // ── Toolbar actions ──
  // A tick after Copy path: a phone never shows the hover hint.
  const [copiedPath, setCopiedPath] = useState(false);
  // A held, cleared timer: the reset must not fire after the drawer has gone.
  const copiedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  const handleCopyPath = useCallback(() => {
    if (!absolutePath) return;
    void copyText(absolutePath).then((ok) => {
      if (!ok) { announceFailed('copy the path'); return; }
      setCopiedPath(true);
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopiedPath(false), 1500);
    });
  }, [absolutePath]);

  const handleReveal = useCallback(() => {
    if (absolutePath) revealFromChat(sessionId, absolutePath);
  }, [absolutePath, sessionId]);

  const officeVersions = useOfficeVersions(active ? absolutePath : null, () => { retryRead(); setListRetry((n) => n + 1); });

  // Open the file with the OS default app (HTML→browser, .docx→Word, etc.) —
  // the right action for formats the in-app viewer can't fully render. Desktop
  // only (shell.openPath); the button is gated on canOpenInOs like Reveal.
  const handleOpenExternal = useCallback(() => {
    if (absolutePath) openFile(absolutePath, 'open the file', sessionId);
  }, [absolutePath, sessionId]);

  // A phone cannot reveal or open a file on another computer, so it gets Download. The project and record go
  // along so the host can authorize a tracked file through its record.
  const handleDownload = useCallback(() => {
    if (absolutePath) void downloadFile(absolutePath, active ? { projectRoot, artifactId: active.id } : undefined);
  }, [absolutePath, active, projectRoot]);
  const handleShare = useCallback(() => { if (absolutePath) void shareFile(absolutePath); }, [absolutePath]);

  // Rows to render: the filtered set, narrowed by the search box and sorted.
  // Search/sort affect ONLY the rendered list — not `artifacts`, which still
  // backs the active-artifact lookup (so searching never hides the open file).
  const listedArtifacts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const arr = q
      ? artifacts.filter((a) => (a.path.split('/').pop() ?? a.path).toLowerCase().includes(q))
      : artifacts.slice();
    arr.sort((a, b) => {
      if (sortBy === 'name') return fileNameOf(a).localeCompare(fileNameOf(b));
      // "Recent first" must agree with what the rows actually display — the
      // row shows THIS session's latest version, so sort on that same value
      // (not the record-global lastModified) or the order and the dates
      // shown can visibly disagree.
      return (
        (lastModifiedInSession(b, sessionId) || '').localeCompare(lastModifiedInSession(a, sessionId) || '')
      ); // recent first
    });
    return arr;
  }, [artifacts, searchQuery, sortBy, sessionId]);

  // True only until the FIRST on-disk check for this folder has settled. That
  // is normally already done before this drawer even mounts: the header's file
  // badge (useArtifactCount) runs the same check against the same cwd from the
  // moment a session exists, and shares its answer through the same cache. The
  // flag covers the cold case — a session whose files were never counted — where
  // painting rows now would mean removing some of them a round trip later.
  // Nothing renders in that window: not the rows, and not the empty state
  // either, since "Nothing here yet" would be its own wrong-then-corrected
  // flash.
  //
  // Two escape hatches, because a permanently blank file list is a far worse
  // failure than the flash this replaces: the hold never engages without a cwd
  // to check against (`cwd` is optional on both call sites), and it releases
  // after SETTLE_HOLD_MS regardless, so a slow or wedged check degrades to the
  // old behaviour instead of a dead-end empty pane.
  const [holdExpired, setHoldExpired] = useState(false);
  useEffect(() => {
    if (orphansKnown) return;
    const t = setTimeout(() => setHoldExpired(true), SETTLE_HOLD_MS);
    return () => clearTimeout(t);
  }, [orphansKnown]);
  const listSettling = !!cwd && !orphansKnown && !holdExpired && checkableIds.length > 0;

  // Collapse the list once the person engages the previewed file: a click, wheel or swipe. Not 'scroll':
  // viewers scroll themselves (a PDF keeps its page when the pane narrows), which closed the list at once.
  useEffect(() => {
    if (!listOpen) return;
    const node = contentRef.current;
    if (!node) return;
    const close = () => setListOpen(false);
    node.addEventListener('mousedown', close);
    node.addEventListener('wheel', close, { passive: true });
    node.addEventListener('touchmove', close, { passive: true });
    return () => {
      node.removeEventListener('mousedown', close);
      node.removeEventListener('wheel', close);
      node.removeEventListener('touchmove', close);
    };
  }, [listOpen]);

  // Ctrl/Cmd+F opens find-in-document — but only when the pointer or the keyboard is in the
  // drawer, so it doesn't hijack Ctrl+F while the user is working in the chat.
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
        if (active && (asideRef.current?.matches(':hover') || asideRef.current?.contains(document.activeElement))) {
          e.preventDefault();
          // CodeMirror viewers get CM6's own search panel — ContentFindBar
          // walks rendered DOM text and CM6 virtualizes, so it would silently
          // find only the viewport's matches.
          if (editRef.current?.openFind?.()) return;
          setFindOpen(true);
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [drawerOpen, active]);

  // Remove a tracking RECORD (never the file on disk). If the removal fails
  // (Android stub, write conflict) it quietly no-ops — same graceful-degrade
  // contract as rename on mobile.
  const handleRemoveRecord = useCallback(async (artifactId: string) => {
    let res: any;
    try { res = await window.claude.artifacts.removeRecord?.(projectRoot, artifactId); } catch (e) { announceFailed('remove this from the list', e); return; }
    // An answered refusal is a failure the person should hear about. No removeRecord at all (phone stub) stays quiet: nothing was attempted.
    if (!res?.ok) { if (res) announceFailed('remove this from the list', res.error); return; }
    if (activeArtifactId === artifactId) dispatch({ type: 'ACTIVE_ARTIFACT_CLEARED', sessionId });
    const refreshed = await window.claude.artifacts.listSession(sessionId, projectRoot);
    if (refreshed?.ok && Array.isArray(refreshed.artifacts)) {
      dispatch({ type: 'SESSION_ARTIFACTS_LOADED', sessionId, artifacts: refreshed.artifacts });
    }
  }, [projectRoot, sessionId, activeArtifactId, dispatch]);

  // ArtifactListItem is React.memo'd on data props alone, so onSelectId/onRemoveId must keep one identity across
  // this component's re-renders (search typing, filters) or every row redraws. `rowActions` holds the latest
  // values and the two callbacks read through it, so a skipped row still fires the newest behaviour (the latest
  // handlers ref that SkillCard and ResumeBrowser's RowMemo use).
  const rowActions = useRef({
    renaming, oneAtATime, activeArtifactId, guardUnsaved, dispatch,
    sessionId, setListOpen, cancelRename, handleRemoveRecord,
  });
  rowActions.current = {
    renaming, oneAtATime, activeArtifactId, guardUnsaved, dispatch,
    sessionId, setListOpen, cancelRename, handleRemoveRecord,
  };
  const onSelectId = useCallback((id: string) => {
    const { renaming, oneAtATime, activeArtifactId, guardUnsaved, dispatch, sessionId, setListOpen, cancelRename } = rowActions.current;
    // Preview-on-click: set the active artifact but KEEP the list open so the
    // user can click across artifacts to preview them. The list collapses
    // only when they engage the content pane (see the contentRef effect:
    // click into it or scroll it).
    // Cancel any in-progress rename first so its open field doesn't bleed
    // onto the newly-selected artifact.
    if (renameActiveRef.current || renaming) cancelRename();
    // Where the list and the file take turns (drawer-body below), a tap must SHOW the file.
    const keepListOpen = !oneAtATime;
    // Re-selecting the open file never discards anything — skip the guard.
    if (id === activeArtifactId) { setListOpen(keepListOpen); return; }
    guardUnsaved(() => {
      dispatch({ type: 'ACTIVE_ARTIFACT_SET', sessionId, artifactId: id });
      setListOpen(keepListOpen);
    });
  }, []);
  const onRemoveId = useCallback((id: string) => {
    rowActions.current.handleRemoveRecord(id);
  }, []);

  // ── ESC / back: rename → find → edit → expand → gitReview → list → active → drawer ──
  const handleBack = useCallback(() => {
    if (renameActiveRef.current) { cancelRename(); return; }
    if (findOpen) { setFindOpen(false); return; }
    if (editState.editing) { guardUnsaved(() => editRef.current?.cancelEdit()); return; }
    if (expanded) { dispatch({ type: 'DRAWER_EXPAND_TOGGLED' }); return; }
    if (gitReviewOpen) { closeGitReview(); return; }
    if (listOpen) { setListOpen(false); return; }
    // A live preview backs out to the list before the drawer closes, same
    // step as an open artifact — Esc/back must not jump straight past it.
    if (activePreview) { dispatch({ type: 'SESSION_PREVIEW_CLEARED', sessionId }); return; }
    if (activeArtifactId) { dispatch({ type: 'ACTIVE_ARTIFACT_CLEARED', sessionId }); return; }
    dispatch({ type: 'DRAWER_CLOSED', sessionId });
  }, [findOpen, editState.editing, expanded, gitReviewOpen, listOpen, activePreview, activeArtifactId, dispatch, cancelRename, sessionId, guardUnsaved, closeGitReview]);

  // layeredWhile: the app opens this drawer itself mid-reply, and Escape is how the user stops the assistant. It
  // takes at most one Escape while the keyboard is in the chat; layer-by-layer peeling applies only while focus
  // is inside (use-esc-close.tsx EscStore.activeTop).
  const focusInsideDrawer = useCallback(() => !!asideRef.current?.contains(document.activeElement), []);
  useEscClose(drawerOpen, handleBack, { layeredWhile: focusInsideDrawer });

  // Drag-to-resize state. These hooks MUST stay above the `!drawerOpen` early return (rules of hooks).
  const dragState = useRef<{ startX: number; startWidth: number } | null>(null);
  const dragRaf = useRef(0);
  const [dragging, setDragging] = useState(false);
  // WHY: only fade the file list when files really continue past a scroll edge;
  // hooks must stay above the early return so the drawer can open/close safely.
  const listScrollRef = useScrollFade<HTMLDivElement>();

  if (!drawerOpen) return null;

  // ── List column (shared by the no-selection and push-sidebar layouts) ──
  const listInner = (
    <>
      <div data-session-files-header className="flex items-center justify-between min-h-14 px-4 py-3 shrink-0">
        {/* "Files" is the plain word for what this lists; "Session" marks it as one session's activity log, vs
            the project-wide set in Project View. */}
        <span className="text-base font-semibold text-fg">Session files{listSettling ? '' : ` (${listedArtifacts.length})`}</span>
        {/* Only in the list-only shape (no artifact, no preview) — once
            either is showing, the top bar's own Close icon covers this, and
            showing both would be a redundant second close button. */}
        {!active && !activePreview && (
          <Tooltip text="Close drawer">
            <CloseButton
              onClick={() => guardUnsaved(() => dispatch({ type: 'DRAWER_CLOSED', sessionId }))}
              label="Close drawer"
            />
          </Tooltip>
        )}
      </div>
      {/* Search + filter use the SHARED SearchFilterPill, the same control as the Project View files toolbar. The
          click-outside listener stays here: the popover needs one ref around trigger and popover, which the pill
          forwards. */}
      {/* WHY: the tapered header is the sole decorative divider; search has no second rule. */}
      <div className="px-2 py-1.5 shrink-0">
        <SearchFilterPill
          ref={filterWrapRef}
          className="w-full"
          value={searchQuery}
          onChange={setSearchQuery}
          placeholder="Search files…"
          inputAriaLabel="Search files"
          /* Only "Show deleted" alters the default view here; hide-code is
             default-ON and turning it OFF reveals more, so neither is counted —
             same convention as Project View. */
          activeFilters={(types.size > 0 ? 1 : 0) + (showDeletedArtifacts ? 1 : 0)}
          filterOpen={filterOpen}
          onToggleFilter={() => setFilterOpen((o) => !o)}
        >
          {filterOpen && (
            <FileFilterPopover
              types={types}
              onTypesChange={setTypes}
              sortBy={sortBy}
              onSortBy={setSortBy}
              showDeleted={showDeletedArtifacts}
              onShowDeleted={setShowDeletedArtifacts}
              showDeletedAvailable={true}
              onClose={() => setFilterOpen(false)}
            />
          )}
        </SearchFilterPill>
      </div>
      <div ref={listScrollRef} data-session-files-scroll className="scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none flex-1">
        {/* A pill click that couldn't resolve — shown INSTEAD of letting the
            generic empty state contradict the file the user just clicked. */}
        {/* break-words on both notes: a long unbroken file name forces sideways scroll on a phone. */}
        {pillError && (
          // whitespace-pre-line: the more-than-one-folder note lists each location on its own line.
          <div className="mx-2 mt-2 px-2.5 py-2 text-2xs text-fg rounded-md border border-edge bg-well break-words whitespace-pre-line">
            {pillError}
          </div>
        )}
        {/* A tapped file still being looked up — the same place and box as the
            note above, so the drawer never says "Nothing here yet" while it is
            fetching the file the person just tapped. Only while no file is
            showing: a file already open stays open until the new one lands. */}
        {!pillError && pillPending && !active && (
          <div aria-live="polite" className="mx-2 mt-2 px-2.5 py-2 text-2xs text-fg rounded-md border border-edge bg-well break-words">
            {`Opening ${pillPending}…`}
          </div>
        )}
        {/* While a tap is pending, neither the load-error state nor the empty
            state renders underneath the note: both would describe the LIST,
            and the person is waiting on a FILE. */}
        {listSettling ? null : listError !== null && listedArtifacts.length === 0 && !pillPending ? (
          <div className="px-3 pt-2">
            <ErrorState
              mode="recoverable"
              message={listError ? `Couldn’t load this chat’s files: ${listError}` : 'Couldn’t load this chat’s files.'}
              onRetry={() => setListRetry((t) => t + 1)}
            />
          </div>
        ) : listedArtifacts.length === 0 ? (
          pillError || pillPending ? null /* the note above already explains the state */ : (
            /* Same EmptyState + way-out pattern as the Project View files tab and
               the Resume browser (change 32). A search that matched nothing gets a
               Clear search button; the filtered-empty case points at the filter
               popover — NOT "toggle off above", which went stale when change 38
               moved those toggles off the drawer body and behind the sliders icon. */
            <EmptyState
              /* BLOCK, not inline: centered and stacked like the Resume browser; inline clips in a narrow drawer.
                 px-3 keeps the text off the edges at small widths. */
              className="px-3"
              message={
                searchQuery.trim()
                  ? <>No files match “{searchQuery.trim()}”.</>
                  : types.size > 0 && hiddenCount > 0
                    ? <>No files of the selected type{types.size === 1 ? '' : 's'} — {hiddenCount} hidden by the filter.</>
                    // With no search or type filter, only moved or deleted files are ever hidden.
                    : types.size === 0 && hiddenCount > 0
                      ? <>This chat’s files were moved or deleted.</>
                      : <>Nothing here yet. Files Claude writes or edits in this chat will appear here.</>
              }
              action={
                searchQuery.trim()
                  ? { label: 'Clear search', onClick: () => setSearchQuery('') }
                  : types.size > 0 && hiddenCount > 0
                    ? { label: 'Show all types', onClick: () => setTypes(new Set()) }
                    : types.size === 0 && hiddenCount > 0
                      ? { label: 'Show deleted', onClick: () => setShowDeletedArtifacts(true) }
                      : undefined
              }
            />
          )
        ) : (
          // onSelectId/onRemoveId are the SAME function on every row (rowActions above): an id-taking prop, not a
          // per-row closure, so ArtifactListItem's React.memo holds.
          <>
          {listedArtifacts.map((a) => (
            <ArtifactListItem
              key={a.id}
              artifact={a}
              projectRoot={projectRoot}
              isActive={activeArtifactId === a.id}
              isDeleted={a.status === 'deleted' || orphanIds.has(a.id)}
              sessionId={sessionId}
              onSelectId={onSelectId}
              onRemoveId={onRemoveId}
            />
          ))}
          {hiddenDeletedCount > 0 && (
            <div className="px-2 py-2">
              <EmptyState
                variant="inline"
                message={`${hiddenDeletedCount} deleted`}
                action={{ label: 'Show', onClick: () => setShowDeletedArtifacts(true) }}
              />
            </div>
          )}
          </>
        )}
      </div>
      {/* Referenced conversations. Title-only rows: anything after the title would truncate it. */}
      {referenced.length > 0 && (
        <div className="mt-3 border-t border-edge pt-2">
          {/* SectionLabel: normal case, no letter-spacing. Padding on the wrapper, since SectionLabel owns only
              margin (design-lint no-restyle). */}
          <div className="px-3 pb-1">
            <SectionLabel>{COPY.referencedHeading}</SectionLabel>
          </div>
          {referenced.map((r) => (
            <button
              key={`${r.provider}:${r.id}`}
              type="button"
              // bg-accent/10 for selected: hover has its own bg-well and applies only unselected.
              className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm ${
                activePreview?.id === r.id ? 'bg-accent/10 text-fg' : 'text-fg-dim hover:bg-well'
              }`}
              onClick={() => guardUnsaved(() => dispatch({ type: 'SESSION_PREVIEW_SET', sessionId, provider: r.provider, id: r.id, title: r.title }))}
            >
              <span className="truncate flex-1">{r.title || COPY.untitled}</span>
            </button>
          ))}
        </div>
      )}
    </>
  );

  // Drag-to-resize (youcoded#105). The drawer sits on the RIGHT, so dragging
  // the LEFT edge left grows it: width = startWidth + (startX - clientX).
  // Live preview writes the <html> --drawer-width var once per frame (no
  // React re-render per mousemove); pointer-up commits via setDrawerWidth
  // (clamp + localStorage). Double-click resets to the 480px default.
  // (dragState/dragRaf/dragging are declared above the early return — see there.)
  const onHandlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    dragState.current = { startX: e.clientX, startWidth: drawerWidth };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    setDragging(true);
  };
  const onHandlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const s = dragState.current;
    if (!s) return;
    const next = clampDrawerWidth(s.startWidth + (s.startX - e.clientX), window.innerWidth);
    cancelAnimationFrame(dragRaf.current);
    dragRaf.current = requestAnimationFrame(() => applyDrawerWidthVar(next));
  };
  const onHandlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const s = dragState.current;
    if (!s) return;
    dragState.current = null;
    setDragging(false);
    cancelAnimationFrame(dragRaf.current);
    setDrawerWidth(s.startWidth + (s.startX - e.clientX)); // setter clamps + persists
  };

  // Hidden while expanded — there's no width to drag in fill mode. w-1.5 is a
  // 6px hit area hugging the drawer's left edge; the visible affordance is the
  // hover/drag accent tint. No new backdrop-filter (react-renderer rule).
  const resizeHandle = expanded ? null : (
    <Tooltip text="Drag to resize · double-click to reset">
    <div
      className={`absolute left-0 inset-y-0 w-1.5 cursor-col-resize z-10 transition-colors ${dragging ? 'bg-accent/50' : 'hover:bg-accent/30'}`}
      onPointerDown={onHandlePointerDown}
      onPointerMove={onHandlePointerMove}
      onPointerUp={onHandlePointerUp}
      onPointerCancel={onHandlePointerUp}
      onDoubleClick={resetDrawerWidth}
    />
    </Tooltip>
  );

  // Expanded fills the framed-shell content region (ChatView hides the chat pane via .drawer-expanded).
  // relative: context for the resize handle. Width uses the same var as .drawer-pane so they cannot drift.
  // bg-panel, like the game panel and the Projects/Pages screens.
  const asideClass = expanded
    ? 'relative flex-1 min-w-0 h-full flex flex-col bg-panel'
    // drawer-aside: hook for the <=700px override in globals.css. Without it
    // this stayed a hard 480px child inside a `.drawer-pane` that the media
    // query had already collapsed to 100% — on a 390px phone the right ~90px
    // of the drawer, including its toolbar, was clipped away by the pane's
    // overflow:hidden and simply unreachable.
    : 'drawer-aside relative w-[var(--right-pane-width,480px)] h-full flex flex-col bg-panel shrink-0';

  // No selection AND no preview → the whole drawer is the list (nothing to
  // view yet). A preview clears `active` (exclusivity rule), so this guard
  // must let a live preview through too, or the pane branch below is
  // unreachable — the very first Preview click would open the drawer and
  // then immediately show nothing.
  if (!active && !activePreview) {
    return <aside ref={asideRef} className={asideClass}><ScreenMark name="chat/files" />{resizeHandle}{listInner}</aside>;
  }

  // Same session-scoped fix as ArtifactListItem: the footer describes what
  // THIS session did with the open file, not its whole history.
  // Both are `active &&` guarded (rather than assuming active is set) because
  // this line also runs while `activePreview` is showing and `active` is null.
  const statusWord = active ? statusInfo(active, active.status === 'deleted' || orphanIds.has(active.id), sessionId) : '';
  const fileName = active ? (active.path.split('/').pop() ?? active.path) : '';

  return (
    <aside ref={asideRef} className={asideClass} data-find-owner={active ? '' : undefined}>
      <ScreenMark name="chat/files" />
      {resizeHandle}
      {unsavedDialog}
      {discardAsk && active && (
        <DiscardConfirmDialog
          fileName={fileName}
          willTrash={discardAsk.willTrash}
          onConfirm={() => {
            setDiscardAsk(null);
            // Real stderr or nothing; the review view refreshes itself via git:changed. runGuardedDiscard drops a late
            // result after a close (discard-guard.ts).
            void runGuardedDiscard(
              () => window.claude?.git?.discard?.(projectRoot, active.path),
              discardRunRef,
              setDiscardError,
            );
          }}
          onCancel={() => setDiscardAsk(null)}
        />
      )}
          {/* Top bar. The filename/rename cluster and file actions collapse during a preview (`active` is null). The
              conversation title takes the filename's slot, and this is the ONLY close button for either case:
              SessionPreviewPane must not draw its own title/close row. */}
      {/* data-session-files-header, not border-b: the same tapered card-outline line as the file list's header and
          every shared popup (no full-width line in a popup or panel). */}
      <div data-session-files-header className="flex items-center gap-1 px-2 py-1.5 shrink-0">
        {oneAtATime && !listOpen ? (
          // Where the list is not beside the file, the way back is a labelled button.
          <Button variant="ghost" size="sm" className="shrink-0 px-1.5" onClick={() => setListOpen(true)} aria-label="Back to the file list">
            ‹ Files
          </Button>
        ) : (
          <IconBtn name="list" title={listOpen ? 'Hide list' : 'Show list'} active={listOpen} onClick={() => setListOpen((v) => !v)} />
        )}
        {active ? (renaming ? (
          <div className="flex items-center gap-2 min-w-0 px-1 relative">
            {/* border-destructive, not border-red-500: colours are theme tokens (as the shared error box). */}
            <span className={`inline-flex items-center border rounded-md overflow-hidden ${renameError ? 'border-destructive' : 'border-accent'}`}>
              <input
                ref={renameInputRef}
                autoFocus
                value={renameDraft}
                onChange={(e) => { setRenameDraft(e.target.value); if (renameError) setRenameError(null); }}
                onBlur={() => commitRename(false)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); commitRename(true); } }}
                className="bg-canvas text-fg text-sm-tight font-semibold px-2 py-1 w-37.5 outline-none"
              />
              <span className="text-xs text-fg-muted font-mono px-2">{extOf(fileName)}</span>
            </span>
            {/* Inline failure note; keeps the field open. Solid bg-panel backing: FieldError's tint is
                see-through and the file list would show through. */}
            {renameError && (
              <div className="absolute left-1 top-full mt-1 z-10 rounded-md bg-panel">
                <FieldError size="2xs" className="whitespace-nowrap">
                  {renameError}
                </FieldError>
              </div>
            )}
          </div>
        ) : (
          <Tooltip text="Click to rename">
          <button
            type="button"
            onClick={startRename}
            className="group flex items-center gap-1.5 min-w-0 px-2 py-1 rounded-md cursor-text hover:bg-well transition-colors"
          >
            <span className="text-sm-tight font-semibold text-fg truncate decoration-dotted underline-offset-[3px] group-hover:underline group-hover:decoration-fg-muted">
              {fileName}
            </span>
            <span className="text-fg-muted opacity-0 group-hover:opacity-100 shrink-0"><Ic name="pencil" size={12} /></span>
          </button>
          </Tooltip>
        )) : activePreview ? (
          // Same slot the filename occupies above, plain (not a button) — a
          // past conversation can't be renamed, so this carries none of the
          // click-to-rename affordance.
          <div className="min-w-0 px-2 py-1">
            <span className="block text-sm-tight font-semibold text-fg truncate">
              {activePreview.title || COPY.untitled}
            </span>
          </div>
        ) : null}
        <div className="flex-1" />
        {/* Tag/note sheet and Complete: `☰ list · title · (spacer) · 🏷 tag · ✓ complete · ⛶ expand · ✕ close`.
            Resume is in the card at the foot of the preview. Both are `activePreview`-only; the file-only icons
            below stay `active &&`-gated. */}
        {activePreview && (
          <>
            <div className="relative">
              <button
                type="button"
                onClick={() => setPreviewSheetOpen((v) => !v)}
                aria-label={`Organize ${activePreview.title || COPY.untitled}`}
                aria-haspopup="dialog"
                aria-expanded={previewSheetOpen}
                className={`w-7 h-7 rounded-md inline-flex items-center justify-center shrink-0 border transition-colors ${
                  previewSheetOpen ? 'text-fg bg-well border-edge' : 'text-fg-dim border-transparent hover:text-fg hover:bg-well hover:border-edge'
                }`}
              >
                {/* Same mark as the Resume Browser's tag button (glyphs.tsx) —
                    shared so it can't drift between the two surfaces. */}
                <TagGlyph className="w-4 h-4" />
              </button>
              {/* Session details as a popup, the same as the status bar's and Resume's. */}
              <Dialog noScreen="Session details again, from a preview header; photographed as chat/resume/organize" open={previewSheetOpen} onClose={() => setPreviewSheetOpen(false)} title="Session details" size="panel">
                {/* An unreadable note is reported, never opened as an empty editor: a save writes the whole note,
                    so typing would replace one nobody was shown. */}
                {previewMeta.unreadable ? (
                  <ErrorState
                    variant="inline"
                    message={`Couldn't load this conversation's tags and note: ${previewMeta.unreadable}`}
                    onRetry={previewMeta.reload}
                  />
                ) : (
                  <SessionDetails
                    name={activePreview.title || COPY.untitled}
                    chat={{ sessionId: activePreview.id, provider: previewOk?.provider, projectSlug: previewOk?.projectSlug }}
                    appliedIds={new Set(previewMeta.tags)}
                    onToggleTag={previewMeta.toggleTag}
                    registry={previewTagRegistry}
                    note={previewMeta.note}
                    onNote={previewMeta.saveNote}
                    pin={{ pinned: !!previewMeta.flags.priority, onPin: (next) => void previewMeta.toggleFlag('priority', next) }} complete={{ done: !!previewMeta.flags.complete, onComplete: (next) => void previewMeta.toggleFlag('complete', next) }}
                  />
                )}
              </Dialog>
            </div>
            {/* Complete, beside the tag button — the Resume browser's pair. */}
            <CompleteToggle
              done={previewCard ? !!previewCard.flags?.complete : !!previewMeta.flags.complete}
              name={activePreview.title || COPY.untitled}
              onToggle={(next) => void previewMeta.toggleFlag('complete', next)}
              className="w-7 h-7 inline-flex items-center justify-center shrink-0"
            />
          </>
        )}
        {/* Edit/Save are the floating button at the bottom-right of the doc pane (below the content div). */}
        {active && canOpenInOs && (
          <OpenElsewhereBtn
            office={officeHeaderAction(absolutePath, dispatch, () => editRef.current?.cancelEdit())}
            onOpenExternal={handleOpenExternal}
          />
        )}
        {officeVersions.dialog}
        {/* A thin panel keeps the name readable: the rarer file actions go behind one button. */}
        <FileActions folded={tightPanel} copied={copiedPath} actions={!active ? [] : [
          editState.versions && { label: 'Earlier versions', glyph: <HistoryGlyph className="w-4 h-4" />, run: () => editRef.current?.openVersions() },
          officeVersions.open && { label: 'Earlier versions', glyph: <HistoryGlyph className="w-4 h-4" />, run: officeVersions.open },
          canDownload() && { label: 'Download', name: 'download' as const, run: handleDownload },
          canShare() && { label: 'Share', name: 'share' as const, run: handleShare },
          { label: 'Copy path', name: 'copypath' as const, run: handleCopyPath },
          canOpenInOs && { label: 'Reveal in folder', glyph: <RevealFolderIc />, run: handleReveal },
        ]} />
        {/* Expand is a no-op at phone width (the drawer is the whole screen), so it is not offered. */}
        {!narrowViewport && (
          <IconBtn name={expanded ? 'shrink' : 'expand'} title={expanded ? 'Shrink panel' : 'Expand panel'} active={expanded} onClick={() => dispatch({ type: 'DRAWER_EXPAND_TOGGLED' })} />
        )}
        <IconBtn name="close" title="Close" onClick={() => guardUnsaved(() => dispatch({ type: 'DRAWER_CLOSED', sessionId }))} />
      </div>


      {/* body: push list + content.
          data-list-open drives the <=700px rules in globals.css, where the
          list and the content view stop sharing the row and become stack
          navigation instead — a 210px list beside the content left only
          ~150px for the file itself on a phone, so the half you were actually
          looking at was the one that got crushed. */}
      <div className="drawer-body flex-1 flex min-h-0" data-list-open={showList ? 'true' : undefined}>
        <div
          className={`drawer-list shrink-0 overflow-hidden bg-well transition-[width] duration-200 flex flex-col ${
            !showList ? 'w-0' : tightPanel ? 'w-full' : 'w-[210px] border-r border-edge'
          }`}
        >
          {/* keep the list mounted (width-collapsed) so toggling is instant */}
          <div className={`drawer-list-inner ${showList && tightPanel ? 'w-full' : 'w-[210px]'} flex flex-col h-full`}>{listInner}</div>
        </div>
        {/* Positioning parent for the find bar. contentRef is the INNER div so
            the find bar (a sibling) isn't itself walked by the search. */}
        <div className={`drawer-content ${showList && tightPanel ? 'hidden ' : ''}flex-1 min-w-0 overflow-hidden relative flex flex-col`}>
          {activePreview ? (
            // Preview replaces the whole content column (no find bar, metadata strip or git review on a
            // read-only transcript): the conversation over one tinted surface, the action card at the foot.
            <div className="flex h-full min-h-0 flex-col preview-backdrop">
              <div className="min-h-0 flex-1">
                <SessionPreviewPane
                  provider={activePreview.provider}
                  id={activePreview.id}
                  // This drawer already has the title (set when the preview
                  // was opened) — no second resolve for the same string.
                  title={activePreview.title}
                  backdrop={false}
                />
              </div>
              <div className="shrink-0 p-3 pt-0">
                <div className="rounded-lg border border-edge bg-panel shadow-[0_4px_16px_rgba(0,0,0,0.18)]">
                  {previewCard && (
                    <div className="px-3 pt-2.5">
                      <SessionCardTags session={previewCard} tagsById={previewTagRegistry.byId} className="mb-1" />
                      <SessionCardMeta session={previewCard} showProject />
                    </div>
                  )}
                  {previewCard && !previewNotReadyReason ? (
                    <ResumeOptionsForm
                      session={previewCard}
                      options={previewResume}
                      allowNewWindow={false}
                      flush
                      onResume={() => {
                        // App resumes through the same event chat search's own
                        // Resume sends, with the choices made here.
                        void previewResume.resume(previewCard, (_id, _slug, _path, model, dangerous, _nw, _provider, binding) => {
                          requestResume(previewOk!, { model, dangerous, binding });
                        });
                      }}
                    />
                  ) : (
                    // Why there is no Resume here, in words (spec A2's copy).
                    <div className="px-3 py-2.5 text-2xs text-fg-muted">{previewNotReadyReason}</div>
                  )}
                </div>
              </div>
            </div>
          ) : gitReviewOpen && active ? (
            // The top bar stays; find bar, content, edit cluster and metadata strip are swapped out while
            // review is open.
            <GitReviewView
              projectRoot={projectRoot}
              relPath={active.path}
              fileName={fileName}
              artifactId={active.id}
              onBack={closeGitReview}
              onRequestDiscard={(willTrash) => setDiscardAsk({ willTrash })}
              externalError={discardError}
              onExternalErrorClear={() => setDiscardError(null)}
              readOnly={watched}
            />
          ) : active ? (
            // `active` is guaranteed non-null here: past the early return,
            // exactly one of activePreview/gitReviewOpen&&active/active is
            // true (the reducer's exclusivity rule), and the two branches
            // above already claimed the other cases. Narrowed explicitly
            // (rather than relying on that invariant) so TS doesn't need to
            // trust it either.
            <>
              {findOpen && (
                <ContentFindBar
                  containerRef={contentRef}
                  resetKey={active.id}
                  onClose={() => setFindOpen(false)}
                />
              )}
              
              {/* The note shows here too when the list is off screen, or a file that cannot open looks like a dead tap. */}
              {pillError && !showList && (
                <div role="status" className="mx-2 mt-1 mb-1 shrink-0 px-2.5 py-2 text-2xs text-fg rounded-md border border-edge bg-well break-words whitespace-pre-line">
                  {pillError}
                </div>
              )}
              <div ref={contentRef} className="flex-1 min-h-0 overflow-hidden artifact-content-pane"
                // WHY: keep the text being typed (and the bottom lines of the editor) above the on-screen keyboard.
                style={editState.editing ? { paddingBottom: 'var(--kb-offset, 0px)' } : undefined}>
                <ActiveArtifactView
                  ref={editRef}
                  findBarOpen={findOpen}
                  artifact={active}
                  content={content}
                  contentInfo={contentInfo}
                  contentState={contentState}
                  onRetryRead={retryRead}
                  // Re-list, so the file's small picture is redrawn from its new time.
                  onRestored={() => setListRetry((n) => n + 1)}
                  projectRoot={projectRoot}
                  projectId={projectId}
                  projectName={projectName}
                  sessionId={sessionId}
                  onContentChange={setContent}
                  onDiskRead={applyDiskRead}
                  onEditStateChange={setEditState}
                  onCommentsStateChange={setCommentsState}
                />
              </div>
                  {/* Floating Edit ↔ Save cluster, bottom-right of the doc pane.
                      Pops IN when the artifact list collapses (doc goes full-width)
                      and back OUT when the list reopens — kept mounted so both
                      directions animate. While EDITING it stays visible regardless,
                      so Save can never be hidden by opening the list. */}
                  {/* Doc comments: a right-aligned column. Bottom row [Comments] [Edit]; in Comments mode "Show
                      resolved" and "Ask Your Assistant" float above it over the comment column, no panel of their
                      own. The column ignores the pointer so gaps never block the document; each pill opts back in. */}
                  {/* The whole cluster shares Edit's pop (in when the list folds away, out when it reopens; always
                      shown while editing so Save cannot hide). `inert` while faded, because each pill re-enables
                      pointer events. Comments folds the list, like Edit. */}
              {/* Ask Your Assistant at the foot of the comment column (w-60 = the margin's card width, right-2
                  the cards' inset). Shown only while the full column is on screen, not over the collapsed rail. */}
              {active && commentsState.paneVisible && (
                // Lined up with the cards' measured edges (ActiveArtifactView), with or without a scrollbar.
                <div className="absolute z-20 pointer-events-none" style={{ right: commentsState.actionsRight, width: commentsState.actionsWidth, bottom: commentsState.actionsBottom + bannerLift }}>
                  {/* After sending, leave Comments mode so the chat and the sent message are in view; in an expanded
                      pane the send happens out of sight and the button seems dead. */}
                  {/* Same comment location as the open file's own panel (comment-target.ts). */}
                  <CommentsFloatingActions {...commentTargetFor(active, projectRoot)} beforeSend={() => editRef.current?.showChat()} watchedSession={watched ? sessionId : undefined} />
                </div>
              )}
              {active && (
                <div
                  inert={!(editState.editing || !showList)}
                  // WHY bottom in style: the iPhone keyboard covered Save/Cancel while editing (it reports its height as
                  // --kb-offset); lift the row by it.
                  style={{ bottom: `calc(${floatBottom + bannerLift}px + var(--kb-offset, 0px))` }}
                  className={`absolute inset-x-0 z-20 pointer-events-none origin-bottom-right transition-all duration-200 ${
                    editState.editing || !showList ? 'opacity-100 scale-100' : 'opacity-0 scale-90'
                  }`}
                >
                  {/* Comments + Edit sit over the DOCUMENT: in Comments mode they
                      move left past the 256px comment column (right-68 = 16px
                      clearance + 256px), otherwise their usual 16px from the edge. */}
                  {/* In Comments mode: 16px clear of the comment pane's measured left edge. */}
                  <div
                    className="absolute bottom-0 flex items-center gap-2"
                    // bottom: the wrapper sits at floatBottom; in Comments
                    // mode this row's bottom edge matches the floating comment
                    // actions' measured bottom, so the two rows line up.
                    style={{
                      right: commentsState.paneVisible ? commentsState.paneLeft + 16 : 16,
                      bottom: commentsState.paneVisible ? commentsState.actionsBottom - floatBottom : 0,
                    }}
                  >
                  {commentsState.available && !editState.editing && (
                    <CommentsBtn
                      state={commentsState}
                      onClick={() => editRef.current?.toggleComments()}
                    />
                  )}
              {/* Edit stays visible in Comments mode: hiding it slid the Comments button sideways. */}
              {(editState.editing || editState.isEditable) && (
                <div className="flex items-center gap-2 pointer-events-auto">
                  {editState.editing ? (
                    <>
                      {/* The shared Button for Cancel / Save / Edit (one primitive, one look). Save and Edit are
                          `primary`, kept solid on wallpaper themes by solid-accent like Ask Your Assistant
                          (CommentsFloatingActions); Cancel is `raised`, the button that sits on content. */}
                      {!editState.autosaves && <Button
                        variant="raised"
                        size="lg"
                        onClick={() => editRef.current?.cancelEdit()}
                        className="gap-2 shadow-lg"
                      >
                        <Ic name="close" size={15} />
                        Cancel
                      </Button>}
                      <Button
                        variant="primary"
                        size="lg"
                        onClick={() => editRef.current?.saveEdit()}
                        className="solid-accent gap-2 shadow-lg"
                      >
                        <Ic name="check" size={15} />
                        {editState.autosaves ? 'Done' : 'Save'}
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="primary"
                      size="lg"
                      onClick={() => { editRef.current?.startEdit(); setListOpen(false); }}
                      className="solid-accent gap-2 shadow-lg"
                    >
                      <Ic name="editdoc" size={15} />
                      Edit
                    </Button>
                  )}
                </div>
              )}
                  </div>
                </div>
              )}
              {/* Metadata strip at the bottom of the DOC column, so it shares the document's width. */}
              {/* Wraps: beside the file list this column is narrow, and Review changes was pushed off the window. */}
              <div ref={setFooterEl} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3.5 py-1 text-2xs text-fg-muted whitespace-nowrap border-t border-edge-dim bg-well shrink-0">
                {/* WHY: status shown as a word, not a ●◐○ glyph (user-disliked — see dislikes-status-glyphs memory). */}
                <span>{statusWord}</span>
                <span className="text-fg-faint">·</span>
                <span>{formatRelativeTime(lastModifiedInSession(active, sessionId))}</span>
                {content !== null && <><span className="text-fg-faint">·</span><span>{formatSize(content, contentInfo?.sizeBytes)}</span></>}
                <div className="ml-auto flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
                  <GitFooterEntry
                    counts={gitFooter.counts}
                    show={gitFooter.show}
                    conflicted={gitFooter.conflicted}
                    onOpenReview={() => dispatch({ type: 'GIT_REVIEW_OPENED', sessionId })}
                  />
                </div>
              </div>
            </>
          ) : null}
        </div>
      </div>
    </aside>
  );
});

// Footer entry for the git surface (mockup ledger 9). Rendered inside the
// metadata strip; absent entirely when show=false so the strip reads exactly
// as it did before the git surface existed.
export function GitFooterEntry({
  counts, show, conflicted, onOpenReview,
}: {
  counts: { added: number; removed: number } | null;
  show: boolean;
  /** Mid-merge unmerged file: a warning "Conflict" pill before the counts. */
  conflicted?: boolean;
  onOpenReview: () => void;
}) {
  if (!show) return null;
  return (
    <>
      {conflicted && (
        // A pill, not amber words (small-fixes-3#SF3-10) — decisions "Status words": the Conflict pill.
        <Tooltip text="This file has merge conflicts">
        <span className="shrink-0"><Pill tone="warning">Conflict</Pill></span>
        </Tooltip>
      )}
      {counts && (
        <>
          {/* Normal words (small-fixes-3#SF3-10): the + and − already say added and removed. */}
          <span className="font-mono">+{counts.added}</span>
          <span className="font-mono">−{counts.removed}</span>
        </>
      )}
      <Tooltip text="Review this file's changes">
      {/* Outlined shared Button: a less-important action is never bare text (design guide). */}
      <Button variant="secondary" size="sm" onClick={onOpenReview}>
        Review changes <Ic name="forward" size={11} />
      </Button>
      </Tooltip>
    </>
  );
}

/**
 * The files panel (file viewer, session file list, git review, Office documents) for ONE chat.
 * A chat another device runs shows this device's synced copy of its project (mesh/WatchedFiles.tsx). WHY only the notice without one: every path, folder and id of that chat belongs to the
 * other device, so reading them here would find nothing or, worse, show a DIFFERENT file of this device that happens to have the same path.
 */
export const SessionDrawer = React.memo(function SessionDrawer(props: Props) {
  const notice = useWatchedNotice(props.sessionId);
  const dispatch = useArtifactDispatch();
  const drawerOpen = useArtifactSelector((s) => s.drawerOpenBySession[props.sessionId] ?? false);
  const copy = useCopyFolder(props.sessionId, notice !== null && drawerOpen);
  const project = useActiveProject(copy ?? undefined, drawerOpen);
  if (notice === null) return <LocalSessionDrawer {...props} />;
  if (copy) {
    return (<>
      <WatchedFileRecords sessionId={props.sessionId} folder={copy} />
      <LocalSessionDrawer sessionId={props.sessionId} cwd={copy} projectRoot={project?.path ?? ''} projectId={project?.id ?? ''} projectName={project?.name ?? 'project'} watched />
    </>);
  }
  if (!drawerOpen) return null;
  return (
    <aside className="h-full flex flex-col" data-watched-drawer>
      <div className="flex items-center justify-between min-h-14 px-4 py-3 shrink-0">
        <span className="text-base font-semibold text-fg">Session files</span>
        <CloseButton onClick={() => dispatch({ type: 'DRAWER_CLOSED', sessionId: props.sessionId })} label="Close drawer" />
      </div>
      {/* (empty while the copy is being looked for, so the notice never flashes before the files) */}
      {copy === null && <EmptyState message={notice} />}
    </aside>
  );
});

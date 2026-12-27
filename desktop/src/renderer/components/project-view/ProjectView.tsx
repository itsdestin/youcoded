// ProjectView — the full-screen project browser: header, hero, segmented tabs (Files,
// Conversations, Instructions & memories) and their overlays. Renders nothing while closed.
// z-40, the SCREEN layer shared with Marketplace and Library: screens sit BELOW every L1-L4
// overlay, so a toast or context menu stays visible. Do not raise it; fix the overlay instead.
import { shareSetting } from '../../state/shared-settings';
import { useMeshPaired } from '../mesh/use-mesh-paired';
import { useAwayProjects, useGoneProject, awayDevice } from '../../state/away-projects';
import { dismissCopy, ensureCopyFeed, getCopy, useCopyVersion } from '../../state/project-copy';
import WallpaperBackdrop from '../WallpaperBackdrop';
import { usePhoneLayout } from '../../hooks/use-phone-layout';
import { canonicalize } from '../../../shared/artifacts/canonicalize';
import { plainMessage, isUnsupportedHere } from '../../utils/ipc-error';
import { announceFailed } from '../../utils/announce';
import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useArtifactSelector, useArtifactDispatch } from '../../state/ArtifactContext';
import { useEscClose } from '../../hooks/use-esc-close';
import { useOnRemoteReconnect } from '../../hooks/useOnRemoteReconnect';
import { Scrim, OverlayPanel } from '../overlays/Overlay';
import { ScreenBand } from '../ScreenBand';
import { ProjectsIcon } from '../screen-icons';
import { workbenchScreenFrame } from '../../workbench-mode';
import { formatRelativeTime } from '../../utils/format-time';
import type { CentralIndexProject } from '../../../shared/artifacts/types';
import type { PastSession } from '../../../shared/types';
import type { ContextFile, ContextGroup, ContextScope } from '../../../shared/project-context-types';
import type { FileTypeGroup } from '../../../shared/artifacts/categorization';
import type { FileSortKey, FileViewMode } from './tabs/FilesTab';

// A plain past session.
type ConversationSummary = PastSession;
import { FilesTab, PV_SESSION } from './tabs/FilesTab';
import { folderFileNames } from './folder-file-names';
import { ConversationsTab } from './tabs/ConversationsTab';
import { ContextTab } from './tabs/ContextTab';
import { ConversationPreview } from './ConversationPreview';
import type { ResumeHandler } from '../ResumeOptions';
import { ProjectHero, formatFileCount, formatCount } from './ProjectHero';
import { GoneFolderRow } from './GoneFolderRow';
import { ProjectsEmptyCard } from './ProjectsEmptyCard';
import { ProjectSwitcher } from './ProjectSwitcher';
import { RemoveProjectDialog } from './RemoveProjectDialog';
import { ONLY_HERE, syncDotFor, failingSave, findSpaceFor, lastSyncedLabel, type SyncStatusData, waitingOn } from '../sync-dot-state';
import { useReach } from '../mesh/reach';
import AddProjectModal from './AddProjectModal';
import ImportProjectModal from '../ImportProjectModal';
import { FileFilterPopover } from './FileFilterPopover';
import { HowContextWorksPopup } from './HowContextWorksPopup';
import { ContextEditorOverlay } from './ContextEditorOverlay';
import { SHOW_PROJECT_EVENT, takeRequestedProject } from '../../state/show-project';
import { guardProjectEditor } from '../artifact-views/dirty-editor-guard';

// rather than deleting them — see the file-merge spec.
type TabId = 'files' | 'conversations' | 'context';

// Live hero stats from project:* / artifacts:*, not the stored stats.artifactCount.
// into Files — there is no longer a separate Claude-authored count to show.
interface HeroStats {
  // null = gated root (home/drive root: no scan).
  files: number | null;
  importedChats?: number;
  // Discovery hit a cap — render "N+".
  filesTruncated?: boolean;
  conversations: number | null;
  contextFiles: number | null;
  activeLabel: string;
}
interface HeroRepo { webUrl?: string; owner?: string; name?: string }


import { ChatIcon, FolderIcon, DocIcon } from './icons';

// Files-tab view (grid or list): one value for the whole app on this device.
const FILE_VIEW_KEY = 'youcoded.projectView.fileView';
function readStoredFileView(): FileViewMode {
  try {
    return localStorage.getItem(FILE_VIEW_KEY) === 'list' ? 'list' : 'grid';
  } catch { return 'grid'; } // storage blocked (some Android WebView configs)
}
import { Button, SearchFilterPill, ErrorState } from '../ui';
import { ImportFileDialog } from './ImportFileDialog';
import { originalFileName } from '../../../shared/upload-name';
import { readStoredShowHidden, storeShowHidden } from './hidden-files';
import { onSharedSetting } from '../../state/shared-settings';
import { featureWorks } from '../../feature-gate';
import { getCapabilities, isRemoteMode } from '../../platform';
import { useScreenOpen, ScreenMark } from '../../shoot-mode';
import { Tooltip } from '../ui';

const AwayProjectPage = lazy(() => import('../mesh/AwayProject').then((m) => ({ default: m.AwayProjectPage })));
const AwayProjectWindow = lazy(() => import('../mesh/AwayProject').then((m) => ({ default: m.AwayProjectWindow })));

interface ProjectViewProps {
  // cwd of the focused conversation: Project View re-homes to its project on every open.
  activeSessionCwd?: string;
  // Starts a new conversation in the cwd.
  onNewConversation: (cwd: string) => void;
  // App's own resume entry, so the preview's model and switches reach it.
  onResumeConversation: ResumeHandler;
  /** `closePreview`: for when the chat actually opens or is continued; until then the preview stays under the question. */
  onResumeElsewhere?: (chatId: string, watch: boolean, closePreview: () => void) => void;
  // Settings defaults for the preview's resume controls.
  defaultModel?: string;
  defaultSkipPermissions?: boolean;
  // ScreenBand carries the Settings gear, so it takes HeaderBar's props.
  settingsOpen: boolean;
  onToggleSettings: () => void;
  settingsBadge?: boolean;
  settingsDangerBadge?: boolean;
}

const NEW_CONTEXT_ID = 'new:';
/** A project's instructions file before it exists: main allows this one path to be read empty and written. */
export function newProjectInstructions(projectPath: string): ContextFile {
  const absolutePath = `${projectPath.replace(/[\\/]+$/, '')}/CLAUDE.md`;
  return { id: `${NEW_CONTEXT_ID}${absolutePath}`, scope: 'project', kind: 'claude-md', label: 'CLAUDE.md', absolutePath, timing: 'always', editable: true, blastRadius: 'project' };
}

/** The every-project file before it exists, at the path the computer named. */
export function newEveryProjectInstructions(absolutePath: string): ContextFile {
  return { id: `${NEW_CONTEXT_ID}${absolutePath}`, scope: 'global', kind: 'claude-md', label: 'CLAUDE.md', absolutePath, timing: 'always-everywhere', editable: true, blastRadius: 'global' };
}

// Names the file a failure is about.
const baseName = (p: string): string => p.replace(/\\/g, '/').split('/').pop() || p;

/** What Remove does after the confirm, in order (separate so each failure can be tested).
 *  A synced project is removed everywhere first, then the saved-folder entry. A failure of the
 *  step that IS the removal keeps the confirm open; later failures are not shown, since the
 *  project is already gone. `projects: null` = drop the removed one from what is shown. */
export async function runProjectRemove<P>(steps: {
  removeSynced: (() => Promise<{ ok: boolean; error?: string } | undefined>) | null;
  removeFolder: () => Promise<unknown>;
  deleteSidecar: (() => Promise<unknown>) | null;
  listProjects: () => Promise<{ ok: boolean; projects?: P[] } | undefined>;
}): Promise<{ error: string; projects?: undefined } | { error: null; projects: P[] | null }> {
  if (steps.removeSynced) {
    const res = await steps.removeSynced().catch((e: unknown) => ({ ok: false, error: String((e as Error)?.message ?? e) }));
    if (!res?.ok) return { error: res?.error || "This project couldn't be removed." };
  }
  try {
    await steps.removeFolder();
  } catch {
    if (!steps.removeSynced) return { error: "This project couldn't be removed." };
  }
  if (steps.deleteSidecar) await steps.deleteSidecar().catch(() => {});
  try {
    const res = await steps.listProjects();
    return { error: null, projects: res?.ok && res.projects ? res.projects : null };
  } catch {
    return { error: null, projects: null };
  }
}

export function describeImportFailure(r: { error: string; detail?: string }, source?: string): string {
  const who = source ? baseName(source) : 'That file';
  if (r.error === 'needs-confirm') {
    return `${who} was NOT imported${r.detail ? ` — ${r.detail} is a protected file` : ' — the destination is protected'}. Settings files like these (.env, or anything in .claude) aren’t added here. Copy it into the folder with your computer’s file manager.`;
  }
  if (r.error === 'MOVE_SOURCE_NOT_REMOVED') {
    return `${who} was copied into the project, but the original could not be removed${r.detail ? ` (${r.detail})` : ''} — both copies exist now.`;
  }
  // A folder can be dragged in; the file picker cannot choose one.
  if (r.error === 'ENOTFILE') return `${who} wasn’t added. Only files can be added here, not folders.`;
  const code = r.detail ? `${r.error}: ${r.detail}` : r.error;
  return source ? `${who} — ${code}` : code;
}

// Not always a failure: a partial move or "already in place" must not be titled "Import failed".
export function importResultTitle(r: { hardFailures: number; partial: number; alreadyInPlace: number }): string {
  if (r.hardFailures > 0) return 'Import failed';
  if (r.partial > 0) return 'Import partly finished';
  if (r.alreadyInPlace > 0) return 'Nothing to import';
  return 'Import finished';
}

// The indexed project whose folder IS `cwd`. By PATH, not id: a saved-folder project's id changes
// when it gains a central-index entry. Separators and case normalised for Windows spellings.
export function matchProjectByPath<T extends { path: string }>(
  projects: T[], cwd: string | undefined,
): T | null {
  if (!cwd) return null;
  const slashed = cwd.replace(/\\/g, '/');
  // Indexed paths are canonical, so compare the canonical spelling of cwd too.
  const canonical = canonicalize(cwd, null);
  return projects.find(
    (p) => p.path === cwd || p.path === slashed || p.path === slashed.toLowerCase()
      || p.path === canonical,
  ) ?? null;
}

export function ProjectView(props: ProjectViewProps) {
  // The phone's one page surface (globals.css).
  const phonePage = usePhoneLayout();
  // Narrow selectors: this stays mounted all run, and reading the whole artifact state redrew it
  // on every file any session wrote.
  const dispatch = useArtifactDispatch();
  const projectViewOpen = useArtifactSelector((s) => s.projectViewOpen);
  const [projects, setProjects] = useState<CentralIndexProject[]>([]);
  // `projects` starts as [], same as a new install's answer: this flag stops the first-run card flashing before
  // the index replies. False until phase 1 of the load below resolves.
  const [indexLoaded, setIndexLoaded] = useState(false);
  // The first read of the list failed (newest open only); Try again bumps `indexTry`.
  const [indexFailed, setIndexFailed] = useState(false);
  const [indexTry, setIndexTry] = useState(0);
  const [activeProject, setActiveProject] = useState<CentralIndexProject | null>(null);
  // A picture dragged from the view itself also says it carries "Files", and is not an import.
  const ownDrag = useRef(false);
  // A ref, so the load effect does not re-run (and re-home) when the focused cwd changes mid-browse.
  const activeCwdRef = useRef(props.activeSessionCwd);
  activeCwdRef.current = props.activeSessionCwd;
  const [tab, setTab] = useState<TabId>('files');
  // Lifted so the search sits on the seg-row.
  const [artifactSearch, setArtifactSearch] = useState('');
  // Type filter and sort, lifted like search. Badge counts stay folder totals, so a filtered grid
  // never redefines "N files". EMPTY set = all types.
  const [types, setTypes] = useState<ReadonlySet<FileTypeGroup>>(() => new Set());
  const [fileSort, setFileSort] = useState<FileSortKey>('name');
  // "Show hidden files": a remembered preference, not reset on project change.
  const [showHidden, setShowHidden] = useState(readStoredShowHidden);
  useEffect(() => { storeShowHidden(showHidden); }, [showHidden]);
  // Grid or list, remembered app-wide (not per project). Storage can throw on some WebViews.
  const [fileView, setFileView] = useState<FileViewMode>(readStoredFileView);
  useEffect(() => onSharedSetting(FILE_VIEW_KEY, () => setFileView(readStoredFileView())), []);
  useEffect(() => onSharedSetting('youcoded.projectView.showHidden', () => setShowHidden(readStoredShowHidden())), []);
  useEffect(() => {
    try { localStorage.setItem(FILE_VIEW_KEY, fileView); } catch { /* storage blocked */ }
  }, [fileView]);
  // Shared only when the person chooses: the save above also runs at first draw, which would push this screen's default to the others.
  const chooseFileView = useCallback((next: FileViewMode) => {
    setFileView(next);
    try { localStorage.setItem(FILE_VIEW_KEY, next); shareSetting(FILE_VIEW_KEY); } catch { /* benign: storage blocked */ }
  }, []);
  // Click-outside is handled here, with a ref around both trigger and popover; inside the popover
  // it would race the trigger's click and re-open.
  const [filterOpen, setFilterOpen] = useState(false);
  const filterWrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!filterOpen) return;
    const onDown = (e: MouseEvent) => {
      // The popover is drawn on <body>: a tap in it counts as inside.
      if (filterWrapRef.current && !filterWrapRef.current.contains(e.target as Node) && !(e.target as Element).closest?.('[data-file-filter]')) {
        setFilterOpen(false);
      }
    };
    // It stays put when the page scrolls, so scrolling anything else closes it.
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Element && e.target.closest('[data-file-filter]'))) setFilterOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('scroll', onScroll, { capture: true });
    };
  }, [filterOpen]);
  // Its trigger belongs to the Files tab; close it on a tab switch.
  useEffect(() => { setFilterOpen(false); }, [tab]);
  // Bumped after "Add file" so FilesTab reloads.
  const [refreshKey, setRefreshKey] = useState(0);
  // Bumped to refetch hero counts WITHOUT reloading FilesTab (which would reset its folder).
  const [countsKey, setCountsKey] = useState(0);
  // The folder FilesTab is showing: "+ Add file" imports there. FilesTab resets it on project switch.
  const [currentRelDir, setCurrentRelDir] = useState('');
  // Stable callbacks: FilesTab and ConversationsTab are memoised; an inline closure redraws them.
  // Try again for a failed conversations / context list, and the recount after files change on disk.
  const retryProjectLists = useCallback(() => setCountsKey((k) => k + 1), []);
  const [rootListed, setRootListed] = useState<{ id: string; entries: number } | null>(null);
  const onRootListed = useCallback((id: string, entries: number) => setRootListed({ id, entries }), []);
  const showFilesTab = useCallback(() => setTab('files'), []);
  const onFilesClearSearch = useCallback(() => setArtifactSearch(''), []);
    // ProjectView is the ONE reader of the artifact state here; FilesTab gets only its value, so
    // other renders stop here instead of redrawing up to 2,000 hidden cards.
  // is the artifact store's, stable for the app's lifetime.
  const pvActiveId = useArtifactSelector((s) => s.activeArtifactBySession[PV_SESSION] ?? null);
  // Files staged for the Move/Copy dialog; collisions are computed before it opens.
  const [pendingImport, setPendingImport] = useState<{ sources: string[]; collisions: string[] } | null>(null);
    // Import outcomes, shown in a modal rather than a Toast: they can name a path not imported or a
    // partial move, run to several lines, and a Toast cannot be dismissed by hand or re-read.
  // these outcomes is a failure.
  const [importResult, setImportResult] = useState<{ title: string; lines: string[] } | null>(null);

  // Hero data.
  const [heroStats, setHeroStats] = useState<HeroStats>({
    files: 0, conversations: 0, contextFiles: 0, activeLabel: '—',
  });
  const [heroRepo, setHeroRepo] = useState<HeroRepo | null>(null);

  // Per-project cache shared by the hero counts and tab bodies, so each is fetched once.
  // null = still loading.
  const convCache = useRef<Map<string, ConversationSummary[]>>(new Map());
  const ctxCache = useRef<Map<string, ContextGroup[]>>(new Map());
  // A counts refresh of the same project must skip the reset a project switch needs.
  const prevHeroProjectRef = useRef<string | null>(null);
  const [conversations, setConversations] = useState<ConversationSummary[] | null>(null);
  const [context, setContext] = useState<ContextGroup[] | null>(null);
  // A failed read is kept and shown, never turned into "No conversations/context yet".
  const [convError, setConvError] = useState<string | null>(null);
  const [ctxError, setCtxError] = useState<string | null>(null);

  // Project switcher.
  const [switcherOpen, setSwitcherOpen] = useState(false);
  useReach(); // a waiting project's words follow the network

  // Only the dropdown shows each project's file and chat counts, and counting walks every saved folder and reads all
  // chat history: asked for when the dropdown first opens, then kept fresh by later re-reads of the list.
  const wantCounts = useRef(false);
  const listRead = useRef<Promise<unknown>>(Promise.resolve());
  const [countsReady, setCountsReady] = useState(false);
  const readIndex = useCallback(() => window.claude.artifacts.listProjectsIndex(wantCounts.current ? { withCounts: true } : undefined), []);

  // Conversation shown in the preview overlay.
  const [previewSession, setPreviewSession] = useState<PastSession | null>(null);

  // Remove-project confirm.
  const [deletingProject, setDeletingProject] = useState<CentralIndexProject | null>(null);
  // Why the last Remove failed, in the service's words.
  const [removeError, setRemoveError] = useState<string | null>(null);

  // Per-project sync state for the hero and switcher.
  const [syncStatus, setSyncStatus] = useState<SyncStatusData | null>(null);
  const paired = useMeshPaired();
  // Projects only on the other devices. The screens that open one load only for paired devices.
  const [awayTick, setAwayTick] = useState(0);
  const noneHere = indexLoaded && projects.length === 0;
  const awayOn = projectViewOpen && paired === true;
  const away = useAwayProjects(awayOn, switcherOpen || noneHere || !!activeProject?.missing, awayTick);
  const goneRow = useGoneProject(activeProject, away);
  const [awayPick, setAwayPick] = useState<string | null>(null);
  // the most recently used one; held once shown, so a later answer never swaps the page under the person
  const shownAway = away?.find((p) => p.chatId === awayPick) ?? [...(away ?? [])].sort((a, b) => (b.usedAt ?? 0) - (a.usedAt ?? 0))[0] ?? null;
  useEffect(() => { if (noneHere && shownAway && awayPick !== shownAway.chatId) setAwayPick(shownAway.chatId); }, [noneHere, shownAway, awayPick]);
  const [awayWindow, setAwayWindow] = useState<string | null>(null);
  const copies = useCopyVersion();
  useEffect(() => { if (awayOn) ensureCopyFeed(); }, [awayOn]);
  // A finished copy is a project here now; a stopped one just goes back to how it was.
  useEffect(() => {
    let done = false;
    for (const p of goneRow ? [...(away ?? []).filter((a) => a.chatId !== goneRow.chatId), goneRow] : away ?? []) {
      const phase = getCopy(p.chatId)?.phase;
      if (phase === 'done') { done = true; dismissCopy(p.chatId); }
      else if (phase === 'stopped') dismissCopy(p.chatId);
    }
    if (!done) return;
    setAwayTick((t) => t + 1);
    void window.claude.artifacts.listProjectsIndex({ withCounts: true }).then((res: any) => {
      if (!res?.ok) return;
      setProjects(res.projects);
      // the same project read again: a restored one is no longer missing
      setActiveProject((prev) => (prev ? matchProjectByPath(res.projects, prev.path) ?? prev : res.projects[0] ?? null));
      setRefreshKey((k) => k + 1);
      setCountsKey((k) => k + 1);
    }, () => { /* benign: the computer also announces the change, which reloads the list */ });
    void (window.claude as any).syncSpaces?.status?.().then((st: SyncStatusData) => setSyncStatus(st), () => { /* benign: the same announcement reloads it */ });
  }, [copies, away, goneRow]);
  // "Add a project" popup.
  const [addOpen, setAddOpen] = useState(false);
  const [addAt, setAddAt] = useState<'import-chats' | undefined>(undefined);
  // Turn-on-sync popup for the active project.
  const [turnOnSyncFor, setTurnOnSyncFor] = useState<{ path: string; name: string } | null>(null);

  // Context tab: the file being edited, or the scope being explained.
  const [editingContext, setEditingContext] = useState<ContextFile | null>(null);
  const [infoScope, setInfoScope] = useState<ContextScope | null>(null);
  // Photo-only: `shoot` opens these by name.
  useScreenOpen('projects/files', () => setTab('files'));
  useScreenOpen('projects/files/filter', () => { setTab('files'); setFilterOpen(true); });
  useScreenOpen('projects/conversations', () => setTab('conversations'));
  useScreenOpen('projects/context', () => setTab('context'));
  useScreenOpen('projects/switcher', () => setSwitcherOpen(true));
  useScreenOpen('projects/add', () => { setSwitcherOpen(false); setAddAt(undefined); setAddOpen(true); });
  useScreenOpen('projects/import-chats', () => { setSwitcherOpen(false); setAddAt('import-chats'); setAddOpen(true); });
  // photo-only: the project whose folder is gone, once the list has it
  useScreenOpen('projects/gone', () => { const p = projects.find((x) => x.missing); if (p) setActiveProject(p); }, undefined, projects.some((x) => x.missing));
  // One screen name per Remove-confirm wording (a missing folder needs `?projects=many`).
  useScreenOpen('projects/remove', (sub) => {
    const pick = projects.find((p) => sub === 'missing' ? p.missing
      : sub === 'synced' ? !p.missing && !!findSpaceFor(p.path, syncStatus)
      : !p.missing && !findSpaceFor(p.path, syncStatus));
    if (pick) setDeletingProject(pick);
  }, ['synced', 'missing']);
  // WHY (screen coverage): photo-only build, `shoot` raises the import-result alert with the "already in this folder" outcome,
  // worded and titled by the same helper a real import uses. Nothing is imported.
  useScreenOpen('projects/files/import-result', () => setImportResult({ title: importResultTitle({ hardFailures: 0, partial: 0, alreadyInPlace: 1 }), lines: ['notes.txt is already in this folder — nothing to import.'] }));
  useScreenOpen('projects/turn-on-sync', () => { if (activeProject) setTurnOnSyncFor({ path: activeProject.path, name: activeProject.name }); });

  // ESC closes the view; overlays register later, so they pop first.
  useEscClose(projectViewOpen, () => guardProjectEditor(() => dispatch({ type: 'PROJECT_VIEW_CLOSED' })));
  // The import-result modal needs its own Esc (the Remove Dialog registers its own).
  useEscClose(!!importResult, () => setImportResult(null));

  // Load the index on open. Hooks must stay above the projectViewOpen early return.
  useEffect(() => {
    if (!projectViewOpen) return;
    // Caches only de-duplicate within one open.
    convCache.current.clear();
    ctxCache.current.clear();
    let cancelled = false;
    // The loaded flag is NOT reset per open: the last list stays until replaced, or it flickers.
    setIndexFailed(false);
    wantCounts.current = false;
    setCountsReady(false);
    // The fast list: names only, no disk scans.
    listRead.current = window.claude.artifacts.listProjectsIndex().then((res: any) => {
      if (cancelled) return;
      // A refused read must show, not leave "Select a project".
      if (!res?.ok) { console.warn('[project-view] project list refused:', res?.error); setIndexFailed(true); return; }
      setProjects(res.projects);
      setIndexLoaded(true);
      // Every open lands on the focused conversation's project (else the first), never the last
      // one browsed.
      setActiveProject(matchProjectByPath(res.projects, takeRequestedProject() ?? activeCwdRef.current)
        ?? (res.projects.length > 0 ? res.projects[0] : null));
    }).catch((e: unknown) => {
      // Try again or a reconnect asks again. An older computer lacking the list is not a failure.
      if (!cancelled) { console.warn('[project-view] project list failed:', e); if (!isUnsupportedHere(e)) setIndexFailed(true); }
    });
    return () => { cancelled = true; };
  }, [projectViewOpen, indexTry]);

  // Counts, the first time the dropdown is opened. After the fast list, so it cannot overwrite them.
  useEffect(() => {
    if (!projectViewOpen || !switcherOpen || wantCounts.current) return;
    wantCounts.current = true;
    const list = listRead.current;
    // Counts that land after the list was read again (closed and reopened) belong to the old one.
    const current = () => listRead.current === list;
    void list
      .then(() => readIndex())
      .then((res: any) => { if (res?.ok && current()) setProjects(res.projects); })
      .catch(() => { /* the names already show; reopening or a reconnect asks again */ })
      // Settled either way: a failed count falls back to the tracked-file number.
      .finally(() => { if (current()) setCountsReady(true); });
  }, [projectViewOpen, switcherOpen, indexTry, readIndex]);

  // After a remote reconnect, re-read list, conversations and counts (a read lost in the drop
  // would stay empty). Does not re-home.
  useOnRemoteReconnect(() => {
    // The callback is re-read every render, so this is current.
    if (!projectViewOpen) return;
    convCache.current.clear();
    ctxCache.current.clear();
    Promise.resolve(readIndex()).then((res: any) => {
      if (!res?.ok) return;
      setIndexFailed(false);
      setProjects(res.projects);
      setIndexLoaded(true);
      setActiveProject((prev) => prev
        ?? matchProjectByPath(res.projects, activeCwdRef.current)
        ?? (res.projects.length > 0 ? res.projects[0] : null));
    }).catch(() => { /* the next reconnect, or reopening the view, asks again */ });
    // Re-runs the hero/tab fetch with cleared caches, without zeroing.
    setCountsKey((k) => k + 1);
  });

  // Hero and tab data for the active project, fetched in parallel and shared. `cancelled` guards a
  // project switch mid-flight.
  useEffect(() => {
    if (!activeProject) {
      setHeroStats({ files: 0, conversations: 0, contextFiles: 0, activeLabel: '—' });
      setHeroRepo(null);
      setConversations(null);
      setContext(null);
      return;
    }
    let cancelled = false;
    const { id, path } = activeProject;
    // WHY nothing is kept while the folder is gone: what is read then ("0 files", no context) would still be shown when it is back
    const gone = !!activeProject.missing;
    if (gone) { convCache.current.delete(id); ctxCache.current.delete(id); }
    // Reset only on a real project change; a counts refresh must not flash zeros.
    const projectChanged = prevHeroProjectRef.current !== id;
    prevHeroProjectRef.current = id;
    if (projectChanged) {
      // Clear the previous project's data at once; tabs seed from cache or show "Loading…".
      // null shows as a dash: a zero here would read as an empty project.
      setHeroStats({ files: null, conversations: null, contextFiles: null, activeLabel: '…' });
      setHeroRepo(null);
      setConversations(convCache.current.get(id) ?? null);
      setContext(ctxCache.current.get(id) ?? null);
      setConvError(null);
      setCtxError(null);
      // Filters describe one project's grid (a stale query would hide the new one's files).
      setArtifactSearch('');
      setTypes(new Set());
      setFilterOpen(false);
    }

    // Cache-or-fetch, so switching projects and tabs is instant.
    // So the hero says "—", not "0 conversations", beside the error.
    let convFailed = false;
    let ctxFailed = false;
    const getConversations = async (): Promise<ConversationSummary[]> => {
      const cached = convCache.current.get(id);
      if (cached) return cached;
      try {
        const res = await (window.claude as any).project.listConversations(path);
        if (!res?.ok) throw new Error(typeof res?.error === 'string' ? res.error : 'the list was refused');
        const list: ConversationSummary[] = res.conversations ?? [];
        if (!gone) convCache.current.set(id, list);
        if (!cancelled) setConvError(null);
        return list;
      } catch (e) {
        // Not cached, so Try again really re-reads.
        convFailed = true;
        if (!cancelled) setConvError(plainMessage(e, 'the list did not come back'));
        return [];
      }
    };
    const getContext = async (): Promise<ContextGroup[]> => {
      const cached = ctxCache.current.get(id);
      if (cached) return cached;
      try {
        const res = await (window.claude as any).project.listContext(path);
        if (!res?.ok) throw new Error(typeof res?.error === 'string' ? res.error : 'the list was refused');
        const groups: ContextGroup[] = res.groups ?? [];
        if (!gone) ctxCache.current.set(id, groups);
        if (!cancelled) setCtxError(null);
        return groups;
      } catch (e) {
        ctxFailed = true;
        if (!cancelled) setCtxError(plainMessage(e, 'the list did not come back'));
        return [];
      }
    };
    // On-disk file count. Gated roots (home/drive) return { gated } with no scan → "—".
    const getAllFilesCount = async (): Promise<{ count: number | null; truncated: boolean; importedChats?: number }> => {
      try {
        const res = await window.claude.artifacts.listAllFiles(id);
        if (res?.gated) return { count: null, truncated: false };
        return res?.ok && Array.isArray(res.files)
          ? { count: res.files.length, truncated: !!res.truncated, importedChats: res.importedChats }
          : { count: null, truncated: false };
      } catch { return { count: null, truncated: false }; }
    };

    (async () => {
      const [convs, ctxGroups, fileCount, repoRes] = await Promise.all([
        getConversations(),
        getContext(),
        getAllFilesCount(),
        window.claude.project.repoInfo(path).catch(() => null),
      ]);
      if (cancelled) return;

      // Tab bodies.
      setConversations(convs);
      setContext(ctxGroups);

      // Hero counts.
      const conversationCount = convFailed ? null : convs.length;
      const newest = convs[0]?.lastModified;  // listPastSessions is newest-first
      // "never" would be false after a failed read.
      const activeLabel = convFailed ? '—' : typeof newest === 'number' ? formatRelativeTime(newest) : 'never';
      const contextFiles = ctxFailed ? null : ctxGroups.reduce((acc, g) => acc + (g.files?.length ?? 0), 0);
      const repo: HeroRepo | null = repoRes?.hasRepo && repoRes.webUrl
        ? { webUrl: repoRes.webUrl, owner: repoRes.owner, name: repoRes.name }
        : null;

      setHeroStats({
        files: fileCount.count,
        filesTruncated: fileCount.truncated || undefined,
        importedChats: fileCount.importedChats,
        conversations: conversationCount,
        contextFiles,
        activeLabel,
      });
      setHeroRepo(repo);
    })();
    return () => { cancelled = true; };
        // refreshKey and countsKey keep the counts live; conversations and context stay cached.
  }, [activeProject?.id, activeProject?.path, activeProject?.missing, refreshKey, countsKey]);

  // WHY the list is the witness: a folder can be back before its files are, so a count read then says "0 files" beside a list that has them.
  // Read again once per reading of the list, so a list of empty folders (an honest 0) does not repeat it.
  const recounted = useRef<object | null>(null);
  useEffect(() => {
    if (!rootListed || rootListed.id !== activeProject?.id || rootListed.entries === 0 || heroStats.files !== 0 || recounted.current === rootListed) return;
    recounted.current = rootListed;
    setCountsKey((k) => k + 1);
  }, [rootListed, heroStats.files, activeProject?.id]);

  // Per-project sync state. catch → null: no sync handlers means no sync affordances.
  useEffect(() => {
    if (!projectViewOpen) return;
    let cancelled = false;
    (window.claude as any).syncSpaces.status()
      .then((s: SyncStatusData) => { if (!cancelled) setSyncStatus(s); })
      .catch(() => { if (!cancelled) setSyncStatus(null); });
    return () => { cancelled = true; };
  }, [projectViewOpen, refreshKey, countsKey, activeProject?.path]);

  // Refetch sync status on engine events (debounced; one sync emits several), or "Last synced"
  // goes stale.
  useEffect(() => {
    if (!projectViewOpen) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let listChanged = false; // a coalesced 'projects-changed' arrived this batch
    const unsubscribe = (window.claude as any).syncSpaces.onEvent((e: any) => {
      // 'projects-changed' (another device added or stopped one): refetch the LIST too.
      if (e?.type === 'projects-changed') listChanged = true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        (window.claude as any).syncSpaces.status()
          .then((s: SyncStatusData) => { if (!cancelled) setSyncStatus(s); })
          .catch(() => { if (!cancelled) setSyncStatus(null); });
        if (listChanged) {
          listChanged = false;
          readIndex()
            .then((res: any) => {
              if (cancelled || !res?.ok) return;
              setProjects(res.projects);
              // Keep the selection by path (ids change), returning the FRESH object.
              setActiveProject((prev) => {
                if (prev) {
                  return res.projects.find((p: CentralIndexProject) => p.path === prev.path) ?? prev;
                }
                return res.projects.length > 0 ? res.projects[0] : null;
              });
            })
            .catch(() => { /* next refresh recovers */ });
        }
      }, 500);
    });
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [projectViewOpen]);

  // Already open when another screen asks for a project: re-read and select it.
  const showRequestedRef = useRef<() => void>(() => {});
  showRequestedRef.current = () => {
    const path = projectViewOpen ? takeRequestedProject() : undefined;
    if (path) void handleAdded(path);
  };
  useEffect(() => {
    const show = () => showRequestedRef.current();
    window.addEventListener(SHOW_PROJECT_EVENT, show);
    return () => window.removeEventListener(SHOW_PROJECT_EVENT, show);
  }, []);

  if (!projectViewOpen) return null;

  // Opens AddProjectModal, closing the switcher so overlays do not stack.
  const handleAddProject = () => {
    setSwitcherOpen(false);
    setAddAt(undefined);
    setAddOpen(true);
  };

  // After any successful add or turn-on-sync: refresh and select the project by PATH.
  const handleAdded = async (path: string) => {
    setAddOpen(false);
    setTurnOnSyncFor(null);
    // The modals are closed by now, so a failed re-read has no UI and must not fail the add;
    // re-opening the view recovers the list.
    try {
      const res: any = await readIndex();
      if (res?.ok) {
        setProjects(res.projects);
        const added = res.projects.find(
          (p: CentralIndexProject) => p.path.replace(/\\/g, '/').toLowerCase() === path.replace(/\\/g, '/').toLowerCase()
        );
        if (added) setActiveProject(added);
      } else {
        announceFailed('refresh the project list', res?.error);
      }
    } catch (err) {
      // The project WAS added; only the list may be behind.
      announceFailed('refresh the project list', err);
    }
  };

  const confirmDelete = async (alsoDeleteSidecar: boolean) => {
    if (!deletingProject) return;
    // A synced project is removed everywhere first; files stay on every device.
    const space = findSpaceFor(deletingProject.path, syncStatus);
    const synced = !!space && !deletingProject.missing && space.id.startsWith('project:');
    const removing = deletingProject;
    // Then the saved-folder entry (which IS the list for plain folders), and optionally the
    // history file. Order and failures: runProjectRemove.
    const out = await runProjectRemove<CentralIndexProject>({
      removeSynced: synced ? () => (window.claude as any).syncSpaces.removeProject?.(space!.id.slice('project:'.length)) : null,
      removeFolder: () => window.claude.folders.remove(removing.path),
      deleteSidecar: alsoDeleteSidecar ? () => window.claude.artifacts.deleteProject(removing.id, true) : null,
      listProjects: readIndex,
    });
    if (out.error !== null) { setRemoveError(out.error); return; }
    // If the refresh failed, at least drop the removed one.
    const next = out.projects ?? projects.filter((p) => p.path !== removing.path);
    setProjects(next);
    // Removed the active one: select the first remaining.
    setActiveProject((prev) => (prev?.path === removing.path ? (next[0] ?? null) : prev));
    setDeletingProject(null);
    setRemoveError(null);
  };

  // Project root plus the folder FilesTab shows.
  const importDestDir = (): string => {
    const root = activeProject!.path.replace(/[\\/]+$/, '');
    if (!currentRelDir) return root;
    const sep = root.includes('\\') ? '\\' : '/';
    return `${root}${sep}${currentRelDir.replace(/^[\\/]+/, '')}`;
  };

  // Names already in the destination folder, from that ONE folder on disk: a whole-project walk
  // skips and caps files. Best effort: main only replaces names the dialog listed, so a failed
  // listing costs a keep-both rename, never an unseen overwrite.
  const computeImportCollisions = async (paths: string[]): Promise<string[]> => {
    if (!activeProject) return [];
    const listFolder = window.claude.artifacts.listFolder;
    if (!listFolder) return [];
    let existing: Set<string> | null = null;
    try {
      existing = await folderFileNames(listFolder, activeProject.id, currentRelDir.replace(/\\/g, '/'));
    } catch { return []; }
    if (!existing) return [];
    return paths
      .map(originalFileName)
      .filter((name) => existing!.has(name));
  };

  // "+ Add file" brings the file INTO the folder being browsed.
  const importFiles = async (e: React.MouseEvent<HTMLElement>) => {
    if (!activeProject) return;
    let paths: string[];
    try { paths = await window.claude.dialog.openFile(e.currentTarget); }
    catch (err) { announceFailed('open the file picker', err); return; }
    if (!paths || paths.length === 0) return;
    await offerImport(paths);
  };
  const offerImport = async (paths: string[]) => {
    const collisions = await computeImportCollisions(paths);
    setPendingImport({ sources: paths, collisions });
  };

  // Files dragged onto the Files view go through the same Move / Copy question as "+ Add file".
  // A browser page has no file paths to import from.
  const takesDrops = tab === 'files' && !!activeProject && getCapabilities().projectWrites && featureWorks('add-project-files')
    && !!window.claude.dialog?.pathForFile;
  const dragFiles = (e: React.DragEvent) => {
    if (!takesDrops || ownDrag.current || !e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const dropFiles = (e: React.DragEvent) => {
    if (!takesDrops || ownDrag.current || !e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    const pathForFile = window.claude.dialog.pathForFile;
    const dropped = Array.from(e.dataTransfer.files);
    const paths = dropped.map((f) => pathForFile?.(f) ?? '').filter(Boolean);
    // A picture dragged out of a web page is not a file on disk: say so rather than doing nothing.
    if (paths.length < dropped.length) announceFailed('add a dropped item that is not a file on this computer');
    if (paths.length) void offerImport(paths);
  };

  // A file drag the Files view does not take, anywhere on this screen. Left alone, a browser opens the
  // file in place of the app.
  const refuseFiles = (e: React.DragEvent) => {
    if (e.defaultPrevented || ownDrag.current || !e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'none';
  };

  const runImport = async ({ mode, onCollision }: { mode: 'move' | 'copy'; onCollision: 'replace' | 'keep-both' | 'skip' }) => {
    if (!activeProject || !pendingImport) return;
    const destDir = importDestDir();
    const sources = pendingImport.sources;
        // A rejected call becomes that file's own line, not a silently aborted batch.
    // that file's own line in the result dialog, with the real message; the other files' outcomes still show.
    const results = await Promise.all(sources.map((p) =>
      Promise.resolve(window.claude.artifacts.importFile(activeProject.path, p, destDir, {
        mode,
        onCollision,
        // Main only replaces names the dialog listed.
        disclosedCollisions: pendingImport.collisions,
      })).catch((e: unknown) => ({ ok: false, error: plainMessage(e, 'The import did not complete') }))));
    // The real code and path; results are index-aligned with `sources`.
    const lines: string[] = [];
    let hardFailures = 0, partial = 0, alreadyInPlace = 0;
    results.forEach((r: any, i: number) => {
      if (r && r.ok === false) {
        if (r.error === 'MOVE_SOURCE_NOT_REMOVED') partial++; else hardFailures++;
        lines.push(describeImportFailure(r, sources[i]));
      } else if (r && r.ok === true && r.reason === 'already-in-place') {
        // The picked file IS the one already there: nothing to copy or move.
        alreadyInPlace++;
        lines.push(`${baseName(sources[i])} is already in this folder — nothing to import.`);
      }
    });
    if (lines.length > 0) {
      setImportResult({ title: importResultTitle({ hardFailures, partial, alreadyInPlace }), lines });
    }
    setPendingImport(null);
    setRefreshKey((k) => k + 1);
  };

  // A project whose folder is gone has no files to show: its chats follow the card.
  const tabShown: TabId = goneRow ? 'conversations' : tab;

  // Segmented control: icon, label and live count per tab.
  const SEGMENTS: { id: TabId; label: string; icon: React.ReactNode; count: string }[] = [
    { id: 'files', label: 'Files', icon: <FolderIcon />, count: formatFileCount(heroStats.files, heroStats.filesTruncated) },
    { id: 'conversations', label: 'Conversations', icon: <ChatIcon />, count: formatCount(heroStats.conversations) },
    // "Instructions & memories", not "Context": plain words for the files that steer the assistant.
    { id: 'context', label: 'Instructions & memories', icon: <DocIcon />, count: formatCount(heroStats.contextFiles) },
  ];

  // Hero sync props. `dot` null → no sync line; the message is the engine's latest error.
  const heroDot = activeProject ? syncDotFor(activeProject.path, syncStatus) : null;
  const heroSpace = activeProject ? findSpaceFor(activeProject.path, syncStatus) : null;
  const heroSync = heroDot
    ? {
        dot: heroDot,
        // no id = the box offers Enable sync
        spaceId: (syncStatus?.devicesSync && heroDot.label === ONLY_HERE ? null : heroSpace?.id) ?? (failingSave(activeProject!.path, syncStatus) ? `mesh:${activeProject!.path}` : null),
        lastSynced: heroSpace ? lastSyncedLabel(heroSpace.id, syncStatus) : null,
        errorMessage: heroDot.color === 'red' && !failingSave(activeProject!.path, syncStatus)
          ? [...(syncStatus?.recentEvents ?? [])].reverse()
              .find((e) => e.spaceId === heroSpace?.id && e.type === 'error')?.message ?? null
          : null,
        // for Report bug and Diagnose only: the box itself says no more than "Sync isn't working."
        reportDetail: failingSave(activeProject!.path, syncStatus)?.why,
        // A stopped project is a permanent detach and must not re-offer "Stop syncing".
        stopped: (heroSpace as any)?.state === 'stopped',
        waitingFor: heroDot.color === 'gray' ? waitingOn(activeProject!.path, syncStatus) : null,
      }
    : null;

  return (
    // The same band and framed pane as the page view.
    <div className={`screen-view fixed inset-0 bg-panel z-40 flex flex-col${phonePage ? ' phone-page' : ''}`} data-screen-frame={workbenchScreenFrame()} onDragOver={refuseFiles} onDrop={refuseFiles}>
      <ScreenMark name="projects" />
      {phonePage && <WallpaperBackdrop />}
      <ScreenBand
        settingsOpen={props.settingsOpen}
        onToggleSettings={props.onToggleSettings}
        settingsBadge={props.settingsBadge}
        settingsDangerBadge={props.settingsDangerBadge}
        active="projects"
        // Every full-screen title carries its icon.
        icon={<ProjectsIcon />}
        title="Projects"
        onBack={() => guardProjectEditor(() => dispatch({ type: 'PROJECT_VIEW_CLOSED' }))}
      />

      {/* Framed pane. min-h-0, not overflow-hidden: the outline is a box-shadow just outside and
          would be clipped. */}
      <div data-tab-push className="screen-body flex-1 flex min-h-0">
                    {/* Main column: hero, tabs, active tab. */}
                    {/* Narrow scrolls as ONE page; sm+ pins the hero and scrolls the body. */}
        {/* The phone scroll and its fade mask sit on an inner box, or the mask would fade the
            pane's fill and corners. */}
        <main className="screen-pane screen-pane--frame flex-1 flex flex-col overflow-hidden min-w-0 rounded-xl bg-canvas">
        <div className="scroll-mask flex-1 min-h-0 flex flex-col max-sm:overflow-y-auto sm:overflow-hidden">
          {/* No projects at all: the explainer replaces hero and tabs. */}
          {/* Empty until the list answers, to avoid a flash of the wrong layout. */}
          {/* A paired device with none of its own waits to hear what the others have. */}
          {(!indexLoaded && !indexFailed) || (noneHere && (paired === null || away === null)) ? null : noneHere && shownAway ? (
            <Suspense fallback={null}>
              <AwayProjectPage project={shownAway} copy={getCopy(shownAway.chatId)} onSwitch={() => setSwitcherOpen(true)} onTurnOn={() => setAwayWindow(shownAway.chatId)} onAdd={handleAddProject} />
            </Suspense>
          ) : noneHere ? (
            <ProjectsEmptyCard onAdd={handleAddProject} />
          ) : (
          <>
          {/* Hero and seg-row, at the same reading width as the body. */}
          {/* px-2 on narrow: stacked gutters ate 18% of a phone's width. */}
          <div className="w-full max-w-[1100px] mx-auto px-2 sm:px-4 pt-4 shrink-0 flex flex-col gap-3 sm:gap-4">
            {/* The synced description wins over the saved-folders one. */}
            {activeProject ? (
              <ProjectHero
                project={activeProject}
                displayName={(heroSpace as any)?.displayName ?? null}
                // No cast needed: `description` is declared on SyncStatusData.
                description={heroSpace?.description ?? activeProject.description ?? null}
                stats={heroStats}
                repo={heroRepo}
                onOpenSwitcher={() => setSwitcherOpen(true)}
                onNewConversation={props.onNewConversation}
                sync={heroSync}
                elsewhere={goneRow ? awayDevice(goneRow) : null}
                gone={goneRow ? { device: awayDevice(goneRow), row: <GoneFolderRow key={goneRow.chatId} away={goneRow} path={activeProject.path} onAsk={() => setAwayWindow(goneRow.chatId)} onLocated={(folder) => void handleAdded(folder)} /> } : null}
                onTurnOnSync={() => setTurnOnSyncFor({ path: activeProject.path, name: activeProject.name })}
                // The dot shows how a sync went; a request that never ran needs saying. (On a phone the
                // shim has already said it is unsupported, and announceFailed stays quiet.)
                onSyncNow={(spaceId) => { void (window.claude as any).syncSpaces.syncNow(spaceId).catch((e: unknown) => announceFailed('sync this project', e)); }}
                onRenamed={async () => {
                  // Path match normalised for Windows drive case and slashes.
                  try {
                    const res: any = await readIndex();
                    if (res?.ok) {
                      setProjects(res.projects);
                      const cur = res.projects.find(
                        (p: CentralIndexProject) => p.path.replace(/\\/g, '/').toLowerCase() === activeProject.path.replace(/\\/g, '/').toLowerCase()
                      );
                      if (cur) setActiveProject(cur);
                    } else {
                      announceFailed('refresh the project list', res?.error);
                    }
                  } catch (err) {
                    announceFailed('refresh the project list', err);
                  }
                }}
                // Every project can be removed; a synced one leaves this computer's list only.
                canRemove
                onRemove={() => setDeletingProject(activeProject)}
              />
            ) : (
              indexFailed ? (
                <ErrorState variant="inline" message="Couldn't load your projects." onRetry={() => setIndexTry((n) => n + 1)} />
              ) : (
                <div className="text-sm text-fg-muted">Select a project to see its files.</div>
              )
            )}

            {/* Seg-row: tabs on the left, the active tab's controls on the right. */}
            {/* Sticky on narrow so tabs survive page scroll. */}
            {!goneRow && (
            <div className="flex items-center justify-between gap-3 flex-wrap max-sm:sticky max-sm:top-0 max-sm:z-10 max-sm:bg-canvas max-sm:py-2">
              {/* Segmented control; accent only on the active one. */}
              {/* Below 640px inactive segments are icon-only so all three fit. */}
              <div
                // The theme's control corner, not a fixed pill.
                className="flex items-center gap-1 p-1 layer-surface !rounded-control-group max-sm:w-full max-w-full"
                style={{ boxShadow: 'none' }}
              >
                {SEGMENTS.map((s) => {
                  const active = tab === s.id;
                  return (
                    <Tooltip key={s.id} text={s.label}>
                      <button
                        type="button"
                        // Active segment takes the leftover width on narrow; title/aria-label name
                        // the icon-only ones.
                        className={`shrink-0 ${active ? 'max-sm:flex-1 max-sm:min-w-0' : ''} px-2.5 sm:px-3.5 py-1.5 rounded-control text-sm-tight font-medium inline-flex items-center justify-center gap-1.5 sm:gap-2 transition-colors ${
                          active
                            ? 'bg-accent text-on-accent'
                            : 'text-fg-2 hover:text-fg hover:bg-inset'
                        }`}
                        onClick={() => setTab(s.id)}
                        aria-label={s.label}
                        // The first-run tour rings this tab.
                        data-guide-anchor={s.id === 'files' ? 'files-tab' : undefined}
                        aria-current={active ? 'page' : undefined}
                      >
                        <span className="shrink-0 inline-flex">{s.icon}</span>
                        {/* Hidden on an inactive narrow segment. */}
                        <span className={`truncate ${active ? '' : 'max-sm:hidden'}`}>{s.label}</span>
                        <span className={`text-2xs shrink-0 ${active ? 'opacity-80' : 'text-fg-muted max-sm:hidden'}`}>
                          {s.count}
                        </span>
                      </button>
                    </Tooltip>
                  );
                })}
              </div>

              {/* Files controls: search pill (filter and sort behind its sliders icon) and
                  "+ Add file". The other tabs have no toolbar. */}
              {/* Own full-width row on narrow; side by side it overflowed. */}
              {tab === 'files' && activeProject && (
                <div className="w-full sm:w-auto flex items-center gap-2">
                  <SearchFilterPill
                    ref={filterWrapRef}
                    className="flex-1 sm:flex-none sm:w-[260px]"
                    value={artifactSearch}
                    onChange={setArtifactSearch}
                    placeholder="Search files…"
                    inputAriaLabel="Search files"
                                        /* Only the type filter counts as "narrowed"; sort is a preference. */
                    activeFilters={types.size > 0 ? 1 : 0}
                    filterOpen={filterOpen}
                    onToggleFilter={() => setFilterOpen((o) => !o)}
                  >
                    {filterOpen && (
                      <FileFilterPopover
                        types={types}
                        onTypesChange={setTypes}
                        sortBy={fileSort}
                        onSortBy={setFileSort}
                                                /* "Show deleted" is the session drawer's only. */
                        showDeletedAvailable={false}
                        showHidden={showHidden}
                        onShowHidden={setShowHidden}
                        anchorRef={filterWrapRef}
                        onClose={() => setFilterOpen(false)}
                      />
                    )}
                  </SearchFilterPill>
                  {/* Hidden where writes are refused (an older computer): a dead button reads as broken. */}
                  {getCapabilities().projectWrites && featureWorks('add-project-files') && (
                    <Button
                      variant="secondary"
                      className="shrink-0"
                      onClick={importFiles}
                      title="Copy or move a file into this project folder"
                    >
                      + Add file
                    </Button>
                  )}
                </div>
              )}
            </div>
            )}
          </div>

          {/* Tab body, same max width. */}
          {/* On narrow it takes its natural height and the page scrolls. */}
          <div className="flex-1 overflow-hidden min-h-0 w-full max-w-[1100px] mx-auto max-sm:flex-none max-sm:overflow-visible"
            data-file-drop onDragOver={dragFiles} onDrop={dropFiles}
            onDragStart={() => { ownDrag.current = true; }} onDragEnd={() => { ownDrag.current = false; }}
            // The dragged element can vanish before its dragend.
            onPointerDownCapture={() => { ownDrag.current = false; }}>
            {/* Each tab is marked once loaded. */}
            {activeProject && tabShown === 'files' && <ScreenMark name="projects/files" />}
            {activeProject && tabShown === 'conversations' && conversations && <ScreenMark name="projects/conversations" />}
            {activeProject && tabShown === 'context' && context && <ScreenMark name="projects/context" />}
            {/* Files stays MOUNTED when hidden: it holds the project watcher, and rebuilding it
                froze the app. It also keeps your folder and open file. */}
            {activeProject && (
              <FilesTab hidden={tabShown !== 'files'} project={activeProject} search={artifactSearch} types={types} sortBy={fileSort} showHidden={showHidden} view={fileView} onViewChange={chooseFileView} refreshKey={refreshKey} onFilesReread={retryProjectLists} onRootListed={onRootListed} onClearSearch={onFilesClearSearch} onCurrentDirChange={setCurrentRelDir} pvActiveId={pvActiveId} artifactDispatch={dispatch} />
            )}
            {/* Keyed by project: a fresh 50-card window at the top. */}
            {activeProject && tabShown === 'conversations' && (
              <ConversationsTab key={activeProject.id} conversations={conversations} onOpenPreview={setPreviewSession} loadError={convError} onRetry={retryProjectLists} importedChats={heroStats.importedChats} onShowFiles={showFilesTab} />
            )}
            {previewSession && activeProject && (
              <ConversationPreview
                session={previewSession}
                onClose={() => setPreviewSession(null)}
                onResumeElsewhere={(chat, watch) => props.onResumeElsewhere?.(chat, watch, () => setPreviewSession(null))}
                defaultModel={props.defaultModel}
                defaultSkipPermissions={props.defaultSkipPermissions}
                onResume={async (...args) => {
                  // The preview is dropped only once the resume launched, so a refusal can retry.
                  const launched = await props.onResumeConversation(...args);
                  if (launched !== false) setPreviewSession(null);
                  return launched;
                }}
              />
            )}
            {activeProject && tabShown === 'context' && (
              <ContextTab
                groups={context}
                loadError={ctxError}
                onRetry={retryProjectLists}
                onEditFile={setEditingContext}
                onOpenInfo={setInfoScope}
                onAddInstructions={getCapabilities().projectWrites ? () => setEditingContext(newProjectInstructions(activeProject.path)) : undefined}
                // Creating it is refused to a paired screen (ipc/project.ts), as in the chat's context popup.
                onAddGlobalInstructions={getCapabilities().projectWrites && !isRemoteMode() ? (p) => setEditingContext(newEveryProjectInstructions(p)) : undefined}
              />
            )}
            {/* Memory → its page; project/global → Overview. */}
            {infoScope && (
              <HowContextWorksPopup
                initialTab={infoScope === 'memory' ? 'memory' : 'overview'}
                onClose={() => setInfoScope(null)}
              />
            )}
            {/* Context editor overlay. */}
            {editingContext && activeProject && (
              <ContextEditorOverlay
                project={activeProject}
                file={editingContext}
                startEditing={editingContext.id.startsWith(NEW_CONTEXT_ID)}
                // A file that did not exist is now listed and counted: cached lists are dropped first (the
                // every-project file is in all of them).
                onClose={() => {
                  if (editingContext.id.startsWith(NEW_CONTEXT_ID)) {
                    if (editingContext.scope === 'global') ctxCache.current.clear();
                    else ctxCache.current.delete(activeProject.id);
                    retryProjectLists();
                  }
                  setEditingContext(null);
                }}
              />
            )}
          </div>
          </>
          )}
        </div>
        </main>
      </div>

      {/* Project switcher. */}
      {switcherOpen && (
        <ProjectSwitcher
          projects={projects}
          activeId={activeProject?.id ?? shownAway?.chatId ?? null}
          onSelect={(p) => { setActiveProject(p); setSwitcherOpen(false); }}
          onClose={() => setSwitcherOpen(false)}
          onAddProject={handleAddProject}
          onDeleteProject={(p) => setDeletingProject(p)}
          syncStatus={syncStatus}
          counting={!countsReady}
          away={away}
          onOpenAway={(a) => { setSwitcherOpen(false); setAwayPick(a.chatId); setAwayWindow(a.chatId); }}
        />
      )}

      {(() => {
        const project = awayWindow ? away?.find((p) => p.chatId === awayWindow) : undefined;
        return project && <Suspense fallback={null}><AwayProjectWindow project={project} onClose={() => setAwayWindow(null)} /></Suspense>;
      })()}

      {/* Remove confirm. It never deletes the folder or the user's files. */}
      {deletingProject && (() => {
        const space = findSpaceFor(deletingProject.path, syncStatus);
        // a `mesh:` entry (a folder outside YouCoded Projects) has no remove-everywhere: the ordinary folder dialog
        const kind = deletingProject.missing ? 'missing' : space && !space.id.startsWith('mesh:') ? 'synced' : 'folder';
        const shown = (space as { displayName?: string } | null)?.displayName || deletingProject.name;
        return (
          <RemoveProjectDialog
            name={shown}
            kind={kind}
            // The GitHub page of this project's backup.
            githubUrl={space?.remote && /^https:\/\/github\.com\//.test(space.remote) ? space.remote.replace(/\.git$/, '') : null}
            error={removeError}
            onConfirm={confirmDelete}
            onCancel={() => { setDeletingProject(null); setRemoveError(null); }}
          />
        );
      })()}

      {/* Add-project flow. */}
      {addOpen && (
        <AddProjectModal startAt={addAt} onClose={() => setAddOpen(false)} onAdded={(p) => void handleAdded(p)} />
      )}
      {/* Turn-on-sync for the active project. */}
      {turnOnSyncFor && (
        <ImportProjectModal
          sourcePath={turnOnSyncFor.path}
          defaultName={turnOnSyncFor.name}
          onClose={() => setTurnOnSyncFor(null)}
          onDone={(p) => void handleAdded(p)}
        />
      )}

      {/* "+ Add file" confirm; destLabel names the target folder. */}
      {pendingImport && activeProject && (
        <ImportFileDialog
          sources={pendingImport.sources}
          destDir={importDestDir()}
          destLabel={currentRelDir ? `${currentRelDir}/` : activeProject.name}
          collisions={pendingImport.collisions}
          onConfirm={(args) => void runImport(args)}
          onCancel={() => setPendingImport(null)}
        />
      )}
      {/* Import outcomes (see the state above for why a modal). */}
      {importResult && (
        <>
          <Scrim layer={2} onClick={() => setImportResult(null)} />
          <OverlayPanel
            layer={2}
            role="alertdialog"
            aria-modal={true}
            aria-label={importResult.title}
            className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 p-6 max-w-md w-[calc(100%-2rem)]"
          >
            {/* WHY: lets `shoot` prove the alert is showing; hidden, photo build only. */}
            <ScreenMark name="projects/files/import-result" />
            <h3 className="text-lg font-semibold mb-2 text-fg">{importResult.title}</h3>
            {/* One line per file. */}
            <div className="flex flex-col gap-1 mb-4 text-sm text-fg">
              {importResult.lines.map((line, i) => <span key={i}>{line}</span>)}
            </div>
            <div className="flex gap-2 justify-end">
              <Button variant="secondary" size="lg" onClick={() => setImportResult(null)}>
                Dismiss
              </Button>
            </div>
          </OverlayPanel>
        </>
      )}
    </div>
  );
}

// ProjectView — full-screen overlay shell for the project browser (Task 2.1 redesign).
// Opened by the Projects button in HeaderBar (or via dispatch({ type: 'PROJECT_VIEW_OPENED' })).
// Renders nothing when state.projectViewOpen is false.
//
// z-40 — the SCREEN layer, shared with Marketplace and Library (change 26). Screens
// sit BELOW every L1-L4 overlay on purpose: a toast, context menu, or AnchorTip that
// fires while Projects is open must be visible, and at the old z-[8000] it was
// silently swallowed. Nothing relies on Projects out-stacking a drawer — every L1
// drawer (Settings, CommandDrawer, ResumeBrowser) mounts a full-screen z-40 scrim
// that eats the header click, so a drawer and this view can't be co-opened.
// ⚠ Raising this again re-hides spontaneous overlays; fix the overlay instead.
//
// This file is the composed SHELL: header + project list + segmented tab control +
// tab routing. The artifact grid lives in tabs/FilesTab; Conversations/Context
// tabs are filled by later tasks. The project-deletion modal + project list stay
// here (project-scoped). The "+ Add external file" affordance moved into
// FilesTab (artifact-scoped) since it operates on the active project's artifacts.
import WallpaperBackdrop from '../WallpaperBackdrop';
import { usePhoneLayout } from '../../hooks/use-phone-layout';
import { canonicalize } from '../../../shared/artifacts/canonicalize';
import { plainMessage, isUnsupportedHere } from '../../utils/ipc-error';
import { announceFailed } from '../../utils/announce';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useArtifactSelector, useArtifactDispatch } from '../../state/ArtifactContext';
import { useEscClose } from '../../hooks/use-esc-close';
import { useOnRemoteReconnect } from '../../hooks/useOnRemoteReconnect';
import { Scrim, OverlayPanel } from '../overlays/Overlay';
import { ScreenBand } from '../ScreenBand';
import { ProjectsIcon } from '../screen-icons';
import { workbenchScreenFrame } from '../../workbench-mode';
import { formatRelativeTime } from '../../utils/format-time';
import type { CentralIndexProject, ArtifactRecord } from '../../../shared/artifacts/types';
import type { PastSession } from '../../../shared/types';
import type { ContextFile, ContextGroup, ContextScope } from '../../../shared/project-context-types';
import type { FileTypeGroup } from '../../../shared/artifacts/categorization';
import type { FileSortKey, FileViewMode } from './tabs/FilesTab';

// One project:list-conversations row — a plain past session.
type ConversationSummary = PastSession;
import { FilesTab, PV_SESSION } from './tabs/FilesTab';
import { folderFileNames } from './folder-file-names';
import { ConversationsTab } from './tabs/ConversationsTab';
import { ContextTab } from './tabs/ContextTab';
import { ConversationPreview } from './ConversationPreview';
import type { ResumeHandler } from '../ResumeOptions';
import { ProjectHero, formatFileCount, formatCount } from './ProjectHero';
import { ProjectsEmptyCard } from './ProjectsEmptyCard';
import { ProjectSwitcher } from './ProjectSwitcher';
import { RemoveProjectDialog } from './RemoveProjectDialog';
import { syncDotFor, findSpaceFor, lastSyncedLabel, type SyncStatusData } from '../sync-dot-state';
import AddProjectModal from './AddProjectModal';
import ImportProjectModal from '../ImportProjectModal';
import { FileFilterPopover } from './FileFilterPopover';
import { HowContextWorksPopup } from './HowContextWorksPopup';
import { ContextEditorOverlay } from './ContextEditorOverlay';

// 2026-07-23: the Artifacts tab merged into Files. Artifacts was not a subset of
// All files, so the merge moved externals into their own section inside this tab
// rather than deleting them — see the file-merge spec.
type TabId = 'files' | 'conversations' | 'context';

// Live hero stats, computed from the project:* / artifacts:* IPC (not the stale
// stats.artifactCount). null repo means the project folder has no git remote.
// 2026-07-23: the `artifacts` count was dropped when the Artifacts tab merged
// into Files — there is no longer a separate Claude-authored count to show.
interface HeroStats {
  // null = gated root (home dir / drive root — no scan runs, no number).
  files: number | null;
  // Discovery hit a cap — render "N+" so a sample never poses as exact.
  filesTruncated?: boolean;
  conversations: number | null;
  contextFiles: number | null;
  activeLabel: string;
}
interface HeroRepo { webUrl?: string; owner?: string; name?: string }


// Shared lucide-style glyphs live in ./icons.tsx (previously each file carried
// its own copies of the same paths). GridIcon (the old Artifacts segment icon)
// and InfoIcon (the Artifacts-vs-All-files explainer) were both removed here
// 2026-07-23 when the Artifacts tab merged into Files — one tab needs neither.
// The search + sliders glyphs live in SearchFilterPill, shared with the drawer.
// CloseButton is the shared screen-exit affordance (UI tranche 4, change 27).
import { ChatIcon, FolderIcon, DocIcon } from './icons';

// Files-tab view preference (thumbnail grid vs. compact list). One value for the
// whole app, on this device — see the state comment in ProjectView.
const FILE_VIEW_KEY = 'youcoded.projectView.fileView';
function readStoredFileView(): FileViewMode {
  try {
    return localStorage.getItem(FILE_VIEW_KEY) === 'list' ? 'list' : 'grid';
  } catch { return 'grid'; } // storage blocked (some Android WebView configs)
}
import { Button, SearchFilterPill, ErrorState } from '../ui';
import { ImportFileDialog } from './ImportFileDialog';
import { readStoredShowHidden, storeShowHidden } from './hidden-files';
import { getCapabilities } from '../../platform';
import { useScreenOpen, ScreenMark } from '../../shoot-mode';
import { Tooltip } from '../ui';

interface ProjectViewProps {
  // cwd of the conversation that is focused RIGHT NOW (undefined on the welcome
  // screen). Project view re-homes to this folder's project on every open — see
  // the load effect. Not used for anything else.
  activeSessionCwd?: string;
  // Threaded from App: starts a new conversation in the given cwd.
  onNewConversation: (cwd: string) => void;
  // App's own resume entry (handleResumeSession), so the preview's model
  // picker and launch switches reach it exactly as the Resume browser's do.
  onResumeConversation: ResumeHandler;
  // The Settings defaults the preview's resume controls start from.
  defaultModel?: string;
  defaultSkipPermissions?: boolean;
  // The band across the top (ScreenBand, shared with the page view) carries
  // the app's own Settings gear, so the same props HeaderBar takes.
  settingsOpen: boolean;
  onToggleSettings: () => void;
  settingsBadge?: boolean;
  settingsDangerBadge?: boolean;
}

// Basename of a picked path, for naming the file a failure is ABOUT.
const baseName = (p: string): string => p.replace(/\\/g, '/').split('/').pop() || p;

// Task 6: human wording for the two importFile failure codes that need it —
// see artifacts/import-file.ts. Every other code falls through to
// `${error}: ${detail}` — a real code beats a friendly guess, and NEVER guess
// at a cause we haven't verified.
//   needs-confirm  → the destination is a .claude/ path or a dotenv, which
//                    main refuses without a protected-path confirm (the
//                    Move/Copy dialog only asks copy-vs-move, not "you're
//                    about to overwrite your .env").
//   MOVE_SOURCE_NOT_REMOVED → the copy SUCCEEDED and the original is still in
//                    place. Report the partial outcome truthfully — the move
//                    did not fail, only half of it did.
// `source` is the file the user picked, and every line names it. WHY: for
// needs-confirm main's `detail` is the refused DESTINATION — which for a
// destination-folder refusal is the folder, so a 3-file batch used to print the
// same "/home/d/proj/.claude was NOT imported" three times, naming a directory
// nobody tried to import. The destination is still reported (it's the real,
// verified detail), it just isn't the subject of the sentence.
/** What Remove does after the confirm, in order — pulled out of the component so each failure can
 *  be tested without drawing Project View (final review F8).
 *  - A synced project is removed everywhere first; its failure keeps the confirm open with the
 *    service's own words, and nothing else runs.
 *  - Then the saved-folder entry goes. For a plain folder that IS the removal, so its failure keeps
 *    the confirm open. For a synced one the project is already gone, so a failure here is not shown.
 *  - The refreshed project list is best effort: `projects: null` means "drop the removed one from
 *    what is shown" — the dialog must close either way.
 *  WHY: after a successful remove, a rejected folders.remove() or list refresh left the dialog stuck
 *  open with an empty error line, though the project was already gone. */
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
    return `${who} was NOT imported${r.detail ? ` — ${r.detail} is a protected path` : ' — the destination is a protected path'} (inside .claude/ or a dotenv) that needs explicit confirmation this dialog doesn't ask for.`;
  }
  if (r.error === 'MOVE_SOURCE_NOT_REMOVED') {
    return `${who} was copied into the project, but the original could not be removed${r.detail ? ` (${r.detail})` : ''} — both copies exist now.`;
  }
  const code = r.detail ? `${r.error}: ${r.detail}` : r.error;
  return source ? `${who} — ${code}` : code;
}

// Title for the import-result modal. It is NOT always a failure: a move whose
// copy landed but whose original couldn't be removed is a partial success, and
// "already in place" (the file is the one you picked it from) isn't an error at
// all. Titling all three "Import failed" over those bodies was a lie.
export function importResultTitle(r: { hardFailures: number; partial: number; alreadyInPlace: number }): string {
  if (r.hardFailures > 0) return 'Import failed';
  if (r.partial > 0) return 'Import partly finished';
  if (r.alreadyInPlace > 0) return 'Nothing to import';
  return 'Import finished';
}

// Find the indexed project whose folder IS `cwd`. Match by PATH, not id: a
// synth (saved-folder) project's id is its canonical path until it gains a
// central-index entry, at which point the id changes to a real ULID — path
// matching survives that promotion. Separator + case normalization mirrors
// useActiveProject.ts, because Windows paths reach us spelled either way.
export function matchProjectByPath<T extends { path: string }>(
  projects: T[], cwd: string | undefined,
): T | null {
  if (!cwd) return null;
  const slashed = cwd.replace(/\\/g, '/');
  // WHY: indexed paths are canonical (only the drive letter lowercased, no
  // trailing slash), so also compare against the canonical spelling of cwd.
  const canonical = canonicalize(cwd, null);
  return projects.find(
    (p) => p.path === cwd || p.path === slashed || p.path === slashed.toLowerCase()
      || p.path === canonical,
  ) ?? null;
}

export function ProjectView(props: ProjectViewProps) {
  // The phone's one page surface (globals.css → "The phone page surface"): the same fill and frost as every other tab.
  const phonePage = usePhoneLayout();
  // WHY narrow selectors (perf, 2026-09-23): Project View stays mounted all
  // run; reading the whole artifact state redrew it (and its tab bar) whenever
  // any session wrote a file. It now redraws only for its own two values.
  const dispatch = useArtifactDispatch();
  const projectViewOpen = useArtifactSelector((s) => s.projectViewOpen);
  const [projects, setProjects] = useState<CentralIndexProject[]>([]);
  // WHY a separate flag: `projects` starts as `[]`, which is ALSO what a
  // brand-new install's index returns. Without this the first-run explainer
  // (ProjectsEmptyCard) would flash on every open for the beat before the
  // index answers. False until phase 1 of the load below resolves.
  const [indexLoaded, setIndexLoaded] = useState(false);
  // Card #134 round 4: the first read of the project list failed (rejected or answered not-ok). Set only by the NEWEST open's
  // first read, cleared by any successful read and on close; Try again bumps `indexTry` to re-run the open effect.
  const [indexFailed, setIndexFailed] = useState(false);
  const [indexTry, setIndexTry] = useState(0);
  const [activeProject, setActiveProject] = useState<CentralIndexProject | null>(null);
  // Latest focused-conversation cwd, held in a ref so the load effect can read
  // it WITHOUT depending on it. A dep would re-run the whole open-time load —
  // and re-home the selection — if the focused session's cwd changed while the
  // view is open, yanking the project out from under the user mid-browse.
  const activeCwdRef = useRef(props.activeSessionCwd);
  activeCwdRef.current = props.activeSessionCwd;
  const [tab, setTab] = useState<TabId>('files');
  // Artifacts search query (lifted out of FilesTab so it can sit on the
  // shared seg-row next to the segmented control, matching the design).
  const [artifactSearch, setArtifactSearch] = useState('');
  // Type filter + sort for the Files tab — lifted here (like search) so they
  // live on the seg-row next to the segmented control. These are EXPLICIT,
  // visible controls the user sets — the badge counts stay folder totals, so a
  // filtered grid never silently redefines what "N files" means.
  // Multi-select type filter; EMPTY set = all types (Destin, 2026-07-23).
  const [types, setTypes] = useState<ReadonlySet<FileTypeGroup>>(() => new Set());
  const [fileSort, setFileSort] = useState<FileSortKey>('name');
  // Files filter menu: "Show hidden files". Remembered on this device (hidden-files.ts), and unlike the type
  // filter it is not reset when the project changes: it is a preference, not a description of one project.
  const [showHidden, setShowHidden] = useState(readStoredShowHidden);
  useEffect(() => { storeShowHidden(showHidden); }, [showHidden]);
  // Grid vs. list for the Files tab. Remembered app-wide, NOT per project
  // (design deck 2026-09-03, Q-4a): one answer to "what view am I in" is
  // predictable; a view that changes as you switch projects reads as a glitch.
  // localStorage, like the other small per-device UI preferences (ModelPicker
  // favourites, the context intro banner) — reads and writes are wrapped
  // because some Android WebView configurations throw on access.
  const [fileView, setFileView] = useState<FileViewMode>(readStoredFileView);
  useEffect(() => {
    try { localStorage.setItem(FILE_VIEW_KEY, fileView); } catch { /* storage blocked */ }
  }, [fileView]);
  // Filter popover (behind the sliders icon in the search pill). Click-outside
  // is handled HERE with a wrapper ref that contains both the trigger and the
  // popover — putting it inside the popover would race the trigger's own click
  // (mousedown-close then click-reopen).
  const [filterOpen, setFilterOpen] = useState(false);
  const filterWrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!filterOpen) return;
    const onDown = (e: MouseEvent) => {
      // The popover is drawn on <body> (FileFilterPopover `anchorRef`), outside this wrapper: a tap in it is inside too.
      if (filterWrapRef.current && !filterWrapRef.current.contains(e.target as Node) && !(e.target as Element).closest?.('[data-file-filter]')) {
        setFilterOpen(false);
      }
    };
    // WHY (Destin, 2026-11-07: "if i start scrolling the page behind while the menu is open, it should just close"):
    // the menu is drawn on <body> and stays put, so scrolling anything but the menu itself closes it.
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
  // Close the popover when the active tab changes — its trigger belongs to the
  // file tabs, and leaving it open across a tab switch would strand it.
  useEffect(() => { setFilterOpen(false); }, [tab]);
  // Bumped after "Add external file" so FilesTab re-loads its list without
  // owning the add flow (the toolbar lives up here now).
  const [refreshKey, setRefreshKey] = useState(0);
  // Bumped by FilesTab after an in-tab sidecar mutation (exclude) so the hero
  // counts refetch WITHOUT forcing a FilesTab reload (which would reset the
  // breadcrumb + selection). refreshKey and countsKey both feed the hero
  // effect; only refreshKey feeds FilesTab.
  const [countsKey, setCountsKey] = useState(0);
  // Task 6: "+ Add file" Move/Copy flow. currentRelDir mirrors FilesTab's own
  // currentDir (reported up via onCurrentDirChange) so ProjectView knows WHERE
  // to import into — FilesTab is a breadcrumb tree, so landing everything at
  // the project root would be surprising once the user has navigated in.
  // FilesTab resets its currentDir to '' on every project switch, and that
  // reset flows through the same callback, so this needs no separate reset.
  const [currentRelDir, setCurrentRelDir] = useState('');
  // WHY: FilesTab is memoised; inline closures here would defeat it on every render.
  const onFilesMutated = useCallback(() => setCountsKey((k) => k + 1), []);
  // Try again for a failed conversations / context list: the same re-read a file change triggers.
  const retryProjectLists = useCallback(() => setCountsKey((k) => k + 1), []);
  const onFilesClearSearch = useCallback(() => setArtifactSearch(''), []);
  // WHY: ProjectView is the ONE reader of the app-wide file state for this screen.
  // FilesTab is handed only the single value it shows, so any render of this
  // view stops here instead of redrawing up to 2,000 hidden cards. `dispatch`
  // is the artifact store's, stable for the app's lifetime.
  const pvActiveId = useArtifactSelector((s) => s.activeArtifactBySession[PV_SESSION] ?? null);
  // Files picked from the native dialog, staged for the Move/Copy confirm
  // dialog. collisions = basenames among sources that already exist in the
  // destination folder, computed BEFORE the dialog opens (see importFiles).
  const [pendingImport, setPendingImport] = useState<{ sources: string[]; collisions: string[] } | null>(null);
  // Import outcomes worth reading, surfaced as a non-transient modal (Scrim +
  // OverlayPanel, same pattern as the project-deletion modal below) rather than
  // a Toast — describeImportFailure above gives the two special-cased codes
  // human wording; everything else is the real error code + detail. A Toast
  // auto-dismisses on a timer with NO manual dismiss control (see Toast.tsx),
  // and these lines name a specific protected path that was not imported,
  // report a partial move, or say a file was already where it was headed — the
  // user needs to notice and may need to act, and a multi-file batch reads as
  // several lines, which an 8s timer doesn't give enough time to re-read.
  // `title` is computed per batch (importResultTitle) because not every one of
  // these outcomes is a failure.
  const [importResult, setImportResult] = useState<{ title: string; lines: string[] } | null>(null);

  // Hero data (recomputed when the active project changes).
  const [heroStats, setHeroStats] = useState<HeroStats>({
    files: 0, conversations: 0, contextFiles: 0, activeLabel: '—',
  });
  const [heroRepo, setHeroRepo] = useState<HeroRepo | null>(null);

  // Lifted, per-project-cached tab data. Both the hero counts and the tab bodies
  // read these, so conversations/context are fetched ONCE per project switch
  // (not once for the hero AND once for the tab) and re-selecting a project or
  // toggling tabs is instant. null = still loading for the active project.
  const convCache = useRef<Map<string, ConversationSummary[]>>(new Map());
  const ctxCache = useRef<Map<string, ContextGroup[]>>(new Map());
  // Which project the hero effect last ran for — lets a counts refresh (same
  // project) skip the reset-to-zero that a real project switch needs.
  const prevHeroProjectRef = useRef<string | null>(null);
  const [conversations, setConversations] = useState<ConversationSummary[] | null>(null);
  const [context, setContext] = useState<ContextGroup[] | null>(null);
  // WHY (error inventory 2026-09-10, Projects row 8): a failed read of a project's conversations or
  // context files was turned into an empty list, so the tabs said "No conversations in this project
  // yet." / "No context files found for this project." - false. The reason is kept and shown.
  const [convError, setConvError] = useState<string | null>(null);
  const [ctxError, setCtxError] = useState<string | null>(null);

  // Project switcher palette state (rendered at the bottom of this component).
  const [switcherOpen, setSwitcherOpen] = useState(false);

  // Selected conversation for the preview overlay — the ConversationsTab
  // bubbles a click up; <ConversationPreview> renders it below.
  const [previewSession, setPreviewSession] = useState<PastSession | null>(null);

  // Project deletion modal state.
  const [deletingProject, setDeletingProject] = useState<CentralIndexProject | null>(null);
  // Why the last Remove failed, in the service's own words (shown on the confirm).
  const [removeError, setRemoveError] = useState<string | null>(null);

  // Per-project sync state (spec §4) — feeds the hero sync line + switcher dots.
  const [syncStatus, setSyncStatus] = useState<SyncStatusData | null>(null);
  // Unified "Add a project" modal (replaces the old direct folder-picker flow).
  const [addOpen, setAddOpen] = useState(false);
  // Turn-on-sync consent modal for the ACTIVE project (hero button).
  const [turnOnSyncFor, setTurnOnSyncFor] = useState<{ path: string; name: string } | null>(null);

  // Context tab selection state. The ContextTab bubbles a clicked file (to edit)
  // or a clicked group's (i) info button (to explain the scope) up to here;
  // ContextEditorOverlay / HowContextWorksPopup render them below.
  const [editingContext, setEditingContext] = useState<ContextFile | null>(null);
  const [infoScope, setInfoScope] = useState<ContextScope | null>(null);
  // Photo-only build: `shoot` opens a tab, the file filter, the switcher or Add project by name.
  useScreenOpen('projects/files', () => setTab('files'));
  useScreenOpen('projects/files/filter', () => { setTab('files'); setFilterOpen(true); });
  useScreenOpen('projects/conversations', () => setTab('conversations'));
  useScreenOpen('projects/context', () => setTab('context'));
  useScreenOpen('projects/switcher', () => setSwitcherOpen(true));
  useScreenOpen('projects/add', () => { setSwitcherOpen(false); setAddOpen(true); });
  // Same modal the hero's "Turn on sync" button opens, seeded from the active project.
  // The Remove confirm, one name per wording (backlog row 10): a plain folder, a synced
  // project, a project whose folder is missing (that one needs `?projects=many`).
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

  // ESC closes the browser via the shared LIFO stack — the header says
  // "Esc · Back to chat", so the key must actually work. Child overlays
  // (detail, switcher, editor, delete modal) register later → they pop first.
  useEscClose(projectViewOpen, () => dispatch({ type: 'PROJECT_VIEW_CLOSED' }));
  // (The Remove confirm is the shared Dialog now, which registers its own Esc.)
  // The import-result modal likewise needs its own Esc handler now that it's
  // a real dialog instead of a Toast (a Toast never listened for Esc at all).
  useEscClose(!!importResult, () => setImportResult(null));

  // Load the projects index whenever the view is opened. Hooks MUST run before
  // any early return — Rules of Hooks. Don't move below the projectViewOpen guard
  // or React throws "Rendered more hooks than during the previous render".
  useEffect(() => {
    if (!projectViewOpen) return;
    // Fresh data each time the browser is opened — the caches only de-duplicate
    // within a single open session (project switches / tab toggles), so clear
    // them on open so newly-created conversations/context show up.
    convCache.current.clear();
    ctxCache.current.clear();
    let cancelled = false;
    // WHY the loaded flag is NOT re-armed per open any more (Destin, 2026-12-10: "there is still a flicker when
    // switching to the project page"): the component never unmounts, so its first frame on a reopen is the last
    // visit's list, which is almost always this visit's too. Clearing the flag here (after that frame) blanked the
    // pane for a beat and then redrew it. The last list now stays until this open's answer replaces it; only a list
    // that changed from none to some in between shows the empty card for that beat.
    setIndexFailed(false);
    // Phase 1: fast list (sidecar-only counts) so the list/switcher appears
    // instantly and a project is selected without waiting on disk scans.
    (window.claude as any).artifacts.listProjectsIndex().then((res: any) => {
      if (cancelled) return;
      // WHY: a refused read used to leave "Select a project" with no hint the list never arrived.
      if (!res?.ok) { console.warn('[project-view] project list refused:', res?.error); setIndexFailed(true); return; }
      setProjects(res.projects);
      setIndexLoaded(true);
      // Every open re-homes to the focused conversation's project. Destin's
      // ruling: opening project view should always land on the folder you are
      // currently working in, never on whatever you happened to browse to last
      // time. Previously this kept `prev` (the last selection) across
      // close/reopen, because the component never unmounts.
      // Fallback order: focused conversation's project → first in the list.
      setActiveProject(matchProjectByPath(res.projects, activeCwdRef.current)
        ?? (res.projects.length > 0 ? res.projects[0] : null));
      // Phase 2: real file + conversation counts (on-disk discovery + a global
      // session scan) merged in when ready — progressively enhances the switcher's
      // "files · chats" hint without blocking the initial render.
      (window.claude as any).artifacts.listProjectsIndex({ withCounts: true }).then((res2: any) => {
        if (cancelled || !res2?.ok) return;
        setProjects(res2.projects);
      }).catch(() => { /* the fast list above already shows; reopening or a reconnect asks again */ });
    }).catch((e: unknown) => {
      // Reopening, Try again, or a remote reconnect (below) asks again.
      // WHY (round-4 final review): an older computer that lacks this list answers "not available here"; that is not a failure.
      if (!cancelled) { console.warn('[project-view] project list failed:', e); if (!isUnsupportedHere(e)) setIndexFailed(true); }
    });
    return () => { cancelled = true; };
  }, [projectViewOpen, indexTry]);

  // After a remote reconnect, an open Project View asks again for its project list and
  // the chosen project's conversations and counts. WHY: each was read once per open, so a
  // read lost during a phone's drop left the list or the Conversations tab empty until the
  // view was closed and reopened (2026-09-11 phone pass sweep). It does NOT re-home: the
  // project being browsed stays chosen (only a first answer, when none was chosen, picks
  // one). The Files tab reloads itself (useProjectWatch).
  useOnRemoteReconnect(() => {
    // (Combined branch: master's perf work replaced `state` with narrow selectors;
    // the callback is re-read every render, so this is the current value.)
    if (!projectViewOpen) return;
    convCache.current.clear();
    ctxCache.current.clear();
    Promise.resolve((window.claude as any).artifacts.listProjectsIndex({ withCounts: true })).then((res: any) => {
      if (!res?.ok) return;
      setIndexFailed(false);
      setProjects(res.projects);
      setIndexLoaded(true);
      setActiveProject((prev) => prev
        ?? matchProjectByPath(res.projects, activeCwdRef.current)
        ?? (res.projects.length > 0 ? res.projects[0] : null));
    }).catch(() => { /* the next reconnect, or reopening the view, asks again */ });
    // Re-runs the hero/tab fetch below in place (no reset to zeros): with the caches
    // cleared it reads conversations and context afresh.
    setCountsKey((k) => k + 1);
  });

  // Compute hero data + tab data whenever the active project changes. The four
  // IPC calls run in PARALLEL (Promise.all) so first paint waits on the slowest,
  // not the sum. Conversations + context are fetched-or-reused-from-cache once
  // and feed BOTH the hero counts AND the tab bodies (no duplicate fetch). A
  // `cancelled` flag guards against the project switching mid-flight.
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
    // Reset ONLY when the project actually changed — a refreshKey/countsKey
    // bump (Add file, exclude) refetches the counts in place without flashing
    // the hero back to zeros or re-seeding the tab data.
    const projectChanged = prevHeroProjectRef.current !== id;
    prevHeroProjectRef.current = id;
    if (projectChanged) {
      // Reset immediately so the PREVIOUS project's repo/stats don't linger while
      // the new project's data loads. Seed tab data from cache (instant) or null
      // (shows the tab's "Loading…" until the fetch resolves).
      setHeroStats({ files: 0, conversations: 0, contextFiles: 0, activeLabel: '…' });
      setHeroRepo(null);
      setConversations(convCache.current.get(id) ?? null);
      setContext(ctxCache.current.get(id) ?? null);
      setConvError(null);
      setCtxError(null);
      // Filters describe ONE project's grid — a stale query/type from the last
      // project silently hiding the new project's files is a confusion trap.
      // Sort is a preference, not a filter, so it persists.
      setArtifactSearch('');
      setTypes(new Set());
      setFilterOpen(false);
    }

    // Cache-or-fetch helpers — the cache makes re-selecting a project / toggling
    // tabs instant; the bounded head-read in listProjectConversations keeps the
    // first fetch cheap (no full-transcript parse per session).
    // Whether THIS pass's read failed — the hero must say "—", not "0 conversations", beside the notice.
    let convFailed = false;
    let ctxFailed = false;
    const getConversations = async (): Promise<ConversationSummary[]> => {
      const cached = convCache.current.get(id);
      if (cached) return cached;
      try {
        const res = await (window.claude as any).project.listConversations(path);
        if (!res?.ok) throw new Error(typeof res?.error === 'string' ? res.error : 'the list was refused');
        const list: ConversationSummary[] = res.conversations ?? [];
        convCache.current.set(id, list);
        if (!cancelled) setConvError(null);
        return list;
      } catch (e) {
        // Not cached: a failure must not stand for the whole open, so Try again really re-reads.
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
        ctxCache.current.set(id, groups);
        if (!cancelled) setCtxError(null);
        return groups;
      } catch (e) {
        ctxFailed = true;
        if (!cancelled) setCtxError(plainMessage(e, 'the list did not come back'));
        return [];
      }
    };
    // 2026-07-23: the hero's separate "N artifacts" stat was dropped when the
    // Artifacts tab merged into Files, so the getArtifactCount() helper that fed
    // it is gone too. Left alone, out of scope for this task: main's
    // countVisibleArtifacts (still feeds ProjectSwitcher's row hint) and the
    // persisted stats.artifactCount in the central index — neither is a
    // renderer concern here.
    // ALL FILES count — the project folder's on-disk files (DISTINCT from the
    // artifact count). Since 2026-09-18 the Files tab browses one folder at a
    // time (artifacts:list-folder) and no longer shares this walk — it reuses
    // main's 10 s discovery cache only when a search follows. This count still
    // walks the project (capped) on open, off the Files tab's path; the Stage 2
    // background index replaces it (roadmap files.md). Gated roots (home dir /
    // drive root) return { gated } with NO scan → null here → the stat renders "—".
    const getAllFilesCount = async (): Promise<{ count: number | null; truncated: boolean }> => {
      try {
        const res = await (window.claude as any).artifacts.listAllFiles(id);
        if (res?.gated) return { count: null, truncated: false };
        return res?.ok && Array.isArray(res.files)
          ? { count: res.files.length, truncated: !!res.truncated }
          : { count: null, truncated: false };
      } catch { return { count: null, truncated: false }; }
    };

    (async () => {
      const [convs, ctxGroups, fileCount, repoRes] = await Promise.all([
        getConversations(),
        getContext(),
        getAllFilesCount(),
        (window.claude as any).project.repoInfo(path).catch(() => null),
      ]);
      if (cancelled) return;

      // Feed the tab bodies.
      setConversations(convs);
      setContext(ctxGroups);

      // Hero counts (live — NOT the stale stored stats.artifactCount).
      const conversationCount = convFailed ? null : convs.length;
      const newest = convs[0]?.lastModified; // listPastSessions is newest-first
      // "never" would also be false when the read failed: say "—" (card #134).
      const activeLabel = convFailed ? '—' : typeof newest === 'number' ? formatRelativeTime(newest) : 'never';
      const contextFiles = ctxFailed ? null : ctxGroups.reduce((acc, g) => acc + (g.files?.length ?? 0), 0);
      const repo: HeroRepo | null = repoRes?.hasRepo && repoRes.webUrl
        ? { webUrl: repoRes.webUrl, owner: repoRes.owner, name: repoRes.name }
        : null;

      setHeroStats({
        files: fileCount.count,
        filesTruncated: fileCount.truncated || undefined,
        conversations: conversationCount,
        contextFiles,
        activeLabel,
      });
      setHeroRepo(repo);
    })();
    return () => { cancelled = true; };
    // refreshKey (Add file) + countsKey (in-tab exclude) re-run this to keep the
    // hero/segment counts LIVE — the redesign's core promise. Conversations and
    // context come back from the per-project cache on those refreshes (instant).
  }, [activeProject?.id, activeProject?.path, refreshKey, countsKey]);

  // Per-project sync state for the hero + switcher dots. Refetched whenever the
  // view opens, the project list refreshes (add/exclude), or the active project
  // changes. catch → null (Android has no syncspaces handlers; the UI simply
  // shows no sync affordances when status is unavailable).
  useEffect(() => {
    if (!projectViewOpen) return;
    let cancelled = false;
    (window.claude as any).syncSpaces.status()
      .then((s: SyncStatusData) => { if (!cancelled) setSyncStatus(s); })
      .catch(() => { if (!cancelled) setSyncStatus(null); });
    return () => { cancelled = true; };
  }, [projectViewOpen, refreshKey, countsKey, activeProject?.path]);

  // Live refresh: "Sync now"/background syncs must update the hero line + dots
  // live; the open-gated fetch alone goes stale (the red→green flip and "Last
  // synced" would sit frozen until the next view-open). The sync engine
  // broadcasts synced/error events on the syncspaces:event push channel —
  // refetch status() on each, trailing-debounced 500ms to coalesce bursts (one
  // sync can emit several events back-to-back). Cleanup drops BOTH the
  // subscription and any pending timer so a late tick can't setState after
  // close/unmount. catch → null, same convention as the fetch above.
  useEffect(() => {
    if (!projectViewOpen) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let listChanged = false; // a coalesced 'projects-changed' arrived this batch
    const unsubscribe = (window.claude as any).syncSpaces.onEvent((e: any) => {
      // 'projects-changed' means the managed-project SET changed (a project was
      // materialized/stopped by cross-device discovery) — refetch the project
      // LIST too, not just the sync-status dots (2026-07-13 dogfood fix). Without
      // this, a project synced from another device wouldn't appear in Project
      // View until it was closed and reopened.
      if (e?.type === 'projects-changed') listChanged = true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        (window.claude as any).syncSpaces.status()
          .then((s: SyncStatusData) => { if (!cancelled) setSyncStatus(s); })
          .catch(() => { if (!cancelled) setSyncStatus(null); });
        if (listChanged) {
          listChanged = false;
          (window.claude as any).artifacts.listProjectsIndex({ withCounts: true })
            .then((res: any) => {
              if (cancelled || !res?.ok) return;
              setProjects(res.projects);
              // Keep the current selection stable across the refresh (match by
              // path — a synth project's id becomes a ULID once it gains an index
              // entry). Return the FRESH matching object, not the stale `prev`, so
              // the selected project's own counts/displayName/state update too.
              // Auto-select the first project only if nothing is selected yet.
              setActiveProject((prev) => {
                if (prev) {
                  return res.projects.find((p: CentralIndexProject) => p.path === prev.path) ?? prev;
                }
                return res.projects.length > 0 ? res.projects[0] : null;
              });
            })
            .catch(() => { /* next natural refresh recovers the list */ });
        }
      }, 500);
    });
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [projectViewOpen]);

  if (!projectViewOpen) return null;

  // Add a project = open the unified AddProjectModal (spec §3). It routes to
  // create-new / keep-in-place / move+sync itself — this just opens it (and
  // closes the switcher so the two overlays don't stack).
  const handleAddProject = () => {
    setSwitcherOpen(false);
    setAddOpen(true);
  };

  // Shared post-add handler for EVERY successful add path (create / keep /
  // move+sync) AND the hero's turn-on-sync flow: refresh the project list and
  // select the project at its (possibly new) path. Match by PATH — a synth
  // project's id is its path until it gains a central-index entry.
  const handleAdded = async (path: string) => {
    setAddOpen(false);
    setTurnOnSyncFor(null);
    // try/catch: the modals are already closed by the time this runs, so a
    // listProjectsIndex rejection would otherwise float as an unhandled
    // rejection with no UI to land in. Swallow it — the next natural refresh
    // (view re-open / refreshKey bump) recovers the list.
    try {
      const res = await (window.claude as any).artifacts.listProjectsIndex({ withCounts: true });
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
      // The project WAS added; only the list on screen may be behind. Saying so is true; re-opening the view refreshes it.
      announceFailed('refresh the project list', err);
    }
  };

  const confirmDelete = async (alsoDeleteSidecar: boolean) => {
    if (!deletingProject) return;
    // A synced project (a folder in ~/YouCoded/Projects) is removed EVERYWHERE first: sync
    // stops on every device and it leaves every device's lists (Destin, project-switcher-1
    // PQ-1). Files stay on every device; GitHub is untouched. A failure keeps the confirm
    // open with the service's own words — nothing else is changed then.
    const space = findSpaceFor(deletingProject.path, syncStatus);
    const synced = !!space && !deletingProject.missing && space.id.startsWith('project:');
    const removing = deletingProject;
    // The project list IS the saved-folders store for plain folders, so "Remove" removes the
    // folder from that store (which also drops it from the new-session folder picker); for a
    // synced one this drops any saved entry the import flow wrote. Optionally wipe the
    // artifact-history sidecar + any index entry. Order and failures: runProjectRemove above.
    const out = await runProjectRemove<CentralIndexProject>({
      removeSynced: synced ? () => (window.claude as any).syncSpaces.removeProject?.(space!.id.slice('project:'.length)) : null,
      removeFolder: () => (window.claude as any).folders.remove(removing.path),
      deleteSidecar: alsoDeleteSidecar ? () => (window.claude as any).artifacts.deleteProject(removing.id, true) : null,
      listProjects: () => (window.claude as any).artifacts.listProjectsIndex({ withCounts: true }),
    });
    if (out.error !== null) { setRemoveError(out.error); return; }
    // Refresh the project list; if the refresh failed, at least the removed one leaves the screen.
    const next = out.projects ?? projects.filter((p) => p.path !== removing.path);
    setProjects(next);
    // If we removed the active project, select the first remaining one.
    setActiveProject((prev) => (prev?.path === removing.path ? (next[0] ?? null) : prev));
    setDeletingProject(null);
    setRemoveError(null);
  };

  // Join the project root with the folder FilesTab is currently showing.
  // currentRelDir is '' at the tree root, so this is just the project path there.
  const importDestDir = (): string => {
    const root = activeProject!.path.replace(/[\\/]+$/, '');
    if (!currentRelDir) return root;
    const sep = root.includes('\\') ? '\\' : '/';
    return `${root}${sep}${currentRelDir.replace(/^[\\/]+/, '')}`;
  };

  // Collisions: basenames among the picked paths that already exist directly
  // in the destination folder. Read from that ONE folder on disk
  // (artifacts:list-folder, the same listing FilesTab's folder view shows) —
  // an extra IPC round trip rather than reaching into FilesTab's internal
  // state, and it keeps this component from depending on FilesTab's internals.
  //
  // WHY list-folder and not the whole-project list (Stage 1, 2026-09-18): the
  // whole-project walk skipped noise files (package-lock.json, *.map …),
  // stopped at its caps, never reached deep or dot/build folders, and was gated
  // on a home folder — each a way for a real collision to go unseen. The folder
  // listing has none of those gaps. It stays BEST EFFORT downstream anyway:
  // everything it returns is NAMED in the dialog and forwarded as
  // disclosedCollisions, and main refuses to 'replace' anything absent from it —
  // so a failed listing ([] here) costs a keep-both rename, never an unseen
  // overwrite.
  const computeImportCollisions = async (paths: string[]): Promise<string[]> => {
    if (!activeProject) return [];
    const listFolder = (window.claude as any).artifacts.listFolder;
    if (!listFolder) return [];
    let existing: Set<string> | null = null;
    try {
      existing = await folderFileNames(listFolder, activeProject.id, currentRelDir.replace(/\\/g, '/'));
    } catch { return []; }
    if (!existing) return [];
    return paths
      .map((p) => p.replace(/\\/g, '/').split('/').pop() ?? p)
      .filter((name) => existing!.has(name));
  };

  // + Add file — was a manualIncludes pin (a "fake" tracked entry pointing at a
  // file elsewhere on disk); now it actually brings the file INTO the project.
  // Destination is the folder currently being browsed, not the project root:
  // FilesTab is a breadcrumb tree, so landing everything at the root would be
  // surprising once you have navigated in.
  const importFiles = async () => {
    if (!activeProject) return;
    const paths: string[] = await (window.claude as any).dialog.openFile();
    if (!paths || paths.length === 0) return;
    const collisions = await computeImportCollisions(paths);
    setPendingImport({ sources: paths, collisions });
  };

  const runImport = async ({ mode, onCollision }: { mode: 'move' | 'copy'; onCollision: 'replace' | 'keep-both' | 'skip' }) => {
    if (!activeProject || !pendingImport) return;
    const destDir = importDestDir();
    const sources = pendingImport.sources;
    // Card #134 round 4: one file's call REJECTING used to abort the whole batch silently (dialog stuck, nothing said). It is now
    // that file's own line in the result dialog, with the real message; the other files' outcomes still show.
    const results = await Promise.all(sources.map((p) =>
      Promise.resolve((window.claude as any).artifacts.importFile(activeProject.path, p, destDir, {
        mode,
        onCollision,
        // Forward the EXACT collision list the dialog named. Main applies
        // 'replace' only to these, so a collision that never made it into the
        // list (discovery skips noise files and truncates at its caps) falls
        // back to keep-both instead of silently overwriting a file the user was
        // never shown. See artifacts/import-file.ts.
        disclosedCollisions: pendingImport.collisions,
      })).catch((e: unknown) => ({ ok: false, error: plainMessage(e, 'The import did not complete') }))));
    // Surface the REAL failure (code + path) — never a guessed cause. See
    // describeImportFailure above for the two codes that need human wording.
    // Results are index-aligned with `sources` (Promise.all preserves order),
    // so each line can name the file it is about.
    const lines: string[] = [];
    let hardFailures = 0, partial = 0, alreadyInPlace = 0;
    results.forEach((r: any, i: number) => {
      if (r && r.ok === false) {
        if (r.error === 'MOVE_SOURCE_NOT_REMOVED') partial++; else hardFailures++;
        lines.push(describeImportFailure(r, sources[i]));
      } else if (r && r.ok === true && r.reason === 'already-in-place') {
        // Not a failure: the picked file IS the file already sitting in this
        // folder, so there was nothing to copy or move. Saying so is the only
        // honest outcome — the alternative used to be deleting it.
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

  // Unified segmented control: icon + label + live count per tab.
  // Files renders via formatFileCount: "N", "N+" (truncated sample), or "—"
  // (gated root, no scan) — the old separate Artifacts count is gone (2026-07-23
  // merge; see the file-merge spec).
  const SEGMENTS: { id: TabId; label: string; icon: React.ReactNode; count: string }[] = [
    { id: 'files', label: 'Files', icon: <FolderIcon />, count: formatFileCount(heroStats.files, heroStats.filesTruncated) },
    { id: 'conversations', label: 'Conversations', icon: <ChatIcon />, count: formatCount(heroStats.conversations) },
    // WHY "Instructions & memories" (not "Context", which it was built as): the
    // tab surfaces the files that tell the assistant HOW to behave — instructions
    // (CLAUDE.md/AGENTS.md/rules) and memories — and "instructions" is the term
    // the product uses everywhere else a non-technical user meets this concept.
    { id: 'context', label: 'Instructions & memories', icon: <DocIcon />, count: formatCount(heroStats.contextFiles) },
  ];

  // Per-active-project sync props for the hero. `dot` is null when syncStatus is
  // unavailable (Android / status() rejected) → hero renders no sync line. The
  // error message is the latest 'error' engine event for this space (friendly-
  // error contract), surfaced only in the red state.
  const heroDot = activeProject ? syncDotFor(activeProject.path, syncStatus) : null;
  const heroSpace = activeProject ? findSpaceFor(activeProject.path, syncStatus) : null;
  const heroSync = heroDot
    ? {
        dot: heroDot,
        spaceId: heroSpace?.id ?? null,
        lastSynced: heroSpace ? lastSyncedLabel(heroSpace.id, syncStatus) : null,
        errorMessage: heroDot.color === 'red'
          ? [...(syncStatus?.recentEvents ?? [])].reverse()
              .find((e) => e.spaceId === heroSpace?.id && e.type === 'error')?.message ?? null
          : null,
        // Review #4: a stopped project must read as a permanent detach, not as
        // the global sync-off state, and must not re-offer "Stop syncing".
        stopped: (heroSpace as any)?.state === 'stopped',
      }
    : null;

  return (
    // bg-panel behind a framed bg-canvas pane, under the same band the page
    // view has (Destin, 2026-09-17: "add the same styled frame/header in
    // projects view. we will unify these separate page/menu styles").
    <div className={`screen-view fixed inset-0 bg-panel z-40 flex flex-col${phonePage ? ' phone-page' : ''}`} data-screen-frame={workbenchScreenFrame()}>
      <ScreenMark name="projects" />
      {phonePage && <WallpaperBackdrop />}
      <ScreenBand
        settingsOpen={props.settingsOpen}
        onToggleSettings={props.onToggleSettings}
        settingsBadge={props.settingsBadge}
        settingsDangerBadge={props.settingsDangerBadge}
        active="projects"
        // WHY: every full screen's title carries its icon (decisions "Full-screen titles", H-1).
        icon={<ProjectsIcon />}
        title="Projects"
        onBack={() => dispatch({ type: 'PROJECT_VIEW_CLOSED' })}
      />

      {/* The framed pane: rounded, canvas-coloured, inset by the frame edge
          like the page view's panel and frame. WHY min-h-0, not overflow-hidden (Destin,
          2026-10-20: top border cut off in Projects only): the pane's outline is a box-shadow
          ring just OUTSIDE it and the body has no top padding, so overflow-hidden clipped
          the ring's top edge. Pages' body never clipped. */}
      <div data-tab-push className="screen-body flex-1 flex min-h-0">
        {/* Main column — hero + segmented control + active tab. There is no
            project rail anymore; switching projects goes through the palette
            (ProjectSwitcher) opened from the hero name, and project removal
            lives on the palette rows. */}
        {/* Narrow scrolls as ONE page: the hero scrolls away and the tab
            content keeps going, so a phone isn't stuck reading files through a
            ~200px slot under a hero that never moves. sm+ keeps the fixed-chrome
            layout (hero pinned, body scrolls independently) — there's vertical
            room for it there, and it's the design the view was built around. */}
        {/* WHY the phone scroll moved to an inner box (2026-10-15, the one scroll fade): the page
            fades at its scrolled edges, and the fade is a mask — on <main> itself it would fade
            the pane's own fill, rounded corners and frosted glass too. <main> stays the pane;
            the inner box scrolls on phones and is a plain column at sm+, as <main> was. */}
        <main className="screen-pane screen-pane--frame flex-1 flex flex-col overflow-hidden min-w-0 rounded-xl bg-canvas">
        <div className="scroll-mask flex-1 min-h-0 flex flex-col max-sm:overflow-y-auto sm:overflow-hidden">
          {/* No projects at all (first-run guide, spec §1 item 5): the
              explainer card replaces BOTH the hero and the seg-row + tab body —
              three tabs with "0" badges over nothing is a dashboard for nothing.
              Gated on indexLoaded so it never flashes while the index is still
              answering; the header above (title + back) is untouched. */}
          {/* WHY nothing until the list answers (Destin, 2026-12-10, screen recording: "there is still a flicker when
              switching to the project page"): before the list arrived, the body drew the no-project layout ("Select a
              project to view its artifacts." over a Files row) for a frame, then swapped to the card. The pane is now
              simply empty for that beat; a failed read still shows its error below. */}
          {!indexLoaded && !indexFailed ? null : indexLoaded && projects.length === 0 ? (
            <ProjectsEmptyCard onAdd={handleAddProject} />
          ) : (
          <>
          {/* Chrome: hero + seg-row, centered to a comfortable reading width to
              match the prototype (the tab body below shares the same max-width). */}
          {/* px-2 on narrow: stacked gutters (this px-4 plus the hero's own p-5)
              ate 18% of a 390px viewport before any content rendered. */}
          <div className="w-full max-w-[1100px] mx-auto px-2 sm:px-4 pt-4 shrink-0 flex flex-col gap-3 sm:gap-4">
            {/* `description`: the SYNCED description wins when this project
                syncs; a plain local folder falls back to the saved-folders one
                carried on the index entry. Same precedence as displayName over
                the folder name. */}
            {activeProject ? (
              <ProjectHero
                project={activeProject}
                displayName={(heroSpace as any)?.displayName ?? null}
                // WHY no `as any` here (unlike displayName above): SyncStatusData's
                // spaces now declare `description` (2026-08-05), so this read
                // type-checks directly — displayName's cast is untouched/out of
                // scope for this fix.
                description={heroSpace?.description ?? activeProject.description ?? null}
                stats={heroStats}
                repo={heroRepo}
                onOpenSwitcher={() => setSwitcherOpen(true)}
                onNewConversation={props.onNewConversation}
                sync={heroSync}
                onTurnOnSync={() => setTurnOnSyncFor({ path: activeProject.path, name: activeProject.name })}
                // .catch: the phone's bridge refuses sync-now (no engine there), and a
                // refused promise nobody catches is an unhandled rejection in the console.
                // The sync dot already shows the outcome; nothing to say here.
                onSyncNow={(spaceId) => { void (window.claude as any).syncSpaces.syncNow(spaceId).catch(() => {}); }}
                onRenamed={async () => {
                  // try/catch + slash/case-normalized match — same conventions
                  // as handleAdded (exact === path compare is a latent Windows
                  // drive-case/slash footgun).
                  try {
                    const res = await (window.claude as any).artifacts.listProjectsIndex({ withCounts: true });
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
                // WHY every project now (backlog row 10: "there's no way to delete some
                // projects currently"): a synced project can be removed from this
                // computer's list too — folders-service keeps it off the list; its
                // folder and sync are untouched.
                canRemove
                onRemove={() => setDeletingProject(activeProject)}
              />
            ) : (
              indexFailed ? (
                <ErrorState variant="inline" message="Couldn't load your projects." onRetry={() => setIndexTry((n) => n + 1)} />
              ) : (
                <div className="text-sm text-fg-muted">Select a project to view its artifacts.</div>
              )
            )}

            {/* Seg-row: unified segmented control (left) + the active tab's
                search/filter controls (right), on one row — matches the design. */}
            {/* Sticky on narrow so the tab switcher survives scrolling down
                through a long file list — without it, page-scroll would carry
                the tabs off-screen and you'd have to scroll back up to switch. */}
            <div className="flex items-center justify-between gap-3 flex-wrap max-sm:sticky max-sm:top-0 max-sm:z-10 max-sm:bg-canvas max-sm:py-2">
              {/* Unified segmented control: one rounded-full pill holding all three
                  segments (icon + label + count). Accent used ONCE — the active seg. */}
              {/* All three segments at full width, no scrolling: below 640px the
                  INACTIVE segments drop to icon-only and the active one keeps
                  its label + count. Fully labelled they overflow a phone
                  ("Conversations" alone is ~168px), which used to put the last
                  segment out of reach entirely. Two ~35px icons plus one
                  labelled segment fits inside ~374px with room to spare.
                  No overflow-x-auto backstop (removed 2026-10-15, the one-fade pass):
                  .layer-surface's unlayered `overflow: hidden` always beat it, so it
                  never scrolled — it only marked the row as a scroll area. */}
              <div
                // WHY rounded-control-group / rounded-control (decisions "Control shape follows the
                // theme"): the switcher takes the theme's control corner, not a fixed pill.
                className="flex items-center gap-1 p-1 layer-surface !rounded-control-group max-sm:w-full max-w-full"
                style={{ boxShadow: 'none' }}
              >
                {SEGMENTS.map((s) => {
                  const active = tab === s.id;
                  return (
                    <Tooltip key={s.id} text={s.label}>
                      <button
                        type="button"
                        // Active segment absorbs the leftover width on narrow so
                        // the pill spans the screen exactly; inactive ones stay
                        // at their icon width. title= carries the label for the
                        // icon-only state (aria-label does the same for AT).
                        className={`shrink-0 ${active ? 'max-sm:flex-1 max-sm:min-w-0' : ''} px-2.5 sm:px-3.5 py-1.5 rounded-control text-sm-tight font-medium inline-flex items-center justify-center gap-1.5 sm:gap-2 transition-colors ${
                          active
                            ? 'bg-accent text-on-accent'
                            : 'text-fg-2 hover:text-fg hover:bg-inset'
                        }`}
                        onClick={() => setTab(s.id)}
                        aria-label={s.label}
                        // The first-run tour's Files stop rings the Files tab.
                        data-guide-anchor={s.id === 'files' ? 'files-tab' : undefined}
                        aria-current={active ? 'page' : undefined}
                      >
                        <span className="shrink-0 inline-flex">{s.icon}</span>
                        {/* Label + count collapse to nothing on an inactive
                            segment below 640px — that's what buys the room for
                            all three to fit without scrolling. */}
                        <span className={`truncate ${active ? '' : 'max-sm:hidden'}`}>{s.label}</span>
                        <span className={`text-2xs shrink-0 ${active ? 'opacity-80' : 'text-fg-muted max-sm:hidden'}`}>
                          {s.count}
                        </span>
                      </button>
                    </Tooltip>
                  );
                })}
              </div>

              {/* Right controls for the Files tab. ONE rounded-full search
                  pill (same shape language as the segmented control) with the
                  sliders icon inside its right edge — ALL filter/sort options
                  (type, sort) live behind it in FileFilterPopover.
                  Only "+ Add file" (an action, not a filter) stays visible.
                  Conversations/Context have no toolbar in v1. */}
              {/* Narrow: search + Add file take their own full-width row under
                  the segments (the parent's flex-wrap does the rest). A hard
                  260px pill plus "+ Add file" was ~363px in a 358px content
                  box, so this row alone overflowed the viewport. */}
              {tab === 'files' && activeProject && (
                <div className="w-full sm:w-auto flex items-center gap-2">
                  <SearchFilterPill
                    ref={filterWrapRef}
                    className="flex-1 sm:flex-none sm:w-[260px]"
                    value={artifactSearch}
                    onChange={setArtifactSearch}
                    placeholder="Search files…"
                    inputAriaLabel="Search files"
                    /* Filters active BEYOND the default view (type only). Sort is a
                       preference, so it isn't counted — the badge only signals
                       "filters narrowed this" while the popover is shut. Show
                       deleted dropped out of this count with the tab merge; it is
                       now a session-drawer-only control. */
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
                        /* Show deleted is SESSION-DRAWER-ONLY now. The drawer (this
                           popover's other consumer) passes true; project view opts
                           out, because a deleted record is a tombstone with no
                           content and there is no Artifacts tab left for it to
                           belong to. */
                        showDeletedAvailable={false}
                        showHidden={showHidden}
                        onShowHidden={setShowHidden}
                        anchorRef={filterWrapRef}
                        onClose={() => setFilterOpen(false)}
                      />
                    )}
                  </SearchFilterPill>
                  {/* Was a pill (rounded-full). Spec decision 65 keeps pills only
                      for floating overlay affordances — this sits in a toolbar row,
                      so it takes the app's standard button radius. */}
                  {/* No tab check here: the whole block is already gated on
                      tab === 'files' above. Not offered over remote access:
                      uploads are a later, separately approved batch, and a
                      button that does nothing on a phone read as broken
                      (tester U4, 2026-09-10). */}
                  {/* R4-1: `projectWrites` capability, was !isRemoteMode(). */}
                  {getCapabilities().projectWrites && (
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
          </div>

          {/* Tab routing — shares the centered max-width with the chrome above. */}
          {/* max-sm:flex-none + overflow-visible: in the narrow page-scroll
              model this must take its NATURAL height and let the page scroll,
              not clamp itself to the viewport and scroll internally. */}
          <div className="flex-1 overflow-hidden min-h-0 w-full max-w-[1100px] mx-auto max-sm:flex-none max-sm:overflow-visible">
            {/* Each tab is marked once its content has loaded. */}
            {activeProject && tab === 'files' && <ScreenMark name="projects/files" />}
            {activeProject && tab === 'conversations' && conversations && <ScreenMark name="projects/conversations" />}
            {activeProject && tab === 'context' && context && <ScreenMark name="projects/context" />}
            {/* Files stays MOUNTED and hides when another tab is active. It is
                the only tab that holds a main-process project watcher, and
                dropping it on the way out means rebuilding it (a full tree walk
                that freezes the app) on the way back — clicking Files /
                Conversations eight times cost 7.5 s of stall before this.
                Conversations and Context hold no such resource, so they stay
                conditional. Side benefit: the folder you were browsing and the
                file you had open are still there when you come back. */}
            {activeProject && (
              <FilesTab hidden={tab !== 'files'} project={activeProject} search={artifactSearch} types={types} sortBy={fileSort} showHidden={showHidden} view={fileView} onViewChange={setFileView} refreshKey={refreshKey} onMutated={onFilesMutated} onClearSearch={onFilesClearSearch} onCurrentDirChange={setCurrentRelDir} pvActiveId={pvActiveId} artifactDispatch={dispatch} />
            )}
            {/* Keyed by project so a switch starts a fresh 50-card window at the
                top, instead of keeping the last project's scroll depth. */}
            {activeProject && tab === 'conversations' && (
              <ConversationsTab key={activeProject.id} conversations={conversations} onOpenPreview={setPreviewSession} loadError={convError} onRetry={retryProjectLists} />
            )}
            {previewSession && activeProject && (
              <ConversationPreview
                session={previewSession}
                onClose={() => setPreviewSession(null)}
                defaultModel={props.defaultModel}
                defaultSkipPermissions={props.defaultSkipPermissions}
                onResume={async (...args) => {
                  // WHY: App closes Project View and launches/resumes the
                  // session; the preview is dropped only once that launched,
                  // so a refused resume leaves it open to retry.
                  const launched = await props.onResumeConversation(...args);
                  if (launched !== false) setPreviewSession(null);
                  return launched;
                }}
              />
            )}
            {activeProject && tab === 'context' && (
              <ContextTab
                groups={context}
                loadError={ctxError}
                onRetry={retryProjectLists}
                onEditFile={setEditingContext}
                onOpenInfo={setInfoScope}
              />
            )}
            {/* How-context-works teaching popup. Map the clicked scope to an
                initial tab: memory → Memory page, project/global → Overview
                (the broad→specific stack covers both). */}
            {infoScope && (
              <HowContextWorksPopup
                initialTab={infoScope === 'memory' ? 'memory' : 'overview'}
                onClose={() => setInfoScope(null)}
              />
            )}
            {/* Context editor overlay — view/edit an agent-context file with a
                blast-radius warning (amber + save-confirm for global files,
                neutral + direct save for project files). */}
            {editingContext && activeProject && (
              <ContextEditorOverlay
                project={activeProject}
                file={editingContext}
                onClose={() => setEditingContext(null)}
              />
            )}
          </div>
          </>
          )}
        </div>
        </main>
      </div>

      {/* Project switcher (command palette) — Task 2.3. */}
      {switcherOpen && (
        <ProjectSwitcher
          projects={projects}
          activeId={activeProject?.id ?? null}
          onSelect={(p) => { setActiveProject(p); setSwitcherOpen(false); }}
          onClose={() => setSwitcherOpen(false)}
          onAddProject={handleAddProject}
          onDeleteProject={(p) => setDeletingProject(p)}
          syncStatus={syncStatus}
        />
      )}

      {/* Remove confirm — the shared Dialog (backlog row 10). It says what removing does for
          this kind of project; it never deletes the folder or the user's files. */}
      {deletingProject && (() => {
        const space = findSpaceFor(deletingProject.path, syncStatus);
        const kind = deletingProject.missing ? 'missing' : space ? 'synced' : 'folder';
        const shown = (space as { displayName?: string } | null)?.displayName || deletingProject.name;
        return (
          <RemoveProjectDialog
            name={shown}
            kind={kind}
            // The GitHub page of this project's backup, from this device's sync remote.
            githubUrl={space?.remote && /^https:\/\/github\.com\//.test(space.remote) ? space.remote.replace(/\.git$/, '') : null}
            error={removeError}
            onConfirm={(alsoDelete) => void confirmDelete(alsoDelete)}
            onCancel={() => { setDeletingProject(null); setRemoveError(null); }}
          />
        );
      })()}

      {/* Unified add-project flow (spec §3). Routes create-new / keep-in-place /
          move+sync itself; handleAdded refreshes + selects on any success. */}
      {addOpen && (
        <AddProjectModal onClose={() => setAddOpen(false)} onAdded={(p) => void handleAdded(p)} />
      )}
      {/* Turn-on-sync for the ACTIVE project (hero button) — the consent+move
          modal, seeded with the project's current path + name. */}
      {turnOnSyncFor && (
        <ImportProjectModal
          sourcePath={turnOnSyncFor.path}
          defaultName={turnOnSyncFor.name}
          onClose={() => setTurnOnSyncFor(null)}
          onDone={(p) => void handleAdded(p)}
        />
      )}

      {/* Task 6: "+ Add file" Move/Copy confirm — destLabel names the folder
          being browsed (or the project name at the root) so the target is
          never a guess; collisions were computed against the current Project
          Files listing before this opened (see computeImportCollisions). */}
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
      {/* Import outcomes — real code + path, never a guessed cause (see
          describeImportFailure). A non-transient modal, not a Toast: these
          lines name a protected path that was NOT imported, report a partial
          move (copy succeeded, original couldn't be removed), or say a file was
          already where it was headed — the user needs to read and may need to
          act on this, and Toast has no manual dismiss (only its own timer).
          The title comes from importResultTitle because a partial move and an
          "already there" no-op are not failures. Same Scrim + OverlayPanel +
          Button pattern as the project-deletion modal above. */}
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
            {/* One line per file the user needs to know about. */}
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

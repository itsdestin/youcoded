// FilesTab — one project's file browser. Plain browsing reads ONE folder from disk, a page at a
// time (artifacts:list-folder, any depth or size); search and the type filter use the capped
// whole-project list (LIST_ALL_FILES). Badge counts stay folder totals. Files outside the project
// folder belong to the Session Drawer. A deleted file is badged with the plain word "deleted".
import { fileKind } from '../../../../shared/artifacts/categorization';
import { FileKindIcon } from '../icons';
import { bigLine, BigThumb, BigEnd, BigCorner } from '../../mesh/BigFile';
import { useProjectFiles, useProjectFile } from '../../mesh/project-files';
import { withAwayFiles, withAwayFolders } from '../../mesh/away-records';
import { announceFailed } from '../../../utils/announce';
import { copyText } from '../../context-menu/clipboard';
import { makeDraftToken, type ComposeRef } from '../../context-menu/compose-ref';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
// No useArtifact import: see the memo comment on FilesTab below.
import type { ArtifactAction } from '../../../state/artifact-actions';
import { useChunkedReveal } from '../../../hooks/use-chunked-reveal';
import { useProjectWatch } from '../../../hooks/useProjectWatch';
import { dedupeContentHits, groupContentHits, capGroups, MAX_CONTENT_ROWS, type RankableHit } from '../../../utils/content-search-ranking';
import type { CentralIndexProject, ArtifactRecord } from '../../../../shared/artifacts/types';
import { FOLDER_PAGE_SIZE, type FolderPage, type FolderSummary } from '../../../../shared/artifacts/folder-page';
import { isHiddenPath } from '../hidden-files';
import { ActiveArtifactView } from '../../artifact-views/ActiveArtifactView';
import type { ActiveArtifactHandle, CommentsHeaderState } from '../../artifact-views/ActiveArtifactView';
import { useArtifactContent } from '../../artifact-views/useArtifactContent';
import { UnsavedChangesDialog, useUnsavedGuard } from '../../artifact-views/UnsavedChangesDialog';
import { ArtifactThumbnail } from '../../ArtifactThumbnail';
import { fileTypeGroup, fileTypeLabel } from '../../../../shared/artifacts/categorization';
import type { FileTypeGroup } from '../../../../shared/artifacts/categorization';
import { ProjectDetailOverlay } from '../ProjectDetailOverlay';
import {
  TOOL_BTN_ACCENT, TOOL_BTN_NEUTRAL, PencilIcon, CheckIcon, FolderIcon, LinkIcon, ExternalLinkIcon, DownloadIcon, SaveIcon, ShareFileIcon,
} from '../detail-tool-icons';

// Compact relative time for the meta strip.
import { formatRelativeTime as relTime } from '../../../utils/format-time';
import { getCapabilities, isRemoteMode } from '../../../platform';
import { canDownload, canShare, downloadFile, shareFile } from '../../artifact-views/download-file';
import { useNarrowViewport } from '../../../hooks/use-narrow-viewport';
import { usePhoneLayout } from '../../../hooks/use-phone-layout';
import { PhoneFilePage } from '../PhoneFilePage';
import { officeFileFor } from '../../office/office-files';
import { discardOffice } from '../../office/office-store';
import { Button } from '../../ui';

// Internal files are relative to the project.
function artifactAbsPath(projectPath: string, a: ArtifactRecord): string {
  if (a.kind !== 'internal') return a.absolutePath ?? a.path;
  const sep = projectPath.includes('\\') ? '\\' : '/';
  return `${projectPath.replace(/[\\/]+$/, '')}${sep}${a.path.replace(/^[\\/]+/, '')}`;
}

// The reserved sessionId for Project View's own selection in activeArtifactBySession. Exported for
// ProjectView, which reads it and passes it down.
export const PV_SESSION = 'project-view';

// File sort order (folders always by name).
export type FileSortKey = 'name' | 'recent';

// Thumbnail grid or compact list; ProjectView owns the choice.
export type FileViewMode = 'grid' | 'list';
const fileNameOf = (a: ArtifactRecord) => a.path.split('/').pop() ?? a.path;
function fileComparator(sortBy: FileSortKey) {
  return (a: ArtifactRecord, b: ArtifactRecord): number => {
  // ISO strings compare chronologically
    if (sortBy === 'recent') return (b.lastModified || '').localeCompare(a.lastModified || '');
    return fileNameOf(a).localeCompare(fileNameOf(b));
  };
}

// One row of the folder view, in listing order (files first).
type FolderEntry = { kind: 'file'; file: ArtifactRecord } | { kind: 'dir'; dir: FolderSummary };

// Direct entries; blank when unreadable (opening it shows why).
function itemsLabel(f: FolderSummary): string {
  if (f.itemCount === undefined) return '';
  return `${f.itemCount.toLocaleString()} item${f.itemCount === 1 ? '' : 's'}`;
}

// Names the real reason the listing gave, never "empty".
function folderErrorMessage(error: string, detail: string | undefined, atRoot: boolean, projectPath: string): string {
  switch (error) {
    case 'permission-denied':
      return 'Your computer won’t let YouCoded open this folder (permission denied).';
    case 'not-found':
      return atRoot
        ? `This project’s folder isn’t at ${projectPath}. If it’s on a drive that isn’t connected, connect it and try again.`
        : 'This folder isn’t there any more.';
    case 'not-a-folder':
      return 'This is a file now, not a folder.';
    case 'kept-on-computer':
      return 'This is kept on the computer and isn’t available over remote access.';
    case 'protected-path':
      return 'YouCoded doesn’t open this folder, because it can hold passwords or keys.';
    case 'outside-project':
      return 'This folder leads outside the project, so YouCoded doesn’t show it here.';
    case 'not-allowed':
      // The remote host's root gate (refuseUnknownProject).
      return 'This computer doesn’t share this folder over remote access.';
    case 'request-failed':
      return detail ? `Couldn’t load your files: ${detail}` : 'Couldn’t load your files.';
    default:
      // Anything else: the system's own code, labelled, not guessed at.
      return detail ? `Couldn’t open this folder. The system reported: ${detail}.` : 'Couldn’t open this folder.';
  }
}

// Aliased: detail-tool-icons exports a different FolderIcon.
// Reveal button above.
import { HistoryGlyph } from '../../office/office-icons';
import { FolderIcon as FolderCardIcon, DocIcon, ImageIcon, SheetIcon, CodeGlyphIcon, GridViewIcon, ListViewIcon } from '../icons';
import { ChevronIcon, ChatIcon } from '../../Icons';
import { EmptyState, ErrorState, SectionLabel } from '../../ui';
import { plainMessage } from '../../../utils/ipc-error';
import { openFile as openInComputer } from '../../../utils/open-file';
import { ContentFindBar } from '../../ContentFindBar';
import { getViewer, isCodeEditorViewer } from '../../artifact-views/RendererRegistry';
import { useEscClose } from '../../../hooks/use-esc-close';
import { TabHeading } from '../TabHeading';
import { useScrollFade } from '../../../hooks/useScrollFade';
import { useOfficeHeaderAction } from '../../office/use-office-edit-screen';
import { useScreenOpen, ScreenMark } from '../../../shoot-mode';
import { Tooltip } from '../../ui';

// The rounded box for list-view rows. Module scope: declared in a render body it would remount
// every row. `scrolls` true (plain browsing): the box scrolls its rows, so the scrollbar is inside
// the border. false (search results, with sections around it): natural height with shrink-0, and
// the column scrolls. Below 640px neither applies: the page scrolls.
// second scrolling region inside it would trap the gesture.
function ListBox({ children, scrolls, scrollRef }: {
  children: React.ReactNode;
  scrolls?: boolean;
  // The list view's scroller, watched by the reveal.
  scrollRef?: React.Ref<HTMLDivElement>;
}) {
  if (!scrolls) return <div className="shrink-0 rounded-lg border border-edge-dim overflow-hidden">{children}</div>;
  // Two elements: a scrollbar ignores its own element's border radius, so an outer box clips it.
  return (
    <div className="min-h-0 flex flex-col rounded-lg border border-edge-dim overflow-hidden">
      <div ref={scrollRef} className="scroll-mask min-h-0 overflow-y-auto max-sm:overflow-visible">{children}</div>
    </div>
  );
}

// One small icon per fileTypeGroup for the folder card's file list.
function MiniTypeIcon({ path, size = 12 }: { path: string; size?: number }) {
  const group = fileTypeGroup(path);
  if (group === 'image') return <ImageIcon size={size} />;
  if (group === 'sheet') return <SheetIcon size={size} />;
  if (fileKind(path) === 'video') return <FileKindIcon kind="video" size={size} />;
  if (group === 'code') return <CodeGlyphIcon size={size} />;
  return <DocIcon size={size} />;
}

// The browser itself: search, type filter, sort, folder navigation and the detail overlay.
function FilesTabImpl({
  project,
  search,
  types,
  sortBy,
  view,
  onViewChange,
  refreshKey,
  onFilesReread,
  onCurrentDirChange,
  onClearSearch,
  hidden,
  showHidden = false,
  pvActiveId,
  artifactDispatch: dispatch,
}: {
  // Files filter menu's "Show hidden files" (hidden-files.ts): off, dot-named files and folders are left out.
  showHidden?: boolean;
  project: CentralIndexProject;
  search: string;  // lives on ProjectView's seg-row
  // Multi-select; empty = all types.
  types: ReadonlySet<FileTypeGroup>;
  sortBy: FileSortKey;               // filter popover: sort
  // Grid or list, owned by ProjectView.
  view: FileViewMode;
  // The view switch is drawn here, so the setter comes too.
  onViewChange: (v: FileViewMode) => void;
  refreshKey: number;  // bumped after "+ Add file" to reload
  onFilesReread?: () => void;  // the files changed on disk: whoever counts them counts again
  // Reports the browsed folder to ProjectView, the "+ Add file" destination.
  onCurrentDirChange?: (relDir: string) => void;
  // Clears the shared search box from the no-results state.
  onClearSearch?: () => void;
  // Another tab is showing. The tab stays mounted: unmounting drops the project watcher and list,
  // and rebuilding the watcher froze the app ~300 ms per switch.
  hidden?: boolean;
    // The file open in Project View and the dispatch, passed down (see the memo below).
  // redraw the whole grid — hidden or not — each time (see the memo below).
  pvActiveId: string | null;
  artifactDispatch: React.Dispatch<ArtifactAction>;
}) {
  // Root breadcrumb and empty-state wording.
  const rootLabel = 'Project files';
  const noun = 'files';
    // A search or type filter flattens the tree to matching FILES, each showing its folder.
  // (no search, no type filter) keeps the navigable folder tree.
  const searching = !!search.trim();
  const flat = searching || types.size > 0;

    // ── Whole-project list (search and type filter only) ─────────────────────
    // Fetched only once needed, so plain browsing never waits on a recursive walk. `force` gets the
    // first batch even at a home folder or drive root.
  // says so, until the background index (roadmap, Stage 2) replaces it.
  const [artifacts, setArtifacts] = useState<ArtifactRecord[]>([]);
  // Holds the flat empty states until the list arrives.
  const [allLoading, setAllLoading] = useState(false);
    // The search list's request failed outright: shown with Retry, never a spinner that stays.
  // outlives its request.
  const [allError, setAllError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  // The walk hit a cap: noted under results.
  const [truncated, setTruncated] = useState(false);
  // '' = project root.
  const [currentDir, setCurrentDir] = useState('');
  // Photo-only: `shoot` opens a fixture folder (Locked needs ?filesLocked=1).
  useScreenOpen('projects/files/folder', (dir) => { if (dir) setCurrentDir(dir); }, ['docs', 'Locked', 'media']);
  // Report the folder to ProjectView. Keyed on currentDir only; the callback is a stable setter.
  useEffect(() => {
    onCurrentDirChange?.(currentDir);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentDir]);

    // Back to root on a PROJECT SWITCH only, never on refreshKey: that would leave the folder you
    // imported into. Clearing the open file also belongs here (it belongs to the old project).
  // content, which an import never causes.
  useEffect(() => {
    setCurrentDir('');
    dispatch({ type: 'ACTIVE_ARTIFACT_CLEARED', sessionId: PV_SESSION });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  const allGen = useRef(0);
  const loadAll = () => {
    const gen = ++allGen.current;
    setAllLoading(true);
    setAllError(null);
    Promise.resolve(window.claude.artifacts.listAllFiles(project.id, { force: true }))
      .then((res: any) => {
        if (gen !== allGen.current) return;
        setAllLoading(false);
        if (res && res.ok) { setArtifacts(res.files ?? res.artifacts ?? []); setTruncated(!!res.truncated); }
        // A refusal is a failure too, never an empty project.
        else { setArtifacts([]); setTruncated(false); setAllError(typeof res?.error === 'string' ? res.error : ''); }
      })
      .catch((err: any) => {
        if (gen !== allGen.current) return;
        setAllLoading(false);
        setArtifacts([]);
        setTruncated(false);
        // The real message if any, never a guess.
        setAllError(err?.message ? String(err.message) : '');
      });
  };
  // Which project/refresh the list is for, so toggling search does not refetch.
  const allFor = useRef<string | null>(null);
  useEffect(() => {
    if (!flat) return;
    const key = `${project.id}\0${refreshKey}\0${retryToken}`;
    if (allFor.current === key) return;
    allFor.current = key;
    loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flat, project.id, refreshKey, retryToken]);
  // Drop the old list at once, so a new search never matches the previous project.
  useEffect(() => { setArtifacts([]); setTruncated(false); setAllError(null); allFor.current = null; }, [project.id]);

  // ── Folder view: ONE folder from disk, a page at a time ──────────────────
  // main/artifacts/folder-listing.ts. More pages arrive as the reader scrolls.
  const [folderFiles, setFolderFiles] = useState<ArtifactRecord[]>([]);
  const [folderDirs, setFolderDirs] = useState<FolderSummary[]>([]);
  const [folderHasMore, setFolderHasMore] = useState(false);
  const [folderLoading, setFolderLoading] = useState(true);
  // Why the folder could not be listed: the listing's answer, or 'request-failed'. Separate from
  // allError so search and folder failures never clear each other.
  const [folderError, setFolderError] = useState<{ error: string; detail?: string } | null>(null);
  // A LATER page failed: shown pages stay and the end says why, so a half list never looks whole.
  const [moreError, setMoreError] = useState<{ error: string; detail?: string } | null>(null);
  const folderGen = useRef(0);
  const folderPaging = useRef(false);
  // Page 0's snapshot id, so later pages read the SAME listing.
  const folderSnapshot = useRef<string | undefined>(undefined);
  const loadedCount = folderFiles.length + folderDirs.length;
  const loadedCountRef = useRef(0);
  loadedCountRef.current = loadedCount;

  const listFolderPage = (dir: string, offset: number, limit: number, snapshot?: string): Promise<FolderPage | { ok: false; error: 'unsupported' }> =>
    Promise.resolve(window.claude.artifacts.listFolder?.(project.id, dir, { sort: sortBy, offset, limit, snapshot })
      ?? { ok: false, error: 'unsupported' });
  const reasonOf = (res: any) => ({ error: String(res?.error ?? ''), detail: res?.detail });
  const rejectionOf = (err: any) => ({ error: 'request-failed', detail: err?.message ? String(err.message) : undefined });

  // Load from the top. `keep` re-reads at least that many entries so a refresh does not cut the
  // list under the reader, asking up to 1,000 at a time.
  const loadFolder = (keep = 0) => {
    const gen = ++folderGen.current;
    folderPaging.current = false;
    setMoreError(null);
    if (keep === 0) {
          // Clear at once, so old files never sit under the new breadcrumb.
      // under the new folder's breadcrumb while the new listing arrives.
      setFolderLoading(true);
      setFolderFiles([]); setFolderDirs([]); setFolderHasMore(false); setFolderError(null);
    }
    const dir = currentDir;
    (async () => {
      const files: ArtifactRecord[] = [];
      const dirs: FolderSummary[] = [];
      let more = true;
      let snapshot: string | undefined;
      while (more && (files.length + dirs.length === 0 || files.length + dirs.length < keep)) {
        const got = files.length + dirs.length;
        const limit = Math.min(1000, Math.max(FOLDER_PAGE_SIZE, keep - got));
        const res: any = await listFolderPage(dir, got, limit, snapshot);
        if (gen !== folderGen.current) return;
        if (!res?.ok) {
          setFolderLoading(false);
          setFolderFiles([]); setFolderDirs([]); setFolderHasMore(false);
                // An older phone app lacks this channel: show an empty folder.
          // showing the same empty folder it showed before this channel existed.
          setFolderError(res?.error === 'not-implemented-on-mobile' || res?.error === 'unsupported'
            ? null : reasonOf(res));
          return;
        }
        snapshot = res.snapshot;
        files.push(...res.files);
        dirs.push(...res.folders);
        more = !!res.hasMore;
      }
      folderSnapshot.current = snapshot;
      setFolderLoading(false);
      setFolderError(null);
      setFolderFiles(files); setFolderDirs(dirs); setFolderHasMore(more);
    })().catch((err: any) => {
      if (gen !== folderGen.current) return;
      setFolderLoading(false);
      setFolderFiles([]); setFolderDirs([]); setFolderHasMore(false);
      setFolderError(rejectionOf(err));
    });
  };
  // Next page; a reload in between wins.
  const loadMoreFolder = () => {
    if (folderPaging.current || !folderHasMore) return;
    folderPaging.current = true;
    setMoreError(null);
    const gen = folderGen.current;
    listFolderPage(currentDir, loadedCountRef.current, FOLDER_PAGE_SIZE, folderSnapshot.current).then((res: any) => {
      if (gen !== folderGen.current) return;
      folderPaging.current = false;
      if (!res?.ok) { setMoreError(reasonOf(res)); return; }
      // The snapshot expired: re-read from the top rather than splice two listings.
      if (res.restarted) { loadFolder(loadedCountRef.current + FOLDER_PAGE_SIZE); return; }
      folderSnapshot.current = res.snapshot ?? folderSnapshot.current;
      setFolderFiles((prev) => [...prev, ...res.files]);
      setFolderDirs((prev) => [...prev, ...res.folders]);
      setFolderHasMore(!!res.hasMore);
    }).catch((err: any) => {
      if (gen !== folderGen.current) return;
      folderPaging.current = false;
      setMoreError(rejectionOf(err));
    });
  };
  // A new folder starts fresh; re-reading the same one replaces in place at the same depth.
  const shownFolder = useRef<string | null>(null);
  useEffect(() => {
    const key = `${project.id}\0${currentDir}`;
    const same = shownFolder.current === key;
    shownFolder.current = key;
    loadFolder(same ? Math.max(loadedCountRef.current, 1) : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // WHY missing too: a restored folder is read again, or "this folder isn't at" stays over files that are back
  }, [project.id, project.missing, currentDir, sortBy, refreshKey, retryToken]);

  // Search matches the FILE name only, not folder names. Empty `types` = all.
  const matchesFilters = (a: ArtifactRecord) => {
    if (!showHidden && isHiddenPath(a.path)) return false;
    const filename = a.path.split('/').pop() ?? a.path;
    if (search && !filename.toLowerCase().includes(search.toLowerCase())) return false;
    if (types.size > 0 && !types.has(fileTypeGroup(a.path))) return false;
    return true;
  };
  // Large files that are not on this device are on no disk listing: they are added from the Mesh's list.
  const meshFiles = useProjectFiles(project.path);
  const away = (a: ArtifactRecord) => { const f = meshFiles.get(a.path); return f && !f.hasOld ? f : undefined; };
  const filtered = useMemo(
    () => withAwayFiles(artifacts, meshFiles, null).filter(matchesFilters),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [artifacts, meshFiles, search, types, showHidden],
  );
  // Re-read what is on screen.
  const refreshArtifacts = () => {
    loadFolder(Math.max(loadedCountRef.current, 1));
    if (allFor.current !== null) loadAll();
    onFilesReread?.();
  };
  const refreshRef = useRef(refreshArtifacts);
  refreshRef.current = refreshArtifacts;

  // Live changes on disk, debounced (a checkout emits hundreds). Over remote, the list reloads
  // once the watch is back. The watcher stops 6 levels down (2 for a home folder).
  useProjectWatch(project.path, () => refreshRef.current());
  // While hidden, only remember that something changed and refresh once on return.
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const missedChangeRef = useRef(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = window.claude.artifacts?.onChanged?.((evt: any) => {
      if (evt.projectRoot !== project.path || evt.by !== 'external') return;
      if (evt.kind === 'edit') {
        // Only the edited card's time moves, so its preview reads the file again and the folder view keeps its order under the reader.
        const at = new Date().toISOString();
        const touch = (list: ArtifactRecord[]) => (list.some((a) => a.id === evt.artifactId || a.path === evt.artifactId)
          ? list.map((a) => (a.id === evt.artifactId || a.path === evt.artifactId ? { ...a, lastModified: at } : a)) : list);
        setFolderFiles(touch);
        setArtifacts(touch);
        return;
      }
      if (evt.kind !== 'add' && evt.kind !== 'remove') return;
      if (hiddenRef.current) { missedChangeRef.current = true; return; }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; refreshRef.current(); }, 500);
    });
    return () => {
      if (timer) clearTimeout(timer);
      if (typeof unsub === 'function') unsub();
    };
  }, [project.path]);
  useEffect(() => {
    if (hidden || !missedChangeRef.current) return;
    missedChangeRef.current = false;
    refreshRef.current();
  }, [hidden]);

  // ── Project-wide CONTENT search: name matches rank above these. Desktop only; elsewhere it
  // settles to no hits.
  const [contentHits, setContentHits] = useState<RankableHit[]>([]);
  const [contentTruncated, setContentTruncated] = useState(false);
  // A line too long to search was passed over; searching again would pass over it again.
  const [contentSkipped, setContentSkipped] = useState(false);
  // Queued or in flight: holds the no-results state.
  const [contentSearching, setContentSearching] = useState(false);
  // Why the search inside files failed outright; '' when no reason was given.
  const [contentError, setContentError] = useState<string | null>(null);
  const [contentAttempt, setContentAttempt] = useState(0);
  // Groups start collapsed, and a new query collapses them again.
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  useEffect(() => { setExpandedGroups(new Set()); }, [search]);
  const toggleGroup = (path: string) => setExpandedGroups((prev) => {
    const next = new Set(prev);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    return next;
  });
  // Line to reveal once the overlay opens.
  const [pendingReveal, setPendingReveal] = useState<{ id: string; line: number; query: string } | null>(null);
  // A hit on a file outside the capped list still opens via this stand-in record.
  const [syntheticHit, setSyntheticHit] = useState<ArtifactRecord | null>(null);
  useEffect(() => {
    const q = search.trim();
    // A capability, not a platform-name guess.
    if (!q || q.length < 2 || !getCapabilities().contentSearch) {
      setContentHits([]);
      setContentTruncated(false);
      setContentSkipped(false);
      setContentSearching(false);
      setContentError(null);
      return;
    }
    let cancelled = false;
    // In-flight BEFORE the debounce, so no-results never flashes.
    setContentSearching(true);
    setContentError(null);
    const t = setTimeout(() => {
      Promise.resolve(window.claude.artifacts.searchContent?.(project.path, q))
        .then((res: any) => {
          if (cancelled) return;
          setContentHits(res?.ok ? (res.hits ?? []) : []);
          setContentTruncated(!!res?.truncated);
          setContentSkipped(!!res?.skippedLongLines);
          setContentSearching(false);
          if (res?.ok === false) setContentError(String(res.error ?? ''));
        })
        .catch((e) => {
          if (cancelled) return;
          setContentHits([]); setContentTruncated(false); setContentSkipped(false); setContentSearching(false);
          setContentError(plainMessage(e, ''));
        });
    }, 300);
    return () => { cancelled = true; clearTimeout(t); };
  }, [search, project.path, contentAttempt]);

  const openContentHit = (hit: RankableHit) => {
    const rec = artifacts.find((a) => a.path.replace(/\\/g, '/') === hit.path);
    const id = rec?.id ?? hit.path;
    if (!rec) {
      setSyntheticHit({ id, path: hit.path, kind: 'internal', discovered: true } as any);
    }
    setPendingReveal({ id, line: hit.line, query: search.trim() });
    dispatch({ type: 'ACTIVE_ARTIFACT_SET', sessionId: PV_SESSION, artifactId: id });
  };

    // The file last opened: a refresh or search must not drop the record the overlay is showing.
  // the open-file overlay is showing (the overlay closes when it has none).
  const [openedRecord, setOpenedRecord] = useState<ArtifactRecord | null>(null);
  const openFile = (a: ArtifactRecord) => {
    setOpenedRecord(a);
    dispatch({ type: 'ACTIVE_ARTIFACT_SET', sessionId: PV_SESSION, artifactId: a.id });
  };
  // Photo-only: `shoot` opens one file by name.
  useScreenOpen('projects/files/open-file', (name) => { if (name) openFile(folderFiles.find((a) => a.path === name) ?? ({ id: name, path: name, kind: 'internal', absolutePath: null, lastModified: '', status: 'active', versions: [], comments: [], tags: [], discovered: true } as ArtifactRecord)); }, ['README.md', 'survey-scans.pdf']);
  const activeArtifact = pvActiveId
    ? (folderFiles.find((a) => a.id === pvActiveId)
      ?? artifacts.find((a) => a.id === pvActiveId)
      ?? (openedRecord && openedRecord.id === pvActiveId ? openedRecord : undefined)
      ?? (syntheticHit && syntheticHit.id === pvActiveId ? syntheticHit : undefined))
    : undefined;

  // Same sort as the folder view.
  const flatResults = useMemo(
    () => (flat ? [...filtered].sort(fileComparator(sortBy)) : filtered),
    [filtered, flat, sortBy],
  );
  // Flat results draw 50 at a time (all 2,000 at once stalled typing). resetKey is the query's
  // values; no scroll reset on return. Below 640px the reveal watches the viewport.
  const flatScrollRef = useRef<HTMLDivElement>(null);
  // Drives the .scroll-mask edge fade.
  useScrollFade(flatScrollRef);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const noRoot = useRef<HTMLElement | null>(null);
  const narrowViewport = useNarrowViewport();
  const isList = view === 'list';
  const { visible: flatVisible, hasMore: flatHasMore, sentinelRef: flatSentinelRef } = useChunkedReveal(flatResults, {
    resetKey: JSON.stringify([search.trim(), [...types].sort(), sortBy, view, project.id]),
    rootRef: narrowViewport ? noRoot : flatScrollRef,
    // Only while flat: idle, it would reset the folder view's scroll box.
    active: !hidden && flat,
    resetScrollOnActivate: false,
  });

  // The folder view reveals 50 of what has arrived (pages of 200); keyed by FOLDER, never sort, or
  // re-sorting would jump to the top. Hidden files are dropped after paging, since the listing's
  // offsets count every entry.
  const folderEntries = useMemo<FolderEntry[]>(() => [
    // Only once the listing has arrived, or they would flash up alone.
    ...(folderLoading ? folderFiles : withAwayFiles(folderFiles, meshFiles, currentDir)).filter((file) => showHidden || !isHiddenPath(file.path)).map((file) => ({ kind: 'file' as const, file })),
    ...(folderLoading ? folderDirs : withAwayFolders(folderDirs, meshFiles, currentDir)).filter((dir) => showHidden || !isHiddenPath(dir.name)).map((dir) => ({ kind: 'dir' as const, dir })),
  ], [folderFiles, folderDirs, showHidden, meshFiles, currentDir, folderLoading]);
  const { visible: folderVisible, hasMore: folderRevealMore, sentinelRef: folderSentinelRef } = useChunkedReveal(folderEntries, {
    resetKey: JSON.stringify(['folder', project.id, currentDir]),
    // List view scrolls inside its box.
    rootRef: narrowViewport ? noRoot : (isList ? listScrollRef : flatScrollRef),
    active: !hidden && !flat,
    resetScrollOnActivate: false,
  });
  // Shown once all arrived entries are drawn and more are on disk.
  const [pageSentinel, setPageSentinel] = useState<HTMLElement | null>(null);
  const pageSentinelRef = useCallback((el: HTMLElement | null) => setPageSentinel(el), []);
  const needNextPage = !flat && !hidden && !folderRevealMore && folderHasMore && moreError === null;
  const loadMoreRef = useRef(loadMoreFolder);
  loadMoreRef.current = loadMoreFolder;
  useEffect(() => {
    if (!needNextPage) return;
    // No observer: fetch rather than strand the folder.
    if (typeof IntersectionObserver === 'undefined') { loadMoreRef.current(); return; }
    if (!pageSentinel) return;
    const root = narrowViewport ? null : (isList ? listScrollRef.current : flatScrollRef.current);
    const io = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) loadMoreRef.current(); },
      { root, rootMargin: '400px 0px' },
    );
    io.observe(pageSentinel);
    return () => io.disconnect();
  }, [needNextPage, pageSentinel, narrowViewport, isList, loadedCount]);
  // Content hits not already shown as name matches.
  // Matches inside files obey the same filters as the files themselves (not the name match).
  const contentRows = useMemo(
    () => dedupeContentHits(
      contentHits.filter((h) => (showHidden || !isHiddenPath(h.path)) && (types.size === 0 || types.has(fileTypeGroup(h.path)))),
      new Set(flatResults.map((a) => a.path.replace(/\\/g, '/'))),
    ),
    [contentHits, flatResults, types, showHidden],
  );
  // Failed, or stopped at a limit with nothing found: neither may read as "no matches".
  const contentUnfinished = searching && !contentSearching
    && (contentError !== null || (contentTruncated && contentRows.length === 0));
  // Nothing matched anywhere and nothing is in flight: one empty state with a way out.
  const noSearchResults = searching && flatResults.length === 0 && contentRows.length === 0
    && !contentSearching && !allLoading && !contentUnfinished && allError === null;
  const segments = currentDir ? currentDir.split('/') : [];

  // One file card.
  const renderFileCard = (a: ArtifactRecord) => {
    const filename = a.path.split('/').pop() ?? a.path;
    const isActive = pvActiveId === a.id;
    const isDeleted = a.status === 'deleted';
    return (
      // Fixed h-44: without it the thumbnail shrinks to nothing in a short grid row.
      <Tooltip key={a.id} text={isDeleted ? `${a.path}\nDeleted (file is no longer on disk)` : a.path}>
        <button
          type="button"
                    // hover-lift only on hover-capable screens, so a tap does not stick at 1.02.
          // shape has no single box to shadow (a known deviation in the design guide).
          className={`layer-surface card-raised !rounded-lg relative flex flex-col h-44 overflow-hidden text-left hover-lift ${
            isActive ? 'border-accent' : ''
          } ${isDeleted ? 'opacity-60' : ''}`}
          onClick={() => openFile(a)}
        >
          {away(a) ? <BigThumb file={away(a)!} /> : <ArtifactThumbnail
            artifact={a}
            projectPath={project.path}
            className={`flex-1 min-h-0 w-full border-b border-edge-dim ${isDeleted ? 'grayscale' : ''}`}
          />}
          {meshFiles.get(a.path)?.hasOld && <div className="relative w-full h-0"><BigCorner file={meshFiles.get(a.path)!} /></div>}
          {isDeleted && (
            <span
              className="absolute top-2 right-2 px-1.5 py-0.5 text-3xs font-semibold bg-canvas/80 border border-edge rounded text-fg-2"
              aria-label="Deleted"
            >
              deleted
            </span>
          )}
          <span className={`px-2.5 pt-2 pb-0.5 text-xs font-mono truncate w-full text-fg-2 shrink-0 ${isDeleted ? 'line-through' : ''}`}>
            {filename}
          </span>
          {/* Flat results show the folder; folder view shows the kind. */}
          <span className="px-2.5 pb-2.5 text-3xs text-fg-muted shrink-0 truncate">
            {away(a) && bigLine(away(a)!) ? bigLine(away(a)!) : flat && a.path.includes('/')
              ? a.path.slice(0, a.path.lastIndexOf('/'))
              : fileTypeLabel(a.path)}
          </span>
        </button>
      </Tooltip>
    );
  };

  // ── List view ──────────────────────────────────────────────────────────────
  // Same data and click target; on a phone only the name column shows.
  // Full-width blocks span every grid column.
  const fullW = isList ? 'w-full shrink-0' : 'col-span-full';
  // border-b/last:border-b-0 draws hairlines inside the box.
  const ROW_CLS = 'w-full flex items-center gap-2.5 px-3 py-2 text-left min-w-0 '
    + 'border-b border-edge-dim last:border-b-0 transition-colors';

  const renderFileRow = (a: ArtifactRecord) => {
    const filename = a.path.split('/').pop() ?? a.path;
    const isActive = pvActiveId === a.id;
    const isDeleted = a.status === 'deleted';
    // Flat: the folder instead of the kind.
    const secondary = flat && a.path.includes('/')
      ? a.path.slice(0, a.path.lastIndexOf('/'))
      : fileTypeLabel(a.path);
    return (
      <Tooltip key={a.id} text={isDeleted ? `${a.path}\nDeleted (file is no longer on disk)` : a.path}>
        <button
          type="button"
          className={`${ROW_CLS} ${isActive ? 'bg-inset text-fg' : 'hover:bg-well'} ${isDeleted ? 'opacity-60' : ''}`}
          onClick={() => openFile(a)}
        >
          <span className={`shrink-0 ${isActive ? 'text-accent' : 'text-fg-muted'}`}>
            <MiniTypeIcon path={a.path} size={15} />
          </span>
          <span className={`flex-1 min-w-0 flex flex-col gap-0.5 ${isDeleted ? 'line-through' : ''}`}>
            <span className="truncate text-xs font-mono text-fg-2">{filename}</span>
            {away(a) && bigLine(away(a)!) && <span className="text-3xs text-fg-muted">{bigLine(away(a)!)}</span>}
          </span>
          {isDeleted && (
            <span className="shrink-0 px-1.5 py-0.5 text-3xs font-semibold border border-edge rounded text-fg-muted">
              deleted
            </span>
          )}
          <span className="max-sm:hidden shrink-0 w-32 truncate text-3xs text-fg-muted">{secondary}</span>
          <span className="max-sm:hidden shrink-0 w-20 text-right text-3xs text-fg-muted">
            {a.lastModified ? relTime(a.lastModified) : ''}
          </span>
          {/* A fixed slot while anything waits, so the time column stays in line. */}
          {meshFiles.size > 0 && <span className="shrink-0 sm:w-24 flex justify-end">{meshFiles.get(a.path) && <BigEnd file={meshFiles.get(a.path)!} />}</span>}
        </button>
      </Tooltip>
    );
  };

  const renderFolderRow = (f: FolderSummary) => (
    <Tooltip key={'dir:' + f.path} text={f.path}>
      <button
        type="button"
        className={`${ROW_CLS} hover:bg-well`}
        onClick={() => setCurrentDir(f.path)}
      >
        <span className="shrink-0 text-accent"><FolderCardIcon size={15} strokeWidth={1.5} /></span>
        <span className="flex-1 min-w-0 truncate text-xs font-mono text-fg-2">{f.name}</span>
        <span className="max-sm:hidden shrink-0 w-32 truncate text-3xs text-fg-muted">
          {itemsLabel(f)}
        </span>
        {/* A folder has no single modified time. */}
        <span className="max-sm:hidden shrink-0 w-20" />
      </button>
    </Tooltip>
  );

  // A folder card: first few filenames and the count of DIRECT items (one level read).
  const renderFolderCard = (f: FolderSummary) => {
    // The listing sends the samples.
    const previewFiles = f.samples;
    return (
          // Folder shape: a tab over a body listing the first files, with name and count inside it.
          <Tooltip key={'dir:' + f.path} text={f.path}>
            <button
              type="button"
              // hover-lift: see the file card.
              className="group relative flex flex-col h-44 text-left hover-lift"
              onClick={() => setCurrentDir(f.path)}
            >
              {/* The tab overlaps the body by 1px so the line stays whole with no seam at any zoom. */}
              <div className="relative -mb-px ml-4 h-3 w-14 rounded-t-md bg-panel border border-edge group-hover:border-accent/60 transition-colors" />
              {/* Body and footer in one bordered box; bg-panel to match the file cards. */}
              <div className="flex-1 min-h-0 flex flex-col rounded-lg border border-edge bg-panel overflow-hidden group-hover:border-accent/60 transition-colors">
                <div className="flex-1 min-h-0 overflow-hidden">
                  {previewFiles.length > 0 ? (
                    <div className="flex flex-col gap-1.5 p-2.5">
                      {/* No overflow line: the count says it. */}
                      {previewFiles.map((s) => (
                        <div key={s.id} className="flex items-center gap-1.5 min-w-0">
                          <span className="text-fg-muted shrink-0"><MiniTypeIcon path={s.path} /></span>
                          <span className="text-2xs text-fg-2 truncate">{fileNameOf(s)}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    // No files inside: a folder glyph.
                    <div className="h-full w-full flex items-center justify-center bg-well text-accent">
                      <FolderCardIcon size={40} strokeWidth={1.5} />
                    </div>
                  )}
                </div>
                {/* Footer: name and count. */}
                <div className="shrink-0 border-t border-edge-dim px-2.5 py-1.5 bg-panel">
                  <div className="text-xs font-mono text-fg-2 flex items-center gap-1.5">
                    <span className="text-accent shrink-0"><FolderCardIcon size={13} strokeWidth={1.5} /></span>
                    <span className="truncate">{f.name}</span>
                  </div>
                  <div className="text-3xs text-fg-muted pl-[20px]">
                    {itemsLabel(f)}
                  </div>
                </div>
              </div>
            </button>
          </Tooltip>
    );
  };

  // A failed next page: why, and Retry.
  const renderMoreError = () => moreError && (
    <ErrorState
      mode="recoverable"
      message={`${folderErrorMessage(moreError.error, moreError.detail, false, project.path)} Some of this folder isn’t shown.`}
      onRetry={() => loadMoreRef.current()}
    />
  );
  const emptyHere = !flat && !folderLoading && folderError === null && folderEntries.length === 0 && !folderHasMore;
  // Loading state for the request in view.
  const loading = flat ? allLoading : folderLoading;

  return (
    // `hidden` REPLACES the layout classes: with `flex` too, stylesheet order would decide.
    <div className={hidden ? 'hidden' : 'relative flex flex-col h-full overflow-hidden px-2 sm:px-4 pt-4 pb-4 gap-3 min-w-0 max-sm:h-auto max-sm:overflow-visible'}>
      {!hidden && currentDir && <ScreenMark name={`projects/files/folder/${currentDir}`} />}
      {/* Breadcrumb and view switch; drawn even while flat so the switch stays reachable. */}
      <TabHeading action={(
        <div className="flex items-center gap-0.5" role="radiogroup" aria-label="File view">
          {([
            { id: 'grid' as const, label: 'Grid view', icon: <GridViewIcon size={14} /> },
            { id: 'list' as const, label: 'List view', icon: <ListViewIcon size={14} /> },
          ]).map((v) => {
            const active = view === v.id;
            return (
              <Tooltip key={v.id} text={v.label}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={active}
                  aria-label={v.label}
                  onClick={() => onViewChange(v.id)}
                  className={`p-1 rounded-md inline-flex items-center justify-center transition-colors ${
                    active ? 'text-accent bg-inset' : 'text-fg-muted hover:text-fg hover:bg-inset'
                  }`}
                >
                  {v.icon}
                </button>
              </Tooltip>
            );
          })}
        </div>
      )}>
        {!flat ? (
        <>
          <button
            type="button"
            onClick={() => setCurrentDir('')}
            className={currentDir ? 'text-fg-muted hover:text-fg transition-colors' : ''}
          >
            {rootLabel}
          </button>
          {segments.map((seg, i) => {
            const p = segments.slice(0, i + 1).join('/');
            const last = i === segments.length - 1;
            return (
              <React.Fragment key={p}>
                <span className="text-fg-faint">/</span>
                <button
                  type="button"
                  onClick={() => setCurrentDir(p)}
                  className={`truncate max-w-[200px] ${last ? '' : 'text-fg-muted hover:text-fg transition-colors'}`}
                >
                  {seg}
                </button>
              </React.Fragment>
            );
          })}
        </>
        ) : null}
      </TabHeading>

      {loading && (
        <p className="text-sm text-fg-muted">Loading {noun}…</p>
      )}
      {/* Full width: it stands in for the whole list. */}
      {flat && !allLoading && allError !== null && (
        <div className="mt-4">
          <ErrorState
            mode="recoverable"
            message={allError ? `Couldn’t load your files: ${allError}` : 'Couldn’t load your files.'}
            onRetry={() => setRetryToken((t) => t + 1)}
          />
        </div>
      )}
      {/* An unreadable folder: reason and Retry, never "empty"; the breadcrumb stays above. */}
      {!flat && !folderLoading && folderError !== null && (
        <div className="mt-4">
          <ErrorState
            mode="recoverable"
            message={folderErrorMessage(folderError.error, folderError.detail, currentDir === '', project.path)}
            onRetry={() => setRetryToken((t) => t + 1)}
          />
        </div>
      )}
      {/* The type-filter's empty line; search uses the EmptyState below. */}
      {!loading && flat && !searching && flatResults.length === 0 && allError === null && (
        <p className="text-sm text-fg-muted">Nothing matches the current filters.</p>
      )}
      {emptyHere && (
        <p className="text-sm text-fg-muted">
          {currentDir ? 'This folder is empty.' : 'No files found in this project folder.'}
        </p>
      )}

      {/* p-2/-m-2 gives the hover scale room inside the scroll clip. */}
      {/* grid-cols-2 on narrow: auto-fill would give one wide card at 390px. */}
      {/* The list view needs none of that room. */}
      <div ref={flatScrollRef} className={isList
        ? `flex-1 min-h-0 flex flex-col gap-2 content-start max-sm:overflow-visible ${
            flat ? 'scroll-mask scroll-mask--wide overflow-auto scrollbar-none' : 'overflow-hidden'}`
        : 'scroll-mask scroll-mask--wide flex-1 overflow-auto scrollbar-none max-sm:overflow-visible grid grid-cols-2 sm:grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3 content-start p-2 -m-2'}>
        {flat
          ? (
            <>
              {/* Nothing matched: one empty state with a way out. */}
              {noSearchResults && (
                <div className={fullW}>
                  <EmptyState
                    message={<>No {noun} match “{search.trim()}”.</>}
                    action={onClearSearch ? { label: 'Clear search', onClick: onClearSearch } : undefined}
                  />
                </div>
              )}
              {/* The design guide's section heading. */}
              {searching && !noSearchResults && (
                <div className={`${fullW} px-0.5`}>
                  <SectionLabel className="mb-0.5">
                    Matches by file name ({flatResults.length})
                  </SectionLabel>
                </div>
              )}
              {isList
                ? <div className={fullW}><ListBox>{flatVisible.map(renderFileRow)}</ListBox></div>
                : flatVisible.map(renderFileCard)}
              {/* The reveal's sentinel, keyed per view so a grid/list switch re-arms it. */}
              {flatHasMore && (isList
                ? <div key="list" ref={flatSentinelRef} className="h-px shrink-0" aria-hidden />
                : <div key="grid" ref={flatSentinelRef} className="col-span-full h-px" aria-hidden />)}
              {contentUnfinished && (
                <div className={`${fullW} min-w-0`}>
                  <ErrorState
                    mode="recoverable"
                    message={contentError === null
                      ? 'The search inside files didn’t finish, so it may have missed matches.'
                      : contentError ? `Couldn’t search inside files: ${contentError}` : 'Couldn’t search inside files.'}
                    onRetry={() => setContentAttempt((n) => n + 1)}
                  />
                </div>
              )}
              {/* No Try again: the same line would be passed over again. */}
              {searching && !contentSearching && contentSkipped && !contentUnfinished && contentRows.length === 0 && (
                <p className={`${fullW} text-2xs text-fg-muted px-0.5`}>Some very long lines weren’t searched.</p>
              )}
              {searching && !noSearchResults && !(contentUnfinished && contentRows.length === 0) && (() => {
                const rows = contentRows;
                // Group and sort BEFORE capping, so the biggest groups survive.
                const all = groupContentHits(rows);
                const { groups, shownRows, capped: displayCapped } = capGroups(all, MAX_CONTENT_ROWS);
                const capped = contentTruncated || contentSkipped || displayCapped;
                return (
                  <div className={`${fullW} min-w-0`}>
                    {/* Padding on a wrapper: SectionLabel takes no restyling. */}
                    <div className="px-0.5">
                      <SectionLabel className="mt-2 mb-1.5">
                        Matches by file contents ({shownRows}{capped ? '+' : ''})
                      </SectionLabel>
                    </div>
                    <div className="flex flex-col gap-2">
                      {groups.map((group) => {
                        const filename = group.path.split('/').pop() ?? group.path;
                        const dir = group.path.slice(0, group.path.length - filename.length);
                        const expanded = expandedGroups.has(group.path);
                        return (
                          <div key={group.path} className="rounded-md border border-edge-dim overflow-hidden">
                            {/* Header toggles the hit list. */}
                            <Tooltip text={group.path}>
                              <button
                                type="button"
                                onClick={() => toggleGroup(group.path)}
                                className={`w-full flex items-center gap-2 px-2.5 py-1.5 text-left min-w-0 bg-well/60 hover:bg-well transition-colors ${expanded ? 'border-b border-edge-dim' : ''}`}
                              >
                                <ChevronIcon className="w-3 h-3 shrink-0" expanded={expanded} />
                                <span className="text-xs font-mono font-medium text-fg-2 shrink-0">{filename}</span>
                                {dir && <span className="text-2xs font-mono text-fg-muted truncate min-w-0">{dir}</span>}
                                <span className="text-2xs text-fg-muted shrink-0 ml-auto">
                                  {group.hits.length} {group.hits.length === 1 ? 'match' : 'matches'}
                                </span>
                              </button>
                            </Tooltip>
                            {expanded && group.hits.map((hit, i) => (
                              <Tooltip key={`${hit.line}:${i}`} text={`${group.path}:${hit.line}`}>
                                <button
                                  type="button"
                                  onClick={() => openContentHit(hit)}
                                  className="w-full flex items-baseline gap-2 pl-7 pr-2.5 py-1 text-left min-w-0 hover:bg-well transition-colors"
                                >
                                  <span className="text-2xs font-mono text-fg-muted shrink-0 w-8 text-right">{hit.line}</span>
                                  <span className="text-xs font-mono text-fg-dim truncate min-w-0 flex-1">{hit.text}</span>
                                </button>
                              </Tooltip>
                            ))}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}
            </>
          )
          : isList
          ? (
            // Files first, as in the cards.
            <ListBox scrolls scrollRef={listScrollRef}>
              {folderVisible.map((e) => (e.kind === 'file' ? renderFileRow(e.file) : renderFolderRow(e.dir)))}
              {/* Sentinels go inside the box, which is what scrolls. */}
              {folderRevealMore && <div ref={folderSentinelRef} className="h-px shrink-0" aria-hidden />}
              {needNextPage && <div ref={pageSentinelRef} className="h-px shrink-0" aria-hidden />}
              {moreError && <div className="p-2">{renderMoreError()}</div>}
            </ListBox>
          )
          : (
            <>
              {/* Files before subfolders, as the listing sends them. */}
              {folderVisible.map((e) => (e.kind === 'file' ? renderFileCard(e.file) : renderFolderCard(e.dir)))}
              {folderRevealMore && <div key="grid-folder" ref={folderSentinelRef} className="col-span-full h-px" aria-hidden />}
              {needNextPage && <div key="grid-page" ref={pageSentinelRef} className="col-span-full h-px" aria-hidden />}
              {moreError && <div className="col-span-full">{renderMoreError()}</div>}
            </>
          )}
      </div>

      {/* The search walk hit a cap; never let a partial list read as complete. */}
      {flat && truncated && (
        <p className="text-2xs text-fg-muted shrink-0">
          This folder is large — showing the first batch of files. Some documents deeper in the
          folder aren't listed.
        </p>
      )}

                {/* The open file, in the shared overlay. */}
      {/* `!hidden`: a display:none overlay would still sit on the Escape stack (and Android back)
          and eat the first press on another tab. The selection survives in ArtifactContext. */}
      {activeArtifact && !hidden && (
        <ArtifactDetail
          artifact={activeArtifact}
          project={project}
          artifactDispatch={dispatch}
          initialLine={pendingReveal?.id === activeArtifact.id ? pendingReveal.line : undefined}
          initialQuery={pendingReveal?.id === activeArtifact.id ? pendingReveal.query : undefined}
          onInitialLineConsumed={() => setPendingReveal(null)}
        />
      )}
    </div>
  );
}

// memo: the tab stays mounted while hidden, and every Project View render would redraw its grid.
// It must not read ArtifactContext (memo cannot stop a context reader). Guarded by the ast-grep
// rules filestab-memoized and filestab-no-artifact-context.
export const FilesTab = React.memo(FilesTabImpl);

// ─── ArtifactDetail ───────────────────────────────────────────────────────────
// The open file in the ProjectDetailOverlay, using the shared ActiveArtifactView.

interface DetailProps {
  artifact: ArtifactRecord;
  project: CentralIndexProject;
  // Passed down: nothing in this file reads ArtifactContext (ast-grep filestab-no-artifact-context).
  artifactDispatch: React.Dispatch<ArtifactAction>;
    /** Reveal this 1-indexed line once content loads; consumed once so a reopen does not re-jump. */
  initialLine?: number;
  /** The words that were searched for, to show them in viewers with no line numbers. */
  initialQuery?: string;
  onInitialLineConsumed?: () => void;
}

function ArtifactDetail({ artifact, project, artifactDispatch: dispatch, initialLine, initialQuery, onInitialLineConsumed }: DetailProps) {
  // Shared read lifecycle: a slow read shows a placeholder, not "no longer on disk".
  const { content, setContent, contentInfo, contentState, retryRead, applyDiskRead } =
    useArtifactContent(project.path, artifact.id, artifact.path);
  // The header drives the viewer's edit lifecycle, which ActiveArtifactView owns.
  const viewRef = useRef<ActiveArtifactHandle>(null);
  const [editState, setEditState] = useState<{ isEditable: boolean; editing: boolean; autosaves?: boolean; versions?: boolean }>({ isEditable: false, editing: false });
  // Comments button state, for the header tool row.
  const [commentsState, setCommentsState] = useState<CommentsHeaderState | null>(null);
  // Stable context value. Ask Your Assistant here opens the new-session dialog in THIS project with
  // the request in the composer, not a send into the current chat.
  const askInPane = useMemo(() => ({
    sendVia: (lead: string, refs: ComposeRef[]) => {
      window.dispatchEvent(new CustomEvent('youcoded:ask-in-new-session', {
        detail: { cwd: project.path, initialInput: `${lead} ${refs.map(makeDraftToken).join(' ')} ` },
      }));
    },
  }), [project.path]);
  const [copied, setCopied] = useState(false);

  const filename = artifact.path.split('/').pop() ?? artifact.path;
  const absPath = artifactAbsPath(project.path, artifact);

  // Closing with unsaved edits prompts Save/Discard/Cancel.
  const { guard: guardUnsaved, dialog: unsavedDialog } = useUnsavedGuard(viewRef, filename, true);
  const leave = () => dispatch({ type: 'ACTIVE_ARTIFACT_CLEARED', sessionId: PV_SESSION });
  const handleClose = () => guardUnsaved(leave);

  // Jump once, after content resolved (revealLine retries while the editor chunk loads).
  const revealedRef = useRef(false);
  // Find in this file: null = closed. A code editor has its own panel and jumps by line instead.
  const [find, setFind] = useState<string | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const codeViewer = isCodeEditorViewer(getViewer(artifact.path, { textHint: contentInfo ? contentInfo.binary === false : undefined }));
  useEffect(() => { revealedRef.current = false; setFind(null); }, [artifact.id]);
  // Raised by Ctrl+F: a bar opened from a search result is already up without the keyboard.
  const [findFocus, setFindFocus] = useState(0);
  useEffect(() => {
    if (revealedRef.current || initialLine == null || content === null) return;
    revealedRef.current = true;
    if (codeViewer) viewRef.current?.revealLine(initialLine);
    else if (initialQuery) setFind(initialQuery);
    onInitialLineConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content, initialLine, artifact.id]);

  // Ctrl/Cmd+F searches the open file (the chat behind stands down while Projects is open).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || (e.key !== 'f' && e.key !== 'F')) return;
      e.preventDefault();
      if (viewRef.current?.openFind?.()) return;
      setFind((q) => q ?? '');
      setFindFocus((n) => n + 1);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  // Registered above the overlay's own entry, so Escape closes the search before the file.
  useEscClose(find !== null, () => setFind(null));

  // Can this screen open files in the computer's apps.
  const canOpenInOs = getCapabilities().openInOs;
  const handleReveal = () => window.claude.shell?.showItemInFolder?.(absPath);
  // OS default app, for formats the viewer renders poorly or not at all.
  const handleOpenExternal = () => openInComputer(absPath);
  const office = useOfficeHeaderAction(absPath, dispatch, () => viewRef.current?.cancelEdit());
  // Project and record go along with the path.
  const handleDownload = () => { void downloadFile(absPath, { projectRoot: project.path, artifactId: artifact.id }); };
  const handleShare = () => { void shareFile(absPath); };
  const narrowViewport = useNarrowViewport();
  const handleCopyPath = () => {
    void copyText(absPath).then((ok) => {
      if (!ok) { announceFailed('copy the path'); return; }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  const meshFile = useProjectFile(project.path, artifact.path);
  const missing = !!meshFile && !meshFile.hasOld;
  // Header tools.
  const tools = (
    <>
      {!missing && commentsState?.available && !editState.editing && (
        <button
          type="button"
          // Pressed = Comments mode, held in the hover look.
          className={`${TOOL_BTN_NEUTRAL} aria-pressed:border-edge aria-pressed:text-fg`}
          aria-pressed={commentsState.active}
          onClick={() => viewRef.current?.toggleComments()}
        >
          <ChatIcon className="w-3.5 h-3.5" />
          Comments
          {/* Open comments only; no "0". */}
          {commentsState.count > 0 && <span className="text-fg-muted">{commentsState.count}</span>}
        </button>
      )}
      {!missing && editState.isEditable && (editState.editing && editState.autosaves ? (
        // Office files save as you edit: one Done.
        <button type="button" className={TOOL_BTN_ACCENT} onClick={() => viewRef.current?.saveEdit()}>
          <CheckIcon size={13} />
          Done
        </button>
      ) : editState.editing ? (
        <>
          <button type="button" className={TOOL_BTN_ACCENT} onClick={() => viewRef.current?.saveEdit()}>
            <CheckIcon size={13} />
            Save
          </button>
          <button type="button" className={TOOL_BTN_NEUTRAL} onClick={() => viewRef.current?.cancelEdit()}>
            Cancel
          </button>
        </>
      ) : (
        <button type="button" className={TOOL_BTN_ACCENT} onClick={() => viewRef.current?.startEdit()}>
          <PencilIcon size={13} />
          Edit
        </button>
      ))}
      {editState.versions && (
        <Tooltip text="Earlier versions">
          <button type="button" className={TOOL_BTN_NEUTRAL} onClick={() => viewRef.current?.openVersions()} aria-label="Earlier versions">
            <HistoryGlyph />
            {!narrowViewport && 'Versions'}
          </button>
        </Tooltip>
      )}
      {/* Desktop only, or the buttons render dead. */}
      {!missing && canOpenInOs && (
        <>
          {/* Office files open in Office instead. */}
          {office ? (
            <Tooltip text={office.title}>
              <button type="button" className={TOOL_BTN_NEUTRAL} onClick={office.onClick}>
                {office.glyph}
                Office
              </button>
            </Tooltip>
          ) : (
            <Tooltip text="Open with the default app">
              <button type="button" className={TOOL_BTN_NEUTRAL} onClick={handleOpenExternal}>
                <ExternalLinkIcon size={13} />
                Open
              </button>
            </Tooltip>
          )}
          <button type="button" className={TOOL_BTN_NEUTRAL} onClick={handleReveal}>
            <FolderIcon size={13} />
            Show in folder
          </button>
        </>
      )}
      {/* A phone gets Download (and, for its own files, Share) instead of Open and Reveal. */}
      {!missing && canDownload() && (
        <Tooltip text="Download">
          <button type="button" className={TOOL_BTN_NEUTRAL} onClick={handleDownload} aria-label="Download">
            <DownloadIcon size={13} />
            {/* Icon only at phone width, or the file name is crushed. */}
            {!narrowViewport && 'Download'}
          </button>
        </Tooltip>
      )}
      {!missing && canShare() && (
        <Tooltip text="Share">
          <button type="button" className={TOOL_BTN_NEUTRAL} onClick={handleShare} aria-label="Share">
            <ShareFileIcon size={13} />
            {/* Icon only at phone width, or the file name is crushed. */}
            {!narrowViewport && 'Share'}
          </button>
        </Tooltip>
      )}
      {!missing && (
        <button type="button" className={TOOL_BTN_NEUTRAL} onClick={handleCopyPath}>
          <LinkIcon size={13} />
          {copied ? 'Copied' : 'Copy path'}
        </button>
      )}
    </>
  );

  // A paired phone, never a narrow window of the computer's own app: its editor lacks what the phone's bar asks for.
  const phoneNow = usePhoneLayout() && isRemoteMode();
  const [leaving, setLeaving] = useState(false);
  const [askLeave, setAskLeave] = useState(false);
  const leaveWanted = useRef(false);
  // Held while editing: turning the phone would swap the page, and the open editor with it.
  const layout = useRef(phoneNow);
  if (!editState.editing && !leaving) layout.current = phoneNow;
  const phone = layout.current;
  const [saving, setSaving] = useState(false);
  const save = async (): Promise<boolean> => {
    setSaving(true);
    try { return (await viewRef.current?.saveEdit()) ?? true; } finally { setSaving(false); }
  };
  // Slides have no reading view here, so on a phone the file IS the editor: opening it edits, saving leaves it.
  const slides = phone && editState.isEditable && !!editState.autosaves && officeFileFor(absPath).kind === 'presentation';
  const slidesStarted = useRef<string | null>(null);
  useEffect(() => {
    if (!slides || editState.editing || slidesStarted.current === artifact.id) return;
    slidesStarted.current = artifact.id;
    viewRef.current?.startEdit();
  }, [slides, editState.editing, artifact.id]);
  const viewer = (
    <div className="relative h-full min-h-0">
      {find !== null && (
        <ContentFindBar containerRef={contentRef} resetKey={artifact.id} initialQuery={find} focusRequest={findFocus} onClose={() => setFind(null)} />
      )}
      {/* The searched area, apart from the bar so it cannot match itself. */}
      <div ref={contentRef} className="h-full min-h-0">
        <ActiveArtifactView
          ref={viewRef}
          findBarOpen={find !== null}
          artifact={artifact}
          content={content}
          contentInfo={contentInfo}
          contentState={contentState}
          onRetryRead={retryRead}
          projectRoot={project.path}
          projectId={project.id}
          projectName={project.name}
          sessionId="project-view"
          onContentChange={setContent}
          onDiskRead={applyDiskRead}
          onEditStateChange={setEditState}
          onCommentsStateChange={setCommentsState}
          // Ask Your Assistant leaves Projects for the chat.
          commentsActionsInPane={askInPane}
        />
      </div>
    </div>
  );
  if (phone) {
    const { editing } = editState;
    // An Office file saves on the way out and stays if that fails; other files ask, as everywhere.
    const back = () => {
      if (!editing || !editState.autosaves) { handleClose(); return; }
      // Again while it still saves (the computer is out of reach): ask whether to leave without the last changes.
      if (leaving) { setAskLeave(true); return; }
      leaveWanted.current = true;
      setLeaving(true);
      void save().then((ok) => { if (ok && leaveWanted.current) leave(); else setLeaving(false); });
    };
    const leaveDialog = askLeave && (
      <UnsavedChangesDialog
        fileName={filename}
        // A save is under way already and leaves by itself; one that failed meanwhile is asked for again.
        onSave={() => { setAskLeave(false); if (!leaving) back(); }}
        onDiscard={() => { setAskLeave(false); leaveWanted.current = false; discardOffice(absPath); viewRef.current?.cancelEdit(); leave(); }}
        onCancel={() => { setAskLeave(false); leaveWanted.current = false; setLeaving(false); }}
      />
    );
    return (
      <PhoneFilePage
        title={filename}
        editing={editing || leaving}
        onBack={back}
        onClose={() => guardUnsaved(() => dispatch({ type: 'PROJECT_VIEW_CLOSED' }))}
        tools={editing || leaving ? (
          <Button variant="primary" size="sm" className="solid-accent" disabled={saving || leaving} onClick={() => { if (slides) back(); else void save(); }}>
            <SaveIcon size={13} />
            <span className="text-xs">{saving || leaving ? 'Saving…' : 'Save'}</span>
          </Button>
        ) : (
          <>
            {editState.versions && (
              <Button variant="ghost" size="icon" aria-label="Earlier versions" onClick={() => viewRef.current?.openVersions()}><HistoryGlyph /></Button>
            )}
            {canDownload() && (
              <Button variant="ghost" size="icon" aria-label="Download" onClick={handleDownload}><DownloadIcon size={16} /></Button>
            )}
            {canShare() && (
              <Button variant="ghost" size="icon" aria-label="Share" onClick={handleShare}><ShareFileIcon size={16} /></Button>
            )}
          </>
        )}
        floating={!editing && !leaving && (
          <div className={`absolute right-3.5 z-20 ${/\.(xlsx?|ods|csv)$/i.test(filename) ? 'bottom-12' : 'bottom-3.5'} flex items-center gap-2 pointer-events-none *:pointer-events-auto *:rounded-control *:shadow-lg`}>
            {commentsState?.available && (
              <Button variant="raised" size="lg" aria-pressed={commentsState.active} onClick={() => viewRef.current?.toggleComments()}>
                <ChatIcon className="w-4 h-4" />
                Comments
                {commentsState.count > 0 && <span className="text-fg-muted">{commentsState.count}</span>}
              </Button>
            )}
            {editState.isEditable && (
              <Button variant="primary" size="lg" className="solid-accent" onClick={() => viewRef.current?.startEdit()}>
                <PencilIcon size={15} />
                Edit
              </Button>
            )}
          </div>
        )}
      >
        {unsavedDialog}
        {leaveDialog}
        <div className={`h-full min-h-0 ${leaving && !editing ? 'invisible' : ''}`}>{viewer}</div>
      </PhoneFilePage>
    );
  }

  const modifiedAt = relTime(artifact.lastModified);
  // A discovered file has no edit history: the time is the file's modified time.
  const meta = missing ? null : artifact.discovered ? (
    <>
      <span>on disk</span>
      {modifiedAt && (<><span className="text-fg-faint">·</span><span>modified {modifiedAt}</span></>)}
    </>
  ) : (
    <>
      <span>edited</span>
      {modifiedAt && (<><span className="text-fg-faint">·</span><span>{modifiedAt}</span></>)}
    </>
  );

  return (
    <ProjectDetailOverlay title={filename} onClose={handleClose} tools={tools} meta={meta}>
      {unsavedDialog}
      <ScreenMark name="projects/files/open-file" />
      {/* The viewer scrolls itself. */}
      <div className="h-full min-h-0">
        {viewer}
      </div>
    </ProjectDetailOverlay>
  );
}

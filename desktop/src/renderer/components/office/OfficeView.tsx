// OfficeView — the body of the built-in Office page, drawn in PageHost's frame pane in place of a
// page's iframe: a tab strip with save state and Versions, over the start screen or the front
// tab's editor. Idle tabs sleep to save memory; saving is automatic, with kept versions.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, CARD_LEVEL_1, Dialog, DocumentTabs, EmptyState, ErrorState, LoadingState, SearchFilterPill, SectionLabel } from '../ui';
import { OfficeFileRow, askAbout, type OfficeRowActions } from './OfficeFileList';
import { MenuIcon } from '../context-menu/menu-icons';
import { isWorkbenchDocument } from '../../workbench-mode';
import type { DocumentTab } from '../ui';
import type { OfficeBridge, OfficeFile, OfficeKind, OfficeStatus, OfficeVersion } from '../../../shared/office-types';
import { formatVersionTime } from '../../utils/format-time';
import { HistoryGlyph, HomeGlyph, KIND_LABEL, OfficeKindGlyph } from './office-icons';
import { HOME_TAB, officeCommentsPreview, cancelClose, closeDoc, finishClose, flushOffice, flushOfficeSpellings, heldInline, markCopied, noteCloseFailedWhileHidden, openDoc, putDocBack, replaceDoc, selectTab, showVersions, tabPlace, useCopying, useOfficeTabs, useSaveState, whenDocGone } from './office-store';
import { officeFileFor } from './office-files';
import type { OfficeSaveState } from './office-store';
import { OfficeSaveFailed } from './OfficeSaveFailed';
import { OfficeRecoverOffer } from './OfficeRecoverOffer';
import { OfficeNote } from './OfficeNote';
import { EditorFrame, stripExt } from './EditorFrame';
import type { EditorFrameHandle } from './EditorFrame';
import { ScreenMark } from '../../shoot-mode';
import { BugReportPopup, type ReportContext } from '../development/BugReportPopup';

function officeBridge(): OfficeBridge | undefined {
  return window.claude?.office;
}

// 'unavailable': this build or this host cannot run Office at all — a fact, not a failure.
type StatusLoad = { state: 'loading' } | { state: 'ready'; status: OfficeStatus } | { state: 'failed' } | { state: 'unavailable' };

const ASK_AGAIN_MS = 3_000;

/** projectRoot: the focused conversation's folder (PageHost passes it), for "In <project>". */
/** visible: false while the page view is closed or elsewhere — this stays mounted, invisible but
 *  laid out, so no editor is torn down with unsaved changes or laid out at zero size. */
export function OfficeView({ projectRoot = null, visible = true, onAsked }: {
  projectRoot?: string | null; visible?: boolean;
  /** "Ask about this" put a file in the chat box: bring the chat to the front. Absent: not offered. */
  onAsked?: () => void;
}) {
  const { docs, active, versionsFor } = useOfficeTabs();
  const [load, setLoad] = useState<StatusLoad>({ state: 'loading' });
  // The project list, with the folder it belongs to — shown only while that is still the
  // focused conversation's folder, so another project's files never appear under this one.
  const [project, setProject] = useState<{ root: string; value: OfficeStatus['project'] } | null>(null);
  // Answers can arrive out of order (a slow drive); only the newest request's are applied.
  const request = useRef(0);
  const reloadStatus = () => {
    const b = officeBridge();
    if (!b) { setLoad({ state: 'unavailable' }); return; }
    const n = ++request.current;
    // Two requests: status(null) is Recent alone and fast; the project list may sit on a slow
    // drive and must not hold back the rest of Home.
    b.status(null).then(
      (status) => { if (n === request.current) setLoad(status.available ? { state: 'ready', status } : { state: 'unavailable' }); },
      // Remote and phone refuse office:* quietly, so say so here, with nothing to retry.
      (e: unknown) => {
        if (n !== request.current) return;
        setLoad(/^remote-unsupported:/.test(String((e as Error)?.message ?? '')) ? { state: 'unavailable' } : { state: 'failed' });
      },
    );
    askProject(n);
  };
  const askProject = (n: number) => {
    const b = officeBridge();
    if (!b || !projectRoot) return;
    const root = projectRoot;
    b.status(root).then(
      (status) => { if (n === request.current) setProject({ root, value: status.available ? status.project : null }); },
      // The Recent request reports a failure; an unreadable project list is just not shown.
      () => {},
    );
  };
  // Asked on each showing and each return to Home (the page stays mounted, so Recent would go
  // stale); never while hidden.
  const onHome = active === HOME_TAB;
  useEffect(() => { if (visible && onHome) reloadStatus(); }, [projectRoot, visible, onHome]);
  // A slow folder is asked again until it has been read through, so the list fills itself in.
  useEffect(() => {
    if (!visible || !onHome || project?.root !== projectRoot || project?.value?.partial !== 'reading') return;
    const t = setTimeout(() => askProject(request.current), ASK_AGAIN_MS);
    return () => clearTimeout(t);
  }, [project, projectRoot, visible, onHome]);
  // Each mounted editor's handle, so the strip's save-failed actions reach it.
  const frames = useRef(new Map<string, EditorFrameHandle>());

  const front = docs.find((d) => d.file.path === active && !d.closing) ?? null;
  const saveState = useSaveState(front?.file.path ?? null);
  // While Save a copy runs, the strip's buttons wait for it.
  const copying = useCopying(front?.file.path ?? null);
  const frontPath = front?.file.path ?? null;
  // Which documents are drawn: one still opening, or that would not open, is not "Saved".
  const [drawn, setDrawn] = useState<ReadonlyMap<string, boolean>>(new Map());
  // Stable per front file: a fresh object would re-ask main "can this be copied" on every render.
  const frontFrame = useMemo(() => ({ get current() { return frontPath ? frames.current.get(frontPath) : undefined; } }), [frontPath]);
  // Hidden, the editor must not keep the keyboard: chat typing would land in the document.
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (visible) return;
    const a = document.activeElement as HTMLElement | null;
    if (a && rootRef.current?.contains(a)) a.blur();
  }, [visible]);
  const tabs: DocumentTab[] = [
    { id: HOME_TAB, label: 'Home', icon: <HomeGlyph />, closable: false },
    // A closing tab is gone from the strip at once; its editor finishes saving out of sight.
    ...docs.filter((d) => !d.closing).map((d) => ({ id: d.file.path, label: stripExt(d.file.name), icon: <OfficeKindGlyph kind={d.file.kind} />, asleep: d.asleep,
      // Its copy is being written: the ✕ says why it does nothing yet.
      closeNote: copying && d.file.path === front?.file.path ? 'Saving a copy…' : undefined })),
  ];

  // What New or Open last failed with. `general`: cause unknown, so guess nothing, offer a report.
  const [actionError, setActionError] = useState<{ message: string; general: boolean; retry: () => void } | null>(null);
  const [reportContext, setReportContext] = useState<ReportContext | null>(null);
  // On a slow folder a second click arrives before the first file exists, and would make a second one.
  const creating = useRef(false);
  const create = async (kind: OfficeKind) => {
    if (creating.current) return;
    creating.current = true;
    setActionError(null);
    try {
      const r = await officeBridge()?.create(kind, projectRoot);
      if (!r) return;
      // Main's own reason (a protected folder, a folder that is gone) — specific, so Retry only.
      if (!r.ok) { setActionError({ message: r.message, general: false, retry: () => void create(kind) }); return; }
      openDoc(r.file);
    } catch (e) {
      console.error('[Office] creating a new file failed', e);
      setActionError({ message: "Office couldn't create a new file.", general: true, retry: () => void create(kind) });
    } finally {
      creating.current = false;
    }
  };
  const pick = async () => {
    setActionError(null);
    try {
      const f = await officeBridge()?.pick();
      if (f) openDoc(f);
    } catch (e) {
      console.error('[Office] the file picker failed', e);
      setActionError({ message: "Office couldn't open the file picker.", general: true, retry: () => void pick() });
    }
  };
  const shownProject = project && project.root === projectRoot ? project.value : null;

  return (
    <div ref={rootRef} className="absolute inset-0 flex flex-col">
      {/* min-h, not h: a failed save's message and Retry (below) are taller than the strip's
          44px; every other state keeps exactly that height. */}
      {/* The line only on Home: over a document it doubled the editor card's own top edge. */}
      <div className={`min-h-11 shrink-0 flex items-center gap-2 px-2 ${active === HOME_TAB ? 'border-b border-edge-dim' : 'border-b border-transparent'}`}>
        <DocumentTabs label="Open documents" tabs={tabs} activeId={active} onSelect={selectTab} onClose={closeDoc} className="flex-1" />
        {front && (
          <div className="shrink-0 flex items-center gap-2 pl-2">
            {/* Save As / Export: its own slot, so it never hides "Saving…". */}
            {/* Good news is truncated (full text on hover) so a long name never squeezes the tabs. */}
            {/* Edits kept for a file that changed since: the person chooses. */}
            {/* Keyed: a confirm opened for one document must not carry to the next tab. */}
            <OfficeRecoverOffer key={front.file.path} path={front.file.path} frame={frontFrame} visible={visible} className="max-w-xl" />
            {/* A failure has buttons beside its words: the narrow width stacks them three rows high. */}
            <OfficeNote path={front.file.path} state={saveState} className={saveState.noteFailed ? 'max-w-xl' : 'max-w-xs'} />
            {/* Saving is automatic, so this only confirms it — or gives main's reason with Retry. */}
            {saveState.phase === 'failed'
              ? <OfficeSaveFailed
                  // Keyed: one document's "couldn't copy" must not show on the next tab.
                  key={front.file.path}
                  path={front.file.path}
                  className="max-w-xl"
                  message={saveState.message ?? "Office couldn't save this file."}
                  frame={frontFrame}
                  visible={visible}
                  retry={!saveState.keptAfterRestore}
                  onCloseWithoutSaving={() => closeDoc(front.file.path)}
                />
              : (saveState.phase !== 'saved' || saveState.copiedTo || drawn.get(front.file.path))
                && <span className="text-2xs text-fg-muted">{saveLabel(saveState)}</span>}
            <Button variant="ghost" size="sm" onClick={() => showVersions(front.file)} disabled={copying}>
              <HistoryGlyph />
              Versions
            </Button>
          </div>
        )}
      </div>

      <div className="relative flex-1 min-h-0">
        {active === HOME_TAB && (
          <OfficeHome
            load={load}
            project={shownProject}
            onRetry={reloadStatus}
            onCreate={create}
            onPick={pick}
            onOpen={openDoc}
            onChanged={reloadStatus}
            onAsked={onAsked}
            actionError={actionError && (
              actionError.general
                ? <ErrorState
                    variant="inline"
                    message={actionError.message}
                    onRetry={actionError.retry}
                    onReportBug={() => setReportContext({ surface: 'Office', error: actionError.message })}
                    onDiagnose={() => setReportContext({ surface: 'Office', error: actionError.message, diagnose: true })}
                  />
                : <ErrorState variant="inline" message={actionError.message} onRetry={actionError.retry} />
            )}
          />
        )}
        {/* Awake documents stay mounted (hidden ones sit idle) so switching is instant; an asleep
            one is not mounted. Not gated on the status load: a failed or reloading status must
            never unmount an editor with unsaved work. */}
        {docs.filter((d) => !d.asleep).map((d) => (
          <EditorFrame
            key={d.file.path}
            ref={(h) => { if (h) frames.current.set(d.file.path, h); else frames.current.delete(d.file.path); }}
            file={d.file}
            hidden={d.closing || d.file.path !== active}
            // No photo mark while hidden. `-comments`: shoot opened the comments panel.
            screen={visible ? `office/${d.file.kind}${officeCommentsPreview() ? '-comments' : ''}` : undefined}
            closing={d.closing}
            onOpenChange={(open) => setDrawn((m) => new Map(m).set(d.file.path, open))}
            onClosed={() => finishClose(d.file.path)}
            onCloseFailed={() => {
              // The tab comes back marked failed; if the page is hidden, say so outside it.
              cancelClose(d.file.path);
              if (!visible) noteCloseFailedWhileHidden(d.file.path);
            }}
            onSwitchTo={(copyPath, folder) => {
              replaceDoc(d.file.path, officeFileFor(copyPath));
              markCopied(copyPath, folder);
            }}
          />
        ))}
      </div>

      {/* Only while on view: a mounted dialog would otherwise show over chat and hold Escape. */}
      {/* Stays mounted while hidden (holding no Escape), so a restore under way finishes. */}
      <VersionsDialog file={versionsFor} shown={visible} onClose={() => showVersions(null)} />
      {/* Report bug / Diagnose for a New or Open that failed for an unknown reason. */}
      <BugReportPopup open={visible && !!reportContext} onClose={() => setReportContext(null)} context={reportContext ?? undefined} />
    </div>
  );
}

// Exported for its test. 'unsaved' (waiting for autosave) reads "Edited": "Saving…" for up to
// 20 s looked stuck.
export function saveLabel(s: OfficeSaveState): string {
  if (s.phase === 'unsaved') return 'Edited';
  if (s.phase !== 'saved') return 'Saving…';
  // After "Save a copy…", say where it went — the folder's name only, never a full path.
  return s.copiedTo ? `Saved a copy to ${s.copiedTo} — now editing the copy.` : 'Saved';
}

function OfficeHome({ load, project, actionError, onRetry, onCreate, onPick, onOpen, onChanged, onAsked }: {
  load: StatusLoad; project: OfficeStatus['project']; actionError: React.ReactNode;
  onRetry: () => void; onCreate: (k: OfficeKind) => void; onPick: () => void; onOpen: (f: OfficeFile) => void;
  /** A row's action changed the lists (renamed, copied, removed from Recent): ask main again. */
  onChanged: () => void;
  onAsked?: () => void;
}) {
  // Photo-only states (shoot's office/home#search, #all, #rename): the workbench opens them by URL.
  const preview = isWorkbenchDocument() ? new URLSearchParams(location.search).get('officeHome') : null;
  // Here, not in OfficeView: a keystroke then redraws only this list, not the editors.
  const [query, setQuery] = useState(preview === 'search' ? 'garden' : '');
  const [showAll, setShowAll] = useState(false);
  // What the last row action failed with (rename's own refusals show under the name instead).
  const [rowError, setRowError] = useState<{ message: string; retry: () => void } | null>(null);
  const actions = useRowActions(onOpen, onChanged, setRowError, onAsked);
  const recentActions = useMemo<OfficeRowActions>(() => ({ ...actions, forget: (f) => void forgetRecent(f, onChanged, setRowError) }), [actions, onChanged]);

  if (load.state === 'failed') return <div className="p-6 max-w-xl mx-auto"><ErrorState message="Office could not be started." onRetry={onRetry} /></div>;
  // Specific and certain, and no Retry: nothing the person can do here changes it.
  if (load.state === 'unavailable') return <div className="p-6 max-w-xl mx-auto"><EmptyState message="This copy of YouCoded doesn't include Office." /></div>;
  // Home is drawn while Recent loads: New and "Browse files" need no list.
  const recent = load.state === 'ready' ? load.status.recent : null;
  const projectFiles = (project?.files ?? []).filter((f) => !recent?.some((r) => r.path === f.path));
  // Filters what is already here by name; nothing is fetched.
  const q = query.trim().toLowerCase();
  const matches = (f: OfficeFile) => !q || f.name.toLowerCase().includes(q);
  const recentShown = (recent ?? []).filter(matches);
  const projectMatches = projectFiles.filter(matches);
  // A cut list says so ("Show all"); a search shows every match.
  const projectShown = showAll || q ? projectMatches : projectMatches.slice(0, PROJECT_FIRST);
  const hidden = projectMatches.length - projectShown.length;
  const nothingMatches = !!q && recent !== null && recentShown.length === 0 && projectMatches.length === 0;
  const hasFiles = (recent?.length ?? 0) + projectFiles.length > 0;
  return (
    <div className="scroll-mask absolute inset-0 overflow-y-auto">
      {/* Photo-only: a first run (nothing recent) is its own screen, named without '#' so a deck can link its picture. */}
      {recent && <ScreenMark name={recent.length === 0 ? 'office/first-run' : 'office/home'} />}
      <div className="w-full max-w-4xl mx-auto px-4 py-6 flex flex-col gap-7">
        {actionError}
        <section className="flex flex-col gap-3">
          <Eyebrow>New</Eyebrow>
          <div className="grid gap-3 grid-cols-1 sm:grid-cols-3">
            {(['document', 'spreadsheet', 'presentation'] as const).map((k) => (
              <NewCard key={k} kind={k} onClick={() => onCreate(k)} />
            ))}
          </div>
        </section>

        <section className="flex flex-col gap-2">
          <div className="flex items-center gap-3">
            <Eyebrow>Recent</Eyebrow>
            <div className="flex-1" />
            {/* Browse files, search to its right. */}
            <Button variant="secondary" size="sm" onClick={onPick}><MenuIcon name="folder" />Browse files</Button>
            {/* Only once there is something to search (an empty Home has nothing to narrow). */}
            {hasFiles && (
              <SearchFilterPill value={query} onChange={setQuery} placeholder="Search files" inputAriaLabel="Search your Office files" className="w-56 max-sm:w-40" />
            )}
          </div>
          {rowError && <ErrorState variant="inline" message={rowError.message} onRetry={rowError.retry} />}
          {recent === null
            ? <LoadingState what="Recent" variant="inline" />
            : recent.length === 0
            ? <EmptyState message="Files you open in Office will show up here." />
            : nothingMatches
            ? <EmptyState message={`No files match “${query.trim()}”.`} />
            : recentShown.length === 0 && q
            ? <div className="px-2 text-xs text-fg-muted">No recent files match.</div>
            : <FileList files={recentShown} verb="Opened" actions={recentActions} preview={preview} />}
        </section>

        {/* A file already under Recent is not repeated here. */}
        {project && (projectShown.length > 0 || (!q && project.partial)) && (
          <section className="flex flex-col gap-2">
            <Eyebrow>In {project.name}</Eyebrow>
            {projectShown.length > 0 && <FileList files={projectShown} verb="Changed" actions={actions} />}
            {project.partial && (
              <div className="px-2 text-xs text-fg-muted">
                {project.partial === 'reading' ? 'Still looking for more files…' : 'This project is large, so only some of its files are listed.'}
              </div>
            )}
            {hidden > 0 && (
              <div className="px-1">
                <Button variant="ghost" size="sm" onClick={() => setShowAll(true)}>Show all {projectMatches.length}</Button>
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

/** Project files shown before "Show all". */
const PROJECT_FIRST = 12;

/** The row actions, one stable object (memoised rows). Through main: the renderer touches no disk. */
type SetRowError = (e: { message: string; retry: () => void } | null) => void;
function useRowActions(onOpen: (f: OfficeFile) => void, onChanged: () => void, setError: SetRowError, onAsked?: () => void): OfficeRowActions {
  // A ref: the host's callback is new each render, and the rows are memoised.
  const asked = useRef(onAsked);
  asked.current = onAsked;
  const canAsk = !!onAsked;
  const rename = useCallback(async (f: OfficeFile, newName: string): Promise<string | null> => {
    try {
      // Main refuses to rename a file Office has open: save, close, wait until gone, rename, then
      // put the tab back in its ORIGINAL spot, under the old name if the rename failed.
      const place = tabPlace(f.path);
      // Main counts a file panel's editor as open too, and there is no tab here to close.
      if (!place && heldInline(f.path)) return 'Finish editing this file in the chat’s file panel first, then rename it.';
      if (place) {
        const saved = await flushOffice(f.path);
        if (!saved.ok) return "Your latest changes couldn't be saved, so the file wasn't renamed.";
        closeDoc(f.path);
        await whenDocGone(f.path);
      }
      let result: Awaited<ReturnType<NonNullable<OfficeBridge['rename']>>> | undefined;
      try {
        result = await officeBridge()?.rename?.(f.path, newName);
      } finally {
        if (place) putDocBack(f.path, result?.ok ? result.file : f, place);
      }
      if (!result) return "Office couldn't rename this file.";
      if (!result.ok) return result.message;
      onChanged();
      return null;
    } catch {
      return "Office couldn't rename this file.";
    }
  }, [onChanged]);
  const duplicate = useCallback(function dup(f: OfficeFile) {
    setError(null);
    const failed = (message: string) => setError({ message, retry: () => dup(f) });
    void (async () => {
      // Main copies what is on disk, so typing not yet autosaved goes there first (as rename does).
      if (!(await flushOfficeSpellings(f.path)).ok) { failed("Your latest changes couldn't be saved, so no copy was made."); return; }
      const r = await officeBridge()?.duplicate?.(f.path);
      if (!r) failed("Office couldn't make a copy of this file."); else if (!r.ok) failed(r.message); else onChanged();
    })().catch(() => failed("Office couldn't make a copy of this file."));
  }, [onChanged, setError]);
  const ask = useMemo(() => (canAsk ? (f: OfficeFile) => { askAbout(f); asked.current?.(); } : undefined), [canAsk]);
  return useMemo(() => ({ open: onOpen, rename, duplicate, ask }), [onOpen, rename, duplicate, ask]);
}

async function forgetRecent(f: OfficeFile, onChanged: () => void, setError: SetRowError): Promise<void> {
  setError(null);
  try {
    await officeBridge()?.forgetRecent?.(f.path);
    onChanged();
  } catch {
    setError({ message: "Office couldn't remove this file from Recent.", retry: () => void forgetRecent(f, onChanged, setError) });
  }
}

// The shared small label (not spaced capitals).
function Eyebrow({ children }: { children: React.ReactNode }) {
  return <SectionLabel className="px-1">{children}</SectionLabel>;
}

const NEW_HINT: Record<OfficeKind, string> = {
  document: 'A blank Word file',
  spreadsheet: 'A blank Excel file',
  presentation: 'A blank PowerPoint file',
};

function NewCard({ kind, onClick }: { kind: OfficeKind; onClick: () => void }) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!e.repeat) onClick(); } }}
      // card-raised: it sits in the Pages grid.
      className="bg-panel border border-edge rounded-lg p-4 flex items-center gap-3 cursor-pointer card-interactive card-raised focus:outline-none focus-visible:ring-2 focus-visible:ring-accent select-none"
    >
      <span className="shrink-0 w-9 h-9 rounded-md bg-inset border border-edge-dim flex items-center justify-center text-fg-2">
        <OfficeKindGlyph kind={kind} className="w-5 h-5" />
      </span>
      <div className="min-w-0">
        <div className="text-sm font-medium text-fg">{KIND_LABEL[kind]}</div>
        <div className="text-xs text-fg-muted">{NEW_HINT[kind]}</div>
      </div>
    </div>
  );
}

/** Files rows (guide G-17: icon · name · meta), each with its own actions (OfficeFileList.tsx).
 *  Short lists — Recent keeps 12, the project list at most 50 — so no chunked reveal is needed. */
function FileList({ files, verb, actions, preview = null }: { files: readonly OfficeFile[]; verb: string; actions: OfficeRowActions; preview?: string | null }) {
  return (
    <div className="flex flex-col">
      {files.map((f, i) => (
        <OfficeFileRow key={f.path} f={f} verb={verb} when={relative(f.at)} actions={actions} startRenaming={preview === 'rename' && i === 0} startMenu={preview === 'menu' && i === 0} pointed={preview === 'hover' && i === 0} />
      ))}
    </div>
  );
}

const REASON: Record<OfficeVersion['reason'], string> = {
  opened: 'When you opened it',
  autosave: 'Saved while you worked',
  'before-restore': 'Kept before a restore',
  assistant: 'Before the assistant changed it',
};

const RESTORE_FAILED = "Office couldn't restore this version.";

function VersionsDialog({ file, shown, onClose }: { file: OfficeFile | null; shown: boolean; onClose: () => void }) {
  const [versions, setVersions] = useState<OfficeVersion[] | null>(null);
  // Unreadable list: offer Retry, never "no versions", which reads as the copies being gone.
  const [listFailed, setListFailed] = useState(false);
  // The version being restored (its button waits), and a restore's failure with what to retry.
  const [restoring, setRestoring] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ message: string; version: OfficeVersion } | null>(null);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    setVersions(null);
    setListFailed(false);
    setFailed(null);
    if (!file) return;
    let current = true;
    officeBridge()?.versions(file.path).then(
      (list) => { if (current) setVersions(list); },
      () => { if (current) setListFailed(true); },
    );
    return () => { current = false; };
  }, [file, asked]);
  // Save first, so unwritten typing lands in the "Kept before a restore" copy. If it cannot be
  // saved, nothing is restored.
  const restore = async (v: OfficeVersion) => {
    if (!file || restoring) return;
    setRestoring(v.id);
    setFailed(null);
    try {
      const saved = await flushOffice(file.path);
      if (!saved.ok) { setFailed({ message: "Your latest changes couldn't be saved, so nothing was restored.", version: v }); return; }
      const r = await (officeBridge()?.restore(file.path, v.id) ?? Promise.resolve({ ok: false as const, message: RESTORE_FAILED }))
        .catch(() => ({ ok: false as const, message: RESTORE_FAILED }));
      if (r.ok) { onClose(); return; }
      setFailed({ message: r.message, version: v });
    } finally {
      setRestoring(null);
    }
  };
  return (
    // busy while restoring, so nothing is typed between the save and the restore.
    <Dialog open={file !== null && shown} onClose={onClose} busy={restoring !== null} title="Versions" subtitle={file?.name} size="panel" screen="office/versions">
      {/* One unlabelled card holds the explanation and the copies (a label would repeat the title). */}
      {failed && <ErrorState message={failed.message} onRetry={() => void restore(failed.version)} />}
      <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
      <p className="text-xs text-fg-muted">
        Office saves as you work and keeps a copy every few minutes. Restoring one keeps your current version too.
      </p>
      {listFailed && <ErrorState message="Office couldn't load the versions of this file." onRetry={() => setAsked((n) => n + 1)} />}
      {versions === null && !listFailed && <LoadingState what="versions" />}
      {versions && versions.length === 0 && <EmptyState message="No earlier versions yet." />}
      {versions && versions.length > 0 && (
        <div className="flex flex-col">
          <div className="flex items-center gap-3 h-11 px-2">
            <div className="min-w-0 flex-1">
              <div className="text-sm text-fg">Now</div>
              <div className="text-2xs text-fg-muted">The version you are editing</div>
            </div>
          </div>
          {versions.map((v) => (
            <div key={v.id} className="flex items-center gap-3 h-11 px-2 rounded-md hover:bg-inset">
              <div className="min-w-0 flex-1">
                <div className="text-sm text-fg">{formatVersionTime(v.at)}</div>
                <div className="text-2xs text-fg-muted">{REASON[v.reason]}</div>
              </div>
              <Button variant="secondary" size="sm" onClick={() => void restore(v)} disabled={restoring !== null}>
                {restoring === v.id ? 'Restoring…' : 'Restore'}
              </Button>
            </div>
          ))}
        </div>
      )}
      </div>
    </Dialog>
  );
}


function relative(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const m = Math.floor(ms / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} d ago`;
  return new Date(iso).toLocaleDateString();
}

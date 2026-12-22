// PageHost: the page view (list beside the framed page). The frame has the same sandbox as
// HTML previews (`allow-scripts allow-popups allow-forms`, never `allow-same-origin`), so a
// page cannot script the app. Its srcDoc is fixed at load; theme and data changes are posted
// in, so a page keeps its state. A pinned button opens a page "focused": same band, no list.
import WallpaperBackdrop from '../WallpaperBackdrop';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useArtifactSelector, useArtifactDispatch } from '../../state/ArtifactContext';
import { useDismissTop, useEscClose } from '../../hooks/use-esc-close';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { onePaneLayout } from '../../device';
import { isWorkbenchDocument, workbenchScreenFrame } from '../../workbench-mode';
import { Button, Callout, LoadingState, ErrorState, SectionLabel, Tooltip } from '../ui';
import { ON_INSET_CONTROL } from '../header/control-states';
import { ScreenBand } from '../ScreenBand';
import type { PageDocument, PageFetchRequest, PageFetchResult, PageHome, PageLoadFailure, PageProgramResult, PageSummary, PagesBridge, PlaidRequest, PlaidResult } from '../../../shared/pages-types';
import { MAX_PAGE_PROGRAM_INPUT, MAX_PAGE_SESSION_PROMPT, MAX_PINNED_PAGES, OFFICE_PAGE_ID, PAGE_CHATS_REFUSED, PAGE_PROGRAM_REFUSED, PAGE_SESSION_HIDDEN_CHARS, PAGE_SESSION_REFUSED } from '../../../shared/pages-types';
import { OfficeView } from '../office/OfficeView';
import { HOME_TAB, officeDocFor, previewOfficeComments, previewOfficeTabs, revealInline, selectTab, useOfficeTabs } from '../office/office-store';
import { OfficeAlerts } from '../office/OfficeAlerts';
import { PageGlyph, PagesIcon, PinGlyph } from './page-icons';
import { copyText } from '../context-menu/clipboard';
import { PagesEmptyCard } from './PagesEmptyCard';
import type { PageStartSessionRequest } from './PageCreateDialog';
import { usePages, setPagePinned, refreshPages } from './use-pages';
import { discardPageSave, flushPageSave, queuePageSave, retryPageSave, unsavedPageData, usePageSaveProblems, usePageSaveSuperseded, type SaveProblem } from './page-saves';
import { usePageSockets } from './use-page-sockets';
import { PAGE_EDGES_MESSAGE, PAGE_KIT_CSS } from './page-kit';
import { PageApproval, needsApproval } from './page-connections';
import { answerPageChats } from './page-chats';
import { PageFreshness } from './PageFreshness';
import { PageCodeChanged } from './PageCodeChanged';
import { usePaneGlass } from './use-pane-glass';
import {
  PAGE_DATA_MESSAGE, PAGE_DATA_SET_MESSAGE, PAGE_ESC_MESSAGE, PAGE_FETCH_MESSAGE, PAGE_FETCH_RESULT_MESSAGE,
  PAGE_CHATS_MESSAGE, PAGE_CHATS_RESULT_MESSAGE, PAGE_PROGRAM_MESSAGE, PAGE_PROGRAM_RESULT_MESSAGE,
  PAGE_PLAID_MESSAGE, PAGE_PLAID_RESULT_MESSAGE,
  PAGE_REFRESH_MESSAGE, PAGE_SESSION_START_MESSAGE, PAGE_SESSION_START_RESULT_MESSAGE, PAGE_THEME_MESSAGE, paneIsGlass, prepareHostedDocument, readThemeCss, watchThemeCss,
} from './page-theme';
import { useScreenOpen, ScreenMark } from '../../shoot-mode';

function pagesBridge(): PagesBridge | undefined {
  return (window as unknown as { claude?: { pages?: PagesBridge } }).claude?.pages;
}

/** A page's script wrote these: forward only a flat object of strings. */
function isSocketPlan(v: unknown): v is NonNullable<PageFetchRequest['socket']> {
  const o = v as { send?: unknown; until?: unknown; timeoutMs?: unknown } | null;
  return !!o && typeof o === 'object' && Array.isArray(o.send) && o.send.every((m) => typeof m === 'string')
    && typeof o.until === 'number' && (o.timeoutMs === undefined || typeof o.timeoutMs === 'number');
}

function isStringMap(v: unknown): v is Record<string, string> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'string');
}

/**
 * Where a page's conversation starts. A personal page may only suggest one of the person's
 * OWN project folders: a script wrote the suggestion, and an unknown folder (`/etc`, a
 * dotfile folder) must never be preselected.
 */
async function startFolderFor(home: PageHome, project: unknown): Promise<string | undefined> {
  if (home.kind === 'project') return home.path;
  if (typeof project !== 'string' || !project.trim()) return undefined;
  // Loose match for Windows paths; the answer is always the person's saved spelling.
  const trimSlash = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  try {
    const list = await (window as unknown as { claude?: { folders?: { list?: () => Promise<unknown> } } }).claude?.folders?.list?.();
    if (!Array.isArray(list)) return undefined;
    const want = trimSlash(project.trim());
    const hit = list.find((f) => typeof (f as { path?: unknown })?.path === 'string' && trimSlash((f as { path: string }).path) === want) as { path: string } | undefined;
    return hit?.path;
  } catch {
    // The list could not be read: the saved default is the safe start.
    return undefined;
  }
}


interface PageHostProps {
  settingsOpen: boolean;
  onToggleSettings: () => void;
  settingsBadge?: boolean;
  settingsDangerBadge?: boolean;
  onCreatePage: () => void;
  /** Current project folder, for Office's "In <project>" list and new files. */
  projectRoot?: string | null;
  /** App opens the new-session window; false = already open. Absent = refused. */
  onStartSession?: (req: PageStartSessionRequest) => boolean;
}

type Load =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ready'; page: PageDocument; doc: string }
  | { state: 'failed'; failure: PageLoadFailure };

export function PageHost({ settingsOpen, onToggleSettings, settingsBadge, settingsDangerBadge, onCreatePage, projectRoot = null, onStartSession }: PageHostProps) {
  const dispatch = useArtifactDispatch();
  const open = useArtifactSelector((s) => s.pageViewOpen);
  const pageId = useArtifactSelector((s) => s.openPageId);
  const pagesViewOpen = useArtifactSelector((s) => s.pagesViewOpen);
  const pageFocus = useArtifactSelector((s) => s.pageFocus);
  const narrow = useNarrowViewport();
  // WHY onePaneLayout, not width alone: a foldable's inner screen is wide but still a phone.
  const phoneLayout = onePaneLayout(narrow);
  // Phone: the list and the page are two full-width screens that slide between each other.
  const [phoneListOpen, setPhoneListOpen] = useState(true);
  const openPageId = pageId;
  // A page opened any other way (card, pinned button) must show over the list.
  useEffect(() => { setPhoneListOpen(openPageId === null); }, [openPageId]);
  const openFromRail = (id: string) => { dispatch({ type: 'PAGE_OPENED', pageId: id }); setPhoneListOpen(false); };
  // Also closes the library over this view.
  const backToChat = () => dispatch({ type: 'PAGE_VIEW_CLOSED' });
  const managePages = () => dispatch({ type: 'PAGES_VIEW_OPENED' });
  useEscClose(open && !pagesViewOpen && !settingsOpen, backToChat);
  // Esc pressed inside the frame is forwarded and dismisses whatever is on top, as the key would.
  const dismissTop = useDismissTop();
  const { pages, loaded, failed, pinnedTotal } = usePages();
  // Practice app only: `?openPage=<id>` opens that page at start.
  useEffect(() => {
    if (!isWorkbenchDocument()) return;
    const id = new URLSearchParams(location.search).get('openPage');
    if (id) dispatch({ type: 'PAGE_OPENED', pageId: id, focus: narrow });
  }, [dispatch, narrow]);
  // Photo-only: `shoot` opens a page by id, in the panel or focused.
  const pageIds = pages.map((p) => p.id);
  useScreenOpen('pages/page', (id) => { if (id) dispatch({ type: 'PAGE_OPENED', pageId: id }); }, pageIds);
  useScreenOpen('pages/focus', (id) => { if (id) dispatch({ type: 'PAGE_OPENED', pageId: id, focus: true }); }, pageIds);
  useScreenOpen('office/home', () => dispatch({ type: 'PAGE_OPENED', pageId: OFFICE_PAGE_ID }));
  useScreenOpen('office/first-run', () => dispatch({ type: 'PAGE_OPENED', pageId: OFFICE_PAGE_ID }));
  useScreenOpen('office/rename', () => dispatch({ type: 'PAGE_OPENED', pageId: OFFICE_PAGE_ID }));
  useScreenOpen('office/document', () => { void previewOfficeTabs(0); dispatch({ type: 'PAGE_OPENED', pageId: OFFICE_PAGE_ID, focus: true }); });
  useScreenOpen('office/spreadsheet', () => { void previewOfficeTabs(1); dispatch({ type: 'PAGE_OPENED', pageId: OFFICE_PAGE_ID, focus: true }); });
  useScreenOpen('office/presentation', () => { void previewOfficeTabs(2); dispatch({ type: 'PAGE_OPENED', pageId: OFFICE_PAGE_ID, focus: true }); });
  useScreenOpen('office/document-comments', () => { previewOfficeComments('document'); dispatch({ type: 'PAGE_OPENED', pageId: OFFICE_PAGE_ID, focus: true }); });
  useScreenOpen('office/spreadsheet-comments', () => { previewOfficeComments('spreadsheet'); dispatch({ type: 'PAGE_OPENED', pageId: OFFICE_PAGE_ID, focus: true }); });
  useScreenOpen('office/versions', () => { void previewOfficeTabs(0, true); dispatch({ type: 'PAGE_OPENED', pageId: OFFICE_PAGE_ID, focus: true }); });
  const summary = pages.find((p) => p.id === pageId) ?? null;
  // Office lists and pins like a page, but its body is OfficeView, not a framed document.
  const isOffice = pageId === OFFICE_PAGE_ID;
  const officeKept = useOfficeTabs().docs.length > 0;
  const ownPages = pages.filter((p) => p.home.kind !== 'builtin');
  const pinnedCount = pinnedTotal ?? pages.filter((p) => p.pinned).length; // hidden Office pins count too
  // Reload the frame when page.html was rewritten, not when the page saved its own data.
  const htmlStamp = summary?.htmlStamp ?? 0;

  // A change in the list's approvals means disk moved, so re-read the document. The gate
  // itself reads the loaded document, not this.
  const connSig = useMemo(
    // Addresses are included: allowing a new one must rebuild the document.
    () => (summary?.connections ?? []).map((c) => `${c.id}:${c.approved ? 1 : 0}${c.kind === 'device' ? `@${c.address}` : ''}`).join('|'),
    [summary],
  );

  // A page deleted while open: once a loaded, healthy list lacks the id, drop it. An unloaded
  // or failed list proves nothing.
  const openPageMissing = open && pageId !== null && loaded && !failed && !summary;
  useEffect(() => {
    if (openPageMissing) dispatch({ type: 'PAGE_CLOSED' });
  }, [openPageMissing, dispatch]);

  const [load, setLoad] = useState<Load>({ state: 'loading' });
  // Session-local; not persisted.
  const [railCollapsed, setRailCollapsed] = useState(false);
  // Only a confirmed first run (not loading or error) replaces the list. Office does not count.
  const emptyPages = pageId === null && load.state === 'idle' && loaded && !failed && ownPages.length === 0;
  const asideShown = open && !pageFocus && (!emptyPages || pages.some((p) => p.home.kind === 'builtin'));
  // Both panes are full width and slide together; absolute positioning would ignore the padding.
  const listOnTop = phoneLayout && asideShown && !emptyPages && (pageId === null || phoneListOpen);
  const phoneSlide = listOnTop || !asideShown ? 'translateX(0)' : 'translateX(calc(-100% - var(--frame-edge, 10px)))';
  const frameRef = useRef<HTMLIFrameElement>(null);
  // What the frame holds, to tell an outside change from the echo of its own save.
  const frameDataRef = useRef<string>('null');
  // Refs so the message handler need not re-register (which would flush a pending save).
  const loadedPageRef = useRef<PageDocument | null>(null);
  loadedPageRef.current = load.state === 'ready' ? load.page : null;
  const onStartSessionRef = useRef(onStartSession);
  onStartSessionRef.current = onStartSession;
  // See-through pane. The document build reads paneIsGlass() at that moment: a dependency
  // would reload the frame on a theme change.
  const glass = usePaneGlass(open);
  // Office gets the same frost, so no !isOffice.
  const seeThrough = glass;

  // The document is built once per open or rewrite; later theme changes go by postMessage.
  useEffect(() => {
    if (!open) return;
    void refreshPages();
    if (pageId === null || pageId === OFFICE_PAGE_ID) { setLoad({ state: 'idle' }); return; }
    let cancelled = false;
    setLoad({ state: 'loading' });
    const bridge = pagesBridge();
    if (!bridge) {
      setLoad({ state: 'failed', failure: { kind: 'unreadable', message: 'Pages are not available in this window.' } });
      return;
    }
    bridge.get(pageId).then((r) => {
      if (cancelled) return;
      if (r.ok) {
        const unsaved = unsavedPageData(pageId);
        const data = unsaved ? unsaved.data : r.page.data;
        try { frameDataRef.current = JSON.stringify(data ?? null); } catch { frameDataRef.current = 'null'; }
        const seeNow = paneIsGlass();
        // The document's policy is built from THIS page's connections.
        setLoad({ state: 'ready', page: r.page, doc: prepareHostedDocument(r.page.html, readThemeCss(document.documentElement, seeNow), PAGE_KIT_CSS, data, r.page.connections ?? [], seeNow) });
      } else setLoad({ state: 'failed', failure: r.failure });
    }, () => {
      if (!cancelled) setLoad({ state: 'failed', failure: { kind: 'unreadable', message: 'The page could not be read.' } });
    });
    return () => { cancelled = true; };
  }, [open, pageId, htmlStamp, connSig]);

  // Messages from the page. Only THIS frame is heard (every sandboxed frame has origin
  // 'null', so check e.source). Saves are queued in page-saves. Fetches go to pages.fetch,
  // which checks approvals; the renderer never holds the credential, and only known fields pass.
  useEffect(() => {
    if (load.state !== 'ready' || pageId === null) return;
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frameRef.current?.contentWindow) return;
      const d = e.data as { type?: unknown; data?: unknown; id?: unknown; url?: unknown; method?: unknown; headers?: unknown; body?: unknown; as?: unknown; socket?: unknown; request?: unknown; top?: unknown; bottom?: unknown } | null;
      if (!d) return;
      // The page reports which edges hide more; the fade is written straight to the element.
      if (d.type === PAGE_EDGES_MESSAGE) {
        const f = frameRef.current;
        if (f) { f.dataset.fadeTop = String(d.top === true); f.dataset.fadeBottom = String(d.bottom === true); }
        return;
      }
      if (d.type === PAGE_ESC_MESSAGE) { dismissTop(); return; }
      if (d.type === PAGE_SESSION_START_MESSAGE) {
        // Checked HERE, not trusted from the bootstrap (page code can post this itself): needs an
        // approved `session` line and a sane message.
        if (typeof d.id !== 'string') return;
        const id = d.id;
        const source = e.source as Window;
        const answer = (ok: boolean, reason?: string) => {
          try { source.postMessage({ type: PAGE_SESSION_START_RESULT_MESSAGE, id, result: ok ? { ok } : { ok, reason } }, '*'); } catch { /* the frame went away */ }
        };
        const approvedOn = (p: PageDocument | null) => !!p?.connections?.some((c) => c.kind === 'session' && c.approved);
        const page = loadedPageRef.current;
        const start = onStartSessionRef.current;
        const prompt = (d as { prompt?: unknown }).prompt;
        if (!page || !start || !approvedOn(page)) { answer(false, PAGE_SESSION_REFUSED.notAllowed); return; }
        // WHY a fresh click inside THIS page: the frame's activation cannot be read, but a click in
        // it activates this window AND leaves the frame focused. A timer has no activation; a reopen
        // after Cancel has no focus. Checked before the await: activation lasts seconds.
        const ua = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
        if (!ua?.isActive || document.activeElement !== frameRef.current) { answer(false, PAGE_SESSION_REFUSED.noClick); return; }
        if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PAGE_SESSION_PROMPT) { answer(false, PAGE_SESSION_REFUSED.badMessage); return; }
        // Hidden characters would reach the model unseen.
        if (PAGE_SESSION_HIDDEN_CHARS.test(prompt)) { answer(false, PAGE_SESSION_REFUSED.hidden); return; }
        void startFolderFor(page.home, (d as { project?: unknown }).project).then((cwd) => {
          // The page or its session line may have gone during the await: ask again.
          const now = loadedPageRef.current;
          if (now?.id !== page.id || !approvedOn(now)) { answer(false, PAGE_SESSION_REFUSED.closed); return; }
          const opened = onStartSessionRef.current?.({ prompt, cwd, pageName: page.name }) === true;
          answer(opened, opened ? undefined : PAGE_SESSION_REFUSED.alreadyOpen);
        });
        return;
      }
      if (d.type === PAGE_CHATS_MESSAGE) {
        // Checked here, not trusted from the bootstrap. page-chats.ts reads the approval from the
        // LOADED document and applies the same click test to Resume.
        if (typeof d.id !== 'string') return;
        const id = d.id;
        const source = e.source as Window;
        const answer = (result: unknown) => {
          try { source.postMessage({ type: PAGE_CHATS_RESULT_MESSAGE, id, result }, '*'); } catch { /* the frame went away */ }
        };
        void answerPageChats(d.request, {
          page: () => loadedPageRef.current,
          clicked: () => {
            const ua = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
            return !!ua?.isActive && document.activeElement === frameRef.current;
          },
        }).then(answer, () => answer({ ok: false, reason: PAGE_CHATS_REFUSED.unavailable }));
        return;
      }
      if (d.type === PAGE_PROGRAM_MESSAGE) {
        // Needs an approved `program` line; main re-checks the approval and the file on disk.
        if (typeof d.id !== 'string') return;
        const id = d.id;
        const source = e.source as Window;
        const answer = (result: PageProgramResult) => {
          try { source.postMessage({ type: PAGE_PROGRAM_RESULT_MESSAGE, id, result }, '*'); } catch { /* the frame went away */ }
        };
        const file = (d as { file?: unknown }).file;
        const input = (d as { input?: unknown }).input;
        const approvedFor = (p: PageDocument | null) => !!p?.connections?.some((c) => c.kind === 'program' && c.approved && c.file === file);
        const page = loadedPageRef.current;
        if (typeof file !== 'string' || !page || !approvedFor(page)) { answer({ ok: false, reason: PAGE_PROGRAM_REFUSED.notAllowed }); return; }
        // Cheap first cut; main measures bytes.
        if (typeof input !== 'string' || input.length > MAX_PAGE_PROGRAM_INPUT) { answer({ ok: false, reason: PAGE_PROGRAM_REFUSED.badRequest }); return; }
        const bridge = pagesBridge();
        if (!bridge?.runProgram) { answer({ ok: false, reason: PAGE_PROGRAM_REFUSED.unsupported }); return; }
        bridge.runProgram(pageId, file, input).then((r) => {
          answer(loadedPageRef.current?.id === page.id && approvedFor(loadedPageRef.current) ? r : { ok: false, reason: PAGE_PROGRAM_REFUSED.closed });
        }, () => answer({ ok: false, reason: 'The program could not be run.' }));
        return;
      }
      if (d.type === PAGE_PLAID_MESSAGE) {
        // Passed through as-is; main keeps only the shapes it knows (plaid.ts).
        if (typeof d.id !== 'string') return;
        const id = d.id;
        const source = e.source as Window;
        const answer = (result: PlaidResult) => {
          try { source.postMessage({ type: PAGE_PLAID_RESULT_MESSAGE, id, result }, '*'); } catch { /* the frame went away */ }
        };
        const bridge = pagesBridge();
        const op = (d.request as { op?: PlaidRequest['op'] } | null)?.op ?? 'status';
        if (!bridge?.plaid) { answer({ ok: false, op, code: 'UNSUPPORTED', message: 'Bank connections work in YouCoded on your computer only.' }); return; }
        bridge.plaid(pageId, d.request as PlaidRequest).then(answer, () => {
          answer({ ok: false, op, code: 'UNKNOWN', message: 'The bank request could not be completed.' });
        });
        return;
      }
      if (d.type === PAGE_FETCH_MESSAGE) {
        if (typeof d.id !== 'string') return;
        const id = d.id;
        const source = e.source as Window;
        const answer = (result: PageFetchResult) => {
          try { source.postMessage({ type: PAGE_FETCH_RESULT_MESSAGE, id, result }, '*'); } catch { /* the frame went away */ }
        };
        const bridge = pagesBridge();
        if (!bridge?.fetch) {
          // This window has no such channel (older host, or unsupported platform).
          answer({ ok: false, reason: 'unsupported', message: 'This window cannot make requests for pages.' });
          return;
        }
        const req: PageFetchRequest = {
          url: typeof d.url === 'string' ? d.url : '',
          ...(typeof d.method === 'string' ? { method: d.method } : {}),
          ...(isStringMap(d.headers) ? { headers: d.headers } : {}),
          ...(typeof d.body === 'string' ? { body: d.body } : {}),
          ...(d.as === 'picture' ? { as: 'picture' as const } : d.as === 'video' ? { as: 'video' as const } : {}),
          // Shape-checked here; main checks everything that matters.
          ...(isSocketPlan(d.socket) ? { socket: d.socket } : {}),
        };
        bridge.fetch(pageId, req).then(answer, () => {
          answer({ ok: false, reason: 'network', message: 'The request could not be completed.' });
        });
        return;
      }
      if (d.type !== PAGE_DATA_SET_MESSAGE) return;
      let json = '';
      try { json = JSON.stringify(d.data ?? null); } catch { return; }
      frameDataRef.current = json;
      queuePageSave(pageId, loadedPageRef.current?.name ?? pageId, d.data ?? null, json);
    };
    window.addEventListener('message', onMessage);
    return () => { window.removeEventListener('message', onMessage); flushPageSave(pageId); };
  }, [load.state, pageId, dismissTop]);

  const supersededSaves = usePageSaveSuperseded();
  // The data can change under the page (another window, sync). Post it in ONLY when it differs
  // from what the frame holds, so the page's own save never loops.
  useEffect(() => {
    if (load.state !== 'ready' || pageId === null) return;
    // An unsaved edit means disk is older than the frame: posting it would undo the screen.
    if (unsavedPageData(pageId)) return;
    const bridge = pagesBridge();
    if (!bridge) return;
    let cancelled = false;
    bridge.get(pageId).then((r) => {
      if (cancelled || !r.ok || unsavedPageData(pageId)) return;
      let json = '';
      try { json = JSON.stringify(r.page.data ?? null); } catch { return; }
      if (json === frameDataRef.current) return;
      frameDataRef.current = json;
      frameRef.current?.contentWindow?.postMessage({ type: PAGE_DATA_MESSAGE, data: r.page.data ?? null }, '*');
    }, () => { /* the next broadcast tries again */ });
    return () => { cancelled = true; };
  }, [pages, load.state, pageId, supersededSaves]);

  useEffect(() => {
    if (load.state !== 'ready') return;
    return watchThemeCss((css, see) => {
      frameRef.current?.contentWindow?.postMessage({ type: PAGE_THEME_MESSAGE, css, seeThrough: see }, '*');
    });
  }, [load.state]);

  const title = useMemo(() => summary?.name ?? (load.state === 'ready' ? load.page.name : ''), [summary, load]);
  // The gate reads the LOADED document, never the list summary, which can be a moment stale.
  // (`loaded` elsewhere means "the list has arrived".)
  const loadedPage = load.state === 'ready' ? load.page : null;
  const saveProblems = usePageSaveProblems();
  const saveProblem = saveProblems.find((p) => p.pageId === pageId) ?? saveProblems[0];
  const awaitingApproval = needsApproval(loadedPage ?? summary);
  // Closing a page stops its approved program.
  const runsPrograms = open && load.state === 'ready' && !awaitingApproval && !!loadedPage?.connections?.some((c) => c.kind === 'program' && c.approved);
  const programFrame = load.state === 'ready' ? load.doc : null;
  useEffect(() => {
    if (!runsPrograms || pageId === null) return;
    const stopFor = pageId;
    return () => { void pagesBridge()?.stopPrograms?.(stopFor)?.catch?.(() => { /* the program ends with its window anyway */ }); };
  }, [runsPrograms, pageId, programFrame]);
  // Live sockets last only as long as this frame.
  usePageSockets(frameRef, pageId, open && load.state === 'ready' && !awaitingApproval, load.state === 'ready' ? load.doc : null, pagesBridge);
  const askPageToRefresh = () => {
    frameRef.current?.contentWindow?.postMessage({ type: PAGE_REFRESH_MESSAGE }, '*');
  };
  // Stay mounted, hidden, while Office has documents open: unmounting an editor inside its
  // autosave window loses the last changes.
  const reviewOffice = (path: string) => {
    if (!officeDocFor(path) && revealInline(path)) return;
    // A closed tab whose save failed opens Office on Home, where Recent has it.
    selectTab(officeDocFor(path) ? path : HOME_TAB); dispatch({ type: 'PAGE_OPENED', pageId: OFFICE_PAGE_ID, focus: true });
  };
  // Alerts stay mounted: a close or quit can ask while no page is open.
  if (!open && !officeKept) return <OfficeAlerts onReview={reviewOffice} />;

  const builtin = pages.filter((p) => p.home.kind === 'builtin');
  const personal = pages.filter((p) => p.home.kind === 'personal');
  const byProject = new Map<string, PageSummary[]>();
  for (const p of pages) {
    if (p.home.kind !== 'project') continue;
    const list = byProject.get(p.home.name) ?? [];
    list.push(p);
    byProject.set(p.home.name, list);
  }

  return (
    // z-40: below the Settings drawer's click-outside backdrop, so Settings can be closed.
    // Kept-for-Office is invisible, NOT display:none (an editor laid out at zero size comes back
    // blank), and inert.
    <>
    <OfficeAlerts onReview={reviewOffice} />
    <div className={`screen-view fixed inset-0 bg-panel z-40 flex flex-col${phoneLayout ? ' phone-page' : ''} ${open ? '' : 'invisible pointer-events-none'}`} aria-hidden={open ? undefined : true} inert={!open} data-screen-frame={workbenchScreenFrame()}>
      {open && phoneLayout && <WallpaperBackdrop />}
      {open && <ScreenBand
        settingsOpen={settingsOpen}
        onToggleSettings={onToggleSettings}
        settingsBadge={settingsBadge}
        settingsDangerBadge={settingsDangerBadge}
        active={pageFocus ? null : 'pages'}
        onBack={backToChat}
        // The phone's list ↔ page switch lives in the band so it never covers page content.
        extra={phoneLayout && asideShown && pageId !== null ? (
          <div className="bg-inset rounded-md p-0.5">
            <Tooltip text={listOnTop ? 'Show the page' : 'Show the page list'} placement="bottom">
              <button type="button" aria-label={listOnTop ? 'Show the page' : 'Show the page list'} aria-pressed={listOnTop}
                onClick={() => setPhoneListOpen(!listOnTop)}
                className={`px-2 py-1 rounded-[var(--radius-toggle)] transition-colors flex items-center ${listOnTop ? 'bg-accent text-on-accent' : ON_INSET_CONTROL}`}>
                <RailToggleGlyph collapsed={!listOnTop} />
              </button>
            </Tooltip>
          </div>
        ) : undefined}
        icon={summary ? <PageGlyph icon={summary.icon} customIcon={summary.customIcon} className="w-4 h-4" /> : <PagesIcon className="w-4 h-4" />}
        title={<>
          <span className="truncate">{title || 'Pages'}</span>
          {/* Freshness is the app's, not the page's: the app made the request. */}
          {summary && !awaitingApproval && <PageFreshness page={summary} onRefresh={askPageToRefresh} />}
          {summary && !awaitingApproval && <PageCodeChanged page={summary} />}
        </>}
      />}

      {/* paddingTop: overflow-hidden would clip the panes' top outline on a phone. Inline because
          the unlayered `.screen-body { padding }` beats a Tailwind `pt-px`. */}
      <div data-tab-push className={`screen-body flex-1 min-h-0 flex${phoneLayout ? ' relative overflow-hidden' : ''}`}
        style={phoneLayout ? { paddingTop: 1 } : undefined}>
        {/* With Office built in there is always something to list, so it stays beside the first-run card. */}
        {open && !pageFocus && (!emptyPages || builtin.length > 0) && (
        <aside inert={phoneLayout && !listOnTop} aria-hidden={phoneLayout && !listOnTop ? true : undefined}
          className={`screen-pane screen-pane--panel ${phoneLayout ? 'w-full shrink-0 transition-transform duration-300 motion-reduce:transition-none' : railCollapsed ? 'w-12 shrink-0' : 'w-60 shrink-0'} ${phoneLayout ? '' : 'relative'} flex flex-col select-none rounded-xl bg-canvas overflow-hidden${seeThrough ? ' panel-glass' : ''}`}
          style={phoneLayout ? { transform: phoneSlide } : undefined}>
          {/* Photo-only: on a phone the list is the screen, so the view's mark lives on it. */}
          {listOnTop && load.state === 'idle' && loaded && !failed && <ScreenMark name="pages" />}
          {/* Phone: a full-width screen that slides away, `inert` once gone. Desktop: folds to a rail. */}
          {!phoneLayout && (
          <div className={!phoneLayout && railCollapsed ? 'flex items-center justify-center px-2 pt-2' : 'absolute top-3 right-3 z-10'}>
            <Tooltip text={railCollapsed ? 'Show the page list' : 'Hide the page list'} placement="bottom">
              <Button size="icon-sm" variant="ghost" aria-label={railCollapsed ? 'Show the page list' : 'Hide the page list'}
                aria-expanded={!railCollapsed}
                onClick={() => setRailCollapsed((c) => !c)} className="w-7 h-7">
                <RailToggleGlyph collapsed={railCollapsed} />
              </Button>
            </Tooltip>
          </div>
          )}
          {!phoneLayout && railCollapsed ? (
            <div className="scroll-mask flex-1 overflow-y-auto flex flex-col items-center gap-1 py-1">
              {[...builtin, ...personal, ...[...byProject.values()].flat()].map((p) => (
                <Tooltip key={p.id} text={p.name} placement="bottom">
                  <Button size="icon-sm" variant="ghost" aria-label={`Open ${p.name}`} aria-current={p.id === pageId ? 'page' : undefined}
                    onClick={() => openFromRail(p.id)} className={`w-8 h-8 ${p.id === pageId ? 'bg-inset' : ''}`}>
                    <PageGlyph icon={p.icon} customIcon={p.customIcon} className="w-4 h-4" />
                  </Button>
                </Tooltip>
              ))}
            </div>
          ) : (<>
          <div className="scroll-mask flex-1 overflow-y-auto p-2">
            {builtin.length > 0 && (
              <RailGroup label="Built in">
                {builtin.map((p) => (
                  <RailRow key={p.id} page={p} current={p.id === pageId} pinFull={pinnedCount >= MAX_PINNED_PAGES}
                    onOpen={() => openFromRail(p.id)} />
                ))}
              </RailGroup>
            )}
            {personal.length > 0 && (
              <RailGroup label="Personal">
                {personal.map((p) => (
                  <RailRow key={p.id} page={p} current={p.id === pageId} pinFull={pinnedCount >= MAX_PINNED_PAGES}
                    onOpen={() => openFromRail(p.id)} />
                ))}
              </RailGroup>
            )}
            {[...byProject.entries()].map(([name, list]) => (
              <RailGroup key={name} label={name}>
                {list.map((p) => (
                  <RailRow key={p.id} page={p} current={p.id === pageId} pinFull={pinnedCount >= MAX_PINNED_PAGES}
                    onOpen={() => openFromRail(p.id)} />
                ))}
              </RailGroup>
            ))}
          </div>
          <div className="p-3 flex flex-col gap-2">
            {ownPages.length > 0 && <Button variant="primary" onClick={onCreatePage} className="w-full justify-center rounded-full">
              <PlusGlyph />
              Create a page
            </Button>}
            <Button variant="secondary" onClick={managePages} className="w-full justify-center rounded-full">
              <PagesIcon className="w-3.5 h-3.5" />
              Manage pages
            </Button>
          </div>
          </>)}
        </aside>
        )}
        {/* panel-glass is the app's one theme-engine glass rule, so Reduced effects removes it too.
            One element, never a blur per card. */}
        <div inert={phoneLayout && listOnTop} className={`screen-pane screen-pane--frame ${phoneLayout ? 'w-full shrink-0 transition-transform duration-300 motion-reduce:transition-none' : 'relative flex-1 min-w-0'} rounded-xl overflow-hidden bg-canvas${seeThrough ? ' panel-glass' : ''}`}
          style={phoneLayout ? { transform: phoneSlide } : undefined}>
          {/* First, so its place in the tree never changes (see officeKept). */}
          {(isOffice || officeKept) && (
            <div className={`absolute inset-0 ${open && isOffice ? '' : 'invisible pointer-events-none'}`} aria-hidden={open && isOffice ? undefined : true} inert={!(open && isOffice)}>
              <OfficeView projectRoot={projectRoot} visible={open && isOffice} />
            </div>
          )}
          {open && <>
          {saveProblem && <PageSaveNotice problem={saveProblem} />}
          {load.state === 'idle' && loaded && !failed && !isOffice && !listOnTop && <ScreenMark name="pages" />}
          {load.state === 'ready' && pageId && <ScreenMark name={`pages/${pageFocus ? 'focus' : 'page'}/${pageId}`} />}
          {load.state === 'idle' && !loaded && <LoadingState what="pages" />}
          {load.state === 'idle' && loaded && failed && <ErrorState message="The list of pages could not be read." onRetry={() => void refreshPages()} />}
          {emptyPages && (
            <div className="scroll-mask absolute inset-0 overflow-y-auto flex flex-col">
              <PagesEmptyCard onMake={onCreatePage} />
            </div>
          )}
          {load.state === 'idle' && loaded && !failed && !isOffice && ownPages.length > 0 && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 select-none">
              <div className="text-sm font-medium text-fg-2">No page selected</div>
              <div className="text-xs text-fg-muted">Pick one from the list, or create a page.</div>
            </div>
          )}
          {load.state === 'loading' && <LoadingState what={title} verb="Opening" />}
          {load.state === 'failed' && (
            <div className="p-6 max-w-xl mx-auto">
              <ErrorState message={load.failure.message} onRetry={() => { if (pageId !== null) dispatch({ type: 'PAGE_OPENED', pageId }); }} />
            </div>
          )}
          {/* A page awaiting approval stays closed: the approval shows in place of it, so nothing runs. */}
          {load.state === 'ready' && awaitingApproval && (
            <PageApproval page={load.page} onNotNow={() => dispatch({ type: pageFocus ? 'PAGE_VIEW_CLOSED' : 'PAGE_CLOSED' })} />
          )}
          {load.state === 'ready' && !awaitingApproval && (
            <iframe
              ref={frameRef}
              srcDoc={load.doc}
              sandbox="allow-scripts allow-popups allow-forms"
              className={`scroll-mask-frame absolute inset-0 w-full h-full border-0 ${seeThrough ? '' : 'bg-canvas'}`}
              title={title}
            />
          )}
          </>}
        </div>
      </div>
    </div>
    </>
  );
}

/** Unsaved data: retrying, or (final) held until copied or discarded. */
function PageSaveNotice({ problem }: { problem: SaveProblem }) {
  const text = `Latest changes to “${problem.name}” are not saved. ${problem.message}`;
  const copy = { label: 'Copy unsaved data', onClick: () => { void copyText(JSON.stringify(unsavedPageData(problem.pageId)?.data ?? null)); } };
  return (
    <div className="absolute inset-x-0 top-0 z-10 p-3">
      {problem.final ? (
        <Callout tone="danger" role="alert" actions={<>
          <Button variant="secondary" size="sm" onClick={() => discardPageSave(problem.pageId)}>Discard</Button>
          <Button variant="primary" size="sm" onClick={copy.onClick}>{copy.label}</Button>
        </>}>{text}</Callout>
      ) : (
        <ErrorState message={`${text} Still trying.`} onRetry={() => retryPageSave(problem.pageId)} moreActions={[copy]} />
      )}
    </div>
  );
}

function RailGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="pb-2">
      {/* Padding on a wrapper: SectionLabel takes only margin/layout (design lint no-restyle). */}
      <div className="px-2 pt-2 pb-1">
        <SectionLabel>{label}</SectionLabel>
      </div>
      {children}
    </div>
  );
}

function RailRow({ page, current, pinFull, onOpen }: { page: PageSummary; current: boolean; pinFull: boolean; onOpen: () => void }) {
  const cannotPin = !page.pinned && pinFull;
  return (
    <div
      role="button"
      tabIndex={0}
      data-rail-page={page.id}
      aria-current={current ? 'page' : undefined}
      onClick={onOpen}
      // The target check stops Enter/Space on the pin button also opening the page.
      onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(); } }}
      className={`group flex items-center gap-2.5 h-8 pl-2 pr-1 rounded-md text-sm text-left cursor-pointer transition-colors ${current ? 'bg-inset text-fg' : 'text-fg-2 hover:text-fg hover:bg-inset/60'}`}
    >
      <PageGlyph icon={page.icon} customIcon={page.customIcon} className="w-4 h-4 shrink-0" />
      <span className="flex-1 min-w-0 truncate">{page.name}</span>
      <Tooltip text={cannotPin ? `Up to ${MAX_PINNED_PAGES} pinned pages` : page.pinned ? 'Unpin from the top bar' : 'Pin to the top bar'} placement="bottom">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={page.pinned ? `Unpin ${page.name}` : `Pin ${page.name}`}
          aria-pressed={page.pinned}
          disabled={cannotPin}
          onClick={(e) => { e.stopPropagation(); void setPagePinned(page.id, !page.pinned); }}
          className="w-6 h-6"
        >
          {/* Colour goes on the glyph: Button owns its own text colour. */}
          <span className={page.pinned ? 'text-fg' : 'text-fg-faint group-hover:text-fg-muted'}><PinGlyph filled={page.pinned} /></span>
        </Button>
      </Tooltip>
    </div>
  );
}


function RailToggleGlyph({ collapsed }: { collapsed: boolean }) {
  return (
    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M9 4v16" />
      <path d={collapsed ? 'M13.5 10l2 2-2 2' : 'M16 10l-2 2 2 2'} />
    </svg>
  );
}

function PlusGlyph() {
  return (
    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true">
      <path strokeLinecap="round" strokeWidth={2.5} d="M12 5v14M5 12h14" />
    </svg>
  );
}

// PageHost: the page view (list beside the framed page). The frame is sandboxed (`allow-scripts
// allow-forms`, never `allow-same-origin`), so a page cannot script the app. No `allow-popups`:
// a page's links and window.open come to the host, which opens an allowed site or asks first. Its
// document is fixed at load; theme and data changes are posted in, so a page keeps its state. A
// pinned button opens a page "focused": same band, no list.
import type { SessionInfo } from '../../../shared/types';
import { openTab } from '../../utils/open-tab';
import WallpaperBackdrop from '../WallpaperBackdrop';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useArtifactSelector, useArtifactDispatch } from '../../state/ArtifactContext';
import { useDismissTop, useEscClose } from '../../hooks/use-esc-close';
import { useNarrowViewport, useShortViewport } from '../../hooks/use-narrow-viewport';
import { onePaneLayout } from '../../device';
import { isWorkbenchDocument, isWorkbenchMode, workbenchPageChat, workbenchScreenFrame } from '../../workbench-mode';
import { ChatIcon } from '../Icons';
import { PageChatPane } from './PageChatPane';
import { blockedWords, pageErrorDraft, PageBlockedNotice, PageKeyNotice, useNoticeHeight } from './page-blocked';
import { copyText } from '../context-menu/clipboard';
import type { PermissionMode } from '../../../shared/types';
import type { NativePermissionMode } from '../../../shared/permission-types';
import { usePageAssistant } from './use-page-assistant';
import { Button, Callout, LoadingState, ErrorState, SectionLabel, Tooltip } from '../ui';
import { ON_INSET_CONTROL } from '../header/control-states';
import { ScreenBand } from '../ScreenBand';
import type { PageDocument, PageFetchRequest, PageFetchResult, PageFileEncoding, PageFilesRequest, PageFilesResult, PageHome, PageLoadFailure, PageInboxAnswer, PageProgramResult, PageSummary, PlaidRequest, PlaidResult } from '../../../shared/pages-types';
import { MAX_PAGE_PROGRAM_INPUT, MAX_PAGE_SESSION_PROMPT, MAX_PINNED_PAGES, INBOX_PAGE_ID, OFFICE_PAGE_ID, PAGE_CHATS_REFUSED, PAGE_INBOX_REFUSED, PAGE_PROGRAM_REFUSED, PAGE_SESSION_HIDDEN_CHARS, PAGE_SESSION_REFUSED } from '../../../shared/pages-types';
import { OfficeView } from '../office/OfficeView';
import { AutomationsView, openAutomationsAt, type AutomationsPhoto } from '../automations/AutomationsView';
/** The photo-only states of the automation popup (`?autoView=`, screens/pages.ts). */
const AUTOMATION_PHOTOS: AutomationsPhoto[] = ['runs', 'subscription', 'add-menu', 'new', 'lower', 'lower-open', 'add-folder', 'add-command', 'add-site', 'describe', 'describe-result', 'cap', 'limit', 'delete', 'commands'];
import { useAutomations, useAutomationsWaiting } from '../automations/use-automations';
import { handlePageAutomationMessage, postPageAutomations } from './page-automations-host';
import { AUTOMATIONS_PAGE_ID } from '../../../shared/automation-types';
import { InboxView } from '../inbox/InboxView';
import { inboxExtras } from '../inbox/inbox-extras';
import { useInboxDot } from '../inbox/use-inbox';
import { HOME_TAB, officeDocFor, previewOfficeComments, previewOfficeTabs, revealInline, selectTab, useOfficeTabs } from '../office/office-store';
import { OfficeAlerts } from '../office/OfficeAlerts';
import { PageGlyph, PagesIcon, PinGlyph } from './page-icons';
import { PagesEmptyCard } from './PagesEmptyCard';
import type { PageStartSessionRequest } from './PageCreateDialog';
import { usePages, setPagePinned, refreshPages, publishPages } from './use-pages';
import { pageChangeNotices } from './page-change-notices';
import { copyUnsavedPageData, discardPageSave, flushPageSave, queuePageSave, retryPageSave, savePageNow, unsavedPageData, usePageSaveProblems, usePageSaveSuperseded, type SaveProblem } from './page-saves';
import { useComputerLink } from './use-computer-link';
import { CANT_REACH_COMPUTER } from '../ConnectionStrip';
import { decidePageOpen, PAGE_FRAME_NAME } from '../../../shared/page-open-rule';
import { getCapabilities, isAndroid } from '../../platform';
import { usePageSockets } from './use-page-sockets';
import { useWallFrame, foreignPageNeedsWall, WALL_FAILED_MESSAGE, OPENS_ON_COMPUTER_MESSAGE } from '../wall/use-wall-frame';
import { PAGE_EDGES_MESSAGE, PAGE_KIT_CSS } from './page-kit';
import { PageApproval, needsApproval, setUpHere } from './page-connections';
import { ConnectionStrip, type ConnectionStripProps } from '../ConnectionStrip';
import { announceFailed } from '../../utils/announce';
import { OPEN_REMOTE_ACCESS_EVENT } from '../open-remote-access';
import { answerPageChats } from './page-chats';
import { usePhonePlaces } from '../header/phone-place-nav';
import { PageFreshness } from './PageFreshness';
import { PageCodeChanged } from './PageCodeChanged';
// WHY: sharing designs (workbench-only switch; each renders null otherwise).
import { PageShareButton } from './sharing/PageSharing';
import { PageUpdateBanner, KeepChangesTray, RailUpdateDot, usePageBannerShown, useKeepPending } from './sharing/PageUpdates';
// WHY: lets a design drawing (photo-only build) fill the strip above the chat's message box; null in the real app.
import { useDrawnTray } from './sharing/share-drawing-tray';
import { PageNotesStrip, usePageNotes } from './sharing/PageNotes';
import { addToStoredDraft } from '../composer-draft-recovery';
import { AddPageButton } from './sharing/PageAdd';
import { PageSettingsDialog } from './PageSettings';
import { PageOpenWebsite } from './PageOpenWebsite';
import { PageFileChooser, type FileChooserMode } from './PageFileChooser';
import { CogIcon } from '../project-view/icons';
import { usePaneGlass } from './use-pane-glass';
import {
  PAGE_DATA_MESSAGE, PAGE_DATA_SET_MESSAGE, PAGE_ESC_MESSAGE, PAGE_FETCH_MESSAGE, PAGE_FETCH_RESULT_MESSAGE,
  PAGE_CHATS_MESSAGE, PAGE_CHATS_RESULT_MESSAGE, PAGE_INBOX_MESSAGE, PAGE_INBOX_RESULT_MESSAGE, PAGE_PROGRAM_MESSAGE, PAGE_PROGRAM_RESULT_MESSAGE,
  PAGE_PLAID_MESSAGE, PAGE_PLAID_RESULT_MESSAGE, PAGE_FILES_MESSAGE, PAGE_FILES_RESULT_MESSAGE,
  PAGE_OPEN_MESSAGE, PAGE_BLOCKED_MESSAGE, PAGE_COPY_MESSAGE, PAGE_COPY_RESULT_MESSAGE, MAX_PAGE_COPY, PAGE_COPY_KEY, PAGE_REFRESH_MESSAGE, PAGE_LISTENS_REFRESH_MESSAGE, PAGE_SESSION_START_MESSAGE, PAGE_SESSION_START_RESULT_MESSAGE, PAGE_THEME_MESSAGE, paneIsGlass, prepareHostedDocument, readThemeCss, watchThemeCss,
} from './page-theme';
import { useScreenOpen, ScreenMark } from '../../shoot-mode';
import { pagesBridge } from './pages-bridge';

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
  /** The chat behind has a message box, so Office can offer "Ask about this". */
  canAskAboutFiles?: boolean;
  /** App opens the new-session window; false = already open. Absent = refused. */
  onStartSession?: (req: PageStartSessionRequest) => boolean;
  /** Page settings' Edit in chat, the same as the library's (step 1 review). */
  onEditPage?: (page: PageSummary) => void;
  /** Leave the page for this chat, on screen: a file opened from the chat beside a page shows there. */
  onShowChat?: (sessionId: string) => void;
  /** A phone's (or the phone app's own) connection, as the message box gets it: a lost one is said on the page. */
  connection?: Pick<ConnectionStripProps, 'conversationStatus' | 'ownBackend' | 'onUsePhoneOnly'>;
  /** The app's open chats (id and name), for the page assistant's title, and to notice its chat was closed. */
  sessions?: ReadonlyArray<Pick<SessionInfo, 'id' | 'name'> & Partial<Pick<SessionInfo, 'provider' | 'cwd' | 'model' | 'providerType'>>>;
  /** A chat's permission mode and its cycle, from App (which owns every session's mode), for the page chat's chip. */
  chatPermission?: (sessionId: string) => { mode: PermissionMode | NativePermissionMode | 'unknown'; cycle: () => void } | null;
}

/** The practice app's seeded conversation (?seed=bubbles-page-money-cc; a `-cc` seed fills wb-1), which the workbench's page chat shows:
 *  it has no real session to start. False in the app and the landing demo (isWorkbenchMode folds away). */
const WORKBENCH_PAGE_CHAT = 'wb-1';

type Load =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ready'; page: PageDocument; doc: string; tick: number }
  | { state: 'failed'; failure: PageLoadFailure };

/** The page's assistant, floating over a page's bottom right (step 3 design, round 3: Destin picked
 *  floating on a computer too). Its text is compact (page-chat.css), so it is narrower than the buddy's
 *  larger chat (440px). */
const PAGE_CHAT_FLOAT_WIDTH = 340;

/** How long a page's further "Open this website?" asks are ignored after a Cancel. */
const OPEN_QUIET_MS = 30_000;

export function PageHost({ settingsOpen, onToggleSettings, settingsBadge, settingsDangerBadge, onCreatePage, projectRoot = null, onStartSession, onEditPage, sessions, chatPermission, canAskAboutFiles = false, onShowChat, connection }: PageHostProps) {
  const dispatch = useArtifactDispatch();
  const open = useArtifactSelector((s) => s.pageViewOpen);
  const pageId = useArtifactSelector((s) => s.openPageId);
  const pagesViewOpen = useArtifactSelector((s) => s.pagesViewOpen);
  const pageFocus = useArtifactSelector((s) => s.pageFocus);
  const narrow = useNarrowViewport();
  const shortRail = useShortViewport();
  // WHY onePaneLayout, not width alone: a foldable's inner screen is wide but still a phone.
  const phoneLayout = onePaneLayout(narrow);
  const phonePlaces = usePhonePlaces();
  // Phone: the list and the page are two full-width screens that slide between each other.
  const [phoneListOpen, setPhoneListOpen] = useState(true);
  const openPageId = pageId;
  // A page opened any other way (card, pinned button) must show over the list.
  useEffect(() => { setPhoneListOpen(openPageId === null); }, [openPageId]);
  const openFromRail = (id: string) => { dispatch({ type: 'PAGE_OPENED', pageId: id }); setPhoneListOpen(false); };
  // Also closes the library over this view.
  const backToChat = () => dispatch({ type: 'PAGE_VIEW_CLOSED' });
  const managePages = () => dispatch({ type: 'PAGES_VIEW_OPENED' });
  useEscClose(open && !pagesViewOpen && !settingsOpen, backToChat, { screen: true });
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
  // Page settings from the band, and the "Open this website?" ask (pages-finish
  // step 1). Both are about the page on screen.
  const [pageSettingsOpen, setPageSettingsOpen] = useState(false);
  // It belongs to the page it was opened on: left set after a delete, it opened by itself on the next page.
  useEffect(() => { setPageSettingsOpen(false); }, [pageId]);
  const [openAsk, setOpenAskState] = useState<string | null>(null);
  // WHY a ref too (design review 1, finding 13): "one ask at a time" must hold
  // between two messages in the same tick, before React has drawn the first.
  const openAskRef = useRef<string | null>(null);
  const setOpenAsk = (url: string | null) => { openAskRef.current = url; setOpenAskState(url); };
  // After a Cancel a page's asks are ignored for a while, so a page cannot raise
  // the question again the moment the person says no.
  const quietUntilRef = useRef(new Map<string, number>());
  // The ask in the photo-only build: the analytics practice page (allowed to reach
  // YouCoded's service, not GitHub) wanting to open a GitHub address whose end
  // carries more than a plain link would.
  // The question belongs to the page that asked: "Open" would otherwise be recorded for the next one.
  // Only when leaving a page: the photo-only build sets the page and its question in one step.
  const askPageRef = useRef(pageId);
  useEffect(() => { if (askPageRef.current !== null && askPageRef.current !== pageId) setOpenAsk(null); askPageRef.current = pageId; }, [pageId]);
  // YouCoded's own file chooser (pages-finish step 2), shown to a page used from a
  // phone's browser; in the photo-only build, on the Budget practice page.
  const [chooser, setChooser] = useState<FileChooserMode | null>(null);
  // The page's call the chooser answers: who to tell, and (for Save as) what to write.
  const chooserCallRef = useRef<{ answer: (r: PageFilesResult) => void; data?: string; encoding?: PageFileEncoding } | null>(null);
  useScreenOpen('pages/page/file-chooser', () => {
    const params = new URLSearchParams(isWorkbenchMode() ? location.search : '');
    // Pictures belong to the Photo board practice page, spreadsheets to Budget.
    const photos = (params.get('pagesChooserAt') ?? '').startsWith('Pictures');
    dispatch({ type: 'PAGE_OPENED', pageId: photos ? 'page-photo-board' : 'page-budget' });
    const types = photos ? ['.jpg', '.png'] : ['.xlsx', '.csv'];
    setChooser(params.get('pagesChooser') === 'save' ? { kind: 'save', ask: 'ask-1', suggestedName: 'Budget 2026 (October).xlsx', types } : { kind: 'open', ask: 'ask-1', types });
  });
  useScreenOpen('pages/page/open-website', () => {
    dispatch({ type: 'PAGE_OPENED', pageId: 'page-analytics' });
    setOpenAsk('https://github.com/itsdestin/youcoded/releases/tag/v1.3.2?from=analytics&today=412&month=2186');
  });
  // Automations (pages-finish step 4, design stage): the list, a job, its runs, a new one.
  // At phone width it opens focused, as a pinned button would: the page list would leave it no room.
  const automationsFocus = () => typeof window !== 'undefined' && window.innerWidth < 640;
  useScreenOpen('automations', () => dispatch({ type: 'PAGE_OPENED', pageId: AUTOMATIONS_PAGE_ID, focus: automationsFocus() }));
  useScreenOpen('automations/first-run', () => dispatch({ type: 'PAGE_OPENED', pageId: AUTOMATIONS_PAGE_ID }));
  // Focused, as its pinned button opens it.
  useScreenOpen('inbox', () => dispatch({ type: 'PAGE_OPENED', pageId: INBOX_PAGE_ID, focus: true }));
  // One popup screen; its states (`#runs`, `#new`…) pass `autoView` (screens/pages.ts).
  useScreenOpen('automations/details', () => {
    const v = new URLSearchParams(location.search).get('autoView');
    openAutomationsAt(AUTOMATION_PHOTOS.includes(v as AutomationsPhoto) ? (v as AutomationsPhoto) : 'details');
    dispatch({ type: 'PAGE_OPENED', pageId: AUTOMATIONS_PAGE_ID, focus: automationsFocus() });
  });
  useScreenOpen('office/versions', () => { void previewOfficeTabs(0, true); dispatch({ type: 'PAGE_OPENED', pageId: OFFICE_PAGE_ID, focus: true }); });
  const summary = pages.find((p) => p.id === pageId) ?? null;
  // Office lists and pins like a page, but its body is OfficeView, not a framed document.
  const isOffice = pageId === OFFICE_PAGE_ID;
  // Automations is built in the same way (pages-finish step 4, Q-home): its body is AutomationsView.
  const isAutomations = pageId === AUTOMATIONS_PAGE_ID;
  const isInbox = pageId === INBOX_PAGE_ID;
  const isBuiltinBody = isOffice || isAutomations || isInbox;
  const officeKept = useOfficeTabs().docs.length > 0;
  const ownPages = pages.filter((p) => p.home.kind !== 'builtin');
  const pinnedCount = pinnedTotal ?? pages.filter((p) => p.pinned).length; // hidden Office pins count too
  // Reload the frame when page.html was rewritten, not when the page saved its own data.
  const htmlStamp = summary?.htmlStamp ?? 0;

  // A page asked to open an address (its link, window.open or youcoded.open).
  // shared/page-open-rule.ts decides; a screen that cannot open addresses on
  // this computer (a phone's own browser) always asks, because only a press on
  // the question lets it open the address itself.
  const requestOpenRef = useRef<(raw: unknown) => void>(() => {});
  requestOpenRef.current = (raw) => {
    if (!summary || !pageId) return;
    // WHY read here (same test as start-session below): the frame's own activation cannot be read, but a press
    // inside it activates this window and leaves the frame focused. A timer in the page has neither.
    const ua = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
    const pressed = !!ua?.isActive && document.activeElement === frameRef.current;
    const decision = decidePageOpen(raw, summary.connections ?? [], summary.openSites ?? [], pressed);
    if (decision.action === 'refuse') return;
    if (decision.action === 'open' && getCapabilities().openExternal) {
      void pagesBridge()?.openWebsite?.(pageId, decision.url, false, true).then((r) => publishPages(r.pages)).catch(() => {}); // benign: the site still opens; only remembering it failed, so it asks again next time
      return;
    }
    if (openAskRef.current !== null || (quietUntilRef.current.get(pageId) ?? 0) > Date.now()) return;
    setOpenAsk(decision.url);
  };
  // Opening once the person said yes. A phone's own browser opens the address
  // itself, inside this click (a browser only lets a click open a window), and
  // main only records "Don't ask again".
  const confirmOpen = async (url: string, remember: boolean): Promise<string | null> => {
    const here = getCapabilities().openExternal;
    if (!here) openTab(url);
    const r = await pagesBridge()?.openWebsite?.(pageId ?? '', url, remember, here);
    if (!r) return here ? 'Opening addresses is not available here.' : null;
    publishPages(r.pages);
    return r.ok ? null : r.message;
  };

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
  /** The words for a pop-up, print or download the open page just had dropped, or for its script error (`error` = what
   *  Fix in chat carries). */
  const [blocked, setBlocked] = useState<{ words: string; error?: string } | null>(null);
  /** The page whose approval the person said "Not now" to: it stays on screen, closed, with a way back. */
  const [notNowFor, setNotNowFor] = useState<string | null>(null);
  useEffect(() => { setNotNowFor(null); }, [open, pageId]);
  // Session-local; not persisted.
  const [railCollapsed, setRailCollapsed] = useState(false);
  // The page's assistant (pages-finish step 3 design): closed until its round button opens it; the
  // workbench can open it on load for a picture (workbenchPageChat).
  // WHY per page: a chat opened on one page must not open, and start a conversation, on the next one gone to.
  const [chatOpenBy, setChatOpenBy] = useState<Record<string, boolean>>({});
  const chatOpen = chatOpenBy[pageId ?? ''] ?? workbenchPageChat().openOnLoad;
  const chatPageRef = useRef(pageId);
  chatPageRef.current = pageId;
  const setChatOpen = useCallback((next: boolean) => {
    const page = chatPageRef.current ?? '';
    setChatOpenBy((by) => ({ ...by, [page]: next }));
  }, []);
  // Only a confirmed first run (not loading or error) replaces the list. Office does not count.
  const emptyPages = pageId === null && load.state === 'idle' && loaded && !failed && ownPages.length === 0;
  const asideShown = open && !pageFocus && (!emptyPages || pages.some((p) => p.home.kind === 'builtin'));
  // Both panes are full width and slide together; absolute positioning would ignore the padding.
  // WHY automations count: a phone shows either the list or the welcome card, and the list is the only way to
  // Automations, so someone with automations but no pages of their own gets the list.
  const automationJobs = useAutomations().jobs;
  // With nothing of their own the welcome card comes first; the list (Office, Automations) is behind the band's button.
  const welcomeFirst = emptyPages && automationJobs.length === 0;
  const [listAsked, setListAsked] = useState(false);
  useEffect(() => { setListAsked(false); }, [open, pageId]);
  const listOnTop = phoneLayout && asideShown && (welcomeFirst ? listAsked : pageId === null || phoneListOpen);
  const phoneSlide = listOnTop || !asideShown ? 'translateX(0)' : 'translateX(calc(-100% - var(--frame-edge, 10px)))';
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The frame that said it listens for the refresh button.
  const refreshListenerRef = useRef<MessageEventSource | null>(null);
  // What the frame holds, to tell an outside change from the echo of its own save.
  const frameDataRef = useRef<string>('null');
  // WHY a ref beside the value: the message handler below must read the newest list without being rebuilt
  // (rebuilding it flushes the page's waiting save).
  const automationJobsRef = useRef(automationJobs);
  automationJobsRef.current = automationJobs;
  // Put back, as one step:
  //   before — what the page still has waiting to save is written, so the version kept as "what you had" is whole,
  //            and from then on the old page's saves are refused;
  //   after  — the page is loaded afresh from what was put back, whichever of its files changed.
  // Without this the page's half-second-late save landed on top of the version just put back.
  const putBackPageRef = useRef<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const beforePutBack = useCallback(async () => {
    putBackPageRef.current = pageId;
    if (pageId === null) return true;
    await savePageNow(pageId);
    return !unsavedPageData(pageId);
  }, [pageId]);
  const afterPutBack = useCallback((changed: boolean) => {
    putBackPageRef.current = null;
    if (changed) setReloadTick((n) => n + 1);
  }, []);
  // Refs so the message handler need not re-register (which would flush a pending save).
  const loadedPageRef = useRef<PageDocument | null>(null);
  loadedPageRef.current = load.state === 'ready' ? load.page : null;
  // The camera profile of one of the loaded page's device lines (step 1b), read from the
  // document the gate read. Stable for the life of the host, like the bridge.
  const videoProfileOf = useRef((connection: string) => {
    const c = loadedPageRef.current?.connections?.find((x) => x.id === connection);
    return c?.kind === 'device' ? c.videoProfile : undefined;
  }).current;
  const onStartSessionRef = useRef(onStartSession);
  onStartSessionRef.current = onStartSession;
  // See-through pane. The document build reads paneIsGlass() at that moment: a dependency
  // would reload the frame on a theme change.
  const glass = usePaneGlass(open);
  // Office gets the same frost, so no !isOffice.
  const seeThrough = glass;

  const supersededSaves = usePageSaveSuperseded();
  const link = useComputerLink();
  // The read the loaded document came from, so the effect below does not read the same page again at once.
  const freshReadRef = useRef<{ page: PageDocument; notices: number; superseded: number } | null>(null);
  // The document is built once per open or rewrite; later theme changes go by postMessage.
  useEffect(() => {
    if (!open) return;
    void refreshPages();
    if (pageId === null || pageId === OFFICE_PAGE_ID || pageId === AUTOMATIONS_PAGE_ID || pageId === INBOX_PAGE_ID) { setLoad({ state: 'idle' }); return; }
    let cancelled = false;
    setBlocked(null);
    setLoad({ state: 'loading' });
    const bridge = pagesBridge();
    if (!bridge) {
      setLoad({ state: 'failed', failure: { kind: 'unreadable', message: 'Pages are not available in this window.' } });
      return;
    }
    const notices = pageChangeNotices();
    bridge.get(pageId).then((r) => {
      if (cancelled) return;
      if (r.ok) {
        freshReadRef.current = { page: r.page, notices, superseded: supersededSaves };
        const unsaved = unsavedPageData(pageId);
        const data = unsaved ? unsaved.data : r.page.data;
        try { frameDataRef.current = JSON.stringify(data ?? null); } catch { frameDataRef.current = 'null'; }
        const seeNow = paneIsGlass();
        // The document's policy is built from THIS page's connections.
        setLoad({ state: 'ready', tick: reloadTick, page: r.page, doc: prepareHostedDocument(r.page.html, readThemeCss(document.documentElement, seeNow), PAGE_KIT_CSS, data, r.page.connections ?? [], seeNow) });
      } else setLoad({ state: 'failed', failure: r.failure });
    }, () => {
      if (!cancelled) setLoad({ state: 'failed', failure: { kind: 'unreadable', message: 'The page could not be read.' } });
    });
    return () => { cancelled = true; };
  }, [open, pageId, htmlStamp, connSig, reloadTick, summary?.broken]);

  // WHY: with the computer still away the same notice would stay put, and Try again would look dead.
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    if (!retrying) return;
    const t = setTimeout(() => setRetrying(false), 1200);
    return () => clearTimeout(t);
  }, [retrying]);

  // A page that failed while the computer was away opens by itself once it is back.
  const wasDown = useRef(false);
  useEffect(() => {
    if (wasDown.current && !link.down && load.state === 'failed') setReloadTick((n) => n + 1);
    wasDown.current = link.down;
  }, [link.down, load.state]);

  // Messages from the page. Only THIS frame is heard (every sandboxed frame has origin
  // 'null', so check e.source). Saves are queued in page-saves. Fetches go to pages.fetch,
  // which checks approvals; the renderer never holds the credential, and only known fields pass.
  useEffect(() => {
    if (load.state !== 'ready' || pageId === null) return;
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frameRef.current?.contentWindow) return;
      if (e.data && handlePageAutomationMessage(e.data as { type?: unknown }, e.source as Window, pageId, automationJobsRef.current)) return;
      const d = e.data as { type?: unknown; data?: unknown; id?: unknown; url?: unknown; method?: unknown; headers?: unknown; body?: unknown; as?: unknown; socket?: unknown; request?: unknown; top?: unknown; bottom?: unknown } | null;
      if (!d) return;
      // The page reports which edges hide more; the fade is written straight to the element.
      if (d.type === PAGE_EDGES_MESSAGE) {
        const f = frameRef.current;
        if (f) { f.dataset.fadeTop = String(d.top === true); f.dataset.fadeBottom = String(d.bottom === true); }
        return;
      }
      if (d.type === PAGE_ESC_MESSAGE) { dismissTop(); return; }
      if (d.type === PAGE_LISTENS_REFRESH_MESSAGE) { refreshListenerRef.current = e.source; return; }
      if (d.type === PAGE_OPEN_MESSAGE) { requestOpenRef.current(d.url); return; }
      if (d.type === PAGE_BLOCKED_MESSAGE) {
        const { kind, text } = d as { kind?: unknown; text?: unknown };
        const words = blockedWords(kind, text);
        // A script error stays up over later notices: it is the reason the others are happening.
        if (words) setBlocked((now) => (now?.error !== undefined ? now : { words, ...(kind === 'error' ? { error: String(text) } : {}) }));
        return;
      }
      if (d.type === PAGE_COPY_MESSAGE) {
        if (typeof d.id !== 'string') return;
        const id = d.id;
        const source = e.source as Window;
        const answer = (ok: boolean) => {
          try { source.postMessage({ type: PAGE_COPY_RESULT_MESSAGE, id, result: { ok } }, '*'); } catch { /* benign: the frame went away */ }
        };
        const { text, key } = d as { text?: unknown; key?: unknown };
        // Only from the bootstrap (which saw a press in the page), from THIS page, with it still in front.
        const ua = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
        if (key !== PAGE_COPY_KEY || typeof text !== 'string' || text.length > MAX_PAGE_COPY || !ua?.isActive || document.activeElement !== frameRef.current) { answer(false); return; }
        void copyText(text).then(answer, () => answer(false));
        return;
      }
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
      if (d.type === PAGE_INBOX_MESSAGE) {
        // Main checks the approval; this asks only for a page that shows one, and re-checks after the wait.
        if (typeof d.id !== 'string') return;
        const id = d.id;
        const source = e.source as Window;
        const answer = (result: PageInboxAnswer) => {
          try { source.postMessage({ type: PAGE_INBOX_RESULT_MESSAGE, id, result }, '*'); } catch { /* benign: the frame went away */ }
        };
        const approved = (p: PageDocument | null) => !!p?.connections?.some((c) => c.kind === 'inbox' && c.approved);
        const page = loadedPageRef.current;
        if (!page || !approved(page)) { answer({ ok: false, reason: PAGE_INBOX_REFUSED.notAllowed }); return; }
        const bridge = pagesBridge();
        if (!bridge?.inbox) { answer({ ok: false, reason: PAGE_INBOX_REFUSED.unavailable }); return; }
        bridge.inbox(pageId).then((r) => {
          answer(loadedPageRef.current?.id === page.id && approved(loadedPageRef.current) ? r : { ok: false, reason: PAGE_INBOX_REFUSED.closed });
        }, () => answer({ ok: false, reason: PAGE_INBOX_REFUSED.unavailable }));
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
      if (d.type === PAGE_FILES_MESSAGE) {
        // A page's files (pages-finish step 2). Needs an approved files line on the loaded page
        // and a screen that reaches the computer's files; main checks the line, level and access
        // again. A computer window gets main's own Open / Save window; a phone gets an `ask`,
        // answered through YouCoded's own chooser below.
        if (typeof d.id !== 'string') return;
        const id = d.id;
        const source = e.source as Window;
        const request = (d as { request?: unknown }).request as PageFilesRequest | undefined;
        const op = request && typeof request === 'object' && typeof request.op === 'string' ? request.op : 'read';
        const answer = (result: PageFilesResult) => {
          try { source.postMessage({ type: PAGE_FILES_RESULT_MESSAGE, id, result }, '*'); } catch { /* benign: the frame went away */ }
        };
        const page = loadedPageRef.current;
        if (!request || !page?.connections?.some((c) => c.kind === 'files' && c.approved)) {
          answer({ ok: false, op, code: 'NOT_ALLOWED', message: 'This page has not been allowed to use your files.' }); return;
        }
        const bridge = pagesBridge();
        if (!getCapabilities().pageFiles || !bridge?.files) {
          answer({ ok: false, op, code: 'UNSUPPORTED', message: 'Files are not available on the Android app yet. Use this page in YouCoded on your computer.' }); return;
        }
        // Only the host's own ops reach main: a page cannot answer an ask for itself.
        if (op === 'choose' || op === 'cancel' || op === 'close') { answer({ ok: false, op, code: 'BAD_REQUEST', message: 'The page asked for something the app does not do.' }); return; }
        // An Open or Save window only from a real press in THIS page (the bootstrap checks too, but
        // page code can post on its own): no windows on a timer (code review 1, finding 4).
        if (op === 'pick' || op === 'saveAs') {
          const ua = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
          if (!ua?.isActive || document.activeElement !== frameRef.current) {
            answer({ ok: false, op, code: 'NOT_ALLOWED', message: 'Open and Save windows open only when you press something on the page.' }); return;
          }
        }
        bridge.files(pageId, request).then((r) => {
          if (r.ok && r.ask) {
            // Keep Save as's contents here, so they cross to the computer once, with the choice.
            const sa = request.op === 'saveAs' ? request : null;
            chooserCallRef.current?.answer({ ok: false, op: 'pick', code: 'CANCELLED', message: 'Another file window opened.' });
            chooserCallRef.current = { answer, ...(sa ? { data: sa.data, encoding: sa.encoding } : {}) };
            setChooser(r.ask.kind === 'save'
              ? { kind: 'save', ask: r.ask.id, suggestedName: r.ask.suggestedName ?? 'Untitled', types: r.ask.types }
              : { kind: 'open', ask: r.ask.id, types: r.ask.types });
            return;
          }
          answer(r);
        }, () => answer({ ok: false, op, code: 'FAILED', message: 'The file could not be used.' }));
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
      // Put back is running: this save comes from the page being replaced, and is dropped.
      if (putBackPageRef.current === pageId) return;
      frameDataRef.current = json;
      queuePageSave(pageId, loadedPageRef.current?.name ?? pageId, d.data ?? null, json);
    };
    window.addEventListener('message', onMessage);
    return () => { window.removeEventListener('message', onMessage); flushPageSave(pageId); };
  }, [load.state, pageId, dismissTop]);

  // The data can change under the page (another window, sync). Post it in ONLY when it differs
  // from what the frame holds, so the page's own save never loops.
  useEffect(() => {
    if (load.state !== 'ready' || pageId === null) return;
    // The first run after a load would re-read what was just read. It still does if a change was announced (or a save
    // was replaced) since that read was asked for.
    const fresh = freshReadRef.current;
    if (fresh?.page === load.page) {
      freshReadRef.current = null;
      if (fresh.notices === pageChangeNotices() && fresh.superseded === supersededSaves) return;
    }
    // An unsaved edit means disk is older than the frame: posting it would undo the screen.
    if (unsavedPageData(pageId)) return;
    const bridge = pagesBridge();
    if (!bridge) return;
    let cancelled = false;
    // WHY dataOnly: this runs on every list change, and a large page was read and sent again each time.
    bridge.get(pageId, { dataOnly: true }).then((r) => {
      if (cancelled || !r.ok || unsavedPageData(pageId)) return;
      let json = '';
      try { json = JSON.stringify(r.page.data ?? null); } catch { return; }
      if (json === frameDataRef.current) return;
      frameDataRef.current = json;
      frameRef.current?.contentWindow?.postMessage({ type: PAGE_DATA_MESSAGE, data: r.page.data ?? null }, '*');
    }, () => { /* the next broadcast tries again */ });
    return () => { cancelled = true; };
  }, [pages, load.state, pageId, supersededSaves]);

  // The page chat may have repaired damaged entries: a change to the list is the cue to look again.
  useEffect(() => {
    if (load.state !== 'failed' || load.failure.kind !== 'damaged-data' || pageId === null) return;
    let cancelled = false;
    // benign: still unreadable or unreachable, and the screen already says so
    void pagesBridge()?.get(pageId, { dataOnly: true }).then((r) => { if (!cancelled && r.ok) setReloadTick((n) => n + 1); }, () => {});
    return () => { cancelled = true; };
  }, [pages, load, pageId]);

  // The page's own automation buttons (page-automations-host.ts): the page is told the state of the
  // automations linked to it whenever one starts, waits or ends, so its button can show it.
  useEffect(() => {
    if (load.state !== 'ready' || pageId === null) return;
    postPageAutomations(frameRef.current?.contentWindow, automationJobs, pageId);
  }, [automationJobs, load.state, pageId]);

  // Live theme: watch the host document and post the fresh tokens in.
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
  // The notice takes its own room above the page: laid over it, the page's title and buttons drew through the words.
  const [noticeHeight, setNoticeHeight] = useState(0);
  // The open page still shows what was discarded, so it is read and drawn again.
  const discardSave = (id: string) => { void discardPageSave(id).then(() => { if (id === pageId) setReloadTick((n) => n + 1); }); };
  const awaitingApproval = needsApproval(loadedPage ?? summary);

  // The page's assistant (pages-finish step 3): its own chat, started or reopened when its button is pressed.
  const assistantPage = open && summary && summary.home.kind !== 'builtin' ? summary : null;
  const assistant = usePageAssistant(assistantPage);
  const chatSessionId = isWorkbenchMode() ? WORKBENCH_PAGE_CHAT : assistant.sessionId;
  const chatSession = sessions?.find((s) => s.id === chatSessionId);
  const chatSessionName = chatSession?.name ?? 'New chat';
  // A chat another window holds is not in this window's list; the page's own list of chats still knows its engine.
  const chatInfo = chatSession ?? assistant.chats.find((c) => c.sessionId === chatSessionId);
  // Edit in chat (Page settings, the library): the page opens with its assistant open.
  const pageChatAsk = useArtifactSelector((s) => s.pageChatAsk);
  // The page whose chat was just asked for by a button: its message box takes the cursor once it is there.
  const [focusFor, setFocusFor] = useState<string | null>(null);
  useEffect(() => { if (pageChatAsk > 0) { setChatOpen(true); setFocusFor(chatPageRef.current); } }, [pageChatAsk, setChatOpen]);
  const { forget: forgetAssistant } = assistant;
  // Keep my changes (pages sharing slice 5): "Update and keep my changes" opens this page's chat with the assistant's opening message
  // WAITING in the message box (never sent for the person), and Keep this version / Put back wait above the box.
  // WHY a draft and a remount: the box reads its draft once when it appears; writing it first and re-creating the pane is the one
  // way to hand it a message without sending anything for the person.
  const [keepBump, setKeepBump] = useState(0);
  const [keepPending, setKeepPending] = useKeepPending(open && summary ? summary.id : null, keepBump);
  const drawnTray = useDrawnTray();
  // The notes that came with someone else's page, asked about above the message box (PageNotes.tsx).
  const pageNotes = usePageNotes(open && chatOpen && summary ? summary.id : null, summary);
  const [keepMessage, setKeepMessage] = useState<{ pageId: string; text: string } | null>(null);
  const [draftTick, setDraftTick] = useState(0);
  /** Open this page's chat with a message waiting in its box. Never sent for the person. */
  const askInChat = (text: string) => { if (!summary) return; setKeepMessage({ pageId: summary.id, text }); setFocusFor(summary.id); setChatOpenBy((by) => ({ ...by, [summary.id]: true })); };
  const onKeepChanges = (text: string) => { if (!summary) return; askInChat(text); setKeepPending(true); setKeepBump((n) => n + 1); };
  useEffect(() => {
    // Only into that page's own chat: the update can finish after another page is shown.
    if (!keepMessage || !chatSessionId || keepMessage.pageId !== pageId) return;
    addToStoredDraft(chatSessionId, { text: keepMessage.text, attachments: [] });
    setKeepMessage(null); setDraftTick((n) => n + 1);
  }, [keepMessage, chatSessionId, pageId]);
  const bannerShown = usePageBannerShown(summary?.id ?? null);
  // WHY the room: the banner sits across the top of the page's pane; one line on a computer, more on a phone where its words wrap.
  const bannerInset = bannerShown && load.state === 'ready' && !awaitingApproval ? (phoneLayout ? 84 : 52) : 0;
  // A save that failed outranks a dropped pop-up; either one takes room above the page instead of covering it.
  const blockedShown = !saveProblem && load.state === 'ready' ? blocked : null;
  // A key the service turned away: said on the page, with the way to replace it.
  const refusedKey = load.state === 'ready' && !saveProblem && !blockedShown && !awaitingApproval
    ? summary?.connections?.find((c) => c.approved && c.keyRefused && (c.kind === 'key' || c.kind === 'device')) : undefined;
  // Removing the permission makes the page ask again, and that card asks for a new key.
  // It would also forget where the person said their device is, so that is kept for the card.
  const [keptAddresses, setKeptAddresses] = useState<Record<string, Record<string, string>>>({});
  // Once allowed again it is dropped: a later ask must not offer an address older than the allowed one.
  useEffect(() => {
    const kept = pageId === null ? undefined : keptAddresses[pageId];
    if (!kept || !summary?.connections?.some((c) => c.id in kept && c.approved && !c.keyRefused)) return;
    setKeptAddresses(({ [pageId as string]: _done, ...rest }) => rest);
  }, [keptAddresses, pageId, summary]);
  const askForNewKey = () => {
    if (pageId === null || !refusedKey) return;
    if (refusedKey.kind === 'device') setKeptAddresses((all) => ({ ...all, [pageId]: { ...all[pageId], [refusedKey.id]: refusedKey.address } }));
    void pagesBridge()?.removeConnection?.(pageId, refusedKey.id).then(publishPages).catch((e: unknown) => announceFailed('ask for a new key', e));
  };
  const frameInset = bannerInset + (blockedShown || refusedKey ? noticeHeight : 0);
  // The "not saved" box comes and goes by itself, so it takes its room from the bottom: the page never moves under a finger.
  const unsavedInset = saveProblem ? noticeHeight : 0;
  // WHY a ref and only [chatOpen, page] as triggers: `open` changes with the chat's status, and re-running on that
  // would retry a failed start by itself, over and over; a failure waits for Try again.
  const openAssistantRef = useRef(assistant.open);
  openAssistantRef.current = assistant.open;
  const assistantPageId = assistantPage?.id ?? null;
  useEffect(() => { if (chatOpen && assistantPageId && !isWorkbenchMode()) void openAssistantRef.current(); }, [chatOpen, assistantPageId]);
  // The chat was closed in the main window (its tab) or ended: let it go, so the next open finds the page's
  // chats again. WHY "seen, then gone": a new chat reaches this list a moment after it starts.
  // Every chat seen, not only the last: one page's chat can be closed while another page is on screen.
  const seenChats = useRef(new Set<string>());
  useEffect(() => {
    const id = assistant.sessionId;
    if (!id || !sessions) return;
    if (sessions.some((s) => s.id === id)) { seenChats.current.add(id); return; }
    if (seenChats.current.delete(id)) { forgetAssistant(id); setChatOpen(false); }
  }, [sessions, assistant.sessionId, forgetAssistant, setChatOpen]);
  // Closing a page stops its approved program.
  const runsPrograms = open && load.state === 'ready' && !awaitingApproval && !!loadedPage?.connections?.some((c) => c.kind === 'program' && c.approved);
  const programFrame = load.state === 'ready' ? load.doc : null;
  useEffect(() => {
    if (!runsPrograms || pageId === null) return;
    const stopFor = pageId;
    return () => { void pagesBridge()?.stopPrograms?.(stopFor)?.catch?.(() => { /* the program ends with its window anyway */ }); };
  }, [runsPrograms, pageId, programFrame]);
  // Files a page picked are let go when its frame goes away (closed, switched, rebuilt), so a
  // handle never outlives the page that was given it (files design review 1, finding 7).
  // A chooser left open belongs to the page that asked: switching pages closes it, so it never
  // shows another page's name over an ask main would refuse (code review 1, finding 11).
  useEffect(() => () => {
    const call = chooserCallRef.current;
    if (!call) return;
    chooserCallRef.current = null;
    setChooser(null);
    call.answer({ ok: false, op: 'cancel', code: 'CANCELLED', message: 'The page was closed.' });
  }, [pageId]);
  const usesFiles = open && load.state === 'ready' && !awaitingApproval && !!loadedPage?.connections?.some((c) => c.kind === 'files' && c.approved);
  useEffect(() => {
    if (!usesFiles || pageId === null || !getCapabilities().pageFiles) return;
    const closeFor = pageId;
    return () => { void pagesBridge()?.files?.(closeFor, { op: 'close' })?.catch?.(() => { /* benign: the handles go with the window anyway */ }); };
  }, [usesFiles, pageId, programFrame]);
  // The page's live sockets live only as long as ITS frame: not while the view is
  // closed, awaiting approval or loading, and a new document is a new frame.
  usePageSockets(frameRef, pageId, open && load.state === 'ready' && !awaitingApproval, load.state === 'ready' ? load.doc : null, pagesBridge, videoProfileOf);
  // WHY here and not at load time: the walled-off address (pages sharing task 19) is asked for only when the frame is about to be
  // drawn. A page waiting for a yes (awaitingApproval) draws no frame, and an address nobody fetches is dropped by main after five minutes.
  // On a host without the wall (a phone's browser, the Android app) this answers 'srcdoc' and the frame is drawn exactly as before.
  // WHY not tied to `open`: the frame is also kept (hidden) while Office has documents open, and it must keep its address then, not be re-framed.
  const wallFrame = useWallFrame('page', load.state === 'ready' && !awaitingApproval ? load.doc : null);
  /** The band's refresh button is how a person asks the page for fresh
   *  information; the page hears it through `youcoded.onRefresh` (§5). */
  const askPageToRefresh = () => {
    const frame = frameRef.current?.contentWindow;
    // A page that only reads its folder when it opens is opened again; otherwise its button would do nothing.
    if (frame !== refreshListenerRef.current && loadedPageRef.current?.connections?.some((c) => c.kind === 'files' && c.approved)) { setReloadTick((n) => n + 1); return; }
    frame?.postMessage({ type: PAGE_REFRESH_MESSAGE }, '*');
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

  // The assistant shows over a page that is open and approved, and over one that could not be opened (it is who can
  // fix it). On a phone it is a sheet over the page (no room beside it); on a computer it floats.
  const failedKind = load.state === 'failed' ? load.failure.kind : null;
  const chatAvailable = open && !!summary && summary.home.kind !== 'builtin'
    && ((load.state === 'ready' && !awaitingApproval) || failedKind === 'broken' || failedKind === 'damaged-data');
  const reload = () => setReloadTick((n) => n + 1);
  const tryAgain = () => { setRetrying(true); reload(); };
  const waiting = load.state === 'loading' || load.state === 'failed';
  // "Start empty" writes a fresh, empty record; the host keeps a copy of the unreadable file first.
  const startEmpty = () => {
    if (pageId === null) return;
    void pagesBridge()?.setData(pageId, null).then((r) => {
      if (r.ok) reload();
      else setLoad({ state: 'failed', failure: { kind: 'damaged-data', message: r.message } });
    }, () => setLoad({ state: 'failed', failure: { kind: 'damaged-data', message: 'The page data could not be written.' } }));
  };
  const showChat = chatAvailable && chatOpen;
  const InboxSide = inboxExtras().Side;

  // On a short window (large text) these scroll with the list; pinned, they pushed the person's own pages out of view.
  const railButtons = (
    <div className={`flex flex-col gap-2 ${shortRail ? 'px-1 py-2' : 'p-3'}`}>
      {/* The welcome card owns the primary action when the library is empty (G-4). */}
      {/* WHY "Add a page" (approved): the same words and the same popup as the library's button. */}
      {(ownPages.length > 0 || listOnTop) && <AddPageButton onCreate={onCreatePage}
        render={(open) => <Button variant="primary" onClick={open} className="w-full justify-center rounded-full"><PlusGlyph />Add a page</Button>} />}
      <Button variant="secondary" onClick={managePages} className="w-full justify-center rounded-full">
        <PagesIcon className="w-3.5 h-3.5" />
        Manage pages
      </Button>
    </div>
  );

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
        extra={phoneLayout && asideShown && (pageId !== null || welcomeFirst) ? (
          <div className="bg-inset rounded-md p-0.5">
            <Tooltip text={listOnTop ? 'Show the page' : 'Show the page list'} placement="bottom">
              <button type="button" aria-label={listOnTop ? 'Show the page' : 'Show the page list'} aria-pressed={listOnTop}
                onClick={() => { setPhoneListOpen(!listOnTop); setListAsked(!listOnTop); }}
                className={`px-2 py-1 rounded-[var(--radius-toggle)] transition-colors flex items-center ${listOnTop ? 'bg-accent text-on-accent' : ON_INSET_CONTROL}`}>
                <RailToggleGlyph collapsed={!listOnTop} />
              </button>
            </Tooltip>
          </div>
        ) : undefined}
        icon={summary ? <PageGlyph icon={summary.icon} customIcon={summary.customIcon} className="w-4 h-4" /> : <PagesIcon className="w-4 h-4" />}
        // Its own gap: a phone's header puts this inside a heading, where the name and its buttons would
        // otherwise sit inline, touching. A phone wraps the buttons under a long name instead of crushing
        // the name to "Tr…"; the computer's one-line band never wraps.
        title={<span className={`flex items-center gap-x-2 gap-y-1 min-w-0 ${phoneLayout ? 'flex-wrap' : ''}`}>
          {/* WHY a second group: on a computer the name is cut short first, then the notes, so the two buttons
              after them are never pushed under the window's own. A phone lays every part out in the one row. */}
          <span data-page-band-notes={phonePlaces ? undefined : true} className={phonePlaces ? 'contents' : 'flex min-w-0 items-center gap-2 overflow-hidden py-1'}>
            <span className={phonePlaces ? 'truncate max-w-full' : 'truncate min-w-16 max-w-max flex-1'}>{title || 'Pages'}</span>
            {/* Freshness is the app's, not the page's: the app made the request. */}
            {summary && !awaitingApproval && <PageFreshness page={summary} onRefresh={askPageToRefresh} />}
            {summary && !awaitingApproval && <PageCodeChanged page={summary} />}
          </span>
          {/* WHY (approved: "Sharing happens in a three-step popup opened from a Share button on the page"): not on a built-in page, which is not the person's to share. */}
          {summary && !awaitingApproval && !summary.broken && summary.home.kind !== 'builtin' && <PageShareButton pageId={summary.id} name={summary.name} />}
          {/* The page's Settings window (pages-finish deck 2, Q-settingswindow:
              "opened from its card and its top band"). Not on a built-in page. */}
          {summary && summary.home.kind !== 'builtin' && (
            <Tooltip text="Page settings" placement="bottom">
              <Button size="icon-sm" variant="ghost" aria-label={`Settings for ${summary.name}`} className="w-6 h-6 shrink-0"
                data-page-band-settings onClick={() => setPageSettingsOpen(true)} style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
                <span className="text-fg-muted"><CogIcon size={14} /></span>
              </Button>
            </Tooltip>
          )}
        </span>}
      />}

      {open && connection && <ConnectionStrip sessionId="" noDraft ownBackend={connection.ownBackend} onUsePhoneOnly={connection.onUsePhoneOnly}
        conversationStatus={connection.conversationStatus === 'reconnecting' ? 'reconnecting' : undefined} />}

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
          {/* Short window: the outer box scrolls list and buttons together. Only classes change, so an open
              "Add a page" popup survives a resize or a text-size change. */}
          <div className={shortRail ? 'scroll-mask flex-1 overflow-y-auto' : 'flex-1 min-h-0 flex flex-col'}>
          <div className={shortRail ? 'p-2' : 'scroll-mask flex-1 overflow-y-auto p-2'}>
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
          {railButtons}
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
              <OfficeView projectRoot={projectRoot} visible={open && isOffice} onAsked={canAskAboutFiles ? backToChat : undefined} />
            </div>
          )}
          {open && isAutomations && (
            <div className="absolute inset-0"><AutomationsView visible={open && isAutomations} /></div>
          )}
          {open && isInbox && <div className="absolute inset-0"><InboxView narrow={phoneLayout} sessions={sessions} onOpenChat={(id) => onShowChat?.(id)} /></div>}
          {open && <>
          {saveProblem && <PageSaveNotice problem={saveProblem} cantReach={link.unreachable} onDiscard={discardSave} onHeight={setNoticeHeight} />}
          {blockedShown && <PageBlockedNotice words={blockedShown.words} top={bannerInset} onHeight={setNoticeHeight} onDismiss={() => setBlocked(null)}
            onFix={blockedShown.error !== undefined && chatAvailable ? () => askInChat(pageErrorDraft(blockedShown.error!)) : undefined} />}
          {refusedKey && (refusedKey.kind === 'key' || refusedKey.kind === 'device') && <PageKeyNotice service={refusedKey.service} top={bannerInset} onHeight={setNoticeHeight}
            onPaste={setUpHere() ? askForNewKey : undefined} />}
          {load.state === 'idle' && loaded && !failed && !isBuiltinBody && !listOnTop && <ScreenMark name="pages" />}
          {load.state === 'ready' && pageId && <ScreenMark name={`pages/${pageFocus ? 'focus' : 'page'}/${pageId}`} />}
          {load.state === 'idle' && !loaded && <LoadingState what="pages" />}
          {load.state === 'idle' && loaded && failed && <ErrorState message="The list of pages could not be read." onRetry={() => void refreshPages()} />}
          {emptyPages && (
            <div className="scroll-mask absolute inset-0 overflow-y-auto flex flex-col">
              <PagesEmptyCard onMake={onCreatePage} />
            </div>
          )}
          {load.state === 'idle' && loaded && !failed && !isBuiltinBody && ownPages.length > 0 && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 select-none">
              <div className="text-sm font-medium text-fg-2">No page selected</div>
              <div className="text-xs text-fg-muted">Pick one from the list, or add a page.</div>
            </div>
          )}
          {link.unreachable && waiting && !retrying && (
            <div className="p-6 max-w-xl mx-auto">
              <ErrorState message={CANT_REACH_COMPUTER} onRetry={tryAgain} />
            </div>
          )}
          {(link.unreachable ? retrying && waiting : load.state === 'loading') && <LoadingState what={title} verb="Opening" />}
          {!link.unreachable && load.state === 'failed' && (
            <div className="p-6 max-w-xl mx-auto">
              <ErrorState message={failedKind === 'damaged-data' && chatAvailable ? `${load.failure.message} Start empty keeps a copy of the old file first.` : load.failure.message} onRetry={reload} moreActions={chatAvailable ? [
                { label: 'Fix in chat', onClick: () => askInChat(failedKind === 'damaged-data'
                  ? 'This page’s saved entries (data.json) can’t be read. Please repair the file without losing any entries.'
                  : 'This page’s page.json file can’t be read. Please fix it.') },
                // Last: it is the one that gives the entries up.
                ...(failedKind === 'damaged-data' ? [{ label: 'Start empty', onClick: startEmpty }] : []),
              ] : undefined} />
            </div>
          )}
          {/* A page awaiting approval stays closed: the approval shows in place of it, so nothing runs. */}
          {load.state === 'ready' && awaitingApproval && notNowFor !== load.page.id && (
            // A page opened on its own (a pinned button) goes back where the person was; one picked from the list stays.
            <PageApproval page={load.page} startAddresses={keptAddresses[load.page.id]} onNotNow={() => { if (pageFocus) dispatch({ type: 'PAGE_VIEW_CLOSED' }); else setNotNowFor(load.page.id); }} />
          )}
          {load.state === 'ready' && awaitingApproval && notNowFor === load.page.id && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 px-6 text-center select-none">
              <div className="text-sm font-medium text-fg-2">Not allowed yet</div>
              <div className="text-xs text-fg-muted">This page stays closed until you allow what it asks for.</div>
              <Button size="sm" className="mt-2" onClick={() => setNotNowFor(null)}>Review and allow</Button>
            </div>
          )}
          {/* Asking main for the page's own address: the same "Opening" line the page shows while it is read. */}
          {load.state === 'ready' && !awaitingApproval && wallFrame.mode === 'opening' && <LoadingState what={title} verb="Opening" />}
          {load.state === 'ready' && !awaitingApproval && wallFrame.mode === 'failed' && (
            <div className="p-6 max-w-xl mx-auto">
              <ErrorState message={wallFrame.message} onRetry={wallFrame.retry} />
            </div>
          )}
          {/* WHY (task 20 fallback): someone else's page is never drawn without the wall. The Android app says where it opens instead; elsewhere the standard notice has Try again (capabilities can arrive after the first draw). */}
          {load.state === 'ready' && !awaitingApproval && wallFrame.mode === 'srcdoc' && foreignPageNeedsWall(summary?.foreign) && (
            <div className="p-6 max-w-xl mx-auto">
              {isAndroid() ? <Callout tone="info">{OPENS_ON_COMPUTER_MESSAGE}</Callout>
                : <ErrorState message={WALL_FAILED_MESSAGE} onRetry={() => { if (pageId !== null) dispatch({ type: 'PAGE_OPENED', pageId }); }} />}
            </div>
          )}
          {load.state === 'ready' && !awaitingApproval && ((wallFrame.mode === 'srcdoc' && !foreignPageNeedsWall(summary?.foreign)) || wallFrame.mode === 'ready') && (
            <iframe
              // WHY: a reload asked for on purpose (Discard, Put back) must be a new frame even when the document reads
              // the same, or the page keeps what it was showing.
              key={load.tick}
              ref={frameRef}
              // WHY one or the other: on the computer the page loads from its own walled-off address; elsewhere it is the in-page
              // frame it has always been. Never both, and never a silent fall back from one to the other.
              {...(wallFrame.mode === 'ready' ? { src: wallFrame.url } : { srcDoc: load.doc })}
              // WHY the name: main's frame guard (page-frame-guard.ts) learns which frames are
              // pages by it, and refuses to let one navigate itself away (design §4).
              name={PAGE_FRAME_NAME}
              sandbox="allow-scripts allow-forms"
              style={frameInset || unsavedInset ? { top: frameInset || undefined, height: `calc(100% - ${frameInset + unsavedInset}px)` } : undefined}
              className={`scroll-mask-frame absolute inset-0 w-full h-full border-0 ${seeThrough ? '' : 'bg-canvas'}`}
              title={title}
            />
          )}
          {/* The floating chat (round 3): a compact card over the page's bottom right, and while it is hidden a round
              chat button in the same corner. On a phone it spans the width less a margin, so the page stays visible above. */}
          {/* WHY the floating chat is a Pages panel (round 4, Destin: "we need a conversation/chat window that feels
              native to these screens"): the same screen-pane surface as the page list, so every theme frames it the
              way it frames that list. Round 5: floating, not docked beside the page (Destin picked it). */}
          {/* WHY (pages sharing, approved update banner): the notice for a page that has a newer version; the frame above gives up its room. */}
          {load.state === 'ready' && !awaitingApproval && summary && <PageUpdateBanner pageId={summary.id} name={summary.name} onKeepChanges={onKeepChanges} />}
          {showChat && summary && (
            <PageChatPane key={`${chatSessionId}:${draftTick}`} page={summary} sessionId={chatSessionId} chat={chatInfo} sessionName={chatSessionName}
              status={isWorkbenchMode() ? 'ready' : assistant.status} error={assistant.error}
              chats={assistant.chats} onListChats={assistant.refreshChats} onOpenChat={assistant.openChat}
              onNewChat={assistant.startNew} onRetry={assistant.open}
              onHide={() => { setFocusFor(null); setChatOpen(false); }}
              // Not before the waiting draft is in the box: the pane is drawn again then.
              wantFocus={focusFor === summary.id && !keepMessage} onFocused={() => setFocusFor(null)}
              // Another window's chat is not in `sessions`; App brings that window forward.
              onOpenFile={chatSessionId && onShowChat ? () => onShowChat(chatSessionId) : undefined}
              notice={<>
                <PageNotesStrip control={pageNotes} sessionId={chatSessionId} onNewChat={() => { void assistant.startNew(); }} />
                {keepPending && <KeepChangesTray pageId={summary.id} name={summary.name} onDone={() => setKeepPending(false)} />}
              </>}
              tray={keepPending ? undefined : drawnTray ?? undefined}
              beforePutBack={beforePutBack} afterPutBack={afterPutBack}
              permission={chatSessionId ? chatPermission?.(chatSessionId) ?? null : null}
              className={`screen-pane screen-pane--panel page-chat-floating absolute right-3 bottom-3 z-10 rounded-xl bg-canvas${seeThrough ? ' panel-glass' : ''}`}
              style={{ ...(narrow ? { left: 12, height: '62%' } : { width: PAGE_CHAT_FLOAT_WIDTH, height: 'min(75%, 560px)' }), ...(unsavedInset ? { bottom: unsavedInset, maxHeight: `calc(100% - ${unsavedInset + 12}px)` } : {}) }} />
          )}
          {chatAvailable && !chatOpen && summary && (
            // WHY the place on a wrapper: the button's own classes are its primitive's (icon-lg); where it sits and
            // its lift over the page (page-chat.css) are the wrapper's.
            <div className="page-chat-fab absolute right-4 bottom-4 z-10 rounded-full" style={unsavedInset ? { bottom: unsavedInset + 16 } : undefined}>
              <Tooltip text="Chat about this page" placement="top">
                <Button variant="primary" size="icon-lg" aria-label={`Chat about ${summary.name}`} onClick={() => setChatOpen(true)}>
                  <ChatIcon className="w-5 h-5" />
                </Button>
              </Tooltip>
            </div>
          )}
          </>}
        </div>
        {open && isInbox && !phoneLayout && InboxSide && (
          <aside className={`screen-pane screen-pane--panel inbox-manager relative shrink-0 rounded-xl overflow-hidden bg-canvas${seeThrough ? ' panel-glass' : ''}`}><InboxSide sessions={sessions} /></aside>
        )}
      </div>
    </div>
    <PageSettingsDialog page={pageSettingsOpen ? summary : null} onClose={() => setPageSettingsOpen(false)} // Connect closes settings; a different page id (Open in Automations) also opens that page.
      onConnect={(id) => { setPageSettingsOpen(false); if (id !== pageId) dispatch({ type: 'PAGE_OPENED', pageId: id }); }}
      onEdit={onEditPage ? (p) => { setPageSettingsOpen(false); onEditPage(p); } : undefined}
      onOpenOnPhone={setUpHere() ? () => { setPageSettingsOpen(false); window.dispatchEvent(new CustomEvent(OPEN_REMOTE_ACCESS_EVENT)); } : undefined} />
    <PageFileChooser page={chooser ? summary : null} mode={chooser}
      onChoose={(c) => {
        const call = chooserCallRef.current;
        const ask = chooser?.ask;
        chooserCallRef.current = null;
        setChooser(null);
        if (!call || !ask || pageId === null) return;
        const b = pagesBridge();
        if (!b?.files) { call.answer({ ok: false, op: 'choose', code: 'UNSUPPORTED', message: 'This window cannot use files.' }); return; }
        b.files(pageId, { op: 'choose', ask, folder: c.folder, file: c.file, ...(call.data !== undefined ? { data: call.data, encoding: call.encoding } : {}) })
          .then(call.answer, () => call.answer({ ok: false, op: 'choose', code: 'FAILED', message: 'The file could not be used.' }));
      }}
      onClose={() => {
        const call = chooserCallRef.current;
        const ask = chooser?.ask;
        chooserCallRef.current = null;
        setChooser(null);
        if (ask && pageId !== null) void pagesBridge()?.files?.(pageId, { op: 'cancel', ask })?.catch?.(() => {}); // benign: cancelling an ask whose page is already closing
        call?.answer({ ok: false, op: 'cancel', code: 'CANCELLED', message: 'Nothing was chosen.' });
      }} />
    <PageOpenWebsite page={openAsk ? summary : null} url={openAsk} onConfirm={confirmOpen}
      onClose={(cancelled) => { if (cancelled && pageId) quietUntilRef.current.set(pageId, Date.now() + OPEN_QUIET_MS); setOpenAsk(null); }} />
    </>
  );
}

/** Unsaved data: retrying, or (final) held until copied or discarded. */
function PageSaveNotice({ problem, cantReach, onDiscard, onHeight }: { problem: SaveProblem; cantReach: boolean; onDiscard: (pageId: string) => void; onHeight: (px: number) => void }) {
  const text = `Latest changes to “${problem.name}” are not saved. ${cantReach && !problem.final ? CANT_REACH_COMPUTER : problem.message}`;
  const copy = { label: 'Copy unsaved data', onClick: () => copyUnsavedPageData(problem.pageId) };
  const boxRef = useNoticeHeight(onHeight);
  return (
    <div ref={boxRef} data-page-unsaved="" className="absolute inset-x-0 z-10 p-3" style={{ bottom: 0 }}>
      {/* Solid behind the see-through tint: it can still lie over a built-in screen. */}
      <div className="rounded-lg bg-panel">
        {problem.final ? (
          <Callout tone="danger" role="alert" actions={<>
            <Button variant="secondary" size="sm" onClick={() => onDiscard(problem.pageId)}>Discard</Button>
            <Button variant="primary" size="sm" onClick={copy.onClick}>{copy.label}</Button>
          </>}>{text}</Callout>
        ) : (
          <ErrorState message={`${text} Still trying.`} onRetry={() => retryPageSave(problem.pageId)} moreActions={[copy]} />
        )}
      </div>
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
  // Pages-finish step 4 (Q-blocked note: "a visual indication that something behind that button
  // … is waiting"): a dot on the page whose automation waits, and on Automations itself.
  const waiting = useAutomationsWaiting();
  const inboxWaits = useInboxDot();
  const waits = page.id === INBOX_PAGE_ID ? inboxWaits : page.id === AUTOMATIONS_PAGE_ID ? waiting.total > 0 : waiting.pages.has(page.id);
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
      {waits && <span className="shrink-0 w-2 h-2 rounded-full bg-amber-700" role="img" aria-label="Waiting for you" data-rail-waiting />}
      {/* WHY: an update for this page is seen without opening it (stays after "Later"). */}
      <RailUpdateDot pageId={page.id} />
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

import type { SessionProvider } from '../../shared/types';
import { KeepGoingRow } from './KeepGoingRow';
import { ReadAloudHost } from './read-aloud/ReadAloudHost';
import { announceFailed } from '../utils/announce';
import { useModelProviderType } from '../hooks/use-provider-type';
import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from 'react';
import { useChatState, useChatDispatch } from '../state/chat-context';
import { shouldRenderAssistantTurn, canKeepGoing, type AssistantTurn } from '../state/chat-types';
import QueuedMessagesStrip from './QueuedMessagesStrip';
import { workbenchQueuePreview, workbenchModelLoading } from '../workbench-mode';
import ToolCard from './ToolCard';
import type { PromptCardButton } from './PromptCard';
import ChatTimelineRow, { type TimelineRowActions } from './ChatTimelineRow';
import { answerPrompt } from '../state/prompt-input';
import { findArchiveBoundary } from '../state/archive-boundary';
import { projectTimeline } from '../state/timeline-presentation';
import ThinkingIndicator from './ThinkingIndicator';
import BrowserAskCard, { PhoneBrowserAskCard } from './browser/BrowserAskCard';
import { MediaAskCard } from './media/MediaAskCard';
import { PendingAskBubble } from './PendingAskBubble';
import { browserSupported } from '../state/browser-store';
import AttentionBanner from './AttentionBanner';
import ModelLoadingBar from './ModelLoadingBar';
import { useObservedRef } from '../hooks/use-observed-ref';
import { useReturnWarm } from '../hooks/use-return-warm';
import { useEntryFolding } from '../hooks/use-entry-folding';
import { planFirstDraw, timelineEntryKey } from '../state/first-draw-plan';
import { markNotifySeen, setChatShown, setLatestNotify, useNotifyOnScreen, useNotifySeen } from '../state/notify-seen';
import { messageTimeMarks } from '../state/message-time-marks';
import { useNarrowViewport } from '../hooks/use-narrow-viewport';
import { prefersTouchInput } from '../utils/touch-input';
import { KEYBOARD_OFFSET_EVENT } from '../hooks/keyboard-live-lift';   // its own home: the scroll-listener check reads the name there
import { useTapOutsideClosesKeyboard } from '../hooks/use-tap-outside-closes-keyboard';
import { keyboardContentLift } from '../state/keyboard-lift';
import { SessionContextBanner } from './SessionContextBanner';
import SessionContextPopup from './SessionContextPopup';
import { useAttentionClassifier } from '../hooks/useAttentionClassifier';
import { useTheme } from '../state/theme-context';
import ChatEdgeFade from './ChatEdgeFade';
import { useOneShotWindow } from '../hooks/use-one-shot-window';
import { useSwitchFirstFrame } from '../hooks/use-switch-first-frame';
import { useArtifactSelector, useArtifactDispatch } from '../state/ArtifactContext';
import { SessionDrawer } from './SessionDrawer';
import { useActiveProject } from '../hooks/useActiveProject';
import { assistantName } from '../utils/assistant-name';
import { ChatFindBar } from './ChatFindBar';
import { isTypingTarget } from '../utils/is-typing-target';
import { CardKeysLiveContext } from '../state/card-keys-context';
import { OnScreenContext } from '../state/on-screen-context';
import { useStickToBottom } from '../hooks/use-stick-to-bottom';

// Matches the .jump-to-bottom exit transition in globals.css.
const JUMP_FADE_MS = 180;
/** Keys the browser scrolls the chat with by itself (ChatView only listens to note them). */
const NATIVE_SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', ' ']);
import { useSessionPreviewListener } from '../hooks/useSessionPreviewListener';
import { helperAsksOf } from '../utils/specialist-cards';
import { useScreenOpen, ScreenMark } from '../shoot-mode';
import { useBrowserExpanded } from '../state/browser-store';
import { summariseAndContinue } from '../state/native-slash-actions';
import { HistoryTopMarker, useHeldFlag } from './HistoryTopMarker';
import ErrorBoundary from './ErrorBoundary';

/** How long the prepend anchor keeps correcting for late-laying-out content
 *  (code blocks, images) before it lets go. Long enough for markdown to settle,
 *  short enough that it can never feel like the view is fighting you. It only ever
 *  corrects the entry's movement within the document, never the reader's own scrolling. */
const ANCHOR_SETTLE_MS = 700;

/** The entry held in place while an older page is prepended: where it sits in the scrolled document. */
interface PrependAnchor { el: Element; key: string | null; docTop: number }

/** Retry budget for a page main could not LOCATE (`unresolved`) — as opposed to
 *  a page that genuinely does not exist. The usual cause is a just-resumed
 *  Claude Code session whose SessionStart hook has not reported its transcript
 *  path yet, so the window that matters is a second or two; the cap exists so a
 *  transcript that never resolves cannot become a permanent background poll for
 *  as long as the conversation stays open. Doubling from 400ms, capped: 8
 *  attempts span ~13s. */
const UNRESOLVED_RETRY_MS = 400;
const UNRESOLVED_RETRY_MAX_MS = 3000;
const UNRESOLVED_RETRY_LIMIT = 8;

interface Props {
  sessionId: string;
  /** Older history for a chat that is not running (a past chat opened on the phone, state/past-chat-reader.ts):
   *  main cannot locate a transcript for its placeholder id, so the caller reads the pages itself. */
  olderPage?: (cursor: unknown) => Promise<{ events: any[]; cursor: any; hasMore: boolean } | null>;
  visible: boolean;
  /** True when this is the ACTIVE session, regardless of whether the user is
   *  currently on its chat or terminal tab. Distinct from `visible`, which is
   *  false for the active session's chat while its terminal is showing — see
   *  the root element's style block for why the two axes are hidden
   *  differently. */
  sessionActive: boolean;
  /** Working directory of the session — used to resolve the active project for the artifact drawer. */
  cwd?: string;
  /** Game pane content, when the multiplayer panel is open. Rendered in the
   *  framed-shell's right slot (same chrome as the artifact drawer). Only the
   *  active session's ChatView receives this — App passes null otherwise. When
   *  present it takes precedence over the artifact drawer in the right slot. */
  gamePane?: React.ReactNode;
  /** Runtime backend — forwarded to useAttentionClassifier so it
   *  short-circuits for sessions without a PTY (native harness). */
  provider?: SessionProvider;
  /** Opens Settings → Model Providers. Threaded to the AttentionBanner so a
   *  provider-config error bubble (missing/disabled key) can jump the user
   *  straight to the fix. App owns Settings open-state, so it passes this down. */
  onOpenProviderSettings?: () => void;
  /** Plan-limit card's Switch providers button (Sign in with ChatGPT): opens
   *  the model picker. The banner shows it only for a plan-limit error. */
  onSwitchProviders?: () => void;
  /** Plan-limit card's Upgrade plan button: opens OpenAI's upgrade page. */
  onUpgradePlan?: () => void;
  /** Official ChatGPT route's limit card: opens ChatGPT's usage page. */
  onManageUsage?: () => void;
  /** OpenRouter "not enough credit" card: opens OpenRouter's add-credit page. */
  onAddCredit?: () => void;
  // Task 12 (docked strip, replaces Task 11's UserMessage-bubble affordances):
  // App owns the native:queue-remove invoke, the QUEUED_MESSAGE_REMOVED
  // dispatch, the toast state, and the input-bar ref the Edit flow refills —
  // none of which ChatView/QueuedMessagesStrip have access to, so these are
  // threaded straight through to the strip. sessionId is explicit (not
  // closed over) because App wires ONE pair of handlers shared across every
  // session's ChatView instance.
  onCancelQueued?: (sessionId: string, queueId: string) => void;
  onEditQueued?: (sessionId: string, queueId: string, text: string) => void;
  onSendQueuedNow?: (sessionId: string, queueId: string) => void;
  /** A phone is filling this conversation right now, or is about to (it was just switched to and is not watched yet). While the
   *  conversation has no content yet, the screen says it is catching up instead of drawing an empty conversation (one-core R5-3).
   *  Never set on the computer. */
  filling?: boolean;
  /** Fake local-model state solely for the workbench width review; no engine. */
  modelLoadingDemo?: boolean;
  /** Native session's model id and provider type (strings: stable props). The
   *  error card names the provider and picks its billing page from them. */
  model?: string;
  providerType?: string;
  /** The buddy's chat window hosts this view (buddy rebuild, 2026-10-25). It has no room for a side pane, so it never opens
   *  the files drawer or a game, and a Preview card asks the main window instead of opening one here. Spacing is the
   *  buddy's own CSS (buddy.css), not this flag. */
  compact?: boolean;
}

// Memoised at the bottom of the file — see the WHY there.
// The loading strip's workbench review states. 29.3 GB is the Z13's 27B model.
const DEMO_INFO = { modelId: 'Qwen3.8-27B-UD-Q8_K_XL', sizeBytes: 29.3 * 1024 ** 3 };
const DEMO_BASE = { modelState: 'loading' as const, modelInfo: DEMO_INFO, loadedBytes: null, loadExpectedMs: null, everResident: false, isThinking: false };
const MODEL_LOADING_DEMOS: Record<string, Omit<React.ComponentProps<typeof ModelLoadingBar>, 'onReload' | 'ref'>> = {
  '1': { ...DEMO_BASE, modelInfo: { modelId: 'Qwen3-8B-Q4_K_M.gguf', sizeBytes: 8 * 1024 ** 3 } },
  reading: { ...DEMO_BASE, loadedBytes: 11.4 * 1024 ** 3 },
  finishing: { ...DEMO_BASE, loadedBytes: 29.3 * 1024 ** 3 },
  timed: { ...DEMO_BASE, loadExpectedMs: 14_000 },
  unloaded: { ...DEMO_BASE, modelState: 'sleeping', everResident: true },
};

function ChatView({ sessionId, olderPage, visible, sessionActive, cwd, gamePane, provider, onOpenProviderSettings, onSwitchProviders, onUpgradePlan, onManageUsage, onAddCredit, onCancelQueued, onEditQueued, onSendQueuedNow, filling, modelLoadingDemo, model, providerType, compact }: Props) {
  const demoLoading = modelLoadingDemo ? workbenchModelLoading() : null; // workbench review only
  // Paused while hidden: an unstamped session's lookup registers a listener and reads
  // the provider lists, and a hidden tab does no work (performance.md rule 2).
  // Guard: use-provider-type.test.tsx "a paused caller…".
  const native = provider === 'native';
  const activeProviderType = useModelProviderType(native ? model : null, native ? providerType : null, !visible);
  const state = useChatState(sessionId, { paused: !visible }); // WHY paused: hidden, it redrew per streamed word; live again on show (see useChatState)
  const dispatch = useChatDispatch();
  // WHY (review F9): the control card's Try again needs to read this chat's live state, so a refused retry ("still working") can leave by itself
  // when the reply ends. A ref (not a new subscription) keeps the latest state reachable without re-rendering any row.
  const stateRef = useRef(state);
  stateRef.current = state;
  const getSessionForRows = useCallback((id: string) => (id === sessionId ? stateRef.current : undefined), [sessionId]);

  // WHY (one-core R5-3): a phone watches only a few conversations, so switching to one it has not opened means its content is still
  // on its way. Until some arrives, the input bar's connection strip says "Catching up with your computer…" (ConnectionStrip.tsx),
  // and this view does not draw the "Start a conversation" hint, which would claim a conversation with history is empty.
  const waitingForFill = !!filling && state.timeline.length === 0;
  const { showTimestamps, reducedEffects } = useTheme();

  // Motion on a SESSION SWITCH only.
  //  • `sessionActive`, not `visible` — `visible` also flips on the Ctrl+`
  //    chat↔terminal toggle, which is frequent; a switch is deliberate.
  //  • the trailing `&& sessionActive` makes it one-directional: the window
  //    also opens when the pane goes INACTIVE, and this is what suppresses it.
  //  • `reducedEffects` is folded in here rather than at the class, so the
  //    timer never even starts when the user has effects off.
  const arriving = useOneShotWindow(sessionActive) && sessionActive && !reducedEffects;
  // Artifact drawer state, read from the artifact store. WHY narrow selectors (perf,
  // 2026-09-23): the whole state redrew every open chat on ANY session's file write.
  const drawerOpen = useArtifactSelector((s) => s.drawerOpenBySession[sessionId] ?? false);
  const drawerExpandedFlag = useArtifactSelector((s) => s.drawerExpanded);
  const artifactDispatch = useArtifactDispatch();
  // Preview cards (SessionRefActions, deep in the chat tree) ask for a past
  // conversation by event. Mounted here — not in SessionDrawer, which is
  // unmounted until it opens — so it hears the very first Preview click.
  // `sessionActive` gates which of the many mounted ChatViews actually
  // responds — see the WHY comment inside the hook (deliberately not
  // `visible`, which also depends on the chat/terminal toggle).
  useSessionPreviewListener(sessionId, sessionActive && !compact, artifactDispatch);
  // WHY drawerOpen &&: expand is app-wide, so ungated it hid every OTHER session's chat.
  const drawerExpanded = drawerOpen && drawerExpandedFlag;
  // The game pane and artifact drawer share the framed-shell's right slot.
  // The game pane wins when both are somehow open (App also enforces mutual
  // exclusivity, so this is just a render-time safety net).
  const gameOpen = !!gamePane;
  // The Browser panel's Expand (only while it is the side pane: closing it,
  // or opening Games over it, ends the expansion — browser-store).
  const sidePaneExpanded = useBrowserExpanded(sessionId);
  // Either occupant means the right slot is in use → frame the chat accordingly.
  const rightPaneOpen = gameOpen || drawerOpen;

  // Resolve the active project when the artifact drawer opens — SessionDrawer's
  // in-place `save` IPC needs projectRoot/id/name. Lazy + non-blocking (renders
  // with empty strings until it resolves). Shared with TerminalRightSlot via
  // the useActiveProject hook so both resolve the same target.
  const activeProject = useActiveProject(cwd, drawerOpen);

  // Backfill this session's artifact list from the on-disk sidecar so the chat
  // artifact drawer AND inline filepath pills work immediately after an app
  // reload/restart. WHY: the live tracker (App.tsx) only APPENDS to
  // sessionArtifacts on NEW transcript Write/Edit events — without this, a reload
  // leaves the list empty until the next file write, so the drawer shows
  // "0 artifacts" and clicking an inline pill falls back to opening Project View
  // (its no-match behavior) instead of the file. listSession reads the sidecar at
  // cwd and filters by sessionId; the live tracker keeps it current afterward.
  // Not gated on drawerOpen — pills can be clicked without opening the drawer.
  useEffect(() => {
    if (!cwd || !sessionId) return;
    // Remember this session's cwd so the inline filepath pills (rendered deep in
    // markdown, without a cwd prop) can resolve a clicked path against the whole
    // project's artifacts.
    artifactDispatch({ type: 'SET_SESSION_CWD', sessionId, cwd });
    let cancelled = false;
    (window.claude as any).artifacts?.listSession?.(sessionId, cwd)
      .then((res: any) => {
        if (cancelled || !res?.ok || !Array.isArray(res.artifacts)) return;
        artifactDispatch({ type: 'SESSION_ARTIFACTS_LOADED', sessionId, artifacts: res.artifacts });
      })
      // WHY silent: a background pre-warm so inline file pills can resolve; nothing is waiting on it. The files drawer
      // runs its own read and shows its own "Couldn't load this chat's files" notice with Try again when that one fails.
      .catch(() => {});
    return () => { cancelled = true; };
  }, [cwd, sessionId, artifactDispatch]);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  // iPhone only: a tap on the conversation puts the keyboard away (there is no Done bar; see the hook).
  useTapOutsideClosesKeyboard(scrollContainerRef);
  // Keeps the Jump-to-bottom button mounted for its fade-out after atBottom flips
  // true (it unmounts instantly otherwise, which reads as a pop). WHY "mounted"
  // rather than an "exiting" flag set on the flip: that flag only lands in the
  // render AFTER atBottom changes, so for one render the button was unmounted and
  // came back already faded — the exit looked instant.
  const [jumpMounted, setJumpMounted] = useState(false);

  // Auto-scroll ("stick to bottom"). See use-stick-to-bottom.ts for why this is
  // intent-driven instead of observer-driven — the old IntersectionObserver
  // could not see a scroll that a streaming delta undid in the same frame.
  const {
    atBottom, stickRef, scrollToBottom, stickToBottom, jumpToBottom, releaseStick, holdPosition, noteUserScroll,
  } = useStickToBottom(scrollContainerRef);
  useEffect(() => {
    if (!atBottom) { setJumpMounted(true); return; }
    const t = setTimeout(() => setJumpMounted(false), JUMP_FADE_MS);
    return () => clearTimeout(t);
  }, [atBottom]);
  // Task 12 review fix: refs for the --queued-strip-height measurement effect
  // below (chatRootRef = this component's OUTER root; queuedStripRef = the
  // strip's own rendered element).
  const chatRootRef = useRef<HTMLDivElement>(null);
  const queuedStripRef = useRef<HTMLDivElement>(null);
  const modelStatusRef = useRef<HTMLDivElement>(null);
  // Coming back after the model went to sleep: load it and re-read this chat in the background (review deck Q-6).
  useReturnWarm({ rootRef: chatRootRef, sessionId, visible, modelId: state.modelInfo?.modelId, modelState: state.modelState,
    everResident: state.modelEverResident, isThinking: state.isThinking, load: (modelId, sid) => { void window.claude.models.load(modelId, sid); } });
  // Ctrl+F find-over-chat-history. Searches the message timeline (contentRef)
  // via the same CSS-Highlight ContentFindBar the artifact viewer uses.
  const [findOpen, setFindOpen] = useState(false);
  // Photo-only build: only the chat on screen answers to `shoot` (one ChatView per session).
  useScreenOpen('chat/find', () => setFindOpen(true), undefined, visible);

  // "What the assistant was given" — opened ONLY from the strip above the
  // conversation. It used to open itself once per session; Destin chose "never"
  // on review-5 Q-1, with the note that the strip carries the warning state
  // instead. WHY that is the safer default even though the panel matters most on
  // a small model: a panel nobody asked for lands exactly when they were about to
  // type, and an interruption you did not ask for is the fastest way to teach
  // someone to dismiss a warning unread. The strip is amber when something was
  // cut, which is the signal that has to earn the click.
  const [contextPopupOpen, setContextPopupOpen] = useState(false);
  // Photo-only build: same `visible` gating as chat/find above, so only the
  // on-screen session's copy answers.
  useScreenOpen('chat/session-context', () => setContextPopupOpen(true), undefined, visible);

  // Single pass — compute all tool status flags, memoized to avoid re-iterating
  // the Map on every render (toolCalls is a new ref on every reducer dispatch)
  const { hasAwaitingApproval, hasRunningTools, awaitingTools } = useMemo(() => {
    let hasAwaiting = false;
    let hasRunning = false;
    const awaiting: any[] = [];
    for (const id of state.activeTurnToolIds) {
      const t = state.toolCalls.get(id);
      if (!t) continue;
      if (t.status === 'awaiting-approval') {
        hasAwaiting = true;
        awaiting.push(t);
      } else if (t.status === 'running') {
        hasRunning = true;
      }
    }
    return { hasAwaitingApproval: hasAwaiting, hasRunningTools: hasRunning, awaitingTools: awaiting };
  }, [state.toolCalls, state.activeTurnToolIds]);
  // Helper (specialist) requests join the main assistant's at the bottom —
  // see helperAsksOf for why they were invisible before.
  const helperAsks = useMemo(() => helperAsksOf(state.toolCalls), [state.toolCalls]);



  // Find the most recent assistant turn's Anthropic request ID — surfaced on
  // the AttentionBanner only for session-died / error so users can cite it
  // when reporting an issue. Walk the timeline from the end for O(1) typical cost.
  const lastTurnRequestId = useMemo(() => {
    for (let i = state.timeline.length - 1; i >= 0; i--) {
      const entry = state.timeline[i];
      if (entry.kind === 'assistant-turn') {
        return state.assistantTurns.get(entry.turnId)?.anthropicRequestId ?? null;
      }
    }
    return null;
  }, [state.timeline, state.assistantTurns]);

  // Perf (cycle 1, N1): findArchiveBoundary walks the WHOLE timeline backwards
  // looking for the last /compact or /clear marker — and in the common
  // never-compacted case it walks all the way to index 0 and finds nothing. It
  // used to run inline in the render body, i.e. once per render, and a
  // streaming session renders once per delta. The timeline array's identity
  // only changes when an entry is appended (a delta updates assistantTurns,
  // not timeline), so memoising on it turns a once-per-token scan into a
  // once-per-entry scan. Pinned by tests/ChatView-render-cost.test.tsx.
  // WHY: visible boundaries split presentation, never the tools/usage-owning turn.
  // With no boundary the projection preserves the original timeline reference.
  const presentation = useMemo(() => projectTimeline(state.timeline, state.assistantTurns), [state.timeline, state.assistantTurns]);
  const archiveBoundary = useMemo(() => findArchiveBoundary(presentation.timeline), [presentation.timeline]);
  // Phone only: which messages keep their time (state/message-time-marks.ts). Null on a computer, so no row's props
  // change there when a new message arrives.
  // WHY touch as well as narrow (final review: a narrow COMPUTER window gets the phone's spacing, nothing else):
  // width alone hid message times for a mouse user in a half-screen window.
  const narrowView = useNarrowViewport() && prefersTouchInput();
  // Keyed on the reducer's timeline, NOT the turns (performance.md rule 4): the turns change with every streamed word,
  // the set of messages and their times only when a message arrives, and this walks the whole conversation.
  const timeMarks = useMemo(() => (narrowView ? messageTimeMarks(presentation.timeline, presentation.assistantTurns) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above: deliberately not per streamed word
    [narrowView, state.timeline]);
  const streamingTurnId = state.currentTurnId ? presentation.tailTurnIds.get(state.currentTurnId) ?? state.currentTurnId : null;

  // PTY-buffer classifier drives the attention banner. Replaces the old
  // 30s thinking-timeout watchdog + TERMINAL_ACTIVITY heartbeat — the hook
  // reads the xterm buffer directly and decides 'ok' vs. 'stuck'/'shell-idle'/etc.
  useAttentionClassifier(sessionId, {
    isThinking: state.isThinking,
    hasRunningTools,
    hasAwaitingApproval,
    visible,
    currentAttentionState: state.attentionState,
    provider,
  });

  // Scroll to bottom on tab switch / mount. The follow-up ResizeObserver below
  // handles the chrome-height race (input bar can differ per session).
  const wasVisibleRef = useRef(visible);
  useEffect(() => {
    const returned = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!visible) return;
    if (returned) stickToBottom();
    // WHY: a mount/switch RAF can outlive the Find selection that released
    // bottom-stick. Re-arm on an actual tab return, not from that stale RAF.
    const raf = requestAnimationFrame(() => { if (stickRef.current) scrollToBottom(); });
    return () => cancelAnimationFrame(raf);
  }, [visible, stickToBottom, scrollToBottom, stickRef]);

  // Fix: input bar height can differ between sessions (drafts, multi-line),
  // so --bottom-chrome-height changes right after tab switch. App's ResizeObserver
  // updates the CSS var asynchronously, which grows .chat-scroll's padding-bottom
  // AFTER we already scrolled — leaving the last message a few px behind the bar.
  // Re-snap to bottom whenever the chrome-wrapper resizes while stuck && visible.
  useEffect(() => {
    if (!visible) return;
    // Fix: target the BOTTOM chrome-wrapper (input bar) specifically — there are
    // two .chrome-wrapper elements in App.tsx (header + bottom), and plain
    // querySelector returns the first (header), whose height doesn't change per
    // session. The bottom bar is the one whose height varies with drafts/multi-line.
    const chrome = document.querySelector('.chrome-wrapper--bottom');
    if (!chrome) return;
    // WHY the rAF: useChromeMeasurements publishes --bottom-chrome-height from
    // its OWN ResizeObserver on this same element, and observers run in
    // registration order. When ours ran first we pinned against the OLD padding,
    // then the padding grew and nothing re-pinned — a theme with a taller input
    // bar opened 16-24px short of the bottom, the last message under the bar.
    // One frame later every observer has run and the padding is current.
    let raf = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => { if (stickRef.current) scrollToBottom(); });
    });
    observer.observe(chrome);
    return () => { observer.disconnect(); cancelAnimationFrame(raf); };
  }, [visible, scrollToBottom, stickRef]);

  // Auto-scroll when new content arrives and the view is still stuck to the
  // bottom. Keyed on the things that add content — an appended entry, the
  // thinking indicator — not on Map references, which change on every dispatch.
  // Fix: reads stickRef, NOT the atBottom state — a native session dispatches
  // one delta per streamed token, and the state value is a render behind, so a
  // scroll the user just made would be undone before React caught up.
  //
  // Perf (cycle 1, N2): state.lastActivityAt used to be a dep here. The reducer
  // re-stamps it on EVERY streamed delta (and on tool events, heartbeats, …),
  // and scrollToBottom reads scrollHeight — which, right after a commit that
  // dirtied the DOM, is a forced synchronous layout of the whole document (the
  // hook's own PERF note: "a FULL forced reflow of a large transcript"). So a
  // streaming session paid one forced reflow per token. The growth those deltas
  // cause is ALREADY re-pinned by the ResizeObserver on contentRef below, which
  // runs after layout, where the same read is free. Dropping the timestamp
  // loses nothing and removes the per-token reflow. Pinned by
  // tests/ChatView-render-cost.test.tsx.
  useEffect(() => {
    if (stickRef.current) scrollToBottom();
  }, [state.timeline.length, state.isThinking, scrollToBottom, stickRef]);

  // Sending a message re-arms auto-scroll. Without this, reading back through
  // history (which now correctly unsticks) and then sending would leave you
  // parked mid-transcript watching nothing happen. Keyed on timeline length so
  // it fires once per appended entry, and only when that entry is the user's.
  const timelineLength = state.timeline.length;
  const lastEntryRef = useRef<unknown>(undefined);
  useEffect(() => {
    const last = state.timeline[timelineLength - 1];
    // Paged history PREPENDS, which changes the length while the last entry stays
    // the very same object (the reducer spreads the existing tail). Without this
    // identity check, loading older history yanked the view to the bottom whenever
    // the newest entry happened to be the user's — a jump, not a re-arm.
    const prev = lastEntryRef.current as { kind?: string; pending?: boolean; message?: unknown } | undefined;
    const isNewBottomEntry = last !== lastEntryRef.current;
    lastEntryRef.current = last;
    const tail = last as { kind?: string; message?: unknown } | undefined;
    // WHY: the transcript's echo of a message already on screen REBUILDS that bubble (pending → confirmed, same
    // `message` object, chat-reducer TRANSCRIPT_USER_MESSAGE). When another entry lands in the same batch the length
    // changes too, and this used to read the echo as a fresh send and re-pin — yanking a reader who had scrolled up
    // (or jumped to a quote) since sending back to the bottom. Only a genuinely new message re-arms.
    const isEcho = prev?.kind === 'user' && prev.pending === true && tail?.message === prev.message;
    if (isNewBottomEntry && tail?.kind === 'user' && !isEcho) stickToBottom();
    // state.timeline is intentionally not a dep — only its length matters here,
    // and the array identity changes on every reducer dispatch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timelineLength, stickToBottom]);

  // Fix: when a tool/permission card expands at the bottom of the chat, its new
  // content grows below the input bar and the user has to manually scroll. The
  // reducer-based effect above doesn't fire because expansion is local ToolCard
  // state, invisible to ChatView. Watch the content wrapper's size instead and
  // re-stick to bottom on any growth while still stuck.
  const contentRef = useRef<HTMLDivElement>(null);

  // --- Paged history (perf cycle 2) ------------------------------------------
  // Opening a huge conversation renders only its most recent ~30 turns. Older
  // turns arrive when a 1px sentinel above the first entry scrolls into view —
  // the same "don't do the work until it's needed" shape ResumeBrowser uses for
  // its row list.
  const history = state.history ?? { cursor: null, hasMore: false, loading: false };
  const historySentinelRef = useRef<HTMLDivElement | null>(null);
  // Scroll anchoring. Anchored to an ELEMENT, not to a height delta.
  //
  // The first version measured scrollHeight before the fetch and added the growth
  // to scrollTop afterwards. Destin's verdict was "a little jumpy" (2026-08-28),
  // and height arithmetic is why: the number is captured a network round-trip
  // early, so anything that changes height meanwhile corrupts it; it is applied
  // exactly once, so markdown and code blocks that lay out a frame later shift the
  // view again; and it fights Chromium's own scroll anchoring, which is already
  // compensating for the same insertion.
  //
  // Anchoring to the topmost visible entry has none of those failure modes: it
  // measures the drift that ACTUALLY happened and can be re-applied as late
  // content settles, because "put this element back where it was" stays true no
  // matter what else moved.
  const prependAnchorRef = useRef<PrependAnchor | null>(null);
  /** Ends the correction window of the last prepend (see the layout effect below). */
  const endAnchorWindowRef = useRef<(() => void) | null>(null);

  /** The topmost entry still on screen, and where it sits in the SCROLLED DOCUMENT (its distance from the
   *  top of the scrollable content, which scrolling by the reader does not change). Null when nothing is
   *  rendered yet. */
  const captureScrollAnchor = useCallback((): PrependAnchor | null => {
    const scroller = scrollContainerRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return null;
    const scrollerTop = scroller.getBoundingClientRect().top;
    for (const el of Array.from(content.querySelectorAll('.timeline-entry'))) {
      const r = el.getBoundingClientRect();
      if (r.bottom > scrollerTop) return { el, key: el.getAttribute('data-entry-key'), docTop: r.top - scrollerTop + scroller.scrollTop };
    }
    return null;
  }, []);

  /** Backoff state for `unresolved` answers. Load-bearing: an unresolved answer
   *  ends in HISTORY_PAGE_FAILED, which clears `loading`, which re-runs the
   *  observer effect, which re-observes a sentinel that is still on screen and
   *  fires immediately — a request-per-frame busy loop without this gate. */
  const unresolvedRetryRef = useRef({ attempts: 0, notBefore: 0 });
  const unresolvedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The timer fires long after the closure that scheduled it went stale. */
  const loadOlderPageRef = useRef<() => void>(() => {});

  // Card #134 r4: set only by a real failure of the CURRENT conversation's request; cleared by success, Try again, switching conversation.
  const [olderFailed, setOlderFailed] = useHeldFlag(scrollContainerRef, prependAnchorRef, captureScrollAnchor);
  const liveSessionRef = useRef(sessionId); liveSessionRef.current = sessionId;
  const loadOlderPage = useCallback(async () => {
    const cursor = history.cursor;
    if (!cursor || history.loading) return;
    if (Date.now() < unresolvedRetryRef.current.notBefore) return;
    // Announce FIRST: `loading` is the one-in-flight guard, so a second sentinel
    // hit in the same frame must already see it set.
    dispatch({ type: 'HISTORY_PAGE_REQUESTED', sessionId });
    const stillHere = () => liveSessionRef.current === sessionId;    try {
      const page = olderPage ? await olderPage(cursor) : await (window as any).claude?.detach?.requestTranscriptPage?.({ sessionId, beforeCursor: cursor });
      // Main could not LOCATE the transcript — NOT "this is the beginning of the
      // conversation". Recording it as a page would write hasMore:false and a
      // null cursor into the reducer, which removes the sentinel for good and
      // makes the rest of the conversation unreachable in this window (Destin,
      // 2026-09-07). Treat it as a failed fetch, which keeps the cursor, and
      // retry on a timer so it heals without needing a gesture the user may not
      // even be able to make — at the top of the list there is nothing left to
      // scroll, so nothing would re-trigger the sentinel.
      if (page?.unresolved) {
        const retry = unresolvedRetryRef.current;
        if (retry.attempts < UNRESOLVED_RETRY_LIMIT) {
          const delay = Math.min(UNRESOLVED_RETRY_MS * 2 ** retry.attempts, UNRESOLVED_RETRY_MAX_MS);
          retry.attempts += 1;
          retry.notBefore = Date.now() + delay;
          if (unresolvedTimerRef.current) clearTimeout(unresolvedTimerRef.current);
          unresolvedTimerRef.current = setTimeout(() => {
            unresolvedTimerRef.current = null;
            unresolvedRetryRef.current.notBefore = 0;
            void loadOlderPageRef.current();
          }, delay);
        } else if (stillHere()) { console.warn('[chat] older history could not be located after retries'); setOlderFailed(true); }
        dispatch({ type: 'HISTORY_PAGE_FAILED', sessionId });
        return;
      }
      if (page) {
        unresolvedRetryRef.current = { attempts: 0, notBefore: 0 }; if (stillHere()) setOlderFailed(false);
        // Capture just before prepend: streaming during the await may move the anchor.
        prependAnchorRef.current = captureScrollAnchor();
        // WHY: older pages can hold an orphaned tool; preserve main's recovery verdict.
        dispatch({ type: 'HISTORY_PAGE_LOADED', sessionId, events: page.events, cursor: page.cursor, hasMore: page.hasMore, reconcileInterrupted: page.reconcileInterrupted === true, reconcileInterruptedToolIds: page.reconcileInterruptedToolIds, reconcileBackground: page.reconcileBackground === true });
      } else {
        if (stillHere()) { console.warn('[chat] older history request returned nothing'); setOlderFailed(true); }
        dispatch({ type: 'HISTORY_PAGE_FAILED', sessionId });
      }
    } catch (e) {
      // FAILED clears `loading` (a stuck flag would make the rest of the conversation unreachable).
      if (stillHere()) { console.warn('[chat] older history request failed:', e); setOlderFailed(true); }
      dispatch({ type: 'HISTORY_PAGE_FAILED', sessionId });
    }
  }, [dispatch, sessionId, olderPage, history.cursor, history.loading, captureScrollAnchor, setOlderFailed]);

  useEffect(() => { loadOlderPageRef.current = loadOlderPage; });
  useEffect(() => { setOlderFailed(false); }, [history.cursor, history.hasMore]); // refilled by something else: the old failure is moot

  // A pending retry belongs to the conversation that scheduled it. Switching
  // sessions (this component is reused per session id) must not fire it against
  // the new one, and must give the new one a full budget of its own.
  useEffect(() => {
    unresolvedRetryRef.current = { attempts: 0, notBefore: 0 }; setOlderFailed(false);
    return () => {
      if (unresolvedTimerRef.current) clearTimeout(unresolvedTimerRef.current);
      unresolvedTimerRef.current = null;
    };
  }, [sessionId]);

  useEffect(() => {
    if (!history.hasMore || history.loading || !history.cursor || olderFailed) return;
    // No IntersectionObserver (an exotic WebView): fall back to nothing rather
    // than eagerly loading the whole conversation, which is the cost this
    // feature exists to avoid. There is NO scroll-handler backstop — this
    // observer is the only trigger for an older page, so on such a WebView the
    // conversation simply does not page. (A comment here used to promise "the
    // scroll handler below covers that case"; there has never been one.)
    if (typeof IntersectionObserver === 'undefined') return;
    const el = historySentinelRef.current;
    const root = scrollContainerRef.current;
    if (!el || !root) return;
    const io = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) void loadOlderPage(); },
      { root, rootMargin: '400px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [history.hasMore, history.loading, history.cursor, loadOlderPage, olderFailed]);

  // Hold the reader's place across a prepended page. Runs BEFORE paint (useLayoutEffect), so the prepended
  // turns are never SEEN to push the view down, and keeps correcting for a short window afterwards because
  // a code block or an image inside the new page finishes laying out a frame or two later.
  //
  // WHY it follows the entry's place in the DOCUMENT and never its place on screen (2026-10-23): the first
  // version put the entry back at the screen position it had when the page arrived. Every layout callback
  // for the next 700 ms then dragged the view back to that spot, undoing whatever the reader had scrolled
  // meanwhile (scrollbar drag, touch fling, keys, a scripted scroll; only a wheel/touch/key EVENT let go),
  // and a page arriving right after a release moved the view ~1,600 px. Now the only thing corrected is
  // the entry moving within the document (content ABOVE it changing height): its document position is
  // unchanged by any scrolling, so nothing the reader does is ever undone, whatever the input.
  //
  // WHY the browser's own scroll anchoring is off for the window: it would also move scrollTop for the very
  // same insertion, and with two correctors the shift is applied twice. Off here, this effect is the only
  // one; the previous inline value is restored when the window ends.
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    if (!anchor) return;
    prependAnchorRef.current = null;
    const scroller = scrollContainerRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return;
    // A newer page replaces the previous page's window.
    endAnchorWindowRef.current?.();
    let el: Element | null = anchor.el;
    let lastDocTop = anchor.docTop;
    const priorAnchoring = scroller.style.overflowAnchor;
    scroller.style.overflowAnchor = 'none';

    let live = true;
    const restore = () => {
      if (!live) return;
      // The entry's wrapper can be re-created by a re-render; find it again by key.
      if (!el || !el.isConnected) {
        el = anchor.key ? content.querySelector(`[data-entry-key="${CSS.escape(anchor.key)}"]`) : null;
        if (!el) return;
      }
      const docTop = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      const shift = docTop - lastDocTop;
      lastDocTop = docTop;
      // Sub-pixel shift is not worth a write - and writing would restart the ResizeObserver for nothing.
      if (Math.abs(shift) > 0.5) scroller.scrollTop += shift;
    };
    restore();

    const ro = new ResizeObserver(restore);
    ro.observe(content);
    const stop = setTimeout(end, ANCHOR_SETTLE_MS);
    function end() {
      if (!live) return;
      live = false;
      clearTimeout(stop);
      ro.disconnect();
      scroller!.style.overflowAnchor = priorAnchoring;
      if (endAnchorWindowRef.current === end) endAnchorWindowRef.current = null;
    }
    endAnchorWindowRef.current = end;
  }, [state.timeline, olderFailed]);   // olderFailed: the notice box above the messages also holds the reader's place
  // WHY separate: the window must outlive later timeline changes (a streamed delta must not cut the
  // correction short), so the layout effect above has no cleanup of its own; only leaving the chat ends it.
  useEffect(() => () => { endAnchorWindowRef.current?.(); }, []);

  useEffect(() => {
    const node = contentRef.current;
    if (!node) return;
    let lastHeight = node.scrollHeight;
    const observer = new ResizeObserver(() => {
      const next = node.scrollHeight;
      // WHY: private long-history tool arrival showed a transient +516px
      // content resize followed by a shrink. Scroll anchoring moved scrollTop
      // 289px up on the shrink, but growth-only pinning left stickRef=true and
      // hid Jump while the new tool card sat below the viewport. RO runs after
      // layout; re-pin on BOTH directions, never on unchanged streaming deltas.
      if (next !== lastHeight && stickRef.current) scrollToBottom();
      lastHeight = next;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [scrollToBottom, stickRef]);

  // IntersectionObserver for backdrop-filter optimization: only apply blur
  // to visible bubbles on wallpaper themes (reduces GPU compositing cost)
  const bubbleObserverRef = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    bubbleObserverRef.current = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          entry.target.classList.toggle('in-view', entry.isIntersecting);
        }
      },
      { rootMargin: '200px 0px' },
    );
    return () => bubbleObserverRef.current?.disconnect();
  }, []);

  // Fix (perf cycle 3): release the element when React detaches the ref.
  //
  // An IntersectionObserver holds a STRONG reference to every target it
  // observes, and this ref is attached to EVERY timeline entry. The old body
  // only ever called observe(), so any entry removed from the DOM stayed
  // reachable from the live observer for as long as this ChatView was mounted.
  // Nothing removes a timeline entry today, so it never leaked in practice —
  // but it means the FIRST change that drops an entry (eviction, or collapsing
  // a distant entry to a placeholder) would free nothing at all, silently, with
  // every existing test still green. Measured context: a conversation read to
  // the top holds ~1.44M DOM nodes.
  //
  // React 19 supports returning a cleanup function from a callback ref, which
  // fires on detach — that is the only hook where unobserve can be called, so
  // it is used rather than hand-tracking a Set of observed nodes.
  const observeEntry = useObservedRef<HTMLDivElement>(bubbleObserverRef);

  // Perf cycle 3: entries far outside the viewport render as a spacer of the
  // height they last occupied, instead of their full body. Nothing leaves the
  // reducer — see use-entry-folding.ts for why eviction was rejected on review.
  //
  // WHY: source-backed Find keeps the ordinary fold budget; only the selected
  // row is revealed and pinned while its message-body Range is in use.
  //
  // `sessionActive` (2026-09-18): a background pane is content-visibility:hidden,
  // which reads to the folding observer as "everything scrolled away". Telling
  // it the pane is merely in the background is what stops a tab you left a
  // moment ago from being blank when you come back — see INACTIVE_FOLD_MS.
  // WHY a first-draw plan (freeze hunt 2026-10-22, item 3): opening a long conversation drew all of its
  // ~30-turn page at once, for every open session, shown or not. Now only the newest screens are drawn;
  // older entries start as spacers and are drawn as the reader scrolls near them. Decided ONCE, on mount
  // (useState initialiser): later entries and pages follow the ordinary folding rules. Why it cannot
  // jump: state/first-draw-plan.ts header.
  const [firstDraw] = useState(() => planFirstDraw(presentation.timeline, presentation.assistantTurns, streamingTurnId));
  const folding = useEntryFolding(true, scrollContainerRef, sessionActive, firstDraw);

  // Scroll, unfold and re-frost BEFORE the first painted frame of a switch —
  // the three reasons messages popped in. WHY per step: the hook's header.
  useSwitchFirstFrame(visible, scrollContainerRef, stickToBottom, folding.unfoldNearViewport);

  // One ref for both observers — the blur-gating one and the folding one — so a
  // timeline entry still carries a single callback ref.
  // Depends on the two REGISTRATION callbacks, never on the `folding` object.
  //
  // That object is a fresh literal every render, so depending on it made
  // attachEntry's identity change every render — and a ref callback whose
  // identity changes is detached and re-attached by React on EVERY entry, every
  // render. For a 7,000-entry conversation that is 7,000 unobserve+observe pairs
  // per render, each observe delivering a fresh intersection report, which in
  // turn restarted the fold idle timer so folding could never fire. It made the
  // measured numbers WORSE than doing nothing (2026-08-28).
  const registerFold = folding.registerEntry;

  // "Jump to notification": the latest "Notify user" card since the person last
  // spoke, while it is unclicked and off screen (NotifyCard reports both).
  const notifyId = state.latestNotify?.toolUseId ?? null;
  const notifySeen = useNotifySeen(notifyId);
  const notifyOnScreen = useNotifyOnScreen(notifyId);
  const showNotifyJump = !!notifyId && !notifySeen && !notifyOnScreen;
  // Publish which call is this session's latest, so its reply knows it may glow
  // (notify-seen.ts useNotifyActive). Null once the person speaks: the glow goes.
  // Raised in a chat that is open and in front: born seen, no glow (deck e2-R-9). WHY the ref: opening a chat that already holds one also makes
  // `notifyId` appear, and that one must glow. Only a chat that was already drawn, with a reply under way, can be watching it arrive.
  const watchedRef = useRef(false);
  useEffect(() => {
    if (notifyId && watchedRef.current && visible && state.isThinking && document.hasFocus()) markNotifySeen(notifyId);
    setLatestNotify(sessionId, notifyId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- asked once, at the moment it arrives
  }, [sessionId, notifyId]);
  useEffect(() => { setChatShown(sessionId, visible); return () => setChatShown(sessionId, false); }, [sessionId, visible]);
  useEffect(() => { watchedRef.current = visible && state.timeline.length > 0; });
  // Render-phase mirror so the click handler stays one stable function.
  const notifyJumpRef = useRef({ notifyId, presentation, toolGroups: state.toolGroups, revealAndPin: folding.revealAndPin });
  notifyJumpRef.current = { notifyId, presentation, toolGroups: state.toolGroups, revealAndPin: folding.revealAndPin };
  const jumpToNotify = useCallback(() => {
    const { notifyId: id, presentation: p, toolGroups, revealAndPin } = notifyJumpRef.current;
    const scroller = scrollContainerRef.current;
    if (!id || !scroller) return;
    // The card's row may be folded into a spacer far up the chat; find its
    // timeline entry and unfold just that row before scrolling to the card.
    // Walks the turns once, on a click only.
    let entryKey: string | null = null;
    for (const entry of p.timeline) {
      if (entry.kind !== 'assistant-turn') continue;
      const turn = p.assistantTurns.get(entry.turnId);
      const holds = turn?.segments.some((seg) => seg.type === 'tool-group' && toolGroups.get(seg.groupId)?.toolIds.includes(id));
      if (holds) { entryKey = timelineEntryKey(entry); break; }
    }
    // Leaving the bottom on purpose: stop stick-to-bottom pulling the view back down.
    releaseStick();
    const release = entryKey ? revealAndPin(entryKey) : () => {};
    requestAnimationFrame(() => {
      const card = scroller.querySelector<HTMLElement>(`[data-notify-id="${CSS.escape(id)}"]`)
        ?? (entryKey ? scroller.querySelector<HTMLElement>(`[data-entry-key="${CSS.escape(entryKey)}"]`) : null);
      card?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      // Hold the row unfolded while the smooth scroll lands; ordinary folding resumes after.
      setTimeout(release, 1500);
    });
  }, [releaseStick]);
  // Live entry element per key, for the archived-entry hint, which sits beside
  // its entry rather than wrapping it (TimelineEntryHint.tsx says why).
  const entryElsRef = useRef(new Map<string, HTMLElement>());
  const getEntryEl = useCallback((key: string) => entryElsRef.current.get(key), []);
  const attachEntry = useCallback((el: HTMLDivElement | null) => {
    const releaseBlur = observeEntry(el);
    const releaseFold = registerFold(el);
    const key = el?.dataset.entryKey;
    if (el && key) entryElsRef.current.set(key, el);
    return () => {
      releaseBlur();
      releaseFold();
      if (key && entryElsRef.current.get(key) === el) entryElsRef.current.delete(key);
    };
  }, [observeEntry, registerFold]);

  // Arrow key scrolling with acceleration when not typing
  const scrollSpeed = useRef(0);
  useEffect(() => {
    // WHY gated on `visible` (2026-09-23): every open session keeps its ChatView
    // mounted, and this listener sits on `window`, so ungated ONE ArrowUp ran it
    // in every chat at once — scrolling each hidden chat and calling
    // releaseStick() there, which un-pinned background chats from their newest
    // message and re-rendered each of them for a button nobody could see. Only
    // the chat on screen answers, the same rule as Ctrl+F below.
    if (!visible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(document.activeElement)) return;
      // A focused game board owns its own arrow keys. Without this the chat
      // scrolls BEHIND you while you play 2048, because a board is not a text
      // field and so `isTypingTarget` says nothing about it. This listener is
      // on `window` and registers first, so the game cannot win the race from
      // its own side — the yield has to happen here.
      if (document.activeElement?.closest('[data-game-keys]')) return;
      if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      // PageUp/PageDown/Home/End/Space scroll natively (no wheel, touch or arrow),
      // so say so: they lift a quote-chip / Find hold, so reaching the bottom with
      // End re-arms following. The upward ones also un-pin, like ArrowUp.
      if (NATIVE_SCROLL_KEYS.has(e.key)) {
        if (e.key === 'PageUp' || e.key === 'Home') releaseStick();
        noteUserScroll();
        return;
      }
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;

      e.preventDefault();
      const container = scrollContainerRef.current;
      if (!container) return;

      // Accelerate: start at 40px, increase by 20px per repeat, cap at 300px
      scrollSpeed.current = Math.min(scrollSpeed.current + 20, 300);
      const direction = e.key === 'ArrowUp' ? -1 : 1;
      // Fix: stop following new content the moment the user scrolls up. Done
      // here (synchronously, before layout) rather than by observing where the
      // scroll landed — during a streaming turn the auto-scroll would re-pin us
      // in the same frame and the observation would never see it. ArrowDown
      // doesn't unstick: when already pinned it cannot move the container, so
      // no scroll event would fire to re-arm.
      if (direction < 0) releaseStick();
      // ArrowDown is a hand scroll the hook cannot hear: it lifts a quote-chip /
      // Find hold so arriving at the bottom re-arms following.
      else noteUserScroll();
      container.scrollBy({ top: direction * scrollSpeed.current, behavior: 'auto' });
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        scrollSpeed.current = 0;
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      // A key held while the pane goes away would otherwise start the next
      // visit at the accelerated speed.
      scrollSpeed.current = 0;
    };
  }, [visible, releaseStick, noteUserScroll]);

  // Ctrl/Cmd+F opens the chat-history find bar. Only the visible ChatView
  // responds (one per session is mounted). Defers to the artifact drawer's own
  // find when the pointer is over the drawer — that handler preventDefaults in
  // its hover case, and we additionally bail on drawer-hover so the two never
  // both open regardless of which window listener runs first.
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || (e.key !== 'f' && e.key !== 'F')) return;
      if (e.defaultPrevented) return;
      const drawer = document.querySelector('.framed-shell .drawer-pane');
      if (drawer && drawer.matches(':hover')) return; // drawer owns find when hovered
      e.preventDefault();
      setFindOpen(true);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [visible]);

  // A click on a "quoted words" chip (jump-to-ref, chat-ref-highlight.ts) scrolls to a message that may still be a
  // first-draw spacer. WHY release the stick here (2026-10-22 review): that scroll alone does not un-pin the chat
  // (only wheel/touch/keys do), so when the spacer was replaced by its real body the content height changed and the
  // ResizeObserver above re-pinned to the bottom, undoing the jump (measured: the words ended ~42,000 px away).
  // Chat Find already does the same through its beforeReveal. Only the visible chat answers, as with Ctrl+F.
  useEffect(() => {
    if (!visible) return;
    const onJump = (e: Event) => {
      // holdPosition, not releaseStick (Destin, 2026-11-12: a chip in a message just sent "gets stuck to the bottom
      // and pulls itself back down"): the quoted words are usually the reply right above, so the jump ends near the
      // bottom, and a plain release re-armed there 90 ms later and followed the new reply away from the quote.
      if ((e as CustomEvent<{ ref?: { kind?: string } }>).detail?.ref?.kind === 'chat') holdPosition();
    };
    window.addEventListener('youcoded:jump-to-ref', onJump);
    return () => window.removeEventListener('youcoded:jump-to-ref', onJump);
  }, [visible, holdPosition]);

  // The on-screen keyboard (Destin, 2026-11-02: "when keyboard is up, i can no longer see the very latest messages"): the
  // page no longer shrinks for it, so nothing above re-pins — the scroller's padding grows by the keyboard instead.
  // While the Android keyboard glides, the padding is not touched (that would re-check the whole page each step,
  // useVisualViewport.ts): the messages ride up by transform (`lift`); when it settles the padding takes the new
  // value and the view re-pins, in the same frame the transform is removed.
  useEffect(() => {
    if (!visible) return;
    // The scroller as the glide began (height of everything, visible height, position): the messages move only as far
    // as the re-pin at the end will really scroll. WHY (Destin, 2026-11-02: "the 'started with' banner at the top is
    // jumping around strangely"): a short conversation does not scroll at all, so moving it by the keyboard's full
    // height lifted it, then dropped it back when the glide settled.
    let start: { contentHeight: number; visibleHeight: number; scrollTop: number } | null = null;
    // How far the browser itself already scrolled when a closing glide grew the scroller at its start (below).
    let grown = 0;
    const onKeyboard = (e: Event) => {
      const content = contentRef.current;
      const scroller = scrollContainerRef.current;
      const lift = (e as CustomEvent<{ lift?: number }>).detail?.lift ?? 0;
      if (lift !== 0) {
        if (!content || !scroller || !stickRef.current) return;
        // The real height of everything in the scroller (state/keyboard-lift.ts says why not scrollHeight).
        if (!start) {
          const cs = getComputedStyle(scroller);
          const contentHeight = content.offsetHeight + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
          start = { contentHeight, visibleHeight: scroller.clientHeight, scrollTop: scroller.scrollTop };
          // WHY the scroller grows at the START of a closing glide (Destin, 2026-12-10, screen recording: as the keyboard
          // goes down "the message like partially disappears and flickers back in"): the scroller stayed shortened by the
          // keyboard's height until the glide ended, while the messages slid down inside it, so their lower part was cut
          // off at its old bottom edge for the whole slide and popped back at the end. Now it takes its full height at
          // once (the keyboard still covers that strip, so nothing new shows), once per glide; the browser's own clamp of
          // the scroll position is measured and taken back out of the slide, so nothing jumps.
          if (lift < 0) {
            scroller.style.marginBottom = '0px';
            grown = start.scrollTop - scroller.scrollTop;
          }
        }
        const willScroll = keyboardContentLift(start, lift);
        const y = -willScroll - grown;
        content.style.transform = y ? `translateY(${y}px)` : '';
        return;
      }
      start = null;
      grown = 0;
      // The hand-over: --vvp-offset now says the keyboard's new height, so the stylesheet's margin takes over again.
      if (scroller) scroller.style.marginBottom = '';
      if (content) content.style.transform = '';
      if (stickRef.current) scrollToBottom();
    };
    window.addEventListener(KEYBOARD_OFFSET_EVENT, onKeyboard);
    return () => {
      window.removeEventListener(KEYBOARD_OFFSET_EVENT, onKeyboard);
      // A chat hidden mid-glide (a session switch) never hears the hand-over: give its scroller back to the stylesheet.
      if (scrollContainerRef.current) scrollContainerRef.current.style.marginBottom = '';
    };
  }, [visible, scrollToBottom, stickRef]);

  // The find row changes the scroll container's height (it takes its own row
  // above the messages). Shrinking a container does not fire a scroll event
  // and none of the ResizeObservers above watch the container itself, so a
  // view pinned to the bottom would be left the row's height short of it.
  // Re-pin synchronously after layout while still stuck; a user who scrolled
  // up keeps their place (the browser preserves scrollTop) and just sees the
  // messages shift down by the row, which is the intended behaviour.
  useLayoutEffect(() => {
    if (stickRef.current) scrollToBottom();
  }, [findOpen, scrollToBottom, stickRef]);

  // Wheel and trackpad scrolling are left ENTIRELY to the browser engine — no
  // wheel handler here, on purpose (2026-09-29).
  //
  // WHY: this used to be a homemade engine (non-passive wheel listener +
  // preventDefault + a burst multiplier + a JS friction glide). Measured on the
  // Z13 (Electron 41, Wayland) with a raw-event probe, the built-in engine already
  // does everything it was imitating: a two-finger flick coasts ~1.7 s and
  // decelerates, resting fingers on the pad catches the coast, and repeated
  // flicks in one direction boost the coast (13 → 78 px/ms over six flicks) while
  // a single drag follows the fingers 1:1. The homemade version fought it: the
  // multiplier grew every 120 ms of ANY continuous input, so one slow drag reached
  // 4× the finger distance and the engine's own coast (delivered as wheel events)
  // was multiplied too — the "loosely follows / keeps scrolling" jank — and a
  // fast mouse-wheel spin armed the glide. Native scrolling also runs off the
  // main thread, so it no longer stutters while a reply streams (smoothness sweep
  // B5). The passive wheel listeners in use-stick-to-bottom and the anchor
  // restore above only READ wheel intent, which is fine.

  const handlePromptSelect = useCallback(
    (promptId: string, button: PromptCardButton, label: string, promptTitle?: string) => {
      // Resume-from-summary tie-in: clicking "Resume from summary" (or similar)
      // on the Resume Session prompt triggers Claude Code's compaction flow.
      // Dispatch COMPACTION_PENDING NOW so the spinner appears immediately —
      // otherwise the user watches a blank chat for 15-30s with no feedback.
      // Completion is detected via first-turn-complete fallback in App.tsx
      // (resume creates a new JSONL file, so transcript-shrink never fires).
      if (promptTitle === 'Resume Session' && /summar/i.test(label)) {
        dispatch({
          type: 'COMPACTION_PENDING',
          sessionId,
          cardId: `compact-resume-${Date.now()}`,
          beforeContextTokens: null, // Resume doesn't have pre-compaction stats
        });
      }
      // Pick this option in the live Ink menu (a digit, or verified navigation),
      // then mark the card answered — only once Claude Code took it (answerPrompt).
      return answerPrompt(sessionId, button, () => dispatch({ type: 'COMPLETE_PROMPT', sessionId, promptId, selection: label }));
    },
    [sessionId, dispatch],
  );

  // Latest-handlers ref for the memoised timeline rows (renderer-lists.md): a
  // row reads these at click time, so the row never needs a fresh callback
  // prop — which would re-render every row on every streamed word — and a row
  // that skipped rendering can never call a stale handler.
  const rowActionsRef = useRef<TimelineRowActions>({ promptSelect: handlePromptSelect, dispatch, getSession: getSessionForRows });
  rowActionsRef.current = { promptSelect: handlePromptSelect, dispatch, getSession: getSessionForRows };

  // Task 12 review fix (Important — float collision): .model-status-strip and
  // .jump-to-bottom share .queued-messages-strip's offset band — they'd
  // overlap it when visible. The model strip is chat-pane-local, but the jump
  // button is in the outer root; publish the measured height to their common
  // ancestor chatRootRef rather than only on .chat-pane. This publishes
  // --queued-strip-height on chatRootRef (the true common ancestor of all
  // three), and globals.css adds it into their bottom calc so they lift above
  // the strip instead of overlapping it — offset coordination, not z-index.
  //
  // Task 12 dogfood fix (follow-up): the SAME var also gets folded into
  // .chat-scroll's own padding-bottom (globals.css) — Destin found live/
  // streaming timeline content settling BEHIND the strip, because nothing
  // was reserving the strip's footprint inside the scrollable content area
  // itself (only the OUTER floats were accounted for). One measured value,
  // two consumers: the outer floats' bottom offset, and the scroll
  // container's bottom padding — both need to clear the same strip, so both
  // read the same var rather than duplicating the measurement.
  //
  // Measurement idiom: ResizeObserver + CSS var, mirroring
  // useChromeMeasurements.ts's --bottom-chrome-height/--top-chrome-height
  // (this file's own established precedent) rather than a fixed
  // rows-times-row-height calc — the strip's row height isn't a constant
  // (long content can wrap, font size varies per theme/user setting), so a
  // real measurement is the only way to stay correct as those vary.
  //
  // Scoped to chatRootRef (per-ChatView-instance), NOT document.documentElement
  // like useChromeMeasurements' vars: every session's ChatView is mounted
  // simultaneously (only the active one is `visible`), so a root-scoped var
  // would let a background session's queue count corrupt the visible
  // session's float offset.
  //
  // Re-runs only when the list crosses the empty/non-empty boundary — a
  // ResizeObserver on the already-attached element handles continuous height
  // changes (wrapping, row count changes) without re-attaching.
  //
  // auto-scroll verified unaffected: scrollToBottom()/jumpToBottom() below
  // both read the scroll container's REAL scrollTop/scrollHeight — neither
  // hardcodes an offset — so once .chat-scroll's padding-bottom grows by
  // this var, both naturally settle content above the strip. No JS change
  // needed there.
  const QUEUED_STRIP_GAP = 'var(--chat-float-gap, 0.375rem)'; // the shared stack gap — see :root in globals.css
  // WHY: measure the real strip with review-only rows too, preserving the composer clearance.
  const queuePreview = workbenchQueuePreview();
  const hasQueuedMessages = state.queuedMessages.length > 0 || (!!queuePreview && queuePreview !== 'idle-after');
  useEffect(() => {
    const root = chatRootRef.current;
    if (!root) return;
    if (!hasQueuedMessages) {
      // No strip mounted (QueuedMessagesStrip returns null) — nothing to
      // observe. Explicit 0px (not removeProperty) so the floats' calc reads
      // a real value immediately rather than depending on their own fallback.
      root.style.setProperty('--queued-strip-height', '0px');
      return;
    }
    const el = queuedStripRef.current;
    if (!el) return;
    const update = () => {
      // calc(...) keeps the gap in real rem units (respects root font-size /
      // zoom) while the measured part is a real px value — string-concat
      // into ONE var rather than adding a second var, so every consumer
      // (.chat-scroll padding, the two floats' bottom offset) only has to
      // read a single number instead of remembering to add the gap itself.
      const h = Math.ceil(el.getBoundingClientRect().height);
      root.style.setProperty('--queued-strip-height', `calc(${h}px + ${QUEUED_STRIP_GAP})`);
      // The var grows .chat-scroll's padding, which no content observer sees —
      // re-pin so the last message moves up above the cards instead of under them.
      if (stickRef.current) scrollToBottom();
    };
    const observer = new ResizeObserver(update);
    observer.observe(el);
    update();
    // No removeProperty on cleanup: unlike useChromeMeasurements' document-
    // level vars (which must be cleaned up because the root persists across
    // the app's lifetime), this var lives on chatRootRef — it disappears
    // with the DOM node on unmount, and on a boundary re-run the branch
    // above already overwrites it with a fresh value.
    return () => observer.disconnect();
  }, [hasQueuedMessages]);

  // Fix (Destin, 2026-07-28 — "jump to bottom overlaps model unloaded popup"):
  // .jump-to-bottom and .model-status-strip previously shared the BYTE-FOR-BYTE
  // identical `bottom:` calc formula, so whenever both were visible at once
  // (model asleep + user scrolled up) they rendered at the exact same rect and
  // visually overlapped. Same fix shape as --queued-strip-height above: measure
  // ModelLoadingBar's own rendered height and publish it as --model-status-height
  // on chatRootRef, then globals.css folds it into ONLY .jump-to-bottom's bottom
  // calc (not model-status-strip's own — that would push it up above itself).
  //
  // ModelLoadingBar's shown/hidden condition depends on modelState/isThinking/
  // everResident math that lives inside that component (loading || showReload) —
  // rather than duplicating that logic here and risking drift, this reads
  // modelStatusRef.current directly after each render: null means the component
  // rendered nothing this pass, so the effect zeroes the var instead of
  // guessing from a re-derived boolean.
  const MODEL_STATUS_GAP = 'var(--chat-float-gap, 0.375rem)'; // the shared stack gap, so every band stacks evenly
  useEffect(() => {
    const root = chatRootRef.current;
    if (!root) return;
    const el = modelStatusRef.current;
    if (!el) {
      root.style.setProperty('--model-status-height', '0px');
      return;
    }
    const update = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      root.style.setProperty('--model-status-height', `calc(${h}px + ${MODEL_STATUS_GAP})`);
      if (stickRef.current) scrollToBottom(); // same reason as the queued strip's
    };
    const observer = new ResizeObserver(update);
    observer.observe(el);
    update();
    return () => observer.disconnect();
  }, [state.modelState, state.modelInfo, state.modelLoadedBytes, state.modelLoadExpectedMs, state.modelEverResident, state.isThinking]);

  return (
    // WHY: every open session's ChatView stays mounted, and waiting cards listen
    // for keys on `window` — only the chat on screen may answer them.
    <CardKeysLiveContext.Provider value={visible}>
    {/* WHY: clocks inside this chat (thinking line, running-command seconds)
        stand still while it is hidden — see on-screen-context.ts. */}
    <OnScreenContext.Provider value={visible}>
    <div
      // Fix: previously toggled display:none/flex, which forced a full reflow of
      // both views on every chat↔terminal toggle (the #1 cause of visual jank
      // reports). Using visibility+opacity+pointer-events keeps the layout box
      // stable across toggles — no reflow, no flash, and focus/IME survive.
      // `inert` removes hidden subtree from tab order + a11y tree.
      ref={chatRootRef}
      // WHY: strip pills can overflow/reorder independently of App's mounted panes;
      // a stable DOM identity lets private diagnostics confirm the actual visible chat.
      data-chat-session-id={sessionId}
      inert={!visible}
      aria-hidden={visible ? undefined : true}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        display: 'flex',
        flexDirection: 'column',
        // `undefined`, not 'visible': the active pane INHERITS visibility, so
        // an ancestor can hide the whole chat column (App's data-screen-open
        // under a floating-chrome screen, 2026-09-17). An explicit 'visible'
        // here overrode that and the chat painted through the page view's
        // glass. Inactive panes stay explicitly hidden.
        visibility: visible ? undefined : 'hidden',
        opacity: visible ? 1 : 0,
        pointerEvents: visible ? 'auto' : 'none',
        // Fix (window-resize jank): App renders a ChatView for EVERY open
        // session, and visibility:hidden does NOT remove an element from
        // layout — so every resize tick re-wrapped every open conversation,
        // not just the one on screen. With 6 sessions of real content that
        // measured 117ms per resize step (13 long tasks), which reads as the
        // window content freezing and then snapping to the new size.
        //
        // content-visibility:hidden skips layout of the subtree like
        // display:none, but preserves rendering state so re-showing is cheap.
        // Measured on the same 6-pane fixture: resize 117ms → 43ms per step
        // with zero long tasks, and session switching got FASTER than the
        // visibility-only behaviour it replaces (5.3ms → 0.5ms median;
        // display:none would have cost 25.3ms). Scroll position survives.
        //
        // Keyed on sessionActive, NOT visible: the chat↔terminal toggle within
        // the active session must stay on the visibility path above, because
        // that toggle is frequent and is exactly what the original fix
        // addressed. Switching SESSIONS is deliberate and infrequent, so
        // paying a skipped-subtree re-render there is the right trade.
        contentVisibility: sessionActive ? 'visible' : 'hidden',
      }}
    >
      {/* framed-shell: horizontal flex row holding the chat pane + optional
          Session Drawer. The frame-edge strips are filled with --panel so the
          chat area reads as inset inside header/status-bar chrome (Task 6.2).
          Floating themes suppress the edge fill via [data-theme-layout] on <html>.
          projectRoot/projectId/projectName are stubbed with empty strings — these
          are only needed by the drawer's artifacts.save IPC call and will be
          resolved in a later task when session metadata is threaded to ChatView. */}
      {/* drawer-open modifier collapses chat pane on narrow screens (Task 6.3) */}
      <div className={`framed-shell${rightPaneOpen ? ' drawer-open' : ''}${(drawerExpanded && !gameOpen) || (gameOpen && sidePaneExpanded) ? ' drawer-expanded' : ''}`}>
        <div className="frame-edge" />
        <div className="chat-pane">
          {visible && <ScreenMark name="chat" />}
          {/* "Jump to notification" (Destin, 2026-10-26): the assistant's latest
              notification is still new and not on screen. Jump to bottom's look,
              in the status blue, at the TOP of the chat (deck N-2: "should be at
              top of screen"). Inside the chat pane, so it centres over the chat
              when a side panel is open. */}
          {showNotifyJump && (
            <button
              onClick={jumpToNotify}
              data-notify-jump
              data-tone={state.latestNotify?.needsAnswer ? 'red' : 'blue'}
              className="jump-to-notify panel-glass absolute left-1/2 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs bg-inset hover:bg-edge text-fg border rounded-full shadow-lg transition-colors z-10"
            >
              <span className="notify-dot w-2 h-2 rounded-full shrink-0" aria-hidden="true" />
              Jump to notification
            </button>
          )}
          {visible && <ChatEdgeFade belowFindRow={findOpen} />}
          {/* Center the hint between measured chrome edges, clearing even a
              floating header's extra margin. Use the actual provider name. */}
          {state.timeline.length === 0 && !state.isThinking && !waitingForFill && (
            <div
              // select-none: a hint, not content. Ctrl+A must not paint it
              // (Destin, 2026-09-10).
              className="empty-chat-hint absolute inset-x-0 flex items-center justify-center text-fg-muted text-sm pointer-events-none select-none"
              style={{ top: 'var(--top-chrome-bottom, 3rem)', bottom: 'var(--bottom-chrome-height, 5rem)' }}
            >
              Start a conversation with {assistantName(provider)}
            </div>
          )}
          {/* Chat-history find bar — sibling of (not inside) the scroll/content
              container so its own text isn't matched. Its own ROW above the
              messages, like a browser's (P-14, Destin 2026-08-27): the old
              floating card (right-3, just under the header) sat on top of the
              first right-aligned user message and hid the end of it. In flow
              here, .chat-pane (a flex column, globals.css) lets the scroll
              container below take the remaining height, so the messages shift
              down while the bar is open and back when it closes. `.find-row`'s
              top margin clears the overlaid header (globals.css). */}
          {findOpen && (
            <ChatFindBar
              state={state}
              sessionId={sessionId}
              contentRef={contentRef}
              scrollRef={scrollContainerRef}
              getEntryEl={getEntryEl}
              revealAndPin={folding.revealAndPin}
              unfoldNearViewport={folding.unfoldNearViewport}
              // WHY holdPosition, not releaseStick: a hit near the bottom must not
              // re-pin the chat and let a streaming reply drag it away (same as
              // the quote chip below; use-stick-to-bottom.ts holdRef).
              releaseStick={holdPosition}
              onClose={() => setFindOpen(false)}
            />
          )}
          {/* flex-1 min-h-0 (was h-full): with the find row in flow above it,
              h-full would overflow the pane by the row's height and clip the
              last message under the input bar. chat-scroll--below-find-row
              drops the header-clearing padding-top while the row is open —
              the content no longer starts under the header, it starts under
              the row.
              NO .scroll-mask here — a deliberate exception to the one scroll fade (listed in
              tests/scroll-mask.test.ts): a mask makes the scroller a backdrop root,
              and every frosted bubble inside would stop blurring the wallpaper. In the Minimalist
              (float) layout the transcript's edge fade is ChatEdgeFade, a masked copy of the
              wallpaper laid OVER this scroller (pinned by float-chrome-pops.test.ts); the framed
              layouts cut messages at the frame's edge and have no fade yet — an open question for
              Destin, not decided here. */}
          <div ref={scrollContainerRef} className={`chat-scroll flex-1 min-h-0 overflow-y-auto${findOpen ? ' chat-scroll--below-find-row' : ''}`}>
           {/* The arrival class is on the CONTENT wrapper, not the scroller:
               animating transform on the scroll container would make it a
               containing block and disturb useStickToBottom's measurements. */}
           <div ref={contentRef} className={arriving ? 'switch-arrival' : undefined}>
        {/* Step 3 (2026-08-17, broadened): the session's starting-context strip
            — every session shows one, and clicking it opens the full accounting
            (SessionContextPopup). Mounted above the first message so it also
            shows on a fresh session before any timeline exists. in-view opts it
            into the same wallpaper glassmorphism as the timeline bubbles. */}
        {state.sessionContext && (
          <div className="px-4 pt-3 in-view">
            <SessionContextBanner context={state.sessionContext} onOpen={() => setContextPopupOpen(true)} />
          </div>
        )}
        {/* Paged history: crossing this loads the previous ~30 turns. Rendered
            only while there IS older history, so reaching the beginning of the
            conversation stops the fetching for good. */}
        {history.hasMore && (
          <HistoryTopMarker failed={olderFailed} sentinelRef={historySentinelRef} onRetry={() => { unresolvedRetryRef.current = { attempts: 0, notBefore: 0 }; setOlderFailed(false); void loadOlderPage(); }} />
        )}
        {state.timeline.length === 0 && !state.isThinking ? null : (
          <>
            {(() => {
              // Find the most recent compaction marker so we can visually fade
              // entries above it — Claude's context is just the post-compaction
              // summary, so pre-compaction messages are "archived" from its POV.
              // Fading signals this without hiding history the user may want to re-read.
              // /clear is treated exactly like /compact here. Both draw a line
              // under the conversation: everything above is out of the model's
              // context but still the user's to re-read. /clear used to WIPE the
              // timeline instead, which threw away readable history to express a
              // context reset (Destin, 2026-07-28).
              const { index: lastArchiveIdx, kind: archiveKind } = archiveBoundary;
              // Card #236: a sign-in card shows only while its reply is the last thing in the chat — it leaves
              // as soon as the person sends another message (review round 2, R2-3), before any reply arrives.
              let lastAssistantIdx = -1;
              for (let i = presentation.timeline.length - 1; i >= 0; i--) {
                const kind = presentation.timeline[i].kind;
                if (kind === 'assistant-turn') { lastAssistantIdx = i; break; }
                if (kind === 'user') break;
              }
              return presentation.timeline.map((entry, idx) => {
                // Only the key and the "render nothing" gates live here; the
                // row itself is ChatTimelineRow, memoised so a streamed word
                // re-renders only the entry that changed (see its header).
                let turn: AssistantTurn | undefined;
                // The key switch lives in first-draw-plan.ts so the plan and this list cannot disagree.
                // null = a retired "See previous messages" marker (an older build can still persist one).
                const entryKey = timelineEntryKey(entry);
                if (entryKey === null) return null;
                if (entry.kind === 'assistant-turn') {
                  turn = presentation.assistantTurns.get(entry.turnId);
                  // Shared gate (chat-types.ts): a segment-less turn renders
                  // only when its abnormal stopReason gives the footer row
                  // something to say — the empty_response fix.
                  if (!shouldRenderAssistantTurn(turn)) return null;
                }
                const key = entryKey;
                // Folded rows pass their held height; an unfolded row passes
                // undefined — a primitive either way, so the memo holds.
                const foldHeight = folding.isFolded(key) ? folding.heightOf(key) : undefined;
                const isAssistant = entry.kind === 'assistant-turn';
                return (
                  <ChatTimelineRow
                    key={key}
                    entry={entry}
                    entryKey={key}
                    turn={turn}
                    // Assistant rows only: a new toolCalls Map (any tool event)
                    // must not re-render marker and card rows.
                    toolGroups={isAssistant ? state.toolGroups : undefined}
                    toolCalls={isAssistant ? state.toolCalls : undefined}
                    sessionId={sessionId}
                    provider={provider}
                    showTimestamps={showTimestamps}
                    keepTime={timeMarks ? timeMarks.has(key) : undefined}
                    // WHY currentTurnId: the reducer clears it when a turn ends for ANY reason
                    // (complete, Stop, error), and history replay never sets it — so it is exactly
                    // "the model is writing this turn now". Lets a long open code fence be drawn in
                    // chunks only while that is true (MarkdownContent `live`).
                    streaming={isAssistant && !!turn && streamingTurnId === turn.id}
                    latest={isAssistant && idx === lastAssistantIdx}
                    archived={lastArchiveIdx >= 0 && idx < lastArchiveIdx}
                    archiveKind={archiveKind}
                    foldHeight={foldHeight}
                    attachEntry={attachEntry}
                    getEntryEl={getEntryEl}
                    actionsRef={rowActionsRef}
                  />
                );
              });
            })()}
            {/* Awaiting-approval tools (incl. AskUserQuestion) pop out as standalone
                bubbles at the bottom. The `in-view` class is required: theme-engine's
                glass selector is `[data-wallpaper] .in-view .bg-inset` — without an
                `.in-view` ancestor the bubble gets the translucent color-mix but NOT
                the backdrop-filter blur, so it reads as a flat panel instead of frosted
                glass. Normal timeline bubbles get `in-view` from their wrapper; these
                pop-out bubbles aren't in that wrapper, so set it here. They're pinned
                at the bottom and always visible, so a static `in-view` is correct. */}
            {[...awaitingTools, ...helperAsks].map((tool) => (
                <PendingAskBubble key={tool.requestId ?? tool.toolUseId}>
                  <ToolCard tool={tool} sessionId={sessionId} />
                </PendingAskBubble>
              ))}

            {/* Only show thinking indicator when Claude is between tool completion
                and next text — not when tools are still running or awaiting approval.
                When the classifier flags a non-ok attention state, swap the
                spinner for an AttentionBanner tailored to the state.
                Terminal states ('error'/'session-died') persist AFTER the turn
                ends — endTurn() clears isThinking — so they must render even
                when !isThinking. 'stuck' only occurs mid-thinking, so it stays
                gated on the thinking area. */}
            {(() => {
              const thinkingArea = state.isThinking && !hasAwaitingApproval && !hasRunningTools;
              // 'stalled' joins the terminal states in this gate — NOT because
              // it is terminal (the turn is alive), but because it must render
              // even when a preparing tool card is up. A stall while the model
              // is writing tool arguments leaves a card with status 'running',
              // which turns thinkingArea false; without this the red card would
              // be invisible in precisely the mid-tool stall this design exists
              // for (2026-08-12 incident).
              const terminalAttention =
                state.attentionState === 'error'
                || state.attentionState === 'session-died'
                || state.attentionState === 'stalled';
              // Native local-model: while the model isn't resident yet (cold load
              // / waking from sleep), the turn is waiting on the ENGINE, not the
              // model thinking — show a static "Loading…" instead of the animated
              // spinner until it begins processing. (2026-07-14)
              const modelNotResident = state.modelState != null && state.modelState !== 'loaded';
              if (thinkingArea && state.attentionState === 'ok') {
                // While compaction runs, CompactingCard is already on screen
                // with its own pulse + elapsed counter, so the generic spinner
                // stacked a second "working" signal underneath it — and its
                // rotating copy ("Connecting dots") describes the model
                // thinking, which is not what a summarize step is doing. One
                // status per event. (Destin, 2026-08-16)
                //
                // Gated HERE and not on `thinkingArea`: that flag also gates
                // the 'stuck' AttentionBanner below, so folding it in there
                // silently swallowed the one message saying something is wrong
                // during exactly the long operation most likely to hang.
                if (state.compactionPending) return null;
                return modelNotResident
                  ? (
                    <div className="flex items-center gap-2 px-4 py-1.5 in-view">
                      <div className="flex items-center gap-2 bg-inset rounded-2xl rounded-bl-sm px-4 py-2.5">
                        <span className="text-sm text-fg-dim italic">Loading…</span>
                      </div>
                    </div>
                  )
                  : <ThinkingIndicator stallWarning={state.stallWarning} promptProcessing={state.promptProcessing} lastOutputAt={state.lastOutputAt} providerType={activeProviderType} />;
              }
              if (state.attentionState !== 'ok' && (thinkingArea || terminalAttention)) {
                return (
                  <AttentionBanner
                    state={state.attentionState}
                    anthropicRequestId={lastTurnRequestId}
                    errorMessage={state.errorMessage}
                    errorCode={state.errorCode}
                    errorKind={state.errorKind}
                    providerType={activeProviderType}
                    stalledSince={state.stalledSince}
                    // Native sessions get the stuck line without the
                    // "check Terminal view" pointer — they have no Terminal.
                    provider={provider}
                    // Provider-config errors (missing/disabled key) show an
                    // "Open settings" button that deep-links to Model Providers.
                    onOpenProviderSettings={onOpenProviderSettings}
                    onSwitchProviders={onSwitchProviders}
                    onUpgradePlan={onUpgradePlan}
                    onManageUsage={onManageUsage}
                    onAddCredit={onAddCredit}
                    // Stalled card only. Retry re-runs the PARKED STEP — it is
                    // deliberately NOT the native-send helper the old TODO here
                    // pointed at, which sends a new user message and would fork
                    // the conversation mid-turn.
                    // An ENDED turn's Try again (error-card.questions#Q-1) runs the
                    // model again on the history as it stands — never a new message.
                    onRetry={state.attentionState === 'stalled'
                      ? () => window.claude.native.retry(sessionId)
                      : state.attentionState === 'error' && provider === 'native'
                        ? () => window.claude.native.continueTurn(sessionId)
                        : undefined}
                    onSummarise={provider === 'native' ? () => { void summariseAndContinue(sessionId); } : undefined}
                    // Stop is ESC: the existing interrupt path, which already
                    // ends the turn cleanly and flushes the partial text to disk.
                    onStop={state.attentionState === 'stalled'
                      ? () => window.claude.native.interrupt(sessionId)
                      : undefined}
                  />
                );
              }
              // error-card.questions#Q-6: the newest turn stopped at its step limit
              // and nothing is running → Keep going continues the same task.
              const lastEntry = state.timeline[state.timeline.length - 1];
              const lastTurn = lastEntry?.kind === 'assistant-turn' ? state.assistantTurns.get(lastEntry.turnId) : undefined;
              if (provider === 'native' && !state.isThinking && canKeepGoing(lastTurn?.stopReason)) {
                return <KeepGoingRow onKeepGoing={() => window.claude.native.continueTurn(sessionId)} />;
              }
              return null;
            })()}
            {/* The Browser's ask card (2026-10-13): the assistant is waiting on
                the person — a site permission, a final step, "needs you", or a
                browser download. Reads only this conversation's slice. */}
            {browserSupported() ? <BrowserAskCard sessionId={sessionId} />
              // A phone: the card the computer published (card #205).
              : state.browserAsk && <PhoneBrowserAskCard sessionId={sessionId} prompt={state.browserAsk} />}
            {/* The media money card (card #267): the host's `media-ask` fact, so every window and a phone draw the same card and it clears
                for all of them the moment one answers. key = the ask's id, so a new card starts with its own picks. */}
            {state.mediaAsk && <MediaAskCard key={state.mediaAsk.id} sessionId={sessionId} ask={state.mediaAsk} />}
          </>
        )}
           </div>
          </div>
          {/* Task 12: docked strip for queued messages — a sibling of
              .chat-scroll (NOT inside it), so it neither scrolls with the
              timeline nor lives in the outer absolute ChatView container
              (where jump-to-bottom floats). .chat-pane is `position: relative`, so this
              anchors to ITS bottom edge via the same --bottom-chrome-height
              offset those two floating elements use to clear the real
              InputBar (which lives outside ChatView — see App.tsx's
              chrome-wrapper--bottom). DOM choice documented per the task
              brief: ChatView's scroll container's PARENT. Review fix: ref
              feeds the --queued-strip-height measurement effect above (that
              var is published on chatRootRef, NOT .chat-pane — see the WHY
              comment there for why .chat-pane doesn't work for this). */}
          <QueuedMessagesStrip
            ref={queuedStripRef}
            queuedMessages={state.queuedMessages}
            // WHY none of the three for Antigravity: its rows live on this screen only and agy has no queue to cancel, edit or jump (a steer is already
            // with the agent), so the strip stays a visual that says "waiting" until the recorded line takes the row away.
            onCancel={onCancelQueued && provider !== 'antigravity' ? (queueId) => onCancelQueued(sessionId, queueId) : undefined}
            onEdit={onEditQueued && provider !== 'antigravity' ? (queueId, text) => onEditQueued(sessionId, queueId, text) : undefined}
            onSendNow={onSendQueuedNow && provider !== 'antigravity' ? (queueId) => onSendQueuedNow(sessionId, queueId) : undefined}
          />
          {/* WHY mount the actual model floater in the chat column: when Files or
              Games opens, outer-root centering would span the drawer as well. */}
          <ModelLoadingBar
            ref={modelStatusRef}
            // Workbench-only samples (?modelLoading=…); the normal state still comes from chat.
            {...(demoLoading
              ? MODEL_LOADING_DEMOS[demoLoading] ?? MODEL_LOADING_DEMOS['1']
              : { modelState: state.modelState, modelInfo: state.modelInfo, loadedBytes: state.modelLoadedBytes,
                loadExpectedMs: state.modelLoadExpectedMs, everResident: state.modelEverResident, isThinking: state.isThinking })}
            onReload={(modelId) => { void Promise.resolve(window.claude.models.load(modelId, sessionId)).catch((e) => announceFailed('reload the model', e)); }}
          />
        </div>
        {/* Right frame edge / divider + Session Drawer — only shown when open.
            projectRoot/projectId/projectName are resolved from the session's
            cwd via listProjectsIndex() in the useEffect above. Until the lookup
            completes they fall back to empty strings / 'project', which is safe
            because SessionDrawer renders an empty list rather than crashing. */}
        {/* Right slot: the game pane takes precedence over the artifact drawer
            (App keeps them mutually exclusive, so normally only one is open).
            Both render as a .drawer-pane so they share the framed chrome; the
            game pane is narrower via --right-pane-width (set by App). */}
        {/* Gate the actual pane render on `visible`: in terminal view this
            ChatView is hidden and TerminalRightSlot renders the panel instead.
            Without this gate the drawer/game would mount in BOTH places at
            once (double SessionDrawer / GamePanel). */}
        {visible && !compact && (gameOpen ? (
          <>
            <div className="frame-divider" />
            <div className="drawer-pane game-pane">{gamePane}</div>
          </>
        ) : drawerOpen && (
          <>
            <div className="frame-divider" />
            <div className="drawer-pane">
              {/* WHY its own boundary (iPhone lifecycle fix, webkit-code W2): a crash in the files drawer used to take the whole chat (or app) down with it. */}
              <ErrorBoundary name="Files">
                <SessionDrawer
                  sessionId={sessionId}
                  cwd={cwd ?? ''}
                  projectRoot={activeProject?.path ?? ''}
                  projectId={activeProject?.id ?? ''}
                  projectName={activeProject?.name ?? 'project'}
                />
              </ErrorBoundary>
            </div>
          </>
        ))}
        <div className="frame-edge" />
      </div>

      <ReadAloudHost sessionId={sessionId} visible={visible} />
      {/* Jump to bottom button — .jump-to-bottom class handles glassmorphism
         offset so the button appears above the frosted input bar.
         Positioned in the outer absolute div so it floats above the full
         framed-shell (chat + drawer) without being clipped by chat-pane. */}
      {(!atBottom || jumpMounted) && (
        <button
          onClick={jumpToBottom}
          // data-state drives the fade/slide in globals.css. panel-glass gives the
          // frosted look on wallpaper themes (solid themes keep a plain surface).
          data-state={atBottom ? 'out' : 'in'}
          tabIndex={atBottom ? -1 : undefined}
          className="jump-to-bottom panel-glass absolute bottom-4 left-1/2 px-3 py-1.5 text-xs bg-inset hover:bg-edge text-fg-2 border border-edge-dim rounded-full shadow-lg transition-colors z-10"
        >
          Jump to bottom
        </button>
      )}

      {/* Step 3 (2026-08-17, broadened): the session-start context panel —
          "what the assistant began with". Auto-opens once per session (see the
          effect above); the strip stays clickable afterwards. */}
      <SessionContextPopup
        open={contextPopupOpen}
        onClose={() => setContextPopupOpen(false)}
        context={state.sessionContext}
        sessionId={sessionId}
      />
    </div>
    </OnScreenContext.Provider>
    </CardKeysLiveContext.Provider>
  );
}

// WHY memo (2026-09-18): App renders a ChatView for EVERY open session and
// re-renders on every session switch; unmemoised, each re-walked its whole
// timeline inside the click, ahead of the switch's first frame. Chat state still
// arrives through useChatState, which memo does not block. App must hand this
// STABLE props — hooks/use-chatview-handlers.ts says what one inline arrow costs.
// Guard: tests/chatview-skips-uninvolved-sessions.test.tsx.
const MountedChatView = React.memo(ChatView);
function DeferredChatView(props: Props) {
  const visited = useRef(false);
  if (props.visible || props.sessionActive) visited.current = true;
  // WHY: recovery must not construct every background chat. The active terminal
  // still needs this view's Preview routing, even before its chat is shown.
  // Keep a visited view mounted so switching away never loses its local state.
  return visited.current ? <MountedChatView {...props} /> : null;
}
export default React.memo(DeferredChatView);

// For tests of the view's OWN render logic (scan counts, scroll pinning). Their
// harness mocks useChatState as a plain getter and delivers "new state" by
// re-rendering with identical props — exactly what memo exists to skip. In the
// app, state arrives through the store's subscription, which memo never blocks.
export { ChatView as UnmemoizedChatView };

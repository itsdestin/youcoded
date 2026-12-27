import type { SessionProvider } from '../../shared/types';
import { refusedWhileDisconnected } from '../state/not-connected';
import { KeepGoingRow } from './KeepGoingRow';
import { stopReasonCopy } from './stop-reason-copy';
import { LimitResumeRow } from './LimitResumeRow';
import { ReadAloudHost } from './read-aloud/ReadAloudHost';
import { ChatAnnouncer } from './ChatAnnouncer';
import { announceFailed } from '../utils/announce';
import { useModelProviderType } from '../hooks/use-provider-type';
import { useNoToolsNotice } from '../hooks/useNoToolsNotice';
import { NotSavedNotice } from './NotSavedNotice';
import { unfinishedToShow } from '../state/unfinished-reply';
import { isPastTabId, useFirstMessagePending } from '../state/past-chat-reader';
import { useUnreadableStartupDialog } from '../state/startup-dialog-store';
import { hasPendingInteraction } from '../state/pty-input-gate';
import { useStaysTrue } from '../hooks/useStaysTrue';
import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from 'react';
import { useChatState, useChatDispatch } from '../state/chat-context';
import { shouldRenderAssistantTurn, canKeepGoing, type AssistantTurn } from '../state/chat-types';
import QueuedMessagesStrip from './QueuedMessagesStrip';
import { useUnsentQueued } from '../state/unsent-here';
import { useStartingSends, heldRow } from '../state/starting-sends';
import { peekFirstMessage } from '../state/past-chat-reader';
import { workbenchQueuePreview, workbenchModelLoading } from '../workbench-mode';
import ToolCard from './ToolCard';
import type { PromptCardButton } from './PromptCard';
import ChatTimelineRow, { type TimelineRowActions } from './ChatTimelineRow';
import { answerPrompt } from '../state/prompt-input';
import { forgetExitChoice, noteExitChoice } from '../state/declined-exit';
import { findArchiveBoundary } from '../state/archive-boundary';
import { projectTimeline } from '../state/timeline-presentation';
import ThinkingIndicator from './ThinkingIndicator';
import { usePreparingPicture } from '../state/preparing-picture-store';
import BrowserAskCard, { PhoneBrowserAskCard, useChatBrowserPrompt, useOwnBrowser } from './browser/BrowserAskCard';
import { MediaAskCard } from './media/MediaAskCard';
import { AskBubble } from './ask-card/AskCard';
import { AskSlot } from './ask-card/AskSlot';
import { askKey, useAskQueue } from '../state/ask-queue';
import AttentionBanner, { isPlanLimitMessage } from './AttentionBanner';
import ModelLoadingBar from './ModelLoadingBar';
import { useObservedRef } from '../hooks/use-observed-ref';
import { useReturnWarm } from '../hooks/use-return-warm';
import { useEntryFolding } from '../hooks/use-entry-folding';
import { planFirstDraw, timelineEntryKey } from '../state/first-draw-plan';
import { messageTimeMarks } from '../state/message-time-marks';
import { useNarrowViewport } from '../hooks/use-narrow-viewport';
import { prefersTouchInput } from '../utils/touch-input';
import { KEYBOARD_OFFSET_EVENT } from '../hooks/keyboard-live-lift';   // its own home: the scroll-listener check reads the name there
import { useTapOutsideClosesKeyboard } from '../hooks/use-tap-outside-closes-keyboard';
import { keyboardContentLift } from '../state/keyboard-lift';
import { SessionContextBanner } from './SessionContextBanner';
import SessionContextPopup from './SessionContextPopup';
import { useTheme } from '../state/theme-context';
import ChatEdgeFade from './ChatEdgeFade';
import { useOneShotWindow } from '../hooks/use-one-shot-window';
import { useSwitchFirstFrame } from '../hooks/use-switch-first-frame';
import { useArtifactSelector, useArtifactDispatch } from '../state/ArtifactContext';
import { isWatchedChat, useIsWatchedChat, useWatchQuiet } from '../state/watch-state';
import { useCopyFolder } from './mesh/WatchedFiles';
import { SessionDrawer } from './SessionDrawer';
import { useActiveProject } from '../hooks/useActiveProject';
import { assistantName } from '../utils/assistant-name';
import { ChatFindBar } from './ChatFindBar';
import { isTypingTarget } from '../utils/is-typing-target';
import { usePopupOpen } from '../hooks/use-esc-close';
import { CardKeysLiveContext } from '../state/card-keys-context';
import { HelperAsksBelowContext } from '../state/helper-asks-below-context';
import { OnScreenContext } from '../state/on-screen-context';
import { StillContext } from './BrailleSpinner';
import { useStickToBottom } from '../hooks/use-stick-to-bottom';

// Matches the .jump-to-bottom exit transition in globals.css.
const JUMP_FADE_MS = 180;
/** Keys the browser scrolls the chat with by itself (ChatView only listens to note them). */
const NATIVE_SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', ' ']);

/** Is a question waiting where the person can see it? Its card moves its highlight with Up and Down. */
function askCardInView(container: HTMLElement): boolean {
  const view = container.getBoundingClientRect();
  return Array.from(container.querySelectorAll('[data-ask-card]')).some((card) => {
    if (!card.querySelector('[data-ask-option]:not(:disabled)')) return false;
    const r = card.getBoundingClientRect();
    return r.top < view.bottom && r.bottom > view.top;
  });
}
import { useSessionPreviewListener } from '../hooks/useSessionPreviewListener';
import { helperAsksOf } from '../utils/specialist-cards';
import { useScreenOpen, ScreenMark } from '../shoot-mode';
import { globalShortcutsBlocked } from '../utils/shortcut-gate';
import { useBrowserExpanded } from '../state/browser-store';
import { continueTurn, summariseAndContinue, restartEngineAndContinue } from '../state/native-slash-actions';
import { HistoryTopMarker } from './HistoryTopMarker';
import { useOlderHistory } from './chat/use-older-history';
import ErrorBoundary from './ErrorBoundary';
import { ErrorState } from './ui';

const REPEATED_ROW_AFTER_MS = 4000;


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
  /** Runtime backend of this session. */
  provider?: SessionProvider;
  /** Opens Settings → Model Providers. Threaded to the AttentionBanner so a
   *  provider-config error bubble (missing/disabled key) can jump the user
   *  straight to the fix. App owns Settings open-state, so it passes this down. */
  onOpenProviderSettings?: (page?: 'local') => void;
  /** Plan-limit card's Switch providers button: opens the model picker. Shown only for a plan-limit error. */
  onSwitchProviders?: () => void;
  /** Try again for a reopened chat whose messages could not be read. */
  onRetryHistory?: (sessionId: string) => void;
  /** Error cards link to account pages (see AttentionBanner); the buddy leaves it off. */
  accountLinks?: boolean;
  // App owns the native:queue-remove invoke, the QUEUED_MESSAGE_REMOVED dispatch, the toast and the input-bar ref
  // the Edit flow refills, so they are threaded straight to the strip. sessionId is explicit because App wires ONE
  // pair of handlers shared by every session's ChatView.
  onCancelQueued?: (sessionId: string, queueId: string) => void;
  onEditQueued?: (sessionId: string, queueId: string, text: string) => void;
  onSendQueuedNow?: (sessionId: string, queueId: string) => void;
  /** A phone is filling this conversation, or is about to. While it has no content yet the screen says it is
   *  catching up instead of drawing an empty conversation. Never set on the computer. */
  filling?: boolean;
  /** Fake local-model state for the workbench width review only. */
  modelLoadingDemo?: boolean;
  /** Native session's model id and provider type (strings: stable props). The
   *  error card names the provider and picks its billing page from them. */
  model?: string;
  providerType?: string;
  /** The buddy's chat window hosts this view. No room for a side pane, so it never opens the files drawer or a
   *  game, and a Preview card asks the main window. Spacing is the buddy's own CSS (buddy.css), not this flag. */
  compact?: boolean;
  /** Set when this chat crashed: Close and Resume for its 'Session ended unexpectedly.' notice. */
  ended?: React.ComponentProps<typeof AttentionBanner>['ended'];
}

// Memoised at the bottom of the file (WHY there).
// The loading strip's workbench review states.
const DEMO_INFO = { modelId: 'Qwen3.8-27B-UD-Q8_K_XL', sizeBytes: 29.3 * 1024 ** 3 };
const DEMO_BASE = { modelState: 'loading' as const, modelInfo: DEMO_INFO, loadedBytes: null, loadExpectedMs: null, everResident: false, isThinking: false };
const MODEL_LOADING_DEMOS: Record<string, Omit<React.ComponentProps<typeof ModelLoadingBar>, 'onReload' | 'ref'>> = {
  '1': { ...DEMO_BASE, modelInfo: { modelId: 'Qwen3-8B-Q4_K_M.gguf', sizeBytes: 8 * 1024 ** 3 } },
  reading: { ...DEMO_BASE, loadedBytes: 11.4 * 1024 ** 3 },
  finishing: { ...DEMO_BASE, loadedBytes: 29.3 * 1024 ** 3 },
  timed: { ...DEMO_BASE, loadExpectedMs: 14_000 },
  unloaded: { ...DEMO_BASE, modelState: 'sleeping', everResident: true },
};

// Retry and Stop are one-way sends: offline they would vanish without a word, so say so instead.
function whenConnected(send: () => void): void {
  if (!refusedWhileDisconnected()) send();
}

function ChatView({ sessionId, olderPage, visible, sessionActive, cwd, gamePane, provider, onOpenProviderSettings, onSwitchProviders, onRetryHistory, accountLinks, onCancelQueued, onEditQueued, onSendQueuedNow, filling, modelLoadingDemo, model, providerType, compact, ended }: Props) {
  const demoLoading = modelLoadingDemo ? workbenchModelLoading() : null; // workbench review only
  // Paused while hidden: an unstamped session's lookup registers a listener and reads
  // the provider lists, and a hidden tab does no work (performance.md rule 2).
  // Guard: use-provider-type.test.tsx "a paused caller…".
  const native = provider === 'native';
  const activeProviderType = useModelProviderType(native ? model : null, native ? providerType : null, !visible);
  const quiet = useWatchQuiet(sessionId);
  const state = useChatState(sessionId, { paused: !visible }); // WHY paused: hidden, it redrew per streamed word; live again on show (see useChatState)
  const preparingPicture = usePreparingPicture(sessionId);
  useNoToolsNotice(sessionId, state.sessionContext);
  const dispatch = useChatDispatch();
  // The control card's Try again reads this chat's live state (a refused retry leaves when the reply ends).
  // A ref, not a new subscription, so no row re-renders.
  const stateRef = useRef(state);
  stateRef.current = state;
  const getSessionForRows = useCallback((id: string) => (id === sessionId ? stateRef.current : undefined), [sessionId]);

  // A phone watches only a few conversations, so a newly opened one may still be on its way. Until then the
  // input bar says "Catching up with your computer…" (ConnectionStrip.tsx) and this view does not draw
  // "Start a conversation", which would claim a conversation with history is empty.
  const waitingForFill = !!filling && state.timeline.length === 0;
  // Sent while the assistant is still starting: it reads as being worked on, unless a startup question is what it waits for.
  const messageHeld = useFirstMessagePending(sessionId);
  const startupQuestion = useUnreadableStartupDialog(sessionId);
  // The computer lists a message for a moment before Claude Code's box can take it. Its bubble is on screen already, so
  // the row would only flash; it shows when the wait lasts (the row holds Cancel and Edit).
  const rowRepeats = (q: { sendId?: string; notice?: string; status?: string; editing?: boolean }) => !!q.sendId && !q.notice && !q.editing && q.status !== 'uncertain'
    && state.timeline.some((e) => e.kind === 'user' && e.pending === true && e.sendId === q.sendId);
  const repeatLasts = useStaysTrue(state.queuedMessages.some(rowRepeats), REPEATED_ROW_AFTER_MS);
  const queuedRows = repeatLasts ? state.queuedMessages : state.queuedMessages.filter((q) => !rowRepeats(q));
  const startingOnMessage = messageHeld && !startupQuestion && !hasPendingInteraction(state);
  const { showTimestamps, reducedEffects } = useTheme();

  // Motion on a SESSION SWITCH only.
  //  • `sessionActive`, not `visible` — `visible` also flips on the Ctrl+`
  //    chat↔terminal toggle, which is frequent; a switch is deliberate.
  //  • the trailing `&& sessionActive` makes it one-directional: the window
  //    also opens when the pane goes INACTIVE, and this is what suppresses it.
  //  • `reducedEffects` is folded in here rather than at the class, so the
  //    timer never even starts when the user has effects off.
  const arriving = useOneShotWindow(sessionActive) && sessionActive && !reducedEffects;
  // Artifact drawer state. Narrow selectors: selecting the whole state redraws every open chat on any
  // session's file write.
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
  const drawerExpanded = !compact && drawerOpen && drawerExpandedFlag;
  // The game pane and artifact drawer share the framed-shell's right slot.
  // The game pane wins when both are somehow open (App also enforces mutual
  // exclusivity, so this is just a render-time safety net).
  const gameOpen = !!gamePane;
  // The Browser panel's Expand (only while it is the side pane: closing it,
  // or opening Games over it, ends the expansion — browser-store).
  const sidePaneExpanded = useBrowserExpanded(sessionId);
  // Either occupant means the right slot is in use → frame the chat accordingly.
  // A compact chat draws no drawer, so it must not make room for one: at phone width that left it blank.
  const rightPaneOpen = !compact && (gameOpen || drawerOpen);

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
    // WHY not for a chat another device runs: its folder and id are that device's, and this device's own sidecar must never be read (or written) for them.
    if (!cwd || !sessionId || isWatchedChat(sessionId)) return;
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
  // Refs for the --queued-strip-height measurement effect below (chatRootRef = this component's OUTER root; queuedStripRef = the
  // strip's own rendered element).
  const chatRootRef = useRef<HTMLDivElement>(null);
  const queuedStripRef = useRef<HTMLDivElement>(null);
  const modelStatusRef = useRef<HTMLDivElement>(null);
  // Coming back after the model went to sleep: load it and re-read this chat in the background.
  // a watched chat's file menu offers this device's copy, so it is asked for while the chat is on screen
  useCopyFolder(sessionId, useIsWatchedChat(sessionId) && visible);
  useReturnWarm({ rootRef: chatRootRef, sessionId, visible, modelId: state.modelInfo?.modelId, modelState: state.modelState,
    everResident: state.modelEverResident, isThinking: state.isThinking, load: (modelId, sid) => { void window.claude.models.load(modelId, sid); } });
  // Ctrl+F find-over-chat-history. Searches the message timeline (contentRef)
  // via the same CSS-Highlight ContentFindBar the artifact viewer uses.
  const [findOpen, setFindOpen] = useState(false);
  const [findFocusRequest, setFindFocusRequest] = useState(0);
  // Photo-only build: only the chat on screen answers to `shoot` (one ChatView per session).
  useScreenOpen('chat/find', () => setFindOpen(true), undefined, visible);

  // "What the assistant was given" opens ONLY from the strip above the conversation, never by itself: an
  // unasked panel lands as the person is about to type and teaches them to dismiss the warning unread. The
  // strip turns amber when something was cut.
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
  const toolAsks = useMemo(() => [...awaitingTools, ...helperAsks], [awaitingTools, helperAsks]);
  // Everything that waits on the person takes turns: one card on show, the rest behind it.
  const ownBrowser = useOwnBrowser(sessionId);
  const ownBrowserPrompt = useChatBrowserPrompt(sessionId);
  const browserPrompt = ownBrowser ? ownBrowserPrompt : state.browserAsk?.id ?? null;
  const waitingAsks = useMemo(() => [
    ...toolAsks.map((t) => ({
      key: askKey(t), request: t.requestId ?? t.passwordAsk?.requestId, urgent: !!t.passwordAsk,
      // A plan is answered through Claude Code's own menu, so it still works without its request.
      lost: !t.requestId && !t.passwordAsk && !(t.toolName === 'ExitPlanMode' && t.expired),
    })),
    ...(browserPrompt ? [{ key: `browser:${browserPrompt}` }] : []),
    ...(state.mediaAsk ? [{ key: `media:${state.mediaAsk.id}` }] : []),
  ], [toolAsks, browserPrompt, state.mediaAsk]);
  const { shown: shownAsk, place: askPlace } = useAskQueue(waitingAsks);
  const shownTool = toolAsks.find((t) => askKey(t) === shownAsk);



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

  // findArchiveBoundary walks the whole timeline back to the last /compact or /clear marker (often to index 0),
  // and a streaming session renders per delta. Memoised on the timeline, whose identity changes only when an
  // entry is appended. Pinned by tests/ChatView-render-cost.test.tsx.
  // Visible boundaries split presentation, never the turn that owns tools/usage.
  // With no boundary the projection keeps the original timeline reference.
  const presentation = useMemo(() => projectTimeline(state.timeline, state.assistantTurns), [state.timeline, state.assistantTurns]);
  // Reopened: the last reply failed for a passing reason, or was cut off. Not on a past-chat preview: no live chat
  // stands behind it, so the button would do nothing.
  const unfinished = native && !isPastTabId(sessionId) ? unfinishedToShow(state) : null;
  // The newest turn, when it stopped with the task unfinished (step limit, spending pause, ...) and no other card
  // is speaking for it: its reason and Keep going are one line at the bottom.
  const lastEntry = state.timeline[state.timeline.length - 1];
  const lastTurn = lastEntry?.kind === 'assistant-turn' ? state.assistantTurns.get(lastEntry.turnId) : undefined;
  const stoppedTurn = native && !state.isThinking && !unfinished && canKeepGoing(lastTurn?.stopReason)
    && !['error', 'session-died', 'stalled'].includes(state.attentionState) ? lastTurn : undefined;
  // The newest reply's own note waits while the error card or the unfinished row is already saying why it stopped.
  const spokenForId = stoppedTurn?.id ?? (state.attentionState === 'error' || unfinished ? lastTurn?.id : undefined);

  const archiveBoundary = useMemo(() => findArchiveBoundary(presentation.timeline), [presentation.timeline]);
  // Phone only: which messages keep their time (state/message-time-marks.ts). Null on a computer, so no row's
  // props change there. Touch as well as narrow: width alone would hide times from a mouse user in a narrow window.
  const narrowView = useNarrowViewport() && prefersTouchInput();
  // Keyed on the reducer's timeline, NOT the turns (performance.md rule 4): the turns change with every streamed word,
  // the set of messages and their times only when a message arrives, and this walks the whole conversation.
  const timeMarks = useMemo(() => (narrowView ? messageTimeMarks(presentation.timeline, presentation.assistantTurns) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above: deliberately not per streamed word
    [narrowView, state.timeline]);
  const streamingTurnId = state.currentTurnId ? presentation.tailTurnIds.get(state.currentTurnId) ?? state.currentTurnId : null;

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

  // Auto-scroll on new content while still stuck to the bottom. Reads stickRef, NOT atBottom state, which is a
  // render behind a streaming delta and would undo a scroll the user just made.
  // lastActivityAt is deliberately not a dep: it changes on every delta, and scrollToBottom's scrollHeight read
  // is then a forced layout of the whole transcript per token. The ResizeObserver on contentRef below already
  // re-pins that growth after layout. Pinned by tests/ChatView-render-cost.test.tsx.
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
    // The transcript echo of a message already on screen REBUILDS that bubble (pending → confirmed, same
    // `message` object). If another entry lands in the same batch, length changes too: without this check the
    // echo reads as a fresh send and yanks a reader who scrolled up back to the bottom.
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

  // Older pages load as the reader nears the top, holding their place (chat/use-older-history.ts).
  const { history, historySentinelRef, olderFailed, retryOlder } = useOlderHistory({
    sessionId, olderPage, timeline: state.timeline, history: state.history, dispatch, scrollContainerRef, contentRef,
  });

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

  // Entries far outside the viewport render as a spacer of their last height; nothing leaves the reducer
  // (use-entry-folding.ts). Find reveals and pins only the selected row.
  // `sessionActive`: a background pane is content-visibility:hidden, which the folding observer reads as
  // "everything scrolled away"; without this a tab is blank when you come back (INACTIVE_FOLD_MS).
  // First-draw plan: only the newest screens are drawn, older entries start as spacers. Decided ONCE on mount
  // (useState initialiser). Why it cannot jump: state/first-draw-plan.ts.
  const [firstDraw] = useState(() => planFirstDraw(presentation.timeline, presentation.assistantTurns, streamingTurnId));
  const folding = useEntryFolding(true, scrollContainerRef, sessionActive, firstDraw);

  // Scroll, unfold and re-frost BEFORE the first painted frame of a switch —
  // the three reasons messages popped in. WHY per step: the hook's header.
  useSwitchFirstFrame(visible, scrollContainerRef, stickToBottom, folding.unfoldNearViewport);

  // One ref for both observers (blur gating and folding), so an entry carries a single callback ref.
  // Depend on the two REGISTRATION callbacks, never on `folding`: it is a fresh object every render, and a ref
  // callback with a new identity is detached and re-attached on every entry every render, which also restarts
  // the fold idle timer so folding never fires.
  const registerFold = folding.registerEntry;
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
  const popupOpen = usePopupOpen();
  useEffect(() => {
    // Gated on `visible`: every open session keeps its ChatView mounted and this listener is on `window`, so
    // ungated one ArrowUp scrolls and un-pins every hidden chat. Same rule as Ctrl+F below.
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
      // This pane stays mounted and visible behind Settings, the Marketplace, pages and popups: keys pressed there
      // are not the chat's, and taking them would scroll it unseen and stop it following new replies.
      // A page's own chat pane sits on that page's screen: only what is over the screen covers it.
      const inPagePane = !!scrollContainerRef.current?.closest('[data-page-chat]');
      if (popupOpen({ coveringOnly: true, aboveScreen: inPagePane }) || scrollContainerRef.current?.closest('[data-screen-open="true"]')) return;
      // PageUp/PageDown/Home/End/Space scroll natively (no wheel, touch or arrow),
      // so say so: they lift a quote-chip / Find hold, so reaching the bottom with
      // End re-arms following. The upward ones also un-pin, like ArrowUp.
      if (NATIVE_SCROLL_KEYS.has(e.key)) {
        if (e.key === 'PageUp' || e.key === 'Home') releaseStick();
        noteUserScroll();
        return;
      }
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      // A list or menu keeps the arrows aimed at it. Not every control: a button keeps focus after a click.
      if ((e.target as Element | null)?.closest?.('select, [role="listbox"], [role="menu"]')) return;
      const container = scrollContainerRef.current;
      // This listener runs first (capture), so it has to stand aside or a question card never hears the arrows.
      if (container && askCardInView(container)) return;

      e.preventDefault();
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
  }, [visible, releaseStick, noteUserScroll, popupOpen]);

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
      // Projects and a page cover the chat (App marks its column): a search box opened under them is never seen.
      // A page's own chat pane is beside the page, so only what is over the screen covers it.
      const inPagePane = !!scrollContainerRef.current?.closest('[data-page-chat]');
      // On a phone nothing carries that mark, so the chat under an open page asks the page's shortcut block.
      if (inPagePane ? popupOpen({ coveringOnly: true, aboveScreen: true })
        : globalShortcutsBlocked() || document.querySelector('[data-screen-open="true"]')) return;
      const drawer = document.querySelector('.framed-shell .drawer-pane');
      // The drawer owns find while pointed at, or typed in with a file open (its list alone has no search).
      if (drawer && (drawer.matches(':hover') || document.activeElement?.closest('.drawer-pane [data-find-owner]'))) return;
      e.preventDefault();
      setFindOpen(true);
      setFindFocusRequest((n) => n + 1);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [visible, popupOpen]);

  // A click on a "quoted words" chip (chat-ref-highlight.ts) scrolls to a message that may still be a spacer.
  // Release the stick here: a programmatic scroll does not un-pin, so when the spacer became its real body the
  // ResizeObserver above would re-pin to the bottom and undo the jump. Only the visible chat answers.
  useEffect(() => {
    if (!visible) return;
    const onJump = (e: Event) => {
      // holdPosition, not releaseStick: the quoted words are usually the reply just above, so the jump ends near
      // the bottom, where a plain release re-arms and follows a new reply away from the quote.
      if ((e as CustomEvent<{ ref?: { kind?: string } }>).detail?.ref?.kind === 'chat') holdPosition();
    };
    window.addEventListener('youcoded:jump-to-ref', onJump);
    return () => window.removeEventListener('youcoded:jump-to-ref', onJump);
  }, [visible, holdPosition]);

  // The on-screen keyboard: the page no longer shrinks for it, so the scroller's padding grows instead. While
  // the Android keyboard glides the padding is untouched (it would re-check the whole page each step,
  // useVisualViewport.ts) and messages ride up by transform (`lift`); on settle the padding takes the new value
  // and the view re-pins in the same frame the transform is removed.
  useEffect(() => {
    if (!visible) return;
    // The scroller as the glide began: messages move only as far as the re-pin will really scroll. A short
    // conversation does not scroll, so moving it the keyboard's full height would lift it and drop it back.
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
          // At the START of a closing glide the scroller takes its full height at once (the keyboard still covers
          // that strip), or the messages sliding down are cut off at its old bottom edge until the end. The
          // browser's own clamp of the scroll position is measured and taken back out of the slide.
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

  // Wheel and trackpad scrolling are left ENTIRELY to the browser: no wheel handler here. The built-in engine
  // already coasts, catches and boosts flicks; a homemade one (preventDefault + multiplier + glide) fights it
  // and stutters while a reply streams. Passive wheel listeners that only READ intent are fine.

  const handlePromptSelect = useCallback(
    (promptId: string, button: PromptCardButton, label: string, promptTitle?: string) => {
      // Resume-from-summary tie-in: clicking "Resume from summary" (or similar)
      // on the Resume Session prompt triggers Claude Code's compaction flow.
      // Dispatch COMPACTION_PENDING NOW so the spinner appears immediately —
      // otherwise the user watches a blank chat for 15-30s with no feedback.
      // Completion is detected via first-turn-complete fallback in App.tsx
      // (resume creates a new JSONL file).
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
      noteExitChoice(sessionId, label);
      const prompt = getSessionForRows(sessionId)?.timeline.find((e: any) => e.kind === 'prompt' && e.prompt.promptId === promptId) as any;
      const sent = answerPrompt(sessionId, button, () => dispatch({ type: 'COMPLETE_PROMPT', sessionId, promptId, selection: label }), { promptId, instance: prompt?.prompt?.instance });
      void sent?.then((r) => { if (!r.ok) forgetExitChoice(sessionId); });
      return sent;
    },
    [sessionId, dispatch],
  );

  // Latest-handlers ref for the memoised timeline rows (renderer-lists.md): a
  // row reads these at click time, so the row never needs a fresh callback
  // prop — which would re-render every row on every streamed word — and a row
  // that skipped rendering can never call a stale handler.
  const rowActionsRef = useRef<TimelineRowActions>({ promptSelect: handlePromptSelect, dispatch, getSession: getSessionForRows });
  rowActionsRef.current = { promptSelect: handlePromptSelect, dispatch, getSession: getSessionForRows };

  // .model-status-strip and .jump-to-bottom share .queued-messages-strip's offset band, and streaming content
  // would settle behind the strip. Publish its measured height as --queued-strip-height on chatRootRef (the
  // common ancestor of all of them); globals.css adds it to the floats' bottom and .chat-scroll's padding-bottom.
  // Measured by ResizeObserver, not rows × height: rows wrap and font size varies.
  // Scoped to this ChatView, not documentElement: every session's ChatView is mounted, so a root var would let a
  // background queue move the visible session's floats. Re-runs only on the empty/non-empty boundary; the
  // observer handles height changes.
  const QUEUED_STRIP_GAP = 'var(--chat-float-gap, 0.375rem)'; // the shared stack gap — see :root in globals.css
  // Measure the real strip with review-only rows too, keeping the composer clearance.
  const queuePreview = workbenchQueuePreview();
  const unsentHere = useUnsentQueued(sessionId);
  const sendsStarting = useStartingSends(sessionId);
  const firstHeld = useFirstMessagePending(sessionId) ? peekFirstMessage(sessionId) : undefined;
  const startingHere = firstHeld?.row ? [heldRow(sessionId, firstHeld), ...sendsStarting] : sendsStarting;
  const queued = unsentHere.length || startingHere.length ? [...unsentHere, ...startingHere, ...queuedRows] : queuedRows;
  const hasQueuedMessages = queued.length > 0 || (!!queuePreview && queuePreview !== 'idle-after');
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

  // .jump-to-bottom and .model-status-strip have the same `bottom:` calc and would overlap. Publish
  // ModelLoadingBar's height as --model-status-height; globals.css adds it to ONLY .jump-to-bottom (adding it to
  // the strip would push it above itself). Whether the bar shows is decided inside it, so read
  // modelStatusRef.current after render (null = nothing drawn) rather than re-deriving it here.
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
    <HelperAsksBelowContext.Provider value>
    {/* WHY: clocks inside this chat (thinking line, running-command seconds)
        stand still while it is hidden — see on-screen-context.ts. */}
    <OnScreenContext.Provider value={visible}>
    <StillContext.Provider value={quiet}>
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
        // `undefined`, not 'visible': the active pane INHERITS visibility so an ancestor can hide the chat column
        // (App's data-screen-open). Explicit 'visible' would paint the chat through the page view's glass.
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
      {/* framed-shell: the chat pane + optional Session Drawer in a row. The --panel frame-edge strips make the chat
          read as inset inside the chrome; floating themes suppress the fill via [data-theme-layout] on <html>. */}
      {/* The drawer-open modifier collapses the chat pane on narrow screens. */}
      <div className={`framed-shell${rightPaneOpen ? ' drawer-open' : ''}${(drawerExpanded && !gameOpen) || (gameOpen && sidePaneExpanded) ? ' drawer-expanded' : ''}`}>
        <div className="frame-edge" />
        <div className="chat-pane">
          {visible && <ScreenMark name="chat" />}
          {visible && <ChatEdgeFade belowFindRow={findOpen} />}
          {/* Center the hint between measured chrome edges, clearing even a
              floating header's extra margin. Use the actual provider name. */}
          {state.timeline.length === 0 && !state.isThinking && !waitingForFill && state.history?.failed && onRetryHistory && (
            // WHY instead of the hint: "Start a conversation" over a reopened chat reads as its history being gone.
            <div className="absolute inset-x-0 flex items-center justify-center px-4" style={{ top: 'var(--top-chrome-bottom, 3rem)', bottom: 'var(--bottom-chrome-height, 5rem)' }}>
              <ErrorState variant="inline" message="Couldn't load this conversation's messages." busy={state.history.loading} onRetry={() => onRetryHistory(sessionId)} />
            </div>
          )}
          {state.timeline.length === 0 && !state.isThinking && !waitingForFill && !(state.history?.failed && onRetryHistory) && (
            <div
              // select-none: a hint, not content; Ctrl+A must not paint it.
              className="empty-chat-hint absolute inset-x-0 flex items-center justify-center text-fg-muted text-sm pointer-events-none select-none"
              style={{ top: 'var(--top-chrome-bottom, 3rem)', bottom: 'var(--bottom-chrome-height, 5rem)' }}
            >
              {state.history?.retrying ? 'Loading conversation…' : `Start a conversation with ${assistantName(provider)}`}
            </div>
          )}
          {/* Chat-history find bar: a sibling of the scroll container so its own text isn't matched, in its own ROW
              above the messages so it never covers one. .chat-pane (a flex column) lets the scroller take the rest;
              `.find-row`'s top margin clears the overlaid header. */}
          {findOpen && (
            <ChatFindBar
              focusRequest={findFocusRequest}
              partial={history.hasMore}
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
          {/* flex-1 min-h-0, not h-full: with the find row above, h-full would clip the last message under the input
              bar. chat-scroll--below-find-row drops the header-clearing padding while the row is open.
              NO .scroll-mask here, a deliberate exception (tests/scroll-mask.test.ts): a mask makes the scroller a
              backdrop root and frosted bubbles would stop blurring the wallpaper. In the float layout the edge fade
              is ChatEdgeFade, laid OVER this scroller; framed layouts have no fade. */}
          <div ref={scrollContainerRef} className={`chat-scroll flex-1 min-h-0 overflow-y-auto${findOpen ? ' chat-scroll--below-find-row' : ''}`}>
           {/* The arrival class is on the CONTENT wrapper, not the scroller:
               animating transform on the scroll container would make it a
               containing block and disturb useStickToBottom's measurements. */}
           <div ref={contentRef} className={arriving ? 'switch-arrival' : undefined}>
        {/* The session's starting-context strip; clicking opens the full accounting (SessionContextPopup). Above
            the first message so it shows before any timeline exists. in-view gives it the bubbles' glass. */}
        {state.sessionContext && (
          <div className="px-4 pt-3 in-view">
            <SessionContextBanner context={state.sessionContext} onOpen={() => setContextPopupOpen(true)} />
          </div>
        )}
        {/* Paged history: crossing this loads the previous ~30 turns. Rendered
            only while there IS older history, so reaching the beginning of the
            conversation stops the fetching for good. */}
        {history.hasMore && (
          <HistoryTopMarker failed={olderFailed} sentinelRef={historySentinelRef} onRetry={retryOlder} />
        )}
        {state.timeline.length === 0 && !state.isThinking ? null : (
          <>
            {(() => {
              // Entries above the last compaction are faded: the model's context is only the summary, but the user
              // may still re-read them. /clear is treated exactly the same: it draws the line, never wipes.
              const { index: lastArchiveIdx, kind: archiveKind } = archiveBoundary;
              // A sign-in card shows only while its reply is the last thing in the chat: it leaves as soon as the
              // person sends another message.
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
                // null = a retired "See previous messages" marker an older build may still persist.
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
                    noteOnRow={isAssistant && entry.turnId === spokenForId}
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
            {/* The request on show, at the bottom of the chat. The others wait behind it (state/ask-queue.ts). */}
            {shownTool && (
              <AskSlot key={shownTool.requestId ?? askKey(shownTool)} place={askPlace}>
                <AskBubble size={shownTool.toolName === 'ExitPlanMode' ? 'wide' : undefined}>
                  <ToolCard tool={shownTool} sessionId={sessionId} />
                </AskBubble>
              </AskSlot>
            )}

            {/* Only show thinking indicator when Claude is between tool completion
                and next text — not when tools are still running or awaiting approval.
                When the classifier flags a non-ok attention state, swap the
                spinner for an AttentionBanner tailored to the state.
                Terminal states ('error'/'session-died') persist AFTER the turn
                ends — endTurn() clears isThinking — so they must render even
                when !isThinking. 'stuck' only occurs mid-thinking, so it stays
                gated on the thinking area. */}
            {state.sessionContext?.notSaved && <NotSavedNotice error={state.sessionContext.notSaved} />}
            {(() => {
              const thinkingArea = (state.isThinking || startingOnMessage) && !hasAwaitingApproval && !hasRunningTools;
              // 'stalled' is here not because it is terminal (the turn is alive) but because it must render even
              // while a preparing tool card is 'running' and thinkingArea is false.
              const terminalAttention =
                state.attentionState === 'error'
                || state.attentionState === 'session-died'
                || state.attentionState === 'stalled';
              // Local model not resident yet (cold load or waking): the turn waits on the ENGINE, so show a static
              // "Loading…" rather than the thinking spinner.
              const modelNotResident = !preparingPicture && state.modelState != null && state.modelState !== 'loaded';
              if (thinkingArea && state.attentionState === 'ok') {
                // While compacting, CompactingCard is already the status. Gated HERE, not on `thinkingArea`: that
                // also gates the 'stuck' banner, which must still show during a long operation that may hang.
                if (state.compactionPending) return null;
                return modelNotResident
                  ? (
                    <div className="flex items-center gap-2 px-4 py-1.5 in-view">
                      <div className="flex items-center gap-2 bg-inset rounded-2xl rounded-bl-sm px-4 py-2.5">
                        <span className="text-sm text-fg-dim italic">Loading…</span>
                      </div>
                    </div>
                  )
                  : <ThinkingIndicator stallWarning={state.stallWarning} promptProcessing={state.promptProcessing} lastOutputAt={state.lastOutputAt} providerType={activeProviderType} preparingPicture={preparingPicture} />;
              }
              if (state.attentionState !== 'ok' && (thinkingArea || terminalAttention)) {
                const ownEngine = provider === 'native'; // only that runtime can summarise or restart an engine
                return (
                  <AttentionBanner
                    state={state.attentionState}
                    ended={ended}
                    anthropicRequestId={lastTurnRequestId}
                    errorMessage={state.errorMessage}
                    errorCode={state.errorCode}
                    errorKind={state.errorKind}
                    // An error card keeps naming the provider that failed, not the one switched to since.
                    providerType={(state.attentionState === 'error' && state.errorFrom?.providerType) || activeProviderType}
                    modelChanged={!!state.errorFrom && !!model && model !== state.errorFrom.model}
                    stalledSince={state.stalledSince}
                    // Native sessions get the stuck line without the
                    // "check Terminal view" pointer — they have no Terminal.
                    provider={provider}
                    // Provider-config errors (missing/disabled key) show an
                    // "Open settings" button that deep-links to Model Providers.
                    onOpenProviderSettings={onOpenProviderSettings}
                    onSwitchProviders={onSwitchProviders}
                    accountLinks={accountLinks}
                    summarising={!!state.compactionPending}
                    // Stalled card only. Retry re-runs the PARKED STEP, deliberately not sendNativeMessage, which
                    // would fork the conversation mid-turn. An ENDED turn's Try again runs the model again on the
                    // history as it stands, never a new message.
                    onRetry={state.attentionState === 'stalled'
                      ? () => whenConnected(() => window.claude.native.retry(sessionId))
                      : state.attentionState === 'error' && provider === 'native'
                        ? () => { void continueTurn(sessionId); }
                        : undefined}
                    onSummarise={ownEngine ? () => { void summariseAndContinue({ sessionId, dispatch, getSession: getSessionForRows }); } : undefined}
                    onRestartEngine={ownEngine ? () => restartEngineAndContinue(sessionId) : undefined}
                    // Stop is ESC: the existing interrupt path, which already
                    // ends the turn cleanly and flushes the partial text to disk.
                    onStop={state.attentionState === 'stalled'
                      ? () => whenConnected(() => window.claude.native.interrupt(sessionId))
                      : undefined}
                  />
                );
              }
              // Reopened: the last reply failed for a passing reason, or was cut off. Not on a past-chat preview: no
              // live chat stands behind it, so the button would do nothing.
              if (unfinished) {
                return <KeepGoingRow
                  line="This reply didn't finish."
                  button={unfinished === 'cut-off' ? 'Keep going' : 'Try again'}
                  onKeepGoing={() => { void continueTurn(sessionId); }} />;
              }
              // One line: why it stopped, with Keep going (the turn draws no note of its own then).
              if (stoppedTurn) {
                return <KeepGoingRow
                  line={stopReasonCopy(stoppedTurn.stopReason!, provider, stoppedTurn.usage?.spendPausedUsd)}
                  onKeepGoing={() => { void continueTurn(sessionId); }} />;
              }
              return null;
            })()}
            {/* A plan limit stopped this chat: offer to continue at the reset (outside the block above, so it
                sits under the limit's own error card too). */}
            <LimitResumeRow sessionId={sessionId} visible={visible}
              underLimitCard={state.attentionState === 'error' && isPlanLimitMessage(state.errorMessage)} />
            {/* The Browser's ask card: the assistant is waiting on the person (site permission, final step,
                "needs you", download). Reads only this conversation's slice. */}
            <AskSlot place={askPlace}>
              {ownBrowser ? <BrowserAskCard sessionId={sessionId} held={shownAsk !== `browser:${browserPrompt}`} />
                // A phone: the card the computer published.
                : state.browserAsk && shownAsk === `browser:${browserPrompt}` && <PhoneBrowserAskCard sessionId={sessionId} prompt={state.browserAsk} />}
            </AskSlot>
            {/* The media money card: the host's `media-ask` fact, so every window and a phone draw it and it clears
                for all once one answers. key = the ask's id, so a new card starts with its own picks. */}
            {state.mediaAsk && shownAsk === `media:${state.mediaAsk.id}` && (
              <AskSlot place={askPlace}><MediaAskCard key={state.mediaAsk.id} sessionId={sessionId} ask={state.mediaAsk} /></AskSlot>
            )}
          </>
        )}
           </div>
          </div>
          {/* Docked strip for queued messages: a sibling of .chat-scroll, NOT inside it, so it neither scrolls with
              the timeline nor sits where jump-to-bottom floats. .chat-pane is `position: relative`, so it anchors to
              its bottom via --bottom-chrome-height. The ref feeds the --queued-strip-height measurement above
              (published on chatRootRef, see the WHY there). */}
          <QueuedMessagesStrip
            ref={queuedStripRef}
            queuedMessages={queued}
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
                loadExpectedMs: state.modelLoadExpectedMs, unloadReason: state.modelUnloadReason, everResident: state.modelEverResident, isThinking: state.isThinking })}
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
              {/* Own boundary: a crash in the files drawer must not take the chat (or app) down. */}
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
      <ChatAnnouncer sessionId={sessionId} visible={visible} ask={shownTool ?? null} thinking={state.isThinking} turnId={state.currentTurnId} turns={state.assistantTurns} />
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

      {/* The session-start context panel ("what the assistant began with"), opened from the strip. */}
      <SessionContextPopup
        open={contextPopupOpen}
        onClose={() => setContextPopupOpen(false)}
        context={state.sessionContext}
        sessionId={sessionId}
      />
    </div>
    </StillContext.Provider>
    </OnScreenContext.Provider>
    </HelperAsksBelowContext.Provider>
    </CardKeysLiveContext.Provider>
  );
}

// memo: App renders a ChatView for EVERY open session and re-renders on each switch; unmemoised each re-walks its
// timeline inside the click. Chat state still arrives through useChatState. App must hand STABLE props
// (hooks/use-chatview-handlers.ts). Guard: tests/chat-screen.test.tsx.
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

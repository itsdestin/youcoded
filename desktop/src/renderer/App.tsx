// Registers window.__terminalRegistry so main-process executeJavaScript
// can call getScreenText for the attention classifier's ~1s buffer reads.
// Must run before any TerminalView mounts (which call registerTerminal).
import { OPEN_TERMINAL_VIEW_EVENT } from './utils/open-terminal-view';
import { withoutSession, pendingModelAfterClose } from './state/closed-session-state';
import { nativeModelChangedHandler, withSessionModel } from './state/session-model-update';
import { useModelModes } from './hooks/useModelModes';
import { guardDirtyEditor } from './components/artifact-views/dirty-editor-guard';
import './bootstrap/terminal-bridge';
import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo, useSyncExternalStore } from 'react';
import { applyCloseChoices } from './state/close-prompt-writes';
import { claimFirstMessage, hasFirstMessage, holdFirstMessage, releaseFirstMessage, openPastChat, takeSavedMessages, useTabsWithWaitingMessage, clearPastChatRequest, usePastChatRequest, pastTabId, isPastTabId, pastResumeModel, pastPickFits, type PastChat, type HeldMessage } from './state/past-chat-reader';
import { holdHistoryUntilPage } from './state/session-fill';
import { countTyping, movedOn, placeNow, wasStartedHere, type ScreenPlace } from './state/screen-place';
import { sendWaitingOffScreen } from './state/waiting-send';
import { reopenPhoneMenu, openPhoneMenuSoon, closePhoneMenuNow } from './components/header/phone-screen-menu';
import { registerPhoneNav } from './components/header/phone-tabs';
import { usePhoneLayout } from './hooks/use-phone-layout';
import { PhonePlaceFoot, usePhonePlaceSwipe } from './components/header/phone-place-nav';
import WallpaperBackdrop from './components/WallpaperBackdrop';
import { PhoneFirstSessionFrame, phoneNoChatYet, setPhoneNoChatYet } from './components/header/phone-first-session';
import { announceSwitch, announceNoSession, noteSwitchIntent, switchKindOf } from './state/switch-marks';
import { getUnseenFailureIds, markChatClosed, markChatsOpen, markFailureSeen, noticeViewerFor, setNoticeViewer, subscribeUnseenFailures } from './state/chat-notice-store';
import { raiseNotice, raiseCommandNotHere, OPEN_MARKETPLACE_EVENT } from './state/raise-notice';
import { HANDOFF_TAKEOVER_FAILED, AGY_HANDOFF_UNAVAILABLE, LIVE_HANDOFF_UNAVAILABLE, SKILL_CANT_START_NATIVE } from './utils/notice-words';
import { sendClaudeCommand, stopClaudeTurn } from './state/claude-control';
import { stopTurn, turnWatchOf } from './state/phone-actions';
import { createConversationQueueActions } from './state/conversation-queue-actions';
import { SessionTerminal } from './components/SessionTerminal';
import ChatView from './components/ChatView';
import PendingHandoffView from './components/PendingHandoffView';
import { PendingHandoff, type PendingTab } from './state/pending-handoff';
import HeaderBar, { BareHeaderBar } from './components/HeaderBar';
import InputBar, { type InputBarHandle } from './components/InputBar';
import { addToStoredDraft, moveStoredDraft } from './components/composer-draft-recovery';
import StatusBar from './components/StatusBar';
import { MODELS, type ModelAlias } from './components/StatusBar';
import { modelChipFor, supportsAliasCycling } from './components/model-chip';
import FolderSwitcher from './components/FolderSwitcher';
import { isTypingTarget } from './utils/is-typing-target';
import { isPlaceholderModelId, claudeAliasForModelId } from '../shared/model-ids';
import { isClaudeCode, hasModelPickerPopup } from '../shared/session-capabilities';
import { useChatViewHandlers } from './hooks/use-chatview-handlers';
import { useOpenSessionFromHost } from './hooks/use-open-session-from-host';
import { useAppScreens } from './shoot-app-screens';
import { ScreenMark, useScreenOpen } from './shoot-mode';
import { OPEN_LIBRARY_EVENT } from './utils/plugin-off-notice';
import StartupNotices from './components/StartupNotices';
import { DevWindowLabel } from './components/DevWindowLabel';

import ErrorBoundary from './components/ErrorBoundary';
import { AnchorTip, Button, CARD_LEVEL_1, Dialog, ErrorState, LoadingState, OneJobCard, OneJobText, StatusStrip, Toast, Toggle } from './components/ui';
import ViewToggleHint from './components/ViewToggleHint';
import { takeoverDialogCopy, HANDOFF_EXPLANATION } from './components/takeover-dialog-copy';
import { runLeaseTakeoverGate } from './state/resume-lease-gate';
import { createDrawerFilterStore } from './state/drawer-filter-store';
import { SkipPermissionsCaption } from './components/SkipPermissionsCaption';
import { buildSessionCreateArgs } from '../shared/session-create-args';
import BrowserPanel from './components/browser/BrowserPanel';
import { useBrowserRightPane } from './hooks/use-browser-right-pane';
import TerminalRightSlot from './components/TerminalRightSlot';
import { ChatProvider, useChatDispatch, useChatStore, useSessionIsThinking } from './state/chat-context';
import { installTranscriptBatcher, flushTranscriptActions, routeTranscriptShrink } from './state/transcript-batch';
import { attachTranscriptFeed, attachSessionLiveFeed } from './state/screen-feed';
import { useDropEndedSessionsOnReconnect, withAnnouncedName } from './state/session-list-sync';
import {
  remotePlaceHost, remotePlaceStorages, readRemotePlace, writeRemotePlace, choosePlaceOnHydrate, chooseAfterDestroyed,
} from './state/remote-place'; // (two lines joined to stay inside this file's line budget)
import { chooseDesktopPlaceFromList, useSessionListLoaded } from './state/desktop-place';
import { ArtifactProvider, createArtifactStore } from './state/ArtifactContext';
import { createArtifactToolUseTracker } from './state/artifact-tool-use-tracker';
import { createDeliverableAutoOpen } from './state/deliverable-auto-open';
import { openFilepath } from './hooks/useOpenFilepath';
import { useOnRemoteReconnect } from './hooks/useOnRemoteReconnect';
import { useSendReconcile } from './hooks/useSendReconcile';
import { useStaleSends } from './hooks/useStaleSends';
import { REMOTE_REFRESH_EVENT } from './remote-events';
import { useSessionDefaults } from './hooks/useSessionDefaults';
import { showFirstRunWelcome, phoneShowsNewChatScreen } from './first-run-screen';
// Central slash-command router — also used by the drawer so drawer-initiated
// slash commands behave the same as typed ones (otherwise drawer bypasses InputBar's intercept).
import { isAgyUsageCard } from './state/agy-slash-commands';
import { dispatchSlashCommand, runsWithoutConnection, type DispatcherCallbacks, type DispatcherResult } from './state/slash-command-dispatcher';
import { useStatusBarData, useStatusBarDispatch } from './hooks/useStatusBarProps';
import { runNativeSlashAction, routeSlashResult } from './state/native-slash-actions';
import { GameProvider, useGameState, useGameDispatch } from './state/game-context';
import { applyHookEvent } from './state/hook-dispatcher';
import { buildUsageSnapshot, pruneExpiredUsage, type SubscriptionUsage } from './state/usage-snapshot';
import { invalidateProviderTypeCache, resolveProviderType, useModelProviderType } from './hooks/use-provider-type';
import { sendBlock, canPtySend } from './state/pty-input-gate';
import { useBlockedSend } from './hooks/useBlockedSend';
import { buildOutgoingMessage } from './components/outgoing-message';
import type { SyncWarning } from '../main/sync-state';
import { latestUnresolvedError, type SyncStatusData } from './components/sync-dot-state';
import { usePromptDetector } from './hooks/usePromptDetector';
import { markBootReady } from './boot-ready';
import { decideFirstRun } from './state/first-run-launch';
import { useVisualViewport } from './hooks/useVisualViewport';
import { usePresence } from './hooks/usePresence';
import { usePartyGame } from './hooks/usePartyGame';
import { useChessGame } from './hooks/useChessGame';
import { useRemoteAttentionSync } from './hooks/useRemoteAttentionSync';
import { useSubmitConfirmation } from './hooks/useSubmitConfirmation';
import { useSessionAttention, mergePeerSessionStatuses, mergeSummaryStatuses, withFailureDots } from './hooks/useSessionAttention';
import { useAttentionSummary } from './hooks/useAttentionSummary';
import { useSessionSummaries } from './hooks/useSessionSummaries';
import { useAttentionSound } from './hooks/useAttentionSound';
import { useRemoteWatch } from './hooks/useRemoteWatch';
import { useActiveSessionModel } from './hooks/useActiveSessionModel';
import { useCompactionWatchdog } from './hooks/useCompactionWatchdog';
import { useNativeSessionUsage, useNativeContextOverride, useNativeContextWindow, useNativeContextSize, useNativeEffort, useTurnsWithUsage } from './hooks/useNativeSessionUsage';
import { useNativeSessionTotals } from './hooks/useNativeSessionTotals';
import { useZoomControls } from './hooks/useZoomControls';
import { useChromeMeasurements } from './hooks/useChromeMeasurements';
import { broadcastExpandAll, broadcastCollapseAll, isInExpandAllMode } from './hooks/useExpandAllToggle';
import { WelcomeAppIcon, ThemeMascot } from './components/Icons';
import CommandDrawer from './components/CommandDrawer';
import { TerminalScrollButtons } from './components/TerminalToolbar';
import { InitializingCover } from './components/InitializingCover';
import { useExpiredSignIns } from './hooks/useExpiredSignIns';
import { promptShowMeansStarted, composerDisabled, usePendingPromptActive, startedIds, announcedAsStarted, startedFromSummaries } from './state/startup-dialog-store';
import MovedGate from './components/MovedGate';
import { readBuddyStyle } from './components/BuddyStyleRow';
import QuitSessionsPrompt from './components/QuitSessionsPrompt';
import { fetchReopenList, forgetReopenList, resolveNativeBinding } from './state/welcome-back'; import { isSyncAlarm } from './state/sync-display-state';
import CloseSessionPrompt, { CLOSE_PROMPT_SUPPRESS_KEY } from './components/CloseSessionPrompt';
import PreferencesPopup from './components/PreferencesPopup';
import { useNativeBinding, usePreset, NativeExtras, loadLastBinding, persistLastBinding, defaultRuntime, type Runtime, type Binding } from './components/RuntimeBinding';
import ModelPicker, { type ModelChoice } from './components/model/ModelPicker';
import ModelPickerPopup from './components/ModelPickerPopup';
import type { ModelBinding } from '../shared/provider-types';
import OpenTasksPopup from './components/OpenTasksPopup';
import { SPECIALIST_SETTINGS_EVENT } from './components/SpecialistModelUnavailable';
import { useSessionTasks } from './hooks/useSessionTasks';
import { MarketplaceProvider } from './state/marketplace-context';
import ThemeShareSheet from './components/ThemeShareSheet';
import ShareSheet from './components/ShareSheet';
import { PageCreateDialog, usePageCreate, THEME_NEW_CHAT } from './components/pages/PageCreateDialog';
import { setGlobalShortcutsBlocked } from './utils/shortcut-gate';

import type { SkillEntry, PermissionMode, AttentionState, CommandEntry, SessionProvider, PastSession } from '../shared/types';
import type { NativePermissionMode } from '../shared/permission-types';
import { RESUMING_NATIVE, RESUMING_CLAUDE } from '../shared/session-title';
import { createFirstPageLoader, type FirstPageLoader, type PageHint } from './state/first-page-loader';
import { createRefillRetry } from './state/refill-retry';

import FirstRunView from './components/FirstRunView';
import { getCapabilities, getPlatform, isRemoteMode, onConnectionModeChange } from './platform';
import { inPhoneApp, phoneTerminalLayout } from './device';
import { NO_FOLDER_CWD } from '../shared/no-folder';
import { deferredScreen } from './components/deferred-screen';
import { markScreensReady, useScreensReady } from './state/screens-ready';
import { announce } from './utils/announce';
import FloatingNotices from './components/FloatingNotices';
import { showRoutineToast } from './state/floating-notices';
import type { ScreenNoticeData } from './components/ScreenNotice';
import { modelSwitchFailed, modelSwitchFailedAgain } from './utils/notice-words';
import { BugReportPopup } from './components/development/BugReportPopup';
import { AgyStartError } from './components/AgyStartError';
import { handleAgySideUpdate, AGY_COMMAND_EVENT } from './state/agy-side-feed';
import { runSettingsCommand } from './state/run-settings-command';
import { agyContextLeft, forgetAgySide, getAgySide } from './state/agy-side-store';
import { agyGroupFor, type AgyUsage } from '../shared/agy-usage';
import { noteAgyUsage } from './state/agy-usage-held';
import { agyErrorCopy } from './utils/agy-error-copy';
import { reportAgyFailure } from './state/agy-sign-in-retry';
import { useAgyModeCycle } from './hooks/useAgyModeCycle';
import { AgyNoticeDeclined, createWithAgyNotice, gateAgyNotice, noteAgyNotice, type StartAnswer } from './state/agy-notice';
import { AgyNoticeDialog } from './components/AgyNoticeDialog';
import { reconcilePending, confirmPending } from './state/pending-action';
import { refusedWhileDisconnected } from './state/not-connected';
import { usePhoneSessionActions } from './hooks/usePhoneSessionActions';
import { useTakeoverPrompts } from './hooks/use-takeover-prompts';
import { forgetNativeStartup } from './state/native-startup-store';

/** Remote access batch 2: where a phone's copy of the conversation stands. */
type ConversationStatus = 'reconnecting' | 'restoring' | 'incomplete' | 'complete';
import type { SessionStatusColor } from './components/StatusDot';
import { ThemeProvider } from './state/theme-context';
import { SkillProvider } from './state/skill-context';
import { AccountProvider } from './state/account-context';
import HandlePrompt from './components/HandlePrompt';
import { MarketplaceStatsProvider } from './state/marketplace-stats-context';
import { ThemeBg } from './components/ThemeBg';
import { RootErrorBoundary } from './components/RootErrorBoundary';
import ThemeEffects from './components/ThemeEffects';
import { ZoomOverlay } from './components/ZoomOverlay';
import RemoteUnsupportedNotice from './components/RemoteUnsupportedNotice';
import { SessionDropZone } from './components/SessionDropZone';
import { ContextMenuHost } from './components/context-menu/ContextMenuHost';
import { BuddyMascotApp } from './components/buddy/BuddyMascotApp';
import { BuddyChatApp } from './components/buddy/BuddyChatApp';
import { BuddyBarApp } from './components/buddy/BuddyBarApp';

// ESC-passthrough: provider owns capture-phase ESC routing for overlays.
// Mounted at app root so every overlay component is a descendant.
import { EscCloseProvider, useEscStackEmpty, useEscStackDepth, useDismissTop, useEscClose } from './hooks/use-esc-close';
import { useBrowserBackDismiss } from './hooks/use-browser-back';
// Pure guard for the chat-focused ESC -> PTY forwarding listener below.
import { shouldForwardEscToPty } from './state/should-forward-esc-to-pty';
import { NARROW_VIEWPORT_QUERY } from './hooks/use-narrow-viewport';

type ViewMode = 'chat' | 'terminal';

// Detect buddy mode from URL query param — computed at module scope, before component render
const buddyMode = new URLSearchParams(
  typeof window !== 'undefined' ? window.location.search : ''
).get('mode');

// --- Sound notifications (shared engine) ---
import { playSound } from './utils/sounds';
// --- First-run guide: the buddy's tour and the tips after it ---
import GuideTour from './components/guide/GuideTour';
import GuideTipHost from './components/guide/GuideTipHost';
import { findGuideAnchor } from './components/guide/GuideRing';
import { requestGuideAdvance, requestGuideReset } from './components/guide/guide-events';
import { armGuideForFreshInstall, bumpCounter, guideDoneAt, isGuidePending, markGuideDone } from './components/guide/guide-state';
import { triggerTip } from './components/guide/tips';
// --- First-time warnings: Skip permissions, Full auto, a small model ---
import { useFocusComposerAfterSwitch } from './hooks/use-focus-composer-after-switch';
import { useFirstTimeGate } from './components/FirstTimeWarning';
import { isSmallModel } from './components/first-time-warnings';
import { SkipPermissionsInfoTooltip } from './components/SkipPermissionsInfoTooltip';
import type { GuideScreen } from './components/guide/guide-stops';

interface SessionStats {
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  contextTokens: number | null;
  contextUsedTokens?: number | null;
  duration: number | null;       // seconds (converted from ms in statusline.sh)
  apiDuration: number | null;    // seconds (converted from ms in statusline.sh)
  linesAdded: number | null;
  linesRemoved: number | null;
}

interface StatusDataState {
  usage: any;
  /** The ChatGPT plan's rolling windows (Sign in with ChatGPT, 2026-09-04),
   *  pushed beside Claude's on status:data. Shown only for a session bound to
   *  a 'chatgpt' provider — see the StatusBar props below. */
  chatgptUsage: any;
  /** The Antigravity plan's limits, one entry per model group (shared/agy-usage.ts). */
  agyUsage: AgyUsage | null;
  announcement: any;
  updateStatus: any;
  model: string | null;
  contextMap: Record<string, number>;
  gitBranchMap: Record<string, string>;
  sessionStatsMap: Record<string, SessionStats>;
  // Cross-window/cross-platform attention feed (main's `lastAttentionBySession`,
  // pushed every ~10s) — remote browsers have always used this for their dots;
  // desktop now also reads it for a peer window's sessions in the switcher,
  // since a peer session has no local chat-store entry to derive a color from.
  attentionMap: Record<string, string>;
  syncWarnings: SyncWarning[] | null;
  lastSyncEpoch: number | null;
  syncInProgress: boolean;
  /** Backups a copy is running for right now; only the desktop backend sends it (absent = none). */
  copyingBackendIds?: string[];
  backupMeta: any;
}

/** Keep the previous list when the new one has the same ids (so an unchanged push redraws nothing); [] when absent. */
function sameIds(prev: string[] | undefined, next: unknown): string[] {
  const n = Array.isArray(next) ? (next as string[]) : [];
  const p = prev ?? NO_IDS;
  return p.length === n.length && p.every((id, i) => id === n[i]) ? p : n.length === 0 ? NO_IDS : n;
}
const NO_IDS: string[] = [];

// Match a raw model id (e.g. 'claude-sonnet-4-6') back to a status-bar
// ModelAlias (e.g. 'claude-sonnet-4-6' → 'sonnet'). Returns 'unknown' — never
// a guessed alias — when the string is missing or doesn't match anything
// YouCoded recognizes (crash/resume state with a model id that predates this
// build, a wiring bug upstream, etc.) so the badge can say so honestly instead
// of silently mislabeling the session as whatever the previous default was.
function matchModelAlias(modelStr?: string | null): ModelAlias | 'unknown' {
  // WHY shared helper (2026-12 hygiene): this used to re-implement the substring match without
  // lowercasing, so an id like "Claude-Sonnet-4-6" read as unknown here but matched elsewhere.
  return (modelStr ? claudeAliasForModelId(modelStr) : null) ?? 'unknown';
}

// For call sites that need a REAL model to send to CC (new/resumed session
// creation) rather than something to display — 'unknown' is only ever a
// display sentinel and must never be sent as a literal `/model unknown`.
function realModelAlias(model: ModelAlias | 'unknown'): ModelAlias {
  return model === 'unknown' ? 'sonnet' : model;
}

const VALID_PERMISSION_MODES: PermissionMode[] = ['normal', 'auto-accept', 'plan', 'auto', 'bypass'];

// Same idea as matchModelAlias for permission mode: only accept a value that's
// actually one of CC's known modes, otherwise surface 'unknown' rather than
// defaulting to 'normal' and implying a permission posture that may not be real.
function matchPermissionMode(mode?: string | null): PermissionMode | 'unknown' {
  return VALID_PERMISSION_MODES.includes(mode as PermissionMode) ? (mode as PermissionMode) : 'unknown';
}

const VALID_NATIVE_MODES: NativePermissionMode[] = ['ask', 'auto-edit', 'full-auto'];
type SetNativeModes = React.Dispatch<React.SetStateAction<Map<string, NativePermissionMode | 'unknown'>>>;

// Ask the host for a native session's current mode and seed the chip, unless
// something (a push, a click) already set it. WHY one helper: this used to run
// only on session:created, so a reloaded window or a reconnecting phone — which
// learn their sessions from the session list instead — never asked and showed
// the 'ask' fallback whatever the session was really running on.
function seedNativeMode(sessionId: string, set: SetNativeModes): void {
  const get = (window as any).claude?.native?.getPermissionMode;
  if (!get) return;
  (get(sessionId) as Promise<string>).then((mode) => {
    // Unrecognized response → 'unknown', not a silent 'ask' guess: an
    // older/remote host that answered with something we don't understand
    // could actually be sitting on 'full-auto', and showing 'ASK FIRST'
    // in that case would understate what the session is allowed to do.
    set((prev) => prev.has(sessionId) ? prev : new Map(prev).set(
      sessionId, VALID_NATIVE_MODES.includes(mode as NativePermissionMode) ? (mode as NativePermissionMode) : 'unknown',
    ));
  }).catch(() => {
    // getPermissionMode unavailable (remote/older host) — we genuinely
    // don't know the mode, so say so instead of defaulting to 'ask'.
    set((prev) => prev.has(sessionId) ? prev : new Map(prev).set(sessionId, 'unknown'));
  });
}

// WHY deferred (2026-10-22 phone speed, Destin chose it): these screens were in the code a phone downloads and runs before
// it shows anything. Each now loads when opened, or ahead of that once `screensReady` (state/screens-ready.ts): on a phone
// after its conversation is drawn, on the computer at once. components/deferred-screen.tsx says why not React.lazy.
const SettingsPanel = deferredScreen(() => import('./components/SettingsPanel').then((m) => m.default));
const ResumeBrowser = deferredScreen(() => import('./components/ResumeBrowser').then((m) => m.default));
const ProjectView = deferredScreen(() => import('./components/project-view/ProjectView').then((m) => m.ProjectView));
const PagesView = deferredScreen(() => import('./components/pages/PagesView').then((m) => m.PagesView));
const PageHost = deferredScreen(() => import('./components/pages/PageHost').then((m) => m.PageHost));
const GamePanel = deferredScreen(() => import('./components/game/GamePanel').then((m) => m.default));
const MarketplaceScreen = deferredScreen(() => import('./components/marketplace/MarketplaceScreen').then((m) => m.default));
const LibraryScreen = deferredScreen(() => import('./components/library/LibraryScreen').then((m) => m.default));
/** Screens rendered only while open: fetched ahead once screens may load, so the first open is not a download. */
const OPENED_ON_DEMAND = [GamePanel, MarketplaceScreen, LibraryScreen];

function AppInner() {
  // Dev-only: count AppInner's OWN re-renders (the tranche-1 metric — see
  // AppInnerProfiler). No-dep effect → runs once per AppInner commit; when
  // AppInner does NOT re-render (a child like ChatView re-rendering on its own
  // subscription), this does not run, so the counter stays flat — which is the
  // whole point. DEV-gated body; the hook call itself is unconditional (rules
  // of hooks). Tree-shaken from prod.
  useEffect(() => {
    // @ts-ignore TS1343 — import.meta is intercepted by Vite at build time
    if (import.meta.env.DEV && window.__appInnerProfile) window.__appInnerProfile.appInnerRenders += 1;
  });

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<any[]>([]);
  // Ref mirror of `sessions` for handlers that need to read the latest list
  // without re-subscribing on every change (e.g. the artifact tool-use handler
  // which needs to resolve cwd by sessionId).
  const sessionsRef = useRef<any[]>([]);
  // A past chat opened on the phone (state/past-chat-reader.ts): a renderer-only tab drawn by the real chat
  // screen, kept out of `sessions` (so out of the session lists, restore and every count). `resuming` from the
  // first Send until the restarted session takes its timeline over (adoptPastTab).
  const [pastTab, setPastTab] = useState<{ tabId: string; chat: PastChat; returnTo: string | null; resuming: boolean; filling: boolean } | null>(null);
  const pastTabRef = useRef(pastTab);
  // The model picked on an inactive (past) chat's chip, to continue it with. WHY (Destin, 2026-12-11: "i dont like
  // that it asks me for a model when i try to send a message/resume a session. the model should already be selected,
  // as i can see the right model in the chip" and "i should be able to change which model i resume with before
  // actually sending a message"): the chip names a model, so the chat continues on that one, and the chip can change
  // it first. null = the chat's own last model. This replaces the earlier rule that a built-in chat always asks.
  const [pastPick, setPastPick] = useState<{ tabId: string; choice: ModelChoice } | null>(null);
  /** True while the inactive chat is the one on screen and has not been continued yet. */
  const pastOnScreen = !!pastTab && sessionId === pastTab.tabId && !pastTab.resuming;
  const pastPickRef = useRef(pastPick);
  pastPickRef.current = pastPick;
  // The Effort level picked on an unopened Antigravity chat's chip. WHY (review fix; was: sent to the placeholder tab,
  // which has no running chat, so it failed with an error): held here like the model pick above, shown on the control,
  // and applied when the chat is continued (pastResumeModel -> AgyManager.resume, which also saves it).
  const [pastAgyEffort, setPastAgyEffort] = useState<{ tabId: string; level: string } | null>(null);
  const pastAgyEffortRef = useRef(pastAgyEffort);
  pastAgyEffortRef.current = pastAgyEffort;
  // WHY cleared when the past tab ends or changes (re-review R1): the tab id is the same each time a chat is opened unopened
  // (pastTabId), so a pick left here would come back on a later open of that chat, be applied again, and (Antigravity saves
  // it) overwrite a choice made live in between. A pick applies to the one continue it was made for. Its readers take it
  // before this runs: sendFromPastTab at Send, adoptPast before the tab is cleared, and Try again holds its own copy.
  // A continue that fails keeps the tab, so the pick stays for the next Send.
  const pastTabKey = pastTab?.tabId;
  const prevPastTabKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (pastPickRef.current && pastPickRef.current.tabId !== pastTabKey) setPastPick(null);
    if (pastAgyEffortRef.current && pastAgyEffortRef.current.tabId !== pastTabKey) setPastAgyEffort(null);
    // WHY the chip's value too (re-review RR2-1): a Claude pick also writes the chip's model under the tab id
    // (onPickForLater). Left behind, a later unopened open of a chat whose last model is unknown would show that pick on
    // the chip while the continue uses the chat's own model. The next open sets it again from the chat (pastAsk effect).
    const prev = prevPastTabKeyRef.current;
    prevPastTabKeyRef.current = pastTabKey;
    if (prev && prev !== pastTabKey) setSessionModels((m) => { if (!m.has(prev)) return m; const n = new Map(m); n.delete(prev); return n; });
  }, [pastTabKey]);
  // The phone's open-on-last-chat (see phoneLayout below): the chat closed last, skipped when picking the one to show
  // next, and past chats whose read failed, never retried in a loop.
  const lastClosedRef = useRef<{ id: string; name?: string } | null>(null);
  const pastSkipRef = useRef(new Set<string>());
  const phoneLayoutRef = useRef(false);
  pastTabRef.current = pastTab;
  const adoptPastRef = useRef<(info: any, conversation: string) => void>(() => {});
  // Conversations with a reopening under way (handleResumeSession), from the request until its answer.
  // With where the person was when they asked (screen-place.ts).
  const reopeningRef = useRef(new Map<string, ScreenPlace>());
  // The session announced for a reopening that is not answered yet, by session id. WHY not settled by the announcement: Antigravity and built-in
  // chats are announced BEFORE they start, and taken away again when that fails. `shown`: it took the screen at once ("Resuming…"). It does not
  // when the person moved on, nor when its own past chat is on screen with a message just sent: that chat keeps its timeline until the answer.
  const unansweredRef = useRef(new Map<string, { conversation: string; shown: boolean }>());
  /** Did the person go elsewhere since they asked for this reopening? `sessionTab`: the tab it opens in. */
  const leftSince = (from: ScreenPlace, conversation: string, sessionTab: string): boolean => movedOn(from, openSessionIdRef.current,
    [sessionTab, pastTabId(conversation)], (id) => isPastTabId(id) || sessionsRef.current.some((s) => s.id === id));
  /** The app itself changed the screen, for a chat that opened: whoever had not moved on still has not. WHY not "was on the screen it left":
   *  two can open in one moment, before the first is drawn. WHY the typing too: what they typed until now was in that chat's own tab. */
  const screenMoved = (to: string): void => { for (const [conversation, place] of reopeningRef.current) if (!leftSince(place, conversation, conversation)) Object.assign(place, placeNow(to)); };
  // Conversations whose waiting message came back from a reload, and the open chat it went to (null: not open yet).
  const recoveredRef = useRef<Map<string, string | null> | null>(null);
  // Sessions that took a past tab's timeline over: no "Initializing session..." cover over their history.
  const [quietStarts, setQuietStarts] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => { sessionsRef.current = sessions; }, [sessions]);
  // WHY one writer for "show this chat's terminal" outside handleToggleView: an Antigravity chat has no terminal pane, so these programmatic
  // requests (a card's open-terminal event, a refused send, Preferences > Advanced) would otherwise store 'terminal' for it and show an empty pane.
  const showTerminalView = useCallback((sid: string) => {
    if (sessionsRef.current.find((x) => x.id === sid)?.provider === 'antigravity') return;
    setViewModes((prev) => new Map(prev).set(sid, 'terminal'));
  }, []);
  // The focused conversation, readable from mount-once effects (the
  // deliverable auto-open rule needs it without re-subscribing per switch).
  const focusedSessionIdRef = useRef<string | null>(null);
  useEffect(() => { focusedSessionIdRef.current = sessionId; }, [sessionId]);
  // Remote access batch 2 (§2, R2): tell main which session this window shows, so a
  // phone connecting for the first time opens what the desktop is showing. A no-op
  // on the remote shim (a phone is not a desktop window).
  useEffect(() => {
    (window.claude as any).session?.noteSelected?.(sessionId);
  }, [sessionId]);
  // Remote access batch 2 (§3): remember this tab's place once it has been decided, so a
  // reconnect or a reload opens where the phone was.
  useEffect(() => {
    if (!sessionId || !isRemoteMode() || !placeDecidedRef.current) return;
    writeRemotePlace(remotePlaceStorages(), remotePlaceHost(), sessionId);
  }, [sessionId]);
  // Multi-window detach state (desktop-only; remote-shim stubs these as no-ops).
  // `myWindowId` identifies this renderer's BrowserWindow so the switcher can
  // distinguish local sessions from sessions owned by peer windows. `directory`
  // and `leaderWindowId` are pushed from main whenever window topology changes.
  const [myWindowId, setMyWindowId] = useState<number | null>(null);
  const [windowDirectory, setWindowDirectory] = useState<any>(null);
  const [leaderWindowId, setLeaderWindowId] = useState<number>(-1);
  const isLeader = myWindowId != null && leaderWindowId === myWindowId;
  const [viewModes, setViewModes] = useState<Map<string, ViewMode>>(new Map());
  const [statusData, setStatusData] = useState<StatusDataState>({
    usage: null, chatgptUsage: null, agyUsage: null, announcement: null, updateStatus: null,
    model: null, contextMap: {}, gitBranchMap: {}, sessionStatsMap: {},
    attentionMap: {},
    syncWarnings: [],
    lastSyncEpoch: null, syncInProgress: false, backupMeta: null,
  });

  // 'unknown' is a display-only sentinel (never fed back into the real
  // PermissionMode enforcement logic) — see matchPermissionMode below.
  const [permissionModes, setPermissionModes] = useState<Map<string, PermissionMode | 'unknown'>>(new Map());
  // Native sessions carry a SEPARATE permission mode (harness policy, not a CC
  // PTY mode). Kept in its own map so the two unions never mix; default 'ask' is
  // read lazily (no per-session seeding) since NativeSessionHost also defaults to
  // 'ask' and the chip is the only setter. Task 13.
  const [nativePermissionModes, setNativePermissionModes] = useState<Map<string, NativePermissionMode | 'unknown'>>(new Map());
  // Sessions that have received their first hook event (Claude is initialized).
  // Until this fires, show an "Initializing" overlay to prevent premature input.
  const [initializedSessions, setInitializedSessions] = useState<Set<string>>(new Set());
  // Has the list of open sessions arrived from this computer at least once? The welcome screen
  // must not call anyone a first-time user before it has — see first-run-screen.ts.
  const [sessionListLoaded, setSessionListLoaded] = useSessionListLoaded(sessionId, isRemoteMode()); // WHY (#146): also saves this window's chat; see desktop-place.ts
  // Past conversations to resume: true / false / null = unknown (not asked, or the question
  // failed — which over remote access happens on every dropped connection).
  const [hasResumable, setHasResumable] = useState<boolean | null>(null);
  // Bumped to ask that question again, after a remote reconnect.
  const [resumeProbe, setResumeProbe] = useState(0);
  // A session start the person asked for that the computer has not answered yet. WHY (Destin,
  // 2026-09-11, from his phone): "when i create a session, i don't see the initializing session
  // screen. it just immediately resets to the create session/no active session screen" — the
  // form closed on the tap and nothing else changed until the computer's announcement arrived,
  // which over remote access waits behind a catch-up.
  const [startingSession, setStartingSession] = useState(false);
  const [startFailed, setStartFailed] = useState<string | null>(null);
  const startArgsRef = useRef<unknown[] | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerSearchMode, setDrawerSearchMode] = useState(false);
  // WHY a store, not useState: as App state every letter typed after "/" re-rendered the whole shell; only CommandDrawer subscribes now.
  const [drawerFilterStore] = useState(createDrawerFilterStore);
  const setDrawerFilter = drawerFilterStore.set;
  const inputBarRef = useRef<InputBarHandle>(null);
  // Unsent words, put in a chat's box or moved to another's, whichever chat is on screen. WHY the stored copy as well: a terminal tab has no
  // message box, and each box starts from its stored copy.
  const returnWords = useCallback((id: string, m: Pick<HeldMessage, 'words' | 'paths'>): void => {
    if (inputBarRef.current) inputBarRef.current.returnToDraft(id, m.words, m.paths);
    else addToStoredDraft(id, { text: m.words, attachments: m.paths });
  }, []);
  const moveWords = useCallback((from: string, to: string): void => {
    if (inputBarRef.current) inputBarRef.current.transferDraft(from, to);
    else moveStoredDraft(from, to);
  }, []);
  const [pendingTab, setPendingTab] = useState<PendingTab | null>(null);
  const pendingAdmitRef = useRef<(tabId: string, info: any, detach: boolean) => void>(() => {});
  const pendingRef = useRef<PendingHandoff | null>(null);
  // WHY: the backend announces a handoff's session before the admission reply
  // rebinds the pending tab. Hold matching announcements until the wait ends so
  // the strip never shows the same conversation twice; release them afterwards.
  const deferredCreatedRef = useRef(new Map<string, any>());
  if (!pendingRef.current) {
    pendingRef.current = new PendingHandoff(window.claude.session.handoff,
      (result, tab) => {
        setPendingTab(tab ? { ...tab } : null);
        if (tab?.phase === 'waiting' || deferredCreatedRef.current.size === 0) return;
        const held = [...deferredCreatedRef.current.values()];
        deferredCreatedRef.current.clear();
        // WHY: a user close abandons the attempt; its writer (if any) is being
        // torn down, so do not surface it as a tab the user just closed.
        if (!tab && result?.status !== 'admitted') return;
        setSessions((prev) => [...prev, ...held.filter((info) => !prev.some((s) => s.id === info.id))]);
        for (const info of held) dispatch({ type: 'SESSION_INIT', sessionId: info.id });
      },
      (tabId, info, detach) => pendingAdmitRef.current(tabId, info, detach),
      (info) => { void window.claude.session.destroy(info.id); });
  }
  useEffect(() => () => pendingRef.current?.dispose(), []);
  const headerRef = useRef<HTMLDivElement>(null);
  const bottomBarRef = useRef<HTMLDivElement>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const screensReady = useScreensReady();
  useEffect(() => {
    // The computer and the Android app read these screens from disk: at once. A phone browser waits for its conversation
    // to be drawn (remote-shim reportFill), or 10 s if that never reports.
    if (!isRemoteMode()) { markScreensReady(); return; }
    const t = setTimeout(markScreensReady, 10_000);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => { if (screensReady) for (const screen of OPENED_ON_DEMAND) screen.preload(); }, [screensReady]);
  const [settingsBadge, setSettingsBadge] = useState(false);
  // Remote access batch 2: the phone's copy of the conversation (see the
  // remoteConversationStatus subscription below). Undefined on the desktop.
  const [conversationStatus, setConversationStatus] = useState<ConversationStatus | undefined>(undefined);
  // The computer is slow to answer but the connection is up (phone only; remote-shim setComputerSlow).
  const [computerSlow, setComputerSlow] = useState(false);
  // Remote access batch 2 (§3): on a remote client nothing picks a conversation until the computer's session list has arrived — the list
  // reply (or a destroyed conversation's focus) decides the place (decideRemotePlace). Every automatic selection asks mayAutoSelect()
  // first; the desktop is unaffected. Reset when this page starts talking to a different computer.
  const placeDecidedRef = useRef(false);
  const recoveryBatchRef = useRef(false);
  const sessionEpochRef = useRef(0); // WHY: an old host's reply must not adopt or fill after reset/teardown.
  useEffect(() => () => { sessionEpochRef.current++; }, []);
  const mayAutoSelect = () => !isRemoteMode() || placeDecidedRef.current;
  // WHY: replies and pushes must share recovery/transfer selection policy, including reused writers.
  const mayTakeScreen = useCallback(() => (!isRemoteMode() || placeDecidedRef.current) && !pendingRef.current?.active, []);
  const selectCreatedSession = useCallback((id: string, recovering = recoveryBatchRef.current) => {
    if (mayTakeScreen())
      setSessionId((current) => recovering ? current ?? id : id);
  }, [mayTakeScreen]);
  // Batch 2 (§3): before the computer's list arrives, the no-conversation screen says it is
  // catching up instead of offering New session — a tap there created a stray conversation.
  const remoteCatchingUp = isRemoteMode() && (conversationStatus === 'restoring' || conversationStatus === 'reconnecting');
  const handleRefreshConversation = useCallback(() => {
    void (window.claude as any).remote?.rehydrate?.();
  }, []);
  // The Android app's way out while its computer is unreachable (2026-10-22 phone reliability): it no
  // longer drops to the phone's own runtime on a timer, so the person chooses it. Same call as Settings' Disconnect.
  const handleUsePhoneOnly = useCallback(() => {
    void import('./remote-shim').then((m) => m.disconnectFromHost()).catch(() => {});
  }, []);
  const [syncAutoOpen, setSyncAutoOpen] = useState(false);
  // Deep-link flag for the Model Providers popup — set by a provider-error
  // bubble's "Open settings" jump so Settings opens straight to that section.
  const [providersAutoOpen, setProvidersAutoOpen] = useState(false);
  const [specialistsAutoOpen, setSpecialistsAutoOpen] = useState(false);

  // "Manage models…" in the unified ModelPicker. The picker renders inside
  // SessionStrip (which HeaderBar owns) and inside ResumeBrowser, so a prop
  // would have to drill through HeaderBar for a rarely-used escape hatch.
  // Deep component → top-level destination via a window event, because a prop
  // would have to drill through HeaderBar for a rarely-used escape hatch.
  useEffect(() => {
    const open = () => { setProvidersAutoOpen(true); setSettingsOpen(true); };
    window.addEventListener('youcoded:open-model-providers', open);
    return () => window.removeEventListener('youcoded:open-model-providers', open);
  }, []);
  useEffect(() => {
    // WHY the destination is owned here: App owns the outer Settings drawer;
    // AssistantSettingsRow owns the page inside it, so both flags must move.
    const open = () => { setSpecialistsAutoOpen(true); setSettingsOpen(true); };
    window.addEventListener(SPECIALIST_SETTINGS_EVENT, open);
    return () => window.removeEventListener(SPECIALIST_SETTINGS_EVENT, open);
  }, []);
  // Track which sessions the user has "seen" (switched to after activity completed)
  const [viewedSessions, setViewedSessions] = useState<Set<string>>(new Set());
  const [resumeRequested, setResumeRequested] = useState(false);
  // Plan 2b "Moved Gate" (2026-07-14). Sessions another device took over: we keep
  // the pill and render <MovedGate> (instead of chat/terminal) when it's clicked.
  // The RENDER reads `movedSessions` state; the `destroyedHandler` — registered
  // once in a mount effect whose only dep is the stable `dispatch`, so its closure
  // captured `movedSessions` at mount (permanently the initial empty Map) — reads
  // `movedSessionsRef.current` instead. recordMoved/clearMoved keep the state and
  // the ref in lockstep, the ref updated synchronously so the destroy handler
  // (which fires ms after the moved push) reliably sees the entry.
  // provider: which runtime the moved session ran as. Threaded so MovedGate's
  // Resume takes the native path (pre-resume model picker) for a native session
  // rather than launching it as CC (which would find no JSONL and spawn blank).
  type MovedInfo = { device?: string; claudeSessionId?: string; projectSlug?: string; projectPath?: string; provider?: string };
  const [movedSessions, setMovedSessions] = useState<Map<string, MovedInfo>>(new Map());
  const movedSessionsRef = useRef(movedSessions);
  const recordMoved = useCallback((sessionId: string, info: MovedInfo) => {
    const next = new Map(movedSessionsRef.current);
    next.set(sessionId, info);
    movedSessionsRef.current = next;
    setMovedSessions(next);
  }, []);
  const clearMoved = useCallback((sessionId: string) => {
    if (!movedSessionsRef.current.has(sessionId)) return;
    const next = new Map(movedSessionsRef.current);
    next.delete(sessionId);
    movedSessionsRef.current = next;
    setMovedSessions(next);
  }, []);
  // Await explicit handoff/retry consent. No lease is held while asking;
  // ownership and failure cleanup belong to the backend's session creation.
  const { prompt: takeoverPrompt, ask: askTakeover, answer: resolveTakeover } = useTakeoverPrompts();
  // Task 6 — the resume-time model selector's pre-resume modal. Destin's
  // ruling: native resume ALWAYS offers the provider-scoped model selector and
  // NEVER auto-launches a binding. handleResumeSession's native branch opens
  // this instead of creating whenever it's called WITHOUT a nativeBinding
  // already in hand — e.g. a call site that has no inline picker of its own
  // (MovedGate's Resume button, ProjectView's resume path), as opposed to the
  // Resume Browser's own expanded row, which always resolves a binding first
  // (its Resume button is disabled until one exists) and so never lands here.
  // Nothing below is MovedGate-specific — this is the shared surface Task 9
  // reuses for that gate's resume affordance.
  const [pendingNativeResume, setPendingNativeResume] = useState<{
    claudeSessionId: string; projectSlug: string; projectPath: string; launchInNewWindow?: boolean; savedName?: string;
  } | null>(null);
  const [pendingNativeBinding, setPendingNativeBinding] = useState<ModelBinding | null>(null);
  // True while the pre-resume picker's create is in flight — keeps the modal open
  // (and its Resume button busy) until the create acks, so a failure doesn't close
  // the modal over a silent nothing (Task 6 review ack-gap).
  const [pendingNativeResuming, setPendingNativeResuming] = useState(false);
  // Shown when the user closes an active session — offers to mark it complete
  // in one step so it's hidden from the resume menu by default.
  const [closePromptFor, setClosePromptFor] = useState<string | null>(null);
  // WHY (2026-09-07): a "sessions in other windows" close can't look its name
  // up in `sessions` — that session isn't in this window's local list.
  const [closePromptName, setClosePromptName] = useState<string | undefined>(undefined);
  // Preferences popup state — opened by /config in chat view or from SettingsPanel
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  // Model/effort/fast picker — opened by bare /model, /fast, /effort (and future status-bar chip clicks)
  const [modelPickerOpen, setModelPickerOpenRaw] = useState(false);
  // WHY a guarded setter (not only the `open=` guard at the popup): the popup hid itself for an Antigravity chat but this flag stayed true, so
  // switching to a Claude/native tab popped it open and useModelModes kept fetching meanwhile. The current chat's provider is read from a ref
  // (set once currentSession exists, below) so the setter stays stable for the hooks that capture it.
  const modelPickerProviderRef = useRef<string | undefined>(undefined);
  const setModelPickerOpen = useCallback((open: React.SetStateAction<boolean>) => {
    setModelPickerOpenRaw((prev) => {
      const next = typeof open === 'function' ? open(prev) : open;
      return next && !hasModelPickerPopup(modelPickerProviderRef.current) ? prev : next; // `true` is ignored when this chat has no such popup
    });
  }, []);
  // Open tasks popup — opened by the OpenTasksChip in the StatusBar
  const [openTasksPopupOpen, setOpenTasksPopupOpen] = useState(false);
  // SINGLE useSessionTasks instance for the whole page. The chip (in StatusBar)
  // and the popup both read from this one derivation so their inactiveMap state
  // stays in sync — two independent useSessionTasks calls would each keep their
  // own localStorage-backed state, and the `storage` event doesn't fire within
  // the same page (only across tabs). Fallback '' when there's no session gives
  // an empty task list via useChatState's singleton EMPTY_SESSION_STATE.
  const openTasks = useSessionTasks(sessionId ?? '');
  // Fast + effort state — surfaced via status bar chips. Persisted to ~/.claude/youcoded-model-modes.json.
  // WHY (card #134 round 4, Destin Q-1): the chips stay hidden until the saved values are really read (see the hook).
  const { fast: fastMode, effort: effortLevel, read: modesRead } = useModelModes(modelPickerOpen);
  // App-scoped marketplace destinations (NOT per-session). The full-screen
  // marketplace + library replaced the legacy three-tab modal entirely.
  const [activeView, setActiveView] = useState<'chat' | 'terminal' | 'marketplace' | 'library'>('chat');
  // Preferred type chip when the marketplace is opened from a legacy entry
  // point (e.g. SettingsPanel theme picker). Cleared after the screen reads it.
  const [marketplaceInitialType, setMarketplaceInitialType] = useState<'plugin' | 'theme' | undefined>(undefined);
  // When the CommandDrawer's plugin-name badge is clicked, we navigate to
  // the marketplace AND immediately open that plugin's detail overlay.
  // MarketplaceScreen reads this, opens the overlay on mount, then calls
  // the passed clearing callback so subsequent manual navigations start fresh.
  const [marketplaceInitialDetailId, setMarketplaceInitialDetailId] = useState<string | undefined>(undefined);
  // Tab to show when Library opens — consumed by LibraryScreen (Task 5.2 wires
  // the prop; this state is lifted here so the event listener below can set it).

  // Open the marketplace destination; `installed` routes to the Library
  // sibling. Omit `tab` (or pass undefined) to land on the discovery page
  // with no type chip pre-selected — the command drawer uses this so the
  // user sees the hero + rails, not a pre-filtered grid.
  const openMarketplace = useCallback((tab?: 'installed' | 'skills' | 'themes') => {
    if (tab === 'installed') {
      setActiveView('library');
      return;
    }
    if (tab === 'skills') setMarketplaceInitialType('plugin');
    else if (tab === 'themes') setMarketplaceInitialType('theme');
    else setMarketplaceInitialType(undefined);
    setActiveView('marketplace');
  }, []);

  // Navigate to the marketplace AND open a specific plugin's detail
  // overlay. Called from the plugin-name badge on skill cards.
  const openMarketplaceDetail = useCallback((pluginId: string) => {
    setMarketplaceInitialType(undefined);
    setMarketplaceInitialDetailId(pluginId);
    setActiveView('marketplace');
  }, []);

  // A notice's "Browse skills" button (state/raise-notice.ts) has no prop path here, so it asks by event.
  useEffect(() => {
    const open = () => openMarketplace('skills');
    window.addEventListener(OPEN_MARKETPLACE_EVENT, open);
    return () => window.removeEventListener(OPEN_MARKETPLACE_EVENT, open);
  }, [openMarketplace]);

  // Stable callback so MarketplaceScreen's useEffect doesn't re-fire every
  // render. Prior inline lambda recreated every parent render → the child's
  // effect saw a new dep identity → re-ran → caused a setState-during-render
  // React warning.
  const clearMarketplaceInitialDetail = useCallback(
    () => setMarketplaceInitialDetailId(undefined),
    [],
  );

  const [publishThemeSlug, setPublishThemeSlug] = useState<string | null>(null);
  const [shareSkillId, setShareSkillId] = useState<string | null>(null);

  const [isFirstRun, setIsFirstRun] = useState<boolean | null>(null); // null = loading
  // The wizard handing off is the ONE moment that owes a tour and arms tips —
  // an install that was already set up never sees either uninvited (deck
  // 2026-09-10, Q-11: fresh installs only). See guide-state.ts.
  // WHY the runtime and model are read again: this component was already mounted during setup, so its new-chat form still held the default from before
  // setup chose one, and an install set up on Antigravity or ChatGPT opened its first chat on Claude Code.
  const handleFirstRunComplete = useCallback(() => { armGuideForFreshInstall(); setWelcomeRuntime(defaultRuntime()); setWelcomeBinding(loadLastBinding()); setIsFirstRun(false); }, []);
  const [tourOpen, setTourOpen] = useState(false);
  useEffect(() => { if (isFirstRun === false && isGuidePending()) setTourOpen(true); }, [isFirstRun]);

  // Welcome screen "New session" expansion form state
  const [welcomeFormOpen, setWelcomeFormOpen] = useState(false);
  const [welcomeCwd, setWelcomeCwd] = useState('');
  const [welcomeModel, setWelcomeModel] = useState('sonnet');
  // Antigravity's own model FAMILY id for the welcome form (undefined = agy's default; effort is chosen later, in the chat chip). Kept apart from the Claude alias above so neither can ride into the other's create.
  const [welcomeAgyModel, setWelcomeAgyModel] = useState<string | undefined>(undefined);
  const [welcomeDangerous, setWelcomeDangerous] = useState(false);
  // Runtime (Claude Code vs YouCoded native harness) + native binding for the
  // welcome/app-open new-session form — mirrors the SessionStrip form via the
  // shared RuntimeBinding hook so the two forms can't drift.
  // Opens on the install's remembered default (see RuntimeBinding.defaultRuntime):
  // 'claude' normally, 'native' on an install that signed in with ChatGPT.
  const [welcomeRuntime, setWelcomeRuntime] = useState<Runtime>(() => defaultRuntime());
  const [welcomeBinding, setWelcomeBinding] = useState<Binding | null>(() => loadLastBinding());
  const welcomeNb = useNativeBinding({ active: welcomeFormOpen, runtime: welcomeRuntime, binding: welcomeBinding, setBinding: setWelcomeBinding });
  // Native harness preset for the welcome form — shared lifecycle hook (see
  // RuntimeBinding.usePreset). Follows the folder heuristic until the user picks a
  // card, then latches; re-arms every time the form (re)opens via welcomeFormOpen.
  const { preset: welcomePreset, setPreset: setWelcomePreset } = usePreset({ active: welcomeFormOpen, cwd: welcomeCwd });

  // Bridge between the unified <ModelPicker> and the welcome form's existing
  // create-time state (welcomeRuntime / welcomeModel / welcomeBinding). Same
  // shape as SessionStrip's — the runtime is DERIVED from the model the user
  // picks, so this form no longer asks "Runtime?" before "Model?". Kept as a
  // derived value + one setter so the createSession call below is untouched.
  const welcomeModelChoice: ModelChoice | null = welcomeRuntime === 'antigravity'
    ? (welcomeAgyModel ? { runtime: 'antigravity', modelId: welcomeAgyModel } : { runtime: 'antigravity' })
    : welcomeRuntime === 'native'
      ? (welcomeNb.effectiveBinding
          ? { runtime: 'native', providerId: welcomeNb.effectiveBinding.providerId, modelId: welcomeNb.effectiveBinding.modelId }
          : null)
      : { runtime: 'claude', alias: welcomeModel };

  const applyWelcomeModelChoice = (c: ModelChoice) => {
    if (c.runtime === 'claude') {
      setWelcomeRuntime('claude');
      setWelcomeModel(c.alias);
    } else if (c.runtime === 'antigravity') {
      setWelcomeRuntime('antigravity');
      setWelcomeAgyModel(c.modelId);
    } else {
      setWelcomeRuntime('native');
      welcomeNb.setBinding({ providerId: c.providerId, modelId: c.modelId });
    }
  };

  // Per-session model state — keyed by sessionId, same pattern as permissionModes.
  // 'unknown' is a display-only sentinel — never a real /model target.
  const [sessionModels, setSessionModels] = useState<Map<string, ModelAlias | 'unknown'>>(new Map());
  const currentModel: ModelAlias | 'unknown' = sessionId ? (sessionModels.get(sessionId) ?? 'unknown') : 'sonnet';
  const [pendingModel, setPendingModel] = useState<ModelAlias | null>(null);
  // WHY (R-4): the session:destroyed handler is a mount-time closure, so it reads the open chat through a ref.
  const openSessionIdRef = useRef<string | null>(null); openSessionIdRef.current = sessionId;
  const consecutiveFailures = useRef(0);
  // Fix: track whether a new user turn has started after the model switch.
  // Events from the in-flight turn (before the switch takes effect) use the
  // old model and would cause false "failed to switch" errors.
  const postSwitchTurnReady = useRef(false);
  // WHY the toast state moved out of App (waiting-notice T3): there are now two floating slots (quick notices, and notices that stay
  // until closed), kept in state/floating-notices.ts and drawn by <FloatingNotices>. `setToast` keeps its old name and shapes (a
  // string, a { message, durationMs, action… } object, or null) so the ~15 call sites here are unchanged; null clears only the
  // quick slot and never removes a notice that needs you. announce() events are routed by <FloatingNotices> itself.
  const setToast = showRoutineToast;
  // Plugin off-switch: the toast's "Show" button asks for Your library.
  useEffect(() => {
    const open = () => setActiveView('library');
    window.addEventListener(OPEN_LIBRARY_EVENT, open);
    return () => window.removeEventListener(OPEN_LIBRARY_EVENT, open);
  }, []);
  // Zoom state + handlers extracted to useZoomControls (tranche 1).
  const { zoomPercent, zoomVisible, handleZoomIn, handleZoomOut, handleZoomReset } = useZoomControls();

  // Setup screen or app? WHY decideFirstRun (2026-11-25): the old 3-second guess opened a slow phone's app with no
  // account — setup skipped, first message failed. It now waits longer, re-asks, and lets a late "setup needed" win.
  useEffect(() => {
    const fr = (window as any).claude?.firstRun;
    return decideFirstRun(fr?.getState ? () => fr.getState() : undefined, (needsSetup) => {
      setIsFirstRun(needsSetup);
      markBootReady(); // the Android app's loading screen gives way (boot-ready.ts); a second call is harmless
    });
  }, []);

  // The saved new-session defaults. Re-read around Settings, after a remote reconnect, and
  // when this window regains focus — so a default saved in ANOTHER window shows here too
  // (see useSessionDefaults for why).
  const sessionDefaults = useSessionDefaults(settingsOpen);

  // The detector's startup safety net asks "still starting?" — the init gate's answer, via a ref.
  const initializedRef = useRef(initializedSessions);
  initializedRef.current = initializedSessions;
  const isStarting = useCallback((sid: string) => !initializedRef.current.has(sid), []);
  usePromptDetector({ isStarting });
  // Recovers chat→PTY submits that get lost on Windows ConPTY when Claude is
  // busy — see useSubmitConfirmation for the full mechanism. Pass active
  // session + its view mode so the hook can suppress the `\r` retry while the
  // user is actively in terminal view (xterm routes keystrokes straight to
  // PTY, so an injected `\r` would commit the partial line they're typing).
  useSubmitConfirmation({
    activeSessionId: sessionId,
    activeViewMode: sessionId ? viewModes.get(sessionId) ?? 'chat' : 'chat',
    // Native sessions never enter the PTY-only `\r` retry path.
    providerForSession: (sid) => sessions.find((s) => s.id === sid)?.provider,
  });
  // Drives --vvp-offset from window.visualViewport so the input bar stays glued
  // to the top of the soft keyboard on Android / mobile browsers.
  useVisualViewport();
  useRemoteAttentionSync();

  // Removed: data-theme-layout effect. The chrome-glass refactor replaced
  // the data-theme-layout gating with data-chrome-style / data-input-style,
  // which are already published by theme-engine.ts. No CSS consumes
  // data-theme-layout anymore, so the effect was dead code.

  const dispatch = useChatDispatch();
  const chatStore = useChatStore();
  // One first-page load per session (asking twice would prepend the newest page
  // twice) — but a load that FAILED is forgotten and re-asked by the session's
  // next live event, and a resume's locator reaches a load already running. The
  // old one-shot guard left a live conversation blank ("Start a conversation")
  // whenever its only load lost the resume race or hit a Windows file lock.
  // See first-page-loader.ts.
  const goneRef = useRef<(sid: string) => void>(() => {});
  const firstPagesRef = useRef<FirstPageLoader | null>(null);
  if (!firstPagesRef.current) firstPagesRef.current = createFirstPageLoader({
    // WHY open, not a page request (one-core R5-2): a window, a torn-off window and a phone all fill a conversation the same way — the
    // computer's answer carries the newest page AND what only memory holds (state/session-fill.ts). The page request is only the
    // retry while the transcript is not found yet.
    open: async (req) => (window.claude.session as any).open(req),
    requestPage: async (req) => (window as any).claude?.detach?.requestTranscriptPage?.(req),
    dispatch,
    gone: (sid) => goneRef.current(sid),
    flush: flushTranscriptActions,
    play: (pushes) => (window.claude.session as any).play?.(pushes),
  });
  const firstPages = firstPagesRef.current;
  // Artifact tracker — global reducer for session/project artifact state.
  // WHY a store created once (perf, 2026-09-23): a `{ state, dispatch }` context
  // value changed on every artifact dispatch and redrew every reader (each open
  // chat, each tool card) for a file ANY session wrote. Readers now select their
  // own slice. This component still reads the whole state, as with useReducer.
  const [artifactStore] = useState(() => createArtifactStore());
  const artifactState = useSyncExternalStore(artifactStore.subscribe, artifactStore.getState);
  const dispatchArtifact = artifactStore.dispatch;
  // WHY: the Marketplace and Library now sit under the same band as Projects and Pages
  // (ScreenBand, decisions "Full-screen titles"), whose Pages / Projects buttons open those
  // screens. Both are drawn at the same layer as the Marketplace and earlier in the page,
  // so they would open UNDER it — leave the Marketplace or Library when either opens.
  useEffect(() => {
    if (!artifactState.projectViewOpen && !artifactState.pageViewOpen) return;
    setActiveView((v) => (v === 'marketplace' || v === 'library' ? 'chat' : v));
  }, [artifactState.projectViewOpen, artifactState.pageViewOpen]);
  // Pages' "Create a page" / Edit: the new-session dialog waiting for a folder
  // and model (Destin, 2026-09-17). Null while closed.
  const [pageCreate, setPageCreate, offerPageSession] = usePageCreate();
  // Document comments' Ask Your Assistant on the Projects screen (review deck
  // Q-1): the same new-session dialog, started in that file's project with the
  // request waiting in the composer (FilesTab raises the event).
  useEffect(() => {
    const onAsk = (e: Event) => {
      const d = (e as CustomEvent<{ cwd?: string; initialInput?: string }>).detail;
      if (!d?.initialInput) return;
      setPageCreate({
        title: 'Ask your assistant',
        subtitle: 'Pick where the conversation starts and which model works through your comments.',
        initialInput: d.initialInput,
        cwd: d.cwd,
      });
    };
    window.addEventListener('youcoded:ask-in-new-session', onAsk);
    return () => window.removeEventListener('youcoded:ask-in-new-session', onAsk);
  }, []);
  // Ref mirror of artifact state so the (once-registered) tool-use handler can
  // dedup Read-tracking against the session's already-known artifacts without
  // re-subscribing on every reducer tick.
  const artifactStateRef = useRef(artifactState);
  useEffect(() => { artifactStateRef.current = artifactState; }, [artifactState]);
  // Latest-value ref so transcript-shrink and turn-complete handlers see
  // up-to-date compactionPending state without re-subscribing on every reducer tick.
  // Tranche 1: fed by a store subscription instead of a [chatStateMap] effect,
  // so AppInner no longer re-renders per dispatch just to keep this ref current.
  // The ~12 chatStateMapRef.current reads all over this file are unchanged.
  const chatStateMapRef = useRef(chatStore.getState());
  useEffect(() => {
    chatStateMapRef.current = chatStore.getState();
    return chatStore.subscribeAll(() => { chatStateMapRef.current = chatStore.getState(); });
  }, [chatStore]);

  // A card deep in the chat asks for its session's terminal view (utils/open-terminal-view.ts — why an event).
  useEffect(() => {
    const open = (e: Event) => {
      const sid = (e as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (typeof sid === 'string' && sid) showTerminalView(sid);
    };
    window.addEventListener(OPEN_TERMINAL_VIEW_EVENT, open);
    return () => window.removeEventListener(OPEN_TERMINAL_VIEW_EVENT, open);
  }, [showTerminalView]);

  // Refused sends and their toast (pending cards, then the live screen).
  const { showBlockedSend, notifyIfPtyBlocked } = useBlockedSend({ chatState: chatStateMapRef,
    openTerminal: showTerminalView });
    // WHY no floating notice for a chat not on screen (Destin, wording pass): held back waits in the strip of ITS chat.

  // Guarded PTY send for command-shaped writes triggered by UI actions
  // (command drawer, skill runs, /sync, /config, /model, Settings sends).
  // While a permission/AskUserQuestion/plan request is pending, CC's native
  // Ink select menu is live in the PTY — the sent text would be eaten as menu
  // input and its trailing \r would press Enter on the highlighted option,
  // silently answering the prompt (stray-Enter fix, youcoded#110). Same rule
  // InputBar.sendMessage applies to typed messages. Deliberate menu-driving
  // writes (ToolCard plan keys, prompt option clicks, terminal
  // view) must NOT use this helper. Returns false when the send was refused.
  const guardedPtySend = useCallback((sid: string, text: string, notice?: 'model-switch'): boolean => {
    // Honest guard (M1): refuse before sending, so callers' `if (!guardedPtySend)`
    // bails actually fire for native/destroyed sessions and skip optimistic writes.
    if (!canPtySend(sessionsRef.current.find((x) => x.id === sid), chatStateMapRef.current.get(sid))) return false;
    if (notifyIfPtyBlocked(sid)) return false;
    sendClaudeCommand(sid, text, notice);
    return true;
  }, [notifyIfPtyBlocked]);

  // Route a handled slash-command result to the transport this session actually
  // has (M3 item 2). A command can carry BOTH a PTY string (Claude Code's path)
  // and a `nativeAction` (the harness's); the dispatcher stays provider-agnostic
  // and the choice is made here, where the provider is known.
  //
  // Reads the provider from sessionsRef rather than the `isNativeSession` value
  // declared later in this component — a ref lookup can't be caught out by
  // declaration order, and this helper is called from several places.
  // Returns true when the result was consumed here, so callers know whether to
  // fall through to their own send path.
  // "/x isn't available here": the chat's strip for a built-in assistant chat; a plain terminal session has no message box (so no strip),
  // so there it stays a floating notice — and says its own sentence, since the native-runtime one would be a lie there.
  const commandNotHere = useCallback((sid: string, command: string) => {
    if (sessionsRef.current.find((x) => x.id === sid)?.provider === 'shell') setToast(`${command} isn't available in a terminal session — it's a Claude Code command.`);
    else raiseCommandNotHere(sid, command);
  }, []);
  const runSlashResult = useCallback((sid: string, result: DispatcherResult): boolean => {
    const provider = sessionsRef.current.find((x) => x.id === sid)?.provider;
    const route = routeSlashResult(provider, result);
    switch (route.via) {
      case 'native':
        void runNativeSlashAction(route.action, {
          sessionId: sid,
          dispatch,
          compactionOperationId: chatStateMapRef.current.get(sid)?.compactionPending?.id, // WHY: capture before awaiting IPC.
          getSession: (id: string) => chatStateMapRef.current.get(id),
        });
        return true;
      case 'pty':
        guardedPtySend(sid, route.text);
        return true;
      case 'none-native-no-pty':
        // Was a silent drop: guardedPtySend refuses for native sessions and its
        // own toast only fires for the pending-interaction case, so a native user
        // choosing this command got no feedback at all (handoff §2.3).
        // WHY raiseCommandNotHere: the words go to THIS chat's strip (a shell session has no message box, so there they float).
        // A shell session is a plain terminal — the command would have been typed into the user's shell, which is not what
        // they asked for, so it gets its own sentence rather than the native-runtime one, which would be a lie.
        commandNotHere(sid, route.command);
        return true;
      case 'none':
        return true;
      case 'passthrough':
        return false;
    }
  }, [guardedPtySend, dispatch, commandNotHere]);

  // Task 11 (cancel/edit queued messages), rewired for Task 12's docked strip
  // (was UserMessage's Cancel/Edit affordances — now QueuedMessagesStrip's):
  // Cancel — invoke removeQueued, then dispatch the reducer's removal either
  // way. true: the id was found and removed on the host — the row is
  // genuinely gone. false: the drain already won the race (same outcome as
  // an interrupt landing a tick too late elsewhere in this file) — toast the
  // honest reason, but ALSO dispatch QUEUED_MESSAGE_REMOVED (Task 12 addition:
  // the strip row must not linger beside its just-confirmed timeline entry;
  // TRANSCRIPT_USER_MESSAGE's own drain-side removal would eventually clear
  // it too, but that races the transcript watcher — dispatching here removes
  // it immediately, and QUEUED_MESSAGE_REMOVED is a safe no-op if the
  // transcript event's removal already won).
  const [queueActions] = useState(() => createConversationQueueActions({
    provider: sid => sessionsRef.current.find(s=>s.id===sid)?.provider,
    composer: () => inputBarRef.current, session: sid => chatStateMapRef.current.get(sid), dispatch, toast: setToast,
  }));
  const handleCancelQueued = queueActions.cancel;

  // Edit = cancel + refill (design ruling — no in-place editing). The draft
  // check MUST happen BEFORE removeQueued runs — brief invariant: never
  // destroy the queued message if the refill can't land. inputBarRef is the
  // single ChatInputBar instance (mounted once, bound to the active session);
  // see InputBarHandle's hasDraft/fillDraft for why this ref was extended
  // instead of introducing new App state. Same too-late handling as Cancel
  // above (dispatch QUEUED_MESSAGE_REMOVED either way) — but the draft is
  // NOT refilled on the too-late path, since the message already reached the
  // host and refilling would duplicate it if the user re-sent.
  const handleEditQueued = queueActions.edit;

  // "Send now": the row stays until the drain sends it (TRANSCRIPT_USER_MESSAGE
  // removes it); false = already on its way, handled like Cancel's too-late.
  const handleSendQueuedNow = queueActions.sendNow;

  // Ends a compaction spinner this screen raised itself (hooks/useCompactionWatchdog.ts); the computer ends the ones it raised.
  useCompactionWatchdog(chatStore, dispatch);

  // Attention-reporter ref declared up here so hooks-order stays deterministic;
  // the useEffect that writes to it lives AFTER sessionStatuses is computed
  // (search for "Attention reporter effect" below).
  const lastAttentionReportedRef = useRef<Map<string, { attentionState: AttentionState; awaitingApproval: boolean; status: SessionStatusColor }>>(new Map());

  const gameState = useGameState();
  const gameDispatch = useGameDispatch();
  // The game pane and the artifact drawer share the framed-shell's single right
  // slot, so they're mutually exclusive: opening one closes the other. Two
  // transition-gated effects (each keyed on only the OTHER pane's open flag)
  // enforce this without ping-ponging — closing one pane never re-opens the
  // other. Covers every open path, including the game panel auto-opening on an
  // incoming challenge (CHALLENGE_RECEIVED sets panelOpen) and the artifact
  // drawer opening from a file-pill / tool-card click.
  // Drawer open/closed is per-session; exclusivity acts on the ACTIVE session.
  const activeDrawerOpen = sessionId ? (artifactState.drawerOpenBySession[sessionId] ?? false) : false;
  useEffect(() => {
    if (gameState.panelOpen && activeDrawerOpen && sessionId) {
      dispatchArtifact({ type: 'DRAWER_CLOSED', sessionId });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameState.panelOpen]);
  useEffect(() => {
    if (activeDrawerOpen && gameState.panelOpen) {
      gameDispatch({ type: 'TOGGLE_PANEL' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDrawerOpen]);
  // The Browser panel (2026-10-13): the right slot's third occupant, same exclusivity.
  const browserPaneOpen = useBrowserRightPane(sessionId, activeDrawerOpen, gameState.panelOpen,
    () => sessionId && dispatchArtifact({ type: 'DRAWER_CLOSED', sessionId }), () => gameDispatch({ type: 'TOGGLE_PANEL' }));
  // WHY (2026-12-21): the hitch recorder filed every freeze under "chat" because it only knew the view mode, so a freeze
  // from the Files pane (pictures) was invisible in the owner's log. Which right-side pane is open is mirrored onto
  // <html data-pane> (a fixed word, never a name or path) for the recorder's hitch-time context; it reads it only on a hitch.
  const openPane = activeDrawerOpen ? 'files' : browserPaneOpen ? 'browser' : gameState.panelOpen ? 'game' : '';
  useEffect(() => {
    if (openPane) document.documentElement.dataset.pane = openPane;
    else delete document.documentElement.dataset.pane;
  }, [openPane]);
  // Gate on isLeader so only the first-launched window opens the lobby
  // socket — avoids duplicate presence for the same GitHub identity when
  // multiple peer windows are open. When detach isn't available (remote
  // shim / Android), myWindowId stays null so isLeader is false — fall
  // back to true-by-default so the lobby still connects.
  const lobbyLeader = getCapabilities().nativeWindows ? isLeader : true; // WHY nativeWindows (2026-11-01 phone: Games stuck "Connecting…"): the shim's no-op openDetached made the phone a non-leader that disconnected
  // Presence socket lives in the platform layer now (spec §3); usePresence
  // expresses desired state and maps relayed events onto the same reducer
  // actions the retired PartyKit lobby hook used. Same public API shape.
  const lobby = usePresence(lobbyLeader);
  const game = usePartyGame(lobby.updateStatus, lobby.challengePlayer);
  // Chess brings its own PartyKit client and its own room (spec §3.1) — a chess
  // move is not a column number, so it cannot ride Connect 4's hook. Both hooks
  // stay mounted for the life of the app; only the one whose game is actually
  // open ever opens a socket, so this costs nothing when you are not playing.
  const chess = useChessGame(lobby.updateStatus, lobby.challengePlayer);

  // createGame is gone from GameConnection (2026-07-09): the manual room-code
  // UI was removed — challenges are the only game entry. joinGame stays (an
  // accepted challenge joins by the received code).
  const gameConnection = useMemo(() => ({
    joinGame: game.joinGame,
    makeMove: game.makeMove,
    sendChat: game.sendChat,
    requestRematch: game.requestRematch,
    leaveGame: game.leaveGame,
    challengePlayer: game.challengePlayer,
    respondToChallenge: lobby.respondToChallenge,
    reconnectLobby: lobby.reconnect,
  }), [game.joinGame, game.makeMove, game.sendChat, game.requestRematch, game.leaveGame, game.challengePlayer, lobby.respondToChallenge, lobby.reconnect]);

  // Same interface, different game. The arcade shell picks between them by the
  // id of the game that is open — every other consumer sees one shape.
  const chessConnection = useMemo(() => ({
    joinGame: chess.joinGame,
    makeMove: chess.makeMove,
    sendChat: chess.sendChat,
    requestRematch: chess.requestRematch,
    leaveGame: chess.leaveGame,
    challengePlayer: chess.challengePlayer,
    respondToChallenge: lobby.respondToChallenge,
    reconnectLobby: lobby.reconnect,
  }), [chess.joinGame, chess.makeMove, chess.sendChat, chess.requestRematch, chess.leaveGame, chess.challengePlayer, lobby.respondToChallenge, lobby.reconnect]);

  // Tranche 1: sessionStatuses now derives from the cached selector — AppInner
  // re-renders only when a triple changes, not on every dispatch (see
  // useSessionAttention). sessionStatuses keeps its old shape for HeaderBar.
  const sessionAttention = useSessionAttention(sessions, viewedSessions, sessionId);
  // ONE subscription for every chat's failure dot (waiting-notice T2): the set is replaced only when a failure is raised or seen.
  const unseenFailureIds = useSyncExternalStore(subscribeUnseenFailures, getUnseenFailureIds, getUnseenFailureIds);
  const attentionSummary = useAttentionSummary();
  // WHY (one-core R5-3): a phone watches only the conversation on its screen and a few it looked at lately, so every other
  // conversation's dot (and the attention sound, which reads the dots) comes from the computer's per-session summary, not from events
  // this screen no longer receives. Null on the computer's own windows, which keep deriving theirs from the events they get.
  const sessionSummaries = useSessionSummaries(isRemoteMode(), setViewedSessions);
  // A phone learns a session has STARTED from the computer's summary too (one-core sync-fix2): the first-hook event and the "initialized" broadcast reach only a phone that was
  // connected and watching at that moment, and the list/created announcements carry the flag only as of when they were sent.
  useEffect(() => {
    if (!sessionSummaries) return;
    const started = startedFromSummaries(sessionSummaries, initializedRef.current);
    if (started.length) setInitializedSessions((prev) => { const n = new Set(prev); for (const id of started) n.add(id); return n; });
  }, [sessionSummaries]);
  const sessionStatuses = useMemo(() => {
    const m = new Map<string, SessionStatusColor>();
    for (const [id, info] of sessionAttention) m.set(id, info.status);
    // WHY (2026-09-07, Destin: "status lights properly displayed across
    // windows"): a peer-window session has no transcript events in this
    // renderer at all, so nothing here can derive its colour locally — the
    // switcher's "sessions in other windows" rows read gray/Inactive whatever
    // the truth. Two cross-window feeds can answer, and they are NOT
    // equivalent:
    //   1. attentionSummary — main's merge of every window's own derived dot
    //      colour, pushed ~100ms after any change. Carries the colour itself,
    //      green and blue included. Authoritative; the buddy pill already uses it.
    //   2. statusData.attentionMap — "needs attention" STATES on the 10s status
    //      push. Can only ever say red or amber, and is up to 10s stale, but it
    //      survives places the summary doesn't run (remote browsers, and the
    //      instant before this window's first summary arrives).
    // So: summary first, attentionMap as the fallback. A session THIS window
    // owns always keeps its local derivation — blue depends on what *you* have
    // looked at, which only this window knows. Precedence lives in the pure
    // mergePeerSessionStatuses so it can be pinned by tests.
    const merged = mergePeerSessionStatuses({
      base: m,
      localSessionIds: new Set<string>(sessions.map((s: any) => s.id)),
      windowDirectory,
      summaryPerSession: attentionSummary.perSession,
      attentionMap: statusData.attentionMap,
    });
    const withSummaries = mergeSummaryStatuses({ base: merged, sessionIds: sessions.map((s: any) => s.id), summaries: sessionSummaries, viewedSessions, activeSessionId: sessionId });
    // WHY its own step AFTER both merges (review 2, B1): mergeSummaryStatuses hands back its input untouched when `summaries`
    // is null (always so on the computer's own window), so a dot added before it would be skipped there. A failure the person
    // has not seen is red whatever the chat's own colour is.
    return withFailureDots(withSummaries, unseenFailureIds);
  }, [sessionAttention, attentionSummary, sessions, windowDirectory, statusData.attentionMap, sessionSummaries, viewedSessions, sessionId, unseenFailureIds]);

  // Play the 'attention' sound when any session transitions to red (awaiting approval). WHY once per burst on a phone: a reconnect
  // can report many already-waiting sessions at once; see useAttentionSound. The computer's windows are unchanged.
  useAttentionSound(sessions, sessionStatuses, !!sessionSummaries);
  // Remote attention diffing: tracks the last-seen attentionMap from status:data
  // so we only dispatch ATTENTION_STATE_CHANGED when a session's state actually flips.
  // On desktop, useAttentionClassifier already handles this locally (no-op here because
  // the reducer is idempotent for same-value transitions and the diff prevents redundant
  // dispatches). On remote browsers the classifier doesn't run, so this is the only path.
  const prevAttentionRef = useRef<Record<string, string>>({});
  // Perf: last status:data payload (serialized). Main pushes every 10s even
  // when nothing changed; without this guard the unconditional setStatusData
  // re-rendered the whole app tree at idle, forever.
  const lastStatusJsonRef = useRef<string | null>(null);
  // Did the last status push carry ChatGPT plan usage? Main starts (and stops)
  // that usage poll the moment the browser sign-in completes or the user signs
  // out, so this yes/no answer flipping is a reliable, app-wide "the ChatGPT
  // account just changed" signal. WHY we need one at all: the only other place
  // that notices a sign-in is the card inside the Settings popup, and the
  // sign-in happens in a BROWSER TAB — close Settings on the way back from the
  // browser and the card is gone before the sign-in lands, so a conversation on
  // a plan model would show no usage chips and no plan on /usage until the app
  // was restarted. For anyone who never signs in with ChatGPT this value is
  // `false` on every push forever and nothing below ever runs.
  const hadChatGptUsageRef = useRef(false);
  // Play the 'ready' sound when any session's isThinking transitions true → false.
  // Replaces the prior blue-color-transition trigger, which never fired for the
  // currently-viewed session (blue requires "unseen, not active"). Thinking-false
  // is the actual "response finished" signal and fires regardless of visibility.
  const prevThinkingRef = useRef<Map<string, boolean>>(new Map());
  // Tranche 1: this MUST stay a React effect keyed on [sessionAttention], NOT a
  // per-dispatch store subscription (mirrors the attention-sound effect above,
  // deliberately left keyed on [sessionStatuses]). A per-dispatch subscription
  // observed every INTRA-BATCH isThinking toggle: transcript replay/hydrate
  // dispatches N turn events inside one rAF flush, and a session with K
  // completed turns toggles isThinking true→false K times within the batch →
  // K spurious 'ready' chimes where the old coalesced [chatStateMap] effect
  // stayed silent (adversarial review finding #1, 2026-07-17). Keying on the
  // selector coalesces to one post-commit run on the final state, and reading
  // raw isThinking from the store there is safe (effect body, not render). This
  // catches every real transition because isThinking→false only happens via
  // endTurn / process-exit / native-error, each of which also flips the status
  // triple → sessionAttention identity changes → this effect runs.
  useEffect(() => {
    // WHY skipped on a phone with summaries (one-core R5-3): it watches only a few conversations, so this loop would miss the others'
    // turns ending, and would chime twice for a watched one (this loop AND the summary effect below). One source per screen.
    if (sessionSummaries) return;
    const prev = prevThinkingRef.current;
    const next = new Map<string, boolean>();
    for (const [id, state] of chatStore.getState()) {
      const was = prev.get(id);
      const isThinking = !!state.isThinking;
      next.set(id, isThinking);
      // Only fire when we actually observed a true → false transition. Skip if
      // the session just appeared (was === undefined) to avoid a spurious chime
      // on reducer init or remote hydrate when isThinking arrives already false.
      if (was === true && !isThinking) playSound('ready');
    }
    prevThinkingRef.current = next;
  }, [sessionAttention, sessionSummaries]);

  // Attention reporter effect: pushes per-session attention state + the
  // derived dot color to main whenever sessionAttention changes. Main
  // aggregates across all windows and broadcasts
  // session:attention-summary so buddy surfaces can render the same dots.
  //
  // A ref-based diff ensures we only report when state actually changes —
  // the selector already collapses no-op dispatches, and we compare the
  // derived triple before sending as a second guard. Session removal sends
  // { clear: true } so main drops stale entries.
  //
  // Tranche 1: the triple (attentionState, awaitingApproval, status) now
  // comes from the useSessionAttention selector rather than being re-derived
  // here from chatStateMap + sessionStatuses.
  //
  // Stays a REACT EFFECT (not a store subscription) and is declared here (not
  // where the ref is) because it must observe the post-render selector output
  // — running it before sessionAttention is computed would read `undefined`.
  //
  // WHY (2026-09-07) this reports only sessions THIS window owns: sessionAttention
  // also holds placeholder entries for peer-window sessions (App dispatches
  // ATTENTION_STATE_CHANGED for every id in the 10s attentionMap, whoever owns
  // it), and those placeholders can only ever derive gray/red/amber — they have
  // no transcript, so they never know "green". Main's aggregate is keyed by
  // session id across all windows, last report wins, so reporting them let a
  // non-owner's stale gray overwrite the owner's green in the very feed the
  // switcher now reads. One session, one reporter: its owner.
  useEffect(() => {
    const prev = lastAttentionReportedRef.current;
    const currentIds = new Set<string>();
    for (const s of sessions) {
      const sid = s.id;
      const info = sessionAttention.get(sid);
      if (!info) continue;
      currentIds.add(sid);
      // Thread the same dot color the main switcher renders for this
      // session so the buddy pill's dot is visually identical.
      const next = { attentionState: info.attentionState, awaitingApproval: info.awaitingApproval, status: info.status };
      const last = prev.get(sid);
      if (!last
        || last.attentionState !== next.attentionState
        || last.awaitingApproval !== next.awaitingApproval
        || last.status !== next.status
      ) {
        window.claude.attention.report({ sessionId: sid, ...next });
        prev.set(sid, next);
      }
    }
    for (const sid of prev.keys()) {
      if (!currentIds.has(sid)) {
        window.claude.attention.report({ sessionId: sid, clear: true });
        prev.delete(sid);
      }
    }
  }, [sessionAttention, sessions]);

  // The buddy chat is showing one of this window's sessions: count it as seen, exactly as switching to it here does.
  // WHY: this window draws the dot every screen shows (main merges each owner's colours), and only its own
  // viewedSessions could clear blue — so opening a finished reply in the buddy left it blue everywhere
  // (Destin, 2026-10-30: "clicking into a session never clears blue status dots in the buddy").
  useEffect(() => {
    const off = window.claude?.buddy?.onSeenInBuddy?.((sid: string) => {
      markFailureSeen(sid); // looking at it in the buddy clears its red dot too
      setViewedSessions((prev) => {
        if (prev.has(sid)) return prev;
        const next = new Set(prev);
        next.add(sid);
        return next;
      });
    });
    return off;
  }, []);

  // Buddy "open main app" → its viewed session; sessionsRef keeps this subscription stable.
  useEffect(() => {
    const off = window.claude?.buddy?.onFocusSession?.((sid: string) => {
      if (sessionsRef.current.some((s: any) => s.id === sid)) {
        // WHY: reused-writer create replies send this same focus request as the buddy.
        if (recoveryBatchRef.current || pendingRef.current?.active) { selectCreatedSession(sid); return; }
        noteSwitchIntent('other'); // switch marks: the buddy window asked for this one
        setSessionId(sid);
        // Notify Android/remote bridge so the native terminal view switches too
        (window as any).claude?.session?.switch?.(sid);
      }
    });
    return off;
  }, []);

  // A tapped "needs you" alert (Android) opens its conversation, switching exactly as the buddy's focus request above does.
  useOpenSessionFromHost(sessions, useCallback((sid: string) => { if (recoveryBatchRef.current || pendingRef.current?.active) { selectCreatedSession(sid); return; } noteSwitchIntent('other'); setSessionId(sid); (window as any).claude?.session?.switch?.(sid); }, []));

  // Push stack-state changes to the host. On Android, MainActivity uses this
  // to flip OnBackPressedCallback.isEnabled so hardware back is intercepted
  // when an overlay is open and falls through to Android default (background)
  // when nothing is dismissable. On desktop this call is a no-op (preload.ts's
  // window.claude.system.notifyStackState is a stub).
  const escStackEmpty = useEscStackEmpty();
  useEffect(() => {
    window.claude.system?.notifyStackState?.(escStackEmpty);
  }, [escStackEmpty]);

  // Hardware back button (Android) → dismiss top of stack. dismissTop is a
  // hook so we capture it in a ref the WS listener (which lives outside
  // React's render cycle) can read. Re-subscribing the listener on every
  // dismissTop change would churn the WebSocket subscription needlessly.
  const dismissTop = useDismissTop();
  const dismissTopRef = useRef(dismissTop);
  useEffect(() => { dismissTopRef.current = dismissTop; }, [dismissTop]);

  useEffect(() => {
    const handler = () => dismissTopRef.current();
    const unsubscribe = window.claude.system?.onBack?.(handler);
    return unsubscribe;
  }, []);
  // A phone's web browser on remote access: its own Back (the edge swipe) closes the top screen, menu or popup, as the
  // phone app's Back does, instead of leaving YouCoded (hooks/use-browser-back.ts).
  useBrowserBackDismiss(usePhoneLayout() && getPlatform() === 'browser', useEscStackDepth(), dismissTop);

  // The host pushes a native session's permission mode whenever it is seeded
  // or changed — from this window, another window or a phone. ALWAYS applied
  // (no has() guard): it is the authoritative value, and it is what corrects a
  // chip that read the 'ask' fallback before the session had its real mode.
  useEffect(() => {
    const off = window.claude.native?.onPermissionMode?.((e) => {
      if (!e?.sessionId || !VALID_NATIVE_MODES.includes(e.mode as NativePermissionMode)) return;
      setNativePermissionModes((prev) => prev.get(e.sessionId) === e.mode
        ? prev
        : new Map(prev).set(e.sessionId, e.mode as NativePermissionMode));
    });
    return off;
  }, []);

  // Native local-model residency → per-session ModelLoadingBar (2026-07-14).
  // Main joins per-model engine state with session→model and pushes each native
  // session its bound model's state (loaded/loading/sleeping/unloaded).
  useEffect(() => {
    const off = window.claude.native?.onModelState?.((s: any) => {
      if (!s?.sessionId || !s?.modelId || !s?.state) return;
      dispatch({
        type: 'NATIVE_MODEL_STATE_CHANGED',
        sessionId: s.sessionId,
        state: s.state,
        modelId: s.modelId,
        sizeBytes: typeof s.sizeBytes === 'number' ? s.sizeBytes : null,
        loadedBytes: typeof s.loadedBytes === 'number' ? s.loadedBytes : null,
        loadExpectedMs: typeof s.loadExpectedMs === 'number' ? s.loadExpectedMs : null,
      });
    });
    return () => { off?.(); };
  }, []);

  // What this session was given — pushed once as the session opens, and again on
  // resume. Drives the line above the conversation and the panel behind it
  // (contract R23: EVERY chat carries the line, including one where everything
  // fit). A remote client that connects later gets the same record inside
  // chat:hydrate, so there is no replay buffer to keep in step.
  useEffect(() => {
    const off = window.claude.native?.onSessionContext?.((e: any) => {
      if (!e?.sessionId) return;
      dispatch({ type: 'SESSION_CONTEXT', sessionId: e.sessionId, context: e.context ?? null });
    });
    return () => { off?.(); };
  }, []);

  useEffect(() => {
    const createdHandler = window.claude.on.sessionCreated((info) => {
      const conversation = info.resumeSessionId ?? info.id;
      const asked = reopeningRef.current.get(conversation);
      const onItsPastChat = openSessionIdRef.current === pastTabId(conversation);
      // WHY the batch check: while Welcome back reopens several chats, an announcement never changes a screen that shows one (selectCreatedSession);
      // a chat the person asked for meanwhile takes it on its answer.
      const batchHoldsScreen = recoveryBatchRef.current && openSessionIdRef.current !== null;
      const shown = !asked || (mayTakeScreen() && !batchHoldsScreen && !leftSince(asked, conversation, info.id) && !(onItsPastChat && hasFirstMessage(conversation)));
      if (asked) unansweredRef.current.set(info.id, { conversation, shown });
      // The words left in its past chat come along with the screen; a refusal takes them back (destroyedHandler).
      if (asked && shown) { moveWords(pastTabId(conversation), info.id); screenMoved(info.id); }
      const mine = !asked && wasStartedHere(info.id); // WHY not for a reopening: it would use up the mark of a new chat still starting
      const waiting = pendingRef.current?.active;
      // Exact conversation match only: another conversation opened meanwhile must appear at once.
      if (waiting?.phase === 'waiting' && (info.resumeSessionId ?? info.id) === waiting.conversationId)
        deferredCreatedRef.current.set(info.id, info);
      else {
        // A chat nobody started here takes the screen by itself. A replayed announcement, or one that may not take the screen, changes nothing.
        if (!asked && !mine && mayTakeScreen() && !batchHoldsScreen && !sessionsRef.current.some((s) => s.id === info.id)) screenMoved(info.id);
        // WHY here, not inside the updater below: updaters run at the next
        // render and must be pure, so a dispatch in there landed AFTER a
        // resume's first page (which then had no chat state to land in) and
        // tripped React's "Cannot update a component while rendering" error.
        // SESSION_INIT is has()-guarded, so a replayed announcement for a
        // session that already exists changes nothing.
        dispatch({ type: 'SESSION_INIT', sessionId: info.id });
        const recovering = recoveryBatchRef.current; // snapshot before the batch's finally can run
        setSessions((prev) => {
        // Deduplicate — replay buffers resend session:created for existing sessions
        if (prev.some((s) => s.id === info.id)) return withAnnouncedName(prev, info);
        // Only auto-focus genuinely new sessions (not replayed ones) — and on a remote
        // client not before its place is decided: the restore sends every session as
        // session:created ahead of the hydrate.
        if (shown) selectCreatedSession(info.id, recovering);
        return [...prev, info];
      });
      }
      // Native harness sessions (roadmap Phase 1+) are chat-first — they have
      // no PTY, so 'terminal' would be an empty pane. Claude sessions also
      // default to chat. (Gemini, the old terminal-only provider, is gone.)
      // A shell session is the opposite: it IS a terminal and has no chat at
      // all, so it opens on the terminal (and stays there — see currentViewMode).
      const defaultView = info.provider === 'shell' ? 'terminal' : 'chat';
      setViewModes((prev) => prev.has(info.id) ? prev : new Map(prev).set(info.id, defaultView));
      setPermissionModes((prev) => prev.has(info.id) ? prev : new Map(prev).set(info.id, matchPermissionMode(info.permissionMode)));
      setSessionModels((prev) => {
        if (prev.has(info.id)) return prev;
        return new Map(prev).set(info.id, matchModelAlias(info.model));
      });
      // A shell session is made by Settings' "Run in terminal" button, which sits
      // on top of the app — without closing Settings the user would never see the
      // terminal that just opened with their command typed into it.
      if (info.provider === 'shell') setSettingsOpen(false);
      // Native harness sessions (roadmap Phase 1+) have no hook relay, so they'd
      // never trigger the "first hook = initialized" gate. Mark them ready
      // immediately. A shell session has no hook relay either (it is spawned with
      // no pipe), so this already covers it.
      // A Claude Code session announced as already STARTED (no `awaitingStart`) is initialized too (one-core sync-fix2): a reconnecting phone is sent every live session
      // as `session:created`, and one it had never seen — started while it was away — used to sit on "Initializing session…" with a "check terminal view" button,
      // because the only other way in (the first hook event) had already happened. A brand-new session still carries `awaitingStart` until its first hook.
      if (announcedAsStarted(info)) {
        setInitializedSessions((prev) => (prev.has(info.id) ? prev : new Set(prev).add(info.id)));
      }
      if (info.provider && info.provider !== 'claude') {
        setInitializedSessions((prev) => {
          if (prev.has(info.id)) return prev;
          const next = new Set(prev);
          next.add(info.id);
          return next;
        });
      }
      // Seed the native permission chip from the harness's ACTUAL starting mode
      // (a fresh Coder preset starts on 'auto-edit', not the default 'ask') —
      // fetch async and validate against the known modes, mirroring
      // cycleNativePermission's guard. Fires for both fresh + resumed native
      // sessions (both flow through session:created). Skip if already seeded.
      // This read can land before the host has the real mode; the
      // native:permission-mode push below corrects it.
      if (info.provider === 'native') seedNativeMode(info.id, setNativePermissionModes);
    });

    const destroyedHandler = window.claude.on.sessionDestroyed((id: string, exitCode: number = 0, focusSessionId?: string | null) => {
      forgetNativeStartup(id);
      const refused = unansweredRef.current.get(id);
      unansweredRef.current.delete(id);
      if (refused?.shown) {
        // It had the screen while it was starting: what was typed there goes back to the past chat, which returns if it is still open.
        const past = pastTabRef.current;
        if (past?.chat.sessionId === refused.conversation && openSessionIdRef.current === id) setSessionId(past.tabId);
        moveWords(id, pastTabId(refused.conversation));
      }
      // WHY: after a reload nobody hears the answer to the reopening, so a chat that was listed may still be refused. Its words go back to the past chat.
      for (const [conversation, at] of recoveredRef.current ?? []) if (at === id) { recoveredRef.current!.set(conversation, null); moveWords(id, pastTabId(conversation)); }
      // Plan 2b Moved Gate: this session was TAKEN OVER, not closed. Keep its pill
      // (so clicking it hits the gate), skip the "session died" banner
      // (SESSION_PROCESS_EXITED), and DON'T wipe chat state (SESSION_REMOVE) — the
      // gate replaces the view; state is freed on Exit/Resume. Read the REF, not
      // `movedSessions`: this handler's mount-effect closure captured the state at
      // mount (empty), so a state read here would never see the moved entry.
      if (movedSessionsRef.current.has(id)) {
        // Drop from the aux maps (inert once the gate owns the view). Dropping
        // initializedSessions also keeps the input bar disabled as defence-in-depth.
        setViewModes((prev) => { const n = new Map(prev); n.delete(id); return n; });
        setPermissionModes((prev) => { const n = new Map(prev); n.delete(id); return n; });
        setNativePermissionModes((prev) => { const n = new Map(prev); n.delete(id); return n; });
        setSessionModels((prev) => { const n = new Map(prev); n.delete(id); return n; });
        setInitializedSessions((prev) => { if (!prev.has(id)) return prev; const n = new Set(prev); n.delete(id); return n; });
        return;
      }
      // Fire BEFORE removing the session from state — the reducer needs the
      // current SessionChatState to decide whether this warrants a 'session-died'
      // banner (in-flight tools OR nonzero exit). SESSION_REMOVE below wipes it.
      dispatch({ type: 'SESSION_PROCESS_EXITED', sessionId: id, exitCode });
      forgetAgySide(id); // WHY: a resumed Antigravity chat reuses this id and must not show this one's commands/mode/usage
      setSessions((prev) => {
        const remaining = prev.filter((s) => s.id !== id);
        // Auto-switch to another session when closing the active one
        setSessionId((curr) => {
          if (isRemoteMode()) {
            // Batch 2 (§3): open what the desktop is showing, or the first remaining when
            // that IS the one that went away. A decided place, like the hydrate's.
            if (curr === id) placeDecidedRef.current = true;
            return chooseAfterDestroyed({ destroyedId: id, currentId: curr, remainingIds: remaining.map((s) => s.id), focusSessionId });
          }
          if (curr !== id) return curr;
          return remaining.length > 0 ? remaining[remaining.length - 1].id : null;
        });
        return remaining;
      });
      setViewModes((prev) => {
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      setPermissionModes((prev) => {
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      setNativePermissionModes((prev) => {
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      setSessionModels((prev) => {
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      // WHY (R-4): a closed chat's "viewed" mark and a still-pending model switch used to outlive it.
      setViewedSessions((prev) => withoutSession(prev, id));
      setPendingModel((prev) => pendingModelAfterClose(prev, id, openSessionIdRef.current));
      markChatClosed(id); // WHY: a reused id (resume) must not bring back an old strip notice (review C2), and a late failure for a closed chat is ignored (review F6)
      dispatch({ type: 'SESSION_REMOVE', sessionId: id });
      // WHY: free a closed session's file-pane entries. A resumed native chat reuses
      // its id, but its ChatView remounts and re-lists its files. (Not on ownership-
      // lost: that session lives on in another window and may be dragged back here.)
      dispatchArtifact({ type: 'SESSION_REMOVED', sessionId: id });
      setInitializedSessions((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      confirmPending(`close:${id}`);
    });

    // Specialists 1c: the host's delegation feed — a hire's ledger record
    // changed (status/steps/stale/model/notes). Lands on the launching Task
    // card. MUST mirror useBuddyFeed.ts. Task 10: typed bridge — `on.specialistEvent`
    // RETURNS the unsubscribe function directly (it does not hand back a raw
    // listener for `.off()`, unlike most of this file's other `on.X` calls);
    // there is also no separate 'note' event kind any more — a note is a
    // field on the run record, so the SAME 'run' event carries it and
    // SPECIALIST_RUN_CHANGED's reducer case derives the Activity-trail row.
    const specialistHandler = window.claude.on.specialistEvent((event) => {
      if (event.kind === 'run') {
        dispatch({ type: 'SPECIALIST_RUN_CHANGED', sessionId: event.sessionId, run: event.run });
      }
    });

    // G-1: a background command's run record changed — lands on its Bash card.
    // MUST mirror useBuddyFeed.ts. WHY the flush: same drop class as the hook
    // handler below — this dispatches immediately, its card's own tool-use may not.
    const shellHandler = window.claude.on.shellEvent((event) => {
      flushTranscriptActions();
      dispatch({ type: 'SHELL_RUN_CHANGED', sessionId: event.sessionId, run: event.run });
    });

    // Antigravity side updates (usage, commands, mode, plan, context-restored). WHY flush first: a note dispatches immediately, its transcript lines may not have.
    const agySideOff = window.claude.on.agySideUpdate?.((event) => {
      flushTranscriptActions();
      handleAgySideUpdate(event, dispatch);
    });

    const hookHandler = window.claude.on.hookEvent((event) => {
      applyHookEvent(event, dispatch, (a) => {
        // T2 re-review (4): a desktop window must not say "Answered on the computer" — the
        // note would name the wrong device — but ignoring the resolution left live buttons
        // whenever a phone's answer broadcast was lost. Clear the card quietly instead.
        if (a.type === 'PERMISSION_RESOLVED_ELSEWHERE' && !isRemoteMode()) a.silent = true;
      });
      // First hook event for a session = Claude is initialized
      if (event.sessionId) {
        setInitializedSessions((prev) => {
          if (prev.has(event.sessionId)) return prev;
          const next = new Set(prev);
          next.add(event.sessionId);
          // Broadcast so other devices transition out of Initializing too
          (window as any).claude?.remote?.broadcastAction({ type: '_SESSION_INITIALIZED', sessionId: event.sessionId });
          return next;
        });
      }
    });

    // Batch transcript dispatches into animation frames — multiple fs.watch events
    // within a single frame become one React render instead of N separate renders.
    // The batcher lives in state/transcript-batch.ts (with its hidden-window
    // timer fallback) so the remote snapshot exporter and the chat:hydrate
    // handler can flush it on demand — see that module's WHY.
    // dispatchMany, not dispatch: the frame's actions notify subscribers once (A4).
    const transcriptBatcher = installTranscriptBatcher(chatStore.dispatchMany);

    // WHY one translator + one route: this window, the buddy feed and the history pages
    // all turn a transcript event into reducer actions through `eventToAction`, and this
    // window sends every resulting action through the frame batcher, in arrival order
    // (`routeTranscriptEvent`, state/transcript-batch.ts). Four types used to skip the
    // batcher and could land AHEAD of earlier same-frame actions (a /clear drawn above
    // the message sent just before it); R4-3 removed that. Only what is genuinely this
    // window's stays here: the first-page nudge and the two facts only it can read.
    const transcriptRouteDeps = {
      batcher: transcriptBatcher,
      // Did THIS window just run /compact? (A native automatic compaction needs no flag.)
      compactionPending: (sid: string) => !!chatStateMapRef.current.get(sid)?.compactionPending,
      // Claude Code's statusline reading: the marker's "after" figure when the event has none.
      fallbackContextTokens: (sid: string) => statusData.sessionStatsMap[sid]?.contextUsedTokens ?? null,
    };
    // The listener itself is shared with the buddy (state/screen-feed.ts); `onLiveActivity` is the main window's first-page nudge.
    const transcriptOff = attachTranscriptFeed({
      ...transcriptRouteDeps,
      onLiveActivity: (sid) => firstPages.noteLiveActivity(sid),
    });

    // Backup completion path: file-shrink detection. Primary detection now
    // runs through the 'compact-summary' transcript event above (canonical
    // isCompactSummary field). Shrink is still wired so we recover correctly
    // if Claude Code's future behavior changes to rewrite/truncate the JSONL.
    const shrinkHandler = (window.claude.on as any).transcriptShrink?.((payload: { sessionId: string }) => {
      // Batched like every other transcript action (see routeTranscriptShrink).
      routeTranscriptShrink(payload, transcriptRouteDeps);
    });

    // One-core R5-4a: the shared lines and live facts from the computer's record: the queue of waiting messages, the model label, the
    // model-switch and "Conversation cleared" dividers, the compaction spinner and prompt cards. Every screen draws them from here and none
    // infers them (a host with no record, such as an older computer, keeps inferring: capabilities.sessionRecord; the Android app runs the shared backend and has one).
    const liveOff = attachSessionLiveFeed({
      batcher: transcriptBatcher,
      contextTokens: (sid) => statusData.sessionStatsMap[sid]?.contextUsedTokens ?? null,
      isNative: (sid) => sessionsRef.current.find((x) => x.id === sid)?.provider === 'native',
      setChipModel: (sid, alias) => setSessionModels((prev) => (prev.get(sid) === alias ? prev : new Map(prev).set(sid, alias as ModelAlias))),
      setSessionModel: (sid, model) => setSessions((prev) => prev.map((x) => (x.id === sid && x.model !== model ? { ...x, model } : x))),
    });

    const renamedHandler = window.claude.on.sessionRenamed((sid, name) => {
      setSessions((prev) =>
        prev.map((s) => (s.id === sid ? { ...s, name } : s)),
      );
    });

    // Plan 2b Moved Gate: another device took over this session's lease. Record
    // it so its pill survives the imminent destroy and clicking it renders
    // <MovedGate>. Still dispatch SESSION_MOVED for its endTurn effect (cleanly
    // stops any 'thinking' state on the now-dead session). The push carries the
    // resume params so the gate's "Resume on this device" needs no extra lookup.
    const movedHandler = (window.claude.on as any).sessionMoved?.((payload: { sessionId: string; device?: string; claudeSessionId?: string; projectSlug?: string; projectPath?: string; provider?: string }) => {
      if (!payload?.sessionId) return;
      recordMoved(payload.sessionId, {
        device: payload.device,
        claudeSessionId: payload.claudeSessionId,
        projectSlug: payload.projectSlug,
        projectPath: payload.projectPath,
        provider: payload.provider,
      });
      dispatch({ type: 'SESSION_MOVED', sessionId: payload.sessionId, device: payload.device });
    });

    // Permission-mode detection (per-session) is wired up in a dedicated
    // effect below, scoped to the current sessions list. Previously this used
    // a global pty:output listener; that channel is no longer broadcast
    // (every PTY chunk used to be double-sent to pay for a single listener —
    // see ipc-handlers.ts pty-output comments).

    const statusHandler = window.claude.on.statusData((data) => {
      // Skip byte-identical payloads. Safe to skip the attention diff below
      // too: an identical payload implies an identical attentionMap, which
      // was already folded into prevAttentionRef when first seen.
      const json = JSON.stringify(data);
      if (json === lastStatusJsonRef.current) return;
      lastStatusJsonRef.current = json;
      noteAgyNotice(data.agyNotice);
      noteAgyUsage(data.agyUsage); // WHY here: main sends status only when it changes, so a Settings card opened later reads the held copy
      const chatgptUsage = pruneExpiredUsage(data.chatgptUsage);
      // Signed in or signed out since the last push → the list of providers and
      // models has changed, so anything showing "which plan is this session on"
      // has to look again. See hadChatGptUsageRef above for why the Settings
      // card cannot be relied on to notice this itself.
      const hasChatGptUsage = chatgptUsage != null;
      if (hasChatGptUsage !== hadChatGptUsageRef.current) {
        hadChatGptUsageRef.current = hasChatGptUsage;
        invalidateProviderTypeCache();
      }
      setStatusData((prev) => ({
        ...prev,
        // A window past its reset time is stale, not current — see pruneExpiredUsage.
        usage: pruneExpiredUsage(data.usage),
        chatgptUsage,
        agyUsage: data.agyUsage ?? null,
        announcement: data.announcement,
        updateStatus: data.updateStatus,
        syncWarnings: Array.isArray(data.syncWarnings) ? data.syncWarnings : [],
        lastSyncEpoch: data.lastSyncEpoch ?? prev.lastSyncEpoch,
        syncInProgress: data.syncInProgress ?? prev.syncInProgress,
        // WHY the identity check: this push lands every 10 s; a fresh [] each time would redraw the status bar for nothing.
        copyingBackendIds: sameIds(prev.copyingBackendIds, data.copyingBackendIds),
        backupMeta: data.backupMeta ?? prev.backupMeta,
        contextMap: data.contextMap || prev.contextMap,
        gitBranchMap: data.gitBranchMap || prev.gitBranchMap,
        sessionStatsMap: data.sessionStatsMap || prev.sessionStatsMap,
        attentionMap: data.attentionMap || prev.attentionMap,
      }));

      // Diff attentionMap and dispatch per-session when state flips.
      // On desktop, useAttentionClassifier already does this from the xterm buffer —
      // the reducer's same-value guard and the diff here make this a no-op locally.
      // On remote browsers the classifier never runs, so this is the only attention path.
      const incoming = (data?.attentionMap ?? {}) as Record<string, string>;
      const prev = prevAttentionRef.current;
      for (const [sessionId, state] of Object.entries(incoming)) {
        if (prev[sessionId] !== state) {
          dispatch({
            type: 'ATTENTION_STATE_CHANGED',
            sessionId,
            state: state as any,
          });
        }
      }
      prevAttentionRef.current = incoming;
    });

    // UI action sync — receive actions broadcast from other devices
    const uiActionHandler = (window.claude.on as any).uiAction?.((action: any) => {
      if (!action) return;
      // Remote access batch 2 (§5, contract R4): the chat/terminal switch is each
      // screen's own. A `switch-view` used to be applied here, so the Android
      // app's toggle moved the desktop and every other phone; it is ignored now,
      // like any other action without a reducer type.
      if (!action.type) return;
      if (action.type === '_BUDDY_RESUME' && typeof action.sessionId === 'string') {
        // WHY: resolve on this desktop rather than trusting buddy-supplied
        // project paths; the normal main resume route chooses a native model
        // before handoff and asks consent against the current holder again.
        void window.claude.session.browse().then((rows: any[]) => {
          const row = rows.find((s) => s.sessionId === action.sessionId);
          if (row?.projectSlug && row?.projectPath && !row.missingProject) {
            window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: {
              claudeSessionId: row.sessionId, projectSlug: row.projectSlug,
              projectPath: row.projectPath, provider: row.provider,
            } }));
          } else setResumeRequested(true);
        }).catch(() => setResumeRequested(true));
        return;
      }
      // Handle session initialization sync (not a chat reducer action)
      if (action.type === '_SESSION_INITIALIZED' && action.sessionId) {
        setInitializedSessions((prev) => {
          if (prev.has(action.sessionId)) return prev;
          const next = new Set(prev);
          next.add(action.sessionId);
          return next;
        });
        return;
      }
      dispatch(action);
    });

    // Prompt events — Android bridge broadcasts Ink menu prompts detected from PTY screen
    const promptShowHandler = (window.claude.on as any).promptShow?.((payload: any) => {
      // Only Android's explicit ready signal (first hook) starts the session — a
      // startup-dialog card must not (review F1; startup-dialog-store.ts).
      if (promptShowMeansStarted(payload.promptId)) setInitializedSessions((prev) => (prev.has(payload.sessionId) ? prev : new Set(prev).add(payload.sessionId)));
      dispatch({
        type: 'SHOW_PROMPT',
        sessionId: payload.sessionId,
        promptId: payload.promptId,
        title: payload.title,
        description: payload.description,
        buttons: payload.buttons || [], defaultIndex: payload.defaultIndex,
      });
    });
    const promptDismissHandler = (window.claude.on as any).promptDismiss?.((payload: any) => {
      dispatch({
        type: 'DISMISS_PROMPT',
        sessionId: payload.sessionId,
        promptId: payload.promptId,
      });
    });
    const promptCompleteHandler = (window.claude.on as any).promptComplete?.((payload: any) => {
      dispatch({
        type: 'COMPLETE_PROMPT',
        sessionId: payload.sessionId,
        promptId: payload.promptId,
        selection: payload.selection || '',
      });
    });

    // Android-only: corrects optimistic permission-mode cycling. Desktop's
    // detection runs through ptyOutput above, but Android doesn't forward
    // raw PTY bytes — ManagedSession.detectPermissionMode broadcasts this
    // event from its 1Hz screen poll instead.
    const sessionPermissionModeHandler = (window.claude.on as any).sessionPermissionMode?.((sid: string, mode: string) => {
      const valid: PermissionMode[] = ['normal', 'auto-accept', 'plan', 'auto', 'bypass'];
      if (!valid.includes(mode as PermissionMode)) return;
      setPermissionModes((prev) => {
        if (prev.get(sid) === mode) return prev;
        return new Map(prev).set(sid, mode as PermissionMode);
      });
      confirmPending(`mode:${sid}`);
    });

    // The list of permission asks still open in a session, sent at the end of every fill (`session.open`, one-core R5-2): every awaiting
    // card not named was answered while this screen could not see it, and goes back to "answered elsewhere" with a neutral note, never
    // a failure. (A Claude Code session's asks come from the computer's record, so this now also covers a torn-off window.)
    const hookReplayCompleteOff = (window.claude.on as any).hookReplayComplete?.((p: { sessionId: string; pendingRequestIds: string[] }) => {
      if (!p?.sessionId) return;
      dispatch({ type: 'PERMISSION_REPLAY_COMPLETE', sessionId: p.sessionId, pendingRequestIds: Array.isArray(p.pendingRequestIds) ? p.pendingRequestIds : [] });
    });
    // The dev workbench only (workbench/seed-chat.ts): fixture timelines built through the real reducer, handed in whole. No real bridge
    // declares it.
    const seedChatOff = (window.claude.on as any).seedChat?.((payload: any) => { dispatch({ type: 'CHAT_STATE_SEEDED', sessions: payload }); });
    // Where the phone's copy of the conversation stands — reconnecting, restoring, incomplete, complete. Only a remote client ever
    // receives it; ChatView renders the strip (preload declares it and never fires).
    const conversationStatusOff = (window.claude as any).on.remoteConversationStatus?.((s: { phase: ConversationStatus; slow?: boolean }) => {
      setConversationStatus(s?.phase);
      setComputerSlow(s?.slow === true);
    });

    // Artifact tracker: when Claude writes/edits a file inside the active project
    // root, call appendVersion so the central index is populated, then refresh the
    // session drawer from disk. We piggyback on the existing transcriptEvent
    // subscription — filtering to Write/Edit/MultiEdit tool-use events and only
    // paths inside the session's working directory (external files are never
    // auto-tracked). appendVersion + ensureProject (called inside the IPC handler)
    // are both idempotent, so duplicate events are safe.
    //
    // Note: the transcript event payload does NOT include cwd — only sessionId.
    // We resolve cwd by looking up the session in the sessions state. Because
    // the handler is registered in a useEffect that doesn't re-subscribe on
    // sessions changes, we read via sessionsRef.current to always see fresh data.
    // The handler itself lives in state/artifact-tool-use-tracker.ts (pinned by
    // tests/artifacts/artifact-tool-use-tracker.test.ts). It appends one version
    // per tracked tool call and refreshes the session's drawer list ONCE per
    // burst — see the WHY there for the 2026-08-15 out-of-memory incident.
    const artifactTracker = createArtifactToolUseTracker({
      getSessions: () => sessionsRef.current,
      getSessionArtifacts: (sessionId) => artifactStateRef.current.sessionArtifacts[sessionId] ?? [],
      appendVersion: (projectRoot, sessionId, args) =>
        (window.claude as any).artifacts?.appendVersion?.(projectRoot, sessionId, args) ?? Promise.resolve(),
      listSession: (sessionId, projectRoot) =>
        (window.claude as any).artifacts?.listSession?.(sessionId, projectRoot) ?? Promise.resolve(undefined),
      onSessionArtifacts: (sessionId, artifacts) =>
        dispatchArtifact({ type: 'SESSION_ARTIFACTS_LOADED', sessionId, artifacts: artifacts as any }),
    });
    const artifactToolUseHandler = window.claude.on.transcriptEvent?.((event) => {
      artifactTracker.handle(event);
    });

    // Deliverables auto-open (spec 2026-08-25 §3): a SendUserFile result whose
    // call asked for display:"render" opens the panel to its first file — once
    // per reply, focused conversation only, desktop only, never for replayed
    // history, and never over unsaved edits. Same raw event feed as the tracker.
    const deliverableAutoOpen = createDeliverableAutoOpen({
      getFocusedSessionId: () => focusedSessionIdRef.current,
      canAutoOpen: () => getPlatform() === 'electron' && !window.matchMedia?.(NARROW_VIEWPORT_QUERY).matches,
      guard: guardDirtyEditor,
      open: (sid, path) => {
        // drawerOpensImmediately: false — nobody clicked this. Opening the
        // panel before the lookup resolves just shows an empty/list-only
        // viewer for however long resolution takes (measured ~4s on a large
        // workspace); deferred mode reveals the panel already showing the
        // file, or stays silent entirely on a miss.
        void openFilepath(
          { state: artifactStateRef.current, dispatch: dispatchArtifact },
          sid,
          path,
          { drawerOpensImmediately: false }
        );
      },
    });
    const deliverableAutoOpenHandler = window.claude.on.transcriptEvent?.((event) => {
      deliverableAutoOpen.handle(event);
    });

    // NOTE: the artifacts:changed push event is consumed directly by
    // ActiveArtifactView (edit-conflict banner). An earlier App-level
    // subscription here only set a pendingRefresh flag that nothing read —
    // removed as dead state.

    return () => {
      transcriptBatcher.dispose();
      window.claude.off('session:created', createdHandler);
      window.claude.off('session:destroyed', destroyedHandler);
      window.claude.off('hook:event', hookHandler);
      // Task 10 fix: specialistHandler IS the unsubscribe function
      // (on.specialistEvent's return type), not a listener reference — the
      // old `window.claude.off('specialists:event', specialistHandler)` call
      // passed that function where `.off` expects the ORIGINAL callback, so
      // it silently unsubscribed nothing and the feed kept running per mount.
      specialistHandler();
      shellHandler();
      agySideOff?.();
      window.claude.off('session:renamed', renamedHandler);
      if (movedHandler) window.claude.off('session:moved', movedHandler);
      window.claude.off('status:data', statusHandler);
      transcriptOff();
      if (shrinkHandler) window.claude.off('transcript:shrink', shrinkHandler);
      liveOff();
      if (uiActionHandler) window.claude.off('ui:action:received', uiActionHandler);
      if (promptShowHandler) window.claude.off('prompt:show', promptShowHandler);
      if (promptDismissHandler) window.claude.off('prompt:dismiss', promptDismissHandler);
      if (promptCompleteHandler) window.claude.off('prompt:complete', promptCompleteHandler);
      if (sessionPermissionModeHandler) window.claude.off('session:permission-mode', sessionPermissionModeHandler);
      if (typeof seedChatOff === 'function') seedChatOff();
      if (typeof hookReplayCompleteOff === 'function') hookReplayCompleteOff();
      if (typeof conversationStatusOff === 'function') conversationStatusOff();
      if (artifactToolUseHandler) window.claude.off('transcript:event', artifactToolUseHandler);
      artifactTracker.dispose();
      if (deliverableAutoOpenHandler) window.claude.off('transcript:event', deliverableAutoOpenHandler);
      deliverableAutoOpen.dispose();
    };
  }, [dispatch]);

  // The permission mode of a Claude Code session is read off its terminal ONCE, in the computer's main process, and pushed to every screen
  // (`session:permission-mode`, handled above); each screen used to scan its own copy of every session's terminal bytes here (one-core R5-4a).

  // Fetch session list on mount — catches sessions that existed before event handlers were registered
  // (e.g., remote browser reconnecting after the replay buffer events already fired, or a renderer
  // crash/reload, where main kept every session alive but this is a brand-new React tree).
  // Perf cycle 2: load a session's most recent PAGE of history instead of
  // replaying its whole transcript. Opening a huge conversation used to stream
  // thousands of events through the reducer (~22s); a page is ~30 turns.
  //
  // claudeSessionId/projectSlug are the fallback locator for a session the
  // transcript watcher does not know yet (a just-resumed CC session) — see
  // TranscriptPageRequest.
  // Remote access batch 2 (§3): where a remote client opens — its stored place if that conversation still exists, else what the computer is
  // showing, else the first. Decided once, when the computer's session list arrives (it used to wait for the snapshot).
  const decideRemotePlace = (ids: string[]): string | null => {
    const choice = choosePlaceOnHydrate({
      // The conversation on screen first (T4 review, 6): one picked while the list was loading, or any place in a browser that blocks
      // storage, must not be undone by this decision.
      stored: focusedSessionIdRef.current ?? readRemotePlace(remotePlaceStorages(), remotePlaceHost()),
      existingSessionIds: ids,
      focusSessionId: (window.claude as any).remote?.focus?.() ?? null,
    });
    placeDecidedRef.current = true;
    return choice;
  };

  // A round of fills ended (a connect, a reconnect or a Refresh): tell the shim how many conversations could not be filled, so the strip
  // can say they may be behind (and offer Refresh). A no-op on the desktop.
  const reportFillRound = useCallback((outcomes: string[]) => {
    (window.claude as any).remote?.reportFill?.({ failed: outcomes.filter((o) => o !== 'ok').length });
  }, []);

  const loadFirstPage = useCallback((sid: string, hint?: PageHint) => firstPages.load(sid, hint), [firstPages]);

  // Which conversations a phone watches (one-core R5-3): the one on screen plus a few it looked at lately. Inert on the computer's own
  // windows, which own what they show. Placed here (not with the other phone state) because it needs the first-page loader.
  const remoteWatch = useRemoteWatch({ enabled: isRemoteMode(), activeId: sessionId, sessionIds: useMemo(() => sessions.map((x: any) => x.id), [sessions]), listLoaded: sessionListLoaded, loader: firstPages });
  // Read through a ref by the handlers below that must not re-register every time the watch set changes.
  const remoteWatchRef = useRef(remoteWatch);
  remoteWatchRef.current = remoteWatch;
  // The phone's connection band above the message box (ConnectionStrip.tsx), for the conversation on screen. Undefined on the
  // computer's own window, which has no copy to describe. Memoised so the input bar sees a new value only when one changes.
  const activeFilling = sessionId ? remoteWatch.isFilling(sessionId) : false;
  // WHY the second branch (iPhone lifecycle fix): the phone's OWN backend can drop too (the phone slept). The shim now tells us so with
  // 'reconnecting' only, and the strip shows its "Reconnecting…" band (wording without "your computer"). Every other phase stays off here.
  const phoneConnection = useMemo(() => (isRemoteMode() ? {
    conversationStatus, waitingForComputer: computerSlow, filling: activeFilling, onRefresh: handleRefreshConversation, onUsePhoneOnly: handleUsePhoneOnly,
  } : conversationStatus === 'reconnecting' ? { conversationStatus, ownBackend: true } : undefined), [conversationStatus, computerSlow, activeFilling, handleRefreshConversation, handleUsePhoneOnly]);

  // Fill every conversation this screen holds AGAIN (one-core R5-2). After a reconnect it sends where it got to, and the computer answers with
  // exactly the events it missed — or a fresh page when the record changed or the gap is older than it keeps; Refresh always takes a fresh
  // page. Either way the shim is told how it went, so the strip says "up to date" or "may be behind".
  const refillRetry = useMemo(() => createRefillRetry({
    refill: (id) => firstPages.refill(id, { fresh: true }),
    healed: () => reportFillRound([]),
    hidden: () => document.visibilityState === 'hidden',
    whenVisible: (cb) => {
      const on = () => { if (document.visibilityState !== 'hidden') { document.removeEventListener('visibilitychange', on); cb(); } };
      document.addEventListener('visibilitychange', on);
      return () => document.removeEventListener('visibilitychange', on);
    },
  }), [firstPages, reportFillRound]);
  useEffect(() => () => refillRetry.cancel(), [refillRetry]);
  const fillAgain = useCallback((fresh: boolean) => {
    // WHY only what is watched on a phone (one-core R5-3): refilling opens (watches) the conversation, and a phone must not start
    // receiving all of them again just because the connection came back. The rest keep their position and catch up when next opened.
    const watched = remoteWatch.watchedIds();
    const ids = (watched ?? sessionsRef.current.map((x: any) => x.id)).filter((id: string) => !String(id).startsWith('pending-handoff:') && !isPastTabId(id));
    // R6-2: changes whose answer was lost are settled against what the fills just put on the screen.
    refillRetry.cancel();
    void Promise.all(ids.map((id: string) => firstPages.refill(id, { fresh }))).then((outcomes) => {
      reportFillRound(outcomes); void reconcilePending();
      if (isRemoteMode()) refillRetry.start(ids, outcomes); // the failed ones are tried again on their own (refill-retry.ts)
    });
  }, [firstPages, reportFillRound, remoteWatch, refillRetry]);
  useOnRemoteReconnect(() => fillAgain(false)); useDropEndedSessionsOnReconnect(sessionsRef, movedSessionsRef, (id) => goneRef.current(id)); // sync-fix3
  useSendReconcile(); // what became of a message sent as the connection dropped (one-core R5-4b)
  useStaleSends(); // a sent bubble is never pinned at the bottom forever waiting for its echo (stale-sends.ts, 2026-11-18)
  // The computer says this window's fill of a conversation never completed (its hold expired): fill it again from a fresh page.
  // WHY the watch check and the retry (branch review F3): refilling opens (watches) a conversation, so one the phone has left since is
  // not refilled. And the push stands in for the hang-up that used to force a full round, so a refill that fails here gets the round's
  // treatment: the strip says the conversation may be behind, and it is tried again on its own.
  useEffect(() => (window.claude.session as any).onRefill?.((sid: string) => {
    const watched = remoteWatchRef.current.watchedIds();
    if (watched && !watched.includes(sid)) return;
    void firstPages.refill(sid, { fresh: true }).then((outcome) => {
      if (outcome === 'ok') return;
      reportFillRound([outcome]);
      refillRetry.start([sid], [outcome]);
    });
  }), [firstPages, reportFillRound, refillRetry]);
  useEffect(() => {
    const onRefresh = () => fillAgain(true);
    window.addEventListener(REMOTE_REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(REMOTE_REFRESH_EVENT, onRefresh);
  }, [fillAgain]);

  // Every session this window knows about gets its most recent page — not just
  // the paths that happen to create one. History used to arrive as a side effect
  // of the live tailer replaying from byte 0, which covered every entry point by
  // accident; now that the tailer starts at EOF, a session that appears by any
  // OTHER route (adopted from the directory, created through the session API
  // directly) would render EMPTY. A resume's locator-carrying call that arrives
  // while this one is running is picked up by it (first-page-loader.ts).
  useEffect(() => {
    // Forget closed sessions first. A native session is keyed by the id it
    // resumes, so the same id can legitimately come back — and a stale entry
    // here would silently deny it any history at all.
    // Only against the computer's list once it has arrived: before it, a phone's fill of the conversation it reopened on is already
    // running, and an empty list would drop it (it was then filled twice — 2026-10-22 phone speed).
    if (sessionListLoaded) firstPages.retainOnly(new Set(sessions.map((s) => s.id)));
    // WHY: session:created may precede the attempt's admitted reply. Its
    // unlocated first page must not consume the receiver's one locator read.
    // A phone fills only what it watches (useRemoteWatch fills the one on screen when it is chosen); every other conversation is not sent to it.
    if (!pendingRef.current?.active && !isRemoteMode()) for (const s of sessions) if (!String(s.id).startsWith('pending-handoff:') && unansweredRef.current.get(s.id)?.shown !== false) void loadFirstPage(s.id);
  }, [sessions, sessionListLoaded, loadFirstPage, firstPages]);

  // A window that reloaded while a past chat was reopening: the message that was waiting goes back ahead of that chat's unsent draft, and when
  // the chat turns out to be open (now, or announced a moment later) both move into its box. Never sent: only the person does that now.
  useEffect(() => {
    if (!sessionListLoaded) return;
    if (!recoveredRef.current) {
      const saved = takeSavedMessages();
      for (const m of saved) returnWords(pastTabId(m.conversationId), m);
      recoveredRef.current = new Map(saved.map((m) => [m.conversationId, null]));
    }
    for (const s of sessions) {
      const conversation = s.resumeSessionId ?? s.id;
      if (reopeningRef.current.has(conversation) || pastTabRef.current?.chat.sessionId === conversation) continue;
      if (recoveredRef.current.get(conversation) !== null) continue; // not one of them, or moved already
      recoveredRef.current.set(conversation, s.id);
      moveWords(pastTabId(conversation), s.id);
    }
  }, [sessions, sessionListLoaded, moveWords, returnWords]);

  useEffect(() => {
    window.claude.session.list().then((list: any[]) => {
      // Perf lab: boot-time session fetch has resolved (catches pre-existing
      // sessions on mount — see comment above this effect).
      performance.mark('yc:sessions-listed');
      // Even an empty list is an answer: it is what tells the welcome screen it may decide.
      setSessionListLoaded(true);
      if (!list || list.length === 0) {
        // A remote client with nothing to fill is done filling (and decides its place: there is none).
        if (isRemoteMode()) { decideRemotePlace([]); reportFillRound([]); }
        return;
      }

      // Fix: this per-session seeding used to run INSIDE the setSessions updater
      // below. Updaters must be PURE — React re-invokes them (concurrent
      // rendering, StrictMode) and keeps only the returned value, so nested
      // dispatch/setState calls could be replayed or dropped on the floor. That
      // left the session list populated while the model/permission maps stayed
      // empty, which surfaces as "Model unknown" / "PERMISSION UNKNOWN" chips
      // after a reload. Every setter here is has()-guarded, so running it across
      // the whole list (rather than only the not-yet-known ones) is idempotent
      // and never clobbers what session:created already seeded.
      const fills: Promise<string>[] = [];
      for (const s of list) {
        dispatch({ type: 'SESSION_INIT', sessionId: s.id });
        // Fill it from the computer's record. (The old `toEnd` here — a renderer rebuilt while its sessions kept running must read to the
        // end of the file — is what every fill does now.) A phone fills only the conversation it opens on, below (one-core R5-3).
        if (!isRemoteMode()) fills.push(loadFirstPage(s.id));
        setViewModes((vm) => vm.has(s.id) ? vm : new Map(vm).set(s.id, 'chat'));
        setPermissionModes((pm) => pm.has(s.id) ? pm : new Map(pm).set(s.id, matchPermissionMode(s.permissionMode)));
        // These sessions were already running before this window's event
        // handlers attached (e.g. a remote reconnect) — session:created never
        // fired for them, so this is the only place their model gets seeded.
        setSessionModels((sm) => sm.has(s.id) ? sm : new Map(sm).set(s.id, matchModelAlias(s.model)));
        // Same reason for the native permission chip, which otherwise showed
        // the 'ask' fallback after a reload whatever the real mode was.
        if (s.provider === 'native') seedNativeMode(s.id, setNativePermissionModes);
      }

      // Pure updater — dedup against whatever session:created already added.
      setSessions((prev) => {
        const existingIds = new Set(prev.map((s) => s.id));
        const newSessions = list.filter((s) => !existingIds.has(s.id));
        if (newSessions.length === 0) return prev;
        return [...prev, ...newSessions];
      });
      if (isRemoteMode()) {
        const choice = decideRemotePlace(list.map((s: any) => s.id));
        setSessionId((prev) => prev ?? choice);
        // The place is decided: watch (= fill) that one conversation, and tell the strip how the round went when it is done. The rest are
        // not sent to this phone until it opens them (one-core R5-3); their dots come from the computer's summary.
        void Promise.all(choice ? [remoteWatchRef.current.watch(choice)] : []).then(reportFillRound);
      } else {
        setSessionId((prev) => prev ?? chooseDesktopPlaceFromList(list, mayAutoSelect())); // WHY (#146): reopen the chat this window was on after a reload; see desktop-place.ts
      }
      // Existing sessions that have STARTED skip the "Initializing" cover; one
      // still on its startup dialogs does not (SessionInfo.awaitingStart).
      setInitializedSessions((prev) => {
        const next = new Set(prev);
        for (const id of startedIds(list)) next.add(id);
        return next;
      });

      // History: filled above (and by the session-list effect for every other entry point) from the computer's record.
    }).catch(() => {});
  }, [dispatch, loadFirstPage, reportFillRound]);

  // Multi-window ownership wiring (Phase 2 of detach feature).
  // Subscribes to directory/leader/ownership pushes from main and mutates
  // local session list + chat reducer in response. When this window acquires
  // a session (via detach or re-dock), we request transcript replay so the
  // reducer hydrates from disk — the reducer is deterministic from TRANSCRIPT_*
  // events and uuid dedup handles any overlap with live events.
  useEffect(() => {
    const det = (window as any).claude?.detach;
    const getId = (window as any).claude?.window?.getId;
    if (getId) getId().then((id: number) => {
      setMyWindowId(id);
      // Stash globally so non-React code (SessionStrip drop resolution) can
      // identify this window without threading a prop through every consumer.
      (window as any).__youcodedWindowId = id;
    }).catch(() => {});
    if (!det) return;

    const cleanupDir = det.onDirectoryUpdated?.((dir: any) => {
      setWindowDirectory(dir);
      // The directory snapshot carries leaderWindowId too. Pull it from every
      // directory push so non-leader windows still learn who the leader is —
      // main only fires WINDOW_LEADER_CHANGED when the id *changes* from the
      // previously broadcast value, so window 2+ would otherwise never hear
      // about the existing leader and stay stuck on "Connecting…" forever.
      if (typeof dir?.leaderWindowId === 'number') setLeaderWindowId(dir.leaderWindowId);
    });
    const cleanupLeader = det.onLeaderChanged?.((id: number) => setLeaderWindowId(id));
    // Pull the current directory immediately — the push from main may have
    // fired before this effect ran (on a brand-new window, React mounts after
    // registerWindow already broadcast, so we'd miss it). Same applies to the
    // leader — hydrate both from this response.
    det.getDirectory?.().then((dir: any) => {
      if (!dir) return;
      setWindowDirectory(dir);
      if (typeof dir.leaderWindowId === 'number') setLeaderWindowId(dir.leaderWindowId);
    }).catch(() => {});

    // Named, not inline: BOTH the push (onOwnershipAcquired) and the pull
    // (claimPending, below) run the identical acquisition. See claimPending's
    // WHY — a fresh tear-off window is handed its session before this
    // subscription exists, and that push is dropped, not queued.
    const applyAcquired = (payload: any) => {
      const { sessionId: sid, sessionInfo, freshWindow, refocusOnly } = payload;
      if (refocusOnly) {
        // Switcher asked us to focus an existing local session — just flip active.
        setSessionId(sid);
        return;
      }
      setSessions((prev) => {
        // WHY: a boot-time list can race the queued ownership payload. Even if
        // it listed the session first, retain the transferred unsent draft.
        if (prev.some((s) => s.id === sid)) return 'initialAttachments' in sessionInfo
          ? prev.map((s) => s.id === sid ? { ...s, initialInput: sessionInfo.initialInput,
            initialAttachments: sessionInfo.initialAttachments } : s) : prev;
        return [...prev, sessionInfo];
      });
      dispatch({ type: 'SESSION_INIT', sessionId: sid });
      // Native harness sessions (roadmap Phase 1+) are chat-first — they have
      // no PTY, so 'terminal' would be an empty pane. Claude sessions also
      // default to chat. (Gemini, the old terminal-only provider, is gone.)
      const defaultView = 'chat';
      setViewModes((prev) => prev.has(sid) ? prev : new Map(prev).set(sid, defaultView));
      setPermissionModes((prev) => prev.has(sid) ? prev : new Map(prev).set(sid, matchPermissionMode(sessionInfo.permissionMode)));
      // A window-transfer handoff never fires session:created here — this is
      // the only place this window seeds the transferred session's model.
      setSessionModels((prev) => prev.has(sid) ? prev : new Map(prev).set(sid, matchModelAlias(sessionInfo.model)));
      // Transferred sessions were already initialized on the source — skip the
      // "Initializing" overlay, it would flash briefly before replay completes.
      if (!sessionInfo.awaitingStart) setInitializedSessions((prev) => (prev.has(sid) ? prev : new Set(prev).add(sid)));
      if (freshWindow) setSessionId(sid);
      // Fill from the computer's record (one-core R5-2): the newest page read to the end of the file, the record's recent past (a native
      // answer still streaming exists only in memory) and what only memory holds (an ask still waiting, a helper's run, the idle
      // marker). This used to be a page read here plus a separate replayLiveState call chained after it, and a Claude Code session's
      // open ask was not part of it at all. Main holds this window's pushes for the session until the answer is out, so the answer
      // and the live stream never overlap or leave a gap.
      // Always fill (never `load`, which does nothing for an id this window already loaded or gave up on): the host holds this window's
      // pushes for the conversation from the transfer until the answer is out, so a window that does not ask would sit frozen.
      void firstPages.refill(sid, { fresh: true });
    };

    const cleanupAcquired = det.onOwnershipAcquired?.(applyAcquired);

    // The pull half. A window created BY a tear-off is handed its session one
    // statement after `new BrowserWindow()` — long before this React tree
    // exists — and Electron DROPS a send with no listener rather than queueing
    // it (measured on 41.10.7). Every tear-off into a fresh window therefore
    // skipped the whole handoff: no history hydration (so the conversation
    // ended at the moment the session was resumed), no "open on the session you
    // just dragged", no re-send of an open permission ask. Main queues the
    // payload for a window that has not pulled yet; this drains that queue.
    det.claimPending?.().then((queued: any[]) => {
      for (const payload of queued ?? []) applyAcquired(payload);
    }).catch(() => {});

    const cleanupLost = det.onOwnershipLost?.((payload: any) => {
      const { sessionId: sid } = payload;
      setSessions((prev) => {
        const remaining = prev.filter((s) => s.id !== sid);
        setSessionId((curr) => {
          if (curr !== sid) return curr;
          return remaining.length > 0 ? remaining[remaining.length - 1].id : null;
        });
        return remaining;
      });
      setViewModes((prev) => { const n = new Map(prev); n.delete(sid); return n; });
      setPermissionModes((prev) => { const n = new Map(prev); n.delete(sid); return n; });
      setNativePermissionModes((prev) => { const n = new Map(prev); n.delete(sid); return n; });
      setInitializedSessions((prev) => {
        if (!prev.has(sid)) return prev;
        const n = new Set(prev); n.delete(sid); return n;
      });
      // Use SESSION_REMOVE — NOT SESSION_PROCESS_EXITED — because the session
      // is still alive, just owned by another window now.
      dispatch({ type: 'SESSION_REMOVE', sessionId: sid });
    });

    return () => {
      cleanupDir?.();
      cleanupLeader?.();
      cleanupAcquired?.();
      cleanupLost?.();
    };
  }, [dispatch, loadFirstPage]);

  // (Removed) A mount effect used to fetch skills.list() and store it in a `skills`
  // state that nothing ever read — a wasted IPC round-trip on every mount. The real
  // skills provider is state/skill-context.tsx, which every consumer already uses.

  // Flush and reload session state when connection mode changes (local ↔ remote).
  // On Android, switching to remote means the WebSocket now talks to the desktop server —
  // all local session state is stale and must be replaced with the desktop's sessions.
  useEffect(() => {
    const unsub = onConnectionModeChange((mode) => {
      // Flush all session state
      // Batch 2 (§3): a new host means a new place, decided when its session list arrives.
      placeDecidedRef.current = false;
      sessionEpochRef.current++;
      setStartingSession(false); setStartFailed(null); startArgsRef.current = null;
      // Back on this device's own runtime there is no computer's copy to describe; a strip
      // left saying "reconnecting" would never clear (T4 review, 3).
      if (mode === 'local') setConversationStatus(undefined);
      // Whatever the last computer said about past conversations was about THAT computer.
      setHasResumable(null);
      setSessions([]);
      setSessionId(null);
      setViewModes(new Map());
      setPermissionModes(new Map());
      setNativePermissionModes(new Map());
      setSessionModels(new Map());
      setInitializedSessions(new Set());
      setViewedSessions(new Set());
      dispatch({ type: 'RESET' });

      // Reload session list from the new server
      window.claude.session.list().then((list: any[]) => {
        if (!list || list.length === 0) {
          // WHY: an empty list is still the computer's answer. Returning without deciding left placeDecidedRef false (reset above),
          // so a phone reconnecting to a computer with no chats open never auto-focused a chat created afterwards.
          if (isRemoteMode()) decideRemotePlace([]);
          return;
        }
        setSessions(list);
        for (const s of list) {
          dispatch({ type: 'SESSION_INIT', sessionId: s.id });
          setViewModes((vm) => new Map(vm).set(s.id, 'chat'));
          setPermissionModes((pm) => new Map(pm).set(s.id, matchPermissionMode(s.permissionMode)));
          setSessionModels((sm) => new Map(sm).set(s.id, matchModelAlias(s.model)));
          // A new computer's sessions: ask each native one for its real mode.
          if (s.provider === 'native') seedNativeMode(s.id, setNativePermissionModes);
        }
        // Never over a place already on screen: this reply can land after another decision chose one (T4 review, 7).
        if (isRemoteMode()) {
          const choice = decideRemotePlace(list.map((s: any) => s.id));
          setSessionId((prev) => prev ?? choice);
        } else {
          setSessionId((prev) => prev ?? (mayAutoSelect() ? list[0].id : null));
        }
        // Existing sessions that have started (not those still on startup dialogs)
        setInitializedSessions(new Set(startedIds(list)));
      }).catch(() => {});
    });
    return unsub;
  }, [dispatch]);

  // Mark session as viewed when the user switches to it
  useEffect(() => {
    if (sessionId) {
      markFailureSeen(sessionId); // its red failure dot goes when you open the chat (same moment as its blue one)
      setViewedSessions((prev) => {
        if (prev.has(sessionId)) return prev;
        const next = new Set(prev);
        next.add(sessionId);
        return next;
      });
    }
  }, [sessionId]);

  // Clear viewed status when a session starts thinking (user sent a new message).
  // Tranche 1: store subscription instead of a [chatStateMap] effect — reads
  // sessionsRef.current (the existing mirror) so it doesn't need `sessions` as a
  // dep. setViewedSessions is a stable setState, safe from a subscription cb.
  useEffect(() => {
    const check = () => {
      const map = chatStore.getState();
      const sessions = sessionsRef.current;
      // Early-exit: skip iteration if no sessions are currently thinking.
      let anyThinking = false;
      for (const s of sessions) {
        const chatState = map.get(s.id);
        if (chatState?.isThinking) { anyThinking = true; break; }
      }
      if (!anyThinking) return;

      for (const s of sessions) {
        const chatState = map.get(s.id);
        if (chatState?.isThinking) {
          setViewedSessions((prev) => {
            if (!prev.has(s.id)) return prev;
            const next = new Set(prev);
            next.delete(s.id);
            return next;
          });
        }
      }
    };
    check();
    return chatStore.subscribeAll(check);
  }, [chatStore]);

  // Check if remote setup banner is active (show badge on gear icon)
  // Badge shows whenever the blue "Set up remote access" banner would be visible
  // in the settings panel — i.e., no remote clients are connected
  // WHY no poll (audit W18): the count rides the remote status push now — one read seeds the badge, onStatus keeps it current; a remote browser or phone gets a no-op onStatus and keeps the seed, being a client itself.
  useEffect(() => {
    const claude = (window as any).claude;
    if (!claude?.remote) return;
    claude.remote.getClientCount().then((count: number) => {
      setSettingsBadge(count === 0);
    }).catch(() => {});
    const off = claude.remote.onStatus?.((status: { clientCount?: number } | null) => {
      if (typeof status?.clientCount === 'number') setSettingsBadge(status.clientCount === 0);
    });
    return () => { off?.(); };
  }, []);

  // Seed syncWarnings once at mount so a danger badge shows instantly at
  // launch. Ongoing updates ride the status:data push (same authoritative
  // .sync-warnings.json source) — the old 15s getStatus poll duplicated data
  // the push already carried and woke the main process for nothing.
  useEffect(() => {
    const claude = (window as any).claude;
    if (!claude?.sync?.getStatus) return;
    claude.sync.getStatus()
      .then((s: any) => {
        if (!Array.isArray(s?.warnings)) return;
        setStatusData((prev) =>
          prev.syncWarnings && prev.syncWarnings.length > 0
            ? prev // a status:data push beat us — it's the fresher source
            : { ...prev, syncWarnings: s.warnings });
      })
      .catch(() => {});
  }, []);

  // Is GitHub sync (sync-spaces) failing right now? The gear used to read only
  // the legacy backup warnings, so a sync-spaces failure showed red inside the
  // Sync panel while the gear stayed calm (2026-09-16). Same derivation the
  // panel uses; refreshed by the engine's own event push, no poll.
  const [spacesFailing, setSpacesFailing] = useState(false);
  useEffect(() => {
    const api = (window as any).claude?.syncSpaces;
    if (typeof api?.status !== 'function') return;
    let cancelled = false;
    // Only the newest request may set the dot — answers can arrive out of order.
    let seq = 0;
    const load = () => {
      const mine = ++seq;
      api.status()
        .then((s: SyncStatusData | null) => { if (!cancelled && mine === seq) setSpacesFailing(!!s?.enabled && !!latestUnresolvedError(s)); })
        .catch(() => { /* no sync-spaces host (e.g. the phone) — no dot */ });
    };
    load();
    // Any event: turning sync off arrives as 'projects-changed', not error/synced.
    const off = api.onEvent?.(() => load());
    return () => { cancelled = true; if (typeof off === 'function') off(); };
  }, []);

  // Red dot on the gear icon so the user can't miss a sync failure — from
  // either sync system.
  const signInExpired = useExpiredSignIns(); // card #236: an expired sign-in lights it too (round 2 Q-dot)
  const settingsDangerBadge = useMemo(
    () => spacesFailing || signInExpired || (statusData.syncWarnings ?? []).some(isSyncAlarm), // never-set-up is grey, no dot
    [spacesFailing, signInExpired, statusData.syncWarnings],
  );

  const handleOpenDrawer = useCallback((searchMode: boolean) => {
    setDrawerSearchMode(searchMode);
    setDrawerOpen(true);
    // When opened via "/" in InputBar, the InputBar drives the filter
    // When opened via compass button, use the drawer's internal search
    if (!searchMode) setDrawerFilter(undefined);
  }, []);

  const handleCloseDrawer = useCallback(() => {
    setDrawerOpen(false);
    setDrawerFilter(undefined);
  }, []);

  // A Claude Code session's model, in BOTH places it is read: the status bar chip
  // (sessionModels) and the session itself, which the All Sessions menu labels its row
  // from. Writing only the first left the menu on the old model (UX tester, 2026-09-26).
  const rememberSessionModel = useCallback((sid: string, m: ModelAlias) => {
    setSessionModels((prev) => new Map(prev).set(sid, m));
    setSessions((prev) => withSessionModel(prev, sid, m));
  }, []);

  // Shared core for any "switch THIS session to model X" flow — Shift+Space
  // cycling and the typed `/model <alias>` chat command both route through
  // this so the guarded PTY send, the optimistic pill update, and the
  // drift-verification handshake below stay in exactly ONE place.
  const switchSessionModel = useCallback((sid: string, target: ModelAlias, typed = false): 'sent' | 'blocked' | 'ineligible' => {
    // Native/shell sessions can't cycle CC aliases — see supportsAliasCycling
    // for the failure this prevents (a chip relabeled to a model the session
    // isn't running, plus a stray write to the global model preference).
    if (!supportsAliasCycling(sessions.find((s) => s.id === sid))) return 'ineligible';
    // Send first, guarded: while a prompt is pending, "/model …\r" would land
    // on CC's live Ink menu and answer it. Refusing BEFORE the optimistic
    // state writes also keeps the model pill truthful when nothing was sent.
    // `typed`: a /model command typed in the chat (not the picker or Shift+Space, which write the same bytes) tells the computer so, and the
    // computer draws its "Model switched to ..." divider on every screen (one-core R5-4a).
    if (!guardedPtySend(sid, `/model ${target}\r`, typed ? 'model-switch' : undefined)) return 'blocked';
    rememberSessionModel(sid, target);
    setPendingModel(target);
    // Fix: don't verify against in-flight events from the current turn —
    // wait until a new user turn starts so we know Claude is using the new model.
    postSwitchTurnReady.current = false;
    // Persist preference optimistically — the /model command is reliable,
    // verification is just a safety net. If verification later shows a
    // mismatch, the failure handler overwrites with the actual model.
    (window.claude as any).model?.setPreference(target);
    return 'sent';
  }, [guardedPtySend, sessions]);

  // The "Try again" on a failed model switch reaches the latest switcher through this (the verify effect below must not re-subscribe for it).
  const switchModelRef = useRef<typeof switchSessionModel | null>(null);
  switchModelRef.current = switchSessionModel;
  const [modelReportOpen, setModelReportOpen] = useState(false);

  // Shift+Space cycles model in chat view
  const cycleModelRef = useRef<(() => void) | null>(null);
  const cycleModel = useCallback(() => {
    if (!sessionId) return;
    // currentModel may be 'unknown' — indexOf then legitimately returns -1,
    // which wraps to index 0 below, so cycling from an unknown state starts fresh.
    const idx = MODELS.indexOf(currentModel as ModelAlias);
    const next = MODELS[(idx + 1) % MODELS.length];
    switchSessionModel(sessionId, next);
  }, [currentModel, sessionId, switchSessionModel]);
  cycleModelRef.current = cycleModel;

  // Typed `/model <alias>` in chat — see slash-command-dispatcher.ts for why
  // this must never fall through to a normal chat-message send (the command
  // is Claude-Code-local and produces no turn to end the "thinking" spinner).
  const handleModelSwitchCommand = useCallback((alias: ModelAlias): 'sent' | 'blocked' | 'ineligible' => {
    if (!sessionId) return 'ineligible';
    return switchSessionModel(sessionId, alias, true);
  }, [sessionId, switchSessionModel]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Skip when a text input (or the CodeMirror editor) is focused —
      // Shift+Space is a normal typing combo and would fire accidentally
      // (spec §12.6).
      if (isTypingTarget(e.target as Element)) return;
      if (e.shiftKey && e.key === ' ') {
        e.preventDefault();
        cycleModelRef.current?.();
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, []);

  // Verify model switch via transcript events.
  // Fix: (1) properly remove the listener on cleanup to prevent leaked handlers
  // that fire stale closures and cause repeated false "failed to switch" errors.
  // (2) Wait for a new user turn after the switch before verifying — events
  // from the in-flight turn still carry the old model and would false-alarm.
  useEffect(() => {
    if (!pendingModel) return;

    const handler = window.claude.on.transcriptEvent?.((event) => {
      if (!event || event.sessionId !== sessionId) return;

      // A user-message after the switch means the next assistant response
      // will reflect the new model — safe to verify from here on.
      if (event.type === 'user-message') {
        postSwitchTurnReady.current = true;
        return;
      }

      if (event.type !== 'assistant-text' || !event.data?.model) return;
      // Skip events from the turn that was already in-flight when we switched
      if (!postSwitchTurnReady.current) return;

      const actualModel = event.data.model;
      // Fix: a `<synthetic>` turn is CC talking, not a model — "You've hit your
      // session limit", "You're out of usage credits", "Please run /login". It
      // carries no evidence about which model the switch landed on, so
      // verifying against it produced "Couldn't switch to Sonnet" (and on a
      // second one, "Model switch failed again… report a bug") when the switch
      // had not failed at all. That is a guessed cause in a user-facing string
      // — see docs/error-message-standards.md. Stay pending and verify against
      // the next REAL turn instead.
      if (isPlaceholderModelId(actualModel)) return;
      // Shared helper (lowercases the id); same family match the status bar uses.
      const matches = claudeAliasForModelId(actualModel) === pendingModel;
      if (matches) {
        setPendingModel(null);
        consecutiveFailures.current = 0;
        // Preference already persisted optimistically in cycleModel
      } else {
        const actual = claudeAliasForModelId(actualModel);
        // Revert this session's model and persisted preference to what Claude is actually using
        if (actual) {
          if (sessionId) rememberSessionModel(sessionId, actual);
          (window.claude as any).model?.setPreference(actual);
        }
        const failures = consecutiveFailures.current + 1;
        consecutiveFailures.current = failures;
        setPendingModel(null);
        // WHY announce + untilClosed (waiting-notice T2, owner's "needs you" rule): the next message quietly uses the old model, so
        // this stays until closed, with a button that does the useful thing — Try again, or (a second time) Report bug instead of
        // telling the person to type a diagnose command.
        const wanted = pendingModel.charAt(0).toUpperCase() + pendingModel.slice(1);
        const failedSid = sessionId;
        if (failures >= 2) {
          announce(modelSwitchFailedAgain(wanted), { action: { label: 'Report bug', onClick: () => setModelReportOpen(true) }, untilClosed: true });
        } else {
          announce(modelSwitchFailed(wanted), { action: { label: 'Try again', onClick: () => { if (failedSid) switchModelRef.current?.(failedSid, pendingModel as ModelAlias); } }, untilClosed: true });
        }
      }
    });

    // Fix: properly remove the IPC/WebSocket listener on cleanup so stale
    // closures don't accumulate and fire on future transcript events.
    return () => {
      if (handler) {
        (window.claude as any).off?.('transcript:event', handler);
      }
    };
  }, [pendingModel, sessionId]);

  // Passive drift reconciliation: silently align the session pill with what
  // Claude actually used, whenever the transcript reveals they disagree.
  //
  // The verify-model-switch effect above only runs during a user-initiated
  // Shift+Space / picker flip (pendingModel !== null). This effect catches the
  // cases that flow doesn't see:
  //   - user typed `/model sonnet` directly into the terminal view
  //   - Claude Code auto-downshifted on rate-limit
  //   - session resume picked up a different model than was selected
  //
  // Walks the timeline back to the most recent assistant turn with a known
  // model (set by TRANSCRIPT_ASSISTANT_TEXT in Task 2.4 and reconfirmed by
  // TRANSCRIPT_TURN_COMPLETE in Task 2.3), maps it to a ModelAlias, and if it
  // disagrees with sessionModels[sessionId], silently updates both the pill
  // state AND the persisted preference. No PTY writes — we're reflecting
  // reality, not trying to change the backend model.
  //
  // Gated on !pendingModel so this doesn't race with the verify effect during
  // a user-initiated switch (the in-flight turn still carries the old model
  // and would cause this effect to undo the user's intent prematurely).
  //
  // Tranche 1: the timeline walk moved into useActiveSessionModel (a cached
  // store selector). That preserves BOTH of this effect's original triggers —
  // a transcript event that reveals a new model for the active session
  // (activeSessionModel dep), AND a session switch (sessionId dep, so switching
  // INTO a session that drifted while backgrounded still reconciles its pill) —
  // without AppInner re-rendering on every dispatch the way the old
  // [chatStateMap] dep forced. See the plan's Task 9 option (c).
  const activeSessionModel = useActiveSessionModel(sessionId);
  useEffect(() => {
    if (!sessionId || pendingModel) return;
    // Moved-session guard (merged from master's self-heal fix): a moved session
    // (Plan 2b Moved Gate) deliberately deletes its sessionModels entry while
    // KEEPING its timeline (destroyedHandler). Without this guard the loosened
    // check below would read that undefined entry as drift, fire a spurious
    // GLOBAL setPreference() for a session the user didn't pick and this window
    // no longer owns, and resurrect the map entry the gate just cleaned up.
    if (movedSessionsRef.current.has(sessionId)) return;
    if (!activeSessionModel) return;

    const currentAlias = sessionModels.get(sessionId);
    // Compare directly, NOT `currentAlias && currentAlias !== …` (master's fix):
    // a session with NO map entry renders 'unknown' on the pill, but currentAlias
    // is `undefined` here — falsy — so the old truthiness gate skipped the repair
    // and the pill stayed stuck (red/unknown) forever. Direct comparison heals
    // both the explicit 'unknown' sentinel and the missing-entry case.
    if (currentAlias !== activeSessionModel) {
      // Drift detected — reconcile silently. Also the self-heal path for a pill
      // stuck on the 'unknown' sentinel: the moment a real model shows up in
      // the transcript, this overwrites it. setPreference persists to disk
      // (so next session boots with the correct default); setSessionModels
      // updates the status-bar pill + Shift+Space cycle start point.
      (window.claude as any).model?.setPreference(activeSessionModel);
      setSessionModels((prev) => new Map(prev).set(sessionId, activeSessionModel));
    }
  }, [sessionId, activeSessionModel, sessionModels, pendingModel]);

  // Snapshot factory for /cost and /usage. Pulls live stats from statusData
  // and freezes them as a point-in-time snapshot. Returns null only when the
  // session has nothing at all to describe — that is a Claude Code session
  // whose statusline hook hasn't run yet (it runs after each command, so a
  // brand-new one has no data for a few seconds). A NATIVE session always has
  // its own session totals to fall back on (Task 14), so it gets a card
  // immediately; "returns null if stats haven't arrived" stopped being true
  // then.
  const getUsageSnapshot = useCallback(
    // The derivation itself lives in state/usage-snapshot.ts — a pure function,
    // so the thing /usage is entirely made of can be tested without rendering
    // App (no test imports this file). This wrapper only gathers the inputs.
    (sid: string) => {
      const info = sessionsRef.current.find((x) => x.id === sid);
      // A session bound to the ChatGPT plan reports THAT plan's windows on the
      // card (questions deck Q-4a); every other session keeps Claude's.
      // info.providerType is what the session itself says it is billed to; the
      // model-id lookup is only the fallback (see hooks/use-provider-type.ts).
      const onChatGpt = info?.provider === 'native' && resolveProviderType(info.model, info.providerType) === 'chatgpt';
      // An Antigravity chat: its own plan's limits for its model's group, and its own context reading. The card shows what is known now, so it
      // never waits; opening it also asks for newer limits, and this card takes them when they arrive.
      if (info?.provider === 'antigravity') {
        const side = getAgySide(sid);
        const family = side.config?.family.name;
        const snapshot = buildUsageSnapshot({
          sessionId: sid, now: Date.now(), stats: null, contextPercent: agyContextLeft(side),
          usage: agyGroupFor(statusData.agyUsage, family), subscriptionPlan: 'antigravity', isNative: false, session: chatStateMapRef.current.get(sid),
        });
        void window.claude.providers?.refreshAgyUsage?.().then((newer) => {
          const group = agyGroupFor(newer, family);
          if (group && snapshot) dispatch({ type: 'USAGE_CARD_LIMITS', sessionId: sid, entryId: snapshot.entryId, limits: {
            fiveHourUtilization: group.five_hour?.utilization ?? null, fiveHourResetsAt: group.five_hour?.resets_at ?? null,
            sevenDayUtilization: group.seven_day?.utilization ?? null, sevenDayResetsAt: group.seven_day?.resets_at ?? null,
          } });
        }).catch(() => { /* benign: the card keeps the numbers it has; they also refresh after every turn */ });
        return snapshot;
      }
      return buildUsageSnapshot({
        sessionId: sid,
        now: Date.now(),
        stats: statusData.sessionStatsMap[sid],
        contextPercent: statusData.contextMap[sid] ?? null,
        usage: (onChatGpt ? statusData.chatgptUsage : statusData.usage) as SubscriptionUsage | null,
        subscriptionPlan: onChatGpt ? 'chatgpt' : 'claude',
        isNative: info?.provider === 'native',
        session: chatStateMapRef.current.get(sid),
      });
    },
    [statusData],
  );

  // Something chosen from the command and skill list that would be sent, while disconnected. WHY before the list empties the message box: what
  // was typed stays there, so the notice that says so is true, and no bubble is drawn for something that never went out.
  const listPressRefused = useCallback((): boolean => {
    const draft = inputBarRef.current?.readDraftPayload();
    return refusedWhileDisconnected(!!draft && (draft.text.trim() !== '' || draft.attachments.length > 0));
  }, []);

  const handleSelectCommand = useCallback(
    (entry: CommandEntry) => {
      // Defensive: disabled cards should never fire onClick in the UI, but if
      // something does route a CC-builtin here, no-op rather than sending
      // text that won't work in chat view.
      if (!entry.clickable) return;
      if (!sessionId) return;
      setDrawerOpen(false);
      setDrawerFilter(undefined);
      const isAgy = sessionsRef.current.find((x) => x.id === sessionId)?.provider === 'antigravity';
      const hint = isAgy ? (entry as CommandEntry & { inputHint?: string }).inputHint : undefined;
      // An Antigravity command with a hint only fills the box; every other one there is sent, even those YouCoded would answer by itself elsewhere.
      // WHY the usage card is asked first in an Antigravity chat: it never needs the connection; its snapshot is not read here, because
      // reading one also asks for newer limits.
      const offlineOk = isAgy ? isAgyUsageCard(entry.name) : runsWithoutConnection(entry.name, () => getUsageSnapshot(sessionId) !== null);
      if (!hint && !offlineOk && listPressRefused()) return;
      inputBarRef.current?.clear();

      // Antigravity: the agent's own command, run by sending `/name args` as the prompt text (agy reads it). A command that takes arguments puts
      // `/name ` in the message box for the person to finish; one without runs now. Never interpreted by YouCoded.
      if (isAgy) {
        window.dispatchEvent(new CustomEvent(AGY_COMMAND_EVENT, { detail: { sessionId, text: hint ? `${entry.name} ` : entry.name, send: !hint } }));
        return;
      }
      if (entry.source === 'youcoded') {
        const currentView = viewModes.get(sessionId) || 'chat';
        const result = dispatchSlashCommand({
          raw: entry.name,
          sessionId,
          view: currentView,
          files: [],
          dispatch,
          timeline: [],
          // onToast: master's change 44 moved the dismiss timer INTO <Toast>, so
          // the hand-rolled setTimeout this branch carried would now be a second,
          // competing timer. Take master's plain form.
          callbacks: { onResumeCommand: () => setResumeRequested(true), getUsageSnapshot, onOpenPreferences: () => setPreferencesOpen(true), onToast: (msg: string) => setToast(msg), getSessionState: (sid: string) => chatStateMapRef.current.get(sid), onOpenModelPicker: () => setModelPickerOpen(true), onModelSwitchCommand: handleModelSwitchCommand },
          // Native /clear is durable-first — see deferUiEffectsToRuntime.
          deferUiEffectsToRuntime: sessionsRef.current.find((x) => x.id === sessionId)?.provider === 'native',
        });
        // Not gated on `result.handled`: an unrecognized command is handled:false
        // yet still carries an invoke-skill intent for native sessions (see
        // routeSlashResult). Returning true means it was consumed here.
        if (runSlashResult(sessionId, result)) return;
        // Dispatcher declined (e.g. missing callback) — fall through to raw PTY send.
      }

      // Filesystem commands (and any unhandled YouCoded command) — send the
      // slash command to the PTY so Claude Code executes it. Also record the
      // optimistic user prompt so the chat timeline shows the action.
      // Send first, guarded (pending-prompt gate) — dispatching the bubble for
      // a refused send would leave a stale pending entry in the timeline.
      if (!guardedPtySend(sessionId, `${entry.name}\r`)) {
        // Was a bare `return`: guardedPtySend refuses for native sessions and
        // toasts only for the pending-interaction case, so a native user clicking
        // a drawer command got nothing at all (handoff §2.3).
        commandNotHere(sessionId, entry.name);
        return;
      }
      dispatch({
        type: 'USER_PROMPT',
        sessionId,
        content: entry.name,
        timestamp: Date.now(),
      });
    },
    [sessionId, dispatch, viewModes, getUsageSnapshot, guardedPtySend, handleModelSwitchCommand, listPressRefused],
  );

  const handleSelectSkill = useCallback(
    (skill: SkillEntry) => {
      // No '_resume' branch: resume was once a synthetic skill injected into the
      // drawer list, but that list was the dead `skills` state above, so this was
      // already unreachable. Resume is reached via onResumeCommand / the welcome
      // card / onOpenResumeBrowser — all of which call setResumeRequested directly.
      if (!sessionId) return;
      setDrawerOpen(false);
      setDrawerFilter(undefined);
      if (!runsWithoutConnection(skill.prompt, () => getUsageSnapshot(sessionId) !== null) && listPressRefused()) return;
      inputBarRef.current?.clear();

      // If the skill's prompt is a slash command, route it through the dispatcher
      // so drawer-initiated /clear (etc.) behaves the same as typed /clear.
      // Non-slash prompts (natural language) fall through to the existing send path.
      const trimmedPrompt = skill.prompt.trim();
      if (trimmedPrompt.startsWith('/')) {
        const currentView = viewModes.get(sessionId) || 'chat';
        const result = dispatchSlashCommand({
          raw: skill.prompt,
          sessionId,
          view: currentView,
          files: [],
          dispatch,
          timeline: [],
          // onToast: master's change 44 moved the dismiss timer INTO <Toast>, so
          // the hand-rolled setTimeout this branch carried would now be a second,
          // competing timer. Take master's plain form.
          callbacks: { onResumeCommand: () => setResumeRequested(true), getUsageSnapshot, onOpenPreferences: () => setPreferencesOpen(true), onToast: (msg: string) => setToast(msg), getSessionState: (sid: string) => chatStateMapRef.current.get(sid), onOpenModelPicker: () => setModelPickerOpen(true), onModelSwitchCommand: handleModelSwitchCommand },
          // Native /clear is durable-first — see deferUiEffectsToRuntime.
          deferUiEffectsToRuntime: sessionsRef.current.find((x) => x.id === sessionId)?.provider === 'native',
        });
        // Same reasoning as the drawer path: not gated on `result.handled`,
        // because a skill whose prompt is /<another-skill> lands on the
        // unhandled branch carrying an invoke-skill intent.
        if (runSlashResult(sessionId, result)) return;
      }

      // Sanitize through the same one-source helper InputBar uses: skill
      // prompts can be multiline, and (a) raw newlines written to the PTY act
      // as premature Enter presses on short sends, (b) the optimistic bubble
      // must exactly match the sanitized text or the transcript confirm never
      // clears its pending flag (see outgoing-message.ts).
      const outgoing = buildOutgoingMessage(skill.prompt, []);
      if (!outgoing) return;
      // Send first, guarded (pending-prompt gate) — dispatching the bubble for
      // a refused send would leave a stale pending entry in the timeline.
      if (!guardedPtySend(sessionId, outgoing.ptyText + '\r')) {
        // Native sessions have no PTY. A skill's natural-language prompt has no
        // harness path yet (that is the Skill tool's job, model-invoked), so say
        // so rather than dropping it silently (handoff §2.3).
        raiseNotice(sessionId, 'warn', 'skill-cant-start-native', SKILL_CANT_START_NATIVE);
        return;
      }
      dispatch({
        type: 'USER_PROMPT',
        sessionId,
        content: outgoing.content,
        timestamp: Date.now(),
      });
    },
    [sessionId, dispatch, viewModes, getUsageSnapshot, guardedPtySend, handleModelSwitchCommand, listPressRefused],
  );

  /** Adopt the create ANSWER ahead of queued announcements, respecting recovery/transfer selection. */
  const adoptCreatedSession = useCallback((info: any, recovering = false, takeScreen = true) => {
    placeDecidedRef.current = true;
    dispatch({ type: 'SESSION_INIT', sessionId: info.id });
    setSessions((prev) => (prev.some((s) => s.id === info.id) ? prev : [...prev, info]));
    setViewModes((vm) => (vm.has(info.id) ? vm : new Map(vm).set(info.id, 'chat')));
    setPermissionModes((pm) => (pm.has(info.id) ? pm : new Map(pm).set(info.id, matchPermissionMode(info.permissionMode))));
    setSessionModels((sm) => (sm.has(info.id) ? sm : new Map(sm).set(info.id, matchModelAlias(info.model))));
    // Same rule as the announcement handler: only Claude Code sessions wait for a first hook
    // event, so anything else is ready as soon as it exists.
    if (info.provider && info.provider !== 'claude') {
      setInitializedSessions((prev) => (prev.has(info.id) ? prev : new Set(prev).add(info.id)));
    }
    if (takeScreen) selectCreatedSession(info.id, recovering);
  }, [dispatch, selectCreatedSession]);

  // WHY (Destin, 2026-12-07: "the transition from resumable to active should feel pretty much seamless"): the
  // restarted session takes the past tab's timeline over as it stands — history and the bubble just sent —
  // instead of opening empty and refilling. Its refill then waits for a page to replace it with in one render
  // (holdHistoryUntilPage), and no "Initializing session..." cover goes over it. Called from the create reply
  // ONLY: an announcement is not proof that the chat opened (unansweredRef).
  adoptPastRef.current = (info: any, conversation: string) => {
    // Words typed there and not sent. WHY by id and not through the tab: the person may have looked at another chat meanwhile, which closes it.
    moveWords(pastTabId(conversation), info.id);
    const t = pastTabRef.current;
    if (!t?.resuming || conversation !== t.chat.sessionId) return;
    pastTabRef.current = null;
    // WHY: shown since the announcement, the new session has a screen of its own, with anything sent there; the past tab just goes. A message
    // sent from the past tab keeps it the one to carry over, bubble and all.
    if (unansweredRef.current.get(info.id)?.shown && !hasFirstMessage(conversation)) {
      dispatch({ type: 'SESSION_REMOVE', sessionId: t.tabId });
      setPastTab(null);
      setSessionId((id) => (id === t.tabId ? info.id : id));
      return;
    }
    dispatch({ type: 'SESSION_STATE_MOVE', from: t.tabId, to: info.id });
    // The restarted chat keeps the model the past tab showed until Claude Code reports its own, so the chip never
    // flashes a red "Model unknown" in between (Destin, 2026-12-07).
    const pick = pastPickRef.current?.tabId === t.tabId ? pastPickRef.current.choice : null;
    const carried = matchModelAlias(pick?.runtime === 'claude' ? pick.alias : t.chat.lastUsedModel?.modelId);
    setSessionModels((m) => {
      const n = new Map(m); n.delete(t.tabId);
      if (carried !== 'unknown' && (n.get(info.id) ?? 'unknown') === 'unknown') n.set(info.id, carried);
      return n;
    });
    holdHistoryUntilPage(info.id);
    setQuietStarts((prev) => new Set(prev).add(info.id));
    setPastTab(null);
    setSessionId((id) => (id === t.tabId ? info.id : id));
  };

  // The menu asked for a past chat: open it as a tab, reading its newest page the way Resume's preview does.
  const pastAsk = usePastChatRequest();
  // WHY `?? 'claude'` (seen on Destin's iPhone, 2026-12-11: "Couldn't open this conversation: Bad request" at launch,
  // with a Claude Code chat as his newest): the chat list leaves a Claude Code chat's engine blank, and the reader
  // refuses a request that names none.
  const readPastPage = useCallback(async (chat: PastChat, before?: number) => {
    const res = await (window.claude as any).chatsearch.read({ provider: chat.provider ?? 'claude', id: chat.sessionId, ...(before === undefined ? {} : { before }), ...(chat.projectSlug ? { projectSlug: chat.projectSlug } : {}) });
    if (!res?.ok || !Array.isArray(res.events)) throw new Error(res?.error);
    // WHY re-stamped: the reader stamps every event with the preview's own key (previewSessionKey), and a page
    // replays each event into the session its event names, so unstamped they would land outside this tab.
    const tabId = pastTabId(chat.sessionId);
    return { ...res, events: res.events.map((e: any) => ({ ...e, sessionId: tabId })) } as { events: any[]; cursor: any; hasMore: boolean };
  }, []);
  useEffect(() => {
    if (!pastAsk) return;
    clearPastChatRequest();
    const chat = pastAsk;
    const tabId = pastTabId(chat.sessionId);
    const prev = pastTabRef.current;
    if (prev && prev.tabId !== tabId) dispatch({ type: 'SESSION_REMOVE', sessionId: prev.tabId });
    if (prev?.tabId === tabId) { setSessionId(tabId); return; }
    dispatch({ type: 'SESSION_INIT', sessionId: tabId });
    // WHY (Destin, 2026-12-07: "\"model unknown\" should probably never show, and should be pre-filled with hte known
    // last model"): the status bar names the model the chat last ran on, from the same record Resume pre-fills from.
    const pastAlias = matchModelAlias(chat.lastUsedModel?.modelId);
    if (pastAlias !== 'unknown') setSessionModels((m) => new Map(m).set(tabId, pastAlias));
    const next = { tabId, chat, returnTo: prev ? prev.returnTo : sessionId, resuming: false, filling: true };
    pastTabRef.current = next;
    setPastTab(next);
    setSessionId(tabId);
    setViewModes((vm) => new Map(vm).set(tabId, 'chat'));
    // The chat's files, for the Session files button: read by the conversation's own id (there is no open session),
    // shown under this tab. Nothing listed is not an error: the panel says so itself.
    if (chat.projectPath) {
      void Promise.resolve((window.claude as any).artifacts?.listSession?.(chat.sessionId, chat.projectPath))
        .then((r: any) => { if (pastTabRef.current?.tabId === tabId && Array.isArray(r?.artifacts)) dispatchArtifact({ type: 'SESSION_ARTIFACTS_LOADED', sessionId: tabId, artifacts: r.artifacts }); })
        .catch(() => { /* benign: the panel stays empty and says "Nothing here yet" */ });
    }
    readPastPage(chat).then((page) => {
      if (pastTabRef.current?.tabId !== tabId) return;
      dispatch({ type: 'HISTORY_PAGE_LOADED', sessionId: tabId, events: page.events, cursor: page.cursor, hasMore: page.hasMore });
      setPastTab((t) => (t && t.tabId === tabId ? { ...t, filling: false } : t));
    }).catch((e) => {
      if (pastTabRef.current?.tabId !== tabId) return;
      pastSkipRef.current.add(chat.sessionId);
      dropPastTabRef.current();
      // The real reason when the read gave one; otherwise no invented cause (error-message-standards).
      raiseResumeNotice(e instanceof Error && e.message ? `Couldn't open this conversation: ${e.message}` : "Couldn't open this conversation.", { tone: 'error', stay: true, retry: () => openPastChat(chat) });
    });
  }, [pastAsk]); // eslint-disable-line react-hooks/exhaustive-deps
  // Workbench screen chat/past-chat: the oldest previous chat, opened as a past tab.
  useScreenOpen('chat/past-chat', () => {
    void (window as any).claude.session.browse().then((rows: PastChat[]) => { const r = rows[rows.length - 1]; if (r) openPastChat(r); });
  });
  const pastOlderPage = useCallback((cursor: any) => {
    const t = pastTabRef.current;
    return t ? readPastPage(t.chat, cursor?.offset) : Promise.resolve(null);
  }, [readPastPage]);

  // Leave the past tab: it and its timeline go, and the chat that was showing before comes back.
  const dropPastTabRef = useRef<() => void>(() => {});
  dropPastTabRef.current = () => {
    const t = pastTabRef.current;
    if (!t) return;
    pastTabRef.current = null;
    setPastTab(null);
    dispatch({ type: 'SESSION_REMOVE', sessionId: t.tabId });
    setSessionId((id) => {
      if (id !== t.tabId) return id;
      const list = sessionsRef.current;
      return t.returnTo && list.some((x) => x.id === t.returnTo) ? t.returnTo : (list[0]?.id ?? null);
    });
  };
  // Showing any other chat (picked in the menu, a new one) leaves the past tab, unless it is being continued.
  useEffect(() => {
    const t = pastTabRef.current;
    if (t && !t.resuming && sessionId !== t.tabId) dropPastTabRef.current();
  }, [sessionId]);
  // Back on a past chat returns to the menu it was opened from (Destin, 2026-12-07: back steps back).
  // On a phone with nothing else open, Back only opens the menu: the past chat IS the screen there (it would come
  // straight back otherwise, phoneLayout below).
  useEscClose(!!pastTab && sessionId === pastTab.tabId && !pastTab.resuming, useCallback(() => {
    if (!(phoneLayoutRef.current && sessionsRef.current.length === 0)) dropPastTabRef.current();
    reopenPhoneMenu();
  }, []));

  // The past tab's first Send (its bubble goes up when this answers true): restart the chat behind it.
  const sendFromPastTab = useCallback((m: HeldMessage): boolean => {
    const t = pastTabRef.current;
    // One message waits at a time; another stays in the box, which goes to the new chat as a draft.
    if (!t || hasFirstMessage(t.chat.sessionId)) return false;
    // A reopening from its notice is already under way: this message goes out once that chat is open.
    if (t.resuming) { holdFirstMessage(t.chat.sessionId, m); return true; }
    const c = t.chat;
    holdFirstMessage(c.sessionId, m);
    const next = { ...t, resuming: true };
    pastTabRef.current = next;
    setPastTab(next);
    // WHY both sides' logic (merge with master): this branch moved the give-back to the one end of every reopening
    // (handleResumeSession), so this returns at once; master added continuing on the model picked on the chip, else
    // the chat's own last model (pastResumeModel). A built-in chat with no usable model still gets its picker there.
    const picked = pastPickRef.current?.tabId === t.tabId ? pastPickRef.current.choice : null;
    const agyEffort = pastAgyEffortRef.current?.tabId === t.tabId ? pastAgyEffortRef.current.level : undefined;
    void (async () => {
      // The model to continue on: the one picked on the chip, else the chat's own last model. A built-in chat needs
      // that model set up on THIS device (resolveNativeBinding); only when it is not does the app still ask.
      let resolved: ModelBinding | null = null;
      if (c.provider === 'native' && picked?.runtime !== 'native') {
        // WHY inside .then (merge): a host without the providers bridge throws synchronously, which would skip the
        // reopening entirely and strand the held message; this way it falls through to the model picker instead.
        const [providers, catalog] = await Promise.resolve().then(() => Promise.all([window.claude.providers.list(), window.claude.providers.catalog()])).catch(() => [[], []] as [any[], any[]]);
        resolved = resolveNativeBinding(c.lastUsedModel, providers as any[], catalog as any[]);
      }
      const { resumeModel, binding } = pastResumeModel(c.provider, picked, resolved, agyEffort);
      // Whatever happens next is handled where every reopening ends (handleResumeSession).
      await handleResumeRef.current?.(c.sessionId, c.projectSlug, c.projectPath, resumeModel, undefined, undefined, c.provider, binding, c.name);
    })().catch(() => {
      // WHY (review fix): a throw before handleResumeSession reaches its one end (bad saved model data, a synchronous
      // failure while building the reopening) would skip its give-back and leave the message stuck in its bubble.
      // Same as a reopening that did not happen: clear the claim, bubble down, words back in the box.
      reopeningRef.current.delete(c.sessionId);
      giveBackPastMessageRef.current(c.sessionId);
    });
    return true;
  }, []);
  // The continue did not happen: the bubble comes down and the words go back in the past chat's box, on screen or not.
  const giveBackPastMessageRef = useRef<(conversationId: string) => void>(() => {});
  giveBackPastMessageRef.current = (conversationId: string) => {
    const m = releaseFirstMessage(conversationId);
    if (m) returnWords(pastTabId(conversationId), m);
    const t = pastTabRef.current;
    if (!t || t.chat.sessionId !== conversationId) return;
    const back = { ...t, resuming: false };
    pastTabRef.current = back;
    setPastTab(back);
    if (m) dispatch({ type: 'SEND_DISCARD', sessionId: t.tabId, sendId: m.sendId });
  };

  // WHY: a pending tab is renderer-only until the backend returns an admitted
  // session. Rebind once, preserving the unsent draft; an earlier created push
  // may already have listed the real session but cannot authorize this switch.
  pendingAdmitRef.current = (tabId, info, detach) => {
    const draft = inputBarRef.current?.readDraftPayload(tabId) ?? { text: '', attachments: [] };
    inputBarRef.current?.transferDraft(tabId, info.id);
    setSessions((prev) => {
      const without = prev.filter((s) => s.id !== tabId && s.id !== info.id);
      const at = prev.findIndex((s) => s.id === tabId);
      const next = [...without];
      next.splice(at < 0 ? next.length : Math.min(at, next.length), 0,
        { ...info, initialInput: draft.text, initialAttachments: draft.attachments });
      return next;
    });
    setSessionId((id) => id === tabId ? info.id : id);
    setViewModes((prev) => new Map(prev).set(info.id, 'chat'));
    setPermissionModes((prev) => prev.has(info.id) ? prev : new Map(prev).set(info.id, matchPermissionMode(info.permissionMode))); // WHY keep (2026-11-01): the footer's real mode may land first; overwriting it with the seeded 'normal' showed NORMAL until the first reply
    setSessionModels((prev) => new Map(prev).set(info.id, matchModelAlias(info.model)));
    if (info.provider === 'native') setInitializedSessions((prev) => new Set(prev).add(info.id));
    dispatch({ type: 'SESSION_INIT', sessionId: info.id });
    void loadFirstPage(info.id, info.provider === 'claude' && pendingTab ? {
      claudeSessionId: pendingTab.conversationId, projectSlug: pendingTab.projectSlug,
    } : undefined);
    // WHY: only the admitted non-reused writer may move. Carry the unsent
    // draft in the ownership payload before this source window can be closed.
    if (detach) (window as any).claude?.detach?.openDetached?.({ sessionId: info.id, draft });
  };

  // The page view blocks the chat's global shortcuts (Destin, 2026-09-17) —
  // except while Settings, the library or the create dialog is over it, when
  // those own the keyboard as they would over the chat. utils/shortcut-gate.ts.
  useEffect(() => {
    setGlobalShortcutsBlocked(artifactState.pageViewOpen && !settingsOpen && !artifactState.pagesViewOpen && pageCreate === null);
    return () => setGlobalShortcutsBlocked(false);
  }, [artifactState.pageViewOpen, artifactState.pagesViewOpen, settingsOpen, pageCreate]);

  const createSession = useCallback(async (cwd: string, dangerous: boolean, sessionModel?: string, provider?: Runtime, launchInNewWindow?: boolean, binding?: { providerId: string; modelId: string }, preset?: string, initialInput?: string): Promise<StartAnswer> => {
    const epoch = sessionEpochRef.current;
    // Use the explicitly chosen model; fall back to the current session's model.
    // realModelAlias guards against sending the literal 'unknown' sentinel to CC.
    // WHY no fallback for Antigravity: the open tab's model is a Claude alias or a native id; agy's model is its own id, and none means agy's default.
    const m = provider === 'antigravity' ? sessionModel : sessionModel || realModelAlias(currentModel);
    // The projects tip's moment: the fifth session ever started (tips.ts).
    if (bumpCounter('sessions-started') === 5) triggerTip('projects');
    // A session started while the tour's form stop is up moves the tour on.
    requestGuideAdvance();
    // The four native/claude conditionals this payload needs (drop the alias,
    // force skipPermissions false, carry binding, carry preset) live in ONE
    // place now — shared/session-create-args.ts. They were hand-written at each
    // call site, and the buddy floater's copy remembered none of them.
    // The screen changes on the tap, not when the computer answers.
    setStartingSession(true);
    setStartFailed(null);
    const startArgs: typeof startArgsRef.current = [cwd, dangerous, sessionModel, provider, launchInNewWindow, binding, preset];
    startArgsRef.current = startArgs;
    let info: any;
    try {
      info = await createWithAgyNotice(buildSessionCreateArgs({
        name: 'New Session',
        cwd,
        // WHY the three named arms (was: native, else Claude): an Antigravity create must never take the Claude path. An absent provider is the
        // form's own default, which is Claude Code.
        runtime: provider === 'native' ? 'native' : provider === 'antigravity' ? 'antigravity' : 'claude',
        model: m,
        skipPermissions: dangerous,
        binding,
        preset,
        initialInput,
      }));
    } catch (err: any) {
      if (epoch !== sessionEpochRef.current) return;
      // Never a silent return to the empty screen — that is the "it just reset" Destin saw.
      setStartingSession(false);
      if (err instanceof AgyNoticeDeclined) return 'declined'; // the person's own Cancel: no chat, no error, and the form that asked comes back
      // WHY the notice instead of setStartFailed when other chats are open: the in-place AgyStartError is drawn only on the empty screen, so
      // setting it here would leave a stale error that appears when the LAST chat is later closed. An Antigravity start failure (not installed,
      // signed out ...) must still not vanish silently behind a chat that is already open.
      const agy = agyErrorCopy(err?.message);
      const otherChatsOpen = !!agy && sessionsRef.current.length > 0;
      // WHY startArgs and not whatever startArgsRef holds by now: another chat may have been started while this one was still starting, and
      // "again" must mean the chat that failed.
      if (!otherChatsOpen) { startArgsRef.current = startArgs; setStartFailed(err?.message ? String(err.message) : ''); }
      if (agy && otherChatsOpen) reportAgyFailure({ copy: agy, retry: () => { setStartFailed(null); void (createSession as any)(...startArgs!); } });
      return;
    }
    if (epoch !== sessionEpochRef.current) return;
    if (info?.id) adoptCreatedSession(info);
    setStartingSession(false);
    // WHY patch from the reply: session:created runs before nativeHost.resume
    // resolves the header-derived harnessId, so a resumed pill's announcement
    // can carry undefined; the returned SessionInfo has the resolved identity.
    if (info?.harnessId) {
      setSessions((prev) => prev.map((s) => (s.id === info.id ? { ...s, harnessId: info.harnessId } : s)));
    }
    // Launch-in-new-window: hand the freshly-created session off to a peer
    // window via the same ownership-transfer path used by drag-detach.
    if (launchInNewWindow && info?.id) {
      (window as any).claude?.detach?.openDetached?.({ sessionId: info.id });
    }
  }, [currentModel]);

  // Client-side removal for a session that is ALREADY dead in the main process
  // (Moved Gate Exit/Resume, where `session.destroy()` would no-op and emit no
  // session:destroyed event). Mirrors destroyedHandler's state cleanup MINUS the
  // death banner (SESSION_PROCESS_EXITED) — the session moved, it didn't die.
  const removeSessionLocally = useCallback((id: string) => {
    forgetNativeStartup(id);
    setSessions((prev) => {
      const remaining = prev.filter((s) => s.id !== id);
      setSessionId((curr) => (curr !== id ? curr : (remaining.length > 0 ? remaining[remaining.length - 1].id : null)));
      return remaining;
    });
    setViewModes((prev) => { const n = new Map(prev); n.delete(id); return n; });
    setPermissionModes((prev) => { const n = new Map(prev); n.delete(id); return n; });
    setNativePermissionModes((prev) => { const n = new Map(prev); n.delete(id); return n; });
    setSessionModels((prev) => { const n = new Map(prev); n.delete(id); return n; });
    setInitializedSessions((prev) => { if (!prev.has(id)) return prev; const n = new Set(prev); n.delete(id); return n; });
    setViewedSessions((prev) => withoutSession(prev, id)); // WHY (R-4): same two tidy-ups as the session:destroyed handler
    setPendingModel((prev) => pendingModelAfterClose(prev, id, openSessionIdRef.current));
    markChatClosed(id); // WHY: a reused id (resume) must not bring back an old strip notice (review C2), and a late failure for a closed chat is ignored (review F6)
    // WHY here too: this is the path for a phone's confirmed close, the Moved Gate's Exit/Resume and a conversation that ended while the screen
    // was away - none of them runs the session:destroyed handler, and a resumed Antigravity chat reuses its id.
    forgetAgySide(id);
    dispatch({ type: 'SESSION_REMOVE', sessionId: id });
    // WHY: drop the gone session's file-pane entries too (they were never freed).
    dispatchArtifact({ type: 'SESSION_REMOVED', sessionId: id });
    clearMoved(id);
  }, [dispatch, dispatchArtifact, clearMoved]);
  // A conversation that ended while this screen was away: shown the way an ended one is (its pill goes away), never as "may be behind".
  useEffect(() => { goneRef.current = removeSessionLocally; }, [removeSessionLocally]);
  // R6-2: a phone's instant Close and mode chip; the computer's own window takes the old direct paths.
  const refillQuiet = useCallback((sid: string) => firstPages.refill(sid, { fresh: false }), [firstPages]);
  const { stripSessions, modePending, closeNow, cycleNativeNow, cycleClaudeNow } = usePhoneSessionActions({
    sessionId, sessions, setSessionId, removeSessionLocally, permissionModes, nativePermissionModes, setPermissionModes, setNativePermissionModes,
    validNativeModes: VALID_NATIVE_MODES, refill: refillQuiet,
  });
  useEffect(() => {
    // WHY: a remote reconnect has a NEW owner; the server already canceled
    // the old connection's attempt. Do not offer a retry with its stale ID.
    if (!isRemoteMode() || !pendingTab || (conversationStatus !== 'reconnecting' && conversationStatus !== 'restoring')) return;
    if (pendingRef.current?.close(pendingTab.tabId)) removeSessionLocally(pendingTab.tabId);
  }, [conversationStatus, pendingTab, removeSessionLocally]);

  // Notices raised by the resume list and the chat-moving screen (Destin, waiting-notice deck R-screen): they show ON that screen with
  // its own buttons, never in whichever chat is open behind it. With neither screen up (a deep link or a card started the resume)
  // there is no screen to show them on, so they float: a failure stays until closed, the rest time out as they always did.
  const [resumeNotice, setResumeNotice] = useState<ScreenNoticeData | null>(null);
  const [handoffNote, setHandoffNote] = useState<{ tabId: string; text: string } | null>(null);
  const resumeScreenOpenRef = useRef(false);
  const handleResumeRef = useRef<((...a: any[]) => Promise<boolean>) | null>(null);
  const raiseResumeNotice = useCallback((text: string, o: { tone?: 'warn' | 'error'; retry?: () => void; retryLabel?: string; stay?: boolean; durationMs?: number } = {}) => {
    if (resumeScreenOpenRef.current) { setResumeNotice({ text, tone: o.tone, retry: o.retry, retryLabel: o.retryLabel }); return; }
    if (o.stay) announce(text, { action: o.retry ? { label: o.retryLabel ?? 'Try again', onClick: o.retry } : undefined, untilClosed: true });
    else showRoutineToast({ message: text, durationMs: o.durationMs });
  }, []);
  // True only for an acknowledged launch; aborted/failed/stale/model-picker replies keep modal/row UI open.
  const handleResumeSession = useCallback(async (claudeSessionId: string, projectSlug: string, projectPath: string, resumeModel?: string, resumeDangerous?: boolean, launchInNewWindow?: boolean, provider?: string, nativeBinding?: ModelBinding & { effort?: string }, savedName?: string, recovering = false, askedAt?: ScreenPlace): Promise<boolean> => {
    const cwd = projectPath;

    // Native-harness resume. Task 6 / Destin's ruling: NEVER auto-launch a
    // binding — the resume-time model selector is ALWAYS the source of the
    // binding this resume launches on, on any device. Without one in hand yet,
    // open the pre-resume picker modal instead of creating with the (possibly
    // stale, possibly entirely absent on this device) header binding.
    if (provider === 'native' && !nativeBinding) {
      setPendingNativeBinding(null);
      setPendingNativeResume({ claudeSessionId, projectSlug, projectPath, launchInNewWindow, savedName });
      return false; // no claim or handoff while the model picker is open
    }
    const epoch = sessionEpochRef.current;
    // askedAt: a sign-in carries this on, and was pressed there. Only that sign-in hands it over, so any other click is a click of its own.
    const askedFrom = askedAt ?? placeNow(openSessionIdRef.current);
    reopeningRef.current.set(claudeSessionId, askedFrom);
    // A past chat on screen is the one being reopened: it stays until the answer, and the new session takes its place (adoptPast).
    if (pastTabRef.current?.chat.sessionId === claudeSessionId && !pastTabRef.current.resuming) {
      const next = { ...pastTabRef.current, resuming: true }; pastTabRef.current = next; setPastTab(next);
    }
    const resume = (args: ReturnType<typeof buildSessionCreateArgs<'claude' | 'native' | 'antigravity'>>) => runLeaseTakeoverGate({
      claudeSessionId,
      askTakeover: (...args) => epoch === sessionEpochRef.current ? askTakeover(...args) : Promise.resolve(false),
      onHandoff: async () => {
        if (epoch !== sessionEpochRef.current) return; // host changed while consent was pending
        if (!getCapabilities().liveHandoff) { // R4-1: capability (false only on the Android app's own runtime), was a two-flag guess
          raiseResumeNotice(LIVE_HANDOFF_UNAVAILABLE, { tone: 'warn' });
          return;
        }
        // WHY: explicit consent opens a read/draft tab immediately; only the
        // backend attempt may later create a writer. No legacy lease-force here.
        const attempt = pendingRef.current!;
        // WHY: only one transfer tab is supported; concurrent recovery must not
        // silently ignore consent or replace a transfer that may hold a draft.
        if (attempt.active) {
          raiseResumeNotice('Finish the current conversation transfer, then try reopening this one again.', { tone: 'warn', durationMs: 8000 });
          return;
        }
        // WHY refused here (was: native, else Claude): a live handoff admits only Claude Code and native conversations; an Antigravity chat must
        // never be handed off as a Claude one. Slice 5 (Mesh) decides cross-device Antigravity.
        if (args.provider === 'antigravity') { raiseResumeNotice(AGY_HANDOFF_UNAVAILABLE, { tone: 'warn' }); return; }
        const started = attempt.begin(claudeSessionId, args.provider, {
          ...args, provider: args.provider, resumeSessionId: claudeSessionId,
        }, projectSlug, savedName, launchInNewWindow);
        const tab = attempt.active as PendingTab | null;
        if (tab) {
          // WHY the reader's words go into the box here, unsent (code review F1, 2026-12-07): this tab is a
          // placeholder that gets a new id once the other device lets go, and only its draft moves across, so
          // a held auto-send would be lost. Taking a chat over is a deliberate step; the person sends it then.
          // Its unsent draft first, then the held message ahead of it: the order they were written in.
          const waiting = releaseFirstMessage(claudeSessionId);
          moveWords(pastTabId(claudeSessionId), tab.tabId);
          if (waiting) returnWords(tab.tabId, waiting);
          // The past tab this came from (if any) goes, bubble and all: its words wait in this tab's box instead.
          if (pastTabRef.current?.chat.sessionId === claudeSessionId) dropPastTabRef.current();
          setSessions((prev) => [...prev, { id: tab.tabId, name: tab.name, cwd: tab.cwd, provider: tab.provider }]);
          setSessionId(tab.tabId);
          placeDecidedRef.current = true;
          setViewModes((prev) => new Map(prev).set(tab.tabId, 'chat'));
          setInitializedSessions((prev) => new Set(prev).add(tab.tabId));
          setResumeRequested(false);
          setPendingNativeResume(null);
          if (!savedName) {
            // WHY: moved/deep-link entry points have no selected row; look up
            // its display name after opening the tab, never delay consent UI.
            void window.claude.session.browse().then((rows: any[]) => {
              const row = rows.find((entry) => entry.sessionId === claudeSessionId);
              if (typeof row?.name === 'string' && row.name.trim() && attempt.active?.tabId === tab.tabId) {
                attempt.rename(tab.tabId, row.name);
                setSessions((prev) => prev.map((s) => s.id === tab.tabId ? { ...s, name: row.name } : s));
              }
            }).catch(() => {});
          }
        }
        void started;
      },
      onWarn: (message) => raiseResumeNotice(message, { tone: 'warn', durationMs: 8000 }), // handoff-unconfirmed
      // WHY: creation and its claim are one backend operation, shared with remote.
      open: () => epoch === sessionEpochRef.current ? createWithAgyNotice(args) : Promise.reject(new Error('Stale session request')),
    }).then((info) => {
      if (epoch !== sessionEpochRef.current) return null;
      // WHY adopt on both doors: late created pushes must dedup even after recovery ends;
      // reused writers emit no announcement. Only this operation's reply decides its selection.
      const takeScreen = !!info && !leftSince(askedFrom, claudeSessionId, info.id);
      if (info && takeScreen) screenMoved(info.id);
      if (info) adoptPastRef.current(info, claudeSessionId);
      if (info) adoptCreatedSession(info, recovering, takeScreen);
      // A message sent from a past chat's tab on the phone goes out through this chat's box once it is ready (state/past-chat-reader.ts).
      if (info) claimFirstMessage(claudeSessionId, info.id);
      // "Try again" on the notice can open a built-in chat while its model picker is still up; the picker has nothing left to ask.
      if (info) setPendingNativeResume((p) => (p?.claudeSessionId === claudeSessionId ? null : p));
      return info;
    }).catch((err: unknown) => {
      if (epoch !== sessionEpochRef.current) return null;
      if (err instanceof AgyNoticeDeclined) return null; // the person's own Cancel: nothing opened, the words go back where they were (below)
      // WHY the coded copy first: an Antigravity resume failure names its code (not-installed, auth-required, no-saved-chat ...); the sentence says
      // only what that code proves. Anything else keeps the generic words.
      const agy = agyErrorCopy(err instanceof Error ? err.message : String(err ?? ''));
      // WHY stays + Try again (deck row resume-failed): a failed resume is something to act on, so it stays until closed, and
      // Try again runs the very same resume again (same conversation, model, window and name).
      const again = (at?: ScreenPlace) => {
        if (reopeningRef.current.has(claudeSessionId)) return; // already reopening: that one is enough, and carries its message
        void handleResumeRef.current?.(claudeSessionId, projectSlug, projectPath, resumeModel, resumeDangerous, launchInNewWindow, provider, nativeBinding, savedName, recovering, at);
      };
      // An Antigravity failure picks its own button: sign in (then this same resume), try again, or none (no-saved-chat can never succeed).
      if (agy) reportAgyFailure({ copy: agy, retry: () => again(), pressed: () => { const at = placeNow(openSessionIdRef.current); return () => again(at); }, onScreen: (text, action) => {
        if (!resumeScreenOpenRef.current) return false;
        raiseResumeNotice(text, { tone: 'error', stay: true, ...(action ? { retry: action.onClick, retryLabel: action.label } : {}) });
        return true;
      } }, claudeSessionId);
      else raiseResumeNotice("Couldn't resume this conversation.", { tone: 'error', stay: true, retry: () => again() });
      return null;
    }).then((info) => {
      // The ONE end of every reopening, whatever was reopened and from where. Not opened: the past chat has its words back.
      reopeningRef.current.delete(claudeSessionId);
      if (!info) giveBackPastMessageRef.current(claudeSessionId);
      // A session announced on the way and still running (the answer was lost) is an ordinary chat from here on.
      for (const [id, { conversation }] of [...unansweredRef.current]) if (conversation === claudeSessionId) {
        unansweredRef.current.delete(id);
        if (!info) void loadFirstPage(id);
      }
      return info;
    });
    if (provider === 'native') {
      const nativeSession = await resume(buildSessionCreateArgs({
        // WHY the constant: main's title feeder must be able to RECOGNIZE this
        // as a placeholder (shared/session-title.ts). A bare literal here is
        // what let it pass as a real title and block auto-titling on resume.
        name: RESUMING_NATIVE,
        cwd,
        runtime: 'native',
        resumeSessionId: claudeSessionId,
        binding: nativeBinding, // the selector's pick — becomes the live binding (native-session-host.ts resume() override)
      }));
      if (!nativeSession) return false; // user declined the handoff / retry
      // I1 fix (resume path): same invoke-result patch as createSession — the
      // session:created event seeded this entry with harnessId=undefined (resume
      // can't seed it synchronously), so the live pill would read "Assistant" for
      // a resumed Coder session. The returned SessionInfo carries the resolved id.
      if (nativeSession.harnessId) {
        setSessions((prev) => prev.map((s) => (s.id === nativeSession.id ? { ...s, harnessId: nativeSession.harnessId } : s)));
      }
      // A reused writer stays in its owner window; transferring from here
      // would create an empty window before ownership validation refuses it.
      if (launchInNewWindow && !nativeSession.reused) {
        (window as any).claude?.detach?.openDetached?.({ sessionId: nativeSession.id });
      }
      // Hydrate the chat view from disk — the most recent page only.
      void loadFirstPage(nativeSession.id);
      return true;
    }

    // Antigravity resume: no PTY, no model pick (the agent is Antigravity's own), no Claude flags. Main re-attaches through AgyManager (resume,
    // load, then re-seed from our saved copy) and answers with a coded error (shared/agy-errors.ts) that `resume` below turns into the notice.
    if (provider === 'antigravity') {
      // WHY before, not after: the resumed chat reuses its saved id, so anything still held under it belongs to an earlier open of it. Doing
      // it after would also wipe the commands/mode main pushes while the chat is being re-attached.
      // Not when that chat is already open here: resume then just returns the live one (`reused`) and its state is current.
      if (!sessionsRef.current.some((x) => x.id === claudeSessionId)) forgetAgySide(claudeSessionId);
      const agySession = await resume(buildSessionCreateArgs({
        name: RESUMING_NATIVE, // WHY: a placeholder main's title feeder recognises, so the chat is still auto-titled
        cwd,
        runtime: 'antigravity',
        resumeSessionId: claudeSessionId,
        // WHY (review fix): a family picked on the unopened chat's chip arrives as an 'antigravity' binding (pastResumeModel)
        // and goes to main as the chat's model (AgyManager.resume uses it over the saved one). Never `resumeModel`: the
        // Resume list fills that with a Claude alias even for an Antigravity row. The level picked there rides the same way.
        ...(nativeBinding?.providerId === 'antigravity' && nativeBinding.modelId ? { model: nativeBinding.modelId } : {}),
        ...(nativeBinding?.providerId === 'antigravity' && nativeBinding.effort ? { effort: nativeBinding.effort } : {}),
      }));
      if (!agySession) return false;
      if (launchInNewWindow && !agySession.reused) {
        (window as any).claude?.detach?.openDetached?.({ sessionId: agySession.id });
      }
      void loadFirstPage(agySession.id);
      return true;
    }

    // Only a model picked in a resume form is sent; with none, main reopens the conversation on its own (resume-model.ts).
    // WHY: guessing here (the open tab's model, else Sonnet) reopened Opus conversations on Sonnet.
    const m = resumeModel || undefined;

    // Pass --resume flag so Claude Code boots directly into the resumed session
    const newSession = await resume(buildSessionCreateArgs({
      name: RESUMING_CLAUDE, // see RESUMING_NATIVE above — different spelling, same contract
      cwd,
      runtime: 'claude',
      skipPermissions: resumeDangerous,
      resumeSessionId: claudeSessionId,
      model: m,
    }));
    if (!newSession) return false; // user declined the handoff / retry

    // As above, only a newly created writer can be detached from this window.
    if (launchInNewWindow && !newSession.reused) {
      (window as any).claude?.detach?.openDetached?.({ sessionId: newSession.id });
    }

    // Load the most recent page into the chat view. The transcript watcher does
    // not know this session yet (CC's hook reports the path moments later), so
    // pass the locator the page handler can resolve the file from.
    void loadFirstPage(newSession.id, { claudeSessionId, projectSlug });
    return true;
  }, [askTakeover, loadFirstPage, adoptCreatedSession, raiseResumeNotice, moveWords, returnWords]);
  handleResumeRef.current = handleResumeSession;

  // Cards deep in the chat tree ask for a resume by event — the same
  // deep-component→destination pattern as youcoded:open-library (~:397).
  // It has to live HERE rather than next to that listener: it closes over
  // handleResumeSession, a `const` declared just above, and referencing a
  // later const from an earlier point in the same function body throws
  // (temporal dead zone) — this is the earliest point after its declaration.
  // launchInNewWindow is passed undefined on purpose (spec
  // 2026-08-26-conversation-preview-header-design.md A2, Destin: "not new
  // 'window' just new tab in session") — chat-search Resume always opens a
  // tab, never the detached-window path SessionStrip/ResumeBrowser offer.
  useEffect(() => {
    const onResume = (e: Event) => {
      const d = (e as CustomEvent).detail as {
        claudeSessionId?: string; projectSlug?: string; projectPath?: string; provider?: string;
        model?: string; dangerous?: boolean; binding?: ModelBinding;
      };
      // The three fields SessionRefActions.requestResume always sends
      // (SessionDrawer's preview header sends the same shape). A detail
      // missing any of them can't be resumed — silently drop it rather than
      // calling handleResumeSession with a hole in its arguments.
      if (!d?.claudeSessionId || !d.projectSlug || !d.projectPath) return;
      // model / dangerous / binding arrive only from the preview header's
      // Resume popover (M-header). A search row's own Resume sends none of
      // them, and undefined here is what handleResumeSession already treated
      // as "use the session defaults" — so that path is unchanged.
      void handleResumeSession(d.claudeSessionId, d.projectSlug, d.projectPath, d.model, d.dangerous, undefined, d.provider, d.binding);
    };
    window.addEventListener('youcoded:resume-session', onResume);
    return () => window.removeEventListener('youcoded:resume-session', onResume);
  }, [handleResumeSession]);

  // A shell session has no chat side — no transcript, no model, nothing to show
  // in the chat pane — so its view is FORCED to the terminal here rather than
  // merely defaulted. Forcing (not seeding) is what makes the header's toggle
  // and the Ctrl+` shortcut unable to strand the user on an empty chat pane.
  const activeSessionProvider = sessionId ? sessions.find((s) => s.id === sessionId)?.provider : undefined;
  const isShellSession = activeSessionProvider === 'shell';
  // A past tab has no terminal until it is continued: always the chat.
  const currentViewMode = isShellSession ? 'terminal' : isPastTabId(sessionId) ? 'chat' : (sessionId ? (viewModes.get(sessionId) || 'chat') : 'chat');

  // Mirror the active view mode onto <html data-view-mode="..."> so CSS can
  // react to it. Needed on Android to hide the wallpaper layer over the native
  // terminal — the React-side bg div sits on top of the native TerminalView
  // and opaque wallpapers were blocking the terminal text from showing through.
  useEffect(() => {
    document.documentElement.dataset.viewMode = currentViewMode;
  }, [currentViewMode]);
  // Tells the notice store which chat's message area is on screen, so a red failure for any OTHER chat gets its dot in the list
  // (in terminal view the strip is hidden, so no chat counts as seen).
  // WHY the cover test (review, panel-covers-chat): a full-screen panel hides the strip, so the chat under it is not "seen".
  const chatCovered = activeView === 'marketplace' || activeView === 'library' || settingsOpen
    || artifactState.projectViewOpen || artifactState.pageViewOpen || artifactState.pagesViewOpen;
  useEffect(() => { setNoticeViewer('main', noticeViewerFor({ viewMode: currentViewMode, sessionId, covered: chatCovered })); }, [currentViewMode, sessionId, chatCovered]);
  // WHY (review F6): the list of open chats says which ids may show notices again after a close (a resumed chat reuses its id).
  useEffect(() => { markChatsOpen(sessions.map((s) => s.id)); }, [sessions]);

  // SWITCH MARKS (2026-10-05): tell the hitch recorder every time the active session changes, so it can time the switch
  // (state/switch-marks.ts, docs/hitch-recorder.md). WHY a LAYOUT effect: it runs in the same commit that makes the new pane the
  // visible one, i.e. before the browser's next frame — the recorder's "first frame" is counted from here. WHY here and not in the
  // callers: sessionId is set from ~15 places (pill, menu, keys, session created/closed, buddy, adoption); this is the one
  // place they all reach. It reads state only inside the effect body (no new subscription, no re-render); the first selection
  // (null -> a session) is remembered but not recorded, and no session at all ends a switch still in flight.
  const prevSwitchSessionRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const prev = prevSwitchSessionRef.current;
    prevSwitchSessionRef.current = sessionId;
    if (prev === sessionId) return;
    if (!sessionId) { announceNoSession(); return; }
    // `sessions` of THIS render, not sessionsRef (a passive effect refreshes that one later, so a just-created session would read stale).
    const provider = sessions.find((s: any) => s.id === sessionId)?.provider;
    announceSwitch({
      sessionId, record: prev !== null, viewMode: currentViewMode,
      kind: switchKindOf(provider),
      streaming: !!chatStore.getState().get(sessionId)?.isThinking,
      sessionCount: sessions.length,
    });
    // sessions/currentViewMode are read, not triggers: a chat/terminal toggle or a list change is not a session switch.
  }, [sessionId]);

  // Auto-dismiss: the hint has done its job the moment the user is back in chat.
  // Keyed on the view rather than on the toggle's own click so the keyboard
  // shortcut and a remote switch clear it too.
  useEffect(() => {
    if (currentViewMode === 'chat') setBackToChatHint(false);
  }, [currentViewMode]);

  const handleToggleView = useCallback(
    (mode: ViewMode) => {
      if (!sessionId) return;
      // A shell session is terminal-only. The header hides its toggle, but Ctrl+`
      // still lands here, so refuse rather than trust the callers.
      // WHY Antigravity only (not hasNoPty): an Antigravity chat has no terminal pane at all (an xterm mounted for nothing), while a native chat's
      // terminal view has always been reachable with Ctrl+` (SessionTerminal mounts it on first show). The header hides both toggles.
      const toggled = sessionsRef.current.find((x) => x.id === sessionId)?.provider;
      if (toggled === 'shell' || toggled === 'antigravity' || pendingRef.current?.active?.tabId === sessionId) return;
      setViewModes((prev) => new Map(prev).set(sessionId, mode));
      // Batch 2 (§5): no broadcast. This screen's switch is this screen's own —
      // the Android-only `switch-view` broadcast moved the desktop and every
      // other phone along with it (contract R4).
    },
    [sessionId],
  );

  // Ctrl+` toggles between chat and terminal view
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === '`') {
        e.preventDefault();
        handleToggleView(currentViewMode === 'chat' ? 'terminal' : 'chat');
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [handleToggleView, currentViewMode]);

  // ESC-passthrough: forward ESC to the active session's PTY when chat is
  // focused and no overlay consumed the event. Single \x1b byte — Claude Code
  // treats it as an interrupt. See
  // docs/archive/specs/2026-04-21-esc-chat-passthrough-design.md and
  // docs/PITFALLS.md -> "PTY Writes". Reactive state is read via a ref so the
  // listener isn't re-registered on every sessionId/viewMode change.
  const escPassthroughStateRef = useRef<{
    activeSessionId: string;
    viewMode: 'chat' | 'terminal';
    // Widened for the 'shell' provider (2026-09-05). ESC into a shell session is
    // correct — it reaches the PTY, which is what ESC does in any terminal.
    provider: SessionProvider | undefined;
  }>({ activeSessionId: '', viewMode: 'chat', provider: 'claude' });
  escPassthroughStateRef.current = {
    activeSessionId: sessionId ?? '',
    viewMode: currentViewMode,
    // Inlined (not currentSession, which is declared below) — this ref is
    // assigned during render before currentSession exists.
    provider: sessions.find((s) => s.id === sessionId)?.provider,
  };

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const s = escPassthroughStateRef.current;
      const forward = shouldForwardEscToPty({
        defaultPrevented: e.defaultPrevented,
        viewMode: s.viewMode,
        hasActiveSession: !!s.activeSessionId,
      });
      if (!forward) return;
      // Native sessions have no PTY — interrupt the in-process harness stream
      // directly. (native.interrupt is the provider-side equivalent of the ESC
      // byte; a raw \x1b would go nowhere.)
      // WHY a switch (was: native → interrupt, EVERYTHING ELSE → a Claude Escape): an Antigravity chat stops through
      // `session/cancel` (slice 2), and a shell has no assistant turn — neither may be sent Claude's Escape.
      switch (s.provider) {
        case 'native': window.claude.native.interrupt(s.activeSessionId); return;
        // WHY: Stop and popup dismissal keep the CLI's native Escape behavior, including running-tool cancellation.
        case 'claude': case undefined: stopClaudeTurn(s.activeSessionId); return;
        case 'shell': return; // the terminal view already forwards Escape to the shell itself
        // WHY the Stop button's own function: agy can take seconds to act, and the button then shows that Stop was heard. No watch
        // in an idle chat: there is nothing to show or to say about it.
        case 'antigravity': {
          const turn = turnWatchOf(chatStore, s.activeSessionId, s.provider);
          stopTurn({ sessionId: s.activeSessionId, provider: s.provider, turn: turn.running() ? turn : null });
          return;
        }
      }
    };
    // Bubble phase on purpose — EscCloseProvider owns capture phase, and we
    // need to read e.defaultPrevented AFTER capture-phase overlay handlers run.
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  // Ctrl+O toggles expand-all / collapse-all across every collapsible tool
  // card, tool group, and agent section in the chat view. The hook module
  // persists the current mode so child ToolCards that mount AFTER the
  // shortcut fires (e.g. inside a tool group that just opened) read the mode
  // via getInitialExpanded() and come up in the right state. Terminal view
  // ignores the shortcut so the keystroke passes to the PTY.
  const viewModeRef = useRef(currentViewMode);
  viewModeRef.current = currentViewMode;
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.shiftKey || e.altKey) return;
      if (e.key !== 'o' && e.key !== 'O') return;
      if (viewModeRef.current !== 'chat') return;
      e.preventDefault();
      if (isInExpandAllMode()) {
        broadcastCollapseAll();
      } else {
        broadcastExpandAll();
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, []);

  // A past chat's tab stands in as the current chat for the screen around it (its folder, provider, name).
  // WHY the antigravity pick too (review fix): the chip and picker read `model`, so a family picked on an unopened
  // Antigravity chat shows at once, as a built-in pick does; it is then used when the chat is continued.
  const currentSession: any = sessions.find((s) => s.id === sessionId)
    ?? (pastTab && sessionId === pastTab.tabId ? { id: pastTab.tabId, name: pastTab.chat.name, cwd: pastTab.chat.projectPath, provider: pastTab.chat.provider, model: (pastPick?.tabId === pastTab.tabId && (pastPick.choice.runtime === 'native' || pastPick.choice.runtime === 'antigravity') ? pastPick.choice.modelId : undefined) ?? pastTab.chat.lastUsedModel?.modelId } : undefined);
  modelPickerProviderRef.current = currentSession?.provider;
  // A request made for one chat never carries over to another (a switch to a Claude tab must not open what an Antigravity chat could not).
  useEffect(() => { setModelPickerOpenRaw(false); }, [sessionId]);
  // The header names the past tab like any chat (its lists leave it out: SessionStrip, HeaderBar lights).
  const headerSessions = useMemo(() => (pastTab ? [...stripSessions, { id: pastTab.tabId, name: pastTab.chat.name, cwd: pastTab.chat.projectPath, provider: pastTab.chat.provider }] : stripSessions), [stripSessions, pastTab]);
  const canBypass = currentSession?.skipPermissions ?? false;
  // Native sessions: permission modes are a harness policy (Phase 2), not a
  // PTY shift+tab cycle — hide the badge + cycle affordance for them.
  const isNativeSession = currentSession?.provider === 'native';
  // Sign in with ChatGPT (2026-09-04): which provider the bound model runs on,
  // and what to offer when its plan window runs out (the plan-limit card).
  const activeProviderType = useModelProviderType(
    isNativeSession ? currentSession?.model : null,
    isNativeSession ? currentSession?.providerType : null,
  );
  const onChatGptPlan = activeProviderType === 'chatgpt';
  // What the StatusBar model chip renders — see model-chip.ts for why native
  // sessions bypass the Claude Code alias matcher entirely.
  const isPendingTab = String(sessionId).startsWith('pending-handoff:');
  const modelChip = useMemo(() => modelChipFor(currentSession, currentModel), [currentSession, currentModel]);
  // Native StatusBar chips (Plan C Task 12): the active native session's
  // most-recent completed-turn usage. MERGE RECONCILIATION — this was originally
  // a useMemo over `chatStateMap`, but AppInner perf tranche 1 replaced that
  // reactive value with `chatStateMapRef` (a ref fed by a store subscription), so
  // the memo no longer compiles and a ref would never re-render the chips. It is
  // re-expressed here as a cached store selector, mirroring useActiveSessionModel.
  const nativeStatusUsage = useNativeSessionUsage(isNativeSession ? sessionId : null);
  // Set by a /compact or /clear, which rewrite history without running a turn —
  // so the usage above stays at its PRE-rewrite reading until the next message.
  // selectNativeStatusChips prefers this; the next turn-complete clears it.
  const nativeContextOverride = useNativeContextOverride(isNativeSession ? sessionId : null);
  // The CURRENT model's window (re-pushed on a swap), not the last turn's — see
  // nativeContextWindow in usage-snapshot.ts.
  const nativeContextWindow = useNativeContextWindow(isNativeSession ? sessionId : null);
  const nativeContextSize = useNativeContextSize(isNativeSession ? sessionId : null);
  const nativeEffort = useNativeEffort(isNativeSession ? sessionId : null);
  // NOT gated on isNativeSession — CC turns carry usage too (the transcript
  // watcher stamps it), and the reuse chip serves both runtimes.
  const turnsWithUsage = useTurnsWithUsage(sessionId);
  // Session-so-far totals for the bar's token / cost / code-change chips.
  //
  // Fix (2026-09-03): this used to be gated on isNativeSession, with the note
  // "Null for CC sessions, which take those numbers from the statusline". The
  // statusline cannot supply them: `context_window.total_input_tokens` and
  // `total_output_tokens` describe the CURRENT REQUEST, not the session (the
  // shipped CLI builds that whole object from one usage record — see
  // hook-scripts/statusline.sh), which is why a 42-hour session's Out: chip read
  // 713. Claude Code turns DO accumulate into session.totals — the reducer says
  // so at TRANSCRIPT_TURN_COMPLETE — and now that the transcript watcher sums
  // every request of a turn rather than only its last one, those totals are
  // real. Ungated, so In:/Out:/Cached:/Reuse mean "this session so far" on both
  // runtimes, which is what their shared labels have always claimed.
  const sessionTotals = useNativeSessionTotals(sessionId);
  // A session with no map entry at all (a gap in the seeding paths above) reads
  // as 'unknown', not 'normal' — 'normal' would claim a specific, possibly wrong
  // permission posture instead of admitting YouCoded hasn't determined it yet.
  const currentPermissionMode: PermissionMode | 'unknown' = sessionId ? (permissionModes.get(sessionId) ?? 'unknown') : 'normal';
  // WHY no "unconfirmed" grace any more (2026-11-09 final review F-7): the host now TELLS Claude Code which mode to
  // start in (main/claude-start-mode.ts), so the seeded mode is a fact and the badge shows from the first moment.
  // It used to be a guess ('normal'), hidden for six seconds until the terminal confirmed or corrected it.
  // Native mode defaults to 'ask' only for the brief window before the async
  // getPermissionMode() call above resolves (mirrors NativeSessionHost's real
  // starting mode) — once it resolves, the map always holds either the real
  // mode or the explicit 'unknown' sentinel, never a guess.
  const currentNativeMode: NativePermissionMode | 'unknown' = sessionId ? (nativePermissionModes.get(sessionId) ?? 'ask') : 'ask';

  // Native permission chip: cycle ask → auto-edit → full-auto → ask via the
  // Task 12 IPC (NOT a PTY Shift+Tab — native sessions have no PTY). The IPC
  // returns the APPLIED mode, which is authoritative — state updates from the
  // return value, not the optimistic `next` (no screen-scrape correction path).
  // First-time warnings (Destin, 2026-09-10): the first time Skip permissions
  // or Full auto is switched on, and the first session on a small model, a
  // plain explainer with an "I understand" checkbox for the two dangerous
  // ones. `gate(proceed)` runs proceed at once when already acknowledged.
  // The session strip and the Resume browser carry their own gates; these
  // three cover the welcome form and the status-bar chip.
  const { gate: gateSkip, dialog: skipWarning } = useFirstTimeGate('skip-permissions');
  const { gate: gateSmallModel, dialog: smallModelWarning } = useFirstTimeGate('small-model');
  const { gate: gateFullAuto, dialog: fullAutoWarning } = useFirstTimeGate('full-auto');
  const { cycle: cycleAgyMode, gate: gateAgyAuto, dialog: agyAutoWarning } = useAgyModeCycle(sessionId);

  const cycleNativePermission = useCallback(async () => {
    if (!sessionId) return;
    const cycle: NativePermissionMode[] = ['ask', 'auto-edit', 'full-auto'];
    // currentNativeMode may be 'unknown' — indexOf then legitimately returns -1,
    // which wraps to index 0 below, so cycling from an unknown state starts fresh.
    const idx = cycle.indexOf(currentNativeMode as NativePermissionMode);
    const next = cycle[(idx + 1) % cycle.length];
    const apply = async () => {
    if (cycleNativeNow(sessionId, currentNativeMode, next)) return;   // R6-2: a phone draws the new mode at once (hooks/usePhoneSessionActions.ts)
    try {
      const applied = await window.claude.native.setPermissionMode(sessionId, next);
      // Validate before storing: the normal path returns a bare mode string, but
      // the remote path converts a host throw into a resolved {ok:false,...}
      // object (remote-shim). Storing that would corrupt the chip's
      // PERMISSION_DISPLAY lookup — leave state unchanged on anything unexpected.
      const VALID: NativePermissionMode[] = ['ask', 'auto-edit', 'full-auto'];
      if (VALID.includes(applied as NativePermissionMode)) {
        setNativePermissionModes((prev) => new Map(prev).set(sessionId, applied as NativePermissionMode));
      } else {
        console.error('Native permission mode not applied:', applied);
      }
    } catch (err) {
      // A rejected invoke means an unknown-mode wiring bug in the host — leave
      // the chip on its current (unchanged) mode rather than lying about state.
      console.error('Failed to set native permission mode:', err);
    }
    };
    // Cycling INTO Full auto is switching it on: the first time, the warning.
    if (next === 'full-auto') { gateFullAuto(() => { void apply(); }); return; }
    await apply();
  }, [sessionId, currentNativeMode, gateFullAuto, cycleNativeNow]);

  // Shift+Tab cycles permission mode in chat view
  // (In terminal view, the raw escape code reaches the PTY directly)
  const cyclePermissionRef = useRef<(() => void) | null>(null);
  const cyclePermission = useCallback(() => {
    if (!sessionId) return;
    // 'auto' is plan-gated by Anthropic — only included in the optimistic cycle
    // when the active session is on Opus 4.7 1M (the only model in our
    // ModelAlias union that has access). On other models, CC's Shift+Tab won't
    // surface auto, so showing it would create a click-but-nothing-happens
    // state. The PTY watcher above corrects mismatches within ~1 tick anyway.
    // A shell session has no permission modes to cycle, and the write below is a
    // RAW sendInput that bypasses guardedPtySend/canPtySend entirely — its only
    // other shield is isTypingTarget, which is false whenever xterm does not
    // hold focus. Open Run in terminal, click the header pill, press Shift+Tab,
    // and the app types \x1b[Z at the user's own prompt. Inert on a default
    // bash/zsh/fish, but a bound shift-tab (oh-my-zsh reverse-menu-complete,
    // fish complete-and-search) edits the line they are about to run. This is
    // the guard that makes pty-input-gate's "exactly once, at creation, and
    // never again" true.
    if (sessionsRef.current.find((x) => x.id === sessionId)?.provider === 'shell') return;
    // Antigravity's modes are its own and are set through its process, not a terminal key (state/agy-mode.ts).
    if (sessionsRef.current.find((x) => x.id === sessionId)?.provider === 'antigravity') { cycleAgyMode(sessionId); return; }
    // WHY isClaudeCode: only Claude Code cycles modes by Shift+Tab into a PTY. A native chat has no PTY; without
    // this the optimistic mode state is written and \x1b[Z is sent to a session with nothing to read it.
    if (!isClaudeCode(sessionsRef.current.find((x) => x.id === sessionId)?.provider)) return;
    // An unreported Claude Code pop-up has the keyboard (review F5): Shift+Tab
    // would go to it, and the optimistic chip would show a mode never applied.
    // Hook-reported cards keep today's behaviour, so only the screen verdict.
    const block = sendBlock(chatStateMapRef.current.get(sessionId), sessionId);
    if (block?.kind === 'screen') { showBlockedSend(sessionId, block); return; }
    const canAuto = currentModel === 'opus[1m]';
    const cycle: PermissionMode[] = [
      'normal',
      'auto-accept',
      'plan',
      ...(canAuto ? ['auto' as PermissionMode] : []),
      ...(canBypass ? ['bypass' as PermissionMode] : []),
    ];
    // currentPermissionMode may be 'unknown' — indexOf then legitimately returns
    // -1, which wraps to index 0 below, so cycling from an unknown state starts fresh.
    const idx = cycle.indexOf(currentPermissionMode as PermissionMode);
    const next = cycle[(idx + 1) % cycle.length];
    const apply = () => {
      if (cycleClaudeNow(sessionId, currentPermissionMode, next)) return;
      setPermissionModes((prev) => new Map(prev).set(sessionId, next));
      // Send Shift+Tab to the PTY to cycle Claude Code's permission mode
      window.claude.session.sendInput(sessionId, '\x1b[Z');
    };
    // 'bypass' IS Skip permissions, reached by cycling: the first time, the
    // same warning the form's toggle shows.
    if (next === 'bypass') { gateSkip(apply); return; }
    apply();
  }, [sessionId, canBypass, currentPermissionMode, currentModel, gateSkip, cycleClaudeNow, cycleAgyMode, showBlockedSend]);
  cyclePermissionRef.current = cyclePermission;

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Shift+Tab inside a text editor means OUTDENT — this capture-phase
      // handler would otherwise steal it and cycle the session's permission
      // mode from inside the CodeMirror editor (spec §12.6).
      if (isTypingTarget(e.target as Element)) return;
      if (e.shiftKey && e.key === 'Tab') {
        e.preventDefault();
        cyclePermissionRef.current?.();
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, []);

  // No "trust gate = initialized" shortcut (removed 2026-09-24): it switched the
  // startup safety net off for every dialog after trust. The cover steps aside
  // for any waiting prompt card; the first real hook event marks the start.
  const pendingPromptActive = usePendingPromptActive(sessionId);

  // A past tab has nothing to start until its first Send (state/past-chat-reader.ts), so its box is ready.
  const sessionInitialized = sessionId ? (initializedSessions.has(sessionId) || isPastTabId(sessionId)) : true;
  // Plan 2b Moved Gate: when the active session was taken over by another device,
  // its info lives here and we render <MovedGate> over the content instead of the
  // (now-dead) chat/terminal view.
  const movedGate = sessionId ? movedSessions.get(sessionId) : undefined;

  // The init warning's button is a one-way door: switching to terminal view also
  // hides the overlay that named the toggle. This coach mark is the way back.
  const [backToChatHint, setBackToChatHint] = useState(false);

  // ── First-run guide ──────────────────────────────────────────────────────
  // The welcome screen's first-time version (deck 2026-09-10, Q-8): with no
  // session open AND nothing to resume, the screen says "Start your first
  // session" and opens the form itself; Resume is hidden because it would list
  // nothing. `null` = not asked yet, which keeps Resume visible — a second,
  // synced device may have sessions this device has not pulled yet, so the
  // unknown state errs toward showing the button.
  useOnRemoteReconnect(() => setResumeProbe((n) => n + 1));
  // WHY the phone opens on the last chat (Destin, 2026-12-09, phone start-screen deck: "i actually just want to always
  // have the app open with the last-used session in focus. the only way to create a new session or resume would be to
  // open the menu. the only exception would be the first-ever app launch"): in the phone layout, with no chat open and
  // no past chat showing, the newest past chat opens the way the menu's Previous sessions opens one (read now, restarted
  // only by a send; deck Q-5). After a close it is the chat used before the one just closed (deck Q-6), so that one is
  // skipped. No past chats at all keeps the first-time screen; a failed question keeps today's screen as the fallback.
  const phoneLayout = usePhoneLayout();
  // A place opened from Games' tile row (or anywhere) replaces the full-screen Games, as places replace each other.
  // WHY here, not beside the Games layer below: that code runs after the first-run early returns, and a hook there
  // changed the hook count between renders (React error 310).
  const placeOpen = artifactState.projectViewOpen || artifactState.pageViewOpen;
  useEffect(() => { if (phoneLayout && placeOpen && gameState.panelOpen) gameDispatch({ type: 'TOGGLE_PANEL' }); }, [phoneLayout, placeOpen]); // eslint-disable-line react-hooks/exhaustive-deps
  // The phone's tab bar (components/header/phone-tabs.ts): close every other screen and open the chosen one in the same
  // render, so no frame shows the chat between them. Registered above the first-run returns (hooks must not move).
  const gamesOpenRef = useRef(gameState.panelOpen);
  gamesOpenRef.current = gameState.panelOpen;
  useEffect(() => registerPhoneNav((d) => {
    if (d !== 'sessions') closePhoneMenuNow();
    if (d !== 'settings') { setSettingsOpen(false); setSyncAutoOpen(false); setProvidersAutoOpen(false); setSpecialistsAutoOpen(false); }
    if (d !== 'games' && gamesOpenRef.current) gameDispatch({ type: 'TOGGLE_PANEL' });
    // WHY (Destin's iPhone, 2026-12-13: Marketplace "gets stuck on top ... i cant easily switch back to sessions or other
    // tabs"): the tab bar opened the Marketplace but no other tab ever closed it, so it stayed over every other screen.
    if (d !== 'marketplace') setActiveView((v) => (v === 'marketplace' || v === 'library' ? 'chat' : v));
    if (d === 'chat' || d === 'sessions' || d === 'settings' || d === 'games' || d === 'marketplace') { dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' }); dispatchArtifact({ type: 'PAGE_VIEW_CLOSED' }); }
    if (d === 'chat') return; // everything is closed: the chat is what is left
    // No chat yet: the first-session screen IS the Sessions tab (phone-first-session.tsx); the menu needs a chat.
    if (d === 'sessions') { if (!phoneNoChatYet()) openPhoneMenuSoon(); }
    else if (d === 'settings') setSettingsOpen(true);
    else if (d === 'games') { if (!gamesOpenRef.current) gameDispatch({ type: 'TOGGLE_PANEL' }); }
    else if (d === 'projects') dispatchArtifact({ type: 'PROJECT_VIEW_OPENED' });
    else if (d === 'pages') dispatchArtifact({ type: 'PAGE_VIEW_OPENED' });
    // The Marketplace tab, where it stands in for Pages (OverflowMenu ScreenMenuFooter): the discovery page, no type
    // chip, the same as the command drawer's way in.
    else if (d === 'marketplace') { setMarketplaceInitialType(undefined); setActiveView('marketplace'); }
    else dispatchArtifact({ type: 'PAGE_OPENED', pageId: d.page, focus: true });
  }), [dispatchArtifact, gameDispatch]);
  phoneLayoutRef.current = phoneLayout;
  // Swipe a phone screen (Settings, Projects, Pages, a page, Games) away to the left, back to the chat.
  usePhonePlaceSwipe(phoneLayout);
  // 'none': nothing to open (no past chats, only the one just closed, or the question failed), so the page shows.
  const [phoneLastChat, setPhoneLastChat] = useState<'idle' | 'asking' | 'opened' | 'none'>('idle');
  useEffect(() => {
    if (isFirstRun !== false || sessions.length > 0) return;
    // Wait for the open chats to arrive (a phone browser learns them from the computer), else this would open a past
    // chat in front of a running one.
    const opensLast = phoneLayout && !pastTab && sessionListLoaded && !remoteCatchingUp;
    if (opensLast) setPhoneLastChat('asking');
    let alive = true;
    Promise.resolve()
      .then(() => (window as any).claude?.session?.browse?.() as Promise<unknown[]> | undefined)
      // Anything that is not a list is not an answer either: an older or remote host that
      // replied with an object must not be read as "you have no past conversations".
      .then((list) => {
        if (!alive) return;
        setHasResumable(Array.isArray(list) ? list.length > 0 : null);
        if (opensLast && Array.isArray(list)) {
          const closed = lastClosedRef.current;
          const rows = (list as (PastChat & { lastModified?: number })[])
            .filter((r) => !pastSkipRef.current.has(r.sessionId) && (!closed || (r.sessionId !== closed.id && (!closed.name || r.name !== closed.name))))
            .sort((x, y) => (y.lastModified ?? 0) - (x.lastModified ?? 0));
          // Quietly: the menu stays as it is (open after a close from it, deck Q-6; closed at launch).
          if (rows[0]) openPastChat(rows[0], { keepMenu: true });
          setPhoneLastChat(rows[0] ? 'opened' : 'none');
          // After a close (always from the menu on a phone) the menu comes back over the chat that took its place.
          if (rows[0] && closed) { lastClosedRef.current = null; openPhoneMenuSoon(); }
        }
      })
      // A failed question is unknown, never "none" (Destin, 2026-09-11: the phone sometimes
      // opened on "Start your first session"). Unknown keeps the everyday screen AND keeps
      // Resume offered; the reconnect above asks again.
      .catch(() => { if (alive) { setHasResumable(null); if (opensLast) setPhoneLastChat('none'); } });
    return () => { alive = false; };
  }, [isFirstRun, sessions.length, resumeRequested, resumeProbe, phoneLayout, !!pastTab, sessionListLoaded, remoteCatchingUp]); // eslint-disable-line react-hooks/exhaustive-deps
  // While the phone is about to open the last chat, the start page stays blank rather than flashing No active session.
  const phoneOpeningLastChat = phoneLayout && sessions.length === 0 && !pastTab && phoneLastChat !== 'none';
  const firstTimeWelcome = showFirstRunWelcome({ sessionCount: sessions.length, hasResumable, sessionListLoaded });
  // The phone apps' first session opens in the Sessions tab's look (components/header/phone-first-session.tsx).
  // WHY also when past chats exist or the question failed (phone sweep 2026-12-17, sessions fixer): the desktop's "No active
  // session" screen and its Starting / Couldn't-start strips must never show on a phone. Whenever a phone has no chat and
  // is not about to open one, this screen is the page — after Create, after a failed start, after closing the last chat,
  // and when the past-chats lookup failed — instead of only when the lookup said "none".
  const phoneNoChat = phoneShowsNewChatScreen({ inPhoneApp: inPhoneApp(), sessionCount: sessions.length, sessionListLoaded, pastChatOpen: !!pastTab, catchingUp: remoteCatchingUp, openingLastChat: phoneOpeningLastChat });
  const phoneFirstSession = inPhoneApp() && (firstTimeWelcome || phoneNoChat);
  // A phone waiting on the past-chats lookup shows blank; past 1.5 s that reads as frozen (the lookup can take 30 s), so say what it is doing.
  const [phoneWaitSlow, setPhoneWaitSlow] = useState(false);
  const phoneWaiting = inPhoneApp() && sessions.length === 0 && !pastTab && !remoteCatchingUp && !phoneNoChat;
  useEffect(() => {
    if (!phoneWaiting) { setPhoneWaitSlow(false); return; }
    const t = setTimeout(() => setPhoneWaitSlow(true), 1500);
    return () => clearTimeout(t);
  }, [phoneWaiting]);
  useEffect(() => { setPhoneNoChatYet(phoneFirstSession); }, [phoneFirstSession]);

  // One opener for the welcome form, shared by the New session button, the
  // first-time auto-open and the tour, so the defaults it loads cannot drift.
  const openWelcomeForm = useCallback(() => {
    // WHY "No folder" on a phone's first session (Destin, 2026-12-13: "project folder should be pre-filled with 'no
    // folder' on first launch"): a new phone has no project yet, and "Select folder…" was a step before anything else.
    setWelcomeCwd(sessionDefaults.projectFolder || (phoneFirstSession ? NO_FOLDER_CWD : ''));
    setWelcomeDangerous(sessionDefaults.skipPermissions || false);
    setWelcomeModel(sessionDefaults.model || 'sonnet');
    // The saved default, whatever provider it names. Routed through the
    // picker's own setter so a ChatGPT or local default moves the engine with
    // it — setWelcomeModel alone only ever moved the Claude alias (contract R5).
    if (sessionDefaults.startModel) applyWelcomeModelChoice(sessionDefaults.startModel);
    // usePreset re-arms the heuristic itself on the welcomeFormOpen false→true
    // edge — no manual touched reset needed here.
    setWelcomeFormOpen(true);
  }, [sessionDefaults, phoneFirstSession]); // eslint-disable-line react-hooks/exhaustive-deps
  // ── Welcome back (design 2026-09-24) ─────────────────────────────────────
  // Asked ONCE per launch, strip empty, not while a phone catches up, and only
  // in the LEADER window (remote/Android never — S-phone; a non-leader WAITS).
  const [welcomeBackIds, setWelcomeBackIds] = useState<string[] | null>(null);
  const welcomeBackSkipIds = useRef<ReadonlySet<string>>(new Set()); // ran with Skip permissions on at close
  const welcomeBackAsked = useRef(false);
  useEffect(() => {
    if (welcomeBackAsked.current || isFirstRun !== false || !sessionListLoaded || remoteCatchingUp) return;
    if (!(myWindowId != null && leaderWindowId !== -1) && getCapabilities().nativeWindows) return; // leader not yet known
    if (!getCapabilities().nativeWindows || !isLeader) { welcomeBackAsked.current = true; return; } // R4-1: only a screen with its own windows has a leader window
    welcomeBackAsked.current = true;
    if (sessions.length > 0) return;
    let alive = true;
    void fetchReopenList().then((rows) => { if (!alive || rows.length === 0) return;
      welcomeBackSkipIds.current = new Set(rows.filter((r) => r.skipPermissions).map((r) => r.id)); setWelcomeBackIds(rows.map((r) => r.id)); });
    return () => { alive = false; };
  }, [isFirstRun, sessionListLoaded, remoteCatchingUp, sessions.length, myWindowId, leaderWindowId, isLeader]);
  const welcomeBackDone = useCallback(() => {
    setWelcomeBackIds((ids) => { if (ids) void forgetReopenList(ids); return null; });
  }, []);
  // WHY concurrent: independent admission/history must not wait for a slow startup or lease query.
  // Ownership still asks consent; native rows with unavailable models stay for a manual pick.
  const welcomeBackResumeMany = useCallback(async (rows: PastSession[]): Promise<{ launched: string[]; needModel: string[] }> => {
    const epoch = sessionEpochRef.current;
    const [providers, catalog] = await Promise.all([
      window.claude.providers.list(),
      window.claude.providers.catalog(),
    ]).catch(() => [[], []] as [any[], any[]]);
    if (epoch !== sessionEpochRef.current) return { launched: [], needModel: [] };
    recoveryBatchRef.current = true;
    const results = await Promise.all(rows.map(async (r) => {
      let binding: ModelBinding | undefined;
      if (r.provider === 'native') {
        binding = resolveNativeBinding(r.lastUsedModel, providers as any[], catalog as any[]) ?? undefined;
        // Reported, so the screen can say WHY this row stayed (UX review 2, U2).
        if (!binding) return 'need-model';
      }
      const ok = await handleResumeSession(
        r.sessionId, r.projectSlug, r.projectPath,
        undefined, // no picker here: main reopens it on its transcript's model, never a record a helper overwrote (resume-model.ts)
        // WHY per session, never the app-wide default: this screen has no Skip permissions
        // switch, so each session returns as it was at close (Destin, 2026-10-23: always-off
        // dropped it), and the default can't turn approvals off unseen on the others.
        welcomeBackSkipIds.current.has(r.sessionId), false, r.provider, binding, r.name, true,
      );
      return ok ? 'launched' : 'failed';
    })).finally(() => { recoveryBatchRef.current = false; });
    // Promise.all keeps input order even when startups finish out of order.
    return {
      launched: rows.filter((_, i) => results[i] === 'launched').map((r) => r.sessionId),
      needModel: rows.filter((_, i) => results[i] === 'need-model').map((r) => r.sessionId),
    };
  }, [handleResumeSession]);
  const welcomeBackMode = useMemo(() => (welcomeBackIds && welcomeBackIds.length > 0
    ? { ids: welcomeBackIds, onResumeMany: welcomeBackResumeMany, onDone: welcomeBackDone }
    : undefined), [welcomeBackIds, welcomeBackResumeMany, welcomeBackDone]);
  resumeScreenOpenRef.current = resumeRequested || !!welcomeBackMode;
  useEffect(() => countTyping(() => resumeScreenOpenRef.current), []);
  // A past chat's waiting message, for a chat that opened without taking the screen. The one on screen sends its own (InputBar).
  const waitingTabs = useTabsWithWaitingMessage();
  useEffect(() => {
    for (const tabId of waitingTabs.split('\n')) {
      const s = sessions.find((x) => x.id === tabId);
      if (!s || tabId === sessionId || !initializedSessions.has(tabId)) continue;
      sendWaitingOffScreen({ tabId, provider: s.provider, session: chatStateMapRef.current.get(tabId), dispatch, toast: (m) => setToast(m), giveBack: (m) => returnWords(tabId, m) });
    }
  }, [waitingTabs, sessions, sessionId, initializedSessions, dispatch, returnWords]);
  // A notice belongs to the screen it was raised on: closing the list takes it away (the next open starts clean).
  useEffect(() => { if (!resumeRequested && !welcomeBackMode) setResumeNotice(null); }, [resumeRequested, welcomeBackMode]);

  // The in-app quit warning (Welcome back S-dialog, design §4). Main asks
  // when a window that still owns sessions is closed; the answer says whether
  // to close and whether those sessions come back next launch. `requestId`
  // round-trips on the answer so main can match it to the right pending
  // request (a second window closing at the same time gets its own).
  // `reason: 'update'` (#183): Restart to update raises the same prompt with restart wording.
  const [quitPrompt, setQuitPrompt] = useState<{ requestId: string; sessions: number; reason?: 'update' } | null>(null);
  useEffect(() => {
    const api = (window.claude as any).window;
    return api?.onCloseRequest?.((req: { requestId: string; sessions: number; reason?: 'update' }) => setQuitPrompt(req)) ?? undefined;
  }, []);
  useEffect(() => {
    // Whole-app quit wins over a pending prompt (design §4 step 5): main
    // pushes this when shutdownApp() settles a request this window was still
    // waiting on, so the dialog does not sit open describing a window that is
    // already closing. Matched by requestId — an unrelated push (there is
    // only ever one prompt per window, but belt-and-suspenders costs nothing)
    // must not clear a DIFFERENT, still-live prompt.
    const api = (window.claude as any).window;
    return api?.onCloseRequestCancelled?.((payload: { requestId: string }) => {
      setQuitPrompt((cur) => (cur && cur.requestId === payload.requestId ? null : cur));
    }) ?? undefined;
  }, []);
  const answerClose = useCallback((answer: { close: boolean; reopen?: boolean }) => {
    setQuitPrompt((cur) => {
      if (cur) (window.claude as any).window?.answerClose?.({ requestId: cur.requestId, ...answer });
      return null;
    });
  }, []);

  const autoOpenedWelcome = useRef(false);
  // WHY reopened at once on a phone: its first-chat screen IS the form, so closing it after Create (above) must not leave the
  // phone on the desktop's New session / Resume buttons if the start then fails. The form's own hooks key off welcomeFormOpen.
  useEffect(() => { if (phoneFirstSession && !welcomeFormOpen) setWelcomeFormOpen(true); }, [phoneFirstSession, welcomeFormOpen]);
  useEffect(() => {
    // Not while a phone is still catching up: the screen it would open over is about to fill
    // with real conversations, and this effect only ever fires once.
    if (remoteCatchingUp) return;
    if ((firstTimeWelcome || phoneFirstSession) && !autoOpenedWelcome.current) { autoOpenedWelcome.current = true; openWelcomeForm(); }
  }, [firstTimeWelcome, phoneFirstSession, openWelcomeForm, remoteCatchingUp]);

  // What each tour stop's screen means in THIS app. The tour names screens
  // (guide-stops.ts); only App knows the state that opens them, so the mapping
  // lives here and reuses the exact setters every button already uses.
  const lastGuideScreen = useRef<GuideScreen | null>(null);
  const openGuideScreen = useCallback((screen: GuideScreen) => {
    // Two stops in a row on the same screen (Projects, then Files) keep it
    // open instead of closing and reopening it between them (UX tester, U6).
    const previous = lastGuideScreen.current;
    lastGuideScreen.current = screen;
    if (previous === screen) return;
    const closeAll = () => {
      setSettingsOpen(false); setProvidersAutoOpen(false); setResumeRequested(false);
      dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' });
      dispatchArtifact({ type: 'PAGE_VIEW_CLOSED' });
      setActiveView('chat');
      // The drawer's own dialogs (Assistant settings, Appearance, Help) keep
      // their open state across the drawer closing; tell them to close too.
      requestGuideReset();
    };
    switch (screen) {
      case 'welcome': closeAll(); break;
      case 'welcome-form': closeAll(); if (sessions.length === 0 && !welcomeFormOpen) openWelcomeForm(); break;
      case 'projects': closeAll(); dispatchArtifact({ type: 'PROJECT_VIEW_OPENED' }); break;
      case 'settings:cloud': closeAll(); setProvidersAutoOpen(true); setSettingsOpen(true); break;
      // Appearance and Help are dialogs the settings drawer opens from a row,
      // with no auto-open prop of their own. The tour presses the real row
      // once the drawer has slid in (its transition is ~300ms), so what opens
      // is exactly what a person's own press opens.
      case 'settings:appearance':
      case 'settings:help': {
        closeAll(); setSettingsOpen(true);
        const row = screen === 'settings:help' ? 'help' : 'appearance';
        setTimeout(() => findGuideAnchor(row)?.querySelector('button')?.click(), 350);
        break;
      }
    }
  }, [sessions.length, welcomeFormOpen, openWelcomeForm]);
  // Three tip moments App itself owns (the rest fire from the screen they are
  // about — SessionDrawer, CloseSessionPrompt, ModelPicker, ErrorState):
  // Resume, when there is a session to pick up and none is open; the floater,
  // on the third launch of a desktop; themes, the first time Settings opens a
  // day or more after the tour. triggerTip refuses anything not yet earned.
  useEffect(() => {
    if (isFirstRun !== false || tourOpen) return;
    if (sessions.length === 0 && hasResumable === true) triggerTip('resume');
  }, [isFirstRun, tourOpen, sessions.length, hasResumable]);
  useEffect(() => {
    if (isFirstRun !== false) return;
    if (bumpCounter('launches') === 3 && getCapabilities().buddy) triggerTip('floater'); // R4-1: the tip is about the buddy, so it asks `buddy`
  }, [isFirstRun]);
  useEffect(() => {
    if (!settingsOpen || tourOpen) return;
    const done = guideDoneAt();
    if (done !== null && Date.now() - done >= 24 * 60 * 60 * 1000) triggerTip('themes');
  }, [settingsOpen, tourOpen]);

  // A tip waits while the assistant is answering (GuideTipHost). One boolean
  // through a cached selector — NOT useChatState: that subscribed this root
  // component to the whole session, so every streamed word re-rendered the
  // entire shell (2026-09-16 A1).
  const guideThinking = useSessionIsThinking(sessionId ?? '');
  const guideBusy = !!sessionId && guideThinking;
  const exitTour = useCallback((_done?: boolean, stay?: boolean) => {
    markGuideDone();
    setTourOpen(false);
    lastGuideScreen.current = null;
    // Skip/Done leave the person on the welcome screen or their session — never inside a page the
    // tour opened. Escape (`stay`) closes only the bubble, like any popup: the screen under it stays.
    // WHY (backup-warning-1): Escape used to close that screen and leave the tour floating.
    if (!stay) { setSettingsOpen(false); setProvidersAutoOpen(false); dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' }); }
    if (!stay) { dispatchArtifact({ type: 'PAGE_VIEW_CLOSED' }); requestGuideReset(); }
  }, []);

  // Terminal mode on touch/remote platforms — show minimal input with special keys
  const isTerminalTouch = currentViewMode === 'terminal' && phoneTerminalLayout();   // device.ts: the one rule

  // Chrome geometry observers (--bottom/top-chrome-* CSS vars + Android layout
  // report). Extracted to useChromeMeasurements in tranche 1 — logic unchanged.
  // Called here (before the early returns below) so hook order stays stable.
  useChromeMeasurements(headerRef, bottomBarRef, sessionId, currentViewMode);

  // WHY this block (2026-09-16 audit W21): HeaderBar and StatusBar are memo'd,
  // which only helps if what they are handed is stable — so their handlers are
  // callbacks here and the bar's statusData is a memoised projection
  // (hooks/useStatusBarProps.ts). onDispatch reads chatStateMapRef at call
  // time; chat state is never one of its dependencies.
  const slashCallbacks = useMemo<DispatcherCallbacks>(() => ({
    onResumeCommand: () => setResumeRequested(true), getUsageSnapshot, onOpenPreferences: () => setPreferencesOpen(true), onToast: (msg: string) => setToast(msg), getSessionState: (sid: string) => chatStateMapRef.current.get(sid), onOpenModelPicker: () => setModelPickerOpen(true), onModelSwitchCommand: handleModelSwitchCommand,
  }), [getUsageSnapshot, handleModelSwitchCommand]);
  const statusBarData = useStatusBarData(statusData, sessionId, onChatGptPlan, currentSession?.provider === 'antigravity');
  const handleStatusDispatch = useStatusBarDispatch({ sessionId, view: currentViewMode, provider: currentSession?.provider, dispatch, chatStateMapRef, runSlashResult, callbacks: slashCallbacks });
  // Open settings panel with sync popup auto-opened
  const handleOpenSync = useCallback(() => { setSyncAutoOpen(true); setSettingsOpen(true); }, []);
  // Send first, guarded — a refused send must not leave a stale pending "/sync"
  // bubble in the timeline. Hidden for every provider but Claude Code (isClaudeCode, not `!== 'native'`): native and Antigravity have no PTY to send to.
  const handleRunSync = useMemo(() => (!pendingPromptActive && sessionId && isClaudeCode(currentSession?.provider)) ? () => {
    if (!guardedPtySend(sessionId, '/sync\r')) return;
    dispatch({ type: 'USER_PROMPT', sessionId, content: '/sync', timestamp: Date.now() });
  } : undefined, [pendingPromptActive, sessionId, currentSession?.provider, guardedPtySend, dispatch]);
  const openModelPicker = useCallback(() => setModelPickerOpen(true), []);
  const openOpenTasksPopup = useCallback(() => setOpenTasksPopupOpen(true), []);
  const openTasksCounts = useMemo(() => sessionId ? { running: openTasks.counts.running, pending: openTasks.counts.pending } : undefined, [sessionId, openTasks.counts.running, openTasks.counts.pending]);
  // Stable references on purpose — see the hook for what an inline arrow costs.
  const chatViewHandlers = useChatViewHandlers({ setProvidersAutoOpen, setSettingsOpen, setModelPickerOpen });
  // Chat view only: after the user's own switch the message box takes focus (hook explains).
  const noteUserSwitch = useFocusComposerAfterSwitch(sessionId, currentViewMode, () => inputBarRef.current?.focusAfterSwitch());
  const handleSelectSession = useCallback((id: string) => {
    noteUserSwitch(id);
    // Switching sessions REMOUNTS the artifact drawer, which would silently
    // discard a dirty editor draft — route the user-initiated switch through
    // the D3 guard. Programmatic switches (session died/closed) stay unguarded.
    guardDirtyEditor(() => {
      // A phone starts watching the conversation BEFORE it is drawn (one-core R5-3): the loading state is up in the same frame as the
      // switch, so a conversation it has never opened never shows as empty. A no-op for one it already watches, and on the computer.
      void remoteWatchRef.current.watch(id);
      setSessionId(id);
      // Notify Android/remote bridge so the native terminal view switches too
      (window as any).claude?.session?.switch?.(id);
    });
  }, [noteUserSwitch]);
  const handleCloseSession = useCallback((id: string, name?: string) => {
    // WHY: a pending tab is not a writer. Closing it invalidates admission
    // synchronously; session:destroy and the ordinary close prompt are wrong here.
    if (pendingRef.current?.close(id)) { removeSessionLocally(id); return; }
    // Skip prompt if the user has checked "Don't show again". In that case
    // destroy immediately without any flags — the user can still tag sessions
    // from the resume menu later. WHY: session:destroy is a global main-process
    // command keyed only by session id — it works the same for a peer window's
    // session as it does for a local one, no ownership check.
    if (localStorage.getItem(CLOSE_PROMPT_SUPPRESS_KEY) === '1') {
      lastClosedRef.current = { id, name };
      closeNow(id, name);
    } else {
      setClosePromptName(name);
      setClosePromptFor(id);
    }
  }, [removeSessionLocally, closeNow]);
  const handleReorderSessions = useCallback((fromIndex: number, toIndex: number) => {
    setSessions(prev => {
      const next = [...prev];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      return next;
    });
  }, []);
  const toggleGamePanel = useCallback(() => gameDispatch({ type: 'TOGGLE_PANEL' }), [gameDispatch]);
  const toggleSettings = useCallback(() => setSettingsOpen(prev => !prev), []);
  // Photo-only build: `shoot` opens these screens by name (shoot-app-screens.ts).
  useAppScreens({ sessionId, setSettingsOpen, setActiveView, setClosePromptFor, openDrawer: handleOpenDrawer, setModelPickerOpen, setPreferencesOpen, setResumeRequested, setOpenTasksPopupOpen, toggleView: handleToggleView, openSessionFiles: (id) => dispatchArtifact({ type: 'DRAWER_OPENED', sessionId: id }), selectSession: handleSelectSession, gamePanelOpen: gameState.panelOpen, toggleGamePanel, openProjects: () => dispatchArtifact({ type: 'PROJECT_VIEW_OPENED' }), openPagesView: () => dispatchArtifact({ type: 'PAGE_VIEW_OPENED' }), openPagesLibrary: () => dispatchArtifact({ type: 'PAGES_VIEW_OPENED' }), createPage: () => setPageCreate({ title: 'Create a page', initialInput: '/page-builder ' }), themeNewChat: () => setPageCreate(THEME_NEW_CHAT), showTakeover: (phase) => { void askTakeover('Devins laptop', phase); }, openWelcomeForm, showNativeResumeModel: () => { setPendingNativeBinding(null); setPendingNativeResume({ claudeSessionId: 'shoot-native-resume', projectSlug: 'youcoded', projectPath: '/home/destin/youcoded-dev/youcoded' }); }, setQuitPrompt, gateSkip, gateSmallModel, gateFullAuto, gateAgyAuto, setPublishThemeSlug, setShareSkillId, setTourOpen, setResumeNotice, setPendingTab, setHandoffNote });
  const openResumeBrowser = useCallback(() => setResumeRequested(true), []);

  // Still loading first-run check
  if (isFirstRun === null) {
    // Change 24: bg-canvas, not a stock near-black. This paints before the app
    // chrome mounts, so on Light/Crème the old bg-gray-950 was a black flash.
    // WHY a loading line (webkit-code W2): this was an empty box, so a slow phone showed a blank screen for several seconds.
    return <div className="flex-1 flex items-center justify-center bg-canvas"><LoadingState what="YouCoded" /></div>;
  }

  // First-run mode — show setup UI instead of normal app
  if (isFirstRun) {
    return (
      <div className="h-screen flex flex-col bg-canvas">
        <FirstRunView onComplete={handleFirstRunComplete} />
      </div>
    );
  }

  // The active session's game pane. Hoisted so BOTH ChatView (chat view) and
  // TerminalRightSlot (terminal view) can place it — only one renders at a
  // time (ChatView gates on `visible`, the overlay only mounts in terminal
  // view), so this single element is never mounted twice. The live connection
  // lives in App's usePartyGame hook, so re-placing GamePanel on a view toggle
  // is a cheap view remount, not a reconnect.
  // Phone places: on a phone Games is its own full screen, like Projects and
  // Pages, instead of a pane over the chat (Destin, 2026-12-10: "games should probably be a fullscreen tab like
  // projects/pages/settings on mobile"). The same element, placed in a full-screen layer below instead of ChatView.
  const gamesFull = phoneLayout;
  const gameElement = gameState.panelOpen ? (
    <ErrorBoundary name="Game">
      <GamePanel load connection={gameConnection} chessConnection={chessConnection} incognito={lobby.incognito} onToggleIncognito={lobby.toggleIncognito} />
    </ErrorBoundary>
  ) : null;
  const activeGamePane = gamesFull ? null : gameElement;
  // Browser panel when open, else the games pane — one element, placed by ChatView or TerminalRightSlot.
  const sidePaneOpen = browserPaneOpen || gameState.panelOpen;
  const activeSidePane = browserPaneOpen && sessionId ? (
    <ErrorBoundary name="Browser">
      <BrowserPanel sessionId={sessionId} />
    </ErrorBoundary>
  ) : activeGamePane;

  return (
    // ArtifactProvider: exposes artifact state + dispatch to the entire AppInner
    // subtree. Sits inside all top-level providers (ChatProvider, ThemeProvider,
    // etc.) because artifact operations may eventually consume chat/theme context.
    <ArtifactProvider store={artifactStore}>
    <div className={`app-shell flex w-screen h-full text-fg ${getPlatform() === 'android' && currentViewMode === 'terminal' ? '' : 'bg-canvas'}`}>
      {/* Mount-only: listens for chat:export-snapshot from main, serializes
          ChatState, and sends the snapshot back for remote-browser hydration. */}
      {/* Mount-only: announces channels the remote WS server doesn't bridge
          yet, so a remote browser gets "X isn't available via remote access
          yet" instead of a silently empty panel. No-op on desktop. */}
      <RemoteUnsupportedNotice />
      {/* Mount-only: app-wide right-click menu for chat content + the composer
          (copy/paste, Ask about this, file-pill actions). Opens only over
          surfaces it owns; leaves the terminal and other chrome untouched. */}
      <ContextMenuHost />
      {gamesFull && gameElement && (
        <div className="screen-view phone-page fixed inset-0 bg-panel z-40 flex flex-col">
          <WallpaperBackdrop />
          <div className="flex-1 min-h-0">{gameElement}</div>
          <PhonePlaceFoot current={null} settingsBadge={settingsBadge} settingsDangerBadge={settingsDangerBadge} />
        </div>
      )}
      {/* Main area — relative so bottom-float chrome can position against it.
          When a Phase-2 full-screen destination is active, hide the chat
          chrome entirely. Unmounting via `hidden` is cleaner than z-index
          games — chrome has backdrop-filter stacking contexts that trap
          sibling z-index values. */}
      <div
        className="flex-1 flex flex-col overflow-hidden relative"
        // WHY not on a phone (Destin, 2026-12-14: "from projects, it slides to a blank screen and the chat pops in after"): every
        // phone page now has a solid base of its own, so the chat can stay drawn behind it and a swipe-away reveals it, as it does
        // from the Sessions menu.
        hidden={!phoneLayout && (activeView === 'marketplace' || activeView === 'library')}
        // A screen (Project View, the page view) sits over this column at
        // z-40. In floating chrome the screen's sheet is transparent so the
        // wallpaper shows around its glass panes — and what is under a
        // transparent sheet is THIS column, not the wallpaper. globals.css
        // hides it (visibility, so layout, observers and the terminal keep
        // their state) while a screen is open, in floating chrome only.
        // WHY the phone's full-screen Games too (2026-12-10, found in the wrap-up pictures): it is a screen like the two
        // above, and without it a floating-chrome theme showed the chat through the games list.
        data-screen-open={!phoneLayout && (artifactState.projectViewOpen || artifactState.pageViewOpen || (gamesFull && gameElement)) ? 'true' : undefined}
        // --right-pane-width drives BOTH the framed-shell drawer-pane width and
        // the chrome-glass cutout offset (both descend from here). BOTH right
        // panes are user-resizable and each remembers its OWN width — the games
        // pane via --game-pane-width (spec §4.3, was a fixed 400px) and the
        // artifact drawer via --drawer-width (youcoded#105), both set on <html>
        // by ThemeProvider. Two vars, not one, so dragging a game board wider
        // never moves the document drawer. Referencing the vars here (instead of
        // a px literal) means mid-drag App re-renders rewrite the SAME string and
        // can't snap the width back while the user is dragging.
        style={{ ['--right-pane-width' as any]: gameState.panelOpen && !browserPaneOpen ? 'var(--game-pane-width, 420px)' : 'var(--drawer-width, 480px)' }}
      >
        {(sessions.length > 0 || pastTab) && sessionId && currentSession ? (
          <>
            {/* On Linux/Wayland a session pill dragged over the chat area can
                be dropped there — "open in a new window" for this window's
                own pill, "move here" for another window's. Inert everywhere
                else. A child of this positioned box so it covers the chat and
                not the header. See SessionDropZone for why the empty desktop
                is not a drop target there. */}
            <SessionDropZone sessions={sessions} />
            {/* Chrome-glass: single backdrop-filter layer for the entire
                frame chrome. Replaces the per-element backdrop-filters on
                HeaderBar, frame-edges, frame-divider, drawer-pane, and the
                rounded-corner pseudos. Subpixel boundaries between those
                elements at non-100% zoom levels caused either tiny gaps
                (sharp wallpaper bleed through) or tiny overlaps (darker
                tone from double translucent-panel + double backdrop-filter).
                A single chrome-glass element clipped to the donut shape via
                clip-path: polygon() has only ONE backdrop-filter sampling the
                wallpaper directly, so the whole chrome reads as one
                continuous tone. */}
            <div className={`chrome-glass${(activeDrawerOpen || sidePaneOpen) ? ' chrome-glass--drawer-open' : ''}`} />
            <div aria-hidden className={`chrome-outline${(activeDrawerOpen || sidePaneOpen) ? ' chrome-outline--drawer-open' : ''}`} />
            <div ref={headerRef} className="chrome-wrapper bg-canvas">
              <HeaderBar
                sessions={headerSessions}
                activeSessionId={sessionId}
                onSelectSession={handleSelectSession}
                onCreateSession={createSession}
                onCloseSession={handleCloseSession}
                onReorderSessions={handleReorderSessions}
                viewMode={currentViewMode}
                onToggleView={handleToggleView}
                gamePanelOpen={gameState.panelOpen}
                onToggleGamePanel={toggleGamePanel}
                gameConnected={gameState.connected}
                challengePending={gameState.challengeFrom !== null}
                settingsOpen={settingsOpen}
                onToggleSettings={toggleSettings}
                settingsBadge={settingsBadge}
                settingsDangerBadge={settingsDangerBadge}
                sessionStatuses={sessionStatuses}
                onOpenResumeBrowser={openResumeBrowser}
                defaultModel={sessionDefaults.model}
                defaultStartModel={sessionDefaults.startModel}
                defaultSkipPermissions={sessionDefaults.skipPermissions}
                defaultProjectFolder={sessionDefaults.projectFolder}
                windowDirectory={windowDirectory}
                myWindowId={myWindowId}
              />
            </div>
            <div
              // app-content: the chat/terminal content region. In framed
              // terminal view the bottom frame strip comes from chrome-glass's
              // donut (--bottom-chrome-height) + the xterm grid lifted by
              // --terminal-bottom-inset on TerminalView's container (NOT an
              // .app-content margin — absolute children anchor to the padding
              // box, so a margin here can't move them; see globals.css).
              className="app-content flex-1 overflow-hidden relative"
            >
              {/* Tier 2 of android-terminal-data-parity: xterm.js is the sole
                  terminal renderer on every platform. The Android-only style
                  (backgroundColor transparent + pointerEvents none) and the
                  `getPlatform() !== 'android'` gate around <TerminalView /> are
                  gone — they existed so touches/visibility passed through the
                  WebView to the native Termux TerminalView underneath. xterm
                  now lives in the WebView, so the WebView itself is the
                  terminal surface. The native Compose TerminalView is still
                  rendering during this intermediate task; xterm's opaque
                  background covers it. Task 5 deletes the native renderer. */}
              {sessions.map((s) => (
                <React.Fragment key={s.id}>
                  {pendingTab && pendingTab.tabId === s.id ? (
                    <ErrorBoundary name="Chat"><PendingHandoffView tab={pendingTab} visible={s.id === sessionId}
                      drawerOpen={s.id === sessionId && activeDrawerOpen} expanded={artifactState.drawerExpanded}
                      gamePane={s.id === sessionId ? activeSidePane : null}
                      note={handoffNote && handoffNote.tabId === s.id ? handoffNote.text : null}
                      onRetry={() => { setHandoffNote(null); void pendingRef.current?.retry(s.id); }}
                      onContinue={() => { void pendingRef.current?.continueWithSavedCopy(s.id,
                        (device) => askTakeover(device, 'force'),
                        // WHY the screen's own sentence, no button (deck R-screen): this screen already has Try again and Continue.
                        () => setHandoffNote({ tabId: s.id, text: HANDOFF_TAKEOVER_FAILED })); }} /></ErrorBoundary>
                  ) : <ErrorBoundary name="Chat">
                    <ChatView
                      sessionId={s.id}
                      // currentViewMode, not the raw map: a shell session FORCES
                      // the terminal, and reading the map here would show the
                      // chat pane for a session whose map entry was never seeded.
                      visible={s.id === sessionId && currentViewMode === 'chat'}
                      // Drives content-visibility so INACTIVE sessions leave the
                      // layout tree entirely — see ChatView's root style block.
                      // Deliberately not folded into `visible`: the two hide
                      // different things for different reasons.
                      sessionActive={s.id === sessionId}
                      provider={s.provider} model={s.model} providerType={s.providerType} cwd={s.cwd}
                      // Game pane lives in the active session's framed-shell
                      // right slot. Only the active session renders it (others
                      // get null) so there's a single GamePanel instance.
                      // ChatView only actually mounts it in chat view; in
                      // terminal view TerminalRightSlot (below) places it.
                      gamePane={s.id === sessionId ? activeSidePane : null}
                      onOpenProviderSettings={chatViewHandlers.openProviderSettings}
                      onSwitchProviders={chatViewHandlers.switchProviders}
                      onUpgradePlan={chatViewHandlers.upgradePlan}
                      onManageUsage={chatViewHandlers.manageUsage}
                      onAddCredit={chatViewHandlers.addCredit}
                      onCancelQueued={handleCancelQueued}
                      onEditQueued={handleEditQueued}
                      onSendQueuedNow={handleSendQueuedNow}
                      filling={remoteWatch.isFilling(s.id)}
                      modelLoadingDemo={s.id === sessionId /* the workbench's ?modelLoading= demo applies to the visible chat only */}
                    />
                  </ErrorBoundary>}
                  {!String(s.id).startsWith('pending-handoff:') && <ErrorBoundary name="Terminal">
                    {/* A native session's terminal mounts on its first switch to terminal view (audit W15). */}
                    <SessionTerminal sessionId={s.id} provider={s.provider}
                      visible={s.id === sessionId && currentViewMode === 'terminal'}
                    />
                  </ErrorBoundary>}
                </React.Fragment>
              ))}
              {/* A past chat opened on the phone: the same ChatView as every chat (state/past-chat-reader.ts). */}
              {pastTab && <ErrorBoundary name="Chat">
                {pastTab.tabId === sessionId && !pastTab.filling && <ScreenMark name="chat/past-chat" />}
                <ChatView
                  key={pastTab.tabId}
                  sessionId={pastTab.tabId}
                  olderPage={pastOlderPage}
                  visible={pastTab.tabId === sessionId}
                  sessionActive={pastTab.tabId === sessionId}
                  provider={pastTab.chat.provider as SessionProvider | undefined} cwd={pastTab.chat.projectPath}
                  gamePane={pastTab.tabId === sessionId ? activeSidePane : null}
                  onOpenProviderSettings={chatViewHandlers.openProviderSettings}
                  onSwitchProviders={chatViewHandlers.switchProviders}
                  onUpgradePlan={chatViewHandlers.upgradePlan}
                  onManageUsage={chatViewHandlers.manageUsage}
                  onAddCredit={chatViewHandlers.addCredit}
                  onCancelQueued={handleCancelQueued}
                  onEditQueued={handleEditQueued}
                  onSendQueuedNow={handleSendQueuedNow}
                  filling={pastTab.filling}
                />
              </ErrorBoundary>}
              {/* Terminal-view right-slot panel (Bug #2): the artifact drawer +
                 game pane live in ChatView's framed-shell, which is hidden in
                 terminal view — so opening one there expanded the frame but
                 showed nothing. Render a single framed-shell clone here, only
                 in terminal view, so the same panel overlays the terminal's
                 right side. ChatView gates its own copy on `visible`, so
                 exactly one instance mounts. Every platform: Electron-only, the phone's Files/games
                 panel in terminal view was a black screen (Destin, 2026-11-04). */}
              {currentViewMode === 'terminal' && sessionId
                && (activeDrawerOpen || sidePaneOpen) && (
                <TerminalRightSlot
                  sessionId={sessionId}
                  cwd={currentSession?.cwd}
                  gamePane={sidePaneOpen ? activeSidePane : null}
                  drawerOpen={activeDrawerOpen}
                  expanded={artifactState.drawerExpanded}
                />
              )}
              {/* Initializing cover — chat view only (terminal view stays usable during
                 init), and never over a waiting prompt card. */}
              {!sessionInitialized && sessionId && !quietStarts.has(sessionId) && currentViewMode !== 'terminal' && !movedGate && !pendingPromptActive && (
                <InitializingCover sessionId={sessionId} onOpenTerminal={() => { setBackToChatHint(true); handleToggleView('terminal'); }}>
                  {/* select-none: a status line, not content (ast-grep chrome-root-select-none-app). */}
                  <p className="text-sm text-fg-dim font-medium select-none">Initializing session...</p>
                </InitializingCover>
              )}
              {backToChatHint && currentViewMode === 'terminal' && (
                <ViewToggleHint onDismiss={() => setBackToChatHint(false)} />
              )}
              {/* Plan 2b Moved Gate — covers the content area for a taken-over
                 session (the ChatView/TerminalView below are dead). z-10 like
                 the other covers so the header strip stays reachable to switch away. */}
              {movedGate && sessionId && (
                <MovedGate
                  device={movedGate.device}
                  // Resume from a remote browser would run on the HOST, not here —
                  // hide it there to avoid the semantic oddity; local desktop always shows it.
                  canResume={!isRemoteMode()}
                  onExit={() => removeSessionLocally(sessionId)}
                  onResume={() => {
                    // Capture resume params BEFORE removeSessionLocally clears the entry.
                    const info = movedSessionsRef.current.get(sessionId);
                    // Drop the dead pill first so resume creates a fresh one (no duplicate).
                    removeSessionLocally(sessionId);
                    if (info?.claudeSessionId && info.projectSlug && info.projectPath) {
                      // Thread the provider so a native moved session lands in the
                      // pre-resume model picker (Task 6's pendingNativeResume path)
                      // instead of auto-launching — handleResumeSession's native
                      // branch opens the modal when called without a binding.
                      void handleResumeSession(info.claudeSessionId, info.projectSlug, info.projectPath, undefined, undefined, undefined, info.provider);
                    } else {
                      // Main couldn't resolve the resume params (no cwd) — fall back
                      // to the Resume Browser so the user isn't stranded.
                      setResumeRequested(true);
                    }
                  }}
                />
              )}
              {currentViewMode === 'chat' && (
                <CommandDrawer
                  open={drawerOpen}
                  searchMode={drawerSearchMode}
                  filterStore={drawerFilterStore}
                  onSelect={handleSelectSkill}
                  onSelectCommand={handleSelectCommand}
                  provider={currentSession?.provider}
                  sessionId={sessionId}
                  onClose={handleCloseDrawer}
                  onOpenManager={() => openMarketplace('installed')}
                  onOpenMarketplace={() => openMarketplace()}
                  onOpenLibrary={() => setActiveView('library')}
                  onOpenMarketplaceDetail={openMarketplaceDetail}
                />
              )}
              {isTerminalTouch && sessionId && (
                <TerminalScrollButtons sessionId={sessionId} />
              )}
            </div>
            {/* Always mounted so draft text survives chat↔terminal switches.
               inert disables focus/keyboard/paste when hidden so keystrokes
               reach xterm instead of the buried textarea. */}
              <div ref={bottomBarRef} className={`chrome-wrapper chrome-wrapper--bottom bg-canvas${currentViewMode === 'chat' ? ' bottom-float' : isTerminalTouch ? ' bottom-float bottom-docked' : ''}`} {...(currentViewMode !== 'chat' && !phoneTerminalLayout() ? { inert: true, style: { position: 'absolute', width: 0, height: 0, overflow: 'hidden' } as React.CSSProperties } : {})}>
                {/* A shell session draws NONE of the bottom chrome: no composer
                    (there is nothing to send a message to), and so no Stop
                    button, no model chip and no way into the model picker — all
                    three live inside these two children. The wrapper itself stays
                    mounted because useChromeMeasurements measures it.
                    TerminalToolbar (Esc/Tab/Ctrl/arrows) now renders inside
                    ChatInputBar when minimal={isTerminalTouch}, slotted in
                    the QuickChips position so both modes share one container. */}
                {!isShellSession && (<>
                <ChatInputBar ref={inputBarRef} sendBlocked={isPendingTab} sessionId={sessionId} view={currentViewMode} onOpenDrawer={handleOpenDrawer} onCloseDrawer={handleCloseDrawer} onDrawerSearch={setDrawerFilter} disabled={composerDisabled({ moved: !!movedGate, started: sessionInitialized, terminalTouch: isTerminalTouch })} minimal={isTerminalTouch} onResumeCommand={() => setResumeRequested(true)} getUsageSnapshot={getUsageSnapshot} onOpenPreferences={() => setPreferencesOpen(true)} onToast={(msg) => setToast(msg)} onSendBlocked={(retry, block) => {
                  // Name the blocker so reaching for "Send anyway" is an informed
                  // choice (it presses Esc into Claude Code first — which on a
                  // live permission or plan menu DECLINES it).
                  if (sessionId) showBlockedSend(sessionId, block, retry);
                }} getSessionState={(sid) => chatStateMapRef.current.get(sid)} onOpenModelPicker={openModelPicker} onModelSwitchCommand={handleModelSwitchCommand} connection={phoneConnection} initialInput={currentSession?.initialInput} initialAttachments={currentSession?.initialAttachments} provider={pastTab && sessionId === pastTab.tabId ? pastTab.chat.provider as SessionProvider | undefined : currentSession?.provider} onSendInstead={pastTab && sessionId === pastTab.tabId ? sendFromPastTab : undefined} />
                <StatusBar
                  statusData={statusBarData}
                  onOpenSync={handleOpenSync}
                  onRunSync={handleRunSync}
                  // WHY: a pending handoff tab has no session yet; its model and
                  // permission chips would read as red "Unknown" errors.
                  // A past chat shows its last model (Destin, 2026-12-07), but never the red "unknown" chip: with no
                  // record of one, nothing is shown until the chat is continued. Tapping it does nothing there: the
                  // picker acts on a running chat, and this one is not running yet.
                  model={isPendingTab || (isPastTabId(sessionId) && modelChip?.kind === 'unknown') ? undefined : modelChip}
                  modelProviderType={activeProviderType}
                  usagePlan={currentSession?.provider === 'antigravity' ? 'antigravity' : onChatGptPlan ? 'chatgpt' : 'claude'}
                  // WHY three named runtimes (was: native, else Claude): an Antigravity bar gets its own chips (context, mode) and never Claude's subscription chips.
                  // A shell session has no status bar of its own here, so the remaining arm is the legacy Claude Code bar.
                  provider={currentSession?.provider === 'antigravity' ? 'antigravity' : isNativeSession ? 'native' : 'claude'}
                  // WHY none for Antigravity: its mode is shown in agy's own words by the bar itself (agy:side-update); YouCoded's Claude/native cycle is not its mode. Its chip still calls onCyclePermission.
                  permissionMode={isPendingTab || isPastTabId(sessionId) || currentSession?.provider === 'antigravity' ? undefined : isNativeSession ? currentNativeMode : currentPermissionMode}
                  onCyclePermission={isNativeSession ? cycleNativePermission : cyclePermission}
                  permissionPending={!!sessionId && modePending.has(`mode:${sessionId}`)}
                  fast={fastMode}
                  effort={effortLevel}
                  modesUnread={!modesRead}
                  onOpenModelPicker={openModelPicker}
                  sessionId={sessionId}
                  sessionName={currentSession?.name}
                  onDispatch={handleStatusDispatch}
                  openTasksCounts={openTasksCounts}
                  onOpenOpenTasks={openOpenTasksPopup}
                  nativeUsage={nativeStatusUsage}
                  nativeContextLength={nativeContextWindow}
                  nativeContextOverride={nativeContextOverride}
                  nativeContextSize={nativeContextSize}
                  nativeEffort={nativeEffort}
                  turnsWithUsage={turnsWithUsage}
                  nativeTotals={sessionTotals}
                />
                </>)}
              </div>
          </>
        ) : (
          <>
            {/* Welcome screen gets the app's bare frame (P-6, Destin
                2026-08-27: "a full frame around the welcome screen, as exists
                in terminal view ... just bare frame like terminal view").
                Same chrome-glass + chrome-wrapper + headerRef as the session
                branch so a wallpaper theme paints this header exactly the way
                it paints the session header, and useChromeMeasurements (keyed
                on the same headerRef) publishes --top-chrome-height for the
                glass cutout. `chrome-glass--bare` gives the donut a thin
                --frame-edge bottom strip, like terminal view, instead of the
                5rem fallback reserved for an input bar that isn't here — as
                wide as the header, so the frame closes evenly top and bottom. */}
            <div className="chrome-glass chrome-glass--bare" />
            <div aria-hidden className="chrome-outline chrome-outline--bare" />
            <div ref={headerRef} className="chrome-wrapper bg-canvas">
              <BareHeaderBar
                settingsOpen={settingsOpen}
                onToggleSettings={() => setSettingsOpen(prev => !prev)}
                settingsBadge={settingsBadge}
                settingsDangerBadge={settingsDangerBadge}
              />
            </div>
          <div
            // WHY scrolls, centred only while it fits (justify-center-safe; Destin's phone test: the new-session form was cut off with the phone sideways and could not be reached); a short screen also drops the mascot, keeping the heading (.welcome-hero, globals.css). invisible under Welcome back: that screen takes this one's place
            // until you choose (Q-where), rather than sitting on top of it.
            className={`scroll-mask flex-1 min-h-0 overflow-y-auto flex flex-col items-center justify-center-safe gap-3${firstTimeWelcome ? ' max-sm:justify-start max-sm:pt-2' : ''}${welcomeBackMode ? ' invisible' : ''}`}
            // The header is position:absolute over the top of this area, so
            // center the welcome content in the space BELOW it (and above the
            // bare frame's bottom strip) rather than behind it. --top-chrome-
            // bottom, not -height, so a floating header pill's own margin is
            // cleared too — same reason ChatView's empty-state hint uses it.
            // paddingBottom matches the bottom strip, which is now the header's
            // own height (globals.css .chrome-glass--bare), so the content
            // still centres in the open middle instead of drifting downward.
            style={{ paddingTop: 'var(--top-chrome-bottom, 2.5rem)', paddingBottom: 'var(--top-chrome-height, 2.5rem)' }}
          >
            <ScreenMark name="welcome" />
            {/* First-time version (deck 2026-09-10, Q-8): "No active session"
                reads like an error to someone who has never had one. Once a
                session exists to resume, this is the everyday screen again.
                select-none: a screen title, not content. Ctrl+A must not paint
                it (Destin, 2026-09-10); the buttons below are covered by
                globals.css.
                remoteCatchingUp wins over both (remote batch 2, T4): a phone that
                has not received its first copy yet must not invite a new session. */}
            {remoteCatchingUp ? (
              <StatusStrip tone="busy" detail="Loading the newest messages…">Catching up with your computer…</StatusStrip>
            ) : phoneFirstSession ? null /* the phone draws its own screen (PhoneFirstSessionFrame), including the starting and failed states */ : phoneWaitSlow ? (
              <StatusStrip tone="busy" detail="This can take a moment on a slow connection.">Looking for your chats…</StatusStrip>
            ) : startingSession ? (
              /* The wait between the tap and the session existing. The Initializing screen
                 takes over the moment it does; on a phone this covers the round trip. */
              <StatusStrip tone="busy" detail="Opening the folder and starting the assistant.">Starting your session…</StatusStrip>
            ) : startFailed !== null && agyErrorCopy(startFailed) ? (
              // WHY a branch of its own: an Antigravity start failure carries a stable code (shared/agy-errors.ts); its copy says only what the code proves.
              <AgyStartError
                copy={agyErrorCopy(startFailed)!}
                onRetry={() => {
                  const args = startArgsRef.current;
                  setStartFailed(null);
                  if (args) void (createSession as any)(...args);
                }}
              />
            ) : startFailed !== null ? (
              <ErrorState
                variant="inline"
                message={startFailed ? `Couldn't start the session: ${startFailed}` : "Couldn't start the session."}
                onRetry={() => {
                  const args = startArgsRef.current;
                  setStartFailed(null);
                  if (args) void (createSession as any)(...args);
                }}
              />
            ) : firstTimeWelcome ? (
              // Welcome deck WL-1 (Destin picked D1, the roomy form, with "the mascot to the
              // left of the start your first session text"). The tour's first stop still rings
              // the buddy here.
              // YT-1 (Destin): header, mascot and text "proportionally a bit bigger compared
              // to the menu box below, and maybe just slightly higher above" it; then "just a bit smaller" (YT2-1); then a bigger buddy, slightly smaller text (GB-2).
              <div className="welcome-head flex items-center gap-2 mb-5 select-none max-sm:flex-col max-sm:text-center max-sm:px-4 max-sm:mb-2 max-sm:gap-0">
                {/* WHY max-sm:flex-col (2026-11-01 phone test): side-by-side mascot + heading is wider than a phone, so the heading and form labels were cut off. On a phone the mascot stacks above centred text. WHY max-sm:justify-start + w-20 mascot on the container/mascot (2026-11-01 owner, Flip7): centring parked the form at 30-83% of a phone, so dropdowns were cut off and the tour bubble covered Start session; now it sits at the top. WHY -translate-y-3 (deck glass-buddy-3 GB3-2, "fix alignment between mascot
                    and text"): the rig box centres the BODY, but the feet hang below it, so the
                    whole figure sat ~13px lower than the text block. Destin then set the text lower than
                    centre, twice (GB4-1 "a smidge", GB5-1 "lower"), and gap-2 closer. */}
                <div data-guide-anchor="welcome-mascot" className="welcome-hero flex shrink-0 -translate-y-3">
                  <ThemeMascot small={false} variant="welcome" fallback={WelcomeAppIcon} className="w-40 h-40 -my-6 text-fg-dim max-sm:w-20 max-sm:h-20 max-sm:my-0" scene />
                </div>
                <div className="flex flex-col gap-1.5 min-w-0 max-w-xs translate-y-1 max-sm:translate-y-0">
                  <p className="brand-heading text-2xl text-fg leading-tight sm:whitespace-nowrap max-sm:text-xl">Start your first session</p>
                  <p className="welcome-hero text-sm text-fg-muted">A session is one conversation with the assistant, working in one folder.</p>
                </div>
              </div>
            ) : phoneOpeningLastChat ? null /* the phone is opening your last chat (phoneLayout above) */ : (
              <p className="text-xl text-fg-muted select-none">No active session</p>
            )}
            <DevWindowLabel />
            {/* scene: the hero surface renders the theme's companions (sun,
                motes, sparkles) orbiting the mascot — big canvas, no clipping.
                data-guide-anchor: the tour's first stop rings the buddy. */}
            {!firstTimeWelcome && !phoneOpeningLastChat && (
              <div data-guide-anchor="welcome-mascot" className="welcome-hero flex">
                <ThemeMascot small={false} variant="welcome" fallback={WelcomeAppIcon} className="w-36 h-36 text-fg-dim" scene />
              </div>
            )}
            {/* Welcome screen: New session (expandable) + Resume session */}
            <div className={`flex flex-col items-center gap-2 mt-1 ${firstTimeWelcome ? 'w-96 max-w-full max-sm:px-4' : 'w-64'}${remoteCatchingUp || (startingSession && !phoneFirstSession) || (phoneOpeningLastChat && !firstTimeWelcome) ? ' hidden' : ''}`}>
              {welcomeFormOpen || phoneFirstSession ? (
                /* Expanded new-session form with toggles.
                   data-guide-anchor: the tour's "sessions" stop rings the form.
                   phoneFirstSession: the same fields inside the Sessions tab's look (PhoneFirstSession). */
                <PhoneFirstSessionFrame on={phoneFirstSession} firstEver={hasResumable === false} settingsBadge={settingsBadge} settingsDangerBadge={settingsDangerBadge}>
                {/* The phone's own starting / failed states, inside its card (the desktop strips above are skipped on a phone). */}
                {phoneFirstSession && startingSession && (
                  <StatusStrip tone="busy" detail="Opening the folder and starting the assistant.">Starting your session…</StatusStrip>
                )}
                {phoneFirstSession && !startingSession && startFailed !== null && (
                  <ErrorState
                    variant="inline"
                    message={startFailed ? `Couldn't start the session: ${startFailed}` : "Couldn't start the session."}
                    onRetry={() => {
                      const args = startArgsRef.current;
                      setStartFailed(null);
                      if (args) void (createSession as any)(...args);
                    }}
                  />
                )}
                <div className={phoneFirstSession ? (startingSession ? 'hidden' : 'contents') : 'layer-surface w-full p-3 flex flex-col gap-2'} data-guide-anchor={phoneFirstSession ? undefined : 'new-session-form'}>
                  <ScreenMark name="welcome/new-session" />
                  <div>
                    {/* WHY: field caption drops the spaced-caps eyebrow + sentence
                        case (labels batch, guide: no spaced capitals). */}
                    <label className="text-xs font-medium text-fg-muted mb-1 block">Project folder</label>
                    {/* Match SessionStrip: the picker's "Manage projects…"
                        footer opens Project View (where adding lives). */}
                    <FolderSwitcher
                      value={welcomeCwd}
                      onChange={setWelcomeCwd}
                      onManageProjects={() => dispatchArtifact({ type: 'PROJECT_VIEW_OPENED' })}
                    />
                  </div>
                  {/* ONE model list — the third and last form to drop the
                      Runtime toggle + provider/model <Select> pair + its own
                      Claude alias row (SessionStrip and the Resume Browser were
                      converted first). Runtime is DERIVED from the pick, so the
                      user answers "which model?" instead of decoding "Runtime"
                      first. */}
                  <div>
                    <label className="text-xs font-medium text-fg-muted mb-1 block">Model</label>
                    <ModelPicker
                      value={welcomeModelChoice}
                      onSelect={applyWelcomeModelChoice}
                      includeAntigravity
                      onManageModels={() => { setProvidersAutoOpen(true); setSettingsOpen(true); }}
                    />
                  </div>
                  {/* Native-only extras that are NOT model selection (harness
                      preset, local-engine memory-fit warning). They appear
                      because a native model was picked, not because a runtime
                      was declared. */}
                  {welcomeRuntime === 'native' && welcomeNb.nativeSupported && (
                    <NativeExtras nb={welcomeNb} preset={welcomePreset} onPreset={setWelcomePreset} />
                  )}
                  {/* Skip permissions is CLAUDE-CODE ONLY — it bypasses the CLI's
                      permission flow, and a native session has neither a PTY nor
                      that flow, so on a native runtime the control did nothing.
                      Same gate as SessionStrip's create form and the Resume
                      Browser's per-row one. */}
                  {welcomeRuntime === 'claude' && (
                    <>
                      <div className="flex items-center justify-between">
                        {/* The same (i) explainer the strip form carries — the
                            welcome form had none (UX tester run 1, U10).
                            WHY "Skip permissions": sentence case like every other label (Destin, 2026-09-29), and the same words in its aria-label, titles and hints. */}
                        <label className="text-xs font-medium text-fg-muted inline-flex items-center">
                          Skip permissions
                          <SkipPermissionsInfoTooltip />
                        </label>
                        {/* Was a hand-rolled 32x18 track with a raw #DD4444 on-state; now
                            the shared Toggle on the danger tone, so theme packs can restyle
                            it (changes 15/17). The <label> beside it isn't bound to this
                            control, so it carries its own aria-label. */}
                        <Toggle
                          checked={welcomeDangerous}
                          // On goes through the first-time warning; off never does.
                          onChange={(next) => (next ? gateSkip(() => setWelcomeDangerous(true)) : setWelcomeDangerous(false))}
                          tone="danger"
                          aria-label="Skip permissions"
                        />
                      </div>
                      {/* Warning text was a raw text-[#DD4444] hex — the THIRD copy of
                          this same string (ResumeBrowser and SessionStrip have the
                          others). Change 17 puts it on the destructive token so it
                          tracks the toggle above it under a community theme. */}
                      {welcomeDangerous && (
                        <SkipPermissionsCaption />
                      )}
                    </>
                  )}
                  <div className="flex gap-2">
                    {/* secondary, not ghost: this was the filled-grey family
                        (bg-inset text-fg-dim hover:bg-edge) that decision 60 collapses
                        into the outline, and it sits beside Create as a peer choice —
                        the exact case decision 60 gives for rejecting ghost. */}
                    {/* No Cancel on the first-time screen: there is nothing to go back to (D1).
                        WHY not on the phone's new-chat screen either (2026-12-19 review): there the form IS the page and the
                        effect above reopens it at once, so Cancel would do nothing. */}
                    {!firstTimeWelcome && !phoneFirstSession && <Button
                      variant="secondary"
                      size="lg"
                      onClick={() => setWelcomeFormOpen(false)}
                    >
                      Cancel
                    </Button>}
                    {/* Third skip-permissions Create button — spec decision 62 cited only
                        SessionStrip and ResumeBrowser plus App.tsx's toggle, and missed this
                        one on the welcome form. Same call: FILLED danger, deliberately
                        identical to "Remove project". See the note in SessionStrip. */}
                    <Button
                      onClick={() => {
                        // Native runtime carries a provider/model binding; persist
                        // the choice so it sticks. The disabled guard already blocks
                        // a missing binding, but bail defensively.
                        const binding = welcomeRuntime === 'native' ? welcomeNb.effectiveBinding : null;
                        if (welcomeRuntime === 'native' && !binding) return;
                        // The first session on a small model gets the explainer
                        // first (first-time-warnings.ts); everything below is
                        // what Create did before, run after Got it.
                        const row = binding
                          ? welcomeNb.modelCatalog.find((m) => m.providerId === binding.providerId && m.id === binding.modelId)
                          : undefined;
                        const small = welcomeRuntime !== 'antigravity' && isSmallModel({
                          modelId: binding ? binding.modelId : welcomeModel,
                          modelLabel: row?.label,
                          localSizeBytes: (row as { local?: { sizeBytes?: number } } | undefined)?.local?.sizeBytes,
                        });
                        const proceed = () => {
                        if (binding) persistLastBinding(binding);
                        const started = createSession(
                          welcomeCwd,
                          // Hidden for native (see the gate above), so a value left
                          // over from an earlier Claude pick must not ride along.
                          welcomeRuntime === 'claude' ? welcomeDangerous : false,
                          welcomeRuntime === 'antigravity' ? welcomeAgyModel : welcomeModel,
                          welcomeRuntime,
                          undefined, // welcome form has no launch-in-new-window toggle
                          welcomeRuntime === 'native' ? (welcomeNb.effectiveBinding ?? undefined) : undefined,
                          welcomeRuntime === 'native' ? welcomePreset : undefined,
                        );
                        setWelcomeFormOpen(false);
                        // Reset to the remembered default, NOT the literal 'claude' --
                        // otherwise a ChatGPT-only install's default would last one
                        // session (review R2-3). The saved default then goes back on
                        // top, or it too would survive exactly one conversation.
                        setWelcomeRuntime(defaultRuntime());
                        if (sessionDefaults.startModel) applyWelcomeModelChoice(sessionDefaults.startModel);
                        // WHY not openWelcomeForm: it starts the form afresh, and Cancel on the Antigravity notice must bring back what was
                        // filled in (the folder and the other fields were never reset). Not over a chat that opened meanwhile.
                        if (welcomeRuntime === 'antigravity') void started.then((answer) => {
                          if (answer !== 'declined' || sessionsRef.current.length > 0) return;
                          applyWelcomeModelChoice({ runtime: 'antigravity', modelId: welcomeAgyModel });
                          setWelcomeFormOpen(true);
                        });
                        };
                        if (small) gateSmallModel(proceed); else if (welcomeRuntime === 'antigravity') gateAgyNotice(proceed); else proceed();
                      }}
                      disabled={welcomeNb.nativeCreateBlocked}
                      variant={welcomeDangerous && welcomeRuntime === 'claude' ? 'danger' : 'primary'}
                      size="lg"
                      className="flex-1 py-1.5"
                    >
                      {welcomeDangerous && welcomeRuntime === 'claude' ? 'Create (dangerous)' : firstTimeWelcome ? (phoneFirstSession ? 'Create session' : 'Start session') : 'Create session'}
                    </Button>
                  </div>
                </div>
                </PhoneFirstSessionFrame>
              ) : (
                /* Collapsed state: two side-by-side buttons */
                <>
                  {/* `panel-glass` and `text-base` are deliberate className
                      overrides, NOT leftovers (spec §11.3 decision 69):
                      panel-glass re-tiers translucency from bubble→panel on
                      wallpaper themes (globals.css:843-856), and text-base is
                      larger than any Button size. buttonClasses() merges both
                      correctly — it drops the conflicting base tokens. */}
                  <Button
                    variant="primary"
                    size="lg"
                    className="panel-glass w-full px-8 text-base"
                    // data-guide-anchor: the tour's "sessions" stop rings this
                    // button, and its "Open the form" presses it.
                    data-guide-anchor="new-session"
                    onClick={openWelcomeForm}
                  >
                    New session
                  </Button>
                  {/* Same decision-69 rationale as above: panel-glass is preserved
                      as a className override so wallpaper themes still re-tier it.
                      Hidden on the first-time screen: it would list nothing. WHY welcome-resume (Destin's phone test: unreadable on Meadow Mist, its dark label over the wallpaper's dark trees; a solid fill was rejected as "inconsistent" with the other themes): globals.css tints it on wallpaper themes only. */}
                  {!firstTimeWelcome && (
                    <Button
                      variant="secondary"
                      size="lg"
                      className="panel-glass welcome-resume w-full px-6"
                      onClick={() => setResumeRequested(true)}
                    >
                      <svg className="w-4 h-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                      <span className="text-sm font-medium">Resume session</span>
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
          </>
        )}
      </div>

      {/* THE SCREENS (Project View, the page view, the library) render BEFORE
          SettingsPanel on purpose. They are z-40, the same number as the L1
          scrim under the Settings drawer; with equal z-index the LATER element
          paints on top, so mounted after Settings the page view sat over the
          scrim and a click beside the drawer landed on the page instead of
          closing it (Destin, 2026-09-17: "cant exit the settings panel
          sometimes"). Earlier in the DOM, the scrim wins. */}
      {/* ProjectView — full-screen artifact browser across all projects.
          Renders null when projectViewOpen === false so no DOM overhead when closed.
          z-40, the SCREEN layer: BELOW every L1–L4 overlay, so a dialog opened
          from inside it (rename, a first-time warning) shows on top. This said
          z-[8000] long after ProjectView.tsx moved it down (see its header). */}
      {/* crashName/wanted/crashClose on each screen below: a crash or failed load inside it shows a contained notice with Try again and Close
          (components/deferred-screen.tsx) instead of taking the whole app down. */}
      <ProjectView
        crashName="Projects" wanted={artifactState.projectViewOpen} crashClose={() => dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' })}
        load={screensReady || artifactState.projectViewOpen}
        // Project view homes to the focused conversation's folder on every open.
        activeSessionCwd={currentSession?.cwd}
        onNewConversation={(cwd) => { dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' }); createSession(cwd, false); }}
        // Project View closes first, as it always has, so whatever the resume
        // shows (the chat, a take-over prompt) is not under it.
        onResumeConversation={(...args) => { dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' }); return handleResumeSession(...args); }}
        defaultModel={sessionDefaults.model}
        defaultSkipPermissions={sessionDefaults.skipPermissions}
        settingsOpen={settingsOpen}
        onToggleSettings={() => setSettingsOpen((v) => !v)}
        settingsBadge={settingsBadge}
        settingsDangerBadge={settingsDangerBadge}
      />
      {/* YouCoded Pages (Phase 1 shell): the library and, above it, an open
          page. Both render null while closed, like ProjectView. "Make a page"
          and "Edit in chat" start a conversation in the current folder — the
          creator skill that turns that conversation into a page is Phase 1's
          next task, not part of this shell. */}
      <PagesView
        crashName="Pages" wanted={artifactState.pagesViewOpen} crashClose={() => dispatchArtifact({ type: 'PAGES_VIEW_CLOSED' })}
        load={screensReady || artifactState.pagesViewOpen}
        // Make a page / Edit open the new-session dialog (folder, model, the
        // rest) with the creator skill waiting in the composer — not sent, so
        // the person adds what the page should do and presses Enter. Edit
        // names the page; a project page starts in its project so the skill
        // finds the folder. The dialog leaves pages once the session exists.
        onMakePage={() => setPageCreate({ title: 'Create a page', initialInput: '/page-builder ' })}
        onEditPage={(page) => setPageCreate({
          title: `Edit ${page.name}`,
          initialInput: `/page-builder edit "${page.name}" `,
          cwd: page.home.kind === 'project' ? page.home.path : undefined,
        })}
      />
      <PageHost
        crashName="This page" wanted={artifactState.pageViewOpen} crashClose={() => dispatchArtifact({ type: 'PAGE_VIEW_CLOSED' })}
        load={screensReady || artifactState.pageViewOpen}
        settingsOpen={settingsOpen}
        onToggleSettings={() => setSettingsOpen(prev => !prev)}
        settingsBadge={settingsBadge}
        settingsDangerBadge={settingsDangerBadge} projectRoot={currentSession?.cwd ?? null}
        onCreatePage={() => setPageCreate({ title: 'Create a page', initialInput: '/page-builder ' })}
        // WHY (page start session, spec 2026-10-14): a page's button opens this SAME window, its message waiting; nothing is sent until Start, then Enter. Refused while it is open (review F2).
        onStartSession={offerPageSession}
      />
      <PageCreateDialog
        request={pageCreate}
        onCancel={() => setPageCreate(null)}
        // The form created the session; adopt it the way createSession does
        // (list entry, view mode, focus) and leave pages so the chat shows.
        // PROJECT_VIEW_CLOSED too: comments' Ask Your Assistant opens this
        // from the Projects screen, and the new chat must be what shows next.
        onCreated={(info) => { if (pageCreate?.closeSettingsOnCreate) setSettingsOpen(false); setPageCreate(null); adoptCreatedSession(info); dispatchArtifact({ type: 'PAGE_VIEW_CLOSED' }); dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' }); }}
        onManageProjects={() => { setPageCreate(null); dispatchArtifact({ type: 'PROJECT_VIEW_OPENED' }); }}
      />
      {/* The game panel now renders inside the active session's framed-shell
          right slot (passed as ChatView's gamePane prop above), so it shares the
          artifact drawer's framed chrome instead of being a separate slide-out. */}
      <SettingsPanel
        crashName="Settings" wanted={settingsOpen} crashClose={() => { setSettingsOpen(false); setSyncAutoOpen(false); setProvidersAutoOpen(false); setSpecialistsAutoOpen(false); }}
        load={screensReady || settingsOpen}
        open={settingsOpen}
        onClose={() => { setSettingsOpen(false); setSyncAutoOpen(false); setProvidersAutoOpen(false); setSpecialistsAutoOpen(false); }}
        onSendInput={(text) => {
          // Guarded: with a permission/question pending, the text would land on
          // CC's live Ink menu and the trailing \r would answer it.
          if (sessionId) guardedPtySend(sessionId, text + '\r');
        }}
        // Slash commands from settings (currently only "Build new theme with
        // Claude") route through the dispatcher instead of raw PTY text. In a
        // native session onSendInput reached guardedPtySend, which refuses and
        // whose return value was discarded — so that button did NOTHING at all
        // (handoff §2.3). Per Q5 this runs in the CURRENT session.
        onRunCommand={(command) => {
          if (!sessionId) {
            // WHY (waiting-notice T5, Destin's R-newchat answer): with no chat open, "Build new theme with Claude" opens the same new-chat
            // window Pages uses (folder, model), the theme builder waiting in the box. Card #57 (the "Your Assistant" project) will become its default folder.
            if (command.startsWith('/theme-builder')) { setPageCreate(THEME_NEW_CHAT); return; }
            setToast('Open a conversation first, then try again.'); return;
          }
          // WHY a module: an Antigravity chat runs it as if typed in its message box; the others as before (run-settings-command.ts).
          runSettingsCommand(command, {
            sessionId,
            provider: sessionsRef.current.find((x) => x.id === sessionId)?.provider,
            runThroughDispatcher: (raw) => runSlashResult(sessionId, dispatchSlashCommand({
              raw,
              sessionId,
              view: viewModes.get(sessionId) || 'chat',
              files: [],
              dispatch,
              timeline: [],
              callbacks: { onResumeCommand: () => setResumeRequested(true), getUsageSnapshot, onOpenPreferences: () => setPreferencesOpen(true), onToast: (msg: string) => setToast(msg), getSessionState: (sid: string) => chatStateMapRef.current.get(sid), onOpenModelPicker: () => setModelPickerOpen(true), onModelSwitchCommand: handleModelSwitchCommand },
              deferUiEffectsToRuntime: sessionsRef.current.find((x) => x.id === sessionId)?.provider === 'native',
            })),
            sendToTerminal: (text) => guardedPtySend(sessionId, text),
            notHere: (cmd) => commandNotHere(sessionId, cmd),
            // WHY: in an Antigravity chat the command goes through its message box; when that is not on screen nothing was sent, so say so.
            notSent: (cmd) => setToast(`${cmd} wasn't sent: this chat's message box isn't on screen. Open the chat and try again.`),
          });
        }}
        hasActiveSession={!!sessionId}
        // Task 10: Settings → Specialists needs the active session's cwd to
        // show that project's OWN .claude/agents specialists, not just the
        // two global sources — sourced from the same artifactState this
        // ArtifactProvider tree already holds (SpecialistEnvelope reads the
        // same field for the same reason).
        activeSessionCwd={sessionId ? artifactState.sessionCwd[sessionId] : undefined}
        onOpenThemeMarketplace={() => { setSettingsOpen(false); openMarketplace('themes'); }}
        onPublishTheme={(slug) => { setSettingsOpen(false); setPublishThemeSlug(slug); }}
        // Model Providers popup → Claude Code section → opens the /config prefs popup.
        onOpenClaudePreferences={() => { setSettingsOpen(false); setPreferencesOpen(true); }}
        syncAutoOpen={syncAutoOpen}
        onSyncAutoOpenHandled={() => setSyncAutoOpen(false)}
        providersAutoOpen={providersAutoOpen}
        onProvidersAutoOpenHandled={() => setProvidersAutoOpen(false)}
        specialistsAutoOpen={specialistsAutoOpen}
        onSpecialistsAutoOpenHandled={() => setSpecialistsAutoOpen(false)}
        // Help & feedback → Show me around: replays the tour from stop one.
        onShowMeAround={() => { setSettingsOpen(false); setTourOpen(true); }}
      />

      {/* The buddy's tour, then its tips — one bubble at a time, so the tip
          host stays out while the tour is up. Design:
          docs/archive/specs/2026-09-10-first-run-guide-design.md */}
      {tourOpen ? (
        <GuideTour onOpenScreen={openGuideScreen} onExit={exitTour} onMarketplace={() => { setSettingsOpen(false); openMarketplace('themes'); }} />
      ) : (
        <GuideTipHost busy={guideBusy} />
      )}
      {/* The first-time warnings the welcome form and the status-bar chip raise. */}
      {skipWarning}
      {smallModelWarning}
      {fullAutoWarning}
      {agyAutoWarning}
      <AgyNoticeDialog />
      {quitPrompt && (
        <QuitSessionsPrompt
          count={quitPrompt.sessions}
          reason={quitPrompt.reason}
          onCancel={() => answerClose({ close: false })}
          onConfirm={(reopen) => answerClose({ close: true, reopen })}
        />
      )}
      {/* Welcome back: its own instance, so the everyday Resume browser keeps
          its search/filter state and open/close behaviour untouched. */}
      {welcomeBackMode && (
        <ResumeBrowser
          crashName="Past conversations" wanted crashClose={welcomeBackDone}
          load
          open
          onClose={welcomeBackDone}
          onResume={handleResumeSession}
          defaultModel={sessionDefaults.model}
          defaultSkipPermissions={sessionDefaults.skipPermissions}
          welcomeBack={welcomeBackMode}
          notice={resumeNotice}
          onNoticeDismiss={() => setResumeNotice(null)}
        />
      )}
      <ResumeBrowser
        crashName="Past conversations" wanted={resumeRequested} crashClose={() => setResumeRequested(false)}
        load={screensReady || resumeRequested}
        open={resumeRequested}
        onClose={() => setResumeRequested(false)}
        onResume={handleResumeSession}
        defaultModel={sessionDefaults.model}
        defaultSkipPermissions={sessionDefaults.skipPermissions}
        notice={welcomeBackMode ? null : resumeNotice}
        onNoticeDismiss={() => setResumeNotice(null)}
      />
      <CloseSessionPrompt
        open={closePromptFor !== null}
        sessionName={sessions.find((s) => s.id === closePromptFor)?.name ?? closePromptName /* WHY live first: the prompt renames now (close-session-1); a peer window's session keeps its captured name */}
        sessionId={closePromptFor}
        onCancel={() => { setClosePromptFor(null); setClosePromptName(undefined); }}
        onCloseAnyway={() => {
          // WHY (W-2): after a failed save, the person may close without the choices that would not land.
          const id = closePromptFor;
          if (id) { const n = closePromptName ?? sessions.find((s) => s.id === id)?.name; lastClosedRef.current = { id, name: n }; closeNow(id, n); }
          setClosePromptFor(null);
          setClosePromptName(undefined);
        }}
        onConfirm={async (result) => {
          const id = closePromptFor;
          if (!id) return [];
          // Every field is a DELTA vs. what the prompt loaded on open — reserved
          // flags whose value moved, tags toggled on/off, the note if it changed.
          // `flags` carries a VALUE per entry, not just a list to set true — a
          // Priority the user un-toggled has to be cleared, the same way an
          // un-toggled tag is (see CloseSessionPrompt's onConfirm doc comment).
          // WHY awaited, and the chat stays open when a write fails (R-1, code review 2026-11-18): these were
          // fire-and-forget with the failure swallowed, so a tag, pin or note the person chose vanished
          // when the chat closed. The prompt shows which parts failed and offers Try again.
          const failed = await applyCloseChoices(id, result);
          if (failed.length > 0) return failed;
          const n = closePromptName ?? sessions.find((s) => s.id === id)?.name;
          lastClosedRef.current = { id, name: n };
          closeNow(id, n);
          setClosePromptFor(null);
          setClosePromptName(undefined);
          return [];
        }}
      />
      <PreferencesPopup
        open={preferencesOpen}
        onClose={() => setPreferencesOpen(false)}
        // Advanced → switch to terminal view and forward /config to Claude Code's
        // native TUI. The user sees the full config menu rendered in xterm.
        onOpenAdvanced={() => {
          if (!sessionId) return;
          showTerminalView(sessionId);
          // Small delay so the view switch happens before input lands.
          // pty-worker will auto-split "/config\r" into "/config" + 600ms + "\r"
          // to avoid Ink's paste timer swallowing Enter. Guarded: with a prompt
          // pending, "/config\r" would answer CC's live Ink menu instead.
          setTimeout(() => guardedPtySend(sessionId, '/config\r'), 50);
        }}
        // "Advanced" opens Claude Code's own /config screen by typing into the
        // PTY. A native session has no PTY; a shell session has one, but it is
        // the user's shell — /config there is just a wrong command typed at
        // their prompt. Both hide the button.
        // WHY the antigravity clause: /config is Claude Code's own screen typed into a PTY; the old two-clause test admitted Antigravity.
        // The first two clauses stay verbatim because scripts/ast-grep/rules/shell-session-no-claude-ui.yml pins that text.
        showAdvanced={isClaudeCode(currentSession?.provider)}
      />
      <ModelPickerPopup
        // A shell session has no model, so it must never open the picker — the
        // popup would offer Claude Code aliases whose only effect would be
        // typing "/model sonnet" at the user's shell prompt. Its two entry
        // points (the composer and the status bar) are already gone for a shell
        // session; this closes the third — a /model typed into a command list
        // while Settings is open.
        // Antigravity gets the popup too, but it shows only agy's own model list (ModelPickerPopup branches on the provider).
        open={modelPickerOpen && hasModelPickerPopup(currentSession?.provider)}
        onClose={() => setModelPickerOpen(false)}
        sessionId={sessionId}
        // The popup only knows real ModelAlias values (highlights the active
        // row) — 'unknown' has no row to highlight, so pass null, same as
        // "no session yet".
        currentModel={currentModel === 'unknown' ? null : currentModel}
        onSelectModel={(m) => {
          if (!sessionId) return;
          // Send first, guarded (pending-prompt gate) — refusing before the
          // optimistic state writes keeps the model pill truthful when the
          // command never reached CC. Mirrors cycleModel.
          if (!guardedPtySend(sessionId, `/model ${m}\r`)) return;
          rememberSessionModel(sessionId, m);
          setPendingModel(m);
          postSwitchTurnReady.current = false;
          (window.claude as any).model?.setPreference(m);
        }}
        // /fast and /effort are PTY writes just like /model — route them
        // through the same pending-prompt gate so they can't answer a live Ink
        // menu (stray-Enter fix, youcoded#110). Returns false when refused so
        // the popup skips its optimistic state writes.
        // An inactive chat has nothing running to tell: effort and fast are saved as the preference, as with no chat open.
        sendPtyCommand={(text) => (pastOnScreen ? true : sessionId ? guardedPtySend(sessionId, text) : false)}
        // WHY (Destin, 2026-12-11: "i dont want a separate selector popup. it should me the same normal model status
        // bar chip popup used for active sessions"): on an inactive chat this same popup keeps the choice for when
        // the chat is continued (pastPick) instead of switching a running assistant, and the chip shows it at once.
        onPickForLater={pastOnScreen ? (c) => {
          const t = pastTabRef.current; if (!t) return;
          // WHY three-way (merge): master compared native vs not; with Antigravity a Claude pick must not land on an Antigravity chat either.
          if (!pastPickFits(t.chat.provider, c)) return;
          setPastPick({ tabId: t.tabId, choice: c });
          if (c.runtime === 'claude') { const alias = matchModelAlias(c.alias); if (alias !== 'unknown') setSessionModels((m) => new Map(m).set(t.tabId, alias)); }
        } : undefined}
        // Effort on an unopened Antigravity chat: kept for when it is continued, like the model pick (pastAgyEffort).
        onPickEffortForLater={pastOnScreen && pastTab?.chat.provider === 'antigravity' ? (level) => {
          const t = pastTabRef.current; if (t) setPastAgyEffort({ tabId: t.tabId, level });
        } : undefined}
        agyEffortForLater={pastOnScreen && pastAgyEffort?.tabId === pastTab?.tabId ? pastAgyEffort?.level : undefined}
        provider={currentSession?.provider}
        // Native model picker — the live bound modelId + a refresh callback so
        // the header reflects a mid-session swap (SessionInfo.model is the pill's
        // source; setBinding is in-memory, so we must update it here).
        currentModelId={currentSession?.provider === 'native' || currentSession?.provider === 'antigravity' ? currentSession?.model : undefined}
        // WHY the chat comes from the popup: a switch can answer after the user moved to another chat, and the model belongs to the
        // chat it was switched in, never whichever chat is on screen by then (session-model-update.ts).
        onNativeModelChanged={nativeModelChangedHandler(setSessions)}
        // U11 Summarize and switch: the chat's usual compacting card. The switch
        // call's answer ends it (awaitsResult), never the 3-minute watchdog.
        onNativeSummaryPending={(sid, pending, operationId) => dispatch(pending
          ? { type: 'COMPACTION_PENDING', sessionId: sid, cardId: operationId, beforeContextTokens: null, awaitsResult: true }
          : { type: 'COMPACTION_CANCELLED', sessionId: sid, operationId })}
      />
      {/* Open tasks popup — rendered at App root so it escapes any inner stacking context.
          Reads from the single `openTasks` useSessionTasks instance declared in AppInner. */}
      {sessionId && (
        <OpenTasksPopup
          open={openTasksPopupOpen}
          tasks={openTasks.tasks}
          onClose={() => setOpenTasksPopupOpen(false)}
          onMarkInactive={openTasks.markInactive}
          onUnhide={openTasks.unhide}
        />
      )}
      {/* Full-screen glass marketplace + library destinations. MarketplaceProvider
          is now app-wide (root provider tree) so ThemeScreen can also consume it.
          (The "Browse all themes" button that used to deep-link the Library's
          Themes tab was removed in Phase C, 2026-08-27, so no initialTab is passed.) */}
      {(activeView === 'marketplace' || activeView === 'library') && (
        activeView === 'marketplace' ? (
          <MarketplaceScreen
            crashName="Marketplace" wanted crashClose={() => { setActiveView('chat'); setMarketplaceInitialType(undefined); setMarketplaceInitialDetailId(undefined); }}
            load
            onExit={() => { setActiveView('chat'); setMarketplaceInitialType(undefined); setMarketplaceInitialDetailId(undefined); }}
            settingsOpen={settingsOpen}
            onToggleSettings={() => setSettingsOpen((v) => !v)}
            settingsBadge={settingsBadge}
            settingsDangerBadge={settingsDangerBadge}
            onOpenLibrary={() => { setActiveView('library'); setMarketplaceInitialType(undefined); setMarketplaceInitialDetailId(undefined); }}
            onOpenShareSheet={(id) => setShareSkillId(id)}
            onOpenThemeShare={(slug) => setPublishThemeSlug(slug)}
            initialTypeChip={marketplaceInitialType}
            initialDetailId={marketplaceInitialDetailId}
            onDetailConsumed={clearMarketplaceInitialDetail}
          />
        ) : (
          <LibraryScreen
            crashName="Library" wanted crashClose={() => setActiveView('chat')}
            load
            onExit={() => setActiveView('chat')}
            settingsOpen={settingsOpen}
            onToggleSettings={() => setSettingsOpen((v) => !v)}
            settingsBadge={settingsBadge}
            settingsDangerBadge={settingsDangerBadge}
            onOpenMarketplace={() => setActiveView('marketplace')}
            onOpenShareSheet={(id) => setShareSkillId(id)}
            onOpenThemeShare={(slug) => setPublishThemeSlug(slug)}
          />
        )
      )}
      {publishThemeSlug && (
        <ThemeShareSheet themeSlug={publishThemeSlug} onClose={() => setPublishThemeSlug(null)} />
      )}
      {shareSkillId && (
        <ShareSheet skillId={shareSkillId} onClose={() => setShareSkillId(null)} />
      )}
      {/* Change 44: the hand-rolled strip (its own bg-panel/border-edge/shadow-lg
          AND its own z-50, outside Overlay.tsx's authority) is now the shared
          <Toast>. The primitive owns auto-dismiss, which is why 14 setTimeout
          calls came out of this file — every one of them was a chance to leak a
          timer past unmount. */}
      <StartupNotices />
      <FloatingNotices />
      {/* "Report bug" on a model switch that failed twice (memoWhileClosed would be overkill: it renders nothing while closed). */}
      {modelReportOpen && <BugReportPopup open onClose={() => setModelReportOpen(false)} context={{ surface: 'Model switch' }} />}
      {/* Plan 2b Task 9 — conversation-lease takeover dialog (3-state redesign,
          Destin sign-off 2026-07-23). L2 popup via the shared Scrim/OverlayPanel
          primitives (theme-driven scrim/blur/shadow; PITFALLS → Overlays). Plain
          words, no status glyphs. 'confirm' asks to take a live session over;
          'force' asks after a DELIVERED request went unanswered; 'undeliverable'
          is the honest state where the hub never reached the holder at all — see
          takeover-dialog-copy.ts for why these are worded differently (never
          blame a device for "not responding" to a request it never received). */}
      {takeoverPrompt && (() => {
        const copy = takeoverDialogCopy(takeoverPrompt.phase, takeoverPrompt.device);
        // Bold just the device name within `lead` for the two richer phases —
        // the copy module returns plain interpolated strings (no JSX
        // dependency, so its output stays pinnable); splitting here is the only
        // place that needs to know about the `font-medium` span.
        const boldDevice = (text: string) => {
          const idx = text.indexOf(takeoverPrompt.device);
          if (idx === -1) return text;
          return (
            <>
              {text.slice(0, idx)}
              <span className="font-medium">{takeoverPrompt.device}</span>
              {text.slice(idx + takeoverPrompt.device.length)}
            </>
          );
        };
        const infoTip = (
          <AnchorTip label="How taking over works" title="Taking over a conversation" className="ml-1 -mb-px align-middle">
            <p>{HANDOFF_EXPLANATION}</p>
          </AnchorTip>
        );
        return (
          <>
            {/* WHY titled, with the ✕ (final-fixes#Q-TO, Destin approved "Take over this conversation?"
                / "That device can't be reached": it was the one popup with no title and no ✕) and the
                shared one-job layout (popup-cards-2/-3): one card holding the words and the stacked
                buttons, main on top, in every phase. Wording unchanged. */}
            <Dialog
              screen={`chat/takeover/${takeoverPrompt.phase}`}
              open
              onClose={() => resolveTakeover(false)}
              size="panel"
              title={takeoverPrompt.phase === 'undeliverable' ? 'That device can’t be reached' : 'Take over this conversation?'}
            >
              {(() => {
                const actions = <>
                  <Button onClick={() => resolveTakeover(true)}>{takeoverPrompt.phase === 'claim-denied' ? 'Try again' : 'Take over'}</Button>
                  <Button variant="secondary" onClick={() => resolveTakeover(false)}>{takeoverPrompt.phase === 'claim-denied' ? 'Leave it' : 'Never mind'}</Button>
                </>;
                // Every phase boxed alike (popup-cards-6#T-1, Destin: ask/taken back "should have the
                // box/card styling of no answer/cant reach") — no short-question exception here.
                return <OneJobCard actions={actions}>
                  <OneJobText><p>{boldDevice(copy.lead)}{infoTip}</p>{copy.consequence && <p>{copy.consequence}</p>}</OneJobText>
                </OneJobCard>;
              })()}
            </Dialog>
          </>
        );
      })()}
      {/* Task 6 — pre-resume model picker for a native conversation resumed
          from a call site with no inline picker of its own (the Resume
          Browser's expanded row has one and never opens this — see
          pendingNativeResume's doc comment above). Same unified <ModelPicker>
          as the Resume Browser, SCOPED to native (a resume cannot move a
          conversation across runtimes, so offering Claude models here would be
          a pick that cannot be honoured). Resume stays disabled until a binding
          exists — Destin's ruling forbids auto-launching one. Cancel discards
          the pending resume entirely (no partial/implicit resume). */}
      {pendingNativeResume && (
        <>
          <Dialog
            screen="chat/resume/pick-model" open
            // Dismissal stays suppressed while the resume is in flight.
            onClose={() => { if (pendingNativeResuming) return; if (pendingNativeResume) giveBackPastMessageRef.current(pendingNativeResume.claudeSessionId); setPendingNativeResume(null); setPendingNativeBinding(null); }}
            // WHY no card: the dropdown and buttons sit bare (popup-cards-2#A-4, Destin: "fine as bare dropdown w buttons").
            size="panel" title="Choose a model to resume with" busy={pendingNativeResuming}
          >
            <div className="flex flex-col gap-3"><ModelPicker
              value={pendingNativeBinding ? { runtime: 'native', providerId: pendingNativeBinding.providerId, modelId: pendingNativeBinding.modelId } : null}
              onSelect={(c) => { if (c.runtime === 'native') setPendingNativeBinding({ providerId: c.providerId, modelId: c.modelId }); }}
              includeClaude={false}
              onManageModels={() => { setProvidersAutoOpen(true); setSettingsOpen(true); }}
            />
            <div className="flex justify-end gap-2">
              <Button
                variant="secondary"
                size="lg"
                disabled={pendingNativeResuming}
                onClick={() => { if (pendingNativeResume) giveBackPastMessageRef.current(pendingNativeResume.claudeSessionId); setPendingNativeResume(null); setPendingNativeBinding(null); }}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                size="lg"
                disabled={!pendingNativeBinding || pendingNativeResuming}
                onClick={async () => {
                  const p = pendingNativeResume;
                  const binding = pendingNativeBinding;
                  if (!p || !binding) return;
                  // Keep the modal open until the create acks (Task 6 review ack-gap).
                  // On success it closes; on failure it stays open — handleResumeSession
                  // has already surfaced the honest reason via a toast — so the user
                  // can retry or pick a different model instead of facing a blank pill.
                  setPendingNativeResuming(true);
                  const ok = await handleResumeSession(p.claudeSessionId, p.projectSlug, p.projectPath, undefined, undefined, p.launchInNewWindow, 'native', binding, p.savedName);
                  setPendingNativeResuming(false);
                  if (ok) { setPendingNativeResume(null); setPendingNativeBinding(null); }
                }}
              >
                {pendingNativeResuming ? 'Resuming…' : 'Resume'}
              </Button>
            </div>
            </div>
          </Dialog>
        </>
      )}
      <ZoomOverlay
        zoomPercent={zoomPercent}
        visible={zoomVisible}
        onZoomIn={handleZoomIn}
        onZoomOut={handleZoomOut}
        onZoomReset={handleZoomReset}
      />
    </div>
    </ArtifactProvider>
  );
}

// view is forwarded so InputBar's slash-command dispatcher can behave
// differently in chat vs terminal view (e.g. /config opens Preferences in
// chat view but passes through to Claude Code's TUI in terminal view).
// getUsageSnapshot lets /cost and /usage snapshot live stats from App state.
import type { UsageSnapshot } from './state/chat-types';
import type { SessionChatState } from './state/chat-types';
const ChatInputBar = React.forwardRef<InputBarHandle, { sessionId: string; view?: ViewMode; onOpenDrawer: (searchMode: boolean) => void; onCloseDrawer?: () => void; onDrawerSearch?: (query: string) => void; disabled?: boolean; sendBlocked?: boolean; minimal?: boolean; onResumeCommand?: () => void; getUsageSnapshot?: (sessionId: string) => UsageSnapshot | null; onOpenPreferences?: () => void; onToast?: (msg: string) => void; onSendBlocked?: React.ComponentProps<typeof InputBar>['onSendBlocked']; getSessionState?: (sessionId: string) => SessionChatState | undefined; onOpenModelPicker?: () => void; onModelSwitchCommand?: (alias: ModelAlias) => 'sent' | 'blocked' | 'ineligible'; initialInput?: string; initialAttachments?: string[]; provider?: 'claude' | 'native'; connection?: React.ComponentProps<typeof InputBar>['connection']; onSendInstead?: React.ComponentProps<typeof InputBar>['onSendInstead'] }>(
  function ChatInputBar({ sessionId, view, onOpenDrawer, onCloseDrawer, onDrawerSearch, disabled, sendBlocked, minimal, onResumeCommand, getUsageSnapshot, onOpenPreferences, onToast, onSendBlocked, getSessionState, onOpenModelPicker, onModelSwitchCommand, initialInput, initialAttachments, provider, connection, onSendInstead }, ref) {
    return <InputBar ref={ref} sessionId={sessionId} view={view} onOpenDrawer={onOpenDrawer} onCloseDrawer={onCloseDrawer} onDrawerSearch={onDrawerSearch} disabled={disabled} sendBlocked={sendBlocked} minimal={minimal} onResumeCommand={onResumeCommand} getUsageSnapshot={getUsageSnapshot} onOpenPreferences={onOpenPreferences} onToast={onToast} onSendBlocked={onSendBlocked} getSessionState={getSessionState} onOpenModelPicker={onOpenModelPicker} onModelSwitchCommand={onModelSwitchCommand} initialInput={initialInput} initialAttachments={initialAttachments} provider={provider} connection={connection} onSendInstead={onSendInstead} />;
  },
);

// Dev-only profiler for the AppInner perf work, read via the dev window's
// console or scripts/cdp-eval.mjs against the DEV instance. Statically dead
// code in production builds (DEV-gated), tree-shaken by Vite.
//
// TWO distinct metrics — read BOTH:
// - appInnerRenders — how many times the AppInner COMPONENT itself re-rendered.
//   This is the tranche-1 metric. Before the tranche it climbed ~1:1 with
//   transcript dispatches during streaming; after, it should stay near-flat
//   (only dot-color/attention/active-model/session-switch changes). Counted by
//   a no-dep effect INSIDE AppInner (see its body), not here.
// - subtreeCommits / totalMs / maxMs — React.Profiler stats for the whole
//   AppInner SUBTREE. These stay high during streaming because ChatView
//   re-renders per transcript event BY DESIGN (the visible session's view must
//   update). That child cost is what a FUTURE tranche (memoized BottomChrome/
//   ContentArea) targets — it is NOT what tranche 1 changed, so don't read it
//   as the tranche-1 result.
declare global { interface Window { __appInnerProfile?: { appInnerRenders: number; subtreeCommits: number; totalMs: number; maxMs: number; since: number; reset: () => void } } }
function ensureAppInnerProfile() {
  if (!window.__appInnerProfile) {
    window.__appInnerProfile = {
      appInnerRenders: 0, subtreeCommits: 0, totalMs: 0, maxMs: 0, since: Date.now(),
      reset() { this.appInnerRenders = 0; this.subtreeCommits = 0; this.totalMs = 0; this.maxMs = 0; this.since = Date.now(); },
    };
  }
  return window.__appInnerProfile;
}
function AppInnerProfiler({ children }: { children: React.ReactNode }) {
  // @ts-ignore TS1343 — import.meta is intercepted by Vite at build time
  if (!import.meta.env.DEV) return <>{children}</>;
  ensureAppInnerProfile();
  const onRender: React.ProfilerOnRenderCallback = (_id, _phase, actualDuration) => {
    const p = window.__appInnerProfile!;
    p.subtreeCommits += 1;
    p.totalMs += actualDuration;
    if (actualDuration > p.maxMs) p.maxMs = actualDuration;
  };
  return <React.Profiler id="AppInner" onRender={onRender}>{children}</React.Profiler>;
}

// ─── R12: the one-time Linux buddy hide ────────────────────────────────────
// Design §6 of docs/archive/design/2026-09-04-linux-buddy-helper/.
//
// WHAT THE USER SEES: a Linux user who already had the buddy switched on finds it
// OFF exactly once, the first time they launch the version that adds the KDE
// helper. Turning it back on is one click in Settings → Buddy floater, and that
// click is where the helper is offered. Nothing pops up at launch (R13).
//
// WHY it has to happen at all: before this version the buddy appeared on Wayland
// but could not be dragged. Leaving it switched on would put a stuck buddy back on
// screen with no explanation; hiding it once turns "it's broken" into "it's off,
// switch it on and it asks you a question".
//
// WHY IT IS NOT "every Linux user" (design §4, revision 7): only a buddy that is
// actually broken gets hidden. On Linux X11 — and on Wayland sessions whose
// windows are really XWayland ones, which look identical from every environment
// variable — the app moves its own windows perfectly well and the buddy has
// always worked. Hiding THEIR buddy would take away something that was fine, and
// they could not get it back: the switch is where the hiding is undone, and a
// user who never needed a helper would be handed a consent card for one. So the
// question this asks the desktop is "does the buddy need a helper here, and is
// one missing?" — nothing else qualifies.
//
// WHY IN THE RENDERER, not the main process: the preference is
// localStorage['youcoded-buddy-enabled'], which only the renderer can read or
// write — a main-process one-shot cannot clear it.
const BUDDY_LINUX_HIDE_MIGRATION_KEY = 'youcoded-buddy-linux-hidden-once';

// Exported for tests/buddy-linux-migration.test.ts. Resolves to what it did, so a
// test can prove "exactly once" rather than inferring it from storage.
export async function runBuddyLinuxHideMigration(): Promise<
  'hid' | 'nothing-to-hide' | 'already-run' | 'skipped'
> {
  // The three buddy renderers (and the dormant overlay one) are separate windows
  // running this same App module. They share the profile's localStorage, so
  // without this guard the migration would run up to four times per launch and,
  // worse, could fire inside a buddy window after the main window had already
  // been re-enabled by the user.
  if (buddyMode) return 'skipped';
  // Remote browsers and Android: same Electron-only probe the boot effect uses
  // below. A phone has no buddy and no KDE, and every buddy method there throws.
  if (!(window as any).claude?.window) return 'skipped';
  if (localStorage.getItem(BUDDY_LINUX_HIDE_MIGRATION_KEY) === '1') return 'already-run';
  // The desktop's own three-fact answer, NOT "is this Linux". This one call is
  // the difference between hiding a broken buddy and taking a working one away.
  let helper: { needed?: boolean; installed?: boolean } | undefined;
  try {
    helper = await window.claude.buddy?.helperStatus?.();
  } catch {
    // Never let a boot-time IPC failure take the launch path down: if we cannot
    // tell what kind of desktop this is, we change nothing and try again next
    // launch. Doing nothing costs the user exactly today's behaviour.
    return 'skipped';
  }
  // No helper is wanted here (Windows, macOS, Linux/X11, XWayland): the buddy is
  // not broken, so there is nothing to hide. Deliberately WITHOUT writing the
  // marker — someone who is on X11 today and logs into a Wayland session
  // tomorrow still gets their one hide on the launch where it would matter.
  if (!helper?.needed) return 'skipped';
  // The helper is already in place, so the buddy can be dragged and works as
  // promised. Hiding it would be a mystery, not a rescue.
  if (helper.installed) return 'skipped';
  // The marker is written whether or not the buddy was on, so this is a true
  // one-shot: a user who switches the buddy back on is never hidden again.
  localStorage.setItem(BUDDY_LINUX_HIDE_MIGRATION_KEY, '1');
  if (localStorage.getItem('youcoded-buddy-enabled') !== '1') return 'nothing-to-hide';
  localStorage.setItem('youcoded-buddy-enabled', '0');
  return 'hid';
}

// The launch path for the buddy, extracted from the effect below so the ordering
// it depends on is testable: the R12 one-shot must finish BEFORE the preference
// is read, or a launch would still re-open the buddy this version means to hide.
export async function bootBuddyOnLaunch(): Promise<void> {
  if (buddyMode) return;
  // Fix: buddy.show() is an error-throwing stub in remote-shim (browser and
  // Android). Optional chaining does NOT help — the stub exists, it throws —
  // so a remote client with this flag set in localStorage threw out of this
  // effect and RootErrorBoundary replaced the whole app with "YouCoded failed
  // to start". Gate on window.claude.window, the Electron-only window-controls
  // surface the shim deliberately omits; getPlatform() is NOT usable here
  // because a remote browser's platform is not one value: a touch-first phone
  // reports 'browser', but a mouse-first browser keeps the host's 'desktop'
  // (remote-shim auth:ok), and the paired Android app reports 'android'.
  if (!(window as any).claude?.window) return;
  await runBuddyLinuxHideMigration();
  if (localStorage.getItem('youcoded-buddy-enabled') !== '1') return;
  // show() can now answer "no" (design §5) — a Wayland desktop whose helper has
  // gone missing since last launch refuses rather than putting a buddy on screen
  // that cannot be dragged. When it does, the stored preference is cleared, so
  // Settings → Buddy floater does not sit there reading "On" with nothing on the
  // desktop. The refusal itself is main's to explain; the launch path stays
  // silent (R13: no dialog interrupts you).
  try {
    // Floating mascot or taskbar icon — whichever Settings last saved.
    const res = await window.claude.buddy?.show?.(readBuddyStyle());
    if (res && res.ok === false) localStorage.setItem('youcoded-buddy-enabled', '0');
  } catch { /* a throwing bridge is not a refusal — leave the preference alone */ }
}

export default function App() {
  // Perf lab: React has mounted the app shell (first commit).
  useEffect(() => { performance.mark('yc:app-mounted'); }, []);

  // Auto-show buddy on launch if the user previously enabled it. The effect
  // is called unconditionally (React rules-of-hooks) but no-ops inside
  // buddy windows themselves — only the main window should re-open the
  // buddy. Optional chaining guards against preload not being ready.
  useEffect(() => {
    void bootBuddyOnLaunch();
  }, []);

  // Buddy windows render as isolated placeholders without main-app providers
  if (buddyMode === 'buddy-mascot') return <BuddyMascotApp />;
  if (buddyMode === 'buddy-chat') return <BuddyChatApp />;
  if (buddyMode === 'buddy-bar') return <BuddyBarApp />;
  // There is no fourth buddy mode. A `buddy-overlay` mode (the whole floater as
  // DOM inside one screen-sized window) existed until 2026-09-16 but no
  // platform ever reached it; on Linux Wayland the buddy is these three real
  // windows, moved by the KWin helper.

  // Main app wrapped in providers
  return (
    // Root boundary catches provider-level crashes that sub-tree boundaries can't.
    // Uses inline styles only — no theme tokens, no context — so it renders even
    // when ThemeProvider itself is the thing that crashed.
    <RootErrorBoundary>
      {/* EscCloseProvider owns capture-phase ESC routing — must wrap all
          overlay-bearing providers so every overlay is a descendant. Buddy
          windows (early-returned above) don't need it. */}
      <EscCloseProvider>
      <ThemeProvider>
        <ThemeBg />
        <ThemeEffects />
        {/* Fix: AccountProvider sits outside SkillProvider so marketplace-
            context can consume auth state without introducing a circular dependency.
            MarketplaceStatsProvider sits inside auth so it can co-exist with auth
            state, but outside SkillProvider/GameProvider/ChatProvider which may
            eventually consume live stats via useMarketplaceStats(). */}
        <AccountProvider>
          {/* Always-mounted, self-driven overlay: shows a one-time handle prompt
              right after sign-in (renders nothing when not applicable). Lives here
              so it can consume useAccount() regardless of the active view. */}
          <HandlePrompt />
          <MarketplaceStatsProvider>
              <SkillProvider>
                <GameProvider>
                  <ChatProvider>
                    {/* MarketplaceProvider lifted to app root so ThemeScreen in
                        SettingsPanel (outside the library/marketplace view) can
                        consume useMarketplace() for the favorites star + filter. */}
                    <MarketplaceProvider>
                      <AppInnerProfiler>
                        <AppInner />
                      </AppInnerProfiler>
                    </MarketplaceProvider>
                  </ChatProvider>
                </GameProvider>
              </SkillProvider>
          </MarketplaceStatsProvider>
        </AccountProvider>
      </ThemeProvider>
      </EscCloseProvider>
    </RootErrorBoundary>
  );
}

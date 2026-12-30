import { OPEN_TERMINAL_VIEW_EVENT } from './utils/open-terminal-view';
import { openModelSettings } from './components/model/ChooseHowPowered';
import { nativeModelChangedHandler } from './state/session-model-update';
import { SHOW_PROJECT_EVENT } from './state/show-project';
import { useSessionRegistry } from './hooks/useSessionRegistry';
import { useWindowOwnershipFeed } from './hooks/useWindowOwnershipFeed';
import { TakeoverDialog } from './components/TakeoverDialog';
import { ResumeModelDialog } from './components/ResumeModelDialog';
import { CloseChatPrompt } from './components/CloseChatPrompt';
import { useGuideTour } from './hooks/useGuideTour';
import { usePhoneFirstScreen } from './hooks/usePhoneFirstScreen';
import { useQuitPrompt } from './hooks/useQuitPrompt';
import { useChatViewKeys } from './hooks/useChatViewKeys';
import { usePermissionCycling } from './hooks/usePermissionCycling';
import { useSessionStatuses } from './hooks/useSessionStatuses';
import { useAppPlaces } from './hooks/useAppPlaces';
import { useSettingsBadges } from './hooks/useSettingsBadges';
import { useModelSwitching } from './hooks/useModelSwitching';
import { useGames } from './hooks/useGames';
import { useAppBackButton } from './hooks/useAppBackButton';
import { useHostStatusData } from './hooks/useHostStatusData';
import { useChatFeeds } from './hooks/useChatFeeds';
import { useArtifactFeeds } from './hooks/useArtifactFeeds';
import { useShowOpenChat } from './hooks/use-show-open-chat';
import { arriving, matchModelAlias, matchPermissionMode, PERMISSION_MODES, type EndedInfo } from './state/session-registry';
import { noteSkipChoice, takeSkipChoice } from './state/skip-choice';
import { MeshContinueAskGate, MeshStaleGate } from './components/mesh/mesh-gate';
import { limitSentence } from '../shared/watch-limits';
import { OPEN_RESUME_LIST_EVENT } from './components/mesh/phone-past-chat';
import { guardDirtyEditor, guardProjectEditor } from './components/artifact-views/dirty-editor-guard';
import './bootstrap/terminal-bridge';
import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo, useSyncExternalStore } from 'react';
import type { PageSummary } from '../shared/pages-types';
import { newSendId } from './state/send-ids';
import { readOnceArrived } from './state/past-chat-arriving';
import { claimFirstMessage, takeFirstMessage, holdForStartingChat, noteStartingPress, hasFirstMessage, holdFirstMessage, releaseFirstMessage, openPastChat, takeSavedMessages, useTabsWithWaitingMessage, clearPastChatRequest, usePastChatRequest, pastTabId, isPastTabId, pastResumeModel, pastPickFits, type PastChat, type HeldMessage } from './state/past-chat-reader';
import { holdHistoryUntilPage } from './state/session-fill';
import { countTyping, movedOn, placeNow, wasStartedHere, type ScreenPlace } from './state/screen-place';
import { sendWaitingOffScreen } from './state/waiting-send';
import { reopenPhoneMenu, openPhoneMenuSoon, closePhoneMenuNow, usePhoneMenuOpen } from './components/header/phone-screen-menu';
import { goPhone, registerPhoneNav } from './components/header/phone-tabs';
import { usePhoneLayout } from './hooks/use-phone-layout';
import { PhonePlaceFoot, usePhonePlaceSwipe } from './components/header/phone-place-nav';
import WallpaperBackdrop from './components/WallpaperBackdrop';
import { PhoneFirstSessionFrame, phoneNoChatYet } from './components/header/phone-first-session';
import { announceSwitch, announceNoSession, noteSwitchIntent, switchKindOf } from './state/switch-marks';
import { markChatClosed, markChatsOpen, markFailureSeen, noticeViewerFor, setNoticeViewer } from './state/chat-notice-store';
import { raiseCommandNotHere, raiseNotice } from './state/raise-notice';
import { commandRunsByName } from './utils/drawer-availability';
import { HANDOFF_TAKEOVER_FAILED, AGY_HANDOFF_UNAVAILABLE, LIVE_HANDOFF_UNAVAILABLE, STILL_STARTING } from './utils/notice-words';
import { sayPickRefused } from './state/refused-pick';
import { sendClaudeCommand } from './state/claude-control';
import { getWatchState, modeToShow, useWatchedNotice, useIsWatchedChat, useWatchState } from './state/watch-state';
import { chooseAfterDestroyedHere } from './state/swap-tab';
import { syncTabs, moveDraft } from './state/chat-draft';
import { sayableReason } from './utils/sayable-reason';
import { forgetUnopened, isUnopenedTab, useUnopenedChats } from './hooks/use-unopened-chats';
import { keepModelPick } from './components/mesh/model-ask';
import { useTabReplaced } from './components/mesh/use-tab-replaced';
import { useResumeHere } from './components/mesh/use-resume-here';
import { useAskAgainOnMeshChange } from './hooks/useAskAgainOnMeshChange';
import { elsewhereChat, openWhereItRuns, FRONT_TAB_EVENT } from './components/mesh/resume-elsewhere';
import { createConversationQueueActions } from './state/conversation-queue-actions';
import { SessionTerminal } from './components/SessionTerminal';
import ChatView from './components/ChatView';
import PendingHandoffView from './components/PendingHandoffView';
import { PendingHandoff, type PendingTab } from './state/pending-handoff';
import { createInstallOnStart, publishInstallTab, useInstallTab, type InstallTab } from './state/install-on-start';
import { InstallingCard, InstallFailedPane } from './components/ClaudeInstall';
import HeaderBar, { BareHeaderBar } from './components/HeaderBar';
import InputBar, { type InputBarHandle } from './components/InputBar';
import { LocalModelDownloadStrip } from './components/LocalModelDownloadStrip';
import { addToStoredDraft, bringBackDrafts } from './components/composer-draft-recovery';
import { expandDraftTokens } from './components/context-menu/compose-ref';
import StatusBar from './components/StatusBar';
import { type ModelAlias } from './components/StatusBar';
import { modelChipFor } from './components/model-chip';
import { isClaudeCode, hasModelPickerPopup } from '../shared/session-capabilities';
import { useChatViewHandlers } from './hooks/use-chatview-handlers';
import { useOpenSessionFromHost } from './hooks/use-open-session-from-host';
import { useSharedIntoApp } from './hooks/use-shared-into-app';
import { useAppScreens } from './shoot-app-screens';
import { useBuddyShow } from './hooks/useBuddyShow';
import { useKeptPane } from './components/use-kept-pane';
import { ScreenMark, useScreenOpen } from './shoot-mode';
import StartupNotices from './components/StartupNotices';
import { DevWindowLabel } from './components/DevWindowLabel';

import ErrorBoundary from './components/ErrorBoundary';
import { Button, EmptyState, ErrorState, LoadingState, StatusStrip } from './components/ui';
import { ConnectionStrip } from './components/ConnectionStrip';
import ViewToggleHint from './components/ViewToggleHint';
import { runLeaseTakeoverGate } from './state/resume-lease-gate';
import { createDrawerFilterStore } from './state/drawer-filter-store';
import { buildSessionCreateArgs } from '../shared/session-create-args';
import BrowserPanel from './components/browser/BrowserPanel';
import TerminalRightSlot from './components/TerminalRightSlot';
import { ChatProvider, useChatDispatch, useChatStore } from './state/chat-context';
import { flushTranscriptActions } from './state/transcript-batch';
import { useDropEndedSessionsOnReconnect } from './state/session-list-sync';
import { loadSessionList } from './state/session-list-load';
import {
  remotePlaceHost, remotePlaceStorages, readRemotePlace, writeRemotePlace, choosePlaceOnHydrate, chooseAfterDestroyed,
} from './state/remote-place'; // (two lines joined to stay inside this file's line budget)
import { chooseDesktopPlaceFromList, useSessionListLoaded } from './state/desktop-place';
import { ArtifactProvider, createArtifactStore } from './state/ArtifactContext';
import { useOnRemoteReconnect } from './hooks/useOnRemoteReconnect';
import { useSendReconcile } from './hooks/useSendReconcile';
import { useStaleSends } from './hooks/useStaleSends';
import { REMOTE_REFRESH_EVENT } from './remote-events';
import { useSessionDefaults } from './hooks/useSessionDefaults';
// Central slash-command router — also used by the drawer so drawer-initiated
// slash commands behave the same as typed ones (otherwise drawer bypasses InputBar's intercept).
import { isAgyUsageCard } from './state/agy-slash-commands';
import { dispatchSlashCommand, runsWithoutConnection, type DispatcherCallbacks, type DispatcherResult } from './state/slash-command-dispatcher';
import { useStatusBarData, useStatusBarDispatch } from './hooks/useStatusBarProps';
import { runNativeSlashAction, routeSlashResult } from './state/native-slash-actions';
import { GameProvider } from './state/game-context';
import { buildUsageSnapshot, type SubscriptionUsage } from './state/usage-snapshot';
import { resolveProviderType, useModelProviderType } from './hooks/use-provider-type';
import { canPtySend } from './state/pty-input-gate';
import { useBlockedSend } from './hooks/useBlockedSend';
import { buildOutgoingMessage } from './components/outgoing-message';
import { usePromptDetector } from './hooks/usePromptDetector';
import { markBootReady } from './boot-ready';
import { startsOnSetup } from './phone-backend';
import { tellSetupFinished } from './android-local-bridge';
import { endSavedChat } from './saved-chat/saved-chat';
import { SavedChatHandOver } from './saved-chat/SavedChatHandOver';
import { decideFirstRun } from './state/first-run-launch';
import { useVisualViewport } from './hooks/useVisualViewport';
import { useRemoteAttentionSync } from './hooks/useRemoteAttentionSync';
import { useSubmitConfirmation } from './hooks/useSubmitConfirmation';
import { useDirectoryTimes, useMessageTimes } from './hooks/useSessionSummaries';
import { usePresenceReport } from './hooks/usePresenceReport';
import { useRemoteWatch } from './hooks/useRemoteWatch';
import { useCompactionWatchdog } from './hooks/useCompactionWatchdog';
import { useNativeSessionUsage, useNativeContextOverride, useNativeContextWindow, useNativeContextSize, useNativeEffort, useTurnsWithUsage } from './hooks/useNativeSessionUsage';
import { useNativeSessionTotals } from './hooks/useNativeSessionTotals';
import { useZoomControls } from './hooks/useZoomControls';
import { useChromeMeasurements } from './hooks/useChromeMeasurements';
import CommandDrawer from './components/CommandDrawer';
import { TerminalScrollButtons } from './components/TerminalToolbar';
import { useStartupNotice } from './hooks/useStartupNotice';
import { useStaysTrue } from './hooks/useStaysTrue';
import { composerDisabledReason, usePendingPromptActive, startedIds, announcedAsStarted } from './state/startup-dialog-store';
import MovedGate, { EndedGate } from './components/MovedGate';
import { getVisibleScreenText, lastLines } from './hooks/terminal-registry';
import { readBuddyStyle } from './components/BuddyStyleRow';
import QuitSessionsPrompt from './components/QuitSessionsPrompt';
import { resolveNativeBinding } from './state/native-binding'; import { COPY } from '../shared/chatsearch-refs'; import { CLOSE_PROMPT_SUPPRESS_KEY, closeStops } from './components/CloseSessionPrompt';
import PreferencesPopup from './components/PreferencesPopup';
import { loadLastBinding, defaultRuntime, useAdoptDefaultAfterSetup, type Runtime } from './components/RuntimeBinding';
import { type ModelChoice } from './components/model/ModelPicker';
import ModelPickerPopup from './components/ModelPickerPopup';
import type { ModelBinding } from '../shared/provider-types';
import OpenTasksPopup from './components/OpenTasksPopup';
import { useSessionTasks } from './hooks/useSessionTasks';
import { MarketplaceProvider } from './state/marketplace-context';
import ThemeShareSheet from './components/ThemeShareSheet';
import ShareSheet from './components/ShareSheet';
import { PageCreateDialog, usePageCreate, THEME_NEW_CHAT } from './components/pages/PageCreateDialog';
import { takeExitChoice } from './state/declined-exit';
import { setGlobalShortcutsBlocked } from './utils/shortcut-gate';

import type { SkillEntry, PermissionMode, CommandEntry, SessionProvider } from '../shared/types';
import type { NativePermissionMode } from '../shared/permission-types';
import { RESUMING_NATIVE, RESUMING_CLAUDE } from '../shared/session-title';
import { createFirstPageLoader, type FirstPageLoader, type PageHint } from './state/first-page-loader';
import { createRefillRetry } from './state/refill-retry';

import FirstRunView from './components/FirstRunView';
import { getCapabilities, getPlatform, isRemoteMode, onConnectionModeChange } from './platform';
import { phoneTerminalLayout } from './device';
import { NO_FOLDER_CWD } from '../shared/no-folder';
import { deferredScreen } from './components/deferred-screen';
import { markScreensReady, useScreensReady } from './state/screens-ready';
import { announce } from './utils/announce';
import FloatingNotices from './components/FloatingNotices';
import { ThemePreviewBar } from './components/ThemePreviewBar';
import HostFilePicker from './components/HostFilePicker';
import { AttachedFileViewer } from './components/AttachedFileViewer';
import { showRoutineToast, showNeedsYou, closeNeedsYou } from './state/floating-notices';
import { plainMessage, withReason } from './utils/ipc-error';
import type { ScreenNoticeData } from './components/ScreenNotice';
import { BugReportPopup } from './components/development/BugReportPopup';
import { AgyStartError } from './components/AgyStartError';
import { AGY_COMMAND_EVENT } from './state/agy-side-feed';
import { runSettingsCommand } from './state/run-settings-command';
import { agyContextLeft, forgetAgySide, getAgySide } from './state/agy-side-store';
import { agyGroupFor } from '../shared/agy-usage';
import { agyErrorCopy } from './utils/agy-error-copy';
import { reportAgyFailure } from './state/agy-sign-in-retry';
import { AgyNoticeDeclined, createWithAgyNotice, gateAgyNotice, type StartAnswer } from './state/agy-notice';
import { AgyNoticeDialog } from './components/AgyNoticeDialog';
import { reconcilePending, confirmPending, isPending } from './state/pending-action';
import { refusedWhileDisconnected } from './state/not-connected';
import { usePhoneSessionActions } from './hooks/usePhoneSessionActions';
import { useTakeoverPrompts } from './hooks/use-takeover-prompts';
import { forgetNativeStartup } from './state/native-startup-store';

/** Remote access batch 2: where a phone's copy of the conversation stands. */
type ConversationStatus = 'reconnecting' | 'restoring' | 'incomplete' | 'complete';
import { ThemeProvider, noteThemeBuild } from './state/theme-context';
import { SkillProvider } from './state/skill-context';
import { AccountProvider } from './state/account-context';
import HandlePrompt from './components/HandlePrompt';
import { MarketplaceStatsProvider } from './state/marketplace-stats-context';
import { ThemeBg } from './components/ThemeBg';
import { RootErrorBoundary } from './components/RootErrorBoundary';
import { WindowStrip } from './components/WindowStrip';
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
import { useDrawnSlot } from './components/pages/sharing/share-drawing-tray';
import { EscCloseProvider, useEscClose } from './hooks/use-esc-close';
// Pure guard for the chat-focused ESC -> PTY forwarding listener below.

// Detect buddy mode from URL query param — computed at module scope, before component render
const buddyMode = new URLSearchParams(
  typeof window !== 'undefined' ? window.location.search : ''
).get('mode');

// --- Sound notifications (shared engine) ---
// --- First-run guide: the buddy's tour and the tips after it ---
import GuideTour from './components/guide/GuideTour';
import GuideTipHost from './components/guide/GuideTipHost';
import { requestGuideAdvance } from './components/guide/guide-events';
import { armGuideForFreshInstall, bumpCounter, isGuidePending } from './components/guide/guide-state';
import { triggerTip } from './components/guide/tips';
// --- First-time warnings: Skip permissions, Full auto, a small model ---
import { markKeyboardStartOrClose, useFocusComposerAfterSwitch } from './hooks/use-focus-composer-after-switch';
import { NewSessionFields, useNewSessionForm } from './components/NewSessionForm';
import { handToBuilder, handToView } from './components/automations/use-automations';
import { AUTOMATIONS_PAGE_ID, type AutomationSummary } from '../shared/automation-types';
import { meshKindOf } from '../shared/mesh-chat-kind';
import { copyOfCursor } from '../shared/chatsearch-refs';

// For call sites that need a REAL model to send to CC (new/resumed session
// creation) rather than something to display — 'unknown' is only ever a
// display sentinel and must never be sent as a literal `/model unknown`.
function realModelAlias(model: ModelAlias | 'unknown'): ModelAlias {
  return model === 'unknown' ? 'sonnet' : model;
}

// WHY deferred: a phone would otherwise download and run these screens before showing anything. Each loads when opened, or
// ahead of that once `screensReady` (state/screens-ready.ts). components/deferred-screen.tsx says why not React.lazy.
const SettingsPanel = deferredScreen(() => import('./components/SettingsPanel').then((m) => m.default));
const ResumeBrowser = deferredScreen(() => import('./components/ResumeBrowser').then((m) => m.default));
const ProjectView = deferredScreen(() => import('./components/project-view/ProjectView').then((m) => m.ProjectView));
const AutomationCheckDialog = deferredScreen(() => import('./components/automations/AutomationCheckDialog').then((m) => m.AutomationCheckDialog));
const PagesView = deferredScreen(() => import('./components/pages/PagesView').then((m) => m.PagesView));
const PageHost = deferredScreen(() => import('./components/pages/PageHost').then((m) => m.PageHost));
const GamePanel = deferredScreen(() => import('./components/game/GamePanel').then((m) => m.default));
const MarketplaceScreen = deferredScreen(() => import('./components/marketplace/MarketplaceScreen').then((m) => m.default));
const LibraryScreen = deferredScreen(() => import('./components/library/LibraryScreen').then((m) => m.default));
/** Screens rendered only while open: fetched ahead once screens may load, so the first open is not a download. */
const OPENED_ON_DEMAND = [GamePanel, MarketplaceScreen, LibraryScreen];

const startFailedText = (why: string) => (why ? `Couldn't start the session: ${why}` : "Couldn't start the session.");

/** A chat that has not opened by now gets "Starting your session…". */
const START_SAID_AFTER_MS = 600;

function AppInner() {
  // Dev-only: counts AppInner's own renders (see AppInnerProfiler). No deps, so a child re-rendering by itself is not counted.
  // The hook call is unconditional (rules of hooks).
  useEffect(() => {
    // @ts-ignore TS1343 — import.meta is intercepted by Vite at build time
    if (import.meta.env.DEV && window.__appInnerProfile) window.__appInnerProfile.appInnerRenders += 1;
  });

  const [sessionId, setSessionId] = useState<string | null>(null);
  // The open chats and everything remembered per chat (state/session-registry.ts). Handlers registered once read
  // registry.get(), which is current; the render reads the fields below.
  const [chats, registry] = useSessionRegistry();
  const { sessions, views: viewModes, permissionModes, nativeModes: nativePermissionModes, models: sessionModels,
    started: initializedSessions, moved: movedSessions, ended: endedSessions } = chats;
  // A past chat opened on the phone (state/past-chat-reader.ts): a renderer-only tab drawn by the real chat
  // screen, kept out of `sessions` (so out of the session lists, restore and every count). `resuming` from the
  // first Send until the restarted session takes its timeline over (adoptPastTab).
  const [pastTab, setPastTab] = useState<{ tabId: string; chat: PastChat; returnTo: string | null; resuming: boolean; filling: boolean } | null>(null);
  const pastTabRef = useRef(pastTab);
  // The model picked on an inactive chat's chip, to continue it with; the chip changes it before anything is sent.
  // null = the chat's own last model.
  const [pastPick, setPastPick] = useState<{ tabId: string; choice: ModelChoice } | null>(null);
  /** True while the inactive chat is the one on screen and has not been continued yet. */
  const pastOnScreen = !!pastTab && sessionId === pastTab.tabId && !pastTab.resuming;
  const pastPickRef = useRef(pastPick);
  pastPickRef.current = pastPick;
  // The same for Effort on an unopened Antigravity chat: the placeholder tab has no running chat to tell, so the level is held
  // and applied when the chat is continued.
  const [pastAgyEffort, setPastAgyEffort] = useState<{ tabId: string; level: string } | null>(null);
  const pastAgyEffortRef = useRef(pastAgyEffort);
  pastAgyEffortRef.current = pastAgyEffort;
  // WHY cleared when the past tab ends or changes: a chat reopened unopened gets the same tab id, so an old pick would be
  // applied again and could overwrite a choice made live in between. Readers take the pick before this runs (Send, adopt);
  // a failed continue keeps the tab, so the pick stays.
  const pastTabKey = pastTab?.tabId;
  const prevPastTabKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (pastPickRef.current && pastPickRef.current.tabId !== pastTabKey) setPastPick(null);
    if (pastAgyEffortRef.current && pastAgyEffortRef.current.tabId !== pastTabKey) setPastAgyEffort(null);
    // WHY the chip's value too: a Claude pick also writes it under the tab id (onPickForLater), and would show on a later open
    // of a chat whose last model is unknown while the continue used the chat's own.
    const prev = prevPastTabKeyRef.current;
    prevPastTabKeyRef.current = pastTabKey;
    if (prev && prev !== pastTabKey) registry.dispatch({ type: 'model', id: prev, model: undefined });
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
  // WHY the drawn list and not registry.has: leftSince sets it against the screen as drawn. A chat announced a moment ago
  // is not there yet, and counting it would read a second announcement in the same moment as the person having moved on.
  const drawnSessionsRef = useRef(sessions);
  drawnSessionsRef.current = sessions;
  /** Did the person go elsewhere since they asked for this reopening? `sessionTab`: the tab it opens in. */
  const leftSince = (from: ScreenPlace, conversation: string, sessionTab: string): boolean => movedOn(from, openSessionIdRef.current,
    [sessionTab, pastTabId(conversation)], (id) => isPastTabId(id) || drawnSessionsRef.current.some((s) => s.id === id));
  /** The app itself changed the screen, for a chat that opened: whoever had not moved on still has not. WHY not "was on the screen it left":
   *  two can open in one moment, before the first is drawn. WHY the typing too: what they typed until now was in that chat's own tab. */
  const screenMoved = (to: string): void => { for (const [conversation, place] of reopeningRef.current) if (!leftSince(place, conversation, conversation)) Object.assign(place, placeNow(to)); };
  // Conversations whose waiting message came back from a reload, and the open chat it went to (null: not open yet).
  const recoveredRef = useRef<Map<string, string | null> | null>(null);
  // WHY one writer for "show this chat's terminal" outside handleToggleView: an Antigravity chat has no terminal pane, so these programmatic
  // requests (a card's open-terminal event, a refused send, Preferences > Advanced) would otherwise store 'terminal' for it and show an empty pane.
  const showTerminalView = useCallback((sid: string) => {
    if (registry.find(sid)?.provider === 'antigravity') return;
    registry.dispatch({ type: 'view', id: sid, view: 'terminal' });
  }, []);
  // The focused conversation, readable from mount-once effects (the
  // deliverable auto-open rule needs it without re-subscribing per switch).
  const focusedSessionIdRef = useRef<string | null>(null);
  useEffect(() => { focusedSessionIdRef.current = sessionId; }, [sessionId]);
  // Tells the computer which chat this window shows, so a connecting phone opens the same one. A no-op on a remote screen.
  useEffect(() => {
    window.claude.session?.noteSelected?.(sessionId);
  }, [sessionId]);
  // Remembers this page's place once it is decided, so a reconnect or reload returns to it.
  useEffect(() => {
    if (!sessionId || !isRemoteMode() || !placeDecidedRef.current) return;
    writeRemotePlace(remotePlaceStorages(), remotePlaceHost(), sessionId);
  }, [sessionId]);
  // Several windows (desktop only): `myWindowId` tells this window's chats from another's; the directory and leader are pushed
  // whenever the windows change.
  const [myWindowId, setMyWindowId] = useState<number | null>(null);
  const [windowDirectory, setWindowDirectory] = useState<any>(null);
  const [leaderWindowId, setLeaderWindowId] = useState<number>(-1);
  const isLeader = myWindowId != null && leaderWindowId === myWindowId;
  // What the computer pushes about this machine: usage, update, git, sync and per-chat stats.
  const { statusData, statusDataRef } = useHostStatusData();

  // Has the list of open sessions arrived from this computer at least once? The welcome screen
  // must not call anyone a first-time user before it has — see first-run-screen.ts.
  const [sessionListLoaded, setSessionListLoaded] = useSessionListLoaded(sessionId, isRemoteMode()); // also saves which chat this window is on (desktop-place.ts)
  // Past conversations to resume: true / false / null = unknown (not asked, or the question
  // failed — which over remote access happens on every dropped connection).
  const [hasResumable, setHasResumable] = useState<boolean | null>(null);
  // Bumped to ask that question again, after a remote reconnect.
  const [resumeProbe, setResumeProbe] = useState(0);
  // A start the person asked for that the computer has not answered yet. WHY: over remote access the announcement waits behind
  // a catch-up, and without this the closed form drops straight back to the no-chat screen.
  const [startingSession, setStartingSession] = useState(false);
  // Said only when it takes a while: a chat normally opens before anyone could read it.
  const startingSlow = useStaysTrue(startingSession, START_SAID_AFTER_MS);
  const [startFailed, setStartFailed] = useState<string | null>(null);
  // WHY (Destin, design deck 2026-12-03, D-3 "Install on Start"): a session on a Claude Code model, on a
  // computer without Claude Code, used to look ready and then fail. Start now installs it first. He asked
  // that the wait REPLACE the whole form ("i shouldn't see project folder/model/skip perms toggle while
  // installing"), so it shares the Starting notice's place. `installFailed` words the failure as an
  // install failure, not a session failure, so the message never names the wrong cause.
  const [installingClaude, setInstallingClaude] = useState(false);
  const [installFailed, setInstallFailed] = useState(false);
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
    else moveDraft(from, to);
  }, []);
  const [pendingTab, setPendingTab] = useState<PendingTab | null>(null);
  // The window's end-of-tab steps, also run when another tab takes a tab's place (components/mesh/use-tab-replaced.ts).
  const onDestroyedRef = useRef<(id: string, exitCode?: number, focusSessionId?: string | null) => void>(() => {});
  const pendingAdmitRef = useRef<(tabId: string, info: any, detach: boolean) => void>(() => {});
  const pendingRef = useRef<PendingHandoff | null>(null);
  // WHY: the backend announces a handoff's session before the admission reply
  // rebinds the pending tab. Hold matching announcements until the wait ends so
  // the strip never shows the same conversation twice; release them afterwards.
  const deferredCreatedRef = useRef(new Map<string, any>());
  // WHY (review fix): same idea for the "New session" install tab. While its real session is being created the computer announces it
  // before the tab is rebound, so the strip briefly showed the new session as a SECOND tab. Announcements for that folder are held
  // until the create answers; the tab then takes the session over (or, if the tab was closed, the session is torn down).
  const installCreatingRef = useRef<{ cwd: string } | null>(null);
  const deferredInstallRef = useRef(new Map<string, any>());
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
        registry.dispatch({ type: 'add', arriving: held.map((info) => ({ info })) });
        for (const info of held) dispatch({ type: 'SESSION_INIT', sessionId: info.id });
      },
      (tabId, info, detach) => pendingAdmitRef.current(tabId, info, detach),
      (info) => { void window.claude.session.destroy(info.id, { only: 'running' }); });
  }
  useEffect(() => () => pendingRef.current?.dispose(), []);
  // Install on Start with a chat already open (redesign 2026-12-09): the "New session" tab that waits for Claude Code. The controller
  // (state/install-on-start.ts) owns the tab's life; these hooks are how it reaches this screen. Filled in below, once the
  // session list's own helpers exist.
  type InstallStart = { cwd: string; model: string; rest: unknown[] };
  const installHooksRef = useRef<{ open: (t: InstallTab) => void; close: (id: string) => void; create: (a: InstallStart) => Promise<any>; admit: (tabId: string, info: any, a: InstallStart) => void; discard: (info: any) => void }>({ open: () => {}, close: () => {}, create: async () => null, admit: () => {}, discard: () => {} });
  const installOnStartRef = useRef<ReturnType<typeof createInstallOnStart<InstallStart, any>> | null>(null);
  if (!installOnStartRef.current) {
    const c = createInstallOnStart<InstallStart, any>({
      install: async () => (window as any).claude?.claudeCode?.install?.(),
      createSession: (a) => installHooksRef.current.create(a),
      admit: (tabId, info, a) => installHooksRef.current.admit(tabId, info, a),
      discard: (info) => installHooksRef.current.discard(info),
      onOpen: (t) => installHooksRef.current.open(t),
      onClose: (id) => installHooksRef.current.close(id),
    });
    // The composer band and the failed pane read the tab from a small shared slot, not from App's props.
    c.subscribe(() => publishInstallTab(c.tab));
    installOnStartRef.current = c;
  }
  const installOnStart = installOnStartRef.current;
  const installTab = useInstallTab(installOnStart);
  const headerRef = useRef<HTMLDivElement>(null);
  const bottomBarRef = useRef<HTMLDivElement>(null);
  const places = useAppPlaces();
  const {
    settingsOpen, setSettingsOpen, closeSettings, syncAutoOpen, setSyncAutoOpen, remoteAutoOpen, setRemoteAutoOpen, providersAutoOpen, setProvidersAutoOpen,
    assistantPageAutoOpen, setAssistantPageAutoOpen, resumeRequested, setResumeRequested, activeView, setActiveView, marketplaceInitialType,
    setMarketplaceInitialType, marketplaceInitialDetailId, setMarketplaceInitialDetailId, openMarketplace,
    openMarketplaceDetail, clearMarketplaceInitialDetail,
  } = places;
  const screensReady = useScreensReady();
  useEffect(() => {
    // The computer and the Android app read these screens from disk: at once. A phone browser waits for its conversation
    // to be drawn (remote-shim reportFill), or 10 s if that never reports.
    if (!isRemoteMode()) { markScreensReady(); return; }
    const t = setTimeout(markScreensReady, 10_000);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => { if (screensReady) for (const screen of OPENED_ON_DEMAND) screen.preload(); }, [screensReady]);
  // Remote access batch 2: the phone's copy of the conversation (see the
  // remoteConversationStatus subscription below). Undefined on the desktop.
  const [conversationStatus, setConversationStatus] = useState<ConversationStatus | undefined>(undefined);
  // The computer is slow to answer but the connection is up (phone only; remote-shim setComputerSlow).
  const [computerSlow, setComputerSlow] = useState(false);
  // On a remote screen nothing selects a chat until the computer's list has decided the place (decideRemotePlace): every
  // automatic selection asks mayAutoSelect() first. Reset when the page connects to a different computer.
  const placeDecidedRef = useRef(false);
  const sessionEpochRef = useRef(0); // WHY: an old host's reply must not adopt or fill after reset/teardown.
  useEffect(() => () => { sessionEpochRef.current++; }, []);
  const mayAutoSelect = () => !isRemoteMode() || placeDecidedRef.current;
  // WHY: replies and pushes must share recovery/transfer selection policy, including reused writers.
  const mayTakeScreen = useCallback(() => (!isRemoteMode() || placeDecidedRef.current) && !pendingRef.current?.active, []);
  const selectCreatedSession = useCallback((id: string) => {
    if (mayTakeScreen()) setSessionId(id);
  }, [mayTakeScreen]);
  // While catching up, the no-chat screen says so instead of offering New session: a tap there would create a stray chat.
  const remoteCatchingUp = isRemoteMode() && (conversationStatus === 'restoring' || conversationStatus === 'reconnecting');
  const handleRefreshConversation = useCallback(() => {
    void window.claude.remote?.rehydrate?.();
  }, []);
  // The Android app's way out while its computer is unreachable: it never falls back by itself. Same call as Disconnect.
  const handleUsePhoneOnly = useCallback(() => {
    void import('./remote-shim').then((m) => m.disconnectFromHost()).catch(() => {});
  }, []);
  // Await explicit handoff/retry consent. No lease is held while asking;
  // ownership and failure cleanup belong to the backend's session creation.
  const { prompt: takeoverPrompt, ask: askTakeover, answer: resolveTakeover } = useTakeoverPrompts();
  // A YouCoded-assistant resume never starts a model by itself: handleResumeSession opens this picker when called without one
  // (the Resume browser's own row always passes one).
  const [pendingNativeResume, setPendingNativeResume] = useState<{
    claudeSessionId: string; projectSlug: string; projectPath: string; launchInNewWindow?: boolean; savedName?: string;
  } | null>(null);
  const [pendingNativeBinding, setPendingNativeBinding] = useState<ModelBinding | null>(null);
  // Shown when the user closes an active session — offers to mark it complete
  // in one step so it's hidden from the resume menu by default.
  const [closePromptFor, setClosePromptFor] = useState<string | null>(null);
  // WHY: a chat in another window is not in `sessions`, so its name is captured when the close is asked for.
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
  // One useSessionTasks for the page: the status chip and the popup must share it, because `storage` events do not fire within
  // one page.
  const openTasks = useSessionTasks(sessionId ?? '');
  const [publishThemeSlug, setPublishThemeSlug] = useState<string | null>(null);
  const [shareSkillId, setShareSkillId] = useState<string | null>(null);

  const [isFirstRun, setIsFirstRun] = useState<boolean | null>(null); // null = loading
  // Finishing setup is the only thing that owes a tour (guide-state.ts). The runtime and model are read again: the new-chat
  // form mounted during setup still holds the default from before setup chose one.
  const handleFirstRunComplete = useCallback((reopened?: boolean) => { if (!reopened) armGuideForFreshInstall(); setWelcomeRuntime(defaultRuntime()); setWelcomeBinding(loadLastBinding()); setIsFirstRun(false); tellSetupFinished(); }, []);
  const [tourOpen, setTourOpen] = useState(false);
  useEffect(() => { if (isFirstRun === false && isGuidePending()) setTourOpen(true); }, [isFirstRun]);

  // Welcome screen "New session" expansion form state
  const [welcomeFormOpen, setWelcomeFormOpen] = useState(false);
  // Start installs Claude Code when it is missing, so this form does not block on that.
  const welcomeForm = useNewSessionForm({ active: welcomeFormOpen, installsClaude: true });
  const { load: loadWelcomeForm, setRuntime: setWelcomeRuntime, setBinding: setWelcomeBinding } = welcomeForm;
  useAdoptDefaultAfterSetup(isFirstRun, setWelcomeRuntime); // first run: the form was built before setup chose the default

  // 'unknown' is a display-only sentinel — never a real /model target.
  const currentModel: ModelAlias | 'unknown' = sessionId ? (sessionModels.get(sessionId) ?? 'unknown') : 'sonnet';
  // WHY a ref (also used by pushes registered once): the open chat as last drawn.
  const openSessionIdRef = useRef<string | null>(null); openSessionIdRef.current = sessionId;
  // Notices live in state/floating-notices.ts (drawn by <FloatingNotices>). `setToast(null)` clears only the quick slot, never a
  // notice that needs the person.
  const setToast = showRoutineToast;
  // Zoom state + handlers extracted to useZoomControls (tranche 1).
  const { zoomPercent, zoomVisible, handleZoomIn, handleZoomOut, handleZoomReset } = useZoomControls();

  // Setup screen or app? decideFirstRun waits, re-asks and lets a late "setup needed" win: guessing early skips setup on a slow
  // phone, and the first message then fails.
  useEffect(() => {
    const fr = window.claude?.firstRun;
    return decideFirstRun(fr?.getState ? () => fr.getState() : undefined, (needsSetup) => {
      setIsFirstRun(needsSetup);
      if (!needsSetup && startsOnSetup()) tellSetupFinished();
      if (needsSetup) endSavedChat();
      markBootReady(); // the Android app's loading screen gives way (boot-ready.ts); a second call is harmless
    });
  }, []);

  // The saved new-session defaults. Re-read around Settings, after a remote reconnect, and
  // when this window regains focus — so a default saved in ANOTHER window shows here too
  // (see useSessionDefaults for why).
  const sessionDefaults = useSessionDefaults(settingsOpen);
  // Live, not only at open: a phone's first-chat screen is this form and can open before the settings are read.
  const { setSkipUnlocked: setWelcomeSkipUnlocked } = welcomeForm;
  useEffect(() => { setWelcomeSkipUnlocked(sessionDefaults.skipPermissions === true); }, [sessionDefaults.skipPermissions, setWelcomeSkipUnlocked]);

  // The detector's startup safety net asks "still starting?" — the init gate's answer.
  const isStarting = useCallback((sid: string) => !registry.get().started.has(sid), [registry]);
  usePromptDetector({ isStarting });
  // Recovers sends lost in Windows ConPTY while Claude is busy. The view mode stops the retried Enter while the person types
  // in the terminal, where it would submit their half line.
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


  const dispatch = useChatDispatch();
  const chatStore = useChatStore();
  // One first-page load per chat (two would prepend it twice); a failed load is forgotten and asked again by the chat's next
  // live event (first-page-loader.ts).
  const goneRef = useRef<(sid: string) => void>(() => {});
  const firstPagesRef = useRef<FirstPageLoader | null>(null);
  if (!firstPagesRef.current) firstPagesRef.current = createFirstPageLoader({
    // WHY open rather than a page request: the answer carries the newest page and what only memory holds (state/session-fill.ts).
    // The page request is only the retry while the transcript is not found yet.
    open: async (req) => (window.claude.session as any).open(req),
    requestPage: async (req) => window.claude?.detach?.requestTranscriptPage?.(req),
    dispatch,
    gone: (sid) => goneRef.current(sid),
    flush: flushTranscriptActions,
    play: (pushes) => (window.claude.session as any).play?.(pushes),
  });
  const firstPages = firstPagesRef.current;
  // WHY a store created once: a `{ state, dispatch }` context value redraws every reader on every change. Readers select their
  // own slice; this component reads the whole state.
  const [artifactStore] = useState(() => createArtifactStore());
  const artifactState = useSyncExternalStore(artifactStore.subscribe, artifactStore.getState);
  const dispatchArtifact = artifactStore.dispatch;
  // "Edit all settings" on a proposed automation: the Automations page with the draft open, on by default as
  // anything created there is. Without this the button threw the proposal away.
  const editProposedAutomation = useCallback((job: AutomationSummary) => {
    handToBuilder({ ...job, enabled: true });
    dispatchArtifact({ type: 'PAGE_OPENED', pageId: AUTOMATIONS_PAGE_ID });
  }, [dispatchArtifact]);
  const openAutomation = useCallback((jobId: string) => {
    handToView(jobId);
    dispatchArtifact({ type: 'PAGE_OPENED', pageId: AUTOMATIONS_PAGE_ID });
  }, [dispatchArtifact]);
  // Marketplace and Library leave when Projects or Pages opens: both are drawn at the same layer and earlier in the page, so the
  // new screen would open underneath.
  useEffect(() => {
    if (!artifactState.projectViewOpen && !artifactState.pageViewOpen) return;
    setActiveView((v) => (v === 'marketplace' || v === 'library' ? 'chat' : v));
  }, [artifactState.projectViewOpen, artifactState.pageViewOpen]);
  // Another screen asked for one project (an import's "View chats"): leave that screen and open Projects.
  useEffect(() => {
    const show = () => {
      setSettingsOpen(false);
      setResumeRequested(false);
      dispatchArtifact({ type: 'PROJECT_VIEW_OPENED' });
    };
    window.addEventListener(SHOW_PROJECT_EVENT, show);
    return () => window.removeEventListener(SHOW_PROJECT_EVENT, show);
  }, [dispatchArtifact]);
  // Pages' Create / Edit: the new-chat dialog waiting for a folder and model. Null while closed.
  const [pageCreate, setPageCreate, offerPageSession] = usePageCreate();
  // Edit in chat for a page, from Page settings in the library or on an open page: the page opens with its own
  // assistant open (the page's chat replaces the old "new conversation to edit it" dialog).
  const editPage = useCallback((page: PageSummary) => {
    dispatchArtifact({ type: 'PAGE_OPENED', pageId: page.id, chat: true });
  }, [dispatchArtifact]);
  // "Manage devices…" in a chat's device menu: open Settings; the Devices row then opens its own popup. Plain string: App loads none of the Mesh code.
  useEffect(() => {
    const open = () => setSettingsOpen(true);
    window.addEventListener('youcoded:open-devices', open);
    return () => window.removeEventListener('youcoded:open-devices', open);
  }, []);
  // A past chat opened on a phone that runs on another device and could not be shown: the Resume list offers it.
  useEffect(() => {
    const open = () => setResumeRequested(true);
    window.addEventListener(OPEN_RESUME_LIST_EVENT, open);
    return () => window.removeEventListener(OPEN_RESUME_LIST_EVENT, open);
  }, [setResumeRequested]);
  // "Ask Your Assistant" on a Projects file comment: the same dialog, in that project, with the request in the message box.
  useEffect(() => {
    const onAsk = (e: Event) => {
      const d = (e as CustomEvent<{ cwd?: string; initialInput?: string; title?: string; subtitle?: string; leaveScreen?: boolean }>).detail;
      if (!d?.initialInput) return;
      setPageCreate({
        title: d.title ?? 'Ask your assistant',
        subtitle: d.subtitle ?? 'Pick where the conversation starts and which model works through your comments.',
        leaveScreen: d.leaveScreen,
        initialInput: d.initialInput,
        cwd: d.cwd,
      });
    };
    window.addEventListener('youcoded:ask-in-new-session', onAsk);
    return () => window.removeEventListener('youcoded:ask-in-new-session', onAsk);
  }, []);
  // A card deep in the chat asks for its session's terminal view (utils/open-terminal-view.ts — why an event).
  useEffect(() => {
    const open = (e: Event) => {
      const sid = (e as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (typeof sid !== 'string' || !sid) return;
      // WHY: asked from the chat beside a page too, where the terminal would open unseen underneath it.
      const found = registry.find(sid);
      if (found && found.provider !== 'antigravity') { setSessionId(sid); uncoverChatRef.current(); }
      showTerminalView(sid);
    };
    window.addEventListener(OPEN_TERMINAL_VIEW_EVENT, open);
    return () => window.removeEventListener(OPEN_TERMINAL_VIEW_EVENT, open);
  }, [showTerminalView]);

  // Refused sends and their toast (pending cards, then the live screen).
  const { showBlockedSend, notifyIfPtyBlocked } = useBlockedSend({
    openTerminal: showTerminalView });
    // A held-back notice waits in its own chat's strip, never floating over another.

  // Every command-like write a button makes goes through here. While a prompt is pending, Claude Code's menu is live in the
  // terminal and the text's Enter would answer it. Writes meant to drive that menu must not use this. False = refused.
  const guardedPtySend = useCallback((sid: string, text: string, notice?: 'model-switch'): boolean => {
    // Honest guard (M1): refuse before sending, so callers' `if (!guardedPtySend)`
    // bails actually fire for native/destroyed sessions and skip optimistic writes.
    if (!canPtySend(registry.find(sid), chatStore.getState().get(sid))) return false;
    if (notifyIfPtyBlocked(sid)) return false;
    // Nothing listens yet: the text would be lost, or land in a startup question.
    if (!registry.get().started.has(sid)) { raiseNotice(sid, 'warn', 'still-starting', STILL_STARTING); noteStartingPress(); return false; }
    sendClaudeCommand(sid, text, notice);
    return true;
  }, [notifyIfPtyBlocked]);

  // A handled slash command goes to the transport this chat has: PTY text, or `nativeAction`. The provider comes from the
  // registry, not a value declared below. A shell chat has no message box, so its "not available" notice floats.
  const commandNotHere = useCallback((sid: string, command: string) => {
    if (registry.find(sid)?.provider === 'shell') setToast(`${command} isn't available in a terminal session — it's a Claude Code command.`);
    else raiseCommandNotHere(sid, command);
  }, []);
  const runSlashResult = useCallback((sid: string, result: DispatcherResult): boolean => {
    const provider = registry.find(sid)?.provider;
    const route = routeSlashResult(provider, result);
    switch (route.via) {
      case 'native':
        void runNativeSlashAction(route.action, {
          sessionId: sid,
          dispatch,
          compactionOperationId: chatStore.getState().get(sid)?.compactionPending?.id, // WHY: capture before awaiting IPC.
          getSession: (id: string) => chatStore.getState().get(id),
        });
        return true;
      case 'pty':
        guardedPtySend(sid, route.text);
        return true;
      case 'none-native-no-pty':
        // guardedPtySend refuses native chats without saying anything, so say it: a shell chat gets its own sentence, because the
        // command would have been typed into the person's shell.
        commandNotHere(sid, route.command);
        return true;
      case 'none':
        return true;
      case 'passthrough':
        return false;
    }
  }, [guardedPtySend, dispatch, commandNotHere]);

  // Cancel / Edit / Send now on a queued message (state/conversation-queue-actions.ts).
  const [queueActions] = useState(() => createConversationQueueActions({
    provider: sid => registry.find(sid)?.provider,
    composer: () => inputBarRef.current, session: sid => chatStore.getState().get(sid), dispatch, toast: setToast,
  }));

  // Ends a compaction spinner this screen raised itself (hooks/useCompactionWatchdog.ts); the computer ends the ones it raised.
  useCompactionWatchdog(chatStore, dispatch);

  const { gameState, gameDispatch, activeDrawerOpen, browserPaneOpen, lobby, gameConnection, chessConnection } =
    useGames({ sessionId, isLeader, artifactState, dispatchArtifact });
  // A chat another device runs: its browser lives on that device, so the panel shows a notice instead of reading this device's browser.
  const watchedNotice = useWatchedNotice(sessionId);

  const { sessionSummaries, sessionStatuses } =
    useSessionStatuses({ sessionId, sessions, registry, windowDirectory, attentionMap: statusData.attentionMap });

  // The buddy chat is showing one of this window's sessions: its red failure dot was looked at too. (Blue is the computer's to clear.)
  useEffect(() => window.claude?.buddy?.onSeenInBuddy?.((sid: string) => markFailureSeen(sid)), []);

  // Buddy "open main app" and a clicked computer alert → that session.
  const uncoverChatRef = useRef<() => void>(() => {});
  useEffect(() => {
    const off = window.claude?.buddy?.onFocusSession?.((sid: string) => {
      if (registry.has(sid)) {
        uncoverChatRef.current(); // Settings or Marketplace over the chat would leave the person looking at the wrong thing
        // WHY: reused-writer create replies send this same focus request as the buddy.
        if (pendingRef.current?.active) { selectCreatedSession(sid); return; }
        noteSwitchIntent('other'); // switch marks: the buddy window asked for this one
        setSessionId(sid);
        // Notify Android/remote bridge so the native terminal view switches too
        window.claude?.session?.switch?.(sid);
      }
    });
    return off;
  }, []);

  // A tapped "needs you" alert (Android) opens its conversation, switching exactly as the buddy's focus request above does.
  useOpenSessionFromHost(sessions, useCallback((sid: string) => { if (pendingRef.current?.active) { selectCreatedSession(sid); return; } noteSwitchIntent('other'); setSessionId(sid); window.claude?.session?.switch?.(sid); }, []));

  useAppBackButton();

  // Declared before the session events below, which leaves what a chat streams to these two.
  useChatFeeds({ registry, firstPages, statusDataRef });
  useArtifactFeeds({ registry, artifactState, dispatchArtifact, focusedSessionIdRef });

  // Chats that move between devices: a tab taking another tab's place (both live with the Mesh's screens).
  const tabs = useTabReplaced({ registry, dispatch, inputBarRef, refill: (id) => void firstPages.refill(id, { fresh: true }), endTabRef: onDestroyedRef, showList: () => setResumeRequested(true) });
  const moves = useResumeHere({ registry, dispatch, chatStore, sessions, inputBarRef, openSessionIdRef, setSessionId });

  useEffect(() => {
    const createdHandler = window.claude.on.sessionCreated((info) => {
      const takesPlace = tabs.onCreated(info);
      const conversation = info.resumeSessionId ?? info.id;
      const asked = reopeningRef.current.get(conversation);
      const onItsPastChat = openSessionIdRef.current === pastTabId(conversation);
      const shown = !asked || (mayTakeScreen() && !leftSince(asked, conversation, info.id) && !(onItsPastChat && hasFirstMessage(conversation)));
      if (asked) unansweredRef.current.set(info.id, { conversation, shown });
      // The words left in its past chat come along with the screen; a refusal takes them back (destroyedHandler).
      if (asked && shown) { moveWords(pastTabId(conversation), info.id); screenMoved(info.id); }
      const mine = !asked && wasStartedHere(info.id); // WHY not for a reopening: it would use up the mark of a new chat still starting
      const waiting = pendingRef.current?.active;
      // A shell session IS a terminal and has no chat, so it opens (and stays) there; everything else opens on chat.
      const defaultView = info.provider === 'shell' ? 'terminal' : 'chat';
      // A resumed chat can reuse the id of an ended one still on screen: that one and its banner go first.
      if (registry.get().ended.has(info.id)) { registry.dispatch({ type: 'remove', id: info.id }); dispatch({ type: 'SESSION_REMOVE', sessionId: info.id }); }
      // Ready at once unless it is a Claude Code chat still waiting for its first hook. Native and shell chats have
      // no hooks; a running Claude Code chat is announced without `awaitingStart` (a reconnecting phone).
      const arrival = arriving(info, { view: defaultView, started: announcedAsStarted(info) || (!!info.provider && info.provider !== 'claude') });
      // Exact conversation match only: another conversation opened meanwhile must appear at once.
      if (waiting?.phase === 'waiting' && (info.resumeSessionId ?? info.id) === waiting.conversationId) {
        deferredCreatedRef.current.set(info.id, info);
        registry.dispatch({ type: 'add', listed: false, arriving: [arrival] });
      } else if (installCreatingRef.current && info.cwd === installCreatingRef.current.cwd) {
        deferredInstallRef.current.set(info.id, info);
        registry.dispatch({ type: 'add', listed: false, arriving: [arrival] });
      } else {
        // A chat nobody started here takes the screen by itself. A replayed announcement, or one that may not take the screen, changes nothing.
        if (!asked && !mine && !info.pageId && !info.restored && mayTakeScreen() && !registry.has(info.id)) screenMoved(info.id);
        // WHY first: a resume's first page needs a chat state to land in. A replay changes nothing.
        dispatch({ type: 'SESSION_INIT', sessionId: info.id });
        const known = registry.has(info.id);
        registry.dispatch({ type: 'add', rename: true, arriving: [arrival] });
        moves.takePlaceOf(info);
        const at = info.restored ? registry.get().sessions.findIndex((s) => s.id === info.id) : -1;
        if (at > info.restored?.place!) registry.dispatch({ type: 'reorder', from: at, to: info.restored!.place });
        // Only a genuinely new chat takes focus, and on a remote client not before its place is decided: the restore
        // sends every chat as session:created ahead of the hydrate.
        // WHY not a page's chat: it opened in the page's own chat panel, so it is listed, never switched to.
        // (a view put back at launch can arrive late: it takes the screen only when nothing is on it)
        if (info.restored) setSessionId((id) => id ?? info.id);
        else if (!known && shown && !info.pageId && !takesPlace) selectCreatedSession(info.id);
      }
      // A shell session is made by Settings' "Run in terminal" button, which sits
      // on top of the app — without closing Settings the user would never see the
      // terminal that just opened with their command typed into it.
      if (info.provider === 'shell') setSettingsOpen(false);
      // A native chat's real starting permission mode (a preset may not start on "ask"). The native:permission-mode push corrects a
      // read that lands too early.
      if (info.provider === 'native') registry.askNativeMode(info.id);
    });

    const onDestroyed = (id: string, exitCode: number = 0, focusSessionId?: string | null, resume?: EndedInfo['resume'], chat?: string): void => {
      forgetNativeStartup(id);
      const replaced = tabs.onEnding(id, setClosePromptFor, chat);
      const declined = takeExitChoice(id); // "No, exit": the person's own choice, so the chat goes
      // It ended before its assistant was up: the message waiting for it was never sent, so its words go back in the box.
      const unsent = takeFirstMessage(id);
      if (unsent) {
        dispatch({ type: 'SEND_DISCARD', sessionId: id, sendId: unsent.sendId });
        // The tab goes (declined, or closed), so the box on screen cannot take them. A replaced or refused tab's words move on below.
        const leaving = !replaced && !unansweredRef.current.has(id) && (declined || exitCode === 0);
        if (leaving && inputBarRef.current) inputBarRef.current.keepAfterEnd(id, unsent.words, unsent.paths);
        else returnWords(id, unsent);
      }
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
      // A taken-over chat keeps its tab and its messages so clicking it shows the Moved screen: no "session died", no
      // SESSION_REMOVE. Exit or Resume frees it.
      if (!replaced && registry.get().moved.has(id)) {
        registry.dispatch({ type: 'takenOver', id });
        return;
      }
      // Fire BEFORE removing the session from state — the reducer needs the
      // current SessionChatState to decide whether this warrants a 'session-died'
      // banner (in-flight tools OR nonzero exit). SESSION_REMOVE below wipes it.
      // Flush first: a transcript line still waiting for its frame would land afterwards and mark the dead chat fine.
      flushTranscriptActions();
      dispatch({ type: 'SESSION_PROCESS_EXITED', sessionId: id, exitCode });
      forgetAgySide(id); // WHY: a resumed Antigravity chat reuses this id and must not show this one's commands/mode/usage
      // A chat that crashed or could not start stays, to say so and offer a way back. A shell tab's code is only its last
      // command's, and a chat the person is closing just goes. A refused reopening goes too: its past chat takes over.
      // So does one whose person chose "No, exit".
      const crashed = exitCode !== 0 && !refused && !declined ? registry.get().sessions.find((s) => s.id === id) : undefined;
      if (crashed && crashed.provider !== 'shell' && !isPending(`close:${id}`)) {
        const messages = chatStore.getState().get(id)?.timeline ?? [];
        const talked = !!crashed.resumeSessionId || messages.some((e) => e.kind === 'user');
        registry.dispatch({ type: 'ended', id, info: { talked, readable: messages.length > 0, resume, said: lastLines(getVisibleScreenText(id)) } });
        forgetPendingSwitch(id);
        return;
      }
      const remaining = registry.get().sessions.filter((s) => s.id !== id);
      registry.dispatch({ type: 'remove', id });
      // Auto-switch to another session when closing the active one
      setSessionId((curr) => {
        if (isRemoteMode()) {
          // The shown chat went away: the replacement counts as a decided place.
          if (curr === id) placeDecidedRef.current = true;
          return chooseAfterDestroyed({ destroyedId: id, currentId: curr, remainingIds: remaining.map((s) => s.id), focusSessionId });
        }
        return chooseAfterDestroyedHere({ destroyedId: id, currentId: curr, remainingIds: remaining.map((s) => s.id), focusSessionId });
      });
      // A pending model switch must not outlive its chat.
      forgetPendingSwitch(id);
      markChatClosed(id); // WHY: a resumed chat reuses its id, and a late failure for a closed one is ignored
      dispatch({ type: 'SESSION_REMOVE', sessionId: id });
      // WHY: free a closed session's file-pane entries. A resumed native chat reuses
      // its id, but its ChatView remounts and re-lists its files. (Not on ownership-
      // lost: that session lives on in another window and may be dragged back here.)
      dispatchArtifact({ type: 'SESSION_REMOVED', sessionId: id });
      confirmPending(`close:${id}`);
    };
    onDestroyedRef.current = onDestroyed; // so the hand-over's naming (below) removes the old tab by the very same steps as a close
    const destroyedHandler = window.claude.on.sessionDestroyed(onDestroyed);

    const renamedHandler = window.claude.on.sessionRenamed((sid, name) => {
      registry.dispatch({ type: 'patch', id: sid, patch: { name } });
    });

    // Another device took the chat over. Recorded before the coming destroy, with what Resume needs; SESSION_MOVED ends any turn
    // that was running.
    const movedHandler = (window.claude.on as any).sessionMoved?.((payload: { sessionId: string; device?: string; claudeSessionId?: string; projectSlug?: string; projectPath?: string; provider?: string }) => {
      if (!payload?.sessionId) return;
      registry.dispatch({ type: 'moved', id: payload.sessionId, info: {
        device: payload.device,
        claudeSessionId: payload.claudeSessionId,
        projectSlug: payload.projectSlug,
        projectPath: payload.projectPath,
        provider: payload.provider,
      } });
      dispatch({ type: 'SESSION_MOVED', sessionId: payload.sessionId, device: payload.device });
    });


    // UI action sync — receive actions broadcast from other devices
    const uiActionHandler = (window.claude.on as any).uiAction?.((action: any) => {
      if (!action) return;
      // The chat/terminal switch is each screen's own: a `switch-view` from elsewhere has no reducer type and is dropped here.
      if (!action.type) return;
      if (action.type === '_BUDDY_SHOW') { showForBuddy(action); return; }
      if (action.type === '_BUDDY_RESUME' && typeof action.sessionId === 'string') {
        // WHY: resolve on this desktop rather than trusting buddy-supplied
        // project paths; the normal main resume route asks for a model the buddy
        // did not pick and asks consent against the current holder again.
        void window.claude.session.browse().then((rows: any[]) => {
          const row = rows.find((s) => s.sessionId === action.sessionId);
          // the buddy window's box, carried over: it is a window of its own
          if (row) keepModelPick(row.mesh?.chatId ?? `${meshKindOf(row.provider)}:${row.sessionId}`, action.binding ? { binding: action.binding } : action.model ? { model: action.model } : null);
          if (row?.projectSlug && row?.projectPath && !row.missingProject) {
            window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: {
              claudeSessionId: row.sessionId, projectSlug: row.projectSlug,
              projectPath: row.projectPath, provider: row.provider, binding: action.binding, model: action.model,
            } }));
          } else setResumeRequested(true);
        }).catch(() => setResumeRequested(true));
        return;
      }
      // Handle session initialization sync (not a chat reducer action)
      if (action.type === '_SESSION_INITIALIZED' && action.sessionId) {
        registry.dispatch({ type: 'started', ids: [action.sessionId] });
        return;
      }
      dispatch(action);
    });

    // Android only: it forwards no terminal bytes, so the phone's screen poll reports the real permission mode.
    const sessionPermissionModeHandler = (window.claude.on as any).sessionPermissionMode?.((sid: string, mode: string) => {
      const valid: PermissionMode[] = ['normal', 'auto-accept', 'plan', 'auto', 'bypass'];
      if (!valid.includes(mode as PermissionMode)) return;
      registry.dispatch({ type: 'permissionMode', id: sid, mode: mode as PermissionMode });
      confirmPending(`mode:${sid}`);
    });

    // Where the phone's copy of the conversation stands — reconnecting, restoring, incomplete, complete. Only a remote client ever
    // receives it; ChatView renders the strip (preload declares it and never fires).
    const conversationStatusOff = (window.claude as any).on.remoteConversationStatus?.((s: { phase: ConversationStatus; slow?: boolean }) => {
      setConversationStatus(s?.phase);
      setComputerSlow(s?.slow === true);
    });

    return () => {
      window.claude.off('session:created', createdHandler);
      window.claude.off('session:destroyed', destroyedHandler);
      window.claude.off('session:renamed', renamedHandler);
      if (movedHandler) window.claude.off('session:moved', movedHandler);
      if (uiActionHandler) window.claude.off('ui:action:received', uiActionHandler);
      if (sessionPermissionModeHandler) window.claude.off('session:permission-mode', sessionPermissionModeHandler);
      if (typeof conversationStatusOff === 'function') conversationStatusOff();
    };
  }, [dispatch]);


  // Chats that existed before this page listened (a reload, a reconnecting browser). Where a remote screen opens: its stored
  // place if that chat still exists, else what the computer is showing, else the first. Decided once, when the list arrives.
  const decideRemotePlace = (ids: string[]): string | null => {
    const choice = choosePlaceOnHydrate({
      // The chat on screen comes first: one picked while the list loaded must not be undone, even where storage is blocked.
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
    window.claude.remote?.reportFill?.({ failed: outcomes.filter((o) => o !== 'ok').length });
  }, []);

  const loadFirstPage = useCallback((sid: string, hint?: PageHint) => firstPages.load(sid, hint), [firstPages]);

  // Which chats a phone watches: the one on screen and a few looked at lately. Inert on the computer's own windows. Placed
  // here because it needs the first-page loader.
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

  // Fills every chat this screen holds again. A reconnect asks only for the events it missed (or gets a fresh page when the gap
  // is too old); Refresh always takes a fresh page. The strip is told how it went either way.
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
    // WHY only the watched ones on a phone: refilling a chat starts watching it. The rest catch up when opened.
    const watched = remoteWatch.watchedIds();
    const ids = (watched ?? registry.get().sessions.map((x: any) => x.id)).filter((id: string) => !String(id).startsWith('pending-handoff:') && !isPastTabId(id) && !isUnopenedTab(id));
    // Changes whose answer was lost are settled against what the fills put on screen.
    refillRetry.cancel();
    void Promise.all(ids.map((id: string) => firstPages.refill(id, { fresh }))).then((outcomes) => {
      reportFillRound(outcomes); void reconcilePending();
      if (isRemoteMode()) refillRetry.start(ids, outcomes); // the failed ones are tried again on their own (refill-retry.ts)
    });
  }, [firstPages, reportFillRound, remoteWatch, refillRetry]);
  useOnRemoteReconnect(() => fillAgain(false)); useDropEndedSessionsOnReconnect(registry, (id) => goneRef.current(id)); // sync-fix3
  useSendReconcile(); // what became of a message sent as the connection dropped
  useStaleSends(); // a sent bubble is never pinned at the bottom waiting for its echo (stale-sends.ts)
  // The computer gave up on this window's fill: fill it again. WHY the watch check and the retry: a chat the phone has left
  // is not refilled, and a refill that fails here says "may be behind" and tries again like any round.
  useEffect(() => (window.claude.session as any).onRefill?.((sid: string) => {
    const watched = remoteWatchRef.current.watchedIds();
    if (watched && !watched.includes(sid)) return;
    // a watched chat that had ended is running again over there: same tab, without the ended bar
    if (registry.get().ended.has(sid)) { registry.dispatch({ type: 'revived', id: sid }); dispatch({ type: 'SESSION_REMOVE', sessionId: sid }); dispatch({ type: 'SESSION_INIT', sessionId: sid }); }
    void firstPages.refill(sid, { fresh: true }).then((outcome) => {
      if (outcome === 'ok') return;
      reportFillRound([outcome]);
      refillRetry.start([sid], [outcome]);
    });
  }), [firstPages, reportFillRound, refillRetry, registry, dispatch]);
  useEffect(() => {
    const onRefresh = () => fillAgain(true);
    window.addEventListener(REMOTE_REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(REMOTE_REFRESH_EVENT, onRefresh);
  }, [fillAgain]);

  // Every chat this window knows gets its newest page, however it appeared: the live tail starts at the end of the file, so one
  // without a page renders empty.
  useEffect(() => {
    // Closed chats are forgotten first: a native chat's id can come back. Only once the computer's list has arrived, or a
    // phone's fill already running would be dropped and done twice.
    if (sessionListLoaded) firstPages.retainOnly(new Set(sessions.map((s) => s.id)));
    // WHY: session:created may precede the attempt's admitted reply. Its
    // unlocated first page must not consume the receiver's one locator read.
    // A phone fills only what it watches (useRemoteWatch fills the one on screen when it is chosen); every other conversation is not sent to it.
    if (!pendingRef.current?.active && !isRemoteMode()) for (const s of sessions) if (!String(s.id).startsWith('pending-handoff:') && !isUnopenedTab(s.id) && unansweredRef.current.get(s.id)?.shown !== false) void loadFirstPage(s.id, s.resumeSessionId ? { resumed: true } : undefined);
  }, [sessions, sessionListLoaded, loadFirstPage, firstPages]);

  // Words saved under an earlier tab of a conversation go into the box of the tab that shows it now: after a quit (main reopens
  // the chats itself, under new ids) or a window reload. Once per tab.
  const draftsBroughtRef = useRef(new Set<string>());
  useEffect(() => {
    for (const s of sessions) {
      if (!s.resumeSessionId || draftsBroughtRef.current.has(s.id)) continue;
      draftsBroughtRef.current.add(s.id);
      bringBackDrafts(s.resumeSessionId, s.id, moveWords);
    }
  }, [sessions, moveWords]);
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

  // The computer's list of chats, taken in. One still on its startup dialogs stays marked as starting
  // (SessionInfo.awaitingStart). session:created never fired for these, so their model and mode are learned here.
  const addListed = useCallback((list: any[]) => {
    for (const s of list) dispatch({ type: 'SESSION_INIT', sessionId: s.id });
    const started = new Set(startedIds(list));
    registry.dispatch({ type: 'add', arriving: list.map((s) => arriving(s, { started: started.has(s.id) })) });
    for (const s of list) if (s.provider === 'native') registry.askNativeMode(s.id);
  }, [dispatch, registry]);

  // One path for every computer's first answer (at launch, and after switching computers): it marks the list loaded, which
  // the welcome screen, saved words and a phone's first screen all wait for.
  const takeFirstList = useCallback((list: any[] | undefined, desktopPlace: (list: any[]) => string | null) => {
    // Even an empty list is an answer.
    setSessionListLoaded(true);
    if (!list || list.length === 0) {
      // A remote client with nothing to fill is done filling, and decides its place (there is none) so a later chat is focused.
      if (isRemoteMode()) { decideRemotePlace([]); reportFillRound([]); }
      return;
    }
    addListed(list);
    if (isRemoteMode()) {
      // A phone fills only the chat it opens on. Never over a place already on screen: this reply can land after another decision.
      const choice = decideRemotePlace(list.map((s: any) => s.id));
      setSessionId((prev) => prev ?? choice);
      // Watching fills the one decided chat and tells the strip how it went; the others' dots come from the computer's summaries.
      void Promise.all(choice ? [remoteWatchRef.current.watch(choice)] : []).then(reportFillRound);
    } else {
      for (const s of list) void loadFirstPage(s.id);
      setSessionId((prev) => prev ?? desktopPlace(list));
    }
  }, [addListed, loadFirstPage, reportFillRound]);

  useEffect(() => {
    const epoch = sessionEpochRef.current;
    return loadSessionList(() => epoch === sessionEpochRef.current, (list) => {
      // Perf lab: boot-time session fetch has resolved.
      performance.mark('yc:sessions-listed');
      // After a reload, the chat this window was on (desktop-place.ts).
      takeFirstList(list, (l) => chooseDesktopPlaceFromList(l, mayAutoSelect()));
    });
  }, [takeFirstList]);

  useWindowOwnershipFeed({ registry, firstPages, setSessionId, setMyWindowId, setWindowDirectory, setLeaderWindowId,
    onChatLeft: (sid, draftMoved) => {
      forgetPendingSwitch(sid);
      inputBarRef.current?.releaseDraft(sid, draftMoved);
      const waiting = takeFirstMessage(sid); // went along with the draft (composer-draft-recovery movingDraft), or stays here as one
      if (waiting && !draftMoved) returnWords(sid, waiting);
    },
    onWordsArrived: (sid, words, paths) => returnWords(sid, { words, paths }) });

  // Flush and reload session state when connection mode changes (local ↔ remote).
  // On Android, switching to remote means the WebSocket now talks to the desktop server —
  // all local session state is stale and must be replaced with the desktop's sessions.
  useEffect(() => {
    let stopList = () => {};
    const unsub = onConnectionModeChange((mode) => {
      // A new computer means a new place, decided when its list arrives.
      placeDecidedRef.current = false;
      sessionEpochRef.current++;
      setStartingSession(false); setStartFailed(null); setInstallingClaude(false); setInstallFailed(false); startArgsRef.current = null;
      // On this device's own runtime there is no computer to describe: a "reconnecting" strip would never clear.
      if (mode === 'local') setConversationStatus(undefined);
      // Whatever the last computer said about past conversations was about THAT computer.
      setHasResumable(null);
      registry.dispatch({ type: 'reset' });
      setSessionId(null);
      dispatch({ type: 'RESET' });

      // Reload session list from the new server
      stopList();
      const epoch = sessionEpochRef.current;
      stopList = loadSessionList(() => epoch === sessionEpochRef.current,
        (list) => takeFirstList(list, (l) => (mayAutoSelect() ? l[0].id : null)));
    });
    return () => { stopList(); unsub(); };
  }, [dispatch, takeFirstList]);

  // Its red failure dot goes when you open the chat.
  useEffect(() => { if (sessionId) markFailureSeen(sessionId); }, [sessionId]);

  const { settingsBadge, settingsDangerBadge } = useSettingsBadges(statusData.syncWarnings);

  const handleOpenDrawer = useCallback((searchMode: boolean) => {
    setDrawerSearchMode(searchMode);
    setDrawerOpen(true);
    // When opened via "/" in InputBar, the InputBar drives the filter
    // When opened via compass button, use the drawer's internal search
    if (!searchMode) setDrawerFilter(undefined);
  }, []);

  const handleCloseDrawer = useCallback(() => {
    inputBarRef.current?.clearLoneSlash();
    setDrawerOpen(false);
    setDrawerFilter(undefined);
  }, []);

  const { switchSessionModel, handleModelSwitchCommand, modelReportOpen, setModelReportOpen, forgetPendingSwitch } =
    useModelSwitching({ sessionId, sessions, sessionModels, currentModel, registry, guardedPtySend });

  // Freezes the live figures for /cost and /usage. Null only for a Claude Code chat whose statusline has not run yet; a native
  // chat always has its own totals.
  const getUsageSnapshot = useCallback(
    // The derivation itself lives in state/usage-snapshot.ts — a pure function,
    // so the thing /usage is entirely made of can be tested without rendering
    // App (no test imports this file). This wrapper only gathers the inputs.
    (sid: string) => {
      const info = registry.find(sid);
      // A chat billed to the ChatGPT plan reports that plan's windows. The chat's own providerType decides; the model lookup is only
      // the fallback.
      const onChatGpt = info?.provider === 'native' && resolveProviderType(info.model, info.providerType) === 'chatgpt';
      // An Antigravity chat: its own plan's limits for its model's group, and its own context reading. The card shows what is known now, so it
      // never waits; opening it also asks for newer limits, and this card takes them when they arrive.
      if (info?.provider === 'antigravity') {
        const side = getAgySide(sid);
        const family = side.config?.family.name;
        const snapshot = buildUsageSnapshot({
          sessionId: sid, now: Date.now(), stats: null, contextPercent: agyContextLeft(side),
          usage: agyGroupFor(statusData.agyUsage, family), subscriptionPlan: 'antigravity', isNative: false, session: chatStore.getState().get(sid),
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
        session: chatStore.getState().get(sid),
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

  // Something chosen from the list while the chat is still starting waits like a typed message does. False = not starting.
  const holdPick = (sid: string, text: string, fromSearch: boolean): boolean => {
    const chat = registry.find(sid);
    if (!chat || !isClaudeCode(chat.provider) || registry.get().started.has(sid) || registry.get().ended.has(sid)) return false;
    const sendId = newSendId();
    if (holdForStartingChat(sid, chat.resumeSessionId ?? sid, { words: text, paths: [], sendId })) {
      dispatch({ type: 'USER_PROMPT', sessionId: sid, content: text, timestamp: Date.now(), sendId, noTurn: true });
      if (fromSearch) inputBarRef.current?.clearSlashSearch();
    } else raiseNotice(sid, 'warn', 'still-starting', STILL_STARTING);
    return true;
  };

  const slashCallbacks = useMemo<DispatcherCallbacks>(() => ({
    onResumeCommand: () => setResumeRequested(true), getUsageSnapshot, onOpenPreferences: () => setPreferencesOpen(true), onToast: (msg: string) => setToast(msg), getSessionState: (sid: string) => chatStore.getState().get(sid), onOpenModelPicker: () => setModelPickerOpen(true), onModelSwitchCommand: handleModelSwitchCommand,
  }), [getUsageSnapshot, handleModelSwitchCommand]);
  // One way to run a slash command from outside the message box (drawer, skill, Settings). True = consumed here.
  const runSlash = (sid: string, raw: string): boolean => {
    noteThemeBuild(raw);
    return runSlashResult(sid, dispatchSlashCommand({
      raw, sessionId: sid, view: viewModes.get(sid) || 'chat', files: [], dispatch, timeline: [], callbacks: slashCallbacks,
      // Native /clear is durable-first — see deferUiEffectsToRuntime.
      deferUiEffectsToRuntime: registry.find(sid)?.provider === 'native',
    }));
  };

  const handleSelectCommand = useCallback(
    (entry: CommandEntry) => {
      // Defensive: disabled cards should never fire onClick in the UI, but if
      // something does route a CC-builtin here, no-op rather than sending
      // text that won't work in chat view.
      if (!entry.clickable) return;
      if (!sessionId) return;
      setDrawerOpen(false);
      setDrawerFilter(undefined);
      // WHY: a pending tab has no process behind its id; a command picked there would go nowhere and wipe the draft.
      if (String(sessionId).startsWith('pending-handoff:')) return;
      const isAgy = registry.find(sessionId)?.provider === 'antigravity';
      const hint = isAgy ? (entry as CommandEntry & { inputHint?: string }).inputHint : undefined;
      // An Antigravity command with a hint only fills the box; every other one there is sent, even those YouCoded would answer by itself elsewhere.
      // WHY the usage card is asked first in an Antigravity chat: it never needs the connection; its snapshot is not read here, because
      // reading one also asks for newer limits.
      const offlineOk = isAgy ? isAgyUsageCard(entry.name) : runsWithoutConnection(entry.name, () => getUsageSnapshot(sessionId) !== null);
      if (!hint && !offlineOk && listPressRefused()) return;
      if (!offlineOk && holdPick(sessionId, entry.name, drawerSearchMode)) return;
      // WHY only a "/" search: there the box holds just the search. From the compass it holds the person's own message.
      if (drawerSearchMode) inputBarRef.current?.clearSlashSearch();

      // Antigravity: the agent's own command, run by sending `/name args` as the prompt text (agy reads it). A command that takes arguments puts
      // `/name ` in the message box for the person to finish; one without runs now. Never interpreted by YouCoded.
      if (isAgy) {
        window.dispatchEvent(new CustomEvent(AGY_COMMAND_EVENT, { detail: { sessionId, text: hint ? `${entry.name} ` : entry.name, send: !hint } }));
        return;
      }
      // Not gated on `handled`: an unrecognized command still carries an invoke-skill intent for native sessions
      // (routeSlashResult). False = the dispatcher declined, so it falls through to the raw PTY send.
      if (commandRunsByName(entry, registry.find(sessionId)?.provider) && runSlash(sessionId, entry.name)) return;

      // Guarded send first: a bubble added for a refused send would stay pending forever.
      if (!guardedPtySend(sessionId, `${entry.name}\r`)) {
        sayPickRefused('command', sessionId, registry.find(sessionId)?.provider, (id) => chatStore.getState().get(id), () => commandNotHere(sessionId, entry.name));
        return;
      }
      dispatch({
        type: 'USER_PROMPT',
        sessionId,
        content: entry.name,
        timestamp: Date.now(),
      });
    },
    [sessionId, dispatch, viewModes, getUsageSnapshot, guardedPtySend, slashCallbacks, listPressRefused, drawerSearchMode],
  );

  const handleSelectSkill = useCallback(
    (skill: SkillEntry) => {
      if (!sessionId) return;
      setDrawerOpen(false);
      setDrawerFilter(undefined);
      if (!runsWithoutConnection(skill.prompt, () => getUsageSnapshot(sessionId) !== null)) {
        if (listPressRefused() || holdPick(sessionId, skill.prompt, drawerSearchMode)) return;
      }
      if (drawerSearchMode) inputBarRef.current?.clearSlashSearch();

      // A skill whose prompt is a slash command goes through the dispatcher. Not gated on `handled`: a prompt naming another
      // skill carries its intent on the unhandled branch.
      if (skill.prompt.trim().startsWith('/') && runSlash(sessionId, skill.prompt)) return;

      // The same cleanup the message box uses: a raw newline would press Enter early, and the bubble must match the sent text or
      // it never confirms.
      const outgoing = buildOutgoingMessage(skill.prompt, []);
      if (!outgoing) return;
      // Send first, guarded (pending-prompt gate) — dispatching the bubble for
      // a refused send would leave a stale pending entry in the timeline.
      if (!guardedPtySend(sessionId, outgoing.ptyText + '\r')) {
        sayPickRefused('skill', sessionId, registry.find(sessionId)?.provider, (id) => chatStore.getState().get(id), () => commandNotHere(sessionId, skill.prompt.trim()));
        return;
      }
      dispatch({
        type: 'USER_PROMPT',
        sessionId,
        content: outgoing.content,
        timestamp: Date.now(),
      });
    },
    [sessionId, dispatch, viewModes, getUsageSnapshot, guardedPtySend, slashCallbacks, listPressRefused, drawerSearchMode],
  );

  /** Adopt the create ANSWER ahead of queued announcements, respecting recovery/transfer selection. */
  const adoptCreatedSession = useCallback((info: any, takeScreen = true) => {
    placeDecidedRef.current = true;
    dispatch({ type: 'SESSION_INIT', sessionId: info.id });
    // Same rule as the announcement handler: only Claude Code chats wait for a first hook event.
    registry.dispatch({ type: 'add', arriving: [arriving(info, { started: !!info.provider && info.provider !== 'claude' })] });
    moves.takePlaceOf(info);
    if (takeScreen) selectCreatedSession(info.id);
  }, [dispatch, selectCreatedSession]); // eslint-disable-line react-hooks/exhaustive-deps -- takePlaceOf is stable
  moves.adoptRef.current = adoptCreatedSession;

  // A continued past chat's timeline moves to the new chat as it stands, and is replaced by a page in one render, so nothing
  // flashes empty. Called from the create reply only: an announcement does not prove the chat opened.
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
    // The continued chat keeps the past tab's model until Claude Code reports its own, so the chip never reads "unknown".
    const pick = pastPickRef.current?.tabId === t.tabId ? pastPickRef.current.choice : null;
    const carried = matchModelAlias(pick?.runtime === 'claude' ? pick.alias : t.chat.lastUsedModel?.modelId);
    if (carried !== 'unknown' && (registry.get().models.get(info.id) ?? 'unknown') === 'unknown') registry.dispatch({ type: 'model', id: info.id, model: carried });
    registry.dispatch({ type: 'model', id: t.tabId, model: undefined });
    holdHistoryUntilPage(info.id);
    setPastTab(null);
    setSessionId((id) => (id === t.tabId ? info.id : id));
  };

  // The menu asked for a past chat: open it as a tab, reading its newest page the way Resume's preview does.
  const pastAsk = usePastChatRequest();
  // WHY `?? 'claude'`: the chat list leaves a Claude Code chat's engine blank, and the reader refuses a request naming none.
  const readPastPage = useCallback(async (chat: PastChat, older?: { path: string; offset: number } | null) => {
    const res = await (window.claude as any).chatsearch.read({ provider: chat.provider ?? 'claude', id: chat.sessionId, ...(older ? { before: older.offset, ...copyOfCursor(older) } : {}), ...(chat.projectSlug ? { projectSlug: chat.projectSlug } : {}) });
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
    // The status bar names the model the chat last ran on, from the record Resume pre-fills from.
    const pastAlias = matchModelAlias(chat.lastUsedModel?.modelId);
    if (pastAlias !== 'unknown') registry.dispatch({ type: 'model', id: tabId, model: pastAlias });
    const next = { tabId, chat, returnTo: prev ? prev.returnTo : sessionId, resuming: false, filling: true };
    pastTabRef.current = next;
    setPastTab(next);
    setSessionId(tabId);
    registry.dispatch({ type: 'view', id: tabId, view: 'chat' });
    // The chat's files, for the Session files button: read by the conversation's own id (there is no open session),
    // shown under this tab. Nothing listed is not an error: the panel says so itself.
    if (chat.projectPath) {
      void Promise.resolve(window.claude.artifacts?.listSession?.(chat.sessionId, chat.projectPath))
        .then((r: any) => { if (pastTabRef.current?.tabId === tabId && Array.isArray(r?.artifacts)) dispatchArtifact({ type: 'SESSION_ARTIFACTS_LOADED', sessionId: tabId, artifacts: r.artifacts }); })
        .catch(() => { /* benign: the panel stays empty and says "Nothing here yet" */ });
    }
    readOnceArrived(tabId, () => readPastPage(chat), () => pastTabRef.current?.tabId === tabId).then((page) => {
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
    void window.claude.session.browse().then((rows: PastChat[]) => { const r = rows[rows.length - 1]; if (r) openPastChat(r); });
  });
  const pastOlderPage = useCallback((cursor: any) => {
    const t = pastTabRef.current;
    return t ? readPastPage(t.chat, cursor) : Promise.resolve(null);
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
      const list = registry.get().sessions;
      return t.returnTo && list.some((x) => x.id === t.returnTo) ? t.returnTo : (list[0]?.id ?? null);
    });
  };
  // Showing any other chat (picked in the menu, a new one) leaves the past tab, unless it is being continued.
  useEffect(() => {
    const t = pastTabRef.current;
    if (t && !t.resuming && sessionId !== t.tabId) dropPastTabRef.current();
  }, [sessionId]);
  // Back on a past chat returns to the menu it came from. On a phone with nothing else open it only opens the menu: the past
  // chat is the screen there.
  useEscClose(!!pastTab && sessionId === pastTab.tabId && !pastTab.resuming, useCallback(() => {
    if (!(phoneLayoutRef.current && registry.get().sessions.length === 0)) dropPastTabRef.current();
    reopenPhoneMenu();
  }, []));

  // The past tab's first Send (its bubble goes up when this answers true): restart the chat behind it.
  const sendFromPastTab = useCallback((m: HeldMessage): boolean | string => {
    const t = pastTabRef.current;
    // Restarting a chat whose folder is elsewhere would run it in the home folder instead.
    if (t?.chat.missingProject) return COPY.resumeMissingProject;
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
      // WHY: a throw before handleResumeSession finishes would skip its give-back and leave the message stuck in its bubble.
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
    registry.dispatch({ type: 'admit', tabId, info: { ...info, initialInput: draft.text, initialAttachments: draft.attachments },
      permissionMode: matchPermissionMode(info.permissionMode), model: matchModelAlias(info.model), started: info.provider === 'native' });
    setSessionId((id) => id === tabId ? info.id : id);
    dispatch({ type: 'SESSION_INIT', sessionId: info.id });
    // WHY the tabId check (review fix): an install tab is admitted through here too; the waiting HANDOFF tab (if one is open) belongs to a
    // different conversation, and its history must not be preloaded into this session.
    void loadFirstPage(info.id, info.provider === 'claude' && pendingTab && pendingTab.tabId === tabId ? {
      claudeSessionId: pendingTab.conversationId, projectSlug: pendingTab.projectSlug,
    } : undefined);
    // WHY: only the admitted non-reused writer may move. Carry the unsent
    // draft in the ownership payload before this source window can be closed.
    if (detach) window.claude?.detach?.openDetached?.({ sessionId: info.id, draft: { ...draft, text: expandDraftTokens(draft.text) } });
  };

  // An open page blocks the chat's global shortcuts, except while Settings, the library or the create dialog is over it
  // (utils/shortcut-gate.ts).
  useEffect(() => {
    setGlobalShortcutsBlocked(artifactState.pageViewOpen && !settingsOpen && !artifactState.pagesViewOpen && pageCreate === null);
    return () => setGlobalShortcutsBlocked(false);
  }, [artifactState.pageViewOpen, artifactState.pagesViewOpen, settingsOpen, pageCreate]);

  const installingRef = useRef(false);
  const createSession = useCallback(async (cwd: string, dangerous: boolean, sessionModel?: string, provider?: Runtime, launchInNewWindow?: boolean, binding?: { providerId: string; modelId: string }, preset?: string, initialInput?: string): Promise<StartAnswer> => {
    const epoch = sessionEpochRef.current;
    const stayedHere = markKeyboardStartOrClose(openSessionIdRef.current);
    // Use the explicitly chosen model; fall back to the current session's model.
    // realModelAlias guards against sending the literal 'unknown' sentinel to CC.
    // WHY no fallback for Antigravity: the open tab's model is a Claude alias or a native id; agy's model is its own id, and none means agy's default.
    // Nor for a terminal: its `model` is the program it starts with.
    const m = provider === 'antigravity' || provider === 'shell' ? sessionModel : sessionModel || realModelAlias(currentModel);
    // The projects tip's moment: the fifth session ever started (tips.ts).
    if (bumpCounter('sessions-started') === 5) triggerTip('projects');
    // A session started while the tour's form stop is up moves the tour on.
    requestGuideAdvance();
    // shared/session-create-args.ts adjusts what a native or Claude chat needs. The screen changes on the tap, not on the answer.
    setStartingSession(true);
    setStartFailed(null);
    setInstallFailed(false);
    const startArgs: typeof startArgsRef.current = [cwd, dangerous, sessionModel, provider, launchInNewWindow, binding, preset, initialInput];
    startArgsRef.current = startArgs;
    // Install on Start (D-3, see installingClaude above). Only a DEFINITE "not-installed" installs: an
    // unanswered or unknown status counts as available everywhere else in the app (availability.ts), and
    // a surprise download on a guess would be worse than the start failing with its own reason.
    if (!provider || provider === 'claude') {
      let missing = false;
      // WHY the remembered answer first (review, 2026-12-08): asking afresh on every start made each new session
      // wait for a re-check of Claude Code (a round trip to the computer from a phone). Only a remembered
      // "not installed" is asked again, so an install done elsewhere a moment ago is not repeated.
      const cc = (window as any).claude?.claudeCode;
      try { missing = (await cc?.status?.())?.state === 'not-installed' && (await cc?.status?.({ refresh: true }))?.state === 'not-installed'; } catch { /* benign: a status that cannot be read counts as available, as everywhere else (availability.ts); the start below then reports its own failure */ }
      if (epoch !== sessionEpochRef.current) { stayedHere(); return; }
      // WHY one install at a time (review, 2026-12-08): with a chat open the start form is not what hides the button,
      // so a second press during a slow install started a second installer and then a second session.
      // Redesign 2026-12-09: the guard also covers an install whose tab was closed (the installer is still running).
      if (missing && (installingRef.current || installOnStart.installing)) {
        setStartingSession(false);
        stayedHere();
        // A second press focuses the one "New session" tab already waiting, never adds another.
        const waiting = installOnStart.tab;
        if (waiting) setSessionId(waiting.tabId);
        return;
      }
      if (missing) {
        const inChat = registry.get().sessions.length > 0;
        if (inChat) {
          // WHY a tab, not a banner (owner, 2026-12-09 "this should look more like a normal chat window"): the new session appears at once as
          // an ordinary empty chat with the download band above its message box. No toast any more; the tab says it all.
          setStartingSession(false);
          installOnStart.begin({ cwd, model: m!, rest: [cwd, dangerous, sessionModel, provider, launchInNewWindow, binding, preset, initialInput] });
          return;
        }
        installingRef.current = true;
        setInstallingClaude(true);
        let error: string | null = null;
        try {
          const r = await (window as any).claude?.claudeCode?.install?.();
          // The installer's own sentence is shown as-is; with none, nothing is guessed (error-message-standards.md).
          if (!r || r.success === false) error = r?.error ?? '';
        } catch (e) { error = e instanceof Error ? e.message : ''; }
        installingRef.current = false;
        if (epoch !== sessionEpochRef.current) { stayedHere(); return; }
        setInstallingClaude(false);
        if (error !== null) {
          stayedHere();
          setStartingSession(false);
          // The welcome screen brings the form back, as it was filled in, with the failure inside it.
          // WHY startArgs and not startArgsRef: another start may have replaced the ref during a long install.
          startArgsRef.current = startArgs;
          welcomeForm.setCwd(cwd);
          welcomeForm.setDangerous(dangerous);
          if (sessionModel) welcomeForm.applyModelChoice({ runtime: 'claude', alias: sessionModel });
          setInstallFailed(true); setStartFailed(error);
          setWelcomeFormOpen(true);
          return;
        }
      }
    }
    let info: any;
    try {
      info = await createWithAgyNotice(buildSessionCreateArgs({
        name: 'New Session',
        cwd,
        // WHY the three named arms (was: native, else Claude): an Antigravity create must never take the Claude path. An absent provider is the
        // form's own default, which is Claude Code.
        runtime: provider === 'native' ? 'native' : provider === 'antigravity' || provider === 'shell' ? provider : 'claude',
        model: m,
        skipPermissions: dangerous,
        binding,
        preset,
        initialInput,
      }));
    } catch (err: any) {
      stayedHere();
      if (epoch !== sessionEpochRef.current) return;
      // Never a silent return to the empty screen.
      setStartingSession(false);
      if (err instanceof AgyNoticeDeclined) return 'declined'; // the person's own Cancel: no chat, no error, and the form that asked comes back
      // WHY a notice when other chats are open: the in-place error is drawn only on the empty screen, so setting it here would say
      // nothing now and leave a stale error for when the LAST chat is closed.
      const agy = agyErrorCopy(err?.message);
      const reason = sayableReason(err);
      const why = reason ? plainMessage(reason) : '';
      // WHY startArgs and not whatever startArgsRef holds by now: another chat may have been started while this one was still starting, and
      // "again" must mean the chat that failed.
      const again = () => { setStartFailed(null); void (createSession as any)(...startArgs!); };
      if (registry.get().sessions.length === 0) { startArgsRef.current = startArgs; setStartFailed(why); }
      else if (agy) reportAgyFailure({ copy: agy, retry: again });
      else {
        const notice = showNeedsYou({ message: startFailedText(why), tone: 'error', action: { label: 'Try again', onClick: () => { closeNeedsYou(notice); again(); } } });
      }
      return;
    }
    if (epoch !== sessionEpochRef.current) { stayedHere(); return; }
    if (info?.id) adoptCreatedSession(info);
    else stayedHere();
    setStartingSession(false);
    // WHY patch from the reply: session:created runs before nativeHost.resume
    // resolves the header-derived harnessId and model, so a resumed chat's announcement
    // can carry neither; the returned SessionInfo has the resolved identity.
    if (info?.harnessId) {
      registry.dispatch({ type: 'patch', id: info.id, patch: { harnessId: info.harnessId, harnessName: info.harnessName, ...(info.model ? { model: info.model } : {}) } });
    }
    // Launch-in-new-window: hand the freshly-created session off to a peer
    // window via the same ownership-transfer path used by drag-detach.
    if (launchInNewWindow && info?.id) {
      stayedHere();
      window.claude?.detach?.openDetached?.({ sessionId: info.id });
    }
    return info?.id ? { opened: info.id as string } : undefined;
  }, [currentModel]);

  // Removes a chat the computer has already ended (Moved screen Exit/Resume, where destroy() would do nothing): the usual
  // cleanup without the "session died" banner.
  const removeSessionLocally = useCallback((id: string) => {
    forgetNativeStartup(id);
    const remaining = registry.get().sessions.filter((s) => s.id !== id);
    registry.dispatch({ type: 'remove', id });
    setSessionId((curr) => (curr !== id ? curr : (remaining.length > 0 ? remaining[remaining.length - 1].id : null)));
    // WHY (R-4): the same tidy-up as the session:destroyed handler
    forgetPendingSwitch(id);
    markChatClosed(id); // WHY: a resumed chat reuses its id, and a late failure for a closed one is ignored
    // WHY here too: this is the path for a phone's confirmed close, the Moved Gate's Exit/Resume and a conversation that ended while the screen
    // was away - none of them runs the session:destroyed handler, and a resumed Antigravity chat reuses its id.
    forgetAgySide(id);
    dispatch({ type: 'SESSION_REMOVE', sessionId: id });
    // WHY: drop the gone session's file-pane entries too (they were never freed).
    dispatchArtifact({ type: 'SESSION_REMOVED', sessionId: id });
  }, [dispatch, dispatchArtifact, registry]);
  // The person is done with a chat that ended by itself: the computer is told too, or Welcome back offers it again.
  // `userClose: false` for Resume and Try again: they drop the old tab here and are no close of the chat.
  const dismissEnded = useCallback((id: string, userClose = true) => {
    // benign: the chat is already gone there; this only drops it from Welcome back.
    void Promise.resolve(window.claude.session.destroy(id, { userClose })).catch(() => {});
    if (userClose) forgetUnopened(registry.get().ended.get(id));
    removeSessionLocally(id);
  }, [removeSessionLocally, registry]);
  const selectIfNothing = useCallback((id: string) => setSessionId((current) => current ?? id), []);
  useUnopenedChats({ ready: isFirstRun === false && sessionListLoaded && !remoteCatchingUp, sessions, registry, select: selectIfNothing, remove: removeSessionLocally });
  // A conversation that ended while this screen was away: shown the way an ended one is (its pill goes away), never as "may be behind".
  // An ended chat is not "gone while away": it stays until closed.
  useEffect(() => { goneRef.current = (sid) => { if (!registry.get().ended.has(sid)) removeSessionLocally(sid); }; }, [removeSessionLocally, registry]);
  // How the install-on-start controller reaches the session list. Reassigned every render so it sees the current helpers.
  // Shows the announcements held while an install tab's session was being created, except the one that tab is about to take.
  const releaseInstallHeld = (exceptId?: string) => {
    const held = [...deferredInstallRef.current.values()].filter((i) => i.id !== exceptId);
    deferredInstallRef.current.clear();
    if (held.length === 0) return;
    registry.dispatch({ type: 'add', arriving: held.map((info) => arriving(info, { started: !!info.provider && info.provider !== 'claude' })) });
    for (const info of held) dispatch({ type: 'SESSION_INIT', sessionId: info.id });
  };
  installHooksRef.current = {
    open: (t) => {
      // WHY an ordinary session entry: the tab reads as an empty "New session" chat with no process behind it. Marked
      // started so its message box takes a draft; sending stays blocked until the real session replaces it.
      const info = { id: t.tabId, name: t.name, cwd: t.cwd, permissionMode: 'normal', skipPermissions: false, status: 'idle', createdAt: Date.now(), provider: 'claude' } as any;
      dispatch({ type: 'SESSION_INIT', sessionId: t.tabId });
      registry.dispatch({ type: 'add', arriving: [arriving(info, { started: true })] });
      setSessionId(t.tabId);
    },
    close: (id) => removeSessionLocally(id),
    create: async (a) => {
      const [cwd, dangerous, , , , binding, preset, initialInput] = a.rest as any[];
      installCreatingRef.current = { cwd };
      try {
        // Throws on failure: the controller turns that into the tab's "Couldn't start the session" state.
        const info: any = await (window.claude.session.create as any)(buildSessionCreateArgs({
          name: 'New Session', cwd, runtime: 'claude', model: a.model, skipPermissions: dangerous, binding, preset, initialInput,
        }));
        if (!info?.id) throw new Error('');
        return info;
      } catch (e) {
        releaseInstallHeld(); // no session of ours is coming: show anything held
        throw e;
      } finally { installCreatingRef.current = null; }
    },
    // Same hand-over a moved chat uses: the tab becomes the real session in place and the unsent draft goes with it.
    admit: (tabId, info, a) => {
      const launchInNewWindow = (a.rest as any[])[4];
      releaseInstallHeld(info.id);
      pendingAdmitRef.current(tabId, info, false);
      if (info.harnessId) registry.dispatch({ type: 'patch', id: info.id, patch: { harnessId: info.harnessId, harnessName: info.harnessName } });
      if (launchInNewWindow) (window as any).claude?.detach?.openDetached?.({ sessionId: info.id });
    },
    // The tab was closed while the session was being made: end that session, as the handoff tab does for an orphaned one.
    discard: (info) => { releaseInstallHeld(info.id); void window.claude.session.destroy(info.id, { userClose: true }); },
  };
  const refillQuiet = useCallback((sid: string) => firstPages.refill(sid, { fresh: false }), [firstPages]);
  const { stripSessions, modePending, closeNow, cycleNativeNow, cycleClaudeNow } = usePhoneSessionActions({
    sessionId, sessions, setSessionId, removeSessionLocally, registry, refill: refillQuiet,
  });
  useEffect(() => {
    // WHY: a remote reconnect has a NEW owner; the server already canceled
    // the old connection's attempt. Do not offer a retry with its stale ID.
    if (!isRemoteMode() || !pendingTab || (conversationStatus !== 'reconnecting' && conversationStatus !== 'restoring')) return;
    if (pendingRef.current?.close(pendingTab.tabId)) removeSessionLocally(pendingTab.tabId);
  }, [conversationStatus, pendingTab, removeSessionLocally]);

  // Notices from the Resume list and the chat-moving screen show on that screen with its own buttons. With neither up they
  // float: a failure stays until closed, the rest time out.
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
  const handleResumeSession = useCallback(async (claudeSessionId: string, projectSlug: string, projectPath: string, resumeModel?: string, resumeDangerous?: boolean, launchInNewWindow?: boolean, provider?: string, nativeBinding?: ModelBinding & { effort?: string }, savedName?: string, askedAt?: ScreenPlace): Promise<boolean> => {
    const cwd = projectPath;

    // A native resume never picks a model by itself: with none in hand, open the picker.
    if (provider === 'native' && !nativeBinding) {
      setPendingNativeBinding(null);
      setPendingNativeResume({ claudeSessionId, projectSlug, projectPath, launchInNewWindow, savedName });
      return false; // no claim or handoff while the model picker is open
    }
    const skipChosen = takeSkipChoice(claudeSessionId); // WHY: only a switch the person set beats the chat's own permission mode (state/skip-choice.ts)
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
          // WHY into the box, unsent: this tab gets a new id once the other device lets go and only its draft moves across. Taking a
          // chat over is deliberate, so the person sends. Order as written: the unsent draft, then the held message.
          const waiting = releaseFirstMessage(claudeSessionId);
          moveWords(pastTabId(claudeSessionId), tab.tabId);
          if (waiting) returnWords(tab.tabId, waiting);
          // The past tab this came from (if any) goes, bubble and all: its words wait in this tab's box instead.
          if (pastTabRef.current?.chat.sessionId === claudeSessionId) dropPastTabRef.current();
          registry.dispatch({ type: 'add', arriving: [{ info: { id: tab.tabId, name: tab.name, cwd: tab.cwd, provider: tab.provider }, view: 'chat', started: true }] });
          setSessionId(tab.tabId);
          placeDecidedRef.current = true;
          setResumeRequested(false);
          setPendingNativeResume(null);
          if (!savedName) {
            // WHY: moved/deep-link entry points have no selected row; look up
            // its display name after opening the tab, never delay consent UI.
            void window.claude.session.browse().then((rows: any[]) => {
              const row = rows.find((entry) => entry.sessionId === claudeSessionId);
              if (typeof row?.name === 'string' && row.name.trim() && attempt.active?.tabId === tab.tabId) {
                attempt.rename(tab.tabId, row.name);
                registry.dispatch({ type: 'patch', id: tab.tabId, patch: { name: row.name } });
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
      // Shown by another window, which main has brought forward: a tab here would never update, and its X would end that chat.
      if (info?.elsewhere) return info;
      // WHY adopt on both doors: late created pushes must dedup even after recovery ends;
      // reused writers emit no announcement. Only this operation's reply decides its selection.
      const takeScreen = !!info && !leftSince(askedFrom, claudeSessionId, info.id);
      if (info && takeScreen) screenMoved(info.id);
      if (info) keepModelPick(`${meshKindOf(provider)}:${claudeSessionId}`, null);
      if (info) adoptPastRef.current(info, claudeSessionId);
      if (info) adoptCreatedSession(info, takeScreen);
      // Words typed in this conversation and never sent, saved before the app was last closed.
      if (info) bringBackDrafts(claudeSessionId, info.id, moveWords);
      // A message sent from a past chat's tab on the phone goes out through this chat's box once it is ready (state/past-chat-reader.ts).
      if (info) claimFirstMessage(claudeSessionId, info.id);
      if (info) moves.resumedTabs.current.set(claudeSessionId, info.id);
      // "Try again" on the notice can open a built-in chat while its model picker is still up; the picker has nothing left to ask.
      if (info) setPendingNativeResume((p) => (p?.claudeSessionId === claudeSessionId ? null : p));
      return info;
    }).catch(async (err: unknown) => {
      if (epoch !== sessionEpochRef.current) return null;
      // WHY not a failure notice: another device has this chat; it opens there, or the Resume list says that device is off
      const elsewhere = elsewhereChat(err);
      // (a built-in model picked for this resume, in whichever picker, goes on to the questions there)
      if (elsewhere && nativeBinding) keepModelPick(elsewhere, { binding: nativeBinding });
      if (elsewhere) { await openWhereItRuns(elsewhere, (c) => (window as any).claude.mesh?.openChat(c), () => setResumeRequested(true), () => setResumeRequested(false)); return null; }
      keepModelPick(`${meshKindOf(provider)}:${claudeSessionId}`, null);   // the press ended without the chat: its pick with it
      if (err instanceof AgyNoticeDeclined) return null; // the person's own Cancel: nothing opened, the words go back where they were (below)
      // WHY the coded copy first: an Antigravity resume failure names its code (not-installed, auth-required, no-saved-chat ...); the sentence says
      // only what that code proves. Anything else keeps the generic words.
      const agy = agyErrorCopy(err instanceof Error ? err.message : String(err ?? ''));
      // A failed resume stays until closed, and Try again runs the very same resume.
      const again = (at?: ScreenPlace) => {
        if (reopeningRef.current.has(claudeSessionId)) return; // already reopening: that one is enough, and carries its message
        noteSkipChoice(claudeSessionId, skipChosen);
        void handleResumeRef.current?.(claudeSessionId, projectSlug, projectPath, resumeModel, resumeDangerous, launchInNewWindow, provider, nativeBinding, savedName, at);
      };
      // An Antigravity failure picks its own button: sign in (then this same resume), try again, or none (no-saved-chat can never succeed).
      if (agy) reportAgyFailure({ copy: agy, retry: () => again(), pressed: () => { const at = placeNow(openSessionIdRef.current); return () => again(at); }, onScreen: (text, action) => {
        if (!resumeScreenOpenRef.current) return false;
        raiseResumeNotice(text, { tone: 'error', stay: true, ...(action ? { retry: action.onClick, retryLabel: action.label } : {}) });
        return true;
      } }, claudeSessionId);
      // The reason when there is one (not synced yet, folder not here ...): without it "Try again" may be pressed forever.
      else raiseResumeNotice(withReason('resume this conversation', sayableReason(err)), { tone: 'error', stay: true, retry: () => again() });
      return null;
    }).then((info) => {
      // The ONE end of every reopening, whatever was reopened and from where. Not opened: the past chat has its words back.
      reopeningRef.current.delete(claudeSessionId);
      if (!info || info.elsewhere) giveBackPastMessageRef.current(claudeSessionId);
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
      if (nativeSession.elsewhere) return true;
      // The create reply carries the harness id the announcement could not; without it the tab reads "Assistant".
      if (nativeSession.harnessId) {
        registry.dispatch({ type: 'patch', id: nativeSession.id, patch: { harnessId: nativeSession.harnessId, harnessName: nativeSession.harnessName } });
      }
      // A reused writer stays in its owner window; transferring from here
      // would create an empty window before ownership validation refuses it.
      if (launchInNewWindow && !nativeSession.reused) {
        window.claude?.detach?.openDetached?.({ sessionId: nativeSession.id });
      }
      // Hydrate the chat view from disk — the most recent page only.
      void loadFirstPage(nativeSession.id, { resumed: true });
      return true;
    }

    // Antigravity resume: no PTY, no model pick (the agent is Antigravity's own), no Claude flags. Main re-attaches through AgyManager (resume,
    // load, then re-seed from our saved copy) and answers with a coded error (shared/agy-errors.ts) that `resume` below turns into the notice.
    if (provider === 'antigravity') {
      // WHY before, not after: the resumed chat reuses its saved id, so anything still held under it belongs to an earlier open of it. Doing
      // it after would also wipe the commands/mode main pushes while the chat is being re-attached.
      // Not when that chat is already open here: resume then just returns the live one (`reused`) and its state is current.
      if (!registry.has(claudeSessionId)) forgetAgySide(claudeSessionId);
      const agySession = await resume(buildSessionCreateArgs({
        name: RESUMING_NATIVE, // WHY: a placeholder main's title feeder recognises, so the chat is still auto-titled
        cwd,
        runtime: 'antigravity',
        resumeSessionId: claudeSessionId,
        // WHY: an Antigravity pick from the unopened chat's chip goes as the chat's model, never as `resumeModel`, which the Resume
        // list fills with a Claude alias even for an Antigravity row.
        ...(nativeBinding?.providerId === 'antigravity' && nativeBinding.modelId ? { model: nativeBinding.modelId } : {}),
        ...(nativeBinding?.providerId === 'antigravity' && nativeBinding.effort ? { effort: nativeBinding.effort } : {}),
      }));
      if (!agySession) return false;
      if (agySession.elsewhere) return true;
      if (launchInNewWindow && !agySession.reused) {
        window.claude?.detach?.openDetached?.({ sessionId: agySession.id });
      }
      void loadFirstPage(agySession.id, { resumed: true });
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
      skipPermissionsChosen: skipChosen,
      resumeSessionId: claudeSessionId,
      model: m,
    }));
    if (!newSession) return false; // user declined the handoff / retry
    if (newSession.elsewhere) return true;

    // As above, only a newly created writer can be detached from this window.
    if (launchInNewWindow && !newSession.reused) {
      window.claude?.detach?.openDetached?.({ sessionId: newSession.id });
    }

    // Load the most recent page into the chat view. The transcript watcher does
    // not know this session yet (CC's hook reports the path moments later), so
    // pass the locator the page handler can resolve the file from.
    void loadFirstPage(newSession.id, { claudeSessionId, projectSlug });
    return true;
  }, [askTakeover, loadFirstPage, adoptCreatedSession, raiseResumeNotice, moveWords, returnWords]);
  handleResumeRef.current = handleResumeSession;
  moves.resumeRef.current = handleResumeSession;

  // Deep cards ask for a resume by event. WHY here: it closes over handleResumeSession, declared just above (temporal dead
  // zone). No new window on purpose: chat-search Resume always opens a tab.
  useEffect(() => {
    const onResume = (e: Event) => {
      const d = (e as CustomEvent).detail as {
        claudeSessionId?: string; projectSlug?: string; projectPath?: string; provider?: string;
        model?: string; dangerous?: boolean; binding?: ModelBinding;
      };
      // A request missing any of the three fields is dropped.
      if (!d?.claudeSessionId || !d.projectSlug || !d.projectPath) return;
      // Model, skip-permissions and binding come only from the preview's Resume popover; undefined means the defaults.
      void handleResumeSession(d.claudeSessionId, d.projectSlug, d.projectPath, d.model, d.dangerous, undefined, d.provider, d.binding);
    };
    window.addEventListener('youcoded:resume-session', onResume);
    return () => window.removeEventListener('youcoded:resume-session', onResume);
  }, [handleResumeSession]);

  // A shell chat has no chat side, so the terminal is forced, not defaulted: the toggle and Ctrl+` cannot strand the person on
  // an empty pane.
  const activeSessionProvider = sessionId ? sessions.find((s) => s.id === sessionId)?.provider : undefined;
  const isShellSession = activeSessionProvider === 'shell';
  // A past tab has no terminal until it is continued: always the chat.
  const currentViewMode = isShellSession ? 'terminal' : isPastTabId(sessionId) ? 'chat' : (sessionId ? (viewModes.get(sessionId) || 'chat') : 'chat');

  // Mirrored onto <html> so CSS can hide the wallpaper over Android's terminal.
  // WHY a second name: a watched chat's terminal is look-only and its words go as chat messages, so its BOTTOM of the screen is the chat's
  // (the message box, floating, no terminal keys) while the view above it stays the terminal.
  const watched = useIsWatchedChat(sessionId);
  const barView = watched && !isShellSession ? 'chat' : currentViewMode;
  useEffect(() => {
    document.documentElement.dataset.viewMode = barView;
  }, [barView]);
  // Which chat's messages are on screen, so a red failure elsewhere gets its dot. WHY the cover test: a full-screen panel or
  // terminal view hides the strip, so the chat under it is not seen.
  uncoverChatRef.current = () => {
    setSettingsOpen(false);
    setActiveView('chat');
    dispatchArtifact({ type: 'PAGE_VIEW_CLOSED' });
    dispatchArtifact({ type: 'PAGES_VIEW_CLOSED' });
    // Unsaved project edits still ask first.
    if (artifactState.projectViewOpen) guardProjectEditor(() => dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' }));
  };
  const chatCovered = activeView === 'marketplace' || activeView === 'library' || settingsOpen
    || artifactState.projectViewOpen || artifactState.pageViewOpen || artifactState.pagesViewOpen;
  useEffect(() => { setNoticeViewer('main', noticeViewerFor({ viewMode: currentViewMode, sessionId, covered: chatCovered })); }, [currentViewMode, sessionId, chatCovered]);
  // WHY: a resumed chat reuses its id, so the notice store is told which chats are open again.
  useEffect(() => { markChatsOpen(sessions.map((s) => s.id)); }, [sessions]);
  // WHY here (review 6): the ONE place a tab counts as alive again. A tab that appears by ANY path (session created, hydrate, adopt, restore, a remote session:open) is a new tab, so an old "ended" mark for its id must not refuse its sends.
  useEffect(() => { syncTabs(sessions.map((s) => s.id)); }, [sessions]);

  // Times each chat switch (state/switch-marks.ts). WHY a layout effect: it runs in the commit that shows the new pane, before
  // the next frame. WHY here: every way of switching reaches sessionId. No new subscription, no render.
  const prevSwitchSessionRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const prev = prevSwitchSessionRef.current;
    prevSwitchSessionRef.current = sessionId;
    if (prev === sessionId) return;
    if (!sessionId) { announceNoSession(); return; }
    // `sessions` of THIS render.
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

  const { handleToggleView } = useChatViewKeys({ sessionId, sessions, registry, currentViewMode, pendingRef });

  // A past chat's tab stands in as the current chat. WHY the Antigravity pick too: the chip reads `model`, so a pick on an
  // unopened chat shows at once.
  const currentSession: any = sessions.find((s) => s.id === sessionId)
    ?? (pastTab && sessionId === pastTab.tabId ? { id: pastTab.tabId, name: pastTab.chat.name, cwd: pastTab.chat.projectPath, provider: pastTab.chat.provider, model: (pastPick?.tabId === pastTab.tabId && (pastPick.choice.runtime === 'native' || pastPick.choice.runtime === 'antigravity') ? pastPick.choice.modelId : undefined) ?? pastTab.chat.lastUsedModel?.modelId } : undefined);
  modelPickerProviderRef.current = currentSession?.provider;
  // A request made for one chat never carries over to another (a switch to a Claude tab must not open what an Antigravity chat could not).
  useEffect(() => { setModelPickerOpenRaw(false); }, [sessionId]);
  // The header names the past tab like any chat (its lists leave it out: SessionStrip, HeaderBar lights).
  const timedSessions = useMessageTimes(stripSessions, sessionSummaries);
  const headerSessions = useMemo(() => {
    const listed = moves.replaced ? timedSessions.filter((s) => s.id !== moves.replaced!.old) : timedSessions;
    return pastTab ? [...listed, { id: pastTab.tabId, name: pastTab.chat.name, cwd: pastTab.chat.projectPath, provider: pastTab.chat.provider }] : listed;
  }, [timedSessions, pastTab, moves.replaced]);
  // The rows of chats open in other windows show their idle time too.
  const timedDirectory = useDirectoryTimes(windowDirectory, sessionSummaries);
  // Native sessions: permission modes are a harness policy, not a PTY shift+tab cycle, so hide the badge and cycle.
  const isNativeSession = currentSession?.provider === 'native';
  // Which provider the model is billed to, and what the plan-limit card offers.
  const activeProviderType = useModelProviderType(
    isNativeSession ? currentSession?.model : null,
    isNativeSession ? currentSession?.providerType : null,
  );
  const onChatGptPlan = activeProviderType === 'chatgpt';
  // What the StatusBar model chip renders — see model-chip.ts for why native
  // sessions bypass the Claude Code alias matcher entirely.
  const isPendingTab = String(sessionId).startsWith('pending-handoff:');
  const modelChip = useMemo(() => modelChipFor(currentSession, currentModel), [currentSession, currentModel]);
  // Each reading of the chat is its own store selector, so a reply redraws App only when a chip's value moves.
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
  // Session-so-far totals for the bar's token, cost and code-change chips, on every runtime: the statusline's own figures
  // describe only the current request.
  const sessionTotals = useNativeSessionTotals(sessionId);
  // A session with no map entry at all (a gap in the seeding paths above) reads
  // as 'unknown', not 'normal' — 'normal' would claim a specific, possibly wrong
  // permission posture instead of admitting YouCoded hasn't determined it yet.
  // WHY a watched chat shows the RUNNING device's mode, not this window's own record (two-computer test: the watcher said AUTO MODE while the chat's device was in normal mode): the running device reports it with its status numbers.
  const watchedMode = sessionId ? getWatchState(sessionId)?.status?.permissionMode : undefined;
  const currentPermissionMode: PermissionMode | 'unknown' = sessionId ? modeToShow(watchedMode, permissionModes.get(sessionId) ?? 'unknown', PERMISSION_MODES) : 'normal';
  // The computer tells Claude Code which mode to start in (main/claude-start-mode.ts), so the seeded mode is a fact. A native
  // chat shows "ask", its real starting mode, only until the async read answers.
  const currentNativeMode: NativePermissionMode | 'unknown' = sessionId ? (nativePermissionModes.get(sessionId) ?? 'ask') : 'ask';

  const { gateSkip, skipWarning, gateFullAuto, fullAutoWarning, gateAgyAuto, agyAutoWarning, cycleNativePermission, cyclePermission, pageChatPermission } =
    usePermissionCycling({ sessionId, registry, showBlockedSend, cycleNativeNow, cycleClaudeNow, toast: setToast });

  // No "trust gate passed = started" shortcut: it would switch the startup safety net off for every later dialog. The first
  // real hook event marks the start.
  const pendingPromptActive = usePendingPromptActive(sessionId);

  // A past tab has nothing to start until its first Send (state/past-chat-reader.ts), so its box is ready.
  const sessionInitialized = sessionId ? (initializedSessions.has(sessionId) || isPastTabId(sessionId)) : true;
  // Open and usable, but its assistant is not up yet: the first Send waits (holdForStartingChat).
  const starting = !sessionInitialized;
  // A taken-over chat's details: <MovedGate> is drawn over its dead views.
  const movedGate = sessionId ? movedSessions.get(sessionId) : undefined;
  const endedGate = sessionId ? endedSessions.get(sessionId) : undefined;
  // Close and Resume (or Try again) for a chat that ended by itself: on its cover, or on its notice under the messages.
  const endedActions = (id: string) => {
    const info = endedSessions.get(id);
    if (!info) return undefined;
    const was = sessions.find((s) => s.id === id);
    return {
      talked: info.talked,
      provider: was?.provider,
      said: info.said,
      failed: info.failed,
      onClose: () => dismissEnded(id),
      onAgain: () => {
        // A watched chat is started again where it runs (the bar goes when it is filled again), never here.
        const elsewhere = getWatchState(id)?.chatId;
        if (elsewhere) { void window.claude.mesh?.openChat?.(elsewhere).catch(() => undefined /* benign: the strip above says why the other device cannot be reached */); return; }
        // A chat that never started keeps its tab until one does (use-unopened-chats).
        if (info.failed && info.resume) { void handleResumeSession(info.resume.claudeSessionId, info.resume.projectSlug, info.resume.projectPath, undefined, undefined, undefined, was?.provider); return; }
        // Only Claude Code resumes under a new id; the others reuse this one, so closing it would end the new chat.
        if (info.resume && (!was?.provider || was.provider === 'claude')) dismissEnded(id, false); else removeSessionLocally(id);
        const r = info.resume;
        if (!info.talked) { if (was) void createSession(was.cwd, was.skipPermissions, was.model, was.provider).then((next) => { if (typeof next === 'object') moveWords(id, next.opened); }); }
        else if (r) void handleResumeSession(r.claudeSessionId, r.projectSlug, r.projectPath, undefined, undefined, undefined, was?.provider);
        else setResumeRequested(true); // no ids here: the person picks it from the list
      },
    };
  };

  // The startup notice's button is a one-way door: terminal view has no such strip. This coach mark is the way back.
  const [backToChatHint, setBackToChatHint] = useState(false);
  useStartupNotice(starting && !movedGate && !endedGate && !pendingPromptActive ? sessionId : null, (id) => { setBackToChatHint(true); showTerminalView(id); });
  const holdWhileStarting = useCallback((m: HeldMessage): boolean => {
    const chat = sessionId ? registry.find(sessionId) : undefined;
    return !!chat && holdForStartingChat(chat.id, chat.resumeSessionId ?? chat.id, m);
  }, [sessionId, registry]);

  // `hasResumable` null = not asked yet, which keeps Resume visible: a synced device may hold chats this one has not pulled.
  useOnRemoteReconnect(() => setResumeProbe((n) => n + 1));
  const phoneLayout = usePhoneLayout();
  // Asks the past-conversations question again when the Mesh reports a change, while this device is empty (see the hook).
  useAskAgainOnMeshChange(sessions.length === 0 && hasResumable !== true, () => setResumeProbe((n) => n + 1));
  // What this screen has in front, for the computer's "has anyone read this reply?". Nothing while a full-screen place covers
  // the chat; the terminal counts.
  const phoneMenuOpen = usePhoneMenuOpen();
  usePresenceReport(chatCovered || (phoneLayout && (phoneMenuOpen || gameState.panelOpen)) ? null : sessionId);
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
    const go = () => {
      if (d !== 'sessions') closePhoneMenuNow();
      if (d !== 'settings') closeSettings();
      if (d !== 'games' && gamesOpenRef.current) gameDispatch({ type: 'TOGGLE_PANEL' });
      // WHY: opening the Marketplace from the tab bar must be undone by the other tabs, or it covers every screen.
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
    };
    // Every other tab closes Projects, and with it an editor holding typed text.
    if (d === 'projects') go(); else guardProjectEditor(go);
  }), [dispatchArtifact, gameDispatch]);
  phoneLayoutRef.current = phoneLayout;
  // Swipe a phone screen (Settings, Projects, Pages, a page, Games) away to the left, back to the chat.
  usePhonePlaceSwipe(phoneLayout);
  const { phoneOpeningLastChat, firstTimeWelcome, phoneFirstSession, phoneWaitSlow } = usePhoneFirstScreen({ isFirstRun, phoneLayout, sessions, pastTab,
    sessionListLoaded, remoteCatchingUp, resumeRequested, resumeProbe, hasResumable, setHasResumable, lastClosedRef, pastSkipRef });

  // One opener for the welcome form, shared by the New session button, the
  // first-time auto-open and the tour, so the defaults it loads cannot drift.
  const openWelcomeForm = useCallback(() => {
    // A new phone has no project yet, so its first chat is pre-filled with "No folder".
    loadWelcomeForm({ cwd: sessionDefaults.projectFolder || (phoneFirstSession ? NO_FOLDER_CWD : ''), skipPermissions: sessionDefaults.skipPermissions, model: sessionDefaults.model, startModel: sessionDefaults.startModel });
    // usePreset re-arms the heuristic itself on the welcomeFormOpen false→true
    // edge — no manual touched reset needed here.
    setWelcomeFormOpen(true);
  }, [sessionDefaults, phoneFirstSession]); // eslint-disable-line react-hooks/exhaustive-deps
  // Android's Share menu: the item waits for the list and the connection, then goes in the open chat's message box.
  // Whatever screen is up, leave it: the person has to see where the item went, or why it is waiting.
  const leaveForShare = () => { goPhone('chat'); setResumeRequested(false); dispatchArtifact({ type: 'PAGES_VIEW_CLOSED' }); };
  const sharedWaiting = useSharedIntoApp({
    ready: isFirstRun === false && sessionListLoaded && !remoteCatchingUp && !phoneOpeningLastChat,
    // WHY not a shell or taken-over chat: neither has a usable message box. currentSession: none is drawn before the chat is listed.
    target: sessionId && currentSession && !isShellSession && !movedGate ? sessionId : null,
    deliver: (sid, text, paths) => {
      leaveForShare();
      if (currentViewMode !== 'chat') handleToggleView('chat');
      // WHY the fallback: an upload to a computer takes a while, and the box may have left the screen meanwhile.
      if (inputBarRef.current) inputBarRef.current.addShared(sid, text, paths);
      else addToStoredDraft(sid, { text, attachments: paths });
    },
    onNoChat: (line) => {
      leaveForShare();
      // A command-line or taken-over chat stays on screen, so the new-chat screen and its line are not there to say it.
      if (sessionId && currentSession) announce(line, { durationMs: 6000 });
      else if (!welcomeFormOpen) openWelcomeForm();
    },
  });
  const sharedNote = sharedWaiting && <p className="welcome-hero text-sm text-fg-muted text-center select-none">{sharedWaiting}</p>;

  resumeScreenOpenRef.current = resumeRequested;
  useEffect(() => countTyping(() => resumeScreenOpenRef.current), []);
  // A past chat's waiting message, for a chat that opened without taking the screen. The one on screen sends its own (InputBar).
  const waitingTabs = useTabsWithWaitingMessage();
  useEffect(() => {
    for (const tabId of waitingTabs.split('\n')) {
      const s = sessions.find((x) => x.id === tabId);
      if (!s || tabId === sessionId || !initializedSessions.has(tabId)) continue;
      sendWaitingOffScreen({ tabId, provider: s.provider, session: chatStore.getState().get(tabId), dispatch, toast: (m) => setToast(m), giveBack: (m) => returnWords(tabId, m) });
    }
  }, [waitingTabs, sessions, sessionId, initializedSessions, dispatch, returnWords]);
  // A notice belongs to the screen it was raised on: closing the list takes it away (the next open starts clean).
  useEffect(() => { if (!resumeRequested) setResumeNotice(null); }, [resumeRequested]);

  const { quitPrompt, setQuitPrompt, answerClose } = useQuitPrompt();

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

  const { openGuideScreen, guideBusy, exitTour } = useGuideTour({ sessionId, sessionCount: sessions.length, hasResumable, isFirstRun, tourOpen, setTourOpen,
    welcomeFormOpen, openWelcomeForm, places, dispatchArtifact });

  // Terminal mode on touch/remote platforms — show minimal input with special keys
  const isTerminalTouch = barView === 'terminal' && phoneTerminalLayout();   // device.ts: the one rule

  // Chrome geometry observers (--bottom/top-chrome-* CSS vars + Android layout
  // report). Extracted to useChromeMeasurements in tranche 1 — logic unchanged.
  // Called here (before the early returns below) so hook order stays stable.
  useChromeMeasurements(headerRef, bottomBarRef, sessionId, barView);

  // HeaderBar and StatusBar are memo'd, so their handlers and data must be stable; handlers read the chat store when called and
  // never depend on chat state.
  // Destin, mesh parity audit row 24: a chat another device runs shows none of this device's numbers (see useStatusBarData).
  const watchState = useWatchState(sessionId);
  const watchedHere = watchState !== undefined;
  const statusBarData = useStatusBarData(statusData, sessionId, onChatGptPlan, currentSession?.provider === 'antigravity', watchedHere, watchState?.status ?? null);
  const handleStatusDispatch = useStatusBarDispatch({ sessionId, view: currentViewMode, provider: currentSession?.provider, dispatch, runSlashResult, callbacks: slashCallbacks });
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
  const chatViewProps = useChatViewHandlers({ setProvidersAutoOpen, setAssistantPageAutoOpen, setSettingsOpen, setModelPickerOpen, queueActions, firstPages });
  // Chat view only: after the user's own switch the message box takes focus (hook explains).
  const noteUserSwitch = useFocusComposerAfterSwitch(sessionId, currentViewMode, () => inputBarRef.current?.focusAfterSwitch(), sessionInitialized, sessions.length);
  const handleSelectSession = useCallback((id: string) => {
    noteUserSwitch(id);
    // Switching sessions REMOUNTS the artifact drawer, which would silently
    // discard a dirty editor draft — route the user-initiated switch through
    // the D3 guard. Programmatic switches (session died/closed) stay unguarded.
    guardDirtyEditor(() => {
      // A phone starts watching before the chat is drawn, so one never opened shows loading rather than empty.
      void remoteWatchRef.current.watch(id);
      setSessionId(id);
      // Notify Android/remote bridge so the native terminal view switches too
      window.claude?.session?.switch?.(id);
    });
  }, [noteUserSwitch]);
  // A Resume search's "Already open" row, and a file tapped in a page's chat.
  const showOpenChat = useShowOpenChat(registry, windowDirectory, handleSelectSession);
  // A press on a chat another computer runs, when a tab here already shows it (resume-elsewhere.ts).
  useEffect(() => {
    const on = (e: Event): void => { const id = (e as CustomEvent<string>).detail; if (!registry.has(id)) return; uncoverChatRef.current(); showOpenChat(id); };
    window.addEventListener(FRONT_TAB_EVENT, on);
    return () => window.removeEventListener(FRONT_TAB_EVENT, on);
  }, [registry, showOpenChat]);
  const handleCloseSession = useCallback((id: string, name?: string) => {
    // WHY: a pending tab is not a writer. Closing it invalidates admission
    // synchronously; session:destroy and the ordinary close prompt are wrong here.
    if (pendingRef.current?.close(id)) { removeSessionLocally(id); return; }
    // The install tab: closing it drops the wait; no session starts.
    if (installOnStart.close(id)) return;
    // Already gone on the computer: nothing to ask about, and destroy() would answer nothing.
    if (registry.get().ended.has(id)) { dismissEnded(id); return; }
    // A tab whose chat moved away and was never replaced is only a leftover view.
    if (tabs.closeLeftover(id, removeSessionLocally)) return;
    // "Don't show again" closes without flags. session:destroy is keyed by id, so it also works for another window's chat.
    // Work in progress and messages still waiting are lost by closing, so then the prompt shows anyway.
    const chat = chatStore.getState().get(id);
    if (localStorage.getItem(CLOSE_PROMPT_SUPPRESS_KEY) === '1' && !chat?.queuedMessages.length && !closeStops(sessionStatuses.get(id), chat?.isThinking)) {
      lastClosedRef.current = { id, name };
      markKeyboardStartOrClose(id === openSessionIdRef.current ? id : null);
      closeNow(id, name);
    } else {
      setClosePromptName(name);
      setClosePromptFor(id);
    }
  }, [removeSessionLocally, closeNow, chatStore, dismissEnded, sessionStatuses]);
  const handleReorderSessions = useCallback((fromIndex: number, toIndex: number) => {
    registry.dispatch({ type: 'reorder', from: fromIndex, to: toIndex });
  }, [registry]);
  const toggleGamePanel = useCallback(() => gameDispatch({ type: 'TOGGLE_PANEL' }), [gameDispatch]);
  const toggleSettings = useCallback(() => setSettingsOpen(prev => !prev), []);
  // Photo-only build: `shoot` opens these screens by name (shoot-app-screens.ts).
  useAppScreens({ sessionId, setSettingsOpen, setActiveView, setClosePromptFor, openDrawer: handleOpenDrawer, setModelPickerOpen, setPreferencesOpen, setResumeRequested, setOpenTasksPopupOpen, toggleView: handleToggleView, openSessionFiles: (id) => dispatchArtifact({ type: 'DRAWER_OPENED', sessionId: id }), selectSession: handleSelectSession, gamePanelOpen: gameState.panelOpen, toggleGamePanel, openProjects: () => dispatchArtifact({ type: 'PROJECT_VIEW_OPENED' }), openPagesView: () => dispatchArtifact({ type: 'PAGE_VIEW_OPENED' }), openPagesLibrary: () => dispatchArtifact({ type: 'PAGES_VIEW_OPENED' }), createPage: () => setPageCreate({ title: 'Create a page', initialInput: '/page-builder ' }), themeNewChat: () => setPageCreate(THEME_NEW_CHAT), showTakeover: (phase) => { void askTakeover('Devins laptop', phase); }, openWelcomeForm, showNativeResumeModel: () => { setPendingNativeBinding(null); setPendingNativeResume({ claudeSessionId: 'shoot-native-resume', projectSlug: 'youcoded', projectPath: '/home/destin/youcoded-dev/youcoded' }); }, setQuitPrompt, gateSkip, gateSmallModel: welcomeForm.gateSmallModel, gateFullAuto, gateAgyAuto, setPublishThemeSlug, setShareSkillId, setTourOpen, setResumeNotice, setPendingTab, setHandoffNote, startInstallTab: () => { void (createSession as any)(welcomeForm.cwd || '/home/destin/youcoded-dev/youcoded', false, 'sonnet', 'claude'); } });
  const openResumeBrowser = useCallback(() => setResumeRequested(true), []);
  // A buddy button whose screen is here (hooks/useBuddyShow.ts; its effect must follow the picker's reset on a chat switch).
  const showForBuddy = useBuddyShow({ sessionId, has: (id) => registry.has(id), openResume: openResumeBrowser, openModelPicker, openTerminal: showTerminalView });

  // Any chat opening (resumed, another window's, a phone's) is the person moving on: the old error must not return when it closes.
  const hasSessions = sessions.length > 0;
  useEffect(() => { if (hasSessions) { setStartFailed(null); startArgsRef.current = null; } }, [hasSessions]);
  // "Try again" runs the start that failed once more.
  const retryStart = () => {
    const args = startArgsRef.current;
    setStartFailed(null);
    if (args) void (createSession as any)(...args);
  };
  const startFailedNotice = (
    <ErrorState
      variant="inline"
      message={startFailedText(startFailed ?? '')}
      onRetry={retryStart}
    />
  );

  // The game pane, placed by ChatView or (terminal view) TerminalRightSlot, never both, and moved between them without a
  // remount, so a game survives a chat or view switch. On a phone it is its own full screen.
  const gamesFull = phoneLayout;
  const gameElement = gameState.panelOpen ? (
    <ErrorBoundary name="Game">
      <GamePanel load connection={gameConnection} chessConnection={chessConnection} incognito={lobby.incognito} onToggleIncognito={lobby.toggleIncognito} />
    </ErrorBoundary>
  ) : null;
  const gamePaneKept = useKeptPane(gamesFull ? null : gameElement);
  const activeGamePane = gamePaneKept.slot;
  // welcome-resume keeps the label readable on wallpaper themes (globals.css).
  const resumeButton = (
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
  );
  // Still loading first-run check
  if (isFirstRun === null && !startsOnSetup()) {
    // Change 24: bg-canvas, not a stock near-black. This paints before the app
    // chrome mounts, so on Light/Crème the old bg-gray-950 was a black flash.
    // WHY a loading line (webkit-code W2): this was an empty box, so a slow phone showed a blank screen for several seconds.
    return <div className="relative flex-1 flex items-center justify-center bg-canvas"><WindowStrip /><LoadingState what="YouCoded" /></div>;
  }

  // First-run mode — show setup UI instead of normal app
  if (isFirstRun !== false) {
    return (
      <div className="h-screen flex flex-col bg-canvas">
        <FirstRunView onComplete={handleFirstRunComplete} />
      </div>
    );
  }

  // Browser panel when open, else the games pane — one element, placed by ChatView or TerminalRightSlot.
  const sidePaneOpen = browserPaneOpen || gameState.panelOpen;
  const activeSidePane = browserPaneOpen && sessionId ? (
    <ErrorBoundary name="Browser">
      {watchedNotice !== null ? <div className="h-full flex items-center justify-center p-4" data-watched-browser><EmptyState message={limitSentence('assistantBrowser')} /></div> : <BrowserPanel sessionId={sessionId} canAsk={!isShellSession} chatHidden={currentViewMode === 'terminal'} />}
    </ErrorBoundary>
  ) : activeGamePane;

  return (
    // ArtifactProvider: exposes artifact state + dispatch to the entire AppInner
    // subtree. Sits inside all top-level providers (ChatProvider, ThemeProvider,
    // etc.) because artifact operations may eventually consume chat/theme context.
    <ArtifactProvider store={artifactStore}>
    <div className={`app-shell flex w-screen h-full text-fg ${getPlatform() === 'android' && currentViewMode === 'terminal' ? '' : 'bg-canvas'}`}>
      <SavedChatHandOver sessionId={sessionId} sessions={sessions} chatView={currentViewMode === 'chat'} listed={sessionListLoaded && !remoteCatchingUp} noChat={sessionListLoaded && !remoteCatchingUp && !pastTab && sessions.length === 0 && !phoneOpeningLastChat} select={handleSelectSession} box={inputBarRef} />
          {/* Mount-only: listens for chat:export-snapshot from main, serializes
              ChatState, and sends the snapshot back for remote-browser hydration. */}
      {/* Mount-only: announces channels the remote WS server doesn't bridge
          yet, so a remote browser gets "X isn't available via remote access
          yet" instead of a silently empty panel. No-op on desktop. */}
      <RemoteUnsupportedNotice />
      {gamePaneKept.portal}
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
      {/* Main area. A full-screen destination unmounts the chrome (`hidden`) rather than covering it: the chrome's backdrop-filter
          stacking contexts trap z-index. */}
      <div
        // WHY clip, not hidden: a hidden box still scrolls when something inside is scrolled into view, and its snap back
        // closed the comment menu.
        className="flex-1 min-h-0 flex flex-col overflow-clip relative"
        data-chat-drop // a file dropped anywhere here goes to the message box (InputBar)
        // WHY not on a phone: each phone page has a solid base, so the chat stays drawn behind and a swipe-away reveals it.
        hidden={!phoneLayout && (activeView === 'marketplace' || activeView === 'library')}
        // Under a screen with a transparent floating-chrome sheet, this column would show through, so globals.css hides it
        // (visibility, so terminal and layout keep their state). The phone's full-screen Games is such a screen too.
        data-screen-open={!phoneLayout && (artifactState.projectViewOpen || artifactState.pageViewOpen || (gamesFull && gameElement)) ? 'true' : undefined}
        // One width for the drawer pane and the glass cutout. Each pane remembers its own (--game-pane-width, --drawer-width). WHY
        // var() and not pixels: a re-render during a drag cannot snap the width back.
        style={{ ['--right-pane-width' as any]: gameState.panelOpen && !browserPaneOpen ? 'var(--game-pane-width, 420px)' : 'var(--drawer-width, 480px)' }}
      >
        {(sessions.length > 0 || pastTab) && sessionId && currentSession ? (
          <>
            {/* Linux/Wayland: a chat tab can be dropped on the chat area (SessionDropZone says why the empty desktop is not a target). */}
            <SessionDropZone sessions={sessions} />
            {/* One backdrop-filter for the whole frame, clipped to its shape: separate layers showed seams at non-100% zoom. */}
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
                windowDirectory={timedDirectory}
                myWindowId={myWindowId}
              />
            </div>
            <div
              // The terminal-view bottom strip comes from the glass cutout and the grid's lift, not a margin here: absolute children ignore
              // it (globals.css).
              className="app-content flex-1 overflow-hidden relative"
            >
              {/* xterm is the only terminal renderer on every platform; the WebView itself is the terminal surface. */}
              {sessions.map((s) => (
                <React.Fragment key={s.id}>
                  {installTab && installTab.tabId === s.id && installTab.phase === 'failed' ? (
                    <InstallFailedPane tab={installTab} visible={s.id === sessionId}
                      onRetry={() => installOnStart.retry(s.id)} onClose={() => installOnStart.close(s.id)} />
                  ) : pendingTab && pendingTab.tabId === s.id ? (
                    <ErrorBoundary name="Chat"><PendingHandoffView tab={pendingTab} visible={s.id === sessionId}
                      drawerOpen={s.id === sessionId && activeDrawerOpen} expanded={artifactState.drawerExpanded}
                      gamePane={s.id === sessionId ? activeSidePane : null}
                      note={handoffNote && handoffNote.tabId === s.id ? handoffNote.text : null}
                      onRetry={() => { setHandoffNote(null); void pendingRef.current?.retry(s.id); }}
                      onContinue={() => { void pendingRef.current?.continueWithSavedCopy(s.id,
                        (device) => askTakeover(device, 'force'),
                        // No button: this screen already has Try again and Continue.
                        () => setHandoffNote({ tabId: s.id, text: HANDOFF_TAKEOVER_FAILED })); }} /></ErrorBoundary>
                  ) : <ErrorBoundary name="Chat">
                    <ChatView
                      sessionId={s.id}
                      // currentViewMode, not the raw map: a shell session FORCES
                      // the terminal, and reading the map here would show the
                      // chat pane for a session whose map entry was never seeded.
                      visible={s.id === sessionId && currentViewMode === 'chat'}
                      // Inactive chats leave the layout tree (content-visibility). Separate from `visible`, which hides for another reason.
                      sessionActive={s.id === sessionId}
                      provider={s.provider} model={s.model} providerType={s.providerType} cwd={s.cwd}
                      // Only the shown chat gets the game pane, so there is one GamePanel; in terminal view TerminalRightSlot places it.
                      gamePane={s.id === sessionId ? activeSidePane : null}
                      {...chatViewProps}
                      // A resumed chat's messages land a moment after it opens; until then it must not look empty.
                      filling={remoteWatch.isFilling(s.id) || (!!s.resumeSessionId && !initializedSessions.has(s.id))}
                      ended={endedActions(s.id)}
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
                  {...chatViewProps}
                  filling={pastTab.filling}
                />
              </ErrorBoundary>}
              {/* Terminal view hides ChatView's frame, so the right-hand panel is drawn here instead, on every platform. ChatView gates its
                  copy on `visible`, so only one mounts. */}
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
              {backToChatHint && currentViewMode === 'terminal' && (
                <ViewToggleHint onDismiss={() => setBackToChatHint(false)} />
              )}
              {/* Covers a taken-over chat's dead views; the header stays reachable. */}
              {movedGate && sessionId && (
                <MovedGate
                  device={movedGate.device}
                  // Resume from a remote browser would run on the HOST, not here —
                  // hide it there to avoid the semantic oddity; local desktop always shows it.
                  canResume={!isRemoteMode()}
                  onExit={() => removeSessionLocally(sessionId)}
                  onResume={() => {
                    // Capture resume params BEFORE removeSessionLocally clears the entry.
                    const info = registry.get().moved.get(sessionId);
                    // Drop the dead pill first so resume creates a fresh one (no duplicate).
                    removeSessionLocally(sessionId);
                    if (info?.claudeSessionId && info.projectSlug && info.projectPath) {
                      // The provider goes along so a native chat asks for its model first.
                      void handleResumeSession(info.claudeSessionId, info.projectSlug, info.projectPath, undefined, undefined, undefined, info.provider);
                    } else {
                      // Main couldn't resolve the resume params (no cwd) — fall back
                      // to the Resume Browser so the user isn't stranded.
                      setResumeRequested(true);
                    }
                  }}
                />
              )}
              {endedGate && !endedGate.readable && sessionId && (
                <EndedGate {...endedActions(sessionId)!} />
              )}
              {barView === 'chat' && (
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
              <div ref={bottomBarRef} data-chat-starting={starting || undefined /* read by perf-lab and tests */} className={`chrome-wrapper chrome-wrapper--bottom bg-canvas${barView === 'chat' ? ' bottom-float' : isTerminalTouch ? ' bottom-float bottom-docked' : ''}`} {...(barView !== 'chat' && !phoneTerminalLayout() ? { inert: true, style: { position: 'absolute', width: 0, height: 0, overflow: 'hidden' } as React.CSSProperties } : {})}>
                {/* A shell chat draws none of the bottom chrome (message box, Stop, model chip and picker), except on a phone: the terminal
                    there is look-only, so the box and its keys are the only way to type. The wrapper stays mounted because
                    useChromeMeasurements measures it. */}
                {(!isShellSession || isTerminalTouch) && (
                <InputBar ref={inputBarRef} sendBlocked={isPendingTab} sessionId={sessionId} view={barView} covered={activeView === 'marketplace' || activeView === 'library' || artifactState.projectViewOpen || artifactState.pageViewOpen} onOpenDrawer={isShellSession ? undefined : handleOpenDrawer /* "/usr/bin" is a path there, not a command */} onCloseDrawer={handleCloseDrawer} onDrawerSearch={setDrawerFilter} onDrawerKey={drawerFilterStore.key} disabled={!!movedGate || !!endedGate} disabledReason={composerDisabledReason({ ended: !!endedGate })} minimal={isTerminalTouch} {...slashCallbacks} onSendBlocked={(retry, block) => {
                  // Name the blocker so "Send anyway" is an informed choice: it presses Esc into Claude Code first,
                  // which on a live permission or plan menu DECLINES it.
                  if (sessionId) showBlockedSend(sessionId, block, retry);
                }} connection={phoneConnection} initialInput={currentSession?.initialInput} initialAttachments={currentSession?.initialAttachments} folder={pastTab && sessionId === pastTab.tabId ? pastTab.chat.projectPath : currentSession?.cwd} provider={pastTab && sessionId === pastTab.tabId ? pastTab.chat.provider as SessionProvider | undefined : currentSession?.provider} starting={starting}
                // Not in a phone's terminal view: there the box is the terminal's keyboard, which answers the startup question itself.
                onSendInstead={pastTab && sessionId === pastTab.tabId ? sendFromPastTab : starting && !isTerminalTouch ? holdWhileStarting : undefined} />
                )}
                {!isShellSession && (
                <StatusBar
                  statusData={statusBarData}
                  onOpenSync={handleOpenSync}
                  onRunSync={handleRunSync}
                  // WHY: a pending handoff tab has no chat yet, so its chips would read "Unknown" in red. A past chat shows its last model or
                  // nothing, and tapping it does nothing until it is continued.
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
                  modesReloadKey={modelPickerOpen}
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
                )}
              </div>
          </>
        ) : (
          <>
            {/* The welcome screen has the bare frame: the same glass, wrapper and headerRef as a chat, so themes paint the header the same
                and --top-chrome-height is published. */}
            <div className="chrome-glass chrome-glass--bare" />
            <div aria-hidden className="chrome-outline chrome-outline--bare" />
            {/* A page's chat never takes the screen, so it can be the only chat open. Its cards (folder trust) are
                answered against its terminal, so those are mounted here too, unseen. */}
            <div aria-hidden className="absolute inset-0 invisible pointer-events-none">
              {sessions.map((s) => (
                <ErrorBoundary key={s.id} name="Terminal">
                  <SessionTerminal sessionId={s.id} provider={s.provider} visible={false} />
                </ErrorBoundary>
              ))}
            </div>
            <div ref={headerRef} className="chrome-wrapper bg-canvas">
              <BareHeaderBar
                settingsOpen={settingsOpen}
                onToggleSettings={() => setSettingsOpen(prev => !prev)}
                settingsBadge={settingsBadge}
                settingsDangerBadge={settingsDangerBadge}
              />
            </div>
          <div
            data-empty-screen=""
            // WHY scrolls, centred only while it fits: the new-chat form must stay reachable on a sideways phone. Invisible under Welcome
            // back, which takes this screen's place.
            className={`scroll-mask flex-1 min-h-0 overflow-y-auto flex flex-col items-center justify-center-safe gap-3${firstTimeWelcome ? ' max-sm:justify-start max-sm:pt-2' : ''}`}
            // Content is centred below the floating header (--top-chrome-bottom, not -height) and above the frame's bottom strip.
            style={{ paddingTop: 'var(--top-chrome-bottom, 2.5rem)', paddingBottom: 'var(--top-chrome-height, 2.5rem)' }}
          >
            <ScreenMark name="welcome" />
            {/* "No active session" reads as an error to a first-timer. A phone still catching up must not invite a new chat. The title is
                select-none: not content. */}
            {remoteCatchingUp ? (
              /* The same band a chat shows: a computer that stays away is named as unreachable, with the way out. */
              <ConnectionStrip sessionId="" noDraft {...phoneConnection} />
            ) : phoneFirstSession ? null /* the phone draws its own screen (PhoneFirstSessionFrame), including the starting and failed states */ : phoneWaitSlow ? (
              <StatusStrip tone="busy" detail="This can take a moment on a slow connection.">Looking for your chats…</StatusStrip>
            ) : startingSlow && !installingClaude ? (
              /* A slow wait between the tap and the session existing. */
              <StatusStrip tone="busy" detail="Opening the folder and starting the assistant.">Starting your session…</StatusStrip>
            ) : startFailed !== null && agyErrorCopy(startFailed) ? (
              // WHY a branch of its own: an Antigravity start failure carries a stable code (shared/agy-errors.ts); its copy says only what the code proves.
              <AgyStartError
                copy={agyErrorCopy(startFailed)!}
                onRetry={retryStart}
              />
            ) : startFailed !== null && !installFailed ? (
              startFailedNotice
            ) : firstTimeWelcome ? (
              <div className="welcome-head flex items-center gap-2 mb-5 select-none max-sm:flex-col max-sm:text-center max-sm:px-4 max-sm:mb-2 max-sm:gap-0">
                <div className="flex flex-col gap-1.5 min-w-0 max-w-xs translate-y-1 max-sm:translate-y-0">
                  <p className="brand-heading text-2xl text-fg leading-tight sm:whitespace-nowrap max-sm:text-xl">Start your first session</p>
                  <p className="welcome-hero text-sm text-fg-muted">A session is one conversation with the assistant, working in one folder.</p>
                </div>
              </div>
            ) : phoneOpeningLastChat ? null /* the phone is opening your last chat (phoneLayout above) */ : (
              <p className="text-xl text-fg-muted select-none">No active session</p>
            )}
            <DevWindowLabel />
            {/* Welcome screen: New session (expandable) + Resume session */}
            <div className={`flex flex-col items-center gap-2 mt-1 ${firstTimeWelcome ? 'w-96 max-w-full max-sm:px-4' : 'w-64'}${remoteCatchingUp || (startingSlow && !installingClaude && !phoneFirstSession) || (phoneOpeningLastChat && !firstTimeWelcome) ? ' hidden' : ''}`}>
              {startingSession && installingClaude ? (
                /* Install on Start, owner-approved "Card" (2026-12-09): stands exactly where the form was, same width and place, so nothing jumps.
                   The form is not rendered at all while installing. */
                <InstallingCard active />
              ) : welcomeFormOpen || phoneFirstSession ? (
                /* Expanded new-session form with toggles.
                   data-guide-anchor: the tour's "sessions" stop rings the form.
                   phoneFirstSession: the same fields inside the Sessions tab's look (PhoneFirstSession). */
                <PhoneFirstSessionFrame on={phoneFirstSession} firstEver={hasResumable === false} settingsBadge={settingsBadge} settingsDangerBadge={settingsDangerBadge}>
                {/* The phone's own starting / failed states, inside its card (the desktop strips above are skipped on a phone). */}
                {phoneFirstSession && startingSlow && !installingClaude && (
                  <StatusStrip tone="busy" detail="Opening the folder and starting the assistant.">Starting your session…</StatusStrip>
                )}
                {phoneFirstSession && !startingSession && startFailed !== null && !installFailed && startFailedNotice}
                <div className={phoneFirstSession ? (startingSlow && !installingClaude ? 'hidden' : 'contents') : 'layer-surface w-full p-3 flex flex-col gap-2'} data-guide-anchor={phoneFirstSession ? undefined : 'new-session-form'}>
                  <ScreenMark name="welcome/new-session" />
                  {sharedNote}
                  <NewSessionFields
                    // WHY wrapped: the "Couldn't install Claude Code" notice belongs to the model that was tried.
                    form={installFailed ? { ...welcomeForm, applyModelChoice: (c) => { setInstallFailed(false); setStartFailed(null); welcomeForm.applyModelChoice(c); } } : welcomeForm}
                    notice={installFailed && startFailed !== null && (
                      <ErrorState
                        variant="inline"
                        message={startFailed ? `Couldn't install Claude Code. ${startFailed}` : "Couldn't install Claude Code."}
                        onRetry={() => {
                          setInstallFailed(false);
                          setWelcomeFormOpen(false); // as the Create button does
                          retryStart();
                        }}
                      />
                    )}
                    // A newcomer with no assistant yet must not be able to start a blank command window instead.
                    includeTerminal={!firstTimeWelcome}
                    onManageProjects={() => dispatchArtifact({ type: 'PROJECT_VIEW_OPENED' })}
                    onManageModels={openModelSettings}
                  />
                  <div className="flex gap-2">
                    {/* No Cancel on the first-time screen, nor on the phone's new-chat screen, where the form is the page and reopens at once. */}
                    {!firstTimeWelcome && !phoneFirstSession && <Button
                      variant="secondary"
                      size="lg"
                      onClick={() => setWelcomeFormOpen(false)}
                    >
                      Cancel
                    </Button>}
                    {/* Filled danger on purpose, identical to "Remove project". */}
                    <Button
                      onClick={() => welcomeForm.create((pick) => {
                        const { cwd, runtime } = welcomeForm;
                        const started = createSession(
                          cwd,
                          pick.skipPermissions,
                          pick.model,
                          runtime,
                          undefined, // welcome form has no launch-in-new-window toggle
                          pick.binding,
                          pick.preset,
                        );
                        // The form stands as filled in until the chat takes its place, so nothing flashes between them. Cancel on the
                        // Antigravity notice leaves it standing.
                        void started.then((answer) => {
                          if (answer === 'declined' && registry.get().sessions.length === 0) return;
                          setWelcomeFormOpen(false);
                          // The remembered default, not the literal 'claude': a ChatGPT-only install's default would otherwise
                          // last one chat. The saved default goes back on top for the same reason.
                          setWelcomeRuntime(defaultRuntime());
                          if (sessionDefaults.startModel) welcomeForm.applyModelChoice(sessionDefaults.startModel);
                        });
                      }, gateAgyNotice, () => setWelcomeFormOpen(false))}
                      disabled={welcomeForm.createBlocked || startingSession}
                      variant={welcomeForm.willSkip ? 'danger' : 'primary'}
                      size="lg"
                      className="flex-1 py-1.5"
                    >
                      {welcomeForm.away?.busy ? 'Creating…' : welcomeForm.willSkip ? 'Create (dangerous)' : (
                        // One line: beside Cancel in this narrow card the label broke in two. It borrows from the
                        // button's padding; the longer red label cannot fit, so it may still wrap.
                        <span className="-mx-2 whitespace-nowrap">{firstTimeWelcome ? (phoneFirstSession ? 'Create session' : 'Start session') : 'Create session'}</span>
                      )}
                    </Button>
                  </div>
                </div>
                {/* The phone's screen replaces the two buttons below, so the way to past chats (another computer's too) is here. */}
                {phoneFirstSession && !firstTimeWelcome && !startingSession && resumeButton}
                </PhoneFirstSessionFrame>
              ) : (
                /* Collapsed state: two side-by-side buttons */
                <>
                  {sharedNote}
                  {/* `panel-glass` and `text-base` are deliberate overrides: wallpaper themes re-tier the glass, and the text is larger than any
                      Button size. */}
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
                  {/* Hidden on the first-time screen: it would list nothing. */}
                  {!firstTimeWelcome && resumeButton}
                </>
              )}
            </div>
            {/* WHY here too: setup finishes on "Use a local model" before there is any chat, so without this nothing says why Start is grey. */}
            {!remoteCatchingUp && !phoneFirstSession && <div className="w-full max-w-md empty:hidden"><LocalModelDownloadStrip sessionId={null} /></div>}
          </div>
          </>
        )}
      </div>

          {/* The screens come BEFORE SettingsPanel: they share z-40 with the drawer's scrim and the later element wins, so a click beside
              the drawer would land on the page. */}
          {/* Projects, the full-screen file browser: the screen layer, below every dialog and popup. Draws nothing while closed. */}
      {/* crashName/wanted/crashClose on each screen below: a crash or failed load inside it shows a contained notice with Try again and Close
          (components/deferred-screen.tsx) instead of taking the whole app down. */}
      <ProjectView
        crashName="Projects" wanted={artifactState.projectViewOpen} crashClose={() => dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' })}
        load={screensReady || artifactState.projectViewOpen}
        // Project view homes to the focused conversation's folder on every open.
        activeSessionCwd={currentSession?.cwd}
        // The same form as every other new chat, on this project: never a model nobody chose.
        onNewConversation={(cwd) => setPageCreate({ title: 'Start a conversation', subtitle: 'Pick which model to talk to.', initialInput: '', cwd })}
        // Project View closes first, as it always has, so whatever the resume
        // shows (the chat, a take-over prompt) is not under it.
        onResumeConversation={(...args) => { dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' }); return handleResumeSession(...args); }}
        onResumeElsewhere={(chat, watch, closePreview) => { void openWhereItRuns(chat, watch ? (c) => window.claude.mesh?.openChat?.(c) ?? Promise.resolve(undefined) : undefined, () => setResumeRequested(true), () => { closePreview(); dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' }); }); }}
        defaultModel={sessionDefaults.model}
        defaultSkipPermissions={sessionDefaults.skipPermissions}
        settingsOpen={settingsOpen}
        onToggleSettings={() => setSettingsOpen((v) => !v)}
        settingsBadge={settingsBadge}
        settingsDangerBadge={settingsDangerBadge}
      />
      {/* Pages: the library and, above it, an open page. Both draw nothing while closed. */}
      {/* Automations (pages-finish step 4, design stage): the check a chat-made automation shows before it turns on. */}
      <AutomationCheckDialog crashName="Automations" load={screensReady} onOpenBuilder={editProposedAutomation} onOpenJob={openAutomation} />
      <PagesView
        crashName="Pages" wanted={artifactState.pagesViewOpen} crashClose={() => dispatchArtifact({ type: 'PAGES_VIEW_CLOSED' })}
        load={screensReady || artifactState.pagesViewOpen}
        // Make a page / Edit open the new-chat dialog with the request waiting, unsent.
        onMakePage={() => setPageCreate({ title: 'Create a page', initialInput: '/page-builder ' })}
        onEditPage={editPage}
      />
      <PageHost
        crashName="This page" wanted={artifactState.pageViewOpen} crashClose={() => dispatchArtifact({ type: 'PAGE_VIEW_CLOSED' })}
        load={screensReady || artifactState.pageViewOpen}
        settingsOpen={settingsOpen}
        onToggleSettings={() => setSettingsOpen(prev => !prev)}
        settingsBadge={settingsBadge}
        settingsDangerBadge={settingsDangerBadge} projectRoot={currentSession?.cwd ?? null}
        canAskAboutFiles={!!currentSession && !isShellSession}
        connection={phoneConnection}
        // The page stays when the chat is another window's: that window comes forward instead.
        onShowChat={(id) => { if (!showOpenChat(id)) dispatchArtifact({ type: 'PAGE_VIEW_CLOSED' }); }}
        onCreatePage={() => setPageCreate({ title: 'Create a page', initialInput: '/page-builder ' })}
        // A page's button opens the same dialog with its message waiting; nothing is sent until Start. Refused while it is open.
        onStartSession={offerPageSession}
        // Page settings' Edit in chat, opened from an open page's top bar.
        onEditPage={editPage}
        // The page's assistant (pages-finish step 3) names its chat from this list and notices when its tab closes.
        sessions={sessions}
        chatPermission={pageChatPermission}
      />
      <PageCreateDialog
        request={pageCreate}
        onCancel={() => setPageCreate(null)}
        // Adopts the new chat and leaves Pages and Projects, so it is what shows.
        onCreated={(info) => { if (pageCreate?.closeSettingsOnCreate) setSettingsOpen(false); if (pageCreate?.leaveScreen) setActiveView('chat'); setPageCreate(null); adoptCreatedSession(info); dispatchArtifact({ type: 'PAGE_VIEW_CLOSED' }); guardProjectEditor(() => dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' })); }}
        onManageProjects={() => { setPageCreate(null); dispatchArtifact({ type: 'PROJECT_VIEW_OPENED' }); }}
      />
      {/* Mesh: the one-time "not on for 30 days" offer, shown only while Settings is open. Loads nothing unless the Mesh switch is on. */}
      <MeshStaleGate active={settingsOpen} />
      {/* The game panel now renders inside the active session's framed-shell
          right slot (passed as ChatView's gamePane prop above), so it shares the
          artifact drawer's framed chrome instead of being a separate slide-out. */}
      <SettingsPanel
        crashName="Settings" wanted={settingsOpen} crashClose={closeSettings}
        load={screensReady || settingsOpen}
        open={settingsOpen}
        onClose={closeSettings}
        onSendInput={(text) => {
          // Guarded: with a permission/question pending, the text would land on
          // CC's live Ink menu and the trailing \r would answer it.
          if (sessionId) guardedPtySend(sessionId, text + '\r');
        }}
        // Settings' slash commands go through the dispatcher: raw terminal text does nothing in a native chat. They run in the
        // current chat.
        onRunCommand={(command) => {
          // The command runs in the chat, which Settings would cover.
          closeSettings();
          // WHY a module: an Antigravity chat runs it as if typed in its message box; the others as before (run-settings-command.ts).
          // The three chat callbacks run only when a chat here takes commands, so sessionId is set in them.
          runSettingsCommand(command, {
            sessionId,
            provider: sessionId ? registry.find(sessionId)?.provider : undefined,
            noChatHere: (cmd) => {
              // The theme builder opens the new-chat dialog with the command waiting.
              if (cmd.startsWith('/theme-builder')) { setPageCreate(THEME_NEW_CHAT); return; }
              setToast('Open a conversation first, then try again.');
            },
            runThroughDispatcher: (raw) => runSlash(sessionId!, raw),
            sendToTerminal: (text) => guardedPtySend(sessionId!, text),
            notHere: (cmd) => commandNotHere(sessionId!, cmd),
            // WHY: in an Antigravity chat the command goes through its message box; when that is not on screen nothing was sent, so say so.
            notSent: (cmd) => setToast(`${cmd} wasn't sent: this chat's message box isn't on screen. Open the chat and try again.`),
          });
        }}
        // Settings → Specialists needs the chat's folder to list that project's own specialists.
        activeSessionCwd={sessionId ? artifactState.sessionCwd[sessionId] : undefined}
        onOpenThemeMarketplace={() => { setSettingsOpen(false); openMarketplace('themes'); }}
        // Opens on top: closing the publish window returns to Appearance.
        onPublishTheme={(slug) => setPublishThemeSlug(slug)}
        // Assistant settings → Claude Code → opens the /config prefs popup.
        onOpenClaudePreferences={() => { setSettingsOpen(false); setPreferencesOpen(true); }}
        syncAutoOpen={syncAutoOpen}
        onSyncAutoOpenHandled={() => setSyncAutoOpen(false)}
        remoteAutoOpen={remoteAutoOpen}
        onRemoteAutoOpenHandled={() => setRemoteAutoOpen(false)}
        providersAutoOpen={providersAutoOpen}
        onProvidersAutoOpenHandled={() => setProvidersAutoOpen(false)}
        assistantPageAutoOpen={assistantPageAutoOpen}
        onAssistantPageAutoOpenHandled={() => setAssistantPageAutoOpen(null)}
        // Help & feedback → Show me around: replays the tour from stop one.
        onShowMeAround={() => { setSettingsOpen(false); setTourOpen(true); }}
      />

      {/* One bubble at a time: the tour, or else the tips. */}
      {tourOpen ? (
        <GuideTour onOpenScreen={openGuideScreen} onExit={exitTour} onMarketplace={() => { setSettingsOpen(false); openMarketplace('themes'); }} />
      ) : (
        <GuideTipHost busy={guideBusy} />
      )}
      {/* The first-time warnings the welcome form and the status-bar chip raise. */}
      {skipWarning}
      {welcomeForm.warnings}
      {fullAutoWarning}
      {agyAutoWarning}
      <AgyNoticeDialog />
      {quitPrompt && (
        <QuitSessionsPrompt
          count={quitPrompt.sessions}
          unsynced={quitPrompt.unsynced}
          reason={quitPrompt.reason}
          onCancel={() => answerClose({ close: false })}
          onConfirm={() => answerClose({ close: true })}
        />
      )}
      <MeshContinueAskGate />
      <ResumeBrowser
        crashName="Past conversations" wanted={resumeRequested} crashClose={() => setResumeRequested(false)}
        load={screensReady || resumeRequested}
        open={resumeRequested}
        onClose={() => setResumeRequested(false)}
        onResume={handleResumeSession}
        onSwitch={showOpenChat}
        defaultModel={sessionDefaults.model}
        defaultSkipPermissions={sessionDefaults.skipPermissions}
        notice={resumeNotice}
        onNoticeDismiss={() => setResumeNotice(null)}
      />
      <CloseChatPrompt
        chatId={closePromptFor}
        name={sessions.find((s) => s.id === closePromptFor)?.name ?? closePromptName /* WHY live first: the prompt renames now; a peer window's chat keeps its captured name */}
        waitingMessages={closePromptFor ? chatStore.getState().get(closePromptFor)?.queuedMessages.length : 0}
        stops={closePromptFor ? closeStops(sessionStatuses.get(closePromptFor), chatStore.getState().get(closePromptFor)?.isThinking) : undefined}
        onDismiss={() => { setClosePromptFor(null); setClosePromptName(undefined); }}
        onClose={(id) => {
          // WHY the captured name first, unlike the title shown: a chat in another window is in no list here.
          const name = closePromptName ?? sessions.find((s) => s.id === id)?.name;
          lastClosedRef.current = { id, name };
          markKeyboardStartOrClose(id === sessionId ? id : null);
          closeNow(id, name);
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
          // The delay lets the view switch first. Guarded: with a prompt pending, the Enter would answer it.
          setTimeout(() => guardedPtySend(sessionId, '/config\r'), 50);
        }}
        // "Advanced" types /config into Claude Code, so only a Claude Code chat shows it (a shell would get it as a wrong command).
        showAdvanced={isClaudeCode(currentSession?.provider)}
      />
      <ModelPickerPopup
        // A shell chat has no model and must never open the picker, even from a typed /model. Antigravity gets it with its own list.
        open={modelPickerOpen && hasModelPickerPopup(currentSession?.provider)}
        onClose={() => setModelPickerOpen(false)}
        sessionId={sessionId}
        // The popup only knows real ModelAlias values (highlights the active
        // row) — 'unknown' has no row to highlight, so pass null, same as
        // "no session yet".
        currentModel={currentModel === 'unknown' ? null : currentModel}
        onSelectModel={(m) => { if (sessionId) switchSessionModel(sessionId, m); }}
        // /fast and /effort are terminal writes, so they are guarded too; false makes the popup skip its optimistic state. An
        // inactive chat only saves the preference.
        sendPtyCommand={(text) => (pastOnScreen ? true : sessionId ? guardedPtySend(sessionId, text) : false)}
        // On an inactive chat the same popup keeps the choice for when it is continued.
        onPickForLater={pastOnScreen ? (c) => {
          const t = pastTabRef.current; if (!t) return;
          // WHY three-way (merge): master compared native vs not; with Antigravity a Claude pick must not land on an Antigravity chat either.
          if (!pastPickFits(t.chat.provider, c)) return;
          setPastPick({ tabId: t.tabId, choice: c });
          if (c.runtime === 'claude') { const alias = matchModelAlias(c.alias); if (alias !== 'unknown') registry.dispatch({ type: 'model', id: t.tabId, model: alias }); }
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
        onNativeModelChanged={nativeModelChangedHandler(registry.dispatch)}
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
            onAskAssistant={(request) => setPageCreate({ ...request, leaveScreen: true })}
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
      <StartupNotices />
      <FloatingNotices />
      <ThemePreviewBar />
      <HostFilePicker />
      <AttachedFileViewer />
      {/* "Report bug" on a model switch that failed twice (memoWhileClosed would be overkill: it renders nothing while closed). */}
      {modelReportOpen && <BugReportPopup open onClose={() => setModelReportOpen(false)} context={{ surface: 'Model switch' }} />}
      {takeoverPrompt && <TakeoverDialog prompt={takeoverPrompt} onAnswer={resolveTakeover} />}
      {pendingNativeResume && (
        <ResumeModelDialog
          binding={pendingNativeBinding}
          onBinding={setPendingNativeBinding}
          onCancel={() => { giveBackPastMessageRef.current(pendingNativeResume.claudeSessionId); setPendingNativeResume(null); setPendingNativeBinding(null); }}
          onResume={async (binding) => {
            const p = pendingNativeResume;
            const ok = await handleResumeSession(p.claudeSessionId, p.projectSlug, p.projectPath, undefined, undefined, p.launchInNewWindow, 'native', binding, p.savedName);
            if (ok) { setPendingNativeResume(null); setPendingNativeBinding(null); }
          }}
          onManageModels={openModelSettings}
        />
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

// Dev-only counters, read from the dev window's console. appInnerRenders: AppInner's own renders (should stay flat while a
// reply streams). subtreeCommits and the times include ChatView, which re-renders per event by design.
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

// The launch path for the buddy, extracted from the effect below so it is testable.
export async function bootBuddyOnLaunch(triesLeft = 3): Promise<void> {
  if (buddyMode) return;
  // Gated on window.claude.window: the remote shim's buddy.show() throws (optional chaining does not help), and getPlatform()
  // is not one value on remote screens.
  if (!window.claude?.window) return;
  if (localStorage.getItem('youcoded-buddy-enabled') !== '1') return;
  // show() may refuse (a Wayland desktop without its helper): the stored preference is cleared so Settings does not read "On".
  // The launch path stays silent.
  try {
    // Every new or reloaded window runs this, and show() undoes "Hide buddy" (until restart).
    if ((await window.claude.buddy?.getStatus?.())?.dismissed) return;
    // Floating mascot or taskbar icon — whichever Settings last saved.
    const res = await window.claude.buddy?.show?.(readBuddyStyle());
    if (res && res.ok === false) {
      // KDE not answering (slow just after login) is no verdict: keep it on and ask again shortly.
      if (!res.unanswered) localStorage.setItem('youcoded-buddy-enabled', '0');
      else if (triesLeft > 0) setTimeout(() => void bootBuddyOnLaunch(triesLeft - 1), 8000);
    }
  } catch { /* a throwing bridge is not a refusal — leave the preference alone */ }
}

// Holds popups a pages-sharing drawing puts in the 'app' slot; null unless the photo-only build filled it.
function DrawnAppSlot(): React.ReactElement { return <>{useDrawnSlot('app')}</>; }

export default function App() {
  // Perf lab: React has mounted the app shell (first commit).
  useEffect(() => { performance.mark('yc:app-mounted'); }, []);

  // Shows the buddy at launch if it was on; a no-op inside buddy windows.
  useEffect(() => {
    void bootBuddyOnLaunch();
  }, []);

  // Buddy windows render as isolated placeholders without main-app providers
  if (buddyMode === 'buddy-mascot') return <BuddyMascotApp />;
  if (buddyMode === 'buddy-chat') return <BuddyChatApp />;
  if (buddyMode === 'buddy-bar') return <BuddyBarApp />;

  // Main app wrapped in providers
  return (
    // Root boundary catches provider-level crashes that sub-tree boundaries can't.
    // Uses inline styles only — no theme tokens, no context — so it renders even
    // when ThemeProvider itself is the thing that crashed.
    <RootErrorBoundary>
      {/* EscCloseProvider owns capture-phase ESC routing — must wrap all
          overlay-bearing providers so every overlay is a descendant. The buddy
          windows are returned above; the chat one mounts its own. */}
      <EscCloseProvider>
      <ThemeProvider>
        <ThemeBg />
        <ThemeEffects />
        {/* WHY: popups drawn for the pages-sharing designs (photo-only build) must live inside the close-key stack, like every real popup; empty in the real app. */}
        <DrawnAppSlot />
        {/* Order matters: stats sit inside account state and outside the providers that may read them. */}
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

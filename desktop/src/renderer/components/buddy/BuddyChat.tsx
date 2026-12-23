import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionInfo } from '../../../shared/types';
import type { SessionStatusColor } from '../StatusDot';
import InputBar, { type InputBarHandle } from '../InputBar';
import ChatView from '../ChatView';
import SessionStrip from '../SessionStrip';
import { CloseChatPrompt } from '../CloseChatPrompt';
import { CLOSE_PROMPT_SUPPRESS_KEY } from '../CloseSessionPrompt';
import { ArtifactProvider, createArtifactStore } from '../../state/ArtifactContext';
import { useAttentionSummary } from '../../hooks/useAttentionSummary';
import { useSessionDefaults } from '../../hooks/useSessionDefaults';
import { useChromeMeasurements } from '../../hooks/useChromeMeasurements';
import { AgyNoticeDeclined, createWithAgyNotice, type StartAnswer } from '../../state/agy-notice';
import { buildSessionCreateArgs } from '../../../shared/session-create-args';
import { BuddyWelcome } from './BuddyWelcome';
import { useBuddyFeed } from './useBuddyFeed';
import { useMessageTimes, useSessionSummaries } from '../../hooks/useSessionSummaries';
import { usePresenceReport } from '../../hooks/usePresenceReport';
import { useStaleSends } from '../../hooks/useStaleSends';
import { CompactSurfaceContext, type CompactSurface } from '../../state/compact-surface-context';
import { useBlockedSend } from '../../hooks/useBlockedSend';
import { useChatDispatch, useChatStore } from '../../state/chat-context';
import { createConversationQueueActions } from '../../state/conversation-queue-actions';
import { showRoutineToast } from '../../state/floating-notices';
import { announce, announceFailed } from '../../utils/announce';
import { takeOpenRouterKeyRequest } from '../../openrouter-key-request';
import { OPEN_TERMINAL_VIEW_EVENT } from '../../utils/open-terminal-view';
import { SPECIALIST_SETTINGS_EVENT } from '../SpecialistModelUnavailable';
import { takeOtherAgentsRequest } from '../linked-agents-nav';
import type { SessionChatState } from '../../state/chat-types';
import { agyErrorCopy, agyNoticeText } from '../../utils/agy-error-copy';
import { withReason } from '../../utils/ipc-error';

function attachPicture(filePath: string): void {
  window.dispatchEvent(new CustomEvent('buddy:attach-file', { detail: { filePath } }));
}

/**
 * The buddy's chat window: the MAIN window's SessionStrip, ChatView and InputBar, hosted small.
 * Only the window's own concerns live here: which session, the feed (useBuddyFeed) and compact
 * density (buddy.css). Its actions are in BuddyBarApp.
 */
export function BuddyChat({ tools = 'summary', shown = true, opened = 0 }: { tools?: CompactSurface['tools']; /** false while main has the window hidden */ shown?: boolean; /** how many times the chat has been opened */ opened?: number } = {}) {
  // Main-window cards draw compact under this.
  const compactSurface = useMemo<CompactSurface>(() => ({ tools }), [tools]);
  const [viewedSession, setViewedSession] = useState<string | null>(null);
  const [listed, setSessions] = useState<SessionInfo[]>([]);
  const sessions = useMessageTimes(listed, useSessionSummaries());
  // Main already knows which conversation the buddy shows.
  usePresenceReport(null);
  // Empty before the first load and empty after the last close look the same.
  const [directoryLoaded, setDirectoryLoaded] = useState(false);
  // The shared hook pulls on mount, so dots are not grey until something changes.
  const summary = useAttentionSummary();
  // Same defaults hook as the main window; re-asks on focus.
  const sessionDefaults = useSessionDefaults(false);
  // Each open restarts the strip and welcome form (keyed by `opened`), not the chat.
  const [artifactStore] = useState(() => createArtifactStore());

  useBuddyFeed(viewedSession);
  // Messages sent here need their own give-up clock.
  useStaleSends();

  const select = useCallback((sid: string | null) => {
    setViewedSession(sid);
    if (sid) void window.claude.buddy?.setSession?.(sid);
  }, []);

  // Main sends the mascot panel's screenshot file here (null: it could not be taken). With no chat there is no
  // message box, so the picture waits for the next one.
  const viewedRef = useRef(viewedSession);
  viewedRef.current = viewedSession;
  const heldPictures = useRef<string[]>([]);
  useEffect(() => window.claude.buddy?.onAttachFile?.((filePath) => {
    if (!filePath) { announceFailed('take the screenshot'); return; }
    if (!viewedRef.current) { heldPictures.current.push(filePath); return; }
    attachPicture(filePath);
  }), []);
  // After the new message box's own listener (a child's effects run first).
  useEffect(() => {
    if (viewedSession) heldPictures.current.splice(0).forEach(attachPicture);
  }, [viewedSession]);

  // The buddy can show any window's session.
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const dir = await window.claude.detach.getDirectory();
      if (cancelled || !dir?.windows) return;
      const all: SessionInfo[] = [];
      const seen = new Set<string>();
      for (const entry of dir.windows) {
        for (const s of (entry.sessions ?? [])) {
          if (seen.has(s.id)) continue;
          seen.add(s.id);
          all.push(s);
        }
      }
      setSessions(all);
      setDirectoryLoaded(true);
    };
    void load();
    const unsub = window.claude.detach.onDirectoryUpdated(load);
    return () => { cancelled = true; unsub?.(); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const sid = await window.claude.buddy?.getViewedSession?.() ?? null;
      if (!cancelled && sid) setViewedSession(sid);
    })();
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    if (viewedSession && sessions.some((s) => s.id === viewedSession)) return;
    if (viewedSession && sessions.length === 0 && !directoryLoaded) return; // directory not loaded yet
    const next = sessions[0]?.id ?? null;
    if (next !== viewedSession) select(next);
  }, [sessions, viewedSession, select, directoryLoaded]);

  const statuses = useMemo(() => {
    const m = new Map<string, SessionStatusColor>();
    for (const [id, s] of Object.entries(summary.perSession)) m.set(id, (s?.status ?? 'gray') as SessionStatusColor);
    return m;
  }, [summary]);

  const createSession = useCallback(async function create(cwd: string, dangerous: boolean, model: string, provider?: import('../RuntimeBinding').Runtime, _newWindow?: boolean, binding?: { providerId: string; modelId: string }, preset?: string): Promise<StartAnswer> {
    try {
      const info = await createWithAgyNotice(buildSessionCreateArgs({
        // The buddy's forms offer Antigravity too.
        name: 'New Session', cwd, runtime: provider === 'native' ? 'native' : provider === 'antigravity' || provider === 'shell' ? provider : 'claude', model, skipPermissions: dangerous, binding, preset,
      }));
      if (info?.id) select(info.id);
    } catch (e) {
      if (e instanceof AgyNoticeDeclined) return 'declined'; // cancelled: the form comes back
      // The strip's menu has already closed, so the reason floats over the chat, as in the main window.
      const agy = agyErrorCopy(e instanceof Error ? e.message : String(e));
      announce(agy ? agyNoticeText(agy) : withReason('start the session', e), {
        untilClosed: true, tone: 'error', action: { label: 'Try again', onClick: () => { void create(cwd, dangerous, model, provider, _newWindow, binding, preset); } },
      });
    }
    return undefined;
  }, [select]);
  // Ask first, as the main window does, unless "Don't show again" is set (one stored setting for both).
  const [closePromptFor, setClosePromptFor] = useState<string | null>(null);
  const destroySession = useCallback((id: string) => { void window.claude.session.destroy(id); }, []);
  const chatStore = useChatStore();
  const closeSession = useCallback((id: string) => {
    // Waiting messages are lost with the chat, so it asks even with "Don't show again" on.
    if (localStorage.getItem(CLOSE_PROMPT_SUPPRESS_KEY) === '1' && !chatStore.getState().get(id)?.queuedMessages.length) destroySession(id);
    else setClosePromptFor(id);
  }, [destroySession, chatStore]);
  // These screens exist only in the main window, so the buddy brings it up with that screen open.
  const openResume = useCallback(() => { void window.claude.buddy?.openMain?.({ show: 'resume' }); }, []);
  const openModelPicker = useCallback(() => { void window.claude.buddy?.openMain?.({ show: 'model' }); }, []);
  const openProviders = useCallback(() => { void window.claude.buddy?.openMain?.({ show: 'providers', keyBox: takeOpenRouterKeyRequest() }); }, []);
  // "Manage models…" asks by window event.
  useEffect(() => {
    window.addEventListener('youcoded:open-model-providers', openProviders);
    return () => window.removeEventListener('youcoded:open-model-providers', openProviders);
  }, [openProviders]);
  // A hire card's "Choose specialist models" and the model list's "Set up": Settings is the main window's.
  useEffect(() => {
    const open = () => { void window.claude.buddy?.openMain?.({ show: takeOtherAgentsRequest() ? 'agents' : 'specialists' }); };
    window.addEventListener(SPECIALIST_SETTINGS_EVENT, open);
    return () => window.removeEventListener(SPECIALIST_SETTINGS_EVENT, open);
  }, []);
  // A card's "Open terminal view": there is no terminal here, so the main window opens it.
  useEffect(() => {
    const open = () => { void window.claude.buddy?.openMain?.({ show: 'terminal' }); };
    window.addEventListener(OPEN_TERMINAL_VIEW_EVENT, open);
    return () => window.removeEventListener(OPEN_TERMINAL_VIEW_EVENT, open);
  }, []);

  // Escape closes the window unless something inside used it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) window.claude.buddy?.toggleChat?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const headerRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  // So messages scroll behind the header and message box.
  useChromeMeasurements(headerRef, bottomRef, viewedSession, 'chat');

  const current = sessions.find((s) => s.id === viewedSession);

  // The same blocked-send gate as App.tsx: never type into a Claude Code menu. With no terminal
  // here, the toast's terminal action opens the main window.
  const chatStateRef = useRef<Map<string, SessionChatState>>(chatStore.getState());
  useEffect(() => {
    chatStateRef.current = chatStore.getState();
    return chatStore.subscribeAll(() => { chatStateRef.current = chatStore.getState(); });
  }, [chatStore]);
  const { showBlockedSend } = useBlockedSend({
    openTerminal: () => { void window.claude.buddy?.openMain?.(); },
  });
  const onSendBlocked = useCallback((retry: () => void, block: Parameters<typeof showBlockedSend>[1]) => {
    if (viewedSession) showBlockedSend(viewedSession, block, retry);
  }, [viewedSession, showBlockedSend]);
  const getSessionState = useCallback((sid: string) => chatStateRef.current.get(sid), []);

  // Cancel / Edit / Send now on a queued message, the main window's own actions.
  const dispatch = useChatDispatch();
  const inputBarRef = useRef<InputBarHandle>(null);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const [queueActions] = useState(() => createConversationQueueActions({
    provider: (sid) => sessionsRef.current.find((s) => s.id === sid)?.provider,
    composer: () => inputBarRef.current, session: (sid) => chatStore.getState().get(sid), dispatch, toast: showRoutineToast,
  }));

  if (!viewedSession) {
    return (
      <div className="buddy-chat-shell" style={{ height: '100vh', padding: '12px 10px' }}>
        <BuddyWelcome key={opened} onSessionCreated={(sid) => select(sid)} />
      </div>
    );
  }

  return (
    <ArtifactProvider store={artifactStore}>
      <CompactSurfaceContext.Provider value={compactSurface}>
      <div className="buddy-chat-shell relative h-screen overflow-hidden" data-chat-drop>
        <div ref={headerRef} className="buddy-chat-header">
          <div className="header-bar">
            <SessionStrip
              key={opened}
              sessions={sessions as any}
              defaultModel={sessionDefaults.model}
              defaultStartModel={sessionDefaults.startModel}
              defaultSkipPermissions={sessionDefaults.skipPermissions}
              defaultProjectFolder={sessionDefaults.projectFolder}
              activeSessionId={viewedSession}
              onSelectSession={select}
              onCreateSession={createSession}
              onCloseSession={closeSession}
              sessionStatuses={statuses}
              onOpenResumeBrowser={openResume}
              viewer
            />
          </div>
        </div>
        <ChatView
          sessionId={viewedSession}
          // Hidden means idle.
          visible={shown}
          sessionActive
          compact
          cwd={current?.cwd}
          provider={current?.provider}
          model={current?.model}
          providerType={current?.providerType}
          onCancelQueued={queueActions.cancel}
          onEditQueued={queueActions.edit}
          onSendQueuedNow={queueActions.sendNow}
          onOpenProviderSettings={openProviders}
          onSwitchProviders={openModelPicker}
        />
        <div ref={bottomRef} className="chrome-wrapper chrome-wrapper--bottom bottom-float buddy-chat-bottom">
          {/* An unknown provider reads as Claude Code, so nothing is sent until the chat's own row is in. */}
          <InputBar ref={inputBarRef} sessionId={viewedSession} folder={current?.cwd} compact toastClearance provider={current?.provider} sendBlocked={!current} onToast={showRoutineToast} onResumeCommand={openResume} onOpenModelPicker={openModelPicker} onSendBlocked={onSendBlocked} getSessionState={getSessionState} />
        </div>
        <CloseChatPrompt
          chatId={closePromptFor}
          name={sessions.find((s) => s.id === closePromptFor)?.name}
          waitingMessages={closePromptFor ? chatStore.getState().get(closePromptFor)?.queuedMessages.length : 0}
          onDismiss={() => setClosePromptFor(null)}
          onClose={destroySession}
        />
      </div>
      </CompactSurfaceContext.Provider>
    </ArtifactProvider>
  );
}

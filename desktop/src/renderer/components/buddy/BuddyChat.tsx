import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionInfo } from '../../../shared/types';
import type { SessionStatusColor } from '../StatusDot';
import InputBar from '../InputBar';
import ChatView from '../ChatView';
import SessionStrip from '../SessionStrip';
import { ArtifactProvider, createArtifactStore } from '../../state/ArtifactContext';
import { useAttentionSummary } from '../../hooks/useAttentionSummary';
import { useSessionDefaults } from '../../hooks/useSessionDefaults';
import { useChromeMeasurements } from '../../hooks/useChromeMeasurements';
import { AgyNoticeDeclined, createWithAgyNotice, type StartAnswer } from '../../state/agy-notice';
import { buildSessionCreateArgs } from '../../../shared/session-create-args';
import { BuddyWelcome } from './BuddyWelcome';
import { announce } from '../../utils/announce';
import { withReason } from '../../utils/ipc-error';
import { agyErrorCopy, agyNoticeText } from '../../utils/agy-error-copy';
import { BuddyResumeList } from './BuddyResumeList';
import { OverlayPanel, Scrim } from '../overlays/Overlay';
import { CloseChatPrompt } from '../CloseChatPrompt';
import { CLOSE_PROMPT_SUPPRESS_KEY } from '../CloseSessionPrompt';
import { useEscClose } from '../../hooks/use-esc-close';
import { useBuddyFeed } from './useBuddyFeed';
import { useMessageTimes, useSessionSummaries } from '../../hooks/useSessionSummaries';
import { usePresenceReport } from '../../hooks/usePresenceReport';
import { useStaleSends } from '../../hooks/useStaleSends';
import { CompactSurfaceContext, type CompactSurface } from '../../state/compact-surface-context';
import { useBlockedSend } from '../../hooks/useBlockedSend';
import { useChatStore } from '../../state/chat-context';
import type { SessionChatState } from '../../state/chat-types';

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

  // Main sends the mascot panel's screenshot file here.
  useEffect(() => window.claude.buddy?.onAttachFile?.((filePath) => {
    window.dispatchEvent(new CustomEvent('buddy:attach-file', { detail: { filePath } }));
  }), []);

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
  // The main window's close question, and its "Don't show again": one click must not end a chat that may be mid-task.
  const [closing, setClosing] = useState<{ id: string; name?: string } | null>(null);
  const closeSession = useCallback((id: string, name?: string) => {
    if (localStorage.getItem(CLOSE_PROMPT_SUPPRESS_KEY) === '1') void window.claude.session.destroy(id);
    else setClosing({ id, name });
  }, []);
  // Past chats open over this chat, as on the buddy's empty screen: raising the main window showed no list.
  const [resuming, setResuming] = useState(false);
  const openResume = useCallback(() => setResuming(true), []);
  const closeResume = useCallback(() => setResuming(false), []);
  useEscClose(resuming, closeResume);
  // Each open of the buddy starts on the chat.
  useEffect(() => { setResuming(false); setClosing(null); }, [opened]);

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
  const chatStore = useChatStore();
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
          provider={(current as any)?.provider}
          model={(current as any)?.model}
          providerType={(current as any)?.providerType}
        />
        <div ref={bottomRef} className="chrome-wrapper chrome-wrapper--bottom bottom-float buddy-chat-bottom">
          {/* WHY provider: without it a YouCoded-runtime or Antigravity chat is sent to (and stopped on) a terminal it does not have. */}
          <InputBar sessionId={viewedSession} folder={current?.cwd} provider={(current as any)?.provider} compact onSendBlocked={onSendBlocked} getSessionState={getSessionState} />
        </div>
        {resuming && (
          <>
            <Scrim layer={2} onClick={closeResume} />
            <OverlayPanel layer={2} className="fixed left-2.5 right-2.5 top-11 flex flex-col min-h-0 p-3" style={{ maxHeight: 'calc(100vh - 3.5rem)' }}>
              <BuddyResumeList onResumed={(sid) => { select(sid); closeResume(); }} onCancel={closeResume} />
            </OverlayPanel>
          </>
        )}
        <CloseChatPrompt
          chatId={closing?.id ?? null}
          name={closing?.name}
          onDismiss={() => setClosing(null)}
          onClose={(id) => { void window.claude.session.destroy(id); }}
        />
      </div>
      </CompactSurfaceContext.Provider>
    </ArtifactProvider>
  );
}

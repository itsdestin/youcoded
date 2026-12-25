// The page's assistant, floating over an open page (pages-finish step 3: decisions 2026-11-02, layout rounds 1-5,
// Undo round step3f). One view for
// asking, changing and redesigning; it replaces Edit in chat. Which chat it holds is use-page-assistant.ts's job.
//
// WHY the main window's own ChatView and InputBar, compact: the buddy's small window already proved
// the main chat reads well at this width (BuddyChat.tsx), so every card, ask and warning is the one
// people know. The chat's top/bottom clearances are set on the pane so the main window's are untouched.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import ChatView from '../ChatView';
import InputBar from '../InputBar';
import { Button, ErrorState, LoadingState, SectionLabel, Tooltip } from '../ui';
import { PermissionChip } from '../StatusBar';
import { CompactSurfaceContext, type CompactSurface } from '../../state/compact-surface-context';
import type { PageAssistantChat, PageSummary, PageVersion } from '../../../shared/pages-types';
import { workbenchPageVersionsOpen } from '../../workbench-mode';
import { useEscClose } from '../../hooks/use-esc-close';
import { useSideChat } from '../../hooks/use-side-chat';
import { showRoutineToast } from '../../state/floating-notices';
import { openTerminalView } from '../../utils/open-terminal-view';
import type { SessionInfo } from '../../../shared/types';
import type { PageAssistantStatus } from './use-page-assistant';
import { pagesBridge } from './pages-bridge';

// WHY 'slim' (Destin, 2026-11-05: "i don't like '1 Step/2 Steps' for the tool cards"): each step as its own one-line
// card that says what it did ("Read a file and edited a file"), not the buddy's single counted line.
const COMPACT: CompactSurface = { tools: 'slim' };
// The header row's height, which the chat clears at its top (page-chat.css reads it): the page list's
// label row with its 28px buttons.
const HEADER_PX = 44;

interface PageChatPaneProps {
  page: PageSummary;
  /** The chat shown; null while it is starting or could not start. */
  sessionId: string | null;
  /** What that chat runs on and where. Absent = not known yet, and nothing is sent until it is. */
  chat?: Partial<Pick<SessionInfo, 'provider' | 'cwd' | 'model' | 'providerType'>>;
  /** The conversation's own name, as the session list shows it (Destin, layout deck: "a real session name"). */
  sessionName: string;
  status: PageAssistantStatus;
  error: string | null;
  chats: PageAssistantChat[];
  onListChats: () => void;
  onOpenChat: (chat: PageAssistantChat) => void;
  onNewChat: () => void;
  onRetry: () => void;
  /** Hides the pane; the chat keeps its place and carries on (Destin: an X "reads as end chat permanently"). */
  onHide: () => void;
  /** Put back as one step (PageHost): the open page's waiting save is written and its saves stop before the
   *  version's files are written; afterwards the page is loaded afresh when something was put back. Answers
   *  false when changes are still unsaved, and then nothing is put back. */
  beforePutBack?: () => Promise<boolean | void>;
  afterPutBack?: (changed: boolean) => void;
  /** This chat's permission mode and the press that moves to the next one: the status bar's own chip, for this
   *  chat (Destin, 2026-11-10 review deck). Absent while there is no chat, or where the app cannot tell. */
  permission?: { mode: React.ComponentProps<typeof PermissionChip>['mode']; cycle: () => void } | null;
  /** Cards held above the message box (sharing design B, workbench only). */
  tray?: React.ReactNode;
  /** A standing notice just above the message box. Part of the bottom strip, so messages end above it. */
  notice?: React.ReactNode;
  className?: string;
  /** A button asked for this chat: put the cursor in its message box once there is one. */
  wantFocus?: boolean;
  onFocused?: () => void;
  /** The person opened a file here. This small chat has no room for the viewer. */
  onOpenFile?: () => void;
  /** Replaces the header's name and buttons. */
  header?: React.ReactNode;
  placeholder?: string;
  /** Size and place, from the host. */
  style?: React.CSSProperties;
}

type Popover = 'chats' | 'versions' | null;

export function PageChatPane({ page, sessionId, chat, sessionName, status, error, chats, onListChats, onOpenChat, onNewChat, onRetry, onHide, beforePutBack, afterPutBack, permission, tray, notice, wantFocus, onFocused, onOpenFile, header, placeholder, className = '', style }: PageChatPaneProps) {
  const paneRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const [popover, setPopover] = useState<Popover>(() => (workbenchPageVersionsOpen() ? 'versions' : null));
  const toggle = (which: Exclude<Popover, null>) => setPopover((p) => (p === which ? null : which));
  const closePopover = useCallback(() => setPopover(null), []);

  // The message box's height, written on THIS pane (never <html>): the main window's chat, behind the
  // page, keeps its own. Skips identical writes, like useChromeMeasurements.
  useEffect(() => {
    const pane = paneRef.current;
    const bottom = bottomRef.current;
    if (!pane || !bottom) return;
    const update = () => {
      const v = `${Math.ceil(bottom.getBoundingClientRect().height)}px`;
      if (pane.style.getPropertyValue('--bottom-chrome-height') !== v) pane.style.setProperty('--bottom-chrome-height', v);
    };
    const observer = new ResizeObserver(update);
    observer.observe(bottom);
    update();
    return () => observer.disconnect();
  }, [sessionId]);

  const { inputBarRef, getSessionState, onSendBlocked, queueActions } = useSideChat(sessionId, chat?.provider, openTerminalView);

  // WHY a short wait: a popup the button was in is still closing. A phone is left alone by focusAfterSwitch.
  const onFocusedRef = useRef(onFocused);
  onFocusedRef.current = onFocused;
  useEffect(() => {
    if (!wantFocus || !sessionId || status !== 'ready') return;
    const t = setTimeout(() => { inputBarRef.current?.focusAfterSwitch(true); onFocusedRef.current?.(); }, 250);
    return () => clearTimeout(t);
  }, [wantFocus, sessionId, status, inputBarRef]);
  // Held in a ref: the host passes a new function on every redraw, and every message and card reads `surface`.
  const openFileRef = useRef(onOpenFile);
  openFileRef.current = onOpenFile;
  const canOpenFile = !!onOpenFile;
  const surface = React.useMemo(() => ({ ...COMPACT, onOpenFile: canOpenFile ? () => openFileRef.current?.() : undefined }), [canOpenFile]);

  const starting = status === 'starting' || (status === 'idle' && !sessionId);

  return (
    <CompactSurfaceContext.Provider value={surface}>
      {/* WHY no position class here: the host's layout gives one (relative beside the page, absolute over it);
          two would fight, and `relative` won — the floating card and the phone sheet landed top-left. */}
      <div ref={paneRef} className={`page-chat-pane overflow-hidden select-none ${className}`}
        style={{ ...style, '--top-chrome-height': `${HEADER_PX}px` } as React.CSSProperties} data-page-chat data-chat-drop>
        {/* WHY the page list's own header, not the buddy's (round 4, Destin: "that's almost worse somehow. we need a
            conversation/chat window that feels native to these screens"): the label is the page list's group label
            (SectionLabel, as "Built in"), naming the conversation, and the buttons are the page list's quiet icon
            buttons (its fold button's size and stroke). */}
        <div className="page-chat-header absolute top-0 inset-x-0 z-30 select-none flex items-center gap-1 pl-4 pr-2" style={{ height: HEADER_PX }}>
          {header ?? <>
          {/* The label cuts a long name with "…" (page-chat.css): SectionLabel owns its type, the row its width. */}
          <div className="flex-1 min-w-0"><SectionLabel>{sessionId ? sessionName : 'New chat'}</SectionLabel></div>
          {/* WHY before the icon buttons, in its own colour: it is the one control here that changes what the assistant
              may do without asking, and it is the same chip, same words and colours, as under a full chat. */}
          {sessionId && status === 'ready' && permission && (
            <span className="shrink-0 text-xs mr-1"><PermissionChip mode={permission.mode} onCycle={permission.cycle} compact tooltipPlacement="bottom" /></span>
          )}
          <Tooltip text="Earlier chats about this page" placement="bottom">
            <Button size="icon-sm" variant="ghost" aria-label={`Earlier chats about ${page.name}`} aria-expanded={popover === 'chats'}
              onClick={() => { if (popover !== 'chats') onListChats(); toggle('chats'); }} className="w-7 h-7"><HistoryGlyph /></Button>
          </Tooltip>
          {/* WHY here and not a line under each reply (Undo round, Destin picked "versions"): changes still land at once,
              and taking one back is a trip to this list, like any version history. */}
          <Tooltip text="Earlier versions of this page" placement="bottom">
            <Button size="icon-sm" variant="ghost" aria-label={`Earlier versions of ${page.name}`} aria-expanded={popover === 'versions'}
              onClick={() => toggle('versions')} className="w-7 h-7"><VersionsGlyph /></Button>
          </Tooltip>
          <Tooltip text="New chat" placement="bottom">
            <Button size="icon-sm" variant="ghost" aria-label={`New chat about ${page.name}`} disabled={status === 'starting'}
              onClick={() => { setPopover(null); onNewChat(); }} className="w-7 h-7"><PlusGlyph /></Button>
          </Tooltip>
          <Tooltip text="Hide the chat" placement="bottom">
            <Button size="icon-sm" variant="ghost" aria-label={`Hide the chat about ${page.name}`} onClick={onHide} className="w-7 h-7">
              <HideDownGlyph />
            </Button>
          </Tooltip>
          </>}
        </div>
        {popover === 'versions' && <PageVersionsList page={page} onClose={closePopover} beforePutBack={beforePutBack} afterPutBack={afterPutBack} />}
        {popover === 'chats' && (
          <PageChatsList page={page} chats={chats} current={sessionId}
            onPick={(c) => { setPopover(null); onOpenChat(c); }} onClose={closePopover} />
        )}
        {sessionId && status === 'ready' ? (
          <>
            <ChatView sessionId={sessionId} visible sessionActive compact cwd={chat?.cwd} provider={chat?.provider} model={chat?.model}
              providerType={chat?.providerType} onCancelQueued={queueActions.cancel} onEditQueued={queueActions.edit} onSendQueuedNow={queueActions.sendNow} />
            <div ref={bottomRef} className="chrome-wrapper chrome-wrapper--bottom bottom-float page-chat-bottom">
              <div className="flex flex-col gap-1.5 pb-1.5 empty:hidden">{notice}</div>
              <InputBar ref={inputBarRef} sessionId={sessionId} compact placeholder={placeholder} folder={chat?.cwd} provider={chat?.provider} sendBlocked={!chat}
                onToast={showRoutineToast} getSessionState={getSessionState} onSendBlocked={onSendBlocked} />
            </div>
            {/* WHY: sharing design B draws its cards in the chat, above the message box; null in the real app. */}
            {tray && <div className="absolute inset-x-2 z-30 flex flex-col justify-end empty:hidden" style={{ bottom: 'calc(var(--bottom-chrome-height, 80px) + 8px)', top: HEADER_PX + 8 }}>{tray}</div>}
          </>
        ) : (
          <div className="absolute inset-x-3 bottom-3" style={{ top: HEADER_PX + 8 }}>
            {status === 'failed' && error
              ? <ErrorState message={error} onRetry={onRetry} />
              : starting && <LoadingState what="the chat" verb="Starting" />}
          </div>
        )}
      </div>
    </CompactSurfaceContext.Provider>
  );
}

// The page list's icon language: 24-unit strokes at 1.8, 16px (PageHost's RailToggleGlyph).
const GLYPH = { className: 'w-4 h-4', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
function HistoryGlyph() {
  return <svg {...GLYPH}><path d="M4 12a8 8 0 1 0 2.4-5.7" /><path d="M4 4v3.5h3.5" /><path d="M12 8v4l2.5 2" /></svg>;
}
// An arrow turning back over a page's corner: "how it was", distinct from the clock of earlier chats.
function VersionsGlyph() {
  return <svg {...GLYPH}><path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></svg>;
}
function PlusGlyph() {
  return <svg {...GLYPH}><path d="M12 5v14M5 12h14" /></svg>;
}
function HideDownGlyph() {
  return <svg {...GLYPH}><path d="M6 9l6 6 6-6" /></svg>;
}

const timeOf = (ms: number) => {
  const d = new Date(ms);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ', ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
};

const CHANGE_WORDS: Record<NonNullable<PageVersion['change']>, string> = {
  page: 'The page changed',
  data: 'Its information changed',
  both: 'The page and its information changed',
};

/** The page as it was before each request, each with Put back. WHY under the header and the chat's own width: it is
 *  about this page, like the chat; a menu off the button would cover the button row. WHY any version and nothing lost
 *  (Destin, Undo round K-which: "it should just work like any other typical version history menu and let me resume
 *  from any of the checkpoints"): putting one back first saves what is there, so the page you had stays in the list.
 *  Versions that equal the page as it is now are left out: putting one back would change nothing. */
function PageVersionsList({ page, onClose, beforePutBack, afterPutBack }: { page: PageSummary; onClose: () => void; beforePutBack?: () => Promise<boolean | void>; afterPutBack?: (changed: boolean) => void }) {
  // WHY on the app's Escape stack: it sits over the chat, so one Esc closes the list and leaves the chat open
  // (shoot's Escape check caught the list and the whole page closing together).
  useEscClose(true, onClose);
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'ready'; versions: PageVersion[] } | { kind: 'failed'; message: string }>({ kind: 'loading' });
  const [busy, setBusy] = useState<number | null>(null);
  const load = useCallback(async () => {
    setState({ kind: 'loading' });
    const r = await pagesBridge()?.versions?.(page.id).catch((e: unknown) => ({ ok: false as const, message: e instanceof Error ? e.message : String(e) }));
    if (!r) setState({ kind: 'failed', message: 'Versions are not available here.' });
    else setState(r.ok ? { kind: 'ready', versions: r.versions } : { kind: 'failed', message: r.message });
  }, [page.id]);
  useEffect(() => { void load(); }, [load]);
  const putBack = async (at: number) => {
    setBusy(at);
    // WHY stop: an unsaved change is in no version, and its retry would later overwrite what was just put back.
    if (await beforePutBack?.() === false) {
      afterPutBack?.(false);
      setBusy(null);
      setState({ kind: 'failed', message: 'Your latest changes are not saved yet, so nothing was put back.' });
      return;
    }
    const r = await pagesBridge()?.restoreVersion?.(page.id, at).catch((e: unknown) => ({ ok: false as const, message: e instanceof Error ? e.message : String(e) }));
    // WHY always called, even on failure: it lets the page save again.
    afterPutBack?.(!!r?.ok);
    setBusy(null);
    if (!r) setState({ kind: 'failed', message: 'Versions are not available here.' });
    else setState(r.ok ? { kind: 'ready', versions: r.versions } : { kind: 'failed', message: r.message });
  };
  const shown = state.kind === 'ready' ? state.versions.filter((v) => v.change !== null) : [];
  return (
    // WHY two boxes: the surface (its fill and edge) on the outside, the scroll and its edge fade inside, or the
    // fade would fade the surface's own edge too (scroll-mask.css).
    <div className="layer-surface absolute top-11 inset-x-2 z-40 rounded-lg select-none flex flex-col" data-page-popover="versions" role="dialog" aria-label={`Earlier versions of ${page.name}`}>
      <div className="scroll-mask overflow-y-auto min-h-0 p-1.5">
      <div className="flex items-center px-2 pt-1 pb-1.5">
        <span className="flex-1 text-xs font-medium text-fg-muted">Earlier versions</span>
      </div>
      <p className="px-2 pb-2 text-xs text-fg-muted">Putting one back keeps what you have now in this list.</p>
      <div className="flex items-center gap-2 px-2 py-2 rounded-md bg-inset">
        <div className="flex-1 min-w-0">
          <div className="text-sm text-fg">Now</div>
          <div className="text-xs text-fg-muted">What you see</div>
        </div>
      </div>
      {state.kind === 'loading' && <div className="px-2 py-2"><LoadingState what="versions" variant="inline" /></div>}
      {state.kind === 'failed' && <div className="p-2"><ErrorState message={state.message} onRetry={() => { void load(); }} /></div>}
      {state.kind === 'ready' && shown.length === 0 && (
        <p className="px-2 py-2 text-xs text-fg-muted">None yet. A version is saved before each message you send here.</p>
      )}
      {shown.map((v) => (
        <div key={v.at} className="flex items-center gap-2 px-2 py-2">
          <div className="flex-1 min-w-0">
            <div className="text-sm text-fg truncate">{v.label.startsWith('Before putting back') ? v.label : `Before “${v.label}”`}</div>
            <div className="text-xs text-fg-muted">{timeOf(v.at)} · {CHANGE_WORDS[v.change!]}</div>
          </div>
          <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => { void putBack(v.at); }}>
            {busy === v.at ? 'Putting back…' : 'Put back'}
          </Button>
        </div>
      ))}
      </div>
    </div>
  );
}

/** This page's chats, the one used last first; pick one to continue it. Names come from Resume's list. */
function PageChatsList({ page, chats, current, onPick, onClose }: { page: PageSummary; chats: PageAssistantChat[]; current: string | null; onPick: (c: PageAssistantChat) => void; onClose: () => void }) {
  useEscClose(true, onClose);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    let gone = false;
    void (async () => {
      const rows = await window.claude.session.browse().catch(() => []) as Array<{ sessionId: string; name?: string }>; // benign: no conversation list means no names to match; the chats still open
      if (!gone) setNames(new Map(rows.filter((r) => r.name).map((r) => [r.sessionId, r.name!])));
    })();
    return () => { gone = true; };
  }, []);
  return (
    <div className="layer-surface absolute top-11 inset-x-2 z-40 rounded-lg select-none flex flex-col" data-page-popover="chats" role="dialog" aria-label={`Earlier chats about ${page.name}`}>
      <div className="scroll-mask overflow-y-auto min-h-0 p-1.5">
      <div className="flex items-center px-2 pt-1 pb-1.5">
        <span className="flex-1 text-xs font-medium text-fg-muted">Chats about this page</span>
      </div>
      {chats.length === 0 && <p className="px-2 py-2 text-xs text-fg-muted">No other chats yet.</p>}
      {chats.map((c) => {
        const isCurrent = !!current && c.sessionId === current;
        const name = (c.conversationId && names.get(c.conversationId)) || 'New chat';
        return (
          <button key={c.conversationId ?? c.sessionId ?? c.startedAt} type="button" disabled={isCurrent}
            onClick={() => onPick(c)}
            className={`w-full flex items-center gap-2 px-2 py-2 rounded-md text-left ${isCurrent ? 'bg-inset' : 'hover:bg-inset'}`}>
            <span className="flex-1 min-w-0">
              <span className="block text-sm text-fg truncate">{name}</span>
              <span className="block text-xs text-fg-muted">{isCurrent ? 'Showing now' : timeOf(c.usedAt)}{!isCurrent && c.provider === 'native' && !c.live ? ' · Opens in the main window' : ''}</span>
            </span>
          </button>
        );
      })}
      </div>
    </div>
  );
}

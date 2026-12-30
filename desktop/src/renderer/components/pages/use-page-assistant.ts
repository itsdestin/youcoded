import { useSettingsArrived } from '../../state/settings-arrived';
// usePageAssistant — which chat a page's assistant shows, and starting, reopening and switching it (pages-finish
// step 3).
//
// Opening a page's chat shows, in order: its chat still running; else its last saved Claude Code or Antigravity
// chat, reopened; else a new chat. A page chat is an ordinary session (it is in the session strip and Resume), created with the
// page's id so main gives it the page's opening note and windows add it without switching to it.
//
// WHY a native chat that has ended is not reopened here: reopening a native conversation must ask which model
// to run it on (Destin's ruling, see App.handleResumeSession: never launch a binding nobody chose on this
// device), and that ask is the main window's. Earlier chats opens such a chat there instead.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PageAssistantChat, PageSummary } from '../../../shared/pages-types';
import { buildSessionCreateArgs } from '../../../shared/session-create-args';
import { RESUMING_CLAUDE, RESUMING_NATIVE } from '../../../shared/session-title';
import { runLeaseTakeoverGate } from '../../state/resume-lease-gate';
import { defaultRuntime, loadLastBinding, type Binding, type Runtime } from '../RuntimeBinding';
import { startingModel } from '../NewSessionForm';
import { claudeStatusNow, type CatalogRow, type ProviderRow } from '../model/availability';
import type { ModelChoice } from '../model/ModelPicker';
import { claudeUnavailableReason } from '../../../shared/claude-account-types';
import { getCapabilities } from '../../platform';
import { networkOnlineNow } from '../../hooks/useNetworkOnline';
import { pagesBridge as bridge } from './pages-bridge';
import { rowForChat } from '../../../shared/chat-identity';

export type PageAssistantStatus = 'idle' | 'starting' | 'ready' | 'failed';

const HELD_ELSEWHERE = 'This chat is open on another device. Start a new chat here, or close it there first.';
const NO_MODEL = 'Choose a model in Assistant settings first: new chats use the one you picked last.';
const START_FAILED = 'The chat could not be started.';
const CLAUDE_CANNOT: Record<string, string> = {
  'Claude Code not installed': 'Claude Code isn’t installed. Install it, or choose another model in Assistant settings.',
  'Needs a computer': 'Claude Code needs a computer. Choose another model in Assistant settings.',
  'Sign in to use': 'Claude Code isn’t signed in. Sign in, or choose another model in Assistant settings.',
};

type StartChoice = { runtime: Runtime; model?: string; binding: Binding | null } | { refused: string };

/** The model the new-chat form would open on: the saved default, else the runtime default; and where that is Claude
 *  and Claude cannot answer, another model that can. A model the person named is never swapped.
 *  WHY: a page chat read neither, so it opened Claude Code's terminal set-up for someone who had chosen another model. */
async function startChoice(defaults: { model?: string; startModel?: ModelChoice } | null | undefined): Promise<StartChoice> {
  const named = defaults?.startModel;
  if (named?.runtime === 'antigravity') return { runtime: 'antigravity', model: named.modelId, binding: null };
  if (named?.runtime === 'native') return { runtime: 'native', binding: { providerId: named.providerId, modelId: named.modelId } };
  const runtime = named ? 'claude' : defaultRuntime();
  if (runtime === 'antigravity') return { runtime, binding: null };
  if (runtime !== 'claude') return { runtime, binding: loadLastBinding() };
  const model = named?.alias ?? defaults?.model;
  const reason = claudeUnavailableReason(await claudeStatusNow());
  const online = networkOnlineNow();
  if (!named && (reason || !online) && getCapabilities().nativeSessions) {
    try {
      const [list, catalog] = await Promise.all([window.claude.providers.list(), window.claude.providers.catalog()]);
      if (Array.isArray(list) && Array.isArray(catalog)) {
        const providers = (list as ProviderRow[]).filter((p) => online || p.type === 'local-engine');
        const found = startingModel(providers, catalog as CatalogRow[], loadLastBinding());
        if (found) return { runtime: 'native', binding: { providerId: found.providerId, modelId: found.id } };
      }
    } catch { /* benign: no other model is known, so Claude's own answer below stands */ }
  }
  if (reason) return { refused: CLAUDE_CANNOT[reason] ?? reason };
  return { runtime: 'claude', model, binding: null };
}

/** The chat each page showed last, for this window's run: reopening a page's chat is instant, with no lookup. */
const shownChat = new Map<string, string>();

export function usePageAssistant(page: PageSummary | null) {
  const pageId = page?.id ?? null;
  const [sessionId, setSessionId] = useState<string | null>(() => (pageId ? shownChat.get(pageId) ?? null : null));
  const [status, setStatus] = useState<PageAssistantStatus>(() => (sessionId ? 'ready' : 'idle'));
  const [error, setError] = useState<string | null>(null);
  const [chats, setChats] = useState<PageAssistantChat[]>([]);
  // A slow start for page A must not land on page B: every async step checks it is still the same request.
  const epoch = useRef(0);
  /** The request now starting a chat, so a second open() does not start another. */
  const starting = useRef<{ page: string; epoch: number } | null>(null);

  // WHY during the render, not in an effect: PageHost opens the chat from an effect in the same commit, and it must
  // not read the last page's chat as this one's (that left the next page on "Starting the chat" for good).
  const [forPage, setForPage] = useState(pageId);
  if (forPage !== pageId) {
    const known = pageId ? shownChat.get(pageId) ?? null : null;
    setForPage(pageId);
    setSessionId(known);
    setStatus(known ? 'ready' : 'idle');
    setError(null);
    setChats([]);
  }
  useEffect(() => { epoch.current += 1; }, [pageId]);
  const pageRef = useRef(pageId);
  pageRef.current = pageId;
  /** The request whose chat list is on its way, so a second press does not start a second chat. */
  const listing = useRef(-1);

  const show = useCallback((id: string) => {
    if (pageId) shownChat.set(pageId, id);
    setSessionId(id);
    setStatus('ready');
    setError(null);
  }, [pageId]);

  const fail = useCallback((message: string) => { setStatus('failed'); setError(message); }, []);

  const refreshChats = useCallback(async (): Promise<PageAssistantChat[]> => {
    if (!pageId) return [];
    const list = (await bridge()?.assistantChats?.(pageId).catch(() => [])) ?? []; // benign: no chat list shows the empty state
    if (pageRef.current === pageId) setChats(list);
    return list;
  }, [pageId]);

  useSettingsArrived(['pageChats'], () => { void refreshChats(); });

  const startNew = useCallback(async () => {
    if (!pageId) return;
    const mine = ++epoch.current;
    starting.current = { page: pageId, epoch: mine };
    setStatus('starting');
    setError(null);
    try {
      const defaults = await window.claude.defaults?.get?.().catch(() => null); // benign: no saved defaults means the built-in defaults are used
      const choice = await startChoice(defaults);
      if (mine !== epoch.current) return;
      if ('refused' in choice) { fail(choice.refused); return; }
      const { runtime, binding } = choice;
      if (runtime === 'native' && !binding) { fail(NO_MODEL); return; }
      const info = await window.claude.session.create(buildSessionCreateArgs({
        name: 'New Session',
        // Main starts a new page chat in the page's project folder whatever is sent here.
        cwd: '',
        runtime,
        // Claude's alias or Antigravity's own model id; Antigravity with none picks its default.
        model: choice.model,
        // No switch here, so it asks as usual: the Settings unlock only offers the switch (#283).
        skipPermissions: false,
        binding,
        pageId,
      }));
      if (mine !== epoch.current) return;
      if (info && 'id' in info && info.id) show(info.id);
      else fail(START_FAILED);
    } catch (e) {
      if (mine === epoch.current) fail(e instanceof Error && e.message ? e.message : START_FAILED);
    }
  }, [pageId, show, fail]);

  /** Reopen a saved Claude Code or Antigravity chat of this page in the panel. */
  const resume = useCallback(async (chat: PageAssistantChat) => {
    if (!pageId || !chat.conversationId) return;
    const mine = ++epoch.current;
    starting.current = { page: pageId, epoch: mine };
    setStatus('starting');
    setError(null);
    let held = false;
    try {
      const info = await runLeaseTakeoverGate({
        claudeSessionId: chat.conversationId,
        // WHY never take over from here: moving a chat off another device is a decision the main window's
        // Resume asks about at full size; the panel says where the chat is and offers a new one instead.
        askTakeover: async () => { held = true; return false; },
        onWarn: () => {},
        open: () => window.claude.session.create(buildSessionCreateArgs({
          name: chat.provider === 'antigravity' ? RESUMING_NATIVE : RESUMING_CLAUDE,
          cwd: chat.cwd,
          runtime: chat.provider === 'antigravity' ? 'antigravity' : 'claude',
          skipPermissions: false,
          resumeSessionId: chat.conversationId,
          pageId,
        })),
      });
      if (mine !== epoch.current) return;
      if (info?.id) show(info.id);
      else fail(held ? HELD_ELSEWHERE : START_FAILED);
    } catch (e) {
      if (mine === epoch.current) fail(e instanceof Error && e.message ? e.message : START_FAILED);
    }
  }, [pageId, show, fail]);

  /** Show a chat picked from Earlier chats. A running one is shown at once; a saved Claude Code or Antigravity one
   *  is reopened here; a saved native one opens in the main window, which asks which model to run it on. */
  const openChat = useCallback(async (chat: PageAssistantChat) => {
    if (chat.live && chat.sessionId) { epoch.current += 1; show(chat.sessionId); return; }
    // AGY-SILENT-DEFAULT: only the built-in assistant needs a model asked for before reopening.
    if (chat.provider !== 'native') { await resume(chat); return; }
    const mine = epoch.current;
    const rows = await window.claude.session.browse().catch(() => []) as Array<{ sessionId: string; projectSlug?: string; projectPath?: string; provider?: string }>; // benign: no conversation list means nothing to match; a new chat is started instead
    if (mine !== epoch.current) return;
    const row = rowForChat(rows, chat.conversationId);
    if (row?.projectSlug && row.projectPath) {
      window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: {
        claudeSessionId: row.sessionId, projectSlug: row.projectSlug, projectPath: row.projectPath, provider: row.provider,
      } }));
    } else fail('This chat could not be found.');
  }, [show, resume, fail]);

  /** Open the page's chat: the one still running, else its last saved Claude Code or Antigravity one, else a new one. */
  const open = useCallback(async () => {
    // Read from the page's own record, not this render's state: just after a page switch that is still the last page's.
    if (!pageId || shownChat.has(pageId)) return;
    if (status === 'starting' && starting.current?.page === pageId && starting.current.epoch === epoch.current) return;
    const mine = epoch.current;
    if (listing.current === mine) return;
    listing.current = mine;
    const list = await refreshChats();
    // The page was left (or another chat asked for) while the list was on its way.
    if (mine !== epoch.current) return;
    listing.current = -1;
    const live = list.find((c) => c.live && c.sessionId);
    if (live?.sessionId) { show(live.sessionId); return; }
    const last = list[0];
    // AGY-SILENT-DEFAULT: as above.
    if (last?.conversationId && last.provider !== 'native') { await resume(last); return; }
    await startNew();
  }, [pageId, status, refreshChats, show, resume, startNew]);

  /** The chat shown was closed (its tab, or it ended): the next open finds the page's chats again. */
  const forget = useCallback((id: string) => {
    if (pageId && shownChat.get(pageId) === id) shownChat.delete(pageId);
    setSessionId((cur) => (cur === id ? null : cur));
    setStatus((s) => (s === 'ready' ? 'idle' : s));
  }, [pageId]);

  return { sessionId, status, error, chats, refreshChats, open, startNew, openChat, forget };
}

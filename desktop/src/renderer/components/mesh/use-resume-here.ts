// use-resume-here.ts — a tab of a chat gives way to another tab of the SAME chat that this window starts itself: "Continue here"
// from a watched chat (youcoded:resume-here) and the switch once a project finished copying (youcoded:switch-tab). The unsent
// text goes to the new tab's own box, never into whatever box is on screen.
import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type RefObject } from 'react';
import type { SessionRegistry } from '../../hooks/useSessionRegistry';
import type { ChatAction } from '../../state/chat-types';
import type { useChatStore } from '../../state/chat-context';
import type { InputBarHandle } from '../InputBar';
import { isWatchedChat } from '../../state/watch-state';
import { setOwnedTabs } from '../../state/owned-tabs';
import { clearRecoveryDraft } from '../../state/draft-recovery';
import { writeComposerDraft } from '../composer-draft-recovery';
import { isClaudeCode } from '../../../shared/session-capabilities';
import { meshKindOf } from '../../../shared/mesh-chat-kind';
import { noteCarried } from './start-failed';
import { keepDraftForReplace, planStashDelivery } from './project-copy-switch';
import { tabRunsChat } from '../../../shared/chat-identity';

interface Deps {
  registry: SessionRegistry;
  dispatch: Dispatch<ChatAction>;
  chatStore: ReturnType<typeof useChatStore>;
  sessions: ReadonlyArray<{ id: string; provider?: string; resumeSessionId?: string; chatId?: string }>;
  inputBarRef: RefObject<InputBarHandle | null>;
  openSessionIdRef: MutableRefObject<string | null>;
  setSessionId: (id: string) => void;
}

export function useResumeHere({ registry, dispatch, chatStore, sessions, inputBarRef, openSessionIdRef, setSessionId }: Deps) {
  // App fills these once the functions exist: the Resume list's own call, and the adoption of a chat started elsewhere in the window.
  const resumeRef = useRef<((...a: any[]) => Promise<boolean>) | null>(null);
  const adoptRef = useRef<(info: any) => void>(() => {});
  /** Which tab each conversation last opened in (resuming one that is already open answers with that same tab). */
  const resumedTabs = useRef(new Map<string, string>());
  const switchStashRef = useRef(new Map<string, { text: string; attachments: string[]; oldId: string; restoreTo: string | null }>());
  // "Continue here": the new tab takes the watched tab's place at once, showing its history. The watched tab is only unlisted
  // until the program is up, so it can come back.
  const replacingRef = useRef<{ chat: string; old: string; to?: string } | null>(null);
  const [replaced, setReplaced] = useState<{ old: string; to: string } | null>(null);
  const takePlaceOf = useCallback((info: any) => {
    const r = replacingRef.current;
    if (!r || !tabRunsChat(info, r.chat) || info.id === r.old || info.id === r.to) return;
    r.to = info.id;
    dispatch({ type: 'SESSION_STATE_MOVE', from: r.old, to: info.id, keep: true });
    const ids = registry.get().sessions.map((s: any) => s.id);
    const from = ids.indexOf(info.id), to = ids.indexOf(r.old);
    if (from >= 0 && to >= 0) registry.dispatch({ type: 'reorder', from, to });
    setReplaced({ old: r.old, to: info.id });
  }, [dispatch, registry]);

  // WHY its own event and not youcoded:resume-session: the strip must be told whether the local chat started, and must close the
  // watched copy only after it did. A failed resume leaves the watched copy as the person's only view of the chat; destroying a
  // watched id just closes the watch, and without userClose tells no other device anything.
  useEffect(() => {
    const onResumeHere = (e: Event) => {
      const d = (e as CustomEvent).detail as {
        claudeSessionId?: string; projectSlug?: string; projectPath?: string; provider?: string; model?: string; binding?: { providerId: string; modelId: string };
        replaceSessionId?: string; onResult?: (started: boolean) => void;
      };
      if (!d?.claudeSessionId || !d.projectSlug || !d.projectPath) { d?.onResult?.(false); return; }
      // WHY the typed-but-unsent text is kept BEFORE the watched tab closes (two-computer run 5): the new tab is a different tab, so the text used to be lost. It rides the same stash as the no-files switch and reaches the new tab's own box.
      const chat = `${meshKindOf(d.provider)}:${d.claudeSessionId}`;
      let kept = false;
      let carriedWords: { text: string; paths: string[] } | null = null;
      // WHY read before the start: what "Continue here" replaces is usually a view of another device, and main drops the view as soon as the chat runs here, when a built-in chat's id means the new session
      const replaces = d.replaceSessionId && isWatchedChat(d.replaceSessionId) ? 'view' as const : 'running' as const;
      if (d.replaceSessionId) {
        const draft = inputBarRef.current?.readDraftPayload(d.replaceSessionId, replaces === 'view') ?? { text: '', attachments: [] };
        kept = keepDraftForReplace(switchStashRef.current, chat, draft, d.replaceSessionId, openSessionIdRef.current);
        if (kept) { writeComposerDraft(`composer:switch:${chat}`, draft); carriedWords = { text: draft.text, paths: draft.attachments }; }
      }
      // a resume that did not start leaves the watched tab (and its box) as it was: nothing stays kept
      const unkeep = () => { if (kept) { switchStashRef.current.delete(chat); clearRecoveryDraft(`composer:switch:${chat}`); } };
      const start = () => resumeRef.current!(d.claudeSessionId!, d.projectSlug!, d.projectPath!, d.model, undefined, undefined, d.provider, d.binding);
      // WHY waited for: a program that exits at once takes its new tab with it, and the watched tab is where that is said
      const exitedAtOnce = async () => {
        const ack = await window.claude.mesh?.continueHere?.({ chatId: chat, startedSession: d.claudeSessionId! }).catch(() => undefined /* benign: not known = treated as up */);
        return !!ack && !ack.ok && !!ack.failure.here;
      };
      replacingRef.current = replaces === 'view' && d.replaceSessionId ? { chat: d.claudeSessionId!, old: d.replaceSessionId } : null;
      const settled = () => { replacingRef.current = null; setReplaced(null); };
      void start().then(async (first) => {
        let started = first;
        // WHY the tab is kept when the resume answered with it: the conversation already runs there, and closing it would close the only view of the chat
        const same = resumedTabs.current.get(d.claudeSessionId!) === d.replaceSessionId;
        let exited = false;
        if (started && d.replaceSessionId && !same) {
          exited = await exitedAtOnce();
          // once more by itself: what may pass does; the first program has ended, so there are never two
          if (exited) { started = await start(); exited = !started || await exitedAtOnce(); }
        }
        if (started && d.replaceSessionId && !same && !exited) void window.claude.session.destroy(d.replaceSessionId, { only: replaces }); else unkeep();
        if (exited) { setSessionId(d.replaceSessionId!); carriedWords = null; }
        if (same) carriedWords = null;
        // WHY noted: if the program exits at once, the new tab goes and the carried words would go with it (mesh/confirm-started.ts puts them back)
        if (started && carriedWords) noteCarried(d.claudeSessionId!, carriedWords);
        settled();
        d.onResult?.(started && !exited);
      }, () => { settled(); unkeep(); d.onResult?.(false); });
    };
    window.addEventListener('youcoded:resume-here', onResumeHere);
    return () => window.removeEventListener('youcoded:resume-here', onResumeHere);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- every value read is a ref or a stable setter

  // A chat whose project just finished copying switches from its restricted tab to a full one (project-copy-switch.ts holds the
  // steps and why they are ordered so).
  useEffect(() => {
    const onSwitch = (e: Event) => {
      const d = (e as CustomEvent).detail as { chat: string; oldId: string; claudeSessionId: string; projectSlug: string; projectPath: string; provider?: string; model?: string; onResult: (o: import('./project-copy-switch').SwapOutcome) => void };
      let newTabId: string | null = null;
      void import('./project-copy-switch').then(({ swapTab, tabBusy, reopenRestrictedChat }) => swapTab({
        chat: d.chat, oldId: d.oldId,
        // the chat state and the box are read straight from this window's refs: nothing is awaited between this check and the close
        busy: (id) => tabBusy(chatStore.getState().get(id)) || inputBarRef.current?.hasUnsettledAttachments(id) === true,
        readDraft: (id) => inputBarRef.current?.readDraftPayload(id) ?? { text: '', attachments: [] },
        stash: (chat, draft, oldId) => {
          // WHY saved before the close: if everything after fails, the text is still on disk and comes back with the reopened chat
          writeComposerDraft(`composer:switch:${chat}`, draft);
          const cur = openSessionIdRef.current;
          switchStashRef.current.set(chat, { ...draft, oldId, restoreTo: cur !== oldId ? cur : null });
        },
        destroy: (id) => window.claude.session.destroy(id, { only: 'running' }),
        // the new chat is "started" once Claude Code ran its first hook (its folder-trust question is behind it); gone or destroyed first = it was declined
        started: async () => {
          for (;;) {
            const l = (await window.claude.session.list()) as Array<{ id: string; provider?: string; resumeSessionId?: string; chatId?: string; awaitingStart?: boolean; status?: string }>;
            const t = l.find((x) => x.id !== d.oldId && isClaudeCode(x.provider) && tabRunsChat(x, d.chat));
            if (!t || t.status === 'destroyed') return false;
            newTabId = t.id;
            if (!t.awaitingStart) return true;
            await new Promise((r) => setTimeout(r, 1000));
          }
        },
        discardNew: async () => { if (newTabId) await window.claude.session.destroy(newTabId, { only: 'running' }); },
        resume: () => resumeRef.current!(d.claudeSessionId, d.projectSlug, d.projectPath, d.model, undefined, undefined, d.provider),
        // WHY restricted + started (R5, live: a declined folder question ended the chat for good): with the project here, a plain call only says where to resume; `restricted` makes the engine start the chat again WITHOUT the project, and only a real start counts as put back
        reopenRestricted: (chat) => reopenRestrictedChat(chat, window.claude.mesh as never, (c) => void import('./project-copy-actions').then((m) => m.showChatHere(c))),
      })).then(d.onResult, () => d.onResult('failed-lost'));
    };
    // Show the chat the engine started when the window never took it up (no tab was open to hang it on).
    const onShow = (e: Event) => { const info = (e as CustomEvent).detail?.info; if (info?.id) adoptRef.current(info); };
    window.addEventListener('youcoded:show-chat', onShow);
    window.addEventListener('youcoded:switch-tab', onSwitch);
    return () => { window.removeEventListener('youcoded:switch-tab', onSwitch); window.removeEventListener('youcoded:show-chat', onShow); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- as above

  // Deliver a kept text (and keep the person where they were) once a tab of the chat exists again.
  useEffect(() => {
    setOwnedTabs(sessions.map((s) => s.id));
    for (const step of planStashDelivery(switchStashRef.current, sessions)) {
      switchStashRef.current.delete(step.chat);
      clearRecoveryDraft(`composer:switch:${step.chat}`);
      if (step.text.trim() !== '' || step.attachments.length > 0) registry.dispatch({ type: 'patch', id: step.tabId, patch: { initialInput: step.text, initialAttachments: step.attachments } });
      // A tab that was not on screen must not take the screen when its replacement appears.
      if (step.restoreTo) setSessionId(step.restoreTo);
    }
  }, [sessions]); // eslint-disable-line react-hooks/exhaustive-deps

  return { resumeRef, adoptRef, resumedTabs, takePlaceOf, replaced };
}

// ProjectCopySwitcher.tsx — draws nothing. It follows the engine's copy events for the whole window and, when a copy is done, runs the chat's switch to full abilities (project-copy-switch.ts).
// WHY a component (and not a function in the shell): it needs the chat store (is a reply being written, is a message waiting) and must live as long as the window, whichever tab is showing.
import { useEffect, useMemo } from 'react';
import { useChatStore } from '../../state/chat-context';
import { allCopies, ensureCopyFeed, useCopyVersion } from '../../state/project-copy';
import { ownsTab } from '../../state/owned-tabs';
import { installSwitchDeps, runSwitch, tabBusy, type SwapOutcome, type SwitchDeps } from './project-copy-switch';
import { listTabs } from './session-chat';
import { claudeAliasForModelId } from '../../../shared/model-ids';

/** Ask App (the window that holds the tabs) to swap the restricted tab for a full one; it answers how that ended. */
function swapInApp(a: { chat: string; claudeSessionId: string; target: { projectSlug: string; projectPath: string; provider: 'claude' | 'native'; model: string | null }; oldId: string }): Promise<SwapOutcome> {
  return new Promise((resolve) => {
    window.dispatchEvent(new CustomEvent('youcoded:switch-tab', { detail: {
      chat: a.chat, oldId: a.oldId, claudeSessionId: a.claudeSessionId, projectSlug: a.target.projectSlug, projectPath: a.target.projectPath, provider: a.target.provider,
      // the chat's own last model, as the Resume list passes it (a Claude Code alias); undefined = main reopens it on its own
      model: a.target.provider === 'claude' && a.target.model ? (claudeAliasForModelId(a.target.model) ?? undefined) : undefined, onResult: resolve,
    } }));
  });
}

export default function ProjectCopySwitcher() {
  const store = useChatStore();
  useEffect(() => { ensureCopyFeed(); }, []);
  const deps = useMemo<SwitchDeps>(() => ({
    tabs: listTabs,
    owns: ownsTab,
    busy: (id) => tabBusy(store.getSession(id)),
    watch: (id, cb) => store.subscribeSession(id, cb),
    continueInfo: (chat) => window.claude.mesh!.continueHere({ chatId: chat }),
    swap: swapInApp,
    noteSwitched: () => {
      // benign: a visiting browser's shim refuses this call, and the log line is only a proof aid; nothing to report
      void Promise.resolve(window.claude.mesh?.noteSwitched?.()).catch(() => undefined);
    },
  }), [store]);
  useEffect(() => { installSwitchDeps(deps); return () => installSwitchDeps(null); }, [deps]);
  const v = useCopyVersion();
  useEffect(() => {
    for (const c of allCopies()) if (c.phase === 'done' && c.switching === 'waiting-reply') void runSwitch(c.chat, deps);
  }, [v, deps]);
  return null;
}

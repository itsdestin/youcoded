// ProjectCopySwitcher.tsx — draws nothing. It follows the engine's copy events for the whole window and, when a copy is done, runs the chat's switch to full abilities (project-copy-switch.ts).
// WHY a component (and not a function in the shell): it needs the chat store (is a reply being written, is a message waiting) and must live as long as the window, whichever tab is showing.
import { useEffect, useMemo } from 'react';
import { useChatStore } from '../../state/chat-context';
import { allCopies, ensureCopyFeed, useCopyVersion } from '../../state/project-copy';
import { installSwitchDeps, runSwitch, type SwitchDeps } from './project-copy-switch';
import { listTabs } from './session-chat';
import { resumeHere } from './MoveChat';

export default function ProjectCopySwitcher() {
  const store = useChatStore();
  useEffect(() => { ensureCopyFeed(); }, []);
  const deps = useMemo<SwitchDeps>(() => ({
    tabs: listTabs,
    // a reply is being written, or a message of the person's is waiting to be sent: either way the tab is NOT idle
    busy: (id) => { const s = store.getSession(id); return !!s.isThinking || s.queuedMessages.length > 0; },
    watch: (id, cb) => store.subscribeSession(id, cb),
    continueInfo: (chat) => window.claude.mesh!.continueHere({ chatId: chat }),
    resume: ({ claudeSessionId, target, switchFrom }) => resumeHere(claudeSessionId, target, switchFrom, true),
  }), [store]);
  useEffect(() => { installSwitchDeps(deps); return () => installSwitchDeps(null); }, [deps]);
  const v = useCopyVersion();
  useEffect(() => {
    for (const c of allCopies()) if (c.phase === 'done' && c.switching === 'waiting-reply') void runSwitch(c.chat, deps);
  }, [v, deps]);
  return null;
}

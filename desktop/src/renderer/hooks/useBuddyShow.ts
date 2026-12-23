// The main window's side of a buddy button whose screen lives here (main/ipc/buddy.ts sends `_BUDDY_SHOW`).
import { useCallback, useEffect, useState } from 'react';
import { requestOpenRouterKeyBox } from '../openrouter-key-request';
import type { BuddyShowRequest } from '../../shared/types';
import { openModelSettings } from '../components/model/ChooseHowPowered';
import { SPECIALIST_SETTINGS_EVENT } from '../components/SpecialistModelUnavailable';
import { showOtherAgents } from '../components/linked-agents-nav';
import { OPEN_ASSISTANTS_EVENT, requestAssistantEdit } from '../components/open-assistants';

interface Target {
  sessionId: string | null;
  /** Is that chat one of this window's? */
  has: (sessionId: string) => boolean;
  openResume: () => void;
  openModelPicker: () => void;
  openTerminal: (sessionId: string) => void;
}

export function useBuddyShow({ sessionId, has, openResume, openModelPicker, openTerminal }: Target): (request: BuddyShowRequest) => void {
  const [pending, setPending] = useState<BuddyShowRequest | null>(null);
  useEffect(() => {
    if (!pending) return;
    const theirs = pending.sessionId;
    // WHY wait in an effect: main switches this window to the buddy's chat first, and App closes the model picker on
    // every switch. An effect declared after that one opens it for the right chat.
    if (theirs && theirs !== sessionId && has(theirs)) return;
    setPending(null);
    if (pending.show === 'resume') openResume();
    else if (pending.show === 'providers') {
      if (pending.keyBox) requestOpenRouterKeyBox();
      window.dispatchEvent(new CustomEvent('youcoded:open-model-providers'));
    } else if (pending.show === 'local-models') {
      openModelSettings('local');
    } else if (pending.show === 'specialists') {
      window.dispatchEvent(new CustomEvent(SPECIALIST_SETTINGS_EVENT));
    } else if (pending.show === 'agents') {
      showOtherAgents();
    } else if (pending.show === 'assistants') {
      if (pending.assistant) requestAssistantEdit(pending.assistant);
      window.dispatchEvent(new CustomEvent(OPEN_ASSISTANTS_EVENT));
    // A chat another window owns is not on screen here: a picker would change the wrong one.
    } else if (pending.show === 'terminal') {
      const chat = theirs ?? sessionId;
      if (chat && has(chat)) openTerminal(chat);
    } else if (!theirs || theirs === sessionId) openModelPicker();
  }, [pending, sessionId, has, openResume, openModelPicker, openTerminal]);
  return useCallback((request: BuddyShowRequest) => setPending(request), []);
}

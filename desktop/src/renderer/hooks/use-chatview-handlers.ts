// The props App hands every <ChatView>, as STABLE references: ChatView is memoised, and an inline arrow
// at the call site redraws every open chat on each session switch.
// Guards: ast-grep `app-chatview-props-are-stable`; tests/chatview-skips-uninvolved-sessions.
import { useMemo } from 'react';
import type { createConversationQueueActions } from '../state/conversation-queue-actions';

interface Setters {
  setProvidersAutoOpen: (open: boolean | 'local') => void;
  setSettingsOpen: (open: boolean) => void;
  setModelPickerOpen: (open: boolean) => void;
  queueActions: ReturnType<typeof createConversationQueueActions>;
}

export function useChatViewHandlers({ setProvidersAutoOpen, setSettingsOpen, setModelPickerOpen, queueActions }: Setters) {
  // State setters and queueActions are stable, so this object is built once per App mount.
  return useMemo(() => ({
    accountLinks: true,
    // Provider-config error bubble: Settings, straight to the page the error names. Compared, not passed
    // through: a card button hands over its click event.
    onOpenProviderSettings: (page?: unknown) => { setProvidersAutoOpen(page === 'local' ? 'local' : true); setSettingsOpen(true); },
    // Plan-limit card: the same picker the status-bar chip opens.
    onSwitchProviders: () => setModelPickerOpen(true),
    onCancelQueued: queueActions.cancel,
    onEditQueued: queueActions.edit,
    onSendQueuedNow: queueActions.sendNow,
  }), [setProvidersAutoOpen, setSettingsOpen, setModelPickerOpen, queueActions]);
}

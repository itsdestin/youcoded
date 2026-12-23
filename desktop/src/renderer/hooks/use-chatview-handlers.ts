// The props App hands every <ChatView>, as STABLE references: ChatView is memoised, and an inline arrow
// at the call site redraws every open chat on each session switch.
// Guards: ast-grep `app-chatview-props-are-stable`; tests/chatview-skips-uninvolved-sessions.
import { useMemo } from 'react';
import type { createConversationQueueActions } from '../state/conversation-queue-actions';
import { deviceNoun } from '../platform';

interface Setters {
  setProvidersAutoOpen: (open: boolean) => void;
  setAssistantPageAutoOpen: (page: 'local') => void;
  setSettingsOpen: (open: boolean) => void;
  setModelPickerOpen: (open: boolean) => void;
  queueActions: ReturnType<typeof createConversationQueueActions>;
  firstPages: { retry: (id: string) => unknown };
}

export function useChatViewHandlers({ setProvidersAutoOpen, setAssistantPageAutoOpen, setSettingsOpen, setModelPickerOpen, queueActions, firstPages }: Setters) {
  // State setters and queueActions are stable, so this object is built once per App mount.
  return useMemo(() => ({
    accountLinks: true,
    // Provider-config error bubble: Settings, straight to Model Providers.
    // The phone has no Local models page.
    onOpenProviderSettings: (page?: 'local') => {
      if (page === 'local' && deviceNoun() !== 'phone') setAssistantPageAutoOpen('local'); else setProvidersAutoOpen(true);
      setSettingsOpen(true);
    },
    // Plan-limit card: the same picker the status-bar chip opens.
    onSwitchProviders: () => setModelPickerOpen(true),
    onRetryHistory: (id: string) => { void firstPages.retry(id); },
    onCancelQueued: queueActions.cancel,
    onEditQueued: queueActions.edit,
    onSendQueuedNow: queueActions.sendNow,
  }), [setProvidersAutoOpen, setAssistantPageAutoOpen, setSettingsOpen, setModelPickerOpen, queueActions, firstPages]);
}

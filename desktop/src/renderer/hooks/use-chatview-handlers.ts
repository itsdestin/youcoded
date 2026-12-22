// The props App hands every <ChatView>, as STABLE references: ChatView is memoised, and an inline arrow
// at the call site redraws every open chat on each session switch.
// Guards: ast-grep `app-chatview-props-are-stable`; tests/chatview-skips-uninvolved-sessions.
import { useMemo } from 'react';
import type { createConversationQueueActions } from '../state/conversation-queue-actions';

interface Setters {
  setProvidersAutoOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setModelPickerOpen: (open: boolean) => void;
  queueActions: ReturnType<typeof createConversationQueueActions>;
  removeSessionLocally: (id: string) => void;
  setResumeRequested: (open: boolean) => void;
  firstPages: { retry: (id: string) => unknown };
}

export function useChatViewHandlers({ setProvidersAutoOpen, setSettingsOpen, setModelPickerOpen, queueActions, removeSessionLocally, setResumeRequested, firstPages }: Setters) {
  // State setters and queueActions are stable, so this object is built once per App mount.
  return useMemo(() => ({
    accountLinks: true,
    // Provider-config error bubble: Settings, straight to Model Providers.
    onOpenProviderSettings: () => { setProvidersAutoOpen(true); setSettingsOpen(true); },
    // Plan-limit card: the same picker the status-bar chip opens.
    onSwitchProviders: () => setModelPickerOpen(true),
    // The crash notice's button: the dead tab goes and the past chats open. Never automatic, so a crash cannot loop.
    onResumeEnded: (id: string) => { removeSessionLocally(id); setResumeRequested(true); },
    onRetryHistory: (id: string) => { void firstPages.retry(id); },
    onCancelQueued: queueActions.cancel,
    onEditQueued: queueActions.edit,
    onSendQueuedNow: queueActions.sendNow,
  }), [setProvidersAutoOpen, setSettingsOpen, setModelPickerOpen, queueActions, removeSessionLocally, setResumeRequested, firstPages]);
}

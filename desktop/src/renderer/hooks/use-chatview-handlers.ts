// The callbacks App hands every <ChatView>, as STABLE references.
//
// WHY this file exists (2026-09-18): they were inline arrows on the element, so
// every ChatView got "new" props on every App render and none could ever skip
// one — and App renders on every session switch. Each open conversation then
// re-walked its whole timeline inside the click, before the first frame of the
// switch could paint. Destin: "the switch still lags a second behind me clicking
// a different session name. and clicking a bunch back-and-forth seems to freeze
// up a smidge". ChatView is memoised now; an inline arrow at the call site
// undoes it for every open tab at once.
//
// Guards: ast-grep `app-chatview-props-are-stable` (no inline function on
// <ChatView> in App.tsx); tests/chatview-skips-uninvolved-sessions.test.tsx.
import { useMemo } from 'react';
import { CHATGPT_MANAGE_USAGE_LINK, CHATGPT_UPGRADE_URL } from '../../shared/chatgpt-types';
import { OPENROUTER_CREDITS_URL } from '../../shared/provider-types';
import type { createConversationQueueActions } from '../state/conversation-queue-actions';

type ConversationQueueActions = ReturnType<typeof createConversationQueueActions>;

interface Setters {
  setProvidersAutoOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setModelPickerOpen: (open: boolean) => void;
  queueActions: ConversationQueueActions;
}

export function useChatViewHandlers({ setProvidersAutoOpen, setSettingsOpen, setModelPickerOpen, queueActions }: Setters) {
  // State setters and queueActions are stable, so this object is built once per App mount.
  return useMemo(() => ({
    // Provider-config error bubble: Settings, straight to Model Providers.
    onOpenProviderSettings: () => { setProvidersAutoOpen(true); setSettingsOpen(true); },
    // Plan-limit card: the same picker the status-bar chip opens.
    onSwitchProviders: () => setModelPickerOpen(true),
    // Plan-limit and credit cards open the provider's own page: there is no purchase API.
    onUpgradePlan: () => { void window.claude.shell.openExternal(CHATGPT_UPGRADE_URL); },
    onManageUsage: () => { void window.claude.shell.openExternal(CHATGPT_MANAGE_USAGE_LINK); },
    onAddCredit: () => { void window.claude.shell.openExternal(OPENROUTER_CREDITS_URL); },
    onCancelQueued: queueActions.cancel,
    onEditQueued: queueActions.edit,
    onSendQueuedNow: queueActions.sendNow,
  }), [setProvidersAutoOpen, setSettingsOpen, setModelPickerOpen, queueActions]);
}

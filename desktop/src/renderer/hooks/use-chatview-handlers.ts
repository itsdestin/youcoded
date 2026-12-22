// The callbacks App hands every <ChatView>, as STABLE references: ChatView is memoised, and an
// inline arrow at the call site redraws every open chat on each session switch.
// Guards: ast-grep `app-chatview-props-are-stable`; tests/chatview-skips-uninvolved-sessions.
import { useMemo } from 'react';

interface Setters {
  setProvidersAutoOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setModelPickerOpen: (open: boolean) => void;
}

export interface ChatViewHandlers {
  /** Provider-config error bubble → open Settings straight to the Model
   *  Providers section so the key can be fixed. */
  openProviderSettings: () => void;
  /** Plan-limit card (review round 2, P-9): Switch providers opens the same
   *  picker the status-bar chip opens. */
  switchProviders: () => void;
}

export function useChatViewHandlers({ setProvidersAutoOpen, setSettingsOpen, setModelPickerOpen }: Setters): ChatViewHandlers {
  // React state setters are stable, so this object is built once per App mount.
  return useMemo(() => ({
    openProviderSettings: () => { setProvidersAutoOpen(true); setSettingsOpen(true); },
    switchProviders: () => setModelPickerOpen(true),
  }), [setProvidersAutoOpen, setSettingsOpen, setModelPickerOpen]);
}

// The notice for a refused send, shown in that chat's own strip (no floating toast for other chats), with a way to the
// thing in the way: "Show card", or "Open terminal" when only Claude Code's screen blocks.
import type { ChatNotice } from '../state/chat-notice-store';
import { pendingInteractionRefusalCopy, type SendBlockKind, type screenInputBlock } from '../state/pty-input-gate';
import { focusChatCard, type CardRef } from './focus-chat-card';

/** The caller adds `stillTrue`. */
export function blockedSendNotice(
  block: { kind: SendBlockKind; screen?: ReturnType<typeof screenInputBlock> },
  /** null when only the screen blocks. */
  card: CardRef | null,
  io: { dismiss: () => void; openTerminal: () => void; retry?: () => void },
): Omit<ChatNotice, 'stillTrue'> {
  const retry = io.retry;
  const forward = card && block.kind !== 'screen'
    // Folded out of view: the menu is live in the terminal too.
    ? { label: 'Show card', onClick: () => { io.dismiss(); if (!focusChatCard(card)) io.openTerminal(); } }
    : { label: 'Open terminal', onClick: () => { io.dismiss(); io.openTerminal(); } };
  return {
    key: 'held',
    tone: 'warn',
    leave: 'resolved',
    text: pendingInteractionRefusalCopy(block.kind, block.screen),
    // "Send anyway" is the one filled button when there is a retry.
    actions: retry
      ? [forward, { label: 'Send anyway', primary: true, onClick: () => { io.dismiss(); retry(); } }]
      : [{ ...forward, primary: true }],
  };
}

// Copy for the conversation-lease takeover dialog, pinned by
// tests/takeover-dialog-copy.test.ts. Raw strings: App.tsx splits `lead` on the
// device name to bold it.
export type TakeoverDialogPhase = 'confirm' | 'force' | 'undeliverable' | 'claim-denied';

// Never promise exclusive offline ownership, or confuse a claim with fresh messages.
export const HANDOFF_EXPLANATION = 'When you resume a conversation another computer is using, YouCoded asks it to stop and hand it over. Recent messages may still be syncing. If the handoff cannot be confirmed, you can still try to open it; conflicting updates may be kept as separate copies rather than combined. Live handoff works between computers, not in the phone app.';

export interface TakeoverDialogCopy {
  // First paragraph. Always present.
  lead: string;
  // Second paragraph — the "you can still take over, here's the tradeoff"
  // explainer. Absent for 'confirm', which is a single-paragraph ask.
  consequence?: string;
}

export function takeoverDialogCopy(phase: TakeoverDialogPhase, device: string): TakeoverDialogCopy {
  switch (phase) {
    case 'confirm':
      return { lead: `This conversation is active on ${device} — take over here?` };
    case 'claim-denied':
      // Denial proves the holder, not that the conversation moved. Retry or leave.
      return { lead: `This conversation is now active on ${device}.` };
    case 'undeliverable':
      // The other device was never asked: don't blame it for not responding.
      return {
        lead: `This conversation is open on ${device}, and that device can't be reached right now.`,
        consequence: `You can still take over. When ${device} reconnects it will stop and save on its own — but anything it writes before then is kept as a separate copy, not added to this conversation.`,
      };
    case 'force':
      return {
        // A timeout can't tell "no reply" from "finished too late": claim only no confirmation.
        lead: `We couldn't confirm that ${device} handed off this conversation. It may be offline or busy.`,
        consequence: `You can still take over. When ${device} catches up it will stop and save on its own — but anything it writes before then is kept as a separate copy, not added to this conversation.`,
      };
  }
}

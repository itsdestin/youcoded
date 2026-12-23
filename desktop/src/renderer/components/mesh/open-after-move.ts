// open-after-move.ts — show a chat on the device it just moved to. Shared by the Move popup (MoveChat.tsx) and by a hand-back after a failed start (start-failed.ts), which both have to wait for the other device to be ready.

/** How many times the window asks "is the chat on the other device yet?" before it says so: the other device's claim reaches this one a moment after its answer. */
const OPEN_TRIES = 12;
const OPEN_GAP_MS = 1500;
// WHY copy-not-here-yet too (Y3): the other device's copy can be announced a moment after the move; giving up on that first answer lost the person's only view of the chat
const NOT_YET = new Set(['runs-here', 'no-such-chat', 'host-offline', 'not-hosted', 'gone', 'closed', 'copy-not-here-yet']);

export interface OpenAfterMoveDeps {
  openChat: (chatId: string) => Promise<{ ok: true; sessionId?: string } | { ok: false; reason: string }>;
  tries?: number;
  gapMs?: number;
  /** The person no longer wants it (they started another move, or cancelled). */
  cancelled?: () => boolean;
}
export async function openAfterMove(d: OpenAfterMoveDeps, chatId: string): Promise<{ sessionId?: string; /** a tab of the chat was already there */ alreadyShown?: true } | false | 'cancelled'> {
  for (let i = 0; i < (d.tries ?? OPEN_TRIES); i++) {
    if (d.cancelled?.()) return 'cancelled';   // WHY checked before every try (review): up to 18 s of retries must not open a tab the person no longer wants
    let r: { ok: true; sessionId?: string } | { ok: false; reason: string };
    try { r = await d.openChat(chatId); } catch { return false; }
    if (r.ok) return { sessionId: r.sessionId };
    // WHY a success: a tab of the chat is already there (the app's own open after a hand-over got there first: both computers pressed at once)
    if (r.reason === 'id-clash') return { alreadyShown: true };
    // the engine's list still names the old device for a moment: ask again (these words mean "not there yet").
    // WHY the other three (live bug: after Move to another device this window was left EMPTY, because the old chat was already ended): the new device may still be starting the chat, so it answers 'host-offline' / 'not-hosted' / 'gone' for a few seconds; giving up on the first of those lost the person's only view.
    if (!NOT_YET.has(r.reason)) return false;
    await new Promise((res) => setTimeout(res, d.gapMs ?? OPEN_GAP_MS));
  }
  return d.cancelled?.() ? 'cancelled' : false;
}

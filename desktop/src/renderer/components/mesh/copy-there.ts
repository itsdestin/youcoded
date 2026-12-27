// A copy running on the device a chat is about to move to: its progress is drawn on this tab's strip, through the same store a copy onto this device uses.
import { beginCopy, bindCopySession, getCopy, noteCopyEvent, noteCopyThere, rememberCopyMeta, setSwitching } from '../../state/project-copy';

/** Resolves true once every file is there, false when the copy stopped or failed (the strip then says why). The chat does not move on a false. */
export async function followCopyThere(a: { chat: string; to: string; name: string; sessionId: string; pollMs?: number }): Promise<boolean> {
  rememberCopyMeta(a.chat, { name: a.name, holderName: null });
  bindCopySession(a.chat, a.sessionId);
  beginCopy(a.chat, '', 0);
  noteCopyThere(a.chat, a.to);
  for (;;) {
    await new Promise<void>((r) => setTimeout(r, a.pollMs ?? 2000));
    if (!getCopy(a.chat)) return false;   // the person pressed Stop or Dismiss
    const r = await window.claude.mesh?.fetchProject?.({ chatId: a.chat, to: a.to, status: true }).catch(() => undefined /* benign: asked again on the next pass */);
    const e = r?.ok ? r.event : undefined;
    if (!e) continue;   // no answer: the other device may be off for a moment; the copy carries on there
    noteCopyEvent({ ...e, chat: a.chat });
    // WHY straight to "waiting": "sync is complete" is said only once the chat is over there and can use the files
    // (dismissed while it was being asked: the person gave the move up)
    if (e.type === 'done') { if (!getCopy(a.chat)) return false; setSwitching(a.chat, 'waiting-move'); return true; }
    if (e.type === 'failed') return false;
  }
}

// What holds each Claude Code session's keyboard, as the computer last published it
// (`session:live input-block`, from main/session-screens.ts). Outside chat state because send
// gates read it synchronously and it is never saved or replayed. All screens read this one
// reading, so they cannot disagree.
import type { InputBlock } from '../../shared/cc-input-focus';

const blocks = new Map<string, InputBlock>();
const listeners = new Set<() => void>();
const notify = () => { for (const listener of [...listeners]) listener(); };

/** Notifies on CHANGE only (most `session:live` messages repeat the reading); held-back
 *  notices leave when the pop-up closes. */
export function subscribeScreenInputBlocks(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const same = (a: InputBlock | undefined, b: InputBlock | null): boolean =>
  !a || !b ? !a && !b : JSON.stringify(a) === JSON.stringify(b);

/** null = the message box is live. */
export function setScreenInputBlock(sessionId: string, block: InputBlock | null): void {
  if (same(blocks.get(sessionId), block)) return;
  if (block) blocks.set(sessionId, block);
  else blocks.delete(sessionId);
  notify();
}

/** Null also when the computer has not said. */
export function getScreenInputBlock(sessionId: string): InputBlock | null {
  return blocks.get(sessionId) ?? null;
}

/** For tests, and a reconnect about to be re-told. */
export function clearScreenInputBlocks(): void {
  const hadAny = blocks.size > 0;
  blocks.clear();
  // Notices waiting on a forgotten pop-up must re-check.
  if (hadAny) notify();
}

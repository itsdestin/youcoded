// The native:send call (native and Antigravity sessions), used by state/submit-outgoing.ts.
// These have no PTY: one plain string goes out and the reply streams back as transcript events,
// so none of the Claude Code paste machinery (chunking, echo waits, trailing `\r`) may run.
//
// Dedup invariant: the reducer confirms the optimistic bubble by EXACT content match, so the
// string built here must equal `buildOutgoingMessage(raw, paths).content` (paths, then text).

import type { NativeSendResult } from '../../shared/types';

export function sendNativeMessage(
  sessionId: string,
  ptyText: string,
  filePaths: string[] = [],
  /** The screen's id for this send: the host notes it, so a phone that loses the answer can ask whether the message arrived. */
  sendId?: string,
): Promise<NativeSendResult> {
  const text = [...filePaths, ptyText].filter(Boolean).join(' ');
  // The paths stay IN the text (dedup invariant above) and are ALSO passed as attachments, so a
  // vision-capable model gets the pixels. Main filters to image types the model can see.
  return sendId ? window.claude.native.send(sessionId, text, filePaths, sendId) : window.claude.native.send(sessionId, text, filePaths);
}

/** The undo of the native join above, for Edit on a waiting message: the host's queue keeps the joined text
 *  (`paths… words`) and lists the paths beside it. WHY (card #62 fault c): Edit used to put that joined text, paths
 *  and all, into the box and drop the files. When the text does not start with exactly those paths (an older
 *  computer lists none), it comes back whole with no files — what Edit always did. */
export function nativeQueuedDraft(content: string, paths: readonly string[] | undefined): { text: string; paths: string[] } {
  const prefix = (paths ?? []).join(' ');
  if (!prefix || !content.startsWith(prefix)) return { text: content, paths: [] };
  const rest = content.slice(prefix.length);
  if (rest && !rest.startsWith(' ')) return { text: content, paths: [] };
  return { text: rest.slice(1), paths: [...paths!] };
}

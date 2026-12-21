// Provider-aware chat send. Its only live caller is state/submit-outgoing.ts
// (the native path below). The claude branch is tested but has no second call
// site yet. ChatView's Retry deliberately does NOT use this helper (see the
// note at ChatView's retry handler).
//
// Native sessions have NO PTY. They send a plain string over `native:send`
// (which acks sent/queued/failed — see the M1 note below) and the model's
// reply streams back separately as transcript events — so NONE of the
// Claude/PTY paste machinery (56-byte chunking, echo waits, trailing `\r`,
// Ink paste-timing) applies or may run for them.
//
// Dedup invariant: the native `user-message` transcript event carries the exact
// string HarnessSession was sent, and the reducer confirms the optimistic
// USER_PROMPT bubble by EXACT content match against `outgoing.content`. So the
// string built here MUST equal `buildOutgoingMessage(raw, paths).content` —
// which joins `[...filePaths, sanitized]`. Passing `outgoing.ptyText`
// (=sanitized) with the same filePaths reproduces that join exactly.
//
// M1 (bubble-after-ack): the native branch now returns the ack Promise
// instead of firing-and-forgetting. The submit path (submit-outgoing.ts) awaits it and ONLY THEN
// dispatches USER_PROMPT (a 'queued' answer draws no bubble; the computer's queue does) so a refused
// send ('failed') shows a toast instead of a phantom bubble. The CC/PTY path
// stays void -- InputBar dispatches USER_PROMPT before calling this at all
// for that provider.

import type { NativeSendResult, SessionProvider } from '../../shared/types';

// Overloads let a call site passing the literal 'native' provider get back a
// plain `Promise<NativeSendResult>` (no stray `| void`) without a cast at the
// call site — InputBar's native branch awaits the result directly.
export function sendChatMessage(
  provider: 'native' | 'antigravity',
  sessionId: string,
  ptyText: string,
  filePaths?: string[],
  sendId?: string,
): Promise<NativeSendResult>;
export function sendChatMessage(
  provider: 'claude' | undefined,
  sessionId: string,
  ptyText: string,
  filePaths?: string[],
  sendId?: string,
): void;
// Fix (ROADMAP L732): a caller holding the provider in a VARIABLE (typed
// `'claude' | 'native' | undefined`, e.g. `session.provider` read off state)
// matched neither literal overload above — TypeScript resolves overloads one
// at a time and never unions them — so `sendChatMessage(session.provider, …)`
// was a type error and every such caller had to narrow or cast first. This
// widest signature accepts the union and returns the honest union; the two
// literal overloads still win for literal arguments, so InputBar's `'native'`
// call keeps its plain `Promise<NativeSendResult>`.
export function sendChatMessage(
  provider: SessionProvider | undefined,
  sessionId: string,
  ptyText: string,
  filePaths?: string[],
  sendId?: string,
): Promise<NativeSendResult> | void;
export function sendChatMessage(
  provider: SessionProvider | undefined,
  sessionId: string,
  ptyText: string,
  filePaths: string[] = [],
  /** The screen's id for this send (one-core R5-4b): the host notes it, so a phone that loses the answer can ask whether the message arrived. */
  sendId?: string,
): Promise<NativeSendResult> | void {
  // WHY 'antigravity' rides native:send (main routes it to the agy host - ipc/native.ts sendToAgy): no PTY, one request/answer shape.
  if (provider === 'native' || provider === 'antigravity') {
    const text = [...filePaths, ptyText].filter(Boolean).join(' ');
    // The paths stay IN the text (dedup invariant above) and are ALSO passed as
    // attachments, so a vision-capable model receives the actual pixels instead
    // of only a path it would have to Read. Main filters to image types and
    // drops them entirely when the bound model can't see images.
    return sendId ? window.claude.native.send(sessionId, text, filePaths, sendId) : window.claude.native.send(sessionId, text, filePaths);
  }
  // Claude/PTY path — for file-bearing sends InputBar keeps its own
  // FILE_GAP_MS scheduling + echo-driven `\r` submit; this helper only owns the
  // native branch. For a plain (no-file) claude send this convenience appends
  // the submit `\r` the same way the PTY worker expects.
  if (sendId) window.claude.session.sendInput(sessionId, ptyText + '\r', undefined, sendId);
  else window.claude.session.sendInput(sessionId, ptyText + '\r');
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

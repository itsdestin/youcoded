// Which chat does a session's media spending belong to? (card 267, design §5 "Chat key").
// Native and Antigravity chats → their session id. Claude Code chat → the first Claude conversation id seen for it, kept across /clear by an
// alias `claudeId → chatKey` that is WRITTEN AND AWAITED before the new id is relied on (a lost alias would let /clear start a second $5).
// The decision itself is the pure resolveChatKey (ledger.ts); this class only remembers the answer per desktop session.
import { resolveChatKey, type MediaLedger } from './ledger';

export interface ChatKeysDeps {
  ledger: Pick<MediaLedger, 'aliases' | 'setAlias'>;
  /** The session id IS the lasting conversation id (native, and Antigravity: a resume reopens the chat under the same id, session-manager.ts), so
   *  it is the key. Everything else waits for a SessionStart. WHY Antigravity: without a key, cloud Read aloud refused every such chat for good. */
  ownsLastingId: (sessionId: string) => boolean;
  warn?: (msg: string, data?: unknown) => void;
}

export class ChatKeys {
  private readonly keys = new Map<string, string>();
  private readonly chains = new Map<string, Promise<void>>();
  constructor(private readonly deps: ChatKeysDeps) {}

  /** null = not known yet: a media call must refuse ("a fresh chat before its first SessionStart"). */
  keyOf(sessionId: string): string | null {
    return this.keys.get(sessionId) ?? (this.deps.ownsLastingId(sessionId) ? sessionId : null);
  }

  /** A Claude Code session is being started (a resume passes the conversation id it resumes). */
  async onSpawn(sessionId: string, claudeId?: string): Promise<void> {
    const r = resolveChatKey({ event: 'spawn', claudeId, currentKey: this.keys.get(sessionId) ?? null, aliases: this.deps.ledger.aliases() });
    if (r.chatKey) this.keys.set(sessionId, r.chatKey);
  }

  /** Claude Code's SessionStart hook reported a conversation id (first mapping, /clear, or an in-session /resume).
   *  `transcriptEmpty` may be a function: it is awaited INSIDE this session's queue, so a slow stat on an earlier event cannot let a later one
   *  decide first (the first id seen becomes the key — arrival order matters). */
  onSessionStart(sessionId: string, claudeId: string, source: string | undefined, transcriptEmpty: boolean | (() => Promise<boolean>)): Promise<void> {
    // WHY a per-session promise chain: two SessionStart events close together must update the key and write aliases one at a time, in the
    // order they arrived; a failure in one must not stop the next.
    const run = async () => {
      const empty = typeof transcriptEmpty === 'function' ? await transcriptEmpty().catch(() => true) : transcriptEmpty; // benign: if the transcript cannot be read the chat is treated as empty, which is the safe key choice
      const r = resolveChatKey({
        event: 'session-start', claudeId, source, currentKey: this.keys.get(sessionId) ?? null,
        aliases: this.deps.ledger.aliases(), transcriptEmpty: empty,
      });
      if (r.warning) this.deps.warn?.(r.warning, { sessionId, claudeId });
      // WHY awaited before the key is relied on: see the header.
      if (r.alias) await this.deps.ledger.setAlias(r.alias.claudeId, r.alias.chatKey);
      if (r.chatKey) this.keys.set(sessionId, r.chatKey);
    };
    const prev = this.chains.get(sessionId) ?? Promise.resolve();
    const next = prev.then(run, run);
    const tail = next.catch(() => {}); // benign: a failed earlier step already reported itself; this only keeps the queue moving
    this.chains.set(sessionId, tail);
    void tail.then(() => { if (this.chains.get(sessionId) === tail) this.chains.delete(sessionId); });
    return next;
  }

  /** Every session showing this chat (a native or Antigravity chat is its own key). WHY: the poller publishes a job's progress to each window's session. */
  sessionsOf(chatKey: string): string[] {
    const out = new Set<string>();
    for (const [sid, k] of this.keys) if (k === chatKey) out.add(sid);
    if (this.deps.ownsLastingId(chatKey)) out.add(chatKey);
    return [...out];
  }

  forget(sessionId: string): void { this.keys.delete(sessionId); }
}

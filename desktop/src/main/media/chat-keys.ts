// Which chat a session's media spending belongs to. Native and Antigravity: the session id. Claude Code: the first conversation id
// seen, kept across /clear by an alias WRITTEN AND AWAITED before use (a lost alias would grant a second $5).
import { resolveChatKey, type MediaLedger } from './ledger';

export interface ChatKeysDeps {
  ledger: Pick<MediaLedger, 'aliases' | 'setAlias'>;
  /** Native and Antigravity session ids are the lasting key (resume reopens under them); everything else waits for a SessionStart. */
  ownsLastingId: (sessionId: string) => boolean;
  warn?: (msg: string, data?: unknown) => void;
}

export class ChatKeys {
  private readonly keys = new Map<string, string>();
  private readonly chains = new Map<string, Promise<void>>();
  constructor(private readonly deps: ChatKeysDeps) {}

  /** null = not known yet: a media call must refuse. */
  keyOf(sessionId: string): string | null {
    return this.keys.get(sessionId) ?? (this.deps.ownsLastingId(sessionId) ? sessionId : null);
  }

  /** A resume passes the conversation id it resumes. */
  async onSpawn(sessionId: string, claudeId?: string): Promise<void> {
    const r = resolveChatKey({ event: 'spawn', claudeId, currentKey: this.keys.get(sessionId) ?? null, aliases: this.deps.ledger.aliases() });
    if (r.chatKey) this.keys.set(sessionId, r.chatKey);
  }

  /** SessionStart reported a conversation id. `transcriptEmpty` may be a function, awaited inside this session's queue so a slow
   *  stat cannot let a later event decide first (the first id becomes the key). */
  onSessionStart(sessionId: string, claudeId: string, source: string | undefined, transcriptEmpty: boolean | (() => Promise<boolean>)): Promise<void> {
    // Chained per session: events apply in arrival order; one failure does not stop the next.
    const run = async () => {
      const empty = typeof transcriptEmpty === 'function' ? await transcriptEmpty().catch(() => true) : transcriptEmpty; // benign: if the transcript cannot be read the chat is treated as empty, which is the safe key choice
      const r = resolveChatKey({
        event: 'session-start', claudeId, source, currentKey: this.keys.get(sessionId) ?? null,
        aliases: this.deps.ledger.aliases(), transcriptEmpty: empty,
      });
      if (r.warning) this.deps.warn?.(r.warning, { sessionId, claudeId });
      // Awaited: see the header.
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

  /** Every session showing this chat. */
  sessionsOf(chatKey: string): string[] {
    const out = new Set<string>();
    for (const [sid, k] of this.keys) if (k === chatKey) out.add(sid);
    if (this.deps.ownsLastingId(chatKey)) out.add(chatKey);
    return [...out];
  }

  forget(sessionId: string): void { this.keys.delete(sessionId); }
}

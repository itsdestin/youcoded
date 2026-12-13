// Which chat does a session's media spending belong to? (card 267, design §5 "Chat key").
// Native chat → its session id. Claude Code chat → the first Claude conversation id seen for it, kept across /clear by an
// alias `claudeId → chatKey` that is WRITTEN AND AWAITED before the new id is relied on (a lost alias would let /clear start a second $5).
// The decision itself is the pure resolveChatKey (ledger.ts); this class only remembers the answer per desktop session.
import { resolveChatKey, type MediaLedger } from './ledger';

export interface ChatKeysDeps {
  ledger: Pick<MediaLedger, 'aliases' | 'setAlias'>;
  /** Native sessions have their own id as key; everything else waits for a SessionStart. */
  isNative: (sessionId: string) => boolean;
  warn?: (msg: string, data?: unknown) => void;
}

export class ChatKeys {
  private readonly keys = new Map<string, string>();
  constructor(private readonly deps: ChatKeysDeps) {}

  /** null = not known yet: a media call must refuse ("a fresh chat before its first SessionStart"). */
  keyOf(sessionId: string): string | null {
    return this.keys.get(sessionId) ?? (this.deps.isNative(sessionId) ? sessionId : null);
  }

  /** A Claude Code session is being started (a resume passes the conversation id it resumes). */
  async onSpawn(sessionId: string, claudeId?: string): Promise<void> {
    const r = resolveChatKey({ event: 'spawn', claudeId, currentKey: this.keys.get(sessionId) ?? null, aliases: this.deps.ledger.aliases() });
    if (r.chatKey) this.keys.set(sessionId, r.chatKey);
  }

  /** Claude Code's SessionStart hook reported a conversation id (first mapping, /clear, or an in-session /resume). */
  async onSessionStart(sessionId: string, claudeId: string, source: string | undefined, transcriptEmpty: boolean): Promise<void> {
    const r = resolveChatKey({
      event: 'session-start', claudeId, source, currentKey: this.keys.get(sessionId) ?? null,
      aliases: this.deps.ledger.aliases(), transcriptEmpty,
    });
    if (r.warning) this.deps.warn?.(r.warning, { sessionId, claudeId });
    // WHY awaited before the key is relied on: see the header.
    if (r.alias) await this.deps.ledger.setAlias(r.alias.claudeId, r.alias.chatKey);
    if (r.chatKey) this.keys.set(sessionId, r.chatKey);
  }

  forget(sessionId: string): void { this.keys.delete(sessionId); }
}

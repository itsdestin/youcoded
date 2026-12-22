// The model's history and the transcript events behind each message. The two lists must stay the same length, or later
// compaction cuts break silently.
import type { ModelMessage } from 'ai';

export class ModelHistory {
  messages: ModelMessage[] = [];
  // Per message: one message can consume several events, so never infer an index from a flat list.
  origins: Array<string[] | null> = [];

  append(message: ModelMessage, origins: string[] | null): void {
    this.messages.push(message);
    this.origins.push(origins);
  }

  /** Replaces one message's events, once a summary's own event exists. */
  setOrigins(index: number, origins: string[]): void { this.origins[index] = origins; }

  /** A later event of the same message; ignored for a message with no events. */
  addOrigin(index: number, uuid: string): void { this.origins[index]?.push(uuid); }

  /** Swaps in a whole new history. */
  load(messages: ModelMessage[], origins: Array<string[] | null>): void {
    this.messages = messages;
    this.origins = origins;
  }

  /** A summary takes the place of everything before `cut`: `replacement` is the summary followed by the kept tail. */
  replaceHead(replacement: ModelMessage[], cut: number): void {
    this.load(replacement, [null, ...this.origins.slice(cut)]);
  }

  /** Message-for-message rewrite: the origins still line up. */
  rewrite(messages: ModelMessage[]): void { this.messages = messages; }

  /** First event of a kept suffix, or null. No guessed resume point. */
  firstEventForCut(cut: number): string | null {
    if (!Number.isInteger(cut) || cut < 0 || cut >= this.messages.length ||
        this.origins.length !== this.messages.length) return null;
    const firstMessage = this.messages[cut];
    if (firstMessage.role === 'tool' && Array.isArray(firstMessage.content)) {
      // Fail closed: a tool result whose call was retired cannot start a suffix.
      const resultIds = new Set(firstMessage.content.filter(part => part.type === 'tool-result').map(part => part.toolCallId));
      if (this.messages.slice(0, cut).some(message => message.role === 'assistant' &&
          Array.isArray(message.content) && message.content.some(part =>
            part.type === 'tool-call' && resultIds.has(part.toolCallId)))) return null;
    }
    const origins = this.origins[cut];
    const first = origins?.[0];
    // A message without an event anywhere after it would vanish on replay.
    if (!first || this.origins.slice(cut).some(part => !part?.length || part.some(uuid => !uuid)) ||
        this.origins.slice(0, cut).some(previous => previous?.includes(first))) return null;
    return first;
  }

  /** The user event opening the kept tail's turn: the chat dims above it, not above the marker, which comes after
   *  messages the model still sees. Null if unknown. */
  retainedTurnStart(cut: number): string | null {
    if (this.origins.length !== this.messages.length) return null;
    for (let i = Math.min(cut, this.messages.length - 1); i >= 0; i--) {
      const message = this.messages[i];
      if (message.role !== 'user') continue;
      if (typeof message.content === 'string' && message.content.startsWith('[Earlier conversation summary]\n')) return null;
      // A project-rule injection has no event and no chat entry — look past it.
      const uuid = this.origins[i]?.[0];
      if (uuid) return uuid;
    }
    return null;
  }
}

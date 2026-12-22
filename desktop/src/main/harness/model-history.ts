// The history the model is sent, with the transcript events behind each message. The two lists stay the same length
// here: a message without its entry silently breaks every later compaction cut.
import type { ModelMessage } from 'ai';

export class ModelHistory {
  messages: ModelMessage[] = [];
  // Positional provenance for portable tail cuts. Never infer an index from the
  // capture's flat list: one assistant/tool message can consume several events.
  origins: Array<string[] | null> = [];

  append(message: ModelMessage, origins: string[] | null): void {
    this.messages.push(message);
    this.origins.push(origins);
  }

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

  /** First event of a retained suffix, only when the entire map is aligned and
   *  the cut begins at a distinct, event-backed message. No guessed resume point. */
  firstEventForCut(cut: number): string | null {
    if (!Number.isInteger(cut) || cut < 0 || cut >= this.messages.length ||
        this.origins.length !== this.messages.length) return null;
    const firstMessage = this.messages[cut];
    if (firstMessage.role === 'tool' && Array.isArray(firstMessage.content)) {
      // WHY: a result alone cannot start a replayable suffix when its call was
      // retired. Normal cut selection avoids this; the public lookup must also
      // fail closed if a caller supplies an unsafe index.
      const resultIds = new Set(firstMessage.content.filter(part => part.type === 'tool-result').map(part => part.toolCallId));
      if (this.messages.slice(0, cut).some(message => message.role === 'assistant' &&
          Array.isArray(message.content) && message.content.some(part =>
            part.type === 'tool-call' && resultIds.has(part.toolCallId)))) return null;
    }
    const origins = this.origins[cut];
    const first = origins?.[0];
    // WHY: a replay from this UUID must recover the WHOLE kept suffix. A
    // synthetic steer/rule anywhere after it has no event and would disappear.
    if (!first || this.origins.slice(cut).some(part => !part?.length || part.some(uuid => !uuid)) ||
        this.origins.slice(0, cut).some(previous => previous?.includes(first))) return null;
    return first;
  }

  /** The user-role event that opens the kept tail's turn, for the chat's dimming.
   *  WHY: the marker lands AFTER the kept tail, so "dim everything above the
   *  marker" faded messages the model still sees. A tail that starts inside a
   *  turn keeps that whole turn bright (the conservative side). null when that
   *  turn's opener is the previous summary or not event-backed: the renderer
   *  then leaves its previous fade line where it was rather than guess. */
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

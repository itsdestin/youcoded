// Some local services number their tool calls afresh in every reply (call_0, call_1). A card is found by its id, so
// a repeat would update an older card and leave the new reply with none: the repeat gets a new id as it arrives.
import type { ModelMessage } from 'ai';

export class CallIds {
  private readonly used: Set<string>;
  private readonly pending = new Map<string, string>();
  /** [the service's id, ours] for each call, in order. */
  readonly pairs: Array<[string, string]> = [];

  constructor(taken: ReadonlySet<string>) { this.used = new Set(taken); }

  /** The id for a call that is still arriving. */
  preparing(raw: string): string {
    let id = this.pending.get(raw);
    if (id === undefined) {
      id = raw;
      for (let n = 2; this.used.has(id); n++) id = `${raw}_${n}`;
      this.pending.set(raw, id);
    }
    return id;
  }

  /** The completed call. */
  claim(raw: string): string {
    const id = this.preparing(raw);
    this.pending.delete(raw);
    this.used.add(id);
    this.pairs.push([raw, id]);
    return id;
  }
}

/** The library's own copy of the reply still carries the service's ids; history must match what was run. */
export function withCallIds(messages: ModelMessage[], pairs: ReadonlyArray<[string, string]>): ModelMessage[] {
  if (pairs.every(([raw, id]) => raw === id)) return messages;
  const next = [...pairs];
  const last = new Map<string, string>();
  return messages.map((message) => !Array.isArray(message.content) ? message : {
    ...message,
    content: (message.content as any[]).map((part) => {
      if (part?.type === 'tool-call') {
        const at = next.findIndex(([raw]) => raw === part.toolCallId);
        if (at < 0) return part;
        const [[raw, id]] = next.splice(at, 1);
        last.set(raw, id);
        return { ...part, toolCallId: id };
      }
      return part?.type === 'tool-result' && last.has(part.toolCallId) ? { ...part, toolCallId: last.get(part.toolCallId) } : part;
    }),
  } as ModelMessage);
}

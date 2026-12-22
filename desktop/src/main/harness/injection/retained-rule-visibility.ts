import type { ModelMessage } from 'ai';
import { isAppGenerated } from '../compaction';

/** Guidance can be discarded by clear or summary, so a loaded-ID set cannot vouch
* for it. Check only at history replacement. Only app-authored complete rule blocks
* count, never a quotation or summary. */
export function retainedRuleMessages(history: readonly ModelMessage[]): Set<string> {
  const messages = new Set<string>();
  for (const message of history) {
    if (!isAppGenerated(message) || typeof message.content !== 'string') continue;
    const match = /^<project-rule source="([^\r\n]*)">\n[\s\S]*\n<\/project-rule>$/.exec(message.content);
    if (match) messages.add(message.content);
  }
  return messages;
}

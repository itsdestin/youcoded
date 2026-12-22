import type { SessionChatState, TimelineEntry, AssistantTurn, CopyPickerOption } from '../state/chat-types';

// Text segments and plan markdown; tool groups are not copyable.
function turnFullText(turn: AssistantTurn): string {
  const parts: string[] = [];
  for (const seg of turn.segments) {
    if (seg.type === 'text') parts.push(seg.content);
    else if (seg.type === 'plan') parts.push(seg.content);
  }
  return parts.join('\n\n');
}

// A line scanner, not a regex: fences can be 4+ backticks or tildes wrapping ``` examples,
// and indented. A closer matches the character, is at least as long, with nothing after.
function extractCodeBlocks(markdown: string): { language: string; content: string }[] {
  const blocks: { language: string; content: string }[] = [];
  const lines = markdown.split('\n');
  const openRe = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
  let i = 0;
  while (i < lines.length) {
    const open = openRe.exec(lines[i]);
    // A backtick fence's info string has no backticks.
    if (!open || (open[2][0] === '`' && open[3].includes('`'))) { i++; continue; }
    const indent = open[1].length;
    const fenceChar = open[2][0];
    const fenceLen = open[2].length;
    const language = /^[a-zA-Z0-9_-]*/.exec(open[3].trim())![0] || 'text';
    const closeRe = new RegExp('^[ \\t]*' + (fenceChar === '`' ? '`' : '~') + '{' + fenceLen + ',}[ \\t]*$');
    let end = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (closeRe.test(lines[j])) { end = j; break; }
    }
    // Unclosed (still streaming): offer nothing.
    if (end === -1) break;
    // Strip the fence's indentation.
    const body = lines.slice(i + 1, end).map(l => {
      let k = 0;
      while (k < indent && (l[k] === ' ' || l[k] === '\t')) k++;
      return l.slice(k);
    });
    blocks.push({ language, content: body.length ? body.join('\n') + '\n' : '' });
    i = end + 1;
  }
  return blocks;
}

function preview(text: string, max = 80): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > max ? collapsed.slice(0, max) + '…' : collapsed;
}

export type CopyPayload =
  | { mode: 'empty' }                                             // No assistant turn found
  | { mode: 'single'; content: string; label: string }            // Single block, copy directly
  | { mode: 'picker'; options: CopyPickerOption[] };               // Multiple blocks — show picker

/** The Nth-latest assistant turn (1 = most recent) as a /copy payload: a picker if it has
*  code blocks, else the full text. */
export function buildCopyPayload(session: SessionChatState | undefined, n: number): CopyPayload {
  if (!session) return { mode: 'empty' };
  let remaining = Math.max(1, n);
  let matched: TimelineEntry | null = null;
  for (let i = session.timeline.length - 1; i >= 0; i--) {
    const entry = session.timeline[i];
    if (entry.kind === 'assistant-turn') {
      remaining--;
      if (remaining === 0) {
        matched = entry;
        break;
      }
    }
  }
  if (!matched || matched.kind !== 'assistant-turn') return { mode: 'empty' };
  const turn = session.assistantTurns.get(matched.turnId);
  if (!turn) return { mode: 'empty' };

  const fullText = turnFullText(turn);
  if (!fullText.trim()) return { mode: 'empty' };

  const blocks = extractCodeBlocks(fullText);
  if (blocks.length === 0) {
    return { mode: 'single', content: fullText, label: 'Response' };
  }

  const options: CopyPickerOption[] = [
    {
      id: 'full',
      label: 'Full response',
      preview: preview(fullText),
      content: fullText,
    },
    ...blocks.map((b, idx) => ({
      id: `block-${idx}`,
      label: `Code block ${idx + 1}${b.language !== 'text' ? ` (${b.language})` : ''}`,
      preview: preview(b.content),
      content: b.content,
    })),
  ];
  return { mode: 'picker', options };
}

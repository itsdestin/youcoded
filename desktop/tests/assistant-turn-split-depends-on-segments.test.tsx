// @vitest-environment jsdom
// AssistantTurnBubble memoises splitIntoBubbles on `turn.segments`, not `turn` (a new object on every
// change). Sound only while it reads nothing but the segments.
import { describe, it, expect, vi } from 'vitest';

// splitIntoBubbles lives in the component module, which pulls the markdown
// pipeline in at import time; it is irrelevant here.
vi.mock('../src/renderer/components/MarkdownContent', () => ({
  default: ({ content }: { content: string }) => <div>{content}</div>,
}));

import { splitIntoBubbles } from '../src/renderer/components/AssistantTurnBubble';
import type { AssistantTurn, AssistantTurnSegment } from '../src/renderer/state/chat-types';

const segments: AssistantTurnSegment[] = [
  { type: 'reasoning', content: 'thinking…', messageId: 'r1', partId: 'p0' },
  { type: 'text', content: 'Hello, world', messageId: 'm1', partId: 'p1' },
  { type: 'tool-group', groupId: 'g1' },
  { type: 'text', content: 'Done.', messageId: 'm2', partId: 'p2' },
];

const liveTurn: AssistantTurn = {
  id: 'turn_1',
  segments,
  timestamp: 1000,
  stopReason: null,
  model: null,
  usage: null,
  anthropicRequestId: null,
};

describe('splitIntoBubbles depends on the segments alone', () => {
  it('the same segments split identically under every other field the reducer stamps later', () => {
    const completed: AssistantTurn = {
      ...liveTurn,
      timestamp: 2000,
      stopReason: 'max_tokens',
      model: 'claude-opus-5',
      usage: { inputTokens: 12, outputTokens: 34 } as any,
      anthropicRequestId: 'req_abc',
    };
    expect(splitIntoBubbles(completed)).toEqual(splitIntoBubbles(liveTurn));
  });

  it('is a pure function of the segments array (a deep-equal copy splits deep-equal)', () => {
    const copy = { segments: segments.map((s) => ({ ...s })) };
    expect(splitIntoBubbles(copy)).toEqual(splitIntoBubbles(liveTurn));
    // Sanity: it really does read the segments — a changed delta changes the split.
    const grown = { segments: [...segments.slice(0, 3), { ...segments[3], content: 'Done. And more.' }] };
    expect(splitIntoBubbles(grown)).not.toEqual(splitIntoBubbles(liveTurn));
  });
});

// A chat that gets marked "needs an update" while open here: its program is ended, its tab stays with what was said, and it reads as stopped, not as crashed or moved.
import { describe, expect, it } from 'vitest';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import type { ChatState } from '../src/renderer/state/chat-types';
import { markUpdateNeeded } from '../src/renderer/state/update-needed-tabs';
import { noteEnded } from '../src/renderer/state/chat-draft';
import { sendToNative } from '../src/renderer/state/submit-outgoing';

const S = 'tab-1';
const busy = (): ChatState => {
  let s: ChatState = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S });
  s = chatReducer(s, { type: 'USER_PROMPT', sessionId: S, content: 'do it', timestamp: 1 });
  return s;
};

describe('a tab kept for a chat that needs an update', () => {
  it('a reply that was running reads as stopped, and what was said is still there', () => {
    const after = chatReducer(busy(), { type: 'SESSION_PROCESS_EXITED', sessionId: S, exitCode: 0, onPurpose: true }).get(S)!;
    expect(after.isThinking).toBe(false);
    expect(after.attentionState).not.toBe('session-died');
    expect(after.timeline.length).toBeGreaterThan(0);
  });

  it('a message sent from it is refused with the update sentence, not "moving"', async () => {
    noteEnded(S); markUpdateNeeded(S);
    const out = await sendToNative({ sessionId: S } as Parameters<typeof sendToNative>[0]);
    expect(out).toMatchObject({ status: 'failed', result: { reason: 'update-needed' } });
  });
});

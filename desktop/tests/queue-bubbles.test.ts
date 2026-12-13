// Destin, 2026-12-13 (v1.3.4): "sometimes after sending a message, it just disappears entirely for a few seconds before eventually
// showing back up in the queue or sent". A strip row left the moment Claude Code took the message, and the chat drew nothing until
// Claude Code recorded it. These pin the hand-over: the row becomes a waiting chat bubble at once (state/queue-bubbles.ts).
import { describe, it, expect } from 'vitest';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import type { ChatState, ChatAction } from '../src/renderer/state/chat-types';
import { dueStaleSends, GIVE_UP_MS } from '../src/renderer/state/stale-sends';

const SID = 's1';
const row = { queueId: 'q-1', content: 'follow up', timestamp: 1, sendEpoch: 'e', sendId: 'send-1' };
function run(actions: ChatAction[]): ChatState {
  return actions.reduce(chatReducer, chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: SID }));
}
const tl = (s: ChatState) => s.get(SID)!.timeline as any[];
const listed: ChatAction = { type: 'QUEUE_SYNCED', sessionId: SID, queue: [row] };
const recorded = (uuid: string, text = 'follow up'): ChatAction => ({ type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SID, uuid, text, timestamp: 9 } as ChatAction);

describe('a strip row Claude Code takes', () => {
  it('becomes a waiting chat bubble the moment it leaves the strip', () => {
    const s = run([listed, { type: 'QUEUE_SYNCED', sessionId: SID, queue: [], sending: ['send-1'], at: 5 }]);
    expect(s.get(SID)!.queuedMessages).toEqual([]);
    expect(tl(s)).toHaveLength(1);
    expect(tl(s)[0]).toMatchObject({ kind: 'user', pending: true, sendId: 'send-1', sendTransport: 'queue', message: { content: 'follow up', timestamp: 5 } });
    expect(s.get(SID)!.isThinking).toBe(true);
  });

  it('is confirmed by Claude Code\'s record, never drawn twice', () => {
    const s = run([listed, { type: 'QUEUE_SYNCED', sessionId: SID, queue: [], sending: ['send-1'], at: 5 },
      { type: 'QUEUE_SYNCED', sessionId: SID, queue: [], bound: [{ sendId: 'send-1', uuid: 'u1' }] }, recorded('u1', 'Attached: x\nfollow up')]);
    expect(tl(s)).toHaveLength(1);
    expect(tl(s)[0]).toMatchObject({ kind: 'user', pending: false, uuid: 'u1' });
  });

  it('draws nothing when the row left for another reason (cancelled, edited, dismissed)', () => {
    const s = run([listed, { type: 'QUEUE_SYNCED', sessionId: SID, queue: [], sending: [], at: 5 }]);
    expect(tl(s)).toEqual([]);
  });

  it('draws nothing when Claude Code\'s record of it is already in the chat', () => {
    const s = run([listed, recorded('u1'),
      { type: 'QUEUE_SYNCED', sessionId: SID, queue: [], sending: ['send-1'], bound: [{ sendId: 'send-1', uuid: 'u1' }], at: 5 }]);
    expect(tl(s).filter(e => e.kind === 'user')).toHaveLength(1);
  });

  it('draws no bubble for a slash command, which may get no echo', () => {
    const slash = { ...row, content: '/compact' };
    const s = run([{ type: 'QUEUE_SYNCED', sessionId: SID, queue: [slash] }, { type: 'QUEUE_SYNCED', sessionId: SID, queue: [], sending: ['send-1'], at: 5 }]);
    expect(tl(s)).toEqual([]);
    expect(s.get(SID)!.isThinking).toBe(false);
  });

  it('never says "Not sure this was sent" when the echo is slow: Claude Code already has it', () => {
    let s = run([listed, { type: 'QUEUE_SYNCED', sessionId: SID, queue: [], sending: ['send-1'], at: 5 }]);
    const now = 5 + GIVE_UP_MS + 1;
    s = chatReducer(s, { type: 'SENDS_STALE', sessionId: SID, messageIds: dueStaleSends(tl(s), now), now });
    expect(tl(s)[0]).toMatchObject({ pending: true, sendStale: true });
    expect(tl(s)[0].sendNote).toBeUndefined();
  });

  it('goes back to the strip when delivery fails and the host lists it again', () => {
    const s = run([listed, { type: 'QUEUE_SYNCED', sessionId: SID, queue: [], sending: ['send-1'], at: 5 }, listed]);
    expect(tl(s)).toEqual([]);
    expect(s.get(SID)!.queuedMessages).toHaveLength(1);
  });

  it('stays in the strip while it is still listed there', () => {
    const s = run([listed, { type: 'QUEUE_SYNCED', sessionId: SID, queue: [row], sending: ['send-1'], at: 5 }]);
    expect(tl(s)).toEqual([]);
  });
});

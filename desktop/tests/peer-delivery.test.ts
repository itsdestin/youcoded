import { describe, it, expect } from 'vitest';
import { parsePeerDeliveryNotice, peerMessageIdOf } from '../src/shared/peer-delivery';
import { parseTranscriptLine } from '../src/main/transcript-watcher';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { createSessionChatState, type ChatState } from '../src/renderer/state/chat-types';

// Claude Code 2.1.339's own notices, written into the SENDING conversation (real wording, the held one trimmed).
const ID = 'a1f910bd-da5f-4eb6-b075-207a4af23e6c';
const HELD = `[Cross-session delivery notice] Your message to another session was held by that session (recipient: uds:/run/user/1000/cc-socks/984328.sock; msg_id: ${ID}). NOT delivered: its Claude has not seen it. Do not report it as delivered, do not wait for a reply, and do not resend while held. The usual cause is that the two sessions run in different permission modes: … so there the hold expires undelivered unless the modes come to match.`;
const RELEASED = `[Cross-session delivery notice] Your message to another session was approved and released to that session (recipient: uds:/run/user/1000/cc-socks/984328.sock; msg_id: ${ID}).`;

describe('what became of a message Claude sent to another session', () => {
  it('reads each outcome from Claude Code\'s notice', () => {
    expect(parsePeerDeliveryNotice(HELD)).toEqual({ msgId: ID, state: 'held' });
    expect(parsePeerDeliveryNotice(RELEASED)).toEqual({ msgId: ID, state: 'delivered' });
    expect(parsePeerDeliveryNotice(`[Cross-session delivery notice] The recipient user declined your message; it was not delivered (msg_id: ${ID}).`)?.state).toBe('declined');
    expect(parsePeerDeliveryNotice(`[Cross-session delivery notice] Your held message expired without approval and was not delivered (msg_id: ${ID}).`)?.state).toBe('expired');
    expect(parsePeerDeliveryNotice(`[Cross-session delivery notice] That session is not accepting cross-session messages; it was not delivered (msg_id: ${ID}).`)?.state).toBe('not-delivered');
    expect(parsePeerDeliveryNotice('Some other hidden reminder')).toBeNull();
    expect(parsePeerDeliveryNotice('[Cross-session delivery notice] no id here')).toBeNull();
  });

  it('reads the message id from SendMessage\'s own result', () => {
    expect(peerMessageIdOf(`{"success":true,"message":"…","msg_id":"${ID}"}`)).toBe(ID);
    expect(peerMessageIdOf('{"success":true}')).toBeUndefined();
  });

  it('the hidden notice line becomes a delivery event and never a chat message', () => {
    const events = parseTranscriptLine(JSON.stringify({ type: 'user', isMeta: true, uuid: 'n1', message: { role: 'user', content: HELD } }), 's1');
    expect(events.map((e) => e.type)).toEqual(['peer-delivery']);
    expect(events[0].data).toEqual({ msgId: ID, state: 'held' });
    // Any other hidden line still yields nothing.
    expect(parseTranscriptLine(JSON.stringify({ type: 'user', isMeta: true, uuid: 'n2', message: { role: 'user', content: 'skill text' } }), 's1')).toEqual([]);
  });

  it('the latest outcome for a message wins, and other conversations are untouched', () => {
    let state: ChatState = new Map([['s1', createSessionChatState()], ['s2', createSessionChatState()]]);
    state = chatReducer(state, { type: 'PEER_DELIVERY', sessionId: 's1', msgId: ID, state: 'held' });
    expect(state.get('s1')!.peerDeliveries).toEqual({ [ID]: 'held' });
    const before = state;
    expect(chatReducer(state, { type: 'PEER_DELIVERY', sessionId: 's1', msgId: ID, state: 'held' })).toBe(before);
    state = chatReducer(state, { type: 'PEER_DELIVERY', sessionId: 's1', msgId: ID, state: 'delivered' });
    expect(state.get('s1')!.peerDeliveries![ID]).toBe('delivered');
    expect(state.get('s2')!.peerDeliveries).toBeUndefined();
  });
});

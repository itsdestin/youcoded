// @vitest-environment jsdom
// A message with a file, drawn from its saved line (after a move, a reopen, or on a second screen): one chip per file.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import UserMessage from '../src/renderer/components/UserMessage';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { rebuildHistory } from '../src/main/harness/history-rebuild';
import { userMessageData } from '../src/main/harness/busy-message-boundary';

afterEach(cleanup);
const line = (uuid: string, data: object) => ({ type: 'user-message', sessionId: 's', uuid, timestamp: 1, data }) as any;
const drawn = (...events: any[]) => {
  (window as unknown as { claude: unknown }).claude = {};
  let state = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: 's' });
  for (const e of events) for (const a of eventToAction(e, {} as any)) state = chatReducer(state, a);
  return state.get('s')!.timeline.flatMap((e) => (e.kind === 'user' ? [e.message] : [])).map((message) => {
    const view = render(<UserMessage message={message} sessionId="s" showTimestamps={false} />);
    const out = { text: view.container.textContent ?? '', content: message.content };
    cleanup();
    return out;
  });
};
const times = (s: string, part: string) => s.split(part).length - 1;

describe('a sent file is shown once', () => {
  it('built-in chat: the saved text already begins with the file path', () => {
    const [m] = drawn(line('1', userMessageData('/home/a/big.txt read it', ['/home/a/big.txt'])));
    expect(times(m.text, 'big.txt')).toBe(1);
    expect(m.content).toBe('/home/a/big.txt read it');
  });
  it('two files, a file with no words, and the same file in a second message', () => {
    const [two, bare, again] = drawn(
      line('1', userMessageData('/h/a.txt /h/b.txt compare', ['/h/a.txt', '/h/b.txt'])),
      line('2', userMessageData('/h/a.txt', ['/h/a.txt'])),
      line('3', userMessageData('/h/a.txt once more', ['/h/a.txt'])),
    );
    expect([times(two.text, 'a.txt'), times(two.text, 'b.txt')]).toEqual([1, 1]);
    expect(times(bare.text, 'a.txt')).toBe(1);
    expect(times(again.text, 'a.txt')).toBe(1);
  });
  it('text that begins with only some of the files, or in another order, and paths with spaces', () => {
    const files = ['/h/My Notes.txt', '/h/My Notes.txt copy.txt'];
    const [some, order] = drawn(
      line('1', { text: `${files[0]} read both`, attachments: files }),
      line('2', { text: `${files[1]} ${files[0]} read both`, attachments: files }),
    );
    for (const m of [some, order]) expect(m.content).toBe(`${files[0]} ${files[1]} read both`);
  });
  it('a saved chat read back as a history page (reopen, resume, reload, a phone visiting) shows the file once', () => {
    const events = [line('1', userMessageData('/h/a.txt read it', ['/h/a.txt']))];
    let state = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: 's' });
    state = chatReducer(state, { type: 'HISTORY_PAGE_LOADED', sessionId: 's', events, cursor: null, hasMore: false });
    expect(state.get('s')!.timeline.flatMap((e) => (e.kind === 'user' ? [e.message.content] : []))).toEqual(['/h/a.txt read it']);
  });
  it('a Claude Code queued message, whose saved text has the paths taken out, still gets its chip', () => {
    const [m] = drawn(line('1', { text: 'read it', attachedFiles: ['/h/a.txt'] }));
    expect(times(m.text, 'a.txt')).toBe(1);
  });
  it('the model is sent the message as saved, once', () => {
    const data = userMessageData('/h/a.txt read it', ['/h/a.txt']);
    expect(rebuildHistory([line('1', data)])).toEqual([{ role: 'user', content: '/h/a.txt read it' }]);
  });
});

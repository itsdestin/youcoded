// @vitest-environment jsdom
// This device took a chat and could not start it: the person is told this device failed, sees the chat where it went back to (with what they had typed), or gets a way to try again when it stayed here.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_NOTICE_EVENT, type AppNoticeDetail } from '../src/renderer/utils/announce';
import { confirmStarted } from '../src/renderer/components/mesh/confirm-started';
import { noteCarried, takeCarried } from '../src/renderer/components/mesh/start-failed';
import { appendDraft } from '../src/renderer/state/chat-draft';

vi.mock('../src/renderer/state/chat-draft', async (load) => ({ ...(await load<object>()), appendDraft: vi.fn() }));

const notices: AppNoticeDetail[] = [];
const onNotice = (e: Event): void => { notices.push((e as CustomEvent<AppNoticeDetail>).detail); };
window.addEventListener(APP_NOTICE_EVENT, onNotice);
afterEach(() => { notices.length = 0; vi.mocked(appendDraft).mockClear(); delete (window as any).claude; });

const bridge = (failure: object) => {
  const openChat = vi.fn(async () => ({ ok: true, sessionId: 'watch-tab' }));
  const continueHere = vi.fn(async () => ({ ok: false, failure }));
  (window as any).claude = { mesh: { continueHere, openChat } };
  return { openChat, continueHere };
};

describe('a chat brought here that did not start', () => {
  it('went back: says this device could not start it, watches it there, and puts the typed words in that box', async () => {
    const b = bridge({ reason: 'cannot-start', here: true, back: 'claude-code:abc' });
    noteCarried('abc', { text: 'half a thought', paths: [] });
    confirmStarted({ chatId: 'claude-code:abc' }, 'abc', async () => true);
    await vi.waitFor(() => expect(appendDraft).toHaveBeenCalledWith('watch-tab', 'half a thought', []));
    expect(b.openChat).toHaveBeenCalledWith('claude-code:abc', true);
    expect(notices.map((n) => n.message)).toEqual(["This device couldn't start this chat."]);
    expect(notices[0].action).toBeUndefined();
  });
  it('stayed here: never claims it went anywhere, and offers to try again', async () => {
    const b = bridge({ reason: 'cannot-start', here: true, stayed: 'claude-code:abc' });
    const again = vi.fn(async () => true);
    confirmStarted({ chatId: 'claude-code:abc' }, 'abc', again);
    await vi.waitFor(() => expect(notices).toHaveLength(1));
    expect(again, 'tried once more by itself before saying anything').toHaveBeenCalledTimes(1);
    expect(notices[0]).toMatchObject({ message: "This device couldn't start this chat.", untilClosed: true, action: { label: 'Try again' } });
    notices[0].action!.onClick();
    await vi.waitFor(() => expect(b.continueHere).toHaveBeenCalledTimes(3));
    expect(again).toHaveBeenCalledTimes(2);
    expect(b.openChat).not.toHaveBeenCalled();
  });
  it('a chat that started keeps nothing aside', async () => {
    (window as any).claude = { mesh: { continueHere: vi.fn(async () => ({ ok: true, sessionId: 'abc' })) } };
    noteCarried('abc', { text: 'x', paths: [] });
    confirmStarted({ chatId: 'claude-code:abc' }, 'abc');
    await vi.waitFor(() => expect(takeCarried('abc')).toBeUndefined());
    expect(notices).toEqual([]);
  });
});

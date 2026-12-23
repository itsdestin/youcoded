// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConversationQueueActions } from '../src/renderer/state/conversation-queue-actions';
import { clearChatNotice, getChatNotice } from '../src/renderer/state/chat-notice-store';
import { QUEUE_ACTION_UNSURE } from '../src/renderer/utils/notice-words';
import type { QueuedItem } from '../src/shared/session-live-types';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

// Edit on a message waiting behind a running reply, in a chat on YouCoded's own engine.
describe('native queued message — Edit puts it back in the message box', () => {
  let fillDraft: ReturnType<typeof vi.fn<(text: string, files?: string[]) => void>>;
  let toast: ReturnType<typeof vi.fn<(value: unknown) => void>>;
  let hasDraft = false;
  let queue: QueuedItem[] = [];
  let removed = true;

  function actions() {
    return createConversationQueueActions({
      provider: () => 'native',
      composer: () => ({ hasDraft: () => hasDraft, fillDraft } as never),
      session: () => ({ queuedMessages: queue } as never),
      dispatch: vi.fn(),
      toast,
    });
  }

  beforeEach(() => {
    fillDraft = vi.fn<(text: string, files?: string[]) => void>(); toast = vi.fn<(value: unknown) => void>(); hasDraft = false; removed = true;
    (window as any).claude = { native: { queueRemove: vi.fn(async () => removed) } };
  });
  afterEach(() => { delete (window as any).claude; });

  it('gives back the words without the file paths, and the files as attachments', async () => {
    const content = '/home/u/shot.png /home/u/my notes.pdf compare these two';
    queue = [{ queueId: 'q1', content, timestamp: 1, attachments: ['/home/u/shot.png', '/home/u/my notes.pdf'] }];
    await actions().edit('s1', 'q1', content);
    expect(fillDraft).toHaveBeenCalledWith('compare these two', ['/home/u/shot.png', '/home/u/my notes.pdf']);
  });

  it('a files-only message comes back as files with an empty box', async () => {
    queue = [{ queueId: 'q1', content: '/tmp/paste-1.png', timestamp: 1, attachments: ['/tmp/paste-1.png'] }];
    await actions().edit('s1', 'q1', '/tmp/paste-1.png');
    expect(fillDraft).toHaveBeenCalledWith('', ['/tmp/paste-1.png']);
  });

  it('a message without files fills the words exactly as before', async () => {
    queue = [{ queueId: 'q1', content: 'just words', timestamp: 1 }];
    await actions().edit('s1', 'q1', 'just words');
    expect(fillDraft).toHaveBeenCalledWith('just words');
  });

  it('an older computer that lists no files: the words come back whole, as before', async () => {
    queue = [{ queueId: 'q1', content: '/home/u/a.png hi', timestamp: 1 }];
    await actions().edit('s1', 'q1', '/home/u/a.png hi');
    expect(fillDraft).toHaveBeenCalledWith('/home/u/a.png hi');
  });

  it('keeps the draft-in-progress and too-late refusals', async () => {
    queue = [{ queueId: 'q1', content: '/a.png hi', timestamp: 1, attachments: ['/a.png'] }];
    hasDraft = true;
    await actions().edit('s1', 'q1', '/a.png hi');
    expect(toast).toHaveBeenLastCalledWith('Finish or clear your current draft first.');
    hasDraft = false; removed = false;
    await actions().edit('s1', 'q1', '/a.png hi');
    expect(toast).toHaveBeenLastCalledWith('Already sending — too late to edit.');
    expect(fillDraft).not.toHaveBeenCalled();
  });
});

describe('native queued message — Edit while the screen moves on', () => {
  let shown = { sessionId: 's1', revision: 0, empty: true };
  const fillDraft = vi.fn(), returnToDraft = vi.fn();
  const make = () => createConversationQueueActions({
    provider: () => 'native',
    composer: () => ({ hasDraft: () => false, fillDraft, returnToDraft, queueDraftSnapshot: () => shown } as never),
    session: () => ({ queuedMessages: [] } as never), dispatch: vi.fn(), toast: vi.fn(),
  });
  beforeEach(() => { shown = { sessionId: 's1', revision: 0, empty: true }; fillDraft.mockReset(); returnToDraft.mockReset(); });
  afterEach(() => { delete (window as any).claude; clearChatNotice('s1'); vi.restoreAllMocks(); });

  it('a chat switched before the answer gets the words back in ITS box', async () => {
    (window as any).claude = { native: { queueRemove: vi.fn(async () => { shown = { sessionId: 's2', revision: 1, empty: true }; return true; }) } };
    await make().edit('s1', 'q1', 'words');
    expect(returnToDraft).toHaveBeenCalledWith('s1', 'words', []);
    expect(fillDraft).not.toHaveBeenCalled();
  });

  it('words typed before the answer are kept', async () => {
    (window as any).claude = { native: { queueRemove: vi.fn(async () => { shown = { sessionId: 's1', revision: 3, empty: false }; return true; }) } };
    await make().edit('s1', 'q1', 'words');
    expect(returnToDraft).toHaveBeenCalledWith('s1', 'words', []);
    expect(fillDraft).not.toHaveBeenCalled();
  });

  it('a lost answer keeps the words and says the change is not confirmed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    (window as any).claude = { native: { queueRemove: vi.fn(async () => { throw new Error('timed out'); }) } };
    await make().edit('s1', 'q1', 'words');
    expect(returnToDraft).toHaveBeenCalledWith('s1', 'words', []);
    expect(getChatNotice('s1')?.text).toBe(QUEUE_ACTION_UNSURE);
  });
});

describe('Claude Code queued message — Edit with words already in the box', () => {
  afterEach(() => { delete (window as any).claude; });
  it('says to finish or clear them, not that the draft changed', async () => {
    Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
    (window as any).claude = { session: { queue: { action: vi.fn() } } };
    const toast = vi.fn();
    await createConversationQueueActions({
      provider: () => 'claude', composer: () => ({ queueDraftSnapshot: () => ({ sessionId: 's', revision: 1, empty: false }) } as never),
      session: () => ({ queuedMessages: [] } as never), dispatch: vi.fn(), toast,
    }).edit('s', 'q1', 'queued');
    expect(toast).toHaveBeenCalledWith('Finish or clear your current draft first.');
  });
});

// An action the computer does not confirm never puts the computer's own words on screen.
describe('Claude Code queued message — an action the computer does not confirm', () => {
  afterEach(() => { delete (window as any).claude; clearChatNotice('s9'); vi.restoreAllMocks(); });

  it('shows one plain sentence in that chat\'s strip and sends the computer\'s own text to the console', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    (window as any).claude = { session: { queue: { action: vi.fn(async () => ({ status: 'rejected', message: 'Stale send epoch 7 (queue root mismatch)' })) } } };
    const toast = vi.fn();
    const a = createConversationQueueActions({ provider: () => 'claude', composer: () => null, session: () => ({ queuedMessages: [] } as never), dispatch: vi.fn(), toast });
    await a.sendNow('s9', 'q1');
    expect(toast).not.toHaveBeenCalled();
    expect(getChatNotice('s9')?.text).toBe(QUEUE_ACTION_UNSURE);
    expect(getChatNotice('s9')?.text).not.toMatch(/epoch|queue root/i);
    expect(warn).toHaveBeenCalledWith('[queue-action] not confirmed:', expect.objectContaining({ message: 'Stale send epoch 7 (queue root mismatch)' }));
  });
});

describe('Claude Code queued message — an Edit nobody confirmed', () => {
  afterEach(() => { delete (window as any).claude; window.localStorage?.clear(); vi.restoreAllMocks(); });

  it('says in plain words what to check, and offers Try again', async () => {
    Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
    (window as any).claude = { session: { queue: { action: vi.fn(async () => { throw new Error('timed out'); }) } } };
    const toast = vi.fn();
    const a = createConversationQueueActions({ provider: () => 'claude', composer: () => ({ queueDraftSnapshot: () => ({ sessionId: 's8', revision: 0, empty: true }) } as never), session: () => ({ queuedMessages: [{ queueId: 'q1', content: 'x', timestamp: 1, sendEpoch: 'e' }] } as never), dispatch: vi.fn(), toast });
    await a.edit('s8', 'q1', 'x');
    const shown = toast.mock.calls[0][0] as { message: string; actions: { label: string; onClick: () => void }[] };
    expect(shown.message).toBe("Can't tell if your queued message moved to the box. Check the box and the waiting list before sending.");
    expect(shown.actions[0].label).toBe('Try again');
    shown.actions[0].onClick();
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    expect(toast.mock.calls[1][0]).toBe(shown.message);
  });
});

// A message dismissed or cancelled must end up somewhere the person can see, with words that match what happened.
describe('queued message — dismiss, cancel and a dropped connection', () => {
  let toast: ReturnType<typeof vi.fn<(value: unknown) => void>>;
  let dispatch: ReturnType<typeof vi.fn<(action: unknown) => void>>;
  const returnToDraft = vi.fn();
  const make = (provider: string, queue: QueuedItem[] = []) => createConversationQueueActions({
    provider: () => provider, composer: () => ({ hasDraft: () => false, fillDraft: vi.fn(), returnToDraft } as never),
    session: () => ({ queuedMessages: queue } as never), dispatch, toast,
  });
  beforeEach(() => { toast = vi.fn<(value: unknown) => void>(); dispatch = vi.fn<(action: unknown) => void>(); });
  afterEach(() => { delete (window as any).claude; clearChatNotice('s7'); vi.restoreAllMocks(); });

  it('a dismissed message the message box cannot take stays in the chat with its files, and claims no clipboard copy', async () => {
    (window as any).claude = { session: { queue: { action: vi.fn(async () => ({ status: 'done', restore: { text: 'look at this', attachments: ['/tmp/a.png'] } })) } } };
    await make('claude', [{ queueId: 'q1', content: 'x', timestamp: 1, status: 'uncertain' }]).cancel('s7', 'q1');
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'UNSENT_RETAINED', sessionId: 's7', content: '/tmp/a.png look at this', attachments: ['/tmp/a.png'], note: 'unsure' }));
    expect(toast).not.toHaveBeenCalled();
  });

  it('Cancel on a message already being sent says it was too late, not that the app cannot tell', async () => {
    (window as any).claude = { native: { queueRemove: vi.fn(async () => false), queueSendNow: vi.fn(async () => false) } };
    await make('native').cancel('s7', 'q1');
    expect(getChatNotice('s7')?.text).toBe('Already sending — too late to cancel.');
    await make('native').sendNow('s7', 'q1');
    expect(getChatNotice('s7')?.text).toBe('Already sending.');
    expect(toast).not.toHaveBeenCalled();
  });

  it('says the same in a Claude Code chat', async () => {
    (window as any).claude = { session: { queue: { action: vi.fn(async () => ({ status: 'rejected', message: 'Item is no longer waiting', reason: 'not-waiting' })) } } };
    await make('claude').cancel('s7', 'q1');
    expect(getChatNotice('s7')?.text).toBe('Already sending — too late to cancel.');
    await make('claude').sendNow('s7', 'q1');
    expect(getChatNotice('s7')?.text).toBe('Already sending.');
  });

  it('a Cancel or Edit that gets no answer says so', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    (window as any).claude = { native: { queueRemove: vi.fn(async () => { throw new Error('timed out'); }) } };
    await make('native').cancel('s7', 'q1');
    expect(getChatNotice('s7')?.text).toBe(QUEUE_ACTION_UNSURE);
    clearChatNotice('s7');
    await make('native').edit('s7', 'q1', 'words');
    expect(getChatNotice('s7')?.text).toBe(QUEUE_ACTION_UNSURE);
    expect(returnToDraft).toHaveBeenCalledWith('s7', 'words', []);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('while disconnected nothing is sent or held to run later', async () => {
    const queueRemove = vi.fn(), queueSendNow = vi.fn(), action = vi.fn();
    (window as any).claude = { session: { canSend: () => false, queue: { action } }, native: { queueRemove, queueSendNow } };
    for (const provider of ['native', 'claude']) {
      const a = make(provider);
      await a.cancel('s7', 'q1'); await a.edit('s7', 'q1', 'words'); await a.sendNow('s7', 'q1');
    }
    expect(queueRemove).not.toHaveBeenCalled(); expect(queueSendNow).not.toHaveBeenCalled(); expect(action).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});

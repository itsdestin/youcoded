// @vitest-environment jsdom
// A Claude Code message the chat could not take must stay somewhere: back in the box, or as a not-sent bubble.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { announce } from '../src/renderer/utils/announce';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import { sendToClaudeCode, RESTORE_UNSENT_EVENT } from '../src/renderer/state/submit-outgoing';
import { allPendingQueueSends } from '../src/renderer/state/pending-queue-send';
vi.mock('../src/renderer/utils/announce', () => ({ announce: vi.fn() }));

beforeEach(() => Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true }));
afterEach(() => { delete (window as any).claude; window.localStorage.clear(); });

const send = (action: (sid: string, a: any) => Promise<any>) => {
  (window as any).claude = { session: { queue: { action: vi.fn(action) }, sendInput: vi.fn() } };
  const dispatch = vi.fn();
  sendToClaudeCode({ sessionId: 's', provider: 'claude', ptyText: 'my words', content: '/p/a.png my words', paths: ['/p/a.png'], dispatch });
  return dispatch;
};
const retained = (dispatch: ReturnType<typeof vi.fn>) => dispatch.mock.calls.map(([a]) => a).filter((a) => a.type === 'UNSENT_RETAINED');
const identity = { status: 'identity', identity: { queueId: 'root', sendEpoch: 'epoch' } };

describe('a refused queue send', () => {
  it('keeps a not-sent bubble with its files when no message box can take the words back', async () => {
    const dispatch = send(async () => ({ status: 'rejected', message: 'not linked' }));
    await vi.waitFor(() => expect(retained(dispatch)).toHaveLength(1));
    expect(retained(dispatch)[0]).toMatchObject({ sessionId: 's', content: '/p/a.png my words', attachments: ['/p/a.png'], note: 'not-sent' });
  });

  it('draws no bubble when the box took the words back', async () => {
    const take = (e: Event) => { (e as CustomEvent).detail.restored = true; };
    window.addEventListener(RESTORE_UNSENT_EVENT, take);
    const restored = vi.fn();
    window.addEventListener(RESTORE_UNSENT_EVENT, restored);
    const dispatch = send(async () => ({ status: 'rejected', message: 'not linked' }));
    await vi.waitFor(() => expect(restored).toHaveBeenCalled());
    window.removeEventListener(RESTORE_UNSENT_EVENT, take);
    window.removeEventListener(RESTORE_UNSENT_EVENT, restored);
    expect(retained(dispatch)).toHaveLength(0);
  });

  it('a queue that refuses the message itself also leaves a bubble, and forgets its saved copy', async () => {
    const dispatch = send(async (_s, a) => (a.kind === 'identity' ? identity : { status: 'rejected', message: 'missing file' }));
    await vi.waitFor(() => expect(retained(dispatch)).toHaveLength(1));
    expect(retained(dispatch)[0]).toMatchObject({ note: 'not-sent' });
    expect(allPendingQueueSends()).toHaveLength(0);
  });

  it('says which attached file is gone', async () => {
    vi.mocked(announce).mockClear();
    send(async (_s, a) => (a.kind === 'identity' ? identity : { status: 'rejected', message: 'missing', missingFile: '/home/me/report.pdf' }));
    await vi.waitFor(() => expect(announce).toHaveBeenCalledWith('Your message wasn\'t sent: "report.pdf" is no longer there.'));
  });

  it('an unanswered send stays saved for the later check and draws no second copy', async () => {
    const restored = vi.fn();
    window.addEventListener(RESTORE_UNSENT_EVENT, restored);
    const dispatch = send(async (_s, a) => { if (a.kind === 'identity') return identity; throw new Error('lost ack'); });
    await vi.waitFor(() => expect(restored).toHaveBeenCalled());
    window.removeEventListener(RESTORE_UNSENT_EVENT, restored);
    expect(retained(dispatch)).toHaveLength(0);
    expect(allPendingQueueSends()).toHaveLength(1);
  });
});

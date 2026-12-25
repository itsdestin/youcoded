import { describe, it, expect, vi, afterEach } from 'vitest';
import { answerFromInbox } from '../src/renderer/state/inbox-answer';

afterEach(() => { vi.unstubAllGlobals(); });
const stub = (delivered: boolean, closed: Record<string, string> = {}) => vi.stubGlobal('window', { claude: {
  session: { respondToPermission: vi.fn(async () => delivered) },
  inbox: { list: vi.fn(async () => ({ items: [], dot: false, closed })) },
} });
const answer = (dispatch = vi.fn(), sessionId: string | null = 's') => answerFromInbox({ sessionId, requestId: 'r', decision: {}, dispatch });

describe('answering from the Inbox', () => {
  it('clears the chat\'s own card after an accepted answer', async () => {
    stub(true);
    const dispatch = vi.fn();
    await expect(answer(dispatch)).resolves.toBe('answered');
    expect(dispatch).toHaveBeenCalledWith({ type: 'PERMISSION_RESPONDED', sessionId: 's', requestId: 'r' });
  });

  it('says whether a refused press was too late or the question just closed', async () => {
    const dispatch = vi.fn();
    stub(false, { r: 'answered' });
    await expect(answer(dispatch)).resolves.toBe('already-answered');
    stub(false, { r: 'closed' });
    await expect(answer(dispatch)).resolves.toBe('closed');
    stub(false);
    await expect(answer(dispatch)).resolves.toBe('failed');
    expect(dispatch).not.toHaveBeenCalled();
  });
});

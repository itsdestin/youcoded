// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import { routeSessionLive } from '../src/renderer/state/transcript-batch';
import { sendToClaudeCode, settleSavedQueueSends, RESTORE_UNSENT_EVENT } from '../src/renderer/state/submit-outgoing';
import { reusableSend, allUnconfirmedSends } from '../src/renderer/state/unconfirmed-sends';
import { announce } from '../src/renderer/utils/announce';
import { CHAT_COULDNT_TAKE_MESSAGE, CHAT_NOT_ANSWERING } from '../src/renderer/utils/notice-words';

vi.mock('../src/renderer/utils/announce', () => ({ announce: vi.fn() }));
beforeEach(() => Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true }));
afterEach(() => { delete (window as any).claude; window.localStorage.clear(); vi.mocked(announce).mockClear(); });

// Pressing Send in a Claude Code chat: the message goes to the computer's queue, never straight to the terminal.
const ID = { queueId: 'root', sendEpoch: 'epoch' };
const queued = (a: any) => ({ status: 'queued', identity: ID, itemId: 'item', sendId: a.payload.sendId });
/** Install a fake queue; `handler` answers anything that is not the identity question. */
function queue(handler: (a: any) => any = queued) {
  const action = vi.fn(async (_sid: string, a: any) => (a.kind === 'identity' ? { status: 'identity', identity: ID } : handler(a)));
  const sendInput = vi.fn(); (window as any).claude = { session: { queue: { action }, sendInput } }; return { action, sendInput };
}
const send = (text: string, extra: Record<string, unknown> = {}, sessionId = 's') => sendToClaudeCode({ sessionId, provider: 'claude', ptyText: text, content: text, paths: [], dispatch: vi.fn(), ...extra } as never);
const saved = (text: string, paths: string[] = []) => reusableSend(true, 's', text, paths)?.request;
const enqueues = (action: { mock: { calls: any[][] } }) => action.mock.calls.filter(([, a]) => a.kind === 'enqueue').map(([, a]) => a);
/** Listen for the words being put back into the message box; `box()` says whether the box is free to take them. */
function restoring(box: () => boolean) {
  const restored: string[] = []; const listener = (e: Event) => { const d = (e as CustomEvent).detail; if (!box()) return; restored.push(d.text); d.restored = true; };
  window.addEventListener(RESTORE_UNSENT_EVENT, listener); return { restored, stop: () => window.removeEventListener(RESTORE_UNSENT_EVENT, listener) };
}

describe('sending to a Claude Code chat goes through the host queue', () => {
  it('draws an idle send at once, takes it down if the queue refuses, and never draws a slash command', async () => {
    let refuse = false; const { action } = queue(a => (refuse ? { status: 'rejected', message: 'Queue full' } : queued(a)));
    const dispatch = vi.fn(); send('hi', { dispatch, drawNow: true });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'USER_PROMPT', content: 'hi', sendTransport: 'queue' })); // before the queue answered anything
    await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(2)); expect(dispatch.mock.calls.some(([a]) => a.type === 'SEND_DISCARD')).toBe(false);
    refuse = true; const refused = vi.fn(); send('no room', { dispatch: refused, drawNow: true });
    await vi.waitFor(() => expect(refused).toHaveBeenCalledWith(expect.objectContaining({ type: 'SEND_DISCARD' })));
    const slash = vi.fn(); send('/compact', { dispatch: slash, drawNow: true }); expect(slash).not.toHaveBeenCalled();
  });

  it('sends the original words and files with the captured queue identity, and draws nothing itself', async () => {
    const { action, sendInput } = queue(); const dispatch = vi.fn();
    send('sanitized', { originalText: 'é\nexact @file', content: 'display', paths: ['/tmp/image'], dispatch });
    await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(action.mock.calls[1][1]).toMatchObject({ queueId: 'root', payload: { sendEpoch: 'epoch', originalText: 'é\nexact @file', attachments: ['/tmp/image'], displayContent: 'display' } });
    expect(dispatch).not.toHaveBeenCalled(); expect(sendInput).not.toHaveBeenCalled();
  });

  it('keeps identical rapid sends distinct while the first answer is pending, and forgets both once answered', async () => {
    const requests: any[] = []; const releases: (() => void)[] = [];
    queue(async a => { requests.push(structuredClone(a)); await new Promise<void>(r => releases.push(r)); return { status: 'queued' }; });
    send('hi', { sessionId: 'rapid' }); await vi.waitFor(() => expect(requests).toHaveLength(1));
    send('hi', { sessionId: 'rapid' }); await vi.waitFor(() => expect(requests).toHaveLength(2));
    releases.forEach(r => r()); await vi.waitFor(() => expect(allUnconfirmedSends().filter((r) => r.sessionId === 'rapid')).toEqual([]));
    expect(new Set(requests.map(r => r.payload.sendId)).size).toBe(2);
  });

  it('never falls back to Enter after an uncertain send, keeps the message on screen, and keeps its identity across a reload', async () => {
    const requests: any[] = []; const { action, sendInput } = queue(a => { requests.push(structuredClone(a)); if (requests.length === 1) throw Error('lost ack'); return { status: 'queued' }; });
    const dispatch = vi.fn(); send('exact', { content: 'display', paths: ['/tmp/image'], dispatch });
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1)); expect(saved('exact', ['/tmp/image'])?.payload.sendEpoch).toBe('epoch');
    // The box did not take the words back, so they stay on screen under the same send id instead of vanishing.
    expect(dispatch.mock.calls[0][0]).toMatchObject({ type: 'UNSENT_RETAINED', content: 'display', note: 'unsure', sendId: requests[0].payload.sendId, sendTransport: 'queue' });
    expect(sendInput).not.toHaveBeenCalled();
    vi.resetModules(); const reloaded = await import('../src/renderer/state/submit-outgoing');
    reloaded.sendToClaudeCode({ sessionId: 's', provider: 'claude', ptyText: 'exact', content: 'display', paths: ['/tmp/image'], dispatch: vi.fn() } as never);
    await vi.waitFor(() => expect(requests).toHaveLength(2)); expect(requests[1]).toEqual(requests[0]); // the identical id, so it can never arrive twice
    expect(action.mock.calls.filter(([, a]) => a.kind === 'identity')).toHaveLength(1);
    await vi.waitFor(() => expect(saved('exact', ['/tmp/image'])).toBeUndefined());
  });

  it('does not hold a different message behind an unconfirmed one, but settles the earlier one by asking the queue', async () => {
    const seen: string[] = []; let lookups = 0;
    const { action } = queue(a => { if (a.kind === 'lookup') { lookups++; return { status: 'lookup', identity: ID, found: true }; } seen.push(a.payload.originalText); if (seen.length === 1) throw Error('lost ack'); return { status: 'queued' }; });
    send('first'); await vi.waitFor(() => expect(saved('first', [])).toBeDefined());
    send('second'); await vi.waitFor(() => expect(seen).toEqual(['first', 'second']));
    await vi.waitFor(() => expect(lookups).toBe(1)); expect(saved('first', [])).toBeUndefined(); expect(enqueues(action)).toHaveLength(2); // the queue had it: forgotten, nothing restored
  });

  it('puts an unreceived message back in an empty message box only, and keeps it when the queue cannot say or cannot be reached', async () => {
    let reply: any = { status: 'lookup', identity: ID, found: false };
    queue(a => { if (a.kind === 'lookup') { if (reply instanceof Error) throw reply; return reply; } throw Error('lost ack'); });
    send('lost words'); await vi.waitFor(() => expect(saved('lost words')).toBeDefined());
    let free = false; const box = restoring(() => free);
    try {
      await settleSavedQueueSends(); expect(saved('lost words')).toBeDefined(); // box busy: kept, never lost
      free = true; await settleSavedQueueSends(); expect(box.restored).toEqual(['lost words']); expect(saved('lost words')).toBeUndefined();
      // Putting the words back clears the saved send and its id, so only a clear "never got it" may do so.
      for (const unclear of [{ status: 'rejected', message: 'Invalid queue action.' }, { status: 'unavailable' }, new Error('no connection')]) {
        reply = unclear; send('maybe sent'); await vi.waitFor(() => expect(saved('maybe sent')).toBeDefined()); box.restored.length = 0;
        await settleSavedQueueSends(); expect(box.restored).toEqual([]); expect(saved('maybe sent')).toBeDefined();
        window.localStorage.clear();
      }
    } finally { box.stop(); }
  });

  it('waits out a queue that is not ready yet, then says it could not send and gives the words back; a lasting refusal is answered at once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let asks = 0; const ready = { action: vi.fn(async (_s: string, a: any) => a.kind === 'identity' ? (++asks < 3 ? { status: 'unknown', retryable: true } : { status: 'identity', identity: ID }) : queued(a)) };
      (window as any).claude = { session: { queue: ready, sendInput: vi.fn() } }; const dispatch = vi.fn();
      send('after waking', { dispatch, drawNow: true }); await vi.advanceTimersByTimeAsync(2500);
      await vi.waitFor(() => expect(ready.action.mock.calls.some(([, a]) => a.kind === 'enqueue')).toBe(true));
      expect(dispatch.mock.calls.some(([a]) => a.type === 'SEND_DISCARD')).toBe(false); expect(announce).not.toHaveBeenCalled(); // one "not yet" was not a refusal
      const stuck = { action: vi.fn(async () => ({ status: 'rejected', message: 'still starting', retryable: true })) };
      (window as any).claude = { session: { queue: stuck, sendInput: vi.fn() } }; const restored = vi.fn(); const stuckDispatch = vi.fn();
      window.addEventListener(RESTORE_UNSENT_EVENT, restored);
      try {
        send('stuck', { dispatch: stuckDispatch, drawNow: true }); await vi.advanceTimersByTimeAsync(12000);
        await vi.waitFor(() => expect(announce).toHaveBeenCalledWith(CHAT_NOT_ANSWERING));
        expect(restored).toHaveBeenCalledTimes(1); expect(stuckDispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'SEND_DISCARD' }));
        expect(stuck.action.mock.calls.length).toBeGreaterThan(5); expect(stuck.action.mock.calls.every(([, a]: any) => a.kind === 'identity')).toBe(true);
      } finally { window.removeEventListener(RESTORE_UNSENT_EVENT, restored); }
    } finally { vi.useRealTimers(); }
    vi.mocked(announce).mockClear(); const lasting = { action: vi.fn(async () => ({ status: 'rejected', message: 'Queue already bound' })) };
    (window as any).claude = { session: { queue: lasting, sendInput: vi.fn() } };
    send('x'); await vi.waitFor(() => expect(announce).toHaveBeenCalledWith(CHAT_COULDNT_TAKE_MESSAGE)); expect(lasting.action).toHaveBeenCalledTimes(1);
  });

  it('sends pressed while the queue is catching up share one wait and go out in order', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      let ready = false; const order: string[] = [];
      const action = vi.fn(async (_s: string, a: any) => { if (a.kind === 'identity') return ready ? { status: 'identity', identity: ID } : { status: 'unknown', message: 'not yet', retryable: true }; order.push(a.payload.originalText); return queued(a); });
      (window as any).claude = { session: { queue: { action }, sendInput: vi.fn() } };
      send('one'); send('two'); await vi.advanceTimersByTimeAsync(2500);
      const asked = action.mock.calls.length; ready = true; await vi.advanceTimersByTimeAsync(1500);
      await vi.waitFor(() => expect(order).toEqual(['one', 'two'])); expect(asked).toBeLessThanOrEqual(3); // one shared wait asking once a second, not one per press
    } finally { vi.useRealTimers(); }
  });

  it('when unsure words are later put back in the box, they name their bubble so it can be taken down', async () => {
    queue(a => { if (a.kind === 'lookup') return { status: 'lookup', identity: ID, found: false }; throw Error('lost ack'); });
    const dispatch = vi.fn(); send('later', { dispatch }); await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    const taken: any[] = []; const listener = (e: Event) => { const d = (e as CustomEvent).detail; taken.push(d); d.restored = true; };
    window.addEventListener(RESTORE_UNSENT_EVENT, listener);
    try { await settleSavedQueueSends(); } finally { window.removeEventListener(RESTORE_UNSENT_EVENT, listener); }
    expect(taken).toEqual([expect.objectContaining({ text: 'later', sendId: dispatch.mock.calls[0][0].sendId })]);
  });

  it('a refused send the box does not take back stays on screen with its files, and the next press asks under a fresh identity', async () => {
    let epoch = 0; const action = vi.fn(async (_s: string, a: any) => a.kind === 'identity'
      ? { status: 'identity', identity: { queueId: 'root', sendEpoch: 'e' + (++epoch) } }
      : a.payload.sendEpoch === 'e1' ? { status: 'rejected', message: 'Conversation identity changed.' } : { status: 'queued' });
    (window as any).claude = { session: { queue: { action }, sendInput: vi.fn() } };
    const dispatch = vi.fn(); const extra = { content: '/tmp/a keep me', paths: ['/tmp/a'], dispatch };
    send('keep me', extra);
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'UNSENT_RETAINED', content: '/tmp/a keep me', attachments: ['/tmp/a'], note: 'not-sent' })));
    expect(saved('keep me', ['/tmp/a'])).toBeUndefined(); // kept, its stale id would be refused forever
    send('keep me', extra);
    await vi.waitFor(() => expect(action.mock.calls.map(([, a]) => a.kind)).toEqual(['identity', 'enqueue', 'identity', 'enqueue']));
  });

  it('a lasting refusal after a lost answer drops the old request and does not claim it was not sent', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {}); let tries = 0;
    queue(a => { if (a.kind === 'lookup') return { status: 'unavailable' }; if (++tries === 1) throw Error('lost ack'); return { status: 'rejected', message: 'Conversation identity changed.' }; });
    const dispatch = vi.fn(); const restored = vi.fn(); window.addEventListener(RESTORE_UNSENT_EVENT, restored);
    try {
      send('old', { dispatch }); await vi.waitFor(() => expect(restored).toHaveBeenCalledTimes(1));
      dispatch.mockClear(); send('old', { dispatch }); await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    } finally { window.removeEventListener(RESTORE_UNSENT_EVENT, restored); }
    expect(saved('old')).toBeUndefined();
    expect(dispatch.mock.calls[0][0]).toMatchObject({ type: 'UNSENT_RETAINED', note: 'unsure' });
    expect(announce).not.toHaveBeenCalled();
  });

  it('a refusal with a known file reason says which, not the general sentence', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {}); const said: string[] = [];
    for (const reason of ['too-many-files', 'file-too-large', 'file-unreadable']) {
      vi.mocked(announce).mockClear(); queue(() => ({ status: 'rejected', message: 'technical text', reason })); send(reason);
      await vi.waitFor(() => expect(announce).toHaveBeenCalled()); said.push(vi.mocked(announce).mock.calls[0][0] as string);
    }
    expect(new Set(said).size).toBe(3); expect(said).not.toContain(CHAT_COULDNT_TAKE_MESSAGE); expect(said).not.toContain('technical text');
    expect(said[0]).toContain('32'); expect(said[1]).toContain('32'); // the limits
    // Each sentence goes with its own reason.
    expect(said[0]).toContain('files at once'); expect(said[1]).toContain('too large'); expect(said[2]).toContain("couldn't be read");
  });

  it('an unreadable saved send never blocks later messages in the conversation', async () => {
    window.localStorage.setItem('youcoded:pending-queue-send:s:broken', '{not json');
    window.localStorage.setItem('youcoded:pending-queue-send:s:odd', JSON.stringify({ kind: 'enqueue', queueId: 'root' }));
    const { action } = queue(); send('still works');
    await vi.waitFor(() => expect(enqueues(action).some(a => a.payload.originalText === 'still works')).toBe(true)); expect(announce).not.toHaveBeenCalled();
  });
});

describe('a send pressed while the chat is still linking', () => {
  const notYet = { status: 'rejected', retryable: true, message: 'Conversation queue is still starting.' };
  const linked = () => routeSessionLive({ kind: 'queue', sessionId: 'early', queue: [] } as never, { batcher: { push: vi.fn() }, contextTokens: () => null });
  it('goes as soon as the computer says the queue is there, once, without waiting for the next retry', async () => {
    let ready = false; const sent: string[] = [];
    const action = vi.fn(async (_s: string, a: any) => (a.kind === 'identity' ? (ready ? { status: 'identity', identity: ID } : notYet) : (sent.push(a.payload.originalText), queued(a))));
    (window as any).claude = { session: { queue: { action }, sendInput: vi.fn() } };
    vi.useFakeTimers();
    try {
      send('/compact', {}, 'early'); send('second', {}, 'early');
      await vi.advanceTimersByTimeAsync(100); expect(sent).toEqual([]);
      ready = true; linked(); await vi.advanceTimersByTimeAsync(50);
      expect(sent).toEqual(['/compact', 'second']);
      await vi.advanceTimersByTimeAsync(20_000); expect(sent).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });
});

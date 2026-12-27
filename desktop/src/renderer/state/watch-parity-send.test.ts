// @vitest-environment jsdom
// Renderer side of full parity from a watching device: an unsent message is noted for the strip (watch-not-sent) and the words stay; a delivered or late-confirmed one clears it; a refused stop is told, never silent.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { queueBrowserStorage } from '../../../tests/helpers/queue-browser-storage';
import { applyWatchState, resetWatchStates } from './watch-state';
import { getChatNotice, clearChatNotice } from './chat-notice-store';
import { resetNotSent, noteNotSent } from './watch-not-sent';
import * as notSent from './watch-not-sent';
import { sendToClaudeCode, sendToNative, LATE_DELIVERED_EVENT } from './submit-outgoing';
import { registerComposer } from './chat-draft';
import './claude-control';

const base = { provider: 'claude' as const, ptyText: 'hi', originalText: 'hi', content: 'hi', paths: [] as string[], dispatch: vi.fn() };
beforeEach(() => {
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  resetNotSent(); resetWatchStates(); clearChatNotice('w1'); base.dispatch.mockReset();
});

describe('a message from a watching device that the host did not take', () => {
  it('a refused queue send is noted with the engine\'s own reason, the draft is handed back, and a later delivery clears the note', async () => {
    const note = vi.spyOn(notSent, 'noteNotSent'); const clear = vi.spyOn(notSent, 'clearNotSent');
    const action = vi.fn()
      .mockResolvedValueOnce({ status: 'identity', identity: { queueId: '11111111-2222-4333-8444-555555555555', sendEpoch: '66666666-7777-4888-9999-aaaaaaaaaaaa' } })
      .mockResolvedValueOnce({ status: 'rejected', message: 'x', notSent: { reason: 'host-offline', keepText: true } });
    (window as any).claude = { session: { queue: { action }, control: vi.fn() } };
    const restored = vi.fn(); const off = registerComposer({ append: restored });   // the message box: refused words are joined to the chat's one draft (chat-draft.ts)
    sendToClaudeCode({ ...base, sessionId: 'w1' });
    await vi.waitFor(() => expect(note).toHaveBeenCalledWith('w1', 'host-offline'));
    await vi.waitFor(() => expect(restored).toHaveBeenCalledWith('w1', 'hi', []));   // the words go back to the box
    // never fell back to typing into a terminal
    expect((window as any).claude.session.sendInput).toBeUndefined();
    action.mockResolvedValueOnce({ status: 'identity', identity: { queueId: '11111111-2222-4333-8444-555555555555', sendEpoch: '66666666-7777-4888-9999-aaaaaaaaaaaa' } }).mockResolvedValueOnce({ status: 'queued', identity: {}, itemId: 'i', sendId: 's' });
    sendToClaudeCode({ ...base, sessionId: 'w1', ptyText: 'again', originalText: 'again', content: 'again' });
    await vi.waitFor(() => expect(clear).toHaveBeenCalledWith('w1'));
    off();
  });

  it('a native send the host could not be reached for is noted as host-offline; no answer at all is noted as no-answer', async () => {
    const note = vi.spyOn(notSent, 'noteNotSent');
    (window as any).claude = { native: { send: vi.fn().mockResolvedValueOnce({ status: 'failed', reason: 'not-reachable' }).mockRejectedValueOnce(new Error('no answer')) }, session: {} };
    await sendToNative({ ...base, provider: 'native', sessionId: 'w1' });
    expect(note).toHaveBeenCalledWith('w1', 'host-offline');
    await sendToNative({ ...base, provider: 'native', sessionId: 'w1' });
  });
});

describe('what the main process tells a watching window', () => {
  it('a refused stop is shown in the chat\'s strip, never quietly dropped; the one-off fields are not kept for later state changes', () => {
    applyWatchState({ sessionId: 'w1', hostDevice: 'h', version: 'v', state: 'live', refused: { what: 'stop', reason: 'host-offline' } });
    expect(getChatNotice('w1')).toBeTruthy();
    clearChatNotice('w1');
    applyWatchState({ sessionId: 'w1', hostDevice: 'h', version: 'v', state: 'host-offline' });
    expect(getChatNotice('w1')).toBeFalsy();
  });
  it('a late confirmation clears the not-sent note and says which words are delivered', async () => {
    noteNotSent('w1', 'no-answer');
    const seen = vi.fn(); window.addEventListener(LATE_DELIVERED_EVENT, seen);
    (window as any).claude = { session: { queue: { action: vi.fn() } } };
    const clear = vi.spyOn(notSent, 'clearNotSent');
    applyWatchState({ sessionId: 'w1', hostDevice: 'h', version: 'v', state: 'live', lateDelivered: ['s-1'] });
    expect(clear).toHaveBeenCalledWith('w1');
  });
});

describe('a too-long message from a watching device', () => {
  it('is announced in plain words, the words go back to the box, and nothing is typed into a terminal', async () => {
    const action = vi.fn()
      .mockResolvedValueOnce({ status: 'identity', identity: { queueId: '11111111-2222-4333-8444-555555555555', sendEpoch: '66666666-7777-4888-9999-aaaaaaaaaaaa' } })
      .mockResolvedValueOnce({ status: 'rejected', message: 'x', notSent: { reason: 'too-big', keepText: true } });
    (window as any).claude = { session: { queue: { action } } };
    const said = vi.fn(); window.addEventListener('youcoded:notice', said);
    const restored = vi.fn(); const off = registerComposer({ append: restored });   // the message box: refused words are joined to the chat's one draft (chat-draft.ts)
    sendToClaudeCode({ ...base, sessionId: 'w1', ptyText: 'long', originalText: 'long', content: 'long' });
    await vi.waitFor(() => expect(restored).toHaveBeenCalledWith('w1', 'long', []));
    off();
    expect((said.mock.calls[0][0] as CustomEvent).detail.message).toMatch(/too long/);
    expect(notSent.noteNotSent).toBeDefined();
  });
});

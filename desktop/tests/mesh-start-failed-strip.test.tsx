// @vitest-environment jsdom
// A chat this device was to run whose program did not start: the watched tab carries the red box with the real cause, from the Mesh's own record.
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WatchStrip } from '../src/renderer/components/mesh/WatchChat';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';

afterEach(() => { cleanup(); resetWatchStates(); delete (window as any).claude; });

const version = 'aa11';
const fact = { chatId: 'claude-code:x', startFailed: { version, detail: 'exit code 7', from: { id: 'lap', name: 'Laptop' } } };

describe('a watched tab of a chat that did not start here', () => {
  it('shows the failure with Try again and Send back, and drops it when the record goes', async () => {
    let facts: object[] = [fact];
    let poke = (): void => {};
    const continueHere = vi.fn(async () => ({ ok: false, failure: { reason: 'cannot-start', here: true, stayed: 'claude-code:x' } }));
    (window as any).claude = { mesh: { chats: async () => facts, state: async () => ({ on: false }), onNoticesChanged: (cb: () => void) => { poke = cb; return () => {}; }, continueHere }, on: {} };
    applyWatchState({ sessionId: 's1', hostDevice: 'lap', version, state: 'not-hosted' });
    render(<WatchStrip sessionId="s1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('This device couldn’t start this chat.');
    expect(screen.getByRole('button', { name: 'Send back to Laptop' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(continueHere).toHaveBeenCalledWith({ chatId: 'claude-code:x' }));
    facts = [];
    poke();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('a tab that knows its chat asks for that chat alone, and shows a record that appears after it opened', async () => {
    let facts: object[] = [{ chatId: fact.chatId }];
    let poke = (): void => {};
    const chats = vi.fn(async () => facts);
    (window as any).claude = { mesh: { chats, state: async () => ({ on: false }), onNoticesChanged: (cb: () => void) => { poke = cb; return () => {}; } }, on: {} };
    applyWatchState({ sessionId: 's2', hostDevice: 'lap', version, chatId: fact.chatId, state: 'not-hosted' });
    render(<WatchStrip sessionId="s2" />);
    await waitFor(() => expect(chats).toHaveBeenCalledWith(fact.chatId));
    expect(screen.queryByRole('alert')).toBeNull();
    facts = [fact];
    act(() => poke());
    expect(await screen.findByRole('alert')).toHaveTextContent('This device couldn’t start this chat.');
    facts = [{ chatId: fact.chatId }];
    act(() => poke());
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});

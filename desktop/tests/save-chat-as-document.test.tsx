// @vitest-environment jsdom
// "Save as document" in Session details.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { ChatProvider, useChatDispatch } from '../src/renderer/state/chat-context';
import { SaveChatCard } from '../src/renderer/components/tags/SaveChatCard';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete (window as any).claude; delete (window as any).YouCodedHost; });

describe('Save as document', () => {
  const card = (exportDocument: (r: unknown) => Promise<unknown>) => {
    const fn = vi.fn(exportDocument);
    (window as any).claude = { session: { exportDocument: fn } };
    render(<ChatProvider><SaveChatCard chat={{ sessionId: 's', provider: 'native' }} title="My chat" /></ChatProvider>);
    return fn;
  };

  it('is off for an open chat with no messages', async () => {
    const OpenChat = () => {
      const dispatch = useChatDispatch();
      useEffect(() => { dispatch({ type: 'SESSION_INIT', sessionId: 's' }); }, [dispatch]);
      return <SaveChatCard chat={{ sessionId: 's' }} title="New chat" />;
    };
    render(<ChatProvider><OpenChat /></ChatProvider>);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled());
    expect(screen.getByText('Nothing to save yet')).toBeInTheDocument();
  });

  it('asks for this chat by name', async () => {
    const fn = card(async () => ({ ok: true, saved: true, fileName: 'My chat.md' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fn).toHaveBeenCalledWith({ sessionId: 's', provider: 'native', title: 'My chat' }));
  });

  it('a failed save shows the reason with Try again', async () => {
    const fn = card(async () => ({ ok: false, error: "Couldn't save the file: ENOSPC: no space left on device" }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('alert');
    expect(screen.getByRole('alert')).toHaveTextContent('no space left on device');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(fn).toHaveBeenCalledTimes(2));
  });

  it('closing the save box shows nothing', async () => {
    const fn = card(async () => ({ ok: false, canceled: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    expect(fn).toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a browser downloads the words under the document name', async () => {
    const clicked: string[] = [];
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    const spy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this.download); });
    card(async () => ({ ok: true, saved: false, fileName: 'My chat.md', markdown: '# My chat' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(clicked).toEqual(['My chat.md']));
    spy.mockRestore();
  });

  it('the phone app hands the words to its own save box', async () => {
    const sent: Array<{ type: string; payload: any }> = [];
    (window as any).YouCodedHost = {
      invoke: (id: string, type: string, json: string) => {
        sent.push({ type, payload: JSON.parse(json) });
        queueMicrotask(() => (window as any).__youcodedHost.reply(id, JSON.stringify({ saved: true })));
      },
    };
    const { setAndroidHostEventSink } = await import('../src/renderer/android-local-bridge');
    setAndroidHostEventSink(() => {});
    card(async () => ({ ok: true, saved: false, fileName: 'My chat.md', markdown: '# My chat' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toEqual([{ type: 'android:save-text-file', payload: { name: 'My chat.md', text: '# My chat' } }]));
  });

  // The person may take their time choosing a folder: that is not the phone failing to answer.
  it('a save box left open for minutes is not reported as a failure', async () => {
    let answer: (() => void) | undefined;
    (window as any).YouCodedHost = {
      invoke: (id: string) => { answer = () => (window as any).__youcodedHost.reply(id, JSON.stringify({ saved: true })); },
    };
    const { setAndroidHostEventSink, saveTextOnPhone } = await import('../src/renderer/android-local-bridge');
    setAndroidHostEventSink(() => {});
    vi.useFakeTimers();
    try {
      const saved = saveTextOnPhone('My chat.md', '# My chat');
      const settled = saved.then(() => 'saved', (e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      answer!();
      await expect(settled).resolves.toBe('saved');
    } finally { vi.useRealTimers(); }
  });
});

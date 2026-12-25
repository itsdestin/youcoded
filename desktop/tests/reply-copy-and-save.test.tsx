// @vitest-environment jsdom
// The copy button on a finished reply, and "Save as document" in Session details.
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { ChatProvider, useChatDispatch } from '../src/renderer/state/chat-context';
import AssistantTurnBubble from '../src/renderer/components/AssistantTurnBubble';
import { SaveChatCard } from '../src/renderer/components/tags/SaveChatCard';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';
import type { AssistantTurn } from '../src/renderer/state/chat-types';
import type { ToolCallState, ToolGroupState } from '../src/shared/types';

vi.mock('../src/renderer/components/MarkdownContent', () => ({ default: ({ content }: { content: string }) => <div>{content}</div> }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete (window as any).claude; delete (window as any).YouCodedHost; });

const turn: AssistantTurn = {
  id: 't', timestamp: 0, stopReason: 'end_turn', model: null, usage: null, anthropicRequestId: null,
  segments: [
    { type: 'reasoning', messageId: 'r', content: 'SECRET THINKING' },
    { type: 'text', messageId: 'a', content: 'First **part**.' },
    { type: 'tool-group', groupId: 'g' },
    { type: 'text', messageId: 'b', content: 'Second part.' },
  ],
};
const toolCalls = new Map<string, ToolCallState>([['c', { toolUseId: 'c', toolName: 'Bash', input: { command: 'SECRET' }, response: 'SECRET OUTPUT', status: 'complete' }]]);
const toolGroups = new Map<string, ToolGroupState>([['g', { id: 'g', toolIds: ['c'] } as ToolGroupState]]);
const bubble = (t: AssistantTurn, streaming?: boolean) => render(
  <ChatProvider><AssistantTurnBubble turn={t} toolGroups={toolGroups} toolCalls={toolCalls} sessionId="s" showTimestamps={false} streaming={streaming} /></ChatProvider>,
);
const clipboard = (writeText: () => Promise<void>) => {
  const fn = vi.fn(writeText);
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: fn } });
  return fn;
};

describe('copy button on a reply', () => {
  it('is absent while the reply is being written', () => {
    bubble(turn, true);
    expect(screen.queryByRole('button', { name: 'Copy reply' })).toBeNull();
  });

  it('is absent on a reply with no words', () => {
    bubble({ ...turn, segments: [{ type: 'tool-group', groupId: 'g' }] });
    expect(screen.queryByRole('button', { name: 'Copy reply' })).toBeNull();
  });

  it('under a last card with no time line, a touch screen gives the button its own space', () => {
    bubble({ ...turn, segments: turn.segments.slice(0, 3) });
    const marked = screen.getByRole('button', { name: 'Copy reply' }).closest('[data-reply-copy]')!;
    expect(marked.getAttribute('data-reply-copy')).toBe('card');
    cleanup();
    bubble(turn);
    expect(screen.getByRole('button', { name: 'Copy reply' }).closest('[data-reply-copy]')!.getAttribute('data-reply-copy')).toBe('');
    expect(readFileSync('src/renderer/styles/globals.css', 'utf8')).toContain('.assistant-bubble:has(> [data-reply-copy="card"]):not(:has(> .bubble-timestamp)) { padding-bottom: 2rem; }');
    expect(readFileSync('src/renderer/styles/phone-density.css', 'utf8')).toContain('.assistant-bubble:has(> [data-reply-copy="card"]) {');
  });

  it('one per reply, hidden until hover or focus and faint on touch', () => {
    bubble(turn);
    const buttons = screen.getAllByRole('button', { name: 'Copy reply' });
    expect(buttons).toHaveLength(1);
    const reveal = buttons[0].closest('[data-reply-copy]')!;
    // The hover reveal is a stylesheet rule on the bubble (jsdom cannot hover), so read the sheet.
    expect(reveal.parentElement!.classList).toContain('assistant-bubble');
    expect(readFileSync('src/renderer/styles/globals.css', 'utf8')).toContain('.assistant-bubble:hover > [data-reply-copy] { opacity: 1; }');
    // styling-hook: these are how the buttons become reachable by keyboard and touch
    expect(reveal.className).toContain('focus-within:opacity-100');
    // styling-hook: these are how the buttons become reachable by keyboard and touch
    expect(reveal.className).toContain('touch-faint');
  });

  it('copies the whole reply, without reasoning or tool output, and shows the tick', async () => {
    const write = clipboard(async () => {});
    bubble(turn);
    fireEvent.click(screen.getByRole('button', { name: 'Copy reply' }));
    await screen.findByRole('button', { name: 'Copied' });
    expect(write).toHaveBeenCalledWith('First **part**.\n\nSecond part.');
  });

  it('a copy that fails says so in the usual toast, with no tick', async () => {
    clipboard(async () => { throw new Error('denied'); });
    const notices: string[] = [];
    const on = (e: Event) => notices.push((e as CustomEvent<{ message: string }>).detail.message);
    window.addEventListener(APP_NOTICE_EVENT, on);
    bubble(turn);
    fireEvent.click(screen.getByRole('button', { name: 'Copy reply' }));
    await waitFor(() => expect(notices).toEqual(["Couldn't copy."]));
    expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull();
    window.removeEventListener(APP_NOTICE_EVENT, on);
  });
});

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

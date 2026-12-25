// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
// A chat message must never be typed into a Claude Code pop-up (e.g. "Switch model?", which no hook
// reports): its Enter answers the pop-up and the message is lost.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { Terminal } from '@xterm/headless';
import { applyClaudeCodeWidths } from '../src/shared/terminal-widths';
import { visibleScreenTextOf } from '../src/shared/terminal-screen-text';
import { readInputFocus, inputIsBlocked, type InputBlock } from '../src/shared/cc-input-focus';

// The real "Switch model?" screen, as Claude Code 2.1.287 draws it (message box gone, a rule and the pop-up body in its place).
const POPUP = [
  '> /model haiku',
  '  ⎿  Set model to Haiku 4.5',
  '',
  '─'.repeat(60),
  '  Switch model?',
  '  Your next response will be slower and use more tokens',
  '  ❯ 1. Yes, switch to Haiku 4.5',
  '    2. No, go back',
].join('\n');
const BOX = ['─'.repeat(60), '❯ ', '─'.repeat(60), '  Haiku 4.5 | Context: 9%'].join('\n');

let screenText: string | null = POPUP;
vi.mock('../src/renderer/hooks/terminal-registry', async (orig) => ({
  ...(await orig<typeof import('../src/renderer/hooks/terminal-registry')>()),
  getVisibleScreenText: () => screenText,
}));

import { screenInputBlock } from '../src/renderer/state/pty-input-gate';
import { setScreenInputBlock, clearScreenInputBlocks } from '../src/renderer/state/screen-input-store';
import InputBar from '../src/renderer/components/InputBar';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';
import { SkillProvider } from '../src/renderer/state/skill-context';

describe('screenInputBlock on a host that has the computer record (a window, a phone)', () => {
  it('asks the published reading of the computer, never its own terminal', () => {
    (window as any).claude = { capabilities: { ...REMOTE_SCREEN_CAPABILITIES, sessionRecord: true } };
    try {
      clearScreenInputBlocks();
      screenText = POPUP; expect(screenInputBlock('s')).toBeNull();   // the local terminal says pop-up, but the computer has said nothing: no second opinion
      setScreenInputBlock('s', { kind: 'popup', heading: 'Switch model?' });
      screenText = BOX; expect(screenInputBlock('s')).toEqual({ kind: 'popup', heading: 'Switch model?' });
      setScreenInputBlock('s', null); expect(screenInputBlock('s')).toBeNull();
    } finally { delete (window as any).claude; clearScreenInputBlocks(); }
  });
});

describe('screenInputBlock on the Android own runtime (no record: reads its own terminal)', () => {
  it('reports a pop-up that holds the keyboard, and nothing when the message box is live or the screen is unreadable', () => {
    screenText = POPUP; expect(screenInputBlock('s')).not.toBeNull();
    screenText = BOX; expect(screenInputBlock('s')).toBeNull();
    screenText = null; expect(screenInputBlock('s')).toBeNull();
  });
});

describe('InputBar while Claude Code shows a pop-up', () => {
  const sendInput = vi.fn();
  const mount = (onToast?: (m: string) => void, onSendBlocked?: React.ComponentProps<typeof InputBar>['onSendBlocked']) => {
    (global as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    (window as any).claude = {
      session: { sendInput },
      skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
    };
    render(<ChatProvider><SkillProvider><InputBar sessionId="sess-1" provider="claude" onToast={onToast} onSendBlocked={onSendBlocked} /></SkillProvider></ChatProvider>);
    return screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
  };
  beforeEach(() => { sendInput.mockReset(); });
  afterEach(() => { cleanup(); clearScreenInputBlocks(); });

  it('refuses the send (nothing reaches the terminal, the draft stays) and says where to look', () => {
    screenText = POPUP;
    const onToast = vi.fn();
    const box = mount(onToast);
    fireEvent.change(box, { target: { value: 'hi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(sendInput).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('Claude Code is waiting on something — answer it first.');
    expect(box.value).toBe('hi');
  });
  it('Send anyway resumes after Escape returns to the real Windows message box', async () => {
    const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/popup-corpus/win-idle-typing.json'), 'utf8')) as { cols: number; rows: number; chunks: { b64: string }[] };
    const term = new Terminal({ cols: fx.cols, rows: fx.rows, allowProposedApi: true });
    applyClaudeCodeWidths(term); // the same widths the window's terminal uses
    let windowsScreen: string;
    try {
      for (const chunk of fx.chunks) await new Promise<void>(resolve => term.write(Buffer.from(chunk.b64, 'base64').toString('utf8'), resolve));
      windowsScreen = visibleScreenTextOf(term.buffer.active, term.rows);
    } finally { term.dispose(); }
    const onBlocked = vi.fn();
    const onToast = vi.fn();
    const box = mount(onToast, onBlocked);
    (window as any).claude.capabilities = { ...REMOTE_SCREEN_CAPABILITIES, sessionRecord: true };
    setScreenInputBlock('sess-1', { kind: 'popup', heading: '' });
    fireEvent.change(box, { target: { value: 'hi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(sendInput).not.toHaveBeenCalled();
    expect(box.value).toBe('hi');
    expect(onBlocked).toHaveBeenCalledTimes(1);
    // The host publishes its real screen reading after Escape. Before the fix,
    // ConPTY's joined rule/input rows keep this verdict blocked indefinitely.
    sendInput.mockImplementationOnce((_sid: string, input: string) => {
      expect(input).toBe('\x1b');
      const focus = readInputFocus(windowsScreen);
      setScreenInputBlock('sess-1', inputIsBlocked(focus) ? focus as InputBlock : null);
    });
    act(() => onBlocked.mock.calls[0][0]());
    await waitFor(() => expect(sendInput).toHaveBeenCalledWith('sess-1', 'hi\r', undefined, expect.any(String)));
    expect(sendInput).toHaveBeenCalledTimes(2);
    expect(onToast).not.toHaveBeenCalled();
  });

  // Send anyway waits for the pop-up to close; the one message box may be showing another chat by then.
  it('Send anyway sends nothing once another chat is shown, and that chat keeps its draft', async () => {
    screenText = POPUP;
    const onBlocked = vi.fn();
    (global as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    mount(undefined, onBlocked); cleanup();
    const ui = (id: string) => <ChatProvider><SkillProvider><InputBar sessionId={id} provider="claude" onSendBlocked={onBlocked} /></SkillProvider></ChatProvider>;
    const view = render(ui('sess-1'));
    const box = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(box(), { target: { value: 'for the first chat' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    act(() => onBlocked.mock.calls[0][0]());
    view.rerender(ui('sess-2'));
    fireEvent.change(box(), { target: { value: 'half written' } });
    screenText = BOX;
    // settle: long enough for the message box to read as clear; nothing more may be sent.
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(sendInput.mock.calls).toEqual([['sess-1', '\x1b']]);
    expect(box().value).toBe('half written');
  });

  it('sends normally when the message box is live', async () => {
    screenText = BOX;
    const box = mount();
    fireEvent.change(box, { target: { value: 'hi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(sendInput).toHaveBeenCalledWith('sess-1', 'hi\r', undefined, expect.any(String)));
  });
});

// ── The refusal now shows in the chat's own strip (waiting-notice T1) ─────────────────────────────────────────────────────────────────────────────
import { renderHook } from '@testing-library/react';
import { useBlockedSend } from '../src/renderer/hooks/useBlockedSend';
import { ChatNoticeStrip } from '../src/renderer/components/ChatNoticeStrip';
import { getChatNotice, clearChatNotice } from '../src/renderer/state/chat-notice-store';
import { getFloatingNotices } from '../src/renderer/state/floating-notices';
// How many floating notices are up (the quick slot plus the ones that stay).
const announced = () => { const f = getFloatingNotices(); return (f.routine ? 1 : 0) + f.needsYou.length; };

describe('held back, shown in the strip', () => {
  const POPUP_BLOCK: InputBlock = { kind: 'popup', heading: 'Switch model?' };
  const setup = () => {
    (window as any).claude = { capabilities: { ...REMOTE_SCREEN_CAPABILITIES, sessionRecord: true } };
    (window as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    const hook = renderHook(() => useBlockedSend({ openTerminal: vi.fn() }),
      { wrapper: ({ children }) => <ChatProvider>{children}</ChatProvider> });
    return { ...hook, announced };
  };
  afterEach(() => { cleanup(); clearScreenInputBlocks(); clearChatNotice('c1'); clearChatNotice('c2'); delete (window as any).claude; });

  it('goes to the strip of the chat it belongs to and not to the floating toast', () => {
    const { result, announced } = setup();
    setScreenInputBlock('c1', POPUP_BLOCK);
    expect(result.current.notifyIfPtyBlocked('c1')).toBe(true);
    expect(getChatNotice('c1')).toMatchObject({ key: 'held', tone: 'warn', text: 'Claude Code is waiting on something — answer it first.' });
    expect(getChatNotice('c2')).toBeUndefined();
    expect(announced()).toBe(0);
  });

  it('leaves by itself once the pop-up is gone, without any send', () => {
    const { result } = setup();
    setScreenInputBlock('c1', POPUP_BLOCK);
    result.current.notifyIfPtyBlocked('c1');
    render(<ChatProvider><ChatNoticeStrip sessionId="c1" /></ChatProvider>);
    expect(screen.getByText(/waiting on something/)).toBeInTheDocument();
    act(() => setScreenInputBlock('c1', null));
    expect(getChatNotice('c1')).toBeUndefined();
  });

  it('offers Dismiss, then Open terminal, then the filled Send anyway when there is something to retry', () => {
    const { result } = setup();
    setScreenInputBlock('c1', POPUP_BLOCK);
    const retry = vi.fn();
    result.current.showBlockedSend('c1', { kind: 'screen', screen: POPUP_BLOCK }, retry);
    render(<ChatProvider><ChatNoticeStrip sessionId="c1" /></ChatProvider>);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Dismiss', 'Open terminal', 'Send anyway']);
    fireEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(getChatNotice('c1')).toBeUndefined();
  });

  // A chat not on screen gets no floating notice.
  it('a chat that is not on screen gets only its strip, no floating notice', () => {
    const { result, announced } = setup();
    setScreenInputBlock('c2', POPUP_BLOCK);
    result.current.notifyIfPtyBlocked('c2');
    expect(getChatNotice('c2')).toBeDefined();
    expect(announced()).toBe(0);
  });
});

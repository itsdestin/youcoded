// @vitest-environment jsdom
// The message box listens for Enter anywhere in the window. With nothing to send it does nothing (and still keeps the key
// from a waiting card), and off screen it never sends the hidden draft.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
import PromptCard from '../src/renderer/components/PromptCard';
import { flushRecoveryDrafts } from '../src/renderer/state/draft-recovery';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

let send: ReturnType<typeof vi.fn>;
beforeEach(() => {
  flushRecoveryDrafts(); sessionStorage.clear();
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  send = vi.fn().mockResolvedValue({ status: 'sent' });
  (window as any).claude = {
    native: { send },
    session: { sendInput: vi.fn() },
    skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
  };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// A Claude Code chat with a question waiting: sending a message is refused while it is up.
const waiting = { activeTurnToolIds: new Set(), toolCalls: new Map(), timeline: [{ kind: 'prompt', prompt: { promptId: 'p1', completed: false } }] } as any;
const prompt = { promptId: 'p1', title: 'Continue?', buttons: [{ label: 'Yes', input: '1' }, { label: 'No', input: '2' }] } as any;
const box = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
const enter = (target: Element) => act(async () => { fireEvent.keyDown(target, { key: 'Enter' }); });

function chatWithCard(onSelect: () => void, onSendBlocked: () => void) {
  return (
    <ChatProvider><SkillProvider>
      <InputBar sessionId="ge-card" provider="claude" getSessionState={() => waiting} onSendBlocked={onSendBlocked} />
      <PromptCard sessionId="ge-card" prompt={prompt} onSelect={onSelect} />
    </SkillProvider></ChatProvider>
  );
}

describe('Enter with an empty message box', () => {
  // A stray Enter must never approve what a card is asking: only a focused or arrowed-to button answers it.
  it('presses nothing when nothing is focused, and raises no "couldn\'t take your message" notice', async () => {
    const onSelect = vi.fn(); const onSendBlocked = vi.fn();
    render(chatWithCard(onSelect, onSendBlocked));
    (document.activeElement as HTMLElement)?.blur();
    await enter(document.body);
    expect(onSelect).not.toHaveBeenCalled();
    expect(onSendBlocked).not.toHaveBeenCalled();
  });

  it('says nothing when pressed inside the box', async () => {
    const onSendBlocked = vi.fn();
    render(chatWithCard(vi.fn(), onSendBlocked));
    box().focus();
    await enter(box());
    expect(onSendBlocked).not.toHaveBeenCalled();
  });

  it('still refuses a real message while the card waits', async () => {
    const onSelect = vi.fn(); const onSendBlocked = vi.fn();
    render(chatWithCard(onSelect, onSendBlocked));
    fireEvent.change(box(), { target: { value: 'hello' } });
    await enter(document.body);
    expect(onSendBlocked).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
    expect(box().value).toBe('hello');
  });
});

describe('Enter while the message box is off screen', () => {
  const composer = (props: { view?: 'chat' | 'terminal'; covered?: boolean }) =>
    <ChatProvider><SkillProvider><InputBar sessionId="ge-off" provider="native" {...props} /></SkillProvider></ChatProvider>;

  it.each([['Terminal view', { view: 'terminal' as const }], ['a page or project laid over the chat', { covered: true }]])(
    'never sends the hidden draft (%s)', async (_name, hidden) => {
      const view = render(composer({}));
      fireEvent.change(box(), { target: { value: 'half written' } });
      view.rerender(composer(hidden));
      await enter(document.body);
      expect(send).not.toHaveBeenCalled();
      view.rerender(composer({}));
      expect(box().value).toBe('half written');
      await enter(document.body);
      expect(send).toHaveBeenCalledTimes(1);
    });
});

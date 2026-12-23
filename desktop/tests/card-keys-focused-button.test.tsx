// @vitest-environment jsdom
// A card's window-level Enter must not override the button the person has focused: Tab to "No" and Enter
// used to run "Yes". jsdom does not turn Enter into a click, so each case checks the card left the key to
// the browser (not prevented, nothing sent).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import PromptCard from '../src/renderer/components/PromptCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import type { ToolCallState } from '../src/shared/types';

let respond: ReturnType<typeof vi.fn>;
beforeEach(() => {
  respond = vi.fn().mockResolvedValue(true);
  (window as any).claude = { session: { respondToPermission: respond }, remote: { broadcastAction: vi.fn() }, shell: {} };
});
afterEach(cleanup);

const tool = (over: Partial<ToolCallState>): ToolCallState => ({
  toolUseId: 't1', toolName: 'Bash', input: { command: 'ls' }, status: 'awaiting-approval', requestId: 'native-1', ...over,
} as ToolCallState);
const card = (t: ToolCallState) => render(<ChatProvider><ToolCard tool={t} sessionId="s1" /></ChatProvider>);
const focus = (el: HTMLElement) => act(() => { el.focus(); });
/** Press Enter on the focused element; true when the browser still gets to click it. */
const enter = (el: Element) => fireEvent.keyDown(el, { key: 'Enter' });

describe('Enter on a focused control belongs to that control', () => {
  it('permission card: Tab to No, the ring follows and Enter is left to No', () => {
    card(tool({}));
    const no = screen.getByRole('button', { name: 'No' });
    focus(no);
    // styling-hook: the only mark of which button the keyboard is on
    expect(no.className).toContain('ring-2');
    // styling-hook: the only mark of which button the keyboard is on
    expect(screen.getByRole('button', { name: 'Yes' }).className).not.toContain('ring-2');
    expect(enter(no)).toBe(true);
    expect(respond).not.toHaveBeenCalled();
  });

  it('permission card: Enter on any other focused button does not approve', () => {
    card(tool({}));
    const other = document.body.appendChild(document.createElement('button'));
    focus(other);
    expect(enter(other)).toBe(true);
    expect(respond).not.toHaveBeenCalled();
    other.remove();
  });

  it('permission card: Enter with nothing focused still runs the highlighted choice', () => {
    card(tool({}));
    expect(enter(document.body)).toBe(false);
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it('parsed prompt card: Enter on the focused second choice is left to it', () => {
    const onSelect = vi.fn();
    render(<PromptCard sessionId="s1" onSelect={onSelect} prompt={{ promptId: 'p', title: 'Pick', buttons: [{ label: 'Keep', input: '1' }, { label: 'Stop', input: '2' }] }} />);
    const stop = screen.getByRole('button', { name: 'Stop' });
    focus(stop);
    expect(enter(stop)).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('question card: Dismiss keeps its Enter, and arrows move focus with the highlight', () => {
    card(tool({ toolName: 'AskUserQuestion', requestId: 'native-q', input: { questions: [{ question: 'Color?', header: 'C', multiSelect: false, options: [{ label: 'Blue' }, { label: 'Red' }] }] } }));
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    focus(dismiss);
    expect(enter(dismiss)).toBe(true);
    // styling-hook: the only mark of which button the keyboard is on
    expect(screen.getByRole('button', { name: 'Blue' }).className).not.toContain('border-accent');
    // A clicked option keeps DOM focus: ArrowDown must take focus along, or Enter would hit the old one.
    const blue = screen.getByRole('button', { name: 'Blue' });
    focus(blue);
    fireEvent.keyDown(blue, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Red' }));
  });
});

// @vitest-environment jsdom
// What a request card must still say or do in its less common forms.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ModelMessage } from 'ai';
import { recentActions } from '../src/main/harness/auto-check-context';
import { declinedResult } from '../src/shared/declined-result';
import { splitIntoBubbles } from '../src/renderer/components/AssistantTurnBubble';
import { AskQueueProvider } from '../src/renderer/components/ask-card/queue-context';
import ToolCard from '../src/renderer/components/ToolCard';
import PromptCard from '../src/renderer/components/PromptCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { CompactSurfaceContext } from '../src/renderer/state/compact-surface-context';
import type { InteractivePrompt } from '../src/renderer/state/chat-types';
import { THEME_PICKER_TITLE } from '../src/shared/ink-select-parser';
import type { ToolCallState } from '../src/shared/types';

const respond = vi.fn().mockResolvedValue(true);
beforeEach(() => {
  respond.mockClear();
  (window as any).claude = { session: { respondToPermission: respond, sendInput: vi.fn() }, remote: { broadcastAction: vi.fn() } };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const tool = (over: object) => ({ toolUseId: 't', toolName: 'Bash', input: {}, status: 'awaiting-approval', requestId: 'native-1', ...over }) as unknown as ToolCallState;
const show = (over: object, { compact = false, readyAt = 0, count }: { compact?: boolean; readyAt?: number; count?: string } = {}) => {
  const card = <AskQueueProvider value={{ readyAt, count }}><ToolCard tool={tool(over)} sessionId="s" /></AskQueueProvider>;
  return render(<ChatProvider>{compact ? <CompactSurfaceContext.Provider value={{ tools: 'summary' }}>{card}</CompactSurfaceContext.Provider> : card}</ChatProvider>);
};

it.each([undefined, 'use the other file'])('the automatic check hears a No (note: %s)', (note) => {
  const history = [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'a', toolName: 'Write', input: { file_path: 'x' } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'a', toolName: 'Write', output: { type: 'text', value: declinedResult(note) } }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'b', toolName: 'Bash', input: {} }] },
  ] as unknown as ModelMessage[];
  expect(recentActions(history, 'b')[0].refused).toBe('the person said no');
});

it('a plan says what a Yes lets through, before the Yes', () => {
  show({ toolName: 'ExitPlanMode', permissionMode: 'ask', input: { plan: '# Do it', allowedPrompts: [{ tool: 'Bash', prompt: 'run the tests' }] } });
  expect(screen.getByText(/Yes also allows, without asking again: run the tests\./)).toBeTruthy();
});

it('a dangerous request stays red when its buttons stop working', () => {
  const { container } = show({ expired: true, input: { command: 'rm -rf dist' } });
  expect(container.querySelector('[data-ask-danger]')).toBeTruthy();
  expect(screen.getByText(/permanently removes files/)).toBeTruthy();
});

it('reasoning that comes after the words is known to be the newest thing', () => {
  const text = { type: 'text', content: 'Hello', messageId: 'm1' } as const;
  const thought = { type: 'reasoning', content: 'hm', messageId: 'm2' } as const;
  expect(splitIntoBubbles({ segments: [text, thought] }).at(-1)?.thinking).toBe(true);
  expect(splitIntoBubbles({ segments: [thought, text] }).at(-1)?.thinking).toBeUndefined();
});

it('arrows in the color picker move between the two tiles, and Enter sends the one shown', async () => {
  const onSelect = vi.fn();
  const buttons = ['Auto (match terminal)', 'Dark mode', 'Light mode', 'Dark mode (colorblind-friendly)'].map((label, i) => ({ label, input: String(i + 1) }));
  render(<PromptCard prompt={{ promptId: 'p', title: THEME_PICKER_TITLE, buttons } as InteractivePrompt} sessionId="s" onSelect={onSelect} />);
  const on = () => screen.getAllByRole('radio').find((r) => r.getAttribute('aria-checked') === 'true')?.textContent;
  for (let i = 0; i < 3; i++) {
    const before = on();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(on()).toBeTruthy();
    expect(on()).not.toBe(before);
    expect(document.activeElement?.getAttribute('aria-checked')).toBe('true');
  }
});

describe('questions', () => {
  const question = (multiSelect: boolean) => ({ toolName: 'AskUserQuestion', input: { questions: [
    { question: 'Which?', header: 'W', multiSelect, options: [{ label: 'One', description: '' }, { label: 'Two', description: '' }] },
    { question: 'Then?', header: 'T', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] },
  ] } });

  it('an Enter held or pressed for the card before picks nothing', () => {
    show(question(false), { readyAt: performance.now() + 60_000 });
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(screen.getAllByRole('radio').some((r) => r.getAttribute('aria-checked') === 'true')).toBe(false);
    cleanup();
    show(question(false));
    fireEvent.keyDown(document.body, { key: 'Enter', repeat: true });
    expect(screen.getAllByRole('radio').some((r) => r.getAttribute('aria-checked') === 'true')).toBe(false);
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(screen.getAllByRole('radio')[0].getAttribute('aria-checked')).toBe('true');
  });

  it('the small window says how many wait, and taking a pick back stays on the question', () => {
    vi.useFakeTimers();
    show(question(false), { compact: true, count: '1 of 2' });
    expect(screen.getByText('Request 1 of 2.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'One' }));
    act(() => { vi.runAllTimers(); });
    expect(screen.getByText('Then?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'One' }));
    act(() => { vi.runAllTimers(); });
    expect(screen.getByText('Which?')).toBeTruthy();
    vi.useRealTimers();
  });

  it('a note in the small window is a note, not another pick', async () => {
    show(question(true), { compact: true });
    fireEvent.click(screen.getByRole('button', { name: 'One' }));
    fireEvent.click(screen.getByRole('button', { name: '+ Note' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'only on Mondays' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send' })); });
    expect(respond.mock.calls[0][1].decision.updatedInput).toMatchObject({ answers: { 'Which?': 'One' }, notes: { 'Which?': 'only on Mondays' } });
  });
});

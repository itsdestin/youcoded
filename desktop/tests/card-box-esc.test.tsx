// @vitest-environment jsdom
// Esc while writing in a card's box leaves the box. It must not reach the chat's "stop the reply" key, which
// would cancel the question and take the typed words with it.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { NativePlanCard } from '../src/renderer/components/PlanApprovalCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import type { ToolCallState } from '../src/shared/types';

afterEach(cleanup);

const question = {
  toolUseId: 'q', toolName: 'AskUserQuestion', status: 'awaiting-approval', requestId: 'native-q',
  input: { questions: [{ question: 'Which color?', options: [{ label: 'Blue' }] }] },
} as ToolCallState;

describe.each([
  ['the question card', () => <ChatProvider><ToolCard tool={question} sessionId="s1" /></ChatProvider>],
  ['the plan card', () => <NativePlanCard requestId="native-p" plan="Sort the receipts" />],
])('%s', (_name, card) => {
  it('keeps Esc to itself while there is text, and leaves an empty box alone', () => {
    (window as any).claude = { session: { respondToPermission: vi.fn() }, remote: { broadcastAction: vi.fn() } };
    render(card());
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    box.focus();
    // true = the key went on unhandled.
    expect(fireEvent.keyDown(box, { key: 'Escape' })).toBe(true);
    fireEvent.change(box, { target: { value: 'a long answer' } });
    expect(fireEvent.keyDown(box, { key: 'Escape' })).toBe(false);
    expect(document.activeElement).not.toBe(box);
    expect(box.value).toBe('a long answer');
  });
});

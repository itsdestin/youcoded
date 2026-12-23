/** @vitest-environment jsdom */
// Claude Code's own error replies get the error card and a way on; the usage-limit ones stay replies.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const send = vi.fn();
vi.mock('../src/renderer/state/submit-outgoing', async (real) => ({ ...(await real<object>()), sendToClaudeCode: (o: unknown) => send(o) }));
const report = vi.fn();
vi.mock('../src/renderer/components/development/BugReportPopup', () => ({
  BugReportPopup: (p: { open: boolean; context?: unknown }) => { if (p.open) report(p.context); return null; },
}));

import { ChatProvider } from '../src/renderer/state/chat-context';
import AssistantTurnBubble from '../src/renderer/components/AssistantTurnBubble';
import type { AssistantTurn, AssistantTurnSegment } from '../src/renderer/state/chat-types';

const WORDS = 'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}';
const turn = (apiError: string, content = WORDS): AssistantTurn => ({
  id: 't', timestamp: 0, stopReason: null, model: '<synthetic>', usage: null, anthropicRequestId: null,
  segments: [{ type: 'text', content, messageId: 'm1', apiError } as AssistantTurnSegment],
});
const draw = (t: AssistantTurn, latest: boolean) => render(
  <ChatProvider>
    <AssistantTurnBubble turn={t} toolGroups={new Map()} toolCalls={new Map()} sessionId="s" showTimestamps={false} latest={latest} />
  </ChatProvider>,
);

beforeEach(() => { (window as any).claude = { capabilities: {}, session: {} }; });
afterEach(() => { cleanup(); send.mockClear(); report.mockClear(); });

describe('a Claude Code error reply', () => {
  it('keeps Claude Code\'s words on the card, sends "continue" on Try again, and reports them', () => {
    const { getByText, getByRole } = draw(turn('overloaded'), true);
    expect(getByText(WORDS)).toBeInTheDocument();
    fireEvent.click(getByRole('button', { name: 'Try again' }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's', ptyText: 'continue', content: 'continue', paths: [] }));
    fireEvent.click(getByRole('button', { name: 'Report bug' }));
    expect(report).toHaveBeenLastCalledWith({ surface: 'Chat', error: WORDS });
  });

  it.each([
    ['an older reply', turn('overloaded'), false],
    ['a rate limit', turn('rate_limit'), true],
    ['a usage-limit line', turn('unknown', "You've hit your limit · resets 3am"), true],
  ])('stays an ordinary reply for %s', (_name, t, latest) => {
    const { queryByRole } = draw(t, latest);
    expect(queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});

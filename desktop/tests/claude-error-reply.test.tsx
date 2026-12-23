/** @vitest-environment jsdom */
// Claude Code's own error replies get the error card and a way on; the usage-limit ones stay replies.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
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

describe('a refused sign-in', () => {
  const withStatus = async (status: object) => {
    (window as any).claude = { capabilities: { openExternal: true }, claudeCode: { status: vi.fn(async () => status) }, session: {} };
    const view = draw(turn('authentication_failed', 'Invalid API key · Fix external API key'), true);
    await act(async () => {});
    return view;
  };

  it('with an API key set, says the key was not accepted and never claims success', async () => {
    const view = await withStatus({ state: 'signed-in', apiKey: true });
    expect(view.getByText("Claude didn't accept the API key set on this computer.")).toBeInTheDocument();
    expect(view.container.textContent).not.toContain('Sign in successful');
    expect(view.queryByRole('button', { name: 'Sign in' })).toBeNull();
    fireEvent.click(view.getByRole('button', { name: /Details/ }));
    expect(view.getByText('Invalid API key · Fix external API key')).toBeInTheDocument();
  });

  it('when signed out, asks to sign in without saying anything expired', async () => {
    const view = await withStatus({ state: 'signed-out' });
    expect(view.getByText('Sign in to Claude to use this chat.')).toBeInTheDocument();
    expect(view.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });
});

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

// @vitest-environment jsdom
// An ask to run a command shows the command itself on the closed card, not only the model's description of it.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import type { ToolCallState } from '../src/shared/types';

beforeEach(() => {
  (window as any).claude = { session: { respondToPermission: vi.fn() }, remote: { broadcastAction: vi.fn() } };
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const ask = (command: string, over: Partial<ToolCallState> = {}) => render(
  <ChatProvider><ToolCard sessionId="s1" tool={{
    toolUseId: 't1', toolName: 'Bash', input: { command, description: 'Remove an old list' },
    status: 'awaiting-approval', requestId: 'native-1', ...over,
  } as ToolCallState} /></ChatProvider>,
);

describe('a command waiting for a Yes', () => {
  it('shows the command, and says that a delete is permanent', () => {
    ask('rm ~/notes/holiday-list.txt');
    expect(screen.getByTestId('ask-command').textContent).toContain('rm ~/notes/holiday-list.txt');
    expect(screen.getByText('This permanently removes files.')).toBeTruthy();
  });
  it('says nothing about deleting for a command that does not', () => {
    ask('ls ~/notes');
    expect(screen.getByTestId('ask-command').textContent).toBe('$ ls ~/notes');
    expect(screen.queryByText('This permanently removes files.')).toBeNull();
  });
  it('is gone once the command has run', () => {
    ask('rm x', { status: 'complete', requestId: undefined });
    expect(screen.queryByTestId('ask-command')).toBeNull();
  });
});

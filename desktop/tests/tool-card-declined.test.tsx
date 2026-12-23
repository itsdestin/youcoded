// @vitest-environment jsdom
// A call the person said No to never ran: the card must not say it did, nor show the note written for the model.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { buildToolGroupHeadline } from '../src/renderer/utils/tool-group-summary';
import type { ToolCallState } from '../src/shared/types';

beforeEach(() => {
  (window as any).claude = { session: {}, remote: { broadcastAction: vi.fn() } };
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// The words the harness hands the model (harness-session.ts).
const DECLINED = 'The user declined this action. Ask what they would like instead, or try a different approach.';
const call = (over: Partial<ToolCallState> = {}) => ({
  toolUseId: 't1', toolName: 'Bash', input: { command: 'rm notes.txt' }, status: 'failed', error: DECLINED, ...over,
} as ToolCallState);

describe('a call the person said no to', () => {
  it('is titled as not run, and explains in the person\'s words', () => {
    const { container } = render(<ChatProvider><ToolCard sessionId="s1" tool={call()} /></ChatProvider>);
    expect(container.textContent).toContain("Didn't run a command");
    expect(container.textContent).not.toContain('Ran a command');
    fireEvent.click(screen.getAllByRole('button')[0]);
    expect(screen.getByText('You said no, so this did not run.')).toBeTruthy();
    expect(container.textContent).not.toContain('The user declined');
    expect(container.textContent).not.toContain('Failed');
    expect(container.textContent).not.toContain('Error');
  });
  it('is not counted as run in a group headline', () => {
    const ran = call({ toolUseId: 't2', status: 'complete', error: undefined });
    expect(buildToolGroupHeadline([call(), ran])).toBe('Ran a command');
    expect(buildToolGroupHeadline([call(), call({ toolUseId: 't3' })])).toBe("Didn't run 2 commands");
  });
  it('leaves a command that ran and failed as it was', () => {
    const { container } = render(<ChatProvider><ToolCard sessionId="s1" tool={call({ error: 'exit 1' })} /></ChatProvider>);
    expect(container.textContent).toContain('Ran a command');
  });
});

// @vitest-environment jsdom
/**
 * A path outside the session folder forces an ask and skips permission rules on every later
 * call, so the card offers no "Always allow": it could never fire.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import type { ToolCallState } from '../src/shared/types';

beforeEach(() => {
  (window as any).claude = { session: { respondToPermission: vi.fn().mockResolvedValue(true) }, remote: { broadcastAction: vi.fn() } };
});

// This suite mounts the same card repeatedly; auto-cleanup isn't configured
// globally, so unmount explicitly or queries match prior tests' leftover DOM.
afterEach(cleanup);

const askingTool = (over: Partial<ToolCallState> = {}): ToolCallState => ({
  id: 'tool-1',
  toolName: 'Write',
  input: { file_path: '/somewhere/else/notes.md' },
  status: 'awaiting-approval',
  requestId: 'native-abc123',
  ...over,
} as ToolCallState);

const renderCard = (tool: ToolCallState) =>
  render(<ChatProvider><ToolCard tool={tool} sessionId="s1" /></ChatProvider>);

describe('external-directory ask', () => {
  it('suppresses Always allow for an external-directory ask', () => {
    renderCard(askingTool({ external: true }));
    expect(screen.queryByRole('button', { name: /always/i })).toBeNull();
    // The ask itself is unaffected — the user can still answer it.
    expect(screen.getByRole('button', { name: /^yes$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^no$/i })).toBeTruthy();
  });

  // The control: a native ask inside the project keeps the button, so the test
  // above cannot pass by the button having been removed for everyone.
  it('still offers Always allow for an ordinary in-project native ask', () => {
    renderCard(askingTool());
    expect(screen.getByRole('button', { name: /always/i })).toBeTruthy();
  });
});

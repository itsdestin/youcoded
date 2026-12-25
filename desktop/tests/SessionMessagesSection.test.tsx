// @vitest-environment jsdom
// "Messages from your other sessions": its dropdown sits under the text on a phone (beside it squeezes the
// text to a word or two per line) and beside it on a computer.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

let narrow = false;
vi.mock('../src/renderer/hooks/use-narrow-viewport', () => ({
  useNarrowViewport: () => narrow,
  NARROW_VIEWPORT_QUERY: '(max-width: 639.98px)',
}));

import SessionMessagesSection from '../src/renderer/components/assistant-settings/SessionMessagesSection';

afterEach(cleanup);

function picker(): HTMLElement {
  return screen.getByRole('button', { name: 'Messages from your other sessions' });
}

describe('SessionMessagesSection', () => {
  it('puts the dropdown under the description, full width, on a phone', () => {
    narrow = true;
    render(<SessionMessagesSection />);
    const description = screen.getByText(/Claude Code chats only/);
    // Same text column as the description, after it — not a sibling column squeezing it.
    expect(description.parentElement).toContainElement(picker());
    expect(description.compareDocumentPosition(picker()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(description).not.toContainElement(picker());
  });

  it('keeps the dropdown beside the text on a computer', () => {
    narrow = false;
    render(<SessionMessagesSection />);
    const description = screen.getByText(/Claude Code chats only/);
    expect(description.parentElement).not.toContainElement(picker());
  });

  it('is not shown where Claude Code is not installed', async () => {
    narrow = false;
    (window as any).claude = { claudeCode: { status: async () => ({ state: 'not-installed' }) } };
    render(<SessionMessagesSection />);
    await waitFor(() => expect(screen.queryByText(/Claude Code chats only/)).toBeNull());
    delete (window as any).claude;
  });
});

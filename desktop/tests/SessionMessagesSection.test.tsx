// @vitest-environment jsdom
// "Messages from your other sessions" (Settings → Assistant settings → Permissions): where its dropdown sits.
// On a phone a 240px dropdown beside the text squeezed the title and description to one or two words per line, so
// on narrow screens it sits under the text, full width; on a computer it stays beside the text.
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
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
    const description = screen.getByText(/When one of your Claude Code sessions/);
    // Same text column as the description, after it — not a sibling column squeezing it.
    expect(description.parentElement).toContainElement(picker());
    expect(description.compareDocumentPosition(picker()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(description).not.toContainElement(picker());
  });

  it('keeps the dropdown beside the text on a computer', () => {
    narrow = false;
    render(<SessionMessagesSection />);
    const description = screen.getByText(/When one of your Claude Code sessions/);
    expect(description.parentElement).not.toContainElement(picker());
  });
});

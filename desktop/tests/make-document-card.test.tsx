// @vitest-environment jsdom
// What the chat shows for MakeDocument: a plain card while it asks or fails, the file card once the file exists.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import type { ToolCallState } from '../src/shared/types';

vi.mock('../src/renderer/components/ArtifactThumbnail', () => ({ ArtifactThumbnail: () => <div data-testid="thumb" /> }));

import AssistantTurnBubble from '../src/renderer/components/AssistantTurnBubble';
import { friendlyToolDisplay } from '../src/renderer/components/tool-card/tool-display';
import { buildToolGroupHeadline } from '../src/renderer/utils/tool-group-summary';
import { documentOutline } from '../src/renderer/utils/document-outline';

(window as any).matchMedia = (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} });
(globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
afterEach(cleanup);

const made = (extra: Partial<ToolCallState> = {}): ToolCallState =>
  ({ toolUseId: 'd1', toolName: 'MakeDocument', input: { file_path: 'budget.xlsx', sheets: [{ name: 'S', columns: [{ header: 'Item' }], rows: [['Rent']] }] }, status: 'complete', response: 'Created /p/budget.xlsx.', ...extra });

function show(call: ToolCallState) {
  return render(
    <ChatProvider>
      <AssistantTurnBubble
        turn={{ id: 't', segments: [{ type: 'tool-group', groupId: 'g' }], timestamp: 0, stopReason: null, model: null, usage: null, anthropicRequestId: null }}
        toolGroups={new Map([['g', { id: 'g', toolIds: ['d1'] }]])} toolCalls={new Map([['d1', call]])} sessionId="s" showTimestamps={false}
      />
    </ChatProvider>,
  );
}

describe('MakeDocument in the chat', () => {
  it('a finished document is the file card, with no tool card beside it', () => {
    show(made());
    expect(screen.getByTestId('deliverables-card')).toBeInTheDocument();
    expect(screen.queryByText(/budget\.xlsx/, { selector: '.font-mono' })).toBeNull();
    expect(screen.queryByText(/Created a file/)).toBeNull();
  });

  it('a failed one stays a tool card and offers no file', () => {
    show(made({ status: 'failed', response: undefined, error: 'Could not save budget.xlsx: the disk is full.' }));
    expect(screen.queryByTestId('deliverables-card')).toBeNull();
    expect(screen.getByText(/create a file/i)).toBeInTheDocument();
  });

  it('is worded like writing a file, with a readable preview of the content', () => {
    expect(friendlyToolDisplay(made()).detail).toContain('budget.xlsx');
    expect(friendlyToolDisplay(made()).label).toBe(friendlyToolDisplay({ ...made(), toolName: 'Write' }).label);
    expect(buildToolGroupHeadline([made(), made()])).toBe('Created 2 files');
    expect(documentOutline(made().input)).toBe('Sheet: S\nItem\nRent');
    expect(documentOutline({ blocks: [{ type: 'heading', text: 'Hi' }, { type: 'numbered', items: ['a'] }] })).toBe('Hi\n\n1. a');
    expect(documentOutline({ sheets: 'nonsense', blocks: [null] })).toBe('');
  });
});

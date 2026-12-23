// @vitest-environment jsdom
// Chat rows scrolled far away, or in a chat left for a while, are unmounted to save memory (use-entry-folding.ts). What a
// person opened or closed there must be the same when the row is drawn again.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import SystemMarker from '../src/renderer/components/SystemMarker';
import { CollapsedToolGroup } from '../src/renderer/components/AssistantTurnBubble';
import ToolCard from '../src/renderer/components/ToolCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { broadcastCollapseAll } from '../src/renderer/hooks/useExpandAllToggle';

afterEach(() => cleanup());

const marker = (id: string) => ({ id, timestamp: 0, label: 'Conversation compacted', variant: 'compact' as const, summary: 'What happened so far.' });
const tool = (id: string) => ({ toolUseId: id, toolName: 'Bash', input: { command: 'ls' }, status: 'complete' as const, response: 'a.txt' });
// Opening, then taking the row out of the page and putting it back, as folding does.
const redraw = (ui: React.ReactElement) => { cleanup(); return render(ui); };

describe('what a person opened stays open', () => {
  it('a compaction summary', () => {
    const ui = <SystemMarker marker={marker('m1')} />;
    render(ui);
    fireEvent.click(screen.getByRole('button'));
    redraw(ui);
    expect(screen.getByText('What happened so far.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button'));
    redraw(ui);
    expect(screen.queryByText('What happened so far.')).toBeNull();
  });

  it('a group of tool calls and a card inside it', () => {
    (window as any).claude = {};
    const ui = <ChatProvider><CollapsedToolGroup tools={[tool('g1'), tool('g2')]} sessionId="s" /></ChatProvider>;
    render(ui);
    const header = () => screen.getAllByRole('button')[0];
    fireEvent.click(header());
    const opened = screen.getAllByRole('button').length;
    expect(opened).toBeGreaterThan(1);
    redraw(ui);
    expect(screen.getAllByRole('button').length).toBe(opened);
  });

  it('a single tool card', () => {
    (window as any).claude = {};
    const ui = <ChatProvider><ToolCard tool={tool('solo')} sessionId="s" /></ChatProvider>;
    const view = render(ui);
    const closed = view.container.textContent;
    fireEvent.click(screen.getAllByRole('button')[0]);
    const open = document.body.textContent;
    expect(open).not.toBe(closed);
    redraw(ui);
    expect(document.body.textContent).toBe(open);
  });

  it('Ctrl+O collapse all forgets earlier choices', async () => {
    (window as any).claude = {};
    const ui = <ChatProvider><ToolCard tool={tool('forgot')} sessionId="s" /></ChatProvider>;
    render(ui);
    const closed = document.body.textContent;
    fireEvent.click(screen.getAllByRole('button')[0]);
    cleanup();
    await act(async () => { broadcastCollapseAll(); });
    render(ui);
    expect(document.body.textContent).toBe(closed);
  });
});

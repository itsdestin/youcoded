// @vitest-environment jsdom
// The AskAgent card: what a Yes covers is on screen, failures use the agent's words, and nothing offers "Always allow".
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { helperAsksOf } from '../src/renderer/utils/specialist-cards';
import { HelperAsksBelowContext } from '../src/renderer/state/helper-asks-below-context';
import type { ToolCallState } from '../src/shared/types';
import { __resetRememberedOpenForTests } from '../src/renderer/hooks/useExpandAllToggle';

afterEach(cleanup);

const call = (over: Partial<ToolCallState>): ToolCallState => ({
  toolUseId: 'tc-1', toolName: 'AskAgent',
  input: { agent: 'opencode', description: 'Fix the date test', prompt: 'Find why the date test fails.' },
  status: 'complete', ...over,
} as ToolCallState);

// Each draw is a different card under the same id, so it starts closed.
const draw = (tool: ToolCallState) => { __resetRememberedOpenForTests(); return render(<ChatProvider><ToolCard tool={tool} sessionId="s1" /></ChatProvider>).container; };
const open = () => fireEvent.click(screen.getByTestId('tool-card-chevron').closest('button')!);

describe('AskAgent card', () => {
  it('an outside agent’s delete gets the red card and shows the command', () => {
    const c = draw(call({ toolName: 'AgentStep', input: { step: 's2', title: 'Tidy up', kind: 'execute', command: 'rm -rf build' }, status: 'awaiting-approval', requestId: 'native-9' }));
    expect(c.querySelector('[data-ask-danger]')).toBeTruthy();
    expect(c.textContent).toContain('This permanently removes files.');
    expect(screen.getByTestId('ask-command').textContent).toContain('rm -rf build');
    expect(c.textContent).not.toMatch(/always allow/i);
  });

  it('shows the task and the warning above the buttons, without Always allow', () => {
    const c = draw(call({ status: 'awaiting-approval', requestId: 'native-1' }));
    expect(c.textContent).toContain('Read, change and run things without asking, using its own settings and safety rules');
    expect(c.textContent).toContain('Find why the date test fails.');
    expect(c.textContent).not.toMatch(/always allow/i);
  });

  it('shows the report without the data frame', () => {
    const c = draw(call({ response: '<untrusted-content source="outside agent">\nFixed it.\n</untrusted-content>' }));
    open();
    expect(c.textContent).toContain('Fixed it.');
    expect(c.textContent).not.toContain('untrusted-content');
  });

  it('a failure is an error box with the agent’s words; a Stop is not', () => {
    draw(call({ status: 'failed', error: 'OpenCode is not signed in.\n<untrusted-content source="outside agent">\nIt said: Authentication required\n</untrusted-content>' }));
    open();
    expect(screen.getByRole('alert').textContent).not.toContain('untrusted-content');
    expect(screen.getByRole('alert').textContent).toContain('Authentication required');
    expect(screen.getByRole('button', { name: 'Report bug' })).toBeTruthy();
    cleanup();
    const c = draw(call({ status: 'failed', error: 'Stopped before OpenCode finished.' }));
    open();
    expect(c.textContent).toContain('Stopped before OpenCode finished.');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a step’s ask shows its whole command and reaches the bottom of the chat', () => {
    const step = { type: 'tool' as const, id: 'x', toolUseId: 'acp:1:t', toolName: 'AgentStep', input: { title: 'Clear the build', command: 'rm -rf build' }, status: 'awaiting-approval' as const, requestId: 'native-2', askedBy: { childId: 'acp:1', agentType: 'opencode', title: 'OpenCode' } };
    const card = call({ status: 'running', subagentSegments: [step] });
    const [ask] = helperAsksOf(new Map([['tc-1', card]]));
    expect(ask.specialist?.title).toBe('OpenCode');
    const c = draw(ask);
    expect(c.textContent).toContain('rm -rf build');
    expect(c.textContent).not.toMatch(/always allow/i);
  });

  // A chat repeats the ask at its bottom, so the helper's own card must not offer a second Yes / No.
  it('inside a chat, the agent’s card shows the step without a second pair of buttons', () => {
    const step = { type: 'tool' as const, id: 'x', toolUseId: 'acp:1:t', toolName: 'AgentStep', input: { title: 'Clear the build', command: 'rm -rf build' }, status: 'awaiting-approval' as const, requestId: 'native-2', askedBy: { childId: 'acp:1', agentType: 'opencode', title: 'OpenCode' } };
    const card = call({ status: 'running', subagentSegments: [step] });
    const { unmount } = render(<ChatProvider><ToolCard tool={card} sessionId="s1" /></ChatProvider>);
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy();
    unmount();
    render(<HelperAsksBelowContext.Provider value><ChatProvider><ToolCard tool={card} sessionId="s1" /></ChatProvider></HelperAsksBelowContext.Provider>);
    expect(document.body.textContent).toContain('rm -rf build');
    expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull();
  });
});

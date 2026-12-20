// @vitest-environment jsdom
// The Workflow chip and the Stop button: the chip's words follow each run (one running: its step; two: a count; none: how
// the last ended), and Stop asks once, then shows a notice with terminal view when Claude Code could not be driven.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, act, screen, fireEvent, within, waitFor } from '@testing-library/react';
import React from 'react';
import { ChatProvider, useChatDispatch } from '../src/renderer/state/chat-context';
import WorkflowChip from '../src/renderer/components/WorkflowChip';
import { WorkflowStop } from '../src/renderer/components/tool-views/WorkflowSteps';
import type { ChatAction } from '../src/renderer/state/chat-types';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const S = 's1';
const SCRIPT = (name: string) => `export const meta = { name: '${name}', description: 'Checks', phases: [{ title: 'Check' }, { title: 'Review' }] }
await agent('a', { label: 'build', phase: 'Check' })
await agent('b', { label: 'review', phase: 'Review' })`;

function setup() {
  let dispatch!: (a: ChatAction) => void;
  function Grab() { dispatch = useChatDispatch(); return null; }
  render(<ChatProvider><Grab /><WorkflowChip sessionId={S} /></ChatProvider>);
  act(() => dispatch({ type: 'SESSION_INIT', sessionId: S } as ChatAction));
  return (...actions: ChatAction[]) => act(() => { for (const a of actions) dispatch(a); });
}
const launch = (id: string, name: string): ChatAction[] => [
  { type: 'TRANSCRIPT_TOOL_USE', timestamp: 1, sessionId: S, uuid: `u${id}`, toolUseId: id, toolName: 'Workflow', toolInput: { script: SCRIPT(name) } } as ChatAction,
  { type: 'TRANSCRIPT_TOOL_RESULT', timestamp: 2, sessionId: S, uuid: `r${id}`, toolUseId: id, result: 'Workflow launched in background.', isError: false, backgroundTaskId: `t${id}` } as ChatAction,
];
const progress = (id: string, helpers: any[], extra: object = {}): ChatAction =>
  ({ type: 'WORKFLOW_PROGRESS', sessionId: S, toolUseId: id, progress: { runId: `wf_${id}`, helpers, ...extra } } as ChatAction);
// The words only (the spinner draws a braille character).
const chipText = () => screen.getByTestId('workflow-chip').querySelector('span:last-child')?.textContent;

describe('the Workflow chip', () => {
  it('draws nothing with no workflow', () => {
    setup();
    expect(screen.queryByTestId('workflow-chip')).toBeNull();
  });

  it('names the step of one running workflow, then counts two', () => {
    const dispatch = setup();
    dispatch(...launch('w1', 'one'), progress('w1', [{ agentId: 'a', label: 'build', phase: 'Check', state: 'done' }]));
    expect(chipText()).toContain('step 2 of 2'); // the one workflow's own step, not the count of workflows
    dispatch(...launch('w2', 'two'), progress('w2', []));
    expect(chipText()).toBe('2 workflows');
  });

  it('still shows a running workflow whose card is not loaded, without inventing its step count', () => {
    const dispatch = setup();
    dispatch(progress('far', [{ agentId: 'a', label: 'build', phase: 'Check', state: 'working' }]));
    expect(chipText()).toBe('1 workflow');
    dispatch(progress('far', [{ agentId: 'a', label: 'build', phase: 'Check', state: 'done' }], { over: true, status: 'completed' }));
    expect(screen.queryByTestId('workflow-chip')).toBeNull();
  });

  it('says how the last one ended once none runs', () => {
    const dispatch = setup();
    dispatch(...launch('w1', 'one'), progress('w1', [{ agentId: 'a', label: 'build', phase: 'Check', state: 'stopped' }], { over: true, status: 'killed' }));
    expect(chipText()).toBe('Workflow stopped');
  });
});

describe('the Workflow chip\'s cost', () => {
  it('does not redraw when an unrelated tool runs in the same chat', () => {
    let draws = 0;
    // React's Profiler counts every commit of the chip's tree.
    let dispatch!: (a: ChatAction) => void;
    function Grab() { dispatch = useChatDispatch(); return null; }
    render(<ChatProvider><Grab /><React.Profiler id="chip" onRender={() => { draws++; }}><WorkflowChip sessionId={S} /></React.Profiler></ChatProvider>);
    const d = (...actions: ChatAction[]) => act(() => { for (const a of actions) dispatch(a); });
    d({ type: 'SESSION_INIT', sessionId: S } as ChatAction, ...launch('w1', 'one'), progress('w1', []));
    const before = draws;
    d({ type: 'TRANSCRIPT_TOOL_USE', timestamp: 3, sessionId: S, uuid: 'ux', toolUseId: 'x1', toolName: 'Read', toolInput: { file_path: '/a' } } as ChatAction);
    expect(draws).toBe(before);
  });
});

describe('Stop', () => {
  it('asks once, then drives Claude Code on the computer with the run’s name', async () => {
    const stopWorkflow = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('claude', { session: { stopWorkflow } });
    render(<WorkflowStop sessionId={S} name="release-checks" />);
    fireEvent.click(screen.getByText('Stop the workflow'));
    expect(screen.getByText(/finished results are kept/)).toBeTruthy();
    expect(stopWorkflow).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Stop it'));
    await waitFor(() => expect(stopWorkflow).toHaveBeenCalledWith(S, 'release-checks'));
  });

  it('when it could not stop, says so and offers terminal view', async () => {
    vi.stubGlobal('claude', { session: { stopWorkflow: vi.fn().mockResolvedValue({ ok: false, reason: 'busy', typed: false }) } });
    const opened = vi.fn();
    window.addEventListener('youcoded:open-terminal-view', opened);
    render(<WorkflowStop sessionId={S} name="x" />);
    fireEvent.click(screen.getByText('Stop the workflow'));
    fireEvent.click(screen.getByText('Stop it'));
    // The notice comes with a way into terminal view; pressing it asks the app to open it.
    fireEvent.click(await screen.findByRole('button', { name: 'Open terminal view' }));
    expect(opened).toHaveBeenCalled();
    window.removeEventListener('youcoded:open-terminal-view', opened);
  });
});

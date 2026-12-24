// @vitest-environment jsdom
// Read boxes show 15 lines collapsed and fill 200 at a time in a height-capped scroller;
// command-output and written-file blocks are height-capped too.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import ToolBody from '../src/renderer/components/tool-views/ToolBody';
import ToolCard from '../src/renderer/components/ToolCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import type { ToolCallState } from '../src/shared/types';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';

afterEach(cleanup);

const tool = (toolName: string, input: Record<string, unknown>, response: string): ToolCallState => ({
  id: 'tool-1',
  toolUseId: 'toolu_1',
  toolName,
  input,
  status: 'complete',
  response,
} as ToolCallState);

// `cat -n` shaped Read response, the format parseCatN reads.
const catN = (n: number) =>
  Array.from({ length: n }, (_, i) => `${String(i + 1).padStart(6)}\tline ${i + 1}`).join('\n');

const renderBody = (t: ToolCallState) =>
  render(<ChatProvider><ToolBody tool={t} sessionId="s1" /></ChatProvider>).container;

// data-testid: CollapsibleBlock's <pre> carries the same classes.
const readBox = (c: HTMLElement) => c.querySelector('[data-testid="read-box"]') as HTMLElement;
const readRows = (c: HTMLElement) => readBox(c).querySelectorAll(':scope > div.flex').length;

describe('Read box draws a slice collapsed and scrolls in chunks expanded', () => {
  let io: ReturnType<typeof installFiringIntersectionObserver>;
  beforeEach(() => { io = installFiringIntersectionObserver(); });
  afterEach(() => io.restore());

  it('collapsed draws 15 lines; expanded fills a capped scroller 200 at a time; Show less drops back', () => {
    const c = renderBody(tool('Read', { file_path: '/a/big.ts' }, catN(5000)));
    expect(readRows(c)).toBe(15);
    expect(readBox(c).className).not.toContain('scroll-box-cap');
    fireEvent.click(screen.getByText('Show 4985 more lines'));
    expect(readRows(c)).toBe(200);
    expect(readBox(c).className).toContain('scroll-box-cap');
    act(() => io.fireAll());
    expect(readRows(c)).toBe(400);
    fireEvent.click(screen.getByText('Show less'));
    expect(readRows(c)).toBe(15);
    // Re-opening starts from one chunk again: the revealed rows were released.
    fireEvent.click(screen.getByText('Show 4985 more lines'));
    expect(readRows(c)).toBe(200);
  });

  it('a short read draws every line with no button and no sentinel', () => {
    const c = renderBody(tool('Read', { file_path: '/a/small.ts' }, catN(10)));
    expect(readRows(c)).toBe(10);
    expect(screen.queryByText(/more lines/)).toBeNull();
    expect(c.querySelector('[data-reveal-sentinel]')).toBeNull();
  });
});

describe('command output block', () => {
  it('is closed until opened, then fills a height-capped scroller a chunk at a time', () => {
    const io = installFiringIntersectionObserver();
    const output = Array.from({ length: 5000 }, (_, i) => `out ${i}`).join('\n');
    const c = renderBody(tool('Bash', { command: 'seq 5000' }, output));
    expect(c.textContent).not.toContain('out 0');
    fireEvent.click(screen.getByText('5,000 lines of output'));
    const box = screen.getByTestId('command-output');
    expect(box.className).toMatch(/step-output.*overflow-y-auto/);
    expect(readFileSync(join(__dirname, '../src/renderer/styles/ask-card.css'), 'utf8')).toMatch(/\.step-output \{[^}]*max-height: \d+px/);
    expect(box.querySelectorAll('.step-output-line')).toHaveLength(200);
    act(() => io.fireAll());
    expect(box.querySelectorAll('.step-output-line')).toHaveLength(400);
    io.restore();
  });
});

describe('a Claude Code Workflow card', () => {
  // Real shapes (Claude Code 2.1.336): the launch receipt is a note to the model; the result is the script's
  // return value, JSON-encoded, from the workflow's <task-notification>.
  const SCRIPT = "export const meta = { name: 'demo-wf', description: 'Two quick checks', phases: [{ title: 'Check' }] }\nreturn { ok: true }";
  const RECEIPT = 'Workflow launched in background. Task ID: w0jp1p0s1\nTranscript dir: /tmp/x\nRun ID: wf_b5cf32f6-95c';
  const wf = (ccBackground?: ToolCallState['ccBackground']) =>
    ({ ...tool('Workflow', { script: SCRIPT }, RECEIPT), ...(ccBackground ? { ccBackground } : {}) } as ToolCallState);

  it('shows its result when it ends, never the raw script or the launch receipt', () => {
    const c = renderBody(wf({ taskId: 'w0jp1p0s1', status: 'completed', result: '{"checks":["a passed","b passed"]}' }));
    expect(c.textContent).toContain('Two quick checks');
    expect(c.textContent).toContain('Result');
    expect(c.textContent).toContain('a passed');
    expect(c.textContent).not.toContain('Workflow launched in background');
    expect(c.textContent).not.toContain('export const meta');
  });

  it('while it runs, shows its steps and Stop, with the script one click away', () => {
    const c = renderBody(wf({ taskId: 'w0jp1p0s1', status: 'running' }));
    expect(c.textContent).toContain('1. Check');
    expect(screen.getByRole('button', { name: 'Stop the workflow' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Script/ }));
    expect(c.textContent).toContain('export const meta');
  });

  it('a result of named short answers reads as a list, not code', () => {
    const c = renderBody(wf({ taskId: 'w0jp1p0s1', status: 'completed', result: '{"build":"Installer built","tests":"5,216 passed"}' }));
    expect(c.textContent).toContain('build: Installer built');
    expect(c.textContent).not.toContain('{');
  });

  it('while it waits for your OK, lists every step it would run', () => {
    const c = renderBody({ ...wf(), status: 'awaiting-approval' } as ToolCallState);
    expect(c.textContent).toContain('Claude wants to run a workflow');
    expect(c.textContent).toContain('1. Check');
  });

  // The steps are what the user is agreeing to: the whole card arrives open, not as a folded Yes/No.
  it('the card waiting for your OK arrives open, with its steps showing', () => {
    (window as any).claude = { on: {} };
    const { container } = render(<ChatProvider><ToolCard tool={{ ...wf(), status: 'awaiting-approval', requestId: 'cc-1' } as ToolCallState} sessionId="s1" /></ChatProvider>);
    expect(container.textContent).toContain('1. Check');
  });

  it('a stopped workflow with no result says how it ended', () => {
    // Real summary (Claude Code 2.1.340): 'Task "<description>" was stopped by the user'.
    const c = renderBody(wf({ taskId: 'w0jp1p0s1', status: 'stopped', summary: 'Task "Two quick checks" was stopped by the user' }));
    expect(c.textContent).toContain('Stopped. Specialists that had finished kept their results.');
    expect(c.textContent).not.toContain('Task "Two quick checks"');
  });
});

describe('a comment card is words and the file, not the raw call', () => {
  it('shows what was commented on and what was said', () => {
    const c = renderBody(tool('mcp__youcoded-doc-comments-4cd5f4f7__AddComment', {
      path: '/a/essay.docx', text: 'Say when.', selector: { kind: 'text', selector: { exact: 'soon after' } },
    }, 'ok'));
    expect(c.textContent).toContain('essay.docx');
    expect(c.textContent).toContain('On “soon after”');
    expect(c.textContent).toContain('Say when.');
    expect(c.textContent).not.toContain('selector');
  });

  it('leaves out the read tool\'s answer, which is written for the model', () => {
    const c = renderBody(tool('ReadFileComments', { path: '/a/essay.docx' },
      '1 comment(s) on essay.docx:\n\n[w-0] person:Assistant — open\n  "Say when."\n  replies:\n    (no replies)'));
    expect(c.textContent).toContain('essay.docx');
    expect(c.textContent).not.toContain('w-0');
    expect(c.textContent).not.toContain('person:');
  });
});

it('a connected service\'s result is shown exactly as it came', () => {
  const c = renderBody(tool('mcp__files__where', { name: 'notes' }, 'Saved to C:\\new\\temp'));
  expect(c.textContent).toContain('C:\\new\\temp');
});

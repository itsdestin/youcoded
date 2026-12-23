// @vitest-environment jsdom
// An opened command: numbered parts that never lose a word of it, its output closed until asked for, and the lines that
// say what went wrong marked.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { commandLines } from '../src/shared/command-lines';
import { CommandView, errorLines } from '../src/renderer/components/tool-views/CommandView';
import { __resetRememberedOpenForTests } from '../src/renderer/hooks/useExpandAllToggle';
import type { ToolCallState } from '../src/shared/types';

afterEach(() => { cleanup(); __resetRememberedOpenForTests(); });

const marked = (...lines: string[]) => [...errorLines(lines)];
const pad = Array.from({ length: 5 }, (_, i) => `step ${i}`);

describe('errorLines', () => {
  it('marks the line that names the error and its stack, not a count of none', () => {
    expect(marked(...pad, '0 errors, 2 warnings', 'no failures', 'Error: Cannot find module', '    at build.js:14', '    at run.js:2', 'Done in 3s')).toEqual([7, 8, 9]);
  });
  it('a stack-shaped line with no error above it is left alone', () => {
    expect(marked(...pad, '    at the bakery', 'fatal: not a git repository')).toEqual([6]);
  });
  it('a short answer that names no error is the error; a long one is not all tinted', () => {
    expect(marked('Exit code 2', 'usage: x')).toEqual([0, 1]);
    expect(marked(...pad)).toEqual([]);
  });
});

const COMMANDS = [
  'cd app && npm test; ls',
  'echo "a && b; c" && echo \'d; e && f\'',
  "echo it\\'s && rm x",
  'echo "say \\"hi; there\\"" && ls',
  'cat <<EOF\none; two && three\nEOF\nrm -rf dist',
  'V=$(cd a && ls; pwd) && echo $V',
  '(cd a && ls) && ls',
  'ls # list; it && that\'s all\nrm b',
  'for f in a b; do rm "$f"; done',
  'if [ -f a ]; then rm a; fi',
  'a || b && c | d > e 2>&1',
  'sleep 5 & rm x',
  'npm run \\\n  build && ls',
  'echo `ls; pwd` && ls',
  'echo $' + '{x#y} && ls',
  'echo "never closed && rm x',
  "echo $'it\\'s; x' && rm y",
  'find . -exec rm {} \\; && ls',
  'one\n\n\ntwo',
];

describe('commandLines', () => {
  // Only what joined the parts may go: spaces at a cut, &&, ; and new lines.
  const bare = (s: string) => s.replace(/&&|;|\s/g, '');
  it.each(COMMANDS)('shows every character of %j', (command) => {
    const lines = commandLines(command);
    expect(lines.length === 1 && lines[0] === command.trim() ? command.trim() : lines.join('')).toBeTruthy();
    expect(bare(lines.join(''))).toBe(bare(command));
    // Each line is a piece of the command word for word, in order.
    let from = 0;
    for (const line of lines) { const at = command.indexOf(line, from); expect(at).toBeGreaterThanOrEqual(0); from = at + line.length; }
  });
  it.each(COMMANDS.filter((c) => /<<|^for|^if|closed/.test(c)))('keeps %j whole', (command) => {
    expect(commandLines(command)).toEqual([command]);
  });
  it('never cuts inside quotes, brackets or a comment', () => {
    expect(commandLines('echo "a && b; c" && echo \'d; e\'')).toEqual(['echo "a && b; c"', "echo 'd; e'"]);
    expect(commandLines('V=$(cd a && ls; pwd) && echo $V')).toEqual(['V=$(cd a && ls; pwd)', 'echo $V']);
    expect(commandLines("ls # a; b && c's\nrm b")).toEqual(["ls # a; b && c's", 'rm b']);
  });
  it('never cuts a [[ test ]] in two', () => {
    expect(commandLines('[[ -f a && -f b ]] && rm c')[0]).toContain('[[ -f a && -f b ]]');
  });
});

describe('an opened command', () => {
  const bash = (over: Partial<ToolCallState>) => ({ toolUseId: 't', toolName: 'Bash', input: { command: 'make' }, status: 'complete', response: 'one\ntwo', ...over } as ToolCallState);
  it('a finished one says how much it printed and opens on a click', () => {
    render(<CommandView tool={bash({})} sessionId="s" />);
    expect(screen.queryByTestId('command-output')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /2 lines of output/ }));
    expect(screen.getByTestId('command-output').textContent).toBe('onetwo');
  });
  it('a running one shows its output as it comes', () => {
    render(<CommandView tool={bash({ shellRun: { toolUseId: 't', shellId: 'x', status: 'running', startedAt: Date.now(), tail: 'ready', logPath: '' } as ToolCallState['shellRun'] })} sessionId="s" />);
    expect(screen.getByTestId('command-output').textContent).toBe('ready');
  });
  it('marks the error only in a command that failed', () => {
    const text = [...pad, 'Error: boom'].join('\n');
    const errors = () => [...document.querySelectorAll('[data-error]')].map((e) => e.textContent);
    render(<CommandView tool={bash({ status: 'failed', response: undefined, error: text })} sessionId="s" />);
    fireEvent.click(screen.getByRole('button', { name: /6 lines of output/ }));
    expect(errors()).toEqual(['Error: boom']);
    cleanup(); __resetRememberedOpenForTests();
    render(<CommandView tool={bash({ response: text })} sessionId="s" />);
    fireEvent.click(screen.getByRole('button', { name: /6 lines of output/ }));
    expect(errors()).toEqual([]);
  });
});

describe('opening the output of a long step', () => {
  it('keeps the reader where they pressed', () => {
    const { container } = render(<div className="step-open"><div className="step-body"><CommandView tool={{ toolUseId: 'place', toolName: 'Bash', input: { command: 'ls' }, status: 'complete', response: 'a\nb' } as ToolCallState} sessionId="s" /></div></div>);
    const box = container.querySelector('.step-body')!;
    box.scrollTop = 240;
    fireEvent.click(screen.getByRole('button', { name: /lines of output/ }));
    expect(box.scrollTop).toBe(240);
  });
});

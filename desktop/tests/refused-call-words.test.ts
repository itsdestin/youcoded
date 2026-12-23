import { describe, expect, it } from 'vitest';
import { friendlyToolDisplay } from '../src/renderer/components/tool-card/tool-display';
import { buildToolGroupHeadline } from '../src/renderer/utils/tool-group-summary';
import { withoutTools, BUILTIN_ROSTER } from '../src/main/harness/specialists/registry';
import type { ToolCallState } from '../src/shared/types';

const call = (toolName: string, error: string, status: ToolCallState['status'] = 'failed'): ToolCallState =>
  ({ toolUseId: Math.random().toString(), toolName, input: { command: 'ls' }, status, error });

describe('a call that never ran does not read as if it ran', () => {
  it.each([
    'Unknown tool Bash. Available: Read.',
    'The user declined this action. Ask what they would like instead, or try a different approach.',
    'The Bash call was blocked by a permission rule.',
  ])('%s', (error) => {
    expect(friendlyToolDisplay(call('Bash', error)).label).toBe("Didn't run a command");
    expect(buildToolGroupHeadline([call('Bash', error), call('Bash', error)])).toBe("Didn't run 2 commands");
  });

  it('a command that ran and failed still says it ran', () => {
    expect(friendlyToolDisplay(call('Bash', 'exit 1: no such file')).label).toBe('Ran a command');
    expect(buildToolGroupHeadline([call('Bash', 'exit 1'), call('Bash', 'Unknown tool Bash. Available: Read.')])).toBe('Ran a command');
  });

  // "Didn't run · Tidy the notes" did not say what had been refused.
  it.each([
    ['Task', "Didn't bring in a specialist"],
    ['Read', "Didn't read a file"],
    ['Grep', "Didn't search the code"],
    ['Glob', "Didn't look for files"],
  ])('a refused %s call says which thing did not happen', (tool, words) => {
    const error = `Unknown tool ${tool}. Available: Bash.`;
    expect(friendlyToolDisplay(call(tool, error)).label).toBe(words);
    expect(buildToolGroupHeadline([call(tool, error)])).toBe(words);
  });

  it('a tool with no words of its own says it did not run', () => {
    expect(friendlyToolDisplay(call('SomethingNew', 'Unknown tool SomethingNew. Available: Bash.')).label).toBe("Didn't run");
  });
});

describe('switched-off tools are not offered through helpers', () => {
  it('cuts them from every definition the Task tool describes', () => {
    const cut = withoutTools(BUILTIN_ROSTER, new Set(['Bash', 'WebFetch', 'WebSearch']));
    expect(cut.list().flatMap((s) => s.allowedTools)).not.toContain('Bash');
    for (const s of cut.list()) expect(cut.resolve(s.id)!.allowedTools).not.toContain('WebSearch');
    expect(BUILTIN_ROSTER.list().flatMap((s) => s.allowedTools)).toContain('Bash');
  });
});

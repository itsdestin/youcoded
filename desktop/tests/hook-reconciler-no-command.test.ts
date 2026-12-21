import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/main/claude-code-registry', () => ({
  listInstalledPluginDirs: () => [],
}));

const { reconcileHooksInto, removePluginHooksInto, __test } = await import('../src/main/hook-reconciler');

// Claude Code allows prompt/agent hooks that carry no `command` string.
const promptHook = () => ({ type: 'prompt', prompt: 'check my work' });
const make = () => ({
  hooks: { Stop: [{ hooks: [promptHook(), { type: 'command', command: 'echo hi' }] }] },
}) as any;

describe('hooks without a command string', () => {
  it('reconcileHooksInto does not throw and keeps the prompt hook', () => {
    const s = make();
    expect(() => reconcileHooksInto(s)).not.toThrow();
    expect(s.hooks.Stop[0].hooks).toContainEqual(promptHook());
  });
  it('removePluginHooksInto does not throw and keeps the prompt hook', () => {
    const s = make();
    expect(() => removePluginHooksInto(s, '/nonexistent-root', null)).not.toThrow();
    expect(s.hooks.Stop[0].hooks).toContainEqual(promptHook());
  });
  it('findMatchingEntry skips the prompt hook', () => {
    const s = make();
    expect(() => __test.findMatchingEntry(s.hooks.Stop, { command: 'bash /x/foo.sh' } as any)).not.toThrow();
  });
});

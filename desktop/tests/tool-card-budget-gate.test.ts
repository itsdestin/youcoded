// The native runtime's budget gates (max_steps / doom_loop) reach the UI as
// synthetic permission "tools". friendlyToolDisplay must render plain-language
// question copy — NEVER the raw internal name (which is what a non-developer
// saw before this fix). Pins that the step count / repeated tool name is surfaced.
//
// Also pins malformed-input hardening: tool inputs are unknown-typed JSON from
// the model/provider, and a non-string where a string was expected must never
// render as "[object Object]" in chat (the exact failure class the harness
// review battery caught for a provider 402) — nor crash the renderer.
import { describe, it, expect } from 'vitest';
import { friendlyToolDisplay } from '../src/renderer/components/ToolCard';

const tool = (toolName: string, input: Record<string, unknown>) =>
  ({ toolName, input } as any);

describe('friendlyToolDisplay — budget gates', () => {
  it('max_steps: shows the step count, not "max_steps"', () => {
    const d = friendlyToolDisplay(tool('max_steps', { steps: 25 }));
    expect(d.label).not.toContain('max_steps');
    expect(d.detail).toContain('25');
  });

  it('max_steps: tolerates a missing/garbage step count (shows 0, never NaN)', () => {
    expect(friendlyToolDisplay(tool('max_steps', {})).detail).toContain('0');
    expect(friendlyToolDisplay(tool('max_steps', { steps: 'x' })).detail).not.toContain('NaN');
  });

  it('doom_loop: names the repeated tool when present', () => {
    const d = friendlyToolDisplay(tool('doom_loop', { repeated: 'Bash' }));
    expect(d.detail).toContain('Bash');
  });

  it('doom_loop: falls back gracefully with no repeated tool', () => {
    const d = friendlyToolDisplay(tool('doom_loop', {}));
    expect(d.detail.length).toBeGreaterThan(0);
    expect(d.detail).not.toMatch(/undefined|\[object Object\]/);
  });

  it('both budget gates ask the same short question, not the raw internal name', () => {
    // WHY kept: ToolCard keys the always-allow suppression off these gates, and a non-developer must never see the raw name.
    const steps = friendlyToolDisplay(tool('max_steps', { steps: 25 })).label;
    const loop = friendlyToolDisplay(tool('doom_loop', { repeated: 'Bash' })).label;
    expect(steps).toBe(loop);
    expect(steps).not.toMatch(/max_steps|doom_loop/);
    expect(steps).toMatch(/\?$/);
  });
});

describe('friendlyToolDisplay — malformed (non-string) inputs never leak [object Object]', () => {
  it('Grep: object-valued glob is treated as absent, not interpolated', () => {
    const d = friendlyToolDisplay(tool('Grep', { pattern: 'foo', glob: { bad: true } }));
    expect(d.detail).not.toContain('[object Object]');
    expect(d.detail).toBe('· "foo"');
  });

  it('Grep: object-valued glob falls through to a valid string path', () => {
    const d = friendlyToolDisplay(tool('Grep', { pattern: 'foo', glob: { bad: true }, path: '/a/b' }));
    expect(d.detail).toBe('· "foo" in b/');
  });

  it('Grep: number-valued type is treated as absent, not interpolated', () => {
    const d = friendlyToolDisplay(tool('Grep', { pattern: 'foo', type: 42 }));
    expect(d.detail).not.toContain('42');
    expect(d.detail).toBe('· "foo"');
  });

  it('Grep: object-valued path neither crashes basename() nor renders', () => {
    const d = friendlyToolDisplay(tool('Grep', { pattern: 'foo', path: { bad: true } }));
    expect(d.detail).not.toContain('[object Object]');
    expect(d.detail).toBe('· "foo"');
  });

  it('Glob: object-valued path neither crashes basename() nor renders', () => {
    const d = friendlyToolDisplay(tool('Glob', { pattern: '**/*.ts', path: { bad: true } }));
    expect(d.detail).not.toContain('[object Object]');
    expect(d.detail).toBe('· *.ts files');
  });

  it('Agent: object-valued subagent_type is treated as absent, not interpolated', () => {
    const d = friendlyToolDisplay(tool('Agent', { description: 'search', subagent_type: { bad: true } }));
    expect(d.detail).not.toContain('[object Object]');
    expect(d.detail).toBe('');
  });

  it('AskUserQuestion: object-valued header falls back to "Question", not [object Object]', () => {
    const d = friendlyToolDisplay(tool('AskUserQuestion', { questions: [{ header: { bad: true } }] }));
    expect(d.label).not.toContain('[object Object]');
    expect(d.label).toBe('Question');
  });

  it('AskUserQuestion: object-valued header falls through to a string question text', () => {
    const d = friendlyToolDisplay(tool('AskUserQuestion', { questions: [{ header: { bad: true }, question: 'Pick one' }] }));
    // P-18: the question text now rides the "·" detail slot (like Read's path),
    // and the label falls back to plain "Question" — the malformed header must
    // still never leak, and the question text must still reach the user.
    expect(d.label).toBe('Question');
    expect(d.label).not.toContain('[object Object]');
    expect(d.detail).toBe('· Pick one');
  });

  // Crash-capable shapes: an object survives `(x as string) || ''` (truthy) and
  // then a string method (.trimStart/.replace/.includes/basename) throws,
  // taking down the whole Chat pane via its ErrorBoundary.
  it('Bash: object-valued command neither crashes .trimStart() nor renders', () => {
    const d = friendlyToolDisplay(tool('Bash', { command: { bad: true } }));
    expect(d.detail).toBe('');
  });

  it('Read: object-valued file_path neither crashes basename() nor renders', () => {
    const d = friendlyToolDisplay(tool('Read', { file_path: { bad: true } }));
    expect(d.detail).toBe('');
  });

  it('Edit: object-valued file_path and old_string neither crash nor render', () => {
    const d = friendlyToolDisplay(tool('Edit', { file_path: { bad: true }, old_string: { bad: true } }));
    expect(d.detail).toBe('');
  });

  it('Glob: object-valued pattern neither crashes .replace() nor renders', () => {
    const d = friendlyToolDisplay(tool('Glob', { pattern: { bad: true } }));
    expect(d.label).not.toContain('[object Object]');
  });

  it('Grep: object-valued pattern is not quoted into the label', () => {
    const d = friendlyToolDisplay(tool('Grep', { pattern: { bad: true } }));
    expect(d.label).not.toContain('[object Object]');
  });

  it('Skill: object-valued skill neither crashes .includes() nor renders', () => {
    const d = friendlyToolDisplay(tool('Skill', { skill: { bad: true } }));
    expect(d.label).not.toContain('[object Object]');
  });

  // Display-only fields: representative [object Object] leaks.
  it('WebFetch: object-valued url is treated as absent, not interpolated', () => {
    const d = friendlyToolDisplay(tool('WebFetch', { url: { bad: true } }));
    expect(d.detail).toBe('');
  });

  it('TaskUpdate: object-valued taskId is treated as absent, not interpolated', () => {
    const d = friendlyToolDisplay(tool('TaskUpdate', { status: 'completed', taskId: { bad: true } }));
    expect(d.detail).toBe('');
  });

  it('Read: object-valued offset/limit are treated as absent, not interpolated', () => {
    const d = friendlyToolDisplay(tool('Read', { file_path: '/a/b.ts', offset: { bad: true }, limit: { bad: true } }));
    expect(d.detail).not.toContain('[object Object]');
    // WHY: tool rows show the file NAME since 2026-11-01 (phone test: full paths were unreadable); the expanded card keeps the path.
    expect(d.detail).toBe('· b.ts');
  });
});

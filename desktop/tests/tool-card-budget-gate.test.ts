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

const OBJ = '[object Object]';
const bad = { bad: true };

// Crash-capable shapes: an object survives `(x as string) || ''` (truthy) and then a string method
// (.trimStart/.replace/.includes/basename) throws, taking down the whole Chat pane via its ErrorBoundary.
// `detail`/`label` = exact expected value; `detailNot`/`labelNot` = text that must not appear.
const MALFORMED_CASES: Array<{
  name: string; tool: string; input: Record<string, unknown>;
  detail?: string; label?: string; detailNot?: string; labelNot?: string;
}> = [
  { name: 'Grep: object-valued glob is treated as absent, not interpolated', tool: 'Grep', input: { pattern: 'foo', glob: bad }, detailNot: OBJ, detail: '· "foo"' },
  { name: 'Grep: object-valued glob falls through to a valid string path', tool: 'Grep', input: { pattern: 'foo', glob: bad, path: '/a/b' }, detail: '· "foo" in b/' },
  { name: 'Grep: number-valued type is treated as absent, not interpolated', tool: 'Grep', input: { pattern: 'foo', type: 42 }, detailNot: '42', detail: '· "foo"' },
  { name: 'Grep: object-valued path neither crashes basename() nor renders', tool: 'Grep', input: { pattern: 'foo', path: bad }, detailNot: OBJ, detail: '· "foo"' },
  { name: 'Glob: object-valued path neither crashes basename() nor renders', tool: 'Glob', input: { pattern: '**/*.ts', path: bad }, detailNot: OBJ, detail: '· *.ts files' },
  { name: 'Agent: object-valued subagent_type is treated as absent, not interpolated', tool: 'Agent', input: { description: 'search', subagent_type: bad }, detailNot: OBJ, detail: '' },
  { name: 'AskUserQuestion: object-valued header falls back to "Question", not [object Object]', tool: 'AskUserQuestion', input: { questions: [{ header: bad }] }, labelNot: OBJ, label: 'Question' },
  // P-18: the question text rides the "·" detail slot (like Read's path); the malformed header must still never leak.
  { name: 'AskUserQuestion: object-valued header falls through to a string question text', tool: 'AskUserQuestion', input: { questions: [{ header: bad, question: 'Pick one' }] }, label: 'Question', labelNot: OBJ, detail: '· Pick one' },
  { name: 'Bash: object-valued command neither crashes .trimStart() nor renders', tool: 'Bash', input: { command: bad }, detail: '' },
  { name: 'Read: object-valued file_path neither crashes basename() nor renders', tool: 'Read', input: { file_path: bad }, detail: '' },
  { name: 'Edit: object-valued file_path and old_string neither crash nor render', tool: 'Edit', input: { file_path: bad, old_string: bad }, detail: '' },
  { name: 'Glob: object-valued pattern neither crashes .replace() nor renders', tool: 'Glob', input: { pattern: bad }, labelNot: OBJ },
  { name: 'Grep: object-valued pattern is not quoted into the label', tool: 'Grep', input: { pattern: bad }, labelNot: OBJ },
  { name: 'Skill: object-valued skill neither crashes .includes() nor renders', tool: 'Skill', input: { skill: bad }, labelNot: OBJ },
  // Display-only fields: representative [object Object] leaks.
  { name: 'WebFetch: object-valued url is treated as absent, not interpolated', tool: 'WebFetch', input: { url: bad }, detail: '' },
  { name: 'TaskUpdate: object-valued taskId is treated as absent, not interpolated', tool: 'TaskUpdate', input: { status: 'completed', taskId: bad }, detail: '' },
  // WHY: tool rows show the file NAME since 2026-11-01 (phone test: full paths were unreadable); the expanded card keeps the path.
  { name: 'Read: object-valued offset/limit are treated as absent, not interpolated', tool: 'Read', input: { file_path: '/a/b.ts', offset: bad, limit: bad }, detailNot: OBJ, detail: '· b.ts' },
];

describe('friendlyToolDisplay — malformed (non-string) inputs never leak [object Object]', () => {
  it.each(MALFORMED_CASES)('$name', ({ tool: toolName, input, detail, label, detailNot, labelNot }) => {
    const d = friendlyToolDisplay(tool(toolName, input));
    if (detailNot !== undefined) expect(d.detail).not.toContain(detailNot);
    if (labelNot !== undefined) expect(d.label).not.toContain(labelNot);
    if (detail !== undefined) expect(d.detail).toBe(detail);
    if (label !== undefined) expect(d.label).toBe(label);
  });
});

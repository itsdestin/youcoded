import { describe, it, expect } from 'vitest';
import { buildCopyPayload } from '../src/renderer/utils/extract-copy-blocks';

// Build a session whose latest assistant turn has the given text.
function session(text: string): any {
  return {
    timeline: [{ kind: 'assistant-turn', turnId: 't' }],
    assistantTurns: new Map([['t', { segments: [{ type: 'text', content: text }] }]]),
  };
}
function blocks(text: string) {
  const p = buildCopyPayload(session(text), 1);
  if (p.mode !== 'picker') return [];
  return p.options.filter(o => o.id !== 'full');
}

describe('copy picker code blocks', () => {
  it('keeps a four-backtick fence whole around inner fences', () => {
    const b = blocks('Here:\n````markdown\n# T\n```js\nx()\n```\nend\n````\nbye');
    expect(b).toHaveLength(1);
    expect(b[0].label).toBe('Code block 1 (markdown)');
    expect(b[0].content).toBe('# T\n```js\nx()\n```\nend\n');
  });
  it('handles tilde fences', () => {
    const b = blocks('~~~py\nprint(1)\n```\n~~~');
    expect(b).toHaveLength(1);
    expect(b[0].content).toBe('print(1)\n```\n');
  });
  it('still parses plain three-backtick blocks', () => {
    const b = blocks('```js\na\n```\ntext\n```\nb\n```');
    expect(b.map(x => x.content)).toEqual(['a\n', 'b\n']);
    expect(b[1].label).toBe('Code block 2');
  });
  it('finds fences deeply indented under list items and strips the indent', () => {
    const b = blocks('1. a\n   - sub\n     ```bash\n     ls\n       -la\n     ```\n');
    expect(b).toHaveLength(1);
    expect(b[0].label).toBe('Code block 1 (bash)');
    expect(b[0].content).toBe('ls\n  -la\n');
  });
  it('does not treat an unclosed fence as a block', () => {
    expect(blocks('````md\n```js\nx\n```\n')).toHaveLength(0);
  });
});

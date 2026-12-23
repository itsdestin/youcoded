import { describe, it, expect } from 'vitest';
import { buildOutgoingMessage } from '../src/renderer/components/outgoing-message';

// The optimistic bubble is confirmed by content match with the transcript, and Claude Code's send
// replaces newlines with spaces, so both must come from the same string. Otherwise it stays
// pending and a stray recovery `\r` can auto-answer a permission menu.

describe('buildOutgoingMessage', () => {
  it('display content and PTY text are identical for a plain message', () => {
    const out = buildOutgoingMessage('hello world', []);
    expect(out).not.toBeNull();
    expect(out!.content).toBe('hello world');
    expect(out!.ptyText).toBe('hello world');
  });

  it('replaces newlines with spaces in BOTH content and ptyText', () => {
    const out = buildOutgoingMessage('line one\nline two\r\nline three', []);
    expect(out!.ptyText).toBe('line one line two line three');
    // The invariant that prevents forever-pending bubbles:
    expect(out!.content).toBe(out!.ptyText);
  });

  // Tabs written to the PTY act as the Tab KEY in Claude Code, so the bubble could never be confirmed.
  it('replaces tabs with spaces in BOTH content and ptyText', () => {
    const out = buildOutgoingMessage('Purpose\tPath\nnotes.md\t\tdone', []);
    expect(out!.ptyText).toContain('Purpose Path'); // each tab became one space (two tabs, two spaces)
    expect(out!.ptyText).toContain('notes.md  done');
    expect(out!.ptyText).not.toContain('\t');
    expect(out!.content).toBe(out!.ptyText);
  });

  it('trims surrounding whitespace', () => {
    const out = buildOutgoingMessage('  hi  ', []);
    expect(out!.content).toBe('hi');
    expect(out!.ptyText).toBe('hi');
  });

  it('collapses a newline-only message to null (nothing to send)', () => {
    expect(buildOutgoingMessage('\n\n', [])).toBeNull();
    expect(buildOutgoingMessage('   ', [])).toBeNull();
  });

  it('prefixes attachment paths in content, space-joined', () => {
    const out = buildOutgoingMessage('see this', ['C:/tmp/a.png', 'C:/tmp/b.png']);
    expect(out!.content).toBe('C:/tmp/a.png C:/tmp/b.png see this');
    expect(out!.ptyText).toBe('see this');
  });

  it('attachments-only send has path-only content and empty ptyText', () => {
    const out = buildOutgoingMessage('', ['C:/tmp/a.png']);
    expect(out!.content).toBe('C:/tmp/a.png');
    expect(out!.ptyText).toBe('');
  });
});

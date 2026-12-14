// The re-seed text and the stable error codes: pure functions, no agy involved.
import { describe, expect, it } from 'vitest';
import { buildReseed } from '../src/main/agy/reseed';
import { formatAgyError, parseAgyError } from '../src/shared/agy-errors';
import type { TranscriptEvent } from '../src/shared/types';

const ev = (type: string, data: Record<string, unknown>) => ({ type, sessionId: 's', uuid: Math.random().toString(36), timestamp: 1, data }) as unknown as TranscriptEvent;

describe('buildReseed', () => {
  it('labels who said what, oldest first, and skips what a new conversation does not need', () => {
    const seed = buildReseed([ev('user-message', { text: 'list files' }), ev('assistant-thinking', { text: 'hmm', partId: 'p' }), ev('tool-use', { toolName: 'ls', toolInput: { dir: '.' } }), ev('tool-result', { toolUseId: 't', result: 'x' }), ev('assistant-text', { text: 'two files' }), ev('turn-complete', {})]);
    expect(seed!.included).toBe(3);
    expect(seed!.text.indexOf('User: list files')).toBeLessThan(seed!.text.indexOf('Assistant: two files'));
    expect(seed!.text).toContain('Assistant ran tool ls');
    expect(seed!.text).not.toContain('hmm');
  });

  it('keeps the newest turns under the cap and says how many were left out', () => {
    const events = Array.from({ length: 50 }, (_, i) => ev(i % 2 ? 'assistant-text' : 'user-message', { text: `line ${i} ${'x'.repeat(100)}` }));
    const seed = buildReseed(events, 2000)!;
    expect(seed.text.length).toBeLessThanOrEqual(2200);
    expect(seed.omitted).toBeGreaterThan(0);
    expect(seed.text).toContain('line 49');
    expect(seed.text).not.toContain('line 0 ');
    expect(seed.text).toContain(`${seed.omitted} earlier lines are not shown`);
  });

  it('is null for a chat with nothing to restore', () => {
    expect(buildReseed([ev('turn-complete', {})])).toBeNull();
  });
});

describe('agy error codes', () => {
  it('round-trips a code and its real detail, even inside a transport wrapper', () => {
    const wrapped = `Error invoking remote method 'session:create': Error: ${formatAgyError('crashed-on-start', 'agy ACP exited (3)', 'stderr words')}`;
    expect(parseAgyError(wrapped)).toEqual({ code: 'crashed-on-start', message: 'agy ACP exited (3)', detail: 'stderr words' });
  });
  it('ignores a message that is not one of ours or names an unknown code', () => {
    expect(parseAgyError('something else')).toBeNull();
    expect(parseAgyError('agy-error:made-up: x')).toBeNull();
  });
});

// The project copy and the chat's move to this device are independent: a refused takeover never touches the copy (two-computer run 4).
import { describe, expect, it, vi } from 'vitest';
import { takeOverWhenCopied } from '../src/renderer/components/mesh/project-copy-takeover';
import { bindCopySession, boundChat, noteCopyEvent, whenCopyEnds, beginCopy, dismissCopy } from '../src/renderer/state/project-copy';

const deps = (over: Record<string, unknown> = {}) => ({
  chat: 'claude-code:c1', copyEnded: async () => 'done' as const,
  continueHere: vi.fn(async () => ({ ok: true as const, sessionId: 'c1', resume: { projectSlug: 'p', projectPath: '/p', provider: 'claude' as const, model: null } })),
  resume: vi.fn(async () => true), show: vi.fn(async () => true), ...over,
});
describe('takeOverWhenCopied', () => {
  it('moves the chat only after the copy is done', async () => {
    const d = deps(); expect(await takeOverWhenCopied(d)).toEqual({ kind: 'moved' }); expect(d.resume).toHaveBeenCalledTimes(1);
  });
  it('a copy that was stopped or failed leaves the chat where it is and asks the engine nothing', async () => {
    const d = deps({ copyEnded: async () => 'ended' }); expect(await takeOverWhenCopied(d)).toEqual({ kind: 'stayed' }); expect(d.continueHere).not.toHaveBeenCalled();
  });
  it('a refused takeover (no Claude sign-in) is reported by name, AFTER the copy, and nothing is resumed', async () => {
    const d = deps({ continueHere: vi.fn(async () => ({ ok: false as const, failure: { reason: 'signed-out' as const } })) });
    expect(await takeOverWhenCopied(d)).toEqual({ kind: 'refused', failure: { reason: 'signed-out' } }); expect(d.resume).not.toHaveBeenCalled();
  });
});
describe('the copy outlives a refused takeover', () => {
  it('whenCopyEnds answers done once the engine says so, and the strip is bound to the watched tab', async () => {
    beginCopy('claude-code:c9', 'job1', 0); bindCopySession('claude-code:c9', 'watch-tab');
    expect(boundChat('watch-tab')).toBe('claude-code:c9');
    const ended = whenCopyEnds('claude-code:c9');
    noteCopyEvent({ type: 'done', job: 'job1', chat: 'claude-code:c9', folder: '/x/proj' } as never);
    expect(await ended).toBe('done');
    dismissCopy('claude-code:c9');
  });
});

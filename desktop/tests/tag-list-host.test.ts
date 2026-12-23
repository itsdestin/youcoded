/**
 * Both hosts answer a failed tag read as `{ ok: false, error }` (listTagsForHost), never an
 * empty list. Their use of it is held by the workspace ast-grep rules
 * tags-list-no-empty-fallback (+ -remote).
 */
import { describe, it, expect, vi } from 'vitest';

const { listImpl } = vi.hoisted(() => ({ listImpl: vi.fn() }));
// No managed roots, so startTagRegistry() without a tagsRoot leaves the registry off —
// the real "tag storage is not available" case.
vi.mock('../src/main/sync-spaces/service', () => ({ getManagedRoots: () => null }));
vi.mock('../src/main/conversations/tag-registry', () => ({
  createTagRegistry: () => ({ list: () => listImpl() }),
}));

import { listTagsForHost, startTagRegistry } from '../src/main/conversations/tag-registry-service';

const TAG = { id: 't1', label: 'Research', color: 'tag-gray', archived: false, createdAt: '2026-09-01T00:00:00.000Z' };

describe('listTagsForHost', () => {
  it('answers a failure, not [], when tag storage is not available', async () => {
    startTagRegistry();
    const answer = await listTagsForHost();
    expect(Array.isArray(answer)).toBe(false);
    expect(answer).toEqual({ ok: false, error: expect.any(String) });
  });

  it('answers the registry\'s own error, not [], when the read throws', async () => {
    startTagRegistry({ tagsRoot: '/tmp/youcoded-test-tags' });
    listImpl.mockRejectedValueOnce(new Error("EACCES: permission denied, open '/tmp/youcoded-test-tags/tags.json'"));
    expect(await listTagsForHost()).toEqual({ ok: false, error: "EACCES: permission denied, open '/tmp/youcoded-test-tags/tags.json'" });
  });

  it('answers the list itself when the read works', async () => {
    startTagRegistry({ tagsRoot: '/tmp/youcoded-test-tags' });
    listImpl.mockResolvedValueOnce([TAG]);
    expect(await listTagsForHost()).toEqual([TAG]);
  });
});

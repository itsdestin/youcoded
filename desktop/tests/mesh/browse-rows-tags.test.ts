// Tags on a Resume-list row for a chat that another device runs: the Mesh's tag keys are applied to the tags this device already has, never substituted for them.
import { describe, expect, it } from 'vitest';
import { mergeMeshRows } from '../../src/main/mesh/browse-rows';
import type { PastSession } from '../../src/shared/types';
import type { MeshChatFact } from '../../src/shared/mesh-devices-types';

const row = (tags?: string[]): PastSession => ({ sessionId: 's1', name: 'chat', projectSlug: 'p', projectPath: '/p', lastModified: 1, size: 1, provider: 'claude', ...(tags ? { tags } : {}) }) as PastSession;
const fact = (flags: Record<string, boolean>): MeshChatFact => ({
  chatId: 'claude-code:s1', sessionId: 's1', title: 'chat', cwd: '/p', lastUsedMs: 1, model: null, runtime: 'claude-code', device: 'other', deviceName: 'Other', isThisDevice: false, deviceOnline: true,
  contents: 'here', bytesHere: 1, bytesTotal: 1, heldOn: null, flags,
}) as MeshChatFact;
const tagsOf = (r: PastSession[]): string[] | undefined => r[0].tags;

describe('tags on a row for a chat hosted elsewhere', () => {
  it('keeps the tags this device already had when the Mesh holds none for the chat (flags is always an object)', () => {
    expect(tagsOf(mergeMeshRows([row(['tag_a', 'tag_b'])], [fact({})]))).toEqual(['tag_a', 'tag_b']);
    expect(tagsOf(mergeMeshRows([row(['tag_a'])], [fact({ priority: true })]))).toEqual(['tag_a']);     // a pin is not a tag
  });
  it('once the Mesh holds any tag for the chat, its tags are the truth: on ones show, off ones are gone', () => {
    expect([...tagsOf(mergeMeshRows([row(['tag_a', 'tag_b'])], [fact({ 'tag:tag_c': true, 'tag:tag_b': false })]))!].sort()).toEqual(['tag_c']);
  });
  it('a chat only the other device has shows exactly the Mesh\'s tags', () => {
    expect(tagsOf(mergeMeshRows([], [fact({ 'tag:tag_x': true, 'tag:tag_y': false })]))).toEqual(['tag_x']);
  });
});

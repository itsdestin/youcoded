// A Resume row built from a file on this device shows that file's record (arriving pin, complete and tags are written into it: records-sync.test.ts). A chat only
// another device has gets a row from the Mesh, so it shows the Mesh's flags.
import { describe, expect, it } from 'vitest';
import { mergeMeshRows } from '../../src/main/mesh/browse-rows';
import type { MeshChatFact } from '../../src/shared/mesh-devices-types';
import type { PastSession } from '../../src/shared/types';

const fact = (flags: Record<string, boolean>): MeshChatFact => ({
  chatId: 'claude-code:s1', sessionId: 's1', title: 'chat', cwd: '/p', lastUsedMs: 1, model: null, runtime: 'claude-code', device: 'other', deviceName: 'Other', isThisDevice: false, deviceOnline: true,
  contents: 'here', bytesHere: 1, bytesTotal: 1, heldOn: null, flags,
}) as MeshChatFact;

describe('tags on a Resume row', () => {
  it('a row from a file keeps its own tags', () => {
    const row = { sessionId: 's1', name: 'chat', projectSlug: 'p', projectPath: '/p', lastModified: 1, size: 1, provider: 'claude', tags: ['tag_a'] } as PastSession;
    expect(mergeMeshRows([row], [fact({ 'tag:tag_c': true })])[0].tags).toEqual(['tag_a']);
  });
  it('a chat only the other device has shows exactly the Mesh\'s tags', () => {
    expect(mergeMeshRows([], [fact({ 'tag:tag_x': true, 'tag:tag_y': false })])[0].tags).toEqual(['tag_x']);
  });
});

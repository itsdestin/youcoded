import { describe, expect, it } from 'vitest';
import * as files from '../../../src/main/mesh/files';

describe('public surface of the project-files carrier', () => {
  it('exposes what the service needs to start it and route its frames', () => {
    expect(typeof files.MeshFilesTransport).toBe('function');
    expect(files.MeshFilesTransport.handles(files.KIND_TIP)).toBe(true);
    expect(files.MeshFilesTransport.handles(files.KIND_CHUNK)).toBe(true);
    expect(files.MeshFilesTransport.handles('rep.lines')).toBe(false);
    expect([...files.FILES_KINDS].sort()).toEqual(['files.bundle-chunk', 'files.bundle-have', 'files.tip', 'files.want']);
    expect(typeof files.MeshProject).toBe('function');
  });
  it('the kinds are not any kind the device layer or the replicator uses', async () => {
    const { REPLICATOR_KINDS } = await import('../../../src/main/mesh/replicator/wire');
    for (const k of files.FILES_KINDS) expect(REPLICATOR_KINDS.has(k)).toBe(false);
    for (const k of ['roster', 'removal', 'note', 'heads', 'need']) expect(files.FILES_KINDS.has(k)).toBe(false);
  });
});

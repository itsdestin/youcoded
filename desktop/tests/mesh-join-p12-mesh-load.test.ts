// A chat start never waits for the Mesh without end, and a Mesh that is off is not waited for at all.
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

afterEach(() => { vi.useRealTimers(); vi.resetModules(); });

describe('waiting for the Mesh to load', () => {
  it('goes on after 10 s as offline and says the devices could not start, until it does load', async () => {
    vi.useFakeTimers();
    const mesh = await import('../src/main/mesh/active');
    let loaded!: () => void;
    mesh.noteMeshStarting(new Promise<void>((r) => { loaded = r; }));
    let went = false;
    void mesh.meshLoaded().then(() => { went = true; });
    await vi.advanceTimersByTimeAsync(mesh.MESH_LOAD_LIMIT_MS - 1);
    expect(went).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(went).toBe(true);
    expect(mesh.meshOffState()).toMatchObject({ on: true, startFailed: true });
    loaded();
    await vi.advanceTimersByTimeAsync(0);
    expect(mesh.meshOffState()).toEqual({ on: false });
  });

  it('does not wait when the Mesh is switched off', async () => {
    const { startMeshIfEnabled } = await import('../src/main/mesh/boot-hook');
    const mesh = await import('../src/main/mesh/active');
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-mesh-off-'));
    vi.useFakeTimers(); // nothing below may need a timer to fire
    await startMeshIfEnabled({ userData, safeStorage: {} as never, packaged: true });
    await mesh.meshLoaded();
    expect(mesh.meshOffState()).toEqual({ on: false });
  });
});

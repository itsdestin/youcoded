// With the Mesh off neither restore call can ever work, which is why Backup & sync hides the row.
import { describe, it, expect } from 'vitest';
import { meshChannels } from '../../src/main/ipc/mesh';
import { IPC } from '../../src/shared/types';

const call = (name: string, req: unknown) => (meshChannels.find((c) => c.name === name)!.handler as (r: unknown, ctx: unknown) => unknown)(req, {});

describe('restore from backup with the Mesh off', () => {
  it('both calls refuse, whatever the provider', async () => {
    expect(await call(IPC.MESH_RESTORE_FROM_GITHUB, {})).toEqual({ ok: false, failure: { reason: 'off' } });
    expect(await call(IPC.MESH_RESTORE_FROM_BACKUP, { provider: 'github' })).toEqual({ ok: false, failure: { reason: 'off' } });
    for (const provider of ['drive', 'icloud']) expect(await call(IPC.MESH_RESTORE_FROM_BACKUP, { provider })).toMatchObject({ ok: false });
  });
});

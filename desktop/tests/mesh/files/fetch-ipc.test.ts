// The channels for "copy this chat's project to this device": window-only, "off" with the Mesh off, only strings reach the engine layer, and the bridge shapes match on every surface.
import { afterEach, describe, expect, it, vi } from 'vitest';
const logged: unknown[][] = [];
vi.mock('../../../src/main/logger', () => ({ log: (...a: unknown[]) => { logged.push(a); } }));
import { MeshDevicesUi } from '../../../src/main/mesh/devices-ui';
import { meshChannels } from '../../../src/main/ipc/mesh';
import { setActiveMeshUi } from '../../../src/main/mesh/active';

afterEach(() => setActiveMeshUi(null));
const ch = (n: string) => meshChannels.find((c) => c.name === n)!;

describe('the copy channels', () => {
  it('exist, refuse a visiting browser, and answer a named "off" with the Mesh off', async () => {
    for (const n of ['mesh:fetch-project-facts', 'mesh:fetch-project']) { expect(ch(n).remoteAllowed).toBe(false); expect(await ch(n).handler({ chatId: 'x' } as never, {} as never)).toEqual({ ok: false, failure: { reason: 'off' } }); }
    expect(ch('mesh:fetch-project-cancel').remoteAllowed).toBe(false);
    expect(await ch('mesh:fetch-project-cancel').handler({ job: 'j' } as never, {} as never)).toEqual({ ok: false });
  });
  it('Z2: the switched note reaches the app log as one fixed line (no chat text), only when the Mesh is on', async () => {
    expect(ch('mesh:note-switched').remoteAllowed).toBe(false);
    logged.length = 0;
    expect(await ch('mesh:note-switched').handler({ chatId: 'secret chat text' } as never, {} as never)).toEqual({ ok: false });
    expect(logged).toEqual([]);
    setActiveMeshUi({} as never);
    expect(await ch('mesh:note-switched').handler({ chatId: 'secret chat text' } as never, {} as never)).toEqual({ ok: true });
    expect(logged).toEqual([['INFO', 'Mesh', 'project-switched']]);
  });
  it('pass only strings to the engine layer', async () => {
    const fetchProject = vi.fn(async () => ({ ok: true })); const fetchProjectFacts = vi.fn(async () => ({ ok: true })); const cancelFetchProject = vi.fn(async () => ({ ok: true }));
    setActiveMeshUi({ fetchProject, fetchProjectFacts, cancelFetchProject } as never);
    await ch('mesh:fetch-project').handler({ chatId: 5 } as never, {} as never); await ch('mesh:fetch-project-facts').handler({ chatId: 'c1' } as never, {} as never); await ch('mesh:fetch-project-cancel').handler({ job: 7 } as never, {} as never);
    expect(fetchProject).toHaveBeenCalledWith(''); expect(fetchProjectFacts).toHaveBeenCalledWith('c1'); expect(cancelFetchProject).toHaveBeenCalledWith('');
    // the person's answer to "Is this the same project?" is one of two words, or nothing
    await ch('mesh:fetch-project').handler({ chatId: 'c1', existing: 'combine' } as never, {} as never); await ch('mesh:fetch-project').handler({ chatId: 'c2', existing: 'yes' } as never, {} as never);
    expect(fetchProject).toHaveBeenCalledWith('c1', 'combine'); expect(fetchProject).toHaveBeenLastCalledWith('c2');
    // only the press that moves a chat says so, and only as `true`
    await ch('mesh:fetch-project').handler({ chatId: 'c3', moving: true } as never, {} as never); expect(fetchProject).toHaveBeenLastCalledWith('c3', undefined, true);
    await ch('mesh:fetch-project').handler({ chatId: 'c4', moving: 'yes' } as never, {} as never); expect(fetchProject).toHaveBeenLastCalledWith('c4');
  });
  it('the Devices layer says off when this device is in no set, and otherwise hands over to the service', async () => {
    const off = new MeshDevicesUi({ inSet: () => false } as never);
    expect(await off.fetchProject('c')).toEqual({ ok: false, failure: { reason: 'off' } }); expect(await off.fetchProjectFacts('c')).toEqual({ ok: false, failure: { reason: 'off' } });
    const svc = { inSet: () => true, fetchProject: vi.fn(async () => ({ ok: true, job: 'j' })), cancelFetch: vi.fn(() => true) };
    const on = new MeshDevicesUi(svc as never);
    expect(await on.fetchProject('c')).toEqual({ ok: true, job: 'j' }); expect(await on.cancelFetchProject('j')).toEqual({ ok: true });
  });
});

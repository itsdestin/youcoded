// A failed save of the Remote access settings leaves the running process on the PREVIOUS values, and an
// unsaved password is not the running password.
import { describe, it, expect, vi } from 'vitest';
import { bindRemoteAdmin, remoteAdminChannels } from '../src/main/ipc/remote-admin';
import { IPC } from '../src/shared/backend-contract';

const channel = (name: string) => remoteAdminChannels.find((c) => c.name === name)!;
const ctx: any = { door: 'desktop', runtime: null, broadcast: () => {} };
function fakeConfig(saveFails: boolean) {
  return {
    enabled: false, keepAwakeHours: 0, port: 9900, passwordHash: 'old', weakPassword: false,
    save: vi.fn(() => { if (saveFails) throw new Error('EACCES: config file not writable'); }),
    setPassword: vi.fn(async () => {}),
    toSafeObject() { return { enabled: this.enabled, keepAwakeHours: this.keepAwakeHours, port: 9900, hasPassword: true }; },
  } as any;
}

describe('remote:set-config when the save throws', () => {
  it('puts enabled and keep-awake back (re-applying the old keep-awake) and rejects so the screen can say so', async () => {
    const cfg = fakeConfig(true); const applyKeepAwake = vi.fn();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    bindRemoteAdmin({ config: cfg, server: undefined, applyKeepAwake });
    await expect(channel(IPC.REMOTE_SET_CONFIG).handler({ enabled: true, keepAwakeHours: 4 }, ctx)).rejects.toThrow('EACCES');
    expect(cfg.enabled).toBe(false);
    expect(cfg.keepAwakeHours).toBe(0);
    expect(applyKeepAwake.mock.calls).toEqual([[4], [0]]);
  });
  it('keep-awake itself throwing restores the old values and rejects with THAT error', async () => {
    const cfg = fakeConfig(false); vi.spyOn(console, 'error').mockImplementation(() => {});
    const applyKeepAwake = vi.fn().mockImplementationOnce(() => { throw new Error('power service down'); });
    bindRemoteAdmin({ config: cfg, server: undefined, applyKeepAwake });
    await expect(channel(IPC.REMOTE_SET_CONFIG).handler({ enabled: true, keepAwakeHours: 4 }, ctx)).rejects.toThrow('power service down');
    expect(cfg.enabled).toBe(false);
    expect(cfg.keepAwakeHours).toBe(0);
    expect(cfg.save).not.toHaveBeenCalled();
  });
  it('a restore step that throws (keep-awake, or the log) does not replace the original error', async () => {
    const cfg = fakeConfig(true);
    vi.spyOn(console, 'error').mockImplementation(() => { throw new Error('log pipe closed'); });
    const applyKeepAwake = vi.fn().mockReturnValueOnce(undefined).mockImplementationOnce(() => { throw new Error('restore failed'); });
    bindRemoteAdmin({ config: cfg, server: undefined, applyKeepAwake });
    await expect(channel(IPC.REMOTE_SET_CONFIG).handler({ enabled: true, keepAwakeHours: 4 }, ctx)).rejects.toThrow('EACCES');
    expect(cfg.keepAwakeHours).toBe(0);
    expect(cfg.enabled).toBe(false);
  });
  it('a save that works keeps the new values and answers them', async () => {
    const cfg = fakeConfig(false); const applyKeepAwake = vi.fn();
    bindRemoteAdmin({ config: cfg, server: undefined, applyKeepAwake });
    const out: any = await channel(IPC.REMOTE_SET_CONFIG).handler({ keepAwakeHours: 4 }, ctx);
    expect(out.keepAwakeHours).toBe(4);
    expect(applyKeepAwake.mock.calls).toEqual([[4]]);
  });
});

describe('remote:set-config asking for "on" again', () => {
  // A server switched on before Tailscale was ready has never bound; asking again is what starts it.
  it('starts it', async () => {
    const cfg = fakeConfig(false); cfg.enabled = true;
    const server = { start: vi.fn(async () => {}), stop: vi.fn() };
    bindRemoteAdmin({ config: cfg, server: server as any, applyKeepAwake: vi.fn() });
    await channel(IPC.REMOTE_SET_CONFIG).handler({ enabled: true }, ctx);
    expect(server.start).toHaveBeenCalled();
  });
  it('leaves it switched on when that start fails', async () => {
    const cfg = fakeConfig(false); cfg.enabled = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const server = { start: vi.fn(async () => { throw new Error('address in use'); }), stop: vi.fn() };
    bindRemoteAdmin({ config: cfg, server: server as any, applyKeepAwake: vi.fn() });
    const out: any = await channel(IPC.REMOTE_SET_CONFIG).handler({ enabled: true }, ctx);
    expect(out.error).toContain('address in use');
    expect(cfg.enabled).toBe(true);
  });
});

describe('RemoteConfig.setPassword when the save throws', () => {
  it('restores the previous hash and weak flag, and never logs the password', async () => {
    vi.resetModules();
    vi.doMock('fs', async (orig) => ({ ...(await orig<typeof import('fs')>()), default: { ...(await orig<any>()).default, mkdirSync: () => { throw new Error('EROFS'); } }, mkdirSync: () => { throw new Error('EROFS'); } }));
    const { RemoteConfig } = await import('../src/main/remote-config');
    const logs: unknown[] = [];
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a) => { logs.push(a); });
    const cfg = new RemoteConfig();
    cfg.passwordHash = 'old-hash'; cfg.weakPassword = true;
    await expect(cfg.setPassword('correct horse battery')).rejects.toThrow('EROFS');
    expect(cfg.passwordHash).toBe('old-hash');
    expect(cfg.weakPassword).toBe(true);
    expect(JSON.stringify(logs)).not.toContain('correct horse battery');
    vi.doUnmock('fs');
  });
});

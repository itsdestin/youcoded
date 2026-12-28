// With the Mesh switch on (the file, as a shipped build reads it) and NO variables, the product defaults run: the chat store and replicator, the chat feed, project files and the
// set of one. Same-wifi direct, the keeper and the test-only tools stay off, and no connection is opened (there is no relay address yet).
import fs from 'fs';
import net from 'net';
import path from 'path';
import os from 'os';
import { MeshKeyStore, safeStorageSealer } from '../../src/main/mesh/keystore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMeshIfEnabled, stopMeshForQuit } from '../../src/main/mesh/boot-hook';
import { activeMeshUi, meshOffState, setMeshStartFailed, setSwitchBlocked } from '../../src/main/mesh/active';
import { setOldChatSyncOff } from '../../src/main/conversations/old-sync-flag';
import { setOldSyncPullOff } from '../../src/main/sync-spaces/service';
import { MeshService } from '../../src/main/mesh/service';
import { fakeSafeStorage, tmp } from './helpers';

const VARS = ['YOUCODED_MESH_KEEPER', 'YOUCODED_MESH_KEEPER_PATH', 'YOUCODED_SUPERHOST_SOCKET', 'YOUCODED_MESH', 'YOUCODED_MESH_TEST', 'YOUCODED_MESH_REPLICATOR', 'YOUCODED_MESH_CHAT_FEED', 'YOUCODED_MESH_FILES', 'YOUCODED_MESH_SET_OF_ONE', 'YOUCODED_MESH_DIRECT', 'YOUCODED_MESH_RELAY_URL'];
// WHY a home of its own for every test: the feed reads the chat folders under the home folder. These tests point it at an empty temp folder and check they did, so a test can never read a real person's chats.
const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let fakeHome = '';
beforeEach(() => { fakeHome = tmp('home-'); process.env.HOME = fakeHome; process.env.USERPROFILE = fakeHome; expect(os.homedir()).toBe(fakeHome); });
afterEach(async () => { delete process.env.YOUCODED_MESH_TEST_TOKEN; vi.restoreAllMocks(); for (const v of VARS) delete process.env[v]; setMeshStartFailed(false); setSwitchBlocked(null); setOldChatSyncOff(false); await setOldSyncPullOff(false); for (const [k, v] of Object.entries(savedHome)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
const seen: MeshService[] = [];
const watchStarts = (): void => { seen.length = 0; const orig = MeshService.prototype.start; vi.spyOn(MeshService.prototype, 'start').mockImplementation(function (this: MeshService) { seen.push(this); return orig.call(this); }); };
const switchOn = (d: string): void => { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'mesh-switch.json'), '{"enabled":true}'); };
const dirs = (d: string): string[] => fs.readdirSync(path.join(d, 'mesh'));

describe('one gate turns the product on', () => {
  it('a shipped build with the switch file and no variables starts the store, the chat feed, project files and the set of one, and opens no socket', async () => {
    watchStarts();
    const d = tmp('profile-'); switchOn(d);
    const listens = vi.spyOn(net.Server.prototype, 'listen'); const connects = vi.spyOn(net.Socket.prototype, 'connect');
    const h = await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true });
    try {
      expect(h).not.toBeNull();
      expect((await new MeshKeyStore(path.join(d, 'mesh'), safeStorageSealer(fakeSafeStorage('gnome_libsecret'))).load())?.setId).toBeTruthy(); // the set of one exists
      expect(dirs(d)).toEqual(expect.arrayContaining(['store', 'feed']));       // chat store and chat feed
      // project files: a folder can be shared (the service refuses with "not running" otherwise)
      expect(activeMeshUi()).not.toBeNull(); expect(seen).toHaveLength(2); // a trial start, then the real one (the switch-over)
      const folder = path.join(fakeHome, 'work'); fs.mkdirSync(folder);
      expect(await seen[seen.length - 1].shareFolder(folder)).toBeDefined();
      expect(listens).not.toHaveBeenCalled(); expect(connects).not.toHaveBeenCalled();   // no direct socket, no relay connection
      expect(dirs(d)).not.toContain('direct');
      expect(meshOffState()).toEqual({ on: false });
    } finally { await h?.stop(); }
  });
  it('the trial start of the switch-over is a dry start: no chat store, no chat feed, no folder watched or read, no project files, no connection (old sync is still running then)', async () => {
    const d = tmp('profile-'); switchOn(d);
    const readdirs = vi.spyOn(fs.promises, 'readdir'); const connects = vi.spyOn(net.Socket.prototype, 'connect'); const watches = vi.spyOn(fs, 'watch');
    const underHome = (): number => readdirs.mock.calls.filter(([p]) => String(p).startsWith(fakeHome)).length;
    const atTrialEnd: { dirs: string[]; reads: number; watched: number; connected: number; o: { replicator?: boolean; chatRoots?: unknown; files?: unknown; relayUrl?: string } }[] = [];
    const orig = MeshService.prototype.start; let n = 0;
    vi.spyOn(MeshService.prototype, 'start').mockImplementation(async function (this: MeshService) {
      const r = await orig.call(this);
      if (++n === 1) atTrialEnd.push({ dirs: dirs(d), reads: underHome(), watched: watches.mock.calls.length, connected: connects.mock.calls.length, o: (this as unknown as { o: (typeof atTrialEnd)[number]['o'] }).o });
      return r;
    });
    const h = await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true });
    try {
      const t = atTrialEnd[0];
      expect(t.dirs).not.toContain('store'); expect(t.dirs).not.toContain('feed');
      expect(t.o).toMatchObject({ replicator: false, relayUrl: undefined }); expect(t.o.chatRoots).toBeUndefined(); expect(t.o.files).toBeUndefined();
      expect(t.reads, 'no chat folder was read during the trial').toBe(0); expect(t.watched).toBe(0); expect(t.connected).toBe(0);
    } finally { await h?.stop(); }
  });
  it('a rig can switch one feature off with its variable set to 0, but only in test mode (a shipped build ignores it)', async () => {
    process.env.YOUCODED_MESH_REPLICATOR = '0'; process.env.YOUCODED_MESH_TEST = '1'; process.env.YOUCODED_MESH = '1';
    const d = tmp('profile-');
    const h = await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: false });
    expect(dirs(d)).not.toContain('store'); expect(dirs(d)).not.toContain('feed');
    await h!.stop();
    delete process.env.YOUCODED_MESH_TEST; delete process.env.YOUCODED_MESH;
    const d2 = tmp('profile-'); switchOn(d2);
    const h2 = await startMeshIfEnabled({ userData: d2, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true });
    expect(dirs(d2)).toContain('store');
    await h2!.stop();
  });
  it('the chat side failing to start on a later reopening takes the whole Mesh down, exactly as at app start', async () => {
    watchStarts();
    const d = tmp('profile-'); switchOn(d);
    const h = await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true });
    try {
      const svc = seen[seen.length - 1];
      const stop = vi.spyOn(svc, 'stop');
      vi.spyOn((svc as unknown as { chatOwner: { start(): Promise<void> } }).chatOwner, 'start').mockRejectedValue(new Error('the chat store cannot be opened'));
      await expect(svc.restartLive()).rejects.toThrow('cannot be opened');
      await vi.waitFor(() => expect(meshOffState()).toMatchObject({ on: true, startFailed: true }), { timeout: 10_000 });
      expect(activeMeshUi()).toBeNull(); expect(stop).toHaveBeenCalled();
    } finally { await h?.stop(); }
  });
  it('a reopening that fails while the app is still setting the Mesh up leaves it down too, with no screen layer', async () => {
    const d = tmp('profile-'); switchOn(d);
    const orig = MeshService.prototype.start; let n = 0;
    vi.spyOn(MeshService.prototype, 'start').mockImplementation(async function (this: MeshService) {
      const r = await orig.call(this);
      if (++n === 2) { // the real start, after the trial one
        vi.spyOn((this as unknown as { chatOwner: { start(): Promise<void> } }).chatOwner, 'start').mockRejectedValue(new Error('cannot be opened'));
        await this.restartLive().catch(() => undefined);
      }
      return r;
    });
    const h = await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true });
    try {
      await vi.waitFor(() => { expect(meshOffState()).toMatchObject({ on: true, startFailed: true }); expect(activeMeshUi()).toBeNull(); }, { timeout: 10_000 });
      await new Promise((r) => setTimeout(r, 500));
      expect(activeMeshUi()).toBeNull();
    } finally { await h?.stop(); }
  });
  it('an engine that cannot start answers mesh:state as on with startFailed, not as off', async () => {
    const d = tmp('profile-'); switchOn(d);
    const h = await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('basic_text'), packaged: true });
    expect(h).toBeNull();
    expect(meshOffState()).toEqual({ on: true, startFailed: true, startFailedReason: 'no-secret-store' });
  });
  it('a saved phase that cannot be read starts neither sync, says so by name and throws nothing', async () => {
    // a folder where the saved phase file belongs: reading it fails on every system (Windows answers "not there" for a path under a file)
    const d = tmp('profile-'); switchOn(d); fs.mkdirSync(path.join(d, 'mesh', 'switchover', 'state.json'), { recursive: true });
    expect(await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true })).toBeNull();
    expect(meshOffState()).toEqual({ on: true, switchBlocked: 'phase-unreadable' });
  });
  it('a shipped build with the keeper and control-socket variables in its environment is no keeper and opens no socket', async () => {
    watchStarts();
    process.env.YOUCODED_MESH_KEEPER = '1'; process.env.YOUCODED_MESH_KEEPER_PATH = '1'; process.env.YOUCODED_SUPERHOST_SOCKET = path.join(tmp('sock-'), 's.sock');
    const d = tmp('profile-'); switchOn(d);
    const listens = vi.spyOn(net.Server.prototype, 'listen');
    const h = await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true });
    try {
      expect(h).not.toBeNull(); expect(seen[seen.length - 1].status().keeper).toBe(false);
      expect(listens).not.toHaveBeenCalled(); expect(fs.existsSync(process.env.YOUCODED_SUPERHOST_SOCKET)).toBe(false);
    } finally { await h?.stop(); }
  });
  it('a start that throws late stops what had started: the service is stopped and no screen layer is left active', async () => {
    watchStarts();
    vi.spyOn(MeshService.prototype, 'stop');
    const devicesUi = await import('../../src/main/mesh/devices-ui');
    vi.spyOn(devicesUi, 'MeshDevicesUi').mockImplementation(() => { throw new Error('late failure'); });
    const d = tmp('profile-'); switchOn(d);
    expect(await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true })).toBeNull();
    // a dry trial start (stopped at once), then the real start, which fails at the screen layer and is stopped too
    expect(seen).toHaveLength(2); expect(MeshService.prototype.stop).toHaveBeenCalledTimes(2);
    expect(activeMeshUi()).toBeNull(); expect(meshOffState()).toMatchObject({ on: true, startFailed: true });
  });
  it('a control socket that throws on close does not keep the service from being stopped', async () => {
    watchStarts();
    let armed = false; // the trial start of the switch-over stops its own copy first; only the final stop must fail
    const sc = await import('../../src/main/headless/superhost-control');
    vi.spyOn(sc, 'startControlSocket').mockImplementation(async () => { return { close: async () => { if (armed) throw new Error('close failed'); } } as never; });
    const stop = vi.spyOn(MeshService.prototype, 'stop');
    process.env.YOUCODED_MESH = '1'; process.env.YOUCODED_MESH_TEST = '1'; process.env.YOUCODED_MESH_KEEPER = '1'; process.env.YOUCODED_SUPERHOST_SOCKET = path.join(tmp('sock-'), 's.sock');
    const d = tmp('profile-');
    const h = await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: false });
    expect(meshOffState()).toEqual({ on: false }); expect(h).not.toBeNull();
    armed = true; await expect(h!.stop()).rejects.toThrow('close failed');
    expect(stop).toHaveBeenCalled();
  });
  it('the quit sequence stops a running Mesh within its bound, and stopping again does nothing', async () => {
    watchStarts(); const stop = vi.spyOn(MeshService.prototype, 'stop');
    const d = tmp('profile-'); switchOn(d);
    expect(await startMeshIfEnabled({ userData: d, safeStorage: fakeSafeStorage('gnome_libsecret'), packaged: true })).not.toBeNull();
    const trial = stop.mock.calls.length;                                    // the switch-over's trial start stopped its own copy already
    await stopMeshForQuit(3000); expect(stop).toHaveBeenCalledTimes(trial + 1);
    await stopMeshForQuit(3000); expect(stop).toHaveBeenCalledTimes(trial + 1);
  });
});

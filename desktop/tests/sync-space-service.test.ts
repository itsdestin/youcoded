// The sync-spaces composition root (sync-spaces/service.ts): turning sync on and off, the SyncHub link between this
// account's devices, project create/rename/stop/remove, and finding projects made on another device. Every
// collaborator (engine, folders, registry, hub socket) is a fake, so this tests only how the service wires them.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// vi.mock factories are hoisted above imports, so shared fake state is created with vi.hoisted.
const h = vi.hoisted(() => {
  class FakeEngine {
    stopped = false; added: string[] = []; synced: string[] = []; removed: string[] = [];
    syncSpace = vi.fn(async (space: { id: string }): Promise<void> => { this.synced.push(space.id); });
    syncStaggered = vi.fn((spaces: { id: string }[]) => { for (const sp of spaces) void this.syncSpace(sp); });
    // A test releases this to let a blocked addSpace proceed — the real engine suspends on chokidar's ready.
    releaseAddSpace: (() => void) | null = null;
    constructor(_t?: unknown, opts?: { onEvent?: (e: unknown) => void }) { h.onEvent = opts?.onEvent ?? null; h.engines.push(this); }
    async addSpace(space: { id: string }): Promise<void> {
      if (h.autoAddSpace) { this.added.push(space.id); return; }
      await new Promise<void>((res) => { this.releaseAddSpace = res; });
      this.added.push(space.id);
    }
    liveSpaceIds(): string[] { return this.added.filter((id) => !this.removed.includes(id)); }
    async removeSpace(id: string): Promise<void> { this.removed.push(id); }
    anySyncing(): boolean { return false; }
    async stop(): Promise<void> { this.stopped = true; }
  }
  return {
    engines: [] as InstanceType<typeof FakeEngine>[], FakeEngine,
    projects: [] as string[], registry: [] as any[],
    ensureEntry: vi.fn(), setDisplay: vi.fn(), setStopped: vi.fn(),
    removedMarks: [] as string[], markFails: false,
    remotes: {} as Record<string, string>,
    readGate: null as null | (() => Promise<void>),
    ensureRemoteFails: false, saveFails: false, autoAddSpace: false, stopFails: false,
    // True: the fake SpaceManager is enabled at construction, so startSyncSpaces launches its UNCHAINED boot start.
    initialEnabled: false,
    onEvent: null as null | ((e: unknown) => void),
    hub: {
      opts: null as any,
      setDesired: vi.fn(), sendSignal: vi.fn(() => true), isConnected: vi.fn(() => false), destroy: vi.fn(),
      request: vi.fn(async (_op: string, sessionId: string, deviceId: string) => ({ ok: true, op: _op, sessionId, holder: { deviceId, device: 'd', expiresAt: 0 } })),
    },
  };
});

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../src/main/sync-spaces/engine', () => ({ SpaceSyncEngine: h.FakeEngine }));
// Stateful: project spaces derive from h.projects so a mid-test createProject is visible to a later spaces().
vi.mock('../src/main/sync-spaces/managed-roots', () => ({
  ManagedRoots: class {
    readonly personalRoot = '/fake/personal'; readonly projectsRoot = '/fake/projects'; readonly youcodedRoot = '/fake';
    ensure(): void {}
    listProjects() { return h.projects.map((n: string) => ({ name: n, path: `/fake/projects/${n}` })); }
    createProject(name: string): { ok: true; path: string } | { ok: false; error: string } {
      if (h.projects.includes(name)) return { ok: false, error: 'exists' };
      h.projects.push(name);
      return { ok: true, path: `/fake/projects/${name}` };
    }
    spaces() {
      return [
        { id: 'personal', kind: 'personal', root: '/fake/personal' },
        ...h.projects.map((n: string) => ({ id: `project:${n}`, kind: 'project', root: `/fake/projects/${n}` })),
      ];
    }
  },
}));
vi.mock('../src/main/sync-spaces/project-registry', () => ({
  PROJECT_REGISTRY_SCHEMA: 1,
  readProjectRegistry: async () => h.registry,
  ensureProjectEntry: (_root: string, input: any) => { h.ensureEntry(input); },
  setProjectDisplayName: async (_r: string, name: string, repo: string, dn: string) => { h.setDisplay({ name, repo, dn }); },
  setProjectStopped: async (_r: string, name: string, repo: string) => { if (h.stopFails) throw new Error('EIO'); h.setStopped({ name, repo }); },
  markProjectRemoved: async (_r: string, name: string) => { if (h.markFails) throw new Error('EIO'); h.removedMarks.push(name); },
  readRemovedProjects: async () => { const marks = new Set(h.removedMarks); await h.readGate?.(); return marks; },
}));
vi.mock('../src/main/sync-spaces/space-manager', () => ({
  SpaceManager: class {
    private enabled = h.initialEnabled;
    isEnabled(): boolean { return this.enabled; }
    setEnabled(v: boolean): void { this.enabled = v; }
    remoteFor(id: string): string | null { return h.remotes[id] ?? null; }
    private lastSync: Record<string, number> = {};
    lastSyncFor(id: string): number | null { return this.lastSync[id] ?? null; }
    recordSyncSuccess(id: string, at: number): void { this.lastSync[id] = at; }
    async flush(): Promise<void> { if (h.saveFails) throw new Error('EACCES: settings file not writable'); }
    async ensureRemote(): Promise<string> {
      if (h.ensureRemoteFails) throw new Error('gh not signed in');
      return 'https://github.com/x/y.git';
    }
  },
  // A stable id -> repo-name mapping is all the service needs, and it keeps the signal keys readable.
  repoNameForSpace: (s: { id: string }) => `repo-${s.id}`,
}));
vi.mock('../src/main/sync-spaces/git-transport', () => ({ GitTransport: class { async init(): Promise<void> {} async setRemote(): Promise<void> {} } }));
vi.mock('../src/main/sync-spaces/daily-backup', () => ({ DailyBackup: class { async runIfDue(): Promise<void> {} } }));
vi.mock('../src/main/sync-hub-socket', () => ({
  createSyncHubSocket: (opts: any) => {
    h.hub.opts = opts;
    return { setDesired: h.hub.setDesired, sendSignal: h.hub.sendSignal, isConnected: h.hub.isConnected, destroy: h.hub.destroy, request: h.hub.request };
  },
}));

async function freshService() {
  vi.resetModules();
  h.engines.length = 0;
  const svc = await import('../src/main/sync-spaces/service');
  await svc.startSyncSpaces(async () => [], () => {});
  return svc;
}
/** Wait until the Nth engine exists AND is suspended inside addSpace. */
async function waitForGate(index: number): Promise<void> {
  await vi.waitFor(() => { expect(h.engines.length).toBeGreaterThan(index); expect(h.engines[index].releaseAddSpace).toBeTruthy(); });
}
/** Sync switched on with two projects and no manual gating. */
async function enabledService(projects: string[] = ['alpha', 'beta']) {
  h.autoAddSpace = true; h.projects = projects;
  const svc = await freshService();
  await svc.syncSpacesEnable(true);
  return svc;
}
const entry = (name: string, extra: object = {}) => ({ schemaVersion: 1, name, repoName: `r-${name}`, displayName: name, state: 'active', updatedAt: 1, ...extra });
const hubEvent = (ev: object) => h.hub.opts.onEvent(ev);
// settle: only used before NEGATIVE assertions (something must not have happened yet)
const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  h.engines.length = 0; h.projects = []; h.registry = []; h.removedMarks = []; h.remotes = {};
  for (const f of [h.ensureEntry, h.setDisplay, h.setStopped, h.hub.setDesired, h.hub.sendSignal, h.hub.isConnected, h.hub.destroy, h.hub.request]) f.mockClear();
  h.ensureRemoteFails = false; h.saveFails = false; h.autoAddSpace = false; h.initialEnabled = false; h.markFails = false; h.readGate = null; h.onEvent = null; h.hub.opts = null;
});

describe('turning sync on and off', () => {
  it('a disable issued mid-start waits for the start, then stops that engine', async () => {
    const svc = await freshService();
    const p1 = svc.syncSpacesEnable(true);
    await waitForGate(0);
    const e1 = h.engines[0];
    const p2 = svc.syncSpacesEnable(false);
    // settle: the queued disable must not stop the engine while its start is still suspended
    await settle();
    expect(e1.stopped).toBe(false);
    e1.releaseAddSpace!();
    const [s1, s2] = await Promise.all([p1, p2]);
    expect(e1.added).toEqual(['personal']);
    expect(e1.stopped).toBe(true);
    expect(s1.enabled).toBe(false); expect(s2.enabled).toBe(false);
  });

  it('rapid enable, disable, enable leaves exactly one live engine', async () => {
    const svc = await freshService();
    const p1 = svc.syncSpacesEnable(true);
    await waitForGate(0);
    const p2 = svc.syncSpacesEnable(false); const p3 = svc.syncSpacesEnable(true);
    h.engines[0].releaseAddSpace!();
    await waitForGate(1);
    h.engines[1].releaseAddSpace!();
    await Promise.all([p1, p2, p3]);
    expect(h.engines[0].stopped).toBe(true);
    expect(h.engines[1].stopped).toBe(false);
    expect((await svc.syncSpacesStatus()).enabled).toBe(true);
  });

  it('a start that boot launched and a later disable/enable superseded must not touch the newer hub status', async () => {
    h.initialEnabled = true;
    vi.resetModules(); h.engines.length = 0;
    const svc = await import('../src/main/sync-spaces/service');
    const bootP = svc.startSyncSpaces(async () => [], () => {});     // suspended inside engines[0].addSpace
    await waitForGate(0);
    const pOff = svc.syncSpacesEnable(false); const pOn = svc.syncSpacesEnable(true);
    await waitForGate(1);
    h.engines[1].releaseAddSpace!();
    await Promise.all([pOff, pOn]);
    hubEvent({ type: 'connected' });
    h.engines[0].releaseAddSpace!();
    await bootP;
    expect((await svc.syncSpacesStatus()).syncHub).toBe('connected');
  });

  it('turning sync off tears the hub down, says so to listeners, and the hub reads off when never enabled', async () => {
    const svc = await enabledService();
    expect(h.hub.setDesired).toHaveBeenCalledWith(true);
    expect(h.hub.opts.deviceName).toBe(os.hostname());
    const received: any[] = [];
    const unsub = svc.onSyncSpacesEvent((e: any) => received.push(e));
    await svc.syncSpacesEnable(false);
    unsub();
    expect(h.hub.setDesired).toHaveBeenCalledWith(false);
    expect(h.hub.destroy).toHaveBeenCalled();
    expect(received.map((e) => e.type)).toContain('projects-changed');
    expect((await svc.syncSpacesStatus()).syncHub).toBe('off');
  });
});

describe('the sync on/off switch', () => {
  it('tells the caller when the on/off choice could not be saved, so the panel can show it instead of looking saved', async () => {
    h.autoAddSpace = true;
    const svc = await freshService();
    h.saveFails = true;
    await expect(svc.syncSpacesEnable(true)).rejects.toThrow();
    // The switch still took effect for this session; only the remembered choice failed.
    h.saveFails = false;
    expect((await svc.syncSpacesStatus()).enabled).toBe(true);
  });
});

describe('syncing now', () => {
  it('syncs only the named space, or every space with no name; an unknown name syncs nothing', async () => {
    const svc = await enabledService();
    const engine = h.engines[0];
    engine.syncSpace.mockClear();
    await svc.syncSpacesSyncNow('project:beta');
    expect(engine.syncSpace.mock.calls.map((c: any) => c[0].id)).toEqual(['project:beta']);
    engine.syncSpace.mockClear();
    await svc.syncSpacesSyncNow();
    expect(engine.syncSpace.mock.calls.length).toBeGreaterThan(1);
    engine.syncSpace.mockClear();
    await svc.syncSpacesSyncNowAwaited('project:nope', 50);
    expect(engine.syncSpace).not.toHaveBeenCalled();
  });

  it('resolves only after the syncs it started have finished; the awaited form gives up after its timeout', async () => {
    const svc = await enabledService();
    const engine = h.engines[0];
    const releases: Array<() => void> = [];
    engine.syncSpace = vi.fn((space: { id: string }) => space.id === 'project:beta' ? new Promise<void>((r) => { releases.push(r); }) : Promise.resolve()) as any;
    let all = false; let one = false;
    const p = svc.syncSpacesSyncNow().then(() => { all = true; });
    const q = svc.syncSpacesSyncNowAwaited('project:beta', 10_000).then(() => { one = true; });
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    await Promise.resolve();
    expect([all, one]).toEqual([false, false]);
    releases.forEach((r) => r()); await Promise.all([p, q]);
    expect([all, one]).toEqual([true, true]);
    // A sync that never settles must not hold a handoff forever.
    engine.syncSpace = vi.fn(() => new Promise<void>(() => {})) as any;
    await svc.syncSpacesSyncNowAwaited('project:beta', 50);
  });
});

describe('status and events', () => {
  it('events are stamped; offline cycles are shown but never move "last synced"; hub changes are logged', async () => {
    const svc = await enabledService();
    h.onEvent!({ type: 'synced', spaceId: 'project:beta', pushed: false, updated: false, contacted: false });
    const st = await svc.syncSpacesStatus();
    const e = st.recentEvents.find((x: any) => x.spaceId === 'project:beta') as any;
    expect(typeof e.at).toBe('number');
    expect(svc.getSelfLastSyncEpochMs()).toBeNull();
    h.onEvent!({ type: 'synced', spaceId: 'project:beta', pushed: false, updated: false, contacted: true });
    expect(svc.getSelfLastSyncEpochMs()).toEqual(expect.any(Number));
    hubEvent({ type: 'connected' }); hubEvent({ type: 'disconnected' });
    const hub = (await svc.syncSpacesStatus()).recentEvents.filter((x: any) => x.type === 'hub-status');
    expect(hub.map((x: any) => x.status)).toEqual(['connected', 'disconnected']);
  });

  it('over-limit files stay listed only while they are still over the limit', async () => {
    const svc = await enabledService();
    const sizes: Record<string, number> = {
      [path.join('/fake/personal', 'Conversations/a.jsonl')]: 60 * 1024 * 1024,
      [path.join('/fake/personal', 'Conversations/b.jsonl')]: 10,        // shrank since it was reported
    };
    const stat = vi.spyOn(fs.promises, 'stat').mockImplementation((async (p: string) => {
      if (!(p in sizes)) throw new Error('ENOENT');                      // deleted since
      return { size: sizes[p] };
    }) as any);
    try {
      h.onEvent!({ type: 'oversize', spaceId: 'personal', files: ['Conversations/a.jsonl', 'Conversations/b.jsonl', 'Conversations/gone.jsonl'] });
      const st = await svc.syncSpacesStatus();
      expect(st.oversize).toEqual([{ spaceId: 'personal', files: ['Conversations/a.jsonl'] }]);
      expect(st.oversizeLimitMb).toBe(50);
    } finally { stat.mockRestore(); }
  });

  it('listeners get stamped events until they unsubscribe, and a throwing listener strands neither the others, the hub signal nor the log', async () => {
    const svc = await enabledService();
    const got: any[] = [];
    const unsub = svc.onSyncSpacesEvent((e: any) => got.push(e));
    h.onEvent!({ type: 'synced', spaceId: 'project:beta', pushed: false, updated: true });
    expect(got).toHaveLength(1); expect(typeof got[0].at).toBe('number');
    unsub();
    h.onEvent!({ type: 'synced', spaceId: 'project:alpha', pushed: false, updated: true });
    expect(got).toHaveLength(1);
    svc.onSyncSpacesEvent(() => { throw new Error('bad listener'); });
    const good: any[] = []; svc.onSyncSpacesEvent((e: any) => good.push(e));
    h.hub.sendSignal.mockClear();
    h.onEvent!({ type: 'synced', spaceId: 'project:beta', pushed: true, updated: false });
    expect(good).toHaveLength(1);
    expect(h.hub.sendSignal).toHaveBeenCalledWith('space-updated', 'repo-project:beta');
    expect((await svc.syncSpacesStatus()).recentEvents.some((x: any) => x.spaceId === 'project:beta' && (x as any).pushed)).toBe(true);
  });

  it('project rows carry the synced display name and state', async () => {
    h.registry = [entry('app', { displayName: 'Cool App' })];
    const svc = await enabledService(['app']);
    const row = (await svc.syncSpacesStatus()).spaces.find((s: any) => s.id === 'project:app') as any;
    expect(row.displayName).toBe('Cool App');
    expect(row.state).toBe('active');
    // Projects already on this device are registered for peers when sync is switched on.
    expect(h.ensureEntry).toHaveBeenCalledWith(expect.objectContaining({ name: 'app' }));
  });
});

describe('the SyncHub link', () => {
  it('a push signals the room, a pull-only cycle does not, and a signal syncs exactly the matching space', async () => {
    await enabledService();
    h.hub.sendSignal.mockClear();
    h.onEvent!({ type: 'synced', spaceId: 'project:beta', pushed: true, updated: false });
    expect(h.hub.sendSignal).toHaveBeenCalledWith('space-updated', 'repo-project:beta');
    h.hub.sendSignal.mockClear();
    h.onEvent!({ type: 'synced', spaceId: 'project:beta', pushed: false, updated: true });
    expect(h.hub.sendSignal).not.toHaveBeenCalled();

    const engine = h.engines[0]; engine.syncSpace.mockClear();
    hubEvent({ type: 'signal', kind: 'space-updated', spaceKey: 'repo-project:beta' });
    expect(engine.syncSpace.mock.calls.map((c: any) => c[0].id)).toEqual(['project:beta']);
    engine.syncSpace.mockClear();
    hubEvent({ type: 'signal', kind: 'space-updated', spaceKey: 'repo-nope' });
    expect(engine.syncSpace).not.toHaveBeenCalled();
  });

  it('connecting reconciles every space and reports connected', async () => {
    const svc = await enabledService();
    const engine = h.engines[0]; engine.syncSpace.mockClear();
    hubEvent({ type: 'connected' });
    await vi.waitFor(() => expect(engine.syncSpace.mock.calls.map((c: any) => c[0].id).sort()).toEqual(['personal', 'project:alpha', 'project:beta']));
    expect((await svc.syncSpacesStatus()).syncHub).toBe('connected');
  });

  it('lease requests go through the hub socket (nonce intact) and read null with no socket; lease events reach only the lease listener', async () => {
    const off = await freshService();
    await expect(off.hubLeaseRequest('get', 's1', 'dev-a')).resolves.toBeNull();
    const svc = await enabledService();
    const res = await svc.hubLeaseRequest('acquire', 's2', 'dev-a');
    expect(res).toMatchObject({ ok: true, op: 'acquire', sessionId: 's2' });
    const nonce = '3db07e20-1244-4a1b-85bf-bde2db925e41';
    await svc.hubLeaseRequest('takeover', 's2', 'dev-a', nonce);
    expect(h.hub.request).toHaveBeenCalledWith('takeover', 's2', 'dev-a', nonce);
    const received: any[] = [];
    svc.setSyncSpacesLeaseEventListener((ev: any) => received.push(ev));
    const lease = { type: 'lease-event', kind: 'takeover-request', sessionId: 's3', from: { deviceId: 'dev-b', device: 'Laptop-B' } };
    hubEvent(lease); hubEvent({ type: 'connected' });
    expect(received).toEqual([lease]);
    svc.setSyncSpacesLeaseEventListener(null);
  });
});

describe('projects', () => {
  it('stopping a project refuses a name sync cannot use, and reports a record that cannot be written', async () => {
    h.autoAddSpace = true; h.projects = ['app'];
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    h.setStopped.mockClear();
    expect((await svc.syncSpacesStopProject('../escape')).ok).toBe(false);
    expect(h.setStopped).not.toHaveBeenCalled();
    h.stopFails = true;
    try {
      expect((await svc.syncSpacesStopProject('app')).ok).toBe(false);
      expect(h.engines[0].removed).toEqual([]); // nothing detached when nothing was recorded
    } finally { h.stopFails = false; }
  });

  it('turning sync on before it has started fails with a readable reason', async () => {
    vi.resetModules();
    const svc = await import('../src/main/sync-spaces/service');
    await expect(svc.syncSpacesEnable(true)).rejects.toThrow('still starting up');
  });

  it('a new project whose online copy cannot be set up is created, and the reason is logged', async () => {
    h.autoAddSpace = true;
    vi.resetModules();
    h.engines.length = 0;
    const svc = await import('../src/main/sync-spaces/service');
    const lines: string[] = [];
    await svc.startSyncSpaces(async () => [], (m) => lines.push(m));
    await svc.syncSpacesEnable(true);
    h.ensureRemoteFails = true;
    expect((await svc.syncSpacesCreateProject('fresh')).ok).toBe(true);
    expect(lines.join('\n')).toContain('gh not signed in');
  });

  it('creating a project registers it; names that would join another project\'s online copy are refused first', async () => {
    const svc = await enabledService([]);
    await svc.syncSpacesCreateProject('delta');
    expect(h.ensureEntry).toHaveBeenCalledWith(expect.objectContaining({ name: 'delta', repoName: 'repo-project:delta' }));
    expect(h.engines[0].added).toContain('project:delta');
    h.registry = [entry('Foo', { state: 'stopped' })];
    const stoppedRefusal = await svc.syncSpacesCreateProject('foo');
    expect(stoppedRefusal).toMatchObject({ ok: false });
    // WHY: a live case-twin is refused too, but for a different reason; the stopped one must get its own
    // explanation (its old files would return), so the two refusals may not be the same message.
    h.registry = [entry('Foo')];
    const twinRefusal = await svc.syncSpacesCreateProject('foo');
    expect(twinRefusal).toMatchObject({ ok: false });
    expect((stoppedRefusal as any).error).not.toBe((twinRefusal as any).error);
    expect(h.projects).not.toContain('foo');
    expect(h.engines[0].added).not.toContain('project:foo');
    await svc.syncSpacesCreateProject('Notes');
    expect(await svc.syncSpacesCreateProject('notes')).toMatchObject({ ok: false });
    expect(h.projects).toEqual(['delta', 'Notes']);
  });

  it('a project registered on another device is created here once; case-only twins and local ones are skipped; the stopped stay detached', async () => {
    await enabledService(['gamma', 'alpha']);
    h.registry = [entry('Gamma'), entry('alpha'), entry('delta')];
    h.engines[0].added.length = 0;
    hubEvent({ type: 'connected' });                                       // reconcile-on-connect runs discovery
    await vi.waitFor(() => expect(h.projects).toContain('delta'));
    expect(h.engines[0].added).toContain('project:delta');
    expect(h.projects.sort()).toEqual(['alpha', 'delta', 'gamma']);
    // A Personal pull that applied changes triggers discovery too.
    h.registry = [...h.registry, entry('epsilon')];
    h.onEvent!({ type: 'synced', spaceId: 'personal', pushed: false, updated: true });
    await vi.waitFor(() => expect(h.projects).toContain('epsilon'));
    // A project stopped on another device is not added at startup.
    h.projects = ['beta']; h.registry = [entry('beta', { state: 'stopped' })];
    await enabledService(['beta']);
    expect(h.engines[0].added).not.toContain('project:beta');
  });

  it('a project that cannot be fetched (no GitHub sign-in) reports an error and creates nothing', async () => {
    const svc = await enabledService([]);
    h.registry = [entry('gamma')]; h.ensureRemoteFails = true;
    hubEvent({ type: 'connected' });
    await vi.waitFor(async () => {
      const st = await svc.syncSpacesStatus();
      expect(st.recentEvents.some((e: any) => e.type === 'error' && String(e.spaceId).includes('gamma'))).toBe(true);
    });
    expect(h.engines[0].added).not.toContain('project:gamma');
    expect(h.projects).not.toContain('gamma');
  });

  it('rename writes the synced name and pushes Personal; stop writes the tombstone, pushes, and detaches but keeps the folder', async () => {
    const svc = await enabledService(['app']);
    const engine = h.engines[0];
    await svc.syncSpacesRenameProject('app', 'Cool App');
    expect(h.setDisplay).toHaveBeenCalledWith(expect.objectContaining({ name: 'app', dn: 'Cool App', repo: 'repo-project:app' }));
    expect(engine.synced).toContain('personal');
    engine.synced.length = 0;
    await svc.syncSpacesStopProject('app');
    expect(h.setStopped).toHaveBeenCalledWith(expect.objectContaining({ name: 'app' }));
    expect(engine.removed).toContain('project:app');
    expect(engine.synced).toContain('personal');
  });

  it('remove stops it everywhere, marks it removed here at once, and links to GitHub only where this device knows the backup', async () => {
    h.remotes = { 'project:app': 'https://github.com/me/yc-app.git' };
    const svc = await enabledService(['app', 'notes']);
    const engine = h.engines[0];
    engine.synced.length = 0;          // drop the startup syncs: only the remove may push Personal now
    expect(svc.isRemovedProject('app')).toBe(false);
    await svc.syncSpacesRemoveProject('app'); await svc.syncSpacesRemoveProject('notes');
    expect(h.setStopped).toHaveBeenCalledWith(expect.objectContaining({ name: 'app' }));
    expect(h.removedMarks).toEqual(['app', 'notes']);
    expect(svc.isRemovedProject('app')).toBe(true);
    expect(engine.removed).toContain('project:app');
    expect(engine.synced).toContain('personal');
    expect((await svc.syncSpacesStatus()).removed).toEqual([
      { name: 'app', displayName: 'app', githubUrl: 'https://github.com/me/yc-app' },
      { name: 'notes', displayName: 'notes', githubUrl: null },
    ]);
  });

  it('when the removed marker cannot be written the stop still goes out and the device detaches; removing again finishes it', async () => {
    const svc = await enabledService(['app']);
    h.markFails = true;
    h.engines[0].synced.length = 0;
    const res = await svc.syncSpacesRemoveProject('app');
    expect(res.ok).toBe(false);
    expect(h.engines[0].removed).toContain('project:app');
    expect(h.engines[0].synced).toContain('personal');
    expect(svc.isRemovedProject('app')).toBe(false);
    h.markFails = false;
    expect(await svc.syncSpacesRemoveProject('app')).toEqual({ ok: true });
    expect(svc.isRemovedProject('app')).toBe(true);
  });

  it('a name sync cannot use is refused before anything is written', async () => {
    const svc = await enabledService(['app']);
    expect((await svc.syncSpacesRemoveProject('../escape')).ok).toBe(false);
    expect(h.setStopped).not.toHaveBeenCalled();
    expect(h.engines[0].removed).toEqual([]);
  });

  it('a slow read of the removed markers that began before a remove cannot undo it; a remove made elsewhere is picked up at startup', async () => {
    let release!: () => void;
    h.readGate = () => new Promise<void>((r) => { release = r; });
    h.autoAddSpace = true; h.projects = ['app'];
    const svc = await freshService();                      // its startup read of the markers is held open
    h.readGate = null;
    await svc.syncSpacesEnable(true);
    await svc.syncSpacesRemoveProject('app');
    release();                                             // the old read (no 'app' in it) lands last
    await new Promise((r) => setImmediate(r));              // let the late read finish
    expect(svc.isRemovedProject('app')).toBe(true);

    h.removedMarks = ['other']; h.projects = ['other'];
    const fresh = await freshService();
    await vi.waitFor(() => expect(fresh.isRemovedProject('other')).toBe(true));
  });
});

describe('projects the Mesh keeps in step', () => {
  // The older sync and the project-files sharing both keep their history in <folder>/.youcoded/sync.git: one folder is never given to both.
  it('refuses to add a project (create or import) where the project-files sharing already syncs the folder, and says nothing untrue about why', async () => {
    h.autoAddSpace = true;
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    const { setMeshRoot } = await import('../src/main/mesh/files/mesh-roots');
    setMeshRoot('/fake/projects/zeta', true); setMeshRoot('/fake/elsewhere/src', true);
    try {
      expect(await svc.syncSpacesCreateProject('zeta')).toMatchObject({ ok: false });
      expect(h.projects).not.toContain('zeta'); expect(h.engines[0].added).not.toContain('project:zeta');
      expect(await svc.syncSpacesImportProject('/fake/elsewhere/src/inner', 'eta', [])).toMatchObject({ ok: false });   // inside a folder that is shared
      expect(await svc.syncSpacesImportProject('/fake/elsewhere', 'eta', [])).toMatchObject({ ok: false });             // above one
    } finally { setMeshRoot('/fake/projects/zeta', false); setMeshRoot('/fake/elsewhere/src', false); }
  });

  it('a project the Mesh keeps in step is listed beside the GitHub ones, so the screens can say Synced and stop it', async () => {
    const svc = await enabledService();
    const { setMeshRoot } = await import('../src/main/mesh/files/mesh-roots');
    await svc.syncSpacesCreateProject('held');
    const root = (await svc.syncSpacesStatus()).spaces!.find((x: any) => x.id === 'project:held')!.root;
    setMeshRoot(root, true);
    try {
      expect((await svc.syncSpacesStatus()).mesh).toMatchObject([{ id: 'project:held', root, state: 'active', mesh: true }]);
      // a folder outside YouCoded Projects: it says it is synced, under an id that routes Stop to device sync
      setMeshRoot('/fake/elsewhere/own', true);
      try { expect((await svc.syncSpacesStatus()).mesh.map((m) => m.id)).toEqual(['project:held', 'mesh:/fake/elsewhere/own']); }
      finally { setMeshRoot('/fake/elsewhere/own', false); }
    } finally { setMeshRoot(root, false); }
    expect((await svc.syncSpacesStatus()).mesh).toEqual([]);
  });

  it('Stop and Remove of a folder outside YouCoded Projects go to device sync; its own projects do not', async () => {
    const svc = await enabledService();
    await svc.syncSpacesCreateProject('held');
    const inside = (await svc.syncSpacesStatus()).spaces!.find((x: any) => x.id === 'project:held')!.root;
    const asked: Array<[string, boolean]> = []; let fail = false;
    svc.setDeviceSyncProjects({ turnOn: async () => {}, reconcile: async () => {}, stop: async (f, everywhere) => { if (fail) throw new Error('no'); asked.push([f, everywhere]); return true; } });
    try {
      expect(await svc.syncSpacesStopProject('mesh:/fake/elsewhere/own')).toEqual({ ok: true });
      await svc.syncSpacesFolderRemoved('/fake/elsewhere/own');
      await svc.syncSpacesFolderRemoved(inside);
      expect(asked).toEqual([['/fake/elsewhere/own', true], ['/fake/elsewhere/own', false]]);
      const { setMeshStopped } = await import('../src/main/mesh/files/mesh-roots');
      setMeshStopped('/fake/elsewhere/own', true);
      try { expect((await svc.syncSpacesStatus()).mesh).toMatchObject([{ id: 'mesh:/fake/elsewhere/own', state: 'stopped' }]); }
      finally { setMeshStopped('/fake/elsewhere/own', false); }
      fail = true;
      expect(await svc.syncSpacesStopProject('mesh:/fake/elsewhere/own')).toMatchObject({ ok: false });
      await expect(svc.syncSpacesFolderRemoved('/fake/elsewhere/own')).rejects.toThrow();   // so it stays on the list
    } finally { svc.setDeviceSyncProjects(null); }
  });

  it('a rename of a project on the list is passed to device sync', async () => {
    const svc = await enabledService();
    const asked: Array<[string, string]> = [];
    svc.setDeviceSyncProjects({ turnOn: async () => {}, reconcile: async () => {}, renamed: async (f, name) => { asked.push([f, name]); } });
    try {
      await svc.syncSpacesFolderRenamed('/fake/elsewhere/own', 'Taxes');
      expect(asked).toEqual([['/fake/elsewhere/own', 'Taxes']]);
    } finally { svc.setDeviceSyncProjects(null); }
  });
});

describe('after the switch to the Mesh', () => {
  it('a project turned on reaches the Mesh and gets no two-way history; a stop reaches it too', async () => {
    h.engines.length = 0; h.projects = []; h.registry = []; h.autoAddSpace = true; h.initialEnabled = false;
    const svc = await freshService();
    await svc.setOldSyncPullOff(true, true);
    const turnOn = vi.fn(async () => undefined); const reconcile = vi.fn(async () => undefined);
    svc.setDeviceSyncProjects({ turnOn, reconcile });
    const { GitTransport } = await import('../src/main/sync-spaces/git-transport');
    const remote = vi.spyOn(GitTransport.prototype, 'setRemote');
    expect((await svc.syncSpacesCreateProject('delta')).ok).toBe(true);
    expect(turnOn).toHaveBeenCalledWith('/fake/projects/delta');
    expect(remote).not.toHaveBeenCalled();
    reconcile.mockClear();
    await svc.syncSpacesStopProject('delta');
    expect(reconcile).toHaveBeenCalled();
  });
});

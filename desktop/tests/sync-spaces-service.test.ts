// enable/disable serialization in sync-spaces/service.ts: racing calls run sequentially and
// a superseded engine start stops its own instance. Collaborators are mocked.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// vi.mock factories are hoisted above imports, so shared fake state must be
// created via vi.hoisted for the factories to close over it.
const h = vi.hoisted(() => {
  class FakeEngine {
    stopped = false;
    added: string[] = [];
    synced: string[] = [];
    removed: string[] = [];
    // syncSpace is a spy so the per-space / sync-everything tests can assert
    // which spaces were reconciled; it also records the target id in `synced`
    // (survives mockClear) so the rename/stop tests can prove Personal was pushed.
    syncSpace = vi.fn(async (space: { id: string }): Promise<void> => { this.synced.push(space.id); });
    // Test releases this to let a blocked addSpace proceed — simulates the
    // real engine suspending on chokidar's ready await mid-startEngine.
    releaseAddSpace: (() => void) | null = null;
    // Capture the onEvent callback (service.broadcast) so a test can fire an
    // engine event the way the real engine would, and assert on the stamp.
    constructor(_transport?: unknown, opts?: { onEvent?: (e: unknown) => void }) {
      h.onEvent = opts?.onEvent ?? null;
      h.engines.push(this);
    }
    async addSpace(space: { id: string }): Promise<void> {
      // The timestamp/per-space tests want enable() to resolve without manual
      // gating; the serialization tests keep the blocking gate (autoAddSpace off).
      if (h.autoAddSpace) { this.added.push(space.id); return; }
      await new Promise<void>((res) => { this.releaseAddSpace = res; });
      this.added.push(space.id);
    }
    // liveSpaceIds/removeSpace mirror the real engine; `synced` and `removed` record targets.
    liveSpaceIds(): string[] { return this.added.filter((id) => !this.removed.includes(id)); }
    async removeSpace(id: string): Promise<void> { this.removed.push(id); }
    async stop(): Promise<void> { this.stopped = true; }
  }
  return {
    engines: [] as InstanceType<typeof FakeEngine>[],
    FakeEngine,
    // Default single space keeps the existing serialization tests unchanged;
    // the per-space tests widen this to two projects.
    spaces: [{ id: 'personal', kind: 'personal', root: '/fake/personal' }] as Array<{ id: string; kind: string; root: string }>,
    // Project spaces derive from h.projects; `registry` is what readProjectRegistry returns.
    projects: [] as string[],
    registry: [] as any[],
    ensureEntry: vi.fn(),
    setDisplay: vi.fn(),
    setStopped: vi.fn(),
    stopFails: false,
    removedMarks: [] as string[],
    markFails: false,
    remotes: {} as Record<string, string>,
    readGate: null as null | (() => Promise<void>),
    ensureRemoteFails: false,
    autoAddSpace: false,
    // When true, the fake SpaceManager reports enabled at construction time —
    // makes startSyncSpaces launch its UNCHAINED boot startEngine, the only
    // path where a run can be superseded mid-flight by a disable/enable pair.
    initialEnabled: false,
    onEvent: null as null | ((e: unknown) => void),
    // SyncHub fake (Task 5): captures the opts createSyncHubSocket was called
    // with (so a test can read deviceName + fire opts.onEvent the way the real
    // socket would) plus spies for the surface the service drives.
    hub: {
      opts: null as any,
      setDesired: vi.fn(),
      sendSignal: vi.fn(() => true),
      isConnected: vi.fn(() => false),
      destroy: vi.fn(),
      // Lease transport (Task 8): hubLeaseRequest routes through this when the
      // socket exists. Default resolves a fake LeaseResult so the passthrough
      // test can assert it reached the socket.
      request: vi.fn(async (_op: string, sessionId: string, deviceId: string) => ({ ok: true, op: _op, sessionId, holder: { deviceId, device: 'd', expiresAt: 0 } })),
    },
  };
});

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../src/main/sync-spaces/engine', () => ({ SpaceSyncEngine: h.FakeEngine }));
// spaces() derives from h.projects, so a mid-test createProject is visible; h.spaces is
// not read.
vi.mock('../src/main/sync-spaces/managed-roots', () => ({
  ManagedRoots: class {
    readonly personalRoot = '/fake/personal';
    readonly projectsRoot = '/fake/projects';
    readonly youcodedRoot = '/fake';
    ensure(): void {}
    listProjects(): Array<{ name: string; path: string }> {
      return h.projects.map((n: string) => ({ name: n, path: `/fake/projects/${n}` }));
    }
    createProject(name: string): { ok: true; path: string } | { ok: false; error: string } {
      if (h.projects.includes(name)) return { ok: false, error: 'A project with that name already exists' };
      h.projects.push(name);
      return { ok: true, path: `/fake/projects/${name}` };
    }
    spaces(): Array<{ id: string; kind: string; root: string }> {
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
    private enabled = h.initialEnabled; // read at construction — see h.initialEnabled comment
    isEnabled(): boolean { return this.enabled; }
    async flush(): Promise<void> {}
    setEnabled(v: boolean): void { this.enabled = v; }
    remoteFor(id: string): string | null { return h.remotes[id] ?? null; }
    // Per-space sync evidence, recorded on every 'synced' broadcast.
    private lastSync: Record<string, number> = {};
    lastSyncFor(id: string): number | null { return this.lastSync[id] ?? null; }
    recordSyncSuccess(id: string, at: number): void { this.lastSync[id] = at; }
    // ensureRemoteFails simulates a gh auth failure.
    async ensureRemote(): Promise<string> {
      if (h.ensureRemoteFails) throw new Error('gh not signed in');
      return 'https://github.com/x/y.git';
    }
  },
  // The real repoNameForSpace hashes the id; the service only needs a stable
  // space-id → repo-name mapping, so a deterministic stub keeps the signal
  // spaceKey assertions readable ('repo-project:beta' etc.).
  repoNameForSpace: (s: { id: string }) => `repo-${s.id}`,
}));
vi.mock('../src/main/sync-spaces/git-transport', () => ({
  GitTransport: class {
    async init(): Promise<void> {}
    async setRemote(): Promise<void> {}
  },
}));
vi.mock('../src/main/sync-spaces/daily-backup', () => ({
  DailyBackup: class { async runIfDue(): Promise<void> {} },
}));
vi.mock('../src/main/sync-hub-socket', () => ({
  // Return the shared spy surface; capture the opts so tests can drive the
  // socket's onEvent callback (connected / disconnected / signal).
  createSyncHubSocket: (opts: any) => {
    h.hub.opts = opts;
    return {
      setDesired: h.hub.setDesired,
      sendSignal: h.hub.sendSignal,
      isConnected: h.hub.isConnected,
      destroy: h.hub.destroy,
      request: h.hub.request,
    };
  },
}));

async function freshService() {
  vi.resetModules();
  h.engines.length = 0;
  const svc = await import('../src/main/sync-spaces/service');
  await svc.startSyncSpaces(async () => [], () => {});
  return svc;
}

/** Wait until the Nth engine exists AND is suspended inside addSpace. Polls
 *  the live array — the engine is constructed asynchronously (inside the
 *  chained transition), so it can't be captured before calling this. */
async function waitForGate(index: number): Promise<void> {
  await vi.waitFor(() => {
    expect(h.engines.length).toBeGreaterThan(index);
    expect(h.engines[index].releaseAddSpace).toBeTruthy();
  });
}

describe('sync-spaces service transition serialization', () => {
  beforeEach(() => {
    h.engines.length = 0;
    // Reset per-test knobs so the serialization tests keep the default single
    // space + blocking addSpace gate they were written against.
    h.spaces = [{ id: 'personal', kind: 'personal', root: '/fake/personal' }];
    h.projects = [];
    h.registry = [];
    h.ensureEntry.mockClear();
    h.setDisplay.mockClear();
    h.setStopped.mockClear();
    h.ensureRemoteFails = false;
    h.autoAddSpace = false;
    h.initialEnabled = false;
    h.onEvent = null;
    // Reset the SyncHub fake so setDesired/sendSignal/destroy call counts and
    // the captured opts don't bleed across tests.
    h.hub.opts = null;
    h.hub.setDesired.mockClear();
    h.hub.sendSignal.mockClear();
    h.hub.isConnected.mockClear();
    h.hub.destroy.mockClear();
    h.hub.request.mockClear();
  });

  it('disable issued mid-start waits for the start, then stops that engine (no interleave)', async () => {
    const svc = await freshService();
    const p1 = svc.syncSpacesEnable(true);
    await waitForGate(0);
    const e1 = h.engines[0];
    // Disable while the start is suspended inside addSpace. Serialization
    // means this must NOT stop the engine yet.
    const p2 = svc.syncSpacesEnable(false);
    // settle (negative assertion): the queued disable must not stop the engine yet.
    await new Promise((r) => setTimeout(r, 10));
    expect(e1.stopped).toBe(false);
    // Release the start; it completes, THEN the queued disable stops it.
    e1.releaseAddSpace!();
    const [s1, s2] = await Promise.all([p1, p2]);
    expect(e1.added).toEqual(['personal']); // start finished cleanly, not abandoned mid-loop
    expect(e1.stopped).toBe(true);          // queued disable then stopped it
    expect(s1.enabled).toBe(false);         // status reads run after BOTH queued transitions
    expect(s2.enabled).toBe(false);
    expect((await svc.syncSpacesStatus()).enabled).toBe(false);
  });

  it('rapid enable→disable→enable leaves exactly one live engine, all others stopped', async () => {
    const svc = await freshService();
    const p1 = svc.syncSpacesEnable(true);
    await waitForGate(0);
    const p2 = svc.syncSpacesEnable(false);
    const p3 = svc.syncSpacesEnable(true);
    h.engines[0].releaseAddSpace!();
    // Second start blocks on its own addSpace gate once the disable ran.
    await waitForGate(1);
    h.engines[1].releaseAddSpace!();
    await Promise.all([p1, p2, p3]);
    expect(h.engines[0].stopped).toBe(true);
    expect(h.engines[1].stopped).toBe(false);
    expect(h.engines[1].added).toEqual(['personal']);
    expect((await svc.syncSpacesStatus()).enabled).toBe(true);
  });

  // ---- Per-space sync-now + event timestamps (Project View UX, Task 2) ----

  // These use autoAddSpace so enable() resolves without manual gating, and a
  // two-project space set so "sync one" vs "sync everything" are distinguishable.
  async function enabledMultiSpaceService() {
    h.autoAddSpace = true;
    // Spaces now derive from h.projects (stateful ManagedRoots mock) — personal
    // is always present.
    h.projects = ['alpha', 'beta'];
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    return svc;
  }

  it('syncSpacesSyncNow(spaceId) syncs ONLY the matching space', async () => {
    const svc = await enabledMultiSpaceService();
    const engine = h.engines[0];
    engine.syncSpace.mockClear(); // drop the initial-reconcile calls from enable
    await svc.syncSpacesSyncNow('project:beta');
    expect(engine.syncSpace).toHaveBeenCalledTimes(1);
    expect(engine.syncSpace.mock.calls[0][0].id).toBe('project:beta');
  });

  it('syncSpacesSyncNow() with no arg still syncs every space', async () => {
    const svc = await enabledMultiSpaceService();
    const engine = h.engines[0];
    engine.syncSpace.mockClear();
    await svc.syncSpacesSyncNow();
    expect(engine.syncSpace.mock.calls.length).toBeGreaterThan(1);
  });

  // The panel shows "Syncing…" exactly as long as this promise.
  it('syncSpacesSyncNow resolves only after the syncs it started have finished', async () => {
    const svc = await enabledMultiSpaceService();
    const engine = h.engines[0];
    let releaseSync!: () => void;
    engine.syncSpace = vi.fn((space: { id: string }) =>
      space.id === 'project:beta'
        ? new Promise<void>((r) => { releaseSync = r; })
        : Promise.resolve()) as any;
    let resolved = false;
    const p = svc.syncSpacesSyncNow().then(() => { resolved = true; });
    await vi.waitFor(() => expect(releaseSync).toBeTypeOf('function'));
    await Promise.resolve();
    expect(resolved).toBe(false);
    releaseSync();
    await p;
    expect(resolved).toBe(true);
  });

  // Over-limit files must be listed in status.
  it('status lists reported over-limit files while they are still over the limit', async () => {
    const svc = await enabledMultiSpaceService();
    const sizes: Record<string, number> = {
      [path.join('/fake/personal', 'Conversations/a.jsonl')]: 60 * 1024 * 1024,
      [path.join('/fake/personal', 'Conversations/b.jsonl')]: 10, // shrank since it was reported
    };
    // promises.stat: the status poll stats off the main thread.
    const stat = vi.spyOn(fs.promises, 'stat').mockImplementation((async (p: string) => {
      if (!(p in sizes)) throw new Error('ENOENT'); // deleted since it was reported
      return { size: sizes[p] };
    }) as any);
    try {
      h.onEvent!({ type: 'oversize', spaceId: 'personal', files: ['Conversations/a.jsonl', 'Conversations/b.jsonl', 'Conversations/gone.jsonl'] });
      const st = await svc.syncSpacesStatus();
      expect(st.oversize).toEqual([{ spaceId: 'personal', files: ['Conversations/a.jsonl'] }]);
      expect(st.oversizeLimitMb).toBe(50);
    } finally {
      stat.mockRestore();
    }
  });

  // ---- Awaitable sync (takeover handoff barrier) ----
  // Must not resolve until the targeted space's push settles.

  it('syncSpacesSyncNowAwaited does NOT resolve until the targeted space sync settles', async () => {
    const svc = await enabledMultiSpaceService();
    const engine = h.engines[0];
    // Gate the matching space's sync so we control when it "lands".
    let releaseSync!: () => void;
    engine.syncSpace = vi.fn((space: { id: string }) =>
      space.id === 'project:beta'
        ? new Promise<void>((r) => { releaseSync = r; })
        : Promise.resolve()) as any;

    let resolved = false;
    const p = svc.syncSpacesSyncNowAwaited('project:beta', 10_000).then(() => { resolved = true; });
    await vi.waitFor(() => expect(engine.syncSpace).toHaveBeenCalled());
    expect(resolved).toBe(false); // parked awaiting the push — must not have resolved

    releaseSync();
    await p;
    expect(resolved).toBe(true);
  });

  it('syncSpacesSyncNowAwaited resolves after the timeout even if the sync never settles', async () => {
    const svc = await enabledMultiSpaceService();
    const engine = h.engines[0];
    engine.syncSpace = vi.fn(() => new Promise<void>(() => { /* never settles */ })) as any;
    const start = Date.now();
    // 50ms timeout: the handoff must never hard-block on a stuck push.
    await svc.syncSpacesSyncNowAwaited('project:beta', 50);
    expect(Date.now() - start).toBeLessThan(5_000); // resolved via the timeout, not the sync
  });

  it('syncSpacesSyncNowAwaited targets ONLY the matching space', async () => {
    const svc = await enabledMultiSpaceService();
    const engine = h.engines[0];
    engine.syncSpace.mockClear();
    await svc.syncSpacesSyncNowAwaited('project:alpha', 10_000);
    expect(engine.syncSpace).toHaveBeenCalledTimes(1);
    expect(engine.syncSpace.mock.calls[0][0].id).toBe('project:alpha');
  });

  it("an offline 'synced' (contacted:false) is broadcast but does NOT move last-synced", async () => {
    const svc = await enabledMultiSpaceService();
    h.onEvent!({ type: 'synced', spaceId: 'project:beta', pushed: false, updated: false, contacted: false });
    let st = await svc.syncSpacesStatus();
    // The event still reaches the panel (the cycle did end)...
    expect(st.recentEvents.some((x: any) => x.spaceId === 'project:beta' && x.type === 'synced')).toBe(true);
    // ...but "Last synced" evidence stays where it was: nothing was reached.
    expect(svc.getSelfLastSyncEpochMs()).toBeNull();
    h.onEvent!({ type: 'synced', spaceId: 'project:beta', pushed: false, updated: false, contacted: true });
    st = await svc.syncSpacesStatus();
    expect(svc.getSelfLastSyncEpochMs()).toEqual(expect.any(Number));
  });

  it('broadcast stamps events with an `at` timestamp', async () => {
    const svc = await enabledMultiSpaceService();
    // Fire the engine's onEvent hook (= service.broadcast) the way the real
    // engine would when a space finishes syncing.
    h.onEvent!({ type: 'synced', spaceId: 'project:beta', pushed: true, updated: false });
    const st = await svc.syncSpacesStatus();
    const e = st.recentEvents.find((x: any) => x.spaceId === 'project:beta');
    expect(typeof (e as any).at).toBe('number');
  });

  // ---- SyncHub wiring (Task 5): signals in/out, reconcile, status ----

  it('enabling sync creates the hub socket (deviceName=hostname, setDesired true); disabling tears it down', async () => {
    const svc = await enabledMultiSpaceService();
    expect(h.hub.opts).toBeTruthy();
    expect(h.hub.opts.deviceName).toBe(os.hostname());
    expect(h.hub.setDesired).toHaveBeenCalledWith(true);
    await svc.syncSpacesEnable(false);
    expect(h.hub.setDesired).toHaveBeenCalledWith(false);
    expect(h.hub.destroy).toHaveBeenCalled();
  });

  it('a hub signal for a known repo name syncs exactly that space; unknown is a no-op', async () => {
    const svc = await enabledMultiSpaceService();
    const engine = h.engines[0];
    engine.syncSpace.mockClear(); // drop the initial-reconcile calls from enable
    h.hub.opts.onEvent({ type: 'signal', kind: 'space-updated', spaceKey: 'repo-project:beta' });
    expect(engine.syncSpace).toHaveBeenCalledTimes(1);
    expect(engine.syncSpace.mock.calls[0][0].id).toBe('project:beta');
    engine.syncSpace.mockClear();
    h.hub.opts.onEvent({ type: 'signal', kind: 'space-updated', spaceKey: 'repo-nope' });
    expect(engine.syncSpace).not.toHaveBeenCalled();
    // Keep the service in a clean state for teardown; unrelated to the assertion.
    void svc;
  });

  it('hub connected reconciles every space and flips syncHub to connected', async () => {
    const svc = await enabledMultiSpaceService();
    const engine = h.engines[0];
    engine.syncSpace.mockClear();
    h.hub.opts.onEvent({ type: 'connected' });
    await vi.waitFor(() => expect(engine.syncSpace).toHaveBeenCalled()); // registry read is async now
    const ids = engine.syncSpace.mock.calls.map((c: any) => c[0].id).sort();
    expect(ids).toEqual(['personal', 'project:alpha', 'project:beta']);
    expect((await svc.syncSpacesStatus()).syncHub).toBe('connected');
  });

  it('a push (synced, pushed:true) signals the room; pushed:false sends nothing', async () => {
    const svc = await enabledMultiSpaceService();
    h.hub.sendSignal.mockClear();
    h.onEvent!({ type: 'synced', spaceId: 'project:beta', pushed: true, updated: false });
    expect(h.hub.sendSignal).toHaveBeenCalledWith('space-updated', 'repo-project:beta');
    h.hub.sendSignal.mockClear();
    h.onEvent!({ type: 'synced', spaceId: 'project:beta', pushed: false, updated: true });
    expect(h.hub.sendSignal).not.toHaveBeenCalled();
    void svc;
  });

  it('syncHub is "off" when sync is disabled', async () => {
    h.autoAddSpace = true;
    h.spaces = [{ id: 'personal', kind: 'personal', root: '/fake/personal' }];
    const svc = await freshService();
    expect((await svc.syncSpacesStatus()).syncHub).toBe('off');
  });

  it('hub connect/disconnect emit stamped hub-status events into recentEvents', async () => {
    const svc = await enabledMultiSpaceService();
    h.hub.opts.onEvent({ type: 'connected' });
    h.hub.opts.onEvent({ type: 'disconnected' });
    const evs = (await svc.syncSpacesStatus()).recentEvents.filter((e: any) => e.type === 'hub-status');
    expect(evs.map((e: any) => e.status)).toEqual(['connected', 'disconnected']);
    expect(typeof (evs[0] as any).at).toBe('number');
  });

  it('a superseded boot start must not clobber hubStatus set by the newer live socket', async () => {
    // Booting enabled launches an UNCHAINED startEngine, which can resume after a newer engine
    // is installed; it must bail without touching hubStatus or creating a socket.
    h.initialEnabled = true;
    vi.resetModules();
    h.engines.length = 0;
    const svc = await import('../src/main/sync-spaces/service');
    // Don't await — the boot start is suspended inside engines[0].addSpace.
    const bootP = svc.startSyncSpaces(async () => [], () => {});
    await waitForGate(0);
    // Rapid disable → enable while the boot start is still suspended. These are
    // chained, so the enable's start (engines[1]) runs after the disable.
    const pOff = svc.syncSpacesEnable(false);
    const pOn = svc.syncSpacesEnable(true);
    await waitForGate(1);
    h.engines[1].releaseAddSpace!();
    await Promise.all([pOff, pOn]);
    // The newer run's socket connects.
    h.hub.opts.onEvent({ type: 'connected' });
    expect((await svc.syncSpacesStatus()).syncHub).toBe('connected');
    // Now the superseded boot run resumes and bails — status must be untouched.
    h.engines[0].releaseAddSpace!();
    await bootP;
    expect((await svc.syncSpacesStatus()).syncHub).toBe('connected');
  });

  // ---- onSyncSpacesEvent ----
  // Events reach subscribers stamped with `at`; a throwing listener breaks no other fan-out.

  // Turning sync off must emit an event, or the Settings gear keeps a red dot.
  it('turning sync off emits an event so status-driven UI refreshes', async () => {
    const svc = await enabledMultiSpaceService();
    const received: any[] = [];
    const unsub = svc.onSyncSpacesEvent((e: any) => received.push(e));
    await svc.syncSpacesEnable(false);
    unsub();
    expect(received.map((e) => e.type)).toContain('projects-changed');
  });

  it('onSyncSpacesEvent delivers stamped events; unsubscribe stops delivery', async () => {
    const svc = await enabledMultiSpaceService();
    const received: any[] = [];
    const unsub = svc.onSyncSpacesEvent((e: any) => received.push(e));
    // Fire an engine event (= service.broadcast) the way the real engine would.
    h.onEvent!({ type: 'synced', spaceId: 'project:beta', pushed: false, updated: true });
    expect(received.length).toBe(1);
    expect(received[0].spaceId).toBe('project:beta');
    expect(typeof received[0].at).toBe('number'); // stamped by broadcast()
    unsub();
    h.onEvent!({ type: 'synced', spaceId: 'project:alpha', pushed: false, updated: true });
    expect(received.length).toBe(1); // no delivery after unsubscribe
  });

  it('a throwing listener does not strand other listeners, the hub send, or recentEvents', async () => {
    const svc = await enabledMultiSpaceService();
    h.hub.sendSignal.mockClear();
    const good: any[] = [];
    // First listener throws; second must still fire (per-listener isolation).
    svc.onSyncSpacesEvent(() => { throw new Error('bad listener'); });
    svc.onSyncSpacesEvent((e: any) => good.push(e));
    // pushed:true so the hub send (which runs AFTER the local fan-out) also fires.
    h.onEvent!({ type: 'synced', spaceId: 'project:beta', pushed: true, updated: false });
    expect(good.length).toBe(1); // second listener still delivered
    // Hub send comes after the local listeners — a throwing listener must not
    // strand it.
    expect(h.hub.sendSignal).toHaveBeenCalledWith('space-updated', 'repo-project:beta');
    // And the event still landed in recentEvents.
    const st = await svc.syncSpacesStatus();
    expect(st.recentEvents.some((x: any) => x.spaceId === 'project:beta')).toBe(true);
  });

  // ---- Cross-device project discovery / register ----

  it('creating a project registers it (name + deterministic repoName)', async () => {
    h.autoAddSpace = true;
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    await svc.syncSpacesCreateProject('delta');
    // repoNameForSpace is stubbed to `repo-${id}` in this harness, so the
    // deterministic repo name derived from the project id is 'repo-project:delta'.
    expect(h.ensureEntry).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'delta', repoName: 'repo-project:delta' }),
    );
  });

  // The older sync and the project-files sharing both keep their history in <folder>/.youcoded/sync.git: one folder is never given to both.
  it('refuses to add a project (create or import) where the project-files sharing already syncs the folder, and says nothing untrue about why', async () => {
    h.autoAddSpace = true;
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    const { setMeshRoot } = await import('../src/main/mesh/files/mesh-roots');
    setMeshRoot('/fake/projects/zeta', true); setMeshRoot('/fake/elsewhere/src', true);
    try {
      expect(await svc.syncSpacesCreateProject('zeta')).toEqual({ ok: false, error: 'Unable to add this project.' });
      expect(h.projects).not.toContain('zeta'); expect(h.engines[0].added).not.toContain('project:zeta');
      expect(await svc.syncSpacesImportProject('/fake/elsewhere/src/inner', 'eta', [])).toEqual({ ok: false, error: 'Unable to add this project.' });   // inside a folder that is shared
      expect(await svc.syncSpacesImportProject('/fake/elsewhere', 'eta', [])).toEqual({ ok: false, error: 'Unable to add this project.' });             // above one
    } finally { setMeshRoot('/fake/projects/zeta', false); setMeshRoot('/fake/elsewhere/src', false); }
  });

  // A project's name is its sync identity (lowercased). A name that would join
  // another project's online copy is refused BEFORE anything is created.
  it('refuses a name the user stopped syncing (its old files would return)', async () => {
    h.autoAddSpace = true;
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    h.registry = [{ schemaVersion: 1, name: 'Foo', repoName: 'r', displayName: 'Foo', state: 'stopped', updatedAt: 1 }];
    const r = await svc.syncSpacesCreateProject('foo');
    expect(r).toEqual({ ok: false, error: 'A project named "Foo" was stopped from syncing earlier. Choose a different name.' });
    expect(h.projects).not.toContain('foo');
    expect(h.engines[0].added).not.toContain('project:foo');
  });

  it('refuses a name that differs from an existing project only by capital letters', async () => {
    h.autoAddSpace = true;
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    await svc.syncSpacesCreateProject('Notes');
    const r = await svc.syncSpacesCreateProject('notes');
    expect(r).toEqual({ ok: false, error: 'A project named "Notes" already exists. Names can\'t differ only by capital letters.' });
    expect(h.projects).toEqual(['Notes']);
  });

  // ---- Discovery / materialize / stop gate / triggers ----

  async function enabledSvc() {
    h.autoAddSpace = true;
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    return svc;
  }

  it('a project the Mesh keeps in step is listed beside the GitHub ones, so the screens can say Synced and stop it', async () => {
    const svc = await enabledSvc();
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
    const svc = await enabledSvc();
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
    const svc = await enabledSvc();
    const asked: Array<[string, string]> = [];
    svc.setDeviceSyncProjects({ turnOn: async () => {}, reconcile: async () => {}, renamed: async (f, name) => { asked.push([f, name]); } });
    try {
      await svc.syncSpacesFolderRenamed('/fake/elsewhere/own', 'Taxes');
      expect(asked).toEqual([['/fake/elsewhere/own', 'Taxes']]);
    } finally { svc.setDeviceSyncProjects(null); }
  });

  it('discovery materializes a registered active project missing locally', async () => {
    const svc = await enabledSvc();
    h.registry = [{ schemaVersion: 1, name: 'gamma', repoName: 'r-gamma', displayName: 'gamma', state: 'active', updatedAt: 1 }];
    const engine = h.engines[0];
    engine.added.length = 0;
    h.hub.opts.onEvent({ type: 'connected' }); // reconcile-on-connect → runDiscovery
    await vi.waitFor(() => expect(h.projects).toContain('gamma'));
    expect(engine.added).toContain('project:gamma');
    void svc;
  });

  it("discovery never adds a second folder for a name that differs only by capital letters", async () => {
    const svc = await enabledSvc();
    await svc.syncSpacesCreateProject('gamma');
    h.registry = [
      { schemaVersion: 1, name: 'Gamma', repoName: 'r-G', displayName: 'Gamma', state: 'active', updatedAt: 1 },
      { schemaVersion: 1, name: 'delta', repoName: 'r-d', displayName: 'delta', state: 'active', updatedAt: 1 },
    ];
    h.hub.opts.onEvent({ type: 'connected' });
    await vi.waitFor(() => expect(h.projects).toContain('delta')); // discovery ran
    expect(h.projects).not.toContain('Gamma');
  });

  it('discovery skips an already-local project', async () => {
    h.autoAddSpace = true;
    h.projects = ['alpha'];
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    h.registry = [{ schemaVersion: 1, name: 'alpha', repoName: 'r-alpha', displayName: 'alpha', state: 'active', updatedAt: 1 }];
    const before = [...h.projects];
    h.hub.opts.onEvent({ type: 'connected' });
    // settle (negative assertion): reconnecting must not create a project.
    await new Promise((r) => setTimeout(r, 20));
    expect(h.projects).toEqual(before); // no new create
    void svc;
  });

  it('a materialize failure (ensureRemote rejects) emits an error and creates no space', async () => {
    const svc = await enabledSvc();
    h.registry = [{ schemaVersion: 1, name: 'gamma', repoName: 'r-gamma', displayName: 'gamma', state: 'active', updatedAt: 1 }];
    h.ensureRemoteFails = true;
    const engine = h.engines[0];
    engine.added.length = 0;
    h.hub.opts.onEvent({ type: 'connected' });
    await vi.waitFor(async () => {
      const st = await svc.syncSpacesStatus();
      expect(st.recentEvents.some((e: any) => e.type === 'error' && String(e.spaceId).includes('gamma'))).toBe(true);
    });
    expect(engine.added).not.toContain('project:gamma');
    expect(h.projects).not.toContain('gamma');
    void svc;
  });

  it('a Personal synced+updated event triggers discovery', async () => {
    const svc = await enabledSvc();
    h.registry = [{ schemaVersion: 1, name: 'gamma', repoName: 'r-gamma', displayName: 'gamma', state: 'active', updatedAt: 1 }];
    // Simulate the engine emitting a Personal-space applied-changes event.
    h.onEvent!({ type: 'synced', spaceId: 'personal', pushed: false, updated: true });
    await vi.waitFor(() => expect(h.projects).toContain('gamma'));
    void svc;
  });

  it('the active-space gate keeps a stopped project out at engine start', async () => {
    h.autoAddSpace = true;
    h.projects = ['beta'];
    h.registry = [{ schemaVersion: 1, name: 'beta', repoName: 'r-beta', displayName: 'beta', state: 'stopped', updatedAt: 1 }];
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    const engine = h.engines[0];
    expect(engine.added).not.toContain('project:beta'); // gated out
    void svc;
  });

  // ---- Rename + stop + payload overlay ----

  it('syncSpacesRenameProject writes displayName + pushes Personal', async () => {
    h.autoAddSpace = true; h.projects = ['app'];
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    await svc.syncSpacesRenameProject('app', 'Cool App');
    expect(h.setDisplay).toHaveBeenCalledWith(expect.objectContaining({ name: 'app', dn: 'Cool App' }));
    // Personal was synced to push the rename (engine.syncSpace called for personal).
    expect(h.engines[0].synced).toContain('personal');
  });

  it('syncSpacesStopProject tombstones, pushes Personal, and removes the live space', async () => {
    h.autoAddSpace = true; h.projects = ['app'];
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    const engine = h.engines[0];
    await svc.syncSpacesStopProject('app');
    expect(h.setStopped).toHaveBeenCalledWith(expect.objectContaining({ name: 'app' }));
    expect(engine.removed).toContain('project:app'); // detached, folder kept
    expect(h.engines[0].synced).toContain('personal'); // pushed
  });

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

  it('syncSpacesRemoveProject stops it everywhere, marks it removed, and keeps the folder', async () => {
    h.autoAddSpace = true; h.projects = ['app']; h.removedMarks = [];
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    const engine = h.engines[0];
    expect(svc.isRemovedProject('app')).toBe(false);
    await svc.syncSpacesRemoveProject('app');
    expect(h.setStopped).toHaveBeenCalledWith(expect.objectContaining({ name: 'app' })); // stop on every device
    expect(h.removedMarks).toEqual(['app']);                    // off every device's lists
    expect(svc.isRemovedProject('app')).toBe(true);             // this device's lists, at once
    expect(engine.removed).toContain('project:app');            // detached here, folder kept
    expect(engine.synced).toContain('personal');                // pushed to the other devices
    const st = await svc.syncSpacesStatus();
    expect(st.removed.map((r: any) => r.name)).toEqual(['app']);
  });

  // A marker that cannot be written must not leave the stop half-done.
  it('when the removed marker cannot be written, the stop is still pushed and this device detached, and it says so', async () => {
    h.autoAddSpace = true; h.projects = ['app']; h.removedMarks = []; h.markFails = true;
    try {
      const svc = await freshService();
      await svc.syncSpacesEnable(true);
      const engine = h.engines[0];
      const res = await svc.syncSpacesRemoveProject('app');
      expect(res).toEqual({ ok: false, error: "Syncing stopped on all your devices, but the project couldn't be taken off your lists. Try again." });
      expect(engine.removed).toContain('project:app');   // not left attached here
      expect(engine.synced).toContain('personal');       // the stop reaches the other devices
      expect(svc.isRemovedProject('app')).toBe(false);
      h.markFails = false;                               // Remove again finishes the job
      expect(await svc.syncSpacesRemoveProject('app')).toEqual({ ok: true });
      expect(svc.isRemovedProject('app')).toBe(true);
    } finally { h.markFails = false; }
  });

  it('a name sync cannot use is refused before anything is written', async () => {
    h.autoAddSpace = true; h.projects = ['app'];
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    h.setStopped.mockClear();
    const res = await svc.syncSpacesRemoveProject('../escape');
    expect(res.ok).toBe(false);
    expect(h.setStopped).not.toHaveBeenCalled();
    expect(h.engines[0].removed).toEqual([]);
  });

  // A marker read that began before a remove must not bring the project back.
  it('a slow read of the markers that started before a remove does not undo it', async () => {
    h.autoAddSpace = true; h.projects = ['app']; h.removedMarks = [];
    let release!: () => void;
    h.readGate = () => new Promise<void>((r) => { release = r; });
    try {
      const svc = await freshService();           // its startup read of the markers is now held open
      h.readGate = null;
      await svc.syncSpacesEnable(true);
      await svc.syncSpacesRemoveProject('app');
      expect(svc.isRemovedProject('app')).toBe(true);
      release();                                  // the old read (no 'app' in it) lands last
      await new Promise((r) => setTimeout(r, 0));
      expect(svc.isRemovedProject('app')).toBe(true);
    } finally { h.readGate = null; }
  });

  // No guessed GitHub address: it 404s when the backup was never made.
  it('a removed project links to GitHub only when this device knows its backup', async () => {
    h.autoAddSpace = true; h.projects = ['app', 'notes']; h.removedMarks = [];
    h.remotes = { personal: 'https://github.com/me/youcoded-personal.git', 'project:app': 'https://github.com/me/yc-app.git' };
    try {
      const svc = await freshService();
      await svc.syncSpacesEnable(true);
      await svc.syncSpacesRemoveProject('app');
      await svc.syncSpacesRemoveProject('notes');
      const st = await svc.syncSpacesStatus();
      expect(st.removed).toEqual([
        { name: 'app', displayName: 'app', githubUrl: 'https://github.com/me/yc-app' },
        { name: 'notes', displayName: 'notes', githubUrl: null },
      ]);
    } finally { h.remotes = {}; }
  });

  it('a project removed on another device is picked up at startup', async () => {
    h.projects = ['app']; h.removedMarks = ['app'];
    const svc = await freshService();
    await vi.waitFor(() => expect(svc.isRemovedProject('app')).toBe(true));
  });

  it('status spaces carry displayName + state for synced projects', async () => {
    h.autoAddSpace = true; h.projects = ['app'];
    h.registry = [{ schemaVersion: 1, name: 'app', repoName: 'r-app', displayName: 'Cool App', state: 'active', updatedAt: 1 }];
    const svc = await freshService();
    await svc.syncSpacesEnable(true);
    const st = await svc.syncSpacesStatus();
    const row = st.spaces.find((s: any) => s.id === 'project:app');
    expect(row!.displayName).toBe('Cool App');
    expect(row!.state).toBe('active');
  });

  // ---- Lease bridge (Task 8): hubLeaseRequest passthrough + lease-event facade ----

  it('hubLeaseRequest resolves null when no hub socket exists (sync disabled)', async () => {
    const svc = await freshService(); // not enabled → no hub socket created
    await expect(svc.hubLeaseRequest('get', 's1', 'dev-a')).resolves.toBeNull();
  });

  it('hubLeaseRequest routes through the hub socket when enabled', async () => {
    const svc = await enabledMultiSpaceService();
    const res = await svc.hubLeaseRequest('acquire', 's2', 'dev-a');
    expect(h.hub.request).toHaveBeenCalledWith('acquire', 's2', 'dev-a');
    expect(res).toMatchObject({ ok: true, op: 'acquire', sessionId: 's2' });
    // WHY: the facade cannot silently discard a nonce before the socket sees it.
    const nonce = '3db07e20-1244-4a1b-85bf-bde2db925e41';
    await svc.hubLeaseRequest('takeover', 's2', 'dev-a', nonce);
    expect(h.hub.request).toHaveBeenCalledWith('takeover', 's2', 'dev-a', nonce);
  });

  it('a hub lease-event reaches the registered lease-event listener', async () => {
    const svc = await enabledMultiSpaceService();
    const received: any[] = [];
    svc.setSyncSpacesLeaseEventListener((ev: any) => received.push(ev));
    const leaseEvent = { type: 'lease-event', kind: 'takeover-request', sessionId: 's3', from: { deviceId: 'dev-b', device: 'Laptop-B' } };
    h.hub.opts.onEvent(leaseEvent);
    expect(received).toEqual([leaseEvent]);
    // Non-lease events (signal/connected/disconnected) must NOT reach it.
    received.length = 0;
    h.hub.opts.onEvent({ type: 'connected' });
    expect(received).toEqual([]);
    svc.setSyncSpacesLeaseEventListener(null); // clean up module facade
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

import { classifyPushError, TIMEOUT_SENTINEL } from '../../../../main/sync-error-classifier';
import { configNotice } from '../../../../shared/backup-config-notices';
import { isRemoteMode } from '../../../platform';
import { projects as artifactProjects } from '../fixtures/artifacts';
import type { MockContext } from './context';

// Workbench fake: sync, Sync spaces and remote access.

export function createSyncMocks(ctx: MockContext) {
  const { SYNC_NOW, descriptionFor, activeScenario, descriptions, leaseHolder, leaseMode, lease, PRACTICE_LOG_CLOCK, remoteSwitch } = ctx;
  const syncSpaces = {
    status: async () => ({
      enabled: true,
      spaces: [
        {
          id: 'project:youcoded', root: '/home/destin/youcoded-dev/youcoded',
          displayName: 'youcoded', state: 'active' as const, kind: 'project' as const,
          remote: 'https://github.com/itsdestin/youcoded.git', lastSyncAt: SYNC_NOW - 120_000,
          description: descriptionFor('/home/destin/youcoded-dev/youcoded', artifactProjects()[0].description),
        },
        {
          id: 'project:wecoded-themes', root: '/home/destin/youcoded-dev/wecoded-themes',
          displayName: 'wecoded-themes', state: 'active' as const, kind: 'project' as const,
          remote: 'https://github.com/itsdestin/wecoded-themes.git', lastSyncAt: SYNC_NOW - 3_600_000,
          description: descriptionFor('/home/destin/youcoded-dev/wecoded-themes', artifactProjects()[1].description),
        },
        {
          id: 'project:recipes', root: '/home/destin/recipes',
          displayName: 'recipes', state: 'stopped' as const, kind: 'project' as const,
          remote: 'https://github.com/itsdestin/recipes.git', lastSyncAt: SYNC_NOW - 86_400_000,
          description: descriptionFor('/home/destin/recipes', artifactProjects()[3].description),
        },
        // deriveSyncBoxState needs Personal to read green.
        {
          id: 'personal', root: '/home/destin/YouCoded/Personal',
          state: 'active' as const, kind: 'personal' as const,
          remote: 'https://github.com/itsdestin/youcoded-personal.git', lastSyncAt: SYNC_NOW - 60_000,
        },
        // wecoded-marketplace is absent on purpose: the unsynced-folder state.
      ],
      // This error drives the "Couldn't sync" box; the public `site` demo gets all-green history instead.
      recentEvents: activeScenario === 'site'
        ? [
            { type: 'synced', spaceId: 'personal', at: SYNC_NOW - 60_000 },
            { type: 'synced', spaceId: 'project:youcoded', at: SYNC_NOW - 120_000 },
            { type: 'synced', spaceId: 'project:wecoded-themes', at: SYNC_NOW - 90_000 },
          ]
        : [
            { type: 'synced', spaceId: 'personal', at: SYNC_NOW - 60_000 },
            { type: 'synced', spaceId: 'project:youcoded', at: SYNC_NOW - 120_000 },
            {
              type: 'error', spaceId: 'project:wecoded-themes', at: SYNC_NOW - 90_000,
              message: 'GitHub rejected the push: remote contains work you do not have locally.',
            },
          ],
      syncHub: 'connected',
      // `&sync=removed`: two removed projects, for the "Removed projects" card.
      ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('sync') === 'removed' ? {
        removed: [
          { name: 'old-thesis', displayName: 'Old thesis', githubUrl: 'https://github.com/itsdestin/old-thesis' },
          { name: 'wedding', displayName: 'Wedding planning', githubUrl: 'https://github.com/itsdestin/wedding' },
        ],
      } : {}),
    }),
    setProjectDescription: async (folderName: string, description: string) => {
      const root = folderName === 'recipes' ? '/home/destin/recipes' : `/home/destin/youcoded-dev/${folderName}`;
      descriptions[root] = description.trim() || null;
      return { ok: true };
    },
    // The real one answers with the whole status, never the catch-all's `[]`.
    enable: async (enabled: boolean) => ({ ...(await syncSpaces.status()), enabled }),
    syncNow: async () => ({ ok: true }),
    stopProject: async () => ({ ok: true }),
    removeProject: async () => ({ ok: true }),
    renameProject: async () => ({ ok: true }),
    leaseQuery: async () => leaseHolder && leaseMode !== 'raced' && !lease.released
      ? { held: true, device: leaseHolder, self: false, source: 'workbench' } : { held: false },
    leaseTakeover: async () => {
      if (leaseMode === 'timeout' || leaseMode === 'undeliverable') return { outcome: leaseMode };
      lease.released = true;
      return { outcome: 'ready' as const };
    },
    leaseForce: async () => { lease.released = true; return { ok: true }; },
    // Without this the Devices tab says "No devices yet" under "All synced".
    // WHY only itself on a Mesh screen: the once-only "update your other devices" notice would sit on every one (`?updateOthers=1` asks for it)
    listDevices: async () => {
      const all = [
        { schemaVersion: 1, id: 'machine-z13', name: 'Z13 Laptop', platform: 'linux', lastSeen: SYNC_NOW - 30_000, updatedAt: SYNC_NOW - 30_000, self: true },
        { schemaVersion: 1, id: 'machine-pixel', name: 'Pixel 9', platform: 'android', lastSeen: SYNC_NOW - 5_400_000, updatedAt: SYNC_NOW - 5_400_000, self: false },
        { schemaVersion: 1, id: 'machine-mbp', name: 'MacBook Pro', platform: 'darwin', lastSeen: SYNC_NOW - 86_400_000, updatedAt: SYNC_NOW - 86_400_000, self: false },
      ];
      const q = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
      return q.has('mesh') && !q.has('updateOthers') ? all.filter((d) => d.self) : all;
    },
    renameDevice: async () => ({ ok: true }),
    removeDevice: async () => ({ ok: true }),
  };
  // `?sync=ok
  // auth-error
  // oversize`; the default is the failing state.
  const syncSwitch = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('sync') : null;
  if (syncSwitch) {
    const base = syncSpaces.status;
    (syncSpaces as { status: () => Promise<unknown> }).status = async () => {
      const st = await base();
      const home = new URLSearchParams(location.search).get('home'); // `&home=<folder>`: that folder is the computer's home
      const events = st.recentEvents.filter((e: { type: string }) => e.type !== 'error');
      // `off`: the sync switch in Settings; `nocause`: a project that fails with no reason given
      if (syncSwitch === 'off') return { ...st, enabled: false, recentEvents: events };
      if (syncSwitch === 'nocause') return { ...st, recentEvents: [...events, { type: 'error', spaceId: 'project:youcoded', at: SYNC_NOW - 30_000 }] };
      // `mesh`: kept in step between paired devices, with GitHub sync off
      if (syncSwitch === 'mesh') {
        const held = st.spaces.find((x: { id: string }) => x.id === 'project:youcoded');
        return { ...st, ...(home ? { home } : {}), enabled: false, recentEvents: [], spaces: st.spaces.filter((x: { id: string }) => x !== held && x.id !== 'project:youcoded'), mesh: [{ ...held, remote: null, lastSyncAt: null, mesh: true }] };
      }
      // `missing`: in step, except a device that is off and gets the latest when it is back
      if (syncSwitch === 'missing') {
        const held = st.spaces.find((x: { id: string }) => x.id === 'project:youcoded');
        return { ...st, enabled: false, recentEvents: [], spaces: st.spaces.filter((x: { id: string }) => x.id !== 'project:youcoded'), mesh: [{ ...held, remote: null, lastSyncAt: null, mesh: true }], stillMissing: [{ folder: held!.root, devices: ['Laptop'] }] };
      }
      // `leftout`: in step, except files and folders of this device that do not sync
      if (syncSwitch === 'leftout') {
        const held = st.spaces.find((x: { id: string }) => x.id === 'project:youcoded');
        return { ...st, enabled: false, recentEvents: [], spaces: st.spaces.filter((x: { id: string }) => x.id !== 'project:youcoded'), mesh: [{ ...held, remote: null, lastSyncAt: null, mesh: true }], notSyncing: [{ folder: held!.root, files: [{ path: 'reports/budget.xlsx', why: 'unwritable' }, { path: 'photos-link', why: 'link' }, { path: 'vendor/tools', why: 'repository' }, { path: 'a.log', why: 'unreadable' }] }] };
      }
      // `waiting`: the other device is off and this one is waiting for it to join
      if (syncSwitch === 'waiting') {
        const held = st.spaces.find((x: { id: string }) => x.id === 'project:youcoded');
        return { ...st, enabled: false, recentEvents: [], spaces: st.spaces.filter((x: { id: string }) => x.id !== 'project:youcoded'), mesh: [{ ...held, remote: null, lastSyncAt: null, mesh: true }], waiting: [{ folder: held!.root, device: new URLSearchParams(location.search).get('reach') === 'unknown' ? '' : 'Laptop' }] };
      }
      // one project's other states, on the project shown first
      if (syncSwitch === 'notsynced') return { ...st, spaces: st.spaces.filter((x: { id: string }) => x.id !== 'project:youcoded'), recentEvents: events };
      if (syncSwitch === 'stopped') return { ...st, spaces: st.spaces.map((x: { id: string; state: string }) => (x.id === 'project:youcoded' ? { ...x, state: 'stopped' } : x)), recentEvents: events };
      if (syncSwitch === 'failed') return { ...st, recentEvents: [...events, { type: 'error', spaceId: 'project:youcoded', at: SYNC_NOW - 30_000, message: 'GitHub rejected the push: remote contains work you do not have locally.' }] };
      if (syncSwitch === 'auth-error') return { ...st, recentEvents: [...events, { type: 'error', spaceId: 'personal', at: SYNC_NOW - 30_000, errorCode: 'github-auth', message: 'GitHub sign-in expired — reconnect your GitHub account in the Sync settings' }] };
      // The security pauses, with the words main sends (github-client.ts, sync-spaces/repo-visibility.ts, repo-trust.ts),
      // copied because the renderer cannot import main-process files.
      const pause = syncSwitch === 'repo-public' ? { errorCode: 'repo-public', message: 'Sync is paused because the GitHub repository "you/youcoded-personal" is public, so anyone could read what YouCoded syncs there. Make it private on GitHub (Settings, then Danger Zone), or delete it so YouCoded can create a private one, then try again.' }
        : syncSwitch === 'repo-unconfirmed' ? { errorCode: undefined, message: 'Sync is paused because YouCoded couldn\'t confirm that the GitHub repository "you/youcoded-personal" is private. It will check again shortly. If this keeps happening, make sure you\'re connected to GitHub in the Sync settings.' }
        : syncSwitch === 'folder-untrusted' ? { errorCode: 'sync-repo-untrusted', message: 'This folder came with its own hidden sync data that YouCoded did not create, so sync is paused for it. If you trust the folder, delete or rename the ".youcoded" folder inside it and sync will start fresh. (unexpected setting core.fsmonitor)' }
        : null;
      if (pause) return { ...st, recentEvents: [...events, { type: 'error', spaceId: 'personal', at: SYNC_NOW - 30_000, ...pause }] };
      if (syncSwitch === 'oversize') return { ...st, recentEvents: events, oversize: [{ spaceId: 'personal', files: ['Conversations/claude/transcripts/youcoded-dev/84ee31a9.jsonl', 'Conversations/claude/transcripts/youcoded-dev/b4c2255f.jsonl'] }], oversizeLimitMb: 50 };
      return { ...st, recentEvents: events };
    };
  }
  // `&turnon=fail`: Enable sync on a stopped project fails to turn sync back on.
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('turnon') === 'fail') {
    const answer = syncSpaces.status;
    syncSpaces.status = async (q?: { sourcePath?: string }) => ({ ...(await answer()), staysPut: !!q?.sourcePath });
    (syncSpaces as { importProject?: unknown }).importProject = async (sourcePath: string) => ({ ok: false, error: 'Unable to turn on sync.', path: sourcePath });
  }
  // The legacy rclone half. Hand-written because the catch-all's `[]` is truthy and `status.syncedCategories.length`
  // then crashes the whole app.
  const syncSetupMode = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('syncSetup') : null;
  const syncWarnMode = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('syncWarn') : null;
  const sync = {
    getStatus: async () => ({
      backends: [
        {
          id: 'drive-1', type: 'drive' as const, label: 'Google Drive',
          syncEnabled: true, connected: true,
          config: { DRIVE_ROOT: 'YouCoded/Backup', rcloneRemote: 'gdrive' },
          // `?syncWarn=uploading`: a first upload running now (`syncing`, never backed up).
          lastPushEpoch: syncWarnMode === 'uploading' ? null : Math.floor(SYNC_NOW / 1000) - 300, lastError: null,
          syncing: syncWarnMode === 'uploading',
        },
        // `?syncWarn=github`: a GitHub backup from before support ended.
        ...(syncWarnMode === 'github' ? [{
          id: 'github-1', type: 'github' as const, label: 'GitHub', syncEnabled: true, connected: true,
          config: { PERSONAL_SYNC_REPO: 'https://github.com/you/claude-sync' },
          lastPushEpoch: Math.floor(SYNC_NOW / 1000) - 600, lastError: null,
        }] : []),
      ].filter(() => syncWarnMode !== 'damaged' && syncWarnMode !== 'write-failed'), // an unusable settings file reads as no backups
      lastSyncEpoch: Math.floor(SYNC_NOW / 1000) - 120,
      backupMeta: {
        last_backup: new Date(SYNC_NOW - 300_000).toISOString(),
        platform: 'linux',
        toolkit_version: '1.3.0',
      },
      // `?syncWarn=timeout`: made by the REAL classifier, so the fix button reads as main writes it.
      warnings: syncWarnMode === 'restored' || syncWarnMode === 'salvaged' || syncWarnMode === 'damaged' || syncWarnMode === 'write-failed'
        // The wording shared with main.
        ? [{ ...configNotice(syncWarnMode, 2), createdEpoch: 0 }]
        : syncWarnMode === 'timeout'
        ? [classifyPushError(TIMEOUT_SENTINEL, 'drive', { id: 'drive-1', type: 'drive', label: 'Google Drive', syncEnabled: true, config: {} } as never)]
        : [],
      syncInProgress: syncWarnMode === 'uploading',
      syncingBackendId: syncWarnMode === 'uploading' ? 'drive-1' : null,
      copyingBackendIds: syncWarnMode === 'uploading' ? ['drive-1'] : [],
      syncedCategories: ['memory', 'conversations', 'encyclopedia', 'skills', 'system-config'],
      // Keyed by listDevices machineIds, so each device prints "synced Xm ago".
      lastSyncByDevice: {
        'machine-z13': SYNC_NOW - 30_000,
        'machine-pixel': SYNC_NOW - 5_400_000,
        'machine-mbp': SYNC_NOW - 86_400_000,
      },
    }),
    // Fixed PRACTICE_LOG_CLOCK, or every screenshot of the log differs.
    getLog: async (n = 30) => [
      `[${new Date(PRACTICE_LOG_CLOCK - 120_000).toISOString()}] INFO  pulled personal (3 files)`,
      `[${new Date(PRACTICE_LOG_CLOCK - 120_000).toISOString()}] INFO  pushed project:youcoded (1 file)`,
      `[${new Date(PRACTICE_LOG_CLOCK - 300_000).toISOString()}] INFO  backup -> Google Drive complete`,
    ].slice(0, n),
    // Real answer shapes: the panel reads `success` and the new `id`, so `{ ok: true }` would read as failed.
    force: async () => ({ success: true, output: 'Google Drive', error: '' }),
    dismissWarning: async () => ({ ok: true }),
    startFresh: async () => true,
    pushBackend: async () => ({ success: true, error: '' }),
    updateBackend: async () => ({ ok: true }),
    removeBackend: async () => ({ ok: true }),
    // `?syncSetup=save-failed`: the backup can't be saved.
    addBackend: async (instance: { type: string; label: string }) => {
      if (syncSetupMode === 'save-failed') throw new Error("Couldn't save the new backup: the settings file is busy (workbench practice failure).");
      return { ...instance, id: `${instance.type}-new` };
    },
    // The wizard: `[]` would read every prerequisite as missing. `?syncSetup=install-failed
    // save-failed`.
    setup: {
      checkPrereqs: async (backend: string) => (backend === 'github'
        ? { ghInstalled: true, ghAuthenticated: true, ghUsername: 'you' }
        : { rcloneInstalled: syncSetupMode !== 'install-failed', gdriveConfigured: true, gdriveRemoteName: 'gdrive' }),
      installRclone: async () => (syncSetupMode === 'install-failed'
        ? { success: false, error: 'The download of the helper tool stopped part way (workbench practice failure).' }
        : { success: true }),
      // `?syncSetup=auth-failed`: sign-in answers with its own reason.
      authGdrive: async (existingRemote?: string) => (syncSetupMode === 'auth-failed'
        ? { success: false, error: 'Google sign-in was closed before it finished (workbench practice failure).' }
        : { success: true, remoteName: existingRemote ?? 'gdrive2' }),
      createRepo: async (name: string) => (syncSetupMode === 'save-failed'
        ? { success: false, error: `GitHub refused to make the repository ${name}: name already exists on this account (workbench practice failure).` }
        : { success: true, repoUrl: `https://github.com/you/${name}` }),
    },
  };
  // Shapes: SettingsPanel.tsx RemoteConfig / TailscaleInfo / ClientInfo.
  const remoteClients = remoteSwitch === 'connected'
    ? [{ id: 'c-phone', ip: '100.64.0.74', connectedAt: Date.now() - 600_000 }] : [];
  // `?remote=off`: set up, but the server is switched off.
  let remoteConfig = { enabled: remoteSwitch !== 'off', port: 7842, hasPassword: true, keepAwakeHours: 4, clientCount: remoteClients.length };
  // The real setters resolve void; the mock returns the config so the change shows. `?remoteDevices=paired
  // expired`.
  const deviceSwitch = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('remoteDevices') : null;
  const pairedDevices = [
    { id: 'phone', name: 'My phone', online: true, createdAt: 0, lastSeenAt: 0 },
    { id: 'tablet', name: 'My tablet', online: false, createdAt: 0, lastSeenAt: Date.UTC(2026, 9, 12) },
    ...(deviceSwitch === 'expired' ? [{ id: 'old-phone', name: 'Old phone', online: false, createdAt: 0, lastSeenAt: Date.UTC(2026, 6, 20), expired: true }] : []),
  ];
  // `?connection=remote&conversation=reconnecting
  // incomplete`: the strip above the chat; Refresh clears it.
  type ConversationPhase = 'reconnecting' | 'restoring' | 'incomplete' | 'complete';
  const conversationSwitch = typeof location !== 'undefined'
    ? new URLSearchParams(location.search).get('conversation') as ConversationPhase | null : null;
  // `&slow=1`: the "computer slow to answer" flag.
  const slowSwitch = typeof location !== 'undefined' && new URLSearchParams(location.search).get('slow') === '1';
  const conversationSubs = new Set<(s: { phase: ConversationPhase; slow?: boolean }) => void>();
  const pushConversation = (phase: ConversationPhase) => conversationSubs.forEach((cb) => cb({ phase }));
  const onRemoteConversationStatus = (cb: (s: { phase: ConversationPhase; slow?: boolean }) => void) => {
    conversationSubs.add(cb);
    if (conversationSwitch || slowSwitch) cb({ phase: conversationSwitch ?? 'complete', ...(slowSwitch ? { slow: true } : {}) });
    return () => { conversationSubs.delete(cb); };
  };
  const rehydrate = async () => {
    pushConversation('restoring');
    await new Promise((r) => setTimeout(r, 900));
    pushConversation('complete');
    return { ok: true };
  };
  const remote = remoteSwitch || deviceSwitch || isRemoteMode() ? {
    rehydrate,
    getConfig: async () => remoteConfig,
    setConfig: async (updates: Partial<typeof remoteConfig>) => { remoteConfig = { ...remoteConfig, ...updates }; return remoteConfig; },
    setPassword: async () => { remoteConfig = { ...remoteConfig, hasPassword: true }; return remoteConfig; },
    detectTailscale: async () => ({ installed: true, connected: true, ip: '100.64.0.75', hostname: 'demo-laptop', url: 'http://demo-laptop:7842' }),
    getClientCount: async () => remoteClients.length,
    getStatus: async () => ({ state: remoteConfig.enabled ? 'listening' : 'stopped', port: 7842, clientCount: remoteClients.length }),
    onStatus: () => () => {},
    devices: {
      list: async () => deviceSwitch ? pairedDevices : remoteClients.map((c, i) => ({ id: c.id, name: i === 0 ? 'My phone' : 'My tablet', online: i === 0, createdAt: 0, lastSeenAt: 0 })),
      rename: async () => true,
      unpair: async () => true,
    },
  } : undefined;
  return { onRemoteConversationStatus, syncSpaces, sync, remote };
}

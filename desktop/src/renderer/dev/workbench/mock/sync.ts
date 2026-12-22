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
        // Personal is what deriveSyncBoxState gates green on — without it the
        // Sync panel header reads 'setup' forever.
        {
          id: 'personal', root: '/home/destin/YouCoded/Personal',
          state: 'active' as const, kind: 'personal' as const,
          remote: 'https://github.com/itsdestin/youcoded-personal.git', lastSyncAt: SYNC_NOW - 60_000,
        },
        // wecoded-marketplace is deliberately ABSENT — no space means the gray
        // "Only on this computer" state, i.e. the unsynced-folder branch.
      ],
      // The error event is what drives the panel's red "Couldn't sync" box and
      // the Settings row's "Sync Failing" badge. That is a state worth REVIEWING
      // in the workbench, but it is not what the public landing page's live demo
      // should greet a first-time visitor with — so the `site` scenario (and only
      // it) gets the all-green history instead.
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
      // `&sync=removed` (project switcher round 2): two projects removed from every device, so
      // Backup & sync's "Removed projects" card — the GitHub backup note — can be photographed.
      ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('sync') === 'removed' ? {
        removed: [
          { name: 'old-thesis', displayName: 'Old thesis', githubUrl: 'https://github.com/itsdestin/old-thesis' },
          { name: 'wedding', displayName: 'Wedding planning', githubUrl: 'https://github.com/itsdestin/wedding' },
        ],
      } : {}),
    }),
    // Real channel (syncspaces:set-project-description); the fake stays so the
    // description editor works in the workbench without a synced registry.
    // Its real half is setProjectDescription in sync-spaces/service.ts.
    setProjectDescription: async (folderName: string, description: string) => {
      const root = folderName === 'recipes' ? '/home/destin/recipes' : `/home/destin/youcoded-dev/${folderName}`;
      descriptions[root] = description.trim() || null;
      return { ok: true };
    },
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
    // The synced device registry behind the popup's Devices count-tab. Without
    // it the catch-all answers [] and the demo reads "0 Devices / No devices
    // yet" directly under "All synced", which contradicts itself — cross-device
    // sync is the whole point the panel is there to show.
    listDevices: async () => [
      { schemaVersion: 1, id: 'machine-z13', name: 'Z13 Laptop', platform: 'linux', lastSeen: SYNC_NOW - 30_000, updatedAt: SYNC_NOW - 30_000, self: true },
      { schemaVersion: 1, id: 'machine-pixel', name: 'Pixel 9', platform: 'android', lastSeen: SYNC_NOW - 5_400_000, updatedAt: SYNC_NOW - 5_400_000, self: false },
      { schemaVersion: 1, id: 'machine-mbp', name: 'MacBook Pro', platform: 'darwin', lastSeen: SYNC_NOW - 86_400_000, updatedAt: SYNC_NOW - 86_400_000, self: false },
    ],
    renameDevice: async () => ({ ok: true }),
    removeDevice: async () => ({ ok: true }),
  };
  // `?sync=<state>` — the Backup & Sync states the review plans used to patch in by hand:
  // `ok` (every space synced), `auth-error` (GitHub sign-in expired), `oversize` (files
  // too big to sync). The default stays the failing-sync state the panel already shows.
  const syncSwitch = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('sync') : null;
  if (syncSwitch) {
    const base = syncSpaces.status;
    (syncSpaces as { status: () => Promise<unknown> }).status = async () => {
      const st = await base();
      const events = st.recentEvents.filter((e: { type: string }) => e.type !== 'error');
      if (syncSwitch === 'auth-error') return { ...st, recentEvents: [...events, { type: 'error', spaceId: 'personal', at: SYNC_NOW - 30_000, errorCode: 'github-auth', message: 'GitHub sign-in expired — reconnect your GitHub account in the Sync settings' }] };
      if (syncSwitch === 'oversize') return { ...st, recentEvents: events, oversize: [{ spaceId: 'personal', files: ['Conversations/claude/transcripts/youcoded-dev/84ee31a9.jsonl', 'Conversations/claude/transcripts/youcoded-dev/b4c2255f.jsonl'] }], oversizeLimitMb: 50 };
      return { ...st, recentEvents: events };
    };
  }
  // The LEGACY rclone half of Backup & Sync (Drive/iCloud/GitHub backends), which
  // SyncPanel reads alongside syncSpaces above.
  //
  // WHY HAND-WRITTEN: the catch-all resolves an unknown channel to `[]`, and `[]`
  // is TRUTHY — so `sync.getStatus()` handed the panel an array where it expected
  // a status OBJECT, `status.syncedCategories` was undefined, and `.length` on it
  // threw straight through to RootErrorBoundary. The whole app died on "YouCoded
  // failed to start" the moment anyone opened Backup & Sync, including on the
  // public landing page's live demo (reproduced 2026-09-04). Same failure shape
  // the syncSpaces comment above warns about; this is its second instance.
  const syncSetupMode = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('syncSetup') : null;
  const syncWarnMode = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('syncWarn') : null;
  const sync = {
    getStatus: async () => ({
      backends: [
        {
          id: 'drive-1', type: 'drive' as const, label: 'Google Drive',
          syncEnabled: true, connected: true,
          config: { DRIVE_ROOT: 'YouCoded/Backup', rcloneRemote: 'gdrive' },
          // `?syncWarn=uploading` (backup fixes 2026-11-18, B-1): the row of a backup whose first upload is running right now
          // — the backend's own `syncing` flag, never backed up yet.
          lastPushEpoch: syncWarnMode === 'uploading' ? null : Math.floor(SYNC_NOW / 1000) - 300, lastError: null,
          syncing: syncWarnMode === 'uploading',
        },
        // `?syncWarn=github` (small-fixes-2): a GitHub backup set up before computers stopped
        // supporting it — its settings still saved, nothing copied since.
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
      // `?syncWarn=timeout` (small-fixes-2): the Google Drive backup's "timed out" warning,
      // made by the REAL classifier so its fix button reads whatever main writes ("Try again").
      warnings: syncWarnMode === 'restored' || syncWarnMode === 'salvaged' || syncWarnMode === 'damaged' || syncWarnMode === 'write-failed'
        // The real wording (shared with main), as the backend would put it in the list (backup fixes 2026-11-18, B-2).
        ? [{ ...configNotice(syncWarnMode, 2), createdEpoch: 0 }]
        : syncWarnMode === 'timeout'
        ? [classifyPushError(TIMEOUT_SENTINEL, 'drive', { id: 'drive-1', type: 'drive', label: 'Google Drive', syncEnabled: true, config: {} } as never)]
        : [],
      syncInProgress: syncWarnMode === 'uploading',
      syncingBackendId: syncWarnMode === 'uploading' ? 'drive-1' : null,
      copyingBackendIds: syncWarnMode === 'uploading' ? ['drive-1'] : [],
      syncedCategories: ['memory', 'conversations', 'encyclopedia', 'skills', 'system-config'],
      // Keyed by the machineId of each syncSpaces.listDevices row, so the Devices
      // tab prints a real "synced Xm ago" per device instead of falling back.
      lastSyncByDevice: {
        'machine-z13': SYNC_NOW - 30_000,
        'machine-pixel': SYNC_NOW - 5_400_000,
        'machine-mbp': SYNC_NOW - 86_400_000,
      },
    }),
    // Stamped with the fixed PRACTICE_LOG_CLOCK, not the real clock. WHY (submit-ticket
    // friction, proposal 21): the printed times changed every run, so every before/after
    // picture of Backup & sync's Sync log read as "changed" when nothing had.
    getLog: async (n = 30) => [
      `[${new Date(PRACTICE_LOG_CLOCK - 120_000).toISOString()}] INFO  pulled personal (3 files)`,
      `[${new Date(PRACTICE_LOG_CLOCK - 120_000).toISOString()}] INFO  pushed project:youcoded (1 file)`,
      `[${new Date(PRACTICE_LOG_CLOCK - 300_000).toISOString()}] INFO  backup -> Google Drive complete`,
    ].slice(0, n),
    // WHY the real shapes (sync-state.ts forceSync/pushBackend/addBackend): since error
    // inventory 2026-09-10 Backup & Sync READS these answers instead of assuming success —
    // `success` on an upload, the saved instance's `id` after an add. The old `{ ok: true }`
    // carried neither, so the workbench would have shown "didn't finish" / "couldn't
    // confirm" for a backup that worked — a fake that lies the other way.
    force: async () => ({ success: true, output: 'Google Drive', error: '' }),
    dismissWarning: async () => ({ ok: true }),
    startFresh: async () => true,
    pushBackend: async () => ({ success: true, error: '' }),
    updateBackend: async () => ({ ok: true }),
    removeBackend: async () => ({ ok: true }),
    // `?syncSetup=save-failed`: the new backup can't be saved (small-fixes-1/2).
    addBackend: async (instance: { type: string; label: string }) => {
      if (syncSetupMode === 'save-failed') throw new Error("Couldn't save the new backup: the settings file is busy (workbench practice failure).");
      return { ...instance, id: `${instance.type}-new` };
    },
    // The add-a-backup wizard (small-fixes-1). WHY: on the catch-all's `[]` every prerequisite
    // read as missing and no step past the first could be reached. `?syncSetup=install-failed`
    // makes Drive's helper tool missing and its install fail; `?syncSetup=save-failed` makes
    // GitHub's new private repository fail to be made. The reasons are practice words.
    setup: {
      checkPrereqs: async (backend: string) => (backend === 'github'
        ? { ghInstalled: true, ghAuthenticated: true, ghUsername: 'you' }
        : { rcloneInstalled: syncSetupMode !== 'install-failed', gdriveConfigured: true, gdriveRemoteName: 'gdrive' }),
      installRclone: async () => (syncSetupMode === 'install-failed'
        ? { success: false, error: 'The download of the helper tool stopped part way (workbench practice failure).' }
        : { success: true }),
      // `?syncSetup=auth-failed`: the sign-in answers with a reason of its own.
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
  let remoteConfig = { enabled: true, port: 7842, hasPassword: true, keepAwakeHours: 4, clientCount: remoteClients.length };
  // Ns<'remote'> (Partial<Window['claude']['remote']>) rejects this literal: the real
  // setConfig/setPassword resolve to void, but the mock returns the updated config so
  // a filmed take can show the change take effect without a second round trip.
  // `?remoteDevices=paired|expired` shows Remote access set up with devices; `expired` adds a phone signed out after 90 unused days.
  const deviceSwitch = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('remoteDevices') : null;
  const pairedDevices = [
    { id: 'phone', name: 'My phone', online: true, createdAt: 0, lastSeenAt: 0 },
    { id: 'tablet', name: 'My tablet', online: false, createdAt: 0, lastSeenAt: Date.UTC(2026, 9, 12) },
    ...(deviceSwitch === 'expired' ? [{ id: 'old-phone', name: 'Old phone', online: false, createdAt: 0, lastSeenAt: Date.UTC(2026, 6, 20), expired: true }] : []),
  ];
  // ── Remote access batch 2 mockup (questions deck 2026-09-10, Q-3) ──
  // `?connection=remote&conversation=reconnecting|incomplete` puts the phone's
  // copy of the conversation in the state the strip above the chat describes.
  // The real push comes from the shim's connection machine and the hydrate
  // result; Refresh (remote.rehydrate) asks the host for a fresh copy and, in
  // the workbench, simply resolves the strip.
  type ConversationPhase = 'reconnecting' | 'restoring' | 'incomplete' | 'complete';
  const conversationSwitch = typeof location !== 'undefined'
    ? new URLSearchParams(location.search).get('conversation') as ConversationPhase | null : null;
  // WHY (2026-10-22 phone reliability): `&slow=1` is the new "computer slow to answer" flag the shim pushes beside the phase,
  // so the "Waiting for your computer…" strip can be photographed. With no `conversation` switch it rides on a complete copy.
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
    getStatus: async () => ({ state: 'listening', port: 7842, clientCount: remoteClients.length }),
    onStatus: () => () => {},
    devices: {
      list: async () => deviceSwitch ? pairedDevices : remoteClients.map((c, i) => ({ id: c.id, name: i === 0 ? 'My phone' : 'My tablet', online: i === 0, createdAt: 0, lastSeenAt: 0 })),
      rename: async () => true,
      unpair: async () => true,
    },
  } : undefined;
  return { onRemoteConversationStatus, syncSpaces, sync, remote };
}

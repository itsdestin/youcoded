// Workbench fake: the list of channels the fake answers by hand.

/** Dotted paths this shim implements by hand (`'session.list'`), plus dotless
 *  top-level bridge members (`'getPlatform'`). The contract test
 *  (tests/mock-shim-window.test.ts) checks each against preload.ts. */
export const HAND_WRITTEN: ReadonlyArray<string> = [
  'sessionNaming.get', 'sessionNaming.set', 'sessionNaming.title', 'sessionNaming.rename',
  // The Browser (2026-10-13): every member is hand-written (browser-mock.ts).
  'browser.state', 'browser.info', 'browser.watch', 'browser.unwatch', 'browser.ackFrame', 'browser.answer',
  'browser.openWindowForHandoff', 'browser.setShowWindow', 'browser.updateSettings', 'browser.removeSite',
  'browser.clearSignins', 'browser.stop', 'browser.closeSession', 'browser.download', 'browser.cancelDownload',
  'browser.checkMyChrome', 'browser.onState', 'browser.onFrame', 'browser.onInfoChanged',
  'devLabel', 'capabilities', 'protocolVersion', 'getPlatform', 'getFavorites', 'setFavorites',
  'getIncognito', 'setIncognito', 'fireRemoteAttentionChanged',
  'off',
  'session.list', 'session.create', 'session.browse', 'session.destroy',
  'session.setFlag', 'session.setTag', 'session.setNote', 'session.getMeta',
  'session.sendInput', 'session.respondToPermission', 'session.handoff', 'on.transcriptEvent', 'on.hookEvent',
  'native.send', 'native.setBinding', 'native.switchModel', 'native.setContextSize', 'native.setEffort', 'native.startupAction', 'on.sessionLive',
  'providers.list', 'providers.catalog', 'providers.test', 'providers.setKey', 'models.memoryCheck',
  // Custom providers (2026-10-20): upsert/remove mirror real channels; services and
  // refreshCatalog are designed ahead of their backend (mock-only.ts).
  'providers.upsert', 'providers.remove', 'providers.services', 'providers.refreshCatalog',
  // Local Models rows + Resume (2026-08-26). WHY these must be listed: the
  // contract test only checks members named here, so a hand-written mock left
  // off this list escapes the real-or-registered check entirely.
  'models.installed', 'models.curated', 'models.delete', 'models.resume',
  'models.onDownloadProgress', 'models.downloadCancel',
  // Engine card (site row8 loop) — real backend (engine-handlers); hand-written so the
  // card has a version and backend to print instead of "undefined". detectEndpoints: the
  // panel calls it at mount.
  'models.detectEndpoints',
  'engine.status', 'engine.models', 'engine.install', 'engine.restart', 'engine.setContext',
  'engine.onInstallProgress', 'engine.onStatusChanged',
  // Local-engine upgrades (2026-09-05, docs/archive/design/2026-09-04-local-engine-upgrades).
  // Real channels given fixture data so the redesigned panel has something to show:
  'models.quants', 'models.search', 'models.download', 'models.setBackend',
  // Also real now, and kept fake here so the workbench can walk the flows without a
  // machine, a PTY or a running engine: the prereq check (2026-09-05), the shell
  // session, and the engine-wide settings write.
  'engine.prereqs', 'engine.runInTerminal', 'engine.setConfig',
  // Real on every surface as of 2026-09-05 too (per-model settings + vision).
  // Kept fake so the workbench can open the settings dialog and walk "Add
  // vision" without a config file, a model on disk or a running engine.
  // `models.dismissMemoryWarning` used to sit here and is GONE: the tick is now
  // part of `models.setSettings`, so there is one write, not two.
  'models.settings', 'models.setSettings', 'models.addVision',
  // Real backend since M5 2a (permissions:* on preload + remote-shim). Listed
  // here so the contract test actually covers them; a channel absent from
  // HAND_WRITTEN escapes the real-or-registered check entirely. (They used to
  // say "registered in mock-only.ts", which stopped being true when that list
  // was emptied.)
  'permissions.list', 'permissions.remove', 'permissions.removeProject',
  // Web search keys — real channels (search:* in main); listed so the
  // contract test checks them like every other hand-written fake.
  'search.list', 'search.test', 'search.setKey', 'search.removeKey',
  // Settings → Performance (`?gpus=2` shows it) — real channels, a fixture machine here.
  'performance.get', 'performance.set',
  // G-1 — real backend as of 2026-08-28; hand-written so the gallery's Bash
  // cards keep their fixture state instead of talking to a real process.
  'native.killShell', 'on.shellEvent', 'on.agySideUpdate',
  // admin-password (2026-09-26) — real backend on all five surfaces
  // (permission-broker.ts's password kind, admin-password-service.ts,
  // ipc-handlers/preload/remote-shim/remote-server);
  // hand-written so the gallery's password card can be reviewed with no
  // real sudo, socket or askpass helper.
  'native.submitAdminPassword',
  // "What the assistant was given" — real backend as of 2026-09-10; hand-written
  // here so the panel has file text to show without a filesystem.
  'native.sessionContextText', 'native.onSessionContext',
  'fs.readHead',
  // Specialists 1c — real backend as of Task 8 (see the contract test's
  // remote-shim/preload scan); still hand-written here so the workbench has
  // fixture data to serve instead of a real filesystem/ledger.
  'specialists.list', 'specialists.getDelegatedModels', 'specialists.setDelegatedModel',
  'specialists.steer', 'specialists.interrupt', 'on.specialistEvent',
  // Voice prompting (2026-09-05) — no real backend yet, registered in
  // mock-only.ts. Listed so the contract test covers the fake.
  'voice.status', 'voice.download', 'voice.start', 'voice.stop', 'voice.cancel', 'voice.onEvent',
  'voice.sendAudio', 'voice.micAccess',
  'voiceVocabulary.get', 'voiceVocabulary.save',
  // Development tickets and contribution setup (design 2026-09-08). The first four
  // are real channels (dev:* in preload.ts) faked so the workbench has evidence and
  // a submission result; the last two have NO real backend and are registered in
  // mock-only.ts. `dev` was in NAMESPACES with no impl, so all six used to answer
  // `[]` from the catch-all — which is a submit button that can never report an
  // outcome.
  'dev.logTail', 'dev.summarizeIssue', 'dev.submitIssue',
  'dev.setupWorkspace', 'dev.setupStatus', 'dev.clearSetupStatus',
  'shell.openPath',
  // Chatsearch session references — real backend too, same reason for the fake:
  // the tool gallery needs an index that shows every row state on demand.
  'chatsearch.resolve', 'chatsearch.read',
  'defaults.get', 'defaults.set', 'detach.openDetached',
  'tags.list', 'tags.create', 'tags.update', 'tags.delete',
  'on.sessionCreated', 'on.sessionDestroyed', 'on.sessionRenamed',
  'on.sessionMetaChanged', 'on.sessionSummary', 'attention.presence',
  'theme.list', 'theme.readFile', 'theme.onReload',
  'firstRun.getState',
  // First-run local models (2026-09-14) — real channels, faked so the setup card and
  // the band above the message box can be walked without a machine or a download.
  'firstRun.localSetup', 'firstRun.localDownload',
  'firstRun.resumeLocalDownload', 'firstRun.connectLocalApp', 'claudeCode.install',
  'artifacts.listProjectsIndex', 'artifacts.listSession', 'artifacts.listProject',
  'artifacts.listAllFiles', 'artifacts.listFolder', 'artifacts.get', 'artifacts.checkExistence',
  'artifacts.searchContent', 'artifacts.watchProject', 'artifacts.unwatchProject',
  'artifacts.readBinary', 'artifacts.save',
  'syncSpaces.status', 'syncSpaces.syncNow', 'syncSpaces.stopProject', 'syncSpaces.removeProject',
  'syncSpaces.renameProject', 'syncSpaces.setProjectDescription',
  'syncSpaces.listDevices', 'syncSpaces.renameDevice', 'syncSpaces.removeDevice',
  // Legacy rclone half of Backup & Sync. All real preload channels — hand-written
  // because the catch-all's `[]` is a truthy non-status that crashed the panel.
  'sync.getStatus', 'sync.getLog', 'sync.force', 'sync.dismissWarning', 'sync.startFresh',
  'sync.pushBackend', 'sync.updateBackend', 'sync.removeBackend', 'sync.addBackend',
  // The add-a-backup wizard's steps (small-fixes-1), so its two failures can be photographed.
  'sync.setup.checkPrereqs', 'sync.setup.installRclone', 'sync.setup.authGdrive', 'sync.setup.createRepo',
  'folders.list', 'folders.rename', 'folders.setDescription', 'folders.remove',
  'project.listConversations', 'project.listContext', 'project.readContextFile',
  'project.writeContextFile', 'project.repoInfo',
  'account.signedIn', 'account.user', 'account.refresh',
  // Games arcade — real backend since Step 2 (the Worker's /games/scores routes
  // + main/arcade-handlers.ts on all five surfaces); hand-written here so the
  // workbench can still show the you-alone, empty and stale-board states without
  // a live leaderboard. (They used to be declared in mock-only.ts; that list is
  // empty now, so this comment no longer claims they are unbuilt.)
  'arcade.status', 'arcade.leaderboard', 'arcade.submitScore',
  // Multiplayer games (Task 7c) — friends graph + presence socket. Real
  // backend (social-handlers.ts / preload.ts), hand-written here so Connect
  // Four has a scripted friend ("Jake") instead of sitting on "Connecting…"
  // forever (see fake-party.ts).
  'social.sendRequest', 'social.listRequests',
  'social.acceptRequest', 'social.declineRequest', 'social.cancelRequest',
  'social.listFriends', 'social.unfriend', 'social.block', 'social.unblock',
  'social.listBlocks', 'social.presenceConnect', 'social.presenceDisconnect',
  'social.presenceSend', 'social.onPresenceEvent',
  // Multi-window leader election (Task 7c fix) — see the WHY comment at
  // WORKBENCH_WINDOW_ID. Without these, `isLeader` in App.tsx is false in
  // EVERY workbench session, and presence (Connect Four's lobby, and any
  // future feature gated on isLeader) never connects.
  'window.getId', 'detach.getDirectory',
  'appearance.getFavoriteThemes', 'appearance.favoriteTheme', 'appearance.get',
  // YouCoded Pages (Phase 1 shell) — designed ahead of the backend; mock-only.ts
  // carries the four rows. The fake keeps pin state for the tab's lifetime so the
  // header's pinned buttons follow the library's pin toggles.
  'pages.list', 'pages.get', 'pages.setPinned', 'pages.setData', 'pages.onChanged',
  // Pages Phase 2 (connections) — designed ahead of the backend; rows in mock-only.ts.
  'pages.approve', 'pages.removeConnection', 'pages.refresh', 'pages.savedKeys', 'pages.deleteSavedKey',
  // Office — real channels since build plan Task 5 (main/office/office-ipc.ts). Faked so the
  // workbench has files to list and versions to show without the add-on or a disk.
  'office.status', 'office.create', 'office.pick', 'office.open', 'office.invoke', 'office.close',
  'office.versions', 'office.restore', 'office.saveCopy',
  // Home's row actions (card #143) — real channels (office:rename / duplicate / forget-recent); faked here for the workbench.
  'office.rename', 'office.duplicate', 'office.forgetRecent',
  'appearance.set', 'appearance.broadcast', 'appearance.onSync',
  // The slash-command list the "/" drawer shows (the real lists, so a native chat's missing Claude Code commands can be photographed).
  'commands.list',
  'skills.listMarketplace', 'skills.list', 'skills.getFavorites', 'skills.setFavorite', 'skills.getFeatured',
  'marketplace.getPackages', 'theme.marketplace',
  // Marketplace integrations (2026-10-04) — real preload channels; faked so the integration
  // detail popup can be opened and reviewed (fixtures/marketplace/integrations.ts).
  'integrations.list', 'integrations.status', 'integrations.install', 'integrations.connect', 'integrations.uninstall',
  // The workbench's own seeding (mock-only.ts lists it): no real bridge has it.
  'on.seedChat',
  // Task 9 (status-bar relevance review): the CC scenario needs the 5h/7d
  // usage chips and the statusline-sourced cost/token/line-change numbers,
  // both of which ride status:data — previously unwired here, so they sat at
  // their empty defaults forever regardless of scenario. Fast mode's chip
  // needs `modes.get` for the same reason. Both are real preload channels
  // (main/preload.ts), not unbuilt features, so they belong here and not in
  // mock-only.ts.
  'on.statusData', 'modes.get', 'modes.set',
  // Promo switches (Task 4) — ?remote= / ?lease= — real preload channels
  // (remote:, syncSpaces.lease*), hand-written so a filmed take shows the QR/
  // takeover states on demand instead of whatever the catch-all's [] renders as.
  'remote.getConfig', 'remote.setConfig', 'remote.setPassword', 'remote.detectTailscale',
  'remote.getClientCount', 'remote.devices', 'remote.getStatus', 'remote.onStatus',
  'syncSpaces.leaseQuery', 'syncSpaces.leaseTakeover', 'syncSpaces.leaseForce',
  // ?update=available (error-state review, 2026-09-11) — the real update:* channels, so the
  // Update panel can be opened and its download made to fail. onProgress is left to the
  // catch-all on purpose: it must return its unsubscribe synchronously.
  'update.changelog', 'update.download', 'update.cancel', 'update.launch', 'update.getCachedDownload',
  'update.getBetaChannel', 'update.setBetaChannel', 'update.onInstallProgress',
  // Automatic updates (#183): the two settings channels (T1) and restartToUpdate (T3) are real channels.
  'update.getAutoInstall', 'update.setAutoInstall', 'update.restartToUpdate',
  // Document comments (T5, design §1.6) — real on all five surfaces (T1-T4);
  // hand-written so the workbench serves the seeded comment fixtures instead
  // of the catch-all's `[]`, which the store's own `list()` would read as
  // "not an {ok:true,...} shape" and quietly show zero comments everywhere.
  'docComments.list', 'docComments.add', 'docComments.reply', 'docComments.resolve',
  'docComments.reopen', 'docComments.move', 'docComments.watch', 'docComments.unwatch',
  'docComments.onChanged',
  // Edit/delete (2026-09-28) — real on every surface (main-process/Kotlin
  // build, same session); no longer MOCK_ONLY (see mock-only.ts's changelog
  // for these four rows' own removal).
  'docComments.edit', 'docComments.editReply', 'docComments.delete', 'docComments.deleteReply',
];

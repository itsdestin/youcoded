// Workbench fake: the list of channels the fake answers by hand.

/** Dotted paths this shim implements by hand (`'session.list'`), plus dotless
 *  top-level bridge members (`'getPlatform'`). The contract test
 *  (tests/mock-shim-window.test.ts) checks each against preload.ts. */
export const HAND_WRITTEN: ReadonlyArray<string> = [
  'sessionNaming.get', 'sessionNaming.set', 'sessionNaming.title', 'sessionNaming.rename',
  'browser.state', 'browser.info', 'browser.watch', 'browser.unwatch', 'browser.ackFrame', 'browser.answer',
  'browser.openWindowForHandoff', 'browser.setShowWindow', 'browser.updateSettings', 'browser.removeSite',
  'browser.clearSignins', 'browser.stop', 'browser.closeSession', 'browser.download', 'browser.cancelDownload',
  'browser.checkMyChrome', 'browser.onState', 'browser.onFrame', 'browser.onInfoChanged',
  'devLabel', 'capabilities', 'protocolVersion', 'getPlatform', 'getFavorites', 'setFavorites',
  'getIncognito', 'setIncognito', 'fireRemoteAttentionChanged',
  'off',
  'session.list', 'session.create', 'session.browse', 'session.destroy',
  'session.setFlag', 'session.setTag', 'session.setNote', 'session.getMeta', 'session.exportDocument',
  'session.sendInput', 'session.respondToPermission', 'session.handoff', 'on.transcriptEvent', 'on.hookEvent',
  'native.send', 'native.setBinding', 'native.switchModel', 'native.setContextSize', 'native.setEffort', 'native.startupAction', 'on.sessionLive',
  'providers.list', 'providers.catalog', 'providers.test', 'providers.setKey', 'models.memoryCheck',
  // upsert/remove, services and refreshCatalog (Add provider).
  'providers.upsert', 'providers.remove', 'providers.services', 'providers.refreshCatalog',
  // Every hand-written member must be listed, or the contract test never checks it.
  'models.installed', 'models.curated', 'models.delete', 'models.resume',
  'models.onDownloadProgress', 'models.downloadCancel',
  // Engine card, so it has a version and backend to print; the panel calls detectEndpoints at mount.
  'models.detectEndpoints',
  'engine.status', 'engine.models', 'engine.install', 'engine.restart', 'engine.setContext',
  'engine.onInstallProgress', 'engine.onStatusChanged',
  // Local-engine panel fixture data:
  'models.quants', 'models.search', 'models.download', 'models.setBackend',
  // The prereq check, the shell session and the engine-wide settings write, walkable with no machine.
  'engine.prereqs', 'engine.runInTerminal', 'engine.setConfig',
  // Per-model settings and vision, walkable with no model on disk.
  'models.settings', 'models.setSettings', 'models.addVision',
  'models.settingsFacts', 'models.undoLastChange', 'models.speedTest', 'engine.settingsFacts',
  'permissions.list', 'permissions.remove', 'permissions.removeProject',
  // Web search keys.
  'search.list', 'search.test', 'search.setKey', 'search.removeKey',
  // Settings → Performance (`?gpus=2` shows it) — real channels, a fixture machine here.
  'performance.get', 'performance.set',
  // Settings → Notifications (`?alerts=unsupported|failed`).
  'alerts.get', 'alerts.set', 'alerts.test',
  'native.killShell', 'on.shellEvent', 'on.agySideUpdate',
  // The password card, reviewable with no sudo or socket.
  'native.submitAdminPassword',
  // So the context panel has file text without a filesystem.
  'native.sessionContextText', 'native.onSessionContext',
  'fs.readHead', 'fs.findFiles', 'fs.savePastedText', 'fs.places', 'fs.list', 'fs.search',
  // Your assistants, held in memory.
  'assistants.list', 'assistants.save', 'assistants.remove',
  // Specialists, served as fixtures.
  'specialists.list', 'specialists.getDelegatedModels', 'specialists.setDelegatedModel',
  'specialists.steer', 'specialists.interrupt', 'on.specialistEvent',
  'mcp.list', 'mcp.check', 'mcp.save', 'mcp.setEnabled', 'mcp.remove', 'mcp.signIn', 'mcp.cancelSignIn',
  'mcp.signOut', 'mcp.signInStatus',
  'linkedAgents.list', 'linkedAgents.setEnabled', 'linkedAgents.add', 'linkedAgents.remove',
  'specialists.read', 'specialists.save', 'specialists.delete',
  // Voice prompting.
  'voice.status', 'voice.download', 'voice.start', 'voice.stop', 'voice.cancel', 'voice.onEvent',
  'voice.sendAudio', 'voice.micAccess',
  'voiceVocabulary.get', 'voiceVocabulary.save',
  // Development tickets and contribution setup: without these, submit can never report an outcome.
  'dev.logTail', 'dev.summarizeIssue', 'dev.submitIssue',
  'dev.setupWorkspace', 'dev.setupStatus', 'dev.clearSetupStatus',
  'shell.openPath',
  'chatsearch.resolve', 'chatsearch.read', 'chatsearch.search',
  'defaults.get', 'defaults.set', 'detach.openDetached',
  'tags.list', 'tags.create', 'tags.update', 'tags.delete',
  'on.sessionCreated', 'on.sessionDestroyed', 'on.sessionReplaced', 'on.sessionRenamed',
  'on.sessionMetaChanged', 'on.sessionSummary', 'attention.presence',
  'theme.list', 'theme.readFile', 'theme.onReload',
  'firstRun.getState',
  'firstRun.localSetup', 'firstRun.localDownload',
  'firstRun.resumeLocalDownload', 'firstRun.connectLocalApp', 'firstRun.continueWithoutGit', 'claudeCode.install',
  'claudeCode.onInstallProgress',
  'artifacts.listProjectsIndex', 'artifacts.listSession', 'artifacts.listProject',
  'artifacts.listAllFiles', 'artifacts.listFolder', 'artifacts.get', 'artifacts.checkExistence',
  'artifacts.searchContent', 'artifacts.watchProject', 'artifacts.unwatchProject',
  'artifacts.readBinary', 'artifacts.save', 'artifacts.versions', 'artifacts.restoreVersion',
  'syncSpaces.status', 'syncSpaces.syncNow', 'syncSpaces.stopProject', 'syncSpaces.removeProject',
  'syncSpaces.renameProject', 'syncSpaces.setProjectDescription',
  'syncSpaces.listDevices', 'syncSpaces.renameDevice', 'syncSpaces.removeDevice',
  // Legacy rclone Backup & Sync: the catch-all's `[]` is a truthy non-status that crashes the panel.
  'sync.getStatus', 'sync.getLog', 'sync.force', 'sync.dismissWarning', 'sync.startFresh',
  'sync.pushBackend', 'sync.updateBackend', 'sync.removeBackend', 'sync.addBackend',
  // The add-a-backup wizard's steps (small-fixes-1), so its two failures can be photographed.
  'sync.setup.checkPrereqs', 'sync.setup.installRclone', 'sync.setup.authGdrive', 'sync.setup.createRepo',
  'folders.list', 'folders.rename', 'folders.setDescription', 'folders.remove',
  'project.listConversations', 'project.listContext', 'project.readContextFile',
  'project.writeContextFile', 'project.repoInfo',
  'account.signedIn', 'account.user', 'account.refresh',
  // Games arcade: the you-alone, empty and stale-board states with no live leaderboard.
  'arcade.status', 'arcade.leaderboard', 'arcade.submitScore',
  // So Connect Four has a friend ("Jake") instead of "Connecting…" forever (fake-party.ts).
  'social.sendRequest', 'social.listRequests',
  'social.acceptRequest', 'social.declineRequest', 'social.cancelRequest',
  'social.listFriends', 'social.unfriend', 'social.block', 'social.unblock',
  'social.listBlocks', 'social.presenceConnect', 'social.presenceDisconnect',
  'social.presenceSend', 'social.onPresenceEvent',
  // Without these `isLeader` is false in App.tsx and presence never connects.
  'window.getId', 'detach.getDirectory',
  'appearance.getFavoriteThemes', 'appearance.favoriteTheme', 'appearance.get',
  // Pages: the fake keeps pin state so the header's buttons follow the toggles.
  'pages.list', 'pages.get', 'pages.setPinned', 'pages.setData', 'pages.onChanged',
  // Pages connections.
  'pages.approve', 'pages.removeConnection', 'pages.refresh', 'pages.savedKeys', 'pages.deleteSavedKey',
  // "Open this website?" and Page settings' site list.
  'pages.openWebsite', 'pages.forgetOpenSite',
  // Delete page, and the page's assistant (practice versions).
  'pages.deletePage', 'pages.assistantChats', 'pages.versions', 'pages.restoreVersion',
  // A page's files, over a practice home.
  'pages.files', 'pages.chooseFolder', 'pages.setFolder', 'pages.forgetFile', 'pages.listFolder',
  // Office: files and versions without the add-on or a disk.
  'office.status', 'office.create', 'office.pick', 'office.open', 'office.invoke', 'office.close',
  'office.versions', 'office.restore', 'office.saveCopy',
  'mesh.state', 'mesh.addOpen', 'mesh.addClose', 'mesh.addDecide', 'mesh.join', 'mesh.joinDecide', 'mesh.joinCancel', 'mesh.removePreview', 'mesh.remove', 'mesh.staleAnswer', 'mesh.chats', 'mesh.openChat', 'mesh.continueHere',
  'office.rename', 'office.duplicate', 'office.forgetRecent',
  'appearance.set', 'appearance.broadcast', 'appearance.onSync',
  // The slash-command list the "/" drawer shows (the real lists, so a native chat's missing Claude Code commands can be photographed).
  'commands.list',
  'skills.listMarketplace', 'skills.list', 'skills.getFavorites', 'skills.setFavorite', 'skills.getFeatured', 'skills.updates', 'skills.getLists', 'skills.setList', 'skills.createOwn',
  'marketplace.getPackages', 'theme.marketplace',
  // Marketplace integrations (fixtures/marketplace/integrations.ts).
  'integrations.list', 'integrations.status', 'integrations.install', 'integrations.connect', 'integrations.uninstall',
  // The workbench's own seeding (mock-only.ts lists it): no real bridge has it.
  'on.seedChat',
  'usage.history', 'usage.accounts',
  // The status-bar scenarios need status:data and modes.get for the usage, cost and fast-mode chips.
  'on.statusData', 'modes.get', 'modes.set',
  // ?remote= / ?lease= switches.
  'remote.getConfig', 'remote.setConfig', 'remote.setPassword', 'remote.detectTailscale',
  'remote.getClientCount', 'remote.devices', 'remote.getStatus', 'remote.onStatus',
  'syncSpaces.leaseQuery', 'syncSpaces.leaseTakeover', 'syncSpaces.leaseForce',
  // ?update=available, so the Update panel's download can fail. onProgress stays with the catch-all, which
  // returns its unsubscribe synchronously.
  'update.changelog', 'update.download', 'update.cancel', 'update.launch', 'update.getCachedDownload',
  'update.getBetaChannel', 'update.setBetaChannel', 'update.onInstallProgress',
  'update.getAutoInstall', 'update.setAutoInstall', 'update.restartToUpdate',
  // Document comments: the catch-all's `[]` would silently show zero.
  'docComments.list', 'docComments.add', 'docComments.reply', 'docComments.resolve',
  'docComments.reopen', 'docComments.move', 'docComments.watch', 'docComments.unwatch',
  'docComments.onChanged',
  'docComments.edit', 'docComments.editReply', 'docComments.delete', 'docComments.deleteReply',
];

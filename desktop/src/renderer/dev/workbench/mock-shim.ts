import type { NativePermissionMode } from '../../../shared/permission-types';
import { APP_VERSION } from '../../app-version';
import { nativeStartupBlocked, type NativeStartupState } from '../../../shared/native-startup';
import type { SessionLive } from '../../../shared/session-live-types';
import { MARKETPLACE_API_HOST } from '../../state/marketplace-api-client';
import type { ChatGptAccountStatus } from '../../../shared/chatgpt-types';
import type { AgyAccountStatus } from '../../../shared/agy-account-types';
import type { AgyReporterStatus } from '../../../shared/agy-notice';
import { formatAgyError } from '../../../shared/agy-errors';
import type { ClaudeAccountStatus } from '../../../shared/claude-account-types';
import type { TranscriptEvent } from '../../../shared/types';
import type { MockStore } from './mock-store';
import type { MarketplaceUser } from '../../../main/marketplace-auth-store';
// A pure string classifier (no imports but types): the practice Backup & sync shows its real words.
import { classifyPushError, TIMEOUT_SENTINEL } from '../../../main/sync-error-classifier';
import { configNotice } from '../../../shared/backup-config-notices';
import { YOUCODED_COMMANDS, expandWithAliases } from '../../../main/youcoded-commands';
import { CC_BUILTIN_COMMANDS } from '../../../main/cc-builtin-commands';
import type {
  InstalledLocalModel, ModelFolderInfo, DownloadProgress, ModelSettingsWrite, StoredModelSettings,
} from '../../../shared/model-manager-types';
import type { DelegatedModelsView } from '../../../shared/types';
import { RUNS } from './specialist-runs';
import { createTtsMock } from './tts-mock';
import { FULL_READ_MAX_BYTES } from '../../../shared/artifacts/editable-path-policy';
import { REMOTE_TEXT_PREVIEW_MAX_BYTES, REMOTE_BINARY_PREVIEW_MAX_BYTES } from '../../../shared/remote-file-limits';
import { getPlatform, isRemoteMode } from '../../platform';
import { ANDROID_LOCAL_CAPABILITIES, DESKTOP_WINDOW_CAPABILITIES, PROTOCOL_VERSION, REMOTE_SCREEN_CAPABILITIES } from '../../../shared/capabilities';
import { REMOTE_UNSUPPORTED_EVENT, remoteFeatureName, remoteUnsupportedMessage } from '../../remote-unsupported';
import { previewKind } from '../../../shared/artifacts/categorization';
import { READ_HEAD_DEFAULT_BYTES, READ_HEAD_MAX_BYTES } from '../../../shared/read-head';
import { buildHydratePayload } from './seed-chat';
import {
  projects as artifactProjects, projectsWithCounts, sessionArtifacts, allFiles,
  CONTENT as ARTIFACT_CONTENT, SAMPLE_PNG_BASE64, SAMPLE_SVG, makeDetailPngBase64, makeSamplePdfBase64, contextGroups,
  studentProjects, studentProjectsWithCounts, studentAllFiles, studentSessionFiles, studentContextGroups,
} from './fixtures/artifacts';
import type { ArtifactRecord } from '../../../shared/artifacts/types';
import { resolveFixture, CS_ERR_READ } from './fixtures/chatsearch';
import { SHEET_BEFORE, SHEET_AFTER } from './fixtures/sheets';
import { services as servicesFixture } from './fixtures/services';
import { SHEET_BY_REP } from './fixtures/sheets-by-rep';
import { DOC_LAUNCH_BRIEF } from './fixtures/docs';
import type { MockState, MockSessionMeta } from './scenarios';
import { stressRowCount } from './scenarios';
import { specialistRoster, delegatedModels as seedDelegatedModels } from './fixtures/specialists';
import { MARKETPLACE_PLUGINS, MARKETPLACE_THEMES, INSTALLED_SKILLS, INSTALLED_PACKAGES, FEATURED } from './fixtures/marketplace/registry';
// Scripted replies (site scenario / phase-2 play-through): a typed message
// gets a fixture-driven answer instead of being swallowed by the catch-all.
import { playReply, resolvePermission, parseReplyScript, isControl, splitTurns, scriptToEvents } from './reply-script';
// Task 7c: Connect Four's friends/presence layer (window.claude.social) — see
// fake-party.ts for why this exists and what it stands in for.
import { JAKE_ID, JAKE_USERNAME } from './fake-party';
import { MIRA_ID, arcadeStatusFor, arcadeBoardFor, arcadeRecordsFor, arcadeVersusIsDown, type ArcadeScenario } from './arcade-fixtures';
import type { VoiceEvent, VoiceReadiness } from '../../../shared/voice-types';
import type { UpdateInstallProgressEvent, UpdateLaunchResult } from '../../../shared/update-install-types';
import type {
  GitFileStatusResult, GitFileReviewResult, GitLogEntry, GitCommitFileDiffResult, GitOpResult,
} from '../../../shared/git-types';
import type { StructuredPatchHunk } from '../../../shared/types';
// The fake splits its scripted sentence with the SAME helper the real engine's
// worker uses, so what Destin reviews in the workbench is the shipped grey/solid
// rule rather than a lookalike (it used to grey the last two words, full stop).
import { splitAtLastSentenceEnd } from '../../../shared/voice-types';
import { buildCatalog, buildStressCatalog } from './fixtures/marketplace/catalog';
import { WORKBENCH_AGY_ROWS } from './fixtures/agy-models';
import { WORKBENCH_INTEGRATIONS, type WorkbenchIntegration } from './fixtures/marketplace/integrations';
// `?guide=tip:<id>` (below): fire one first-run tip on demand for a photograph.
import { triggerTip } from '../../components/guide/tips';
import { isNoFolderCwd } from '../../../shared/no-folder';
import { createRemoteAccessPreview } from './fixtures/remote-access';
import { folderPageFromRecords } from '../../../shared/artifacts/folder-page';
// Doc comments (T5, design docs/active/specs/2026-09-26-doc-comments-build-
// design.md §7): the real `docComments:*` channels are hand-written here so
// the workbench keeps showing every seeded comment state without a main
// process — see createDocCommentsMock's own WHY below.
import { seedDocComments } from './fixtures/doc-comments';
import type { CommentAuthor, CommentSelector, PersistedComment } from '../../../shared/doc-comments-types';

// artifactId -> pretend on-disk size, for exercising the over-cap artifact
// states (partial-view banner, handoff) against the fake backend.
// artifactId -> pretend on-disk size for fixtures with no text body at all:
// the handler answers binary:true (never orphan), which is how a real
// unsupported format reaches the handoff view rather than "no longer on disk".
const BINARY_FIXTURES: Record<string, number> = {
  'a-clip-mp4': 18 * 1024 * 1024,
};

const OVERSIZE_FIXTURES: Record<string, number> = {
  'a-big-log': 8.4 * 1024 * 1024,     // under FULL_READ_MAX_BYTES -> offers "Load the whole file"
  'a-huge-dump': 500 * 1024 * 1024,   // above it -> no load action
};

// Canned file heads for the mock fs.readHead (attachment cards). The markdown
// one deliberately opens with a `##` heading plus bold and a list: the whole
// point of the preview is that those render as markup, not as literal text.
const WORKBENCH_MARKDOWN_HEAD = [
  '## Design notes',
  '',
  'Composer chips become **cards** with a real preview.',
  '',
  '- image → thumbnail',
  '- markdown → rendered',
  '- text → mono block',
].join('\n');
const WORKBENCH_TEXT_HEADS: Record<string, string> = {
  txt: 'Call Sam about the venue\nOrder 40 chairs\nConfirm catering by Fri\nPrint name tags',
  json: `{\n  "name": "youcoded",\n  "version": "${APP_VERSION || '0.0.0'}",\n  "private": true\n}`,
  csv: 'item,qty,cost\nchairs,40,320\ntables,8,560\ncatering,1,1400',
  ts: 'interface Attachment {\n  path: string;\n  name: string;\n}',
};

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
  'devLabel', 'capabilities', 'protocolVersion', 'getPlatform', 'getHomePath', 'getFavorites', 'setFavorites',
  'getIncognito', 'setIncognito', 'fireRemoteAttentionChanged',
  'off', 'removeAllListeners',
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
  'engine.onInstallProgress', 'engine.onStatusChanged', 'engine.onModelsChanged',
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
  'dev.logTail', 'dev.diagnostics', 'dev.summarizeIssue', 'dev.submitIssue',
  'dev.setupWorkspace', 'dev.setupStatus', 'dev.clearSetupStatus',
  'shell.openPath',
  // Chatsearch session references — real backend too, same reason for the fake:
  // the tool gallery needs an index that shows every row state on demand.
  'chatsearch.resolve', 'chatsearch.read',
  'defaults.get', 'defaults.set', 'detach.openDetached',
  'tags.list', 'tags.create', 'tags.update', 'tags.delete',
  'on.sessionCreated', 'on.sessionDestroyed', 'on.sessionRenamed',
  'on.sessionMetaChanged', 'on.sessionSummary', 'attention.presence',
  'theme.list', 'theme.readFile', 'theme.writeFile', 'theme.onReload',
  'firstRun.getState', 'terminal.getScreenText',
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
  'social.lookupHandle', 'social.sendRequest', 'social.listRequests',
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
  'remote.getClientCount', 'remote.getClientList', 'remote.devices', 'remote.getStatus', 'remote.onStatus',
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

const warned = new Set<string>();

// --- Latency -----------------------------------------------------------------
// Real IPC resolves a tick or several after the call; a mock that resolves
// immediately hides the entire class of bug UI-first development introduces —
// loading states that never render, empty-then-populated flicker, mount races,
// spinners nobody ever saw because nothing took long enough to show one. That
// is invisible in the workbench and obvious in the app, which is the wrong way
// round. Default 150ms, not 0. Spec §4.
const DEFAULT_LATENCY_MS = 150;

/** File text for the session-context panel's on-demand read. Small on purpose:
 *  enough to render the markdown, the got/cut comparison and the line counts,
 *  without carrying a real CLAUDE.md around in the bundle. One of each is
 *  deliberately SHORTENED — the comparison is most of what the panel is for, and
 *  a workbench that only ever shows whole files never renders it. */
const CONTEXT_TEXT: {
  user: { path: string; text: string; full: string; truncated: boolean };
  project: { path: string; text: string; full: string; truncated: boolean };
  skills: Record<string, { path: string; text: string; full: string; truncated: boolean }>;
} = (() => {
  const projectFull = [
    '# CLAUDE.md', '',
    '## Theme authoring', '- Tokens are named --bg-*, --fg-*, --border-*',
    '- Every theme ships a dark variant', '',
    '## Marketplace', '- Publish through /theme-builder', '- Bump the version on every change', '',
    '## Building', '- npm run build', '- npm test before opening a pull request', '',
    '## Review', '- Screenshots for anything that changes on screen',
  ].join('\n');
  const projectCut = [
    '# CLAUDE.md', '',
    '## Theme authoring', '- Tokens are named --bg-*, --fg-*, --border-*',
    '- Every theme ships a dark variant', '',
    '## Marketplace', '\u2026', '',
    '## Building', '\u2026', '',
    '## Review', '\u2026', '',
    "[3 of 4 sections above are shown as heading + first line(s), marked \u2026, to fit this model's context window. Every heading is present \u2014 Read CLAUDE.md for the full text of any section you need.]",
  ].join('\n');
  const skillFull = [
    '# theme-builder', '',
    'Build, preview and publish a community theme.', '',
    '## Steps', '1. Pick a base theme to start from.', '2. Change the tokens you care about.',
    '3. Preview it against a busy conversation.', '4. Publish it to the marketplace.', '',
    '## Rules', '- Never ship a theme without a dark variant.', '- Contrast is checked in CI and will fail you.',
  ].join('\n');
  const whole = (path: string, text: string) => ({ path, text, full: text, truncated: false });
  return {
    // Your own rules, read whole — nothing shortens this one, which is the point
    // of having an untrimmed fixture beside the trimmed project file.
    user: whole('/home/destin/.claude/CLAUDE.md', [
      '# My rules', '',
      '## How to talk to me', '- Plain words, no jargon.', '- Say what I will see change.', '',
      '## Always', '- Ask before deleting anything.',
    ].join('\n')),
    project: { path: '/home/destin/youcoded-dev/wecoded-themes/CLAUDE.md', text: projectCut, full: projectFull, truncated: true },
    skills: {
      'wecoded-themes-plugin:theme-builder': {
        path: '/home/destin/.claude/skills/theme-builder/SKILL.md',
        text: `${skillFull.slice(0, 150)}\n\n[...truncated to fit this model's context window. Read /home/destin/.claude/skills/theme-builder/SKILL.md for the rest.]`,
        full: skillFull,
        truncated: true,
      },
      'wecoded-marketplace-publisher:marketplace-publisher': whole(
        '/home/destin/.claude/skills/marketplace-publisher/SKILL.md',
        '# marketplace-publisher\n\nPublish a skill to the marketplace.\n\n- Check the manifest first.\n- Bump the version.',
      ),
      'youcoded-chatsearch:chatsearch': whole(
        '/home/destin/.claude/skills/chatsearch/SKILL.md',
        '# chatsearch\n\nSearch your past conversations.\n\nStart with find, then show one.',
      ),
      // A skill kept in the project's own folder (#251), so the Project tab has one to open.
      'release-notes': whole(
        '/home/destin/youcoded-dev/wecoded-themes/.claude/skills/release-notes/SKILL.md',
        '# release-notes\n\nWrite this project’s release notes from its merged changes.\n\n- One line per change, in plain words.\n- Newest first.',
      ),
    },
  };
})();

function latencyFromQuery(): number {
  // `location` is absent under the node test environment; the tests set the
  // value they need via setLatency() instead of faking a URL.
  if (typeof location === 'undefined') return DEFAULT_LATENCY_MS;
  const raw = new URLSearchParams(location.search).get('latency');
  if (raw === null) return DEFAULT_LATENCY_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_LATENCY_MS;
}

let latencyMs = latencyFromQuery();

export function setLatency(ms: number): void { latencyMs = ms; }
export function getLatency(): number { return latencyMs; }

function delay<T>(value: T): Promise<T> {
  return latencyMs <= 0
    ? Promise.resolve(value)
    : new Promise((resolve) => setTimeout(() => resolve(value), latencyMs));
}

/** Applies the latency knob to a hand-written channel's result. Non-promise
 *  returns pass through untouched — `on.*` registrars hand back an unsubscribe
 *  function synchronously and delaying it would break every caller's cleanup,
 *  and `native.supported` is a plain boolean, not a call. */
function withLatency(fn: (...a: any[]) => any) {
  return (...args: unknown[]) => {
    const out = fn(...args);
    return out instanceof Promise ? out.then((v) => delay(v)) : out;
  };
}

/** Wraps a namespace so unimplemented members warn once and resolve empty,
 *  instead of throwing "not a function". This is what keeps a few-hundred
 *  channel surface from becoming a stubbing project (spec §3.2).
 *
 *  WHY THE TARGET IS A FUNCTION: an unknown member of the bridge may be either a
 *  NAMESPACE (`claude.session.list()`) or a BARE CALLABLE
 *  (`claude.getIncognito()`), and nothing about the property access
 *  distinguishes them — by the time you know, you have already had to return
 *  something. A plain object target makes every bare callable throw "is not a
 *  function", which is how `window.claude?.getIncognito is not a function` took
 *  the whole app down at boot even though six other top-level callables were
 *  hand-written. A callable target satisfies both shapes, so the failure mode
 *  cannot come back for the seventh. */
function withCatchAll(namespace: string, impl: Record<string, unknown>): Record<string, unknown> {
  // Memoized so a given member is always the SAME function object. Minting a
  // fresh wrapper per property read would break `off(handler)` unsubscribes and
  // silently defeat every React dependency array that holds one.
  const cache = new Map<string, unknown>();

  // Named for readable stack traces. Its own properties (name/length/prototype)
  // are deliberately NOT consulted below — `hasOwnProperty(impl)` is the check,
  // not `in target`, or `claude.session.name` would return "" instead of a stub.
  const target = function workbenchChannel() {} as unknown as Record<string, unknown>;

  return new Proxy(target, {
    get(_target, prop) {
      // Symbols and `then` must be undefined. If a namespace answers `then`
      // with a function it looks thenable, so `await claude.session` hangs
      // forever instead of resolving to the object — a hang with no error, in
      // the one place nobody would think to look.
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      const key = prop as string;

      if (Object.prototype.hasOwnProperty.call(impl, key)) {
        const value = impl[key];
        // WHY videoPlayback is handed over as it is: it is a bundle of the host's own stand-ins (a pretend peer
        // connection, picture source), not a channel. Wrapped like a namespace, every call on it came back as a
        // Promise after the practice latency, so the real host code never got a peer it could use and every live
        // picture in the workbench stopped with "the camera's answer could not be used".
        if (key === 'videoPlayback') return value;
        // A nested hand-written namespace (`theme.marketplace = { list }`) gets
        // the same catch-all as a top-level one, so the members it does NOT
        // implement still resolve `[]` rather than being undefined — the
        // synchronous-throw-inside-Promise.all bug mock-shim.test.ts pins.
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          if (!cache.has(key)) cache.set(key, withCatchAll(`${namespace}.${key}`, value as Record<string, unknown>));
          return cache.get(key);
        }
        if (typeof value !== 'function') return value;
        if (!cache.has(key)) cache.set(key, withLatency(value as (...a: any[]) => any));
        return cache.get(key);
      }

      // Subscription registrars must return an unsubscribe function
      // SYNCHRONOUSLY, not a promise. Two shapes qualify, and missing the
      // second one is what produced `cleanupDir is not a function` at boot:
      //
      //   1. everything in the `on` namespace  (claude.on.sessionCreated)
      //   2. any `on[A-Z]…` member of ANY namespace — claude.detach.onDirectoryUpdated,
      //      claude.theme.onReload, claude.window.onFullscreenChanged, …
      //
      // Callers routinely do `const cleanup = ns.onThing(cb)` inside a
      // useEffect and return it, so handing back a Promise makes React call a
      // Promise as the cleanup and take the whole app down via
      // RootErrorBoundary. `on[A-Z]` is a consistent convention in preload.ts
      // (verified 2026-07-29: onDirectoryUpdated, onReload, onInstallProgress,
      // onFullscreenChanged, onLeaderChanged, …).
      if (namespace === 'on' || /^on[A-Z]/.test(key)) {
        if (!cache.has(key)) cache.set(key, () => () => {});
        return cache.get(key);
      }

      // An unknown member may itself be a NESTED NAMESPACE, not a leaf channel:
      // `claude.theme.marketplace.list()`, `claude.skills.getFeatured`. Returning
      // a plain function makes `.list` undefined, and calling it throws
      // SYNCHRONOUSLY — before any `.catch()` in the caller's expression is
      // attached. That is how one unimplemented nested channel rejected the
      // whole marketplace load and left theme favourites empty, which showed up
      // as "the Appearance panel only offers one theme". Recursing keeps the
      // member callable AND indexable to any depth.
      if (!cache.has(key)) {
        cache.set(key, withCatchAll(`${namespace}.${key}`, {}));
      }
      return cache.get(key);
    },

    // Reached when the member is used as a bare callable rather than a
    // namespace — `claude.getIncognito()`, or `claude.theme.marketplace()`.
    apply(_target, _thisArg, args: unknown[]) {
      if (!warned.has(namespace)) {
        warned.add(namespace);
        console.warn(`[workbench] unimplemented channel ${namespace}`, args);
      }
      return delay([] as unknown);
    },

    // The trap must delegate to `impl`, NOT to the function target: the default
    // would report `name`, `length` and `prototype` as present. It still answers
    // honestly for real members, which is the point — a trap returning true for
    // everything makes `'x' in claude.y` lie.
    has(_target, prop) {
      return Object.prototype.hasOwnProperty.call(impl, prop);
    },
  });
}

// Namespaces the renderer reaches for. Derived from the typed contract in
// renderer/hooks/useIpc.ts (21 namespaces) plus the untyped `theme` namespace
// that theme-context.tsx uses.
const NAMESPACES = [
  'session', 'skills', 'on', 'dialog', 'shell', 'terminal', 'update', 'remote',
  'account', 'social', 'marketplaceApi', 'detach', 'defaults', 'analytics', 'dev',
  'performance', 'app', 'native', 'providers', 'engine', 'models', 'theme',
  'commands', 'tags', 'artifacts', 'firstRun', 'clipboard', 'window', 'voice',
  // Sign in with ChatGPT (design 2026-09-04) — real on all five surfaces since
  // the backend design of 2026-09-05; typed by shared/chatgpt-types.ts.
  'chatgpt',
  // Antigravity's Google sign-in (antigravity:* in main).
  'antigravity',
  // YouCoded Pages (Phase 1 shell) — no real backend yet, registered in mock-only.ts.
  'pages',
  // Web search keys (Tavily / Exa). Real channels (search:* in main); the fake
  // was missing, which left Assistant settings → Web search an empty page in
  // the workbench (UX review 1, U1).
  'search',
  // Document comments (T5) — real on all five surfaces (T1-T4); hand-written
  // here so the workbench shows every seeded comment state (open/replied/
  // resolved/Word/Excel) without a main process.
  'docComments',
  // The Browser (2026-10-13) — real on desktop (browser:* in main); fixture
  // scenes behind ?browser= (browser-mock.ts).
  'browser',
  // Media making (card 267): the real answer/info/read channels, answered here from two fixture files (fixtures/media/media-mock.ts).
  'media',
];

import { createNamingPreview } from './naming-preview';
import { createBrowserMock } from './browser-mock';
import { mockMediaInfo, mockMediaRead } from './fixtures/media/media-mock';
import { seedPages } from './fixtures/pages';
import { seedSitePages, siteHomeAnswer, siteHomeValue } from './fixtures/site-pages';
import { kitPiecesPage } from './fixtures/kit-pieces-page';
import { fakeCameraDeps, fakeCameraRefuse, fakeCameraRefusal, FAKE_RATE_LIMIT_WHY } from './fixtures/fake-camera';
import { fakeHomeAssistantFetch, fakeHomeAssistantIds, fakeHomeAssistantLive, fakeHomeAssistantCameraEvents, fakeHomeAssistantNestSignedIn, fakeHomeAssistantSet, fakeHomeAssistantSocket } from './fixtures/fake-home-assistant';
import { findHomeVariant, withHomeVariant } from './fixtures/home-variants/registry';
import { OFFICE_EDITOR_ORIGIN, OFFICE_FILES, officeFixtureName, officeSampleUrl } from './fixtures/office';
import { OFFICE_PAGE_SUMMARY } from '../../../shared/pages-types';
import type { OfficeBridge, OfficeFile, OfficeVersion } from '../../../shared/office-types';
import type { PagesBridge, PageDocument, PageSocketEvent, PageSummary, SavedPageKey } from '../../../shared/pages-types';
import { sameEndpoint } from '../../../shared/endpoint-address';
import { FIXTURE_BASE } from './fixtures/clock';

/** `?fail=<ns.method>[,…]` — those channels REJECT from the first call.
 *
 *  WHY (error-state review, 2026-09-11): a read the app makes when it starts (the skills
 *  list, the installed plugins, the tag registry) cannot be failed by a shot's `eval`, which
 *  runs after boot — so its "couldn't load" state was unreachable in the workbench. Applied
 *  to the hand-written table BEFORE withCatchAll wraps it, so a failing member replaces the
 *  fixture (or the catch-all's `[]`) and every sibling keeps answering. Nested paths work:
 *  `theme.marketplace.list`. The copies along the path keep the store-backed originals intact. */
function applyFailSwitch(impls: Record<string, Record<string, unknown>>): void {
  const raw = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('fail') : null;
  if (!raw) return;
  for (const path of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
    const parts = path.split('.');
    if (parts.length < 2) continue;
    let parent: Record<string, unknown> = impls;
    for (const key of parts.slice(0, -1)) {
      const current = parent[key];
      const copy = current && typeof current === 'object' ? { ...(current as Record<string, unknown>) } : {};
      parent[key] = copy;
      parent = copy;
    }
    parent[parts[parts.length - 1]] = async () => { throw new Error(`Mock failure (${path})`); };
  }
}

/** `?stall=session.browse` — the stall twin of `?fail=`: each named channel never
 *  answers, so a spinner's long-wait state (Resume's "still loading", 2026-09-26)
 *  can be photographed. Same nested-path rules as applyFailSwitch. */
function applyStallSwitch(impls: Record<string, Record<string, unknown>>): void {
  const raw = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('stall') : null;
  if (!raw) return;
  for (const path of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
    const parts = path.split('.');
    if (parts.length < 2) continue;
    let parent: Record<string, unknown> = impls;
    for (const key of parts.slice(0, -1)) {
      const current = parent[key];
      const copy = current && typeof current === 'object' ? { ...(current as Record<string, unknown>) } : {};
      parent[key] = copy;
      parent = copy;
    }
    parent[parts[parts.length - 1]] = () => new Promise(() => {});
  }
}

/** `?update=none` — up to date (the chip still shows). `?update=available` — the status pill's update, which no scenario otherwise sends.
 *  `?update=ready` (#183): the update already downloaded in the background and waiting for a
 *  restart; `?update=ready-password` the same on a computer where installing asks for a
 *  password (a Linux package, or a Mac account that is not an administrator). */
function updateStatusSwitch(): {
  current: string; latest: string; update_available: boolean; download_url: string;
  downloaded?: boolean; needs_password?: boolean; installs_on_quit?: boolean;
} | null {
  const mode = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('update');
  if (mode === 'ready' || mode === 'ready-password') return {
    current: '1.3.2',
    latest: '1.4.0',
    update_available: true,
    download_url: 'https://github.com/itsdestin/youcoded/releases/tag/v1.4.0',
    downloaded: true,
    needs_password: mode === 'ready-password',
    installs_on_quit: mode === 'ready',
  };
  // ?update=none: up to date, so the chip opens the full release notes (no Update button).
  if (mode === 'none') return {
    current: APP_VERSION,
    latest: APP_VERSION,
    update_available: false,
    download_url: `https://github.com/itsdestin/youcoded/releases/tag/v${APP_VERSION}`,
  };
  if (mode !== 'available') return null;
  return {
    current: '1.2.4',
    latest: '1.3.0',
    update_available: true,
    download_url: 'https://github.com/itsdestin/youcoded/releases/tag/v1.3.0',
  };
}

/** `?announcement=1` — a real, unexpired announcement, so `chat/announcement` can
 *  open StatusBar's own Announcement <Dialog> (statusData otherwise always sends
 *  `announcement: null`, matching the fetch-not-run default). */
function announcementSwitch(): { message: string; fetched_at: string; expires?: string } | null {
  if (typeof location === 'undefined' || new URLSearchParams(location.search).get('announcement') !== '1') return null;
  return { message: 'YouCoded 1.3.0 is out — new themes, faster sync, and the games arcade.', fetched_at: new Date().toISOString() };
}

export function createMockShim(store: MockStore): Window['claude'] {
  const impls = handWritten(store);

  const bridge: Record<string, unknown> = {
    // WHY (one-core R4-1): the workbench stands in for whichever screen it is filming, so it answers `capabilities` the way
    // that screen's host would: a phone browser or paired Android app (?connection=remote), the Android app's own runtime
    // (?platform=android), or the computer's window. The app asks capabilities, so the same screens render as before.
    // WHY explicit host answers: the conservative defaults describe an old host,
    // not the current backend whose account/settings this fixture displays.
    capabilities: isRemoteMode() ? { ...REMOTE_SCREEN_CAPABILITIES, sessionRecord: true, nativeSessions: true, chatgptAccount: true }
      : getPlatform() === 'android'
        // `?pages=0`: the iPhone's first App Store version, where Pages are hidden and Marketplace takes their tab.
        ? { ...ANDROID_LOCAL_CAPABILITIES, ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('pages') === '0' ? { pages: false } : {}) }
        : { ...DESKTOP_WINDOW_CAPABILITIES },
    protocolVersion: PROTOCOL_VERSION,
    devLabel: 'Session Naming · Workbench',
    sessionNaming: createNamingPreview((id, title) => {
      store.setState((s) => ({ ...s,
        sessions: s.sessions.map((row) => row.id === id ? { ...row, name: title } : row),
        past: s.past.map((row) => row.sessionId === id ? { ...row, name: title } : row),
      }));
      window.dispatchEvent(new CustomEvent('youcoded:session-renamed', { detail: { id, title } }));
    }, { wait: () => delay(undefined), refuseWrites: () => store.refuseWrites }),

    // Top-level CALLABLE bridge members — NOT namespaces. The catch-all is
    // callable now, so a missing one degrades instead of crashing; these are
    // hand-written anyway because a bare `[]` is the wrong ANSWER for most of
    // them (getIncognito must be a boolean, getHomePath a string).
    //
    // Enumerated from preload.ts, which is the authority — deriving this list
    // from useIpc.ts instead is what missed getIncognito/setIncognito and the
    // three chat-snapshot members, and a missing getIncognito took the whole
    // app down at boot with "is not a function".
    // Verified 2026-07-29: preload.ts:372,518,523,525,586,808,810,900-905.
    getPlatform: async () => 'linux' as const,
    getHomePath: async () => '/home/destin',
    getFavorites: async () => [],
    setFavorites: async () => undefined,
    // `?incognito=1` (games-social round 2): start hidden from friends, for the incognito state.
    getIncognito: async () => typeof location !== 'undefined' && new URLSearchParams(location.search).get('incognito') === '1',
    setIncognito: async () => undefined,
    fireRemoteAttentionChanged: () => undefined,
    off: () => {},
    removeAllListeners: () => {},
  };
  // Union, NOT just NAMESPACES: a hand-written namespace missing from that list
  // would otherwise be silently REPLACED by an empty catch-all, and the symptom
  // is not "channel missing" but "channel returns []" — which is how a
  // hand-written syncSpaces.status still crashed Project View with
  // "Cannot read properties of undefined (reading 'find')". Driving the impl
  // keys means a new namespace works the moment it is written.
  applyFailSwitch(impls);
  applyStallSwitch(impls);
  for (const ns of new Set([...NAMESPACES, ...Object.keys(impls)])) {
    bridge[ns] = withCatchAll(ns, impls[ns] ?? {});
  }

  const unknownNs = new Map<string, unknown>();
  return new Proxy(bridge, {
    get(target, prop) {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      const key = prop as string;
      if (key in target) return (target as any)[key];
      // Memoized for the same identity-stability reason as above.
      if (!unknownNs.has(key)) unknownNs.set(key, withCatchAll(key, {}));
      return unknownNs.get(key);
    },
    // Same reasoning as withCatchAll: no `has` trap.
  }) as unknown as Window['claude'];
}

// Community theme packs, vendored so the workbench never opens a socket (§2).
// The four builtins need nothing — theme-context.tsx imports them directly.
// @ts-ignore TS1343 — Vite rewrites import.meta.glob at build time.
const themeRaw = import.meta.glob('./fixtures/themes/*/manifest.json', {
  query: '?raw', import: 'default', eager: true,
}) as Record<string, string>;

// Asset URLs, resolved by Vite. `?url` gives a real servable path, which is the
// whole point: a pack's manifest references its assets RELATIVELY
// ("assets/pattern.svg"), and theme-asset-resolver.ts would turn that into a
// theme-asset:// URI — an Electron custom protocol a browser tab cannot load,
// so every pattern, mascot and wallpaper rendered broken. Rewriting the relative
// paths to Vite URLs before the resolver sees them makes the pack render exactly
// as it does in the app. (The resolver passes root-absolute paths through
// unchanged — that is the contract its docblock always claimed.)
// @ts-ignore TS1343 — Vite rewrites import.meta.glob at build time.
const themeAssets = import.meta.glob('./fixtures/themes/*/assets/**/*', {
  query: '?url', import: 'default', eager: true,
}) as Record<string, string>;

// Reply fixtures for scripted replies (`?reply=<name>`, defaults to `demo`) —
// eager + `?raw` so the shim can pick a script at sendInput() time without an
// async fetch (matches the theme-manifest loading pattern just above).
// @ts-ignore TS1343 — Vite rewrites import.meta.glob statically at build time.
const REPLY_SCRIPTS = import.meta.glob('./fixtures/replies/*.jsonl', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
function replyScriptName(): string {
  if (typeof location === 'undefined') return 'demo';
  return new URLSearchParams(location.search).get('reply') ?? 'demo';
}

const slugOf = (path: string) => path.split('/fixtures/themes/')[1].split('/')[0];

/** `halftone-dimension` -> { 'assets/pattern.svg': '/…/pattern.svg', … } */
const ASSET_URLS: Record<string, Record<string, string>> = {};
for (const [path, url] of Object.entries(themeAssets)) {
  const slug = slugOf(path);
  const rel = path.split(`/fixtures/themes/${slug}/`)[1];
  (ASSET_URLS[slug] ??= {})[rel] = url;
}

/** Deep-walks a parsed manifest and swaps every relative asset reference for its
 *  Vite URL. Walks values rather than string-replacing the raw JSON so a path
 *  appearing inside custom_css or a nested mascot map is handled the same way. */
function withResolvedAssets(value: unknown, urls: Record<string, string>): unknown {
  if (typeof value === 'string') {
    // Exact match first (the common case), then substring for custom_css blocks
    // that embed url(assets/…) inside a larger declaration.
    if (urls[value]) return urls[value];
    let out = value;
    for (const [rel, url] of Object.entries(urls)) {
      if (out.includes(rel)) out = out.split(rel).join(url);
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => withResolvedAssets(v, urls));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, withResolvedAssets(v, urls)]),
    );
  }
  return value;
}

const THEME_FIXTURES: Record<string, string> = Object.fromEntries(
  Object.entries(themeRaw).map(([path, raw]) => {
    const slug = slugOf(path);
    const urls = ASSET_URLS[slug] ?? {};
    try {
      return [slug, JSON.stringify(withResolvedAssets(JSON.parse(raw), urls))];
    } catch {
      // A corrupt vendored manifest should surface as theme-context's own
      // validation warning, not as a crash inside the mock.
      return [slug, raw];
    }
  }),
);

/** Each namespace is typed against the real consumer contract, so `tsc` rejects
 *  a wrong method name or signature. `Partial` is what lets the mock implement
 *  three of a namespace's twelve methods — the three still have to match.
 *  Spec §1.3. */
type Ns<K extends keyof Window['claude']> = Partial<Window['claude'][K]>;

// Channels that exist in preload.ts but are ABSENT from useIpc.ts's typed
// contract, so the compiler cannot check them — these are the `(window as any)`
// call sites spec §1.3 names as the caveat. Verified against preload.ts
// 2026-07-29: session.setFlag/setTag/setNote (preload session block),
// detach.openDetached (preload:959), the whole `tags` namespace (preload:405),
// and on.sessionMetaChanged (preload:472). The contract test is the only guard
// on these four groups; do not delete it.
interface UntypedSessionWrites {
  setFlag: (sessionId: string, flag: string, value: boolean) => Promise<{ ok: boolean }>;
  setTag: (sessionId: string, tagId: string, value: boolean) => Promise<{ ok: boolean }>;
  setNote: (sessionId: string, note: string) => Promise<{ ok: boolean }>;
  getMeta: (sessionId: string) => Promise<{ tags: string[]; note: string; supported: boolean; flags: Record<string, boolean> }>;
  // Welcome back (MOCK_ONLY — see mock-only.ts).
  reopenList: () => Promise<Array<{ id: string; skipPermissions: boolean }>>;
  forgetReopen: (ids: string[]) => Promise<{ ok: boolean }>;
}

/** Upsert one session's meta slice, seeding from a `past` row of the same id so
 *  a first write doesn't drop metadata the fixtures already gave that row. */
function mergeMeta(
  s: MockState,
  sessionId: string,
  patch: (m: MockSessionMeta) => MockSessionMeta,
): Record<string, MockSessionMeta> {
  const row = s.past.find((p) => p.sessionId === sessionId);
  const current: MockSessionMeta = s.meta[sessionId] ?? {
    tags: row?.tags ?? [],
    note: row?.note ?? '',
    flags: (row?.flags ?? {}) as Record<string, boolean>,
  };
  return { ...s.meta, [sessionId]: patch(current) };
}

// Task 9 (status-bar relevance review): 'statusbar-cc' is the ONLY scenario
// that needs a status:data fixture — it is the CC session, and CC's chips
// (5h/7d usage, cost/tokens/lines) read the statusline mock below instead of
// SessionTotals. Every other scenario (the 4 native ones, and everything that
// existed before this task) gets `null`, so `on.statusData`'s cb is simply
// never called for them — the exact same "nothing ever arrives" behavior the
// workbench had before this channel was wired at all. That keeps this change
// from touching any sheet outside the status-bar plan.
//
// Numbers here are the brief's linesAdded/linesRemoved/costUsd verbatim; the
// rest (tokens, cache, duration, usage %) are plausible fixture data made up
// for this dev-only mock, internally consistent (cacheReadTokens < inputTokens).
// The ChatGPT plan's two windows (Sign in with ChatGPT, 2026-09-04). Pushed for
// EVERY scenario — App only reads them for a session bound to a 'chatgpt'
// provider (wb-3), so Claude Code and OpenRouter sessions are untouched.
function chatgptUsageFixture() {
  // `?chatgpt=free` draws the FREE plan instead of Plus. WHY it has to exist:
  // OpenAI's free plan reports ONE 30-day window and no 5-hour or 7-day one, so
  // the screens for it are a single chip and a single bar — a shape Destin
  // approved from a written description with no picture of it. Without this pin
  // the workbench, the review rig and the acceptance deck all show Plus, and the
  // first sight of the free screens would be the live walk on his own account.
  // Numbers match tests/fixtures/chatgpt/usage.free.json (a 30-day window, barely
  // used), with the reset four days into the window.
  if (chatgptPlanPin() === 'free') {
    return {
      other: [{ minutes: 43_200, utilization: 3, resets_at: new Date(Date.now() + 26 * 86_400_000).toISOString() }],
    };
  }
  return {
    five_hour: { utilization: 34, resets_at: new Date(Date.now() + 2 * 3_600_000 + 10 * 60_000).toISOString() },
    seven_day: { utilization: 12, resets_at: new Date(Date.now() + 5 * 86_400_000).toISOString() },
  };
}

/** The Antigravity plan's limits, as `agy usage --json` reads them. Groups, names and numbers are the recording's
 *  (tests/fixtures/agy/usage.json: Gemini 96% / 95% left → 4% / 5% used; the other group untouched, so no reset time); only the reset
 *  times move with the clock so the bars never read "resetting".
 *  Where they come from, as in the real app: main holds none at launch (no chat has run), so status:data carries none; the Antigravity card
 *  asks main for a reading when it opens signed in (providers.refreshAgyUsage below), and that answer is what it draws.
 *  `?agyUsage=none` = no reading comes (an older agy); `?agyUsage=limit` = the Gemini 5-hour limit used up;
 *  `?agyUsage=held` = numbers already on status:data at launch (a chat ran earlier). */
function agyUsagePin(): string | null {
  return typeof location !== 'undefined' ? new URLSearchParams(location.search).get('agyUsage') : null;
}
function agyUsageFixture() {
  const pin = agyUsagePin();
  if (pin === 'none') return null;
  const gemini = ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Hydrogen', 'Orchestrator (Neon)', 'Orchestrator (Carbon)', 'Orchestrator (Argon)'];
  return [
    { name: 'Gemini Models', models: gemini,
      five_hour: { utilization: pin === 'limit' ? 100 : 4, resets_at: new Date(Date.now() + 4 * 3_600_000 + 22 * 60_000).toISOString() },
      seven_day: { utilization: 5, resets_at: new Date(Date.now() + 4 * 86_400_000 + 3 * 3_600_000).toISOString() } },
    { name: 'Claude and GPT models', models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'],
      five_hour: { utilization: 0, resets_at: '' }, seven_day: { utilization: 0, resets_at: '' } },
  ];
}

/** `?openrouter=<state>` — what the OpenRouter key looks like to the card:
 *  verified | rejected | expired | wrong-type | unchecked | none. Absent = the
 *  fixture as it always was (no key reported), so no other deck's baseline
 *  moves. WHY a pin: the connection-trust review (2026-09-18) needs the same
 *  card shot with a live key, a dead key and an unreachable service. */
function openrouterPin(): string | null {
  return (typeof location !== 'undefined' && new URLSearchParams(location.search).get('openrouter')) || null;
}

/** The verdict a `?openrouter=` pin stands for, shaped as the real registry
 *  reports it. `none` has no key, so no verdict. */
function openrouterHealth(pin: string): import('../../../shared/provider-types').ProviderHealth | undefined {
  const checkedAt = Date.now() - 60_000;
  switch (pin) {
    case 'verified': return { verdict: 'verified', checkedAt };
    case 'unchecked': return { verdict: 'unchecked', checkedAt };
    case 'rejected': return { verdict: 'rejected', reason: 'openrouter-key-rejected', checkedAt };
    case 'expired': return { verdict: 'rejected', reason: 'openrouter-key-expired', expiresAt: new Date(Date.now() - 86_400_000).toISOString(), checkedAt };
    case 'wrong-type': return { verdict: 'rejected', reason: 'openrouter-wrong-key-type', checkedAt };
    default: return undefined;
  }
}

/** The `?chatgpt=` pin, read fresh so both the account state and the status:data
 *  usage fixture answer from the same URL. */
function chatgptPlanPin(): string | null {
  return (typeof location !== 'undefined' && new URLSearchParams(location.search).get('chatgpt')) || null;
}

/** Antigravity's first-use notice: already accepted, unless `?agyNotice=needed`. */
let agyNoticeDone = false;
const agyNoticeNeeded = () => !agyNoticeDone && typeof location !== 'undefined' && new URLSearchParams(location.search).get('agyNotice') === 'needed';
function statusBarFixtureFor(scenario: string): { usage: unknown; sessionStatsMap: Record<string, unknown> } | null {
  // Every other scenario used to return null here (no status:data push at all).
  // It now pushes an empty Claude side so the ChatGPT windows can ride along;
  // `usage: null` and an empty stats map leave those scenarios exactly as they were.
  // `?planUsage=1` puts the Claude plan's windows on status:data in any
  // scenario, so the Model Providers row can be reviewed with its bars.
  const planUsage = typeof location !== 'undefined' && new URLSearchParams(location.search).get('planUsage') === '1';
  if (scenario !== 'statusbar-cc') {
    return {
      usage: planUsage ? {
        five_hour: { utilization: 42, resets_at: new Date(Date.now() + 3 * 3_600_000).toISOString() },
        seven_day: { utilization: 61, resets_at: new Date(Date.now() + 4 * 86_400_000).toISOString() },
      } : null,
      sessionStatsMap: {},
    };
  }
  return {
    usage: {
      five_hour: { utilization: 42, resets_at: new Date(Date.now() + 3 * 3_600_000).toISOString() },
      seven_day: { utilization: 61, resets_at: new Date(Date.now() + 4 * 86_400_000).toISOString() },
    },
    sessionStatsMap: {
      'wb-1': {
        costUsd: 0.42,
        inputTokens: 48_000,
        outputTokens: 6_200,
        cacheReadTokens: 39_000,
        cacheCreationTokens: 1_200,
        contextTokens: 61_000,
        duration: 2_280,
        apiDuration: 340,
        linesAdded: 120,
        linesRemoved: 34,
      },
    },
  };
}

/** Hand-written channel implementations, backed by the store. */
// Main's session:focus-request, as the workbench's one window receives it.
// session.create fires it for a reused writer (as ipc-handlers.ts createSession
// does); buddy.onFocusSession is how App listens for it.
const focusSessionSubs = new Set<(sessionId: string) => void>();

function handWritten(store: MockStore): Record<string, Record<string, unknown>> {
  // `location` is guarded the same way latencyFromQuery() above guards it —
  // this module has no node-test importer today, but the pattern is load-
  // bearing everywhere else in the workbench and cheap to keep consistent.
  const activeScenario = typeof location === 'undefined'
    ? 'default'
    : new URLSearchParams(location.search).get('scenario') ?? 'default';

  // WHY: the approved short-route preview stores hints in memory only. It never
  // calls the speech engine, modifies transcripts, or touches real user settings.
  const vocabularyState = typeof location === 'undefined' ? activeScenario
    : new URLSearchParams(location.search).get('vocabulary') ?? activeScenario;
  let vocabularyPhrases = vocabularyState === 'empty' ? [] : vocabularyState === 'stress'
    ? Array.from({ length: 1200 }, (_, i) => `Project phrase ${i + 1}`)
    : ['YouCoded', 'Zoë', 'Côte d’Ivoire'];
  const voiceVocabulary = {
    get: async () => delay([...vocabularyPhrases]),
    save: async (phrases: string[]) => {
      await delay(undefined);
      if (store.refuseWrites) throw new Error('Preview save refused');
      vocabularyPhrases = [...phrases];
    },
  };

  // WHY: conversation JSONL is replayed as reducer state, not a live scripted
  // turn (reply-script.pending). This single native review ask needs a mock
  // response so a successful Submit is not falsely reported as expired.
  let visualNativeAskOpen = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('seed') === 'bubbles-questions-native';

  // `?arcade=<state>` overrides the mapping. WHY it needs its own switch: the
  // app's `empty` scenario has NO SESSIONS, so the header — and with it the
  // games button — never renders, making the brand-new-arcade state
  // unreachable through the app scenario alone (measured: the capture missed
  // in all six themes with MISSING "[title='Games']").
  const arcadeOverride = typeof location === 'undefined'
    ? null
    : new URLSearchParams(location.search).get('arcade');
  const arcadeScenario: ArcadeScenario =
    (arcadeOverride === 'empty' || arcadeOverride === 'alone'
      || arcadeOverride === 'degraded' || arcadeOverride === 'default')
      ? arcadeOverride
      : activeScenario === 'empty' ? 'empty'
      : activeScenario === 'stress' ? 'alone'
      : activeScenario === 'refused' ? 'degraded'
      : 'default';

  // Subscriber sets, one per real event the renderer listens for. These are the
  // channels the UI actually re-fetches on — see the WHY on the emits below.
  const subs = {
    created: new Set<(s: any) => void>(),
    destroyed: new Set<(id: string, exitCode: number, focusSessionId?: string | null) => void>(),
    renamed: new Set<(id: string, name: string) => void>(),
    meta: new Set<(id: string, meta: any) => void>(),
    // Scripted replies: transcript/hook subscribers a played reply emits into.
    transcript: new Set<(e: TranscriptEvent) => void>(),
    hook: new Set<(e: any) => void>(),
  };

  // WHY opt-in and wb-2 only: existing practice chats keep their historical default.
  // Replay and live choices use the real shared fact, never a composer/draft mutation.
  const startupPhase = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('nativeStartup');
  const startupBase = { hostId: 'workbench', generation: 1, revision: 1 };
  let startup: NativeStartupState | undefined =
    startupPhase === 'opening' ? { ...startupBase, phase: 'opening' }
    : startupPhase === 'connecting' ? { ...startupBase, phase: 'connecting', attemptId: 'wb-tools-1' }
    : startupPhase === 'failed' ? { ...startupBase, phase: 'failed', attemptId: 'wb-tools-1', cause: 'tools', canContinue: true,
      issues: [{ id: 'wb-reference', label: 'Reference library', error: 'Connection timed out.' }] }
    : startupPhase === 'ready' ? { ...startupBase, phase: 'ready' } : undefined;
  const startupListeners = new Set<(event: SessionLive) => void>();
  const startupEvent = (): SessionLive => ({ sessionId: 'wb-2', kind: 'native-startup', state: startup! });
  const publishStartup = (state: NativeStartupState) => {
    startup = state;
    startupListeners.forEach(cb => cb(startupEvent()));
  };

  /** Applies a mutation only when writes are allowed, so the refused scenario
   *  exercises the components' revert paths rather than silently succeeding.
   *  EVERY {ok}-shaped write goes through this — including defaults.set. A
   *  write that quietly succeeds under `refused` teaches the reviewer the
   *  revert path is fine when it never ran. */
  const write = (mutate: () => void): Promise<{ ok: boolean }> => {
    if (store.refuseWrites) return Promise.resolve({ ok: false });
    mutate();
    return Promise.resolve({ ok: true });
  };

  // Site mode / phase-2 play-through: a typed message gets a scripted answer
  // (`?reply=<name>`, fixtures/replies/). Shared by BOTH send channels —
  // `session.sendInput` (Claude/PTY sessions) and `native.send` (native
  // sessions, e.g. the `site` scenario's embed session) — because App picks
  // the channel by `session.provider`, not by anything the reply machinery
  // cares about; duplicating the lookup+play body per channel would just be
  // two copies to keep in sync.
  // A fixture may hold SEVERAL turns (one `turn_complete` each): the Nth
  // message sent in a session plays the Nth turn, wrapping around at the end.
  // The site's row-1 loop is a three-message skit (Claude declines, the model
  // is switched, Grok answers, the user reacts) — replaying one fixed answer
  // to every message could not film it. One-turn fixtures behave as before.
  const replyCursor = new Map<string, number>();
  // `echoUser`: record the typed message in the transcript, as both Claude Code and the native
  // backend do; the app draws the bubble optimistically and only this echo confirms it.
  const startReply = (sessionId: string, text: string, echoUser = false) => {
    const raw = REPLY_SCRIPTS[`./fixtures/replies/${replyScriptName()}.jsonl`];
    if (!raw) { console.warn(`[workbench] no reply script "${replyScriptName()}"`); return; }
    const turns = splitTurns(parseReplyScript(raw));
    if (turns.length === 0) return;
    const n = replyCursor.get(sessionId) ?? 0;
    // Control bytes (\r, ESC) must not advance the cursor — playReply ignores them
    // (same predicate, so the two can't drift). Note `?autoplay=` spends turn 1
    // through this path too: the first message TYPED into an autoplayed window
    // plays turn 2 — intended for the sync row's phone half.
    if (!isControl(text)) replyCursor.set(sessionId, n + 1);
    // `?replySpeed=<k>` plays the reply k times faster — text AND the pauses between lines.
    // WHY (2026-09-11): the landing loops were 25–33 s, mostly spent watching a scripted reply
    // stream (the inbox reply alone is ~18 s); Destin asked for ~15 s clips "without losing real
    // content". Speeding playback keeps every word; editing the fixtures would change the copy.
    // `location` is guarded like latencyFromQuery()'s: the shim also runs under the unit tests, which have none.
    const speed = (typeof location !== 'undefined' && Number(new URLSearchParams(location.search).get('replySpeed'))) || 1;
    void playReply(sessionId, text, turns[n % turns.length], {
      transcript: (e) => subs.transcript.forEach((f) => f(e)),
      hook: (e) => subs.hook.forEach((f) => f(e)),
      speed,
      echoUser,
    });
  };

  // `?autoplay=<ms>`: play the fixture's first turn into the first seeded session
  // with nothing typed — a message "arriving" (sync row, phone half). The fixture
  // supplies the user bubble via a user_message line.
  if (typeof location !== 'undefined') {
    const ms = Number(new URLSearchParams(location.search).get('autoplay'));
    if (ms > 0) setTimeout(() => { const id = store.getState().sessions[0]?.id; if (id) startReply(id, '(autoplay)'); }, ms);
  }

  // New session id -> the Resume row it was resumed from. App asks for a
  // session's first page of history TWICE: once for every session it knows
  // (App.tsx `for (const s of sessions) loadFirstPage(s.id)`, no locator) and
  // once from the resume path with the row's id — and only the FIRST ask per
  // session id runs. So the locator-less ask must already know the row.
  const resumedFrom = new Map<string, string>();
  // Explicit handoff (?lease=held:<device>): the real pending tab, notices and
  // draft rules run against this. The first wait ends "may have newer
  // messages"; Try again, Continue or a forced takeover then opens the session.
  // No ownership or freshness is proven here — the backend owns that.
  const handoffs = new Map<string, { create?: any; state: any; tries: number }>();
  const handoffRows = new Set<string>();
  const handoffOpen = async (id: string, source: 'confirmed' | 'saved-copy') => {
    const h = handoffs.get(id)!;
    leaseReleased = true;
    const created = await session.create!(h.create);
    h.state = { id, status: 'admitted', source, session: created };
    return h.state;
  };
  const handoff = {
    begin: async (conversationId: string, _provider: string, create?: any) => {
      handoffRows.add(conversationId);
      const id = `wb-handoff-${handoffs.size + 1}`;
      handoffs.set(id, { create, state: { id, status: 'waiting' }, tries: 0 });
      return { id, status: 'waiting' };
    },
    status: async (id: string) => handoffs.get(id)?.state ?? { id, status: 'failed' },
    wait: async (id: string) => {
      const h = handoffs.get(id);
      if (!h) return { id, status: 'failed' };
      await new Promise((r) => setTimeout(r, 5000));
      if (h.state.status !== 'waiting') return h.state;
      if (h.tries === 0) {
        h.state = { id, status: 'incomplete', cause: 'receipt not confirmed', holder: { deviceId: 'wb-holder', device: leaseHolder ?? 'Laptop' } };
        return h.state;
      }
      return handoffOpen(id, 'confirmed');
    },
    retry: async (id: string) => {
      const h = handoffs.get(id)!;
      h.tries++;
      h.state = { id, status: 'waiting' };
      return h.state;
    },
    savedCopy: async (id: string) => handoffOpen(id, 'saved-copy'),
    force: async (id: string) => handoffOpen(id, 'saved-copy'),
    cancel: async (id: string) => { const h = handoffs.get(id); if (h) h.state = { id, status: 'cancelled' }; return h?.state ?? { id, status: 'cancelled' }; },
    setCreateParams: async (id: string, create: any) => { const h = handoffs.get(id)!; h.create = create; return h.state; },
  };
  const session: Ns<'session'> & UntypedSessionWrites = {
    handoff: handoff as any,
    list: async () => store.getState().sessions,
    // The fill (one-core R5-2). The workbench window already holds the conversations it seeded (seed-chat.ts), so a session with no
    // history of its own is answered "you have everything" (a page-less answer starts nothing over); a RESUMED session's saved history
    // (the briefing, a handoff row) comes back as a page, exactly as the old first-page request answered it.
    open: async (req: { sessionId: string; claudeSessionId?: string }) => {
      const page = await detach.requestTranscriptPage!({ sessionId: req.sessionId, claudeSessionId: req.claudeSessionId } as any);
      const facts = { working: false, attention: 'ok' };
      if (page.events.length === 0) return { ok: true as const, epoch: 'workbench', headSeq: 0, resume: 'events' as const, before: [], page: null, after: [], facts };
      return { ok: true as const, epoch: 'workbench', headSeq: 0, resume: 'page' as const, before: [], page, after: [], facts };
    },
    play: () => {},
    onRefill: () => () => {},
    browse: async () => store.getState().past,
    // Welcome back — MOCK_ONLY until the per-install list lands in main.
    reopenList: async () => delay(store.getState().reopen.map((id) => ({ id, skipPermissions: false }))),
    forgetReopen: async (ids: string[]) => {
      store.setState((s) => ({ ...s, reopen: s.reopen.filter((id) => !ids.includes(id)) }));
      return delay({ ok: true });
    },

    create: async (opts) => {
      // `?agyNotice=needed`: refused until the first-use notice is accepted, as main does (agy/manager.ts requireNotice).
      if (opts.provider === 'antigravity' && agyNoticeNeeded()) {
        if (!opts.agyNoticeAccepted) throw new Error(formatAgyError('notice-required', 'The notice about Antigravity chats has not been accepted on this computer.', 'plugin'));
        agyNoticeDone = true;
      }
      // Admission belongs to creation, just like the desktop backend. A race
      // fixture must deny BEFORE it emits a session-created event or adds a row.
      if (opts.resumeSessionId && leaseHolder && !leaseReleased) return { status: 'lease-denied', device: leaseHolder };
      // The same refusals main sends, so `?antigravity=signed-out|not-installed` also shows a start that fails.
      if (opts.provider === 'antigravity' && agyStatus.state === 'signed-out') throw new Error(formatAgyError('auth-required', 'Antigravity says you need to sign in.'));
      if (opts.provider === 'antigravity' && agyStatus.state === 'not-installed') throw new Error(formatAgyError('not-installed', 'Antigravity (agy) is not installed on this computer.'));
      // Deterministic-ish id without Date.now(): the store's length is enough
      // to keep ids unique within a page, and stable across reloads.
      const id = `wb-new-${store.getState().sessions.length + 1}`;
      // A RESUME (App.tsx handleResumeSession passes resumeSessionId) is
      // created under the placeholder title "Resuming..." and renamed by main
      // once Claude Code's first hook reports in. There is no main here, so the
      // pill stayed "Resuming..." and the chat sat behind "Initializing
      // session..." for good. Take the title from the Resume row itself, and
      // send the first hook event App is waiting for (below) — the promo's
      // phone beat takes a session over and has to land in its conversation.
      // Inline conversation cards use the separate UUID-backed fixture index,
      // not wb-past-* ids. They must emit initialization too, or testing a real
      // resume route here strands the screen behind a fake startup failure.
      const ref = opts.resumeSessionId ? resolveFixture(opts.resumeSessionId) : undefined;
      const resumedRow = store.getState().past.find((p) => p.sessionId === opts.resumeSessionId)
        ?? (ref?.status === 'ok' ? { sessionId: ref.id, name: ref.title } : undefined);
      // Mirrors main's session:create: a conversation already open in a tab
      // answers with that tab (`reused`, resume admission) instead of a second copy,
      // and asks the window to select it, as main's focus request does.
      if (resumedRow) {
        const openId = [...resumedFrom].find(([sid, row]) => row === resumedRow.sessionId
          && store.getState().sessions.some((x) => x.id === sid))?.[0];
        const open = openId ? store.getState().sessions.find((x) => x.id === openId) : undefined;
        if (open) {
          // Main also asks the owning window to select it (session:focus-request).
          queueMicrotask(() => focusSessionSubs.forEach((cb) => cb(open.id)));
          return { ...open, reused: true } as any;
        }
      }
      if (resumedRow) resumedFrom.set(id, resumedRow.sessionId);
      const created = {
        id,
        name: resumedRow?.name || opts.name || 'new session',
        // "No folder": main swaps the sentinel for <userData>/No folder; the
        // workbench shows the same shape of path so headers read "No folder".
        cwd: isNoFolderCwd(opts.cwd) ? '/home/destin/.config/YouCoded/No folder' : (opts.cwd || ''),
        permissionMode: opts.skipPermissions ? 'bypass' : 'normal',
        skipPermissions: !!opts.skipPermissions,
        status: 'active',
        createdAt: FIXTURE_BASE,
        provider: opts.provider ?? 'claude',
        harnessId: (opts as any).harnessId,
        model: opts.model,
        ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
      };
      store.setState((s) => ({ ...s, sessions: [...s.sessions, created as any] }));
      // WHY emit: the renderer does not poll. App re-fetches on
      // `on.sessionCreated`; without this the row lands in the store and never
      // on screen, which reads as a bug in the surface under design rather
      // than a hole in the mock. Spec §3.3.
      subs.created.forEach((f) => f(created));
      // "First hook event for a session = Claude is initialized" (App.tsx
      // hookHandler). SessionStart maps to no chat action, so the only effect
      // is lifting the Initializing overlay. Deferred so App has run its
      // sessionCreated handler (SESSION_INIT) before the hook arrives.
      // Every Claude Code session, not only a resumed one (2026-09-26): a brand-new one
      // otherwise sat on "Initializing session…" forever, so no journey could send its
      // first message — the real app lifts it within seconds.
      if (created.provider === 'claude') {
        setTimeout(() => subs.hook.forEach((f) => f({ type: 'SessionStart', sessionId: id, payload: {} })), 50);
      }
      return created;
    },

    // Typed `Promise<boolean>` in useIpc.ts — NOT the {ok} shape the other
    // writes use. A caller treating `false` as success is exactly the bug the
    // type is there to prevent, so it does not go through write().
    destroy: async (sessionId: string) => {
      if (store.refuseWrites) return false;
      store.setState((s) => ({ ...s, sessions: s.sessions.filter((x) => x.id !== sessionId) }));
      // WHY (2026-09-29 one-core R2): the contract's sessionDestroyed callback takes (id, exitCode, focus?);
      // 0 is what App.tsx defaults a missing exitCode to, so listeners see exactly what they did before.
      subs.destroyed.forEach((f) => f(sessionId, 0));
      return true;
    },

    // Claude/PTY sessions only (native sessions use `native.send` below).
    // Control bytes are ignored inside playReply so the PTY-shaped calls App
    // makes for Claude Code sessions ('\r', '\x1b') never start a script.
    canSend: () => true,
    sendInput: (sessionId: string, text: string) => startReply(sessionId, text, true),
    // Your titles for Claude Code's session codes (main/peer-sessions.ts), for the sample messages between sessions.
    peerTitles: async () => ({ 'youcoded-dev-eb': 'Mesh build', 'youcoded-dev-6d': 'Store pages', 'youcoded-dev-41': 'Release notes' }),
    // Workbench has no Claude process: exercise the existing scripted fallback, never pretend a real mod is ready.
    // `?autoFit=busy`: the Claude Code size change is refused because a reply is being written.
    control: async (_sessionId, request) => (request.kind === 'command' && request.command === 'autocompact'
      ? (new URLSearchParams(location.search).get('autoFit') === 'busy' ? { status: 'rejected' as const, message: 'turn-in-flight' } : { status: 'accepted' as const, requestId: 'wb' })
      : { status: 'unavailable' as const }),
    queue: { action: async () => ({ status: 'unavailable' as const }) },
    // No main process here: the screen verdict has no automated writer to gate.
    reportInputBlocked: () => {},
    // Real signature is Promise<boolean> (useIpc.ts/preload.ts), not {ok} —
    // resolvePermission already returns a boolean (false = stale/unknown id).
    respondToPermission: async (requestId: string, decision: any) => {
      if (requestId !== 'native-d4-visual' || !visualNativeAskOpen) return resolvePermission(requestId);
      const behavior = decision?.decision?.behavior;
      const ordered = decision?.decision?.updatedInput?.orderedAnswers;
      // Never claim delivery for malformed/non-answer submissions. This is a
      // dev fixture only; the production broker still validates real request IDs.
      if (behavior !== 'deny' && (behavior !== 'allow' || !Array.isArray(ordered)
          || ordered.length !== 2 || ordered.some((item: any) => !item || typeof item.answer !== 'string'
            || (item.note !== undefined && typeof item.note !== 'string')))) return false;
      visualNativeAskOpen = false;
      const dismissed = behavior === 'deny';
      const lines = dismissed ? [] : ordered.map((item: { answer: string; note?: string }) =>
        `Q: Which color?\nA: ${item.answer}${item.note ? `\nNote from the user: ${item.note}` : ''}`);
      subs.transcript.forEach(f => f({ type: 'tool-result', sessionId: 'wb-2',
        uuid: 'wb-d4-native-result', timestamp: Date.now(),
        data: { toolUseId: 'd4-native-ask',
          toolResult: dismissed
            ? 'The user closed this question without answering and took over. Stop here and wait for their next message.'
            : `The user answered:\n\n${lines.join('\n\n')}`, isError: dismissed } }));
      // This canned answer has no model continuation; settle its fixture turn
      // rather than leaving a never-ending Thinking chip after the real result.
      subs.transcript.forEach(f => f({ type: 'turn-complete', sessionId: 'wb-2',
        uuid: 'wb-d4-native-end', timestamp: Date.now(),
        // WHY no `model: null` (M5): the typed payload is `model?: string`; absent reads as null downstream.
        data: { stopReason: dismissed ? 'question_dismissed' : 'end_turn' } }));
      return true;
    },

    // Reads the live-session meta slice, falling back to a `past` row of the
    // same id, then to empty. `supported: true` always — the desktop refuses
    // nothing here since Task 5, and a workbench that answered false would
    // render every tag control disabled and hide the surfaces being designed.
    getMeta: async (sessionId: string) => {
      const st = store.getState();
      const m = st.meta[sessionId];
      if (m) return { tags: m.tags, note: m.note, supported: true, flags: m.flags };
      const row = st.past.find((p) => p.sessionId === sessionId);
      return {
        tags: row?.tags ?? [],
        note: row?.note ?? '',
        supported: true,
        flags: (row?.flags ?? {}) as Record<string, boolean>,
      };
    },

    setFlag: (sessionId, flag, value) => write(() => {
      store.setState((s) => ({
        ...s,
        meta: mergeMeta(s, sessionId, (m) => ({ ...m, flags: { ...m.flags, [flag]: value } })),
        past: s.past.map((p) => (p.sessionId === sessionId
          ? { ...p, flags: { ...(p.flags ?? {}), [flag]: value } }
          : p)),
      }));
      subs.meta.forEach((f) => f(sessionId, { flag, value }));
    }),

    setTag: (sessionId, tagId, value) => write(() => {
      store.setState((s) => ({
        ...s,
        meta: mergeMeta(s, sessionId, (m) => ({
          ...m,
          tags: value ? [...new Set([...m.tags, tagId])] : m.tags.filter((t) => t !== tagId),
        })),
        past: s.past.map((p) => (p.sessionId === sessionId
          ? {
            ...p,
            tags: value
              ? [...new Set([...(p.tags ?? []), tagId])]
              : (p.tags ?? []).filter((t) => t !== tagId),
          }
          : p)),
      }));
      subs.meta.forEach((f) => f(sessionId, { flag: `tag:${tagId}`, value }));
    }),

    setNote: (sessionId, note) => write(() => {
      store.setState((s) => ({
        ...s,
        meta: mergeMeta(s, sessionId, (m) => ({ ...m, note })),
        past: s.past.map((p) => (p.sessionId === sessionId ? { ...p, note } : p)),
      }));
      subs.meta.forEach((f) => f(sessionId, { note }));
    }),
  };

  // ── Sign in with ChatGPT ───────────────────────────────────────────────────
  // The account state machine (shared/chatgpt-types.ts), pinned by `?chatgpt=`
  // (signed-out | waiting | signed-in | free | blocked; default signed-in on a
  // Plus plan so the model picker shows the plan's models, and `free` for the
  // one-30-day-window plan). Without a pin, Sign in walks
  // signed-out → waiting → signed-in on its own after ~2.5s, which is what a
  // reviewer clicking through the Settings row should see.
  const chatgptPin = chatgptPlanPin();
  const CHATGPT_SIGNED_IN: ChatGptAccountStatus = {
    state: 'signed-in', email: 'destin@example.com', plan: 'plus',
    usage: chatgptUsageFixture(),
  };
  // `?chatgpt=free` — the same signed-in card, but on the plan that reports one
  // 30-day window (see chatgptUsageFixture). This is the only way to see the
  // free plan's single-chip / single-bar screens without a real free account.
  const CHATGPT_SIGNED_IN_FREE: ChatGptAccountStatus = {
    state: 'signed-in', email: 'destin@example.com', plan: 'free',
    usage: chatgptUsageFixture(),
  };
  // `?chatgpt=official` / `reauth`: the official route's signed-in card (no
  // plan name, no bars — it cannot read them) and the one-time "sign in again"
  // a sign-in made the old way shows after the switch.
  let chatgptStatus: ChatGptAccountStatus =
    chatgptPin === 'official' ? { state: 'signed-in', email: 'destin@example.com', plan: '', usage: null, route: 'official' }
    : chatgptPin === 'reauth' ? { state: 'signed-out', reauth: true }
    : chatgptPin === 'signed-out' ? { state: 'signed-out' }
    : chatgptPin === 'expired' ? { state: 'signed-out', expired: true } // card #236
    : chatgptPin === 'waiting' ? { state: 'waiting' }
    : chatgptPin === 'blocked' ? { state: 'blocked', email: 'destin@example.com', reason: 'Your workspace admin has turned off Codex for this account.' }
    : chatgptPin === 'free' ? CHATGPT_SIGNED_IN_FREE
    : CHATGPT_SIGNED_IN;
  let chatgptTimer: ReturnType<typeof setTimeout> | null = null;
  const chatgpt = {
    // The renderer gates the card on `supported === true` (the native.supported
    // pattern; review R1-9) — without this every workbench shot and the
    // acceptance deck would come back cardless for a tooling reason.
    supported: true,
    status: async () => chatgptStatus,
    signIn: async () => {
      if (store.refuseWrites) return false;
      chatgptStatus = { state: 'waiting' };
      if (chatgptTimer) clearTimeout(chatgptTimer);
      // A pinned state stays pinned — a review shot of "waiting" must not
      // resolve itself while the rig is still cutting crops.
      if (!chatgptPin) chatgptTimer = setTimeout(() => { chatgptStatus = CHATGPT_SIGNED_IN; }, 2500);
      return true;
    },
    cancelSignIn: async () => {
      if (chatgptTimer) clearTimeout(chatgptTimer);
      chatgptTimer = null;
      chatgptStatus = { state: 'signed-out' };
      return true;
    },
    signOut: async () => {
      if (store.refuseWrites) return false;
      chatgptStatus = { state: 'signed-out' };
      return true;
    },
  };

  // ── Sign in with OpenRouter ───────────────────────────────────────────────
  // `?openrouterSignIn=waiting|failed` pins the card mid-round-trip. Unpinned,
  // a sign-in "finishes" after 2.5 s and saves a key that verifies, like the
  // real one (design §3.5).
  const openrouterSignInPin = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('openrouterSignIn') : null;
  let openrouterSignIn: { state: 'idle' | 'waiting' | 'failed'; message?: string } =
    openrouterSignInPin === 'waiting' ? { state: 'waiting' }
    : openrouterSignInPin === 'failed' ? { state: 'failed', message: 'Sign-in timed out. Try again when you are ready.' }
    : { state: 'idle' };
  let openrouterSignInTimer: ReturnType<typeof setTimeout> | null = null;
  const openrouter = {
    supported: true,
    status: async () => openrouterSignIn,
    signIn: async () => {
      if (store.refuseWrites) return false;
      openrouterSignIn = { state: 'waiting' };
      if (openrouterSignInTimer) clearTimeout(openrouterSignInTimer);
      if (!openrouterSignInPin) {
        openrouterSignInTimer = setTimeout(() => { openrouterKeySaved = true; openrouterSignIn = { state: 'idle' }; }, 2500);
      }
      return true;
    },
    cancelSignIn: async () => {
      if (openrouterSignInTimer) clearTimeout(openrouterSignInTimer);
      openrouterSignInTimer = null;
      openrouterSignIn = { state: 'idle' };
      return true;
    },
  };

  // ── Claude Code's own sign-in ──────────────────────────────────────────────
  // Pinned by `?claudeCode=` (signed-in | signed-out | apikey | not-installed |
  // unknown). Default signed-in on a Max plan, because that is the ordinary
  // install every other workbench shot assumes — a default of anything else
  // would grey out every Claude row in the model picker for a tooling reason,
  // which is exactly the bug this whole channel exists to fix (2026-09-09).
  const claudeCodePin = typeof location !== 'undefined'
    ? new URLSearchParams(location.search).get('claudeCode')
    : null;
  let claudeCodeStatus: ClaudeAccountStatus =
    claudeCodePin === 'signed-out' ? { state: 'signed-out' }
    : claudeCodePin === 'not-installed' ? { state: 'not-installed' }
    : claudeCodePin === 'unknown' ? { state: 'unknown' }
    : claudeCodePin === 'apikey' ? { state: 'signed-in', apiKey: true }
    // Card #236: a sign-in that has run out (the CLI still says loggedIn; replies fail).
    : claudeCodePin === 'expired' ? { state: 'signed-in', email: 'destin@example.com', plan: 'max', apiKey: false, expiresAt: '2026-11-16T08:29:49.037Z', expired: true }
    : { state: 'signed-in', email: 'destin@example.com', plan: 'max', apiKey: false, expiresAt: '2026-11-23T08:29:49.037Z' };
  // `?signIn=waiting` pins a started sign-in on "finish in your browser"; unpinned it
  // finishes after 2.5 s, like the ChatGPT and OpenRouter fakes above.
  const signInPin = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('signIn') : null;
  let claudeSignInTimer: ReturnType<typeof setTimeout> | null = null;
  // WHY `?signIn=failed` (overnight bug hunt, 2026-12-10): pictures the "Signing in failed." card that main
  // reports when Claude Code's login process exits early — same words as main's SIGN_IN_ENDED_MESSAGE.
  let claudeSignInFailed: string | null = null;
  const claudeCode = { status: async () => (claudeSignInFailed ? { ...claudeCodeStatus, signInFailed: claudeSignInFailed } : claudeCodeStatus),
    // Card #236 (MOCK_ONLY): the first-launch browser sign-in, offered again from the chat and Settings.
    signIn: async () => {
      if (claudeSignInTimer) clearTimeout(claudeSignInTimer);
      claudeSignInFailed = null;
      if (signInPin === 'failed') {
        claudeSignInTimer = setTimeout(() => { claudeSignInFailed = 'Claude Code ended the sign-in before it finished.'; }, 300);
      } else if (signInPin !== 'waiting') {
        claudeSignInTimer = setTimeout(() => { claudeCodeStatus = { state: 'signed-in', email: 'destin@example.com', plan: 'max', apiKey: false, expiresAt: '2026-12-17T08:29:49.037Z' }; }, 2500);
      }
      return true;
    },
    cancelSignIn: async () => { if (claudeSignInTimer) clearTimeout(claudeSignInTimer); claudeSignInTimer = null; return true; },
    // First-run local models (F-5): a short wait, then installed but signed out —
    // what a real install leaves behind before the Claude sign-in.
    install: async () => {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      claudeCodeStatus = { state: 'signed-out' };
      return true;
    },
  };

  // Antigravity's Google sign-in: `?antigravity=signed-out|not-installed|unknown` pins the card; `?signIn=waiting|failed` works as for Claude Code.
  const agyPin = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('antigravity') : null;
  // `?agyInstallHere=0` = a system Google ships no installer for, where YouCoded links Google's install page instead of installing it.
  const agyInstallHere = typeof location === 'undefined' || new URLSearchParams(location.search).get('agyInstallHere') !== '0';
  let agyStatus: AgyAccountStatus = { state: agyPin === 'signed-out' || agyPin === 'not-installed' || agyPin === 'unknown' ? agyPin : 'signed-in', ...(agyInstallHere ? { installHere: true as const } : {}) };
  let agyTimer: ReturnType<typeof setTimeout> | null = null;
  // YouCoded's plugin inside Antigravity: there by default; `?agyPlugin=removed|waiting` pins "removed" and "comes with the first chat".
  const pluginPin = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('agyPlugin') : null;
  let agyPlugin: AgyReporterStatus = { accepted: pluginPin !== 'waiting', installed: pluginPin === null, enabled: pluginPin === null };
  const antigravity = {
    status: async () => agyStatus,
    signIn: async () => {
      if (agyTimer) clearTimeout(agyTimer);
      agyStatus = { state: 'signed-out', signingIn: true };
      if (signInPin === 'failed') agyTimer = setTimeout(() => { agyStatus = { state: 'signed-out', signInFailed: 'Antigravity ended the sign-in before it finished.' }; }, 300);
      else if (signInPin !== 'waiting') agyTimer = setTimeout(() => { agyStatus = { state: 'signed-in' }; }, 2500);
      return true;
    },
    cancelSignIn: async () => { if (agyTimer) clearTimeout(agyTimer); agyTimer = null; agyStatus = { state: 'signed-out' }; return true; },
    signOut: async () => { if (store.refuseWrites) return false; agyStatus = { state: 'signed-out' }; return true; },
    // Google's installer, faked: `?agyInstall=fail` answers with the installer's own words, as main does.
    install: async (_opts?: { noticeAccepted?: boolean }) => {
      await new Promise((r) => setTimeout(r, 1500));
      if (new URLSearchParams(location.search).get('agyInstall') === 'fail') return { success: false, error: 'Fatal: Could not connect to the release server to download the manifest. Please check your internet connection or firewall settings.' };
      agyStatus = { state: 'signed-out', installHere: true };
      return { success: true };
    },
    pluginStatus: async () => agyPlugin,
    installPlugin: async () => { if (store.refuseWrites) return { ok: false as const, reason: 'failed' as const }; agyPlugin = { accepted: true, installed: true, enabled: true }; return { ok: true as const }; },
    removePlugin: async () => { if (store.refuseWrites) return { ok: false as const, reason: 'failed' as const }; agyPlugin = { accepted: true, installed: false, enabled: false }; return { ok: true as const }; },
  };

  // Card #236 (MOCK_ONLY): the app's own connection check. `?online=0` = offline.
  const network = {
    check: async () => ({ online: typeof location === 'undefined' || new URLSearchParams(location.search).get('online') !== '0' }),
  };

  // Web search backends: two rows, neither keyed, as a fresh install has them.
  // `test` accepts any key so the Save path can be walked; `setKey`/`removeKey`
  // flip the row like the real store does.
  const searchKeys = new Set<string>();
  const search = {
    list: async () => [
      { id: 'tavily', label: 'Tavily', hasKey: searchKeys.has('tavily') },
      { id: 'exa', label: 'Exa', hasKey: searchKeys.has('exa') },
    ],
    test: async (_id: string, key: string) => ({ ok: key.trim().length > 8, message: key.trim().length > 8 ? 'Connected.' : 'That key is too short to be valid.' }),
    setKey: async (id: string) => { if (store.refuseWrites) throw new Error('refused'); searchKeys.add(id); return true; },
    removeKey: async (id: string) => { if (store.refuseWrites) throw new Error('refused'); searchKeys.delete(id); return true; },
  };

  // Settings → Performance only appears on a computer with two graphics chips.
  // `?gpus=2` pretends to be one, so the row and its popup can be opened and
  // photographed (`shoot settings/performance`); without it the row stays
  // hidden, exactly as on a one-chip machine.
  const twoGpus = typeof location !== 'undefined' && new URLSearchParams(location.search).get('gpus') === '2';
  let preferPowerSaving = false;
  // Named perfMock: a local `performance` would shadow the browser's own for
  // everything else in this function.
  const perfMock = {
    get: async () => ({
      preferPowerSaving,
      appliedAtLaunch: false,
      multiGpuDetected: twoGpus,
      gpuList: twoGpus ? ['AMD Radeon 8060S (built in)', 'NVIDIA GeForce RTX 4070 Laptop GPU'] : ['AMD Radeon 8060S (built in)'],
    }),
    set: async (value: boolean) => { if (store.refuseWrites) throw new Error('refused'); preferPowerSaving = value; return { ok: true as const }; },
    // `?lighterOffer=1` plays a computer drawing without its graphics chip (the Reduce visual effects offer).
    drawing: async (opts?: { claim?: boolean }) => {
      const withoutGpu = typeof location !== 'undefined' && new URLSearchParams(location.search).get('lighterOffer') === '1';
      return opts?.claim ? { withoutGpu, claimed: withoutGpu } : { withoutGpu };
    },
    onDrawingChanged: (_cb: (state: { withoutGpu: boolean }) => void) => () => {},
  };

  // A key saved through the fake Connect dialog, so the card re-reads as
  // having one — the real registry does the same after setKey.
  let openrouterKeySaved = false;
  // Custom providers (2026-10-20): saved keys and model lists for rows added
  // through the fake Add provider form, so a row reads the way the real one
  // will after a save + check. A key containing "fake" fails the check.
  const addedKeys = new Map<string, string>();
  const addedIds = new Set<string>();
  const added = (p: { id: string }) => addedIds.has(p.id);
  // The real catalog's address rule (shared/endpoint-address.ts), so the fake matches the same way.
  const sameAddress = sameEndpoint;
  let refreshes = 0;
  const providers: Ns<'providers'> = {
    // WHY its own answer (final review M11): the catch-all answers [], which is not this channel's shape (a status, or null when no
    // import has run). Nothing draws it yet; null is what a computer that never imported into Antigravity answers.
    agySkillsStatus: async () => null,
    // The ChatGPT row is keyless: `ready` IS "signed in", derived here so the
    // picker, the Settings row and the runtime selector never disagree.
    list: async () => store.getState().providers.map((p) => {
      // `&&` so a scenario that turns every provider off (no-providers) still wins.
      if (p.type === 'chatgpt') return { ...p, ready: p.ready && chatgptStatus.state === 'signed-in' };
      const pin = openrouterPin();
      if (p.type === 'openrouter' && (pin || openrouterKeySaved)) {
        const hasKey = openrouterKeySaved || pin !== 'none';
        // The stored verdict (connection-trust §3.1) the real registry merges
        // into this row. A key saved through the fake Connect dialog passed
        // the fake check, so it reads verified.
        const health = openrouterKeySaved ? openrouterHealth('verified') : pin ? openrouterHealth(pin) : undefined;
        return { ...p, hasKey, ready: p.ready && hasKey, ...(health ? { health } : {}) };
      }
      // A row added through Add provider: enabled, keyed, and what the real
      // registry will say about its model list (custom-providers U5) — a listed
      // service's count from the catalog, or a list the endpoint gave itself.
      if (added(p)) {
        const key = addedKeys.get(p.id);
        const svc = servicesFixture().find((s) => p.baseUrl && sameAddress(s.baseUrl, p.baseUrl));
        const models = svc ? { count: svc.modelCount, source: 'catalog' as const }
          : key && !key.includes('fake') ? { count: 3, source: 'endpoint' as const } : undefined;
        // The saved check (spec: every provider's Test result is stored, like OpenRouter's),
        // so a refused key still reads refused after Settings is closed and reopened.
        const health = key === undefined ? undefined
          : { verdict: key.includes('fake') ? 'rejected' as const : 'verified' as const, checkedAt: Date.now() - 60_000 };
        return { ...p, enabled: (p as any).enabled !== false, hasKey: key !== undefined, ...(models ? { models } : {}), ...(health ? { health } : {}) };
      }
      return p;
    }),
    // What main answers (agy/manager.ts refreshUsage): a reading while signed in, else what it holds (none here).
    // WHY written out: the catch-all would answer [] — no reading at all.
    refreshAgyUsage: async () => (agyStatus.state === 'signed-in' ? agyUsageFixture() : null),
    // The real reply carries Antigravity's own rows after the others (main/agy/catalog-rows.ts); a few fake ones keep the picker's rows drawable here.
    catalog: async () => [...store.getState().catalog, ...WORKBENCH_AGY_ROWS],
    upsert: async (config: any) => {
      if (store.refuseWrites) throw new Error('refused');
      const id = config.id ?? `pv-${Math.random().toString(36).slice(2, 8)}`;
      addedIds.add(id);
      store.setState((s) => {
        const others = s.providers.filter((p) => p.id !== id);
        // Inception's real models (models.dev, 2026-10-20), so a just-added
        // Inception provider's models show in the picker like any others (U8).
        const inception = config.baseUrl && sameAddress(config.baseUrl, 'https://api.inceptionlabs.ai/v1')
          && !s.catalog.some((c) => c.providerId === id)
          ? ['Mercury 3', 'Mercury 2.5', 'Mercury 2', 'Mercury Edit 2'].map((label) => ({ id: label.toLowerCase().replace(/ /g, '-'), providerId: id, label }))
          : [];
        return { ...s, providers: [...others, { ...config, id, ready: config.enabled !== false }], catalog: [...s.catalog, ...inception] };
      });
      return id;
    },
    remove: async (id: string) => {
      if (store.refuseWrites) throw new Error('refused');
      addedKeys.delete(id);
      store.setState((s) => ({ ...s, providers: s.providers.filter((p) => p.id !== id) }));
      return true;
    },
    // MOCK_ONLY (custom-providers): the services Add provider searches by name.
    services: async () => servicesFixture(),
    // MOCK_ONLY (custom-providers): Refresh model list. The first refresh adds
    // Mercury 3 — the model that started this feature — so the picker shows a
    // search going from "no results" to found. `?refresh=fail` reports
    // OpenRouter unreachable; `?stall=providers.refreshCatalog` holds it.
    refreshCatalog: async () => {
      if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('refresh') === 'fail') {
        return { added: 0, failed: ['OpenRouter'] };
      }
      await new Promise((r) => setTimeout(r, 600));
      refreshes += 1;
      if (refreshes > 1) return { added: 0, failed: [] };
      store.setState((s) => ({ ...s, catalog: [...s.catalog, { id: 'inception/mercury-3', providerId: 'pv-openrouter', label: 'Inception: Mercury 3' }] }));
      return { added: 1, failed: [] };
    },
    // The real Test asks OpenRouter about the key (§3.2). The fake: a candidate
    // key containing "fake" is refused; the saved key answers per `?openrouter=`.
    // A row added through Add provider answers from the key it was saved with.
    test: async (id: string, key?: string) => {
      const added = addedKeys.get(id);
      if (key === undefined && added !== undefined) {
        return added.includes('fake')
          ? { ok: false, verdict: 'rejected' as const, message: 'The API key was rejected — check it and try again.' }
          : { ok: true, verdict: 'verified' as const, message: 'Connected.' };
      }
      const verdict = key !== undefined ? (key.includes('fake') ? 'rejected' : 'verified')
        : openrouterKeySaved ? 'verified' : openrouterHealth(openrouterPin() ?? 'verified')?.verdict ?? 'verified';
      if (verdict === 'rejected') return { ok: false, verdict, message: "OpenRouter didn't accept this key. Check that you copied all of it." };
      if (verdict === 'unchecked') return { ok: false, verdict, message: "OpenRouter couldn't be reached to check the key." };
      return { ok: true, verdict, message: 'Connected.' };
    },
    setKey: async (id: string, key: string) => {
      if (store.refuseWrites) throw new Error('refused');
      if (id === 'pv-openrouter' || id === 'openrouter') openrouterKeySaved = true;
      else addedKeys.set(id, key);
      return true;
    },
  };

  // M5 2a. Real backend since (permissions:* on preload + remote-shim); the fake
  // stays so the workbench has rules to show. Removal matches on
  // (tool, pattern, action) because remember() dedupes exact repeats, so that
  // triple is unique within a project; no rule id is needed.
  const permissions: Ns<'permissions'> = {
    list: async () => store.getState().permissions,
    remove: async (slug, rule) => {
      if (store.refuseWrites) return false;
      let hit = false;
      store.setState((s) => ({
        ...s,
        permissions: s.permissions.map((p) => {
          if (p.slug !== slug) return p;
          const rules = p.rules.filter((r) => {
            const match = r.tool === rule.tool && r.pattern === rule.pattern && r.action === rule.action;
            if (match) hit = true;
            return !match;
          });
          return { ...p, rules };
        }),
      }));
      return hit;
    },
    removeProject: async (slug) => {
      if (store.refuseWrites) return false;
      const hit = store.getState().permissions.some((p) => p.slug === slug);
      store.setState((s) => ({ ...s, permissions: s.permissions.filter((p) => p.slug !== slug) }));
      return hit;
    },
  };

  // One fixture per row state, so a design review sees all three at once.
  // Byte counts are Destin's real 2026-08-26 interruption — a four-file split
  // GGUF stranded at part 3 — so the sheets show realistic numbers rather than
  // round ones that hide formatting bugs. NOTE the app's gb() divides by 1024^3:
  // 79_674_559_677 renders as 74.2 GB, 121_334_654_784 as 113.0 GB.
  // Q-2: per-model settings the panel reads and writes during a workbench session.
  // The STORED record, not just the four editable settings: `models:settings`
  // answers with what main holds for a model, which also carries the dismissed
  // memory warning, whether a save is still waiting for the current reply, and
  // why the model last failed to load. Typed as the narrower shape, the fake
  // could not produce the states the dialog now draws.
  const DEFAULT_MODEL_SETTINGS: StoredModelSettings = {
    contextLength: null, keepLoaded: false, gpuLayers: 'auto', extraFlags: '', memoryWarningDismissed: null,
  };
  const modelSettings: Record<string, StoredModelSettings> = {
    // One model that failed to load, so the red card in its Settings dialog is
    // reachable in the workbench. The text is a real llama-server line, not a
    // paraphrase — the dialog quotes whatever main hands it, and reviewing that
    // card against invented prose would review the wrong thing.
    'Qwen3.5-9B-Q8_0': {
      contextLength: null, keepLoaded: false, gpuLayers: 'auto', extraFlags: '--tempp 0.6',
      memoryWarningDismissed: null,
      lastLoadError: "error: option '--tempp' not recognized in preset 'Qwen3.5-9B-Q8_0'",
    },
  };
  // Card #333: the folders the fake machine reads models from (the app's own, then any added).
  const workbenchFolders: ModelFolderInfo[] = [
    { path: '~/.youcoded/models', name: 'This computer', builtIn: true, connected: true, modelCount: 2, isDownloadTarget: true },
  ];
  const LOCAL_MODELS: InstalledLocalModel[] = [
    {
      id: 'Qwen3.5-9B-Q8_0',
      sizeBytes: 9_527_502_048,
      quant: 'Q8_0', quantDescription: 'Highest quality quantization — near-original output',
      parts: 1, status: 'complete', partsPresent: 1,
      totalSizeBytes: null, repo: null,
    },
    {
      id: 'Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004',
      sizeBytes: 79_674_559_677,
      quant: 'UD-Q4_K_XL', quantDescription: 'Balanced quality and size — recommended',
      parts: 4, status: 'unfinished', partsPresent: 2,
      totalSizeBytes: 121_334_654_784, repo: 'unsloth/Qwen3.8-Flash-Next-GGUF',
    },
    {
      // S-3: a vision-capable family downloaded before the app fetched projectors —
      // the row offers "Add vision (0.9 GB)".
      id: 'gemma-4-E2B-it-Q8_0',
      sizeBytes: 5_048_350_848,
      quant: 'Q8_0', quantDescription: 'Highest quality quantization — near-original output',
      parts: 1, status: 'complete', partsPresent: 1,
      totalSizeBytes: null, repo: 'unsloth/gemma-4-E2B-it-GGUF',
      vision: 'available', visionBytes: 985_654_080,
    },
    {
      // S-3: model + projector already in their own folder — the row wears "Sees images".
      id: 'gemma-4-12b-it-UD-Q4_K_XL',
      sizeBytes: 7_900_000_000,
      quant: 'UD-Q4_K_XL', quantDescription: 'Balanced quality and size — recommended',
      parts: 1, status: 'complete', partsPresent: 1,
      totalSizeBytes: null, repo: 'unsloth/gemma-4-12b-it-GGUF',
      vision: 'ready', visionBytes: 1_050_000_000,
    },
    {
      id: 'Older-Model-UD-Q4_K_XL-00001-of-00002',
      sizeBytes: 4_100_000_000,
      quant: 'UD-Q4_K_XL', quantDescription: 'Balanced quality and size — recommended',
      parts: 2, status: 'untraceable', partsPresent: 1,
      totalSizeBytes: null, repo: null,
    },
  ];

  // A fake progress stream so the MID-RESUME state (spec §4) can be photographed:
  // Resume emits a 'downloading' event at ~70% and then creeps, never finishing.
  const progressListeners = new Set<(p: DownloadProgress) => void>();
  const emitProgress = (p: DownloadProgress) => { for (const cb of progressListeners) cb(p); };
  let fakeTimer: ReturnType<typeof setInterval> | null = null;
  let lastReceived = 0;

  const models: Ns<'models'> = {
    // RuntimeBinding.tsx only calls this for the local-engine provider. The
    // verdict union is checked by the compiler — useIpc.ts:329.
    memoryCheck: async (modelId: string) => (modelId.includes('14b')
      ? {
        // S-2 phrasing: the two numbers the verdict is made of, not a bare adjective.
        verdict: 'tight' as const,
        // Two short lines is the whole budget (round-3 P-18): the numbers, then the consequence.
        headline: '9.5 GB model + 15.6 GB for 128k context, with 8.9 GB already loaded.',
        detail: 'It should still run, just slower.',
      }
      : { verdict: 'ok' as const, headline: '', detail: '' }),

    installed: async () => LOCAL_MODELS,
    // Two recommended cards so the redesigned size line (S-2) and the vision line
    // (Q-3) can be photographed: one text-only model, one that sees images.
    curated: async () => [
      { id: 'qwen35-4b', label: 'Qwen3.5 4B', tier: 'small', hfRepo: 'unsloth/Qwen3.5-4B-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Fast all-rounder for chat and quick questions.' },
      { id: 'gemma4-e4b', label: 'Gemma 4 E4B', tier: 'small', hfRepo: 'unsloth/gemma-4-E4B-it-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Strong small model from Google — sees images.' },
    ],
    quants: async (repo: string) => {
      const vision = /gemma/i.test(repo) ? 985_654_080 : null;
      // Breakdown numbers follow the real formula (layers × kv-heads × head size × 2 bytes ×
      // context) for a 4B-class model at the engine's 32k default, so the label reads true.
      const ctx = 32_768;
      const row = (quant: string, description: string, modelBytes: number, fit: 'fits' | 'tight' | 'too-large', label: string) => ({
        quant, description, files: [`${quant}.gguf`], totalSizeBytes: modelBytes, sha256ByFile: {}, visionBytes: vision,
        fit: { fit, label, breakdown: {
          modelBytes, contextBytes: 1_744_830_464, contextLength: ctx,
          ...(vision ? { visionBytes: vision } : {}),
          // Main attaches this to EVERY non-fits verdict (R8). Without it the
          // fake's "tight" row draws a bubble the real app never draws.
          ...(fit === 'fits' ? {} : { advice: "Lower this model's context length in its Settings to shrink this." }),
          // The machine-side numbers the fit pill's bubble shows: a 32 GB laptop
          // with an 8 GB graphics card. `why` mirrors main's wording per tier.
          memory: {
            needBytes: modelBytes + (vision ?? 0) + 1_744_830_464 + 536_870_912,
            gpuBytes: 8_589_934_592, freeNowBytes: 21_474_836_480, loadedBytes: 0,
            roomBytes: 8_589_934_592, totalBytes: 34_359_738_368,
            why: fit === 'fits'
              ? 'It needs this much and the graphics chip has 8.6 GB to give it, so it runs entirely there.'
              : fit === 'tight'
                ? "It needs more than the graphics chip's 8.6 GB, so the rest runs on the main processor, which is slower."
                : 'It needs more than the 34.4 GB this computer can give it.',
          },
        } },
      });
      const f16 = row('F16', 'Full precision — largest, slowest', 8_050_000_000, 'tight', 'Will be tight — close other apps first');
      // Main sets this whenever it could not fully read a model's header, and
      // the bubble then says "up to" instead of stating a ceiling as a reading
      // (R1-25). One row carries it so the wording can be reviewed on screen.
      (f16.fit.breakdown as Record<string, unknown>).contextBytesIsUpperBound = true;
      return [
        // `?localFit=tight` (first-run local models): a small computer, where the
        // recommended quant is tight — the verdict the Local models row colours.
        localFitTight
          ? row('UD-Q4_K_XL', 'Balanced quality and size — recommended', 2_580_000_000, 'tight', 'Will be tight — close other apps first')
          : row('UD-Q4_K_XL', 'Balanced quality and size — recommended', 2_580_000_000, 'fits', 'Runs fast — fits on your GPU'),
        row('Q8_0', 'Highest quality quantization — near-original output', 4_280_000_000, 'fits', 'Runs fast — fits on your GPU'),
        f16,
      ];
    },
    search: async () => [],
    download: async () => ({ downloadId: 'wb-download-1' }),
    // S-1 (round 2): main only offers a switch it has pre-checked, so the fake succeeds —
    // the engine now reports the new build; the device-check refusal stays a real error
    // path in main but is no longer a featured workbench state (round-1 P-3).
    setBackend: async (backend: string) => {
      currentBackend = backend as typeof currentBackend;
      return engineStatus();
    },
    // Q-2: per-model settings, held in memory for the session.
    settings: async (modelId: string) => ({ ...(modelSettings[modelId] ?? DEFAULT_MODEL_SETTINGS) }),
    setSettings: async (modelId: string, patch: ModelSettingsWrite) => {
      const { dismissMemoryWarning, ...fields } = patch;
      const before = modelSettings[modelId] ?? DEFAULT_MODEL_SETTINGS;
      // The fake stamps the record the way main does, so the workbench shows a
      // dismissal that survives re-opening the picker. The context length it
      // records is this model's own setting, falling back to the engine-wide
      // 32k the fake status reports.
      const memoryWarningDismissed = dismissMemoryWarning === undefined
        ? before.memoryWarningDismissed
        : dismissMemoryWarning
          ? { at: Date.now(), contextLength: fields.contextLength ?? before.contextLength ?? 32_768 }
          : null;
      // WHY both halves (merge of T20 and T23, 2026-09-06): T20 taught the fake to
      // stamp the dismissal, T23 taught it to hold `pendingApply` for four seconds.
      // Neither task saw the other's edit, so keeping only one would silently drop a
      // state the workbench is the only place to review. The VALUE saves at once, the
      // engine picks it up later, and `pendingApply` says so until it does — without
      // the timer the workbench would show "Applies after the current reply" arriving
      // and never clearing, which is the exact staleness the dialog's poll fixes.
      // Only a setting the ENGINE reads can be pending: main stamps `pendingApply`
      // for the four fields it has to restart a model for, never for the dismissed
      // memory warning, which is the app's own bookkeeping. A fake that stamped it
      // for both would show "Applies after the current reply" on a tick that applies
      // instantly — reviewing a state the real app never produces.
      const enginePending = Object.keys(fields).length > 0;
      modelSettings[modelId] = { ...before, ...fields, memoryWarningDismissed };
      if (enginePending) {
        modelSettings[modelId].pendingApply = true;
        setTimeout(() => {
          const cur = modelSettings[modelId];
          if (cur) delete cur.pendingApply;
        }, 4000);
      }
      return { ...modelSettings[modelId] };
    },
    // S-3: after a moment the model "has" its vision file.
    addVision: async (modelId: string) => {
      const m = LOCAL_MODELS.find((x) => x.id === modelId);
      if (m) setTimeout(() => { m.vision = 'ready'; }, 800);
      return { downloadId: 'wb-vision-1' };
    },
    delete: async (_id?: string, _shownFiles?: string[]) => true,
    // Card #333: model folders. Held in memory so the workbench can add, remove and choose the download one.
    folders: async (_probe?: boolean) => workbenchFolders.map((f) => ({ ...f })),
    addFolder: async (path: string) => {
      if (!workbenchFolders.some((f) => f.path === path)) {
        workbenchFolders.push({ path, name: path.split('/').filter(Boolean).pop() ?? path, builtIn: false, connected: true, modelCount: 0, isDownloadTarget: false });
      }
      return workbenchFolders.map((f) => ({ ...f }));
    },
    removeFolder: async (path: string) => {
      const i = workbenchFolders.findIndex((f) => f.path === path && !f.builtIn);
      if (i >= 0) { const [gone] = workbenchFolders.splice(i, 1); if (gone.isDownloadTarget) workbenchFolders[0].isDownloadTarget = true; }
      return workbenchFolders.map((f) => ({ ...f }));
    },
    setDownloadFolder: async (path: string | null) => {
      for (const f of workbenchFolders) f.isDownloadTarget = path === null ? f.builtIn : f.path === path;
      return workbenchFolders.map((f) => ({ ...f }));
    },
    onDownloadProgress: (cb: (p: DownloadProgress) => void) => {
      progressListeners.add(cb);
      return () => { progressListeners.delete(cb); };
    },
    resume: async (modelId: string) => {
      const m = LOCAL_MODELS.find((x) => x.id === modelId);
      if (!m || m.status !== 'unfinished' || !m.repo) throw new Error('Nothing to resume.');
      let received = 85_000_000_000;
      const base = {
        downloadId: 'wb-resume-1', repo: m.repo, quant: m.quant ?? '',
        totalBytes: m.totalSizeBytes ?? 0, parts: m.parts, currentPart: 3,
      };
      if (fakeTimer) clearInterval(fakeTimer);
      lastReceived = received;
      setTimeout(() => emitProgress({ ...base, state: 'downloading', receivedBytes: received }), 300);
      fakeTimer = setInterval(() => {
        received += 1_000_000_000;
        lastReceived = received;
        emitProgress({ ...base, state: 'downloading', receivedBytes: received });
      }, 400);
      return { downloadId: base.downloadId };
    },
    downloadCancel: async (downloadId: string) => {
      if (fakeTimer) { clearInterval(fakeTimer); fakeTimer = null; }
      const m = LOCAL_MODELS[1];
      // Pausing banks the bytes fetched so far — the real models:installed
      // re-reads the directory, so the row must come back at where it STOPPED,
      // not at where it started. Without this the demo pauses at 73% and the
      // row snaps back to 66%, which is the opposite of what resume promises.
      m.sizeBytes = Math.max(m.sizeBytes, lastReceived);
      emitProgress({
        downloadId, repo: m.repo ?? '', quant: m.quant ?? '', state: 'cancelled',
        receivedBytes: m.sizeBytes, totalBytes: m.totalSizeBytes ?? 0, parts: m.parts, currentPart: 3,
      });
      return true;
    },
    // `?localApps=found` (first-run local models, 2026-09-14): two model apps
    // already running, so the connect screen can be seen with results. Every
    // other load keeps the empty answer the Local Models panel was shot with.
    detectEndpoints: async () => (typeof location !== 'undefined' && new URLSearchParams(location.search).get('localApps') === 'found'
      ? [
        { kind: 'ollama' as const, label: 'Ollama (local)', baseUrl: 'http://localhost:11434/v1', modelCount: 3, alreadyAdded: false },
        { kind: 'lmstudio' as const, label: 'LM Studio (local)', baseUrl: 'http://localhost:1234/v1', modelCount: 1, alreadyAdded: false },
      ]
      : []),
  };

  // The local llama.cpp engine card (EngineCard.tsx). Without a hand-written
  // status the catch-all's truthy `[]` reached the card with no fields, and it
  // rendered "Installed undefined · undefined" — which the landing-page loop
  // for the builders row (row8) filmed verbatim on 2026-08-27. Shape:
  // shared/engine-types.ts EngineStatus.
  // Local-engine upgrades (2026-09-05): the `stress` scenario shows the engine RUNNING on an
  // AMD laptop with a ROCm switch on offer — the states the design deck photographs. Every
  // other scenario keeps the quiet stopped card the landing-page loop (row8) films.
  let speed = { speculative: true, compressCache: false };   // the shipped defaults (engine-config.ts)
  let prereqChecks = 0;
  let currentBackend: 'vulkan' | 'rocm' | 'cuda' | 'cpu' | 'metal' = 'vulkan';
  // An engine-wide change that is saved but has not reached the engine yet, and
  // whether a reply is what it is waiting for. Set by setConfig below so the
  // card's two wordings can both be seen; cleared on a timer the way main's
  // bounded wait clears them.
  let configApplyPending = false;
  // The REAL failure text when applying a saved engine setting goes wrong. The
  // card is the only place that failure can be reported — the channel answered
  // "saved" long before the apply ran — so it needs to be reviewable. Under
  // `refused` a switch fails to apply instead of landing.
  let configApplyError: string | null = null;
  const statusListeners = new Set<(s: unknown) => void>();
  // The settings-are-off message has TWO shapes and they look nothing alike: an
  // amber box quoting the machine, and a grey block with two buttons and no
  // quote. `?scenario=refused&reason=none` picks the second, the same way this
  // shim already reads `?arcade=`, `?remote=` and `?firstRun=` — a sub-state
  // switch, not a whole extra scenario.
  const settingsOffReason = typeof location === 'undefined'
    ? null
    : new URLSearchParams(location.search).get('reason');
  const engineStatus = () => ({
    installed: true, installedVersion: 'b10665', pinnedVersion: 'b10665', backend: currentBackend,
    // `refused` runs too — it is the degraded scenario, and the state T23 made
    // visible (an engine running WITHOUT each model's own settings) only exists
    // on a RUNNING engine.
    state: (activeScenario === 'stress' || activeScenario === 'refused' ? 'running' : 'stopped') as 'running' | 'stopped',
    cacheDir: '/home/you/.cache/llama.cpp', contextSize: 32768, port: 8080,
    deviceName: 'AMD Radeon 8060S Graphics',
    loadedModelsBytes: activeScenario === 'stress' ? 9_527_502_048 : 0,
    lastReply: activeScenario === 'stress' ? { promptPerSecond: 383, generatePerSecond: 16.4 } : null,
    backendOptions: currentBackend === 'rocm' ? [] : [{ backend: 'rocm' as const, label: 'Try ROCm (AMD) \u2014 usually slower in real use', state: 'needs-prereqs' as const }],
    speed: { ...speed },
    configApplyPending,
    // `stress` is the scenario with a model loaded and a reply just measured, so
    // it is the one where a queued change really is waiting on a reply; anywhere
    // else the machine is idle and the card says "Applying now…" instead.
    configApplyWaitingForReply: configApplyPending && activeScenario === 'stress',
    configApplyError,
    // `refused` is the workbench's degraded scenario, so it is where the engine
    // runs WITHOUT the file holding each model's own settings — the one state
    // that was invisible before T23. Everywhere else the settings are in force;
    // a stopped engine reports nothing at all, which is what stops the card
    // claiming anything about a run that has not happened.
    ...(activeScenario === 'refused'
      ? {
        modelSettingsInForce: false,
        // `reason=none` is the case where nothing legible came back: the card
        // must then stay non-committal and offer Report bug / Diagnose with
        // Claude rather than invent a cause.
        modelSettingsError: settingsOffReason === 'none'
          ? null
          : "EACCES: permission denied, open '/home/you/.youcoded/engine/models.ini'",
      }
      : activeScenario === 'stress'
        ? { modelSettingsInForce: true, modelSettingsError: null as string | null }
        : {}),
  });
  const engine: Ns<'engine'> = {
    status: async () => engineStatus(),
    models: async () => [],
    install: async () => undefined,
    restart: async () => undefined,
    setContext: async () => undefined,
    // Q-1: first check says what is missing (with this machine's command); "Check again"
    // reports it present, so the flow can be walked end to end in the workbench.
    prereqs: async (backend: string) => {
      prereqChecks += 1;
      return {
        backend: backend as 'rocm', satisfied: prereqChecks > 1, distro: 'Arch Linux',
        command: 'sudo pacman -S --needed rocm-hip-runtime hipblas rocblas',
        docsUrl: 'https://rocm.docs.amd.com/projects/install-on-linux/en/latest/',
        explainer: 'The ROCm engine loads AMD\u2019s ROCm libraries from this computer, and they are not installed yet.',
      };
    },
    // The workbench has no main process and so no PTY — hand back a fixture id
    // so the caller's shape matches the real channel's { sessionId }.
    runInTerminal: async () => ({ sessionId: 'shell-mock' }),
    // Real since 2026-09-05 (engine:set-config). The fake keeps the workbench
    // switches live without a main process; the real channel writes config.json
    // and applies the change once no reply is streaming.
    setConfig: async (patch: { contextSize?: number; speed?: Partial<typeof speed> }) => {
      if (patch?.speed) speed = { ...speed, ...patch.speed };
      // Mirrors main: the value saves at once and the ENGINE picks it up later,
      // so the card's saved-but-not-applied line appears and then goes away.
      configApplyPending = true;
      configApplyError = null;
      setTimeout(() => {
        configApplyPending = false;
        // Under the degraded scenario the apply FAILS, which is the only way to
        // see the line that carries its real message.
        configApplyError = activeScenario === 'refused'
          ? "EACCES: permission denied, open '/home/you/.youcoded/engine/models.ini'"
          : null;
        for (const cb of statusListeners) cb(engineStatus());
      }, 4000);
      return engineStatus();
    },
    onInstallProgress: () => () => {},
    // A REAL registrar now, not a no-op: the card learns that a queued change
    // landed only from a status push, so a stubbed-out subscription would leave
    // the workbench showing the pending line for ever.
    onStatusChanged: (cb: (s: unknown) => void) => {
      statusListeners.add(cb);
      return () => { statusListeners.delete(cb); };
    },
    onModelsChanged: () => () => {},
  };

  // Development: tickets and the contribution workspace (design
  // 2026-09-08-error-states-development). `dev` was in NAMESPACES but had no
  // hand-written impl, so every call fell through to the catch-all and answered
  // `[]` — which is why the approved screens have no working buttons and no
  // outcome states at all. A ticket screen whose Submit resolves to `[]` can
  // never show sent, failed or opened-in-browser.
  //
  // The `refused` scenario drives the FAILURE side of each flow, so the deck can
  // capture it from the toolbar rather than from a bespoke query parameter.
  // Long enough that the setting-up state is a state you can look at, short
  // enough not to stall a capture run.
  const SETUP_MS = 2500;
  // Main-process state in the real thing: setup is not owned by the dialog, so
  // closing it cannot cancel setup and reopening can ask where it got to.
  // `?devCopy=ready`: YouCoded's code is already on this computer from an earlier run — the
  // real app now finds it on disk (dev-tools.ts findManagedWorkspace), so Contribute opens on
  // "ready" with no download.
  const copyReady = typeof location !== 'undefined' && new URLSearchParams(location.search).get('devCopy') === 'ready';
  let setupState: 'idle' | 'running' | 'ready' | 'failed' = copyReady ? 'ready' : 'idle';
  const ticketHold = () => typeof location !== 'undefined' && new URLSearchParams(location.search).get('ticket') === 'hold';
  let setupPath = copyReady ? '/home/destin/YouCoded/Development/youcoded-workspace' : '';
  let setupError = '';
  const devMock = {
    // Real channels (dev:log-tail, dev:diagnostics, dev:summarize-issue,
    // dev:submit-issue in preload.ts) — faked so the workbench has evidence text
    // and a submission result without a log file, a provider or a GitHub token.
    logTail: async (_n?: number) =>
      [
        '[14:22:07] session 7f3a started · model opus-5',
        '[14:22:09] transcript watcher attached',
        '[14:31:44] artifacts: write refused, no modification token',
        '[14:31:44]   at write-authorization.ts:143',
      ].join('\n'),
    diagnostics: async () => 'git 2.47.1 · claude 2.1.94 · ~/.claude writable · marketplace cache warm',
    summarizeIssue: async (input: { description?: string }) => ({
      title: 'Saving an edited file fails after the refresh times out',
      summary: input?.description ?? '',
      flagged_strings: [] as string[],
    }),
    submitIssue: async (a?: { browserOnly?: boolean }) => {
      // `?ticket=hold`: the send never answers, so the "Sending your ticket" state can be
      // photographed (it otherwise flashes past in 0 ms).
      if (ticketHold()) return new Promise<never>(() => {});
      // The attachment route finishes in the browser whatever the scenario — that is
      // the point of it, not a degraded outcome.
      if (a?.browserOnly) {
        return { ok: false as const, needsBrowser: true as const, truncated: false,
          fallbackUrl: 'https://github.com/itsdestin/youcoded/issues/new?title=Settings+text+is+cut+off' };
      }
      // `?network=offline`: what the real send answers with no network — the request's own
      // error, passed through untouched (dev-tools.ts submitIssue's catch). Never a guess.
      if (new URLSearchParams(location.search).get('network') === 'offline') {
        return { ok: false as const, error: 'getaddrinfo ENOTFOUND api.github.com',
          fallbackUrl: 'https://github.com/itsdestin/youcoded/issues/new' };
      }
      return activeScenario === 'refused'
        // A failure the user can act on, and one this flow can actually produce:
        // GitHub refusing the credential. Never a guessed cause.
        ? { ok: false as const, error: 'GitHub did not create the ticket (401): Bad credentials.',
            fallbackUrl: 'https://github.com/itsdestin/youcoded/issues/new' }
        : { ok: true as const, url: 'https://github.com/itsdestin/youcoded/issues/471' };
    },

    // Real since 2026-09-10 (dev-tools.ts's setupManagedWorkspace). Kept fake here
    // because the workbench has no git, no network and no ~/YouCoded — it still
    // needs a setup that "runs" for 2.5s and a status it can answer.
    //
    // The path MATTERS and is not decoration: ~/YouCoded/Development, never
    // ~/YouCoded/Projects. Every folder under Projects becomes a synced space and
    // the transport stages with `git add -A`, so the real code refuses that folder
    // to avoid pushing ~1GB to the user's backup. A fixture that shows the forbidden
    // path teaches the wrong thing to everyone who reads the screen (code review C14).
    // WHY the fixed wait, rather than the latency knob: this clones five
    // repositories and installs their dependencies. It takes MINUTES in reality,
    // and a mock that resolves in 150ms means the setting-up state — progress
    // lines and all — flashes past and is never actually reviewed. That is the
    // exact failure the latency knob exists to prevent, one size too small.
    setupWorkspace: () => {
      setupState = 'running';
      // `?ticket=hold`: setup never finishes, so "Setting up a working copy" can be photographed.
      if (ticketHold()) return new Promise<never>(() => {});
      return new Promise(resolve => setTimeout(() => {
        if (activeScenario === 'refused') {
          setupState = 'failed';
          // WHY git's own words (submit-ticket-5#ST5-9): the practice failure must read like the
          // real one — dev-tools.ts keeps the failing step's last lines — so a picture of the
          // screen shows what a user would actually meet, not a tidied-up sentence.
          setupError = "git exited with code 128 — fatal: unable to access 'https://github.com/itsdestin/youcoded-dev/': Could not resolve host: github.com";
          resolve({ ok: false as const, error: setupError });
        } else {
          setupState = 'ready';
          setupPath = '/home/destin/YouCoded/Development/youcoded-workspace';
          resolve({ ok: true as const, path: setupPath });
        }
      }, SETUP_MS));
    },
    // Real since 2026-09-10 too. WHY a status read rather than a progress stream
    // (Destin, R6-24 2026-09-10):
    // he asked for one line plus "you can close this and setup carries on in the
    // background". That sentence is only true if setup is owned by the main process
    // and the screen can ASK what it is doing when it reopens. A per-step progress
    // feed cannot answer that question — reopening would show nothing.
    setupStatus: async () => ({ state: setupState, path: setupPath, error: setupError }),
    // `?devOpen=fail`: the new conversation can't start — rejected the way Electron rejects a
    // failed IPC call, with a real-world reason (the CLI missing), so the screen's wording is
    // judged against the text a user could really get (submit-ticket-5#ST5-9).
    openSessionIn: async (_a?: { cwd: string; initialInput?: string }) => {
      if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('devOpen') === 'fail') {
        throw new Error("Error invoking remote method 'dev:open-session-in': Error: spawn claude ENOENT");
      }
      return { id: 'wb-dev-session' };
    },
    clearSetupStatus: async () => { if (setupState !== 'running') { setupState = 'idle'; setupPath = ''; setupError = ''; } },
  };

  // Voice prompting (deck 2026-09-05) — NO real backend yet (mock-only.ts).
  // `?voice=<state>` picks the readiness the mic starts in: ready (default),
  // needs-download, downloading, unavailable. The fake "hears" one scripted
  // sentence a word at a time — the same sentence the speech bench used — so
  // the live-words treatment (deck Q-2: a grey tail that settles) and the
  // first-run card (Q-5) can be judged in the workbench without a microphone.
  const voice = createVoiceMock(
    typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('voice'),
  );

  const defaults: Ns<'defaults'> = {
    get: async () => store.getState().defaults,
    // WHY (2026-09-30 one-core R3-1): the real defaults:set answers the saved record (null when it
    // could not write), and the contract now says so; the fake used to answer { ok }.
    set: async (updates) => {
      if (store.refuseWrites) return null;
      store.setState((s) => ({ ...s, defaults: { ...s.defaults, ...updates } }));
      return store.getState().defaults as any;
    },
  };

  let contextPreferences: import('../../../shared/context-preferences').ContextPreferences = { openrouter: 'standard', chatgpt: 'standard' };
  let stepGuard: number | null = null;
  const nativeModes = new Map<string, NativePermissionMode>();
  const nativePermission = {
    getPermissionMode: async (sessionId: string) => nativeModes.get(sessionId) ?? 'ask',
    setPermissionMode: async (sessionId: string, mode: NativePermissionMode) => {
      if (store.refuseWrites) return nativeModes.get(sessionId) ?? 'ask';
      nativeModes.set(sessionId, mode);
      return mode;
    },
  };
  let queuedSends = 0;
  const native: Ns<'native'> = {
    supported: true,
    startupAction: async (sessionId, attemptId, action) => {
      if (store.refuseWrites || sessionId !== 'wb-2' || startup?.phase !== 'failed' || startup.attemptId !== attemptId) return { ok: false };
      const failed = startup;
      if (action === 'continue') {
        publishStartup({ ...startupBase, revision: failed.revision + 1, phase: 'ready', skippedTools: failed.issues.map(issue => issue.id) });
      } else {
        const connecting: NativeStartupState = { ...startupBase, revision: failed.revision + 1, phase: 'connecting', attemptId: `${attemptId}-retry` };
        publishStartup(connecting);
        await delay(null);
        // WHY identity check: a superseded retry must never settle a newer attempt.
        if ((startup as NativeStartupState | undefined) === connecting) publishStartup({ ...startupBase, revision: connecting.revision + 1, phase: 'ready' });
      }
      return { ok: true, state: startup };
    },
    getContextPreferences: async () => ({ ...contextPreferences }),
    setContextPreferences: async (patch) => {
      if (store.refuseWrites) throw new Error('The workbench is refusing writes.');
      contextPreferences = { ...contextPreferences, ...patch };
      return { ...contextPreferences };
    },
    // Permission mode per native session. WHY (2026-09-24): with no entry here the
    // catch-all proxy answered `[]`, which App.tsx reads as 'unknown' — so every
    // native session in the workbench wore a red "PERMISSION UNKNOWN" chip no real
    // session shows (seen in the themes' preview screenshots). A new session starts
    // on 'ask', the preset default (main/harness/preset-registry.ts).
    // getPermissionMode is in preload but not in the renderer's Window type (App.tsx
    // reaches it through `as any`), so it is spread in rather than written here.
    ...nativePermission,
    getStepGuard: async () => stepGuard,
    setStepGuard: async (value: number | null) => {
      if (store.refuseWrites) throw new Error('The workbench is refusing writes.');
      stepGuard = value;
      return stepGuard;
    },
    // Native sessions (no PTY) send through THIS channel, not
    // `session.sendInput` — see native-send.ts / pty-input-gate.ts's
    // `canPtySend`, which refuses provider:'native' outright. The `site`
    // scenario's embed session is native, so without this the landing-page
    // demo's composer looked broken (message accepted, nothing ever answers).
    // Shares startReply with session.sendInput — see that helper's WHY.
    send: async (sessionId: string, text: string, _attachments?: string[]) => {
      if (store.refuseWrites) return { status: 'failed', reason: 'not-live' };
      if (sessionId === 'wb-2' && nativeStartupBlocked(startup)) return { status: 'failed', reason: 'initializing' };
      // `?sendRefused=<reason>`: every send is turned down for that reason, so its notice and the message kept in the box can be seen.
      const refused = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('sendRefused') : null;
      if (refused) return { status: 'failed', reason: refused as 'card-waiting' };
      // `?queueSends=1`: answer as if the assistant were busy, so typed messages
      // wait in the strip above the message box (Send now / Edit / Cancel).
      // WHY a switch: the strip is renderer-local and a restored chat copy
      // deliberately drops it, so it can only be shown by sending while busy.
      if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('queueSends') === '1') {
        return { status: 'queued', queueId: `wb-queued-${++queuedSends}` };
      }
      // WHY echoUser + the delay (2026-10-21, #79): the real native backend records the typed message
      // in its transcript, and that echo is what clears the bubble's `pending` flag. But the app draws
      // its bubble only AFTER this send's answer arrives (submit-outgoing.ts sendToNative), and the
      // answer itself is held back by the workbench's `?latency=`. An echo fired right now landed
      // BEFORE the bubble existed, so it was drawn as its own (fixed-clock, 7:40 AM) message and the
      // bubble drawn after it stayed pending at the tail: every reply sat ABOVE the user's message it
      // answered, and the message showed twice. So the echo (and the reply after it) starts once the
      // answer has been delivered, like a real file watcher noticing the line a moment later.
      setTimeout(() => startReply(sessionId, text, true), getLatency() + 50);
      return { status: 'sent' };
    },
    // /skill-name in a native chat. Only `/review` is refused, the way the real catalog refuses a bare name two plugins share
    // (the `?skillStates=1` fixtures list both), so the "which one did you mean?" question can be raised the way a person raises it.
    invokeSkill: async (_sessionId: string, skill: string) => skill === 'review'
      ? { ok: false as const, reason: 'ambiguous', detail: "Several plugins provide a skill called 'review': alpha-tools:review, beta-tools:review. Use the full name to pick one." }
      : { ok: true as const },
    // Pretend the waiting message was found; the real host decides in main.
    queueRemove: async () => true,
    queueSendNow: async () => true,
    // Model picker (ModelPickerPopup.tsx:304). Real backend rebinds the
    // provider/model on the live session; here it updates the row the status
    // bar and picker read from, so the chip changes on screen. No `subs.*`
    // emit needed — App.tsx:3378 updates its `sessions` state directly from
    // the popup's onNativeModelChanged callback rather than re-listening or
    // re-fetching session.list().
    setBinding: async (sessionId, b) => {
      if (store.refuseWrites) return false;
      store.setState((s) => ({
        ...s,
        sessions: s.sessions.map((x: any) => x.id === sessionId ? { ...x, model: b.modelId, providerId: b.providerId } : x),
      }));
      return true;
    },
    // U11 model-switch popup. `?switchFit=summary` makes every pick ask first
    // (so the popup can be reviewed); `?switchFit=working` also leaves the
    // summary running forever, `?switchFit=error` makes it fail. Default: fits.
    // Card #342: the Context popup's size switch. `?sizeFit=summary` makes a smaller size
    // ask first; `?sizeFit=busy` makes Summarize answer "wait for the reply". Default: fits.
    setContextSize: async (_sessionId: string, _mode: string, summarize?: boolean) => {
      const fit = new URLSearchParams(location.search).get('sizeFit');
      if (fit && !summarize) return { status: 'needs-summary' };
      if (fit === 'busy') return { status: 'failed', reason: 'turn-in-flight' };
      return summarize ? { status: 'changed', summarized: true } : { status: 'changed' };
    },
    // The Effort row (native chats). Real backend saves per chat and republishes the session record;
    // the workbench has no record stream, so the picker keeps its own choice (ModelPickerPopup) and this just answers.
    setEffort: async (_sessionId: string, _effort: string) => ({ status: 'changed' }),
    switchModel: async (sessionId: string, b: { providerId: string; modelId: string }, summarize?: boolean) => {
      const fit = new URLSearchParams(location.search).get('switchFit');
      if (fit && !summarize) return { status: 'needs-summary' };
      if (fit === 'working') return new Promise(() => {});
      if (fit === 'error') return { status: 'failed', reason: 'cannot-fit' };
      if (store.refuseWrites) return { status: 'failed', reason: 'not-live' };
      store.setState((s) => ({
        ...s,
        sessions: s.sessions.map((x: any) => x.id === sessionId ? { ...x, model: b.modelId, providerId: b.providerId } : x),
      }));
      return { status: 'switched' };
    },
    // G-1: the card's Stop just resolves — the gallery fixture stays in its
    // captured state rather than spawning anything real.
    killShell: async (_sessionId: string, _shellId: string) => ({ ok: true }),
    // admin-password (2026-09-26): the fixture stays in its captured state —
    // there is no real sudo/askpass here to actually deliver a password to.
    // `?adminPasswordFail=1` lets a reviewer pin the "ask expired" card state
    // (submit returns false) without needing a real socket to close.
    submitAdminPassword: async (_requestId: string, _password: string) =>
      new URLSearchParams(location.search).get('adminPasswordFail') !== '1',
    // "What the assistant was given": one file's text, read on demand. The real
    // one reads the file and runs the session's own fitter; there is no
    // filesystem here, so the fixtures below stand in — including a genuinely
    // shortened one, because the got/cut comparison is most of what this panel
    // is for and a workbench that only ever shows whole files never renders it.
    sessionContextText: async (_sessionId: string, kind: 'project' | 'user' | 'skill', id?: string) => {
      const fixture = kind === 'project' && id === '/workspace/AGENTS.md'
        ? { path: id, text: '# Workspace\n\n…\n\n[Outlined to fit]', full: '# Workspace\n\nAlways check your work.', truncated: true }
        : kind === 'project' && id === '/workspace/repo/CLAUDE.md'
          ? { path: id, text: '# Project\n\nFollow the task.', full: '# Project\n\nFollow the task.', truncated: false }
          // An Antigravity chat's files (fixtures/agy-session-context.ts): whole, as Antigravity's panel never shows a cut.
          : (kind === 'project' || kind === 'user') && /\/(GEMINI|AGENTS)\.md$/.test(id ?? '')
            ? { path: id!, text: `# ${id!.split('/').slice(-2).join('/')}\n\n- Answer briefly.\n- Ask before deleting anything.`, full: `# ${id!.split('/').slice(-2).join('/')}\n\n- Answer briefly.\n- Ask before deleting anything.`, truncated: false }
          : kind === 'project' ? CONTEXT_TEXT.project
        : kind === 'user' ? CONTEXT_TEXT.user
          : CONTEXT_TEXT.skills[id ?? ''];
      if (!fixture) return { error: 'unreadable' };
      return fixture;
    },
    // The push itself is dispatched straight into the reducer by
    // fixture-loader.ts (the session_context line of a conversation fixture),
    // so nothing here ever fires — this exists to keep the shape identical to
    // preload's, which is what the mock-contract test checks.
    onSessionContext: (_cb: (e: { sessionId: string; context: any }) => void) => () => {},
  };

  // Fix (final review): SpecialistsSection's "Open folder" button reads
  // shell.openPath's resolved value as an error message whenever it's truthy —
  // correct against the real Electron API, which resolves '' on success and an
  // error string on failure (see that component's own comment). With no `shell`
  // entry here at all, the call used to fall through to the catch-all proxy,
  // which resolves every unknown member to `[]` — and `[]` is truthy, so
  // clicking "Open folder" in the workbench always showed an error box with no
  // text. openPath has nothing to do in a browser tab (there is no OS file
  // manager to hand off to), so '' — the real success value — is the honest
  // stand-in. Other shell.* members called from renderer code (openExternal,
  // openChangelog, showItemInFolder) discard their return value at every call
  // site, so the same truthy-[] bug never surfaces for them; left on the
  // catch-all rather than hand-written for no behavioural gain.
  const shell: Ns<'shell'> = {
    openPath: async () => '',
    // WHY nothing opens (small-fixes-1): this used to call window.open, so a practice screen
    // that pressed "Continue in GitHub" (settings/development/bug-report#browser) opened a real
    // github.com sign-in page in the screenshot browser — it took the front of the window, hid
    // the app's tab, and the next screens hung (shoot --check, 2026-10-07; the engine now also
    // closes such pages). The practice app must never reach the internet on its own: the URL is
    // remembered on `window.__workbenchOpenedUrls` for a test or a curious reader, and a line
    // in the console says what would have opened.
    openExternal: async (url: string) => {
      const w = globalThis as unknown as { __workbenchOpenedUrls?: string[] };
      (w.__workbenchOpenedUrls ??= []).push(url);
      console.info(`[workbench] would open ${url} (the practice app opens no outside pages)`);
    },
  };

  // Specialists 1c — roster, model tiers, and the two card actions. Real
  // backend as of Task 8; this is fixture data standing in for a filesystem
  // read + ledger. Tier writes go through `write` so the refused scenario
  // exercises the picker's revert path.
  let tiers = seedDelegatedModels();
  const specialistSubs = new Set<(e: any) => void>();
  const shellSubs = new Set<(e: any) => void>();   // G-1: background command run records
  const specialists = {
    // Task 10: real shape is { definitions, skipped, folders } — the roster
    // hook keys its cache on cwd and the definedBy() provenance line needs
    // `folders.project` to tell a project's own .claude/agents apart from
    // the user's. `skipped` stays empty — none of the seeded fixture rows
    // collide, so there is nothing to demonstrate here yet.
    list: async (opts?: { cwd?: string; ensurePersonalFolder?: boolean }) => ({
      definitions: specialistRoster(),
      skipped: [],
      folders: {
        personal: '/home/destin/.youcoded/specialists',
        claudeUser: '/home/destin/.claude/agents',
        project: opts?.cwd ? `${opts.cwd}/.claude/agents` : undefined,
      },
    }),
    getDelegatedModels: async () => tiers,
    setDelegatedModel: (tier: 'budget' | 'frontier', binding: DelegatedModelsView['budget']) =>
      write(() => {
        // The real backend derives the display label from its catalog; the
        // mock does the same from the seeded one so the row never shows an id.
        const label = binding ? (store.getState().catalog.find(c => c.id === binding.modelId)?.label ?? binding.modelId) : '';
        tiers = { ...tiers, [tier]: binding ? { ...binding, label } : null };
      }),
    // Task 10: notes now ride on the run record (no separate 'note' event
    // kind) — append to the run's `notes` and re-emit the WHOLE run, same
    // shape `interrupt` below already used. The reducer derives the
    // Activity-trail row from `run.notes` itself.
    steer: async (sessionId: string, childId: string, text: string) => {
      const run = RUNS.get(childId);
      if (run) {
        const notes = [...(run.notes ?? []), { text, from: 'user' as const, at: Date.now() }];
        const next = { ...run, notes };
        RUNS.set(childId, next);
        for (const cb of specialistSubs) cb({ kind: 'run', sessionId, run: next });
      }
      return { ok: true };
    },
    interrupt: async (sessionId: string, childId: string) => {
      const run = RUNS.get(childId);
      if (run) {
        const next = { ...run, status: 'interrupted' as const, endedAt: Date.now() };
        RUNS.set(childId, next);
        for (const cb of specialistSubs) cb({ kind: 'run', sessionId, run: next });
      }
      return { ok: true };
    },
  };


  // The attention classifier polls this every second while a turn is in flight
  // and does `raw.split('\n')` (useAttentionClassifier.ts:126,133). The catch-all
  // `[]` has no .split, so the workbench threw once per second — non-fatal, but
  // it buries real errors in the console during a design review, which is the
  // console you are actually reading. An empty STRING is the honest answer:
  // there is no PTY here, so the screen is blank.
  const terminal: Ns<'terminal'> = {
    getScreenText: async () => '',
  };

  // Another routing-shaped gate the `[]` default gets WRONG rather than merely
  // empty: sync-dot-state.ts:38 does `status.spaces.find(...)` behind a
  // `if (!status) return null` guard. `[]` is not null, so it sails past the
  // guard and `[].spaces` is undefined — opening Project View threw
  // "Cannot read properties of undefined (reading 'find')".
  // Shape from sync-spaces/service.ts:420. Sync off is the honest state here:
  // there is no sync engine behind a browser tab.
  //
  // MOCKUP (2026-08-05 project-description design): sync is ENABLED here, with
  // one space per dot state, because the design moves the sync readout into a
  // pill and the only way to judge that is to see every state it must hold —
  // including the two long gray sentences and the red error message, which are
  // the strings a pill is least able to survive. `enabled: false` short-circuits
  // syncDotFor to the same gray for everything (sync-dot-state.ts:62), which
  // would have shown one state and hidden the hard three.
  const descriptions: Record<string, string | null> = {};
  const descriptionFor = (path: string, seeded?: string | null) =>
    path in descriptions ? descriptions[path] : (seeded ?? null);

  const SYNC_NOW = Date.now();
  // A fixed moment for practice LOG lines, which print absolute times (see sync.getLog).
  // "Ago" texts keep using SYNC_NOW: they read the same on every run already.
  const PRACTICE_LOG_CLOCK = Date.UTC(2026, 8, 30, 14, 5, 0);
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
    leaseQuery: async () => leaseHolder && leaseMode !== 'raced' && !leaseReleased
      ? { held: true, device: leaseHolder, self: false, source: 'workbench' } : { held: false },
    leaseTakeover: async () => {
      if (leaseMode === 'timeout' || leaseMode === 'undeliverable') return { outcome: leaseMode };
      leaseReleased = true;
      return { outcome: 'ready' as const };
    },
    leaseForce: async () => { leaseReleased = true; return { ok: true }; },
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

  // Real channel (folders:set-description) — the LOCAL-folder half of the same
  // field, faked here for the same reason, mirroring how
  // folders.rename already writes the nickname that becomes the display name.
  const folders = {
    // Assistant settings → General's default-folder dropdown reads this list
    // (the same one the header's folder switcher shows). The catch-all's `[]`
    // left the dropdown with nothing but "Home directory".
    list: async () => [
      { path: '/home/you', nickname: 'Home', addedAt: 0, exists: true },
      { path: '/home/you/projects/econ-201', nickname: 'Econ 201', addedAt: 0, exists: true },
      { path: '/home/you/projects/thesis', nickname: 'Thesis', addedAt: 0, exists: true },
      { path: '/home/you/code/youcoded', nickname: 'youcoded', addedAt: 0, exists: true },
    ],
    rename: async () => ({ ok: true }),
    // Project switcher → Remove (backlog row 10): the project leaves the fake index too, so
    // the switcher can be seen without it — the real folders-service keeps a synced one off.
    remove: async (path: string) => { removedProjects.add(path); return true; },
    setDescription: async (path: string, description: string) => {
      descriptions[path] = description.trim() || null;
      return { ok: true };
    },
  };

  // Project View's Conversations and Context tabs. Conversations reuse the same
  // seeded past sessions the Resume browser shows, filtered by project, so the
  // two surfaces cannot disagree about what exists.
  // Promo (student=1): the LIVE sessions open in that folder count too, mapped
  // to the past-row shape. Econ 201 then holds two conversations (the "econ
  // midterm brief" past row and the open "econ study guide" tab) while the
  // Resume browser's search for "econ" still matches exactly one row — a
  // second past row in that folder would match by projectPath and break the
  // conversations beat's one-result search.
  const conversationsIn = (projectPath: string) => {
    // WHY (render-cost plan, Task 0 step 2b): in `stress` the FIRST project
    // (artifactProjects()[0], the youcoded repo) holds every past row, so its
    // Conversations tab reaches `?stressRows=` — the size of the freeze the plan
    // fixes. Filtering left it a third of the rows. The rows keep their own
    // sessionIds, so opening one still previews the same conversation the
    // Resume browser shows.
    // WHY this branch skips the `studentSwitch` live-session merge below (fix
    // round 1, review): `&scenario=stress&student=1` is not a combination any
    // scene or sweep uses — stress drives the render-cost sweep, student drives
    // the promo persona — so the two are not meant to combine and this early
    // return never needs to.
    if (activeScenario === 'stress' && projectPath === artifactProjects()[0].path) {
      return store.getState().past.map((p) => ({ ...p, projectPath, projectSlug: projectPath.split('/').pop()! }));
    }
    const past = store.getState().past
      .filter((p) => p.projectPath === projectPath);
    if (!studentSwitch) return past;
    const live = store.getState().sessions
      .filter((x: any) => x.cwd === projectPath && !past.some((p) => p.name === x.name))
      .map((x: any) => ({
        sessionId: x.id, name: x.name, projectSlug: projectPath.split('/').pop()!, projectPath,
        lastModified: Date.now() - 30 * 60_000, size: 2048, provider: x.provider,
      }));
    return [...live, ...past];
  };
  // Files tab (fix round 1, render-cost plan Task 0, implementer concern 3):
  // in `stress` the FIRST project's file listing also reaches `stressRowCount()`
  // rows, same as its Conversations tab above — otherwise Files, search "e"
  // sweeps ~12 fixture files and proves nothing about the flat-results render
  // path at scale (Task 5 of the plan). Every generated name contains "e"
  // ("stress-file-e-N.md") so the one-letter search the sweep types matches
  // every row, not a filtered subset. `discovered: true` (no sidecar versions)
  // matches how `allFiles()`'s DISCOVERED half is shaped — same fixture shape,
  // just generated instead of hand-written.
  const stressFiles = (): ArtifactRecord[] => Array.from({ length: stressRowCount() }, (_, i) => {
    const path = `stress-files/stress-file-e-${i}.md`;
    return {
      id: path, path, kind: 'internal' as const, absolutePath: null,
      lastModified: new Date(SYNC_NOW - i * 60_000).toISOString(),
      status: 'active' as const, versions: [], comments: [], tags: [], discovered: true,
    };
  });
  const filesIn = (projectId: string): ArtifactRecord[] => {
    if (activeScenario === 'stress' && projectId === artifactProjects()[0].path) {
      return [...allFiles(projectId), ...stressFiles()];
    }
    return studentSwitch ? studentAllFiles(projectId) : allFiles(projectId);
  };
  const project = {
    listConversations: async (projectPath: string) => ({
      ok: true,
      conversations: conversationsIn(projectPath),
    }),
    listContext: async (projectPath: string) => ({
      ok: true,
      groups: studentSwitch ? studentContextGroups(projectPath) : contextGroups(projectPath),
    }),
    readContextFile: async (_root: string, absolutePath: string) => ({
      ok: true,
      content: ARTIFACT_CONTENT[absolutePath.split('/').pop() ?? ''] ?? `# ${absolutePath}\n`,
    }),
    writeContextFile: async () => ({ ok: true }),
    repoInfo: async () => ({ ok: true, branch: 'master', dirty: false }),
  };

  // Session references (spec 2026-08-10): the fake IPC pair backing the
  // Preview/Resume cards. The real chatsearch:* backend landed since, so these
  // are fakes over a REAL channel — kept so the tool gallery can show every row
  // state on demand without a live index. resolve() reuses the SAME fixture table the tool-gallery and
  // scenario fixtures reference by uuid, so a card built here shows exactly
  // the state its short id was chosen to demonstrate. read() fabricates a
  // fake transcript tail rather than reading anything real; CS_ERR_READ is
  // the one id wired to fail, so the "transcript unreadable" card state has
  // something to point at.
  // [user, assistant] pairs the fake transcript above cycles through.
  // [user, assistant] — and an optional THIRD entry, the sentence the assistant
  // said BEFORE it went off and ran tools. A turn that has one is emitted as
  // three messages (user, lead-in, answer) with the tool gap recorded on the
  // answer, which is the shape a real transcript actually has: the reader
  // counts an assistant's tool calls toward the gap before its NEXT message
  // (transcript-reader.ts), so a gap almost always sits between two things the
  // assistant said. Without a lead-in every gap here followed a USER message,
  // where the card cannot nest into a bubble — which made a fixed tool-gap
  // render look identical to the broken one (2026-09-10).
  const CHAT_TURNS: [string, string, string?][] = [
    ['the chat jumps to the bottom while I am reading older messages',
     'Reproduced. The scroll container re-pins to the end on every transcript event, not just on a new turn.\n\n```ts\nif (atBottomRef.current) scrollToEnd();\n```\n\nThe flag is read before the new rows are measured, so a tall row lands after the check and the view snaps.',
     'Let me reproduce that before I guess at it.'],
    ['so the fix is to measure after paint?',
     'Yes — move the read into a layout effect that runs after the rows exist, and only re-pin when the user was genuinely within a few pixels of the end.'],
    ['does that break the "new message" jump when I AM at the bottom?',
     'No. That path still fires; it just fires with a correct measurement. I added a test that scrolls up 400px, appends a tall message and asserts the offset did not move.',
     'Checking the other direction now.'],
    ['what about the terminal view, same container?',
     'Different one, and it already measures after paint. I checked the other three scrolling surfaces too — the drawer list and the file view use the shared hook, so they inherit the fix.'],
    ['ok. anything else you noticed while you were in there',
     'One thing worth knowing: the fade at the top and bottom of the list is painted by the scroll container itself, so any surface that adds its own padding loses it. Nothing is broken today; it is just a trap for the next change.',
     'Nothing that changes the fix. One thing worth writing down, though.'],
    ['fine, leave it. run the tests',
     'All 41 in that file pass, plus the new one. Types and lint are clean.'],
  ];
  // The student persona's conversation (`&student=1`, the promo film and site clips). WHY
  // (2026-09-10): the film opens "econ midterm brief" in the Resume preview, and the coding
  // chat above under that title read as a mistake on camera. Same shape as CHAT_TURNS.
  const STUDENT_TURNS: [string, string, string?][] = [
    ['what is on the econ midterm?',
     'Chapters 4 to 7: elasticity, consumer choice, production costs and perfect competition. The syllabus says half the marks are short graphs.',
     'Let me check the syllabus first.'],
    ['which one should I study first',
     'Elasticity. It shows up in the other three chapters, and your problem set 3 answers had the most corrections there.'],
    ['explain elasticity like I have five minutes',
     'It is how much people change what they buy when the price changes. If a small price rise makes sales drop a lot, demand is elastic. If sales barely move, it is inelastic.'],
    ['make me three practice questions',
     'Done — they are in midterm-practice.md, each with a graph to sketch and the answer on the next page.',
     'Pulling the examples from your lecture notes.'],
    ['ask about the demand curve on Thursday',
     'Added to your note for this conversation, so it shows under All Sessions.'],
  ];

  const chatsearch = {
    resolve: async (shortIds: string[]) => ({ ok: true as const, results: shortIds.map(resolveFixture) }),
    read: async (req: { provider: string; id: string; before?: number }) => {
      if (req.id === CS_ERR_READ) return { ok: false as const, error: "EACCES: permission denied, open '/home/destin/YouCoded/Personal/Conversations/claude/transcripts/youcoded/ee0011aa.jsonl'" };
      // 24 fake turns as REAL transcript events — the shape chatsearch:read
      // returns since 2026-09-16, so the preview replays them through the chat
      // reducer exactly as it does a real page. A turn with a third line gets a
      // short sentence, a few tool calls, then the answer, so the preview shows
      // a real tool group (tests/mock-shim.test.ts, transcript fixture).
      //
      // The turns cycle through CHAT_TURNS rather than printing filler. WHY
      // (2026-09-10): a human reads this text to judge whether the preview
      // tells them which conversation it is. The words are invented; nothing
      // here is read off disk.
      const sessionId = `preview:${req.id}`;
      // WHY stress scales TOTAL (fix round 1, render-cost plan Task 0 concern 3):
      // a long conversation needs to exist for the preview's paging to have
      // something real to page through. PAGE stays fixed — SessionPreviewPane.tsx
      // reads one page per `chatsearch:read` call and pages backwards only as
      // the reader scrolls (never "load everything"), so a bigger TOTAL alone
      // does NOT grow the DOM-size sweep's first-load count; it grows `hasMore`
      // depth instead. Recorded honestly in the sweep table, not raised here.
      const TOTAL = activeScenario === 'stress' ? stressRowCount() : 24;
      const PAGE = 10;
      const turnsFor = studentSwitch ? STUDENT_TURNS : CHAT_TURNS;
      const eventsFor = (i: number) => {
        const [ask, answer, lead] = turnsFor[i % turnsFor.length];
        const t = Date.now() - (TOTAL - i) * 60_000;
        const ev = (type: string, n: string, data: Record<string, unknown>) =>
          ({ type, sessionId, uuid: `${req.id}-${i}-${n}`, timestamp: t, data });
        const out = [ev('user-message', 'u', { text: ask })];
        if (lead) {
          out.push(ev('assistant-text', 'l', { text: lead }));
          const tools: [string, Record<string, unknown>, string][] = [
            ['Read', { file_path: '/home/destin/youcoded-dev/youcoded/desktop/src/renderer/components/ChatView.tsx' }, '1  import React from \'react\';'],
            ['Grep', { pattern: 'useStickToBottom', path: 'src/renderer' }, 'src/renderer/components/ChatView.tsx'],
            ['Bash', { command: 'npx vitest run tests/chat-scroll.test.tsx', description: 'Run the scroll tests' }, 'Tests  41 passed (41)'],
          ];
          tools.forEach(([name, input, result], k) => {
            out.push(ev('tool-use', `t${k}`, { toolUseId: `${req.id}-${i}-${k}`, toolName: name, toolInput: input }));
            out.push(ev('tool-result', `r${k}`, { toolUseId: `${req.id}-${i}-${k}`, toolResult: result }));
          });
        }
        out.push(ev('assistant-text', 'a', { text: answer }));
        out.push(ev('turn-complete', 'c', { stopReason: 'end_turn' }));
        return out;
      };
      // `before` is a turn index here; the real reader uses a byte offset.
      // Either way it is opaque to the pane, which only hands it back.
      const end = Math.min(req.before ?? TOTAL, TOTAL);
      const start = Math.max(0, end - PAGE);
      const events = [];
      for (let i = start; i < end; i++) events.push(...eventsFor(i));
      return {
        ok: true as const,
        events,
        cursor: start > 0 ? { path: `wb:${req.id}`, offset: start, sizeAtRead: 0 } : null,
        hasMore: start > 0,
      };
    },
  };

  // Promo switches (dev-only, like ?signedIn=1). `?remote=setup|connected` makes
  // the Settings → Remote Access popup render a real state instead of the
  // catch-all's [] (which reads as "Disabled"); `?lease=held:<device>` makes a
  // resume raise the "active on another device" takeover dialog.
  const remoteSwitch = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('remote') : null;
  const leaseSwitch = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('lease') : null;
  const leaseMode = leaseSwitch?.split(':', 1)[0];
  const leaseHolder = leaseSwitch?.includes(':') ? leaseSwitch.slice(leaseSwitch.indexOf(':') + 1) : null;
  let leaseReleased = false;
  // `&student=1` (scenarios.ts reads the same flag for sessions/past/tags):
  // the student persona also owns Project View, the Session Files drawer and
  // the history of a resumed session below, so a promo scene never shows the
  // YouCoded repo's own files behind a student's conversation.
  const studentSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('student') === '1';
  // `&projects=none`: the project index answers with NO projects, so the
  // Projects screen's first-run explainer (ProjectsEmptyCard) is reachable.
  // WHY a switch and not a scenario: the `empty` scenario has no sessions, so
  // the header — and its Projects button — never renders there (same trap the
  // arcade switch above documents). This composes with any scenario.
  const noProjectsSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('projects') === 'none';
  // `&projects=many` (project switcher, backlog row 10): twelve more plain folders, one of
  // them moved away on disk ("Folder missing"), so a long list and the missing state show.
  const manyProjectsSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('projects') === 'many';
  const MANY_PROJECTS = [
    ['Econ 201', '/home/destin/school/econ-201', 'Problem sets and the midterm study guide.'],
    ['Thesis (old copy)', '/home/destin/Documents/thesis-old', null, true],
    ['Budget 2026', '/home/destin/Documents/budget-2026', null],
    ['Wedding planning', '/home/destin/Documents/wedding', 'Guest list, vendors, the seating chart.'],
    ['Garden', '/home/destin/Documents/garden', null],
    ['Job search', '/home/destin/Documents/job-search', 'Cover letters and the tracker.'],
    ['Photos 2025', '/home/destin/Pictures/2025', null],
    ['Book club', '/home/destin/Documents/book-club', null],
    ['Taxes', '/home/destin/Documents/taxes', null],
    ['Recipes archive', '/home/destin/Documents/recipes-archive', null],
    ['Side project', '/home/destin/code/side-project', 'A tiny weather app.'],
    ['Notes', '/home/destin/Documents/notes', null],
  ] as const;
  const manyProjects = (withCounts: boolean) => MANY_PROJECTS.map(([name, path, description, missing], i) => ({
    id: path, name, path, lastIndexed: '', lastSession: null, contentTypes: [] as ('artifacts' | 'conversations')[],
    stats: { artifactCount: 0 }, description,
    ...(missing ? { missing: true } : {}),
    ...(withCounts && !missing ? { fileCount: (i * 7) % 40, conversationCount: i % 4 } : {}),
  }));
  // Paths "removed" through folders.remove this page load (see `folders` below).
  const removedProjects = new Set<string>();

  // Promo (model beat): the model picker shows ONLY favourites until you type
  // (components/model/ModelPicker.tsx), and it keeps them in localStorage under
  // this key — there is no IPC channel to fake. A fresh headless-Chrome profile
  // has none, so the picker would open on "No favourites yet". Seed four models
  // from four companies the first time this origin boots; a reviewer who
  // un-stars one keeps their change (the key is only written when absent).
  // Keys are `${providerId}:${modelId}` (ModelPicker's choiceKey); the models
  // are rows of fixtures/providers.ts, so they resolve to real catalog entries.
  try {
    const FAV_KEY = 'youcoded-model-favorites';
    if (typeof localStorage !== 'undefined' && localStorage.getItem(FAV_KEY) === null) {
      localStorage.setItem(FAV_KEY, JSON.stringify([
        'pv-openrouter:anthropic/claude-sonnet-4-6',
        'pv-openrouter:deepseek/deepseek-v3.2',
        'pv-openrouter:x-ai/grok-4',
        'pv-openrouter:openai/gpt-5',
      ]));
    }
  } catch { /* storage blocked: the picker just opens on its empty state */ }

  // Shapes: SettingsPanel.tsx RemoteConfig / TailscaleInfo / ClientInfo.
  const remoteClients = remoteSwitch === 'connected'
    ? [{ id: 'c-phone', ip: '100.92.14.9', connectedAt: Date.now() - 600_000 }] : [];
  let remoteConfig = { enabled: true, port: 7842, hasPassword: true, keepAwakeHours: 4, clientCount: remoteClients.length };
  // Ns<'remote'> (Partial<Window['claude']['remote']>) rejects this literal: the real
  // setConfig/setPassword resolve to void, but the mock returns the updated config so
  // a filmed take can show the change take effect without a second round trip.
  const previewState = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('remotePreview') : null;
  const preview = previewState ? createRemoteAccessPreview(previewState) : undefined;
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

  const remote = remoteSwitch || preview || isRemoteMode() ? {
    // MOCK_ONLY: an explicit preview API, never a real transport or host operation.
    ...(preview ? { preview: () => preview } : {}),
    rehydrate,
    getConfig: async () => remoteConfig,
    setConfig: async (updates: Partial<typeof remoteConfig>) => { remoteConfig = { ...remoteConfig, ...updates }; return remoteConfig; },
    setPassword: async () => { remoteConfig = { ...remoteConfig, hasPassword: true }; return remoteConfig; },
    detectTailscale: async () => ({ installed: true, connected: true, ip: '100.92.14.3', hostname: 'destin-laptop', url: 'http://destin-laptop:7842' }),
    getClientCount: async () => remoteClients.length,
    getClientList: async () => remoteClients,
    getStatus: async () => ({ state: 'listening', port: 7842, clientCount: remoteClients.length }),
    onStatus: () => () => {},
    devices: {
      list: async () => remoteClients.map((c, i) => ({ id: c.id, name: i === 0 ? 'My phone' : 'My tablet', online: i === 0, createdAt: 0, lastSeenAt: 0 })),
      rename: async () => true,
      unpair: async () => true,
    },
  } : undefined;

  // Signed OUT is the honest default, and the `[]` catch-all gets it backwards:
  // account.signedIn() returning `[]` is TRUTHY, and account.user() returning
  // `[]` is a truthy object with no `handle` — so HandlePrompt concluded the
  // user had just signed in without a handle and threw a modal over the whole
  // app on every load.
  // `?signedIn=1` flips account.signedIn/user/refresh for filming — the
  // landing page's games scene needs Connect Four past its sign-in wall.
  // Signed OUT stays the default (see above) so the sign-in states themselves
  // stay reviewable.
  const signedInSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('signedIn') === '1';
  // `?handleMissing=1` (with `?signedIn=1`) fakes a just-signed-in account with no
  // handle yet, so `chat/handle-prompt`'s screen entry can open the real
  // HandlePrompt dialog instead of needing `noScreen`.
  const handleMissingSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('handleMissing') === '1';
  const FIXTURE_USER: MarketplaceUser = {
    id: 'workbench:you', login: 'you', avatar_url: '', display_name: 'You',
    handle: handleMissingSwitch ? null : 'you',
  };
  const account: Ns<'account'> = {
    signedIn: async () => signedInSwitch,
    user: async () => (signedInSwitch ? FIXTURE_USER : null),
    // account-context.tsx calls refresh() from a window "focus" listener that
    // attaches as soon as signedIn flips true (confirmed empirically: it fires
    // within seconds of the panel opening, well inside any real recording
    // session). Leaving this on the old `async () => null` silently flipped
    // `signedIn` back to false the first time the recording window regained
    // focus — sabotaging the exact scene Fix 2 exists for. Must mirror the switch.
    refresh: async () => (signedInSwitch ? FIXTURE_USER : null),
  };

  // Multiplayer games (Task 7c). Before this, `social` fell through to the
  // Proxy catch-all entirely — every call resolved `[]`/no-op, and
  // `onPresenceEvent` never invoked its callback, so GameLobby.tsx never left
  // its "Connecting…" spinner. This gives the workbench one scripted friend,
  // "Jake" — already added, already online — so the lobby (and, via
  // GameLobby.tsx's own auto-play effect, an actual game) work without a real
  // account or a real friend on the other end. Gated on signedInSwitch so a
  // signed-out workbench is unaffected: GameLobby.tsx shows SignInScreen
  // before any of this runs, and `presenceConnect` is never called either
  // (usePresence only connects when `useAccount().signedIn` is true, and that
  // reads from `account` above — same switch).
  const jakeNowSec = Math.floor(Date.now() / 1000);
  const JAKE_FRIEND = {
    id: JAKE_ID, display_name: JAKE_USERNAME, handle: 'jake', avatar_url: null,
    last_seen_at: jakeNowSec, created_at: jakeNowSec - 86_400,
  };
  // `?friends=` (games-social redesign, backlog row 11): the friends panel's
  // states. Unset = Jake alone (what the landing page films). `many` = four
  // friends — Jake online, Mira in a game, Sam last seen 3 hours ago, Ada never
  // seen — so every status pill shows at once. `requests` = `many` plus one
  // request each way. `none` = signed in with no friends yet.
  const friendsSwitch = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('friends');
  const friendCard = (id: string, name: string, lastSeen: number | null) => ({
    id, display_name: name, handle: name.toLowerCase(), avatar_url: null,
    last_seen_at: lastSeen, created_at: jakeNowSec - 86_400,
  });
  // `lots` (round 2, GQ-1): twelve friends, so the capped list has to scroll.
  const LOTS = ['Ana', 'Ben', 'Cleo', 'Dev', 'Eli', 'Fay', 'Gus', 'Hana'].map((n, i) => friendCard(n.toLowerCase(), n, jakeNowSec - (i + 1) * 86_400));
  const friendList = !signedInSwitch || friendsSwitch === 'none' ? []
    : friendsSwitch === 'lots'
      ? [JAKE_FRIEND, friendCard(MIRA_ID, 'Mira', jakeNowSec), friendCard('sam', 'Sam', jakeNowSec - 3 * 3600), friendCard('ada', 'Ada', null), ...LOTS]
    : friendsSwitch === 'many' || friendsSwitch === 'requests'
      ? [JAKE_FRIEND, friendCard(MIRA_ID, 'Mira', jakeNowSec), friendCard('sam', 'Sam', jakeNowSec - 3 * 3600), friendCard('ada', 'Ada', null)]
      : [JAKE_FRIEND];
  const presenceUsers = friendsSwitch === 'none' ? []
    : friendsSwitch === 'many' || friendsSwitch === 'requests' || friendsSwitch === 'lots'
      ? [
        { id: JAKE_FRIEND.id, display_name: JAKE_FRIEND.display_name, handle: JAKE_FRIEND.handle, status: 'idle' },
        { id: MIRA_ID, display_name: 'Mira', handle: 'mira', status: 'in-game' },
      ]
      : [{ id: JAKE_FRIEND.id, display_name: JAKE_FRIEND.display_name, handle: JAKE_FRIEND.handle, status: 'idle' }];
  const requestList = friendsSwitch === 'requests'
    ? {
      incoming: [{ id: 'req-zed', from: { id: 'zed', display_name: 'Zed', handle: 'zed', avatar_url: null }, created_at: jakeNowSec }],
      outgoing: [{ id: 'req-lee', to: { id: 'lee', display_name: 'Lee', handle: 'lee', avatar_url: null }, created_at: jakeNowSec }],
    }
    : { incoming: [], outgoing: [] };
  // Holds the onPresenceEvent callbacks the app registers so presenceConnect can push events into them.
  // WHY a set (card #216): usePresence AND the account context (the "signed out by the app" notice) now
  // both subscribe, like the real channel allows; one slot let the second subscriber silence the first.
  type PresenceCb = (ev: { type: string; [k: string]: unknown }) => void;
  const presenceCallbacks = new Set<PresenceCb>();
  const presenceListener = (ev: Parameters<PresenceCb>[0]) => { for (const cb of presenceCallbacks) cb(ev); };
  let presenceLive = false;
  const social: Ns<'social'> = {
    lookupHandle: async () => ({ ok: false, status: 404, message: 'No one has that handle' }),
    sendRequest: async () => ({ ok: false, status: 404, message: 'No one has that handle' }),
    listRequests: async () => ({ ok: true, value: requestList }),
    acceptRequest: async () => ({ ok: true, value: undefined }),
    declineRequest: async () => ({ ok: true, value: undefined }),
    cancelRequest: async () => ({ ok: true, value: undefined }),
    // The only friend that exists in the workbench — Jake, always present so
    // FriendsScreen has something to show even before presence reports him
    // online (mirrors a real friends list, which loads independently of who's
    // currently connected).
    listFriends: async () => ({ ok: true, value: friendList }),
    unfriend: async () => ({ ok: true, value: undefined }),
    block: async () => ({ ok: true, value: undefined }),
    unblock: async () => ({ ok: true, value: undefined }),
    listBlocks: async () => ({ ok: true, value: [] }),
    presenceConnect: async () => {
      // `?network=offline`: a computer with no network never connects (the app's own
      // offline flag comes from workbench-mode.ts; the socket simply stays down).
      if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('network') === 'offline') return { ok: true };
      presenceLive = true;
      // Fire on a tick, not synchronously — usePresence.ts's onPresenceEvent
      // subscription and its presenceConnect() call happen in the same effect
      // (subscription first), but a real IPC round trip always has *some* gap,
      // and DEFAULT_LATENCY_MS-style delay here is what would surface a
      // "connected fires before anyone is listening" bug if one existed.
      setTimeout(() => {
        if (!presenceLive) return; // disconnected again before this fired
        presenceListener({ type: 'connected' });
        // §6.6's degraded case, taken through the REAL path: an `error` frame
        // is what a genuine outage sends, so the picker's "can't reach the game
        // server" line comes from the reducer rather than from a fixture that
        // no server would ever have produced. Solo tiles are untouched (§4.2).
        if (arcadeVersusIsDown(arcadeScenario)) {
          presenceListener({ type: 'error', message: "Can't reach the game server" });
          return;
        }
        presenceListener({ type: 'presence', users: presenceUsers });
      }, 150);
      return { ok: true };
    },
    presenceDisconnect: async () => {
      presenceLive = false;
      // No `code` → the reducer's silent "deliberate teardown" path, matching
      // what a real incognito toggle / sign-out looks like to usePresence.ts.
      presenceListener({ type: 'disconnected' });
      return { ok: true };
    },
    // Challenge/accept round-tripping isn't implemented — GameLobby.tsx's
    // auto-play effect skips straight to a game instead of waiting for a
    // click-through handshake with a bot. A real challenge send still needs
    // to resolve `ok` so `usePresence.challengePlayer` doesn't synthesize a
    // CHALLENGE_FAILED for a button a developer clicks while poking around.
    presenceSend: async (msg?: { type?: string; game?: string; opponent?: string; outcome?: string }) => {
      // A reported match settles (games §6.2). The real server holds the report
      // until BOTH players send a matching one, then pushes the agreed record
      // to each of them; here there is only one player, so the echo stands in
      // for the opponent agreeing. It goes back through the SAME presence
      // listener a real settlement uses, so the workbench exercises the actual
      // reducer path rather than a shortcut.
      //
      // The tick of delay is load-bearing for review: the record legitimately
      // arrives a moment AFTER the result card, and a screenshot taken before
      // it lands is a state real players will also see.
      if (msg?.type === 'game-result' && msg.game) {
        const before = arcadeRecordsFor(arcadeScenario, msg.game).value[0];
        const bump = msg.outcome === 'win' ? 'wins' : msg.outcome === 'loss' ? 'losses' : 'draws';
        setTimeout(() => {
          presenceListener({
            type: 'game-record',
            game: msg.game!,
            opponent: msg.opponent,
            source: 'attested',
            record: before
              ? { ...before, [bump]: (before[bump as 'wins'] ?? 0) + 1 }
              : { opponent_id: msg.opponent, game: msg.game, wins: 0, losses: 0, draws: 0, last_played_at: 0, [bump]: 1 },
          });
        }, 300);
      }
      return { ok: true };
    },
    onPresenceEvent: (cb) => {
      presenceCallbacks.add(cb);
      return () => { presenceCallbacks.delete(cb); };
    },
  };

  // Settings → Appearance shows FAVOURITED themes plus the active one as a
  // fallback (ThemeScreen.tsx:111-117) — the full list lives behind "Browse all
  // themes". With no favourites the panel renders exactly one card, which reads
  // as "only one theme exists" rather than "you have not starred any". Seeding
  // favourites is what actually puts a choice in front of a reviewer.
  //
  // Held in the store so starring/unstarring in the panel behaves like the real
  // thing instead of snapping back on the next read.
  let favouriteThemes = ['midnight', 'dark', 'creme', 'halftone-dimension', 'meadow-mist'];
  const appearance = {
    getFavoriteThemes: async () => [...favouriteThemes],
    favoriteTheme: async (slug: string, favorited: boolean) => {
      favouriteThemes = favorited
        ? [...new Set([...favouriteThemes, slug])]
        : favouriteThemes.filter((s) => s !== slug);
      return [...favouriteThemes];
    },
    // Appearance prefs live in localStorage in the workbench (ThemeProvider
    // already persists there), so the IPC mirror is a no-op rather than a
    // second source of truth that could disagree with it. The one field it does answer is which default
    // this "install" is on (final review F1): the workbench is a new install, so a screen with no theme
    // chosen shows the YouCoded pair whatever keys an earlier run left in this browser.
    get: async () => ({ defaultTheme: 'youcoded' }),
    set: async () => true,
    broadcast: () => {},
    // ThemeProvider subscribes here for cross-window theme changes and applies
    // them LIVE (no reload). The landing page's embed uses that path: its theme
    // swatches call `__workbenchAppearanceSync({ theme })` on the iframe window
    // instead of reloading the app — a reload flashed the poster for a second.
    onSync: (cb: (prefs: unknown) => void) => { appearanceSyncSubs.add(cb); return () => { appearanceSyncSubs.delete(cb); }; },
  };
  const appearanceSyncSubs = new Set<(prefs: unknown) => void>();
  if (typeof window !== 'undefined') {
    (window as any).__workbenchAppearanceSync = (prefs: unknown) => { appearanceSyncSubs.forEach((f) => f(prefs)); return appearanceSyncSubs.size; };
  }

  // Project View and the artifact panel. Without these both render as empty
  // shells — the catch-all's `[]` is not `{ ok, projects }`, so every consumer
  // bails on the `res?.ok` guard and shows nothing. An empty surface is not a
  // reviewable mockup, which is the whole point of the workbench.
  // Bodies written by the artifact editor this session. Memory only, cleared by
  // a reload — the Workbench has no disk and must not pretend otherwise.
  const EDITED_ARTIFACTS = new Map<string, string>();
  const EDITED_MTIME = new Map<string, number>();

  // ── Remote access batch 3 mockups (questions deck 2026-09-10) ──
  // `?connection=remote&remoteFiles=refused` reproduces what a phone gets TODAY:
  // every file channel is refused by the host, the shim rejects, and one toast
  // names the feature. It is the "Before" of the file-reading deck, staged here
  // because master's workbench has no remote mode to shoot it in. Everything
  // else under `?connection=remote` is the "After": lists resolve, previews open,
  // and a file over the phone's preview ceiling answers too-large with its size.
  const remoteFilesSwitch = typeof location !== 'undefined'
    ? new URLSearchParams(location.search).get('remoteFiles') : null;
  const refuseAsToday = (channel: string): Promise<never> => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(REMOTE_UNSUPPORTED_EVENT, {
        detail: { channel, feature: remoteFeatureName(channel), message: remoteUnsupportedMessage(channel) },
      }));
    }
    return Promise.reject(new Error(`remote-unsupported: ${channel}`));
  };
  const filesRefused = () => remoteFilesSwitch === 'refused';
  // `&filesLocked=1`: Project Files gets a folder that refuses to open (see
  // listFolder) — the only way to reach that error without a real disk.
  const lockedSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('filesLocked') === '1';
  // Pretend files on disk beside fixture rows, for card #40's nearby search:
  // one only there (a short path opens it), and `summary.md` in two folders
  // (the "more than one folder" note). Nothing lists them; only a tap finds them.
  const NEARBY_DISK_FILES = [
    '/tmp/youcoded-scratch/latency-chart-before.png',
    '/tmp/youcoded-scratch/summary.md',
    '/home/you/Projects/community-garden/summary.md',
  ];
  // A file only a phone would balk at: 24 MB is over the 10 MB image/PDF ceiling
  // but well under the desktop's 50 MB, so the same row previews fine at the
  // desk and shows the too-large card on the phone. Appended to the lists only in
  // remote mode so every desktop deck keeps its measured 9 rows.
  const REMOTE_BIG_PDF = {
    id: 'a-annual-report-pdf', path: 'docs/reports/annual-report.pdf', kind: 'internal' as const,
    absolutePath: null, lastModified: Date.now() - 3 * 3600_000, status: 'active' as const,
    versions: [{ id: 'wb-1', kind: 'create', at: Date.now() - 3 * 3600_000 }], comments: [], tags: [],
  };
  const REMOTE_BIG_PDF_BYTES = 24 * 1024 * 1024;
  const withRemoteRows = <T extends { id: string }>(rows: T[]): T[] =>
    isRemoteMode() ? [...rows, REMOTE_BIG_PDF as unknown as T] : rows;

  const artifacts = {
    listProjectsIndex: async (opts?: { withCounts?: boolean }) => ({
      ok: true,
      // MOCKUP: descriptions edited in-session override the seeded ones, so the
      // inline editor behaves like the real thing instead of snapping back.
      projects: noProjectsSwitch ? [] : (studentSwitch
        ? (opts?.withCounts ? studentProjectsWithCounts((path) => conversationsIn(path).length) : studentProjects())
        : [...(opts?.withCounts ? projectsWithCounts() : artifactProjects()), ...(manyProjectsSwitch ? manyProjects(!!opts?.withCounts) : [])])
        .filter((p) => !removedProjects.has(p.path))
        .map((p) => ({ ...p, description: descriptionFor(p.path, p.description) })),
    }),
    // Student mode: every session's drawer lists the Econ 201 session's files
    // (fixtures/artifacts.ts studentSessionFiles — why every session is there).
    listSession: async (sessionId: string) => {
      if (filesRefused()) return refuseAsToday('artifacts:list-session');
      return { ok: true, artifacts: withRemoteRows(studentSwitch ? studentSessionFiles() : sessionArtifacts(sessionId)) };
    },
    listProject: async (projectId: string) => ({
      ok: true, artifacts: filesIn(projectId),
    }),
    listAllFiles: async (projectId: string) => {
      if (filesRefused()) return refuseAsToday('artifacts:list-all-files');
      return { ok: true, files: withRemoteRows(filesIn(projectId)), truncated: false };
    },
    // artifacts:list-folder — one folder, a page at a time, carved from the
    // fixture rows by the same helper the renderer tests use
    // (shared/artifacts/folder-page.ts), because the workbench has no disk.
    // `&filesLocked=1` adds a folder the "system" refuses to open, so the
    // permission error can be reached and captured.
    listFolder: async (projectId: string, relDir: string, opts?: { sort?: 'name' | 'recent'; offset?: number; limit?: number; snapshot?: string; namesOnly?: boolean }) => {
      if (filesRefused()) return refuseAsToday('artifacts:list-folder');
      const dir = relDir.replace(/^\/+|\/+$/g, '');
      if (lockedSwitch && dir === 'Locked') return { ok: false, error: 'permission-denied' };
      const page = folderPageFromRecords(withRemoteRows(filesIn(projectId)), dir, opts);
      if (lockedSwitch && !dir && page.ok && !page.hasMore) {
        page.folders = [...page.folders, { name: 'Locked', path: 'Locked', samples: [] }]
          .sort((x, y) => x.name.localeCompare(y.name));
        page.total += 1;
      }
      return page;
    },
    // artifacts:resolve-path — one tapped chat path. Same answer shapes as the
    // real lookup (read-service.ts resolveArtifactPath): the fixture row whose
    // FULL path is exactly the tapped one, else outside-project / not-found
    // decided from the strings (the workbench has no disk to look at).
    resolvePath: async (projectRoot: string, filePath: string, sessionId?: string) => {
      if (filesRefused()) return refuseAsToday('artifacts:resolve-path');
      const root = projectRoot.replace(/\/+$/, '');
      const abs = filePath.startsWith('/') ? filePath : `${root}/${filePath.replace(/^\.\//, '')}`;
      const rows = filesIn(projectRoot);
      const hit = rows.find((r) => (r.kind === 'internal' ? `${root}/${r.path}` : r.absolutePath) === abs);
      if (hit) return { ok: true, artifact: hit };
      // A pretend on-disk file beside a fixture row (card #40). The real host
      // answers outside-project here and the renderer records it; the workbench
      // has no recorder, so it answers the record directly — same open, same note.
      if (NEARBY_DISK_FILES.includes(abs)) {
        return { ok: true, artifact: { id: `nearby:${abs}`, path: abs.split('/').pop()!, kind: 'external', absolutePath: abs,
          lastModified: new Date().toISOString(), status: 'active', versions: [], comments: [], tags: [] } };
      }
      if (!abs.startsWith(`${root}/`)) return { ok: false, error: 'outside-project' };
      // Card #40's nearby search: the short path placed beside each fixture
      // row's folder, kept where the pretend disk has a file.
      if (!sessionId || filePath.startsWith('/')) return { ok: false, error: 'not-found' };
      const segs = filePath.replace(/^\.\//, '').split('/');
      const dirs = new Set(rows.map((r) => r.absolutePath?.split('/').slice(0, -1).join('/')).filter((d): d is string => !!d));
      const want = segs.slice(0, -1).join('/');
      const elsewhere = [...dirs]
        .filter((d) => !want || d.endsWith(`/${want}`))
        .map((d) => `${want ? d.slice(0, -want.length - 1) : d}/${segs.join('/')}`)
        .filter((c) => NEARBY_DISK_FILES.includes(c));
      return { ok: false, error: 'not-found', searchedNearby: true, ...(elsewhere.length ? { elsewhere } : {}) };
    },
    // Batch 3, Q-7 (yes): save a copy to the phone. The real channel
    // (remote-download.ts) mints a short-lived link on the host and the shim
    // opens it; here it only records the ask, because a workbench has no bytes
    // to hand over. Same answer shape as the real one: { ok, url, name, sizeBytes }.
    download: async (absolutePath: string) => {
      console.log('[workbench] artifacts.download', absolutePath);
      const name = absolutePath.split('/').pop() ?? absolutePath;
      return { ok: true, url: `http://workbench.invalid/download/token/${encodeURIComponent(name)}`, name, sizeBytes: 0 };
    },
    get: async (_projectRoot: string, artifactId: string, opts?: { full?: boolean }) => {
      if (filesRefused()) return refuseAsToday('artifacts:get');
      // An in-session edit wins over the seeded body. Without this the artifact
      // editor was a dead end in the Workbench: Save had no handler at all, so
      // the panel snapped back to the fixture and the whole edit-a-file story
      // could not be shown, let alone recorded.
      const edited = EDITED_ARTIFACTS.get(artifactId);
      if (edited !== undefined) {
        return { ok: true, content: edited, orphan: false, binary: false,
                 truncated: false, sizeBytes: edited.length, mtimeMs: EDITED_MTIME.get(artifactId) ?? 1 };
      }
      const content = ARTIFACT_CONTENT[artifactId];
      const asBinary = BINARY_FIXTURES[artifactId];
      if (asBinary !== undefined) {
        return { ok: true, content: null, orphan: false, binary: true,
                 truncated: false, sizeBytes: asBinary, mtimeMs: 1 };
      }
      if (content === undefined) {
        // Honest miss rather than a fabricated body: the reader renders its
        // own missing-file state, which is a state worth being able to see.
        // orphan:true matches the real handler's not-found shape — without it
        // the tri-state read lifecycle would classify this as a resolved read
        // with no content (blank pane) instead of "no longer on disk".
        return { ok: true, content: null, orphan: true, binary: false, sizeBytes: 0 };
      }
      // Over-cap fixtures: report a pretend on-disk size far larger than the
      // body we serve, so the partial-view banner and the handoff states are
      // reachable in the Workbench without a real 8 MB file (spec §5).
      // `full` opts into a BIGGER read, not an unbounded one — main refuses it
      // above FULL_READ_MAX_BYTES, so the mock has to refuse it too or the
      // Workbench would show a state the real backend can never produce.
      const fake = OVERSIZE_FIXTURES[artifactId];
      // On a phone the host does not send a prefix of a big text file — it answers
      // too-large with the real size, and the phone offers Download (Q-6, Q-8).
      if (isRemoteMode() && (fake ?? content.length) > REMOTE_TEXT_PREVIEW_MAX_BYTES) {
        return { ok: false, error: 'too-large', sizeBytes: fake ?? content.length, limitBytes: REMOTE_TEXT_PREVIEW_MAX_BYTES };
      }
      const grantFull = opts?.full === true && fake !== undefined && fake <= FULL_READ_MAX_BYTES;
      if (fake !== undefined && !grantFull) {
        return {
          ok: true, content: content.slice(0, content.lastIndexOf('\n', 400) + 1), orphan: false, binary: false,
          truncated: true, sizeBytes: fake, mtimeMs: 1,
        };
      }
      return {
        ok: true, content, orphan: false, binary: false, truncated: false,
        sizeBytes: fake ?? content.length, mtimeMs: 1,
      };
    },
    // Real handler shape (ipc-handlers.ts artifacts:save): { ok, mtimeMs } or a
    // conflict/refusal. The mock only ever succeeds — there is no second writer
    // in a Workbench, so a stale-mtime conflict is a state it cannot honestly
    // produce, and faking one would put a scary dialog in a recorded demo.
    save: async (
      _projectRoot: string, _projectId: string, _projectName: string,
      artifactId: string, content: string,
    ) => {
      const mtimeMs = Date.now();
      EDITED_ARTIFACTS.set(artifactId, content);
      EDITED_MTIME.set(artifactId, mtimeMs);
      return { ok: true, mtimeMs };
    },
    // Nothing is missing from disk here — every fixture "exists" by construction.
    checkExistence: async () => ({ ok: true, missingIds: [] as string[] }),
    // Image bytes for ArtifactThumbnail / ImageView. Real handler shape
    // (read-binary-access.ts): { ok, base64, mime } or { ok:false, reason }.
    // Every image path gets the same sample PNG — the workbench reviews the
    // CARD, not the picture. Non-images get an honest refusal so the glyph
    // fallback stays reviewable.
    readBinary: async (absolutePath: string) => {
      if (filesRefused()) return refuseAsToday('artifacts:read-binary');
      const ext = absolutePath.split('.').pop()?.toLowerCase() ?? '';
      // The 24 MB report: over the phone's image/PDF ceiling, so the phone gets
      // the too-large card with a Download button instead of a frozen tab.
      if (isRemoteMode() && absolutePath.endsWith(REMOTE_BIG_PDF.path) && REMOTE_BIG_PDF_BYTES > REMOTE_BINARY_PREVIEW_MAX_BYTES) {
        return { ok: false, error: 'too-large', sizeBytes: REMOTE_BIG_PDF_BYTES, limitBytes: REMOTE_BINARY_PREVIEW_MAX_BYTES };
      }
      // SVG is a vector source with no native resolution — the one format whose
      // magnified detail should stay perfectly sharp. Served as its own fixture
      // so that path is reviewable at all (it used to fall through to a refusal).
      if (ext === 'svg') {
        return { ok: true, base64: btoa(SAMPLE_SVG), mime: 'image/svg+xml' };
      }
      if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif'].includes(ext)) {
        // The 96x64 sample is smaller than the 180px magnifier lens, which
        // suppresses itself on tiny sources — so it cannot review the zoom at
        // all. Chart/screenshot paths get a generated 1600x1000 pattern with 7px
        // text instead; everything else keeps the small sample, so the existing
        // thumbnail surfaces look exactly as they did.
        const name = absolutePath.split('/').pop()?.toLowerCase() ?? '';
        if (/chart|screenshot/.test(name)) {
          const detailed = makeDetailPngBase64();
          if (detailed) return { ok: true, base64: detailed, mime: 'image/png' };
        }
        return { ok: true, base64: SAMPLE_PNG_BASE64, mime: 'image/png' };
      }
      // Promo: the site session's spreadsheet. `window.__workbenchSheet = 'after'`
      // (set by the recording scene once the assistant's Edit card completes)
      // swaps in the sorted workbook; the viewer re-reads when its file is
      // re-opened, and the video cuts across that re-open.
      if (ext === 'xlsx') {
        // Doc comments mockup: a two-tab workbook, so cell comments can name
        // their sheet (fixtures/sheets/make-by-rep.mjs).
        if (absolutePath.endsWith('q3-sales-by-rep.xlsx')) {
          return { ok: true, base64: SHEET_BY_REP, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
        }
        const after = (globalThis as any).__workbenchSheet === 'after';
        return { ok: true, base64: after ? SHEET_AFTER : SHEET_BEFORE,
                 mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
      }
      // Doc comments mockup: a real Word document with real Word comments
      // (fixtures/docs/make.mjs), for DocxView's highlights and comment pane.
      if (absolutePath.endsWith('launch-brief.docx')) {
        return { ok: true, base64: DOC_LAUNCH_BRIEF,
                 mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
      }
      // Office (design stage): the fixture documents live on the editor add-on's
      // origin, so the quick preview reads the same bytes the editor opens.
      if (ext === 'docx' || ext === 'pptx') {
        try {
          const name = absolutePath.split('/').pop() ?? '';
          const buf = new Uint8Array(await (await fetch(officeSampleUrl(OFFICE_EDITOR_ORIGIN, name))).arrayBuffer());
          let bin = '';
          for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          return { ok: true, base64: btoa(bin), mime: 'application/octet-stream' };
        } catch { return { ok: false, reason: 'not-an-image' }; }
      }
      if (ext === 'pdf') {
        const pdf = makeSamplePdfBase64();
        if (pdf) return { ok: true, base64: pdf, mime: 'application/pdf' };
      }
      return { ok: false, reason: 'not-an-image' };
    },
    searchContent: async (_root: string, query: string) => ({
      ok: true,
      matches: Object.entries(ARTIFACT_CONTENT)
        .filter(([, body]) => body.toLowerCase().includes(query.toLowerCase()))
        .map(([id]) => ({ artifactId: id })),
    }),
    watchProject: async () => ({ ok: true }),
    unwatchProject: async () => ({ ok: true }),
  };

  // MUST be hand-written, and this is the sharpest example of why the []
  // catch-all default is a compromise rather than a solution: App.tsx:458 does
  // `resolve(!!(state && state.currentStep !== 'COMPLETE'))`. A stubbed `[]` is
  // truthy and `[].currentStep` is undefined, so the app concluded it WAS a
  // first run and routed to the onboarding wizard — which then crashed on
  // `prerequisites.some(...)`. Any channel that gates app-level routing has to
  // return a real shape; the catch-all can only ever be right about SHAPE, not
  // MEANING. Shape from shared/first-run-types.ts.
  // `?firstRun=<STEP>` renders the onboarding wizard at that step (e.g.
  // DETECT_PREREQUISITES, INSTALL_PREREQUISITES, AUTHENTICATE,
  // LAUNCH_WIZARD). WHY: the wizard is the first thing a new user
  // sees and, until 2026-08-25, the only surface no review rig could reach —
  // the mock always answered COMPLETE, so App routed straight past it.
  const firstRunStep = (typeof location !== 'undefined' && new URLSearchParams(location.search).get('firstRun')) || 'COMPLETE';
  // `?guide=tour` stands in for "the wizard just finished on this install":
  // it owes the tour and arms tips, exactly what App's first-run hand-off
  // writes. `?guide=tips` arms tips alone and forgets which were read, so a
  // trigger fires again. (The real app sets these flags from FirstRunView's
  // hand-off; the workbench routes past the wizard, so nothing else would.)
  // `?guide=tip:<id>` fires that one tip a moment after boot, so a tip can be
  // photographed without walking to its real moment.
  // With no flag the tour debt is CLEARED: the workbench routes past the wizard,
  // so the only way the flag exists here is a previous `?guide=tour` load in
  // the same browser profile, and a review shot taken after one came back with
  // the tour over the surface it meant to photograph (2026-09-10).
  const guideFlag = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('guide') : null;
  // `?layout=default|floating|float` seeds the user's own Layout choice (Settings → Appearance: Framed, Floating bars,
  // Minimalist) before the app boots, so one theme can be photographed in each layout (phone-page-surface review, 2026-12-14).
  // With no flag the choice is cleared, as the guide flag above is, so a shot never inherits the last one.
  const layoutFlag = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('layout') : null;
  if (typeof localStorage !== 'undefined') {
    try {
      if (layoutFlag === 'default' || layoutFlag === 'floating' || layoutFlag === 'float') localStorage.setItem('youcoded-look-overrides', JSON.stringify({ chromeStyle: layoutFlag }));
      else localStorage.removeItem('youcoded-look-overrides');
    } catch { /* benign: a blocked storage just leaves the theme's own layout */ }
  }
  if (typeof localStorage !== 'undefined') {
    try {
      if (guideFlag === 'tour') localStorage.setItem('youcoded-guide-pending', '1');
      else localStorage.removeItem('youcoded-guide-pending');
      if (guideFlag) {
        localStorage.removeItem('youcoded-tips-seen');
        localStorage.setItem('youcoded-tips-armed', '1');
        if (guideFlag.startsWith('tip:')) setTimeout(() => triggerTip(guideFlag.slice(4)), 1500);
      }
    } catch { /* the workbench can live without it */ }
  }
  // First-run local models (2026-09-14). `?claudeInstall=installing` puts Claude
  // Code's on-demand install on the sign-in card (S-1); `?localFit=tight` is a
  // computer too small to run a model well (Q-6); `?localDownload=downloading|stopped`
  // is the band above the message box (Q-4/Q-7). Sizes and names are fixtures.
  const firstRunParams = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
  const localFitTight = firstRunParams.get('localFit') === 'tight';
  const localDownloadPin = firstRunParams.get('localDownload');
  // `?prereqs=installing|done` puts a new user's setup checklist on screen —
  // Git installing, or Git done at the sign-in step. Node.js and Claude Code
  // are skipped rows, as the real setup leaves them for anyone not already
  // signed in to Claude Code (Destin, 2026-10-02). Without it the checklist is
  // empty, so no review shot showed what setup installs.
  const prereqsPin = firstRunParams.get('prereqs');
  // `?prereqs=failed` (first-run deck R-2): Git's download stopped, with the raw
  // message a failed download really produces, so "Show details" has something real.
  const setupChecklist = prereqsPin === 'installing' || prereqsPin === 'done' || prereqsPin === 'failed'
    ? {
        prerequisites: [
          { name: 'node', displayName: 'Node.js', status: 'skipped' },
          prereqsPin === 'installing'
            ? { name: 'git', displayName: 'Git', status: 'installing' }
            : prereqsPin === 'failed'
              ? { name: 'git', displayName: 'Git', status: 'failed' }
              : { name: 'git', displayName: 'Git', status: 'installed', version: 'git version 2.56.0' },
          { name: 'claude', displayName: 'Claude Code', status: 'skipped' },
          { name: 'auth', displayName: 'Sign in', status: 'waiting' },
        ],
        overallProgress: prereqsPin === 'installing' ? 0 : 45,
      }
    : null;
  const firstRun = {
    // The suggestion is one of the curated cards (the same two `models.curated`
    // serves), so setup can show it with the Local models row — round 3 review
    // B-3/B-4 asked for that row and its warning styling, not a new card.
    localSetup: async () => ({
      suggested: localFitTight
        ? { id: 'qwen35-4b', label: 'Qwen3.5 4B', tier: 'small', hfRepo: 'unsloth/Qwen3.5-4B-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Fast all-rounder for chat and quick questions.' }
        : { id: 'gemma4-e4b', label: 'Gemma 4 E4B', tier: 'small', hfRepo: 'unsloth/gemma-4-E4B-it-GGUF', quantDefault: 'UD-Q4_K_XL', notes: 'Strong small model from Google — sees images.' },
    }),
    connectLocalApp: async () => ({ ok: true }),
    localDownload: async () => (localDownloadPin === 'downloading'
      ? { state: 'downloading', modelLabel: 'Qwen3.5 9B', percent: 42, minutesLeft: 6 }
      : localDownloadPin === 'stopped'
        ? { state: 'stopped', modelLabel: 'Qwen3.5 9B', percent: 42, minutesLeft: null }
        : null),
    resumeLocalDownload: async () => true,
    getState: async () => ({
      currentStep: firstRunStep,
      prerequisites: setupChecklist?.prerequisites ?? (firstRunParams.get('claudeInstall') === 'installing'
        ? [{ name: 'claude', displayName: 'Claude Code', status: 'installing' }]
        : []),
      overallProgress: setupChecklist?.overallProgress ?? 100,
      // Card #236: `?online=0` on the sign-in step = a sign-in button pressed with no internet.
      ...(firstRunStep === 'AUTHENTICATE' && firstRunParams.get('online') === '0' ? { lastError: 'No internet connection. Connect, then try again.', lastErrorOffline: true } : {}),
      ...(prereqsPin === 'failed' ? { lastError: 'Error: HTTP 503 downloading https://github.com/git-for-windows/git/releases/download/v2.56.0.windows.1/PortableGit-2.56.0-64-bit.7z.exe' } : {}),
      statusMessage: '',
      // `?authMode=chatgpt|oauth|apikey` pins the sign-in screen's in-flight
      // state (design 2026-09-04: the ChatGPT round-trip has its own waiting copy).
      authMode: (typeof location !== 'undefined' && new URLSearchParams(location.search).get('authMode')) || 'none',
      // `?claudeStage=ready|download`: the iPhone box's first-start progress on the installing card (42% downloaded).
      ...(firstRunParams.get('claudeStage') === 'ready' ? { claudeInstall: { stage: 'ready' } }
        : firstRunParams.get('claudeStage') === 'download' ? { claudeInstall: { stage: 'download', ratio: 0.42, mb: 119 } }
        : firstRunParams.get('claudeStage') === 'tools' ? { claudeInstall: { stage: 'tools', toolsDone: 14, toolsTotal: 38 } } : {}),
      authComplete: true,
    }),
  };

  // `openDetached` is real (preload:959) but missing from useIpc.ts's `detach`
  // block, so it cannot come from Ns<'detach'>. Note the real signature takes an
  // OBJECT, not a positional sessionId.
  // The workbench is always a single window, so it IS the leader — but
  // nothing said so before Task 7c: `window.getId` and `detach.getDirectory`
  // both fell through to the catch-all, which resolves everything to `[]`.
  // App.tsx's `isLeader = myWindowId != null && leaderWindowId === myWindowId`
  // then compared `[] === -1` (the catch-all id vs. the useState default) —
  // never equal, so `isLeader` stayed false forever and `usePresence` never
  // called `presenceConnect()`. That is the ACTUAL reason Connect Four sat on
  // "Connecting…": not the game socket (party-client.ts), the leader check
  // gating whether presence even tries to connect. One fixed id for both
  // sides of the comparison is enough — there is only ever one workbench tab.
  const WORKBENCH_WINDOW_ID = 1;
  // Shared by windowNs and update.restartToUpdate (#183): the restart asks through the
  // window's own close prompt, exactly as main will.
  let closeRequestListener: ((req: { requestId: string; sessions: number; reason?: 'update' }) => void) | null = null;
  let settleRestart: ((restarting: boolean) => void) | null = null;
  // `window` is Electron-only plumbing absent from useIpc.ts entirely (like
  // `theme` below) — no Ns<'window'> to type against, so this stays a plain
  // object.
  const windowNs = {
    getId: async () => WORKBENCH_WINDOW_ID,
    // Welcome back's in-app quit warning — MOCK_ONLY. `?quit=ask` plays the
    // close button being pressed, so the prompt is reviewable without a window
    // manager; the answer is only logged. requestId is a fixed string: the
    // workbench is a single tab with no whole-app quit to race this prompt
    // against, so nothing here needs it to be unique.
    onCloseRequest: (cb: (req: { requestId: string; sessions: number; reason?: 'update' }) => void) => {
      // Restart to update (#183) raises the same prompt, so it needs the callback too.
      closeRequestListener = cb;
      if (typeof location === 'undefined' || new URLSearchParams(location.search).get('quit') !== 'ask') return () => {};
      const t = setTimeout(() => cb({ requestId: 'workbench-close', sessions: store.getState().sessions.length }), 400);
      return () => clearTimeout(t);
    },
    answerClose: (answer: { requestId: string; close: boolean; reopen?: boolean }) => {
      console.info('[workbench] close answer', answer);
      // Restart to update waits on this answer: closing the prompt cancels the restart.
      if (answer.requestId === 'workbench-update-restart') settleRestart?.(answer.close);
    },
    // Real main.ts pushes this only when a whole-app quit settles a request
    // the renderer was still waiting on (design §4 step 5) — never reachable
    // here, but the subscription must exist so App's effect has something to
    // call.
    onCloseRequestCancelled: (_cb: (payload: { requestId: string }) => void) => () => {},
  };
  const detach: Ns<'detach'> & { openDetached: (payload: { sessionId: string }) => void } = {
    // Present so `detachAvailable` is true and the "Launch in new window"
    // toggle renders (SessionStrip.tsx:191, ResumeBrowser.tsx:242 both test
    // `typeof ... === 'function'`). A browser tab cannot actually detach — say
    // so loudly rather than pretending it worked.
    openDetached: () => {
      console.warn('[workbench] detach is not available in a browser tab');
    },
    // App.tsx calls this on mount specifically to avoid racing the
    // onDirectoryUpdated push — pulling `leaderWindowId: WORKBENCH_WINDOW_ID`
    // here is what makes `isLeader` resolve true.
    // WHY the buddy chat view gets the sessions (buddy rebuild, 2026-10-25): its session switcher lists the
    // directory, so an empty one drew a buddy with nothing to switch to. App's own window never reads its own row.
    getDirectory: async () => (typeof location !== 'undefined' && new URLSearchParams(location.search).get('view') === 'buddy-chat'
      ? { leaderWindowId: WORKBENCH_WINDOW_ID, windows: [{ window: { id: WORKBENCH_WINDOW_ID, label: 'Window 1', createdAt: 0 }, sessions: store.getState().sessions as any }] }
      : { leaderWindowId: WORKBENCH_WINDOW_ID, windows: [] }),
    // The first page of a RESUMED session's history (App.tsx loadFirstPage).
    // The catch-all's `[]` has no `.events`, so a resume in the workbench used
    // to show an empty conversation. Student mode answers a resume of the
    // "econ midterm brief" row (scenarios.ts studentPast, wb-past-0) with the
    // briefing fixture as finished history — the promo's phone beat takes that
    // session over and has to show the brief. Everything else: an honest
    // empty page.
    requestTranscriptPage: async (req: { sessionId: string; claudeSessionId?: string }) => {
      const empty = { events: [] as TranscriptEvent[], cursor: null, hasMore: false };
      const row = req.claudeSessionId ?? resumedFrom.get(req.sessionId);
      // A handoff opens on the same saved history its pending tab previewed.
      if (row && handoffRows.has(row)) {
        const page = await chatsearch.read({ provider: 'claude', id: row });
        return { events: (page.events ?? []).map((e: any) => ({ ...e, sessionId: req.sessionId })) as TranscriptEvent[], cursor: null, hasMore: false };
      }
      if (!studentSwitch || row !== 'wb-past-0') return empty;
      const raw = REPLY_SCRIPTS['./fixtures/replies/briefing.jsonl'];
      if (!raw) return empty;
      return { ...empty, events: scriptToEvents(req.sessionId, parseReplyScript(raw), "brief me on tomorrow's econ midterm") };
    },
    // Called unconditionally from App.tsx's mount effect. The workbench is one window that never inherits a session, so there is
    // nothing to claim — but the key must exist, because a missing one is a TypeError at mount, not a no-op.
    claimPending: async () => [],
  };

  // No `tags` namespace exists in useIpc.ts at all, so none of this is
  // compiler-checked. preload.ts:405 names the delete channel `delete`, NOT
  // `remove` — the contract test is what caught that.
  const tags = {
    list: async () => store.getState().tags,
    create: async (label: string, color: string) => {
      const tag = {
        id: `tag_${label}`,
        label,
        color,
        archived: false,
        createdAt: '2026-07-29T12:00:00.000Z',
      };
      store.setState((s) => ({ ...s, tags: [...s.tags, tag as any] }));
      return tag;
    },
    update: (id: string, patch: object) => write(() => {
      store.setState((s) => ({
        ...s,
        tags: s.tags.map((t) => (t.id === id ? { ...t, ...patch } : t)),
      }));
    }),
    delete: (id: string) => write(() => {
      store.setState((s) => ({ ...s, tags: s.tags.filter((t) => t.id !== id) }));
    }),
  };

  // Registrars return their unsubscribe synchronously — never a promise. The
  // shim's withLatency() passes non-promise returns through untouched for
  // exactly this reason.
  //
  // sessionRenamed is registered but never fired: preload has no renderer-side
  // rename writer (renames are emitted by the main process's auto-namer), so
  // there is nothing in a browser-only workbench that could trigger one.
  let unseenOpened = false;
  // `?lights=notify`: one conversation for each word the assistant or the app can put on a light (card #232).
  const light = (s: Record<string, unknown>) => ({ working: false, awaitingCount: 0, attention: 'ok', hasHistory: true, queuedCount: 0, started: true, ready: false, ...s });
  const PRACTICE_LIGHTS: Record<string, ReturnType<typeof light>> = typeof location === 'undefined' || new URLSearchParams(location.search).get('lights') !== 'notify' ? {} : {
    'wb-1': light({ working: true, note: 'Draft ready' }),
    'wb-3': light({ awaitingCount: 1, haltedCount: 1, alerts: 1, note: 'Needs your answer' }),
    'wb-4': light({ mayNeedYou: true }),
    'wb-5': light({ ready: true, note: 'Tests passing' }),
  };
  // The practice chats with a notification in them (`?seed=bubbles-notify…`, seed-chat.ts): still unseen, so the reply is outlined.
  const seedName = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('seed');
  if (seedName?.startsWith('bubbles-notify')) PRACTICE_LIGHTS['wb-2'] = light({ newNotify: seedName.endsWith('-jump') ? 'n2' : 'n1' });
  const summarySubs = new Set<() => void>();
  const on: Ns<'on'> & {
    sessionMetaChanged: (fn: (id: string, meta: any) => void) => () => void;
    // MOCK_ONLY until batch 2's backend lands the channel on every surface.
    remoteConversationStatus: typeof onRemoteConversationStatus;
    seedChat: (cb: (payload: unknown) => void) => () => void;
  } = {
    sessionLive: (cb) => {
      startupListeners.add(cb);
      if (startup) cb(startupEvent());
      return () => { startupListeners.delete(cb); };
    },
    sessionCreated: (cb) => { subs.created.add(cb); return () => { subs.created.delete(cb); }; },
    // One finished reply nobody has opened yet, so the blue "Response Ready" light can be reviewed. The real answer comes from the computer
    // (main/reply-attention.ts); opening the chat clears it here too (attention.presence below).
    sessionSummary: (cb) => {
      const say = () => cb({ summaries: { 'wb-6': { working: false, awaitingCount: 0, attention: 'ok', hasHistory: true, queuedCount: 0, started: true, ready: !unseenOpened }, ...PRACTICE_LIGHTS } });
      summarySubs.add(say); say();
      return () => { summarySubs.delete(say); };
    },
    sessionDestroyed: (cb) => { subs.destroyed.add(cb); return () => { subs.destroyed.delete(cb); }; },
    sessionRenamed: (cb) => { subs.renamed.add(cb); return () => { subs.renamed.delete(cb); }; },
    sessionMetaChanged: (cb) => { subs.meta.add(cb); return () => { subs.meta.delete(cb); }; },

    // Seeds the chat timelines the moment App subscribes (App.tsx `seedChat`): fixtures replayed through the real reducer and handed in
    // whole. MOCK_ONLY: no real bridge has a seed (a real screen is filled from the computer's record). Fires synchronously rather than
    // on a timer: App's subscribe happens in an effect, so dispatching here lands in the same commit and the timeline is present on
    // first paint instead of flashing empty.
    seedChat: (cb: (payload: unknown) => void) => {
      cb(buildHydratePayload());
      return () => {};
    },
    // Batch 2 (2026-09-10): where the phone's copy of the conversation stands.
    remoteConversationStatus: onRemoteConversationStatus,

    // Fires once, synchronously, same reasoning as chatHydrate above — App's
    // subscribe happens in an effect, so this lands in the same commit instead
    // of a flash of "no usage data yet". Only ever has something to say for
    // 'statusbar-cc' (see statusBarFixtureFor); every other scenario's cb is
    // simply never invoked, matching this channel's unwired-before-Task-9
    // behavior exactly.
    statusData: (cb) => {
      const backupCopyOn = typeof location !== 'undefined' && new URLSearchParams(location.search).get('backupCopy') === '1';
      // `?autoCompact=standard|other|small|off|fixed` gives the practice Claude Code chat real context numbers (main/claude-auto-compact.ts).
      const ccSize = new URLSearchParams(typeof location === 'undefined' ? '' : location.search).get('autoCompact');
      const ccUsed = ccSize === 'small' ? 92_000 : 192_736;
      const autoCompact = ccSize === 'other' ? { size: 600_000, modelWindow: 1_000_000, enabled: true }
        : ccSize === 'small' ? { size: 200_000, modelWindow: 200_000, enabled: true }
          : ccSize === 'off' ? { size: 1_000_000, modelWindow: 1_000_000, enabled: false }
            : { size: 400_000, modelWindow: 1_000_000, enabled: true, ...(ccSize === 'fixed' ? { fixed: true } : {}) };
      const ccStats = { contextTokens: autoCompact.size, contextUsedTokens: ccUsed, autoCompact };
      const fixture = statusBarFixtureFor(activeScenario);
      if (fixture) {
        cb({
          usage: fixture.usage,
          chatgptUsage: chatgptUsageFixture(),
          agyUsage: agyUsagePin() === 'held' ? agyUsageFixture() : null, // see agyUsageFixture: none held at launch by default
          agyNotice: { needed: agyNoticeNeeded(), plugin: true },
          announcement: announcementSwitch(),
          updateStatus: updateStatusSwitch(),
          syncWarnings: [],
          // `?backupCopy=1`: a backup copy is running (the optional status-bar chip's picture).
          copyingBackendIds: backupCopyOn ? ['drive-1'] : [],
          syncInProgress: backupCopyOn,
          contextMap: ccSize ? { 'wb-1': Math.round(100 - (ccUsed / autoCompact.size) * 100) } : {},
          gitBranchMap: {},
          sessionStatsMap: ccSize ? { 'wb-1': ccStats } : fixture.sessionStatsMap,
        });
      }
      return () => {};
    },
  };

  // Fast mode + effort — /fast and /effort UI, and (Task 9) the StatusBar Fast
  // chip, which only renders when `fast` is true AND the session is Claude
  // Code. True only for 'statusbar-cc'; every other scenario gets `fast: false,
  // effort: 'auto'`, which is exactly what App.tsx read before this namespace
  // existed (the untyped `(window.claude as any).modes` access resolved to the
  // catch-all's `[]`, so `m?.fast` was always undefined -> false).
  // Remembers a set() for the page's life, as the real handler keeps a file: a tester
  // who picked Low saw Auto again on reopening and reported it as an app bug (2026-09-26).
  let modesState = { fast: activeScenario === 'statusbar-cc', effort: 'auto' };
  const modes = {
    get: async () => ({ ...modesState }),
    set: async (m: { fast?: boolean; effort?: string }) => { modesState = { ...modesState, ...m }; return { ...modesState }; },
  };

  // Git surface (spec docs/archive/specs/2026-07-22-git-surface.md) — WHY this
  // exists (capture repair, 2026-09-24): `git` was never in NAMESPACES or
  // handWritten, so `window.claude.git.fileStatus()` fell through the outer
  // bridge's catch-all TWICE (once for the unknown namespace, once for the
  // unknown method — withCatchAll cannot tell a leaf channel from a nested
  // namespace) and resolved `[]`. `useGitFileStatus` reads `r?.ok` off that as
  // falsy and silently sets status to null, so the SessionDrawer footer's
  // "Review Changes" button — the only door into GitReviewView — could never
  // render in the workbench. Git file review had zero screenshots anywhere
  // for exactly this reason (completeness-screens.md, 2026-09-23 audit).
  // Deliberately GENERIC, not per-file: every file the drawer can open reads
  // as "one uncommitted edit, two commits of history" regardless of path —
  // real per-file git state would need a second fixture keyed to the
  // artifacts tree, which is more than a capture needs. Mutations (stage/
  // unstage/commit) are accepted but not modelled — GitReviewView refreshes
  // off `onChanged`/the same fixture, so the review stays legible afterward
  // rather than reflecting the specific action taken.
  const GIT_HUNK: StructuredPatchHunk = {
    oldStart: 12, oldLines: 6, newStart: 12, newLines: 7,
    lines: [
      ' export function useChatState(sessionId: string) {',
      '   const store = useChatStore();',
      '-  return store.get(sessionId);',
      '+  // WHY: a cached selector avoids re-rendering every session on one update.',
      '+  return useCachedSelector(store, sessionId);',
      ' }',
      ' ',
    ],
  };
  const GIT_LOG: GitLogEntry[] = [
    {
      sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e', shortSha: 'a1b2c3d',
      subject: 'chat: cache the per-session selector', authorDate: new Date(Date.now() - 86_400_000).toISOString(),
      counts: { added: 4, removed: 1 },
    },
    {
      sha: 'f6e5d4c3b2a1098765432109876543210fedcba', shortSha: 'f6e5d4c',
      subject: 'chat: initial session store', authorDate: new Date(Date.now() - 7 * 86_400_000).toISOString(),
      counts: { added: 96, removed: 0 },
    },
  ];
  let gitStagedCount = 0;
  const gitSubs = new Set<() => void>();
  const gitFireChanged = () => gitSubs.forEach((cb) => cb());
  const git = {
    fileStatus: async (): Promise<GitFileStatusResult> => ({
      ok: true, isRepo: true, branch: 'session/ui-consistency-audit',
      counts: { added: 4, removed: 1 }, hasHistory: true, staged: gitStagedCount > 0, conflicted: false,
    }),
    fileReview: async (): Promise<GitFileReviewResult> => ({
      ok: true, isRepo: true, branch: 'session/ui-consistency-audit',
      uncommitted: {
        hunks: [GIT_HUNK], counts: { added: 4, removed: 1 }, staged: gitStagedCount > 0,
        untracked: false, inHead: true, binary: false, conflicted: false,
      },
      log: GIT_LOG, hasMore: false, stagedCount: gitStagedCount,
    }),
    commitFileDiff: async (): Promise<GitCommitFileDiffResult> => ({ ok: true, hunks: [GIT_HUNK], binary: false }),
    stage: async (): Promise<GitOpResult> => { gitStagedCount = 1; gitFireChanged(); return { ok: true }; },
    unstage: async (): Promise<GitOpResult> => { gitStagedCount = 0; gitFireChanged(); return { ok: true }; },
    commit: async (): Promise<GitOpResult> => { gitStagedCount = 0; gitFireChanged(); return { ok: true }; },
    watch: async () => ({ ok: true }),
    unwatch: async () => ({ ok: true }),
    onChanged: (cb: () => void) => { gitSubs.add(cb); return () => { gitSubs.delete(cb); }; },
  };
  // Scripted replies: the transcript/hook events a played reply fixture emits
  // (playReply in sendInput above). Same attachment pattern as specialistEvent
  // below — Ns<'on'> doesn't carry these members.
  (on as any).transcriptEvent = (cb: (e: TranscriptEvent) => void) => { subs.transcript.add(cb); return () => { subs.transcript.delete(cb); }; };
  // Probe hook, same shape as __workbenchAppearanceSync: play one transcript
  // event (e.g. a native compact-summary) into the renderer for a screenshot.
  if (typeof window !== 'undefined') (window as any).__workbenchTranscript = (e: TranscriptEvent) => { subs.transcript.forEach((f) => f(e)); return subs.transcript.size; };
  (on as any).hookEvent = (cb: (e: any) => void) => { subs.hook.add(cb); return () => { subs.hook.delete(cb); }; };
  // Specialists 1c: the delegation feed (run records + delivered notes). Not
  // on Ns<'on'> yet (no real channel) — attached separately so the typed
  // members above stay compiler-checked.
  (on as any).specialistEvent = (cb: (e: any) => void) => { specialistSubs.add(cb); return () => { specialistSubs.delete(cb); }; };
  (on as any).agySideUpdate = (_cb: (e: any) => void) => () => {}; // no Antigravity chat exists in the workbench
  (on as any).shellEvent = (cb: (e: any) => void) => { shellSubs.add(cb); return () => { shellSubs.delete(cb); }; };

  // `theme` is absent from useIpc.ts entirely, so NONE of this is
  // compiler-checked — the contract test is the only guard. Typed as a plain
  // object rather than Ns<'theme'> because there is no 'theme' key on
  // Window['claude'] to index; that is an exception, not an oversight.
  //
  // FIDELITY GAP, stated rather than hidden (spec §4): theme-asset-resolver.ts
  // rewrites a pack's asset paths to `theme-asset://<slug>/<path>`, an Electron
  // custom protocol. A browser tab has no such scheme, so Halftone Dimension's
  // pattern, mascots and icons render as broken images here — colors, radii,
  // fonts and the glass cascade are all faithful. Making assets load would mean
  // teaching theme-asset-resolver.ts a second scheme, which is a production
  // change for a dev-only gain; left undone deliberately.
  // `?marketplace=empty` keeps the registry-less state reachable (the Marketplace
  // and Library empty states are real surfaces too); default is the sampled
  // registry in fixtures/marketplace/registry.ts.
  let marketplaceListCalls = 0;
  const marketplaceEmpty = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('marketplace') === 'empty';
  // Marketplace detail states nobody could photograph before (marketplace-detail friction,
  // proposal 10 — five review rounds never saw them):
  //   ?install=fail   every plugin / theme install answers a failure with a reason
  //   ?install=slow   every install takes two minutes, so "Installing…" can be seen
  //   ?mpUpdate=1     the installed Civic Report and Meadow Mist are older than the listing
  const mpParams = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
  const installMode = mpParams.get('install');
  const mpUpdate = mpParams.get('mpUpdate') === '1';
  const INSTALL_FAILURE = { ok: false as const, error: "Couldn't download it: the source repository did not answer (workbench practice failure)." };
  const installGate = async (): Promise<typeof INSTALL_FAILURE | null> => {
    if (installMode === 'fail') return INSTALL_FAILURE;
    if (installMode === 'slow') await new Promise((r) => setTimeout(r, 120_000));
    return null;
  };
  const theme = {
    list: async () => Object.keys(THEME_FIXTURES),
    readFile: async (slug: string) => THEME_FIXTURES[slug] ?? '{}',
    // Writes never touch disk. Editing a fixture + Vite HMR is the reload path.
    writeFile: async () => ({ ok: true }),
    onReload: (_cb: (slug: string) => void) => () => {},
    // Registry themes with their installed flag — what the Marketplace's Themes
    // tab, Library › Themes and the theme-favourites strip read.
    // A plain nested object: withCatchAll wraps object-valued members itself, so
    // `theme.marketplace.detail` (unimplemented) still resolves `[]` instead of
    // throwing synchronously inside marketplace-context's Promise.all.
    marketplace: {
      list: async () => (marketplaceEmpty ? [] : MARKETPLACE_THEMES.map((t) => ({ ...t }))),
      // Only the practice failure / slow install is hand-written; a normal install keeps
      // falling through to the catch-all, exactly as before.
      ...(installMode ? { install: async () => (await installGate()) ?? { ok: true } } : {}),
      // Real implementations for ThemeShareSheet's two mount-time calls: left to
      // the catch-all, both resolve `[]` (truthy), and `previewPath.replace(...)`
      // on an array crashes the dialog on open (found opening `marketplace/theme-share`).
      generatePreview: async () => null,
      resolvePublishState: async () => ({ kind: 'draft' }),
    },
  };

  // WHY these four and not the whole `skills` namespace: marketplace-context's
  // fetchAll (state/marketplace-context.tsx) awaits exactly listMarketplace,
  // list, getFavorites and getFeatured (+ marketplace.getPackages + the theme
  // list above); every other skills channel keeps the catch-all `[]`. Before
  // 2026-08-25 all of these answered `[]`, so Marketplace/Library/skills drawer
  // rendered empty in the workbench and were unreviewable in any theme.
  let skillFavourites: string[] = studentSwitch ? ['civic-report'] : ['civic-report', 'superpowers'];
  // Installed set + packages map are per-page state, so skills.install below
  // can add to them (fixtures stay pristine — every shim starts from the copy).
  // Student mode drops the developer bundles (Superpowers' "Dispatching
  // Parallel Agents", the marketplace publisher) from the drawer: the skills
  // drawer opens on camera in the marketplace beat.
  const DEVELOPER_BUNDLES = ['superpowers', 'wecoded-marketplace-publisher'];
  // Plugin off-switch: the turned-off practice plugin (Tab Tidy) appears only under ?turnedOff=1,
  // so every other Library picture stays exactly as it was (its screens: screens/marketplace.ts).
  const turnedOffSwitch = typeof location !== 'undefined' && new URLSearchParams(location.search).get('turnedOff') === '1';
  let installedSkills: Record<string, unknown>[] = INSTALLED_SKILLS
    .filter((s) => !studentSwitch || !DEVELOPER_BUNDLES.includes(s.pluginName))
    .filter((s) => turnedOffSwitch || !('blocked' in s))
    .map((s) => ({ ...s }));
  // `?skillStates=1` (waiting-notice T5): a short list with one skill whose prompt is plain words (greyed in a built-in chat),
  // one whose instructions can't be read (greyed in every chat), and two that share the name "Review" (the "which one?" question).
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('skillStates') === '1') {
    const base = { category: 'work', source: 'plugin', type: 'plugin', visibility: 'published', installedAt: '2026-08-01T12:00:00Z' };
    installedSkills = [
      ...installedSkills.slice(0, 2),
      { ...base, id: 'quick-journal', displayName: 'Quick Journal', description: 'Write a short entry about your day.', prompt: "let's journal" },
      { ...base, id: 'broken-notes', displayName: 'Broken Notes', description: 'Turn rough notes into a tidy summary.', prompt: '/broken-notes', unreadable: true },
      { ...base, id: 'alpha-tools:review', displayName: 'Review', description: 'Read a draft and point out what to fix.', prompt: '/alpha-tools:review', pluginName: 'alpha-tools' },
      { ...base, id: 'beta-tools:review', displayName: 'Review', description: 'Check a pull request before it merges.', prompt: '/beta-tools:review', pluginName: 'beta-tools' },
    ];
  }
  const installedPackages: Record<string, any> = JSON.parse(JSON.stringify(INSTALLED_PACKAGES));
  if (!turnedOffSwitch) delete installedPackages['tab-tidy'];
  // Quick chips are a STATEFUL mock, not a canned read: the editor writes
  // through setChips on every add/remove/reorder/edit, so a read-only fixture
  // would make every mutation appear to do nothing. Mirrors the real store's
  // defaults so the composer row and the editor agree — QuickChips no longer
  // carries a hardcoded fallback list to paper over an empty answer here.
  let chipList: { skillId?: string; label: string; prompt: string }[] = [
    { skillId: 'journaling-assistant', label: 'Journal', prompt: "let's journal" },
    { skillId: 'claudes-inbox', label: 'Inbox', prompt: 'check my inbox' },
    { label: 'Git Status', prompt: "run git status and summarize what's changed" },
    { label: 'Review PR', prompt: 'review the latest PR on this repo' },
    { label: 'Fix Tests', prompt: 'run the tests and fix any failures' },
    { skillId: 'encyclopedia-librarian', label: 'Briefing', prompt: 'brief me on ' },
    { label: 'Draft Text', prompt: 'help me draft a text to ' },
  ];
  // WHY: the public demo and student scenes introduce everyday uses, not code
  // jargon. Keep the internal practice scenario's full developer shortcuts.
  if (studentSwitch || activeScenario === 'site') chipList = chipList.filter((c) => !/Git Status|Review PR|Fix Tests/.test(c.label));
  const skills = {
    getChips: async () => chipList.map((c) => ({ ...c })),
    setChips: async (next: { skillId?: string; label: string; prompt: string }[]) => {
      chipList = next.map((c) => ({ ...c }));
    },
    // Marketplace overhaul (2026-08-27): every bundle gets its catalog block
    // (type / origin / scan / capabilities), and the list also carries the
    // member rows (skills, specialists, tools INSIDE bundles) plus a few
    // standalone items — the shape the real catalog will return once built.
    // WHY the stress branch (render-cost plan, Task 0 step 2b): `?stressRows=`
    // must reach the Marketplace too, or the DOM-size sweep measures ~60 cards
    // and a whole-list render looks cheap.
    // `?mpRefresh=fail`: the FIRST load works and every later one rejects, so a refresh that fails over an older list can be photographed.
    listMarketplace: async () => (marketplaceListCalls++ > 0 && typeof location !== 'undefined' && new URLSearchParams(location.search).get('mpRefresh') === 'fail'
      ? Promise.reject(new Error('The registry did not answer'))
      : marketplaceEmpty ? []
      : activeScenario === 'stress' ? buildStressCatalog(MARKETPLACE_PLUGINS, stressRowCount())
      : buildCatalog(MARKETPLACE_PLUGINS)),
    list: async () => (marketplaceEmpty ? [] : installedSkills.map((s) => ({ ...s }))),
    // Promo (marketplace beat): Install STICKS for the page's lifetime. Before
    // this both channels fell to the catch-all, so the detail button flashed
    // "Installing…" and snapped back to Install, the drawer's Installed list
    // never changed and no chip appeared — the beat had nothing to show.
    // The three surfaces that read the result all re-fetch after the call
    // (marketplace-context installSkill → fetchAll + refreshDrawerSkills; the
    // composer's QuickChips read skills.getChips), so mutating the three lists
    // here is enough. The catalog is untouched: star ratings stay what they are.
    install: async (id: string) => {
      const gate = await installGate();
      if (gate) return gate;
      const plugin = MARKETPLACE_PLUGINS.find((p) => p.id === id);
      if (!plugin || installedSkills.some((s) => s.id === id || s.pluginName === id)) return { ok: true };
      const installedAt = new Date(1_756_900_000_000).toISOString();
      installedSkills = [...installedSkills, {
        id: plugin.id, displayName: plugin.displayName, description: plugin.description, category: plugin.category,
        prompt: `/${plugin.id}`, source: 'marketplace', pluginName: plugin.id, type: 'plugin',
        author: plugin.author, version: plugin.version, visibility: 'published', installedAt,
      }];
      installedPackages[plugin.id] = { version: plugin.version, source: 'marketplace', installedAt, removable: true, components: [], status: 'installed' };
      if (!chipList.some((c) => c.skillId === plugin.id || c.label === plugin.displayName)) {
        chipList = [...chipList, { skillId: plugin.id, label: plugin.displayName, prompt: `/${plugin.id} ` }];
      }
      return { ok: true };
    },
    uninstall: async (id: string) => {
      installedSkills = installedSkills.filter((s) => s.id !== id && s.pluginName !== id);
      delete installedPackages[id];
      chipList = chipList.filter((c) => c.skillId !== id);
      return { ok: true };
    },
    getFavorites: async () => [...skillFavourites],
    setFavorite: async (id: string, favorited: boolean) => {
      skillFavourites = favorited
        ? [...new Set([...skillFavourites, id])]
        : skillFavourites.filter((x) => x !== id);
      return [...skillFavourites];
    },
    getFeatured: async () => (marketplaceEmpty ? { hero: [], rails: [] } : JSON.parse(JSON.stringify(FEATURED))),
    // ShareSheet's mount-time call: left to the catch-all, it resolves `[]`
    // (truthy), and the QR code renders garbage instead of a real-looking link.
    getShareLink: async (id: string) => `https://youcoded.app/skill/${id}`,
  };
  // fs:read-head — the first bytes of an attached file, for the composer's
  // attachment cards. Canned per file kind so the screenshot rig sees a REAL
  // rendered-markdown preview for the `composer-attachments` fixture
  // (/home/destin/Documents/design-notes.md) and something honest for the
  // rest; anything non-text gets the same refusal the real handler gives.
  const fs: Ns<'fs'> = {
    readHead: async (filePath: string, maxBytes?: number) => {
      const cap = Math.min(READ_HEAD_MAX_BYTES, Math.max(1, maxBytes ?? READ_HEAD_DEFAULT_BYTES));
      const kind = previewKind(filePath);
      const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
      let text: string | null = null;
      if (kind === 'markdown') text = WORKBENCH_MARKDOWN_HEAD;
      else if (kind === 'text') text = WORKBENCH_TEXT_HEADS[ext] ?? WORKBENCH_TEXT_HEADS.txt;
      if (text === null) return { ok: false as const, error: 'binary' };
      return { ok: true as const, text: text.slice(0, cap), truncated: text.length > cap };
    },
  };
  const marketplace = {
    getPackages: async () => {
      if (marketplaceEmpty) return {};
      const out = JSON.parse(JSON.stringify(installedPackages));
      if (mpUpdate) {
        out['civic-report'] = { ...out['civic-report'], version: '0.9.0' };
        out['theme:meadow-mist'] = { version: '0.0.1', source: 'marketplace', installedAt: '2026-08-01T12:00:00Z', removable: true, components: [], status: 'installed' };
      }
      return out;
    },
    // WHY: the real file viewer needs a scrolling file for visual review; this
    // dev-only id is local to the fake backend and never reads or writes disk.
    readComponent: async (target: { pluginId: string }) => target.pluginId === 'ui-guide-preview'
      ? { source: 'local', content: ['# Using this skill', '', 'A sample file inside a Marketplace plugin.',
        ...Array.from({ length: 18 }, (_, i) => `## Section ${i + 1}\nThis section has instructions and context. Scroll to compare the file text passing beneath the popup header and reaching the last line.`),
        '## End of file', 'You have reached the last line of this sample file.'].join('\n\n') }
      : [],
  };

  // Games arcade (Step 1). Maps the workbench's own scenario switch onto the
  // arcade's four interesting states, so every state that is hard to reach by
  // accident — a board with only you on it, a service that is down, a player
  // who has never played — is one toolbar click away:
  //   default      -> played both, Jake online, everything up
  //   empty        -> brand-new install: nothing played, nobody online
  //   stress       -> you, alone on the board (the §6.5 invitation case)
  //   refused      -> versus service unreachable, solo untouched (§6.6)
  //
  const arcade = {
    status: async () => arcadeStatusFor(arcadeScenario),
    leaderboard: async (gameId: string) => arcadeBoardFor(arcadeScenario, gameId),
    // Answers in the REAL channel's shape (ApiResult around the Worker's reply)
    // so the renderer's "the server knows a higher best than this computer"
    // branch is exercised here rather than only in production. `best` echoes
    // the run: the workbench has no board to compare against.
    records: async (game?: string) => arcadeRecordsFor(arcadeScenario, game),
    submitScore: async (_gameId: string, score: number) =>
      ({ ok: true as const, value: { ok: true as const, best: score, best_at: Math.floor(Date.now() / 1000), runs: 1, is_best: true } }),
  };

  // The buddy floater. Every one of these mirrors preload.ts, including the
  // three Linux/KDE helper calls — those had no real backend while the popup was
  // being designed and came off MOCK_ONLY on 2026-09-04 when it landed
  // (docs/archive/design/2026-09-04-linux-buddy-helper/). The fakes below stay so
  // the workbench can still show every state without a KDE desktop.
  //
  // ?buddyHelper= picks which desktop the workbench is pretending to be. All
  // FOUR rows of design §4's table are reachable, because the two that were
  // missing are the two a Linux session cannot easily be put into by hand:
  //
  //   installed       KDE Wayland, helper in place — the buddy can be dragged (default)
  //   available       KDE Wayland, helper not added yet — the consent path
  //   none            Wayland, but a desktop the helper cannot work on — the
  //                   "Not yet supported on this desktop" row
  //   not-needed      Windows/macOS/Linux X11 — the app moves its own windows,
  //                   so NO helper UI appears at all and the switch is the plain
  //                   one it has always been
  //   not-needed-installed
  //                   the same, except a helper is still sitting in KDE's
  //                   settings from a previous Wayland login — Remove helper is
  //                   the only helper control shown
  const buddyHelperMode = (typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('buddyHelper')) || 'installed';
  // `needed` is the fact that decides whether ANY helper UI exists (design §4).
  const buddyHelperNeeded = !buddyHelperMode.startsWith('not-needed');
  let buddyHelperInstalled = buddyHelperMode === 'installed' || buddyHelperMode === 'not-needed-installed';
  const buddyHelperSupported = buddyHelperNeeded && buddyHelperMode !== 'none';
  let buddyDismissed = false;
  let buddyViewed: string | null = null;
  const buddyStatusSubs = new Set<(s: unknown) => void>();
  const pushBuddyStatus = () => {
    const snap = { dismissed: buddyDismissed };
    buddyStatusSubs.forEach((cb) => cb(snap));
  };
  const buddy = {
    getStatus: async () => ({ dismissed: buddyDismissed }),
    // Mirrors main's refusal (design §5): a desktop that NEEDS a helper and does
    // not have one says no rather than putting a buddy on screen that cannot be
    // dragged. The sentence is main's own (ipc-handlers.ts buddyShowRefusal), so
    // the workbench shows the words a real user would read, not invented ones.
    show: async () => {
      if (buddyHelperNeeded && !buddyHelperInstalled) {
        return {
          ok: false as const,
          reason: 'The buddy needs its KDE helper on this desktop, and the helper is not running.',
        };
      }
      buddyDismissed = false;
      pushBuddyStatus();
      return { ok: true as const };
    },
    hide: async () => {},
    dismiss: async () => { buddyDismissed = true; pushBuddyStatus(); },
    onStatusChanged: (cb: (s: unknown) => void) => {
      buddyStatusSubs.add(cb);
      return () => buddyStatusSubs.delete(cb);
    },
    // WHY (buddy rebuild, 2026-10-25): the buddy CHAT window's own calls, so `?view=buddy-chat` can draw the
    // shipping chat against the workbench's conversations. The buddy views the first session unless told otherwise;
    // subscribing is a no-op because the workbench's chat is seeded in place, never streamed per window.
    getViewedSession: async () => buddyViewed ?? (typeof location !== 'undefined' ? new URLSearchParams(location.search).get('buddySession') : null) ?? store.getState().sessions[0]?.id ?? null,
    setSession: async (sessionId: string) => { buddyViewed = sessionId; },
    toggleChatSize: async () => {},
    toggleChat: async () => {},
    onChatState: () => () => {},
    onChatSize: () => () => {},
    onAttachFile: () => () => {},
    onAttentionSummary: () => () => {},
    onSeenInBuddy: () => () => {},
    onFocusSession: (cb: (sessionId: string) => void) => {
      focusSessionSubs.add(cb);
      return () => { focusSessionSubs.delete(cb); };
    },
    // needed = the app cannot move its own windows here, so a helper is required
    // at all; supported = a helper could work on this desktop (KDE 6 Wayland);
    // installed = the helper package is loaded in the compositor. `installed` is
    // reported truthfully even when nothing is needed — that is what keeps the
    // Remove helper button reachable after a Wayland user logs into X11.
    helperStatus: async () => ({
      needed: buddyHelperNeeded,
      supported: buddyHelperSupported,
      installed: buddyHelperInstalled,
    }),
    // Real one writes the package into ~/.local/share/kwin/scripts,
    // enables it and asks KWin to reconfigure. Fails on a non-KDE desktop.
    installHelper: async () => {
      if (!buddyHelperSupported) return { ok: false as const };
      buddyHelperInstalled = true;
      return { ok: true as const };
    },
    // The user-owned undo (decide-uninstall#D-1). The real one runs
    // design §6's order — unload the script, disable it, ask KWin to reconfigure,
    // then delete the package — and the buddy is switched off after it, because
    // without the helper there is no buddy to move.
    removeHelper: async () => {
      // Gated on INSTALLED, not on supported — the real remove() just unloads
      // whatever is there. Gating on `supported` would make Remove helper fail
      // in exactly the state it exists for: a helper left behind on a desktop
      // that no longer supports (or needs) one.
      if (!buddyHelperInstalled) return { ok: false as const };
      buddyHelperInstalled = false;
      return { ok: true as const };
    },
  };

  // Integrations (the Marketplace's Integrations rail and its detail popup). WHY hand-written
  // (2026-10-04): the catch-all's `[]` meant the integration detail popup could never open in
  // the workbench, so it was never reviewed. Install/connect/uninstall flip the fixture's state
  // so the popup's buttons show their real next state; `connect` hands back the setup command
  // the way the real handler does, so the "finish setup" notice can be seen too.
  let integrationList: WorkbenchIntegration[] = marketplaceEmpty ? [] : WORKBENCH_INTEGRATIONS.map((i) => ({ ...i, state: { ...i.state } }));
  // `?integration=failed` (small-fixes-1): Google Workspace's install failed, the way the real
  // installer records it (installed false, the reason in `error`) — so the integration page's
  // failure notice and its Try again can be photographed.
  const integrationFailed = mpParams.get('integration') === 'failed';
  const INTEGRATION_FAILURE = 'Plugin not found in marketplace: google-workspace (workbench practice failure)';
  if (integrationFailed) {
    integrationList = integrationList.map((i) => (i.slug === 'google-workspace'
      ? { ...i, state: { slug: i.slug, installed: false, connected: false, error: INTEGRATION_FAILURE } } : i));
  }
  const setIntegration = (slug: string, patch: Partial<WorkbenchIntegration['state']>) => {
    integrationList = integrationList.map((i) => (i.slug === slug ? { ...i, state: { ...i.state, ...patch } } : i));
  };
  const integrations = {
    list: async () => integrationList.map((i) => ({ ...i, state: { ...i.state } })),
    status: async (slug: string) => integrationList.find((i) => i.slug === slug)?.state ?? null,
    install: async (slug: string) => {
      if (integrationFailed) return { slug, installed: false, connected: false, error: INTEGRATION_FAILURE };
      setIntegration(slug, { installed: true });
      return { ok: true, postInstallCommand: integrationList.find((i) => i.slug === slug)?.setup.postInstallCommand };
    },
    connect: async (slug: string) => {
      setIntegration(slug, { connected: true });
      return { ok: true, postInstallCommand: integrationList.find((i) => i.slug === slug)?.setup.postInstallCommand };
    },
    uninstall: async (slug: string) => { setIntegration(slug, { installed: false, connected: false }); return { ok: true }; },
  };

  // The app's own update flow (UpdatePanel). Only reachable with ?update=available — without
  // it no pill renders. WHY hand-written: the catch-all's `[]` from getCachedDownload is
  // TRUTHY, so the panel jumped straight to "Launch Installer" and never downloaded.
  // WHY scripted installer output: show the real panel's waiting/activity/failure
  // states without ever asking for privileges or modifying an installed app.
  const updateInstall = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('updateInstall') : null;
  const updateInstallListeners = new Set<(event: UpdateInstallProgressEvent) => void>();
  // `?autoInstall=off` (#183): the switch already off, for the popup's off wording.
  let autoInstall = typeof location === 'undefined' || new URLSearchParams(location.search).get('autoInstall') !== 'off';
  const update = {
    onInstallProgress: (handler: (event: UpdateInstallProgressEvent) => void) => {
      updateInstallListeners.add(handler);
      return () => { updateInstallListeners.delete(handler); };
    },
    // ?update=ready* (#183) is 1.3.2 → 1.4.0, so its notes must be 1.4.0's (UX review 1, U1:
    // a 1.3.0 note under a 1.4.0 button read as three different versions).
    changelog: async () => updateStatusSwitch()?.downloaded ? ({
      markdown: '## 1.4.0\n\n- Updates download by themselves and install when you quit.\n- Clearer messages when a reply fails.\n\n## 1.3.2\n\n- Fixes for the file viewer.',
      entries: [
        { version: '1.4.0', date: '2026-10-29', body: '- Updates download by themselves and install when you quit.\n- Clearer messages when a reply fails.' },
        { version: '1.3.2', date: '2026-10-20', body: '- Fixes for the file viewer.' },
      ],
      fromCache: false,
    }) : ({
      // WHY the real file's top lines (title, intro, empty [Unreleased]): the no-update view once
      // drew them at the top of the notes (Destin, 2026-11-22); keeping them here shows that they
      // stay hidden.
      markdown: '# Changelog\n\nAll notable changes to YouCoded are documented in this file.\n\n## [Unreleased]\n\n## [1.3.4] — 2026-11-19\n\nA rebuilt buddy, a much smoother app, Office Home and faster local models.\n\n## [1.3.3] — 2026-11-02\n\n- Fixes for the file viewer.\n\n## [1.3.0] — 2026-09-11\n\n- Clearer messages when something goes wrong.',
      entries: [
        { version: '1.3.4', date: '2026-11-19', body: 'A rebuilt buddy, a much smoother app, Office Home and faster local models.' },
        { version: '1.3.3', date: '2026-11-02', body: '- Fixes for the file viewer.' },
        { version: '1.3.0', date: '2026-09-11', body: '- Clearer messages when something goes wrong.' },
      ],
      fromCache: false,
    }),
    getCachedDownload: async () => updateInstall ? { filePath: '/tmp/youcoded-1.3.0.pacman', version: '1.3.0' } : null,
    // The About → Updates toggle reads this on mount. `effective: false` is the
    // ordinary case (a release build that never chose), so the workbench shows
    // the row in the state most people see.
    getBetaChannel: async () => ({ betaChannel: null, effective: false }),
    setBetaChannel: async (enabled: boolean) => ({ betaChannel: enabled, effective: enabled }),
    // Automatic updates (#183). On unless turned off, like the real default will be.
    // WHY the {supported:true, ...} shape: the real channel answers it (supported:false hides the row).
    getAutoInstall: async () => ({ supported: true as const, enabled: autoInstall }),
    setAutoInstall: async (enabled: boolean) => { autoInstall = enabled; return { supported: true as const, enabled }; },
    // With sessions open, the restart asks through the close-window prompt and resolves with
    // whether it went ahead; with none, it goes ahead at once. Parked after "yes": a browser
    // tab cannot restart, and a stable "Restarting YouCoded…" is the state to review.
    restartToUpdate: async (): Promise<{ restarting: boolean }> => {
      const sessions = store.getState().sessions.length;
      if (sessions > 0 && closeRequestListener) {
        const restarting = await new Promise<boolean>((resolve) => {
          settleRestart = resolve;
          closeRequestListener!({ requestId: 'workbench-update-restart', sessions, reason: 'update' });
        });
        settleRestart = null;
        if (!restarting) return { restarting: false };
      }
      return new Promise(() => {});
    },
    download: async () => ({ jobId: 'wb-update-1', filePath: '/home/destin/Downloads/YouCoded-1.3.0.AppImage' }),
    cancel: async () => undefined,
    launch: async (jobId: string): Promise<UpdateLaunchResult> => {
      if (!updateInstall) return { success: true, quitPending: false, fallback: 'browser' };
      if (updateInstall === 'failed') return {
        success: false, error: 'install-failed',
        command: 'sudo pacman -U /tmp/youcoded-1.3.0.pacman',
        output: 'error: failed to init transaction (unable to lock database)\nerror: could not lock database: File exists',
      };
      if (updateInstall === 'timeout') return {
        success: false, error: 'install-timeout', output: 'Running post-install hooks…',
      };
      const phase = updateInstall === 'authorizing' ? 'authorizing' : updateInstall === 'restarting' ? 'restarting' : 'installing';
      const event: UpdateInstallProgressEvent = {
        jobId, phase,
        output: phase === 'authorizing' ? '' : 'checking package integrity…\nloading package files…\nupgrading youcoded…\nRunning post-install hooks…',
      };
      for (const handler of updateInstallListeners) handler(event);
      return new Promise(() => {}); // parked at this real lifecycle stage for a stable photo
    },
  };

  const ttsMock = createTtsMock();
  return {
    // Marketplace feedback (overhaul §1.7). PARTIAL on purpose: only these three
    // are hand-written; `install`, `rate`, `deleteRating`, `likeTheme` and
    // `report` keep falling through to the catch-all, because withCatchAll takes
    // from `impl` only the keys it hasOwnProperty — a partial namespace does not
    // shadow the rest.
    //
    // They exist at all because the catch-all answers `[]`, and FeedbackSection
    // correctly reads a non-{ok:true} response as a failure — so without these
    // every vote in the workbench would render "Couldn't save your vote".
    // The HTTP side is answered by fixtures/marketplace/worker-api-mock.ts;
    // these just wrap it in the ApiResult envelope main would return, so the
    // component's real success/failure handling runs.
    marketplaceApi: {
      thumb: async (input: { plugin_id: string; value: 'up' | 'down' | null }) => {
        const r = await fetch(`${MARKETPLACE_API_HOST}/thumbs`, { method: 'POST', body: JSON.stringify(input) });
        const v = (await r.json()) as { vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number };
        return { ok: true as const, value: { vote: v.vote, thumbs_up: v.thumbs_up, thumbs_down: v.thumbs_down } };
      },
      myThumb: async (pluginId: string) => {
        const r = await fetch(`${MARKETPLACE_API_HOST}/thumbs/${encodeURIComponent(pluginId)}`);
        return { ok: true as const, value: (await r.json()) as { vote: 'up' | 'down' | null; thumbs_up: number; thumbs_down: number } };
      },
      comment: async (input: { plugin_id: string; text: string }) => {
        const r = await fetch(`${MARKETPLACE_API_HOST}/comments`, { method: 'POST', body: JSON.stringify(input) });
        const v = (await r.json()) as { id: string; hidden: boolean };
        return { ok: true as const, value: { id: v.id, hidden: v.hidden } };
      },
    },
    // WHY only behind ?pastedPicture=1 (card #134): the phone-paste review screen needs a picture to land in the message box,
    // and the workbench has no clipboard or file picker. Both routes answer with the same practice picture path.
    ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('pastedPicture') === '1' ? { dialog: {
      openFile: async () => ['/home/you/uploads/pasted-image.png'],
      openFolder: async () => null, openSound: async () => null, readTranscriptMeta: async () => null,
      saveClipboardImage: async () => '/home/you/uploads/pasted-image.png',
    } } : {}),
    session, providers, permissions, models, engine, defaults, native, detach, tags, on, theme, firstRun,
    terminal, artifacts, syncSpaces, sync, project, account, social, appearance, specialists, shell,
    // WHY only on the buddy chat view (buddy rebuild, 2026-10-25): the buddy draws every dot from main's merged summary, and its
    // review needs each colour on screen. The main window computes its own dots and is left exactly as it was.
    ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('view') === 'buddy-chat' ? { attention: { presence: () => {}, getSummary: async () => {
      const colours = ['green', 'red', 'blue', 'amber'];
      const perSession: Record<string, { status: string }> = {};
      store.getState().sessions.forEach((x: any, i: number) => { perSession[x.id] = { status: colours[i] ?? 'gray' }; });
      return { anyNeedsAttention: true, perSession };
    } } } : { attention: { presence: (p: { sessionId: string | null }) => { if (p?.sessionId === 'wb-6' && !unseenOpened) { unseenOpened = true; summarySubs.forEach((say) => say()); } } } }),
    skills, commands: { list: async () => [...expandWithAliases(YOUCODED_COMMANDS), ...CC_BUILTIN_COMMANDS].map((c) => ({ ...c })) }, marketplace, folders, fs, modes, git, chatsearch, window: windowNs, arcade, buddy, voice, chatgpt, antigravity, openrouter, claudeCode, network, search, performance: perfMock,
    update, integrations, dev: devMock, voiceVocabulary, ...(remote ? { remote } : {}),
    pages: createPagesMock(activeScenario),
    office: createOfficeMock(activeScenario === 'empty'),
    docComments: createDocCommentsMock(activeScenario === 'empty'),
    // Card #267: every media channel is real now (main/media/wiring.ts), so these mirror their shapes; nothing here is mock-only any more.
    // (Open / View in folder / Save as answer {ok:true} as main does; the real ones act on the computer's files.)
    media: {
      answer: async () => ({ ok: true }),
      info: async (sessionId: string, mediaId: string) => mockMediaInfo(sessionId, mediaId),
      read: async (sessionId: string, mediaId: string) => mockMediaRead(sessionId, mediaId),
      openFile: async () => ({ ok: true }),
      revealFile: async () => ({ ok: true }),
      saveAs: async () => ({ ok: true }),
      clearUnconfirmed: async () => ({ ok: true }),
      stopVideo: async () => ({ ok: true }),
      saveRecording: async (_s: string, wav: Uint8Array) => ({ ok: true, path: '/home/you/project/Recordings/Recording 2026-12-13 14.05.09.wav', name: 'Recording 2026-12-13 14.05.09.wav', durationSec: Math.max(0, (wav.length - 44) / 32000) }),
      deleteRecording: async () => ({ ok: true }),
      recordingAvailable: true,
      prefsGet: () => ttsMock.prefsGet(),
      prefsSet: (p: Record<string, unknown>) => ttsMock.prefsSet(p),
    },
    tts: ttsMock.tts,
    browser: createBrowserMock(() => store.getState().sessions.map((x: any) => x.id)),
  } as unknown as Record<string, Record<string, unknown>>;
}

/** `window.claude.docComments` for the workbench (T5). Mirrors the real
 *  main-process store's OWN wire shape (`PersistedComment[]`, `{ok:true,id}`/
 *  `{ok:false,error}`) so the renderer's real `docComments:list/add/…`
 *  handling (doc-comments-store.ts) runs unmodified against fixture data —
 *  the workbench has no `.youcoded/comments/` sidecar and no main process to
 *  parse a real `.docx`/`.xlsx`, so this is a flat in-memory list keyed by
 *  path, same as every other file-backed feature's workbench fake. `empty`
 *  seeds nothing (a first-open file with zero comments is the common case
 *  reviewers also need to see); every other scenario gets the fixture set
 *  (open/replied/resolved/Word/Excel — fixtures/doc-comments.ts). */
function createDocCommentsMock(empty: boolean) {
  let comments: PersistedComment[] = empty ? [] : seedDocComments();
  // `?docCommentsFail=<code>` — every `add` fails with that MutationResult
  // error code instead of saving. WHY (review-deck V-3, doc-comments confirm-2
  // deck, 2026-09-27): the generic `?fail=docComments.add` switch (above) only
  // throws a made-up "Mock failure (...)" string, which `describeError` cannot
  // recognize, so it can never show a SPECIFIC real error's wording (e.g.
  // `file-open-elsewhere`'s "This file looks open in another app..."). This
  // mock-only, workbench-only toggle lets the shot rig ask for a named real
  // error code and see the exact card `describeError` (doc-comments-store.ts)
  // produces for it — never product code, and inert unless the param is set.
  const docCommentsFailCode = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('docCommentsFail') : null;
  // `?docCommentsDetached=1` — adds one seed comment whose quote is not a
  // substring of any fixture document, so the real `resolveSelector` (run
  // client-side by use-quote-marks.ts, same as production) can never find it
  // and marks it `detached` on its own — no fake status field, the actual
  // "text no longer found" code path. WHY (review-deck V-2, same deck as
  // above): every real seed comment's quote is deliberately an exact
  // substring of its fixture (doc-comments.ts's own top comment), so none of
  // them can show this state without one written to NOT match. Gated behind
  // the param so ordinary (non-review-deck) workbench sessions keep seeing
  // only genuinely anchored fixture comments.
  const detachedDemo: PersistedComment[] = (typeof location !== 'undefined' && new URLSearchParams(location.search).get('docCommentsDetached'))
    ? [{
        id: 'demo-detached',
        path: 'docs/active/plans/2026-09-24-onboarding-redesign.md',
        selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'This sentence was in the plan when the comment was left, but the plan moved on without it.', prefix: '', suffix: '', occurrence: 0 } },
        text: 'Is this still the plan, or did the rewrite drop it?',
        author: 'user',
        createdAt: Date.now() - 60 * 60 * 1000,
        replies: [],
        resolved: false,
        history: [],
      }]
    : [];
  if (detachedDemo.length) comments = [...comments, ...detachedDemo];
  const subs = new Set<(evt: { path: string; projectRoot?: string }) => void>();
  // `projectRoot` on the push (F3, T5 review): mirrors the real watcher —
  // harmless here (the workbench only ever has one fixture project), but
  // keeps this mock's wire shape identical to production's.
  const publish = (path: string, projectRoot?: string) => subs.forEach((cb) => cb({ path, projectRoot }));
  // Refcounted the same shape as the real chokidar relay (doc-comments-
  // watcher.ts) — the workbench never actually pushes an unprompted change
  // (nothing else writes to this fixture concurrently), but tracking refs
  // honestly is what a mock-shim contract test can assert against.
  const watchRefs = new Map<string, number>();

  function findIndex(id: string): number { return comments.findIndex((c) => c.id === id); }

  return {
    list: async (path: string, _projectRoot?: string) => ({ ok: true, comments: comments.filter((c) => c.path === path) }),
    // `id` (F4, T5 review): the renderer now mints and sends this — honored
    // here instead of minting a fresh one, mirroring the real store's own
    // (now caller-supplied-id-first) `addComment`.
    add: async (path: string, selector: CommentSelector, text: string, author: CommentAuthor, projectRoot?: string, id?: string) => {
      // Mirrors ipc-handlers.ts's own `reqStr` refusal — an empty `text` is
      // never written, same as the real store.
      if (!text) return { ok: false, error: 'missing-field', field: 'text' };
      if (docCommentsFailCode) return { ok: false, error: docCommentsFailCode };
      const realId = id ?? `c-${Math.random().toString(36).slice(2, 10)}`;
      const comment: PersistedComment = { id: realId, path, selector, text, author, createdAt: Date.now(), replies: [], resolved: false, history: [] };
      comments = [...comments, comment];
      publish(path, projectRoot);
      return { ok: true, id: realId };
    },
    reply: async (path: string, id: string, text: string, author: CommentAuthor, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      const c = comments[idx];
      // Same rule as the real store's nextReplyId (highest number + 1, so a
      // deleted middle reply never gets its id reused).
      const replyId = `${c.id}-r${Math.max(c.replies.length, ...c.replies.map((r: { id: string }) => Number.parseInt(r.id.slice(`${c.id}-r`.length), 10) || 0)) + 1}`;
      comments = comments.map((x, i) => (i === idx ? { ...c, replies: [...c.replies, { id: replyId, author, text, createdAt: Date.now() }] } : x));
      publish(path, projectRoot);
      return { ok: true };
    },
    resolve: async (path: string, id: string, by: CommentAuthor, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      const c = comments[idx];
      comments = comments.map((x, i) => (i === idx ? { ...c, resolved: true, history: [...c.history, { by, at: Date.now(), action: 'resolved' as const }] } : x));
      publish(path, projectRoot);
      return { ok: true };
    },
    reopen: async (path: string, id: string, by: CommentAuthor, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      const c = comments[idx];
      comments = comments.map((x, i) => (i === idx ? { ...c, resolved: false, history: [...c.history, { by, at: Date.now(), action: 'reopened' as const }] } : x));
      publish(path, projectRoot);
      return { ok: true };
    },
    move: async (path: string, id: string, newSelector: CommentSelector, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      comments = comments.map((x, i) => (i === idx ? { ...x, selector: newSelector } : x));
      publish(path, projectRoot);
      return { ok: true };
    },
    // Edit/delete (2026-09-28, real on every surface): E-2 (anyone's
    // comment/reply) means no author/`by` check here, mirroring resolve/
    // reopen's own shape above but with no such argument at all.
    edit: async (path: string, id: string, text: string, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      if (!text) return { ok: false, error: 'missing-field', field: 'text' };
      comments = comments.map((x, i) => (i === idx ? { ...x, text } : x));
      publish(path, projectRoot);
      return { ok: true };
    },
    editReply: async (path: string, id: string, replyId: string, text: string, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      if (!text) return { ok: false, error: 'missing-field', field: 'text' };
      const c = comments[idx];
      if (!c.replies.some((r) => r.id === replyId)) return { ok: false, error: 'comment-not-found' };
      comments = comments.map((x, i) => (i === idx ? { ...c, replies: c.replies.map((r) => (r.id === replyId ? { ...r, text } : r)) } : x));
      publish(path, projectRoot);
      return { ok: true };
    },
    // E-3: deleting a thread's first comment deletes the whole thread — true
    // for free here too, since a thread IS one PersistedComment plus its
    // nested `replies`; removing the record removes every reply with it.
    delete: async (path: string, id: string, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      comments = comments.filter((_, i) => i !== idx);
      publish(path, projectRoot);
      return { ok: true };
    },
    deleteReply: async (path: string, id: string, replyId: string, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      const c = comments[idx];
      if (!c.replies.some((r) => r.id === replyId)) return { ok: false, error: 'comment-not-found' };
      comments = comments.map((x, i) => (i === idx ? { ...c, replies: c.replies.filter((r) => r.id !== replyId) } : x));
      publish(path, projectRoot);
      return { ok: true };
    },
    watch: async (path: string, _projectRoot?: string) => {
      watchRefs.set(path, (watchRefs.get(path) ?? 0) + 1);
      return { ok: true };
    },
    unwatch: async (path: string, _projectRoot?: string) => {
      const n = (watchRefs.get(path) ?? 1) - 1;
      if (n <= 0) watchRefs.delete(path); else watchRefs.set(path, n);
      return { ok: true };
    },
    onChanged: (cb: (evt: { path: string; projectRoot?: string }) => void) => {
      subs.add(cb);
      return () => { subs.delete(cb); };
    },
  };
}

/** Scenario-specific in-memory pages. Pins publish like the real host. */
function createPagesMock(scenario: string): PagesBridge {
  const empty = scenario === 'empty';
  const site = scenario === 'site';
  // WHY: public output is anonymized at both fake response doors, without
  // renaming the shared pretend house used by the internal screenshot variants.
  const publicTexts = (texts: string[]) => site ? texts.map((text) => siteHomeValue(text) as string) : texts;
  // Live sockets (page-live-socket.ts's twin): who holds which, and who listens.
  const liveSockets = new Map<string, { page: string; frame: string; live: ReturnType<typeof fakeHomeAssistantLive> }>();
  // WHY (review F12): a session is dropped by socketClose only; a page that goes away without closing (the tab navigates or
  // unloads) left its session in the pretend house's list, iterated by every later change. Close them all when the tab goes.
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('pagehide', () => { for (const s of liveSockets.values()) s.live.close(); liveSockets.clear(); });
  const socketSubs = new Set<(e: PageSocketEvent) => void>();
  let liveSeq = 0;
  const liveVideos = new Set<string>();
  const emitSocket = (e: PageSocketEvent) => { for (const cb of [...socketSubs]) cb(e.kind === 'messages' ? { ...e, texts: publicTexts(e.texts) } : e); };
  // Office is built in, so it is listed in every scenario — even the empty one.
  // Unpinned, as a new install has it: pinning it filled the header's fourth slot,
  // and the resume journey's All Sessions click then raced the session strip
  // re-packing under verify.sh's load (failed 2 of 4 runs, 2026-09-28).
  let pages: PageDocument[] = [OFFICE_PAGE, ...(empty ? [] : site ? seedSitePages() : seedPages())];
  // `?pagesKit=1`: the Pages kit's showcase page is listed too (fixtures/kit-pieces-page.ts), so every
  // kit piece can be photographed; any other value opens that section first at phone width
  // (`?pagesKit=controls`). WHY only on request: the Pages list on every other screen keeps its cards.
  const pagesKit = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('pagesKit') : null;
  if (pagesKit && !site) pages = [...pages, kitPiecesPage(pagesKit === '1' ? null : pagesKit)];
  // `?pagesMenu=kind` (with `?pagesKit=1`): the Kit pieces page opens with its Meal dropdown open, so
  // the page kit's own dropdown list (page-kit.ts PAGE_KIT_JS) can be photographed open. WHY the kit
  // page: the Week planner sample that used to show it was removed (2026-10-16).
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('pagesMenu') === 'kind') {
    pages = pages.map((p) => (p.id !== 'page-kit-pieces' ? p : { ...p, data: { ...((p.data as Record<string, unknown> | null) ?? {}), demoMenu: 'k-meal' } }));
  }
  // `?pagesHome=connected` opens the Home page already allowed at the
  // Tailscale address, so its running state is a screen of its own rather
  // than something only a click-through reaches (home-device deck review).
  // `?pagesHome=refused`: the address box already holds a website, so the
  // refusal and its explanation are a screen too.
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('pagesHome') === 'refused') {
    pages = pages.map((p) => (p.id !== 'page-home' ? p : { ...p, connections: (p.connections ?? []).map((c) => (c.kind === 'device' ? { ...c, address: 'my-home.example.com' } : c)) }));
  }
  // `?pagesHome=connected`: one room's lights card open (with a palette), the
  // rest folded, two favourites starred. `?pagesHome=edit`: the same page in
  // Edit mode (home-page-v2 round 4).
  const homeView = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('pagesHome') : null;
  // `?pagesHome=remote`: Destin's Room with its TV's remote open (round 5).
  // Round 4: `?pagesHome=view-lights|view-media|view-climate|view-problems`
  // opens on that chip's page; `settings` opens the gear's panel.
  // `camera-limited` is the Cameras tab with Google refusing every live start (the page's back-off, fake-camera.ts).
  const chipView = homeView && homeView.startsWith('view-') ? homeView.slice(5) : homeView === 'camera-limited' ? 'cameras' : homeView === 'lights-colour' ? 'lights' : homeView && /^thermo-\d+-climate/.test(homeView) ? 'climate' : null;
  // `chips-pills|chips-sentence|chips-tiles`: the main page in that chip style.
  const chipStyle = homeView && homeView.startsWith('chips-') ? homeView.slice(6) : null;
  // `group`: Destin's Room soundbar with its Sonos tick list open (round 5).
  // `device`: the Floor lamp's pop-up open (round 5); `view-activity` is the
  // Activity tab, through the same switch as the other pills.
  // `camera`: only the cameras, so the camera card (recent events, Watch live)
  // is the whole picture instead of something far down a long page.
  // `camera-events`: the same, with cameras whose events have no recording (fake-home-assistant.ts `fakeHomeAssistantCameraEvents`).
  const onlyCameras = homeView === 'camera' || homeView === 'camera-events';
  // `remote`: the Home page with the TV's remote open and nothing else in the way (every other device hidden), so the card is the whole picture.
  const tvOnly = fakeHomeAssistantIds().filter((id) => id !== 'media_player.destins_room_google_tv' && id !== 'remote.destins_room_tv_remote');
  // `v-<task>-<key>`: one redesign option (fixtures/home-variants/), on the
  // connected page, starting from the option's own saved data if it has any.
  const variant = homeView && homeView.startsWith('v-') ? findHomeVariant(homeView.slice(2)) : null;
  // `media-group`: the Media tab with two speakers playing one song together, so the Playing together box can be seen (the pretend house has
  // none by default). WHY the speakers are changed here and not in the pretend house's own list: other screens and tests rely on it as it is.
  if (homeView === 'media-group') {
    const song = { state: 'playing', title: 'Weightless \u2014 Marconi Union', app: 'Spotify', group: ['media_player.living_room_speaker', 'media_player.roam_2'] };
    fakeHomeAssistantSet('media_player.living_room_speaker', song); fakeHomeAssistantSet('media_player.roam_2', song);
  }
  // `thermo-<now>[-climate][-auto]`: only the thermostat, with the room at <now> degrees (50 and 90 are the dial's two ends), on the Home tab's
  // narrow card or, with -climate, the Climate tab's big dial; -auto puts it in Auto (a low and a high). WHY: the dial's "Now" label must be seen
  // at the extremes beside the - and + buttons (owner's concern). Changed here, not in the pretend house's list: other screens rely on it as it is.
  const thermo = homeView ? /^thermo-(\d+)(-climate)?(-auto)?$/.exec(homeView) : null;
  if (thermo) fakeHomeAssistantSet('climate.thermostat', { cur: Number(thermo[1]), ...(Number(thermo[1]) < 60 && !thermo[3] ? { state: 'heat', action: 'heating' } : {}) /* WHY: a cold room is heating, so the cold and hot pictures differ by more than the small number next to the line (shoot --check's LOOK-ALIKE test is coarse; the 50-degree and 90-degree pictures are genuinely different screens) */, ...(thermo[3] ? { state: 'heat_cool', target: null, tlo: Math.max(50, Number(thermo[1]) - 3), thi: Math.min(90, Number(thermo[1]) + 3), action: 'idle' } : {}) });
  if (onlyCameras || homeView === 'view-cameras' || homeView === 'camera-limited') fakeHomeAssistantNestSignedIn(true); // events need the Nest account working
  if (homeView === 'camera-events') fakeHomeAssistantCameraEvents(true);
  fakeCameraRefuse(homeView === 'camera-limited' ? FAKE_RATE_LIMIT_WHY : null);
  if (site || onlyCameras || homeView === 'connected' || homeView === 'edit' || homeView === 'remote' || homeView === 'remote-media' || homeView === 'remote-wide' || homeView === 'media-group' || homeView === 'group' || homeView === 'device' || chipView || homeView === 'settings' || chipStyle || variant || thermo) {
    pages = pages.map((p) => (p.id !== 'page-home' ? p : {
      ...p,
      // WHY (screenshots only): the page's first-load rise of room cards runs for about a second, and a picture taken during it misses room cards
      // 2 and up. The shoot tool sets window.__shootInflight in this window (and nothing else does), so only then is the page's own
      // __feelOff switch (home-assistant-page-feel.ts) turned on. Destin's live panes and his real app never set it: motion is unchanged.
      ...(() => {
        const shooting = typeof window !== 'undefined' && typeof (window as unknown as { __shootInflight?: number }).__shootInflight === 'number';
        const wide = (h: string) => (homeView === 'remote-wide' ? h.replace('</head>', '<style>.yc-page { max-width: none !important; }</style></head>') : h); // remote-wide: the page's own width cap lifted, so a 1900 px window gives a ~1700 px card
        const still = (h: string) => wide(shooting ? h.replace('<body>', '<body><script>window.__feelOff = true;</script>') : h);
        return variant ? { html: withHomeVariant(p.html, variant) } /* WHY not still(): redesign options carry their own motion switches, and a motion-only option must keep looking different from its 'before' */ : shooting || homeView === 'remote-wide' ? { html: still(p.html) } : {};
      })(),
      connections: (p.connections ?? []).map((c) => (c.kind === 'device' ? { ...c, address: site ? 'home.demo.invalid:8123' : '100.99.234.114:8123', approved: true, savedKey: true } : c)),
      refresh: { at: new Date().toISOString(), failed: false },
      data: variant?.data ? variant.data : thermo && !thermo[2] ? { hidden: fakeHomeAssistantIds().filter((id) => id !== 'climate.thermostat'), startOpen: ['upstairs'] } : onlyCameras ? { hidden: fakeHomeAssistantIds().filter((id) => !id.startsWith('camera.')), startOpen: [] } : homeView === 'group' ? { groupOpen: ['media_player.destins_room'] } : homeView === 'device' ? { dlg: 'light.living_room_lamp' } : chipStyle ? { chipStyle, startOpen: ['destins_room'] } : chipView ? { view: chipView, startScenes: ['destins_room'], ...(chipView === 'lights' ? { startOpen: ['destins_room'] } : {}), ...(homeView === 'lights-colour' ? { startPalettes: ['light.desk_backlight'] } : {}) } : homeView === 'settings' ? { settingsOpen: true } : homeView === 'remote' ? { remote: ['remote.destins_room_tv_remote'], startOpen: ['destins_room'], hidden: tvOnly } : homeView === 'remote-media' ? { view: 'media', remote: ['remote.destins_room_tv_remote'] } : homeView === 'remote-wide' ? { view: 'media', remote: ['remote.destins_room_tv_remote'], hidden: tvOnly } : homeView === 'media-group' ? { view: 'media' } : {
        startOpen: ['destins_room'], startPalettes: ['light.desk_backlight'],
        fav: ['light.living_room_lamp', 'climate.thermostat'],
        ...(homeView === 'edit' ? { editing: true } : {}),
      },
    }));
  }
  // One key is saved from the start (Trip board uses it), so the Weather page
  // can show "Uses your saved OpenWeather key".
  const savedServices = new Map<string, string>(empty || site ? [] : [['OpenWeather', 'api.openweathermap.org']]);
  const subs = new Set<(p: PageSummary[]) => void>();
  // Set while a Home page screen waits for its first answer from the pretend house (see get).
  let homeFirstAnswer: (() => void) | null = null;
  const summaries = () => pages.map(({ html: _html, data: _data, ...rest }) => rest);
  const publish = () => subs.forEach((cb) => cb(summaries()));
  return {
    list: async () => summaries(),
    get: async (id) => {
      const page = pages.find((p) => p.id === id);
      // WHY (2026-10-05): a Home page screen was still shot "Loading your rooms…" (creme, twice in a day) — between the
      // frame starting and its first request to the pretend house nothing is in flight, so the tool saw a quiet page.
      // Count the page as in flight from here until its first answer has come back and had a moment to draw (cap 8 s).
      // Only a page that HAS an approved device connection will ask the house anything: the approval screens never do, and
      // holding them would make every later wait on that screen run to its full cap (review F2).
      // The shoot tool's first wait is capped at 3 s, so the hold also publishes a deadline (window.__shootHoldUntil) that
      // scripts/shoot/engine.mjs STILL honours: the wait lasts as long as the hold, not the shorter cap (review F1).
      if (id === 'page-home' && page?.connections?.some((c) => c.kind === 'device' && c.approved)) {
        const w = window as unknown as { __shootInflight?: number; __shootHoldUntil?: number };
        if (typeof w.__shootInflight === 'number' && !homeFirstAnswer) {
          w.__shootInflight += 1;
          // WHY 30 s, not 8 (2026-11-18, load-flaky-tests): at load 58-149 the house's first answer took longer than 8 s, the hold
          // gave up and `page-home` was shot "Loading your rooms…", tripping the look-alike check. The hold ends the moment the
          // answer lands (homeFirstAnswer, +250 ms), so the longer cap costs nothing on a quiet machine (same reasoning as below).
          w.__shootHoldUntil = performance.now() + 30000;
          let held = true;
          const release = () => { if (!held) return; held = false; homeFirstAnswer = null; w.__shootHoldUntil = 0; w.__shootInflight = (w.__shootInflight ?? 1) - 1; };
          homeFirstAnswer = () => { setTimeout(release, 250); };
          setTimeout(release, 30000);
        }
      }
      // WHY (2026-10-21, `shoot --check` failed once under heavy load, then passed): the `#menu-open` screen opens the
      // kit's dropdown INSIDE the page frame on the frame's load event, after the screen already counts as showing. A
      // busy machine let the check press Escape before the list was open, so Escape closed the whole page. The screen's
      // `frameReady` waits for the list; this hold waits for the page to say it has the keyboard, so Escape goes to the list.
      // WHY the app gives the focus (2026-12-16): Chrome refuses it to a sandboxed page nobody has pressed in yet, however
      // often the page asks, so waiting for the page to take it ran out every time. A person's press gives it the same way.
      if (id === 'page-kit-pieces' && (page?.data as { demoMenu?: string } | null)?.demoMenu) {
        const w = window as unknown as { __shootInflight?: number; __shootHoldUntil?: number };
        if (typeof w.__shootInflight === 'number') {
          w.__shootInflight += 1;
          // WHY 30 s, not 8 (2026-10-22): this hold ends the moment the page has the keyboard, so the long cap only matters on a very busy machine.
          w.__shootHoldUntil = performance.now() + 30000;
          // (Merge: this replaces master's 2026-12-16 focus-on-load hand-off, which the paragraph below explains loses the focus.)
          // WHY the app gives the focus when the PAGE asks, and the hold ends when the page says it has the keyboard
          // (2026-12-18, the flake's cause, reproduced 3/3 by focusing the frame the moment it was inserted): a focus given
          // before the sandboxed page's own document has replaced the frame's first blank one is lost — this side still sees
          // the frame focused (the old "until activeElement is the IFRAME" ended here), the page never gets the keyboard, and
          // its list stays open with the keyboard on its body for the whole 30 s. The page asks only once it has loaded and
          // only while it lacks the keyboard (kit-pieces-page.ts), so this never blurs a frame whose list holds the keyboard.
          // WHY blur first: focusing an element that is already focused does nothing, and a lost focus looks focused here.
          // WHY at most every 500 ms: the page asks every 100 ms, so an ask already on its way when the focus arrives must not
          // blur the frame again (that would close the list it just opened); a real loss is still answered half a second later.
          let held = true, lastGive = -Infinity;
          const release = () => { if (!held) return; held = false; window.removeEventListener('message', heard); w.__shootHoldUntil = 0; w.__shootInflight = (w.__shootInflight ?? 1) - 1; };
          const heard = (e: MessageEvent) => {
            const type = (e.data as { type?: unknown } | null)?.type;
            if (type !== 'yc-workbench-frame-keyboard' && type !== 'yc-workbench-frame-wants-keyboard') return;
            const frame = [...document.querySelectorAll('iframe')].find((f) => f.contentWindow === e.source);
            if (!frame) return;
            if (type === 'yc-workbench-frame-keyboard') { release(); return; }
            if (document.activeElement !== frame) { frame.focus(); lastGive = performance.now(); }
            else if (performance.now() - lastGive >= 500) { frame.blur(); frame.focus(); lastGive = performance.now(); }
          };
          window.addEventListener('message', heard);
          setTimeout(release, 30000);
        }
      }
      return page
        ? { ok: true, page }
        : { ok: false, failure: { kind: 'missing', message: 'This page is no longer in your library.' } };
    },
    setPinned: async (id, pinned) => {
      pages = pages.map((p) => (p.id === id ? { ...p, pinned } : p));
      publish();
      return summaries();
    },
    // Page data lives for the tab: reopen the page and it is still there, which
    // is exactly what the real store gives across app restarts and devices.
    setData: async (id, data) => {
      if (!pages.some((p) => p.id === id)) return { ok: false, message: 'This page is no longer in your library.' };
      pages = pages.map((p) => (p.id === id ? { ...p, data } : p));
      return { ok: true };
    },
    // The workbench never reaches the network: every fixture page's numbers are
    // baked in. The door still answers, so a page that calls it gets an honest
    // refusal rather than a promise that never settles.
    // The one exception: an allowed device connection is answered by the
    // pretend Home Assistant, so the Home page can be operated end to end.
    // Plaid (finance dashboard): the practice app has no banks to sign in to. Reading balances answers "not set up"
    // so the Money page keeps its made-up numbers quietly; connecting says why nothing opens.
    plaid: async (_id, req) => (req?.op === 'connect' || req?.op === 'reconnect'
      ? { ok: false as const, op: req.op, code: 'UNSUPPORTED', message: 'The practice app cannot sign in to banks. Try this in YouCoded on your computer.' }
      : { ok: false as const, op: req?.op ?? 'status', code: 'NO_KEYS', message: 'No Plaid keys in the practice app.' }),
    // Programs (spec 2026-10-16): the practice app runs nothing on anyone's computer. It answers a canned,
    // clearly-labelled result so a page's "Run" button can be operated end to end.
    runProgram: async (_id, file, input) => ({ ok: true as const, output: JSON.stringify({ practice: true, file, inputBytes: input.length }), exitCode: 0 }),
    stopPrograms: async () => ({ ok: true as const }),
    fetch: async (id, req) => {
      // WHY: the public household offers no camera media, even the workbench's fake clips.
      if (site && /camera|nest\/event_media|media_source/.test(req.url + JSON.stringify(req.socket ?? {}))) return { ok: false as const, reason: 'network' as const, message: 'Camera media is not available in this demo.' };
      const page = pages.find((p) => p.id === id);
      const device = page?.connections?.find((c) => c.kind === 'device' && c.approved);
      if (device && device.kind === 'device' && req.url.startsWith(`http://${device.address}/`)) {
        // WHY: the screenshot tool waits for requests in flight before it
        // takes a picture, but it only counts window.fetch — these pretend
        // answers never touch it, so under load a Home page screen was shot
        // still "Loading your rooms…" and two different screens came out as
        // the same picture (shoot --check LOOK-ALIKE, 2026-10-03). Counting
        // them makes the tool wait for the page's data like any other.
        const w = window as unknown as { __shootInflight?: number };
        const counted = typeof w.__shootInflight === 'number';
        if (counted) w.__shootInflight = (w.__shootInflight ?? 0) + 1;
        try {
          await delay(120);
          const answer = req.socket ? fakeHomeAssistantSocket(req) : fakeHomeAssistantFetch(req);
          if (answer) return site ? siteHomeAnswer(answer) : answer;
        } finally {
          if (counted) w.__shootInflight = (w.__shootInflight ?? 1) - 1;
          if (id === 'page-home' && homeFirstAnswer) homeFirstAnswer();
        }
      }
      return { ok: false as const, reason: 'network' as const, message: 'The workbench has no network; this page shows saved numbers.' };
    },
    // The live socket, answered by the pretend Home Assistant (never the network).
    // Events arrive a moment AFTER the open's answer, as the real ones do, so the
    // host has the socket's id before anything is said on it.
    socketOpen: async (req) => {
      const device = pages.find((p) => p.id === req.page)?.connections?.find((c) => c.kind === 'device' && c.approved);
      if (!device || device.kind !== 'device' || !/^(https?|wss?):\/\/[^/]+\/api\/websocket/.test(req.url) || new URL(req.url.replace(/^ws/, 'http')).host !== device.address) {
        return { ok: false as const, message: 'The workbench has no network; this page shows saved numbers.' };
      }
      const socket = `ls_mock_${++liveSeq}`;
      // Changes the house makes on its own (a switch pressed elsewhere, a
      // rename) are pushed to the page the way the real device would.
      const live = fakeHomeAssistantLive((texts) => setTimeout(() => { if (liveSockets.has(socket)) emitSocket({ socket, kind: 'messages', texts }); }, 30));
      liveSockets.set(socket, { page: req.page, frame: req.frame, live });
      setTimeout(() => {
        if (!liveSockets.has(socket)) return;
        emitSocket({ socket, kind: 'state', state: 'open' });
        emitSocket({ socket, kind: 'messages', texts: live.opened() });
      }, 30);
      return { ok: true as const, socket };
    },
    socketSend: async (req) => {
      if (site && /camera|media_source/.test(req.text)) return { ok: false as const, message: 'Camera media is not available in this demo.' };
      const s = liveSockets.get(req.socket);
      if (!s || s.page !== req.page || s.frame !== req.frame) return { ok: false as const, message: 'That live connection is not open any more.' };
      const texts = s.live.message(req.text);
      if (texts.length) setTimeout(() => { if (liveSockets.has(req.socket)) emitSocket({ socket: req.socket, kind: 'messages', texts }); }, 30);
      return { ok: true as const };
    },
    socketClose: async (req) => { liveSockets.get(req.socket)?.live.close(); liveSockets.delete(req.socket); return { ok: true as const }; },
    // Camera video: the pretend peer lives in fake-camera.ts and is handed to the real
    // host code through `videoPlayback`; the mock's own part is only main's: answer, then stay quiet.
    videoPlayback: fakeCameraDeps(),
    videoStart: async (req) => {
      if (site) return { ok: false as const, message: 'Camera media is not available in this demo.' };
      const device = pages.find((p) => p.id === req.page)?.connections?.find((c) => c.kind === 'device' && c.id === req.connection && c.approved);
      if (!device || device.kind !== 'device' || !device.videoProfile || !req.target.startsWith(device.videoProfile.targetPrefix)) {
        return { ok: false as const, message: 'The workbench has no camera for that.' };
      }
      const video = `lv_mock_${++liveSeq}`;
      liveVideos.add(video);
      // `?pagesHome=camera-limited`: Google refuses every start (as main would relay it), so the page's back-off can be seen.
      const refused = fakeCameraRefusal();
      if (refused) setTimeout(() => { if (liveVideos.delete(video)) emitSocket({ socket: video, kind: 'video-stopped', why: refused }); }, 60);
      else setTimeout(() => { if (liveVideos.has(video)) emitSocket({ socket: video, kind: 'video-answer', answer: 'v=0\r\n(workbench answer)' }); }, 30);
      return { ok: true as const, video };
    },
    videoStop: async (req) => { liveVideos.delete(req.video); return { ok: true as const }; },
    videoPing: async (req) => (liveVideos.has(req.video) ? { ok: true as const } : { ok: false as const, message: 'That video is not playing any more.' }),
    socketPing: async (req) => (liveSockets.has(req.socket) ? { ok: true as const } : { ok: false as const, message: 'That live connection is not open any more.' }),
    onSocketEvent: (cb) => { socketSubs.add(cb); return () => { socketSubs.delete(cb); }; },
    onChanged: (cb) => { subs.add(cb); return () => { subs.delete(cb); }; },
    // ── Phase 2 (connections) — no backend yet; mock-only.ts carries the rows ──
    // Allow: every waiting line becomes approved, a pasted key becomes a saved
    // key, and the page gets its first "Updated just now".
    approve: async (id, keys, addresses = {}) => {
      await delay();
      pages = pages.map((p) => {
        if (p.id !== id) return p;
        // A device takes the address the person allowed (home-device deck,
        // Q-address), exactly as the real store records it.
        const conns = (p.connections ?? []).map((c) => (c.kind === 'device' && addresses[c.id] ? { ...c, address: addresses[c.id] } : c));
        for (const c of conns) {
          if ((c.kind === 'key' || c.kind === 'device') && keys[c.id] && keys[c.id] !== 'saved') savedServices.set(c.service, c.address);
        }
        // Allowing (or dismissing "code changed") records the current code too.
        return { ...p, codeChanged: false, connections: conns.map((c) => ({ ...c, approved: true, ...(c.kind === 'key' || c.kind === 'device' ? { savedKey: true } : {}) })), refresh: p.refresh ?? (conns.some((c) => c.kind !== 'session') ? { at: new Date().toISOString(), failed: false } : undefined) };
      });
      publish();
      return { ok: true, pages: summaries() };
    },
    // Remove: the line stays listed but goes back to waiting, so the page asks
    // again next time it opens (deck S-remove).
    removeConnection: async (id, connectionId) => {
      pages = pages.map((p) => (p.id !== id ? p : { ...p, refresh: undefined, connections: (p.connections ?? []).map((c) => (c.id === connectionId ? { ...c, approved: false } : c)) }));
      publish();
      return summaries();
    },
    // Refresh always succeeds here, so a failed page can be seen recovering.
    refresh: async (id) => {
      await delay(900);
      pages = pages.map((p) => (p.id === id ? { ...p, refresh: { at: new Date().toISOString(), failed: false } } : p));
      publish();
      return summaries();
    },
    savedKeys: async () => listSavedKeys(),
    // A key is service AND address, so the workbench deletes by both — the real
    // store cannot offer one page's key to another page's host.
    deleteSavedKey: async (service, address) => {
      if (savedServices.get(service) === address) savedServices.delete(service);
      pages = pages.map((p) => ({ ...p, refresh: p.connections?.some((c) => c.kind === 'key' && c.service === service) ? undefined : p.refresh, connections: p.connections?.map((c) => (c.kind === 'key' && c.service === service ? { ...c, approved: false, savedKey: false } : c)) }));
      publish();
      return listSavedKeys();
    },
  };
  function delay(ms = 350) { return new Promise((r) => setTimeout(r, ms)); }
  function listSavedKeys(): SavedPageKey[] {
    return [...savedServices.entries()].map(([service, address]) => ({
      service, address,
      usedBy: pages.filter((p) => p.connections?.some((c) => c.kind === 'key' && c.service === service && c.approved)).map((p) => ({ id: p.id, name: p.name })),
    }));
  }
}

/** The built-in Office page as the pages list carries it — the same row main lists. */
const OFFICE_PAGE: PageDocument = { ...OFFICE_PAGE_SUMMARY, html: '', data: null };

/** `window.claude.office` for the workbench — a fake HOST around the real editor (Task 6).
 *  The editor add-on itself is served by scripts/office-workbench-server.mjs on
 *  127.0.0.1:4717 (fixtures/office.ts); `open` hands out that origin, and `invoke` answers the
 *  editor's requests the way main would: `open_file` returns the fixture translated by the
 *  real x2t (the server runs main's own convert()), a save answers 'ok' and writes nothing.
 *  WHY a fake host that still runs x2t: the Office screens then show the real editor with real
 *  content, as Destin reviewed them. */
function createOfficeMock(empty: boolean): OfficeBridge {
  const HOUR = 3_600_000;
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  // WHY `let` lists (card #143 design stage): Home's Rename, Make a copy and Remove from Recent
  // change them, and the next status answer must show it — as main's would.
  let recent: OfficeFile[] = empty ? [] : OFFICE_FILES.map((f, i) => ({ ...f, at: ago([0.4, 5, 30][i] * HOUR) }));
  // Files beyond Recent, so the "In <project>" list has something of its own to show (Recent's
  // files are not repeated there), and more than 12 of them, so "Show all" appears. They open the
  // fixture of their kind.
  const PROJ = '/home/you/Projects/community-garden';
  let projectFiles: OfficeFile[] = empty ? [] : [
    ...OFFICE_FILES.map((f, i) => ({ ...f, at: ago([26, 49, 75][i] * HOUR) })),
    { ...OFFICE_FILES[1], path: `${PROJ}/Volunteer rota.xlsx`, name: 'Volunteer rota.xlsx', at: ago(52 * HOUR) },
    { ...OFFICE_FILES[0], path: `${PROJ}/Grant report.docx`, name: 'Grant report.docx', at: ago(120 * HOUR) },
    ...['Seed order', 'Plot map', 'Compost schedule', 'Harvest log', 'Workshop flyer', 'Meeting notes March', 'Meeting notes April',
      'Budget 2027', 'Tool library', 'Rain barrel quote', 'Bee survey', 'Fall planting', 'Newsletter draft'].map((n, i) => {
      const f = OFFICE_FILES[i % 3];
      const name = `${n}${f.name.slice(f.name.lastIndexOf('.'))}`;
      return { ...f, path: `${PROJ}/archive/${name}`, name, folder: 'archive', at: ago((130 + i * 20) * HOUR) };
    }),
  ];
  const everywhere = () => [...recent, ...projectFiles];
  const withName = (f: OfficeFile, name: string): OfficeFile => ({ ...f, name, path: `${f.path.slice(0, f.path.lastIndexOf('/') + 1)}${name}` });
  let created = 0;
  return {
    status: async () => ({ available: true, recent, project: empty ? null : { name: 'community-garden', files: projectFiles } }),
    // MOCK_ONLY (card #143): Home's row actions, designed ahead of main (mock-only.ts).
    rename: async (path, newName) => {
      const f = everywhere().find((x) => x.path === path);
      if (!f) return { ok: false, message: "Office can't find this file." };
      if (/[\\/]/.test(newName)) return { ok: false, message: 'A name can’t contain / or \\.' };
      if (everywhere().some((x) => x.path !== path && x.folder === f.folder && x.name.toLowerCase() === newName.toLowerCase())) {
        return { ok: false, message: 'A file with that name is already in this folder.' };
      }
      const next = withName(f, newName);
      recent = recent.map((x) => (x.path === path ? next : x));
      projectFiles = projectFiles.map((x) => (x.path === path ? next : x));
      return { ok: true, file: next };
    },
    duplicate: async (path) => {
      const f = everywhere().find((x) => x.path === path);
      if (!f) return { ok: false, message: "Office can't find this file." };
      const dot = f.name.lastIndexOf('.');
      const copy = { ...withName(f, `${f.name.slice(0, dot)} (copy)${f.name.slice(dot)}`), at: new Date().toISOString() };
      projectFiles = [copy, ...projectFiles];
      return { ok: true, file: copy };
    },
    forgetRecent: async (path) => { recent = recent.filter((x) => x.path !== path); },
    create: async (kind) => {
      created += 1;
      const base = OFFICE_FILES.find((f) => f.kind === kind)!;
      const name = `${{ document: 'Untitled document', spreadsheet: 'Untitled spreadsheet', presentation: 'Untitled presentation' }[kind]}${created > 1 ? ` ${created}` : ''}${base.name.slice(base.name.lastIndexOf('.'))}`;
      return { ok: true, file: { ...base, path: `/home/you/Documents/${name}`, name, folder: 'Documents', at: new Date().toISOString() } };
    },
    pick: async () => OFFICE_FILES[0],
    // One token per file (not one 'wb' for all): two documents can be open at once, and the
    // token is how invoke knows which fixture the editor is asking for. The origin is the one
    // local server, so the frames are told apart by their window, as EditorFrame already does.
    open: async (path) => ({ ok: true, token: `wb:${path}`, origin: OFFICE_EDITOR_ORIGIN }),
    invoke: async (token, cmd) => {
      const path = token.slice('wb:'.length);
      const base = path.slice(path.lastIndexOf('/') + 1);
      switch (cmd) {
        case 'open_file': {
          const r = await fetch(`${OFFICE_EDITOR_ORIGIN}/fixtures/${encodeURIComponent(officeFixtureName(path))}`);
          if (!r.ok) throw new Error("Office couldn't open this file.");
          return r.text();
        }
        case 'write_editor_bin': case 'save_file': case 'save_changes': return 'ok';
        // Save As / Export (finish plan Task 2): main's handle for the chosen name, then where it went.
        case 'save_dialog': return `yc-save/${'0'.repeat(32)}/${base}`;
        case 'save_file_as': return { name: base, folder: 'Documents' };
        // Print (Task 3): the workbench has no print window; answer as a cancelled dialog does.
        case 'print_document': return {};
        // The rest answer as main's own defaults do (main/office/office-commands.ts).
        case 'get_current_path': return base;
        case 'recent_files_state': return { enabled: false, files: [] };
        case 'get_system_fonts': return '';
        case 'list_user_dictionaries': return { folders: [], refused: [] };
        case 'recovery_candidates': return [];
        default: return null;
      }
    },
    close: async () => {},
    // "Save a copy…" answers as main would for a failed save whose translation worked.
    saveCopy: async (_token, mode) => (mode === 'check' ? { ok: true, possible: true } : { ok: true, folder: 'Documents', path: '/home/you/Documents/Garden plan (copy).docx', ...(mode === 'again' ? { unchanged: true } : {}) }),
    versions: async () => {
      if (empty) return [];
      const v = (id: string, h: number, reason: OfficeVersion['reason']): OfficeVersion => ({ id, at: ago(h * HOUR), reason, bytes: 37_000 });
      return [v('v4', 0.1, 'autosave'), v('v3', 0.4, 'opened'), v('v2', 3, 'autosave'), v('v1', 26, 'opened')];
    },
    restore: async () => ({ ok: true }),
  };
}

const VOICE_SCRIPT = "Can you look at the budget spreadsheet I sent yesterday? Row 14 is wrong: it says $2,300 but Sarah's invoice was $2,030. Fix it and draft a short reply to her.".split(' ');

/** A self-contained fake of `window.claude.voice`. Exported so the compare view
 *  can mount one composer per readiness state on ONE page (each pane swaps its
 *  own instance in before its InputBar mounts — see registry.tsx `voice-mic`). */
export function createVoiceMock(initial: string | null, opts: { loopReset?: boolean } = {}): NonNullable<Window['claude']['voice']> {
  const engine = 'Parakeet';
  let readiness: VoiceReadiness =
    initial === 'needs-download' ? { state: 'needs-download', engine, sizeMb: 639 }
    : initial === 'downloading' ? { state: 'downloading', engine, sizeMb: 639, percent: 42 }
    : initial === 'unavailable' ? { state: 'unavailable', reason: 'No microphone was found on this computer.' }
    : { state: 'ready', engine };
  const subs = new Set<(e: VoiceEvent) => void>();
  const emit = (e: VoiceEvent) => subs.forEach((cb) => cb(e));
  let timers: number[] = [];
  let words = 0;
  // WHY a flag and not just "are there timers": the contract in voice-types.ts is
  // that `stop` emits EXACTLY ONE `final` — never two. The script auto-stops after
  // two quiet seconds, so a reviewer who holds Space longer than the script used to
  // get a second `final`, which a composer that trusts the contract would paste as
  // a second copy of the whole utterance. Found reviewing T1, 2026-09-05.
  let listening = false;
  const later = (fn: () => void, ms: number) => { timers.push(window.setTimeout(fn, ms)); };
  const clear = () => { timers.forEach((t) => window.clearTimeout(t)); timers = []; };
  const finish = () => {
    if (!listening) return;
    listening = false;
    clear();
    // loopReset: the compare panes that judge the listening feedback restart the
    // mic on a loop; ending with an empty final keeps the box from filling up.
    const text = opts.loopReset ? '' : VOICE_SCRIPT.slice(0, words).join(' ');
    words = 0;
    emit({ type: 'level', value: 0 });
    emit({ type: 'final', text });
  };
  return {
    status: async () => readiness,
    download: async () => {
      let pct = readiness.state === 'downloading' ? readiness.percent : 0;
      const tick = () => {
        pct = Math.min(100, pct + 3);
        // The real download ends in an UNPACK, not in `ready`: the archive is
        // expanded into place, which takes about a minute and reports no
        // believable progress. The fake goes through the same state (briefly)
        // because that card is only ever reviewed here — without it the
        // workbench would show a bar that jumps straight to done and nobody
        // would ever look at the "Almost ready…" screen the real app shows for
        // the longest single minute of the first run.
        readiness = pct < 100
          ? { state: 'downloading', engine, sizeMb: 639, percent: pct }
          : { state: 'unpacking', engine };
        emit({ type: 'readiness', readiness });
        if (pct < 100) later(tick, 90);
        else later(() => { readiness = { state: 'ready', engine }; emit({ type: 'readiness', readiness }); }, 1400);
      };
      tick();
    },
    start: async () => {
      clear();
      words = 0;
      listening = true;
      // Loudness ticks independent of the words, so the meter moves between them.
      const level = () => { emit({ type: 'level', value: 0.2 + Math.random() * 0.7 }); later(level, 90); };
      later(level, 60);
      const step = () => {
        words += 1;
        // The shared rule, not a lookalike: solid up to the last full stop /
        // question mark / exclamation mark, grey after it. The old fake greyed
        // the last two words no matter what, which made the reviewed behaviour
        // and the shipped behaviour two different things.
        const { committed, tail } = splitAtLastSentenceEnd(VOICE_SCRIPT.slice(0, words).join(' '));
        emit({ type: 'partial', committed, tail });
        // "Still working on it". The real host pushes one of these per speech
        // pass and the composer's watchdog arms when they STOP; the fake pushes
        // them for the same reason a fake answers `status()` — so the surface
        // being reviewed behaves like the one that ships.
        emit({ type: 'heartbeat' });
        // The silence stop (Q-3): the script ends, two quiet seconds pass, the mic closes itself.
        if (words < VOICE_SCRIPT.length) later(step, 300 + Math.random() * 160); else later(finish, 2000);
      };
      later(step, 450);
    },
    stop: async () => { finish(); },
    // Cancel emits NOTHING — not even an empty `final`. Emitting one used to be
    // this fake's behaviour and it is wrong in a way that matters: an empty
    // `final` is a real event that means "the mic closed and heard nothing", so
    // a composer that trusts the contract would treat a cancel as a finished
    // utterance and clear the grey words the user had just decided to throw
    // away. The hook returns itself to idle on cancel without being told.
    cancel: async () => { clear(); words = 0; listening = false; },
    // Desktop-only members. The workbench IS the desktop surface, so the fake
    // offers both — the composer decides "am I on a computer that captures its
    // own audio?" by testing whether these exist, and a fake without them would
    // send every review pane down the Android path instead.
    //
    // sendAudio discards what it is given: there is no recogniser behind this
    // fake, the transcript is scripted, and a browser tab has nothing to do with
    // the samples. Accepting them is the point.
    sendAudio: (_chunk: ArrayBuffer, _rms: number) => {},
    // 'granted' because the workbench is reviewed on a machine whose microphone
    // works; the denied wording is reviewed through the `unavailable` fake above.
    micAccess: async () => 'granted' as const,
    onEvent: (cb) => { subs.add(cb); return () => { subs.delete(cb); }; },
  };
}

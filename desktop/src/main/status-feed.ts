// What the status bar shows, and the per-session summaries: built from Claude Code's cache files and live state,
// pushed to windows and phones while someone is looking, with the last-known values remembered per session.
import { webContents, type BrowserWindow } from 'electron';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { IPC } from '../shared/types';
import type { SessionManager } from './session-manager';
import type { WindowRegistry } from './window-registry';
import type { RemoteServer } from './remote-server';
import type { NativeRuntime } from './create-runtime';
import { mergeWithLastKnown } from './last-known';
import { readSettings } from './claude-settings';
import { autoCompactSizes, withAutoCompact } from './claude-auto-compact';
import { startStatusPushGate } from './status-push-gate';
import { startSessionSummaryPush, SESSION_SUMMARY_CHANNEL } from './session-summary-push';
import { getUpdateService } from './update-service';
import { gitBranchLabel } from './git/git-branch-label';
import { setSyncHealthGate, getCopyingBackendIds, type SyncWarning } from './sync-state';
import { getLastSyncByDevice, getSelfLastSyncEpochMs, isSyncSpacesSyncing } from './sync-spaces/service';
import { deriveSelfLastSyncEpochSec } from './sync-spaces/self-sync-status';
import { notifyHostStatus as notifyMeshStatus } from './mesh/watch/app-bridge';

export interface StatusFeedDeps {
  /** Desktop session id -> Claude session id (session-state.ts). */
  sessionIdMap: Map<string, string>;
  sessionManager: SessionManager;
  runtime: NativeRuntime;
  mainWindow: BrowserWindow;
  windowRegistry?: WindowRegistry;
  remoteServer?: RemoteServer;
  send: (channel: string, ...args: any[]) => void;
}

async function readTextFile(filePath: string): Promise<string | null> {
  try {
    return (await fs.promises.readFile(filePath, 'utf8')).trim() || null;
  } catch {
    return null; // missing, or caught mid-write
  }
}

async function readJsonFile(filePath: string): Promise<any> {
  try {
    return JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
  } catch {
    return null; // missing, or caught mid-write
  }
}

export function createStatusFeed(deps: StatusFeedDeps) {
  const { sessionIdMap, sessionManager, runtime, mainWindow, windowRegistry, remoteServer, send } = deps;
  const claudeDir = path.join(os.homedir(), '.claude');
  const usageCachePath = path.join(claudeDir, '.usage-cache.json'); // written by hook-scripts/statusline.sh
  const announcementCachePath = path.join(claudeDir, '.announcement-cache.json');
  const syncWarningsJsonPath = path.join(claudeDir, '.sync-warnings.json');

  const updateService = getUpdateService();
  const getUpdateStatus = () => updateService.getUpdateStatus();
  updateService.fetchLatestRelease().catch(() => { /* benign: offline at launch, checked again later */ });

  async function readSyncWarnings(): Promise<SyncWarning[]> {
    const parsed = await readJsonFile(syncWarningsJsonPath);
    return Array.isArray(parsed) ? parsed : [];
  }

  const lastContext: Record<string, number> = {};
  const lastBranch: Record<string, string> = {};
  const lastStats: Record<string, any> = {};
  // The attention state windows (or the computer's own check) report, so phones draw the same dot colour.
  const attention = new Map<string, string>();

  async function buildStatusData() {
    const home = os.homedir();
    const [claudeSettings, usage, announcement, syncWarnings, syncMarkerRaw, backupMeta, syncLockIsDir, perSession] = await Promise.all([
      readSettings(),
      readJsonFile(usageCachePath),
      readJsonFile(announcementCachePath),
      readSyncWarnings(),
      readTextFile(path.join(home, '.claude', 'toolkit-state', '.sync-marker')),
      readJsonFile(path.join(home, '.claude', 'backup-meta.json')),
      fs.promises.stat(path.join(home, '.claude', 'toolkit-state', '.sync-lock')).then((s) => s.isDirectory(), () => false),
      Promise.all([...sessionIdMap].map(async ([desktopId, claudeId]) => {
        // Native sessions have no Claude status line to write .gitbranch.
        const live = sessionManager.getSession(desktopId);
        const nativeCwd = live?.provider === 'native' ? live.cwd : null;
        const [context, branch, stats] = await Promise.all([
          readTextFile(path.join(home, '.claude', `.context-${claudeId}`)),
          nativeCwd ? gitBranchLabel(nativeCwd) : readTextFile(path.join(home, '.claude', `.gitbranch-${claudeId}`)),
          readJsonFile(path.join(home, '.claude', `.session-stats-${claudeId}.json`)),
        ]);
        return { desktopId, context, branch, stats };
      })),
    ]);
    const updateStatus = getUpdateStatus();

    // Sync-spaces evidence first; the old marker file only exists on Drive/iCloud-only installs.
    const lastSyncEpoch = deriveSelfLastSyncEpochSec(getSelfLastSyncEpochMs(), syncMarkerRaw);
    // A conversation or project-file copy runs outside the lock, so the jobs themselves are asked too.
    const copyingBackendIds = await getCopyingBackendIds();
    const syncInProgress = isSyncSpacesSyncing() || syncLockIsDir || copyingBackendIds.length > 0;
    const lastSyncByDevice = getLastSyncByDevice();

    // statusline.sh writes these files truncate-then-write: a read that lands in between keeps the last value,
    // or the chips would blink off (last-known.ts).
    const contextMap: Record<string, number> = mergeWithLastKnown(
      perSession.map((p) => ({ desktopId: p.desktopId, raw: p.context })),
      lastContext,
      {
        present: (raw) => raw != null,
        parse: (raw) => { const n = parseInt(raw as string, 10); return isNaN(n) ? undefined : n; },
      },
    );
    const gitBranchMap: Record<string, string> = mergeWithLastKnown(
      perSession.map((p) => ({ desktopId: p.desktopId, raw: p.branch })),
      lastBranch,
    );
    const sessionStatsMap: Record<string, any> = mergeWithLastKnown(
      perSession.map((p) => ({ desktopId: p.desktopId, raw: p.stats })),
      lastStats,
    );
    autoCompactSizes.keepOnly(sessionIdMap);
    for (const [desktopId, stats] of Object.entries(sessionStatsMap)) {
      const fixed = withAutoCompact(desktopId, stats, contextMap[desktopId], claudeSettings, process.env);
      sessionStatsMap[desktopId] = fixed.stats;
      if (fixed.percentLeft !== undefined) contextMap[desktopId] = fixed.percentLeft;
    }

    const attentionMap: Record<string, string> = {};
    for (const [desktopId] of sessionIdMap) {
      const state = attention.get(desktopId);
      if (state) attentionMap[desktopId] = state;
    }

    // WHY (two-computer test: a watching device kept showing "AUTO MODE" while the chat's own device was in normal mode): plain mode draws no footer, so a watcher never heard "normal".
    // The device's own record of each session's mode rides the status push, and a watcher shows that one.
    const permissionModeMap: Record<string, string> = {};
    for (const [desktopId] of sessionIdMap) { const m = sessionManager.getSession(desktopId)?.permissionMode; if (m) permissionModeMap[desktopId] = m; }

    const chatgptUsage = runtime.chatgptAuth?.usageForStatus() ?? null;

    return { usage, announcement, updateStatus, syncWarnings, lastSyncEpoch, syncInProgress, copyingBackendIds, lastSyncByDevice, backupMeta, contextMap, gitBranchMap, sessionStatsMap, attentionMap, chatgptUsage, agyUsage: runtime.agy.usageForStatus() ?? null, agyNotice: await runtime.agy.notice() ?? null, permissionModeMap }; // agyUsage: every model group's limits; each chat's screen picks its own. agyNotice: must the first-use notice be accepted
  }

  // Single-flight: an attention change during the 10 s build joins it, so an older payload never lands after a newer.
  let inFlight: ReturnType<typeof buildStatusData> | null = null;
  function buildShared(): ReturnType<typeof buildStatusData> {
    inFlight ??= buildStatusData().finally(() => { inFlight = null; });
    return inFlight;
  }
  // Every 10 s while anyone can see it, deduplicated (rules: status-push-gate.ts).
  const statusPush = startStatusPushGate({
    build: buildShared,
    // The Mesh sends the same numbers to a device watching a chat (does nothing while the Mesh is off).
    deliver: (data) => { send(IPC.STATUS_DATA, data); if (remoteServer) remoteServer.broadcastStatusData(data); notifyMeshStatus(data as never); },
    deliverTo: (windowId, data) => { const wc = webContents.fromId(windowId); if (wc && !wc.isDestroyed()) wc.send(IPC.STATUS_DATA, data); },
    mainWindow, windowRegistry, remoteServer,
  });
  const offAutoCompact = autoCompactSizes.onChange(() => statusPush.push()); // a new size shows at once
  setSyncHealthGate(statusPush.hasAudience); // the sync health check asks the same "is anyone looking"
  // A downloaded update shows at once. Removed in stop(): the update service outlives this registration.
  const offUpdateStatus = updateService.onStatusChange(() => statusPush.push());

  const summaryPush = startSessionSummaryPush({
    records: runtime.records,
    deliver: (payload) => { send(SESSION_SUMMARY_CHANNEL, payload); remoteServer?.broadcast({ type: SESSION_SUMMARY_CHANNEL, payload }); },
    hasAudience: statusPush.hasAudience,
    onPhoneConnected: remoteServer ? (listener) => remoteServer.onStatusChange((status) => { if (status.clientCount > 0) listener(); }) : undefined,
  });
  runtime.records.onSummaryChange(() => summaryPush.notify());

  return {
    push: () => statusPush.push(),
    handTo: statusPush.handTo,
    resendSummaries: () => summaryPush.resend(),
    pushSummaries: () => summaryPush.push(),
    /** Remember a session's attention state and tell phones without waiting for the next tick. */
    noteAttention(sessionId: string, state: string): void {
      attention.set(sessionId, state);
      if (remoteServer) void buildShared().then((data) => remoteServer.broadcastStatusData(data));
    },
    forget(sessionId: string): void {
      attention.delete(sessionId);
      delete lastContext[sessionId];
      delete lastBranch[sessionId];
      delete lastStats[sessionId];
    },
    stop(): void {
      statusPush.stop();
      offUpdateStatus();
      offAutoCompact();
      summaryPush.stop();
    },
  };
}

// Settings → Development. Phones are refused: opening log reading or report filing to a phone is a
// deliberate decision, not to be granted in passing.
import path from 'path';
import os from 'os';
import { IPC } from '../../shared/backend-contract';
import { readLogTail, gatherDiagnostics, summarizeIssue, submitIssue, openDevSessionIn, setupManagedWorkspace, workspaceSetupStatus, clearWorkspaceSetupStatus } from '../dev-tools';
import { readFoldersForUpdate, writeFolders, type SavedFolder } from '../saved-folders';
import { nodeRefusal } from '../prerequisite-installer';
import { log } from '../logger';
import { defineChannel, type MainChannelDef } from './channel-def';

const defaultsPath = () => path.join(os.homedir(), '.claude', 'youcoded-defaults.json');

/** The person's own model, for a ticket rewrite Claude Code cannot do; ipc-handlers.ts binds it. Null = none. */
type OwnModel = (prompt: string, onlyDefault: boolean) => Promise<string | null>;
let ownModel: OwnModel | undefined;
export function bindDev(next: { ownModel: OwnModel }): void { ownModel = next.ownModel; }

/** Register a finished workspace as a saved project folder (NOT a sync space — see setup below). */
function registerWorkspaceFolder(absPath: string, why: string): void {
  try {
    const normalized = path.resolve(absPath);
    const folders = readFoldersForUpdate();
    if (!folders.some((f) => path.resolve(f.path) === normalized)) {
      folders.unshift({ path: normalized, nickname: path.basename(normalized), addedAt: Date.now() } as SavedFolder);
      writeFolders(folders);
    }
  } catch (e) {
    log('WARN', 'dev', `folders.add ${why} failed`, { error: String(e) });
  }
}

export const devChannels: MainChannelDef[] = [
  // The last N lines of the app log, redacted, for the bug-report flow.
  defineChannel({ name: IPC.DEV_LOG_TAIL, kind: 'handle', handler: (maxLines) => readLogTail(typeof maxLines === 'number' ? maxLines : 200) }),
  // Environment snapshot prepended to the log tail in the bug-report flow.
  defineChannel({ name: IPC.DEV_DIAGNOSTICS, kind: 'handle', handler: () => gatherDiagnostics() }),
  // Shells out to `claude -p` for a structured summary, else the person's own model.
  defineChannel({ name: IPC.DEV_SUMMARIZE_ISSUE, kind: 'handle', handler: (args) => summarizeIssue(args, ownModel) }),
  // GitHub when signed in, otherwise a prefilled browser URL.
  defineChannel({ name: IPC.DEV_SUBMIT_ISSUE, kind: 'handle', handler: (args) => submitIssue(args) }),
  // Setup runs in main so closing the dialog cannot cancel it. A saved folder, NOT a sync space:
  // that would push this large tree to the user's backup unannounced.
  defineChannel({
    name: IPC.DEV_SETUP_WORKSPACE, kind: 'handle', desktopOnly: true,
    handler: () => setupManagedWorkspace((absPath) => registerWorkspaceFolder(absPath, 'post-setup')),
  }),
  defineChannel({ name: IPC.DEV_SETUP_STATUS, kind: 'handle', desktopOnly: true, handler: () => workspaceSetupStatus() }),
  defineChannel({ name: IPC.DEV_SETUP_CLEAR, kind: 'handle', desktopOnly: true, handler: () => { clearWorkspaceSetupStatus(); } }),
  defineChannel({
    name: IPC.DEV_OPEN_SESSION_IN, kind: 'handle', desktopOnly: true,
    handler: async (args, ctx) => {
      if (!ctx.desktop) throw new Error('The session manager is not available.');
      // A Claude Code conversation like any other: without these it opens dead (the same checks session:create makes).
      const refusal = await nodeRefusal('for this kind of session');
      if (refusal) throw new Error(refusal);
      await ctx.desktop.sessionManager.ensureClaudeCode();
      return openDevSessionIn(args, { defaultsPrefPath: defaultsPath(), sessionManager: ctx.desktop.sessionManager, homedir: os.homedir });
    },
  }),
];

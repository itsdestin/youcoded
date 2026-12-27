import { categorizeArtifact } from '../../shared/artifacts/categorization';
import { resolveTrackedPath } from '../../shared/artifacts/resolve-tracked-path';
import type { TranscriptEvent } from '../../shared/types';
import { appToolOf } from '../utils/app-tool-words';

/**
 * Turns tool events into `appendVersion` calls and refreshes that session's drawer list. A Read is
 * recorded on its call; everything that changes or delivers a file is recorded on its successful RESULT.
 *
 * The refresh is debounced per session: opening an old conversation replays every tool
 * call in one burst, and one listSession per event reads a multi-MB sidecar each time.
 */

interface TrackerAppendArgs {
  path: string;
  kind: 'internal' | 'external';
  absolutePath: string | null;
  type: 'create' | 'edit' | 'read' | 'delivered';
  author: 'agent';
  toolUseId?: string;
  comment?: true;
}

export interface ArtifactToolUseTrackerDeps {
  getSessions: () => ReadonlyArray<{ id: string; cwd?: string }> | undefined;
  getSessionArtifacts: (sessionId: string) => ReadonlyArray<{ kind: string; path?: string; absolutePath?: string | null }>;
  appendVersion: (projectRoot: string, sessionId: string, args: TrackerAppendArgs) => Promise<unknown>;
  listSession: (sessionId: string, projectRoot: string) => Promise<{ ok?: boolean; artifacts?: unknown[] } | undefined>;
  onSessionArtifacts: (sessionId: string, artifacts: unknown[]) => void;
  refreshDelayMs?: number;
  log?: (message: string, error: unknown) => void;
  /** Is this chat one another device runs? Its tool calls name THAT device's files: this device records nothing for them (no sidecar write, no list read). */
  isWatched?: (sessionId: string) => boolean;
}

export interface ArtifactToolUseTracker {
  handle: (event: TranscriptEvent) => void;
  dispose: () => void;
}

const DEFAULT_REFRESH_DELAY_MS = 250;
const TRACKED_TOOLS = ['Write', 'Edit', 'MultiEdit', 'Read', 'SendUserFile', 'MakeDocument'];
// What Write answers when the file was already there: the own engine's words, then Claude Code's.
const REPLACED = /^(?:Overwrote |The file [\s\S]* has been (?:updated|overwritten))/;
// Calls waiting for their answer: one can be refused by the person or fail (missing path, bad content), and
// must then leave no trace. Capped so sessions dying mid-call cannot grow it.
const PENDING_CALLS_CAP = 200;

export function createArtifactToolUseTracker(deps: ArtifactToolUseTrackerDeps): ArtifactToolUseTracker {
  const refreshDelayMs = deps.refreshDelayMs ?? DEFAULT_REFRESH_DELAY_MS;
  const log = deps.log ?? ((m, e) => console.error(m, e));
  const pendingRefresh = new Map<string, { timer: ReturnType<typeof setTimeout>; projectRoot: string }>();
  let disposed = false;

  type Held = 'delivered' | 'create' | 'edit' | 'read';
  const pendingCalls = new Map<string, { sessionId: string; files: string[]; type: Held; comment?: true; write?: boolean }>();
  // Commands waiting for their answer: one can delete or move a listed file, which no file event reports.
  const pendingCommands = new Map<string, string>();

  const holdCall = (sessionId: string, toolUseId: string | undefined, raw: unknown[], type: Held, comment?: true, write?: boolean) => {
    if (!toolUseId) return;
    const files = raw.filter((f): f is string => typeof f === 'string' && f.length > 0);
    if (!files.length) return;
    if (pendingCalls.size >= PENDING_CALLS_CAP) pendingCalls.delete(pendingCalls.keys().next().value as string);
    pendingCalls.set(toolUseId, { sessionId, files, type, comment, write });
  };

  const settleCall = (toolUseId: string | undefined, isError: boolean, result: unknown) => {
    if (!toolUseId) return;
    const commandSession = pendingCommands.get(toolUseId);
    if (commandSession) {
      // A failed command can still have removed something.
      pendingCommands.delete(toolUseId);
      const cwd = deps.getSessions()?.find?.((s) => s.id === commandSession)?.cwd;
      if (cwd) scheduleRefresh(commandSession, cwd);
      return;
    }
    const pending = pendingCalls.get(toolUseId);
    if (!pending) return;
    pendingCalls.delete(toolUseId);
    if (isError) return;
    const session = deps.getSessions()?.find?.((s) => s.id === pending.sessionId);
    const projectRoot: string = session?.cwd ?? '';
    if (!projectRoot) return;
    // One append per file sharing the toolUseId: main dedupes replays per artifact record.
    const appends = pending.files.map((file) => {
      const resolved = resolveTrackedPath(file, projectRoot);
      const args: TrackerAppendArgs = {
        path: resolved.path, kind: resolved.kind, absolutePath: resolved.absolutePath,
        // A Write over a file that was already there is a change to it, not its creation.
        type: pending.write && REPLACED.test(String(result ?? '')) ? 'edit' : pending.type, author: 'agent', toolUseId, ...(pending.comment ? { comment: true } : {}),
      };
      return Promise.resolve(deps.appendVersion(projectRoot, pending.sessionId, args))
        .catch((e) => log('[artifact-tracker] appendVersion (on result) failed', e));
    });
    void Promise.all(appends).finally(() => scheduleRefresh(pending.sessionId, projectRoot));
  };

  const scheduleRefresh = (sessionId: string, projectRoot: string) => {
    if (disposed) return;
    const prior = pendingRefresh.get(sessionId);
    if (prior) clearTimeout(prior.timer);
    const timer = setTimeout(() => {
      pendingRefresh.delete(sessionId);
      if (disposed) return;
      Promise.resolve(deps.listSession(sessionId, projectRoot))
        .then((res) => {
          if (disposed) return;
          // The tab may have closed meanwhile; loading would re-create the list
          // SESSION_REMOVED just freed.
          if (!deps.getSessions()?.some?.((s) => s.id === sessionId)) return;
          if (res && res.ok && Array.isArray(res.artifacts)) deps.onSessionArtifacts(sessionId, res.artifacts);
        })
        .catch((e) => log('[artifact-tracker] listSession failed', e));
    }, refreshDelayMs);
    pendingRefresh.set(sessionId, { timer, projectRoot });
  };

  const handle = (event: TranscriptEvent) => {
    if (disposed) return;
    if (!event?.type || !event?.sessionId) return;
    // WHY first: a watched chat's tool calls name the OTHER device's files; recording them would write a sidecar under whatever folder of this device has the same path.
    if (deps.isWatched?.(event.sessionId)) return;
    if (event.type === 'tool-result') { settleCall(event.data?.toolUseId, event.data?.isError === true, event.data?.toolResult); return; }
    if (event.type !== 'tool-use') return;
    const toolName: string = event.data?.toolName ?? '';
    const isRead = toolName === 'Read';
    const input = event.data?.toolInput ?? {};
    // A commented file belongs in Session files. A Word or Excel file holds its comments, so it was changed.
    const comment = appToolOf(toolName);
    if (comment?.kind === 'comments') {
      const inside = /\.(docx|xlsx)$/i.test(String(input.path));
      if (comment.bare !== 'ReadFileComments') holdCall(event.sessionId, event.data?.toolUseId, [input.path], inside ? 'edit' : 'read', inside || undefined);
      return;
    }
    if ((toolName === 'Bash' || toolName === 'PowerShell') && event.data?.toolUseId) {
      if (pendingCommands.size >= PENDING_CALLS_CAP) pendingCommands.delete(pendingCommands.keys().next().value as string);
      pendingCommands.set(event.data.toolUseId, event.sessionId);
      return;
    }
    if (!TRACKED_TOOLS.includes(toolName)) return;
    if (toolName === 'SendUserFile') { holdCall(event.sessionId, event.data?.toolUseId, Array.isArray(input.files) ? input.files : [], 'delivered'); return; }
    if (toolName === 'MakeDocument') { holdCall(event.sessionId, event.data?.toolUseId, [input.file_path], 'create'); return; }
    const targetPath = (typeof input.file_path === 'string' && input.file_path) || (typeof input.path === 'string' && input.path) || '';
    if (!targetPath) return;
    if (!isRead) {
      const write = toolName === 'Write';
      holdCall(event.sessionId, event.data?.toolUseId, [targetPath], write ? 'create' : 'edit', undefined, write);
      return;
    }

    // Reads are tracked for documents only; code and config reads would flood the drawer.
    if (categorizeArtifact(targetPath) !== 'document') return;

    // Transcript events don't carry cwd.
    const session = deps.getSessions()?.find?.((s) => s.id === event.sessionId);
    const projectRoot: string = session?.cwd ?? '';
    if (!projectRoot) return;
    const sessionId = event.sessionId;

    // Only the first read of a doc appends a 'read' version, so repeats don't stack or
    // bump lastModified on a real artifact.
    const known = deps.getSessionArtifacts(sessionId) ?? [];
    const tnorm = targetPath.replace(/\\/g, '/');
    const already = known.some((a) => {
      const aPath = (a.kind === 'internal' ? a.path : a.absolutePath) ?? '';
      const an = aPath.replace(/\\/g, '/');
      return an === tnorm || tnorm.endsWith('/' + an) || an.endsWith('/' + tnorm);
    });
    if (already) return;

    // resolveTrackedPath decides internal vs external and remaps paths recorded on another
    // device (a resumed conversation), which would otherwise show as "deleted".
    const resolved = resolveTrackedPath(targetPath, projectRoot);

    const toolUseId = typeof event.data?.toolUseId === 'string' && event.data.toolUseId ? event.data.toolUseId : undefined;
    const appendArgs: TrackerAppendArgs = {
      path: resolved.path,
      kind: resolved.kind,
      absolutePath: resolved.absolutePath,
      type: 'read',
      author: 'agent',
      ...(toolUseId ? { toolUseId } : {}),
    };
    Promise.resolve(deps.appendVersion(projectRoot, sessionId, appendArgs))
      .catch((e) => log('[artifact-tracker] appendVersion failed', e))
      .finally(() => scheduleRefresh(sessionId, projectRoot));
  };

  const dispose = () => {
    disposed = true;
    for (const { timer } of pendingRefresh.values()) clearTimeout(timer);
    pendingRefresh.clear();
    pendingCalls.clear();
    pendingCommands.clear();
  };

  return { handle, dispose };
}

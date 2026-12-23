import { categorizeArtifact } from '../../shared/artifacts/categorization';
import { resolveTrackedPath } from '../../shared/artifacts/resolve-tracked-path';
import type { TranscriptEvent } from '../../shared/types';

/**
 * Turns Write/Edit/MultiEdit/Read tool-use events into `appendVersion` calls and refreshes
 * that session's drawer list; `tool-result` events record SendUserFile deliveries.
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
const TRACKED_TOOLS = ['Write', 'Edit', 'MultiEdit', 'Read', 'SendUserFile'];
// SendUserFile is recorded on its RESULT: it fails on a missing path, which the renderer
// cannot check. Capped so sessions dying mid-call cannot grow it.
const PENDING_DELIVERIES_CAP = 200;

export function createArtifactToolUseTracker(deps: ArtifactToolUseTrackerDeps): ArtifactToolUseTracker {
  const refreshDelayMs = deps.refreshDelayMs ?? DEFAULT_REFRESH_DELAY_MS;
  const log = deps.log ?? ((m, e) => console.error(m, e));
  const pendingRefresh = new Map<string, { timer: ReturnType<typeof setTimeout>; projectRoot: string }>();
  let disposed = false;

  const pendingDeliveries = new Map<string, { sessionId: string; files: string[] }>();

  const holdDelivery = (sessionId: string, toolUseId: string | undefined, input: Record<string, unknown>) => {
    if (!toolUseId) return;
    const files = Array.isArray(input.files) ? input.files.filter((f): f is string => typeof f === 'string' && f.length > 0) : [];
    if (!files.length) return;
    if (pendingDeliveries.size >= PENDING_DELIVERIES_CAP) pendingDeliveries.delete(pendingDeliveries.keys().next().value as string);
    pendingDeliveries.set(toolUseId, { sessionId, files });
  };

  const settleDelivery = (toolUseId: string | undefined, isError: boolean) => {
    if (!toolUseId) return;
    const pending = pendingDeliveries.get(toolUseId);
    if (!pending) return;
    pendingDeliveries.delete(toolUseId);
    if (isError) return;
    const session = deps.getSessions()?.find?.((s) => s.id === pending.sessionId);
    const projectRoot: string = session?.cwd ?? '';
    if (!projectRoot) return;
    // One append per file sharing the toolUseId: main dedupes replays per artifact record.
    const appends = pending.files.map((file) => {
      const resolved = resolveTrackedPath(file, projectRoot);
      const args: TrackerAppendArgs = {
        path: resolved.path, kind: resolved.kind, absolutePath: resolved.absolutePath,
        type: 'delivered', author: 'agent', toolUseId,
      };
      return Promise.resolve(deps.appendVersion(projectRoot, pending.sessionId, args))
        .catch((e) => log('[artifact-tracker] appendVersion (delivered) failed', e));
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
    if (event.type === 'tool-result') { settleDelivery(event.data?.toolUseId, event.data?.isError === true); return; }
    if (event.type !== 'tool-use') return;
    const toolName: string = event.data?.toolName ?? '';
    const isRead = toolName === 'Read';
    if (!TRACKED_TOOLS.includes(toolName)) return;
    const input = event.data?.toolInput ?? {};
    if (toolName === 'SendUserFile') { holdDelivery(event.sessionId, event.data?.toolUseId, input); return; }
    const targetPath = (typeof input.file_path === 'string' && input.file_path) || (typeof input.path === 'string' && input.path) || '';
    if (!targetPath) return;

    // Reads are tracked for documents only; code and config reads would flood the drawer.
    if (isRead && categorizeArtifact(targetPath) !== 'document') return;

    // Transcript events don't carry cwd.
    const session = deps.getSessions()?.find?.((s) => s.id === event.sessionId);
    const projectRoot: string = session?.cwd ?? '';
    if (!projectRoot) return;
    const sessionId = event.sessionId;

    // Only the first read of a doc appends a 'read' version, so repeats don't stack or
    // bump lastModified on a real artifact.
    if (isRead) {
      const known = deps.getSessionArtifacts(sessionId) ?? [];
      const tnorm = targetPath.replace(/\\/g, '/');
      const already = known.some((a) => {
        const aPath = (a.kind === 'internal' ? a.path : a.absolutePath) ?? '';
        const an = aPath.replace(/\\/g, '/');
        return an === tnorm || tnorm.endsWith('/' + an) || an.endsWith('/' + tnorm);
      });
      if (already) return;
    }

    // resolveTrackedPath decides internal vs external and remaps paths recorded on another
    // device (a resumed conversation), which would otherwise show as "deleted".
    const resolved = resolveTrackedPath(targetPath, projectRoot);

    const versionType: 'create' | 'edit' | 'read' =
      isRead ? 'read' : toolName === 'Write' ? 'create' : 'edit';

    const toolUseId = typeof event.data?.toolUseId === 'string' && event.data.toolUseId ? event.data.toolUseId : undefined;
    const appendArgs: TrackerAppendArgs = {
      path: resolved.path,
      kind: resolved.kind,
      absolutePath: resolved.absolutePath,
      type: versionType,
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
    pendingDeliveries.clear();
  };

  return { handle, dispose };
}

import { categorizeArtifact } from '../../shared/artifacts/categorization';
import { resolveTrackedPath } from '../../shared/artifacts/resolve-tracked-path';
import type { TranscriptEvent } from '../../shared/types';

/**
 * The artifact tracker: turns Write/Edit/MultiEdit/Read tool-use transcript
 * events into `appendVersion` calls so the file shows up in the Session Drawer,
 * then refreshes that session's drawer list from the sidecar. It also listens
 * for `tool-result` events to record SendUserFile deliveries — see the
 * "delivered" handling below.
 *
 * Extracted from App.tsx (2026-08-15) so it can be pinned by a test. It has no
 * React in it: App.tsx builds one with `createArtifactToolUseTracker(deps)`,
 * feeds it every transcript event, and disposes it on unmount.
 *
 * WHY the refresh is debounced per session, not fired per event: the tracker
 * cannot tell replayed history from live events — opening an old conversation
 * delivers every tool call it ever made through this same handler in one burst
 * (~1,000 for a long session). One `listSession` per event was ~1,000 full
 * reads of a multi-MB sidecar in the main process, on top of the appends; the
 * drawer only needs the state after the burst settles. Appends themselves are
 * coalesced on the main-process side (artifact-store.ts appendVersion queue).
 */

export interface TrackerAppendArgs {
  path: string;
  kind: 'internal' | 'external';
  absolutePath: string | null;
  type: 'create' | 'edit' | 'read' | 'delivered';
  author: 'agent';
  /** Transcript tool_use id — appendVersion's replay-dedupe key. */
  toolUseId?: string;
}

export interface ArtifactToolUseTrackerDeps {
  /** Sessions as the renderer currently knows them (id + cwd are all we read). */
  getSessions: () => ReadonlyArray<{ id: string; cwd?: string }> | undefined;
  /** The drawer's current artifact list for a session (read-dedupe source). */
  getSessionArtifacts: (sessionId: string) => ReadonlyArray<{ kind: string; path?: string; absolutePath?: string | null }>;
  appendVersion: (projectRoot: string, sessionId: string, args: TrackerAppendArgs) => Promise<unknown>;
  listSession: (sessionId: string, projectRoot: string) => Promise<{ ok?: boolean; artifacts?: unknown[] } | undefined>;
  /** Receives the refreshed list for a session. */
  onSessionArtifacts: (sessionId: string, artifacts: unknown[]) => void;
  /** Trailing debounce for the per-session refresh. */
  refreshDelayMs?: number;
  log?: (message: string, error: unknown) => void;
  /** Is this chat one another device runs? Its tool calls name THAT device's files: this device records nothing for them (no sidecar write, no list read). */
  isWatched?: (sessionId: string) => boolean;
}

export interface ArtifactToolUseTracker {
  // WHY a TranscriptEvent, not `unknown` (M5): App feeds it the live event stream, so the
  // field reads below are compiler-checked per event type. The `?.` guards stay for a
  // malformed wire event.
  handle: (event: TranscriptEvent) => void;
  dispose: () => void;
}

const DEFAULT_REFRESH_DELAY_MS = 250;
const TRACKED_TOOLS = ['Write', 'Edit', 'MultiEdit', 'Read', 'SendUserFile'];
// SendUserFile calls wait for their RESULT: the tool fails on a missing path,
// and recording at call time would create a "delivered" artifact of a file
// that does not exist (the renderer cannot check disk). Bounded so a session
// that dies between call and result cannot grow it forever.
const PENDING_DELIVERIES_CAP = 200;

export function createArtifactToolUseTracker(deps: ArtifactToolUseTrackerDeps): ArtifactToolUseTracker {
  const refreshDelayMs = deps.refreshDelayMs ?? DEFAULT_REFRESH_DELAY_MS;
  const log = deps.log ?? ((m, e) => console.error(m, e));
  // One pending refresh per session, keyed by sessionId; re-armed on every
  // settled append so the drawer refreshes once after the burst.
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
    if (isError) return;                                   // nothing was sent — nothing to record
    const session = deps.getSessions()?.find?.((s) => s.id === pending.sessionId);
    const projectRoot: string = session?.cwd ?? '';
    if (!projectRoot) return;
    // One append per file, all sharing the call's toolUseId: main's replay
    // dedupe is per artifact record, so a 4-file call yields 4 records and a
    // replayed transcript adds nothing.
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
          // WHY: the append + list round trip can finish after the tab closed.
          // Loading it then would re-create the list App just freed
          // (SESSION_REMOVED) for a tab that no longer exists. A resumed
          // conversation that reuses the id is back in the list, so it loads.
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

    // Reads are tracked for DOCUMENTS only (plans, notes, mockups, images) so
    // the tool card becomes openable — code/config reads would flood the
    // drawer and aren't what the artifact viewer is for. Writes/Edits track
    // everything (they're genuine changes Claude made).
    if (isRead && categorizeArtifact(targetPath) !== 'document') return;

    // Resolve cwd by looking up the session — transcript events don't carry cwd.
    const session = deps.getSessions()?.find?.((s) => s.id === event.sessionId);
    const projectRoot: string = session?.cwd ?? '';
    if (!projectRoot) return;
    const sessionId = event.sessionId;

    // Dedup reads: only the FIRST read of a doc this session appends a 'read'
    // version. Skip if the file is already a known session artifact (already
    // written/edited/read this session) so repeated reads don't stack version
    // noise or bump lastModified on a real artifact. (Replays of the SAME
    // tool call are deduped by toolUseId inside appendVersion.)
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

    // Determine internal vs external. The Session Drawer shows BOTH (a
    // session's activity log includes anything Claude touched); Project View
    // filters externals out unless they're in manualIncludes.
    //
    // resolveTrackedPath also REMAPS cross-device paths: a resumed conversation
    // replays a transcript whose absolute paths were recorded on ANOTHER device
    // (Windows `C:\…\<project>\file` resumed on Linux). Without the remap those
    // synced files mis-filed as external → showed "deleted" in the artifact
    // viewer even though the file is right there under the local root.
    const resolved = resolveTrackedPath(targetPath, projectRoot);

    // Read → 'read' (viewed, not modified); Write → 'create'; Edit/MultiEdit → 'edit'.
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
